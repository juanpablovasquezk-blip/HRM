-- Migration: Proyecto 2 — Integración GeoVictoria y Control de Asistencia
-- Additive, idempotent, strict RLS via public.current_app_role().
-- Does NOT modify Fase 1A functions or historical data.

-- =============================================================================
-- 1. Teléfono corporativo en personal (independiente del teléfono personal)
-- =============================================================================
ALTER TABLE public.personnel
  ADD COLUMN IF NOT EXISTS corporate_phone text NULL;

CREATE INDEX IF NOT EXISTS idx_personnel_corporate_phone
  ON public.personnel (corporate_phone)
  WHERE corporate_phone IS NOT NULL;

-- =============================================================================
-- 2. Clientes y Servicios (reglas de salida anticipada y modalidad de marcación)
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.attendance_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  code text NULL,
  area_id uuid NULL REFERENCES public.areas(id) ON DELETE SET NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.attendance_services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.attendance_clients(id) ON DELETE CASCADE,
  name text NOT NULL,
  area_id uuid NULL REFERENCES public.areas(id) ON DELETE SET NULL,
  position_id uuid NULL REFERENCES public.positions(id) ON DELETE SET NULL,
  allow_early_exit boolean NOT NULL DEFAULT false,
  allowed_marking_modality text NOT NULL DEFAULT 'mixed'
    CHECK (allowed_marking_modality IN ('clock', 'mobile_app', 'mixed')),
  authorized_box_sns text[] NOT NULL DEFAULT '{}'::text[],
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, name)
);

-- =============================================================================
-- 3. Configuración e Infraestructura de Sincronización GeoVictoria
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.geovictoria_integration_settings (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  sync_writes_enabled boolean NOT NULL DEFAULT false,
  punch_import_enabled boolean NOT NULL DEFAULT false,
  alerts_enabled boolean NOT NULL DEFAULT false,
  auto_warning_letters_enabled boolean NOT NULL DEFAULT false,
  worker_attendance_visible boolean NOT NULL DEFAULT false,
  punch_import_interval_minutes integer NOT NULL DEFAULT 5 CHECK (punch_import_interval_minutes BETWEEN 1 AND 60),
  max_api_calls_per_minute integer NOT NULL DEFAULT 30 CHECK (max_api_calls_per_minute BETWEEN 5 AND 120),
  allow_early_overtime boolean NOT NULL DEFAULT false,
  allow_post_overtime boolean NOT NULL DEFAULT true,
  missing_entry_alert_minutes integer NOT NULL DEFAULT 10 CHECK (missing_entry_alert_minutes BETWEEN 1 AND 180),
  missing_entry_escalate_minutes integer NOT NULL DEFAULT 30 CHECK (missing_entry_escalate_minutes BETWEEN 5 AND 240),
  missing_exit_alert_minutes integer NOT NULL DEFAULT 15 CHECK (missing_exit_alert_minutes BETWEEN 1 AND 240),
  daily_report_hour text NOT NULL DEFAULT '08:00',
  tardiness_warning_threshold_minutes integer NOT NULL DEFAULT 25 CHECK (tardiness_warning_threshold_minutes BETWEEN 1 AND 240),
  last_punch_sync_at timestamptz NULL,
  last_punch_sync_status text NULL,
  last_punch_sync_error text NULL,
  updated_by uuid NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.geovictoria_integration_settings
  ADD COLUMN IF NOT EXISTS alerts_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS auto_warning_letters_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS worker_attendance_visible boolean NOT NULL DEFAULT false;

INSERT INTO public.geovictoria_integration_settings (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.geovictoria_worker_links (
  personnel_id uuid PRIMARY KEY REFERENCES public.personnel(id) ON DELETE CASCADE,
  rut_normalized text NOT NULL,
  gv_user_id text NULL,
  gv_identifier text NULL,
  gv_enabled boolean NULL,
  gv_group_description text NULL,
  link_status text NOT NULL DEFAULT 'pending'
    CHECK (link_status IN ('pending', 'linked', 'missing_in_gv', 'inactive_in_gv', 'rut_mismatch')),
  last_checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.geovictoria_shift_maps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id uuid NULL REFERENCES public.shifts(id) ON DELETE SET NULL,
  external_shift_id text NOT NULL UNIQUE,
  gv_shift_id text NOT NULL,
  gv_description text NULL,
  start_hour text NULL,
  end_hour text NULL,
  break_minutes integer NOT NULL DEFAULT 0,
  last_synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.geovictoria_timeoff_type_maps (
  hrm_leave_key text PRIMARY KEY,
  geov_code integer NOT NULL,
  gv_timeoff_type_id text NULL,
  gv_description text NULL,
  is_payable boolean NULL,
  last_synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.geovictoria_sync_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_type text NOT NULL CHECK (batch_type IN ('planning', 'timeoff', 'mixed', 'monthly_verify')),
  date_from date NULL,
  date_to date NULL,
  simulation_mode boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'partial_error', 'failed', 'simulated')),
  total_items integer NOT NULL DEFAULT 0,
  confirmed_items integer NOT NULL DEFAULT 0,
  failed_items integer NOT NULL DEFAULT 0,
  triggered_by uuid NULL,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NULL
);

CREATE TABLE IF NOT EXISTS public.geovictoria_sync_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid NULL REFERENCES public.geovictoria_sync_batches(id) ON DELETE SET NULL,
  operation_type text NOT NULL
    CHECK (operation_type IN ('planning_upsert', 'timeoff_upsert', 'timeoff_delete')),
  source_table text NOT NULL,
  source_id uuid NOT NULL,
  personnel_id uuid NULL REFERENCES public.personnel(id) ON DELETE SET NULL,
  user_identifier text NOT NULL,
  target_date date NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'simulated', 'sent', 'confirmed', 'failed', 'skipped_unchanged', 'skipped_unlinked')),
  attempts integer NOT NULL DEFAULT 0,
  next_retry_at timestamptz NULL,
  http_status integer NULL,
  gv_response jsonb NULL,
  error_message text NULL,
  confirmed_at timestamptz NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gv_sync_items_status_retry
  ON public.geovictoria_sync_items (status, next_retry_at, target_date);

CREATE TABLE IF NOT EXISTS public.geovictoria_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_type text NOT NULL
    CHECK (run_type IN ('catalog_sync', 'monthly_verify', 'outbox_dispatch', 'punch_import', 'alert_dispatch')),
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'success', 'partial', 'failed', 'skipped')),
  period_start timestamptz NULL,
  period_end timestamptz NULL,
  records_fetched integer NOT NULL DEFAULT 0,
  records_inserted integer NOT NULL DEFAULT 0,
  records_updated integer NOT NULL DEFAULT 0,
  discrepancies_count integer NOT NULL DEFAULT 0,
  error_message text NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  triggered_by uuid NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_gv_sync_runs_started
  ON public.geovictoria_sync_runs (run_type, started_at DESC);

-- =============================================================================
-- 4. Archivo Inmutable de Marcaciones GeoVictoria y Control de Asistencia
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.geovictoria_punches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  punch_fingerprint text NOT NULL UNIQUE,
  gv_punch_id text NULL,
  personnel_id uuid NULL REFERENCES public.personnel(id) ON DELETE SET NULL,
  user_identifier text NOT NULL,
  punch_at timestamptz NOT NULL,
  punch_date_cl date NOT NULL,
  punch_type text NOT NULL CHECK (punch_type IN ('entry', 'exit')),
  origin text NULL,
  modality text NOT NULL DEFAULT 'unknown'
    CHECK (modality IN ('clock', 'mobile_app', 'web', 'unknown')),
  box_sn text NULL,
  group_description text NULL,
  assigned_in_book boolean NULL,
  gv_checksum text NULL,
  gps_latitude double precision NULL,
  gps_longitude double precision NULL,
  geofence_raw_status text NULL,
  is_regularized boolean NOT NULL DEFAULT false,
  upload_date timestamptz NULL,
  raw_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  imported_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gv_punches_person_date
  ON public.geovictoria_punches (personnel_id, punch_date_cl, punch_at);

CREATE TABLE IF NOT EXISTS public.attendance_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_assignment_id uuid NOT NULL UNIQUE REFERENCES public.shift_assignments(id) ON DELETE CASCADE,
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  operational_date date NOT NULL,
  company_id uuid NULL REFERENCES public.companies(id) ON DELETE SET NULL,
  area_id uuid NULL REFERENCES public.areas(id) ON DELETE SET NULL,
  position_id uuid NULL REFERENCES public.positions(id) ON DELETE SET NULL,
  shift_id uuid NULL REFERENCES public.shifts(id) ON DELETE SET NULL,
  client_id uuid NULL REFERENCES public.attendance_clients(id) ON DELETE SET NULL,
  service_id uuid NULL REFERENCES public.attendance_services(id) ON DELETE SET NULL,
  is_extra boolean NOT NULL DEFAULT false,

  scheduled_start_at timestamptz NULL,
  scheduled_end_at timestamptz NULL,
  break_minutes integer NOT NULL DEFAULT 0,
  crosses_midnight boolean NOT NULL DEFAULT false,

  entry_punch_id uuid NULL REFERENCES public.geovictoria_punches(id) ON DELETE SET NULL,
  exit_punch_id uuid NULL REFERENCES public.geovictoria_punches(id) ON DELETE SET NULL,
  actual_entry_at timestamptz NULL,
  actual_exit_at timestamptz NULL,
  entry_origin text NULL,
  exit_origin text NULL,
  entry_modality text NULL,
  exit_modality text NULL,
  entry_box_sn text NULL,
  exit_box_sn text NULL,

  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN (
      'scheduled', 'present', 'late', 'missing_entry', 'missing_exit',
      'missing_both', 'absent', 'early_exit', 'leave', 'day_off', 'sync_pending'
    )),
  worked_minutes integer NOT NULL DEFAULT 0,
  raw_tardiness_minutes integer NOT NULL DEFAULT 0,
  tardiness_minutes integer NOT NULL DEFAULT 0,
  early_exit_minutes integer NOT NULL DEFAULT 0,
  early_arrival_minutes integer NOT NULL DEFAULT 0,
  post_exit_overtime_minutes integer NOT NULL DEFAULT 0,
  early_overtime_minutes integer NOT NULL DEFAULT 0,
  approved_overtime_minutes integer NOT NULL DEFAULT 0,

  geofence_status text NOT NULL DEFAULT 'not_reported'
    CHECK (geofence_status IN ('ok', 'outside_geofence', 'authorized_clock', 'not_reported', 'insufficient_data')),
  auto_comment text NULL,
  early_exit_authorized boolean NOT NULL DEFAULT false,
  regularization_status text NOT NULL DEFAULT 'none'
    CHECK (regularization_status IN ('none', 'pending_gv', 'detected_in_gv')),

  incident_type text NULL,
  incident_status text NOT NULL DEFAULT 'none'
    CHECK (incident_status IN ('none', 'open', 'supervisor_reviewed', 'admin_resolved', 'dismissed')),
  incident_notes text NULL,
  incident_updated_by uuid NULL,
  incident_updated_at timestamptz NULL,

  rectified_by uuid NULL,
  rectified_at timestamptz NULL,
  rectification_reason text NULL,

  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS raw_tardiness_minutes integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  ALTER TABLE public.attendance_records DROP CONSTRAINT IF EXISTS attendance_records_incident_type_check;
  ALTER TABLE public.attendance_records
    ADD CONSTRAINT attendance_records_incident_type_check
    CHECK (incident_type IS NULL OR incident_type IN (
      'attended_no_punch',
      'called_sick',
      'justified_absence',
      'unexcused_no_notice',
      'pending_confirmation',
      'device_or_system_failure',
      'transport_delay'
    ));
END $$;

CREATE INDEX IF NOT EXISTS idx_attendance_records_op_date
  ON public.attendance_records (operational_date, status);
CREATE INDEX IF NOT EXISTS idx_attendance_records_person_date
  ON public.attendance_records (personnel_id, operational_date DESC);

-- =============================================================================
-- 5. Alertas Operacionales (teléfono corporativo supervisor + deduplicación)
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.attendance_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_record_id uuid NOT NULL REFERENCES public.attendance_records(id) ON DELETE CASCADE,
  alert_type text NOT NULL
    CHECK (alert_type IN (
      'missing_entry', 'missing_entry_escalation', 'missing_exit',
      'tardiness', 'outside_geofence', 'early_exit', 'unknown_origin'
    )),
  dedup_key text NOT NULL UNIQUE,
  recipient_personnel_id uuid NULL REFERENCES public.personnel(id) ON DELETE SET NULL,
  recipient_corporate_phone text NULL,
  status text NOT NULL DEFAULT 'pending_no_supervisor'
    CHECK (status IN ('sent', 'pending_no_supervisor', 'skipped_unavailable', 'failed', 'managed')),
  message_preview text NULL,
  provider_response jsonb NULL,
  sent_at timestamptz NULL,
  managed_by uuid NULL,
  managed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_attendance_alerts_status
  ON public.attendance_alerts (status, created_at DESC);

-- =============================================================================
-- 6. Extensiones de Servicio (3 campos obligatorios + usuario/fecha automáticos)
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.service_extensions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NULL REFERENCES public.attendance_clients(id) ON DELETE SET NULL,
  client_name text NOT NULL,
  extension_date date NOT NULL,
  extension_minutes integer NOT NULL CHECK (extension_minutes > 0 AND extension_minutes <= 1440),
  area_id uuid NULL REFERENCES public.areas(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'registered'
    CHECK (status IN ('registered', 'pending_supervisor')),
  registered_by uuid NULL,
  registered_by_name text NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_service_extensions_date_client
  ON public.service_extensions (extension_date DESC, client_name);

-- =============================================================================
-- 7. Amonestaciones, Omisiones (x3 con arrastre) y Antecedentes Bono Resp.
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.disciplinary_warning_letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  personnel_letter_id uuid NULL REFERENCES public.personnel_letters(id) ON DELETE SET NULL,
  trigger_type text NOT NULL
    CHECK (trigger_type IN ('omission_x3', 'tardiness_threshold', 'unexcused_absence')),
  operational_period text NOT NULL,
  event_dates jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary_reason text NOT NULL,
  status text NOT NULL DEFAULT 'draft_pdf'
    CHECK (status IN (
      'draft_pdf', 'printed_pending_signature', 'signed_uploaded',
      'worker_refused_signature', 'dt_submitted', 'annulled'
    )),
  signed_file_path text NULL,
  signed_uploaded_by uuid NULL,
  signed_uploaded_at timestamptz NULL,
  hr_notified_at timestamptz NULL,
  dt_inspection_status text NULL,
  dt_receipt_number text NULL,
  dt_submitted_at timestamptz NULL,
  refusal_witness_notes text NULL,
  annulled_by uuid NULL,
  annulled_reason text NULL,
  annulled_at timestamptz NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_disciplinary_letters_person
  ON public.disciplinary_warning_letters (personnel_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.disciplinary_omissions_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  attendance_record_id uuid NOT NULL REFERENCES public.attendance_records(id) ON DELETE CASCADE,
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  operational_date date NOT NULL,
  omission_slot text NOT NULL CHECK (omission_slot IN ('entry', 'exit')),
  status text NOT NULL DEFAULT 'pending_confirmation'
    CHECK (status IN ('pending_confirmation', 'confirmed', 'system_failure_exempt', 'consumed_in_letter', 'annulled')),
  warning_letter_id uuid NULL REFERENCES public.disciplinary_warning_letters(id) ON DELETE SET NULL,
  confirmed_by uuid NULL,
  confirmed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (attendance_record_id, omission_slot)
);

CREATE INDEX IF NOT EXISTS idx_disciplinary_omissions_person_status
  ON public.disciplinary_omissions_ledger (personnel_id, status, operational_date);

CREATE TABLE IF NOT EXISTS public.responsibility_bonus_incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  operational_period text NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('unexcused_absence', 'warning_letter_other')),
  source_id uuid NOT NULL,
  occurrence_order integer NOT NULL DEFAULT 1,
  suggested_rule_code text NOT NULL
    CHECK (suggested_rule_code IN (
      'FIRST_ABSENCE_25000',
      'SECOND_ABSENCE_FULL_LOSS',
      'OTHER_WARNING_10000',
      'EXEMPT_ABSENCE_LETTER_NO_DOUBLE_PENALTY'
    )),
  reference_amount integer NOT NULL DEFAULT 0,
  legal_validation_pending boolean NOT NULL DEFAULT true,
  notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_type, source_id)
);

-- =============================================================================
-- 8. Cierre Mensual de Asistencia (4 o 5 semanas) y Snapshot Remuneraciones
-- =============================================================================
CREATE TABLE IF NOT EXISTS public.attendance_monthly_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operational_period text NOT NULL UNIQUE,
  period_start date NOT NULL,
  period_end date NOT NULL,
  weeks_count integer NOT NULL CHECK (weeks_count IN (4, 5)),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'reopened')),
  checklist_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  payroll_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  closed_by uuid NULL,
  closed_at timestamptz NULL,
  reopened_by uuid NULL,
  reopened_at timestamptz NULL,
  reopen_reason text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.attendance_closure_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  closure_id uuid NOT NULL REFERENCES public.attendance_monthly_closures(id) ON DELETE CASCADE,
  action text NOT NULL CHECK (action IN ('closed', 'reopened')),
  reason text NULL,
  actor_user_id uuid NOT NULL,
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- =============================================================================
-- 9. Funciones auxiliares y RLS endurecido (Estándar Fase 1A + mínimos privilegios)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.gv_worker_attendance_visible()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT worker_attendance_visible FROM public.geovictoria_integration_settings WHERE id = 1),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.gv_worker_attendance_visible() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gv_worker_attendance_visible() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.gv_auto_warning_letters_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT auto_warning_letters_enabled FROM public.geovictoria_integration_settings WHERE id = 1),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.gv_auto_warning_letters_enabled() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gv_auto_warning_letters_enabled() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.gv_sync_writes_enabled()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT sync_writes_enabled FROM public.geovictoria_integration_settings WHERE id = 1),
    false
  );
$$;

REVOKE ALL ON FUNCTION public.gv_sync_writes_enabled() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.gv_sync_writes_enabled() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.attendance_period_is_closed(p_date date)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.attendance_monthly_closures c
    WHERE c.status = 'closed'
      AND p_date BETWEEN c.period_start AND c.period_end
  );
$$;

REVOKE ALL ON FUNCTION public.attendance_period_is_closed(date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attendance_period_is_closed(date) TO authenticated, service_role;

-- 9.1 Configuración de integración GeoVictoria: exclusiva de ADMIN
ALTER TABLE public.geovictoria_integration_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.geovictoria_integration_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.geovictoria_integration_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.geovictoria_integration_settings TO service_role;
DROP POLICY IF EXISTS geovictoria_integration_settings_admin_hr_all ON public.geovictoria_integration_settings;
DROP POLICY IF EXISTS geovictoria_integration_settings_admin_select ON public.geovictoria_integration_settings;
DROP POLICY IF EXISTS geovictoria_integration_settings_admin_update ON public.geovictoria_integration_settings;
CREATE POLICY geovictoria_integration_settings_admin_select
  ON public.geovictoria_integration_settings FOR SELECT TO authenticated
  USING (public.current_app_role() = 'ADMIN');
CREATE POLICY geovictoria_integration_settings_admin_update
  ON public.geovictoria_integration_settings FOR UPDATE TO authenticated
  USING (public.current_app_role() = 'ADMIN')
  WITH CHECK (public.current_app_role() = 'ADMIN' AND id = 1);

-- 9.2 Tablas técnicas de integración, outbox y auditoría: solo lectura ADMIN en API directa
DO $$
DECLARE
  t text;
  admin_readonly_tables text[] := ARRAY[
    'geovictoria_worker_links',
    'geovictoria_shift_maps',
    'geovictoria_timeoff_type_maps',
    'geovictoria_sync_batches',
    'geovictoria_sync_items',
    'geovictoria_sync_runs'
  ];
BEGIN
  FOREACH t IN ARRAY admin_readonly_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_hr_all', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_select', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.current_app_role() = ''ADMIN'')',
      t || '_admin_select', t
    );
  END LOOP;
END $$;

-- 9.3 Cierres mensuales, eventos de auditoría y antecedentes de bono: lectura ADMIN/HR, escrituras controladas
ALTER TABLE public.attendance_monthly_closures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_monthly_closures FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.attendance_monthly_closures TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.attendance_monthly_closures TO service_role;
DROP POLICY IF EXISTS attendance_monthly_closures_admin_hr_all ON public.attendance_monthly_closures;
DROP POLICY IF EXISTS attendance_monthly_closures_admin_hr_select ON public.attendance_monthly_closures;
CREATE POLICY attendance_monthly_closures_admin_hr_select
  ON public.attendance_monthly_closures FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

ALTER TABLE public.attendance_closure_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_closure_events FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.attendance_closure_events TO authenticated;
GRANT SELECT, INSERT ON public.attendance_closure_events TO service_role;
DROP POLICY IF EXISTS attendance_closure_events_admin_hr_all ON public.attendance_closure_events;
DROP POLICY IF EXISTS attendance_closure_events_admin_hr_select ON public.attendance_closure_events;
CREATE POLICY attendance_closure_events_admin_hr_select
  ON public.attendance_closure_events FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

ALTER TABLE public.responsibility_bonus_incidents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.responsibility_bonus_incidents FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.responsibility_bonus_incidents TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.responsibility_bonus_incidents TO service_role;
DROP POLICY IF EXISTS responsibility_bonus_incidents_admin_hr_all ON public.responsibility_bonus_incidents;
DROP POLICY IF EXISTS responsibility_bonus_incidents_admin_hr_select ON public.responsibility_bonus_incidents;
CREATE POLICY responsibility_bonus_incidents_admin_hr_select
  ON public.responsibility_bonus_incidents FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

-- 9.4 Clientes y servicios: lectura operacional; configuración exclusiva ADMIN/HR
DO $$
DECLARE
  t text;
  cfg_tables text[] := ARRAY['attendance_clients', 'attendance_services'];
BEGIN
  FOREACH t IN ARRAY cfg_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_ops_select', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_ops_write', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_hr_insert', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_hr_update', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.current_app_role() IN (''ADMIN'', ''HR'', ''SUPERVISOR''))',
      t || '_ops_select', t
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK (public.current_app_role() IN (''ADMIN'', ''HR''))',
      t || '_admin_hr_insert', t
    );
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated USING (public.current_app_role() IN (''ADMIN'', ''HR'')) WITH CHECK (public.current_app_role() IN (''ADMIN'', ''HR''))',
      t || '_admin_hr_update', t
    );
  END LOOP;
END $$;

-- 9.5 Alertas operacionales, extensiones de servicio y libro de omisiones
ALTER TABLE public.attendance_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_alerts FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.attendance_alerts TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.attendance_alerts TO service_role;
DROP POLICY IF EXISTS attendance_alerts_ops_select ON public.attendance_alerts;
DROP POLICY IF EXISTS attendance_alerts_ops_write ON public.attendance_alerts;
DROP POLICY IF EXISTS attendance_alerts_ops_manage_update ON public.attendance_alerts;
CREATE POLICY attendance_alerts_ops_select
  ON public.attendance_alerts FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));
CREATE POLICY attendance_alerts_ops_manage_update
  ON public.attendance_alerts FOR UPDATE TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR') AND status = 'managed');

ALTER TABLE public.service_extensions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.service_extensions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.service_extensions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.service_extensions TO service_role;
DROP POLICY IF EXISTS service_extensions_ops_select ON public.service_extensions;
DROP POLICY IF EXISTS service_extensions_ops_write ON public.service_extensions;
DROP POLICY IF EXISTS service_extensions_ops_insert ON public.service_extensions;
CREATE POLICY service_extensions_ops_select
  ON public.service_extensions FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));
CREATE POLICY service_extensions_ops_insert
  ON public.service_extensions FOR INSERT TO authenticated
  WITH CHECK (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    AND (registered_by IS NULL OR registered_by = auth.uid())
  );

ALTER TABLE public.disciplinary_omissions_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.disciplinary_omissions_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.disciplinary_omissions_ledger TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.disciplinary_omissions_ledger TO service_role;
DROP POLICY IF EXISTS disciplinary_omissions_ledger_ops_select ON public.disciplinary_omissions_ledger;
DROP POLICY IF EXISTS disciplinary_omissions_ledger_ops_write ON public.disciplinary_omissions_ledger;
CREATE POLICY disciplinary_omissions_ledger_ops_select
  ON public.disciplinary_omissions_ledger FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

-- 9.6 Marcaciones originales de GeoVictoria: inmutables ante modificaciones manuales
ALTER TABLE public.geovictoria_punches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.geovictoria_punches FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.geovictoria_punches TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.geovictoria_punches TO service_role;
DROP POLICY IF EXISTS gv_punches_admin_write ON public.geovictoria_punches;
DROP POLICY IF EXISTS gv_punches_ops_or_self_select ON public.geovictoria_punches;
CREATE POLICY gv_punches_ops_or_self_select
  ON public.geovictoria_punches FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR (
      public.gv_worker_attendance_visible()
      AND personnel_id IN (SELECT id FROM public.personnel WHERE user_id = auth.uid())
    )
  );

-- 9.7 Registros de asistencia: SUPERVISOR solo incidentes; rectificaciones económicas ADMIN/HR; trabajador según bandera
ALTER TABLE public.attendance_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_records FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.attendance_records TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.attendance_records TO service_role;
DROP POLICY IF EXISTS attendance_records_ops_write ON public.attendance_records;
DROP POLICY IF EXISTS attendance_records_ops_or_self_select ON public.attendance_records;
DROP POLICY IF EXISTS attendance_records_ops_update ON public.attendance_records;
CREATE POLICY attendance_records_ops_or_self_select
  ON public.attendance_records FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR (
      public.gv_worker_attendance_visible()
      AND personnel_id IN (SELECT id FROM public.personnel WHERE user_id = auth.uid())
    )
  );
CREATE POLICY attendance_records_ops_update
  ON public.attendance_records FOR UPDATE TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

-- 9.8 Cartas de amonestación: creación automática controlada; SUPERVISOR solo firma/constancia; DT/anulación ADMIN/HR
ALTER TABLE public.disciplinary_warning_letters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.disciplinary_warning_letters FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE ON public.disciplinary_warning_letters TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.disciplinary_warning_letters TO service_role;
DROP POLICY IF EXISTS disciplinary_letters_ops_write ON public.disciplinary_warning_letters;
DROP POLICY IF EXISTS disciplinary_letters_ops_or_self_select ON public.disciplinary_warning_letters;
DROP POLICY IF EXISTS disciplinary_letters_ops_update ON public.disciplinary_warning_letters;
CREATE POLICY disciplinary_letters_ops_or_self_select
  ON public.disciplinary_warning_letters FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR (
      public.gv_worker_attendance_visible()
      AND personnel_id IN (SELECT id FROM public.personnel WHERE user_id = auth.uid())
    )
  );
CREATE POLICY disciplinary_letters_ops_update
  ON public.disciplinary_warning_letters FOR UPDATE TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

-- =============================================================================
-- 10. Triggers de integridad, inmutabilidad y control de banderas en BD
-- =============================================================================

-- 10.1 Marcaciones GeoVictoria inmutables en datos de origen y sin borrado API
CREATE OR REPLACE FUNCTION public.enforce_geovictoria_punches_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user NOT IN ('postgres', 'supabase_admin') THEN
      RAISE EXCEPTION 'geovictoria_punches es inmutable y no puede eliminarse' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.punch_fingerprint IS DISTINCT FROM OLD.punch_fingerprint
     OR NEW.user_identifier IS DISTINCT FROM OLD.user_identifier
     OR NEW.punch_at IS DISTINCT FROM OLD.punch_at
     OR NEW.punch_date_cl IS DISTINCT FROM OLD.punch_date_cl
     OR NEW.punch_type IS DISTINCT FROM OLD.punch_type
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.modality IS DISTINCT FROM OLD.modality
     OR NEW.box_sn IS DISTINCT FROM OLD.box_sn
     OR NEW.gps_latitude IS DISTINCT FROM OLD.gps_latitude
     OR NEW.gps_longitude IS DISTINCT FROM OLD.gps_longitude
  THEN
    RAISE EXCEPTION 'Los datos originales de la marcación GeoVictoria son inmutables' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_geovictoria_punches_immutable ON public.geovictoria_punches;
CREATE TRIGGER trg_geovictoria_punches_immutable
  BEFORE UPDATE OR DELETE ON public.geovictoria_punches
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_geovictoria_punches_immutability();

-- 10.2 Guardias sobre attendance_records (rectificaciones ADMIN/HR, límites SUPERVISOR y cierres)
CREATE OR REPLACE FUNCTION public.enforce_attendance_records_security()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  IF public.attendance_period_is_closed(OLD.operational_date) THEN
    IF current_user = 'authenticated' OR (
      NEW.worked_minutes IS DISTINCT FROM OLD.worked_minutes
      OR NEW.raw_tardiness_minutes IS DISTINCT FROM OLD.raw_tardiness_minutes
      OR NEW.tardiness_minutes IS DISTINCT FROM OLD.tardiness_minutes
      OR NEW.approved_overtime_minutes IS DISTINCT FROM OLD.approved_overtime_minutes
      OR NEW.rectified_by IS DISTINCT FROM OLD.rectified_by
      OR NEW.rectified_at IS DISTINCT FROM OLD.rectified_at
      OR NEW.rectification_reason IS DISTINCT FROM OLD.rectification_reason
    ) THEN
      RAISE EXCEPTION 'El período operacional ya se encuentra cerrado y requiere reapertura por ADMIN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  v_role := public.current_app_role();
  IF v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR') THEN
    RAISE EXCEPTION 'Rol no autorizado para modificar registros de asistencia' USING ERRCODE = '42501';
  END IF;

  -- Ningún rol vía API directa de cliente puede alterar vínculos ni marcaciones GeoVictoria originales
  IF NEW.shift_assignment_id IS DISTINCT FROM OLD.shift_assignment_id
     OR NEW.personnel_id IS DISTINCT FROM OLD.personnel_id
     OR NEW.operational_date IS DISTINCT FROM OLD.operational_date
     OR NEW.scheduled_start_at IS DISTINCT FROM OLD.scheduled_start_at
     OR NEW.scheduled_end_at IS DISTINCT FROM OLD.scheduled_end_at
     OR NEW.entry_punch_id IS DISTINCT FROM OLD.entry_punch_id
     OR NEW.exit_punch_id IS DISTINCT FROM OLD.exit_punch_id
     OR NEW.actual_entry_at IS DISTINCT FROM OLD.actual_entry_at
     OR NEW.actual_exit_at IS DISTINCT FROM OLD.actual_exit_at
     OR NEW.entry_origin IS DISTINCT FROM OLD.entry_origin
     OR NEW.exit_origin IS DISTINCT FROM OLD.exit_origin
     OR NEW.entry_modality IS DISTINCT FROM OLD.entry_modality
     OR NEW.exit_modality IS DISTINCT FROM OLD.exit_modality
     OR NEW.entry_box_sn IS DISTINCT FROM OLD.entry_box_sn
     OR NEW.exit_box_sn IS DISTINCT FROM OLD.exit_box_sn
     OR NEW.raw_tardiness_minutes IS DISTINCT FROM OLD.raw_tardiness_minutes
  THEN
    RAISE EXCEPTION 'Las marcas GeoVictoria y datos base del turno no son modificables directamente' USING ERRCODE = '42501';
  END IF;

  -- SUPERVISOR limitado a clasificación operacional autorizada (sin rectificaciones económicas)
  IF v_role = 'SUPERVISOR' THEN
    IF NEW.approved_overtime_minutes IS DISTINCT FROM OLD.approved_overtime_minutes
       OR NEW.early_overtime_minutes IS DISTINCT FROM OLD.early_overtime_minutes
       OR NEW.post_exit_overtime_minutes IS DISTINCT FROM OLD.post_exit_overtime_minutes
       OR NEW.worked_minutes IS DISTINCT FROM OLD.worked_minutes
       OR NEW.early_exit_minutes IS DISTINCT FROM OLD.early_exit_minutes
       OR NEW.early_arrival_minutes IS DISTINCT FROM OLD.early_arrival_minutes
       OR NEW.early_exit_authorized IS DISTINCT FROM OLD.early_exit_authorized
       OR NEW.geofence_status IS DISTINCT FROM OLD.geofence_status
       OR NEW.rectified_by IS DISTINCT FROM OLD.rectified_by
       OR NEW.rectified_at IS DISTINCT FROM OLD.rectified_at
       OR NEW.rectification_reason IS DISTINCT FROM OLD.rectification_reason
       OR NEW.regularization_status IS DISTINCT FROM OLD.regularization_status
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.area_id IS DISTINCT FROM OLD.area_id
       OR NEW.position_id IS DISTINCT FROM OLD.position_id
       OR NEW.shift_id IS DISTINCT FROM OLD.shift_id
       OR NEW.client_id IS DISTINCT FROM OLD.client_id
       OR NEW.service_id IS DISTINCT FROM OLD.service_id
       OR NEW.is_extra IS DISTINCT FROM OLD.is_extra
       OR NEW.break_minutes IS DISTINCT FROM OLD.break_minutes
       OR NEW.crosses_midnight IS DISTINCT FROM OLD.crosses_midnight
       OR COALESCE(NEW.incident_status, '') = 'admin_resolved'
    THEN
      RAISE EXCEPTION 'Rectificaciones económicas y resoluciones administrativas reservadas a ADMIN y HR' USING ERRCODE = '42501';
    END IF;

    IF NEW.tardiness_minutes IS DISTINCT FROM OLD.tardiness_minutes THEN
      IF NOT (
        COALESCE(NEW.incident_type, '') = 'transport_delay'
        AND COALESCE(NEW.tardiness_minutes, -1) = 0
        AND COALESCE(NEW.auto_comment, '') = 'ATRASO JUSTIFICADO POR TRANSPORTE'
      ) THEN
        RAISE EXCEPTION 'SUPERVISOR no puede alterar minutos de atraso fuera de justificación por transporte' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_attendance_records_security ON public.attendance_records;
CREATE TRIGGER trg_attendance_records_security
  BEFORE UPDATE ON public.attendance_records
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_attendance_records_security();

-- 10.3 Protección de alertas operacionales contra adulteración al gestionar
CREATE OR REPLACE FUNCTION public.enforce_attendance_alerts_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user = 'authenticated' THEN
    IF NEW.attendance_record_id IS DISTINCT FROM OLD.attendance_record_id
       OR NEW.alert_type IS DISTINCT FROM OLD.alert_type
       OR NEW.dedup_key IS DISTINCT FROM OLD.dedup_key
       OR NEW.recipient_personnel_id IS DISTINCT FROM OLD.recipient_personnel_id
       OR NEW.recipient_corporate_phone IS DISTINCT FROM OLD.recipient_corporate_phone
       OR NEW.message_preview IS DISTINCT FROM OLD.message_preview
       OR NEW.provider_response IS DISTINCT FROM OLD.provider_response
       OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
       OR NEW.status <> 'managed'
    THEN
      RAISE EXCEPTION 'Solo se permite marcar la alerta como gestionada' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_attendance_alerts_update ON public.attendance_alerts;
CREATE TRIGGER trg_attendance_alerts_update
  BEFORE UPDATE ON public.attendance_alerts
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_attendance_alerts_update();

-- 10.4 Cartas de amonestación: respetar bandera auto_warning_letters_enabled y límites SUPERVISOR
CREATE OR REPLACE FUNCTION public.enforce_disciplinary_letters_security()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user NOT IN ('postgres', 'supabase_admin') AND NOT public.gv_auto_warning_letters_enabled() THEN
      RAISE EXCEPTION 'La emisión automática de cartas de amonestación está desactivada' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF current_user <> 'authenticated' THEN
    RETURN NEW;
  END IF;

  v_role := public.current_app_role();
  IF v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR') THEN
    RAISE EXCEPTION 'Rol no autorizado para actualizar cartas de amonestación' USING ERRCODE = '42501';
  END IF;

  IF NEW.personnel_id IS DISTINCT FROM OLD.personnel_id
     OR NEW.trigger_type IS DISTINCT FROM OLD.trigger_type
     OR NEW.operational_period IS DISTINCT FROM OLD.operational_period
     OR NEW.event_dates IS DISTINCT FROM OLD.event_dates
     OR NEW.summary_reason IS DISTINCT FROM OLD.summary_reason
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'Los antecedentes base de la carta de amonestación son inmutables' USING ERRCODE = '42501';
  END IF;

  IF v_role = 'SUPERVISOR' THEN
    IF NEW.status NOT IN ('printed_pending_signature', 'signed_uploaded', 'worker_refused_signature')
       OR NEW.dt_inspection_status IS DISTINCT FROM OLD.dt_inspection_status
       OR NEW.dt_receipt_number IS DISTINCT FROM OLD.dt_receipt_number
       OR NEW.dt_submitted_at IS DISTINCT FROM OLD.dt_submitted_at
       OR NEW.annulled_by IS DISTINCT FROM OLD.annulled_by
       OR NEW.annulled_reason IS DISTINCT FROM OLD.annulled_reason
       OR NEW.annulled_at IS DISTINCT FROM OLD.annulled_at
    THEN
      RAISE EXCEPTION 'Trámite DT y anulación de cartas reservados exclusivamente a ADMIN y HR' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_disciplinary_letters_security ON public.disciplinary_warning_letters;
CREATE TRIGGER trg_disciplinary_letters_security
  BEFORE INSERT OR UPDATE ON public.disciplinary_warning_letters
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_disciplinary_letters_security();

-- 10.5 Inmutabilidad de auditoría, outbox y cierres mensuales
CREATE OR REPLACE FUNCTION public.enforce_audit_and_closure_integrity()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_TABLE_NAME = 'attendance_closure_events' THEN
    IF TG_OP = 'UPDATE' THEN
      RAISE EXCEPTION 'attendance_closure_events es una bitácora de auditoría append-only' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'DELETE' AND current_user NOT IN ('postgres', 'supabase_admin') THEN
      RAISE EXCEPTION 'attendance_closure_events no puede eliminarse' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_TABLE_NAME IN ('geovictoria_sync_runs', 'geovictoria_sync_batches', 'geovictoria_sync_items') THEN
    IF TG_OP = 'DELETE' AND current_user NOT IN ('postgres', 'supabase_admin') THEN
      RAISE EXCEPTION 'El historial de sincronización GeoVictoria no puede eliminarse' USING ERRCODE = '42501';
    END IF;
    IF TG_TABLE_NAME = 'geovictoria_sync_batches' AND TG_OP = 'INSERT' THEN
      IF NOT NEW.simulation_mode AND NOT public.gv_sync_writes_enabled() THEN
        RAISE EXCEPTION 'No se permite crear lotes GeoVictoria reales mientras sync_writes_enabled sea false' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_TABLE_NAME = 'attendance_monthly_closures' THEN
    IF TG_OP = 'DELETE' THEN
      IF current_user NOT IN ('postgres', 'supabase_admin') THEN
        RAISE EXCEPTION 'attendance_monthly_closures no puede eliminarse' USING ERRCODE = '42501';
      END IF;
      RETURN OLD;
    END IF;

    IF OLD.status = 'closed' THEN
      IF NEW.status <> 'reopened'
         OR NEW.reopened_by IS NULL
         OR length(btrim(COALESCE(NEW.reopen_reason, ''))) = 0
         OR NEW.payroll_snapshot IS DISTINCT FROM OLD.payroll_snapshot
         OR NEW.checklist_snapshot IS DISTINCT FROM OLD.checklist_snapshot
         OR NEW.period_start IS DISTINCT FROM OLD.period_start
         OR NEW.period_end IS DISTINCT FROM OLD.period_end
      THEN
        RAISE EXCEPTION 'Un cierre mensual cerrado es inmutable salvo reapertura justificada por ADMIN' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_attendance_closure_events_immutable ON public.attendance_closure_events;
CREATE TRIGGER trg_attendance_closure_events_immutable
  BEFORE UPDATE OR DELETE ON public.attendance_closure_events
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_audit_and_closure_integrity();

DROP TRIGGER IF EXISTS trg_attendance_monthly_closures_integrity ON public.attendance_monthly_closures;
CREATE TRIGGER trg_attendance_monthly_closures_integrity
  BEFORE UPDATE OR DELETE ON public.attendance_monthly_closures
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_audit_and_closure_integrity();

DROP TRIGGER IF EXISTS trg_gv_sync_runs_no_delete ON public.geovictoria_sync_runs;
CREATE TRIGGER trg_gv_sync_runs_no_delete
  BEFORE DELETE ON public.geovictoria_sync_runs
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_audit_and_closure_integrity();

DROP TRIGGER IF EXISTS trg_gv_sync_batches_guard ON public.geovictoria_sync_batches;
CREATE TRIGGER trg_gv_sync_batches_guard
  BEFORE INSERT OR DELETE ON public.geovictoria_sync_batches
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_audit_and_closure_integrity();

DROP TRIGGER IF EXISTS trg_gv_sync_items_no_delete ON public.geovictoria_sync_items;
CREATE TRIGGER trg_gv_sync_items_no_delete
  BEFORE DELETE ON public.geovictoria_sync_items
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_audit_and_closure_integrity();
