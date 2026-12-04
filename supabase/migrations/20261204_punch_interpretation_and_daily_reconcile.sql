-- =============================================================================
-- H.5 Complemento: Interpretación en Tiempo Real de Marcaciones y
-- Conciliación Diaria Automática (08:00 America/Santiago)
-- =============================================================================

ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS entry_interpretation_status text NOT NULL DEFAULT 'none'
    CHECK (entry_interpretation_status IN ('none', 'correct', 'interpreted', 'ambiguous', 'omission', 'in_progress')),
  ADD COLUMN IF NOT EXISTS exit_interpretation_status text NOT NULL DEFAULT 'none'
    CHECK (exit_interpretation_status IN ('none', 'correct', 'interpreted', 'ambiguous', 'omission', 'in_progress')),
  ADD COLUMN IF NOT EXISTS interpreted_entry_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS interpreted_exit_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reconciled_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reconciled_by text NULL;

CREATE TABLE IF NOT EXISTS public.attendance_daily_reconciliation_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operational_date date NOT NULL,
  executed_at timestamptz NOT NULL DEFAULT now(),
  executed_by uuid NULL,
  execution_source text NOT NULL DEFAULT 'cron' CHECK (execution_source IN ('cron', 'manual')),
  evaluated_count integer NOT NULL DEFAULT 0,
  interpreted_consolidated_count integer NOT NULL DEFAULT 0,
  effective_omissions_count integer NOT NULL DEFAULT 0,
  prepared_regularizations_count integer NOT NULL DEFAULT 0,
  skipped_excluded_count integer NOT NULL DEFAULT 0,
  details jsonb NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_att_daily_reconcile_date
  ON public.attendance_daily_reconciliation_logs (operational_date, executed_at DESC);

ALTER TABLE public.attendance_daily_reconciliation_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_daily_reconciliation_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.attendance_daily_reconciliation_logs TO authenticated;
GRANT SELECT, INSERT ON public.attendance_daily_reconciliation_logs TO service_role;

DROP POLICY IF EXISTS att_daily_reconcile_logs_ops_select ON public.attendance_daily_reconciliation_logs;
CREATE POLICY att_daily_reconcile_logs_ops_select
  ON public.attendance_daily_reconciliation_logs FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

-- Mantener ejecución automática programada desactivada hasta autorización expresa en Producción
INSERT INTO public.system_settings (key, value)
VALUES ('daily_punch_reconciliation_enabled', 'false')
ON CONFLICT (key) DO NOTHING;
