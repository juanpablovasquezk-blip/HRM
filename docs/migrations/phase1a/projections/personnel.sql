-- =============================================================================
-- Proyecciones operacionales del módulo Personal (Fase 1A) — idempotente.
--   public.get_operational_dismissal_records(uuid[])
--     Estado operacional de las credenciales (TICA/PCP) del proceso de baja, para ADMIN, HR, SUPERVISOR,
--     AIRPORT_ASSISTANT y SAFETY_OFFICER (este último no tiene política SELECT sobre dismissal_records).
--     Columnas: id, personnel_id, credential_type, refused_to_return, receipt_file_url, status, created_at.
--     NO expone motivos de baja ni datos personales (esos viven en personnel/inactive_reason).
-- Gate: public.current_app_role(). REVOKE PUBLIC/anon, GRANT authenticated.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_operational_dismissal_records(
  p_personnel_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  personnel_id uuid,
  credential_type text,
  refused_to_return boolean,
  receipt_file_url text,
  status text,
  created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
BEGIN
  v_role := public.current_app_role();
  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER') THEN
    RAISE EXCEPTION 'No autorizado para consultar el estado operacional de bajas.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT d.id, d.personnel_id, d.credential_type, d.refused_to_return, d.receipt_file_url, d.status, d.created_at
    FROM public.dismissal_records d
   WHERE p_personnel_ids IS NULL OR d.personnel_id = ANY (p_personnel_ids)
   ORDER BY d.created_at ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_operational_dismissal_records(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_operational_dismissal_records(uuid[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_operational_dismissal_records(uuid[]) TO authenticated, service_role;
