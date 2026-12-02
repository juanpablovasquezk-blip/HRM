-- =============================================================================
-- PROYECTO 2 (Etapa E) — Módulo Independiente de Gestión Disciplinaria
-- =============================================================================

-- 1. Modelar explícitamente facultad de firma empresarial (no todo ADMIN tiene representación legal)
ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS can_sign_disciplinary_letters boolean NOT NULL DEFAULT false;

-- 2. Ampliar disciplinary_warning_letters para solicitudes manuales, firma de Gerencia,
--    entrega, adjuntos y futura firma electrónica (Proyecto 3)
ALTER TABLE public.disciplinary_warning_letters
  ADD COLUMN IF NOT EXISTS source_origin text NOT NULL DEFAULT 'auto'
    CHECK (source_origin IN ('auto', 'manual_request')),
  ADD COLUMN IF NOT EXISTS requested_by uuid NULL,
  ADD COLUMN IF NOT EXISTS requested_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS attachment_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS management_reviewed_by uuid NULL,
  ADD COLUMN IF NOT EXISTS management_reviewed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS management_signed_file_path text NULL,
  ADD COLUMN IF NOT EXISTS management_signed_by uuid NULL,
  ADD COLUMN IF NOT EXISTS management_signed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS delivered_by uuid NULL,
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS signature_mode text NOT NULL DEFAULT 'physical'
    CHECK (signature_mode IN ('physical', 'electronic_pending', 'electronic_signed')),
  ADD COLUMN IF NOT EXISTS electronic_signature_ref text NULL;

DO $$
BEGIN
  ALTER TABLE public.disciplinary_warning_letters DROP CONSTRAINT IF EXISTS disciplinary_warning_letters_trigger_type_check;
  ALTER TABLE public.disciplinary_warning_letters
    ADD CONSTRAINT disciplinary_warning_letters_trigger_type_check
    CHECK (trigger_type IN (
      'omission_x3',
      'tardiness_threshold',
      'unexcused_absence',
      'manual_operational',
      'manual_safety',
      'manual_conduct',
      'manual_documentation',
      'manual_other'
    ));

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
      'annulled'
    ));

  ALTER TABLE public.disciplinary_omissions_ledger DROP CONSTRAINT IF EXISTS disciplinary_omissions_ledger_status_check;
  ALTER TABLE public.disciplinary_omissions_ledger
    ADD CONSTRAINT disciplinary_omissions_ledger_status_check
    CHECK (status IN (
      'pending_confirmation',
      'confirmed',
      'consumed_in_letter',
      'system_failure_exempt',
      'annulled_exempt'
    ));
END $$;
