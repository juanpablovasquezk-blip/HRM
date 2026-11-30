-- =============================================================================
-- FLEET_MANAGERT (pxtsmwxeyruabdottqnl) — CLASIFICACIÓN DE REFERENCIAS EXTERNAS (SOLO LECTURA)
-- =============================================================================
-- Ejecutar MANUALMENTE en el SQL Editor de Fleet_Managert.
-- Devuelve únicamente: tabla, columna, cantidad de referencias y conteo por proveedor conocido.
-- NO extrae URLs, dominios personalizados, rutas ni datos personales.
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

WITH text_cols AS (
  SELECT c.relname AS table_name, a.attname AS column_name
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND a.attnum > 0
    AND NOT a.attisdropped
    AND t.typname IN ('text', 'varchar', 'bpchar', 'json', 'jsonb')
),
stats AS (
  SELECT
    tc.table_name,
    tc.column_name,
    (tc.column_name ~* '(url|file|archivo|doc|adjunto|path|ruta|link|pdf|img|foto|comprobante|factura)') AS is_attachment_col,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I IS NOT NULL AND btrim(%I::text) <> %L',
      tc.table_name, tc.column_name, tc.column_name, ''
    ), false, true, '')))[1])::text::bigint AS non_empty_rows,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L',
      tc.table_name, tc.column_name, 'drive\.google\.com|docs\.google\.com'
    ), false, true, '')))[1])::text::bigint AS google_drive_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L',
      tc.table_name, tc.column_name, 'onedrive\.live\.com|1drv\.ms'
    ), false, true, '')))[1])::text::bigint AS onedrive_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L',
      tc.table_name, tc.column_name, 'sharepoint\.com'
    ), false, true, '')))[1])::text::bigint AS sharepoint_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L',
      tc.table_name, tc.column_name, 'dropbox\.com'
    ), false, true, '')))[1])::text::bigint AS dropbox_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L',
      tc.table_name, tc.column_name, '(^s3://|\.s3[.-]|amazonaws\.com)'
    ), false, true, '')))[1])::text::bigint AS s3_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L',
      tc.table_name, tc.column_name, 'supabase\.co/storage/v1|/storage/v1/object'
    ), false, true, '')))[1])::text::bigint AS supabase_storage_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I::text ~* %L AND NOT (%I::text ~* %L)',
      tc.table_name, tc.column_name, 'https?://|s3://|gs://', tc.column_name,
      'drive\.google\.com|docs\.google\.com|onedrive\.live\.com|1drv\.ms|sharepoint\.com|dropbox\.com|(^s3://|\.s3[.-]|amazonaws\.com)|supabase\.co/storage/v1|/storage/v1/object'
    ), false, true, '')))[1])::text::bigint AS other_url_count,
    ((xpath('/row/n/text()', query_to_xml(format(
      'SELECT count(*) AS n FROM public.%I WHERE %I IS NOT NULL AND btrim(%I::text) <> %L AND NOT (%I::text ~* %L)',
      tc.table_name, tc.column_name, tc.column_name, '', tc.column_name, 'https?://|s3://|gs://|/storage/v1/object'
    ), false, true, '')))[1])::text::bigint AS relative_candidate_count
  FROM text_cols tc
)
SELECT
  table_name,
  column_name,
  (google_drive_count + onedrive_count + sharepoint_count + dropbox_count + s3_count + supabase_storage_count + other_url_count +
    CASE WHEN is_attachment_col THEN relative_candidate_count ELSE 0 END) AS total_references,
  google_drive_count,
  onedrive_count,
  sharepoint_count,
  dropbox_count,
  s3_count,
  supabase_storage_count,
  other_url_count,
  CASE WHEN is_attachment_col THEN relative_candidate_count ELSE 0 END AS relative_path_count
FROM stats
WHERE (google_drive_count + onedrive_count + sharepoint_count + dropbox_count + s3_count + supabase_storage_count + other_url_count) > 0
   OR (is_attachment_col AND non_empty_rows > 0)
ORDER BY total_references DESC, table_name, column_name;

COMMIT;
