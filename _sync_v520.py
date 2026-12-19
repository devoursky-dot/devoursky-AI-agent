import hashlib, pathlib, shutil, zipfile

repo = pathlib.Path(r'C:\AI-agent\_repo_sync')
src = pathlib.Path(r'C:\AI-agent\v5')
dst = repo / 'v5'

shutil.rmtree(dst, ignore_errors=True)
dst.mkdir(parents=True, exist_ok=True)

ignore_pats = shutil.ignore_patterns('__pycache__', 'logs', 'vault', 'data', 'patch-backups', '*.pyc', '*.log', '*.pid')
for d in ('bridge', 'extension_v5', 'examples', 'tests', 'tools'):
    if (src / d).exists():
        shutil.copytree(src / d, dst / d, ignore=ignore_pats)

for f in ('INSTALL_GNFLHS_v5.bat', 'package.json', 'README.md', 'requirements.txt', 'start_v5.ps1', 'VALIDATION.md'):
    if (src / f).exists():
        shutil.copy2(src / f, dst / f)

inst = dst / 'INSTALL_GNFLHS_v5.bat'
inst.write_text(inst.read_text(encoding='utf-8').replace('v5.1.0', 'v5.2.0'), encoding='utf-8')

(dst / 'bridge' / 'lkg').mkdir(parents=True, exist_ok=True)
shutil.copy2(dst / 'bridge' / 'worker.py', dst / 'bridge' / 'lkg' / 'worker.py')

(repo / 'VERSION').write_text('5.2.0\n', encoding='utf-8')

zip_path = repo / 'portal' / 'downloads' / 'gnflhs-bridge-v5.2.0.zip'
zip_path.parent.mkdir(parents=True, exist_ok=True)
allow_rel = {'INSTALL_GNFLHS_v5.bat', 'README.md', 'VALIDATION.md', 'package.json', 'requirements.txt', 'start_v5.ps1'}
allow_prefixes = ('bridge/', 'extension_v5/', 'examples/', 'tests/', 'tools/')

with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(dst.rglob('*')):
        if not p.is_file():
            continue
        rel = p.relative_to(dst).as_posix()
        if rel in allow_rel or rel.startswith(allow_prefixes):
            if '__pycache__' in p.parts or p.name.endswith(('.pyc', '.log', '.pid')):
                continue
            zf.write(p, 'v5/' + rel)

sha = hashlib.sha256(zip_path.read_bytes()).hexdigest()
(zip_path.with_suffix('.zip.sha256')).write_text(f'{sha}  gnflhs-bridge-v5.2.0.zip\n', encoding='utf-8')

bat_lines = [
    '@echo off',
    'setlocal EnableExtensions DisableDelayedExpansion',
    'title GNFLHS Bridge v5.2.0',
    'echo GNFLHS Bridge v5.2.0 - Windows setup',
    'echo This downloads the verified package from GitHub to your LocalAppData folder.',
    'echo Python 3.10+ and Chrome or Edge are required.',
    'set "DEST=%LOCALAPPDATA%\\GNFLHS\\v5.2.0"',
    f'powershell.exe -NoProfile -Command "$ErrorActionPreference=\'Stop\'; $dest=$env:DEST; if(Test-Path -LiteralPath $dest){{throw \'Destination already exists. No files were overwritten. Use the installer inside the existing folder.\'}}; $tmp=Join-Path $env:TEMP (\'gnfl-v520-\'+[guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $tmp | Out-Null; try {{ $zip=Join-Path $tmp \'package.zip\'; Invoke-WebRequest -Uri \'https://raw.githubusercontent.com/devoursky-dot/devoursky-AI-agent/main/portal/downloads/gnflhs-bridge-v5.2.0.zip\' -OutFile $zip -UseBasicParsing -TimeoutSec 90; $sha=[Security.Cryptography.SHA256]::Create(); try{{$actual=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($zip))).Replace(\'-\',\'\').ToLowerInvariant()}}finally{{$sha.Dispose()}}; if($actual -ne \'{sha}\'){{throw \'SHA256 mismatch\'}}; Expand-Archive -LiteralPath $zip -DestinationPath $tmp; $src=Join-Path $tmp \'v5\'; if(!(Test-Path -LiteralPath (Join-Path $src \'INSTALL_GNFLHS_v5.bat\'))){{throw \'Invalid package\'}}; [IO.Directory]::CreateDirectory((Split-Path $dest))|Out-Null; [IO.Directory]::Move($src,$dest) }} finally {{Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue}}"',
    'if errorlevel 1 goto fail',
    'echo Installed files in "%DEST%"',
    '"%DEST%\\INSTALL_GNFLHS_v5.bat"',
    ':fail',
    'echo Setup stopped. Check the message above.',
    'pause',
    'exit /b 1',
]
(repo / 'GNFLHS-AI-Agent-Install.bat').write_text('\r\n'.join(bat_lines) + '\r\n', encoding='utf-8')

portal = repo / 'portal' / 'index.html'
ptxt = portal.read_text(encoding='utf-8')
ptxt = ptxt.replace('gnflhs-bridge-v5.1.0.zip', 'gnflhs-bridge-v5.2.0.zip').replace('v5.1.0', 'v5.2.0').replace('5.1.0', '5.2.0')
portal.write_text(ptxt, encoding='utf-8')

print('ZIP_SHA256=' + sha)
