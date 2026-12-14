param([switch]$Restart, [string]$ExtensionId)
$ErrorActionPreference = "Stop"
$base = Join-Path $PSScriptRoot "bridge"
$registerArgs = @("-B", "-u", (Join-Path $base "doctor_host.py"), "--register")
if ($ExtensionId) { $registerArgs += @("--extra-id", $ExtensionId) }
& python @registerArgs
if ($LASTEXITCODE -ne 0) { throw "Native host registration failed" }
$operation = if ($Restart) { "heal" } else { "ensure" }
& python -B -u (Join-Path $base "doctor_host.py") --cmd $operation
if ($LASTEXITCODE -ne 0) { throw "Bridge startup failed" }
