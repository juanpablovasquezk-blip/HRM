# =============================================================================
# HRM TESTING (pxtsmwxeyruabdottqnl) — VERIFICACIÓN PREVIA Y LIMPIEZA CONTROLADA
# =============================================================================
# Por defecto ejecuta ÚNICAMENTE verificaciones de SOLO LECTURA.
# Para ejecutar la limpieza controlada (cuando sea autorizada), usar -ExecuteCleanup.
#
# Uso (solo lectura):
#   powershell -ExecutionPolicy Bypass -File scripts/prepare-hrm-testing-env.ps1 -PoolerHost "<AWS_POOLER_HOST>"
# =============================================================================

[CmdletBinding()]
param(
  [string]$PoolerHost = "",
  [int]$PoolerPort = 5432,
  [string]$PoolerUser = "postgres.pxtsmwxeyruabdottqnl",
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [string]$InventoryJsonPath = "C:\Respaldos\FleetManager\fleet_inventory_pre_backup.json",
  [string]$CleanupSqlPath = "docs\migrations\phase1a\testing-env\11_fleet_cleanup_guarded.sql",
  [string]$InventorySqlPath = "docs\migrations\phase1a\testing-env\10_fleet_inventory_readonly.sql",
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin",
  [string]$ReportDir = "C:\Respaldos\FleetManager",
  [switch]$TestLocal,
  [string]$LocalVerifyHost = "127.0.0.1",
  [int]$LocalVerifyPort = 5432,
  [string]$LocalVerifyUser = "postgres",
  [string]$LocalTestDumpFile = "C:\Respaldos\FleetManager\fleet_public_20261127_204906.dump",
  [switch]$ExecuteCleanup
)

$ErrorActionPreference = "Stop"
$ProjectRef = "pxtsmwxeyruabdottqnl"
$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"

if (-not $TestLocal) {
  # 1. Validar que el Session Pooler pertenece exactamente a pxtsmwxeyruabdottqnl
  if (-not ($PoolerHost.ToLower() -match "^aws-[a-z0-9-]+\.pooler\.supabase\.com$")) {
    throw "ABORTADO: -PoolerHost ('$PoolerHost') no tiene formato válido de Supabase Session Pooler (aws-*.pooler.supabase.com)."
  }
  if ($PoolerUser -ne "postgres.$ProjectRef") {
    throw "ABORTADO: -PoolerUser debe ser exactamente 'postgres.$ProjectRef'."
  }
} else {
  if ($LocalVerifyHost.ToLower() -notin @("127.0.0.1", "localhost", "::1")) {
    throw "ABORTADO: -TestLocal solo está permitido en PostgreSQL local (127.0.0.1 / localhost / ::1)."
  }
  if (-not (Test-Path $LocalTestDumpFile)) {
    throw "ABORTADO: No existe el respaldo local para prueba: '$LocalTestDumpFile'."
  }
}

# 2. Barrera anti-HRM productivo (.env.local)
$envLocalPath = Join-Path (Get-Location) ".env.local"
if (Test-Path $envLocalPath) {
  $prodLine = Get-Content $envLocalPath | Where-Object { $_ -match "^NEXT_PUBLIC_SUPABASE_URL=" } | Select-Object -First 1
  if ($prodLine) {
    $prodUrl = ($prodLine -replace "^NEXT_PUBLIC_SUPABASE_URL=", "").Trim("'""")
    $prodHost = ([uri]$prodUrl).Host.ToLower()
    if ($prodHost -like "*$ProjectRef*") {
      throw "ABORTADO: El proyecto objetivo ($ProjectRef) coincide con NEXT_PUBLIC_SUPABASE_URL en .env.local ($prodHost)."
    }
    Write-Host "[OK] Barrera anti-producción: HRM productivo ($prodHost) != objetivo ($ProjectRef)."
  }
}

# 3. Verificar binarios, certificado TLS y archivos locales
$Psql = Join-Path $PgBinDir "psql.exe"
foreach ($req in @($Psql, $SslRootCertPath, $InventoryJsonPath, $CleanupSqlPath, $InventorySqlPath)) {
  if (-not (Test-Path $req)) {
    throw "ABORTADO: No se encontró el archivo requerido: '$req'."
  }
}
New-Item -ItemType Directory -Path $ReportDir -Force | Out-Null

# 4. Auditoría local de 11_fleet_cleanup_guarded.sql contra el inventario JSON
$invRaw = Get-Content $InventoryJsonPath -Raw | ConvertFrom-Json
$invObj = if ($invRaw -is [System.Array]) { $invRaw[0].fleet_inventory } else { $invRaw }
$invTables = @($invObj.public_tables | Sort-Object relname)
if ($invTables.Count -ne 23) {
  throw "ABORTADO: Se esperaban 23 tablas en el inventario JSON y se encontraron $($invTables.Count)."
}

$cleanupContent = Get-Content $CleanupSqlPath -Raw
if ($cleanupContent -notmatch "SET LOCAL hrm\.cleanup_confirm = 'PENDIENTE';") {
  throw "ABORTADO: 11_fleet_cleanup_guarded.sql debe mantener 'PENDIENTE' en el repositorio."
}
foreach ($guard in @("public.personnel", "public.shift_assignments", "auth.users", "storage.objects", "cron.job", "v_authorized_tables")) {
  if ($cleanupContent -notmatch [regex]::Escape($guard)) {
    throw "ABORTADO: Falta la guardia '$guard' en 11_fleet_cleanup_guarded.sql."
  }
}
$missingInCleanup = @()
foreach ($t in $invTables) {
  if ($cleanupContent -notmatch [regex]::Escape("'$($t.relname)'")) {
    $missingInCleanup += $t.relname
  }
}
if ($missingInCleanup.Count -gt 0) {
  throw "ABORTADO: Faltan tablas en v_authorized_tables de 11_fleet_cleanup_guarded.sql: $($missingInCleanup -join ', ')"
}
Write-Host "[OK] Guardias de 11_fleet_cleanup_guarded.sql verificadas (23/23 tablas autorizadas + bloqueos anti-HRM)."

# 5. Solicitar contraseña por consola segura (sin almacenar en archivos)
if ($TestLocal) {
  $secPwd = Read-Host -Prompt "Contraseña del PostgreSQL local ($LocalVerifyHost`:$LocalVerifyPort)" -AsSecureString
} else {
  $secPwd = Read-Host -Prompt "Nueva contraseña PostgreSQL de HRM Testing ($PoolerUser@$PoolerHost)" -AsSecureString
}
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
$pwdPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)

$auditQuery = @"
BEGIN TRANSACTION READ ONLY;
DO `$`$
DECLARE
  v_cron_jobs bigint := -1;
  v_hooks bigint := -1;
  v_net_queue bigint := -1;
  v_auth_users bigint := -1;
  v_storage_buckets bigint := -1;
  v_storage_objects bigint := -1;
  v_vault_secrets bigint := -1;
  v_result jsonb;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM cron.job' INTO v_cron_jobs;
  END IF;
  IF to_regclass('supabase_functions.hooks') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM supabase_functions.hooks' INTO v_hooks;
  END IF;
  IF to_regclass('net.http_request_queue') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM net.http_request_queue' INTO v_net_queue;
  END IF;
  IF to_regclass('auth.users') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM auth.users' INTO v_auth_users;
  END IF;
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM storage.buckets' INTO v_storage_buckets;
  END IF;
  IF to_regclass('storage.objects') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM storage.objects' INTO v_storage_objects;
  END IF;
  IF to_regclass('vault.secrets') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM vault.secrets' INTO v_vault_secrets;
  END IF;

  v_result := jsonb_build_object(
    'checked_at_utc', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'current_database', current_database(),
    'pg_version', version(),
    'hrm_prod_tables_present', jsonb_build_object(
      'personnel', to_regclass('public.personnel') IS NOT NULL,
      'shift_assignments', to_regclass('public.shift_assignments') IS NOT NULL,
      'roster_v2_drafts', to_regclass('public.roster_v2_drafts') IS NOT NULL,
      'chile_national_holidays', to_regclass('public.chile_national_holidays') IS NOT NULL
    ),
    'active_sessions_other', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'usename', usename,
        'application_name', application_name,
        'state', state,
        'backend_type', backend_type,
        'backend_start', backend_start
      )), '[]'::jsonb)
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND pid <> pg_backend_pid()
        AND backend_type = 'client backend'
    ),
    'non_internal_triggers', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'schema', n.nspname,
        'table', c.relname,
        'trigger_name', t.tgname
      )), '[]'::jsonb)
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal
        AND n.nspname IN ('public', 'auth', 'storage')
    ),
    'cron_jobs_count', v_cron_jobs,
    'supabase_functions_hooks_count', v_hooks,
    'net_http_queue_count', v_net_queue,
    'auth_users_count', v_auth_users,
    'storage_buckets_count', v_storage_buckets,
    'storage_objects_count', v_storage_objects,
    'vault_secrets_count', v_vault_secrets
  );

  PERFORM set_config('hrm.audit_json', v_result::text, true);
END;
`$`$;
SELECT current_setting('hrm.audit_json');
COMMIT;
"@

$postCleanupQuery = @"
BEGIN TRANSACTION READ ONLY;
SELECT jsonb_build_object(
  'verified_at_utc', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'public_remaining_relations', (
    SELECT count(*) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  ),
  'public_remaining_functions', (
    SELECT count(*) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind IN ('f','p','a')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  ),
  'public_remaining_types', (
    SELECT count(*) FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype IN ('e','c','d')
      AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.reltype = t.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
  ),
  'internal_schemas_present', (
    SELECT jsonb_agg(nspname ORDER BY nspname)
    FROM pg_namespace
    WHERE nspname IN ('auth','storage','realtime','vault','extensions')
  )
)::text;
COMMIT;
"@

$LocalTempDb = "hrm_prep_selftest_$Timestamp"
$PgRestore = Join-Path $PgBinDir "pg_restore.exe"
$CreateDb  = Join-Path $PgBinDir "createdb.exe"
$DropDb    = Join-Path $PgBinDir "dropdb.exe"

try {
  if ($TestLocal) {
    $env:PGHOST = $LocalVerifyHost
    $env:PGPORT = "$LocalVerifyPort"
    $env:PGUSER = $LocalVerifyUser
    $env:PGDATABASE = "postgres"
    $env:PGPASSWORD = $pwdPlain

    Write-Host "`n[TEST_LOCAL] 0/4 Creando base temporal '$LocalTempDb' y restaurando respaldo..."
    & $CreateDb --no-password "$LocalTempDb"
    if ($LASTEXITCODE -ne 0) { throw "ABORTADO: No se pudo crear '$LocalTempDb'." }
    $prepTempDb = "DROP SCHEMA IF EXISTS public CASCADE; DO `$`$ DECLARE r text; BEGIN FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','supabase_admin','dashboard_user'] LOOP IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I NOLOGIN', r); END IF; END LOOP; END `$`$;"
    & $Psql --dbname="$LocalTempDb" --no-password -v ON_ERROR_STOP=1 -c "$prepTempDb" | Out-Null
    & $PgRestore --dbname="$LocalTempDb" --no-password --no-owner --no-privileges --exit-on-error "$LocalTestDumpFile"
    if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló pg_restore en '$LocalTempDb'." }
    $env:PGDATABASE = $LocalTempDb
  } else {
    $env:PGHOST = $PoolerHost
    $env:PGPORT = "$PoolerPort"
    $env:PGUSER = $PoolerUser
    $env:PGDATABASE = "postgres"
    $env:PGPASSWORD = $pwdPlain
    $env:PGSSLMODE = "verify-full"
    $env:PGSSLROOTCERT = $SslRootCertPath
  }

  Write-Host "`n1/3 Ejecutando auditoría de solo lectura (sesiones, cron, triggers, webhooks, identidad)..."
  $auditRaw = & $Psql --no-password -t -A -v ON_ERROR_STOP=1 -c $auditQuery
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló la auditoría de solo lectura en $ProjectRef." }
  $auditLine = ($auditRaw | Where-Object { $_ -match "^\{.*\}$" } | Select-Object -Last 1)
  $audit = $auditLine | ConvertFrom-Json

  if ($audit.hrm_prod_tables_present.personnel -or $audit.hrm_prod_tables_present.shift_assignments -or $audit.hrm_prod_tables_present.roster_v2_drafts -or $audit.hrm_prod_tables_present.chile_national_holidays) {
    throw "ABORTADO: Se detectaron tablas núcleo de HRM productivo en el destino."
  }

  Write-Host "    - Tablas HRM productivo presentes: NINGUNA (OK)"
  Write-Host "    - Sesiones client backend activas (otras): $($audit.active_sessions_other.Count)"
  Write-Host "    - Triggers en public/auth/storage: $($audit.non_internal_triggers.Count)"
  Write-Host "    - cron.job: $($audit.cron_jobs_count) | supabase_functions.hooks: $($audit.supabase_functions_hooks_count) | net.http_request_queue: $($audit.net_http_queue_count)"
  Write-Host "    - auth.users: $($audit.auth_users_count) | storage.buckets: $($audit.storage_buckets_count) | storage.objects: $($audit.storage_objects_count) | vault.secrets: $($audit.vault_secrets_count)"

  Write-Host "`n2/3 Verificando coincidencia 1:1 de las 23 tablas actuales contra el inventario de respaldo..."
  $remoteInvRaw = & $Psql --no-password -t -A -v ON_ERROR_STOP=1 -f $InventorySqlPath
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló la ejecución de 10_fleet_inventory_readonly.sql." }
  $remoteInvLine = ($remoteInvRaw | Where-Object { $_ -match "^\{.*\}$" } | Select-Object -Last 1)
  $remoteInv = $remoteInvLine | ConvertFrom-Json

  $remoteTables = @($remoteInv.public_tables | Sort-Object relname)
  $mismatches = @()
  if ($remoteTables.Count -ne $invTables.Count) {
    $mismatches += "Cantidad de tablas distinta: respaldo=$($invTables.Count), remoto=$($remoteTables.Count)"
  } else {
    for ($i = 0; $i -lt $invTables.Count; $i++) {
      $b = $invTables[$i]
      $r = $remoteTables[$i]
      if ($b.relname -ne $r.relname -or $b.exact_rows -ne $r.exact_rows -or $b.content_md5 -ne $r.content_md5) {
        $mismatches += "Diferencia en $($b.relname): respaldo(rows=$($b.exact_rows), md5=$($b.content_md5)) vs remoto($($r.relname), rows=$($r.exact_rows), md5=$($r.content_md5))"
      }
    }
  }

  if ($mismatches.Count -gt 0) {
    Write-Warning "Diferencias detectadas respecto al respaldo:"
    $mismatches | ForEach-Object { Write-Warning "  - $_" }
  } else {
    Write-Host "[OK] 23/23 tablas remotas coinciden 100% en nombre, exact_rows y content_md5 con el respaldo."
  }

  $preflightReport = [ordered]@{
    project_ref = $ProjectRef
    checked_at_utc = $audit.checked_at_utc
    audit = $audit
    backup_comparison = [ordered]@{
      expected_tables = $invTables.Count
      remote_tables = $remoteTables.Count
      mismatches = $mismatches
      matches_100_percent = ($mismatches.Count -eq 0)
    }
  }
  if (-not $TestLocal) {
    $preflightPath = Join-Path $ReportDir "hrm_testing_preflight_$Timestamp.json"
    $preflightReport | ConvertTo-Json -Depth 8 | Set-Content -Path $preflightPath -Encoding UTF8
    Write-Host "[OK] Reporte de solo lectura guardado en: $preflightPath"
  } else {
    Write-Host "[TEST_LOCAL] Auditoría de solo lectura + inventario 23/23 aprobados en base temporal local."
  }

  if (-not $ExecuteCleanup -and -not $TestLocal) {
    Write-Host "`n3/3 Modo SOLO LECTURA finalizado. No se modificó ni eliminó ningún objeto."
    return
  }

  if ($mismatches.Count -gt 0) {
    throw "ABORTADO: No se ejecuta limpieza porque los datos difieren del respaldo verificado."
  }

  if (-not $TestLocal) {
    $ack = Read-Host "CONFIRMACIÓN FINAL: Escriba exactamente 'LIMPIAR $ProjectRef' para ejecutar 11_fleet_cleanup_guarded.sql"
    if ($ack -ne "LIMPIAR $ProjectRef") {
      throw "ABORTADO: Confirmación cancelada por el usuario."
    }
  }

  Write-Host "`n3/3 Ejecutando limpieza controlada (11_fleet_cleanup_guarded.sql) y verificación posterior..."
  $armedSql = $cleanupContent.Replace(
    "SET LOCAL hrm.cleanup_confirm = 'PENDIENTE';",
    "SET LOCAL hrm.cleanup_confirm = 'LIMPIAR_FLEET_pxtsmwxeyruabdottqnl_RESPALDO_VERIFICADO';"
  )
  $armedSql | & $Psql --no-password -v ON_ERROR_STOP=1
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló la ejecución de limpieza controlada." }

  $postRaw = & $Psql --no-password -t -A -v ON_ERROR_STOP=1 -c $postCleanupQuery
  if ($LASTEXITCODE -ne 0) { throw "ABORTADO: Falló la verificación posterior a la limpieza." }
  $postLine = ($postRaw | Where-Object { $_ -match "^\{.*\}$" } | Select-Object -Last 1)
  $post = $postLine | ConvertFrom-Json

  if (-not $TestLocal) {
    $postPath = Join-Path $ReportDir "hrm_testing_post_cleanup_$Timestamp.json"
    $post | ConvertTo-Json -Depth 6 | Set-Content -Path $postPath -Encoding UTF8
    Write-Host "    - Reporte post-limpieza: $postPath"
  }

  Write-Host "[OK] Limpieza completada y verificada:"
  Write-Host "    - Relaciones restantes en public: $($post.public_remaining_relations)"
  Write-Host "    - Funciones restantes en public: $($post.public_remaining_functions)"
  Write-Host "    - Tipos restantes en public: $($post.public_remaining_types)"
  Write-Host "    - Esquemas internos conservados: $($post.internal_schemas_present -join ', ')"
}
finally {
  if ($TestLocal) {
    $env:PGDATABASE = "postgres"
    & $DropDb --if-exists --no-password "$LocalTempDb" 2>$null | Out-Null
  }
  Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE, Env:\PGSSLMODE, Env:\PGSSLROOTCERT -ErrorAction SilentlyContinue
  if ($bstr) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}
