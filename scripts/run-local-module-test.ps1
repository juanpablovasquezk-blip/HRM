# =============================================================================
# Ejecuta un archivo de prueba Node contra una instancia PostgreSQL 17 DESECHABLE con la línea base HRM
# (bootstrap sintético) + migración 1A.1 + proyecciones adicionales de docs/migrations/phase1a/projections/*.sql.
# No usa credenciales ni toca Supabase. Cada ejecución crea y destruye su propia instancia.
#   powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-dashboard.test.mjs -Port 54331
# Para ejecuciones en paralelo use puertos y directorios distintos (-Port / -WorkDir).
# =============================================================================
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Test,
  [int]$Port = 54329,
  [string]$WorkDir = "",
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin",
  [switch]$WithPhase1a2
)
$ErrorActionPreference = "Stop"
if (-not $WorkDir) { $WorkDir = Join-Path $env:TEMP "hrm_pg_module_$Port" }
if (-not (Test-Path $Test)) { throw "No existe la prueba '$Test'." }
if (Test-Path $WorkDir) {
  if (Test-Path "$WorkDir\data\postmaster.pid") { & "$PgBinDir\pg_ctl.exe" -D "$WorkDir\data" stop -m fast 2>&1 | Out-Null }
  Remove-Item $WorkDir -Recurse -Force
}
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
$proc = $null; $code = 1
try {
  & "$PgBinDir\initdb.exe" -D "$WorkDir\data" -U postgres --auth=trust -E UTF8 --locale=C | Out-Null
  $proc = Start-Process -FilePath "$PgBinDir\postgres.exe" -ArgumentList @("-D", "$WorkDir\data", "-p", "$Port", "-c", "listen_addresses=127.0.0.1") -WindowStyle Hidden -PassThru -RedirectStandardError "$WorkDir\pg.log"
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) { & "$PgBinDir\pg_isready.exe" -h 127.0.0.1 -p $Port -q; if ($LASTEXITCODE -eq 0) { $ready = $true; break }; Start-Sleep -Milliseconds 500 }
  if (-not $ready) { throw "La instancia desechable no inició (ver $WorkDir\pg.log)." }
  $env:TEST_DATABASE_URL = "postgresql://postgres@127.0.0.1:$Port/postgres"; $env:AUTHORIZED_HRM_TESTING_REFS = "local"
  & node scripts/verify-phase1a-postgres-integration.mjs --phase=bootstrap | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Falló el bootstrap local." }
  $psql = "$PgBinDir\psql.exe"
  $files = @("docs\migrations\phase1a\01_phase1a1_rls_and_security_up.sql")
  if ($WithPhase1a2) { $files += "docs\migrations\phase1a\02_phase1a2_private_documents_bucket_up.sql" }
  $files += (Get-ChildItem "docs\migrations\phase1a\projections\*.sql" -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object { $_.FullName })
  $env:PGOPTIONS = "-c client_min_messages=warning"
  $prevEap = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  foreach ($f in $files) {
    & $psql -h 127.0.0.1 -p $Port -U postgres -v ON_ERROR_STOP=1 -q -f $f 2>&1 | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) { $ErrorActionPreference = $prevEap; throw "Falló al aplicar $f" }
  }
  $ErrorActionPreference = $prevEap; Remove-Item Env:\PGOPTIONS -ErrorAction SilentlyContinue
  & node $Test
  $code = $LASTEXITCODE
}
finally {
  Remove-Item Env:\TEST_DATABASE_URL, Env:\AUTHORIZED_HRM_TESTING_REFS -ErrorAction SilentlyContinue
  if (Test-Path "$WorkDir\data\postmaster.pid") { & "$PgBinDir\pg_ctl.exe" -D "$WorkDir\data" stop -m fast 2>&1 | Out-Null }
  if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
}
exit $code
