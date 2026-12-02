-- =============================================================================
-- PROYECTO 2 (Etapa F) — Cierre de Asistencia Flexible, Revisión y Concurrencia
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- 1. Flexibilizar attendance_monthly_closures para mes calendario o rango personalizado
--    sin imponer 4 o 5 semanas y evitando cierres definitivos superpuestos.
ALTER TABLE public.attendance_monthly_closures
  DROP CONSTRAINT IF EXISTS attendance_monthly_closures_weeks_count_check;

ALTER TABLE public.attendance_monthly_closures
  ALTER COLUMN weeks_count DROP NOT NULL;

ALTER TABLE public.attendance_monthly_closures
  ADD COLUMN IF NOT EXISTS period_mode text NOT NULL DEFAULT 'calendar_month'
    CHECK (period_mode IN ('calendar_month', 'custom_range')),
  ADD COLUMN IF NOT EXISTS period_label text NULL,
  ADD COLUMN IF NOT EXISTS reviewed_workers_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_workers_count integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_monthly_closures_valid_dates_check'
  ) THEN
    ALTER TABLE public.attendance_monthly_closures
      ADD CONSTRAINT attendance_monthly_closures_valid_dates_check
      CHECK (period_end >= period_start);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'attendance_monthly_closures_no_overlapping_closed_excl'
  ) THEN
    ALTER TABLE public.attendance_monthly_closures
      ADD CONSTRAINT attendance_monthly_closures_no_overlapping_closed_excl
      EXCLUDE USING gist (daterange(period_start, period_end, '[]') WITH &&)
      WHERE (status = 'closed');
  END IF;
END $$;

-- 2. Revisión individual por trabajador dentro de un período de cierre
CREATE TABLE IF NOT EXISTS public.attendance_closure_worker_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  period_key text NOT NULL,
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  review_status text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'reviewed')),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (period_key, personnel_id)
);

ALTER TABLE public.attendance_closure_worker_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_closure_worker_reviews FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.attendance_closure_worker_reviews TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.attendance_closure_worker_reviews TO service_role;

DROP POLICY IF EXISTS attendance_closure_worker_reviews_admin_hr_select ON public.attendance_closure_worker_reviews;
CREATE POLICY attendance_closure_worker_reviews_admin_hr_select
  ON public.attendance_closure_worker_reviews FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

-- 3. Campos de validación de HE y resolución de colación nocturna en feriados (sin alterar marcaciones originales)
ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS overtime_validation_status text NOT NULL DEFAULT 'pending'
    CHECK (overtime_validation_status IN ('pending', 'validated', 'rejected')),
  ADD COLUMN IF NOT EXISTS overtime_validated_by uuid NULL,
  ADD COLUMN IF NOT EXISTS overtime_validated_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS overtime_validation_notes text NULL,
  ADD COLUMN IF NOT EXISTS holiday_break_minutes_adjusted integer NULL,
  ADD COLUMN IF NOT EXISTS holiday_break_resolved_by uuid NULL,
  ADD COLUMN IF NOT EXISTS holiday_break_resolved_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS holiday_break_resolution_notes text NULL;
