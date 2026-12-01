-- Migration: Operational Paid Leave (-12) & GeoVictoria Export Control / History
-- Additive and idempotent. Does NOT reclassify historical cancelled assignments.

ALTER TABLE public.shift_assignments
  ADD COLUMN IF NOT EXISTS operational_leave_paid boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS operational_leave_reason text NULL,
  ADD COLUMN IF NOT EXISTS operational_leave_by uuid NULL,
  ADD COLUMN IF NOT EXISTS operational_leave_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS geov_roster_downloaded_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS geov_roster_exported_hash text NULL,
  ADD COLUMN IF NOT EXISTS geov_permisos_downloaded_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS idx_shift_assignments_operational_leave
  ON public.shift_assignments (date)
  WHERE operational_leave_paid = true;

CREATE TABLE IF NOT EXISTS public.geovictoria_export_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  export_type text NOT NULL CHECK (export_type IN ('roster', 'permisos')),
  exported_by uuid NULL,
  exported_by_email text NULL,
  start_date date NOT NULL,
  end_date date NOT NULL,
  only_changes boolean NOT NULL DEFAULT false,
  record_count integer NOT NULL DEFAULT 0,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_geovictoria_export_logs_created_at
  ON public.geovictoria_export_logs (export_type, created_at DESC);

ALTER TABLE public.geovictoria_export_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS geovictoria_export_logs_admin_hr_select ON public.geovictoria_export_logs;
CREATE POLICY geovictoria_export_logs_admin_hr_select
  ON public.geovictoria_export_logs
  FOR SELECT
  TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

DROP POLICY IF EXISTS geovictoria_export_logs_admin_hr_insert ON public.geovictoria_export_logs;
CREATE POLICY geovictoria_export_logs_admin_hr_insert
  ON public.geovictoria_export_logs
  FOR INSERT
  TO authenticated
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

REVOKE ALL ON public.geovictoria_export_logs FROM PUBLIC, anon;
GRANT SELECT, INSERT ON public.geovictoria_export_logs TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- Transactional RPCs for Operational Paid Leave (-12)
-- Guarantees atomic consistency between shift_assignments, roster_audit_logs
-- and transport_requests cancellation on any failure.
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.grant_operational_paid_leave_tx(
  p_assignment_id uuid,
  p_admin_user_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.shift_assignments%ROWTYPE;
  v_reason text;
  v_managed_transport_count integer := 0;
BEGIN
  v_reason := btrim(coalesce(p_reason, ''));
  IF v_reason = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Debe ingresar el motivo del permiso operacional pagado.');
  END IF;

  SELECT * INTO v_row
  FROM public.shift_assignments
  WHERE id = p_assignment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Asignación no encontrada.');
  END IF;

  IF coalesce(v_row.is_extra, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'El permiso operacional pagado aplica solo sobre turnos ordinarios programados.');
  END IF;

  IF v_row.status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'El turno está cancelado. Reactívalo antes de otorgar permiso operacional pagado.');
  END IF;

  IF coalesce(v_row.operational_leave_paid, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Este turno ya tiene un permiso operacional pagado activo.');
  END IF;

  UPDATE public.shift_assignments
  SET
    operational_leave_paid = true,
    operational_leave_reason = v_reason,
    operational_leave_by = p_admin_user_id,
    operational_leave_at = now(),
    geov_permisos_downloaded_at = NULL,
    geov_roster_downloaded_at = NULL
  WHERE id = p_assignment_id;

  INSERT INTO public.roster_audit_logs (
    assignment_id,
    personnel_id,
    date,
    previous_shift_id,
    new_shift_id,
    was_published,
    reason
  ) VALUES (
    v_row.id,
    v_row.personnel_id,
    v_row.date,
    v_row.shift_id,
    v_row.shift_id,
    coalesce(v_row.is_published, false),
    'Permiso operacional pagado (-12) [ADMIN]: ' || v_reason
  );

  DELETE FROM public.transport_requests
  WHERE assignment_id = p_assignment_id
    AND status = 'ABIERTO';

  SELECT count(*)::integer INTO v_managed_transport_count
  FROM public.transport_requests
  WHERE assignment_id = p_assignment_id;

  RETURN jsonb_build_object(
    'ok', true,
    'managed_transport_count', v_managed_transport_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.grant_operational_paid_leave_tx(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.grant_operational_paid_leave_tx(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.revoke_operational_paid_leave_tx(
  p_assignment_id uuid,
  p_admin_user_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.shift_assignments%ROWTYPE;
  v_was_exported boolean := false;
  v_suffix text := '';
BEGIN
  SELECT * INTO v_row
  FROM public.shift_assignments
  WHERE id = p_assignment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Asignación no encontrada.');
  END IF;

  IF NOT coalesce(v_row.operational_leave_paid, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'La asignación no tiene permiso operacional pagado activo.');
  END IF;

  v_was_exported := v_row.geov_permisos_downloaded_at IS NOT NULL;

  UPDATE public.shift_assignments
  SET
    operational_leave_paid = false,
    operational_leave_reason = NULL,
    operational_leave_by = NULL,
    operational_leave_at = NULL,
    geov_permisos_downloaded_at = NULL,
    geov_roster_downloaded_at = NULL
  WHERE id = p_assignment_id;

  IF btrim(coalesce(p_reason, '')) <> '' THEN
    v_suffix := ': ' || btrim(p_reason);
  END IF;

  INSERT INTO public.roster_audit_logs (
    assignment_id,
    personnel_id,
    date,
    previous_shift_id,
    new_shift_id,
    was_published,
    reason
  ) VALUES (
    v_row.id,
    v_row.personnel_id,
    v_row.date,
    v_row.shift_id,
    v_row.shift_id,
    coalesce(v_row.is_published, false),
    'Reversión permiso operacional pagado (-12) [ADMIN]' || v_suffix
  );

  RETURN jsonb_build_object(
    'ok', true,
    'was_previously_exported', v_was_exported
  );
END;
$$;

REVOKE ALL ON FUNCTION public.revoke_operational_paid_leave_tx(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_operational_paid_leave_tx(uuid, uuid, text) TO service_role;
