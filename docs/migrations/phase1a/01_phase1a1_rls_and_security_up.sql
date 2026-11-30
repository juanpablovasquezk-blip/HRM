-- =============================================================================
-- HRM — FASE 1A.1 (PROPUESTA LOCAL V3): SEGURIDAD, PRIVILEGIOS, RLS, AUDITORÍA Y EPP TX
-- =============================================================================
-- ESTADO: PREPARADO EN FASE 1A.0 — NO EJECUTAR EN PRODUCCIÓN SIN AUTORIZACIÓN EXPRESA DE FASE 1A.1.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 0. GUARDIA PRE-VUELO: Abortar si existe migración histórica peligrosa o faltan tablas base
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger tg
    JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'leaves'
      AND tg.tgname = 'on_leave_approved_delete_shifts'
      AND NOT tg.tgisinternal
  ) THEN
    RAISE EXCEPTION 'ABORT_PHASE1A1: Se detectó el trigger peligroso on_leave_approved_delete_shifts en public.leaves.';
  END IF;

  IF to_regclass('public.users') IS NULL
     OR to_regclass('public.personnel') IS NULL
     OR to_regclass('public.leaves') IS NULL THEN
    RAISE EXCEPTION 'ABORT_PHASE1A1: Faltan tablas esenciales (users, personnel o leaves) en el esquema public.';
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 0.1 BITÁCORA INMUTABLE DE AUDITORÍA DE ACCESOS Y MOVIMIENTOS EPP (Secciones 1.1 y 3)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category text NOT NULL CHECK (category IN ('WORKER_ACCESS', 'EPP_MOVEMENT', 'USER_SECURITY')),
  action text NOT NULL,
  actor_user_id uuid NULL,
  actor_role text NOT NULL,
  target_user_id uuid NULL,
  target_personnel_id uuid NULL,
  idempotency_key text NULL UNIQUE,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_cat_created
  ON public.security_audit_logs (category, created_at DESC);

ALTER TABLE public.security_audit_logs ENABLE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------------
-- 0.2 ESTADO DE SEGURIDAD DE CUENTA (contraseña temporal, cambio obligatorio, 24 h)
--     - NO almacena contraseñas ni tokens (solo banderas y fechas).
--     - Transición controlada: la tabla nace VACÍA; las cuentas existentes no tienen fila
--       y por lo tanto NO se bloquean. Solo se crea fila cuando ADMIN/HR emiten una clave temporal.
--     - current_app_role() y current_personnel_id() devuelven NULL mientras exista fila con
--       must_change_password = true, de modo que RLS niega TODO acceso a datos (también por API
--       directa con el JWT) hasta completar el cambio. Una clave temporal vencida (> 24 h)
--       queda bloqueada hasta nuevo restablecimiento (validado en servidor de BD con now()).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.account_security_state (
  user_id uuid PRIMARY KEY,
  must_change_password boolean NOT NULL DEFAULT false,
  temp_password_issued_at timestamptz NULL,
  temp_password_expires_at timestamptz NULL,
  issued_by uuid NULL,
  issued_by_role text NULL,
  password_changed_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_temp_password_max_24h CHECK (
    temp_password_expires_at IS NULL
    OR temp_password_issued_at IS NULL
    OR temp_password_expires_at <= temp_password_issued_at + interval '24 hours'
  )
);

ALTER TABLE public.account_security_state ENABLE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------------
-- 1. CAPA DE PRIVILEGIOS GRANT Y DEFAULT PRIVILEGES (Sin ignorar errores de permisos)
-- -----------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM anon;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ROUTINES FROM anon;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'postgres') THEN
    IF pg_has_role(current_user, 'postgres', 'USAGE') THEN
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon';
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon';
      EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON ROUTINES FROM anon';
    ELSE
      RAISE EXCEPTION 'INSUFFICIENT_PRIVILEGE_POSTGRES: El rol ejecutor (%) no posee privilegios para ajustar ALTER DEFAULT PRIVILEGES de postgres.', current_user
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'supabase_admin')
     AND pg_has_role(current_user, 'supabase_admin', 'USAGE') THEN
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON TABLES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon';
    EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public REVOKE ALL ON ROUTINES FROM anon';
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- 2. FUNCIONES SECURITY DEFINER AUTORITATIVAS Y PROTECCIÓN ANTI-ESCALAMIENTO
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_role text;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  -- Cambio de contraseña obligatorio pendiente: sin rol efectivo (fail-closed)
  IF EXISTS (
    SELECT 1 FROM public.account_security_state s
     WHERE s.user_id = v_uid AND s.must_change_password = true
  ) THEN
    RETURN NULL;
  END IF;

  SELECT UPPER(TRIM(u.role))
    INTO v_role
    FROM public.users u
   WHERE u.id = v_uid;

  IF v_role = 'ASSISTANT' THEN
    RETURN 'AIRPORT_ASSISTANT';
  END IF;

  RETURN v_role;
END;
$$;

REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_app_role() FROM anon;
GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.users (id, email, full_name, role)
  VALUES (
    NEW.id,
    COALESCE(NEW.email, ''),
    COALESCE(NEW.raw_user_meta_data ->> 'full_name', ''),
    'USER'
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM anon;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM authenticated;

CREATE OR REPLACE FUNCTION public.enforce_users_role_security()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- IMPORTANTE: en una función SECURITY DEFINER, current_user es el PROPIETARIO de la función (postgres),
  -- no el llamante. El rol efectivo del llamante se obtiene de current_setting('role') (valor fijado por
  -- SET ROLE / PostgREST, que SECURITY DEFINER no modifica); si es 'none' se usa session_user.
  v_effective_role text := NULLIF(NULLIF(current_setting('role', true), ''), 'none');
  v_db_user text := COALESCE(v_effective_role, session_user);
  v_uid uuid := auth.uid();
  v_caller_app_role text;
  v_norm_role text;
BEGIN
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    v_norm_role := UPPER(TRIM(COALESCE(NEW.role, 'USER')));
    IF v_norm_role = 'ASSISTANT' THEN
      v_norm_role := 'AIRPORT_ASSISTANT';
    END IF;

    IF v_norm_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'USER') THEN
      RAISE EXCEPTION 'INVALID_USER_ROLE: Rol no válido (%).', NEW.role USING ERRCODE = '22023';
    END IF;
    NEW.role := v_norm_role;
  END IF;

  -- Solo roles de base de datos confiables (no claims JWT, que pueden falsificarse con set_config)
  IF v_db_user IN ('postgres', 'supabase_admin', 'service_role') THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF v_db_user = 'supabase_auth_admin' AND TG_OP = 'INSERT' AND NEW.role = 'USER' THEN
    RETURN NEW;
  END IF;

  v_caller_app_role := public.current_app_role();
  IF v_caller_app_role IS DISTINCT FROM 'ADMIN' THEN
    RAISE EXCEPTION 'USERS_ADMIN_ONLY: Solo ADMIN está autorizado para crear, modificar o eliminar usuarios y roles.' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'DELETE' AND OLD.id = v_uid THEN
    RAISE EXCEPTION 'SELF_DELETE_FORBIDDEN: No puede eliminar su propia cuenta administrativa.' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.id = v_uid AND NEW.role <> OLD.role THEN
    RAISE EXCEPTION 'SELF_ROLE_CHANGE_FORBIDDEN: No puede modificar su propio rol.' USING ERRCODE = '42501';
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_users_role_security() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enforce_users_role_security() FROM anon;
REVOKE ALL ON FUNCTION public.enforce_users_role_security() FROM authenticated;

DROP TRIGGER IF EXISTS trg_enforce_users_role_security ON public.users;
CREATE TRIGGER trg_enforce_users_role_security
  BEFORE INSERT OR UPDATE OR DELETE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_users_role_security();

CREATE OR REPLACE FUNCTION public.current_personnel_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid;
  v_linked_count integer := 0;
  v_linked_id uuid := NULL;
  v_linked_active boolean := false;
  v_verified_email text := NULL;
  v_email_confirmed boolean := false;
  v_unlinked_active_count integer := 0;
  v_unlinked_id uuid := NULL;
BEGIN
  v_uid := auth.uid();
  IF v_uid IS NULL THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.account_security_state s
     WHERE s.user_id = v_uid AND s.must_change_password = true
  ) THEN
    RETURN NULL;
  END IF;

  SELECT
    COUNT(*)::int,
    CASE WHEN COUNT(*) = 1 THEN (ARRAY_AGG(p.id))[1] ELSE NULL END,
    CASE
      WHEN COUNT(*) = 1 THEN BOOL_AND(COALESCE(p.is_active, false) = true AND p.termination_date IS NULL)
      ELSE false
    END
  INTO v_linked_count, v_linked_id, v_linked_active
  FROM public.personnel p
  WHERE p.user_id = v_uid;

  IF v_linked_count > 1 THEN
    RETURN NULL;
  END IF;

  IF v_linked_count = 1 THEN
    IF v_linked_active THEN
      RETURN v_linked_id;
    ELSE
      RETURN NULL;
    END IF;
  END IF;

  SELECT
    LOWER(TRIM(au.email)),
    (au.email_confirmed_at IS NOT NULL)
  INTO v_verified_email, v_email_confirmed
  FROM auth.users au
  WHERE au.id = v_uid
    AND (au.banned_until IS NULL OR au.banned_until <= now());

  IF NOT COALESCE(v_email_confirmed, false)
     OR v_verified_email IS NULL
     OR v_verified_email = '' THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.personnel p_other
    WHERE LOWER(TRIM(COALESCE(p_other.email, ''))) = v_verified_email
      AND p_other.user_id IS NOT NULL
      AND p_other.user_id <> v_uid
  ) THEN
    RETURN NULL;
  END IF;

  SELECT
    COUNT(*)::int,
    CASE WHEN COUNT(*) = 1 THEN (ARRAY_AGG(p.id))[1] ELSE NULL END
  INTO v_unlinked_active_count, v_unlinked_id
  FROM public.personnel p
  WHERE p.user_id IS NULL
    AND COALESCE(p.is_active, false) = true
    AND p.termination_date IS NULL
    AND LOWER(TRIM(COALESCE(p.email, ''))) = v_verified_email;

  IF v_unlinked_active_count = 1 THEN
    RETURN v_unlinked_id;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.current_personnel_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.current_personnel_id() FROM anon;
GRANT EXECUTE ON FUNCTION public.current_personnel_id() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_operational_personnel(
  p_only_active boolean DEFAULT true
)
RETURNS TABLE (
  id uuid,
  company_id uuid,
  first_name text,
  last_name_father text,
  last_name_mother text,
  rut text,
  email text,
  phone text,
  main_position uuid,
  secondary_positions text[],
  driver_licenses text[],
  prefers_night boolean,
  avoids_night boolean,
  is_active boolean,
  fixed_shift_id uuid,
  rotation_pattern text,
  termination_date date,
  requires_transport boolean,
  requires_shifts boolean,
  ns22_anchor_date date,
  onboarding_status text,
  dismissal_status text,
  clothing_tshirt_size text,
  clothing_polar_size text,
  clothing_pants_size_letter text,
  clothing_pants_size_number text,
  clothing_shoe_size text,
  clothing_parka_size text,
  clothing_overall_size text,
  custom_clothing_sizes jsonb,
  epp_contract_category text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_role text;
  v_include_epp_sizes boolean;
BEGIN
  v_role := public.current_app_role();
  IF v_role IS NULL OR v_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER') THEN
    RAISE EXCEPTION 'No autorizado para consultar directorio operacional de personal.' USING ERRCODE = '42501';
  END IF;

  v_include_epp_sizes := v_role IN ('ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER');

  RETURN QUERY
  SELECT
    p.id,
    p.company_id,
    p.first_name,
    p.last_name_father,
    p.last_name_mother,
    p.rut,
    p.email,
    p.phone,
    p.main_position,
    p.secondary_positions,
    p.driver_licenses,
    p.prefers_night,
    p.avoids_night,
    p.is_active,
    p.fixed_shift_id,
    p.rotation_pattern,
    p.termination_date,
    p.requires_transport,
    p.requires_shifts,
    p.ns22_anchor_date,
    p.onboarding_status,
    p.dismissal_status,
    CASE WHEN v_include_epp_sizes THEN p.clothing_tshirt_size ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.clothing_polar_size ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.clothing_pants_size_letter ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.clothing_pants_size_number ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.clothing_shoe_size ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.clothing_parka_size ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.clothing_overall_size ELSE NULL END,
    CASE WHEN v_include_epp_sizes THEN p.custom_clothing_sizes ELSE NULL END,
    CASE
      WHEN v_include_epp_sizes THEN COALESCE(p.contract_type, 'PLAZO_FIJO')
      ELSE NULL
    END AS epp_contract_category
  FROM public.personnel p
  WHERE (NOT COALESCE(p_only_active, true) OR COALESCE(p.is_active, false) = true)
  ORDER BY p.last_name_father ASC, p.first_name ASC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_operational_personnel(boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_operational_personnel(boolean) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_operational_personnel(boolean) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_confidential_hr_or_medical_document(
  p_doc_type text,
  p_definition_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_def_name text := '';
  v_combined text;
BEGIN
  IF p_definition_id IS NOT NULL THEN
    SELECT COALESCE(dd.name, '')
      INTO v_def_name
      FROM public.document_definitions dd
     WHERE dd.id = p_definition_id;
  END IF;

  v_combined := translate(
    LOWER(COALESCE(p_doc_type, '') || ' ' || COALESCE(v_def_name, '')),
    'áéíóúüñ',
    'aeiouun'
  );

  IF v_combined ~ '(licencia\s*medica|certificado\s*medico|medico|salud|isapre|fonasa|afp|maternidad|prenatal|postnatal|contrato|anexo|finiquito|liquidacion|sueldo|amonestacion)' THEN
    RETURN true;
  END IF;

  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.is_confidential_hr_or_medical_document(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_confidential_hr_or_medical_document(text, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.is_confidential_hr_or_medical_document(text, uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_operational_leaves_projection(
  p_start_date date DEFAULT NULL,
  p_end_date date DEFAULT NULL,
  p_status text DEFAULT NULL
)
RETURNS TABLE (
  id uuid,
  personnel_id uuid,
  operational_type text,
  display_label text,
  start_date date,
  end_date date,
  status text,
  approved_by uuid,
  approved_at timestamptz,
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
    RAISE EXCEPTION 'No autorizado para consultar proyección operacional de ausencias.' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    l.id,
    l.personnel_id,
    CASE
      WHEN v_role IN ('ADMIN', 'HR') THEN l.type
      WHEN l.type IN ('sick', 'maternity') THEN 'reserved_absence'::text
      WHEN l.type = 'other' AND l.reason = 'Solicitud mensual de días libres' THEN 'free_request'::text
      ELSE l.type
    END AS operational_type,
    CASE
      WHEN l.type = 'vacation' THEN 'Vacaciones'::text
      WHEN l.type IN ('sick', 'maternity') AND v_role IN ('ADMIN', 'HR') THEN
        CASE WHEN l.type = 'sick' THEN 'Licencia Médica'::text ELSE 'Maternidad'::text END
      WHEN l.type IN ('sick', 'maternity') THEN 'Ausencia Justificada'::text
      WHEN l.type = 'personal' THEN 'Administrativo'::text
      WHEN l.type = 'other' AND l.reason = 'Solicitud mensual de días libres' THEN 'Solicitud de Libre'::text
      ELSE 'Ausencia Operacional'::text
    END AS display_label,
    l.start_date,
    l.end_date,
    l.status,
    l.approved_by,
    l.approved_at,
    l.created_at
  FROM public.leaves l
  WHERE (p_start_date IS NULL OR l.end_date >= p_start_date)
    AND (p_end_date IS NULL OR l.start_date <= p_end_date)
    AND (p_status IS NULL OR l.status = p_status)
  ORDER BY l.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_operational_leaves_projection(date, date, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_operational_leaves_projection(date, date, text) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_operational_leaves_projection(date, date, text) TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2.8 TRANSACCIONES ATÓMICAS EPP PARA ENTREGAS, DEVOLUCIONES Y ELIMINACIONES (Sección 3)
--     Permiten que ADMIN, HR y SUPERVISOR registren entregas/devoluciones desde servidor
--     SIN acceso directo de SUPERVISOR a epp_inventory (sin exponer costos ni facturas),
--     garantizando atomicidad, bloqueo FOR UPDATE, stock >= 0, idempotencia y auditoría.
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.register_epp_delivery_tx(
  p_actor_user_id uuid,
  p_personnel_id uuid,
  p_delivery_date date,
  p_items jsonb,
  p_signed_form_url text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_role text;
  v_next_form integer;
  v_event_id uuid;
  v_item jsonb;
  v_prod_name text;
  v_prod_type text;
  v_size text;
  v_qty integer;
  v_reason text;
  v_renewal_days integer;
  v_next_delivery date;
  v_qty_to_deduct integer;
  v_last_inv_id uuid;
  v_batch record;
  v_deduct integer;
  v_new_qty integer;
  v_stock_deltas jsonb := '[]'::jsonb;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED: Usuario ejecutor obligatorio.' USING ERRCODE = '42501';
  END IF;

  SELECT UPPER(TRIM(u.role)) INTO v_actor_role FROM public.users u WHERE u.id = p_actor_user_id;
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR') THEN
    RAISE EXCEPTION 'UNAUTHORIZED_EPP_DELIVERY: No autorizado para registrar entregas EPP.' USING ERRCODE = '42501';
  END IF;

  IF p_personnel_id IS NULL OR p_delivery_date IS NULL THEN
    RAISE EXCEPTION 'INVALID_PARAMS: Trabajador y fecha de entrega son obligatorios.' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.personnel p WHERE p.id = p_personnel_id AND COALESCE(p.is_active, false) = true) THEN
    RAISE EXCEPTION 'PERSONNEL_NOT_ACTIVE: Trabajador no encontrado o inactivo.' USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS: Debe incluir al menos un ítem de entrega.' USING ERRCODE = '22023';
  END IF;

  IF p_signed_form_url IS NOT NULL AND p_signed_form_url LIKE '%token=%' THEN
    RAISE EXCEPTION 'TEMPORARY_URL_FORBIDDEN: No se permite almacenar URLs firmadas temporales.' USING ERRCODE = '22023';
  END IF;

  -- Serializar numeración de formulario y prevenir entregas duplicadas simultáneas para la misma persona
  PERFORM pg_advisory_xact_lock(hashtext('epp_delivery_form_seq'));
  PERFORM pg_advisory_xact_lock(hashtext('epp_worker_delivery|' || p_personnel_id::text || '|' || p_delivery_date::text));

  IF p_idempotency_key IS NOT NULL AND p_idempotency_key <> '' THEN
    IF EXISTS (SELECT 1 FROM public.security_audit_logs s WHERE s.idempotency_key = p_idempotency_key) THEN
      RAISE EXCEPTION 'DUPLICATE_EPP_MOVEMENT: Esta entrega ya fue procesada.' USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT GREATEST(300, COALESCE(MAX(form_number), 299) + 1)
    INTO v_next_form
    FROM public.epp_delivery_events
   WHERE form_number IS NOT NULL;

  INSERT INTO public.epp_delivery_events (
    personnel_id, delivery_date, created_by, form_number, signed_form_url
  ) VALUES (
    p_personnel_id, p_delivery_date, p_actor_user_id, v_next_form, p_signed_form_url
  )
  RETURNING id INTO v_event_id;

  FOR v_item IN SELECT elem FROM jsonb_array_elements(p_items) AS elem LOOP
    v_prod_name := TRIM(COALESCE(v_item ->> 'productName', ''));
    v_prod_type := UPPER(TRIM(COALESCE(v_item ->> 'productType', '')));
    v_size := TRIM(COALESCE(v_item ->> 'size', 'UNICA'));
    v_qty := COALESCE((v_item ->> 'quantity')::int, 0);
    v_reason := UPPER(TRIM(COALESCE(v_item ->> 'reason', '')));
    v_renewal_days := COALESCE((v_item ->> 'renewalDays')::int, 0);

    IF v_prod_name = '' OR v_prod_type NOT IN ('UNIFORM', 'EPP') OR v_qty <= 0
       OR v_reason NOT IN ('FIRST_TIME', 'EXPIRATION', 'DAMAGE', 'PAST_DELIVERY') THEN
      RAISE EXCEPTION 'INVALID_EPP_ITEM: Parámetros inválidos en ítem EPP (%).', v_prod_name USING ERRCODE = '22023';
    END IF;

    v_qty_to_deduct := v_qty;
    v_last_inv_id := NULL;

    IF v_reason <> 'PAST_DELIVERY' THEN
      FOR v_batch IN
        SELECT inv.id, inv.stock_qty
          FROM public.epp_inventory inv
         WHERE inv.name = v_prod_name
           AND inv.size = v_size
           AND inv.stock_qty > 0
         ORDER BY inv.created_at ASC, inv.id ASC
         FOR UPDATE
      LOOP
        EXIT WHEN v_qty_to_deduct <= 0;
        v_deduct := LEAST(v_batch.stock_qty, v_qty_to_deduct);
        v_new_qty := v_batch.stock_qty - v_deduct;
        IF v_new_qty < 0 THEN
          RAISE EXCEPTION 'NEGATIVE_STOCK_FORBIDDEN: El stock no puede quedar negativo.' USING ERRCODE = '22023';
        END IF;

        UPDATE public.epp_inventory
           SET stock_qty = v_new_qty,
               updated_at = now()
         WHERE id = v_batch.id;

        v_qty_to_deduct := v_qty_to_deduct - v_deduct;
        v_last_inv_id := v_batch.id;
        v_stock_deltas := v_stock_deltas || jsonb_build_array(
          jsonb_build_object('inventory_id', v_batch.id, 'delta', -v_deduct)
        );
      END LOOP;
    END IF;

    IF v_renewal_days <= 0 THEN
      v_renewal_days := 36500;
    END IF;
    v_next_delivery := (p_delivery_date + make_interval(days => v_renewal_days))::date;

    INSERT INTO public.epp_delivery_items (
      delivery_event_id, inventory_id, product_name, product_type,
      size, quantity, reason, renewal_days, next_delivery_date
    ) VALUES (
      v_event_id, v_last_inv_id, v_prod_name, v_prod_type,
      v_size, v_qty, v_reason, v_renewal_days, v_next_delivery
    );
  END LOOP;

  INSERT INTO public.security_audit_logs (
    category, action, actor_user_id, actor_role, target_personnel_id, idempotency_key, details
  ) VALUES (
    'EPP_MOVEMENT',
    'REGISTER_DELIVERY',
    p_actor_user_id,
    v_actor_role,
    p_personnel_id,
    NULLIF(TRIM(COALESCE(p_idempotency_key, '')), ''),
    jsonb_build_object(
      'event_id', v_event_id,
      'form_number', v_next_form,
      'delivery_date', p_delivery_date,
      'items_count', jsonb_array_length(p_items),
      'stock_deltas', v_stock_deltas
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'event_id', v_event_id,
    'form_number', v_next_form
  );
END;
$$;

REVOKE ALL ON FUNCTION public.register_epp_delivery_tx(uuid, uuid, date, jsonb, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_epp_delivery_tx(uuid, uuid, date, jsonb, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.return_epp_delivery_item_tx(
  p_actor_user_id uuid,
  p_delivery_item_id uuid,
  p_quantity_to_return integer,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_role text;
  v_item record;
  v_event_personnel_id uuid;
  v_new_returned integer;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED: Usuario ejecutor obligatorio.' USING ERRCODE = '42501';
  END IF;

  SELECT UPPER(TRIM(u.role)) INTO v_actor_role FROM public.users u WHERE u.id = p_actor_user_id;
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR') THEN
    RAISE EXCEPTION 'UNAUTHORIZED_EPP_RETURN: No autorizado para registrar devoluciones EPP.' USING ERRCODE = '42501';
  END IF;

  IF p_delivery_item_id IS NULL OR COALESCE(p_quantity_to_return, 0) <= 0 THEN
    RAISE EXCEPTION 'INVALID_RETURN_QTY: Cantidad a devolver inválida.' USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NOT NULL AND p_idempotency_key <> '' THEN
    IF EXISTS (SELECT 1 FROM public.security_audit_logs s WHERE s.idempotency_key = p_idempotency_key) THEN
      RAISE EXCEPTION 'DUPLICATE_EPP_MOVEMENT: Esta devolución ya fue procesada.' USING ERRCODE = '23505';
    END IF;
  END IF;

  SELECT di.*, ev.personnel_id AS owner_personnel_id
    INTO v_item
    FROM public.epp_delivery_items di
    JOIN public.epp_delivery_events ev ON ev.id = di.delivery_event_id
   WHERE di.id = p_delivery_item_id
   FOR UPDATE OF di;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ITEM_NOT_FOUND: Entrega no encontrada.' USING ERRCODE = '22023';
  END IF;

  v_event_personnel_id := v_item.owner_personnel_id;
  v_new_returned := COALESCE(v_item.returned_qty, 0) + p_quantity_to_return;

  IF v_new_returned > v_item.quantity THEN
    RAISE EXCEPTION 'RETURN_EXCEEDS_DELIVERED: No puede devolver más cantidad de la entregada (%).', v_item.quantity USING ERRCODE = '22023';
  END IF;

  UPDATE public.epp_delivery_items
     SET returned_qty = v_new_returned,
         returned_at = (now() AT TIME ZONE 'America/Santiago')::date
   WHERE id = p_delivery_item_id;

  IF v_item.inventory_id IS NOT NULL THEN
    UPDATE public.epp_inventory
       SET stock_qty = stock_qty + p_quantity_to_return,
           updated_at = now()
     WHERE id = v_item.inventory_id;
  END IF;

  INSERT INTO public.security_audit_logs (
    category, action, actor_user_id, actor_role, target_personnel_id, idempotency_key, details
  ) VALUES (
    'EPP_MOVEMENT',
    'RETURN_ITEM',
    p_actor_user_id,
    v_actor_role,
    v_event_personnel_id,
    NULLIF(TRIM(COALESCE(p_idempotency_key, '')), ''),
    jsonb_build_object(
      'delivery_item_id', p_delivery_item_id,
      'inventory_id', v_item.inventory_id,
      'returned_delta', p_quantity_to_return,
      'new_returned_qty', v_new_returned
    )
  );

  RETURN jsonb_build_object('ok', true, 'new_returned_qty', v_new_returned);
END;
$$;

REVOKE ALL ON FUNCTION public.return_epp_delivery_item_tx(uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.return_epp_delivery_item_tx(uuid, uuid, integer, text) TO service_role;

CREATE OR REPLACE FUNCTION public.delete_epp_delivery_event_tx(
  p_actor_user_id uuid,
  p_event_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_actor_role text;
  v_event record;
  v_item record;
  v_unreturned integer;
  v_restored jsonb := '[]'::jsonb;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED: Usuario ejecutor obligatorio.' USING ERRCODE = '42501';
  END IF;

  SELECT UPPER(TRIM(u.role)) INTO v_actor_role FROM public.users u WHERE u.id = p_actor_user_id;
  IF v_actor_role IS NULL OR v_actor_role NOT IN ('ADMIN', 'HR', 'SUPERVISOR') THEN
    RAISE EXCEPTION 'UNAUTHORIZED_EPP_DELETE: No autorizado para eliminar entregas EPP.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_event
    FROM public.epp_delivery_events
   WHERE id = p_event_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EVENT_NOT_FOUND: Sesión de entrega no encontrada.' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN
    SELECT * FROM public.epp_delivery_items WHERE delivery_event_id = p_event_id FOR UPDATE
  LOOP
    v_unreturned := v_item.quantity - COALESCE(v_item.returned_qty, 0);
    IF v_item.inventory_id IS NOT NULL AND v_unreturned > 0 THEN
      UPDATE public.epp_inventory
         SET stock_qty = stock_qty + v_unreturned,
             updated_at = now()
       WHERE id = v_item.inventory_id;

      v_restored := v_restored || jsonb_build_array(
        jsonb_build_object('inventory_id', v_item.inventory_id, 'restored_qty', v_unreturned)
      );
    END IF;
  END LOOP;

  DELETE FROM public.epp_delivery_events WHERE id = p_event_id;

  INSERT INTO public.security_audit_logs (
    category, action, actor_user_id, actor_role, target_personnel_id, details
  ) VALUES (
    'EPP_MOVEMENT',
    'DELETE_DELIVERY_EVENT',
    p_actor_user_id,
    v_actor_role,
    v_event.personnel_id,
    jsonb_build_object('deleted_event_id', p_event_id, 'restored_stock', v_restored)
  );

  RETURN jsonb_build_object('ok', true);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_epp_delivery_event_tx(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_epp_delivery_event_tx(uuid, uuid) TO service_role;

-- -----------------------------------------------------------------------------
-- 3. HABILITAR RLS EN TODAS LAS TABLAS DE PUBLIC Y ELIMINAR POLÍTICAS PREVIAS
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl text;
  v_pol record;
  v_managed_tables text[] := ARRAY[
    'areas',
    'bonus_records',
    'bonus_types',
    'chile_national_holidays',
    'companies',
    'company_documents',
    'dismissal_records',
    'document_definitions',
    'documents',
    'epp_delivery_events',
    'epp_delivery_items',
    'epp_inventory',
    'epp_position_requirements',
    'epp_product_catalog',
    'epp_product_supplier_codes',
    'epp_size_tokens',
    'epp_suppliers',
    'leaves',
    'onboarding_tokens',
    'personnel',
    'personnel_contract_history',
    'personnel_letters',
    'personnel_update_tokens',
    'positions',
    'requirement_template_priority_quotas',
    'requirement_templates',
    'riohs_records',
    'roster_audit_logs',
    'roster_v2_drafts',
    'roster_v2_snapshots',
    'security_audit_logs',
    'account_security_state',
    'shift_assignments',
    'shift_requirement_priority_quotas',
    'shift_requirements',
    'shifts',
    'special_bonuses',
    'system_settings',
    'transport_logs',
    'transport_requests',
    'users'
  ];
BEGIN
  FOREACH v_tbl IN ARRAY v_managed_tables LOOP
    IF to_regclass('public.' || quote_ident(v_tbl)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', v_tbl);

      FOR v_pol IN
        SELECT policyname
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename = v_tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', v_pol.policyname, v_tbl);
      END LOOP;
    END IF;
  END LOOP;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. POLÍTICAS RLS DE MÍNIMO PRIVILEGIO POR TABLA, ROL Y OPERACIÓN
-- -----------------------------------------------------------------------------

-- account_security_state: sin políticas para anon/authenticated (solo service_role desde servidor)
CREATE POLICY security_audit_logs_admin_select ON public.security_audit_logs
  FOR SELECT TO authenticated
  USING (public.current_app_role() = 'ADMIN');

CREATE POLICY users_select_self_or_staff ON public.users
  FOR SELECT TO authenticated
  USING (
    id = auth.uid()
    OR public.current_app_role() IN ('ADMIN', 'HR')
  );

CREATE POLICY users_manage_admin_only ON public.users
  FOR ALL TO authenticated
  USING (public.current_app_role() = 'ADMIN')
  WITH CHECK (public.current_app_role() = 'ADMIN');

CREATE POLICY personnel_select_own_or_admin_hr ON public.personnel
  FOR SELECT TO authenticated
  USING (
    id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR')
  );

CREATE POLICY personnel_write_admin_hr ON public.personnel
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY leaves_select_own_or_admin_hr ON public.leaves
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR')
  );

CREATE POLICY leaves_write_admin_hr ON public.leaves
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY documents_select_authorized ON public.documents
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR')
    OR (
      public.current_app_role() IN ('SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER')
      AND NOT public.is_confidential_hr_or_medical_document(type, definition_id)
    )
  );

CREATE POLICY documents_write_admin_hr ON public.documents
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY companies_select_authenticated ON public.companies
  FOR SELECT TO authenticated USING (true);
CREATE POLICY companies_write_admin_hr ON public.companies
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY areas_select_authenticated ON public.areas
  FOR SELECT TO authenticated USING (true);
CREATE POLICY areas_write_admin_hr ON public.areas
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY positions_select_authenticated ON public.positions
  FOR SELECT TO authenticated USING (true);
CREATE POLICY positions_write_admin_hr ON public.positions
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY shifts_select_authenticated ON public.shifts
  FOR SELECT TO authenticated USING (true);
CREATE POLICY shifts_write_shift_managers ON public.shifts
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY document_definitions_select_authenticated ON public.document_definitions
  FOR SELECT TO authenticated USING (true);
CREATE POLICY document_definitions_write_admin_hr ON public.document_definitions
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY chile_holidays_select_authenticated ON public.chile_national_holidays
  FOR SELECT TO authenticated USING (true);
CREATE POLICY chile_holidays_write_admin_hr ON public.chile_national_holidays
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY company_documents_select_authorized ON public.company_documents
  FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER')
    OR EXISTS (
      SELECT 1
      FROM public.personnel p
      WHERE p.id = public.current_personnel_id()
        AND p.company_id = company_documents.company_id
    )
  );
CREATE POLICY company_documents_write_admin_hr ON public.company_documents
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY shift_assignments_select_own_or_ops ON public.shift_assignments
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT')
  );
CREATE POLICY shift_assignments_write_shift_managers ON public.shift_assignments
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY shift_requirements_select_ops ON public.shift_requirements
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY shift_requirements_write_shift_managers ON public.shift_requirements
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY shift_req_quotas_select_ops ON public.shift_requirement_priority_quotas
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY shift_req_quotas_write_shift_managers ON public.shift_requirement_priority_quotas
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY req_templates_select_ops ON public.requirement_templates
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY req_templates_write_shift_managers ON public.requirement_templates
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY req_template_quotas_select_ops ON public.requirement_template_priority_quotas
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY req_template_quotas_write_shift_managers ON public.requirement_template_priority_quotas
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY roster_audit_logs_select_ops ON public.roster_audit_logs
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY roster_audit_logs_insert_shift_managers ON public.roster_audit_logs
  FOR INSERT TO authenticated
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY roster_v2_drafts_select_ops ON public.roster_v2_drafts
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY roster_v2_snapshots_select_admin_hr ON public.roster_v2_snapshots
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY transport_requests_select_own_or_ops ON public.transport_requests
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT')
  );
CREATE POLICY transport_requests_write_authorized ON public.transport_requests
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));

CREATE POLICY transport_logs_select_ops ON public.transport_logs
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY transport_logs_insert_ops ON public.transport_logs
  FOR INSERT TO authenticated
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));

CREATE POLICY contract_history_select_own_or_admin_hr ON public.personnel_contract_history
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR')
  );
CREATE POLICY contract_history_write_admin_hr ON public.personnel_contract_history
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY dismissal_records_select_staff ON public.dismissal_records
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY dismissal_records_write_admin_hr ON public.dismissal_records
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY personnel_letters_select_authorized ON public.personnel_letters
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT')
  );
CREATE POLICY personnel_letters_write_authorized ON public.personnel_letters
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'AIRPORT_ASSISTANT'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'AIRPORT_ASSISTANT'));

CREATE POLICY riohs_records_select_authorized ON public.riohs_records
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER', 'AIRPORT_ASSISTANT')
  );
CREATE POLICY riohs_records_write_authorized ON public.riohs_records
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SAFETY_OFFICER'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SAFETY_OFFICER'));

CREATE POLICY bonus_types_select_staff ON public.bonus_types
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'));
CREATE POLICY bonus_types_write_admin_hr ON public.bonus_types
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY bonus_records_select_admin_hr_sup ON public.bonus_records
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));
CREATE POLICY bonus_records_write_admin_hr ON public.bonus_records
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY special_bonuses_select_admin_hr_sup ON public.special_bonuses
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));
CREATE POLICY special_bonuses_write_admin_hr ON public.special_bonuses
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_catalog_select_authenticated ON public.epp_product_catalog
  FOR SELECT TO authenticated USING (true);
CREATE POLICY epp_catalog_write_admin_hr ON public.epp_product_catalog
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_pos_req_select_authenticated ON public.epp_position_requirements
  FOR SELECT TO authenticated USING (true);
CREATE POLICY epp_pos_req_write_admin_hr ON public.epp_position_requirements
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_inventory_admin_hr_only ON public.epp_inventory
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_suppliers_admin_hr_only ON public.epp_suppliers
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_supplier_codes_admin_hr_only ON public.epp_product_supplier_codes
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_events_select_authorized ON public.epp_delivery_events
  FOR SELECT TO authenticated
  USING (
    personnel_id = public.current_personnel_id()
    OR public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER')
  );
CREATE POLICY epp_events_write_admin_hr_sup ON public.epp_delivery_events
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY epp_items_select_authorized ON public.epp_delivery_items
  FOR SELECT TO authenticated
  USING (
    public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER')
    OR EXISTS (
      SELECT 1
      FROM public.epp_delivery_events ev
      WHERE ev.id = epp_delivery_items.delivery_event_id
        AND ev.personnel_id = public.current_personnel_id()
    )
  );
CREATE POLICY epp_items_write_admin_hr_sup ON public.epp_delivery_items
  FOR ALL TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'))
  WITH CHECK (public.current_app_role() IN ('ADMIN', 'HR', 'SUPERVISOR'));

CREATE POLICY system_settings_admin_only ON public.system_settings
  FOR ALL TO authenticated
  USING (public.current_app_role() = 'ADMIN')
  WITH CHECK (public.current_app_role() = 'ADMIN');

CREATE POLICY onboarding_tokens_admin_hr_select ON public.onboarding_tokens
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY personnel_update_tokens_admin_hr_select ON public.personnel_update_tokens
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

CREATE POLICY epp_size_tokens_admin_hr_select ON public.epp_size_tokens
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('ADMIN', 'HR'));

COMMIT;
