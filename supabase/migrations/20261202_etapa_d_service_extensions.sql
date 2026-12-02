-- =============================================================================
-- PROYECTO 2 (Etapa D.2) — Extensiones de Servicio (observación, rectificación y anulación)
-- =============================================================================

ALTER TABLE public.service_extensions
  ADD COLUMN IF NOT EXISTS observation text NULL,
  ADD COLUMN IF NOT EXISTS rectified_by uuid NULL,
  ADD COLUMN IF NOT EXISTS rectified_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS rectification_reason text NULL,
  ADD COLUMN IF NOT EXISTS annulled_by uuid NULL,
  ADD COLUMN IF NOT EXISTS annulled_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS annulment_reason text NULL;

DO $$
BEGIN
  ALTER TABLE public.service_extensions DROP CONSTRAINT IF EXISTS service_extensions_status_check;
  ALTER TABLE public.service_extensions
    ADD CONSTRAINT service_extensions_status_check
    CHECK (status IN ('registered', 'pending_supervisor', 'rectified', 'annulled'));
END $$;
