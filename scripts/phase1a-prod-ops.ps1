# =============================================================================
# HRM — Fase 1A: Operación Productiva Consolidada por Etapas Independientes
#   [A] Preflight y respaldo completo (SOLO LECTURA: public, auth, metadatos, Storage, SHA256SUMS)
#   [B] Despliegue autorizado (BLOQUEADA sin -AuthorizeProductionDeploy + confirmación + respaldo de Etapa A)
#   [C] Validación posterior (Storage privado, institutional-media, purga CDN, URLs firmadas)
#   [D] Recuperación controlada ante fallos (rollback seguro 1A.2 + proyecciones + 1A.1 desde backup)
#
# Las credenciales se mantienen SOLO en memoria durante la sesión y se limpian en finally.
# =============================================================================
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PoolerHost,
  [int]$PoolerPort = 5432,
  [string]$ProdRef = "pvcjaxqcgiqlhjxkpbuk",
  [string]$BackupRoot = "C:\Respaldos\HRM",
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [string]$PgBinDir = "C:\Program Files\PostgreSQL\17\bin",
  [ValidateSet("", "A", "B", "C", "D")][string]$Stage = "",
  [string]$BackupDir = "",
  [switch]$AuthorizeProductionDeploy
)
$ErrorActionPreference = "Stop"
if ($PoolerHost.ToLower() -notmatch '^aws-[a-z0-9-]+\.pooler\.supabase\.com$') { throw "ABORTADO: -PoolerHost inválido." }
if ($ProdRef -eq "pxtsmwxeyruabdottqnl") { throw "ABORTADO: pxtsmwxeyruabdottqnl es HRM Testing." }
if (Test-Path ".env.local") {
  $envLine = (Get-Content ".env.local" | Where-Object { $_ -match '^NEXT_PUBLIC_SUPABASE_URL=' } | Select-Object -First 1)
  if ($envLine -and $envLine -notmatch [regex]::Escape("https://$ProdRef.supabase.co")) {
    throw "ABORTADO: -ProdRef ($ProdRef) no coincide con NEXT_PUBLIC_SUPABASE_URL en .env.local."
  }
}
foreach ($f in @("$PgBinDir\pg_dump.exe", "$PgBinDir\pg_restore.exe", "$PgBinDir\psql.exe", $SslRootCertPath)) {
  if (-not (Test-Path $f)) { throw "ABORTADO: no se encontró '$f'." }
}

$secPwd = Read-Host -Prompt "1/2 Contraseña PostgreSQL de PRODUCCIÓN (postgres.$ProdRef@$PoolerHost)" -AsSecureString
$secKey = Read-Host -Prompt "2/2 Secret Key (sb_secret_...) de PRODUCCIÓN ($ProdRef)" -AsSecureString
$bstrPwd = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
$bstrKey = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secKey)

try {
  $pwdPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrPwd)
  $keyPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrKey).Trim()
  if (-not $keyPlain.StartsWith("sb_secret_")) { throw "ABORTADO: se requiere Secret Key (sb_secret_...)." }

  $env:PGHOST = $PoolerHost; $env:PGPORT = "$PoolerPort"; $env:PGUSER = "postgres.$ProdRef"; $env:PGDATABASE = "postgres"
  $env:PGPASSWORD = $pwdPlain; $env:PGSSLMODE = "verify-full"; $env:PGSSLROOTCERT = $SslRootCertPath

  while ($true) {
    $op = $Stage
    if (-not $op) {
      Write-Host "`n=== HRM Producción ($ProdRef) — Operaciones por Etapas ===" -ForegroundColor Cyan
      Write-Host "  [A] Preflight y respaldo completo (SOLO LECTURA; no modifica BD, Auth ni Storage)"
      Write-Host "  [B] Despliegue autorizado (BLOQUEADA sin -AuthorizeProductionDeploy)"
      Write-Host "  [C] Validación posterior (Storage, CDN, institutional-media, URL firmada)"
      Write-Host "  [D] Recuperación controlada ante fallos (rollback seguro 1A.2 + proyecciones + 1A.1)"
      Write-Host "  [0] Salir y limpiar credenciales de memoria"
      $op = Read-Host "Seleccione una etapa"
    }
    if ($op -eq "0") { break }

    switch ($op.ToUpper()) {
      "A" {
        $ts = Get-Date -Format "yyyyMMdd_HHmmss"
        $dir = Join-Path $BackupRoot "prod_$ts"
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $env:PGOPTIONS = "-c default_transaction_read_only=on"
        try {
          Write-Host "`n[A 1/6] Preflight: registrando versión local/remota (solo lectura)..."
          $gitHead = (& git rev-parse --short HEAD 2>$null)
          $infoFile = Join-Path $dir "preflight_info.txt"
          "timestamp=$ts`nprod_ref=$ProdRef`npooler=$PoolerHost`ngit_local_head=$gitHead`nrecordatorio=Verificar Daily Backup en Supabase Dashboard -> Settings -> Database -> Backups" | Set-Content -Encoding UTF8 $infoFile

          Write-Host "[A 2/6] Metadatos para rollback (00_phase1a0_backup_metadata.sql, READ ONLY)..."
          $rawMeta = & "$PgBinDir\psql.exe" --no-password -t -A -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\00_phase1a0_backup_metadata.sql"
          if ($LASTEXITCODE -ne 0) { throw "Falló 00_phase1a0_backup_metadata.sql" }
          $metaJson = ($rawMeta | Where-Object { $_ -match '^\{' } | Select-Object -Last 1)
          [System.IO.File]::WriteAllText((Join-Path $dir "prod_pre_up_metadata_$ts.json"), $metaJson, (New-Object System.Text.UTF8Encoding($false)))

          Write-Host "[A 3/6] Respaldo lógico completo de public (schema + data, custom format) y verificación pg_restore..."
          $pubDump = Join-Path $dir "prod_public_$ts.dump"
          & "$PgBinDir\pg_dump.exe" --no-password --format=custom --schema=public --no-owner --file="$pubDump"
          if ($LASTEXITCODE -ne 0) { throw "Falló pg_dump public" }
          & "$PgBinDir\pg_restore.exe" --list "$pubDump" | Out-Null
          if ($LASTEXITCODE -ne 0) { throw "Verificación pg_restore --list (public) falló" }
          & "$PgBinDir\pg_dump.exe" --no-password --schema-only --schema=public --no-owner --file="$(Join-Path $dir "prod_schema_$ts.sql")"
          if ($LASTEXITCODE -ne 0) { throw "Falló pg_dump schema-only" }

          Write-Host "[A 4/6] Respaldo de Auth (auth.users, auth.identities, READ ONLY) y verificación pg_restore..."
          $authDump = Join-Path $dir "prod_auth_$ts.dump"
          & "$PgBinDir\pg_dump.exe" --no-password --format=custom --table=auth.users --table=auth.identities --no-owner --file="$authDump"
          if ($LASTEXITCODE -ne 0) { throw "Falló pg_dump auth" }
          & "$PgBinDir\pg_restore.exe" --list "$authDump" | Out-Null
          if ($LASTEXITCODE -ne 0) { throw "Verificación pg_restore --list (auth) falló" }

          Write-Host "[A 5/6] Respaldo físico e inventario de Storage (documents, media; solo lectura)..."
          $env:SUPABASE_URL = "https://$ProdRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $keyPlain; $env:STORAGE_BACKUP_DIR = Join-Path $dir "storage"
          try { & node scripts/lib/storage-backup.mjs; if ($LASTEXITCODE -ne 0) { throw "Falló respaldo Storage" } }
          finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY, Env:\STORAGE_BACKUP_DIR -ErrorAction SilentlyContinue }

          Write-Host "[A 6/6] Generando SHA256SUMS.txt de integridad..."
          $hashes = Get-ChildItem $dir -Recurse -File | Sort-Object FullName | ForEach-Object { "$((Get-FileHash $_.FullName -Algorithm SHA256).Hash)  $($_.FullName.Substring($dir.Length + 1))" }
          $hashes | Set-Content -Encoding UTF8 (Join-Path $dir "SHA256SUMS.txt")
          Write-Host "`n✔ [ETAPA A COMPLETA] Respaldo verificado en: $dir" -ForegroundColor Green
          Write-Host "  (Confidencial: NO incorporar a Git. Verificar Daily Backup en Supabase Dashboard)."
        } finally {
          Remove-Item Env:\PGOPTIONS -ErrorAction SilentlyContinue
        }
      }
      "B" {
        if (-not $AuthorizeProductionDeploy) {
          Write-Warning "[BLOQUEADA] La Etapa B requiere -AuthorizeProductionDeploy y autorización expresa."
          if ($Stage) { break } else { continue }
        }
        $bDir = if ($BackupDir) { $BackupDir } else { Read-Host "Ruta del directorio de respaldo de Etapa A (C:\Respaldos\HRM\prod_...)" }
        if (-not (Test-Path (Join-Path $bDir "SHA256SUMS.txt"))) { Write-Warning "[ABORTADO] Falta SHA256SUMS.txt en '$bDir'. Ejecute Etapa A primero."; if ($Stage) { break } else { continue } }
        $confirm = Read-Host "Escriba exactamente DEPLOY-FASE-1A-PRODUCCION para autorizar cambios en $ProdRef"
        if ($confirm -cne "DEPLOY-FASE-1A-PRODUCCION") { Write-Warning "Confirmación cancelada."; if ($Stage) { break } else { continue } }

        Write-Host "`n[B 1/5] Copiando Guia_App.mp4 a institutional-media (--public, SHA-256)..."
        $env:SUPABASE_URL = "https://$ProdRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $keyPlain
        try { & node scripts/prepare-institutional-media.mjs --project-ref $ProdRef --apply --public --i-understand-production; if ($LASTEXITCODE -ne 0) { throw "Falló prepare-institutional-media" } }
        finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY -ErrorAction SilentlyContinue }

        $appConfirm = Read-Host "[B 2/5] Despliegue la nueva app Next.js en producción ahora y escriba LISTO cuando esté activa"
        if ($appConfirm -cne "LISTO") { throw "Despliegue abortado antes de aplicar SQL 1A.1." }

        Write-Host "[B 3/5] Aplicando 01_phase1a1_rls_and_security_up.sql + projections/*.sql..."
        & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\01_phase1a1_rls_and_security_up.sql"
        if ($LASTEXITCODE -ne 0) { throw "Falló 01_phase1a1_rls_and_security_up.sql" }
        foreach ($pf in (Get-ChildItem "docs\migrations\phase1a\projections\*.sql" | Sort-Object Name)) {
          & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -f $pf.FullName
          if ($LASTEXITCODE -ne 0) { throw "Falló proyección $($pf.Name)" }
        }
        & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -c "NOTIFY pgrst, 'reload schema';"

        Write-Host "[B 4/5] Aplicando 02_phase1a2_private_documents_bucket_up.sql..."
        & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\02_phase1a2_private_documents_bucket_up.sql"
        if ($LASTEXITCODE -ne 0) { throw "Falló 02_phase1a2_private_documents_bucket_up.sql" }

        Write-Host "[B 5/5] Confirmando privacidad vía API + purgando CDN + verificando bloqueo sostenido (120s)..."
        $env:SUPABASE_URL = "https://$ProdRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $keyPlain
        try {
          & node -e "import('./scripts/lib/storage-cdn.mjs').then(async ({enforcePrivateBucketsAndPurge})=>{ const {createClient}=await import('@supabase/supabase-js'); const sb=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SECRET_KEY,{auth:{autoRefreshToken:false,persistSession:false}}); await enforcePrivateBucketsAndPurge({supabase:sb,baseUrl:process.env.SUPABASE_URL,secretKey:process.env.SUPABASE_SECRET_KEY,buckets:['documents','media'],pathsToVerify:[{bucket:'media',path:'Guia_App.mp4'}]}); })"
          if ($LASTEXITCODE -ne 0) { throw "Falló purga/verificación CDN. NO reabrir buckets privados; reintentar purga o contactar soporte Supabase." }
        } finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY -ErrorAction SilentlyContinue }
        Write-Host "`n✔ [ETAPA B COMPLETA] Ejecute ahora Etapa [C]." -ForegroundColor Green
      }
      "C" {
        $env:SUPABASE_URL = "https://$ProdRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $keyPlain
        try {
          & node -e "import('@supabase/supabase-js').then(async ({createClient})=>{ const s=createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SECRET_KEY,{auth:{autoRefreshToken:false,persistSession:false}}); const {data:b}=await s.storage.listBuckets(); const m=Object.fromEntries(b.map(x=>[x.id,x.public])); console.log('Buckets:', JSON.stringify(m)); if(m.documents!==false||m.media!==false||m['institutional-media']!==true) throw new Error('Visibilidad inesperada'); const g=await fetch(process.env.SUPABASE_URL+'/storage/v1/object/public/institutional-media/Guia_App.mp4'); console.log('Guia_App.mp4 HTTP:', g.status); if(g.status!==200) throw new Error('Guia_App.mp4 no disponible'); })"
        } finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY -ErrorAction SilentlyContinue }
      }
      "D" {
        $bDir = if ($BackupDir) { $BackupDir } else { Read-Host "Ruta del directorio de respaldo de Etapa A (para ensamblar rollback 1A.1)" }
        $meta = Get-ChildItem (Join-Path $bDir "prod_pre_up_metadata_*.json") -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $meta) { Write-Warning "Falta prod_pre_up_metadata_*.json en '$bDir'."; if ($Stage) { break } else { continue } }
        $confirmRb = Read-Host "Escriba ROLLBACK-FASE-1A para revertir 1A.2 (mantiene buckets privados), proyecciones y 1A.1"
        if ($confirmRb -cne "ROLLBACK-FASE-1A") { Write-Warning "Cancelado."; if ($Stage) { break } else { continue } }
        & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -f "docs\migrations\phase1a\02_phase1a2_private_documents_bucket_rollback.sql"
        & "$PgBinDir\psql.exe" --no-password -v ON_ERROR_STOP=1 -c "DROP FUNCTION IF EXISTS public.get_transport_pickup_addresses(uuid[]), public.get_supervisor_session_person(), public.get_report_leaves_export(date,date,text[],boolean), public.get_report_special_bonuses(date,date), public.get_report_bonus_records(date,date), public.get_operational_dismissal_records(uuid[]), public.get_dashboard_compliance(uuid), public.get_dashboard_birthdays(integer), public.get_dashboard_leave_stats(date,date);"
        Write-Host "[AVISO] Para completar rollback de 1A.1 y restaurar app anterior: ejecute 01_phase1a1_rls_and_security_rollback.sql ensamblado con $($meta.FullName) y active Rollback en Dokploy al deployment anterior."
      }
      default { Write-Warning "Opción no válida." }
    }
    if ($Stage) { break }
  }
} finally {
  Remove-Item Env:\PGPASSWORD, Env:\PGHOST, Env:\PGPORT, Env:\PGUSER, Env:\PGDATABASE, Env:\PGSSLMODE, Env:\PGSSLROOTCERT, Env:\PGOPTIONS -ErrorAction SilentlyContinue
  if ($bstrPwd) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrPwd) }
  if ($bstrKey) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrKey) }
  Write-Host "Credenciales limpiadas de memoria."
}
