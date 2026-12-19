"""Authenticated asynchronous worker HTTP API and a single durable execution lane."""
import hmac
import io
import json
import os
import re
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
from protocol import Artifacts, Jobs, MAX_BODY


def serve(execute_action, active_task, set_task):
    secret = os.environ.get('GNFL_V5_WORKER_TOKEN', '')
    if len(secret) < 32:
        raise RuntimeError('Worker must be started by supervisor with a token')
    jobs = Jobs()
    artifacts = Artifacts()
    jobs.recover()
    artifacts.prune()

    def runner():
        last_prune = time.time()
        while True:
            if time.time() - last_prune > 3600:
                artifacts.prune()
                last_prune = time.time()
            job = jobs.claim()
            if not job:
                time.sleep(.1)
                continue
            results = []
            actions = json.loads(job['payload'])
            try:
                for i, act in enumerate(actions, 1):
                    set_task(act['action'], str(act.get('path') or act.get('command') or ''), i, len(actions))
                    try:
                        result = execute_action(act)
                    except Exception as e:
                        result = {'ok': False, 'error': f'{type(e).__name__}: {e}'}
                    results.append({'step': i, 'action': act['action'], 'ok': bool(result.get('ok')), 'result': result})
                    if not result.get('ok'):
                        break
                result = {'ok': len(results) == len(actions) and all(r['ok'] for r in results),
                          'batchId': job['id'], 'agentVersion': '5.2.0', 'batchCount': len(actions),
                          'executed': len(results), 'results': results}
                full = json.dumps(result, ensure_ascii=False).encode('utf-8')
                def needs_archive(value):
                    if isinstance(value, str): return len(value) > 4000
                    if isinstance(value, list): return len(value) > 60 or any(needs_archive(v) for v in value)
                    if isinstance(value, dict): return any(needs_archive(v) for v in value.values())
                    return False
                if len(full) > 12000 or needs_archive(result):
                    single_text = None
                    single_name = 'full-results.json'
                    single_mime = 'application/json'
                    if len(results) == 1 and results[0].get('ok') and results[0].get('action') in ('read_file', 'powershell'):
                        r0 = results[0].get('result') or {}
                        if results[0]['action'] == 'read_file' and isinstance(r0.get('content'), str):
                            src_path = str(actions[0].get('path') or 'file.txt')
                            single_name = src_path.replace('/', '\\').split('\\')[-1] or 'file.txt'
                            single_text = r0['content'].encode('utf-8')
                            single_mime = 'text/plain'
                        elif results[0]['action'] == 'powershell' and isinstance(r0.get('stdout'), str) and r0['stdout']:
                            single_name = 'stdout.txt'
                            single_text = r0['stdout'].encode('utf-8')
                            single_mime = 'text/plain'
                    if single_text is not None:
                        archive = artifacts.put(single_text, single_name, single_mime)
                    else:
                        archive = artifacts.put(full, single_name, single_mime)
                    result = {**result, 'results': [{'step': r['step'], 'action': r['action'], 'ok': r['ok'],
                              'result': {'ok': r['ok'], 'summary': f'Full output is attached as single file ({archive["fileName"]})'}} for r in results],
                              'resultArchive': archive,
                              'outputArtifacts': [{k: r['result'][k] for k in ('artifactId','fileName','mime','bytes','sha256')}
                                                  for r in results if r.get('result', {}).get('artifactId')]}
                jobs.complete(job, result)
            except Exception as e:
                jobs.complete(job, {'ok': False, 'error': str(e), 'results': results})
            finally:
                set_task('')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def send(self, code, value):
            data = json.dumps(value, ensure_ascii=False).encode('utf-8')
            try:
                self.send_response(code)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(data)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def authorized(self):
            return hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + secret)

        def do_GET(self):
            if not self.authorized():
                return self.send(401, {'ok': False, 'error': 'Unauthorized'})
            u = urlsplit(self.path)
            q = parse_qs(u.query)
            owner = self.headers.get('X-GNFL-Owner', '')
            try:
                if u.path == '/health':
                    return self.send(200, {'ok': True, 'version': '5.2.0', 'protocol': 1, 'pid': os.getpid(),
                                           'pendingJobs': jobs.pending(), 'activeTask': active_task()})
                if u.path == '/capture-pending':
                    return self.send(200, {'ok': True, 'hasCapture': bool(execute_action({'action': 'poll_capture'}).get('hasCapture'))})
                if u.path.startswith('/jobs/'):
                    return self.send(200, jobs.get(u.path.split('/')[-1], owner))
                if u.path.startswith('/artifact-path/'):
                    aid = u.path.split('/')[-1]
                    if not re.fullmatch(r'[a-f0-9]{32}', aid):
                        return self.send(400, {'ok': False, 'error': 'Invalid artifact ID'})
                    if not jobs.owns_artifact(aid, owner):
                        return self.send(403, {'ok': False, 'error': 'Artifact owner mismatch'})
                    import json as _json, shutil as _shutil
                    meta = _json.loads((artifacts.root / (aid + '.json')).read_text('utf-8'))
                    staged_dir = artifacts.root / 'staged'
                    staged_dir.mkdir(parents=True, exist_ok=True)
                    dst = staged_dir / f"{aid}_{meta['fileName']}"
                    if not dst.exists():
                        _shutil.copy2(artifacts.root / (aid + '.bin'), dst)
                    return self.send(200, {'ok': True, 'path': str(dst), 'fileName': meta['fileName'], 'mime': meta['mime']})
                if u.path.startswith('/artifacts/'):
                    aid = u.path.split('/')[-1]
                    if not jobs.owns_artifact(aid, owner):
                        return self.send(403, {'ok': False, 'error': 'Artifact owner mismatch'})
                    return self.send(200, artifacts.chunk(aid, q.get('offset', [0])[0]))
                return self.send(404, {'ok': False, 'error': 'Not found'})
            except KeyError as e:
                return self.send(404, {'ok': False, 'error': str(e)})
            except Exception as e:
                return self.send(400, {'ok': False, 'error': str(e)})

        def do_POST(self):
            if not self.authorized():
                return self.send(401, {'ok': False, 'error': 'Unauthorized'})
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if size <= 0 or size > MAX_BODY:
                    return self.send(413, {'ok': False, 'error': 'Request size limit'})
                obj = json.loads(self.rfile.read(size))
                if self.path != '/jobs' or not isinstance(obj, dict):
                    return self.send(400, {'ok': False, 'error': 'Use POST /jobs'})
                return self.send(200, jobs.submit(obj.get('jobId'), self.headers.get('X-GNFL-Owner', ''), obj.get('actions')))
            except Exception as e:
                return self.send(400, {'ok': False, 'error': str(e)})

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=runner, daemon=True).start()
    print(json.dumps({'ready': True, 'port': server.server_address[1], 'version': '5.2.0', 'pid': os.getpid()}), flush=True)
    server.serve_forever()
