-- =============================================================================
-- Proyecciones del módulo Dashboard (Fase 1A, migración de consultas bajo RLS).
-- Idempotente (CREATE OR REPLACE + REVOKE/GRANT). Todas: SECURITY DEFINER, search_path fijo, gate public.current_app_role().
-- Ninguna expone columnas de CONFIDENTIAL_PERSONNEL_COLUMNS (solo banderas booleanas / agregados / nombre+día+mes).
-- =============================================================================

-- 1) Agregados de ausencias aprobadas (sin personas, sin motivos). Permite KPIs/gráficos a roles operacionales sin
--    ver el tipo médico individual. kind: 'sick' | 'vacation' | 'non_personal_total' (todo salvo type='personal').
CREATE OR REPLACE FUNCTION public.get_dashboard_leave_stats(p_start date, p_end date)
RETURNS TABLE (kind text, leave_count integer, day_count integer)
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
    RAISE EXCEPTION 'No autorizado para consultar agregados de ausencias.' USING ERRCODE = '42501';
  END IF;
  IF p_start IS NULL OR p_end IS NULL THEN
    RAISE EXCEPTION 'Rango de fechas requerido.' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH base AS (
    SELECT l.type,
           GREATEST(0, (LEAST(l.end_date, p_end) - GREATEST(l.start_date, p_start)) + 1)::int AS days
      FROM public.leaves l
     WHERE l.status = 'approved'
       AND l.start_date <= p_end
       AND l.end_date >= p_start
  )
  SELECT 'sick'::text, COUNT(*)::int, COALESCE(SUM(days), 0)::int FROM base WHERE type = 'sick'
  UNION ALL
  SELECT 'vacation'::text, COUNT(*)::int, COALESCE(SUM(days), 0)::int FROM base WHERE type = 'vacation'
  UNION ALL
  SELECT 'non_personal_total'::text, COUNT(*)::int, COALESCE(SUM(days), 0)::int FROM base WHERE type <> 'personal';
END;
$$;

REVOKE ALL ON FUNCTION public.get_dashboard_leave_stats(date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_dashboard_leave_stats(date, date) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_leave_stats(date, date) TO authenticated, service_role;

-- 2) Cumpleaños: SOLO nombre + día/mes (sin año ni fecha completa).
CREATE OR REPLACE FUNCTION public.get_dashboard_birthdays(p_month integer)
RETURNS TABLE (personnel_id uuid, first_name text, last_name_father text, birth_month integer, birth_day integer)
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
    RAISE EXCEPTION 'No autorizado para consultar cumpleaños.' USING ERRCODE = '42501';
  END IF;
  IF p_month IS NULL OR p_month < 1 OR p_month > 12 THEN
    RAISE EXCEPTION 'Mes inválido.' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT p.id, p.first_name, p.last_name_father,
         EXTRACT(MONTH FROM p.birth_date)::int,
         EXTRACT(DAY FROM p.birth_date)::int
    FROM public.personnel p
   WHERE COALESCE(p.is_active, false) = true
     AND p.birth_date IS NOT NULL
     AND EXTRACT(MONTH FROM p.birth_date)::int = p_month
   ORDER BY EXTRACT(DAY FROM p.birth_date), p.first_name;
END;
$$;

REVOKE ALL ON FUNCTION public.get_dashboard_birthdays(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_dashboard_birthdays(integer) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_birthdays(integer) TO authenticated, service_role;

-- 3) Cumplimiento por trabajador activo de una empresa: bandera "ficha incompleta" (sin exponer los valores de
--    AFP/salud/banco/contacto emergencia/estado civil) y nombres de documentos obligatorios faltantes (calculado sobre
--    TODOS los documentos, incluidos los confidenciales que RLS oculta a roles no ADMIN/HR; sin URLs de archivo).
CREATE OR REPLACE FUNCTION public.get_dashboard_compliance(p_company_id uuid)
RETURNS TABLE (personnel_id uuid, profile_incomplete boolean, missing_doc_names text[])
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
    RAISE EXCEPTION 'No autorizado para consultar cumplimiento de personal.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT p.id,
         (COALESCE(p.afp, '') = '' OR COALESCE(p.health_system, '') = '' OR COALESCE(p.bank_account_number, '') = ''
          OR COALESCE(p.emergency_contact_phone, '') = '' OR COALESCE(p.gender, '') = ''
          OR COALESCE(p.marital_status, '') = '' OR COALESCE(p.phone, '') = '') AS profile_incomplete,
         COALESCE((
           SELECT array_agg(dd.name ORDER BY dd.name)
             FROM public.document_definitions dd
            WHERE COALESCE(dd.is_active, false) = true
              AND COALESCE(dd.is_mandatory, false) = true
              AND (
                dd.applicable_positions IS NULL
                OR cardinality(dd.applicable_positions) = 0
                OR (p.main_position IS NOT NULL AND p.main_position = ANY (dd.applicable_positions))
                OR EXISTS (
                  SELECT 1 FROM unnest(COALESCE(p.secondary_positions, ARRAY[]::text[])) sp
                   WHERE sp = ANY (ARRAY(SELECT x::text FROM unnest(dd.applicable_positions) x))
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM public.documents d
                 WHERE d.personnel_id = p.id
                   AND d.definition_id = dd.id
                   AND COALESCE(d.file_url, '') <> ''
              )
         ), ARRAY[]::text[]) AS missing_doc_names
    FROM public.personnel p
   WHERE p.company_id = p_company_id
     AND COALESCE(p.is_active, false) = true
     AND (p.onboarding_status IS NULL OR p.onboarding_status = 'approved')
   ORDER BY p.first_name;
END;
$$;

REVOKE ALL ON FUNCTION public.get_dashboard_compliance(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_dashboard_compliance(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_dashboard_compliance(uuid) TO authenticated, service_role;
