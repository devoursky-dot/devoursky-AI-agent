"""Register the local Chrome connector and serve its single framed request."""
import base64
import hashlib
import json
from pathlib import Path
import struct
import sys
import winreg


HOME = Path(__file__).resolve().parent
HOST_NAME = "com.gnflhs.bridge_v261"
REG_KEY = r"SOFTWARE\Google\Chrome\NativeMessagingHosts" + "\\" + HOST_NAME
HOST_MANIFEST = HOME / "native-host.json"
HOST_LAUNCHER = HOME / "native-host.cmd"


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
    if not interpreter.is_file():
        raise FileNotFoundError(interpreter)
    origin = extension_origin(Path(extension_folder))
    python = str(interpreter).replace("%", "%%")
    config = {
        "name": HOST_NAME,
        "description": "GNFLHS local bridge connector",
        "path": str(HOST_LAUNCHER),
        "type": "stdio",
        "allowed_origins": [origin],
    }
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, REG_KEY, 0,
                            winreg.KEY_SET_VALUE | winreg.KEY_WOW64_32KEY) as key:
        HOST_LAUNCHER.write_text(
            '@echo off\nsetlocal DisableDelayedExpansion\nchcp 65001 >nul\n'
            f'"{python}" -B "%~dp0native_bridge.py" "%~1"\n', encoding="utf-8")
        HOST_MANIFEST.write_text(json.dumps(config, ensure_ascii=True), encoding="ascii")
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(HOST_MANIFEST))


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
    if request != {"type": "connect"}:
        reply({"ok": False, "error": "unknown_request"})
        return
    from auth_store import load_or_create_token
    reply({"ok": True, "credential": load_or_create_token()})


if __name__ == "__main__":
    try:
        run()
    except Exception:
        reply({"ok": False, "error": "local_credential_unavailable"})
