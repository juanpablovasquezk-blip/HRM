-- =============================================================================
-- HRM — METADATOS ESTRUCTURALES (SOLO LECTURA, SIN DATOS) — contraste de fidelidad HRM Testing vs producción
-- =============================================================================
-- Seguro de ejecutar en producción: BEGIN TRANSACTION READ ONLY; solo catálogos de sistema (pg_catalog).
-- NO lee filas de ninguna tabla de negocio. NO incluye cuerpos de funciones (solo md5 de su definición).
-- Salida: UNA fila con un JSON (Copy as JSON / psql -t -A). Guardar FUERA del repositorio, p. ej.
--   C:\Respaldos\HRM\prod_structural_metadata_<fecha>.json
-- Uso del JSON: node scripts/compare-structural-metadata.mjs --prod <archivo.json> [--emit-sql salida.sql]
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

SELECT jsonb_build_object(
  'generated_at_utc', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'pg_version', version(),

  'columns', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table', c.relname, 'column', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
      'not_null', a.attnotnull, 'default', pg_get_expr(d.adbin, d.adrelid),
      'identity', NULLIF(a.attidentity::text, ''), 'generated', NULLIF(a.attgenerated::text, '')
    ) ORDER BY c.relname, a.attnum)
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
  ), '[]'::jsonb),

  'constraints', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table', c.relname, 'name', con.conname, 'type', con.contype::text,
      'definition', pg_get_constraintdef(con.oid, true)
    ) ORDER BY c.relname, con.contype, con.conname)
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND con.contype IN ('p', 'u', 'f', 'c')
  ), '[]'::jsonb),

  'indexes', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table', t.relname, 'name', i.relname, 'unique', ix.indisunique, 'primary', ix.indisprimary,
      'definition', pg_get_indexdef(ix.indexrelid)
    ) ORDER BY t.relname, i.relname)
    FROM pg_index ix
    JOIN pg_class i ON i.oid = ix.indexrelid
    JOIN pg_class t ON t.oid = ix.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
  ), '[]'::jsonb),

  'triggers', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table', c.relname, 'name', tg.tgname, 'definition', pg_get_triggerdef(tg.oid, true)
    ) ORDER BY c.relname, tg.tgname)
    FROM pg_trigger tg
    JOIN pg_class c ON c.oid = tg.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND NOT tg.tgisinternal
  ), '[]'::jsonb),

  'functions', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'name', p.proname, 'args', pg_get_function_identity_arguments(p.oid), 'kind', p.prokind::text,
      'security_definer', p.prosecdef, 'definition_md5', CASE WHEN p.prokind IN ('f', 'p') THEN md5(pg_get_functiondef(p.oid)) END
    ) ORDER BY p.proname, pg_get_function_identity_arguments(p.oid))
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  ), '[]'::jsonb),

  'policies', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'table', pol.tablename, 'name', pol.policyname, 'cmd', pol.cmd, 'permissive', pol.permissive,
      'roles', pol.roles::text[], 'using', pol.qual, 'with_check', pol.with_check
    ) ORDER BY pol.tablename, pol.policyname)
    FROM pg_policies pol WHERE pol.schemaname = 'public'
  ), '[]'::jsonb),

  'rls', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('table', c.relname, 'enabled', c.relrowsecurity, 'forced', c.relforcerowsecurity) ORDER BY c.relname)
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  ), '[]'::jsonb),

  'table_privileges', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('table', t.table_name, 'grantee', t.grantee, 'privileges', t.privs) ORDER BY t.table_name, t.grantee)
    FROM (
      SELECT c.relname AS table_name,
             CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee,
             array_agg(acl.privilege_type ORDER BY acl.privilege_type) AS privs
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) acl
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      GROUP BY c.relname, acl.grantee
    ) t
  ), '[]'::jsonb),

  'enums', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('name', t.typname, 'labels', (SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)) ORDER BY t.typname)
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype = 'e'
  ), '[]'::jsonb)
) AS structural_metadata;

COMMIT;
