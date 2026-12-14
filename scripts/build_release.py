import hashlib, pathlib, zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
VERSION = (ROOT / 'VERSION').read_text(encoding='utf-8').strip().lstrip('\ufeff')
DIST = ROOT / 'dist'
DIST.mkdir(exist_ok=True)

# V5 uses its independent, checksum-verified package layout.
# Keep the legacy builder below for older release tags.
if int(VERSION.split('.')[0]) >= 5:
    import json, shutil
    package_name = f'gnflhs-bridge-v{VERSION}.zip'
    source = ROOT / 'portal' / 'downloads' / package_name
    expected = source.with_suffix('.zip.sha256').read_text(encoding='utf-8').split()[0].lower()
    actual = hashlib.sha256(source.read_bytes()).hexdigest()
    if actual != expected:
        raise RuntimeError('V5 package checksum mismatch')
    with zipfile.ZipFile(source) as z:
        if z.testzip() is not None:
            raise RuntimeError('Invalid V5 package')
        names = set(z.namelist())
        required = {'v5/start_v5.ps1', 'v5/README.md', 'v5/requirements.txt', 'v5/extension_v5/manifest.json', 'v5/bridge/worker.py'}
        if not required.issubset(names):
            raise RuntimeError('Incomplete V5 package')
        manifest = json.loads(z.read('v5/extension_v5/manifest.json').decode('utf-8-sig'))
        if manifest['version'] != VERSION:
            raise RuntimeError('Version mismatch')
    shutil.copyfile(source, DIST / package_name)
    (DIST / 'SHA256SUMS.txt').write_text(actual + '  ' + package_name + '\n', encoding='utf-8')
    print('BUILT:', DIST / package_name)
    print('SHA256:', actual)
    raise SystemExit(0)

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
