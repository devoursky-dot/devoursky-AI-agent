"""Durable jobs and immutable checksummed artifacts; standard library only."""
from contextlib import contextmanager
import base64
import hashlib
import io
import json
import os
import pathlib
import re
import sqlite3
import threading
import time
import uuid
import zipfile

BASE = pathlib.Path(os.environ.get('GNFL_V5_HOME', pathlib.Path(__file__).resolve().parent))
DATA = BASE / 'data'
MAX_BODY = 2 * 1024 * 1024
MAX_ARTIFACT = 24 * 1024 * 1024
MAX_EXPANDED = 128 * 1024 * 1024
MAX_FILES = 2000
CHUNK_SIZE = 192 * 1024


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def atomic_write(path, data):
    path = pathlib.Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


class Artifacts:
    def __init__(self, root=None):
        self.root = pathlib.Path(root or DATA / 'artifacts')
        self.root.mkdir(parents=True, exist_ok=True)

    def put(self, data, name, mime):
        if len(data) > MAX_ARTIFACT:
            raise ValueError('Artifact exceeds 24 MiB limit')
        name = pathlib.PureWindowsPath(str(name)).name
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', '_', name)[:150] or 'artifact.bin'
        artifact_id = uuid.uuid4().hex
        meta = dict(artifactId=artifact_id, fileName=name, mime=mime,
                    bytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        atomic_write(self.root / (artifact_id + '.bin'), data)
        atomic_write(self.root / (artifact_id + '.json'), canonical(meta).encode('utf-8'))
        return meta

    def chunk(self, artifact_id, offset=0):
        if not re.fullmatch(r'[a-f0-9]{32}', artifact_id):
            raise ValueError('Invalid artifact ID')
        meta = json.loads((self.root / (artifact_id + '.json')).read_text('utf-8'))
        offset = int(offset)
        if offset < 0 or offset > meta['bytes']:
            raise ValueError('Invalid offset')
        with (self.root / (artifact_id + '.bin')).open('rb') as f:
            f.seek(offset)
            data = f.read(CHUNK_SIZE)
        return dict(ok=True, **meta, offset=offset, nextOffset=offset + len(data),
                    done=offset + len(data) == meta['bytes'], data=base64.b64encode(data).decode('ascii'))

    def prune(self, max_age_sec=86400, max_items=300):
        now = time.time()
        removed = 0
        try:
            metas = sorted(self.root.glob('*.json'), key=lambda p: p.stat().st_mtime, reverse=True)
            for idx, mp in enumerate(metas):
                try:
                    age = now - mp.stat().st_mtime
                    if age > max_age_sec or idx >= max_items:
                        aid = mp.stem
                        mp.unlink(missing_ok=True)
                        (self.root / (aid + '.bin')).unlink(missing_ok=True)
                        removed += 1
                except OSError:
                    pass
            staged = self.root / 'staged'
            if staged.is_dir():
                for sp in staged.iterdir():
                    try:
                        if sp.is_file() and (now - sp.stat().st_mtime) > max_age_sec:
                            sp.unlink(missing_ok=True)
                            removed += 1
                    except OSError:
                        pass
        except OSError:
            pass
        return removed


def walk_artifacts(value):
    if isinstance(value, dict):
        if isinstance(value.get('artifactId'), str):
            yield value['artifactId']
        for child in value.values():
            yield from walk_artifacts(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk_artifacts(child)


class Jobs:
    """A crashed running job is interrupted, never automatically replayed."""
    def __init__(self, path=None):
        self.path = pathlib.Path(path or DATA / 'jobs.sqlite3')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        with self.connect() as db:
            db.executescript('''
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS jobs(
                    id TEXT PRIMARY KEY, owner TEXT NOT NULL, digest TEXT NOT NULL,
                    payload TEXT NOT NULL, state TEXT NOT NULL, result TEXT,
                    created REAL NOT NULL, updated REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS artifacts(id TEXT NOT NULL, owner TEXT NOT NULL, PRIMARY KEY(id, owner));
            ''')
            pk_cols = [r['name'] for r in db.execute('PRAGMA table_info(artifacts)').fetchall() if r['pk']]
            if pk_cols == ['id']:
                db.executescript('''
                    ALTER TABLE artifacts RENAME TO artifacts_legacy;
                    CREATE TABLE artifacts(id TEXT NOT NULL, owner TEXT NOT NULL, PRIMARY KEY(id, owner));
                    INSERT OR IGNORE INTO artifacts(id, owner) SELECT id, owner FROM artifacts_legacy;
                    DROP TABLE artifacts_legacy;
                ''')

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def recover(self):
        result = canonical({'ok': False, 'error': 'Worker interrupted. Effects may have occurred; inspect before creating a NEW job.', 'interrupted': True})
        with self.connect() as db:
            db.execute("UPDATE jobs SET state='interrupted',result=?,updated=? WHERE state='running'", (result, time.time()))

    def submit(self, job_id, owner, actions):
        if not isinstance(job_id, str) or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,180}', job_id):
            raise ValueError('Invalid job ID')
        if not isinstance(owner, str) or not 1 <= len(owner) <= 2048:
            raise ValueError('Invalid owner')
        if not isinstance(actions, list) or not 1 <= len(actions) <= 100:
            raise ValueError('Expected 1..100 actions')
        if any(not isinstance(a, dict) or not isinstance(a.get('action'), str) for a in actions):
            raise ValueError('Invalid action')
        payload = canonical(actions)
        if len(payload.encode('utf-8')) > MAX_BODY:
            raise ValueError('Payload too large; use exec_zip for large commands')
        digest = hashlib.sha256(payload.encode('utf-8')).hexdigest()
        with self.lock, self.connect() as db:
            row = db.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone()
            if row and (row['owner'] != owner or row['digest'] != digest):
                raise ValueError('Job ID already belongs to a different owner or payload')
            if not row:
                count = db.execute("SELECT COUNT(*) FROM jobs WHERE state IN ('queued','running')").fetchone()[0]
                if count >= 100:
                    raise ValueError('Job queue is full')
                now = time.time()
                db.execute('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?)', (job_id, owner, digest, payload, 'queued', None, now, now))
        return self.get(job_id, owner)

    def get(self, job_id, owner):
        with self.connect() as db:
            row = db.execute('SELECT * FROM jobs WHERE id=? AND owner=?', (job_id, owner)).fetchone()
        if not row:
            raise KeyError('Job not found for owner')
        return dict(ok=True, jobId=job_id, state=row['state'], result=json.loads(row['result']) if row['result'] else None)

    def claim(self):
        with self.lock, self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute("SELECT * FROM jobs WHERE state='queued' ORDER BY created LIMIT 1").fetchone()
            if row:
                db.execute("UPDATE jobs SET state='running',updated=? WHERE id=?", (time.time(), row['id']))
                return dict(row)

    def complete(self, job, result):
        with self.connect() as db:
            db.execute('UPDATE jobs SET state=?,result=?,updated=? WHERE id=?',
                       ('succeeded' if result.get('ok') else 'failed', canonical(result), time.time(), job['id']))
            for artifact_id in walk_artifacts(result):
                db.execute('INSERT OR IGNORE INTO artifacts(id, owner) VALUES(?,?)', (artifact_id, job['owner']))

    def owns_artifact(self, artifact_id, owner):
        with self.connect() as db:
            return db.execute('SELECT 1 FROM artifacts WHERE id=? AND owner=?', (artifact_id, owner)).fetchone() is not None

    def pending(self):
        with self.connect() as db:
            return db.execute("SELECT COUNT(*) FROM jobs WHERE state IN ('queued','running')").fetchone()[0]


def validate_zip(path):
    """Validate before reading anything. Never extract untrusted paths to disk."""
    raw = path if isinstance(path, bytes) else pathlib.Path(path).read_bytes()
    if len(raw) > MAX_ARTIFACT:
        raise ValueError('ZIP compressed size exceeds limit')
    with zipfile.ZipFile(io.BytesIO(raw)) as zf:
        entries = zf.infolist()
        if len(entries) > MAX_FILES or sum(i.file_size for i in entries) > MAX_EXPANDED:
            raise ValueError('ZIP expanded size/file count exceeds limit')
        names = set()
        for i in entries:
            p = pathlib.PurePosixPath(i.filename)
            normalized = i.filename.casefold()
            if (any(ord(c) < 32 for c in i.orig_filename) or '\\' in i.orig_filename or ':' in i.filename or p.is_absolute() or '..' in p.parts
                    or normalized in names or i.flag_bits & 1 or (i.external_attr >> 16) & 0o170000 == 0o120000):
                raise ValueError('ZIP contains unsafe, duplicate, encrypted or symbolic-link entry')
            if i.file_size > MAX_BODY * 8 or (i.file_size > 1024 * 1024 and i.file_size / max(1, i.compress_size) > 200):
                raise ValueError('ZIP entry expansion limit exceeded')
            names.add(normalized)
        if zf.testzip():
            raise ValueError('ZIP CRC verification failed')
        return {i.filename: zf.read(i) for i in entries if not i.is_dir()}
