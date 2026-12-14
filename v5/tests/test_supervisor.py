"""Supervisor/worker integration in a temporary installation. No registration or UI."""
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

SOURCE = pathlib.Path(__file__).resolve().parents[1] / 'bridge'


class SupervisorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='gnfl-v5-supervisor-test-')
        cls.root = pathlib.Path(cls.temp.name)
        for name in ['supervisor.py','worker.py','runtime.py','protocol.py','auth.py']:
            shutil.copy2(SOURCE/name, cls.root/name)
        cls.origin = 'chrome-extension://' + 'a'*32
        (cls.root/'doctor_host.json').write_text(json.dumps({'allowed_origins':[cls.origin+'/']}))
        with socket.socket() as sock:
            sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
        code=f"import supervisor; supervisor.MUTEX_NAME='Local\\\\GNFL_v5_test_{port}'; supervisor.PORT_START={port}; supervisor.PORT_END={port}; supervisor.main()"
        cls.proc=subprocess.Popen([sys.executable,'-B','-u','-c',code], cwd=cls.root,
            stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, encoding='utf-8',
            env={**os.environ,'GNFL_V5_HOME':str(cls.root),'PYTHONPATH':str(cls.root)},
            creationflags=0x08000000 if os.name=='nt' else 0)
        cls.url=f'http://127.0.0.1:{port}'
        cls.opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
        deadline=time.monotonic()+15
        while time.monotonic()<deadline:
            if cls.proc.poll() is not None: raise RuntimeError(cls.proc.stderr.read())
            try:
                cls.token=json.loads((cls.root/'data'/'auth.json').read_text())['token']
                if cls.request('/bridge-status')['ok']: return
            except (OSError,ValueError): pass
            time.sleep(.1)
        raise RuntimeError('Supervisor startup timeout')

    @classmethod
    def request(cls,path,body=None,origin=None,token=True):
        headers={'Content-Type':'application/json','X-GNFL-Owner':'integration-tab'}
        if token:headers['Authorization']='Bearer '+cls.token
        if origin:headers['Origin']=origin
        req=urllib.request.Request(cls.url+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
        with cls.opener.open(req,timeout=10) as r:return json.loads(r.read())

    @classmethod
    def tearDownClass(cls):
        try:cls.request('/shutdown',{})
        except Exception:pass
        try:cls.proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            cls.proc.terminate();cls.proc.wait(timeout=5)
        cls.proc.stderr.close();cls.temp.cleanup()

    def wait_job(self,id):
        deadline=time.monotonic()+20
        while time.monotonic()<deadline:
            r=self.request('/jobs/'+id)
            if r['state'] not in ('queued','running'):return r
            time.sleep(.1)
        self.fail('job timeout')

    def test_01_origin_and_auth(self):
        self.assertTrue(self.request('/bridge-status',origin=self.origin)['ok'])
        for origin,token in [('https://evil.example',True),('chrome-extension://'+'b'*32,True),(None,False)]:
            with self.assertRaises(urllib.error.HTTPError) as error:self.request('/bridge-status',origin=origin,token=token)
            self.assertEqual(403,error.exception.code)

    @unittest.skipUnless(os.name=='nt','PowerShell integration is Windows-only')
    def test_02_busy_worker_swap_is_deferred(self):
        self.request('/jobs',{'jobId':'busy','actions':[{'action':'powershell','command':'Start-Sleep -Seconds 2; Write-Output ok','timeout':10}]})
        status=self.request('/bridge-status');self.assertGreater(status['pendingJobs'],0)
        with self.assertRaises(urllib.error.HTTPError) as error:self.request('/hot-swap',{})
        self.assertEqual(409,error.exception.code)
        with self.assertRaises(urllib.error.HTTPError) as error:self.request('/shutdown',{})
        self.assertEqual(409,error.exception.code)
        self.assertTrue(self.wait_job('busy')['result']['ok'])

    def test_03_swap_keeps_completed_job_history(self):
        target=self.root/'one.txt';body={'jobId':'kept','actions':[{'action':'write_file','path':str(target),'content':'x','append':True}]}
        self.request('/jobs',body);self.wait_job('kept')
        before=self.request('/bridge-status')['workerPid'];self.assertTrue(self.request('/hot-swap',{})['ok'])
        self.assertNotEqual(before,self.request('/bridge-status')['workerPid'])
        self.request('/jobs',body);self.wait_job('kept');self.assertEqual('x',target.read_text())

    def test_04_invalid_worker_uses_lkg_with_same_protocol(self):
        (self.root/'worker.py').write_text('invalid python !!!')
        swap=self.request('/hot-swap',{});self.assertTrue(swap['ok']);self.assertIn('lkg',swap['slot'])
        self.request('/jobs',{'jobId':'fallback','actions':[{'action':'file_exists','path':str(self.root)}]})
        self.assertTrue(self.wait_job('fallback')['result']['ok'])


if __name__=='__main__':unittest.main()
