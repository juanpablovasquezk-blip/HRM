-- =============================================================================
-- PROYECTO 2 (Etapa C) — Calendario Centralizado de Feriados
-- Extiende chile_national_holidays sin romper RPCs existentes del motor de roster
-- =============================================================================

ALTER TABLE public.chile_national_holidays
  ADD COLUMN IF NOT EXISTS holiday_type text NOT NULL DEFAULT 'national'
    CHECK (holiday_type IN ('national', 'regional', 'special')),
  ADD COLUMN IF NOT EXISTS region_scope text NOT NULL DEFAULT 'NACIONAL',
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS notes text NULL,
  ADD COLUMN IF NOT EXISTS created_by uuid NULL,
  ADD COLUMN IF NOT EXISTS updated_by uuid NULL,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS idx_chile_national_holidays_year_active
  ON public.chile_national_holidays (year, is_active, date);
