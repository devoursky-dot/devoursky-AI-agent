param([Parameter(Mandatory=$true)][string]$Pythonw)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this one-time setup in an elevated PowerShell on the school PC.'
}
$Pythonw = (Resolve-Path -LiteralPath $Pythonw).Path
if ([IO.Path]::GetFileName($Pythonw) -ine 'pythonw.exe') { throw 'Specify the full path to pythonw.exe.' }
$settings = Join-Path $PSScriptRoot 'settings.json'
if (-not (Test-Path -LiteralPath $settings)) { throw 'Run the server launcher once and configure settings.json first.' }

# Use the account that owns the Ollama data and can read the TLS private key.
$credential = Get-Credential -UserName $identity.Name -Message 'Account for the boot-time School AI server'
if ($null -eq $credential) { return }
$server = New-ScheduledTaskAction -Execute $Pythonw -Argument ('"' + (Join-Path $PSScriptRoot 'launch.pyw') + '"') -WorkingDirectory $PSScriptRoot
$trayExe = Join-Path $PSScriptRoot 'GNFLHS_SchoolAI.exe'
if (-not (Test-Path -LiteralPath $trayExe)) { throw 'School AI launcher EXE is missing.' }
$tray = New-ScheduledTaskAction -Execute $trayExe -Argument '--tray' -WorkingDirectory $PSScriptRoot
$options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'GNFLHS School AI Server' -Action $server -Trigger (New-ScheduledTaskTrigger -AtStartup) -User $credential.UserName -Password $credential.GetNetworkCredential().Password -Settings $options -Force | Out-Null
$interactive = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive
Register-ScheduledTask -TaskName 'GNFLHS School AI Tray' -Action $tray -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $identity.Name) -Principal $interactive -Settings $options -Force | Out-Null
