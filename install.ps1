$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host '=== devoursky-AI-agent 초기 설치 및 실행 ===' -ForegroundColor Cyan

$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
    Write-Host '[오류] Python 3가 설치되어 있지 않습니다. https://www.python.org/downloads/ 에서 설치 후 다시 실행하세요.' -ForegroundColor Red
    exit 1
}
Write-Host ('[확인] Python: ' + $py.Source) -ForegroundColor Green

Write-Host '[설치] 필수 Python 패키지 확인 중 (google-auth, edge-tts, faster-whisper)...' -ForegroundColor Cyan
$ErrorActionPreference = 'Continue'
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
if (-not (Test-Path $ollamaExe)) {
    Write-Host '[설치] Ollama가 없어 자동 설치를 시도합니다...' -ForegroundColor Yellow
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
    if (-not (Test-Path $ollamaExe)) {
        Write-Host '[안내] winget을 찾지 못했습니다. https://ollama.com/download 에서 Ollama를 수동 설치하세요.' -ForegroundColor Yellow
    }
}

if (Test-Path $ollamaExe) {
    if (Test-Path 'E:\') {
        $env:OLLAMA_MODELS = 'E:\AI_Models\ollama'
    } else {
        $env:OLLAMA_MODELS = Join-Path $Root 'models\ollama'
    }
    New-Item -ItemType Directory -Force -Path $env:OLLAMA_MODELS | Out-Null
    Write-Host ('[확인] Ollama 모델 경로: ' + $env:OLLAMA_MODELS) -ForegroundColor Green
    Write-Host ''
    Write-Host '다운로드할 로컬 AI 모델을 선택하세요:' -ForegroundColor Cyan
    Write-Host '  [1] qwen2.5vl:3b     (약 3.0GB · 화면/이미지 분석 + 기본 대화용)'
    Write-Host '  [2] qwen2.5-coder:7b (약 4.7GB · 코드 작성/수정/자동화 특화)'
    Write-Host '  [3] 둘 다 설치       (약 7.7GB)'
    Write-Host '  [4] 건너뛰기         (나중에 설치)'
    $choice = Read-Host '번호 입력 (기본 1)'
    if ([string]::IsNullOrWhiteSpace($choice)) { $choice = '1' }
    $models = @()
    switch ($choice.Trim()) {
        '1' { $models = @('qwen2.5vl:3b') }
        '2' { $models = @('qwen2.5-coder:7b') }
        '3' { $models = @('qwen2.5vl:3b', 'qwen2.5-coder:7b') }
        default { $models = @() }
    }
    if ($models.Count -gt 0) {
        Start-Process -FilePath $ollamaExe -ArgumentList 'serve' -WindowStyle Hidden -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
        foreach ($m in $models) {
            Write-Host ("[다운로드] $m 모델 받는 중...") -ForegroundColor Cyan
            & $ollamaExe pull $m
        }
    }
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
Write-Host ('2) Chrome 주소창에 chrome://extensions 입력 -> 개발자 모드 ON -> 압축해제된 확장 프로그램 로드 -> ' + (Join-Path $Root 'extension') + ' 선택')
