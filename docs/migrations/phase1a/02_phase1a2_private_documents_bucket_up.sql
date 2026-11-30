-- =============================================================================
-- HRM — FASE 1A.2 (ARQUITECTURA DE STORAGE DE 3 BUCKETS): documents/media PRIVADOS + institutional-media PÚBLICO
-- =============================================================================
-- ESTADO: validado en HRM Testing y PostgreSQL desechable. NO EJECUTAR EN PRODUCCIÓN sin autorización expresa.
--
-- Arquitectura aprobada:
--   documents            -> privado (documentación y capturas operacionales de turnos; acceso solo por URL firmada)
--   media                -> privado (archivo histórico, p. ej. media/roster_shares/*; sin acceso público directo)
--   institutional-media  -> público, exclusivo para contenido institucional autorizado (Guia_App.mp4)
--
-- PRERREQUISITOS (guardados por este script; se preparan con scripts/prepare-institutional-media.mjs mediante
-- las APIs OFICIALES de Storage, nunca con SQL directo sobre storage.objects):
--   1. El bucket 'institutional-media' existe.
--   2. 'institutional-media/Guia_App.mp4' existe (copia verificada por tamaño y SHA-256 desde media/Guia_App.mp4).
--   3. La aplicación ya no usa getPublicUrl sobre 'documents'/'media' ni la URL pública de media/Guia_App.mp4.
--
-- Nota técnica: /storage/v1/object/public/* omite RLS; por eso la privacidad exige public=false en el bucket
-- (las políticas de storage.objects solo protegen las rutas autenticadas).
-- =============================================================================

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'institutional-media') THEN
    RAISE EXCEPTION 'ABORT_PHASE1A2: falta el bucket institutional-media. Ejecute primero scripts/prepare-institutional-media.mjs.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'institutional-media' AND name = 'Guia_App.mp4') THEN
    RAISE EXCEPTION 'ABORT_PHASE1A2: falta institutional-media/Guia_App.mp4 (copia verificada).';
  END IF;
  IF to_regprocedure('public.current_app_role()') IS NULL THEN
    RAISE EXCEPTION 'ABORT_PHASE1A2: falta public.current_app_role() (Fase 1A.1 es prerrequisito).';
  END IF;
END;
$$;

-- 1. Privatizar documents y media; publicar únicamente institutional-media
UPDATE storage.buckets SET public = false, updated_at = now() WHERE id IN ('documents', 'media');
UPDATE storage.buckets SET public = true,  updated_at = now() WHERE id = 'institutional-media';

-- 2. Reemplazar políticas previas de storage.objects (respaldadas en 00_phase1a0_backup_metadata.sql)
DO $$
DECLARE
  v_pol record;
BEGIN
  FOR v_pol IN
    SELECT policyname FROM pg_catalog.pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON storage.objects;', v_pol.policyname);
  END LOOP;
END;
$$;

-- 3. Políticas estrictas:
--    - documents: 0 acceso directo desde cliente (toda lectura usa createSignedUrl emitida por servidor tras validar RLS de la fila).
--    - media: solo ADMIN/HR (archivo histórico); sin lectura pública.
--    - institutional-media: lectura pública (la ruta /public ya la sirve) y gestión solo ADMIN/HR.
CREATE POLICY institutional_media_public_read ON storage.objects
  FOR SELECT TO public
  USING (bucket_id = 'institutional-media');

CREATE POLICY institutional_media_admin_hr_manage ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id = 'institutional-media' AND public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (bucket_id = 'institutional-media' AND public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY media_admin_hr_manage ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id = 'media' AND public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (bucket_id = 'media' AND public.current_app_role() IN ('ADMIN', 'HR'));

COMMIT;
