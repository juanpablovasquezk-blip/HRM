-- =============================================================================
-- PROYECTO 2 (Complemento Respaldo Documental de Inasistencias)
-- Registro documental centralizado, validación parcial y privacidad médica
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.absence_justification_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  area_id uuid NULL,
  covered_dates date[] NOT NULL,
  validated_dates date[] NOT NULL DEFAULT '{}'::date[],
  rejected_dates date[] NOT NULL DEFAULT '{}'::date[],
  absence_reason_type text NOT NULL CHECK (absence_reason_type IN (
    'illness',
    'family_emergency',
    'personal_affair',
    'bereavement',
    'administrative_error',
    'other'
  )),
  document_type text NOT NULL CHECK (document_type IN (
    'medical_attention_certificate',
    'emergency_attention_receipt',
    'medical_leave',
    'death_certificate',
    'official_receipt',
    'exceptional_other'
  )),
  is_medical_document boolean NOT NULL DEFAULT false,
  reception_channel text NOT NULL CHECK (reception_channel IN (
    'worker_portal',
    'supervisor_whatsapp',
    'supervisor_email',
    'supervisor_in_person',
    'hr_direct',
    'admin_direct'
  )),
  effective_received_at timestamptz NOT NULL DEFAULT now(),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by uuid NULL,
  observations text NULL,
  status text NOT NULL DEFAULT 'received_pending_validation' CHECK (status IN (
    'no_backup',
    'pending_reception',
    'received_pending_validation',
    'requires_additional_info',
    'validated',
    'rejected'
  )),
  validated_by uuid NULL,
  validated_at timestamptz NULL,
  validation_notes text NULL,
  linked_leave_id uuid NULL REFERENCES public.leaves(id) ON DELETE SET NULL,
  decision_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_absence_just_req_personnel
  ON public.absence_justification_requests (personnel_id, status);

CREATE TABLE IF NOT EXISTS public.absence_justification_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES public.absence_justification_requests(id) ON DELETE CASCADE,
  personnel_id uuid NOT NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  storage_path text NOT NULL,
  file_name text NOT NULL,
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png')),
  file_size_bytes integer NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760),
  file_sha256 text NOT NULL,
  is_medical_document boolean NOT NULL DEFAULT false,
  is_complementary boolean NOT NULL DEFAULT false,
  uploaded_by uuid NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (personnel_id, file_sha256)
);

ALTER TABLE public.absence_justification_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.absence_justification_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.absence_justification_requests TO service_role;
GRANT SELECT ON public.absence_justification_requests TO authenticated;

DROP POLICY IF EXISTS absence_just_req_select ON public.absence_justification_requests;
CREATE POLICY absence_just_req_select
  ON public.absence_justification_requests FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR personnel_id = public.current_personnel_id()
  );

ALTER TABLE public.absence_justification_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.absence_justification_files FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.absence_justification_files TO service_role;
GRANT SELECT ON public.absence_justification_files TO authenticated;

-- Privacidad estricta: supervisores no acceden a documentos médicos privados salvo autorización expresa
DROP POLICY IF EXISTS absence_just_files_select ON public.absence_justification_files;
CREATE POLICY absence_just_files_select
  ON public.absence_justification_files FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR')
    OR personnel_id = public.current_personnel_id()
    OR (public.current_app_role() = 'SUPERVISOR' AND is_medical_document = false)
  );
