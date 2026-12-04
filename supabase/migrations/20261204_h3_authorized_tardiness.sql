-- =============================================================================
-- PROYECTO 2 (Complemento Funcional H.3)
-- Atrasos Autorizados (total o parcial), independientes de transporte
-- =============================================================================

ALTER TABLE public.attendance_records
  ADD COLUMN IF NOT EXISTS authorized_tardiness_minutes integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tardiness_authorized_by uuid NULL,
  ADD COLUMN IF NOT EXISTS tardiness_authorized_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS tardiness_authorization_reason text NULL,
  ADD COLUMN IF NOT EXISTS tardiness_authorization_history jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.attendance_records
  DROP CONSTRAINT IF EXISTS attendance_records_incident_type_check;

ALTER TABLE public.attendance_records
  ADD CONSTRAINT attendance_records_incident_type_check
  CHECK (
    incident_type IS NULL OR incident_type IN (
      'attended_no_punch',
      'called_sick',
      'medical_attention_receipt',
      'justified_absence',
      'unexcused_no_notice',
      'pending_confirmation',
      'device_or_system_failure',
      'transport_delay',
      'authorized_tardiness'
    )
  );
