import hashlib, pathlib, zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
VERSION = (ROOT / 'VERSION').read_text(encoding='utf-8').strip().lstrip('\ufeff')
DIST = ROOT / 'dist'
DIST.mkdir(exist_ok=True)

ZIP_NAME = f'GNFLHS-AI-Agent-v{VERSION}.zip'
ZIP_PATH = DIST / ZIP_NAME

INCLUDE_DIRS = ['bridge', 'extension', 'extension_v3', 'school-ai-server', 'v4']
INCLUDE_FILES = ['VERSION', 'install.ps1']
for readme_name in ('README_사용방법.txt', 'AGENT_MANUAL.md', 'GNFLHS-AI-Agent-Install.bat'):
    if (ROOT / readme_name).is_file():
        INCLUDE_FILES.append(readme_name)

EXCLUDE_NAMES = {
    '__pycache__', 'logs', 'vault', 'bridge_pids.json', 'bridge_v2_18971.pid', 'storage_config.json',
    'native-host.json', 'native-host.cmd', 'native-host-v3.json', 'native-host-v3.cmd',
    'doctor_host.json', 'doctor_host.cmd', 'supervisor.pid', 'bridge_v4_state.json', 'bridge_v4_token.txt',
    'settings.json', 'server.log', 'bridge_v2.log', 'bridge_v4.log'
}
EXCLUDE_SUFFIXES = {'.bak', '.log', '.pyc', '.tmp', '.sqlite', '.sqlite-wal', '.sqlite-shm'}

def should_skip(path: pathlib.Path) -> bool:
    for part in path.parts:
        if part in EXCLUDE_NAMES:
            return True
    name = path.name.lower()
    if name.startswith('settings.json.backup-') or name.startswith('settings.json.bak'):
        return True
    if name.endswith(('.pid', '.key', '.pem', '.p12', '.pfx')):
        return True
    if name in ('.env', '.env.local', 'service-account.json', 'credentials.json'):
        return True
    return path.suffix.lower() in EXCLUDE_SUFFIXES

file_count = 0
with zipfile.ZipFile(ZIP_PATH, 'w', zipfile.ZIP_DEFLATED) as zf:
    for fname in INCLUDE_FILES:
        fp = ROOT / fname
        if fp.is_file():
            zf.write(fp, arcname=f'AI-agent/{fname}')
            file_count += 1
    for dname in INCLUDE_DIRS:
        dp = ROOT / dname
        if not dp.is_dir():
            continue
        for fp in sorted(dp.rglob('*')):
            if fp.is_file() and not should_skip(fp.relative_to(ROOT)):
                rel = fp.relative_to(ROOT).as_posix()
                zf.write(fp, arcname=f'AI-agent/{rel}')
                file_count += 1

sha256 = hashlib.sha256(ZIP_PATH.read_bytes()).hexdigest()
(DIST / 'SHA256SUMS.txt').write_text(f'{sha256}  {ZIP_NAME}\n', encoding='utf-8')
print(f'BUILT: {ZIP_PATH} ({ZIP_PATH.stat().st_size} bytes, {file_count} files)')
print(f'SHA256: {sha256}')
