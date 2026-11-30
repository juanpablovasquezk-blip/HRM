-- =============================================================================
-- HRM — FASE 1A.2 (ROLLBACK SEGURO DE PRODUCCIÓN)
-- =============================================================================
-- PRINCIPIO: un rollback NUNCA debe volver a exponer documentos confidenciales automáticamente.
--
-- Este script SOLO:
--   * elimina las políticas introducidas por 1A.2 en storage.objects;
--   * NO cambia public=false de 'documents' ni 'media';
--   * NO restaura 'storage_public_all' ni ninguna política de lectura pública;
--   * conserva 'institutional-media' y su contenido (Guia_App.mp4).
--
-- Si por una emergencia funcional hubiese que re-exponer algún bucket, debe hacerse MANUALMENTE y de forma
-- explícita (Dashboard o API de Storage), con autorización expresa y registrando el motivo. La re-exposición
-- completa solo se ejecuta en HRM Testing desde scripts/verify-phase1a-postgres-integration.mjs
-- (para comparar el estado 1:1 contra el respaldo previo al UP).
-- =============================================================================

BEGIN;

DROP POLICY IF EXISTS institutional_media_public_read ON storage.objects;
DROP POLICY IF EXISTS institutional_media_admin_hr_manage ON storage.objects;
DROP POLICY IF EXISTS media_admin_hr_manage ON storage.objects;
-- Nombres de versiones anteriores del UP 1A.2 (compatibilidad)
DROP POLICY IF EXISTS media_public_read_institutional_guide ON storage.objects;
DROP POLICY IF EXISTS media_public_read_institutional ON storage.objects;

COMMIT;
