-- =============================================================================
-- Proyecciones operacionales del módulo REPORTES (Fase 1A) — idempotente.
-- Solo columnas operacionales; nunca columnas de CONFIDENTIAL_PERSONNEL_COLUMNS.
-- Todas: SECURITY DEFINER, SET search_path, gate public.current_app_role(), REVOKE PUBLIC/anon, GRANT authenticated.
-- plpgsql (cuerpo resuelto en ejecución) para tolerar esquemas con columnas opcionales.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Bonos (bonus_records activos) con nombre/código del tipo de bono.
--    Roles: ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT (viewReports).
--    Motivo: RLS de bonus_records solo permite ADMIN/HR/SUPERVISOR; AIRPORT_ASSISTANT con viewReports quedaba vacío.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_report_bonus_records(
  p_from date,
  p_to date
)
RETURNS TABLE (
  id uuid,
  personnel_id uuid,
  date date,
  amount numeric,
  ot_number text,
  observations text,
  paid_month text,
  status text,
  created_by uuid,
  created_at timestamptz,
  bonus_type_name text,
  bonus_type_code text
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
    RAISE EXCEPTION 'No autorizado para consultar bonos del reporte.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    b.id,
    b.personnel_id,
    b.date,
    b.amount,
    b.ot_number::text,
    b.observations::text,
    b.paid_month::text,
    b.status::text,
    b.created_by,
    b.created_at,
    bt.name::text,
    bt.code::text
  FROM public.bonus_records b
  LEFT JOIN public.bonus_types bt ON bt.id = b.bonus_type_id
  WHERE b.status = 'active'
    AND (p_from IS NULL OR b.date >= p_from)
    AND (p_to IS NULL OR b.date <= p_to)
  ORDER BY b.date ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_report_bonus_records(date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_report_bonus_records(date, date) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_report_bonus_records(date, date) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. Bonos especiales históricos (special_bonuses). Mismos roles y motivo que (1).
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_report_special_bonuses(
  p_from date,
  p_to date
)
RETURNS TABLE (
  id uuid,
  personnel_id uuid,
  date date,
  reason text,
  amount numeric,
  paid_month text,
  created_by uuid,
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
  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT') THEN
    RAISE EXCEPTION 'No autorizado para consultar bonos especiales del reporte.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    s.id,
    s.personnel_id,
    s.date,
    s.reason::text,
    s.amount,
    s.paid_month::text,
    s.created_by,
    s.created_at
  FROM public.special_bonuses s
  WHERE (p_from IS NULL OR s.date >= p_from)
    AND (p_to IS NULL OR s.date <= p_to)
  ORDER BY s.date ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_report_special_bonuses(date, date) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_report_special_bonuses(date, date) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_report_special_bonuses(date, date) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Ausencias APROBADAS para exportaciones GeoVictoria (con filtro por tipo REAL en servidor).
--    Roles: ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT.
--    - export_type: tipo real para ADMIN/HR; para el resto sick/maternity => 'reserved_absence'.
--    - comment: motivo (leaves.reason) SOLO para ADMIN/HR; NULL para los demás (confidencialidad médica).
--    - p_types filtra por el tipo real (p. ej. {vacation,sick}) sin revelarlo en la salida.
--    - p_only_new => solo las no descargadas (geov_permisos_downloaded_at IS NULL).
--    Se solapa con [p_start, p_end] (end_date >= p_start y start_date <= p_end); NULL = sin límite.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_report_leaves_export(
  p_start date DEFAULT NULL,
  p_end date DEFAULT NULL,
  p_types text[] DEFAULT NULL,
  p_only_new boolean DEFAULT false
)
RETURNS TABLE (
  id uuid,
  personnel_id uuid,
  export_type text,
  start_date date,
  end_date date,
  comment text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
  v_full boolean;
BEGIN
  v_role := public.current_app_role();
  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT') THEN
    RAISE EXCEPTION 'No autorizado para consultar ausencias de exportación.' USING ERRCODE = '42501';
  END IF;
  v_full := v_role IN ('ADMIN', 'HR');

  IF p_only_new THEN
    RETURN QUERY
    SELECT
      l.id,
      l.personnel_id,
      (CASE WHEN v_full THEN l.type
            WHEN l.type IN ('sick', 'maternity') THEN 'reserved_absence'
            ELSE l.type END)::text,
      l.start_date,
      l.end_date,
      (CASE WHEN v_full THEN l.reason ELSE NULL END)::text
    FROM public.leaves l
    WHERE l.status = 'approved'
      AND l.geov_permisos_downloaded_at IS NULL
      AND (p_types IS NULL OR l.type = ANY (p_types))
      AND (p_start IS NULL OR l.end_date >= p_start)
      AND (p_end IS NULL OR l.start_date <= p_end)
    ORDER BY l.start_date ASC, l.id ASC;
  ELSE
    RETURN QUERY
    SELECT
      l.id,
      l.personnel_id,
      (CASE WHEN v_full THEN l.type
            WHEN l.type IN ('sick', 'maternity') THEN 'reserved_absence'
            ELSE l.type END)::text,
      l.start_date,
      l.end_date,
      (CASE WHEN v_full THEN l.reason ELSE NULL END)::text
    FROM public.leaves l
    WHERE l.status = 'approved'
      AND (p_types IS NULL OR l.type = ANY (p_types))
      AND (p_start IS NULL OR l.end_date >= p_start)
      AND (p_end IS NULL OR l.start_date <= p_end)
    ORDER BY l.start_date ASC, l.id ASC;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.get_report_leaves_export(date, date, text[], boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_report_leaves_export(date, date, text[], boolean) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_report_leaves_export(date, date, text[], boolean) TO authenticated, service_role;
