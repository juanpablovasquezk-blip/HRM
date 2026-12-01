# =============================================================================
# HRM TESTING (pxtsmwxeyruabdottqnl) — SESIÓN INTERACTIVA ÚNICA
# =============================================================================
# Solicita las credenciales UNA SOLA VEZ por sesión (en memoria) y permite
# ejecutar diagnóstico, bootstrap sintético y verificación sin repetir entradas.
#
# Uso:
#   powershell -ExecutionPolicy Bypass -File scripts/hrm-testing-session.ps1
# =============================================================================

[CmdletBinding()]
param(
  [string]$PoolerHost = "aws-0-sa-east-1.pooler.supabase.com",
  [int]$PoolerPort = 5432,
  [string]$SslRootCertPath = "C:\Respaldos\FleetManager\prod-ca-2021.crt",
  [string]$Action = "",
  [switch]$ResetCredentials
)

$ErrorActionPreference = "Stop"
$ProjectRef = "pxtsmwxeyruabdottqnl"
if ($ProjectRef -ne "pxtsmwxeyruabdottqnl") {
  throw "ABORTADO: ProjectRef inválido ($ProjectRef)."
}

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

# Almacén seguro de credenciales del SO (Windows DPAPI en %LOCALAPPDATA%, fuera del repo y Git)
$credDir = Join-Path $env:LOCALAPPDATA "HRM"
$credFile = Join-Path $credDir "testing_${ProjectRef}.clixml"

if ($ResetCredentials -and (Test-Path $credFile)) {
  Remove-Item $credFile -Force
  Write-Host "Credenciales almacenadas eliminadas."
}

$secPwd = $null; $secSecret = $null; $secPub = $null
if (Test-Path $credFile) {
  try {
    $stored = Import-Clixml -Path $credFile
    $secPwd = $stored.DbPwd
    $secSecret = $stored.SecretKey
    $secPub = $stored.PubKey
    Write-Host "=== Sesión HRM Testing ($ProjectRef) — Credenciales cargadas desde almacén DPAPI del SO ==="
  } catch {
    Write-Warning "No se pudieron descifrar las credenciales guardadas; se solicitarán nuevamente."
    $secPwd = $null
  }
}

if (-not $secPwd) {
  Write-Host "=== Sesión HRM Testing ($ProjectRef) ==="
  Write-Host "Las credenciales se cifrarán con DPAPI del usuario actual en '$credFile' (fuera del repositorio)."
  $secPwd = Read-Host -Prompt "1/3 Contraseña PostgreSQL de HRM Testing (postgres.$ProjectRef@$PoolerHost)" -AsSecureString
  $secSecret = Read-Host -Prompt "2/3 Secret API Key (sb_secret_...) de HRM Testing (Enter si no aplica)" -AsSecureString
  $secPub = Read-Host -Prompt "3/3 (Opcional) Publishable Key (sb_publishable_...) para REST API (Enter para omitir)" -AsSecureString

  if (-not (Test-Path $credDir)) { New-Item -ItemType Directory -Path $credDir -Force | Out-Null }
  @{ DbPwd = $secPwd; SecretKey = $secSecret; PubKey = $secPub } | Export-Clixml -Path $credFile
  Write-Host "✔ Credenciales guardadas de forma segura en el almacén DPAPI del sistema operativo." -ForegroundColor Green
}

$bstrPwd = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPwd)
$pwdPlain = [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrPwd)

$bstrSecret = if ($secSecret) { [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secSecret) } else { [IntPtr]::Zero }
$secretPlain = if ($bstrSecret -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrSecret) } else { "" }

$bstrPub = if ($secPub) { [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secPub) } else { [IntPtr]::Zero }
$pubPlain = if ($bstrPub -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::PtrToStringAuto($bstrPub) } else { "" }

try {
  $encodedUser = [uri]::EscapeDataString("postgres.$ProjectRef")
  $encodedPwd = [uri]::EscapeDataString($pwdPlain)
  $env:AUTHORIZED_HRM_TESTING_REFS = $ProjectRef
  $env:PGSSLROOTCERT = $SslRootCertPath
  $env:TEST_DATABASE_URL = "postgresql://${encodedUser}:${encodedPwd}@${PoolerHost}:${PoolerPort}/postgres"
  $env:HRM_TESTING_SECRET_KEY = $secretPlain

  while ($true) {
    Write-Host ""
    Write-Host "--- Menú HRM Testing ($ProjectRef) ---"
    Write-Host "  [1] Diagnóstico de estado actual (solo lectura)"
    Write-Host "  [2] Inicializar / reanudar estructura + datos sintéticos (--phase=bootstrap). Si detecta artefactos parciales de 1A.1, RESTABLECE la línea base automáticamente y completa columnas"
    Write-Host "  [3] Verificar integridad del bootstrap + respaldo metadatos (--phase=verify-bootstrap)"
    Write-Host "  [4] Ejecutar pruebas reales Fase 1A.1 (UP + RLS/permisos/confidencialidad + ROLLBACK 1:1)"
    Write-Host "  [5] Validar compatibilidad REST API con Publishable Key (solo header apikey)"
    Write-Host "  [6] Restablecer estado parcial de 1A.1 (reset-1a + bootstrap) - usar si [4] falló a mitad"
    Write-Host "  [7] Ejecutar pruebas reales Fase 1A.1 + 1A.2 (--phase=full: Storage privado, URLs firmadas, expiración y ROLLBACK 1:1)"
    Write-Host "  [8] institutional-media: DRY-RUN (solo lectura) de la copia verificada de Guia_App.mp4"
    Write-Host "  [9] institutional-media: APLICAR (crea bucket privado hasta el UP 1A.2 + copia verificada tamaño/SHA-256; no elimina originales)"
    Write-Host "  [A] Verificación remota consolidada: diagnóstico HTTP 401 + endpoint REAL + cambio obligatorio + proyecciones + vencimiento 24h (next dev :3100)"
    Write-Host "  [S] SESIÓN REMOTA CONSOLIDADA ÚNICA (recomendada): [8] dry-run -> [9] copia institucional -> [7] full + rollback 1:1 -> apply-testing -> [A] app real"
    Write-Host "  [I] Validación remota INCREMENTAL: actualiza política users_select_self_or_staff y corre sección D en HRM Testing"
    Write-Host "  [C] Diagnóstico independiente de Storage CDN (solo sintéticos en media; compara SQL vs API vs purge y restaura estado inicial)"
    Write-Host "  [B] Contraste estructural vs metadatos de producción (JSON generado con 16_prod_structural_metadata_readonly.sql)"
    Write-Host "  [G] GeoVictoria: aplicar migración aditiva y ejecutar pruebas E2E en HRM Testing ($ProjectRef)"
    Write-Host "  [R] Eliminar credenciales DPAPI guardadas del sistema operativo"
    Write-Host "  [0] Salir y limpiar credenciales de memoria"
    if ($Action) {
      $choice = $Action
    } else {
      $choice = Read-Host "Seleccione una opción"
    }

    if ($choice -eq "0") { break }

    switch ($choice) {
      "1" {
        & node scripts/verify-phase1a-postgres-integration.mjs --phase=diagnose
      }
      "2" {
        & node scripts/verify-phase1a-postgres-integration.mjs --phase=bootstrap
      }
      "3" {
        & node scripts/verify-phase1a-postgres-integration.mjs --phase=verify-bootstrap
      }
      "4" {
        & node scripts/verify-phase1a-postgres-integration.mjs --phase=1a1
      }
      "6" {
        # Estado parcial de 1A.1: restablece solo objetos de la migración y repone el bootstrap
        & node scripts/verify-phase1a-postgres-integration.mjs --phase=reset-1a
        if ($LASTEXITCODE -eq 0) { & node scripts/verify-phase1a-postgres-integration.mjs --phase=bootstrap }
      }
      "7" {
        & node scripts/verify-phase1a-postgres-integration.mjs --phase=full
      }
      "5" {
        if (-not $pubPlain) {
          Write-Warning "No se ingresó Publishable Key (sb_publishable_...) al iniciar esta sesión."
        } else {
          $cleanPub = $pubPlain.Trim()
          Write-Host "Prefijo clave: $($cleanPub.Substring(0, [Math]::Min(15, $cleanPub.Length)))... (longitud: $($cleanPub.Length))"
          foreach ($ep in @("rest/v1/personnel?select=id&limit=1", "auth/v1/settings")) {
            Write-Host "Probando GET https://$ProjectRef.supabase.co/$ep ..."
            try {
              $headers = @{ apikey = $cleanPub; Authorization = "Bearer $cleanPub"; Accept = "application/json" }
              $resp = Invoke-WebRequest -Uri "https://$ProjectRef.supabase.co/$ep" -Headers $headers -Method Get -UseBasicParsing
              Write-Host "[OK] $ep -> HTTP $($resp.StatusCode)"
            } catch {
              $r = $_.Exception.Response
              $code = if ($r) { [int]$r.StatusCode } else { 0 }
              $body = ""
              if ($r) {
                $sr = New-Object System.IO.StreamReader($r.GetResponseStream())
                $body = $sr.ReadToEnd()
              }
              Write-Warning "$ep -> HTTP $code | Body: '$body'"
            }
          }
          Write-Host "Probando SDK oficial @supabase/supabase-js con Publishable Key..."
          $env:HRM_TEST_PUB_KEY = $cleanPub
          try {
            & node -e "import('@supabase/supabase-js').then(async ({createClient}) => { const s = createClient('https://$ProjectRef.supabase.co', process.env.HRM_TEST_PUB_KEY); const r = await s.from('personnel').select('id').limit(1); console.log('SDK result:', JSON.stringify({ status: r.status, statusText: r.statusText, error: r.error?.message || null, count: r.data?.length ?? null })); })"
          } finally {
            Remove-Item Env:\HRM_TEST_PUB_KEY -ErrorAction SilentlyContinue
          }
        }
      }
      "8" {
        $env:SUPABASE_URL = "https://$ProjectRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $secretPlain
        try { & node scripts/prepare-institutional-media.mjs --project-ref $ProjectRef }
        finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY -ErrorAction SilentlyContinue }
      }
      "9" {
        $env:SUPABASE_URL = "https://$ProjectRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $secretPlain
        try { & node scripts/prepare-institutional-media.mjs --project-ref $ProjectRef --apply }
        finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY -ErrorAction SilentlyContinue }
      }
      "A" {
        if (-not $pubPlain) {
          Write-Warning "Esta verificación requiere la Publishable Key (sb_publishable_...) ingresada al iniciar la sesión."
        } else {
          $devProc = $null
          try {
            $env:NEXT_PUBLIC_SUPABASE_URL = "https://$ProjectRef.supabase.co"; $env:NEXT_PUBLIC_SUPABASE_ANON_KEY = $pubPlain; $env:SUPABASE_SERVICE_ROLE_KEY = $secretPlain
            Write-Host "Iniciando la app local (next dev -p 3100) contra HRM Testing... (cierre antes cualquier otro 'next dev')"
            $devProc = Start-Process -FilePath "npx.cmd" -ArgumentList @("next", "dev", "-p", "3100") -WindowStyle Hidden -PassThru
            Remove-Item Env:\NEXT_PUBLIC_SUPABASE_URL, Env:\NEXT_PUBLIC_SUPABASE_ANON_KEY, Env:\SUPABASE_SERVICE_ROLE_KEY -ErrorAction SilentlyContinue
            $ready = $false
            for ($i = 0; $i -lt 90; $i++) {
              try { $r = Invoke-WebRequest -Uri "http://localhost:3100/login" -UseBasicParsing -TimeoutSec 5; if ($r.StatusCode -eq 200) { $ready = $true; break } } catch { }
              Start-Sleep -Seconds 2
            }
            if (-not $ready) { Write-Warning "La app local no respondió en 3 minutos." }
            else {
              $env:HRM_TESTING_REF = $ProjectRef; $env:SUPABASE_PUBLISHABLE_KEY = $pubPlain; $env:SUPABASE_SECRET_KEY = $secretPlain; $env:BASE_URL = "http://localhost:3100"
              & node scripts/verify-hrm-testing-remote-app.mjs
              if ($LASTEXITCODE -ne 0) { Write-Warning "Verificación remota [5/5] finalizó con errores (código $LASTEXITCODE)." }
              else { Write-Host "`n✔ SESIÓN REMOTA CONSOLIDADA [S] FINALIZADA EXITOSAMENTE (5/5 pasos)." -ForegroundColor Green }
            }
          } finally {
            Remove-Item Env:\HRM_TESTING_REF, Env:\SUPABASE_PUBLISHABLE_KEY, Env:\SUPABASE_SECRET_KEY, Env:\BASE_URL, Env:\NEXT_PUBLIC_SUPABASE_URL, Env:\NEXT_PUBLIC_SUPABASE_ANON_KEY, Env:\SUPABASE_SERVICE_ROLE_KEY -ErrorAction SilentlyContinue
            if ($devProc) { & taskkill.exe /PID $devProc.Id /T /F 2>&1 | Out-Null; Write-Host "App local detenida." }
          }
        }
      }
      "S" {
        if (-not $pubPlain) {
          Write-Warning "La sesión consolidada requiere la Publishable Key (sb_publishable_...) ingresada al iniciar la sesión."
        } else {
          Write-Host "`n[1/5] Sincronizando bootstrap sintético (2048 bytes, cacheControl=0)..."
          & node scripts/verify-phase1a-postgres-integration.mjs --phase=bootstrap
          if ($LASTEXITCODE -ne 0) { Write-Warning "Abortado en [1/5]."; break }

          Write-Host "`n[2/5] Dry-run y copia institucional verificada (Guia_App.mp4, SHA-256)..."
          $env:SUPABASE_URL = "https://$ProjectRef.supabase.co"; $env:SUPABASE_SECRET_KEY = $secretPlain
          try {
            & node scripts/prepare-institutional-media.mjs --project-ref $ProjectRef
            if ($LASTEXITCODE -eq 0) { & node scripts/prepare-institutional-media.mjs --project-ref $ProjectRef --apply }
          }
          finally { Remove-Item Env:\SUPABASE_URL, Env:\SUPABASE_SECRET_KEY -ErrorAction SilentlyContinue }
          if ($LASTEXITCODE -ne 0) { Write-Warning "Abortado en [2/5]."; break }

          Write-Host "`n[3/5] Pruebas reales PostgreSQL + proyecciones + 1A.2 + Storage API + rollback 1:1 (--phase=full)..."
          & node scripts/verify-phase1a-postgres-integration.mjs --phase=full
          if ($LASTEXITCODE -ne 0) { Write-Warning "Abortado en [3/5]."; break }

          Write-Host "`n[4/5] Aplicando estado Fase 1A en HRM Testing (--phase=apply-testing) para pruebas de app real..."
          & node scripts/verify-phase1a-postgres-integration.mjs --phase=apply-testing
          if ($LASTEXITCODE -ne 0) { Write-Warning "Abortado en [4/5]."; break }

          Write-Host "`n[5/5] Verificación remota de app real (secciones A-E) en :3100..."
          $devProc = $null
          try {
            $env:NEXT_PUBLIC_SUPABASE_URL = "https://$ProjectRef.supabase.co"; $env:NEXT_PUBLIC_SUPABASE_ANON_KEY = $pubPlain; $env:SUPABASE_SERVICE_ROLE_KEY = $secretPlain
            $devProc = Start-Process -FilePath "npx.cmd" -ArgumentList @("next", "dev", "-p", "3100") -WindowStyle Hidden -PassThru
            Remove-Item Env:\NEXT_PUBLIC_SUPABASE_URL, Env:\NEXT_PUBLIC_SUPABASE_ANON_KEY, Env:\SUPABASE_SERVICE_ROLE_KEY -ErrorAction SilentlyContinue
            $ready = $false
            for ($i = 0; $i -lt 90; $i++) {
              try { $r = Invoke-WebRequest -Uri "http://localhost:3100/login" -UseBasicParsing -TimeoutSec 5; if ($r.StatusCode -eq 200) { $ready = $true; break } } catch { }
              Start-Sleep -Seconds 2
            }
            if (-not $ready) { Write-Warning "La app local no respondió en 3 minutos." }
            else {
              $env:HRM_TESTING_REF = $ProjectRef; $env:SUPABASE_PUBLISHABLE_KEY = $pubPlain; $env:SUPABASE_SECRET_KEY = $secretPlain; $env:BASE_URL = "http://localhost:3100"
              & node scripts/verify-hrm-testing-remote-app.mjs
              if ($LASTEXITCODE -ne 0) { Write-Warning "Verificación remota [5/5] finalizó con errores (código $LASTEXITCODE)." }
              else { Write-Host "`n✔ SESIÓN REMOTA CONSOLIDADA [S] FINALIZADA EXITOSAMENTE (5/5 pasos)." -ForegroundColor Green }
            }
          } finally {
            Remove-Item Env:\HRM_TESTING_REF, Env:\SUPABASE_PUBLISHABLE_KEY, Env:\SUPABASE_SECRET_KEY, Env:\BASE_URL, Env:\NEXT_PUBLIC_SUPABASE_URL, Env:\NEXT_PUBLIC_SUPABASE_ANON_KEY, Env:\SUPABASE_SERVICE_ROLE_KEY -ErrorAction SilentlyContinue
            if ($devProc) { & taskkill.exe /PID $devProc.Id /T /F 2>&1 | Out-Null; Write-Host "App local detenida." }
          }
        }
      }
      "I" {
        if (-not $pubPlain) { Write-Warning "Requiere Publishable Key." }
        else {
          & node scripts/verify-phase1a-postgres-integration.mjs --phase=update-users-policy
          if ($LASTEXITCODE -eq 0) {
            $env:HRM_TESTING_REF = $ProjectRef; $env:SUPABASE_PUBLISHABLE_KEY = $pubPlain; $env:SUPABASE_SECRET_KEY = $secretPlain; $env:HRM_SECTIONS = "D"
            try { & node scripts/verify-hrm-testing-remote-app.mjs }
            finally { Remove-Item Env:\HRM_TESTING_REF, Env:\SUPABASE_PUBLISHABLE_KEY, Env:\SUPABASE_SECRET_KEY, Env:\HRM_SECTIONS -ErrorAction SilentlyContinue }
          }
        }
      }
      "C" {
        $env:HRM_TESTING_REF = $ProjectRef; $env:SUPABASE_SECRET_KEY = $secretPlain; $env:AUTHORIZED_HRM_TESTING_REFS = $ProjectRef
        try { & node scripts/diagnose-storage-cdn-privacy.mjs }
        finally { Remove-Item Env:\HRM_TESTING_REF, Env:\SUPABASE_SECRET_KEY, Env:\AUTHORIZED_HRM_TESTING_REFS -ErrorAction SilentlyContinue }
      }
      "B" {
        $prodJson = Read-Host "Ruta del JSON de metadatos estructurales de producción"
        if (-not (Test-Path $prodJson)) { Write-Warning "No existe: $prodJson" }
        else {
          $stamp = Get-Date -Format "yyyyMMdd_HHmmss"
          & node scripts/compare-structural-metadata.mjs --prod $prodJson --out "C:\Respaldos\FleetManager\hrm_testing_fidelity_report_$stamp.json" --emit-sql "C:\Respaldos\FleetManager\hrm_testing_fidelity_ddl_$stamp.sql"
        }
      }
      "G" {
        if ($env:TEST_DATABASE_URL -notlike "*$ProjectRef*") {
          throw "ABORTADO: TEST_DATABASE_URL no apunta a HRM Testing ($ProjectRef)."
        }
        Write-Host "`n[GeoVictoria] Aplicando migración aditiva y ejecutando E2E en HRM Testing ($ProjectRef)..."
        & node --test scripts/tests/geovictoria-e2e.test.mjs
        if ($LASTEXITCODE -eq 0) {
          Write-Host "`n✔ Migración y pruebas E2E de GeoVictoria completadas exitosamente en HRM Testing ($ProjectRef)." -ForegroundColor Green
        } else {
          Write-Warning "Las pruebas E2E de GeoVictoria finalizaron con errores (código $LASTEXITCODE)."
        }
        if ($Action) { break }
      }
      "R" {
        if (Test-Path $credFile) { Remove-Item $credFile -Force }
        Write-Host "Credenciales DPAPI eliminadas. Vuelve a ejecutar el script para ingresar nuevas."
        break
      }
      default {
        Write-Warning "Opción no válida."
      }
    }
    if ($Action) { break }
  }
}
finally {
  Remove-Item Env:\TEST_DATABASE_URL, Env:\AUTHORIZED_HRM_TESTING_REFS, Env:\PGSSLROOTCERT, Env:\HRM_TESTING_SECRET_KEY -ErrorAction SilentlyContinue
  if ($bstrPwd -and $bstrPwd -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrPwd) }
  if ($bstrSecret -and $bstrSecret -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrSecret) }
  if ($bstrPub -and $bstrPub -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrPub) }
  Write-Host "Sesión cerrada y credenciales limpiadas de memoria."
}
