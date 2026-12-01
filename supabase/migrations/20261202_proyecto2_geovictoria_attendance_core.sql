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
-- 9. RLS y Privilegios (Estándar Fase 1A: sin acceso anon, mínimo privilegio)
-- =============================================================================
DO $$
DECLARE
  t text;
  admin_hr_tables text[] := ARRAY[
    'geovictoria_integration_settings',
    'geovictoria_worker_links',
    'geovictoria_shift_maps',
    'geovictoria_timeoff_type_maps',
    'geovictoria_sync_batches',
    'geovictoria_sync_items',
    'geovictoria_sync_runs',
    'attendance_monthly_closures',
    'attendance_closure_events',
    'responsibility_bonus_incidents'
  ];
  ops_tables text[] := ARRAY[
    'attendance_clients',
    'attendance_services',
    'attendance_alerts',
    'service_extensions',
    'disciplinary_omissions_ledger'
  ];
BEGIN
  FOREACH t IN ARRAY admin_hr_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated, service_role', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_hr_all', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.current_app_role() IN (''ADMIN'', ''HR'')) WITH CHECK (public.current_app_role() IN (''ADMIN'', ''HR''))',
      t || '_admin_hr_all', t
    );
  END LOOP;

  FOREACH t IN ARRAY ops_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated, service_role', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_ops_select', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.current_app_role() IN (''ADMIN'', ''HR'', ''SUPERVISOR''))',
      t || '_ops_select', t
    );
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_ops_write', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.current_app_role() IN (''ADMIN'', ''HR'', ''SUPERVISOR'')) WITH CHECK (public.current_app_role() IN (''ADMIN'', ''HR'', ''SUPERVISOR''))',
      t || '_ops_write', t
    );
  END LOOP;
END $$;

-- Tablas con lectura propia del trabajador (Mi Asistencia + Cartas propias):
ALTER TABLE public.geovictoria_punches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.geovictoria_punches FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON public.geovictoria_punches TO authenticated, service_role;
DROP POLICY IF EXISTS gv_punches_ops_or_self_select ON public.geovictoria_punches;
CREATE POLICY gv_punches_ops_or_self_select
  ON public.geovictoria_punches FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR personnel_id IN (SELECT id FROM public.personnel WHERE user_id = auth.uid())
  );
DROP POLICY IF EXISTS gv_punches_admin_write ON public.geovictoria_punches;
CREATE POLICY gv_punches_admin_write
  ON public.geovictoria_punches FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

ALTER TABLE public.attendance_records ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_records FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON public.attendance_records TO authenticated, service_role;
DROP POLICY IF EXISTS attendance_records_ops_or_self_select ON public.attendance_records;
CREATE POLICY attendance_records_ops_or_self_select
  ON public.attendance_records FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR personnel_id IN (SELECT id FROM public.personnel WHERE user_id = auth.uid())
  );
DROP POLICY IF EXISTS attendance_records_ops_write ON public.attendance_records;
CREATE POLICY attendance_records_ops_write
  ON public.attendance_records FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

ALTER TABLE public.disciplinary_warning_letters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.disciplinary_warning_letters FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE ON public.disciplinary_warning_letters TO authenticated, service_role;
DROP POLICY IF EXISTS disciplinary_letters_ops_or_self_select ON public.disciplinary_warning_letters;
CREATE POLICY disciplinary_letters_ops_or_self_select
  ON public.disciplinary_warning_letters FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR personnel_id IN (SELECT id FROM public.personnel WHERE user_id = auth.uid())
  );
DROP POLICY IF EXISTS disciplinary_letters_ops_write ON public.disciplinary_warning_letters;
CREATE POLICY disciplinary_letters_ops_write
  ON public.disciplinary_warning_letters FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));
