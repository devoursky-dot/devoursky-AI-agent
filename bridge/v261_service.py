"""GNFLHS v2.61 local companion: loopback-only, token-authenticated work queue."""
import base64, csv, hmac, io, json, mimetypes, os, pathlib, platform, re, subprocess, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from auth_store import load_or_create_token

import env_config
HOST, PORT = env_config.HOST, env_config.COMPANION_PORT
TOKEN = str(load_or_create_token()).strip()
if not TOKEN:
    raise RuntimeError('Existing bridge authentication token unavailable')
ROOT = pathlib.Path(__file__).resolve().parent.parent
JOBS, LOCK = {}, threading.RLock()
MAX_BYTES = 15 * 1024 * 1024


def safe_path(path):
    if not isinstance(path, str) or not path.strip():
        raise ValueError('path required')
    return pathlib.Path(os.path.abspath(os.path.expandvars(path)))


def pc_context(req):
    result = {'platform': platform.platform(), 'computer': os.environ.get('COMPUTERNAME',''),
              'cwd': os.getcwd(), 'python': platform.python_version(), 'root': str(ROOT)}
    if req.get('processes', True):
        p = subprocess.run(['tasklist', '/fo', 'csv', '/nh'], text=True, capture_output=True, timeout=8, errors='replace',
                           creationflags=0x08000000 if os.name == 'nt' else 0)
        result['processes'] = list(csv.reader(io.StringIO(p.stdout)))[:150]
    if req.get('path'):
        p = safe_path(req['path'])
        if not p.is_dir(): raise ValueError('not a directory: ' + str(p))
        result['directory'] = str(p)
        result['files'] = [{'name': q.name, 'directory': q.is_dir(), 'size': q.stat().st_size if q.is_file() else None}
                           for q in list(p.iterdir())[:300]]
    return result


def read_attachment(req):
    p = safe_path(req.get('path'))
    if not p.is_file(): raise ValueError('file not found')
    with p.open('rb') as source:
        data = source.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES: raise ValueError('file exceeds 15MB limit')
    return {'name': p.name, 'base64': base64.b64encode(data).decode('ascii'), 'size': len(data),
            'mime': mimetypes.guess_type(p.name)[0] or ''}


def save_file(req):
    p = safe_path(req.get('path'))
    if 'base64' in req:
        data = base64.b64decode(req['base64'], validate=True)
    elif 'text' in req:
        data = str(req['text']).encode('utf-8')
    else: raise ValueError('text or base64 required')
    if len(data) > MAX_BYTES: raise ValueError('file exceeds 15MB limit')
    if not p.parent.is_dir(): raise ValueError('parent directory missing')
    tmp = p.with_name(p.name + '.v261-tmp-' + uuid.uuid4().hex[:8])
    try:
        tmp.write_bytes(data)
        if req.get('overwrite') is True:
            os.replace(tmp, p)
        else:
            os.rename(tmp, p)  # On Windows an existing destination raises FileExistsError.
    finally:
        if tmp.exists(): tmp.unlink()
    return {'path': str(p), 'bytes': len(data)}


def execute_steps(job, req):
    steps = req.get('steps', [])
    if not isinstance(steps, list) or not 1 <= len(steps) <= 30:
        raise ValueError('steps must contain 1..30 tasks')
    for i, step in enumerate(steps, 1):
        if job['cancel'].is_set(): raise InterruptedError('cancelled')
        kind = step.get('kind')
        if kind == 'command':
            argv = step.get('argv')
            if not isinstance(argv, list) or not argv or not all(isinstance(x,str) for x in argv):
                raise ValueError('argv must be an array of strings')
            cwd = str(safe_path(step['cwd'])) if step.get('cwd') else str(ROOT)
            timeout = min(max(int(step.get('timeout', 120)), 1), 600)
            with LOCK: job.update(stage=i, total=len(steps), message='running: '+str(argv[0]))
            proc = subprocess.Popen(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, errors='replace', shell=False,
                                    creationflags=0x08000000 if os.name == 'nt' else 0)
            with LOCK:
                job['process'] = proc
                if job['cancel'].is_set():
                    proc.terminate()
            try:
                output, _ = proc.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill(); proc.communicate(); raise TimeoutError('command timeout')
            finally:
                with LOCK: job['process'] = None
            with LOCK:
                job['results'].append({'step': i, 'exitCode': proc.returncode, 'output': output[-16000:]})
            if proc.returncode != 0: raise RuntimeError('step %s failed with code %s' % (i,proc.returncode))
        elif kind == 'write_file':
            with LOCK: job.update(stage=i, total=len(steps), message='writing file')
            result = save_file(step)
            with LOCK:
                job['results'].append({'step': i, 'result': result})
        else: raise ValueError('unsupported step kind: ' + str(kind))


def worker(job, request):
    try:
        with LOCK:
            if job['cancel'].is_set():
                raise InterruptedError('cancelled')
            job.update(state='running', message='running')
        if 'generation' in request:
            result = ollama_generate(request['generation'])
            with LOCK:
                job['results'].append(result)
        else:
            execute_steps(job, request)
        with LOCK:
            if job['cancel'].is_set():
                job.update(state='cancelled', message='cancelled')
            else:
                job.update(state='done', message='complete')
    except Exception as exc:
        with LOCK: job.update(state='cancelled' if job['cancel'].is_set() else 'failed', message=str(exc)[:500])


def create_job(req, *, generation=None):
    steps = req.get('steps')
    if req.get('tool'):
        tool = req['tool']
        if tool not in ('ollama','aider'): raise ValueError('only ollama/aider allowed')
        argv = [tool] + req.get('args', [])
        steps = [{'kind':'command','argv':argv,'cwd':req.get('cwd',str(ROOT)), 'timeout':req.get('timeout',300)}]
    job_id = uuid.uuid4().hex[:12]
    job = {'id':job_id, 'state':'queued','stage':0,'total':0,'results':[], 'message':'queued',
           'cancel':threading.Event(), 'process':None, 'createdAt':time.time()}
    with LOCK:
        if len(JOBS) >= 300:
            finished = sorted((j for j in JOBS.values() if j['state'] in ('done','failed','cancelled')), key=lambda j:j['createdAt'])
            for stale in finished[:max(0,len(JOBS)-249)]:
                JOBS.pop(stale['id'],None)
        if len(JOBS) >= 300:
            raise RuntimeError('job queue is full')
        JOBS[job_id] = job
    request = {'steps': steps} if generation is None else {'generation': generation}
    thread = threading.Thread(target=worker, args=(job, request), daemon=True)
    try:
        thread.start()
    except RuntimeError:
        with LOCK:
            JOBS.pop(job_id, None)
        raise
    return {'jobId':job_id,'state':'queued'}


def job_view(req):
    with LOCK:
        job=JOBS.get(req.get('jobId'))
        if not job: raise ValueError('unknown jobId')
        return {**{k:v for k,v in job.items() if k not in ('cancel','process')},
                'results': list(job['results'])}


def cancel_job(req):
    with LOCK:
        job=JOBS.get(req.get('jobId'))
        if not job: raise ValueError('unknown jobId')
        if job['state'] in ('done', 'failed', 'cancelled'):
            return {'jobId': job['id'], 'cancelRequested': False, 'state': job['state']}
        job['cancel'].set()
        proc=job.get('process')
        if proc and proc.poll() is None: proc.terminate()
        return {'jobId':job['id'], 'cancelRequested':True}

def ollama_generate(req):
    import urllib.request
    model = str(req.get('model') or 'qwen2.5-coder:7b').strip()
    prompt = str(req.get('prompt') or '').strip()
    if not model or len(model) > 120 or not prompt or len(prompt) > 16000:
        raise ValueError('invalid model or prompt')
    timeout = min(max(int(req.get('timeout', 120)), 5), 150)
    body = json.dumps({'model':model,'prompt':prompt,'stream':False}).encode('utf-8')
    request = urllib.request.Request('http://127.0.0.1:11434/api/generate', data=body, headers={'Content-Type':'application/json'}, method='POST')
    with urllib.request.urlopen(request, timeout=timeout) as response:
        result = json.loads(response.read().decode('utf-8'))
    return {'model':result.get('model',model),'response':str(result.get('response','')).strip(),'done':result.get('done',False)}

ACTIONS={'ollama_generate':ollama_generate, 'start_generation':lambda req: create_job({}, generation=req),'pc_context':pc_context,'read_attachment':read_attachment,'save_file':save_file,
         'start_job':create_job,'job_status':job_view,'cancel_job':cancel_job}

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args): pass
    def send(self, status, obj):
        data=json.dumps(obj,ensure_ascii=False,default=str).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type','application/json; charset=utf-8')
        if status != 204:
            self.send_header('Content-Length',str(len(data)))
        origin=self.headers.get('Origin','')
        if re.fullmatch(r'chrome-extension://[a-p]{32}', origin):
            self.send_header('Access-Control-Allow-Origin',origin)
            self.send_header('Vary','Origin')
            self.send_header('Access-Control-Allow-Headers','Content-Type, X-Agent-Token')
            self.send_header('Access-Control-Allow-Methods','GET, POST, OPTIONS')
        self.end_headers()
        if status != 204:
            self.wfile.write(data)
    def authorized(self):
        origin = self.headers.get('Origin', '')
        supplied = self.headers.get('X-Agent-Token', '')
        return (not origin or re.fullmatch(r'chrome-extension://[a-p]{32}', origin)) and hmac.compare_digest(
            supplied.encode('utf-8'), TOKEN.encode('ascii'))

    def do_OPTIONS(self): self.send(204,{})
    def do_GET(self):
        if not self.authorized():
            return self.send(401, {'ok': False, 'error': 'unauthorized'})
        if self.path == '/health': self.send(200,{'ok':True,'version': (Path(__file__).resolve().parent.parent / 'VERSION').read_text(encoding='utf-8').strip() if (Path(__file__).resolve().parent.parent / 'VERSION').is_file() else '2.7.9','port':PORT})
        else: self.send(404,{'ok':False})
    def do_POST(self):
        if self.path != '/action': return self.send(404,{'ok':False,'error':'not found'})
        if not self.authorized(): return self.send(401,{'ok':False,'error':'unauthorized'})
        try:
            size=int(self.headers.get('Content-Length','0'))
            if size<1 or size>22*1024*1024: raise ValueError('invalid request size')
            req=json.loads(self.rfile.read(size))
            if not isinstance(req, dict): raise ValueError('JSON object required')
            action=req.get('action')
            if action not in ACTIONS: raise ValueError('unsupported action')
            result=ACTIONS[action](req)
            self.send(200,{'ok':True,'result':result})
        except Exception as exc: self.send(400,{'ok':False,'error':str(exc)[:500]})

if __name__=='__main__':
    print('GNFLHS v2.61 companion started on 127.0.0.1:18962 (token not printed)', flush=True)
    ThreadingHTTPServer((HOST,PORT),Handler).serve_forever()
