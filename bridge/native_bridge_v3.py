"""Native Messaging host for v3.0 Canary (start/stop local_bridge_v2.py on port 18971)."""
import base64, hashlib, json, os, socket, struct, subprocess, sys, time, winreg
from pathlib import Path

HOME = Path(__file__).resolve().parent
HOST_NAME = "com.gnflhs.bridge_v3"
REG_KEY = r"SOFTWARE\Google\Chrome\NativeMessagingHosts\\" + HOST_NAME
HOST_MANIFEST = HOME / "native-host-v3.json"
HOST_LAUNCHER = HOME / "native-host-v3.cmd"
BRIDGE_V2 = HOME / "local_bridge_v2.py"
PID_FILE = HOME / "bridge_v2_18971.pid"
PORT = 18971

def extension_origin(folder):
    path = str(folder.resolve())
    if len(path) >= 2 and path[1] == ":":
        path = path[0].upper() + path[1:]
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8-sig"))
    material = base64.b64decode(manifest["key"]) if manifest.get("key") else path.encode("utf-16-le")
    identifier = hashlib.sha256(material).hexdigest()[:32].translate(
        str.maketrans("0123456789abcdef", "abcdefghijklmnop"))
    return f"chrome-extension://{identifier}/"

def register(extension_folder, interpreter):
    interpreter = Path(interpreter).resolve()
    if interpreter.name.lower() == "pythonw.exe":
        interpreter = interpreter.with_name("python.exe")
    origin = extension_origin(Path(extension_folder))
    python = str(interpreter).replace("%", "%%")
    config = {
        "name": HOST_NAME,
        "description": "GNFLHS Canary v3 local bridge connector (port 18971)",
        "path": str(HOST_LAUNCHER),
        "type": "stdio",
        "allowed_origins": [origin],
    }
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, REG_KEY, 0, winreg.KEY_SET_VALUE | winreg.KEY_WOW64_32KEY) as key:
        HOST_LAUNCHER.write_text(f'@echo off\nsetlocal DisableDelayedExpansion\nchcp 65001 >nul\n"{python}" -B "%~dp0native_bridge_v3.py" "%~1"\n', encoding="utf-8")
        HOST_MANIFEST.write_text(json.dumps(config, ensure_ascii=True), encoding="ascii")
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(HOST_MANIFEST))
    return origin

def is_port_open(port=PORT):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.25):
            return True
    except OSError:
        return False

def ensure_v2_bridge():
    if is_port_open(PORT):
        return True
    pyw = Path(sys.executable).with_name("pythonw.exe")
    exe = str(pyw if pyw.is_file() else sys.executable)
    env = os.environ.copy()
    env["AI_AGENT_BRIDGE_PORT"] = str(PORT)
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) | getattr(subprocess, "DETACHED_PROCESS", 0)
    logf = open(str(HOME / "bridge_v2.log"), "a", encoding="utf-8")
    p = subprocess.Popen([exe, "-B", str(BRIDGE_V2)], cwd=str(HOME), env=env, stdout=logf, stderr=logf, creationflags=flags)
    try:
        PID_FILE.write_text(str(p.pid), encoding="ascii")
    except Exception:
        pass
    for _ in range(25):
        if is_port_open(PORT):
            return True
        time.sleep(0.1)
    return is_port_open(PORT)

def stop_v2_bridge():
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if PID_FILE.is_file():
        try:
            pid = int(PID_FILE.read_text(encoding="ascii").strip())
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True, creationflags=flags)
        except Exception:
            pass
        try:
            PID_FILE.unlink(missing_ok=True)
        except Exception:
            pass
    if is_port_open(PORT):
        ps_cmd = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'local_bridge_v2.py' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
        subprocess.run(["powershell", "-NoProfile", "-Command", ps_cmd], capture_output=True, creationflags=flags)
    for _ in range(15):
        if not is_port_open(PORT):
            return True
        time.sleep(0.1)
    return not is_port_open(PORT)

def reply(message):
    data = json.dumps(message).encode("ascii")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()

def run():
    allowed = json.loads(HOST_MANIFEST.read_text(encoding="ascii"))["allowed_origins"]
    origin = sys.argv[1].rstrip("/") + "/" if len(sys.argv) == 2 else ""
    if origin not in allowed:
        return
    header = sys.stdin.buffer.read(4)
    if len(header) != 4:
        return
    size, = struct.unpack("<I", header)
    if not 0 < size <= 1024:
        return
    request = json.loads(sys.stdin.buffer.read(size))
    req_type = request.get("type") if isinstance(request, dict) else None
    if req_type == "stop":
        stopped = stop_v2_bridge()
        reply({"ok": True, "stopped": stopped, "port": PORT})
        return
    if req_type != "connect":
        reply({"ok": False, "error": "unknown_request"})
        return
    launched = ensure_v2_bridge()
    from auth_store import load_or_create_token
    reply({"ok": True, "credential": load_or_create_token(), "port": PORT, "bridgeReady": launched})

if __name__ == "__main__":
    try:
        run()
    except Exception as e:
        reply({"ok": False, "error": f"local_credential_unavailable: {e}"})
