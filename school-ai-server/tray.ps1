$launcher = Join-Path $PSScriptRoot 'GNFLHS_SchoolAI.exe'
if (Test-Path -LiteralPath $launcher) { Start-Process -FilePath $launcher -ArgumentList '--tray' -WindowStyle Hidden }
