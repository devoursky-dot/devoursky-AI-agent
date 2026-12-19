$ErrorActionPreference = 'Stop'
$repo = 'C:\AI-agent\_repo_sync'
$srcV5 = 'C:\AI-agent\v5'

python (Join-Path $repo '_sync_v520.py')
git -C $repo add -A
git -C $repo commit -m 'Release GNFLHS Bridge v5.2.0'
$head = (git -C $repo rev-parse HEAD).Trim()

$deployLines = @(
  '@echo off',
  'setlocal EnableExtensions DisableDelayedExpansion',
  'chcp 65001 >nul',
  'title GNFLHS v5.2.0 Firebase Hosting Deployment',
  'set "PROJECT=devoursky-ai-agent"',
  "set ""COMMIT=$head""",
  'set "WORK=%TEMP%\GNFLHS-deploy-v520-%RANDOM%-%RANDOM%"',
  'echo ============================================================',
  'echo GNFLHS Bridge v5.2.0 Firebase Hosting',
  'echo https://devoursky-ai-agent.web.app/',
  'echo ============================================================',
  'where git.exe >nul 2>&1 || goto fail',
  'where node.exe >nul 2>&1 || goto fail',
  'where npx.cmd >nul 2>&1 || goto fail',
  'if /I "%~1"=="--check" goto checked',
  'if exist "%WORK%" goto fail',
  'mkdir "%WORK%" || goto fail',
  'cd /d "%WORK%" || goto fail',
  'echo [1/5] Downloading verified GitHub source...',
  'git init -q || goto fail',
  'git remote add origin https://github.com/devoursky-dot/devoursky-AI-agent.git || goto fail',
  "git fetch --depth=1 origin $head || goto fail",
  'git -c core.autocrlf=false checkout FETCH_HEAD -- portal firebase.json .firebaserc || goto fail',
  'echo [4/5] Deploying Hosting only...',
  'call npx.cmd --yes firebase-tools deploy --only hosting --project devoursky-ai-agent',
  'if errorlevel 1 goto fail',
  'echo Deployment complete.',
  'start "" "https://devoursky-ai-agent.web.app/"',
  'pause',
  'exit /b 0',
  ':checked',
  'echo DEPLOY_SCRIPT_PREFLIGHT_OK',
  'exit /b 0',
  ':fail',
  'echo Deployment failed.',
  'pause',
  'exit /b 1'
)
$deployBat = ($deployLines -join "`r`n") + "`r`n"
[System.IO.File]::WriteAllText((Join-Path $repo 'DEPLOY_FIREBASE_v520.bat'), $deployBat, [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText((Join-Path $srcV5 'DEPLOY_FIREBASE_v520.bat'), $deployBat, [System.Text.UTF8Encoding]::new($false))

Remove-Item (Join-Path $repo '_sync_v520.py') -Force
git -C $repo add DEPLOY_FIREBASE_v520.bat
git -C $repo commit --amend --no-edit
git -C $repo tag -f v5.2.0
git -C $repo push origin main
git -C $repo push origin v5.2.0 --force

npx.cmd --yes firebase-tools deploy --only hosting --project devoursky-ai-agent

$sha = (Get-Content (Join-Path $repo 'portal\downloads\gnflhs-bridge-v5.2.0.zip.sha256') -Raw).Trim().Split()[0]
$base = 'https://devoursky-ai-agent.web.app/'
$respHtml = Invoke-WebRequest -Uri ($base + '?v=' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -UseBasicParsing
if ($respHtml.StatusCode -ne 200 -or $respHtml.Content -notmatch 'v5\.2\.0') { throw 'Portal check failed' }
$zipOut = Join-Path $env:TEMP 'verify_v520.zip'
Invoke-WebRequest -Uri ($base + 'downloads/gnflhs-bridge-v5.2.0.zip') -OutFile $zipOut -UseBasicParsing
$actual = (Get-FileHash -Path $zipOut -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $sha) { throw "ZIP SHA256 mismatch: $actual vs $sha" }
Write-Output "FIREBASE_V520_LIVE_VERIFIED $actual"
