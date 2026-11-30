-- =============================================================================
-- HRM — FASE 1A.1 (ROLLBACK INDEPENDIENTE V3): REVERSIÓN INTEGRAL DE RLS, ACL Y OBJETOS
-- =============================================================================
-- ESTADO: PLANTILLA DE CONTINGENCIA — NO SE CONSIDERA VALIDADA HASTA:
--   1. Completar el BLOQUE 2 con el JSON exportado desde 00_phase1a0_backup_metadata.sql V3.
--   2. Ejecutar y aprobar la prueba real UP -> ROLLBACK -> comparación en el proyecto
--      independiente "HRM Testing" mediante scripts/verify-phase1a-postgres-integration.mjs.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- BLOQUE 1: Eliminar políticas nuevas, triggers nuevos y funciones nuevas de Fase 1A.1
-- -----------------------------------------------------------------------------
DO $$
DECLARE
  v_pol record;
BEGIN
  FOR v_pol IN
    SELECT tablename, policyname
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', v_pol.policyname, v_pol.tablename);
  END LOOP;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_users_role_security ON public.users;
DROP FUNCTION IF EXISTS public.delete_epp_delivery_event_tx(uuid, uuid);
DROP FUNCTION IF EXISTS public.return_epp_delivery_item_tx(uuid, uuid, integer, text);
DROP FUNCTION IF EXISTS public.register_epp_delivery_tx(uuid, uuid, date, jsonb, text, text);
DROP FUNCTION IF EXISTS public.get_operational_leaves_projection(date, date, text);
DROP FUNCTION IF EXISTS public.is_confidential_hr_or_medical_document(text, uuid);
DROP FUNCTION IF EXISTS public.get_operational_personnel(boolean);
DROP FUNCTION IF EXISTS public.current_personnel_id();
DROP FUNCTION IF EXISTS public.enforce_users_role_security();
DROP FUNCTION IF EXISTS public.current_app_role();

-- Eliminar account_security_state solo si está vacía (si hay claves temporales vigentes, resolver antes)
DO $$
BEGIN
  IF to_regclass('public.account_security_state') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM public.account_security_state WHERE must_change_password = true) THEN
      RAISE EXCEPTION 'ABORT_ROLLBACK_1A1: Existen cuentas con cambio de contraseña obligatorio pendiente; resolver antes de revertir.';
    END IF;
    DROP TABLE public.account_security_state;
  END IF;
END;
$$;

-- Eliminar tabla nueva security_audit_logs únicamente si está vacía (preserva evidencia si registró eventos)
DO $$
BEGIN
  IF to_regclass('public.security_audit_logs') IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.security_audit_logs) THEN
      DROP TABLE public.security_audit_logs;
    END IF;
  END IF;
END;
$$;

-- -----------------------------------------------------------------------------
-- BLOQUE 2: Restauración exacta desde 00_phase1a0_backup_metadata.sql V3
--   Completar con las sentencias generadas en el respaldo real antes de abrir ventana:
--     2.1 watched_default_acl_scopes[existed_before_migration = false].reset_to_builtin_default_ddl
--     2.2 default_privileges[*].restore_default_priv_ddl
--     2.3 rls_relations[relkind = 'r'].restore_rls_ddl
--     2.4 table_grants[*].revoke_before_restore_ddl + restore_grant_ddl
--     2.5 column_grants[*].restore_column_grant_ddl
--     2.6 sequence_grants[*].revoke_before_restore_ddl + restore_sequence_grant_ddl
--     2.7 public_routines[routine_name = 'handle_new_user'].routine_definition
--         + restore_owner_ddl + restore_routine_acl_ddl
--     2.8 active_policies[schemaname = 'public'].recreate_policy_ddl
-- -----------------------------------------------------------------------------

-- [PLACEHOLDER_2_1_RESET_NEWLY_CREATED_DEFAULT_ACLS]

-- [PLACEHOLDER_2_2_RESTORE_ORIGINAL_DEFAULT_PRIVILEGES]

-- [PLACEHOLDER_2_3_RESTORE_ORIGINAL_RLS_FLAGS]

-- [PLACEHOLDER_2_4_RESTORE_TABLE_COLUMN_SEQUENCE_ACLS]

-- [PLACEHOLDER_2_7_RESTORE_MODIFIED_FUNCTIONS_AND_ACLS]

-- [PLACEHOLDER_2_8_RESTORE_ORIGINAL_POLICIES]

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies WHERE schemaname = 'public'
  ) THEN
    RAISE EXCEPTION 'ABORT_ROLLBACK_1A1: Complete primero el BLOQUE 2 con las sentencias del respaldo real 00_phase1a0_backup_metadata.sql antes de ejecutar este rollback.';
  END IF;
END;
$$;

COMMIT;
