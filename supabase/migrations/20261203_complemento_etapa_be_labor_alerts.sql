-- =============================================================================
-- PROYECTO 2 (Complemento Etapas B y E) — Enfermedad sin respaldo, Licencias
-- posteriores, Separación de fechas de cartas y Alertas Laborales Críticas
-- =============================================================================

-- 1. Registro trazable de enfermedad informada sin respaldo y reclasificación
ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS sick_notice_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS sick_notice_received_by uuid NULL,
  ADD COLUMN IF NOT EXISTS sick_notice_received_by_name text NULL,
  ADD COLUMN IF NOT EXISTS sick_notice_notes text NULL,
  ADD COLUMN IF NOT EXISTS sick_proof_type text NOT NULL DEFAULT 'none'
    CHECK (sick_proof_type IN ('none', 'unbacked_notice', 'medical_attention_receipt', 'medical_leave')),
  ADD COLUMN IF NOT EXISTS reclassified_from text NULL,
  ADD COLUMN IF NOT EXISTS reclassified_reason text NULL,
  ADD COLUMN IF NOT EXISTS reclassified_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reclassified_by uuid NULL;

-- 2. Separación expresa de fechas (solicitud, autorización, firma Gerencia, emisión, entrega)
--    y soporte de suspensión por causales parcialmente invalidadas o desvinculación en trámite
ALTER TABLE public.disciplinary_warning_letters
  ADD COLUMN IF NOT EXISTS authorized_by uuid NULL,
  ADD COLUMN IF NOT EXISTS authorized_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS issued_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS regularization_reason text NULL,
  ADD COLUMN IF NOT EXISTS regularization_origin text NULL,
  ADD COLUMN IF NOT EXISTS regularized_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS reincorporation_detected_at timestamptz NULL;

DO $$
BEGIN
  ALTER TABLE public.disciplinary_warning_letters DROP CONSTRAINT IF EXISTS disciplinary_warning_letters_status_check;
  ALTER TABLE public.disciplinary_warning_letters
    ADD CONSTRAINT disciplinary_warning_letters_status_check
    CHECK (status IN (
      'requested',
      'pending_management_review',
      'draft_pdf',
      'management_signed',
      'printed_pending_signature',
      'delivered',
      'signed_uploaded',
      'worker_refused_signature',
      'dt_submitted',
      'suspended_partial',
      'suspended_termination_pending',
      'annulled'
    ));
END $$;

-- 3. Bandeja idempotente de Alertas Laborales Críticas (Art. 160 N.º 3 CT y reincorporación)
CREATE TABLE IF NOT EXISTS public.disciplinary_labor_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_key text NOT NULL UNIQUE,
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  area_id uuid NULL,
  alert_category text NOT NULL CHECK (alert_category IN (
    'sick_notice_unbacked',
    'consecutive_absences_1',
    'consecutive_absences_2_preventive',
    'consecutive_absences_2_priority',
    'consecutive_absences_3_critical',
    'two_mondays_month',
    'three_days_month',
    'reincorporation_review',
    'pending_delivery_on_return',
    'dt_regularization_task',
    'worker_communication_task',
    'closed_period_regularization',
    'termination_legal_review'
  )),
  severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'priority', 'critical')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved', 'regularized_by_leave', 'dismissed')),
  event_dates jsonb NOT NULL DEFAULT '[]'::jsonb,
  summary text NOT NULL,
  legal_warning text NULL,
  last_attendance_at timestamptz NULL,
  reincorporation_at timestamptz NULL,
  linked_warning_letter_id uuid NULL REFERENCES public.disciplinary_warning_letters(id) ON DELETE SET NULL,
  assigned_role text NOT NULL DEFAULT 'ADMIN' CHECK (assigned_role IN ('ADMIN', 'HR', 'SUPERVISOR')),
  resolved_by uuid NULL,
  resolved_at timestamptz NULL,
  resolution_notes text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_disciplinary_labor_alerts_personnel_status
  ON public.disciplinary_labor_alerts (personnel_id, status);

ALTER TABLE public.disciplinary_labor_alerts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.disciplinary_labor_alerts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.disciplinary_labor_alerts TO service_role;
GRANT SELECT ON public.disciplinary_labor_alerts TO authenticated;

DROP POLICY IF EXISTS disciplinary_labor_alerts_select_scoped ON public.disciplinary_labor_alerts;
CREATE POLICY disciplinary_labor_alerts_select_scoped
  ON public.disciplinary_labor_alerts FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR')
    OR (
      public.current_app_role() = 'SUPERVISOR'
      AND assigned_role = 'SUPERVISOR'
    )
  );
