# =============================================================================
# HRM — Auditoría de SOLO LECTURA en Producción (una sola entrada de contraseña)
# Ejecuta en una sola sesión:
#   1) Exportación estructural (16_prod_structural_metadata_readonly.sql + pg_dump --schema-only)
#   2) Auth users sin perfil válido (17_auth_users_without_profile_readonly.sql)
#   3) Estado de cuenta MARCELA (18_marcela_account_status_readonly.sql)
# Todas las conexiones usan default_transaction_read_only=on y sslmode=verify-full.
# NO modifica producción ni guarda contraseñas. Solo ejecutar con autorización expresa.
# =============================================================================
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PoolerHost,
  [int]$PoolerPort = 5432,
  [string]$ProdRef = "pvcjaxqcgiqlhjxkpbuk",
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [string]$OutDir = "C:\Respaldos\HRM",
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin"
)
$ErrorActionPreference = "Stop"
if ($PoolerHost.ToLower() -notmatch '^aws-[a-z0-9-]+\.pooler\.supabase\.com$') { throw "ABORTADO: -PoolerHost inválido." }
if ($ProdRef -eq "pxtsmwxeyruabdottqnl") { throw "ABORTADO: Use este script solo para producción, no Testing." }
if (Test-Path ".env.local") {
  $envLine = (Get-Content ".env.local" | Where-Object { $_ -match '^NEXT_PUBLIC_SUPABASE_URL=' } | Select-Object -First 1)
  if ($envLine -and $envLine -notmatch [regex]::Escape("https://$ProdRef.supabase.co")) {
    throw "ABORTADO: -ProdRef ($ProdRef) no coincide con NEXT_PUBLIC_SUPABASE_URL en .env.local."
  }
}
foreach ($f in @("$PgBinDir\pg_dump.exe", "$PgBinDir\psql.exe", $SslRootCertPath,
  "docs\migrations\phase1a\testing-env\16_prod_structural_metadata_readonly.sql",
  "docs\migrations\phase1a\testing-env\17_auth_users_without_profile_readonly.sql",
  "docs\migrations\phase1a\testing-env\18_marcela_account_status_readonly.sql")) {
  if (-not (Test-Path $f)) { throw "ABORTADO: no se encontró '$f'." }
}
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$ts = Get-Date -Format "yyyyMMdd_HHmmss"
$jsonOut = Join-Path $OutDir "prod_structural_metadata_$ts.json"
$ddlOut = Join-Path $OutDir "prod_schema_only_$ts.sql"

$sec = Read-Host -Prompt "Contraseña PostgreSQL de PRODUCCIÓN (postgres.$ProdRef@$PoolerHost)" -AsSecureString
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
try {
  $env:PGHOST = $PoolerHost; $env:PGPORT = "$PoolerPort"; $env:PGUSER = "postgres.$ProdRef"; $env:PGDATABASE = "postgres"
  $env:PGPASSWORD = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
  $env:PGSSLMODE = "verify-full"; $env:PGSSLROOTCERT = $SslRootCertPath
  $env:PGOPTIONS = "-c default_transaction_read_only=on"

  Write-Host "1/4 Exportando metadatos estructurales (solo catálogos)..."
  $raw = & "$PgBinDir\psql.exe" --no-password -t -A -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\testing-env\16_prod_structural_metadata_readonly.sql"
  if ($LASTEXITCODE -ne 0) { throw "Falló 16_prod_structural_metadata_readonly.sql" }
  $line = ($raw | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
  [System.IO.File]::WriteAllText($jsonOut, $line, (New-Object System.Text.UTF8Encoding($false)))

  Write-Host "2/4 Exportando DDL (pg_dump --schema-only: cero filas)..."
  & "$PgBinDir\pg_dump.exe" --no-password --schema-only --schema=public --no-owner --file="$ddlOut"
  if ($LASTEXITCODE -ne 0) { throw "Falló pg_dump --schema-only" }
  if (Select-String -Path $ddlOut -Pattern '^COPY .* FROM stdin;' -Quiet) { Remove-Item $ddlOut -Force; throw "ABORTADO: DDL contenía COPY." }

  Write-Host "`n3/4 Auth users sin perfil válido en public.users (SOLO LECTURA):"
  & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\testing-env\17_auth_users_without_profile_readonly.sql"

  Write-Host "`n4/4 Estado de cuenta MARCELA (SOLO LECTURA, correo enmascarado):"
  & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\testing-env\18_marcela_account_status_readonly.sql"

  Write-Host "`n[OK] Auditoría de solo lectura completada."
  Write-Host "DDL (solo estructura): $ddlOut"
  Write-Host "JSON para ingresar en opción [B] de hrm-testing-session.ps1:"
  Write-Host "  $jsonOut" -ForegroundColor Green
}
finally {
  Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE, Env:\PGSSLMODE, Env:\PGSSLROOTCERT, Env:\PGOPTIONS -ErrorAction SilentlyContinue
  if ($bstr) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
