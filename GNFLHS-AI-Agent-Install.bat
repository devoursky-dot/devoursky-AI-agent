@echo off
setlocal EnableExtensions DisableDelayedExpansion
title GNFLHS Bridge v5.2.0
echo GNFLHS Bridge v5.2.0 - Windows setup
echo This downloads the verified package from GitHub to your LocalAppData folder.
echo Python 3.10+ and Chrome or Edge are required.
set "DEST=%LOCALAPPDATA%\GNFLHS\v5.2.0"
powershell.exe -NoProfile -Command "$ErrorActionPreference='Stop'; $dest=$env:DEST; if(Test-Path -LiteralPath $dest){throw 'Destination already exists. No files were overwritten. Use the installer inside the existing folder.'}; $tmp=Join-Path $env:TEMP ('gnfl-v520-'+[guid]::NewGuid().ToString()); New-Item -ItemType Directory -Path $tmp | Out-Null; try { $zip=Join-Path $tmp 'package.zip'; Invoke-WebRequest -Uri 'https://raw.githubusercontent.com/devoursky-dot/devoursky-AI-agent/main/portal/downloads/gnflhs-bridge-v5.2.0.zip' -OutFile $zip -UseBasicParsing -TimeoutSec 90; $sha=[Security.Cryptography.SHA256]::Create(); try{$actual=[BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($zip))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}; if($actual -ne 'a495e423a149e18dc01ba02fcab86a6e75a9d39014fa265e804f0d09c481a54f'){throw 'SHA256 mismatch'}; Expand-Archive -LiteralPath $zip -DestinationPath $tmp; $src=Join-Path $tmp 'v5'; if(!(Test-Path -LiteralPath (Join-Path $src 'INSTALL_GNFLHS_v5.bat'))){throw 'Invalid package'}; [IO.Directory]::CreateDirectory((Split-Path $dest))|Out-Null; [IO.Directory]::Move($src,$dest) } finally {Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue}"
if errorlevel 1 goto fail
echo Installed files in "%DEST%"
"%DEST%\INSTALL_GNFLHS_v5.bat"
:fail
echo Setup stopped. Check the message above.
pause
exit /b 1
