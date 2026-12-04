-- Auditoría y reversibilidad de ajustes operacionales de requerimientos diarios
CREATE TABLE IF NOT EXISTS public.shift_requirement_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  date date NOT NULL,
  area_id uuid NOT NULL REFERENCES public.areas(id) ON DELETE CASCADE,
  position_id uuid NOT NULL REFERENCES public.positions(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES public.shifts(id) ON DELETE CASCADE,
  previous_count integer NOT NULL,
  new_count integer NOT NULL,
  delta integer NOT NULL,
  reason text NOT NULL,
  adjusted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  adjusted_by_name text,
  reverted_at timestamptz,
  reverted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  revert_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_shift_requirement_adjustments_date
  ON public.shift_requirement_adjustments (date, created_at DESC);

ALTER TABLE public.shift_requirement_adjustments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS shift_requirement_adjustments_select_ops ON public.shift_requirement_adjustments;
CREATE POLICY shift_requirement_adjustments_select_ops
  ON public.shift_requirement_adjustments
  FOR SELECT
  TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));
