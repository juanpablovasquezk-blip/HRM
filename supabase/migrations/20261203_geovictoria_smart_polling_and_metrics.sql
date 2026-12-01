-- Migration: Proyecto 2 — Optimización Inteligente de Consultas GeoVictoria, Lock y Telemetría API
-- Additive, idempotent, strict RLS (ADMIN only read, service_role write).

-- =============================================================================
-- 1. Parámetros de optimización, lock de cron y trazabilidad en settings
-- =============================================================================
ALTER TABLE public.geovictoria_integration_settings
  ADD COLUMN IF NOT EXISTS general_poll_interval_minutes integer NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS daily_reconciliation_days integer NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS max_frequent_retries integer NOT NULL DEFAULT 6,
  ADD COLUMN IF NOT EXISTS entry_poll_lead_minutes integer NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS exit_poll_lead_minutes integer NOT NULL DEFAULT 15,
  ADD COLUMN IF NOT EXISTS last_general_poll_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS last_daily_reconcile_date date NULL,
  ADD COLUMN IF NOT EXISTS next_scheduled_poll_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS cron_lock_until timestamptz NULL,
  ADD COLUMN IF NOT EXISTS cron_lock_owner text NULL;

DO $$
BEGIN
  ALTER TABLE public.geovictoria_integration_settings DROP CONSTRAINT IF EXISTS gv_settings_general_poll_check;
  ALTER TABLE public.geovictoria_integration_settings
    ADD CONSTRAINT gv_settings_general_poll_check CHECK (general_poll_interval_minutes BETWEEN 15 AND 360);

  ALTER TABLE public.geovictoria_integration_settings DROP CONSTRAINT IF EXISTS gv_settings_daily_reconcile_check;
  ALTER TABLE public.geovictoria_integration_settings
    ADD CONSTRAINT gv_settings_daily_reconcile_check CHECK (daily_reconciliation_days BETWEEN 1 AND 14);

  ALTER TABLE public.geovictoria_integration_settings DROP CONSTRAINT IF EXISTS gv_settings_max_retries_check;
  ALTER TABLE public.geovictoria_integration_settings
    ADD CONSTRAINT gv_settings_max_retries_check CHECK (max_frequent_retries BETWEEN 1 AND 30);
END $$;

-- =============================================================================
-- 2. Estado de consultas por asignación publicada (ventana, reintentos, vigencia)
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.geovictoria_poll_state (
  shift_assignment_id uuid PRIMARY KEY REFERENCES public.shift_assignments(id) ON DELETE CASCADE,
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  operational_date date NOT NULL,
  scheduled_start_at timestamptz NOT NULL,
  scheduled_end_at timestamptz NOT NULL,
  frequent_retries_used integer NOT NULL DEFAULT 0,
  last_successful_poll_at timestamptz NULL,
  last_poll_error text NULL,
  next_poll_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gv_poll_state_op_date
  ON public.geovictoria_poll_state (operational_date, next_poll_at);

-- =============================================================================
-- 3. Métricas diarias reales de llamadas API y consultas omitidas
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.geovictoria_api_metrics_daily (
  metric_date date PRIMARY KEY,
  api_calls_total integer NOT NULL DEFAULT 0,
  auth_calls_total integer NOT NULL DEFAULT 0,
  retry_calls_total integer NOT NULL DEFAULT 0,
  error_calls_total integer NOT NULL DEFAULT 0,
  skipped_cycles_count integer NOT NULL DEFAULT 0,
  skipped_worker_queries_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 4. Funciones atómicas de lock cron y contadores reales (service_role only)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.acquire_geovictoria_cron_lock(
  p_owner text,
  p_ttl_seconds integer DEFAULT 240
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acquired boolean := false;
BEGIN
  UPDATE public.geovictoria_integration_settings
  SET
    cron_lock_until = now() + make_interval(secs => GREATEST(30, p_ttl_seconds)),
    cron_lock_owner = p_owner
  WHERE id = 1
    AND (cron_lock_until IS NULL OR cron_lock_until < now() OR cron_lock_owner = p_owner);

  v_acquired := FOUND;
  RETURN v_acquired;
END;
$$;

REVOKE ALL ON FUNCTION public.acquire_geovictoria_cron_lock(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_geovictoria_cron_lock(text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.release_geovictoria_cron_lock(p_owner text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE public.geovictoria_integration_settings
  SET cron_lock_until = NULL, cron_lock_owner = NULL
  WHERE id = 1 AND cron_lock_owner = p_owner;
$$;

REVOKE ALL ON FUNCTION public.release_geovictoria_cron_lock(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_geovictoria_cron_lock(text) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_geovictoria_api_metrics(
  p_metric_date date,
  p_api_calls integer DEFAULT 0,
  p_auth_calls integer DEFAULT 0,
  p_retry_calls integer DEFAULT 0,
  p_error_calls integer DEFAULT 0,
  p_skipped_cycles integer DEFAULT 0,
  p_skipped_worker_queries integer DEFAULT 0
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  INSERT INTO public.geovictoria_api_metrics_daily (
    metric_date,
    api_calls_total,
    auth_calls_total,
    retry_calls_total,
    error_calls_total,
    skipped_cycles_count,
    skipped_worker_queries_count,
    updated_at
  )
  VALUES (
    p_metric_date,
    GREATEST(0, p_api_calls),
    GREATEST(0, p_auth_calls),
    GREATEST(0, p_retry_calls),
    GREATEST(0, p_error_calls),
    GREATEST(0, p_skipped_cycles),
    GREATEST(0, p_skipped_worker_queries),
    now()
  )
  ON CONFLICT (metric_date) DO UPDATE SET
    api_calls_total = public.geovictoria_api_metrics_daily.api_calls_total + GREATEST(0, p_api_calls),
    auth_calls_total = public.geovictoria_api_metrics_daily.auth_calls_total + GREATEST(0, p_auth_calls),
    retry_calls_total = public.geovictoria_api_metrics_daily.retry_calls_total + GREATEST(0, p_retry_calls),
    error_calls_total = public.geovictoria_api_metrics_daily.error_calls_total + GREATEST(0, p_error_calls),
    skipped_cycles_count = public.geovictoria_api_metrics_daily.skipped_cycles_count + GREATEST(0, p_skipped_cycles),
    skipped_worker_queries_count = public.geovictoria_api_metrics_daily.skipped_worker_queries_count + GREATEST(0, p_skipped_worker_queries),
    updated_at = now();
$$;

REVOKE ALL ON FUNCTION public.increment_geovictoria_api_metrics(date, integer, integer, integer, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_geovictoria_api_metrics(date, integer, integer, integer, integer, integer, integer) TO service_role;

-- =============================================================================
-- 5. RLS estricto (solo lectura ADMIN en API directa, sin acceso anon)
-- =============================================================================
DO $$
DECLARE
  t text;
  tbls text[] := ARRAY['geovictoria_poll_state', 'geovictoria_api_metrics_daily'];
BEGIN
  FOREACH t IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_select', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.current_app_role() = ''ADMIN'')',
      t || '_admin_select', t
    );
  END LOOP;
END $$;
