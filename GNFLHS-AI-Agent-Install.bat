@echo off

chcp 65001 >nul

title GNFLHS / DevourSky AI Agent 자동 설치 및 업데이트

echo ============================================================

echo   GNFLHS / DevourSky Browser AI Agent 최신 버전 자동 설치

echo ============================================================

echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop'; ^
   $repo = 'devoursky-dot/devoursky-AI-agent'; ^
   Write-Host '[1/4] GitHub 최신 릴리스 조회 중...' -ForegroundColor Cyan; ^
   $rel = Invoke-RestMethod ('https://api.github.com/repos/' + $repo + '/releases/latest') -Headers @{'User-Agent'='devoursky-installer'}; ^
   $asset = $rel.assets | Where-Object { $_.name -like '*.zip' } | Select-Object -First 1; ^
   if (-not $asset) { throw '최신 릴리스 ZIP 파일을 찾지 못했습니다.' }; ^
   $zipPath = Join-Path $env:TEMP 'devoursky_ai_agent.zip'; ^
   Write-Host ('[2/4] 다운로드 중: ' + $asset.name + ' (' + $rel.tag_name + ')') -ForegroundColor Cyan; ^
   Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $zipPath; ^
   Write-Host '[3/4] C:\AI-agent 경로에 압축 해제 중...' -ForegroundColor Cyan; ^
   Expand-Archive -Path $zipPath -DestinationPath 'C:' -Force; ^
   Remove-Item $zipPath -Force -ErrorAction SilentlyContinue; ^
   Write-Host '[4/4] 브릿지 및 환경 자동 설정 실행 중...' -ForegroundColor Cyan; ^
   powershell -NoProfile -ExecutionPolicy Bypass -File 'C:\AI-agent\install.ps1'"

if %errorlevel% neq 0 (

    echo.

    echo [오류] 설치 중 문제가 발생했습니다. Python 3 및 인터넷 연결을 확인해 주세요.

    pause

    exit /b 1

)

echo.

echo [완료] 설치 및 브릿지 등록이 완료되었습니다!

echo Chrome에서 chrome://extensions 접속 후 C:\AI-agent4\extension_v4 폴더를 로드하세요.

pause

