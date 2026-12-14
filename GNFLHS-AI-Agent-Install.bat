@echo off
setlocal
title GNFLHS Bridge v5.0.0 Installer
echo GNFLHS Bridge v5.0.0 - verified installation
echo Requires Python 3.10+ and Chrome or Edge.
echo Existing v5 installations will not be overwritten.
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $dest='C:\AI-agent\v5'; if(Test-Path -LiteralPath $dest){throw 'Existing v5 installation detected. No files changed. Follow the update manual.'}; $py=Get-Command python -ErrorAction Stop; & $py.Source -c 'import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)'; if($LASTEXITCODE -ne 0){throw 'Python 3.10 or newer required'}; $tmp=Join-Path $env:TEMP ('gnfl-v5-'+[guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $tmp | Out-Null; try { $zip=Join-Path $tmp 'package.zip'; Invoke-WebRequest -Uri 'https://devoursky-ai-agent.web.app/downloads/gnflhs-bridge-v5.0.0.zip' -OutFile $zip -UseBasicParsing; if((Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant() -ne '70bb6857987140d43ad3036df46eca404706caabb3a665d906452b81b45c9ead'){throw 'Package SHA256 mismatch'}; Expand-Archive -LiteralPath $zip -DestinationPath $tmp; $source=Join-Path $tmp 'v5'; $manifest=Get-Content (Join-Path $source 'extension_v5\manifest.json') -Raw | ConvertFrom-Json; if($manifest.version -ne '5.0.0'){throw 'Package version mismatch'}; & $py.Source -m pip install -r (Join-Path $source 'requirements.txt'); if($LASTEXITCODE -ne 0){throw 'Dependency installation failed'}; New-Item -ItemType Directory -Path (Split-Path $dest) -Force | Out-Null; if(Test-Path $dest){throw 'Destination already exists'}; Copy-Item -LiteralPath $source -Destination $dest -Recurse; & powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File (Join-Path $dest 'start_v5.ps1'); if($LASTEXITCODE -ne 0){throw 'Bridge registration or startup failed; consult README'}; Write-Host 'Bridge v5 startup complete. Load extension_v5 manually in chrome://extensions. Disable simultaneous v4 auto execution.' } finally {Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue}"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" echo Installation did not complete. See the error above.
echo Extension folder: C:\AI-agent\v5\extension_v5
echo If necessary, run start_v5.ps1 with the actual extension ID.
pause
exit /b %RC%
