# =============================================================================
# Pruebas REALES de integración 1A.1/1A.2 en una instancia PostgreSQL 17 DESECHABLE
# (puerto 54329, solo 127.0.0.1, auth=trust, directorio temporal propio).
# NO usa tu PostgreSQL local persistente, ni Supabase, ni credenciales.
#   powershell -ExecutionPolicy Bypass -File scripts/run-local-integration.ps1 -Phase 1a1
# =============================================================================
[CmdletBinding()]
param(
  [ValidateSet("bootstrap", "1a1", "1a2", "full")][string]$Phase = "1a1",
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin",
  [int]$Port = 54329,
  [string]$OpenApiJson = "",
  [string]$WorkDir = (Join-Path $env:TEMP "hrm_pg_throwaway")
)
$ErrorActionPreference = "Stop"
$started = $false
if (Test-Path $WorkDir) {
  if (Test-Path "$WorkDir\data\postmaster.pid") { & "$PgBinDir\pg_ctl.exe" -D "$WorkDir\data" stop -m fast 2>&1 | Out-Null }
  Remove-Item $WorkDir -Recurse -Force
}
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
try {
  & "$PgBinDir\initdb.exe" -D "$WorkDir\data" -U postgres --auth=trust -E UTF8 --locale=C | Out-Null
  $pgProc = Start-Process -FilePath "$PgBinDir\postgres.exe" -ArgumentList @("-D","$WorkDir\data","-p","$Port","-c","listen_addresses=127.0.0.1") -WindowStyle Hidden -PassThru -RedirectStandardError "$WorkDir\pg.log"
  $started = $true
  $ready = $false
  for ($i = 0; $i -lt 40; $i++) {
    & "$PgBinDir\pg_isready.exe" -h 127.0.0.1 -p $Port -q
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
    Start-Sleep -Milliseconds 500
  }
  if (-not $ready) { throw "La instancia desechable no inició. Ver $WorkDir\pg.log" }
  $env:TEST_DATABASE_URL = "postgresql://postgres@127.0.0.1:$Port/postgres"
  $env:AUTHORIZED_HRM_TESTING_REFS = "local"
  & node scripts/verify-phase1a-postgres-integration.mjs "--phase=$Phase"
  $code = $LASTEXITCODE
  if ($OpenApiJson -and (Test-Path $OpenApiJson)) {
    Write-Host "--- Comparación de columnas bootstrap vs catálogo productivo (solo metadatos) ---"
    & node scripts/compare-bootstrap-schema.mjs $OpenApiJson
  }
  exit $code
}
finally {
  Remove-Item Env:\TEST_DATABASE_URL, Env:\AUTHORIZED_HRM_TESTING_REFS -ErrorAction SilentlyContinue
  if ($started) {
    if (Test-Path "$WorkDir\data\postmaster.pid") { & "$PgBinDir\pg_ctl.exe" -D "$WorkDir\data" stop -m fast 2>&1 | Out-Null }
    if ($pgProc -and -not $pgProc.HasExited) { Stop-Process -Id $pgProc.Id -Force -ErrorAction SilentlyContinue }
  }
}

