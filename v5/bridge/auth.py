"""Local pairing credentials shared only through native messaging / local files."""
import json
import pathlib
import secrets
from protocol import BASE, atomic_write


def credentials():
    path = BASE / 'data' / 'auth.json'
    if path.exists():
        value = json.loads(path.read_text('utf-8-sig'))
        if len(value.get('token', '')) < 32:
            raise RuntimeError('Invalid pairing credentials')
        return value
    value = {'token': secrets.token_urlsafe(48)}
    atomic_write(path, json.dumps(value).encode('utf-8'))
    return value


def allowed_origins():
    try:
        obj = json.loads((BASE / 'doctor_host.json').read_text('utf-8-sig'))
        return {x.rstrip('/') for x in obj.get('allowed_origins', [])}
    except (OSError, ValueError):
        return set()
