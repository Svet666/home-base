[CmdletBinding()]
param(
  [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'HomeBase\ChatGPT'),
  [switch]$RotateProjectsToken,
  [switch]$RotateRuntimeKey
)
$ErrorActionPreference = 'Stop'

# Run locally as the Windows account that will own the scheduled task. This
# provisions host files only; it does not update Vercel, Supabase, or Platform.
[void](New-Item -ItemType Directory -Path $StateDirectory -Force)
$accountSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ownerGrant = '*' + $accountSid + ':(OI)(CI)F'
& icacls.exe $StateDirectory /inheritance:r /grant:r $ownerGrant '*S-1-5-18:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not restrict the host secret directory.' }

$tokenPath = Join-Path $StateDirectory 'projects-token.dpapi'
$hashPath = Join-Path $StateDirectory 'projects-token.sha256.txt'
$runtimePath = Join-Path $StateDirectory 'runtime-key.dpapi'
if (!(Test-Path -LiteralPath $tokenPath) -or $RotateProjectsToken) {
  $randomBytes = New-Object byte[] 32
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
  $rawToken = 'hbp_' + [BitConverter]::ToString($randomBytes).Replace('-', '').ToLowerInvariant()
  $secureToken = ConvertTo-SecureString -String $rawToken -AsPlainText -Force
  ConvertFrom-SecureString -SecureString $secureToken | Set-Content -LiteralPath $tokenPath -Encoding UTF8
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $digest = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($rawToken))).Replace('-', '').ToLowerInvariant() }
  finally { $sha.Dispose(); $rawToken = $null; $secureToken.Dispose() }
  Set-Content -LiteralPath $hashPath -Value $digest -Encoding ASCII
}
if (!(Test-Path -LiteralPath $runtimePath) -or $RotateRuntimeKey) {
  $runtimeKey = Read-Host 'Paste the restricted tunnel runtime API key (hidden)' -AsSecureString
  if ($runtimeKey.Length -eq 0) { throw 'A tunnel runtime API key is required.' }
  try { ConvertFrom-SecureString -SecureString $runtimeKey | Set-Content -LiteralPath $runtimePath -Encoding UTF8 }
  finally { $runtimeKey.Dispose() }
}
Write-Output "Host secrets are encrypted for this Windows account in $StateDirectory."
Write-Output "Only the digest in $hashPath goes to HOME_BASE_PROJECTS_TOKEN_HASH in Vercel."
Write-Output 'Existing secrets were retained unless an explicit rotation switch was supplied.'
