param([switch]$Restart)

$base = "C:\AI-agent\v4\bridge"
$cmd = if ($Restart) { "heal" } else { "ensure" }

Write-Output "=== 1. Chrome/Edge Native Host 등록 ==="
python -u "$base\doctor_host.py" --register

Write-Output "=== 2. v4 Bridge 실행 ($cmd) ==="
python -u "$base\doctor_host.py" --cmd $cmd
