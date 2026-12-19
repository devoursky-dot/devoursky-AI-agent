@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
title GNFLHS Bridge v5.2.0 Installer
pushd "%~dp0" || exit /b 1
set "ROOT=%CD%"
set "PYEXE="
set "PYARGS="
set "ERRORMSG="
echo ============================================================
echo         GNFLHS Bridge v5.2.0 자동 설치 프로그램
echo ============================================================
echo.
echo 설치 위치: "%CD%"
echo.
echo [1/6] 필수 파일을 검사합니다.
for %%F in ("bridge\doctor_host.py" "bridge\supervisor.py" "bridge\worker.py" "bridge\auth.py" "bridge\protocol.py" "bridge\runtime.py" "extension_v5\manifest.json" "extension_v5\content.js" "extension_v5\background.js" "requirements.txt") do (
 if not exist "%%~F" (
  echo 누락된 파일: %%~F
  set "ERRORMSG=필수 파일이 없습니다. v5 폴더 전체를 확인하세요."
  goto fail
 )
)
echo [OK] 필수 파일 확인 완료
echo.
echo [2/6] Python 3.10 이상을 확인합니다.
py -3 -c "import sys;sys.exit(0 if sys.version_info[:2]>=(3,10) else 1)" >nul 2>&1
if not errorlevel 1 (
 set "PYEXE=py"
 set "PYARGS=-3"
 goto python_ready
)
python -c "import sys;sys.exit(0 if sys.version_info[:2]>=(3,10) else 1)" >nul 2>&1
if not errorlevel 1 (
 set "PYEXE=python"
 goto python_ready
)
echo.
echo Python 3.10 이상이 필요합니다. 권장 버전은 Python 3.12입니다.
echo 설치할 때 Add Python to PATH 항목을 선택하세요.
echo 설치 후 이 배치파일을 다시 실행하세요.
if /I "%~1"=="--check" goto python_missing
choice /C YN /M "Python 공식 다운로드 페이지를 열까요?"
if errorlevel 2 goto python_missing
start "" "https://www.python.org/downloads/windows/"
:python_missing
set "ERRORMSG=Python을 찾지 못했습니다."
goto fail
:python_ready
%PYEXE% %PYARGS% -c "import sys;print('Python:',sys.version.split()[0]);print('Path:',sys.executable)"
if errorlevel 1 goto python_missing
if /I "%~1"=="--check" goto check_only
echo.
echo [3/6] 필수 라이브러리를 설치합니다.
%PYEXE% %PYARGS% -m pip --version >nul 2>&1
if not errorlevel 1 goto pip_ready
%PYEXE% %PYARGS% -m ensurepip --upgrade
if errorlevel 1 (
 set "ERRORMSG=pip 준비에 실패했습니다. Python 설치 상태를 확인하세요."
 goto fail
)
:pip_ready
%PYEXE% %PYARGS% -m pip install --disable-pip-version-check -r "requirements.txt"
if errorlevel 1 (
 set "ERRORMSG=라이브러리 설치 실패. 인터넷 연결과 설치 권한을 확인하세요."
 goto fail
)
%PYEXE% %PYARGS% -c "import mss,PIL,sqlite3;print('Dependencies OK')"
if errorlevel 1 (
 set "ERRORMSG=필수 라이브러리 검사 실패"
 goto fail
)
%PYEXE% %PYARGS% -c "import tkinter" >nul 2>&1
if errorlevel 1 echo [주의] tkinter가 없어 화면 캡처 오버레이 기능이 제한될 수 있습니다.
echo.
echo [4/6] 브라우저 확장 프로그램을 확인합니다.
echo ------------------------------------------------------------
echo Chrome 주소창: chrome://extensions
echo Edge 주소창: edge://extensions
echo.
echo 1. 확장 프로그램 관리 화면에서 개발자 모드를 켜세요.
echo 2. 압축해제된 확장 프로그램 로드를 선택하세요.
echo 3. 아래 폴더를 선택하세요.
echo.
echo "%ROOT%\extension_v5"
echo.
echo 4. 표시된 확장 프로그램 ID 32자리를 복사하세요.
echo 이미 등록한 경우 기존 확장 프로그램의 ID를 사용하세요.
echo ------------------------------------------------------------
start "" explorer.exe "%ROOT%\extension_v5"
:read_id
set "GNFL_INSTALL_ID="
set /p "GNFL_INSTALL_ID=확장 프로그램 ID를 붙여넣고 Enter를 누르세요: "
%PYEXE% %PYARGS% -c "import os,re,sys;sys.exit(0 if re.fullmatch('[a-p]{32}',os.environ.get('GNFL_INSTALL_ID','')) else 1)"
if errorlevel 1 (
 echo [오류] 확장 프로그램 ID가 올바르지 않습니다. 다시 입력하세요.
 goto read_id
)
echo.
echo [5/6] 현재 컴퓨터에 브라우저 연결 설정을 등록합니다.
%PYEXE% %PYARGS% -B -u "bridge\doctor_host.py" --register --extra-id "%GNFL_INSTALL_ID%"
if errorlevel 1 (
 set "ERRORMSG=Native Messaging Host 등록 실패"
 goto fail
)
%PYEXE% %PYARGS% -B -c "import json,os,pathlib,sys; p=pathlib.Path('bridge/doctor_host.json'); m=json.loads(p.read_text(encoding='utf-8-sig')); sys.exit(0 if pathlib.Path(m['path']).is_file() and 'chrome-extension://'+os.environ['GNFL_INSTALL_ID']+'/' in m['allowed_origins'] else 1)"
if errorlevel 1 (
 set "ERRORMSG=확장 프로그램 연결 설정 검증 실패"
 goto fail
)
echo [OK] 브라우저 연결 설정 등록 완료
echo.
echo [6/6] 브릿지를 시작하고 상태를 검사합니다.
%PYEXE% %PYARGS% -B -u "bridge\doctor_host.py" --cmd ensure
if errorlevel 1 (
 set "ERRORMSG=브릿지 시작 실패. bridge 폴더의 bridge_v5.log를 확인하세요."
 goto fail
)
%PYEXE% %PYARGS% -B -u "bridge\doctor_host.py" --cmd status
if errorlevel 1 (
 set "ERRORMSG=브릿지 상태 확인 실패"
 goto fail
)
echo.
echo ============================================================
echo             GNFLHS Bridge v5 설치 및 기동 완료
echo ============================================================
echo.
echo ChatGPT, Gemini 또는 Claude 탭을 새로고침하세요.
echo 사이드패널에서 브릿지 연결 상태를 확인하세요.
echo 매뉴얼 전송 후 실제 명령 테스트를 진행하세요.
echo.
popd
pause
exit /b 0
:check_only
echo INSTALLER_CHECK_OK
popd
exit /b 0
:fail
echo.
echo ============================================================
echo [설치 중단] %ERRORMSG%
echo ============================================================
echo.
popd
if /I not "%~1"=="--check" pause
exit /b 1
