-- =============================================================================
-- HRM — FASE 1A.0 (V3 DEFINITIVO): RESPALDO INTEGRAL DE METADATOS (SOLO LECTURA)
-- =============================================================================
-- ADVERTENCIA DE CONFIDENCIALIDAD:
--   El archivo JSON exportado por esta consulta contiene definiciones internas
--   de seguridad, políticas RLS y cuerpos de funciones SQL de producción.
--   PROHIBIDO subir este respaldo a GitHub, repositorios de código o canales públicos.
--   Revisar el bloque 'security_warnings' del JSON resultante antes de compartirlo.
--
-- Garantías técnicas:
--   - Ejecutado dentro de BEGIN TRANSACTION READ ONLY ... COMMIT.
--   - 100% SELECT sobre catálogos de sistema (pg_catalog y storage.buckets).
--   - CERO consultas a filas de public.personnel, public.leaves, public.users o storage.objects.
--   - Identifica privilegios de PUBLIC mediante grantee = 0 en aclexplode/acldefault
--     (sin tratar jamás 'public' como rol ordinario de pg_roles).
--   - Distingue prokind ('f' función, 'p' procedimiento, 'a' agregado, 'w' ventana)
--     sin invocar pg_get_functiondef sobre agregados ni funciones ventana.
--   - Distingue ACL explícitas (relacl/proacl/attacl IS NOT NULL) de privilegios
--     por defecto del propietario, preservando grantor, grantee, privilege_type
--     y WITH GRANT OPTION (is_grantable).
--   - Respalda pg_default_acl globales (defaclnamespace = 0) y por esquema, más la
--     matriz de alcances vigilados para revertir entradas creadas durante migración.
--   - Genera DDL de RLS únicamente para tablas ordinarias (relkind = 'r').
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

WITH
rls_relations AS (
  SELECT
    n.nspname AS schema_name,
    c.relname AS relation_name,
    c.relkind::text AS relkind,
    CASE c.relkind
      WHEN 'r' THEN 'TABLE'
      WHEN 'p' THEN 'PARTITIONED_TABLE'
      WHEN 'v' THEN 'VIEW'
      WHEN 'm' THEN 'MATERIALIZED_VIEW'
      ELSE c.relkind::text
    END AS relation_type,
    pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
    c.relrowsecurity AS rls_enabled,
    c.relforcerowsecurity AS rls_forced,
    COALESCE(c.reloptions, ARRAY[]::text[]) AS reloptions,
    (c.relacl IS NOT NULL) AS has_explicit_relacl,
    COALESCE(c.relacl::text[], ARRAY[]::text[]) AS raw_relacl,
    CASE
      WHEN n.nspname = 'public' AND c.relkind IN ('r', 'p') THEN format(
        'ALTER TABLE %I.%I OWNER TO %I; ALTER TABLE %I.%I %s ROW LEVEL SECURITY; ALTER TABLE %I.%I %s ROW LEVEL SECURITY;',
        n.nspname, c.relname, pg_catalog.pg_get_userbyid(c.relowner),
        n.nspname, c.relname, CASE WHEN c.relrowsecurity THEN 'ENABLE' ELSE 'DISABLE' END,
        n.nspname, c.relname, CASE WHEN c.relforcerowsecurity THEN 'FORCE' ELSE 'NO FORCE' END
      )
      ELSE NULL
    END AS restore_rls_ddl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'storage')
    AND c.relkind IN ('r', 'p', 'v', 'm')
  ORDER BY n.nspname, c.relname
),
active_policies AS (
  SELECT
    pol.schemaname,
    pol.tablename,
    pol.policyname,
    pol.permissive,
    pol.roles::text[] AS roles,
    pol.cmd,
    pol.qual AS using_expr,
    pol.with_check AS with_check_expr,
    format(
      'DROP POLICY IF EXISTS %I ON %I.%I;',
      pol.policyname, pol.schemaname, pol.tablename
    ) AS drop_policy_ddl,
    format(
      'CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s;',
      pol.policyname,
      pol.schemaname,
      pol.tablename,
      pol.permissive,
      pol.cmd,
      array_to_string(
        ARRAY(
          SELECT CASE WHEN r = 'public' THEN 'PUBLIC' ELSE quote_ident(r) END
          FROM unnest(pol.roles::text[]) AS r
        ),
        ', '
      ),
      CASE WHEN pol.qual IS NOT NULL THEN ' USING (' || pol.qual || ')' ELSE '' END,
      CASE WHEN pol.with_check IS NOT NULL THEN ' WITH CHECK (' || pol.with_check || ')' ELSE '' END
    ) AS recreate_policy_ddl
  FROM pg_catalog.pg_policies pol
  WHERE pol.schemaname IN ('public', 'storage')
  ORDER BY pol.schemaname, pol.tablename, pol.policyname
),
relation_acl_entries AS (
  SELECT
    n.nspname AS table_schema,
    c.relname AS table_name,
    c.relkind::text AS relkind,
    (c.relacl IS NOT NULL) AS is_explicit_acl,
    CASE WHEN c.relacl IS NOT NULL THEN 'EXPLICIT_RELACL' ELSE 'DEFAULT_OWNER_ACL' END AS acl_origin,
    pg_catalog.pg_get_userbyid(acl.grantor) AS grantor,
    acl.grantee::bigint AS grantee_oid,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee,
    acl.privilege_type,
    acl.is_grantable
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(c.relacl, pg_catalog.acldefault('r', c.relowner))
  ) AS acl
  WHERE n.nspname IN ('public', 'storage')
    AND c.relkind IN ('r', 'p', 'v', 'm')
),
table_grants AS (
  SELECT
    e.table_schema,
    e.table_name,
    e.relkind,
    e.is_explicit_acl,
    e.acl_origin,
    e.grantor,
    e.grantee_oid,
    e.grantee,
    e.is_grantable,
    ARRAY_AGG(e.privilege_type ORDER BY e.privilege_type) AS privileges,
    format(
      'REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM %s;',
      e.table_schema,
      e.table_name,
      CASE WHEN e.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(e.grantee) END
    ) AS revoke_before_restore_ddl,
    format(
      'GRANT %s ON TABLE %I.%I TO %s%s;',
      string_agg(e.privilege_type, ', ' ORDER BY e.privilege_type),
      e.table_schema,
      e.table_name,
      CASE WHEN e.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(e.grantee) END,
      CASE WHEN e.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    ) AS restore_grant_ddl
  FROM relation_acl_entries e
  GROUP BY
    e.table_schema, e.table_name, e.relkind, e.is_explicit_acl,
    e.acl_origin, e.grantor, e.grantee_oid, e.grantee, e.is_grantable
  ORDER BY e.table_schema, e.table_name, e.grantee, e.grantor, e.is_grantable
),
column_acl_entries AS (
  SELECT
    n.nspname AS table_schema,
    c.relname AS table_name,
    a.attname AS column_name,
    pg_catalog.pg_get_userbyid(acl.grantor) AS grantor,
    acl.grantee::bigint AS grantee_oid,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee,
    acl.privilege_type,
    acl.is_grantable
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(a.attacl) AS acl
  WHERE n.nspname IN ('public', 'storage')
    AND c.relkind IN ('r', 'p', 'v', 'm')
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND a.attacl IS NOT NULL
),
column_grants AS (
  SELECT
    ce.table_schema,
    ce.table_name,
    ce.grantor,
    ce.grantee_oid,
    ce.grantee,
    ce.privilege_type,
    ce.is_grantable,
    ARRAY_AGG(ce.column_name ORDER BY ce.column_name) AS columns,
    format(
      'GRANT %s (%s) ON TABLE %I.%I TO %s%s;',
      ce.privilege_type,
      string_agg(quote_ident(ce.column_name), ', ' ORDER BY ce.column_name),
      ce.table_schema,
      ce.table_name,
      CASE WHEN ce.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(ce.grantee) END,
      CASE WHEN ce.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    ) AS restore_column_grant_ddl
  FROM column_acl_entries ce
  GROUP BY
    ce.table_schema, ce.table_name, ce.grantor,
    ce.grantee_oid, ce.grantee, ce.privilege_type, ce.is_grantable
  ORDER BY ce.table_schema, ce.table_name, ce.grantee, ce.privilege_type, ce.is_grantable
),
sequence_acl_entries AS (
  SELECT
    n.nspname AS sequence_schema,
    c.relname AS sequence_name,
    (c.relacl IS NOT NULL) AS is_explicit_acl,
    CASE WHEN c.relacl IS NOT NULL THEN 'EXPLICIT_RELACL' ELSE 'DEFAULT_OWNER_ACL' END AS acl_origin,
    pg_catalog.pg_get_userbyid(acl.grantor) AS grantor,
    acl.grantee::bigint AS grantee_oid,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee,
    acl.privilege_type,
    acl.is_grantable
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(c.relacl, pg_catalog.acldefault('s', c.relowner))
  ) AS acl
  WHERE n.nspname IN ('public', 'storage')
    AND c.relkind = 'S'
),
sequence_grants AS (
  SELECT
    se.sequence_schema,
    se.sequence_name,
    se.is_explicit_acl,
    se.acl_origin,
    se.grantor,
    se.grantee_oid,
    se.grantee,
    se.is_grantable,
    ARRAY_AGG(se.privilege_type ORDER BY se.privilege_type) AS privileges,
    format(
      'REVOKE ALL PRIVILEGES ON SEQUENCE %I.%I FROM %s;',
      se.sequence_schema,
      se.sequence_name,
      CASE WHEN se.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(se.grantee) END
    ) AS revoke_before_restore_ddl,
    format(
      'GRANT %s ON SEQUENCE %I.%I TO %s%s;',
      string_agg(se.privilege_type, ', ' ORDER BY se.privilege_type),
      se.sequence_schema,
      se.sequence_name,
      CASE WHEN se.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(se.grantee) END,
      CASE WHEN se.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
    ) AS restore_sequence_grant_ddl
  FROM sequence_acl_entries se
  GROUP BY
    se.sequence_schema, se.sequence_name, se.is_explicit_acl,
    se.acl_origin, se.grantor, se.grantee_oid, se.grantee, se.is_grantable
  ORDER BY se.sequence_schema, se.sequence_name, se.grantee, se.is_grantable
),
default_privileges_entries AS (
  SELECT
    pg_catalog.pg_get_userbyid(d.defaclrole) AS target_role,
    d.defaclnamespace = 0 AS is_global,
    COALESCE(n.nspname, 'GLOBAL') AS scope_schema,
    d.defaclobjtype::text AS objtype_code,
    CASE d.defaclobjtype
      WHEN 'r' THEN 'TABLES'
      WHEN 'S' THEN 'SEQUENCES'
      WHEN 'f' THEN 'ROUTINES'
      WHEN 'T' THEN 'TYPES'
      WHEN 'n' THEN 'SCHEMAS'
      ELSE d.defaclobjtype::text
    END AS object_type,
    COALESCE(d.defaclacl::text[], ARRAY[]::text[]) AS raw_defaclacl,
    pg_catalog.pg_get_userbyid(acl.grantor) AS grantor,
    acl.grantee::bigint AS grantee_oid,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee,
    acl.privilege_type,
    acl.is_grantable
  FROM pg_catalog.pg_default_acl d
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
  LEFT JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl ON true
  WHERE d.defaclnamespace = 0 OR n.nspname IN ('public', 'storage')
),
default_privileges AS (
  SELECT
    dp.target_role,
    dp.is_global,
    dp.scope_schema,
    dp.objtype_code,
    dp.object_type,
    dp.raw_defaclacl,
    dp.grantor,
    dp.grantee_oid,
    dp.grantee,
    dp.is_grantable,
    COALESCE(
      ARRAY_AGG(dp.privilege_type ORDER BY dp.privilege_type) FILTER (WHERE dp.privilege_type IS NOT NULL),
      ARRAY[]::text[]
    ) AS privileges,
    CASE
      WHEN dp.objtype_code IN ('r', 'S', 'f', 'T') AND COUNT(dp.privilege_type) > 0 THEN
        format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT %s ON %s TO %s%s;',
          dp.target_role,
          CASE WHEN dp.is_global THEN '' ELSE format(' IN SCHEMA %I', dp.scope_schema) END,
          string_agg(dp.privilege_type, ', ' ORDER BY dp.privilege_type) FILTER (WHERE dp.privilege_type IS NOT NULL),
          dp.object_type,
          CASE WHEN dp.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(dp.grantee) END,
          CASE WHEN dp.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
        )
      WHEN dp.objtype_code IN ('r', 'S', 'f', 'T') AND COUNT(dp.privilege_type) = 0 THEN
        format(
          'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON %s FROM PUBLIC, anon, authenticated, service_role;',
          dp.target_role,
          CASE WHEN dp.is_global THEN '' ELSE format(' IN SCHEMA %I', dp.scope_schema) END,
          dp.object_type
        )
      ELSE NULL
    END AS restore_default_priv_ddl
  FROM default_privileges_entries dp
  GROUP BY
    dp.target_role, dp.is_global, dp.scope_schema, dp.objtype_code,
    dp.object_type, dp.raw_defaclacl, dp.grantor, dp.grantee_oid, dp.grantee, dp.is_grantable
  ORDER BY dp.scope_schema, dp.target_role, dp.objtype_code, dp.grantee
),
watched_default_acl_scopes AS (
  SELECT
    r.rolname AS creator_role,
    sc.scope_schema,
    ot.objtype_code,
    ot.object_type,
    EXISTS (
      SELECT 1
      FROM pg_catalog.pg_default_acl d
      LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
      WHERE d.defaclrole = r.oid
        AND (
          (sc.scope_schema = 'GLOBAL' AND d.defaclnamespace = 0)
          OR (sc.scope_schema <> 'GLOBAL' AND n.nspname = sc.scope_schema)
        )
        AND d.defaclobjtype = ot.objtype_code::"char"
    ) AS existed_before_migration,
    CASE
      -- Alcance POR ESQUEMA: el valor por defecto de pg_default_acl es una ACL vacía; solo se revoca
      -- (un GRANT al propietario crearía una fila residual y rompería la restauración 1:1).
      WHEN sc.scope_schema <> 'GLOBAL' THEN format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON %s FROM PUBLIC, anon, authenticated, service_role, %I;',
        r.rolname, sc.scope_schema, ot.object_type, r.rolname
      )
      WHEN ot.objtype_code = 'r' THEN format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT ALL ON TABLES TO %I;',
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname
      )
      WHEN ot.objtype_code = 'S' THEN format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT ALL ON SEQUENCES TO %I;',
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname
      )
      WHEN ot.objtype_code = 'f' THEN format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON ROUTINES FROM PUBLIC, anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT EXECUTE ON ROUTINES TO PUBLIC; ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT EXECUTE ON ROUTINES TO %I;',
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname
      )
      WHEN ot.objtype_code = 'T' THEN format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I%s REVOKE ALL ON TYPES FROM PUBLIC, anon, authenticated, service_role; ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT USAGE ON TYPES TO PUBLIC; ALTER DEFAULT PRIVILEGES FOR ROLE %I%s GRANT ALL ON TYPES TO %I;',
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname, CASE WHEN sc.scope_schema = 'GLOBAL' THEN '' ELSE format(' IN SCHEMA %I', sc.scope_schema) END,
        r.rolname
      )
    END AS reset_to_builtin_default_ddl
  FROM pg_catalog.pg_roles r
  CROSS JOIN (VALUES ('GLOBAL'), ('public'), ('storage')) AS sc(scope_schema)
  CROSS JOIN (VALUES ('r', 'TABLES'), ('S', 'SEQUENCES'), ('f', 'ROUTINES'), ('T', 'TYPES')) AS ot(objtype_code, object_type)
  WHERE r.rolname IN ('postgres', 'supabase_admin', current_user)
  ORDER BY r.rolname, sc.scope_schema, ot.objtype_code
),
routine_base AS (
  SELECT
    p.oid AS proc_oid,
    n.nspname AS schema_name,
    p.proname AS routine_name,
    p.prokind::text AS prokind,
    CASE p.prokind
      WHEN 'f' THEN 'FUNCTION'
      WHEN 'p' THEN 'PROCEDURE'
      WHEN 'a' THEN 'AGGREGATE'
      WHEN 'w' THEN 'WINDOW_FUNCTION'
      ELSE p.prokind::text
    END AS routine_kind,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
    CASE WHEN p.prokind = 'p' THEN NULL ELSE pg_catalog.pg_get_function_result(p.oid) END AS return_type,
    p.prosecdef AS is_security_definer,
    p.provolatile::text AS volatility,
    COALESCE(p.proconfig, ARRAY[]::text[]) AS proconfig,
    p.proowner,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
    (p.proacl IS NOT NULL) AS has_explicit_proacl,
    COALESCE(p.proacl::text[], ARRAY[]::text[]) AS raw_proacl,
    CASE
      WHEN p.prokind IN ('f', 'p') THEN pg_catalog.pg_get_functiondef(p.oid)
      ELSE NULL
    END AS routine_definition
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
),
routine_acl_entries AS (
  SELECT
    rb.proc_oid,
    pg_catalog.pg_get_userbyid(acl.grantor) AS grantor,
    acl.grantee::bigint AS grantee_oid,
    CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(acl.grantee) END AS grantee,
    acl.privilege_type,
    acl.is_grantable
  FROM routine_base rb
  CROSS JOIN LATERAL pg_catalog.aclexplode(
    COALESCE(
      (SELECT p2.proacl FROM pg_catalog.pg_proc p2 WHERE p2.oid = rb.proc_oid),
      pg_catalog.acldefault('f', rb.proowner)
    )
  ) AS acl
),
routine_grants_grouped AS (
  SELECT
    rae.proc_oid,
    jsonb_agg(
      jsonb_build_object(
        'grantor', rae.grantor,
        'grantee_oid', rae.grantee_oid,
        'grantee', rae.grantee,
        'privilege_type', rae.privilege_type,
        'is_grantable', rae.is_grantable
      )
      ORDER BY rae.grantee, rae.grantor, rae.privilege_type
    ) AS acl_entries,
    string_agg(
      format(
        'GRANT %s ON %s %I.%I(%s) TO %s%s;',
        rae.privilege_type,
        CASE WHEN rb.prokind = 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
        rb.schema_name,
        rb.routine_name,
        rb.identity_args,
        CASE WHEN rae.grantee_oid = 0 THEN 'PUBLIC' ELSE quote_ident(rae.grantee) END,
        CASE WHEN rae.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
      ),
      ' '
      ORDER BY rae.grantee, rae.privilege_type
    ) AS grants_ddl
  FROM routine_acl_entries rae
  JOIN routine_base rb ON rb.proc_oid = rae.proc_oid
  GROUP BY rae.proc_oid, rb.prokind, rb.schema_name, rb.routine_name, rb.identity_args
),
public_routines AS (
  SELECT
    rb.schema_name,
    rb.routine_name,
    rb.prokind,
    rb.routine_kind,
    rb.identity_args,
    rb.return_type,
    rb.is_security_definer,
    rb.volatility,
    rb.proconfig,
    rb.owner_name,
    rb.has_explicit_proacl,
    rb.raw_proacl,
    COALESCE(rgg.acl_entries, '[]'::jsonb) AS explicit_or_default_acl_entries,
    rb.routine_definition,
    (
      rb.routine_definition IS NOT NULL
      AND rb.routine_definition ~* '(eyJ[A-Za-z0-9_-]{20,}|service_role\s*[:=]|apikey\s*[:=]|bearer\s+[A-Za-z0-9._-]{12,}|password\s*[:=]|secret\s*[:=]|ultramsg|resend_|vault\.decrypted_secrets)'
    ) AS contains_potential_secret_indicator,
    format(
      'ALTER %s %I.%I(%s) OWNER TO %I;',
      CASE rb.prokind
        WHEN 'p' THEN 'PROCEDURE'
        WHEN 'a' THEN 'AGGREGATE'
        ELSE 'FUNCTION'
      END,
      rb.schema_name,
      rb.routine_name,
      rb.identity_args,
      rb.owner_name
    ) AS restore_owner_ddl,
    CASE
      WHEN rb.prokind IN ('f', 'p', 'a', 'w') THEN format(
        'REVOKE ALL PRIVILEGES ON %s %I.%I(%s) FROM PUBLIC, anon, authenticated, service_role;%s',
        CASE WHEN rb.prokind = 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
        rb.schema_name,
        rb.routine_name,
        rb.identity_args,
        CASE WHEN rgg.grants_ddl IS NOT NULL THEN ' ' || rgg.grants_ddl ELSE '' END
      )
      ELSE NULL
    END AS restore_routine_acl_ddl
  FROM routine_base rb
  LEFT JOIN routine_grants_grouped rgg ON rgg.proc_oid = rb.proc_oid
  ORDER BY rb.routine_name, rb.identity_args
),
active_triggers AS (
  SELECT
    ns.nspname AS table_schema,
    cls.relname AS table_name,
    tg.tgname AS trigger_name,
    tg.tgenabled::text AS tgenabled,
    pg_catalog.pg_get_triggerdef(tg.oid, true) AS trigger_definition
  FROM pg_catalog.pg_trigger tg
  JOIN pg_catalog.pg_class cls ON cls.oid = tg.tgrelid
  JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
  WHERE NOT tg.tgisinternal
    AND (
      ns.nspname = 'public'
      OR (ns.nspname = 'auth' AND cls.relname = 'users')
    )
  ORDER BY ns.nspname, cls.relname, tg.tgname
),
storage_buckets_meta AS (
  SELECT
    b.id,
    b.name,
    b.public,
    b.file_size_limit,
    b.allowed_mime_types,
    b.avif_autodetection,
    b.created_at,
    b.updated_at,
    format(
      'UPDATE storage.buckets SET public = %L, file_size_limit = %s, allowed_mime_types = %s, avif_autodetection = %L WHERE id = %L;',
      b.public,
      COALESCE(b.file_size_limit::text, 'NULL'),
      COALESCE(quote_literal(b.allowed_mime_types::text) || '::text[]', 'NULL'),
      COALESCE(b.avif_autodetection, false),
      b.id
    ) AS restore_bucket_ddl
  FROM storage.buckets b
  ORDER BY b.id
),
security_warnings AS (
  SELECT
    EXISTS (
      SELECT 1
      FROM pg_catalog.pg_trigger tg
      JOIN pg_catalog.pg_class c ON c.oid = tg.tgrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = 'leaves'
        AND tg.tgname = 'on_leave_approved_delete_shifts'
        AND NOT tg.tgisinternal
    ) AS has_dangerous_leave_trigger,
    (to_regprocedure('public.delete_shifts_on_approved_leave()') IS NOT NULL) AS has_dangerous_leave_trigger_fn,
    (to_regclass('supabase_migrations.schema_migrations') IS NOT NULL) AS has_schema_migrations_table,
    COALESCE(
      (
        SELECT ARRAY_AGG(pr.schema_name || '.' || pr.routine_name || '(' || pr.identity_args || ')')
        FROM public_routines pr
        WHERE pr.contains_potential_secret_indicator
      ),
      ARRAY[]::text[]
    ) AS routines_with_potential_secrets,
    'PROHIBIDO incorporar este archivo JSON de respaldo en GitHub o repositorios publicos.' AS repository_warning
)
SELECT jsonb_build_object(
  'backup_generated_at_utc', now() AT TIME ZONE 'UTC',
  'phase', '1A.0_PRE_INTERVENTION_METADATA_BACKUP_V3',
  'executing_db_user', current_user,
  'security_warnings', (SELECT to_jsonb(w) FROM security_warnings w),
  'storage_buckets', COALESCE((SELECT jsonb_agg(to_jsonb(b)) FROM storage_buckets_meta b), '[]'::jsonb),
  'rls_relations', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM rls_relations t), '[]'::jsonb),
  'active_policies', COALESCE((SELECT jsonb_agg(to_jsonb(p)) FROM active_policies p), '[]'::jsonb),
  'table_grants', COALESCE((SELECT jsonb_agg(to_jsonb(g)) FROM table_grants g), '[]'::jsonb),
  'column_grants', COALESCE((SELECT jsonb_agg(to_jsonb(cg)) FROM column_grants cg), '[]'::jsonb),
  'sequence_grants', COALESCE((SELECT jsonb_agg(to_jsonb(sg)) FROM sequence_grants sg), '[]'::jsonb),
  'default_privileges', COALESCE((SELECT jsonb_agg(to_jsonb(dp)) FROM default_privileges dp), '[]'::jsonb),
  'watched_default_acl_scopes', COALESCE((SELECT jsonb_agg(to_jsonb(ws)) FROM watched_default_acl_scopes ws), '[]'::jsonb),
  'public_routines', COALESCE((SELECT jsonb_agg(to_jsonb(pr)) FROM public_routines pr), '[]'::jsonb),
  'active_triggers', COALESCE((SELECT jsonb_agg(to_jsonb(tr)) FROM active_triggers tr), '[]'::jsonb)
) AS phase1a0_metadata_backup;

COMMIT;
