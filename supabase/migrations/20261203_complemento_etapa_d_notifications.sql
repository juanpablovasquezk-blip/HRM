-- =============================================================================
-- PROYECTO 2 (Complemento Etapa D) — Destinatarios y Horario Informe Diario
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.daily_report_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  full_name text NOT NULL,
  role_group text NOT NULL DEFAULT 'supervisor_autorizado'
    CHECK (role_group IN ('gerente_operaciones', 'supervisor_autorizado', 'gerencia_general', 'otro')),
  is_active boolean NOT NULL DEFAULT true,
  notes text NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.daily_report_recipients ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.daily_report_recipients FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.daily_report_recipients TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.daily_report_recipients TO authenticated;

DROP POLICY IF EXISTS daily_report_recipients_admin_all ON public.daily_report_recipients;
CREATE POLICY daily_report_recipients_admin_all
  ON public.daily_report_recipients FOR ALL TO authenticated
  USING (public.current_app_role() = 'ADMIN')
  WITH CHECK (public.current_app_role() = 'ADMIN');
