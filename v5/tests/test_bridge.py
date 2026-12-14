"""Run: python -B -m unittest discover -s v5/tests -p test_*.py -v"""
import concurrent.futures
import hashlib
import importlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
import zipfile

BRIDGE = pathlib.Path(__file__).resolve().parents[1] / 'bridge'
sys.path.insert(0, str(BRIDGE))
SANDBOX = tempfile.TemporaryDirectory(prefix='gnfl-v5-test-')
os.environ['GNFL_V5_HOME'] = SANDBOX.name
from protocol import Artifacts, Jobs, validate_zip
import worker


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=SANDBOX.name)
        self.root = pathlib.Path(self.tmp.name)
        self.jobs = Jobs(self.root / 'jobs.sqlite3')

    def tearDown(self):
        self.tmp.cleanup()

    def test_concurrent_duplicate_submission_has_one_claim(self):
        action = [{'action': 'write_file', 'path': 'example', 'content': 'once'}]
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            responses = list(pool.map(lambda _: self.jobs.submit('same', 'owner', action), range(24)))
        self.assertEqual(24, len(responses))
        self.assertEqual('same', self.jobs.claim()['id'])
        self.assertIsNone(self.jobs.claim())

    def test_owner_and_payload_cannot_reuse_id(self):
        self.jobs.submit('job', 'a', [{'action': 'list_monitors'}])
        with self.assertRaises(ValueError): self.jobs.submit('job', 'b', [{'action': 'list_monitors'}])
        with self.assertRaises(ValueError): self.jobs.submit('job', 'a', [{'action': 'read_file'}])
        with self.assertRaises(KeyError): self.jobs.get('job', 'b')

    def test_restart_interrupts_running_without_replay(self):
        self.jobs.submit('job', 'a', [{'action': 'list_monitors'}]); self.jobs.claim()
        restarted = Jobs(self.root / 'jobs.sqlite3'); restarted.recover()
        self.assertEqual('interrupted', restarted.get('job', 'a')['state'])
        self.assertIsNone(restarted.claim())

    def test_queued_job_survives_restart(self):
        self.jobs.submit('job', 'a', [{'action': 'list_monitors'}])
        restarted = Jobs(self.root / 'jobs.sqlite3'); restarted.recover()
        self.assertEqual('job', restarted.claim()['id'])

    def test_chunked_artifact_integrity_and_owner(self):
        artifacts = Artifacts(self.root / 'artifacts')
        original = os.urandom(600000)
        meta = artifacts.put(original, '../bundle.zip', 'application/zip')
        self.assertEqual('bundle.zip', meta['fileName'])
        import base64
        offset = 0; chunks = []
        while offset < meta['bytes']:
            c = artifacts.chunk(meta['artifactId'], offset)
            chunks.append(base64.b64decode(c['data'])); offset = c['nextOffset']
        self.assertEqual(original, b''.join(chunks))
        self.assertEqual(hashlib.sha256(original).hexdigest(), meta['sha256'])
        self.jobs.submit('job', 'a', [{'action': 'pack_zip'}])
        job = self.jobs.claim(); self.jobs.complete(job, {'ok': True, **meta})
        self.assertTrue(self.jobs.owns_artifact(meta['artifactId'], 'a'))
        self.assertFalse(self.jobs.owns_artifact(meta['artifactId'], 'b'))
        # Re-polling the same overlay capture artifact from another tab grants that tab access too
        self.jobs.submit('poll-b', 'b', [{'action': 'poll_capture'}])
        job_b = self.jobs.claim(); self.jobs.complete(job_b, {'ok': True, 'capture': meta})
        self.assertTrue(self.jobs.owns_artifact(meta['artifactId'], 'b'))
        with self.assertRaises(ValueError): artifacts.chunk('../escape')
        with self.assertRaises(ValueError): artifacts.chunk(meta['artifactId'], -1)

    def make_zip(self, entries):
        path = self.root / 'commands.zip'
        with zipfile.ZipFile(path, 'w') as z:
            for name, data in entries: z.writestr(name, data)
        return path

    def test_reject_zip_traversal_and_duplicates(self):
        for name in ['../escape', '/absolute', 'C:/absolute']:
            with self.subTest(name=name):
                with self.assertRaises(ValueError): validate_zip(self.make_zip([(name, 'x')]))
        with self.assertRaises(ValueError): validate_zip(self.make_zip([('same', 'x'), ('SAME', 'y')]))
        path = self.make_zip([('a/b', 'x')]); path.write_bytes(path.read_bytes().replace(b'a/b', b'a'+bytes([92])+b'b'))
        with self.assertRaises(ValueError): validate_zip(path)

    def test_reject_zip_symlink_and_bomb(self):
        path = self.root / 'unsafe.zip'
        info = zipfile.ZipInfo('link'); info.external_attr = (0o120777 << 16)
        with zipfile.ZipFile(path, 'w') as z: z.writestr(info, 'target')
        with self.assertRaises(ValueError): validate_zip(path)
        with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z: z.writestr('bomb', b'x' * (2 * 1024 * 1024))
        with self.assertRaises(ValueError): validate_zip(path)

    def test_pack_duplicate_basenames_unique_entries(self):
        a = self.root / 'a'; b = self.root / 'b'; a.mkdir(); b.mkdir()
        (a/'worker.py').write_text('one'); (b/'worker.py').write_text('two')
        res = worker.execute_action({'action': 'pack_zip', 'paths': [str(a/'worker.py'), str(b/'worker.py')], 'zipName': 'bundle.zip'})
        data = (worker.ARTIFACTS.root / (res['artifactId']+'.bin')).read_bytes()
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            self.assertEqual(len(z.namelist()), len(set(z.namelist())))
            m = json.loads(z.read('manifest.json')); self.assertEqual(2, len(m['files']))
            for f in m['files']: self.assertEqual(f['sha256'], hashlib.sha256(z.read(f['entry'])).hexdigest())

    def test_command_zip_validation_precedes_all_writes(self):
        target = self.root / 'output.txt'
        commands = {'schema': 'gnfl.commands/1', 'actions': [
            {'action': 'write_file', 'path': str(target), 'content': 'must not happen'},
            {'action': 'write_file', 'path': str(target), 'contentEntry': 'payload.txt', 'contentSha256': '0'*64}]}
        path = self.make_zip([('commands.json', json.dumps(commands)), ('payload.txt', 'hello')])
        with self.assertRaises(ValueError): worker.execute_zip({'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
        self.assertFalse(target.exists())

    def test_command_zip_executes_and_returns_results_zip(self):
        target = self.root / 'output.txt'; payload = 'verified payload'.encode()
        commands = {'schema': 'gnfl.commands/1', 'actions': [{'action': 'write_file', 'path': str(target), 'contentEntry': 'payload.txt', 'contentSha256': hashlib.sha256(payload).hexdigest()}]}
        path = self.make_zip([('commands.json', json.dumps(commands)), ('payload.txt', payload)])
        res = worker.execute_zip({'path': str(path), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
        self.assertTrue(res['ok']); self.assertEqual(payload, target.read_bytes())
        self.assertEqual('application/zip', res['mime'])
        with zipfile.ZipFile(worker.ARTIFACTS.root/(res['artifactId']+'.bin')) as z:
            self.assertTrue(json.loads(z.read('results.json'))['ok'])

    def test_wrong_archive_hash_never_executes(self):
        path = self.make_zip([('commands.json', '{}')])
        with self.assertRaises(ValueError): worker.execute_zip({'path': str(path), 'sha256': '0'*64})


class WorkerHTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(dir=SANDBOX.name)
        cls.token = 'test-only-worker-token-01234567890123456789'
        cls.process = subprocess.Popen([sys.executable, '-B', '-u', str(BRIDGE/'worker.py')],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8',
            env={**os.environ, 'GNFL_V5_HOME': cls.temp.name, 'GNFL_V5_WORKER_TOKEN': cls.token},
            creationflags=0x08000000 if os.name == 'nt' else 0)
        ready = json.loads(cls.process.stdout.readline())
        cls.url = f"http://127.0.0.1:{ready['port']}"
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate(); cls.process.wait(timeout=10)
        cls.process.stdout.close(); cls.process.stderr.close(); cls.temp.cleanup()

    def request(self, path, body=None, owner='tab-a', token=True):
        headers = {'Content-Type': 'application/json', 'X-GNFL-Owner': owner}
        if token: headers['Authorization'] = 'Bearer ' + self.token
        req = urllib.request.Request(self.url+path, data=json.dumps(body).encode() if body is not None else None, headers=headers)
        with self.opener.open(req, timeout=5) as r: return json.loads(r.read())

    def wait_job(self, job_id, owner='tab-a'):
        deadline=time.monotonic()+10
        while time.monotonic()<deadline:
            res=self.request('/jobs/'+job_id, owner=owner)
            if res['state'] not in ('queued','running'): return res
            time.sleep(.05)
        self.fail('Job timeout')

    def test_auth_required(self):
        with self.assertRaises(urllib.error.HTTPError) as e: self.request('/health', token=False)
        self.assertEqual(401, e.exception.code)

    def test_duplicate_append_only_once(self):
        path = pathlib.Path(self.temp.name)/'once.txt'
        body={'jobId':'append-once','actions':[{'action':'write_file','path':str(path),'content':'x','append':True}]}
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as p:
            list(p.map(lambda _:self.request('/jobs',body),range(12)))
        self.assertEqual('succeeded',self.wait_job('append-once')['state'])
        self.assertEqual('x',path.read_text())

    def test_cross_tab_result_denied(self):
        self.request('/jobs',{'jobId':'private','actions':[{'action':'file_exists','path':self.temp.name}]})
        self.wait_job('private')
        with self.assertRaises(urllib.error.HTTPError) as e: self.request('/jobs/private',owner='tab-b')
        self.assertEqual(404,e.exception.code)

    def test_failure_stops_following_actions(self):
        path=pathlib.Path(self.temp.name)/'must-not-exist'
        self.request('/jobs',{'jobId':'fail-stop','actions':[{'action':'unknown'},{'action':'write_file','path':str(path),'content':'bad'}]})
        result=self.wait_job('fail-stop')['result']
        self.assertEqual(1,result['executed']); self.assertFalse(path.exists())

    def test_large_output_archive_and_owner_protection(self):
        path=pathlib.Path(self.temp.name)/'large.txt'; path.write_text('x'*50000)
        self.request('/jobs',{'jobId':'large','actions':[{'action':'read_file','path':str(path)}]})
        result=self.wait_job('large')['result']; meta=result['resultArchive']
        self.assertEqual('application/zip',meta['mime'])
        self.assertTrue(self.request('/artifacts/'+meta['artifactId'])['done'])
        with self.assertRaises(urllib.error.HTTPError) as e: self.request('/artifacts/'+meta['artifactId'],owner='tab-b')
        self.assertEqual(403,e.exception.code)

    def test_command_output_zip_survives_response_compaction(self):
        target = pathlib.Path(self.temp.name)/'command-large.txt'
        target.write_text('x'*50000)
        archive = pathlib.Path(self.temp.name)/'command-large.zip'
        with zipfile.ZipFile(archive, 'w') as z:
            z.writestr('commands.json', json.dumps({'schema':'gnfl.commands/1', 'actions':[{'action':'read_file','path':str(target)}]}))
        self.request('/jobs', {'jobId':'command-large', 'actions':[{'action':'exec_zip','path':str(archive),'sha256':hashlib.sha256(archive.read_bytes()).hexdigest()}]})
        result=self.wait_job('command-large')['result']
        self.assertTrue(result['ok'])
        output=result['outputArtifacts'][0]
        self.assertEqual('command-results.zip',output['fileName'])
        self.assertTrue(self.request('/artifacts/'+output['artifactId'])['ok'])


if __name__ == '__main__':
    unittest.main()
