# =============================================================================
# HRM — EXPORTACIÓN ESTRUCTURAL DE PRODUCCIÓN (SOLO LECTURA, SIN DATOS) para elevar la fidelidad de HRM Testing
# =============================================================================
# Genera, FUERA del repositorio, dos archivos con nombres únicos (nunca sobrescribe):
#   1) prod_structural_metadata_<ts>.json : salida de 16_prod_structural_metadata_readonly.sql (columnas, NOT NULL, DEFAULT,
#      CHECK, PK, FK, UNIQUE, índices, triggers, funciones (solo md5), políticas RLS, privilegios, enums)
#   2) prod_schema_only_<ts>.sql          : pg_dump --schema-only del esquema public (DDL; CERO filas)
# Garantías: sesión en modo solo lectura (default_transaction_read_only=on), pg_dump --schema-only, sslmode=verify-full,
# contraseña por entrada segura (nunca en archivos ni en el chat). NO modifica producción.
#
# EJECUTAR SOLO CON AUTORIZACIÓN EXPRESA (es una conexión a producción, aunque de solo lectura):
#   powershell -ExecutionPolicy Bypass -File scripts/export-production-structure.ps1 -PoolerHost "<aws-...pooler.supabase.com>"
# Luego: comparar con la opción [B] de scripts/hrm-testing-session.ps1 (o node scripts/compare-structural-metadata.mjs).
# =============================================================================
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PoolerHost,
  [int]$PoolerPort = 5432,
  [string]$ProdRef = "pvcjaxqcgiqlhjxkpbuk",
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [string]$OutDir = "C:\Respaldos\HRM",
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin",
  [switch]$DryRun
)
$ErrorActionPreference = "Stop"
if ($PoolerHost.ToLower() -notmatch '^aws-[a-z0-9-]+\.pooler\.supabase\.com$') { throw "ABORTADO: -PoolerHost no tiene formato de Session Pooler de Supabase." }
if ($ProdRef -eq "pxtsmwxeyruabdottqnl") { throw "ABORTADO: pxtsmwxeyruabdottqnl es HRM Testing; este script exporta la estructura de PRODUCCIÓN." }
foreach ($f in @("$PgBinDir\pg_dump.exe", "$PgBinDir\psql.exe", $SslRootCertPath, "docs\migrations\phase1a\testing-env\16_prod_structural_metadata_readonly.sql")) {
  if (-not (Test-Path $f)) { throw "ABORTADO: no se encontró '$f'." }
}
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$ts = Get-Date -Format "yyyyMMdd_HHmmss"
$jsonOut = Join-Path $OutDir "prod_structural_metadata_$ts.json"
$ddlOut = Join-Path $OutDir "prod_schema_only_$ts.sql"
foreach ($f in @($jsonOut, $ddlOut)) { if (Test-Path $f) { throw "ABORTADO: '$f' ya existe; no se sobrescribe." } }

if ($DryRun) {
  Write-Host "[DRY-RUN] Se conectaría a postgres.$ProdRef@$PoolerHost`:$PoolerPort (verify-full, solo lectura) y escribiría:`n  $jsonOut`n  $ddlOut"
  return
}

$sec = Read-Host -Prompt "Contraseña PostgreSQL de PRODUCCIÓN (postgres.$ProdRef@$PoolerHost)" -AsSecureString
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $env:PGHOST = $PoolerHost; $env:PGPORT = "$PoolerPort"; $env:PGUSER = "postgres.$ProdRef"; $env:PGDATABASE = "postgres"
  $env:PGPASSWORD = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  $env:PGSSLMODE = "verify-full"; $env:PGSSLROOTCERT = $SslRootCertPath
  $env:PGOPTIONS = "-c default_transaction_read_only=on"

  Write-Host "1/2 Metadatos estructurales (solo catálogos, sin datos)..."
  $raw = & "$PgBinDir\psql.exe" --no-password -t -A -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\testing-env\16_prod_structural_metadata_readonly.sql"
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: falló la extracción de metadatos." }
  $line = ($raw | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
  if (-not $line) { throw "ABORTADO: la consulta no devolvió JSON." }
  [System.IO.File]::WriteAllText($jsonOut, $line, (New-Object System.Text.UTF8Encoding($false)))

  Write-Host "2/2 DDL del esquema public (pg_dump --schema-only: cero filas)..."
  & "$PgBinDir\pg_dump.exe" --no-password --schema-only --schema=public --no-owner --file="$ddlOut"
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: falló pg_dump --schema-only." }
  if (Select-String -Path $ddlOut -Pattern '^COPY .* FROM stdin;' -Quiet) { Remove-Item $ddlOut -Force; throw "ABORTADO: el volcado contenía datos (COPY); eliminado." }

  Write-Host "[OK] Generados (fuera del repositorio):`n  $jsonOut`n  $ddlOut"
}
finally {
  Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE, Env:\PGSSLMODE, Env:\PGSSLROOTCERT, Env:\PGOPTIONS -ErrorAction SilentlyContinue
  if ($bstr) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
