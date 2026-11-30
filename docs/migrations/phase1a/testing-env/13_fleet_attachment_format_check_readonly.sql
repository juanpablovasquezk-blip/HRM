-- =============================================================================
-- FLEET_MANAGERT (pxtsmwxeyruabdottqnl) — CLASIFICACIÓN DE FORMATO DE ADJUNTOS (SOLO LECTURA)
-- =============================================================================
-- Ejecutar MANUALMENTE en el SQL Editor de Fleet_Managert.
-- Clasifica únicamente por conteos y longitud máxima los 123 registros detectados
-- en las 5 columnas de archivos, SIN extraer contenido, rutas, nombres ni datos personales.
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

WITH targets(table_name, column_name) AS (
  VALUES
    ('vehicle_documents', 'file_url'),
    ('vehicles', 'photo_url'),
    ('maintenance_records', 'file_url'),
    ('preventive_maintenance_attachments', 'file_url'),
    ('work_order_attachments', 'file_url')
),
stats AS (
  SELECT
    t.table_name,
    t.column_name,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I IS NOT NULL AND btrim(%I) <> %L',
      t.table_name, t.column_name, t.column_name, ''
    ), false, true, '')))[1])::text::bigint AS total_non_empty,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE btrim(%I) ~* %L',
      t.table_name, t.column_name, '^data:[a-z0-9.+-]+/[a-z0-9.+-]+;base64,'
    ), false, true, '')))[1])::text::bigint AS data_uri_base64_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE btrim(%I) ~ %L AND NOT (btrim(%I) ~* %L) AND length(btrim(%I)) > 200',
      t.table_name, t.column_name, '^[A-Za-z0-9+/=[:space:]]+$', t.column_name, '^data:', t.column_name
    ), false, true, '')))[1])::text::bigint AS raw_base64_candidate_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I IS NOT NULL AND btrim(%I) <> %L AND btrim(%I) LIKE %L AND NOT (btrim(%I) ~* %L)',
      t.table_name, t.column_name, t.column_name, '', t.column_name, '%/%', t.column_name, '^data:'
    ), false, true, '')))[1])::text::bigint AS relative_path_with_slash_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT COALESCE(max(length(btrim(%I))), 0) AS n FROM public.%I WHERE %I IS NOT NULL',
      t.column_name, t.table_name, t.column_name
    ), false, true, '')))[1])::text::bigint AS max_length_chars
  FROM targets t
)
SELECT
  table_name,
  column_name,
  total_non_empty,
  data_uri_base64_count,
  raw_base64_candidate_count,
  relative_path_with_slash_count,
  (total_non_empty - data_uri_base64_count - raw_base64_candidate_count - relative_path_with_slash_count) AS other_short_text_count,
  max_length_chars
FROM stats
ORDER BY total_non_empty DESC, table_name;

COMMIT;
