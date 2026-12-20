[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$TunnelClient,
  [string]$Profile = 'home-base-chatgpt',
  [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'HomeBase\ChatGPT'),
  [string]$TaskName = 'Home Base - ChatGPT tunnel'
)
$ErrorActionPreference = 'Stop'

# Explicitly invoked during attended setup, after Andrew's approved release.
# Interactive logon keeps DPAPI tied to the signed-in account. No password is
# stored in the task. This task does not run while that account is logged out.
$clientPath = (Resolve-Path -LiteralPath $TunnelClient).Path
$launcher = Join-Path $PSScriptRoot 'Start-ProjectsTunnel.ps1'
$powershellPath = (Get-Command powershell.exe).Source
foreach ($argument in @($clientPath, $launcher, $powershellPath, $StateDirectory, $Profile)) {
  if ($argument.Contains('"')) { throw 'Task arguments cannot contain double quotes.' }
}
$arguments = '--headless "' + $powershellPath + '" -NoProfile -NonInteractive -File "' + $launcher +
  '" -TunnelClient "' + $clientPath + '" -Profile "' + $Profile + '" -StateDirectory "' + $StateDirectory + '"'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument $arguments -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
$task = New-ScheduledTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings
Register-ScheduledTask -TaskName $TaskName -InputObject $task -Force | Out-Null
Write-Output "Registered '$TaskName' for $user. Start it explicitly after checking tunnel-client doctor."
