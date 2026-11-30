/**
 * Auditoría estática (solo lectura) de consultas ejecutadas con cliente de USUARIO (sujetas a RLS):
 *  - cliente de navegador: createClient de '@/lib/supabase/client'
 *  - cliente de servidor con cookies: createClient de '@/lib/supabase/server'
 * Excluye clientes admin (service_role). Uso: node scripts/audit-user-level-queries.mjs [--json]
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.join(process.cwd(), 'src');
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === 'brain' || e.name === 'node_modules') continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
  }
})(SRC);

const results = [];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const importsClient = /from ['"]@\/lib\/supabase\/client['"]/.test(src);
  const importsServer = /from ['"]@\/lib\/supabase\/server['"]/.test(src);
  if (!importsClient && !importsServer) continue;
  const vars = new Map();
  const declRe = /(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?createClient\(\s*\)/g;
  let m;
  while ((m = declRe.exec(src))) vars.set(m[1], importsClient && !importsServer ? 'browser' : 'server-user');
  if (vars.size === 0) continue;
  const lines = src.split(/\r?\n/);
  const found = [];
  lines.forEach((line, i) => {
    for (const v of vars.keys()) {
      const re = new RegExp(`\\b${v}\\s*(?:\\n\\s*)?\\.from\\(\\s*['"](\\w+)['"]\\s*\\)`);
      const mm = line.match(re);
      if (mm) found.push({ line: i + 1, table: mm[1], via: vars.get(v) });
    }
    // patrón multilínea: "supabase\n .from('x')"
    const fm = line.match(/^\s*\.from\(\s*['"](\w+)['"]\s*\)/);
    if (fm && i > 0) {
      for (const v of vars.keys()) {
        if (new RegExp(`\\b${v}\\s*$`).test(lines[i - 1])) found.push({ line: i + 1, table: fm[1], via: vars.get(v) });
      }
    }
    const st = line.match(/\b(\w+)\s*\.storage\s*\.from\(\s*['"](\w+)['"]\s*\)/);
    if (st && vars.has(st[1])) found.push({ line: i + 1, table: `storage:${st[2]}`, via: vars.get(st[1]) });
  });
  if (found.length) results.push({ file: path.relative(process.cwd(), f).replaceAll('\\', '/'), queries: found });
}

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(results, null, 2));
} else {
  let total = 0;
  for (const r of results) {
    const tables = [...new Set(r.queries.map((q) => q.table))].join(', ');
    total += r.queries.length;
    console.log(`${r.file} [${r.queries[0].via}] (${r.queries.length}): ${tables}`);
  }
  console.log(`\nArchivos con consultas de usuario sujetas a RLS: ${results.length} | consultas: ${total}`);
}
