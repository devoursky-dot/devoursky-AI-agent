$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host '=== GNFLHS AI Agent 초기 설치 및 실행 ===' -ForegroundColor Cyan

$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) {
    Write-Host '[오류] Python 3가 설치되어 있지 않습니다. https://www.python.org/downloads/ 에서 설치 후 다시 실행하세요.' -ForegroundColor Red
    exit 1
}
Write-Host ('[확인] Python: ' + $py.Source) -ForegroundColor Green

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
Write-Host '[완료] GNFLHS 관리자 창이 실행되었습니다.' -ForegroundColor Green
Write-Host '1) 관리자 창에서 [브릿지 모두 시작] 클릭'
Write-Host ('2) Chrome 주소창에 chrome://extensions 입력 -> 개발자 모드 ON -> 압축해제된 확장 프로그램을 로드합니다 -> ' + (Join-Path $Root 'extension') + ' 선택')
