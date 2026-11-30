/**
 * Inventario clasificado de consultas con cliente de USUARIO (sujetas a RLS) frente a la matriz REAL de políticas.
 *
 * Entradas:  --policy <policy_matrix.json>   (generado por verify-phase1a-postgres-integration.mjs con HRM_POLICY_MATRIX_OUT)
 * Salidas:   --out-json <archivo> --out-md <archivo>
 * Uso:       node scripts/audit-rls-inventory.mjs --policy matrix.json --out-json inv.json --out-md inv.md
 *
 * Por consulta: archivo, función envolvente, módulo, tabla, operación, relaciones embebidas, roles consumidores
 * (guardia explícita de la función o, si no la hay, alcance de la ruta), veredicto por rol (ok / own / denied) y estado:
 *   OK       todos los roles alcanzables tienen acceso a la(s) tabla(s) con la operación
 *   PARCIAL  solo el rol USER accede a sus propias filas (política "own"): correcto para consultas del propio trabajador
 *   DEGRADADO un rol de gestión (SUPERVISOR/AIRPORT_ASSISTANT/SAFETY_OFFICER/HR) solo vería SUS filas: pierde la vista de equipo
 *   ROTO     algún rol alcanzable no tiene acceso (SELECT devolvería 0 filas; INSERT/UPDATE/DELETE fallarían/0 filas)
 *   MIGRADO  la consulta ya no usa el cliente de usuario sobre esa tabla (se detecta por marcador // rls-migrated)
 * Limitación: análisis estático (regex); no sustituye las pruebas con RLS real, que son el criterio de aceptación.
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const val = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const policyFile = val('--policy');
if (!policyFile) { console.error('Falta --policy <policy_matrix.json>'); process.exit(2); }
const POLICY = JSON.parse(fs.readFileSync(policyFile, 'utf8').replace(/^\uFEFF/, ''));
const ROLES = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'USER'];
const MGMT = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'];

// ---- permisos de src/lib/auth/roles.ts (parseo del literal; fuente única de verdad)
const rolesSrc = fs.readFileSync('src/lib/auth/roles.ts', 'utf8');
const PERMS = {};
for (const role of ROLES) {
  const m = rolesSrc.match(new RegExp(`\\n  ${role}: \\{([\\s\\S]*?)\\n  \\},`));
  PERMS[role] = {};
  if (m) for (const l of m[1].split('\n')) { const mm = l.match(/(\w+): (true|false)/); if (mm) PERMS[role][mm[1]] = mm[2] === 'true'; }
}
const rolesWithPerm = (perm) => ROLES.filter((r) => PERMS[r]?.[perm]);

const SRC = path.join(process.cwd(), 'src');
const files = [];
(function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === 'brain' || e.name === 'node_modules') continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(e.name)) files.push(p); } })(SRC);

function reach(rel) {
  // Alcance por RUTA y por el mapa de permisos de src/lib/auth/roles.ts (sin guardia explícita en la función)
  const any = (...perms) => ROLES.filter((r) => perms.some((p) => PERMS[r]?.[p]));
  if (/\(supervisor\)/.test(rel)) return { module: 'Aplicación Supervisor', roles: ['ADMIN', 'SUPERVISOR', 'AIRPORT_ASSISTANT'] };
  if (/\(worker\)/.test(rel)) return { module: 'Mi Turno / Trabajador', roles: ['USER'] }; // otros roles usan sus PROPIOS datos (política own)
  if (/\/settings\//.test(rel)) return { module: 'Configuración', roles: ['ADMIN', 'HR'] };
  if (/\/dashboard\/page/.test(rel)) return { module: 'Dashboard', roles: MGMT };
  if (/\/shifts\//.test(rel)) return { module: 'Turnos / Roster', roles: any('viewShifts', 'manageShifts') };
  if (/\/transport\//.test(rel) || /reports\/transport/.test(rel)) return { module: 'Transporte', roles: any('manageTransport', 'viewShifts') };
  if (/\/epp\//.test(rel)) return { module: 'EPP', roles: ['ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER'] };
  if (/\/personnel/.test(rel)) return { module: 'Personal', roles: any('viewPersonnel') };
  if (/\/leaves\//.test(rel)) return { module: 'Ausencias', roles: any('manageLeaves', 'approveLeaves') };
  if (/\/reports\//.test(rel)) return { module: 'Reportes', roles: any('viewReports') };
  if (/\/documents\//.test(rel)) return { module: 'Documentos', roles: any('manageDocuments') };
  if (/\/bonuses\//.test(rel)) return { module: 'Bonos', roles: any('viewReports') };
  if (/lib\/auth\//.test(rel)) return { module: 'Guardias de autenticación', roles: ROLES };
  if (/components|hooks/.test(rel)) return { module: 'Compartido (cliente)', roles: ROLES };
  return { module: 'Otros', roles: MGMT };
}
function allowed(role, table, op) {
  const t = POLICY.tables[table];
  if (!t || t.rls === false) return 'ok';
  const slot = t[op];
  if (!slot) return 'denied';
  if (slot.open || slot.roles.includes(role)) return 'ok';
  if (slot.own) return 'own';
  return 'denied';
}

const queries = [];
for (const f of files) {
  const rel = path.relative(process.cwd(), f).replaceAll('\\', '/');
  const src = fs.readFileSync(f, 'utf8');
  const importsClient = /from ['"]@\/lib\/supabase\/client['"]/.test(src);
  const importsServer = /from ['"]@\/lib\/supabase\/server['"]/.test(src);
  if (!importsClient && !importsServer) continue;
  const vars = new Set();
  for (const m of src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?createClient\(\s*\)/g)) vars.add(m[1]);
  if (!vars.size) continue;
  const lines = src.split(/\r?\n/);
  // funciones envolventes
  const fnStarts = [];
  lines.forEach((l, i) => {
    const m = l.match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+(\w+)/) || l.match(/^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(/);
    if (m) fnStarts.push({ name: m[1], line: i });
  });
  const fnOf = (i) => { let cur = null; for (const s of fnStarts) { if (s.line <= i) cur = s; else break; } return cur; };
  const fnBody = (i) => { const cur = fnOf(i); if (!cur) return ''; const idx = fnStarts.indexOf(cur); const end = idx + 1 < fnStarts.length ? fnStarts[idx + 1].line : lines.length; return lines.slice(cur.line, end).join('\n'); };
  const guardRoles = (body) => {
    let m = body.match(/requireActionAuth\(\s*\{([\s\S]*?)\}\s*\)/);
    if (m) {
      const r = m[1].match(/roles:\s*\[([^\]]*)\]/); if (r) return { roles: [...r[1].matchAll(/'(\w+)'/g)].map((x) => x[1]), via: 'requireActionAuth.roles' };
      const p = m[1].match(/permission:\s*'(\w+)'/); if (p) return { roles: rolesWithPerm(p[1]), via: `permission:${p[1]}` };
    }
    m = body.match(/requireApiAuth\(\s*\[([^\]]*)\]/); if (m) return { roles: [...m[1].matchAll(/'(\w+)'/g)].map((x) => x[1]), via: 'requireApiAuth' };
    if (/requireActionAuth\(\s*\)/.test(body)) return { roles: ROLES, via: 'requireActionAuth(sesión)' };
    return null;
  };

  const pushQ = (i, table, via) => {
    // cadena de la consulta: hasta el primer ';' al final de línea (máx. 40 líneas)
    let chain = '';
    for (let k = i; k < Math.min(lines.length, i + 40); k++) { chain += lines[k] + '\n'; if (/;\s*$/.test(lines[k]) && k > i) break; if (/;\s*$/.test(lines[k]) && /\.from\(/.test(lines[k])) break; }
    const opM = chain.match(/\.(insert|update|delete|upsert)\(/);
    const op = opM ? { insert: 'INSERT', update: 'UPDATE', delete: 'DELETE', upsert: 'INSERT' }[opM[1]] : 'SELECT';
    const embedded = new Set();
    if (op === 'SELECT') for (const m of chain.matchAll(/(?:(\w+):)?(\w+)(?:!\w+)?\(/g)) { const t = m[2]; if (t !== table && POLICY.tables[t]) embedded.add(t); }
    const fn = fnOf(i); const body = fnBody(i); const g = guardRoles(body); const r = reach(rel);
    const consumers = (g ? g.roles.filter((x) => ROLES.includes(x)) : r.roles).filter((x) => r.roles.includes(x) || /\.tsx?$/.test(rel) && r.module.startsWith('Compartido'));
    const consumersFinal = g ? g.roles.filter((x) => ROLES.includes(x)) : r.roles;
    const checks = [{ table, op }, ...[...embedded].map((t) => ({ table: t, op: 'SELECT' }))];
    const perRole = {};
    let status = 'OK';
    for (const role of consumersFinal) {
      const vs = checks.map((c) => allowed(role, c.table, c.op));
      perRole[role] = vs.includes('denied') ? 'denied' : vs.includes('own') ? 'own' : 'ok';
      if (perRole[role] === 'denied') status = 'ROTO';
      else if (perRole[role] === 'own' && role !== 'USER' && status !== 'ROTO') status = 'DEGRADADO';
      else if (perRole[role] === 'own' && status === 'OK') status = 'PARCIAL';
    }
    const migrated = /rls-migrated/.test(lines[i - 1] || '') || /rls-migrated/.test(lines[i] || '');
    queries.push({ file: rel, line: i + 1, fn: fn?.name || '(módulo)', module: r.module, via, table, op, embedded: [...embedded], guard: g ? g.via : `ruta:${r.module}`, consumers: consumersFinal, perRole, status: migrated ? 'MIGRADO' : status });
  };

  lines.forEach((line, i) => {
    for (const v of vars) {
      const m = line.match(new RegExp(`\\b${v}\\s*\\.from\\(\\s*['"](\\w+)['"]\\s*\\)`));
      if (m) pushQ(i, m[1], importsClient && !importsServer ? 'navegador' : 'servidor-usuario');
      const fm = line.match(/^\s*\.from\(\s*['"](\w+)['"]\s*\)/);
      if (fm && i > 0 && new RegExp(`\\b${v}\\s*$`).test(lines[i - 1])) pushQ(i, fm[1], importsClient && !importsServer ? 'navegador' : 'servidor-usuario');
    }
  });
}

const summary = {};
for (const q of queries) { const k = q.module; summary[k] ??= { archivos: new Set(), total: 0, OK: 0, PARCIAL: 0, DEGRADADO: 0, ROTO: 0, MIGRADO: 0 }; summary[k].archivos.add(q.file); summary[k].total++; summary[k][q.status]++; }
const fileSummary = {};
for (const q of queries) { fileSummary[q.file] ??= { module: q.module, total: 0, OK: 0, PARCIAL: 0, DEGRADADO: 0, ROTO: 0, MIGRADO: 0, tablesBroken: new Set(), rolesBroken: new Set() }; const s = fileSummary[q.file]; s.total++; s[q.status]++; if (q.status === 'ROTO' || q.status === 'DEGRADADO') { s.tablesBroken.add(q.table); q.embedded.forEach((e) => s.tablesBroken.add(e)); Object.entries(q.perRole).forEach(([r, v]) => (v === 'denied' || (v === 'own' && r !== 'USER')) && s.rolesBroken.add(r)); } }

const totals = { archivos: Object.keys(fileSummary).length, consultas: queries.length, OK: 0, PARCIAL: 0, DEGRADADO: 0, ROTO: 0, MIGRADO: 0 };
for (const q of queries) totals[q.status]++;
const outJson = val('--out-json'); const outMd = val('--out-md');
const j = { generated_at: new Date().toISOString(), policy_generated_at: POLICY.generated_at, totals, modules: Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, { ...v, archivos: v.archivos.size }])), files: Object.fromEntries(Object.entries(fileSummary).map(([k, v]) => [k, { ...v, tablesBroken: [...v.tablesBroken], rolesBroken: [...v.rolesBroken] }])), queries };
if (outJson) fs.writeFileSync(outJson, JSON.stringify(j, null, 2));
if (outMd) {
  const md = [];
  md.push('# Inventario de consultas con cliente de usuario frente a RLS (Fase 1A)', '', `Generado: ${j.generated_at} · matriz de políticas: ${POLICY.generated_at}`, '', '> Clasificación **estática** contra la matriz REAL de políticas (UP 1A.1). Criterio de aceptación: pruebas con RLS real, no este análisis.', '');
  md.push(`**Totales:** ${totals.archivos} archivos · ${totals.consultas} consultas · OK ${totals.OK} · PARCIAL ${totals.PARCIAL} · ROTO ${totals.ROTO} · MIGRADO ${totals.MIGRADO}`, '');
  md.push('## Por módulo', '', '| Módulo | Archivos | Consultas | OK | Parcial | Degradado | Roto | Migrado |', '| :--- | -: | -: | -: | -: | -: | -: | -: |');
  for (const [k, v] of Object.entries(j.modules).sort((a, b) => (b[1].ROTO + b[1].DEGRADADO) - (a[1].ROTO + a[1].DEGRADADO))) md.push(`| ${k} | ${v.archivos} | ${v.total} | ${v.OK} | ${v.PARCIAL} | ${v.DEGRADADO} | ${v.ROTO} | ${v.MIGRADO} |`);
  md.push('', '## Por archivo (solo con consultas ROTO o DEGRADADO)', '', '| Archivo | Módulo | Consultas | Roto | Degradado | Tablas afectadas | Roles afectados |', '| :--- | :--- | -: | -: | -: | :--- | :--- |');
  for (const [k, v] of Object.entries(j.files).filter(([, v]) => v.ROTO || v.PARCIAL).sort((a, b) => b[1].ROTO - a[1].ROTO)) md.push(`| \`${k}\` | ${v.module} | ${v.total} | ${v.ROTO} | ${v.PARCIAL} | ${v.tablesBroken.join(', ')} | ${v.rolesBroken.join(', ')} |`);
  md.push('', '## Detalle de consultas ROTO y DEGRADADO', '', '| Estado | Archivo:línea | Función | Op | Tabla (+embebidas) | Guardia | Roles afectados |', '| :-: | :--- | :--- | :-: | :--- | :--- | :--- |');
  for (const q of queries.filter((x) => x.status === 'ROTO')) md.push(`| \`${q.file}:${q.line}\` | ${q.fn} | ${q.op} | ${q.table}${q.embedded.length ? ' + ' + q.embedded.join(', ') : ''} | ${q.guard} | ${Object.entries(q.perRole).filter(([r, v]) => v === 'denied' || (v === 'own' && r !== 'USER')).map(([r]) => r).join(', ')} |`);
  fs.writeFileSync(outMd, md.join('\n') + '\n');
}
console.log(JSON.stringify(totals));
for (const [k, v] of Object.entries(j.modules).sort((a, b) => (b[1].ROTO + b[1].DEGRADADO) - (a[1].ROTO + a[1].DEGRADADO))) console.log(`${k.padEnd(28)} archivos=${v.archivos} consultas=${v.total} OK=${v.OK} PARCIAL=${v.PARCIAL} DEGRADADO=${v.DEGRADADO} ROTO=${v.ROTO} MIGRADO=${v.MIGRADO}`);
