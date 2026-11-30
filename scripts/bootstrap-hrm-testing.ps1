# =============================================================================
# HRM TESTING (pxtsmwxeyruabdottqnl) — BOOTSTRAP DE ESTRUCTURA Y DATOS SINTÉTICOS
# =============================================================================
# Inicializa la estructura equivalente a HRM productivo + datos 100% sintéticos
# en pxtsmwxeyruabdottqnl SIN aplicar todavía las migraciones 1A.1 ni 1A.2.
#
# Uso:
#   powershell -ExecutionPolicy Bypass -File scripts/bootstrap-hrm-testing.ps1
# =============================================================================

[CmdletBinding()]
param(
  [string]$PoolerHost = "aws-0-sa-east-1.pooler.supabase.com",
  [int]$PoolerPort = 5432,
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [ValidateSet("bootstrap", "1a1", "1a2", "full")]
  [string]$Phase = "bootstrap"
)

$ErrorActionPreference = "Stop"
$ProjectRef = "pxtsmwxeyruabdottqnl"

if (-not (Test-Path $SslRootCertPath)) {
  throw "ABORTADO: No existe el certificado CA en '$SslRootCertPath'."
}

$envLocalPath = Join-Path (Get-Location) ".env.local"
if (Test-Path $envLocalPath) {
  $prodLine = Get-Content $envLocalPath | Where-Object { $_ -match "^NEXT_PUBLIC_SUPABASE_URL=" } | Select-Object -First 1
  if ($prodLine) {
    $prodUrl = ($prodLine -replace "^NEXT_PUBLIC_SUPABASE_URL=", "").Trim("'""")
    $prodHost = ([uri]$prodUrl).Host.ToLower()
    if ($prodHost -like "*$ProjectRef*") {
      throw "ABORTADO: El proyecto objetivo ($ProjectRef) coincide con .env.local ($prodHost)."
    }
  }
}

$secPwd = Read-Host -Prompt "Contraseña PostgreSQL de HRM Testing (postgres.$ProjectRef@$PoolerHost)" -AsSecureString
$bstrPwd = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
$pwdPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrPwd)

$secApiKey = Read-Host -Prompt "(Opcional) Nueva Publishable Key (sb_publishable_...) de HRM Testing para validar REST API (Enter para omitir)" -AsSecureString
$bstrKey = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secApiKey)
$apiKeyPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrKey)

try {
  $encodedUser = [uri]::EscapeDataString("postgres.$ProjectRef")
  $encodedPwd = [uri]::EscapeDataString($pwdPlain)
  $env:AUTHORIZED_HRM_TESTING_REFS = $ProjectRef
  $env:PGSSLROOTCERT = $SslRootCertPath
  $env:TEST_DATABASE_URL = "postgresql://${encodedUser}:${encodedPwd}@${PoolerHost}:${PoolerPort}/postgres"

  Write-Host "1/2 Ejecutando verify-phase1a-postgres-integration.mjs --phase=$Phase sobre $ProjectRef..."
  & node scripts/verify-phase1a-postgres-integration.mjs "--phase=$Phase"
  if ($LASTEXITCODE -ne 0) {
    throw "ABORTADO: Falló verify-phase1a-postgres-integration.mjs --phase=$Phase (código $LASTEXITCODE)."
  }

  if ($apiKeyPlain) {
    Write-Host "2/2 Verificando compatibilidad HTTP REST con nueva API Key (sb_publishable_...)..."
    $headers = @{ apikey = $apiKeyPlain; Authorization = "Bearer $apiKeyPlain" }
    try {
      $resp = Invoke-WebRequest -Uri "https://$ProjectRef.supabase.co/rest/v1/" -Headers $headers -Method Get -UseBasicParsing
      Write-Host "[OK] REST API respondió HTTP $($resp.StatusCode) usando la nueva Publishable Key (llaves legacy deshabilitadas)."
    } catch {
      Write-Warning "REST API devolvió error con la clave ingresada: $($_.Exception.Message)"
    }
  } else {
    Write-Host "2/2 Verificación HTTP REST omitida (no se ingresó sb_publishable_...)."
  }
}
finally {
  Remove-Item Env:\TEST_DATABASE_URL, Env:\AUTHORIZED_HRM_TESTING_REFS, Env:\PGSSLROOTCERT -ErrorAction SilentlyContinue
  if ($bstrPwd) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrPwd) }
  if ($bstrKey) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrKey) }
}
