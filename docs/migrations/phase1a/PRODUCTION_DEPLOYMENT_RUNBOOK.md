# Runbook Consolidado de Despliegue Productivo — Fase 1A

> **Estado:** Documento de preparación técnica. **NO ejecutar** sin autorización expresa ni antes de completar los pre-requisitos de contraste y verificación.

---

## 1. Precondiciones y estado verificado (Fase 1A-P0)
1. **Validación remota en HRM Testing (`pxtsmwxeyruabdottqnl`):** aprobada (`[S]` `1..4`, `[C]`, `[A]` `24/24`, `[I]` `4/4` en los 6 roles).
2. **Contraste estructural con producción (ya ejecutado, solo lectura):** `0` incompatibilidades bloqueantes (`442/442` columnas presentes; `prod_schema_only_20261130_150922.sql` probado localmente con `UP 1A.1=0`, `4 projections=0`, `UP 1A.2=0`, y rollback completo `EXTRA_POLS=[]` + `handle_new_user` restaurada).
3. **Cuentas productivas (ya auditadas en solo lectura):**
   - Cuenta `MARCELA`: verificada como **bloqueada en Auth** (`role = USER`); mantener bloqueada y conservar historial.
   - Cuenta sin perfil válido `to***@gmail.com` (`2026-05-13`): documentada para revisión administrativa posterior (no modificar).
4. **Reglas intocables:** `src/lib/scheduler/**` y `.env.local` sin cambios no autorizados; no eliminar archivos históricos de `media/roster_shares/*` ni `media/Guia_App.mp4`.
5. **Herramienta consolidada por etapas:** [scripts/phase1a-prod-ops.ps1](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/scripts/phase1a-prod-ops.ps1) (`[A]` Preflight y respaldo, `[B]` Despliegue autorizado, `[C]` Validación posterior, `[D]` Recuperación controlada).

---

## 2. Respaldos previos — Etapa `[A]` (obligatoria antes de `[B]`)
Ejecutar la Etapa `[A]` guarda en `C:\Respaldos\HRM\prod_<yyyyMMdd_HHmmss>\` (confidencial, fuera de Git):
1. `prod_pre_up_metadata_<ts>.json` (`00_phase1a0_backup_metadata.sql`, `READ ONLY`).
2. `prod_public_<ts>.dump` (`pg_dump --format=custom --schema=public`, datos + estructura) + `prod_schema_<ts>.sql`, verificados con `pg_restore --list`.
3. `prod_auth_<ts>.dump` (`auth.users`, `auth.identities`, `READ ONLY`), verificado con `pg_restore --list`.
4. `storage\` + `storage_inventory.json` (descarga verificada con SHA-256 de `documents` y `media`, solo lectura).
5. `preflight_info.txt` (versión local `git` + recordatorio de verificar **Daily Backup** activo en Supabase Dashboard, sin contratar PITR) y `SHA256SUMS.txt`.

---

## 3. Orden exacto de ejecución
1. **Material institucional (sin cortar acceso actual):**
   - `node scripts/prepare-institutional-media.mjs --project-ref pvcjaxqcgiqlhjxkpbuk --apply --public --i-understand-production`
   - Verifica tamaño y SHA-256 de `institutional-media/Guia_App.mp4` sin borrar `media/Guia_App.mp4`.
2. **Desplegar nueva versión de la aplicación Next.js** (compatible con `get_operational_*` con fallback pre-1A.1, endpoint `/api/documents/signed-url`, `institutional-media`, vencimiento 24 h de contraseñas temporales y permisos corregidos).
3. **Aplicar migración SQL 1A.1:** [01_phase1a1_rls_and_security_up.sql](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/docs/migrations/phase1a/01_phase1a1_rls_and_security_up.sql).
4. **Aplicar proyecciones SQL operacionales** (en orden alfabético):
   - `docs/migrations/phase1a/projections/dashboard.sql`
   - `docs/migrations/phase1a/projections/personnel.sql`
   - `docs/migrations/phase1a/projections/reports.sql`
   - `docs/migrations/phase1a/projections/supervisor.sql`
5. **Recargar caché de esquema de PostgREST:** `NOTIFY pgrst, 'reload schema';`.
6. **Aplicar migración Storage 1A.2 + purga CDN:**
   - Seleccionar previamente una muestra real existente en `documents` y `media` (incluyendo un archivo de `media/roster_shares/*`) y verificar su descarga por Secret Key.
   - Ejecutar [02_phase1a2_private_documents_bucket_up.sql](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/docs/migrations/phase1a/02_phase1a2_private_documents_bucket_up.sql).
   - Confirmar por Storage API: `updateBucket('documents', { public: false })`, `updateBucket('media', { public: false })` y `getBucket(...)` -> `public === false`.
   - Purgar CDN mediante los endpoints validados (Secret Key):
     - `DELETE /storage/v1/cdn/documents`
     - `DELETE /storage/v1/cdn/media`
     - Y purga por ruta (`DELETE /storage/v1/cdn/{bucket}/{path}`) para la muestra histórica verificada.

---

## 4. Verificaciones posteriores obligatorias
1. **Storage / CDN (ventana de hasta 120 s):**
   - Sonda sin caché + muestra histórica de `documents` y `media/roster_shares/*` deben responder `>= 400` de forma sostenida (2 lecturas consecutivas).
   - `institutional-media/Guia_App.mp4` responde `HTTP 200` con el mismo SHA-256 que `media/Guia_App.mp4`.
   - URL firmada (TTL 300 s) en `/api/documents/signed-url` funciona para rol autorizado, rechaza `401` anónimo y `404` cruzado/médico no autorizado.
2. **Roles funcionales en producción:**
   - `ADMIN` / `HR`: acceso completo a personal, documentos médicos, GeoVictoria, inventario EPP y aprobación de ausencias.
   - `SUPERVISOR`: directorio operacional sin columnas confidenciales, sin aprobación de ausencias, sin inventario/costos EPP, sin documentos médicos.
   - `USER`: solo su ficha, sus turnos y sus propios documentos.

---

## 5. Criterios de aborto y rollback seguro
- **Abortar antes de 1A.2** si falla `01_phase1a1_rls_and_security_up.sql`, si falla `NOTIFY pgrst`, o si `institutional-media/Guia_App.mp4` no pasa la verificación SHA-256.
- **Si falla la purga CDN o la propagación después de aplicar 1A.2:**
  - **NUNCA reabrir (`public = true`) `documents` ni `media`.**
  - Reintentar `DELETE /storage/v1/cdn/{bucket}` y contactar al soporte de Supabase para purga global inmediata.
- **Rollback seguro de Storage (1A.2):** ejecutar [02_phase1a2_private_documents_bucket_rollback.sql](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/docs/migrations/phase1a/02_phase1a2_private_documents_bucket_rollback.sql) (mantiene `documents` y `media` privados).
- **Rollback de proyecciones + 1A.1:** ejecutar `DROP FUNCTION IF EXISTS` de las 9 funciones en `projections/*.sql`, y luego [01_phase1a1_rls_and_security_rollback.sql](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/docs/migrations/phase1a/01_phase1a1_rls_and_security_rollback.sql) ensamblado con el respaldo `prod_pre_up_metadata_<ts>.json` (solo si existen `must_change_password = true` pendientes, resolverlos antes o seguir la guarda de diseño del script).

---

## 6. Reconstrucción desde cero y verificación de `SHA256SUMS.txt`
- **Orden exacto de reconstrucción completa desde cero (`pg_restore --exit-on-error`, 0 errores):**
  En una base PostgreSQL destino limpia (con roles/extensiones base y `DROP SCHEMA IF EXISTS public;` para evitar conflicto con el `CREATE SCHEMA public` del dump):
  1. `pg_restore --exit-on-error --no-owner --no-privileges --section=pre-data prod_public_<ts>.dump` (crea `public`, tablas y `public.handle_new_user()`).
  2. `pg_restore --exit-on-error --no-owner --no-privileges --section=pre-data prod_auth_<ts>.dump` (crea `auth.users` y `auth.identities`).
  3. `pg_restore --exit-on-error --no-owner --no-privileges --section=data prod_auth_<ts>.dump` (carga usuarios e identidades sin disparar triggers).
  4. `pg_restore --exit-on-error --no-owner --no-privileges --section=data prod_public_<ts>.dump` (carga datos de `public`).
  5. `pg_restore --exit-on-error --no-owner --no-privileges --section=post-data prod_auth_<ts>.dump` (crea índices, FKs y el trigger `on_auth_user_created` ya existiendo `public.handle_new_user()`).
  6. `pg_restore --exit-on-error --no-owner --no-privileges --section=post-data prod_public_<ts>.dump` (crea índices, constraints, FKs y políticas RLS).
- **Tratamiento del BOM UTF-8 en `SHA256SUMS.txt` (sin modificar el respaldo original):**
  `Out-File -Encoding UTF8` en Windows PowerShell 5.1 antepone un BOM UTF-8 (`0xEF 0xBB 0xBF`) en la primera línea de `SHA256SUMS.txt`. Para validarlo de forma estricta sin editar el archivo original:
  - **Git Bash / Linux:** `sed '1s/^\xEF\xBB\xBF//' SHA256SUMS.txt | sha256sum -c -`
  - **PowerShell:** leer con `[System.IO.File]::ReadAllText('SHA256SUMS.txt', [System.Text.UTF8Encoding]::new($true))` (elimina el BOM al decodificar en memoria) antes de comparar `Get-FileHash -Algorithm SHA256`.
