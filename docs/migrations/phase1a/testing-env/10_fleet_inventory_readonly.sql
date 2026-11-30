-- =============================================================================
-- FLEET_MANAGERT (pxtsmwxeyruabdottqnl) — INVENTARIO Y HUELLA DE INTEGRIDAD (SOLO LECTURA)
-- =============================================================================
-- Ejecutar MANUALMENTE en el SQL Editor del proyecto Fleet_Managert (NUNCA en HRM productivo).
-- Propósito: (1) inventariar todo lo que existe antes del respaldo y de la limpieza,
--            (2) generar conteos exactos y huellas md5 por tabla para verificar luego que el
--                respaldo restaurado es idéntico.
-- Garantías: transacción READ ONLY; solo catálogos y agregados (conteos y md5). No devuelve filas
--            de negocio, ni valores de Vault, ni contraseñas. El JSON resultante NO debe subirse a Git.
-- Exportar con "Copy as JSON" y guardarlo como fleet_inventory_pre_backup_YYYYMMDD.json
-- fuera del repositorio.
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

WITH
tables_public AS (
  SELECT
    c.oid,
    c.relname,
    c.relkind::text AS relkind,
    pg_catalog.pg_get_userbyid(c.relowner) AS owner_name,
    c.relrowsecurity AS rls_enabled,
    c.relforcerowsecurity AS rls_forced,
    c.reltuples::bigint AS estimated_rows,
    pg_catalog.pg_total_relation_size(c.oid) AS total_bytes,
    -- Conteo exacto sin exponer filas
    ((xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', n.nspname, c.relname), false, true, '')))[1])::text::bigint AS exact_rows,
    -- Huella de contenido: md5 del texto de todas las filas ordenado (tabla sin uso; volumen bajo)
    ((xpath('/row/h/text()', query_to_xml(format('SELECT coalesce(md5(string_agg(t::text, %L ORDER BY t::text)), %L) AS h FROM %I.%I AS t', '|', 'EMPTY', n.nspname, c.relname), false, true, '')))[1])::text AS content_md5
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  ORDER BY c.relname
),
schemas_nonsystem AS (
  SELECT nspname AS schema_name, pg_catalog.pg_get_userbyid(nspowner) AS owner_name
  FROM pg_catalog.pg_namespace
  WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
  ORDER BY nspname
),
ext AS (
  SELECT e.extname, e.extversion, n.nspname AS schema_name
  FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  ORDER BY e.extname
),
fn AS (
  SELECT p.proname, p.prokind::text AS prokind, pg_catalog.pg_get_function_identity_arguments(p.oid) AS args,
         p.prosecdef AS security_definer,
         EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') AS owned_by_extension
  FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
  ORDER BY p.proname
),
trg AS (
  SELECT ns.nspname AS table_schema, cls.relname AS table_name, tg.tgname AS trigger_name,
         pg_catalog.pg_get_triggerdef(tg.oid, true) AS definition
  FROM pg_catalog.pg_trigger tg
  JOIN pg_catalog.pg_class cls ON cls.oid = tg.tgrelid
  JOIN pg_catalog.pg_namespace ns ON ns.oid = cls.relnamespace
  WHERE NOT tg.tgisinternal AND (ns.nspname = 'public' OR (ns.nspname IN ('auth', 'storage')))
  ORDER BY ns.nspname, cls.relname, tg.tgname
),
pol AS (
  SELECT schemaname, tablename, policyname, cmd, roles::text[] AS roles
  FROM pg_catalog.pg_policies WHERE schemaname IN ('public', 'storage') ORDER BY 1, 2, 3
),
anon_exposure AS (
  SELECT table_name, ARRAY_AGG(privilege_type ORDER BY privilege_type) AS anon_privileges
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public' AND grantee = 'anon'
  GROUP BY table_name ORDER BY table_name
),
custom_roles AS (
  SELECT rolname, rolcanlogin, rolsuper, rolbypassrls
  FROM pg_catalog.pg_roles
  WHERE rolname NOT LIKE 'pg\_%' AND rolname NOT LIKE 'supabase%' AND rolname NOT IN
        ('postgres', 'anon', 'authenticated', 'service_role', 'authenticator', 'dashboard_user', 'pgbouncer', 'cli_login_postgres')
  ORDER BY rolname
),
publications AS (
  SELECT pubname, schemaname, tablename FROM pg_catalog.pg_publication_tables ORDER BY 1, 2, 3
),
counts AS (
  SELECT
    COALESCE((SELECT ((xpath('/row/c/text()', query_to_xml('SELECT count(*) AS c FROM auth.users', false, true, '')))[1])::text::int WHERE to_regclass('auth.users') IS NOT NULL), -1) AS auth_users,
    COALESCE((SELECT ((xpath('/row/c/text()', query_to_xml('SELECT count(*) AS c FROM storage.buckets', false, true, '')))[1])::text::int WHERE to_regclass('storage.buckets') IS NOT NULL), -1) AS storage_buckets,
    COALESCE((SELECT ((xpath('/row/c/text()', query_to_xml('SELECT count(*) AS c FROM storage.objects', false, true, '')))[1])::text::int WHERE to_regclass('storage.objects') IS NOT NULL), -1) AS storage_objects,
    COALESCE((SELECT ((xpath('/row/c/text()', query_to_xml('SELECT count(*) AS c FROM cron.job', false, true, '')))[1])::text::int WHERE to_regclass('cron.job') IS NOT NULL), -1) AS pg_cron_jobs,
    COALESCE((SELECT ((xpath('/row/c/text()', query_to_xml('SELECT count(*) AS c FROM vault.secrets', false, true, '')))[1])::text::int WHERE to_regclass('vault.secrets') IS NOT NULL), -1) AS vault_secrets_count_only,
    pg_catalog.pg_database_size(current_database()) AS database_bytes,
    version() AS pg_version
)
SELECT jsonb_build_object(
  'generated_at_utc', now() AT TIME ZONE 'UTC',
  'purpose', 'FLEET_PRE_BACKUP_INVENTORY (no contiene filas de negocio; NO subir a Git)',
  'counts', (SELECT to_jsonb(c) FROM counts c),
  'public_tables', COALESCE((SELECT jsonb_agg(to_jsonb(t) - 'oid') FROM tables_public t), '[]'::jsonb),
  'schemas', COALESCE((SELECT jsonb_agg(to_jsonb(s)) FROM schemas_nonsystem s), '[]'::jsonb),
  'extensions', COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM ext e), '[]'::jsonb),
  'public_functions', COALESCE((SELECT jsonb_agg(to_jsonb(f)) FROM fn f), '[]'::jsonb),
  'triggers', COALESCE((SELECT jsonb_agg(to_jsonb(t)) FROM trg t), '[]'::jsonb),
  'policies', COALESCE((SELECT jsonb_agg(to_jsonb(p)) FROM pol p), '[]'::jsonb),
  'anon_table_privileges', COALESCE((SELECT jsonb_agg(to_jsonb(a)) FROM anon_exposure a), '[]'::jsonb),
  'custom_roles', COALESCE((SELECT jsonb_agg(to_jsonb(r)) FROM custom_roles r), '[]'::jsonb),
  'publications', COALESCE((SELECT jsonb_agg(to_jsonb(p)) FROM publications p), '[]'::jsonb)
) AS fleet_inventory;

COMMIT;
