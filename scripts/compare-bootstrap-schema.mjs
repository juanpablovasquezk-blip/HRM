/**
 * Compara columnas de public.* (bootstrap sintético) contra el catálogo OpenAPI de HRM productivo
 * (solo metadatos cacheados; no lee datos). Uso:
 *   TEST_DATABASE_URL=... node scripts/compare-bootstrap-schema.mjs <openapi.json>
 */
import fs from 'node:fs';
import postgres from 'postgres';

const url = process.env.TEST_DATABASE_URL;
const file = process.argv[2];
if (!url || !file) {
  console.error('Uso: TEST_DATABASE_URL=... node scripts/compare-bootstrap-schema.mjs <openapi.json>');
  process.exit(2);
}
const openapi = JSON.parse(fs.readFileSync(file, 'utf8'));
const defs = openapi.definitions || openapi.components?.schemas || {};
const sql = postgres(url, { max: 1 });
try {
  const rows = await sql`
    SELECT table_name, column_name, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name <> 'hrm_testing_marker'`;
  const fks = await sql`
    SELECT tc.table_name, kcu.column_name, ccu.table_name AS ref_table, ccu.column_name AS ref_col
    FROM information_schema.table_constraints tc
    JOIN information_schema.key_column_usage kcu ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
    JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.table_schema = 'public' AND tc.constraint_type = 'FOREIGN KEY'`;
  const have = new Map();
  const notNullHave = new Map();
  const defaultHave = new Map();
  for (const r of rows) {
    if (!have.has(r.table_name)) have.set(r.table_name, new Set());
    have.get(r.table_name).add(r.column_name);
    if (r.is_nullable === 'NO') notNullHave.set(`${r.table_name}.${r.column_name}`, true);
    if (r.column_default !== null) defaultHave.set(`${r.table_name}.${r.column_name}`, true);
  }
  const fkSet = new Set(fks.map((f) => `${f.table_name}.${f.column_name}->${f.ref_table}.${f.ref_col}`));
  const report = {
    missing_tables: [],
    missing_columns: {},
    extra_tables: [],
    tables_checked: 0,
    prod_not_null_total: 0,
    missing_not_null_count: 0,
    prod_fk_total: 0,
    missing_fk_count: 0,
    prod_default_total: 0,
    missing_default_count: 0,
  };
  for (const [table, def] of Object.entries(defs)) {
    const props = def.properties || {};
    const cols = Object.keys(props);
    if (cols.length === 0) continue;
    report.tables_checked++;
    if (!have.has(table)) { report.missing_tables.push(table); continue; }
    const missing = cols.filter((c) => !have.get(table).has(c));
    if (missing.length) report.missing_columns[table] = missing;
    for (const reqCol of (def.required || [])) {
      report.prod_not_null_total++;
      if (!notNullHave.has(`${table}.${reqCol}`)) report.missing_not_null_count++;
    }
    for (const [col, meta] of Object.entries(props)) {
      if (meta.default !== undefined && meta.default !== null) {
        report.prod_default_total++;
        if (!defaultHave.has(`${table}.${col}`)) report.missing_default_count++;
      }
      const m = String(meta.description || '').match(/<fk table='([^']+)' column='([^']+)'/);
      if (m) {
        report.prod_fk_total++;
        if (!fkSet.has(`${table}.${col}->${m[1]}.${m[2]}`)) report.missing_fk_count++;
      }
    }
  }
  for (const t of have.keys()) if (!defs[t]) report.extra_tables.push(t);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await sql.end();
}
