import ctypes, json, os, pathlib, queue, shutil, socket, subprocess, sys, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac, secrets
from urllib.parse import urlsplit
from auth import credentials, allowed_origins
from protocol import MAX_BODY, atomic_write
TOKEN = credentials()["token"]
WORKER_TOKEN = secrets.token_urlsafe(48)

HOST = "127.0.0.1"
PORT_START, PORT_END = 19074, 19099
SERVICE_ID = "gnflhs-bridge-v5"
SUPERVISOR_VERSION = "5.2.0"
MUTEX_NAME = "Global\\GNFLHS_Bridge_v5_Supervisor"
BASE_DIR = pathlib.Path(__file__).resolve().parent
WORKER_PATH, LKG_PATH = BASE_DIR / "worker.py", BASE_DIR / "lkg" / "worker.py"
PID_PATH = BASE_DIR / "supervisor.pid"
STATE_PATH = BASE_DIR / "bridge_v5_state.json"
LOG_PATH = BASE_DIR / "bridge_v5.log"
LOG_LOCK = threading.Lock()
_MUTEX_HANDLE = None
ACTIVE_SERVER = None
ACTIVE_PORT = PORT_START
STOPPING = False

# Windows 시스템 프록시 우회 (127.0.0.1 통신 지연/실패 방지)
LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def log_line(msg: str):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}\n"
    with LOG_LOCK:
        try:
            if LOG_PATH.exists() and LOG_PATH.stat().st_size > 512 * 1024:
                tail = LOG_PATH.read_bytes()[-128 * 1024:]
                LOG_PATH.write_bytes(tail)
            with LOG_PATH.open("a", encoding="utf-8", errors="replace") as f:
                f.write(line)
        except Exception:
            pass

def acquire_global_mutex():
    if os.name != "nt":
        return None
    k32 = ctypes.windll.kernel32
    k32.CreateMutexW.restype = ctypes.c_void_p
    k32.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    h = k32.CreateMutexW(None, True, MUTEX_NAME)
    if not h:
        raise ctypes.WinError()
    return False if k32.GetLastError() == 183 else h

def write_state():
    data = {
        "service": SERVICE_ID,
        "version": MANAGER.active_version,
        "supervisorVersion": SUPERVISOR_VERSION,
        "host": HOST,
        "port": ACTIVE_PORT,
        "pid": os.getpid(),
        "slot": MANAGER.active_slot,
        "workerPort": MANAGER.active_port,
        "workerPid": MANAGER.active_proc.pid if MANAGER.active_proc else None,
        "updatedAt": time.time(),
    }
    try:
        atomic_write(STATE_PATH, json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"))
    except Exception as e:
        log_line(f"[supervisor] write_state error: {e}")

def _drain_stream(stream, label: str, ready_queue=None):
    try:
        for line in iter(stream.readline, ""):
            s = line.strip()
            if not s:
                continue
            if ready_queue is not None:
                try:
                    info = json.loads(s)
                    if isinstance(info, dict) and info.get("ready") and info.get("port"):
                        ready_queue.put(info)
                        ready_queue = None
                        continue
                except Exception:
                    pass
            log_line(f"[{label}] {s}")
    except Exception:
        pass
    finally:
        try:
            stream.close()
        except Exception:
            pass

class BlueGreenManager:
    def __init__(self):
        self.lock = threading.Lock()
        self.active_proc = None
        self.active_port = None
        self.active_slot = "none"
        self.active_version = SUPERVISOR_VERSION
        self._swap_scheduled = False

    def _health_check(self, port: int, timeout: float = 1.5):
        try:
            req = urllib.request.Request(f"http://127.0.0.1:{port}/health", headers={"Authorization": "Bearer " + WORKER_TOKEN})
            with LOCAL_OPENER.open(req, timeout=timeout) as r:
                if r.status == 200:
                    data = json.loads(r.read().decode("utf-8", errors="replace"))
                    return True, data
        except Exception:
            pass
        return False, None

    def _spawn_worker(self, script_path: pathlib.Path):
        chk = subprocess.run([sys.executable, "-m", "py_compile", str(script_path)], capture_output=True, text=True)
        if chk.returncode != 0:
            raise RuntimeError(f"Syntax error: {chk.stderr.strip()}")
        creationflags = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW
        proc = subprocess.Popen(
            [sys.executable, "-u", str(script_path)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
            cwd=str(BASE_DIR),
            env={**os.environ, "GNFL_V5_HOME": str(BASE_DIR), "GNFL_V5_WORKER_TOKEN": WORKER_TOKEN, "PYTHONPATH": str(BASE_DIR)},
        )
        ready_q = queue.Queue(maxsize=1)
        threading.Thread(target=_drain_stream, args=(proc.stdout, f"worker:{proc.pid}:out", ready_q), daemon=True).start()
        threading.Thread(target=_drain_stream, args=(proc.stderr, f"worker:{proc.pid}:err", None), daemon=True).start()

        deadline = time.time() + 8.0
        ready_info = None
        while time.time() < deadline:
            try:
                ready_info = ready_q.get(timeout=0.2)
                break
            except queue.Empty:
                if proc.poll() is not None:
                    raise RuntimeError(f"Worker exited prematurely (code={proc.returncode})")

        if not ready_info or not ready_info.get("port"):
            self._kill_now(proc)
            raise RuntimeError("Worker did not emit ready port within timeout")

        port = int(ready_info["port"])
        ver = str(ready_info.get("version") or SUPERVISOR_VERSION)
        for _ in range(12):
            ok, hdata = self._health_check(port, timeout=1.0)
            if ok and hdata.get("protocol") == 1 and str(hdata.get("version", "")).startswith("5."):
                if hdata and hdata.get("version"):
                    ver = str(hdata["version"])
                return proc, port, ver
            time.sleep(0.15)
        self._kill_now(proc)
        raise RuntimeError("Worker healthcheck failed")

    def _kill_now(self, proc):
        try:
            proc.terminate()
            proc.wait(timeout=2.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def start_or_swap(self, allow_lkg_fallback=True):
        with self.lock:
            if self.active_proc and self.active_proc.poll() is None:
                healthy, status = self._health_check(self.active_port)
                if not healthy or status.get("pendingJobs", 0):
                    raise RuntimeError("Worker busy or state uncertain; swap deferred. No running job was terminated.")
            next_slot = "green" if self.active_slot.startswith("blue") else "blue"
            try:
                proc, port, ver = self._spawn_worker(WORKER_PATH)
            except Exception as e:
                log_line(f"[supervisor] worker spawn failed: {e}")
                if allow_lkg_fallback and LKG_PATH.exists():
                    proc, port, ver = self._spawn_worker(LKG_PATH)
                    next_slot += "-lkg"
                else:
                    raise e
            if '-lkg' not in next_slot:
                try:
                    LKG_PATH.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(WORKER_PATH, LKG_PATH)
                except OSError as e:
                    log_line(f'[supervisor] backup update failed; keeping healthy worker: {e}')
            old_proc = self.active_proc
            self.active_proc, self.active_port, self.active_slot, self.active_version = proc, port, next_slot, ver
            log_line(f"[supervisor] swapped -> slot={next_slot} port={port} pid={proc.pid} ver={ver}")
            write_state()
            if old_proc and old_proc.poll() is None:
                self._kill_now(old_proc)  # Requests were drained while holding the routing lock.
            return {"ok": True, "slot": self.active_slot, "workerPort": self.active_port, "pid": proc.pid, "version": ver}

    def ensure_alive(self, check_http=False):
        dead = self.active_proc is None or self.active_proc.poll() is not None or not self.active_port
        if not dead and check_http:
            ok, hdata = self._health_check(self.active_port, timeout=1.5)
            if ok and hdata and hdata.get("version"):
                self.active_version = str(hdata["version"])
            elif not ok:
                log_line(f"[supervisor] worker healthcheck failed on port {self.active_port}; execution state uncertain, automatic replacement deferred")
                return
        if dead:
            self.start_or_swap(allow_lkg_fallback=True)

    def schedule_swap_when_idle(self, timeout_sec: float = 60.0):
        with self.lock:
            if self._swap_scheduled:
                return {"ok": True, "scheduled": True, "alreadyScheduled": True}
            self._swap_scheduled = True
        def _wait_and_swap():
            try:
                deadline = time.time() + max(5.0, float(timeout_sec))
                while time.time() < deadline and not STOPPING:
                    with self.lock:
                        proc = self.active_proc
                        port = self.active_port
                    if not proc or proc.poll() is not None or not port:
                        break
                    healthy, status = self._health_check(port, timeout=1.5)
                    if healthy and status and status.get("pendingJobs", 0) == 0:
                        try:
                            self.start_or_swap()
                            log_line("[supervisor] deferred idle hot-swap completed")
                        except Exception as e:
                            log_line(f"[supervisor] deferred idle hot-swap failed: {e}")
                        return
                    time.sleep(0.5)
                log_line("[supervisor] deferred idle hot-swap timed out waiting for idle worker")
            finally:
                with self.lock:
                    self._swap_scheduled = False
        threading.Thread(target=_wait_and_swap, daemon=True).start()
        return {"ok": True, "scheduled": True, "message": "Swap scheduled for when worker becomes idle"}

    def stop_all(self):
        if self.active_proc and self.active_proc.poll() is None:
            self._kill_now(self.active_proc)

MANAGER = BlueGreenManager()

class ExclusiveHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True
    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

def bind_free_port(preferred_start=PORT_START, port_end=PORT_END):
    last_err = None
    for port in range(preferred_start, port_end + 1):
        try:
            srv = ExclusiveHTTPServer((HOST, port), ProxyHandler)
            return srv, port
        except OSError as e:
            last_err = e
            log_line(f"[supervisor] port {port} in use ({e}), trying next port")
    raise RuntimeError(f"No free port available in {preferred_start}-{port_end}: {last_err}")

class ProxyHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def permitted(self):
        origin = self.headers.get('Origin', '').rstrip('/')
        if origin and origin not in allowed_origins():
            return False
        return hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + TOKEN)

    def send(self, code, value):
        body = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_raw(code, body)

    def send_raw(self, code, body):
        try:
            self.send_response(code)
            origin = self.headers.get('Origin', '').rstrip('/')
            if origin in allowed_origins():
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Vary', 'Origin')
            self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-GNFL-Client, X-GNFL-Owner')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def do_OPTIONS(self):
        origin = self.headers.get('Origin', '').rstrip('/')
        return self.send(200 if origin in allowed_origins() else 403, {})

    def forward(self, body=None):
        try:
            headers = {'Authorization': 'Bearer ' + WORKER_TOKEN, 'Content-Type': 'application/json',
                       'X-GNFL-Owner': self.headers.get('X-GNFL-Owner', '')}
            if body is not None:
                # Serialize job submissions against swaps; POST /jobs is a fast SQLite insert.
                with MANAGER.lock:
                    if STOPPING or not MANAGER.active_proc or MANAGER.active_proc.poll() is not None:
                        return self.send(503, {'ok': False, 'error': 'Worker restarting; query the same job ID'})
                    req = urllib.request.Request(f'http://127.0.0.1:{MANAGER.active_port}{self.path}', data=body, headers=headers)
                    with LOCAL_OPENER.open(req, timeout=10) as r:
                        data = r.read()
                        code = r.status
            else:
                # Read-only GET requests (status/jobs/artifacts) release lock before HTTP I/O.
                with MANAGER.lock:
                    if STOPPING or not MANAGER.active_proc or MANAGER.active_proc.poll() is not None:
                        return self.send(503, {'ok': False, 'error': 'Worker restarting; query the same job ID'})
                    port = MANAGER.active_port
                req = urllib.request.Request(f'http://127.0.0.1:{port}{self.path}', headers=headers)
                with LOCAL_OPENER.open(req, timeout=10) as r:
                    data = r.read()
                    code = r.status
            self.send_raw(code, data)
        except urllib.error.HTTPError as e:
            self.send_raw(e.code, e.read())
        except Exception as e:
            # Transport failure does NOT imply the operation failed. Never replay.
            self.send(502, {'ok': False, 'error': str(e), 'uncertain': True})

    def do_GET(self):
        if not self.permitted():
            return self.send(403, {'ok': False, 'error': 'Pairing required'})
        if self.path == '/bridge-status':
            healthy, status = MANAGER._health_check(MANAGER.active_port) if MANAGER.active_port else (False, {})
            return self.send(200, {'ok': healthy, 'service': SERVICE_ID, 'version': MANAGER.active_version,
                'supervisorVersion': SUPERVISOR_VERSION, 'supervisorPort': ACTIVE_PORT,
                'supervisorPid': os.getpid(), 'workerPort': MANAGER.active_port,
                'workerPid': MANAGER.active_proc.pid if MANAGER.active_proc else None,
                'slot': MANAGER.active_slot, 'activeTask': (status or {}).get('activeTask'),
                'pendingJobs': (status or {}).get('pendingJobs', 0)})
        if self.path == '/capture-pending' or urlsplit(self.path).path.startswith(('/jobs/', '/artifacts/', '/artifact-path/')):
            return self.forward()
        self.send(404, {'ok': False, 'error': 'Not found'})

    def do_POST(self):
        if not self.permitted():
            return self.send(403, {'ok': False, 'error': 'Pairing required'})
        if urlsplit(self.path).path == '/hot-swap':
            try:
                if 'whenIdle=1' in self.path:
                    return self.send(200, MANAGER.schedule_swap_when_idle())
                return self.send(200, MANAGER.start_or_swap())
            except Exception as e:
                return self.send(409, {'ok': False, 'error': str(e)})
        if self.path == '/shutdown':
            global STOPPING
            with MANAGER.lock:
                healthy, status = MANAGER._health_check(MANAGER.active_port)
                if not healthy or status.get('pendingJobs', 0):
                    return self.send(409, {'ok': False, 'error': 'Busy or uncertain; shutdown deferred'})
                STOPPING = True
                self.send(200, {'ok': True})
                threading.Thread(target=ACTIVE_SERVER.shutdown, daemon=True).start()
            return
        if self.path == '/jobs':
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= MAX_BODY:
                    return self.send(413, {'ok': False, 'error': 'Request size limit'})
                return self.forward(self.rfile.read(length))
            except Exception as e:
                return self.send(400, {'ok': False, 'error': str(e)})
        self.send(404, {'ok': False, 'error': 'Use POST /jobs'})

def watchdog_loop():
    while True:
        time.sleep(5)
        try:
            MANAGER.ensure_alive(check_http=True)
        except Exception as e:
            log_line(f"[watchdog] error: {e}")

def main():
    global _MUTEX_HANDLE, ACTIVE_SERVER, ACTIVE_PORT
    _MUTEX_HANDLE = acquire_global_mutex()
    if _MUTEX_HANDLE is False:
        print("[v5] Supervisor already running. Exiting cleanly.")
        sys.exit(0)
    PID_PATH.write_text(str(os.getpid()), encoding="utf-8")
    log_line(f"[supervisor] starting v{SUPERVISOR_VERSION} pid={os.getpid()}")

    # 포트 충돌 회피: 19074가 다른 프로그램에 점유되어 있으면 18975~19099 중 빈 포트 자동 바인딩
    srv, bound_port = bind_free_port(PORT_START, PORT_END)
    ACTIVE_SERVER = srv
    ACTIVE_PORT = bound_port

    info = MANAGER.start_or_swap(allow_lkg_fallback=True)
    write_state()
    threading.Thread(target=watchdog_loop, daemon=True).start()
    log_line(f"[supervisor] listening on http://{HOST}:{ACTIVE_PORT} -> {info}")
    print(f"[v5] Supervisor listening on http://{HOST}:{ACTIVE_PORT} -> {info}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        MANAGER.stop_all()
        srv.server_close()

if __name__ == "__main__":
    main()
