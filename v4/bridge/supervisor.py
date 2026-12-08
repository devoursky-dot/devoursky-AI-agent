import ctypes, json, os, pathlib, queue, shutil, socket, subprocess, sys, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT_START, PORT_END = 18974, 18999
SERVICE_ID = "gnflhs-bridge-v4"
SUPERVISOR_VERSION = "4.5.0"
MUTEX_NAME = "Global\\GNFLHS_Bridge_v4_Supervisor"
BASE_DIR = pathlib.Path(__file__).resolve().parent
WORKER_PATH, LKG_PATH = BASE_DIR / "worker.py", BASE_DIR / "lkg" / "worker.py"
PID_PATH = BASE_DIR / "supervisor.pid"
STATE_PATH = BASE_DIR / "bridge_v4_state.json"
LOG_PATH = BASE_DIR / "bridge_v4.log"
LOG_LOCK = threading.Lock()
_MUTEX_HANDLE = None
ACTIVE_SERVER = None
ACTIVE_PORT = PORT_START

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
    h = k32.CreateMutexW(None, True, MUTEX_NAME)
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
        tmp = STATE_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(STATE_PATH)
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

    def _health_check(self, port: int, timeout: float = 1.5):
        try:
            with LOCAL_OPENER.open(f"http://127.0.0.1:{port}/health", timeout=timeout) as r:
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
            if ok:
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
            next_slot = "green" if self.active_slot.startswith("blue") else "blue"
            try:
                proc, port, ver = self._spawn_worker(WORKER_PATH)
                LKG_PATH.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(WORKER_PATH, LKG_PATH)
            except Exception as e:
                log_line(f"[supervisor] worker spawn failed: {e}")
                if allow_lkg_fallback and LKG_PATH.exists():
                    proc, port, ver = self._spawn_worker(LKG_PATH)
                    next_slot += "-lkg"
                else:
                    raise e
            old_proc = self.active_proc
            self.active_proc, self.active_port, self.active_slot, self.active_version = proc, port, next_slot, ver
            log_line(f"[supervisor] swapped -> slot={next_slot} port={port} pid={proc.pid} ver={ver}")
            write_state()
            if old_proc and old_proc.poll() is None:
                threading.Thread(target=self._graceful_stop, args=(old_proc,), daemon=True).start()
            return {"ok": True, "slot": self.active_slot, "workerPort": self.active_port, "pid": proc.pid, "version": ver}

    def _graceful_stop(self, proc):
        time.sleep(1.5)
        self._kill_now(proc)

    def ensure_alive(self, check_http=False):
        dead = self.active_proc is None or self.active_proc.poll() is not None or not self.active_port
        if not dead and check_http:
            ok, hdata = self._health_check(self.active_port, timeout=1.5)
            if ok and hdata and hdata.get("version"):
                self.active_version = str(hdata["version"])
            elif not ok:
                log_line(f"[supervisor] worker healthcheck failed on port {self.active_port}, auto-healing")
                dead = True
        if dead:
            self.start_or_swap(allow_lkg_fallback=True)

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
    def log_message(self, format, *args):
        pass

    def _is_origin_allowed(self):
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return True
        return origin.startswith("chrome-extension://")

    def _cors(self):
        origin = (self.headers.get("Origin") or "").strip()
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-GNFL-Client")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send(self, code: int, obj: dict):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def _send_raw(self, code: int, body: bytes):
        try:
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def do_OPTIONS(self):
        if not self._is_origin_allowed():
            return self._send(403, {"ok": False, "error": "Forbidden Origin"})
        try:
            self.send_response(204)
            self._cors()
            self.end_headers()
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            pass

    def do_GET(self):
        if not self._is_origin_allowed():
            return self._send(403, {"ok": False, "error": "Forbidden Origin"})
        if self.path == "/bridge-status":
            try:
                MANAGER.ensure_alive(check_http=True)
                return self._send(200, {
                    "ok": True,
                    "service": SERVICE_ID,
                    "version": MANAGER.active_version,
                    "supervisorVersion": SUPERVISOR_VERSION,
                    "supervisorPort": ACTIVE_PORT,
                    "supervisorPid": os.getpid(),
                    "slot": MANAGER.active_slot,
                    "workerPort": MANAGER.active_port,
                    "workerPid": MANAGER.active_proc.pid if MANAGER.active_proc else None,
                })
            except Exception as e:
                log_line(f"[supervisor] /bridge-status error: {e}")
                return self._send(500, {"ok": False, "service": SERVICE_ID, "error": str(e)})
        return self._send(404, {"ok": False, "error": "Not Found"})

    def do_POST(self):
        if not self._is_origin_allowed():
            return self._send(403, {"ok": False, "error": "Forbidden Origin"})
        if self.path == "/shutdown":
            self._send(200, {"ok": True, "service": SERVICE_ID, "shuttingDown": True})
            if ACTIVE_SERVER is not None:
                threading.Thread(target=ACTIVE_SERVER.shutdown, daemon=True).start()
            return
        if self.path == "/hot-swap":
            try:
                return self._send(200, MANAGER.start_or_swap(allow_lkg_fallback=True))
            except Exception as e:
                log_line(f"[supervisor] /hot-swap error: {e}")
                return self._send(500, {"ok": False, "error": str(e)})
        if self.path == "/exec":
            try:
                MANAGER.ensure_alive(check_http=False)
            except Exception as e:
                return self._send(503, {"ok": False, "error": f"Worker unavailable: {e}"})
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req = urllib.request.Request(
                f"http://127.0.0.1:{MANAGER.active_port}/exec",
                data=raw,
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            try:
                with LOCAL_OPENER.open(req, timeout=135) as r:
                    out = r.read()
                return self._send_raw(r.status, out)
            except urllib.error.HTTPError as he:
                body = he.read() or json.dumps({"ok": False, "error": f"Worker HTTP {he.code}"}).encode("utf-8")
                return self._send_raw(he.code, body)
            except Exception as e:
                log_line(f"[supervisor] /exec transport error: {e}")
                try:
                    MANAGER.start_or_swap(allow_lkg_fallback=True)
                except Exception as he:
                    log_line(f"[supervisor] auto-heal failed: {he}")
                return self._send(502, {"ok": False, "error": f"Worker proxy error (auto-healed): {e}"})
        return self._send(404, {"ok": False, "error": "Not Found"})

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
        print("[v4] Supervisor already running. Exiting cleanly.")
        sys.exit(0)
    PID_PATH.write_text(str(os.getpid()), encoding="utf-8")
    log_line(f"[supervisor] starting v{SUPERVISOR_VERSION} pid={os.getpid()}")

    # 포트 충돌 회피: 18974가 다른 프로그램에 점유되어 있으면 18975~18999 중 빈 포트 자동 바인딩
    srv, bound_port = bind_free_port(PORT_START, PORT_END)
    ACTIVE_SERVER = srv
    ACTIVE_PORT = bound_port

    info = MANAGER.start_or_swap(allow_lkg_fallback=True)
    write_state()
    threading.Thread(target=watchdog_loop, daemon=True).start()
    log_line(f"[supervisor] listening on http://{HOST}:{ACTIVE_PORT} -> {info}")
    print(f"[v4] Supervisor listening on http://{HOST}:{ACTIVE_PORT} -> {info}", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        MANAGER.stop_all()
        srv.server_close()

if __name__ == "__main__":
    main()
