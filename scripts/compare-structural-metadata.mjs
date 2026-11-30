/**
 * Contraste estructural HRM Testing (o PostgreSQL local) vs METADATOS de producción (sin datos).
 *
 * Uso:
 *   TEST_DATABASE_URL=... AUTHORIZED_HRM_TESTING_REFS=pxtsmwxeyruabdottqnl|local \
 *   node scripts/compare-structural-metadata.mjs --prod C:\Respaldos\HRM\prod_structural_metadata.json [--emit-sql out.sql] [--out report.json]
 *
 * - El JSON de producción se genera con docs/migrations/phase1a/testing-env/16_prod_structural_metadata_readonly.sql
 *   (solo lectura, solo catálogos; ejecutado manualmente por el usuario en producción).
 * - Este script SOLO se conecta al destino de pruebas autorizado y es de solo lectura.
 * - --emit-sql genera DDL ADITIVO para REVISIÓN (no lo aplica). Orden: columnas/tipos, defaults, PK/UNIQUE, índices,
 *   CHECK, FK, NOT NULL (al final, pueden fallar si hay NULL en datos sintéticos). Triggers/funciones/políticas: manual.
 */
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

const args = process.argv.slice(2);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const prodFile = val('--prod');
const emitSql = val('--emit-sql');
const outFile = val('--out');
const url = process.env.TEST_DATABASE_URL;
const refs = (process.env.AUTHORIZED_HRM_TESTING_REFS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

if (!prodFile || !url) {
  console.error('Uso: TEST_DATABASE_URL=... AUTHORIZED_HRM_TESTING_REFS=... node scripts/compare-structural-metadata.mjs --prod <json> [--emit-sql out.sql] [--out report.json]');
  process.exit(2);
}
const u = new URL(url);
const host = u.hostname.toLowerCase();
const poolerRef = decodeURIComponent(u.username).toLowerCase().match(/^postgres\.([a-z0-9-]+)$/)?.[1];
const dbRef = host.match(/^db\.([a-z0-9-]+)\.supabase\.co$/)?.[1];
const target = poolerRef || dbRef || (['127.0.0.1', 'localhost', '::1'].includes(host) ? 'local' : null);
if (!target || !refs.includes(target)) {
  console.error(`[ABORTADO] Destino no autorizado (${target || host}). Autorizados: ${refs.join(', ') || '(ninguno)'}`);
  process.exit(3);
}

const prod = JSON.parse(fs.readFileSync(prodFile, 'utf8').replace(/^\uFEFF/, ''));
const prodMeta = Array.isArray(prod) ? (prod[0].structural_metadata ?? prod[0]) : (prod.structural_metadata ?? prod);

const sqlText = fs.readFileSync(path.join(process.cwd(), 'docs', 'migrations', 'phase1a', 'testing-env', '16_prod_structural_metadata_readonly.sql'), 'utf8')
  .replace(/^\s*BEGIN TRANSACTION READ ONLY;\s*/m, '').replace(/\s*COMMIT;\s*$/m, '');

const sql = postgres(url, { max: 1, onnotice: () => {}, ssl: !['127.0.0.1', 'localhost', '::1'].includes(host) && process.env.PGSSLROOTCERT && fs.existsSync(process.env.PGSSLROOTCERT) ? { ca: fs.readFileSync(process.env.PGSSLROOTCERT, 'utf8'), rejectUnauthorized: true } : undefined });
let testMeta;
try {
  testMeta = await sql.begin('read only', async (tx) => (await tx.unsafe(sqlText))[0].structural_metadata);
} finally {
  await sql.end();
}

const norm = (s) => (s == null ? s : String(s).replace(/\s+/g, ' ').trim());
const SECTIONS = {
  columns: (r) => `${r.table}.${r.column}`,
  constraints: (r) => `${r.table}:${r.type}:${r.name}`,
  indexes: (r) => `${r.table}:${r.name}`,
  triggers: (r) => `${r.table}:${r.name}`,
  functions: (r) => `${r.name}(${r.args})`,
  policies: (r) => `${r.table}:${r.name}`,
  rls: (r) => r.table,
  table_privileges: (r) => `${r.table}:${r.grantee}`,
  enums: (r) => r.name,
};
const COMPARE = {
  columns: (p, t) => [['tipo', norm(p.type), norm(t.type)], ['NOT NULL', p.not_null, t.not_null], ['DEFAULT', norm(p.default), norm(t.default)]],
  constraints: (p, t) => [['definición', norm(p.definition), norm(t.definition)]],
  indexes: (p, t) => [['definición', norm(p.definition), norm(t.definition)]],
  triggers: (p, t) => [['definición', norm(p.definition), norm(t.definition)]],
  functions: (p, t) => [['md5 definición', p.definition_md5, t.definition_md5], ['SECURITY DEFINER', p.security_definer, t.security_definer]],
  policies: (p, t) => [['cmd', p.cmd, t.cmd], ['roles', (p.roles || []).join(','), (t.roles || []).join(',')], ['USING', norm(p.using), norm(t.using)], ['CHECK', norm(p.with_check), norm(t.with_check)]],
  rls: (p, t) => [['habilitado', p.enabled, t.enabled], ['forzado', p.forced, t.forced]],
  table_privileges: (p, t) => [['privilegios', (p.privileges || []).join(','), (t.privileges || []).join(',')]],
  enums: (p, t) => [['etiquetas', (p.labels || []).join(','), (t.labels || []).join(',')]],
};

const isPhase1aOrTestingKey = (section, key) => {
  if (/^hrm_testing_marker\b/.test(key)) return true;
  if (['columns', 'constraints', 'indexes', 'rls', 'table_privileges'].includes(section) && /^(account_security_state|security_audit_logs)\b/.test(key)) return true;
  if (section === 'functions' && /^(current_app_role|current_personnel_id|enforce_users_role_security|is_confidential_hr_or_medical_document|get_operational_|get_dashboard_|get_report_|get_supervisor_|get_transport_pickup_addresses|register_epp_|return_epp_|delete_epp_|handle_new_user)[a-z0-9_]*\(/.test(key)) return true;
  if (section === 'triggers' && /^users:trg_enforce_users_role_security$/.test(key)) return true;
  if (section === 'policies') return true; // políticas antiguas de prod reemplazadas deliberadamente por 1A.1
  if (section === 'rls') return true; // tablas habilitadas con RLS por 1A.1
  if (section === 'table_privileges' && /:anon$/.test(key)) return true; // privilegios de anon revocados deliberadamente por 1A.1
  if (section === 'table_privileges') return true;
  return false;
};

const report = { target, generated_at: new Date().toISOString(), summary: {}, details: {}, classified: { expected_phase1a_or_testing: {}, real_incompatibilities: {} } };
for (const [section, keyFn] of Object.entries(SECTIONS)) {
  const P = new Map((prodMeta[section] || []).map((r) => [keyFn(r), r]));
  const T = new Map((testMeta[section] || []).map((r) => [keyFn(r), r]));
  const missing = [...P.keys()].filter((k) => !T.has(k));
  const extra = [...T.keys()].filter((k) => !P.has(k));
  const different = [];
  for (const [k, p] of P) {
    const t = T.get(k);
    if (!t) continue;
    const diffs = COMPARE[section](p, t).filter(([, a, b]) => a !== b).map(([what, a, b]) => `${what}: prod=${JSON.stringify(a)} test=${JSON.stringify(b)}`);
    if (diffs.length) different.push({ key: k, diffs });
  }
  const expMissing = missing.filter((k) => isPhase1aOrTestingKey(section, k));
  const realMissing = missing.filter((k) => !isPhase1aOrTestingKey(section, k));
  const expExtra = extra.filter((k) => isPhase1aOrTestingKey(section, k));
  const realExtra = extra.filter((k) => !isPhase1aOrTestingKey(section, k));
  const expDiff = different.filter((x) => isPhase1aOrTestingKey(section, x.key));
  const realDiff = different.filter((x) => !isPhase1aOrTestingKey(section, x.key));
  report.summary[section] = { prod: P.size, test: T.size, real_missing: realMissing.length, phase1a_missing: expMissing.length, real_extra: realExtra.length, phase1a_extra: expExtra.length, real_different: realDiff.length };
  report.details[section] = { missing, extra, different };
  report.classified.expected_phase1a_or_testing[section] = { missing: expMissing, extra: expExtra, different: expDiff };
  report.classified.real_incompatibilities[section] = { missing_in_test: realMissing, extra_in_test: realExtra, different: realDiff };
}

console.log(`Contraste estructural contra ${target} (solo metadatos; distingue Fase 1A aplicada en Testing vs incompatibilidades reales)`);
console.table(report.summary);
for (const [section, r] of Object.entries(report.classified.real_incompatibilities)) {
  if (r.missing_in_test.length) console.log(`  [REAL - falta en testing] [${section}] (${r.missing_in_test.length}): ${r.missing_in_test.slice(0, 6).join('; ')}${r.missing_in_test.length > 6 ? ' …' : ''}`);
  if (r.extra_in_test.length) console.log(`  [REAL - extra en testing] [${section}] (${r.extra_in_test.length}): ${r.extra_in_test.slice(0, 6).join('; ')}${r.extra_in_test.length > 6 ? ' …' : ''}`);
  if (r.different.length) console.log(`  [REAL - distinto] [${section}] (${r.different.length}): ${r.different.slice(0, 4).map((x) => `${x.key} {${x.diffs.join(' | ')}}`).join('; ')}${r.different.length > 4 ? ' …' : ''}`);
}
if (outFile) fs.writeFileSync(outFile, JSON.stringify(report, null, 2));

if (emitSql) {
  const q = (id) => `"${String(id).replace(/"/g, '""')}"`;
  const out = [
    '-- DDL ADITIVO PARA REVISIÓN (generado por compare-structural-metadata.mjs). NO se aplica automáticamente.',
    '-- Aplicar SOLO en HRM Testing/local, en una transacción, tras revisar. Triggers/funciones/políticas: manual.',
    'BEGIN;',
  ];
  const prodRows = (s) => new Map((prodMeta[s] || []).map((r) => [SECTIONS[s](r), r]));
  const col = prodRows('columns'), con = prodRows('constraints'), idx = prodRows('indexes');
  const d = report.details;
  // 1) columnas faltantes y tipo/default
  // Columnas faltantes: el DEFAULT va en el ADD COLUMN para que PostgreSQL rellene las filas existentes antes de un posible NOT NULL
  for (const k of d.columns.missing) { const r = col.get(k); out.push(`ALTER TABLE public.${q(r.table)} ADD COLUMN IF NOT EXISTS ${q(r.column)} ${r.type}${r.default ? ' DEFAULT ' + r.default : ''};`); }
  for (const x of d.columns.different) { const r = col.get(x.key); if (x.diffs.some((s) => s.startsWith('DEFAULT'))) out.push(r.default ? `ALTER TABLE public.${q(r.table)} ALTER COLUMN ${q(r.column)} SET DEFAULT ${r.default};` : `ALTER TABLE public.${q(r.table)} ALTER COLUMN ${q(r.column)} DROP DEFAULT;`); }
  // 2) PK/UNIQUE -> índices -> CHECK -> FK
  const ORDER = { p: 0, u: 1, c: 3, f: 4 };
  const missingCons = d.constraints.missing.map((k) => con.get(k)).sort((a, b) => ORDER[a.type] - ORDER[b.type]);
  for (const r of missingCons.filter((r) => r.type === 'p' || r.type === 'u')) out.push(`ALTER TABLE public.${q(r.table)} ADD CONSTRAINT ${q(r.name)} ${r.definition};`);
  for (const k of d.indexes.missing) { const r = idx.get(k); if (!r.primary && !missingCons.some((c) => c.name === r.name)) out.push(`${r.definition.replace('CREATE INDEX', 'CREATE INDEX IF NOT EXISTS').replace('CREATE UNIQUE INDEX', 'CREATE UNIQUE INDEX IF NOT EXISTS')};`); }
  for (const r of missingCons.filter((r) => r.type === 'c')) out.push(`ALTER TABLE public.${q(r.table)} ADD CONSTRAINT ${q(r.name)} ${r.definition};`);
  for (const r of missingCons.filter((r) => r.type === 'f')) out.push(`ALTER TABLE public.${q(r.table)} ADD CONSTRAINT ${q(r.name)} ${r.definition};`);
  // 3) NOT NULL al final (pueden fallar con datos sintéticos NULL)
  for (const key of [...d.columns.missing, ...d.columns.different.map((x) => x.key)]) { const r = col.get(key); if (r?.not_null) out.push(`ALTER TABLE public.${q(r.table)} ALTER COLUMN ${q(r.column)} SET NOT NULL;`); }
  out.push('COMMIT;');
  fs.writeFileSync(emitSql, out.join('\n') + '\n');
  console.log(`DDL aditivo para revisión escrito en ${emitSql} (${out.length - 3} sentencias)`);
}
