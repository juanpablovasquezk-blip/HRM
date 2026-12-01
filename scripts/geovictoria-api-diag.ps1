# =============================================================================
# GEOVICTORIA API — DIAGNÓSTICO DE SOLO LECTURA (DPAPI + EJECUCIÓN ÚNICA)
# =============================================================================
# Almacena ConsumerKey y ConsumerSecret cifrados con Windows DPAPI en
# %LOCALAPPDATA%\GeoVictoria\api_diag_credentials.clixml (fuera del repo/Git)
# y ejecuta consultas de solo lectura usando ambos mecanismos oficiales:
#   - apiv3 (OAuth 1.0 HMAC-SHA1)
#   - customerapi (Token Bearer vía POST /api/v1/Login)
#
# Uso único:
#   powershell -ExecutionPolicy Bypass -File scripts/geovictoria-api-diag.ps1
# =============================================================================

[CmdletBinding()]
param(
  [string]$ApiV3Url = "https://apiv3.geovictoria.com",
  [string]$CustomerApiUrl = "https://customerapi.geovictoria.com",
  [int]$DaysBack = 7,
  [int]$MaxWorkers = 5,
  [ValidateSet("1", "2", "3")]
  [string]$Phase = "1",
  [switch]$ResetCredentials
)

$ErrorActionPreference = "Stop"

if ($ApiV3Url -notmatch "^https://") {
  throw "ABORTADO: ApiV3Url debe usar HTTPS ($ApiV3Url)."
}
if ($CustomerApiUrl -notmatch "^https://") {
  throw "ABORTADO: CustomerApiUrl debe usar HTTPS ($CustomerApiUrl)."
}

$credDir = Join-Path $env:LOCALAPPDATA "GeoVictoria"
$credFile = Join-Path $credDir "api_diag_credentials.clixml"

if ($ResetCredentials -and (Test-Path $credFile)) {
  Remove-Item $credFile -Force
  Write-Host "Credenciales DPAPI de GeoVictoria eliminadas."
}

$secKey = $null
$secSecret = $null

if (Test-Path $credFile) {
  try {
    $stored = Import-Clixml -Path $credFile
    $secKey = $stored.ConsumerKey
    $secSecret = $stored.ConsumerSecret
    if ($secKey -and $secSecret) {
      Write-Host "=== GeoVictoria API Diag — Credenciales cargadas desde almacén DPAPI del SO ==="
    } else {
      $secKey = $null
      $secSecret = $null
    }
  } catch {
    Write-Warning "No se pudieron descifrar las credenciales DPAPI guardadas; se solicitarán nuevamente."
    $secKey = $null
    $secSecret = $null
  }
}

if (-not $secKey -or -not $secSecret) {
  Write-Host "=== GeoVictoria API Diag — Configuración segura de credenciales (DPAPI) ==="
  Write-Host "Las credenciales se cifrarán con DPAPI del usuario actual en '$credFile' (fuera del repositorio)."
  $secKey = Read-Host -Prompt "1/2 GeoVictoria ConsumerKey (Clave API)" -AsSecureString
  $secSecret = Read-Host -Prompt "2/2 GeoVictoria ConsumerSecret (Secreto)" -AsSecureString

  if (-not (Test-Path $credDir)) {
    New-Item -ItemType Directory -Path $credDir -Force | Out-Null
  }
  @{ ConsumerKey = $secKey; ConsumerSecret = $secSecret } | Export-Clixml -Path $credFile
  Write-Host "Credenciales guardadas de forma segura en el almacén DPAPI del sistema operativo." -ForegroundColor Green
}

$bstrKey = [IntPtr]::Zero
$bstrSecret = [IntPtr]::Zero

try {
  $bstrKey = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secKey)
  $plainKey = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrKey).Trim()

  $bstrSecret = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secSecret)
  $plainSecret = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrSecret).Trim()

  if (-not $plainKey -or -not $plainSecret) {
    throw "ConsumerKey y ConsumerSecret son obligatorios."
  }

  $env:GV_CONSUMER_KEY = $plainKey
  $env:GV_CONSUMER_SECRET = $plainSecret
  $env:GV_APIV3_URL = $ApiV3Url.TrimEnd("/")
  $env:GV_CUSTOMERAPI_URL = $CustomerApiUrl.TrimEnd("/")
  $env:GV_DAYS_BACK = [string]$DaysBack
  $env:GV_MAX_WORKERS = [string]$MaxWorkers

  $scriptName = switch ($Phase) {
    "2" { "geovictoria-api-phase2.mjs" }
    "3" { "geovictoria-api-phase3.mjs" }
    default { "geovictoria-api-diag.mjs" }
  }
  $scriptPath = Join-Path $PSScriptRoot $scriptName
  & node $scriptPath
  if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
  }
} finally {
  Remove-Item Env:\GV_CONSUMER_KEY, Env:\GV_CONSUMER_SECRET, Env:\GV_APIV3_URL, Env:\GV_CUSTOMERAPI_URL, Env:\GV_DAYS_BACK, Env:\GV_MAX_WORKERS -ErrorAction SilentlyContinue
  $plainKey = $null
  $plainSecret = $null
  if ($bstrKey -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrKey) }
  if ($bstrSecret -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrSecret) }
  Write-Host "`nSesión finalizada y credenciales limpiadas de memoria."
}
