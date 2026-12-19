@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title GNFLHS v5.2.0 Firebase Hosting Deployment
set "PROJECT=devoursky-ai-agent"
set "COMMIT=fbc7681b9473003c9359e86da9743e7ee7fc43d6"
set "WORK=%TEMP%\GNFLHS-deploy-v520-%RANDOM%-%RANDOM%"
echo ============================================================
echo GNFLHS Bridge v5.2.0 Firebase Hosting
echo https://devoursky-ai-agent.web.app/
echo ============================================================
where git.exe >nul 2>&1 || goto fail
where node.exe >nul 2>&1 || goto fail
where npx.cmd >nul 2>&1 || goto fail
if /I "%~1"=="--check" goto checked
if exist "%WORK%" goto fail
mkdir "%WORK%" || goto fail
cd /d "%WORK%" || goto fail
echo [1/5] Downloading verified GitHub source...
git init -q || goto fail
git remote add origin https://github.com/devoursky-dot/devoursky-AI-agent.git || goto fail
git fetch --depth=1 origin fbc7681b9473003c9359e86da9743e7ee7fc43d6 || goto fail
git -c core.autocrlf=false checkout FETCH_HEAD -- portal firebase.json .firebaserc || goto fail
echo [4/5] Deploying Hosting only...
call npx.cmd --yes firebase-tools deploy --only hosting --project devoursky-ai-agent
if errorlevel 1 goto fail
echo Deployment complete.
start "" "https://devoursky-ai-agent.web.app/"
pause
exit /b 0
:checked
echo DEPLOY_SCRIPT_PREFLIGHT_OK
exit /b 0
:fail
echo Deployment failed.
pause
exit /b 1
