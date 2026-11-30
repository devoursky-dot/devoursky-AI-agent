"""Per-Windows-user encrypted v2.61 bridge token using native DPAPI.

Run `python auth_store.py show` locally to retrieve the pairing token.
Never paste that token into an AI conversation or include it in a ZIP.
"""
import argparse
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import secrets
import sys
import tempfile

class DATA_BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_byte))]

def _blob(value: bytes):
    array = ctypes.create_string_buffer(value)
    return DATA_BLOB(len(value), ctypes.cast(array, ctypes.POINTER(ctypes.c_byte))), array

def _dpapi(value: bytes, decrypt=False) -> bytes:
    if sys.platform != "win32":
        raise RuntimeError("DPAPI requires Windows; refusing insecure credential storage")
    from ctypes import windll
    inp, buffer = _blob(value)
    out = DATA_BLOB()
    # CRYPTPROTECT_UI_FORBIDDEN
    flags = 0x1
    fn = windll.crypt32.CryptUnprotectData if decrypt else windll.crypt32.CryptProtectData
    if decrypt:
        ok = fn(ctypes.byref(inp), None, None, None, None, flags, ctypes.byref(out))
    else:
        ok = fn(ctypes.byref(inp), None, None, None, None, flags, ctypes.byref(out))
    if not ok:
        raise ctypes.WinError()
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        windll.kernel32.LocalFree(out.pbData)

def _token_path() -> Path:
    if sys.platform != "win32":
        raise RuntimeError("Windows only")
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        raise RuntimeError("LOCALAPPDATA not set")
    return Path(local) / "GNFLHS-v261" / "token.dpapi"

def load_or_create_token() -> str:
    path = _token_path()
    if path.exists():
        token = _dpapi(path.read_bytes(), decrypt=True).decode("ascii")
        if len(token) < 40:
            raise RuntimeError("Invalid existing token; do not silently replace")
        return token
    path.parent.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(48)
    encrypted = _dpapi(token.encode("ascii"))
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temp_path = Path(output.name)
        output.write(encrypted)
    try:
        os.rename(temp_path, path)  # On Windows an existing destination is not replaced.
    except FileExistsError:
        return load_or_create_token()
    finally:
        temp_path.unlink(missing_ok=True)
    return token

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["init", "show", "rotate"])
    args = parser.parse_args()
    if args.command == "rotate":
        path = _token_path()
        if path.exists():
            backup = path.with_name("token.previous.dpapi")
            if backup.exists():
                raise SystemExit("Rotation backup exists: stop and review manually")
            path.rename(backup)
        load_or_create_token()
        print("Rotated. Restart bridge and re-pair the extension.")
    elif args.command == "init":
        load_or_create_token()
        print("Token initialized in Windows DPAPI. Run 'python auth_store.py show' locally to pair.")
    else:
        print("PAIRING TOKEN (keep private):")
        print(load_or_create_token())
