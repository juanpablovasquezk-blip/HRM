-- =============================================================================
-- PROYECTO 2 (H.3 Bloque C)
-- Maestro parametrizable de clientes operacionales, extensiones por turno
-- y autorizaciones colectivas/individuales de salida anticipada
-- =============================================================================

ALTER TABLE public.attendance_clients
  ADD COLUMN IF NOT EXISTS requires_shift_selection boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS enabled_for_extensions boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

INSERT INTO public.attendance_clients (name, is_active, requires_shift_selection, enabled_for_extensions)
VALUES
  ('DHL', true, false, true),
  ('Blue Express', true, true, true),
  ('FedEx', true, false, true)
ON CONFLICT (name) DO UPDATE SET
  is_active = true,
  requires_shift_selection = EXCLUDED.requires_shift_selection,
  enabled_for_extensions = EXCLUDED.enabled_for_extensions,
  updated_at = now();

UPDATE public.attendance_clients
SET enabled_for_extensions = false, updated_at = now()
WHERE upper(trim(name)) IN ('AEROPUERTO', 'BASE MINERQUIM', 'ATREX');

ALTER TABLE public.service_extensions
  ADD COLUMN IF NOT EXISTS client_id uuid NULL REFERENCES public.attendance_clients(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shift_id uuid NULL REFERENCES public.shifts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS shift_name text NULL,
  ADD COLUMN IF NOT EXISTS notes text NULL;

CREATE TABLE IF NOT EXISTS public.early_exit_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode text NOT NULL CHECK (mode IN ('collective', 'individual')),
  client_id uuid NULL REFERENCES public.attendance_clients(id) ON DELETE SET NULL,
  client_name text NULL,
  shift_id uuid NULL REFERENCES public.shifts(id) ON DELETE SET NULL,
  shift_name text NULL,
  personnel_id uuid NULL REFERENCES public.personnel(id) ON DELETE CASCADE,
  authorization_date date NOT NULL,
  authorized_minutes integer NOT NULL CHECK (authorized_minutes > 0 AND authorized_minutes <= 720),
  reason text NULL,
  observations text NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rectified', 'annulled')),
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  annulled_by uuid NULL,
  annulled_reason text NULL,
  annulled_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_early_exit_auth_date ON public.early_exit_authorizations(authorization_date);

ALTER TABLE public.early_exit_authorizations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.early_exit_authorizations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.early_exit_authorizations TO service_role;
GRANT SELECT ON public.early_exit_authorizations TO authenticated;

DROP POLICY IF EXISTS early_exit_auth_select ON public.early_exit_authorizations;
CREATE POLICY early_exit_auth_select
  ON public.early_exit_authorizations FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR')
    OR personnel_id = public.current_personnel_id()
  );
