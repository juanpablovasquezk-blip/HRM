-- =============================================================================
-- Proyecciones operacionales: App Supervisor / Transporte / Mi Turno (Fase 1A, módulo "supervisor")
-- Idempotente (CREATE OR REPLACE + REVOKE/GRANT). Todas: SECURITY DEFINER, search_path fijo,
-- gate por public.current_app_role() (fail-closed => 42501), sin acceso para anon/PUBLIC.
-- NUNCA exponen columnas de CONFIDENTIAL_PERSONNEL_COLUMNS salvo la dirección de recogida
-- (dato operacional imprescindible para transporte; ya se copia a transport_requests.pickup_address).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1) Persona de la sesión (App Supervisor): ficha operacional PROPIA del usuario autenticado.
--    La identidad la resuelve current_personnel_id() (user_id, o email verificado), no un parámetro del cliente.
--    Roles: ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT, SAFETY_OFFICER. USER => 42501.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_supervisor_session_person()
RETURNS TABLE (
  id uuid,
  first_name text,
  last_name_father text,
  last_name_mother text,
  email text,
  phone text,
  company_id uuid,
  main_position uuid,
  is_active boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
  v_pid uuid;
BEGIN
  v_role := public.current_app_role();
  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER') THEN
    RAISE EXCEPTION 'No autorizado para consultar la sesión de supervisor.' USING ERRCODE = '42501';
  END IF;

  v_pid := public.current_personnel_id();
  IF v_pid IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT p.id, p.first_name, p.last_name_father, p.last_name_mother, p.email, p.phone,
         p.company_id, p.main_position, p.is_active
    FROM public.personnel p
   WHERE p.id = v_pid;
END;
$$;

REVOKE ALL ON FUNCTION public.get_supervisor_session_person() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_supervisor_session_person() FROM anon;
GRANT EXECUTE ON FUNCTION public.get_supervisor_session_person() TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2) Direcciones de recogida para transporte: SOLO texto de dirección, SOLO para trabajadores con al menos una
--    asignación vigente (no cancelada) y máximo 200 ids por llamada. Sin RUT, sin fecha de nacimiento, sin banca.
--    Roles: ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT (los que gestionan transporte). Otros => 42501.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_transport_pickup_addresses(
  p_personnel_ids uuid[]
)
RETURNS TABLE (
  personnel_id uuid,
  pickup_address text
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
  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT') THEN
    RAISE EXCEPTION 'No autorizado para consultar direcciones de recogida.' USING ERRCODE = '42501';
  END IF;

  IF p_personnel_ids IS NULL OR COALESCE(array_length(p_personnel_ids, 1), 0) = 0 THEN
    RETURN;
  END IF;
  IF array_length(p_personnel_ids, 1) > 200 THEN
    RAISE EXCEPTION 'Demasiados trabajadores solicitados (máximo 200).' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT
    p.id,
    CASE
      WHEN p.address IS NULL THEN NULL
      WHEN jsonb_typeof(to_jsonb(p.address)) = 'string' THEN NULLIF(btrim(to_jsonb(p.address) #>> '{}'), '')
      WHEN jsonb_typeof(to_jsonb(p.address)) = 'object' THEN
        COALESCE(
          NULLIF(concat_ws(', ',
            NULLIF(btrim(to_jsonb(p.address) ->> 'street'), ''),
            NULLIF(btrim(to_jsonb(p.address) ->> 'city'), ''),
            NULLIF(btrim(COALESCE(to_jsonb(p.address) ->> 'commune', to_jsonb(p.address) ->> 'comuna')), ''),
            NULLIF(btrim(to_jsonb(p.address) ->> 'region'), '')
          ), ''),
          NULLIF(btrim(to_jsonb(p.address) ->> 'full_address'), '')
        )
      ELSE NULL
    END AS pickup_address
  FROM public.personnel p
  WHERE p.id = ANY (p_personnel_ids)
    AND EXISTS (
      SELECT 1 FROM public.shift_assignments sa
       WHERE sa.personnel_id = p.id AND sa.status <> 'cancelled'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_transport_pickup_addresses(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_transport_pickup_addresses(uuid[]) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_transport_pickup_addresses(uuid[]) TO authenticated, service_role;
