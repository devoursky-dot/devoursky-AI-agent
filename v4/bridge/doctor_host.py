"""
GNFLHS Bridge v4 Self-Healing Doctor & Chrome Native Messaging Host.
- 확장프로그램이 브릿지를 자동 실행·감시·자가복구할 수 있도록 Native Messaging을 제공합니다.
- 18974~18999 동적 포트 풀을 사용하여 다른 브릿지(v2/v3 등)와 포트 충돌 없이 동작합니다.
"""
import argparse, base64, hashlib, json, os, pathlib, shutil, struct, subprocess, sys, time, urllib.request

HOST_NAME = "com.gnflhs.bridge_v4_doctor"
SERVICE_ID = "gnflhs-bridge-v4"
PORT_START, PORT_END = 18974, 18999

BASE_DIR = pathlib.Path(__file__).resolve().parent
EXT_DIR = BASE_DIR.parent / "extension_v4"
SUPERVISOR_PATH = BASE_DIR / "supervisor.py"
WORKER_PATH = BASE_DIR / "worker.py"
LKG_PATH = BASE_DIR / "lkg" / "worker.py"
STATE_PATH = BASE_DIR / "bridge_v4_state.json"
PID_PATH = BASE_DIR / "supervisor.pid"
LOG_PATH = BASE_DIR / "bridge_v4.log"
HOST_JSON_PATH = BASE_DIR / "doctor_host.json"
HOST_CMD_PATH = BASE_DIR / "doctor_host.cmd"

LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def log_line(msg: str):
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    try:
        with LOG_PATH.open("a", encoding="utf-8", errors="replace") as f:
            f.write(f"[{ts}] [doctor] {msg}\n")
    except Exception:
        pass

def compute_extension_origin(folder: pathlib.Path) -> str:
    path_str = str(folder.resolve())
    if len(path_str) >= 2 and path_str[1] == ":":
        path_str = path_str[0].upper() + path_str[1:]
    manifest_path = folder / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8-sig")) if manifest_path.exists() else {}
    if manifest.get("key"):
        material = base64.b64decode(manifest["key"])
    else:
        material = path_str.encode("utf-16-le")
    ext_id = hashlib.sha256(material).hexdigest()[:32].translate(
        str.maketrans("0123456789abcdef", "abcdefghijklmnop")
    )
    return f"chrome-extension://{ext_id}/"

def register_native_host(extra_ids=None):
    import winreg
    py_exe = pathlib.Path(sys.executable).resolve()
    if py_exe.name.lower() == "pythonw.exe":
        py_exe = py_exe.with_name("python.exe")
    if not py_exe.is_file():
        raise FileNotFoundError(f"python.exe not found: {py_exe}")

    origins = [compute_extension_origin(EXT_DIR)]
    for eid in (extra_ids or []):
        eid = str(eid).strip().replace("chrome-extension://", "").strip("/")
        if eid:
            o = f"chrome-extension://{eid}/"
            if o not in origins:
                origins.append(o)

    py_cmd = str(py_exe).replace("%", "%%")
    HOST_CMD_PATH.write_text(
        "@echo off\r\n"
        "setlocal DisableDelayedExpansion\r\n"
        "chcp 65001 >nul\r\n"
        f'"{py_cmd}" -B "%~dp0doctor_host.py" --native %*\r\n',
        encoding="utf-8",
    )
    manifest_obj = {
        "name": HOST_NAME,
        "description": "GNFLHS Bridge v4 Self-Healing Doctor",
        "path": str(HOST_CMD_PATH),
        "type": "stdio",
        "allowed_origins": origins,
    }
    HOST_JSON_PATH.write_text(json.dumps(manifest_obj, ensure_ascii=True, indent=2), encoding="ascii")

    reg_paths = [
        rf"SOFTWARE\Google\Chrome\NativeMessagingHosts\{HOST_NAME}",
        rf"SOFTWARE\Microsoft\Edge\NativeMessagingHosts\{HOST_NAME}",
    ]
    registered = []
    for rp in reg_paths:
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, rp, 0, winreg.KEY_SET_VALUE | view) as key:
                    winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(HOST_JSON_PATH))
                registered.append(f"HKCU\\{rp} (view={view})")
            except Exception as e:
                log_line(f"registry write warning ({rp}, {view}): {e}")

    return {
        "ok": True,
        "hostName": HOST_NAME,
        "manifestPath": str(HOST_JSON_PATH),
        "launcherPath": str(HOST_CMD_PATH),
        "allowedOrigins": origins,
        "registered": registered,
    }

def read_state() -> dict:
    try:
        if STATE_PATH.exists():
            return json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except Exception:
        pass
    return {}

def probe_v4(port: int, timeout: float = 1.0):
    try:
        with LOCAL_OPENER.open(f"http://127.0.0.1:{port}/bridge-status", timeout=timeout) as r:
            if r.status == 200:
                data = json.loads(r.read().decode("utf-8", errors="replace"))
                if data.get("ok") and data.get("service") == SERVICE_ID:
                    return data
    except Exception:
        pass
    return None

def find_live_v4():
    st = read_state()
    state_port = st.get("port")
    if isinstance(state_port, int) and PORT_START <= state_port <= PORT_END:
        hit = probe_v4(state_port, timeout=1.2)
        if hit:
            return hit
    # 상태 파일이 없거나 포트가 이동했을 때 빠른 범위 스캔
    for p in range(PORT_START, min(PORT_START + 12, PORT_END + 1)):
        if p == state_port:
            continue
        hit = probe_v4(p, timeout=0.35)
        if hit:
            return hit
    return None

def kill_pid(pid: int):
    if not pid or pid == os.getpid():
        return
    flags = 0x08000000 if os.name == "nt" else 0
    try:
        # PID 재사용으로 다른 앱을 종료하지 않도록 python 프로세스인지 먼저 확인
        chk = subprocess.run(
            ["tasklist", "/FI", f"PID eq {int(pid)}", "/FO", "CSV", "/NH"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=3,
            creationflags=flags,
        )
        if "python" not in (chk.stdout or "").lower():
            return
        subprocess.run(
            ["taskkill", "/F", "/PID", str(int(pid))],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
            creationflags=flags,
        )
    except Exception:
        pass

def stop_v4_processes(notes: list):
    # 1. 정상 종료 API 시도
    live = find_live_v4()
    if live and live.get("supervisorPort"):
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{live['supervisorPort']}/shutdown",
                data=b"{}",
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with LOCAL_OPENER.open(req, timeout=1.5):
                pass
            notes.append(f"기존 v4 브릿지(포트 {live['supervisorPort']}) 정상 종료 요청")
            time.sleep(0.5)
        except Exception:
            pass

    # 2. v4가 기록한 PID(supervisor + worker)만 안전하게 정리 (다른 v2/v3 브릿지는 건드리지 않음)
    pids = set()
    st = read_state()
    for k in ("workerPid", "pid"):
        v = st.get(k)
        if isinstance(v, int) and v > 0:
            pids.add(v)
    if live:
        for k in ("workerPid", "supervisorPid"):
            v = live.get(k)
            if isinstance(v, int) and v > 0:
                pids.add(v)
    if PID_PATH.exists():
        try:
            txt = PID_PATH.read_text(encoding="utf-8").strip()
            if txt.isdigit():
                pids.add(int(txt))
        except Exception:
            pass

    for pid in pids:
        kill_pid(pid)
    if pids:
        time.sleep(0.4)

def verify_or_repair_scripts(notes: list):
    py_exe = pathlib.Path(sys.executable).resolve()
    if py_exe.name.lower() == "pythonw.exe":
        py_exe = py_exe.with_name("python.exe")

    flags = 0x08000000 if os.name == "nt" else 0
    chk_w = subprocess.run([str(py_exe), "-m", "py_compile", str(WORKER_PATH)], capture_output=True, text=True, creationflags=flags)
    if chk_w.returncode != 0:
        if LKG_PATH.exists():
            chk_lkg = subprocess.run([str(py_exe), "-m", "py_compile", str(LKG_PATH)], capture_output=True, text=True, creationflags=flags)
            if chk_lkg.returncode == 0:
                shutil.copy2(LKG_PATH, WORKER_PATH)
                notes.append("worker.py 문법 손상 감지 → LKG 정상 백업으로 자동 복구 완료")
                log_line("Restored worker.py from LKG")
            else:
                raise RuntimeError(f"worker.py 및 LKG 모두 손상됨: {chk_w.stderr.strip()}")
        else:
            raise RuntimeError(f"worker.py 문법 오류: {chk_w.stderr.strip()}")

    chk_s = subprocess.run([str(py_exe), "-m", "py_compile", str(SUPERVISOR_PATH)], capture_output=True, text=True, creationflags=flags)
    if chk_s.returncode != 0:
        raise RuntimeError(f"supervisor.py 문법 오류: {chk_s.stderr.strip()}")

def spawn_supervisor(notes: list):
    py_exe = pathlib.Path(sys.executable).resolve()
    pyw_exe = py_exe.with_name("pythonw.exe")
    exe = str(pyw_exe) if pyw_exe.exists() else str(py_exe)

    # 이전 state timestamp 기록 (새 프로세스가 파일을 갱신했는지 구분)
    base_flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
    breakaway_flags = base_flags | 0x01000000  # + CREATE_BREAKAWAY_FROM_JOB

    try:
        subprocess.Popen(
            [exe, "-u", str(SUPERVISOR_PATH)],
            cwd=str(BASE_DIR),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=breakaway_flags,
        )
    except OSError:
        subprocess.Popen(
            [exe, "-u", str(SUPERVISOR_PATH)],
            cwd=str(BASE_DIR),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=base_flags,
        )

    deadline = time.time() + 9.0
    while time.time() < deadline:
        time.sleep(0.35)
        live = find_live_v4()
        if live:
            port = live["supervisorPort"]
            if port != PORT_START:
                notes.append(f"포트 {PORT_START} 충돌 감지 → 빈 포트 {port}로 자동 회피 실행")
            else:
                notes.append(f"v4 브릿지 정상 기동 (포트 {port}, 슬롯 {live.get('slot')})")
            return live

    raise RuntimeError("브릿지 실행 후 9초 내 응답 없음 (bridge_v4.log 확인 필요)")

def run_sanity_exec(port: int) -> bool:
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/exec",
            data=json.dumps({"actions": [{"action": "list_monitors"}]}).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with LOCAL_OPENER.open(req, timeout=5) as r:
            d = json.loads(r.read().decode("utf-8", errors="replace"))
            return bool(d.get("ok") and d.get("results", [{}])[0].get("result", {}).get("ok"))
    except Exception:
        return False

def handle_command(req: dict) -> dict:
    cmd = str(req.get("cmd") or "ensure").strip().lower()
    notes = []
    log_line(f"handle_command: {cmd}")

    if cmd == "status":
        live = find_live_v4()
        if live:
            return {"ok": True, "running": True, "port": live["supervisorPort"], "status": live}
        return {"ok": True, "running": False, "port": None, "status": None}

    if cmd == "stop":
        stop_v4_processes(notes)
        return {"ok": True, "action": "stopped", "notes": notes}

    if cmd == "ensure":
        live = find_live_v4()
        if live and run_sanity_exec(live["supervisorPort"]):
            return {
                "ok": True,
                "action": "already_running",
                "port": live["supervisorPort"],
                "version": live.get("version"),
                "slot": live.get("slot"),
                "workerPort": live.get("workerPort"),
                "notes": [f"v4 브릿지 정상 동작 중 (포트 {live['supervisorPort']})"],
            }
        # 응답이 없거나 좀비 상태면 정리 후 기동
        if live:
            notes.append("브릿지 응답 이상 감지 → 자동 재시작 진행")
            stop_v4_processes(notes)
        else:
            # 잔여 좀비 v4 프로세스만 정리
            stop_v4_processes(notes)
        verify_or_repair_scripts(notes)
        started = spawn_supervisor(notes)
        return {
            "ok": True,
            "action": "started",
            "port": started["supervisorPort"],
            "version": started.get("version"),
            "slot": started.get("slot"),
            "workerPort": started.get("workerPort"),
            "notes": notes,
        }

    if cmd == "heal":
        prev_port = read_state().get("port")
        stop_v4_processes(notes)
        verify_or_repair_scripts(notes)
        started = spawn_supervisor(notes)
        sanity = run_sanity_exec(started["supervisorPort"])
        if sanity:
            notes.append("자가진단(list_monitors) 통과")
        else:
            notes.append("경고: 브릿지는 실행되었으나 자가진단 응답 지연")
        return {
            "ok": True,
            "action": "healed",
            "previousPort": prev_port,
            "port": started["supervisorPort"],
            "version": started.get("version"),
            "slot": started.get("slot"),
            "workerPort": started.get("workerPort"),
            "sanityOk": sanity,
            "notes": notes,
        }

    return {"ok": False, "error": f"Unknown doctor command: {cmd}"}

def native_reply(obj: dict):
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(raw)) + raw)
    sys.stdout.buffer.flush()

def run_native_mode():
    try:
        hdr = sys.stdin.buffer.read(4)
        if len(hdr) != 4:
            return
        size, = struct.unpack("<I", hdr)
        if size <= 0 or size > 65536:
            native_reply({"ok": False, "error": "Invalid message size"})
            return
        body = sys.stdin.buffer.read(size)
        req = json.loads(body.decode("utf-8", errors="replace"))
        res = handle_command(req if isinstance(req, dict) else {})
        native_reply(res)
    except Exception as e:
        log_line(f"native_mode error: {e}")
        native_reply({"ok": False, "error": str(e)})

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--native", action="store_true")
    parser.add_argument("--register", action="store_true")
    parser.add_argument("--extra-id", action="append", default=[])
    parser.add_argument("--cmd", choices=["status", "ensure", "heal", "stop"])
    args, _unknown = parser.parse_known_args()

    if args.native:
        run_native_mode()
        return

    if args.register:
        res = register_native_host(args.extra_id)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        if not args.cmd:
            return

    if args.cmd:
        res = handle_command({"cmd": args.cmd})
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return

    # 인자 없이 직접 실행 시 등록 + ensure
    reg = register_native_host()
    res = handle_command({"cmd": "ensure"})
    print(json.dumps({"register": reg, "bridge": res}, ensure_ascii=False, indent=2))

if __name__ == "__main__":
    main()
