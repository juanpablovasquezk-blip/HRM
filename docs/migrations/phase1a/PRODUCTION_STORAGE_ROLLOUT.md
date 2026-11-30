# Procedimiento futuro de despliegue productivo — Storage Fase 1A.2

> **Estado:** documento de referencia para cuando se autorice producción. **No ejecutar sin autorización expresa.**

## 1. Pre-requisitos (antes de aplicar `02_phase1a2_private_documents_bucket_up.sql`)
1. Verificar que la aplicación desplegada ya usa `/api/documents/signed-url` (TTL 300 s), `institutional-media` para `Guia_App.mp4` y URLs firmadas operacionales (TTL 600 s) en publicación de turnos.
2. Ejecutar `node scripts/prepare-institutional-media.mjs --project-ref pvcjaxqcgiqlhjxkpbuk --apply --public --i-understand-production` (copia verificada por tamaño y SHA-256 de `Guia_App.mp4` al bucket público `institutional-media`; **no** elimina el original en `media`).
3. Seleccionar una muestra de archivos reales existentes en `documents` y `media` (incluyendo un archivo de `media/roster_shares/*`) y verificar su descarga autorizada vía Secret Key.

## 2. Privatización, purga CDN y verificación sostenida
1. Aplicar [02_phase1a2_private_documents_bucket_up.sql](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/docs/migrations/phase1a/02_phase1a2_private_documents_bucket_up.sql) (pone `documents.public = false`, `media.public = false`, `institutional-media.public = true` y reemplaza políticas de `storage.objects`).
2. Confirmar vía Storage API (`updateBucket(..., { public: false })` + `getBucket(...)` -> `public === false`).
3. Ejecutar purga Smart CDN mediante los endpoints oficiales validados (Secret Key):
   - `DELETE /storage/v1/cdn/documents`
   - `DELETE /storage/v1/cdn/media`
   - Y purga puntual (`DELETE /storage/v1/cdn/{bucket}/{path}`) para la muestra histórica verificada.
4. Verificar bloqueo sostenido en la ventana `[0, 15, 30, 60, 90, 120]` s (2 respuestas consecutivas `>= 400` tanto para sonda sin caché como para la muestra histórica), más `HTTP 200` y SHA-256 intacto en `institutional-media/Guia_App.mp4`, y URLs firmadas TTL `300 s` funcionando y expirando correctamente.

## 3. Regla estricta ante fallos de purga o propagación en producción
- **NUNCA reabrir (`public = true`) los buckets `documents` o `media` si falla la purga CDN o la verificación de propagación.** El script [02_phase1a2_private_documents_bucket_rollback.sql](file:///c:/Users/jpvas/OneDrive/Documentos/Apps/hrm-roster-manager/docs/migrations/phase1a/02_phase1a2_private_documents_bucket_rollback.sql) mantiene ambos buckets en `public = false`.
- Si una URL histórica persiste con `CF-Cache-Status: HIT` tras `120 s`:
  1. Reintentar `DELETE /storage/v1/cdn/{bucket}/{path}` y `DELETE /storage/v1/cdn/{bucket}`.
  2. Contactar al soporte de Supabase solicitando purga global de caché edge para los paths afectados (sin devolver el bucket a público ni eliminar archivos originales).
