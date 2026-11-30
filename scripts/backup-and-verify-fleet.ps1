# =============================================================================
# FLEET_MANAGERT (pxtsmwxeyruabdottqnl) — RESPALDO Y VERIFICACIÓN AUTOMATIZADA
# =============================================================================
# Uso manual (NO se ejecuta automáticamente):
#   powershell -ExecutionPolicy Bypass -File scripts/backup-and-verify-fleet.ps1
# =============================================================================

[CmdletBinding()]
param(
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin",
  [string]$BackupDir = "C:\Respaldos\FleetManager",
  [string]$InventoryJsonPath = "",
  [string]$ExistingDumpFile = "",
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [string]$FleetHost = "db.pxtsmwxeyruabdottqnl.supabase.co",
  [int]$FleetPort = 5432,
  [string]$FleetUser = "postgres",
  [string]$LocalVerifyHost = "127.0.0.1",
  [int]$LocalVerifyPort = 5432,
  [string]$LocalVerifyUser = "postgres"
)

$ErrorActionPreference = "Stop"
$ProjectRef = "pxtsmwxeyruabdottqnl"
$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"

# 1. Validación estricta de la referencia exacta de Fleet_Managert
$isDirectFleet = ($FleetHost.ToLower() -eq "db.$ProjectRef.supabase.co") -and ($FleetUser -eq "postgres")
$isPoolerFleet = ($FleetHost.ToLower() -match "^aws-[a-z0-9-]+\.pooler\.supabase\.com$") -and ($FleetUser -eq "postgres.$ProjectRef")
if (-not ($isDirectFleet -or $isPoolerFleet)) {
  throw "ABORTADO: El destino ($FleetUser@$FleetHost) no corresponde exactamente a Fleet_Managert ($ProjectRef)."
}

# 2. Restauración exclusivamente en PostgreSQL local
if ($LocalVerifyHost.ToLower() -notin @("127.0.0.1", "localhost", "::1")) {
  throw "ABORTADO: La restauración de verificación solo está permitida en PostgreSQL local (127.0.0.1 / localhost / ::1)."
}

# 3. Certificado CA obligatorio para sslmode=verify-full
if (-not (Test-Path $SslRootCertPath)) {
  throw "ABORTADO: No existe el certificado CA en '$SslRootCertPath'. Descárguelo desde Supabase Dashboard (Fleet_Managert -> Settings -> Database -> SSL Configuration) antes de ejecutar."
}

$PgDump    = Join-Path $PgBinDir "pg_dump.exe"
$PgDumpAll = Join-Path $PgBinDir "pg_dumpall.exe"
$PgRestore = Join-Path $PgBinDir "pg_restore.exe"
$Psql      = Join-Path $PgBinDir "psql.exe"
$CreateDb  = Join-Path $PgBinDir "createdb.exe"
$DropDb    = Join-Path $PgBinDir "dropdb.exe"

foreach ($exe in @($PgDump, $PgDumpAll, $PgRestore, $Psql, $CreateDb, $DropDb)) {
  if (-not (Test-Path $exe)) { throw "No se encontró el binario requerido: $exe" }
}

New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null

# 4. Nombres únicos garantizados (sin sobrescribir respaldos anteriores)
$DumpFile   = Join-Path $BackupDir "fleet_public_$Timestamp.dump"
$PlainFile  = Join-Path $BackupDir "fleet_public_$Timestamp.sql"
$RolesFile  = Join-Path $BackupDir "fleet_roles_$Timestamp.sql"
$VerifyJson = Join-Path $BackupDir "fleet_restore_verify_$Timestamp.json"
foreach ($f in @($DumpFile, $PlainFile, $RolesFile, $VerifyJson)) {
  if (Test-Path $f) { throw "ABORTADO: El archivo '$f' ya existe; no se sobrescriben respaldos previos." }
}

# 5. Verificación previa de autenticación local ANTES de conectar al remoto
$secLocal = Read-Host -Prompt "Contraseña del PostgreSQL local ($LocalVerifyHost`:$LocalVerifyPort)" -AsSecureString
$bstrLocal = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secLocal)
$localPwdPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrLocal)

try {
  $env:PGHOST = $LocalVerifyHost
  $env:PGPORT = "$LocalVerifyPort"
  $env:PGUSER = $LocalVerifyUser
  $env:PGDATABASE = "postgres"
  $env:PGPASSWORD = $localPwdPlain

  Write-Host "0/5 Verificando conectividad y autenticación local..."
  & $Psql --no-password -v ON_ERROR_STOP=1 -c "SELECT version();" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló la autenticación con el PostgreSQL local." }
}
finally {
  Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE -ErrorAction SilentlyContinue
}

# 6. Respaldo remoto (u omisión controlada si se retoma desde -ExistingDumpFile)
if ($ExistingDumpFile) {
  if (-not (Test-Path $ExistingDumpFile)) { throw "ABORTADO: No existe el respaldo indicado en -ExistingDumpFile: '$ExistingDumpFile'." }
  $DumpFile = $ExistingDumpFile
  Write-Host "1/5 - 2/5 Omitidos: retomando verificación con respaldo existente '$DumpFile'."
  Write-Host "3/5 Verificando índice del archivo .dump existente..."
  $toc = & $PgRestore --list "$DumpFile"
  if ($LASTEXITCODE -ne 0 -or -not $toc) { throw "ABORTADO: El archivo .dump existente no es legible por pg_restore." }
  Write-Host "    Objetos en .dump: $($toc.Count)"
} else {
  $secFleet = Read-Host -Prompt "Contraseña PostgreSQL de Fleet_Managert ($ProjectRef)" -AsSecureString
  $bstrFleet = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secFleet)

  try {
    $env:PGHOST = $FleetHost
    $env:PGPORT = "$FleetPort"
    $env:PGUSER = $FleetUser
    $env:PGDATABASE = "postgres"
    $env:PGSSLMODE = "verify-full"
    $env:PGSSLROOTCERT = $SslRootCertPath
    $env:PGPASSWORD = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrFleet)

    Write-Host "1/5 Exportando respaldo binario (.dump) con TLS verify-full..."
    & $PgDump --format=custom --schema=public --no-password --file="$DumpFile"
    if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló pg_dump (.dump)." }

    Write-Host "2/5 Exportando respaldo SQL plano (.sql) y roles..."
    & $PgDump --format=plain --schema=public --clean --if-exists --no-password --file="$PlainFile"
    if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló pg_dump (.sql)." }

    & $Psql --no-password -v ON_ERROR_STOP=1 --tuples-only --no-align -c "SELECT rolname || '|canlogin=' || rolcanlogin || '|bypassrls=' || rolbypassrls FROM pg_catalog.pg_roles WHERE rolname NOT LIKE 'pg\_%' AND rolname NOT LIKE 'supabase%' ORDER BY rolname;" | Out-File -Encoding utf8 "$RolesFile"
    if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló exportación de roles." }

    Write-Host "3/5 Verificando índice del archivo .dump..."
    $toc = & $PgRestore --list "$DumpFile"
    if ($LASTEXITCODE -ne 0 -or -not $toc) { throw "ABORTADO: El archivo .dump no es legible por pg_restore." }
    Write-Host "    Objetos en .dump: $($toc.Count)"
  }
  finally {
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrFleet)
    Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE, Env:\PGSSLMODE, Env:\PGSSLROOTCERT -ErrorAction SilentlyContinue
  }
}

# 7. Restauración exclusivamente local y comparación contra inventario original
$TempDb = "fleet_restore_check_$Timestamp"
try {
  $env:PGHOST = $LocalVerifyHost
  $env:PGPORT = "$LocalVerifyPort"
  $env:PGUSER = $LocalVerifyUser
  $env:PGPASSWORD = $localPwdPlain

  Write-Host "4/5 Creando base temporal '$TempDb' con roles base Supabase y restaurando..."
  & $CreateDb --no-password "$TempDb"
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: No se pudo crear la base temporal $TempDb." }

  $prepTempDb = "DROP SCHEMA IF EXISTS public CASCADE; DO `$`$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','supabase_admin','dashboard_user'] LOOP IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF; END LOOP; END `$`$;"
  & $Psql --dbname="$TempDb" --no-password -v ON_ERROR_STOP=1 -c "$prepTempDb" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló preparación de roles/esquema en $TempDb." }

  & $PgRestore --dbname="$TempDb" --no-owner --no-privileges --exit-on-error --no-password "$DumpFile"
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló pg_restore sobre $TempDb." }

  Write-Host "5/5 Verificando estructura, conteos y content_md5..."
  $InvSql = Join-Path $PSScriptRoot "..\docs\migrations\phase1a\testing-env\10_fleet_inventory_readonly.sql"
  $rawOut = & $Psql --dbname="$TempDb" --tuples-only --no-align --no-password -v ON_ERROR_STOP=1 --file="$InvSql"
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló consulta de verificación sobre $TempDb." }

  $jsonLine = ($rawOut | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
  if (-not $jsonLine) { throw "ABORTADO: No se obtuvo JSON de verificación desde $TempDb." }
  $jsonLine | Out-File -Encoding utf8 "$VerifyJson"

  if ($InventoryJsonPath -and (Test-Path $InventoryJsonPath)) {
    $orig = Get-Content $InventoryJsonPath -Raw | ConvertFrom-Json
    if ($orig -is [System.Array] -and $orig.Count -gt 0) { $orig = $orig[0] }
    if ($orig.fleet_inventory) { $orig = $orig.fleet_inventory }
    $rest = Get-Content $VerifyJson -Raw | ConvertFrom-Json
    if ($rest.fleet_inventory) { $rest = $rest.fleet_inventory }

    $origTables = @($orig.public_tables | Sort-Object relname)
    $restTables = @($rest.public_tables | Sort-Object relname)
    if ($origTables.Count -eq 0 -or $origTables.Count -ne $restTables.Count) {
      throw "ABORTADO: Cantidad de tablas distinta (original=$($origTables.Count) vs restaurado=$($restTables.Count))."
    }

    for ($i = 0; $i -lt $origTables.Count; $i++) {
      $o = $origTables[$i]; $r = $restTables[$i]
      if ($o.relname -ne $r.relname -or $o.relkind -ne $r.relkind -or $o.rls_enabled -ne $r.rls_enabled) {
        throw "ABORTADO: Discrepancia estructural en tabla '$($o.relname)' vs '$($r.relname)'."
      }
      if ("$($o.exact_rows):$($o.content_md5)" -ne "$($r.exact_rows):$($r.content_md5)") {
        throw "ABORTADO: Discrepancia de datos en '$($o.relname)': original=$($o.exact_rows):$($o.content_md5) vs restaurado=$($r.exact_rows):$($r.content_md5)."
      }
    }
    Write-Host "    OK: Estructura, conteos y content_md5 idénticos en las $($origTables.Count) tablas." -ForegroundColor Green
  } else {
    Write-Host "    Restauración verificada sin JSON de origen (especifique -InventoryJsonPath para comparar 1:1)." -ForegroundColor Yellow
  }
}
finally {
  & $DropDb --if-exists --no-password "$TempDb" 2>$null
  [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrLocal)
  Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE -ErrorAction SilentlyContinue
}
