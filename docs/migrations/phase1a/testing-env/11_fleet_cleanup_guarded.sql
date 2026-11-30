-- =============================================================================
-- FLEET_MANAGERT (pxtsmwxeyruabdottqnl) — LIMPIEZA CONTROLADA DEL ESQUEMA public  (DESTRUCTIVO)
-- =============================================================================
-- ESTADO: PREPARADO, NO EJECUTADO. NO EJECUTAR sin autorización expresa y sin haber
--         completado: (1) inventario 10_fleet_inventory_readonly.sql, (2) respaldo lógico
--         y restauración de prueba verificada, (3) desvinculación de Fleet + rotación de llaves,
--         (4) llenado de la lista explícita v_authorized_tables desde el inventario real.
--
-- Refuerzos de identidad y alcance:
--   1. Frase de confirmación manual obligatoria.
--   2. Lista explícita de tablas autorizadas (v_authorized_tables): ABORTA si está vacía o si
--      existe en public CUALQUIER tabla no incluida en la lista explícita.
--   3. Bloqueo anti-HRM productivo (si existe personnel/leaves/shift_assignments/roster_v2_drafts).
--   4. Bloqueo si auth.users > 0, storage.objects > 0, cron.job > 0 o esquemas extra.
--   5. Conserva todos los esquemas internos de Supabase y extensiones.
-- =============================================================================

BEGIN;

SET LOCAL hrm.cleanup_confirm = 'PENDIENTE';
-- Reemplazar arriba por: LIMPIAR_FLEET_pxtsmwxeyruabdottqnl_RESPALDO_VERIFICADO

DO $$
DECLARE
  v_confirm text := current_setting('hrm.cleanup_confirm', true);
  -- ► Lista explícita completada desde fleet_inventory_pre_backup.json (23 tablas de Fleet_Managert):
  v_authorized_tables text[] := ARRAY[
    'document_type_settings',
    'fuel_logs',
    'job_types',
    'maintenance_families',
    'maintenance_records',
    'maintenance_template_parts',
    'maintenance_template_tasks',
    'maintenance_templates',
    'preventive_maintenance_attachments',
    'preventive_maintenance_checklist',
    'preventive_maintenance_parts',
    'preventive_maintenance_records',
    'system_components',
    'users',
    'vehicle_documents',
    'vehicle_recurring_parts',
    'vehicle_systems',
    'vehicle_types',
    'vehicles',
    'work_order_attachments',
    'work_order_items',
    'work_order_parts',
    'work_orders'
  ]::text[];
  v_n bigint;
  v_extra text;
  v_unexpected text;
BEGIN
  IF v_confirm IS DISTINCT FROM 'LIMPIAR_FLEET_pxtsmwxeyruabdottqnl_RESPALDO_VERIFICADO' THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: confirmación manual ausente o incorrecta.';
  END IF;

  IF array_length(v_authorized_tables, 1) IS NULL THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: v_authorized_tables está vacía. Debe completarse explícitamente desde 10_fleet_inventory_readonly.sql antes de ejecutar.';
  END IF;

  -- Identidad negativa de HRM productivo: ninguna tabla núcleo de HRM puede existir aquí
  IF to_regclass('public.personnel') IS NOT NULL
     OR to_regclass('public.shift_assignments') IS NOT NULL
     OR to_regclass('public.roster_v2_drafts') IS NOT NULL
     OR to_regclass('public.chile_national_holidays') IS NOT NULL THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: se detectaron tablas del esquema HRM. ¡Posible ejecución en base equivocada!';
  END IF;

  -- Lista blanca estricta: toda tabla presente en public DEBE estar en v_authorized_tables
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname)
  INTO v_unexpected
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND NOT c.relispartition
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
    AND NOT (c.relname = ANY(v_authorized_tables));

  IF v_unexpected IS NOT NULL THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: existen tablas NO autorizadas en v_authorized_tables: %', v_unexpected;
  END IF;

  IF to_regclass('auth.users') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM auth.users' INTO v_n;
    IF v_n > 0 THEN RAISE EXCEPTION 'ABORT_CLEANUP: auth.users tiene % filas.', v_n; END IF;
  END IF;
  IF to_regclass('storage.objects') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM storage.objects' INTO v_n;
    IF v_n > 0 THEN RAISE EXCEPTION 'ABORT_CLEANUP: storage.objects tiene % filas.', v_n; END IF;
  END IF;

  SELECT string_agg(nspname, ', ') INTO v_extra
  FROM pg_catalog.pg_namespace
  WHERE nspname NOT LIKE 'pg\_%'
    AND nspname NOT IN ('public', 'information_schema', 'auth', 'storage', 'realtime', 'vault', 'graphql',
                        'graphql_public', 'extensions', 'pgbouncer', 'pgsodium', 'pgsodium_masks', 'net',
                        'cron', 'supabase_functions', 'supabase_migrations', '_realtime', '_analytics',
                        'supavisor', 'pgmq', 'pgmq_public');
  IF v_extra IS NOT NULL THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: esquemas personalizados no contemplados: %.', v_extra;
  END IF;

  IF to_regclass('cron.job') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM cron.job' INTO v_n;
    IF v_n > 0 THEN RAISE EXCEPTION 'ABORT_CLEANUP: existen % tareas pg_cron activas.', v_n; END IF;
  END IF;
END;
$$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP %s IF EXISTS public.%I CASCADE', CASE r.relkind WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'VIEW' END, r.relname);
  END LOOP;

  FOR r IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.relname);
  END LOOP;

  FOR r IN
    SELECT p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p', 'a')
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP %s IF EXISTS public.%I(%s) CASCADE',
      CASE r.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, r.proname, r.args);
  END LOOP;

  FOR r IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP SEQUENCE IF EXISTS public.%I CASCADE', r.relname);
  END LOOP;

  FOR r IN
    SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype IN ('e', 'c', 'd')
      AND NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.reltype = t.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
  END LOOP;
END;
$$;

DO $$
DECLARE v_left int;
BEGIN
  SELECT count(*) INTO v_left
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e');
  IF v_left > 0 THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: quedaron % relaciones en public tras la limpieza.', v_left;
  END IF;
END;
$$;

COMMIT;
