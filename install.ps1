$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host '=== devoursky-AI-agent 초기 설치 및 실행 ===' -ForegroundColor Cyan

$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
    Write-Host '[오류] Python 3가 설치되어 있지 않습니다. https://www.python.org/downloads/ 에서 설치 후 다시 실행하세요.' -ForegroundColor Red
    exit 1
}
Write-Host ('[확인] Python: ' + $py.Source) -ForegroundColor Green

Write-Host '[설치] 필수 Python 패키지 확인 중 (google-auth, edge-tts, faster-whisper)...' -ForegroundColor Cyan
foreach ($pkg in @('google-auth', 'edge-tts', 'faster-whisper')) {
    $mod = $pkg.Replace('-', '_')
    if ($pkg -eq 'google-auth') { $mod = 'google.auth' }
    $has = python -c "import importlib.util; print('1' if importlib.util.find_spec('$mod') else '0')"
    if ($has -ne '1') {
        Write-Host ("  -> $pkg 설치 중...") -ForegroundColor Yellow
        python -m pip install --quiet $pkg
    } else {
        Write-Host ("  -> $pkg 이미 설치됨") -ForegroundColor DarkGray
    }
}

$ollamaExe = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
if (-not (Test-Path $ollamaExe)) {
    $ollamaCmd = Get-Command ollama -ErrorAction SilentlyContinue
    if ($ollamaCmd) { $ollamaExe = $ollamaCmd.Source }
}

$hasOllama = Test-Path $ollamaExe
$wantLocalAi = $false
if (-not $hasOllama) {
    $ans = Read-Host '로컬 AI(Ollama + qwen2.5vl:3b)도 함께 설치할까요? [y/N] (웹 AI만 쓰면 Enter)'
    if ($ans -match '^(y|yes)$') { $wantLocalAi = $true }
} else {
    Write-Host '[확인] Ollama 이미 설치됨' -ForegroundColor DarkGray
}

if ($wantLocalAi -and -not $hasOllama) {
    Write-Host '[설치] Ollama 설치 중...' -ForegroundColor Yellow
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        winget install -e --id Ollama.Ollama --source winget --accept-source-agreements --accept-package-agreements
        $ollamaExe = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
    }
    if (-not (Test-Path $ollamaExe)) {
        Write-Host '[설치] 공식 OllamaSetup.exe 다운로드 및 자동 설치 중...' -ForegroundColor Yellow
        $setupExe = Join-Path $env:TEMP 'OllamaSetup.exe'
        Invoke-WebRequest -Uri 'https://ollama.com/download/OllamaSetup.exe' -OutFile $setupExe
        Start-Process -FilePath $setupExe -ArgumentList '/VERYSILENT','/NORESTART' -Wait
        $ollamaExe = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
    }
    $hasOllama = Test-Path $ollamaExe
}

if ($hasOllama) {
    if (Test-Path 'E:\') {
        $env:OLLAMA_MODELS = 'E:\AI_Models\ollama'
    } else {
        $env:OLLAMA_MODELS = Join-Path $Root 'models\ollama'
    }
    New-Item -ItemType Directory -Force -Path $env:OLLAMA_MODELS | Out-Null
    $installedModels = (& $ollamaExe list 2>$null | Out-String)
    if ($installedModels -match 'qwen2\.5vl:3b') {
        Write-Host '[확인] qwen2.5vl:3b 이미 설치됨' -ForegroundColor DarkGray
    } elseif ($wantLocalAi -or ((Read-Host 'qwen2.5vl:3b 모델(약 3GB)을 다운로드할까요? [y/N]') -match '^(y|yes)$')) {
        Start-Process -FilePath $ollamaExe -ArgumentList 'serve' -WindowStyle Hidden -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
        Write-Host '[다운로드] qwen2.5vl:3b 로컬 AI 모델 설치 중...' -ForegroundColor Cyan
        & $ollamaExe pull qwen2.5vl:3b
    } else {
        Write-Host '[건너뜀] 로컬 AI 모델 다운로드를 건너뛰었습니다.' -ForegroundColor DarkGray
    }
} else {
    Write-Host '[건너뜀] 로컬 AI(Ollama) 설치를 건너뛰었습니다.' -ForegroundColor DarkGray
}

$settingsPath = Join-Path $Root 'school-ai-server\settings.json'
$examplePath = Join-Path $Root 'school-ai-server\settings.example.json'
if (-not (Test-Path $settingsPath) -and (Test-Path $examplePath)) {
    Copy-Item $examplePath $settingsPath
    Write-Host '[생성] school-ai-server\settings.json 기본 설정 복사 완료' -ForegroundColor Green
}

$mgr = Join-Path $Root 'bridge\GNFLHS_Manager.pyw'
$pyw = Join-Path (Split-Path $py.Source) 'pythonw.exe'
if (Test-Path $pyw) {
    Start-Process -FilePath $pyw -ArgumentList $mgr
} else {
    Start-Process -FilePath $py.Source -ArgumentList $mgr
}

Write-Host ''
Write-Host '[완료] devoursky-AI-agent 관리자 창이 실행되었습니다.' -ForegroundColor Green
Write-Host '1) 관리자 창에서 [브릿지 모두 시작] 클릭'
$extV3 = Join-Path $Root 'extension_v3'
$bridgeDir = Join-Path $Root 'bridge'
if (Test-Path $extV3) {
    python -c "import sys; sys.path.insert(0, r'$bridgeDir'); import native_bridge_v3; native_bridge_v3.register(r'$extV3', sys.executable)" 2>$null
    Write-Host '[등록] v3.0 카나리 Native Messaging 자동 연결 등록 완료' -ForegroundColor Green
}
Write-Host ('2) Chrome 주소창에 chrome://extensions 입력 -> 개발자 모드 ON -> 압축해제된 확장 프로그램 로드 -> ' + $extV3 + ' (또는 ' + (Join-Path $Root 'extension') + ') 선택')

$v4Start = Join-Path $Root 'v4\start_v4.ps1'
if (Test-Path $v4Start) {
    Write-Host '[실행] Bridge v4.6.4 백그라운드 서비스 및 Native Host 등록 중...' -ForegroundColor Cyan
    & $v4Start
    Write-Host ('[안내] Chrome 주소창에 chrome://extensions 입력 -> 개발자 모드 ON -> 압축해제된 확장 프로그램 로드 -> ' + (Join-Path $Root 'v4\extension_v4') + ' 선택') -ForegroundColor Green
}
