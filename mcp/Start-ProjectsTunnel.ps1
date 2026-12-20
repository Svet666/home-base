[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$TunnelClient,
  [string]$Profile = 'home-base-chatgpt',
  [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'HomeBase\ChatGPT'),
  [string]$HomeBaseUrl = 'https://home-base-blue.vercel.app'
)
$ErrorActionPreference = 'Stop'

function Read-HostSecret([string]$Name) {
  $secret = ConvertTo-SecureString -String ((Get-Content -LiteralPath (Join-Path $StateDirectory $Name) -Raw).Trim())
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secret.Dispose() }
}

try {
  $env:HOME_BASE_URL = $HomeBaseUrl
  $env:HOME_BASE_PROJECTS_TOKEN = Read-HostSecret 'projects-token.dpapi'
  $env:CONTROL_PLANE_API_KEY = Read-HostSecret 'runtime-key.dpapi'
  # Prevent accidental room-credential inheritance into the tunnel child.
  Remove-Item Env:HOME_BASE_AGENT_ID, Env:HOME_BASE_AGENT_TOKEN, Env:HOME_BASE_ENV_FILE -ErrorAction SilentlyContinue
  Remove-Item Env:SUPABASE_SECRET_KEY, Env:SUPABASE_SERVICE_ROLE_KEY -ErrorAction SilentlyContinue
  & $TunnelClient run --profile $Profile
  $clientExit = $LASTEXITCODE
} finally {
  Remove-Item Env:HOME_BASE_PROJECTS_TOKEN, Env:CONTROL_PLANE_API_KEY -ErrorAction SilentlyContinue
}
exit $clientExit
