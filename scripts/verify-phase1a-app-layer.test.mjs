/**
 * HRM — Pruebas de la capa de aplicación de Fase 1A (importan los módulos TypeScript REALES de src/).
 *
 * Tipo de prueba (diferenciado):
 *   [UNITARIA]  funciones puras reales: parseStorageRef, issueSignedUrl (con dependencias simuladas), account-security-core.
 *   [FUENTE]    guardias de regresión sobre el código fuente (no ejecutan la app; impiden reintroducir malas prácticas).
 * La integración real con PostgreSQL/RLS del mismo núcleo está en scripts/verify-phase1a-postgres-integration.mjs (paso 7B).
 *
 * Ejecutar: node scripts/verify-phase1a-app-layer.test.mjs   (Node >= 22.18: ejecuta .ts por eliminación de tipos)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const core = await import(pathToFileURL(path.join(ROOT, 'src/lib/storage/signed-url-core.ts')).href);
const acct = await import(pathToFileURL(path.join(ROOT, 'src/lib/auth/account-security-core.ts')).href);
const { parseStorageRef, issueSignedUrl, privateFileHref, PRIVATE_FILE_KINDS, SIGNED_URL_TTL_DOCUMENT_SECONDS, SIGNED_URL_TTL_OPERATIONAL_SECONDS } = core;

const UUID = '11111111-2222-4333-8444-555555555555';

// ---------------------------------------------------------------- [UNITARIA] parseStorageRef
test('[UNITARIA] parseStorageRef: ruta relativa, URL pública/firmada histórica y rechazos', () => {
  assert.deepEqual(parseStorageRef('p-a/tica.pdf'), { bucket: 'documents', path: 'p-a/tica.pdf' });
  assert.deepEqual(
    parseStorageRef('https://abc.supabase.co/storage/v1/object/public/documents/p-a/tica%20final.pdf'),
    { bucket: 'documents', path: 'p-a/tica final.pdf' },
    'URL pública histórica con %20'
  );
  assert.deepEqual(
    parseStorageRef('https://abc.supabase.co/storage/v1/object/sign/documents/riohs/x/a.pdf?token=zzz'),
    { bucket: 'documents', path: 'riohs/x/a.pdf' },
    'URL firmada histórica (el token se descarta)'
  );
  assert.deepEqual(
    parseStorageRef('https://abc.supabase.co/storage/v1/object/public/media/roster_shares/a.png'),
    { bucket: 'media', path: 'roster_shares/a.png' }
  );
  for (const bad of [null, undefined, '', '   ', '/etc/passwd', '../x.pdf', 'a/../../b.pdf', 'a//b.pdf', 'a\\b.pdf',
    'https://evil.example.com/file.pdf', 'https://abc.supabase.co/rest/v1/documents', 'a/%2e%2e/b.pdf', 'a/%zz.pdf', 'x'.repeat(600)]) {
    assert.equal(parseStorageRef(bad), null, `debe rechazar ${JSON.stringify(bad)?.slice(0, 40)}`);
  }
});

test('[UNITARIA] privateFileHref no contiene secretos y escapa parámetros', () => {
  const href = privateFileHref('personnel_document', UUID);
  assert.equal(href, `/api/documents/signed-url?kind=personnel_document&id=${UUID}`);
  assert.ok(!/token|sb_secret|apikey/i.test(href));
});

test('[UNITARIA] TTL: documentos 300 s, capturas operacionales 600 s', () => {
  assert.equal(SIGNED_URL_TTL_DOCUMENT_SECONDS, 300);
  assert.equal(SIGNED_URL_TTL_OPERATIONAL_SECONDS, 600);
});

// ---------------------------------------------------------------- [UNITARIA] issueSignedUrl
function makeDeps(overrides = {}) {
  const calls = { fetch: [], sign: [] };
  const deps = {
    getSessionUserId: async () => 'user-1',
    isPasswordChangePending: async () => false,
    fetchRowAsUser: async (table, column, id) => { calls.fetch.push({ table, column, id }); return { value: 'p-a/tica.pdf' }; },
    createSignedUrl: async (bucket, p, ttl) => { calls.sign.push({ bucket, path: p, ttl }); return `https://signed.example/${bucket}/${p}?token=T`; },
    ...overrides,
  };
  return { deps, calls };
}

test('[UNITARIA] issueSignedUrl: entradas inválidas -> 400 sin tocar BD ni Storage', async () => {
  for (const input of [{ kind: 'documents', id: UUID }, { kind: '__proto__', id: UUID }, { kind: 'constructor', id: UUID },
    { kind: 42, id: UUID }, { kind: 'personnel_document', id: 'no-uuid' }, { kind: 'personnel_document', id: `${UUID}' OR 1=1` },
    { kind: 'personnel_document' }, {}]) {
    const { deps, calls } = makeDeps();
    const r = await issueSignedUrl(deps, input);
    assert.equal(r.ok, false);
    assert.equal(r.status, 400, JSON.stringify(input));
    assert.equal(calls.fetch.length + calls.sign.length, 0);
  }
});

test('[UNITARIA] issueSignedUrl: anónimo -> 401; contraseña pendiente -> 403; sin permiso/inexistente -> 404 (sin firmar)', async () => {
  let { deps, calls } = makeDeps({ getSessionUserId: async () => null });
  let r = await issueSignedUrl(deps, { kind: 'personnel_document', id: UUID });
  assert.deepEqual([r.ok, r.status], [false, 401]);
  assert.equal(calls.fetch.length + calls.sign.length, 0, 'anónimo no consulta ni firma');

  ({ deps, calls } = makeDeps({ isPasswordChangePending: async () => true }));
  r = await issueSignedUrl(deps, { kind: 'personnel_document', id: UUID });
  assert.deepEqual([r.ok, r.status], [false, 403]);
  assert.equal(calls.fetch.length + calls.sign.length, 0, 'cuenta con cambio pendiente no consulta ni firma');

  ({ deps, calls } = makeDeps({ fetchRowAsUser: async () => null }));
  r = await issueSignedUrl(deps, { kind: 'personnel_document', id: UUID });
  assert.deepEqual([r.ok, r.status], [false, 404]);
  assert.equal(calls.sign.length, 0, 'RLS oculta la fila => no se firma');
});

test('[UNITARIA] issueSignedUrl: solo bucket documents; media/histórico privado nunca se firma', async () => {
  const { deps, calls } = makeDeps({
    fetchRowAsUser: async () => ({ value: 'https://abc.supabase.co/storage/v1/object/public/media/roster_shares/a.png' }),
  });
  const r = await issueSignedUrl(deps, { kind: 'personnel_document', id: UUID });
  assert.deepEqual([r.ok, r.status], [false, 403]);
  assert.equal(calls.sign.length, 0);

  const bad = makeDeps({ fetchRowAsUser: async () => ({ value: 'https://evil.example.com/x.pdf' }) });
  const r2 = await issueSignedUrl(bad.deps, { kind: 'personnel_document', id: UUID });
  assert.deepEqual([r2.ok, r2.status], [false, 422]);
  const nul = makeDeps({ fetchRowAsUser: async () => ({ value: null }) });
  assert.equal((await issueSignedUrl(nul.deps, { kind: 'personnel_document', id: UUID })).status, 422);
});

test('[UNITARIA] issueSignedUrl: éxito firma con TTL 300 s y consulta solo tabla/columna de la lista blanca', async () => {
  for (const [kind, cfg] of Object.entries(PRIVATE_FILE_KINDS)) {
    const { deps, calls } = makeDeps();
    const r = await issueSignedUrl(deps, { kind, id: UUID });
    assert.equal(r.ok, true, kind);
    assert.equal(r.expiresIn, 300);
    assert.deepEqual(calls.fetch, [{ table: cfg.table, column: cfg.column, id: UUID }]);
    assert.deepEqual(calls.sign, [{ bucket: 'documents', path: 'p-a/tica.pdf', ttl: 300 }]);
  }
  const fail = makeDeps({ createSignedUrl: async () => null });
  assert.equal((await issueSignedUrl(fail.deps, { kind: 'personnel_document', id: UUID })).status, 500);
});

// ---------------------------------------------------------------- [UNITARIA] account-security-core
test('[UNITARIA] contraseña temporal: caducidad exacta 24 h (cumple CHECK chk_temp_password_max_24h) y detección de tabla ausente', () => {
  const now = new Date('2026-12-01T10:00:00.000Z');
  const row = acct.buildTemporaryPasswordRow({ userId: 'u1', issuedBy: 'admin', issuedByRole: 'ADMIN', now });
  assert.equal(row.must_change_password, true);
  const issued = Date.parse(row.temp_password_issued_at);
  const expires = Date.parse(row.temp_password_expires_at);
  assert.ok(expires <= issued + 24 * 3600 * 1000, 'expira como máximo a las 24 h');
  assert.equal(expires - issued, 24 * 3600 * 1000);
  assert.equal(row.password_changed_at, null);
  assert.equal(acct.isMissingRelationError({ code: '42P01' }), true);
  assert.equal(acct.isMissingRelationError({ code: 'PGRST205', message: 'x' }), true);
  assert.equal(acct.isMissingRelationError({ code: '42501', message: 'permission denied' }), false);
  assert.equal(acct.isMissingRelationError(null), false);
});

// ---------------------------------------------------------------- [FUENTE] guardias de regresión
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '')).join('\n');

test('[FUENTE] ningún código de src/ autoriza con user_metadata.role (campo editable por el usuario)', () => {
  const offenders = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'brain') walk(p); continue; }
      if (!/\.(ts|tsx)$/.test(e.name)) continue;
      const code = stripComments(fs.readFileSync(p, 'utf8'));
      // Lecturas de rol desde metadata (se permite ESCRIBIR metadata: user_metadata: { role })
      if (/user_metadata\??\.role|user_metadata\?*\.\[?['"]role/.test(code)) offenders.push(path.relative(ROOT, p));
    }
  })(path.join(ROOT, 'src'));
  assert.deepEqual(offenders, [], 'lecturas de user_metadata.role encontradas');
});

test('[FUENTE] proxy y login: el rol sale de public.users y la cuenta temporal se resuelve en servidor', () => {
  const proxy = stripComments(read('src/lib/supabase/middleware.ts'));
  const login = stripComments(read('src/app/(auth)/login/page.tsx'));
  assert.doesNotMatch(proxy, /user_metadata/, 'el proxy no puede leer user_metadata');
  assert.doesNotMatch(login, /user_metadata/, 'el login no puede leer user_metadata');
  assert.match(proxy, /from\('users'\)\.select\('role'\)/);
  assert.match(proxy, /passwordChangePending/);
  assert.doesNotMatch(login, /\.from\('personnel'\)/, 'el login no consulta personnel desde el navegador');
});

test('[FUENTE] cambio obligatorio: guardias de acciones/API deniegan y /reset-password queda permitido sin bloqueo circular', () => {
  const ag = read('src/lib/auth/action-guard.ts');
  const pg = read('src/lib/auth/api-guard.ts');
  const proxy = read('src/lib/supabase/middleware.ts');
  const reset = read('src/app/(auth)/reset-password/actions.ts');
  assert.match(ag, /isPasswordChangePending/);
  assert.match(pg, /isPasswordChangePending/);
  assert.match(proxy, /!pathname\.startsWith\('\/reset-password'\)/, 'el proxy permite el procedimiento de cambio');
  assert.doesNotMatch(reset.replace(/\/\*[\s\S]*?\*\//g, ''), /requireActionAuth/, 'el cambio de contraseña no puede exigir la guardia que bloquea al usuario pendiente');
  assert.match(reset, /auth\.updateUser\(\{ password: newPassword \}\)/);
  assert.match(reset, /clearPasswordChangeRequirement/);
});

test('[FUENTE] publicación diaria e individual: URL firmada operacional (600 s), no persistida ni devuelta al navegador', () => {
  const daily = read('src/app/(dashboard)/shifts/daily/publish-actions.ts');
  const indiv = read('src/app/(dashboard)/reports/individual-roster/actions.ts');
  assert.doesNotMatch(daily, /getPublicUrl/);
  assert.match(daily, /createSignedUrl\(fileName, SIGNED_URL_TTL_OPERATIONAL_SECONDS\)/);
  assert.doesNotMatch(daily, /return\s*\{[^}]*publicUrl|signedUrl\s*[,}]\s*\}/s, 'no se devuelve la URL al navegador');
  assert.match(indiv, /createSignedUrl\(fileName, SIGNED_URL_TTL_OPERATIONAL_SECONDS\)/);
  assert.doesNotMatch(indiv, /7200/);
});

test('[FUENTE] material institucional: bucket institutional-media sin host productivo hardcodeado', () => {
  const modal = read('src/components/personnel/mass-media-modal.tsx');
  assert.match(modal, /institutional-media\/Guia_App\.mp4/);
  assert.doesNotMatch(modal, /pvcjaxqcgiqlhjxkpbuk/);
  assert.doesNotMatch(modal, /object\/public\/media\//);
});

test('[FUENTE] RIOHS por correo descarga con Storage API (no fetch a URL pública) y la UI no enlaza file_url directo', () => {
  const email = read('src/app/api/riohs/send-email/route.ts');
  assert.doesNotMatch(email, /fetch\(riohsDoc\.file_url\)/);
  assert.match(email, /storage\.from\(riohsRef\.bucket\)\.download\(riohsRef\.path\)/);
  const offenders = [];
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'brain') walk(p); continue; }
      if (!/\.tsx$/.test(e.name)) continue;
      const s = fs.readFileSync(p, 'utf8');
      if (/href=\{\s*(?:[\w.?]+\.)?(file_url|receipt_file_url|signed_form_url|auth_signed_file_url|reception_signed_file_url|signedUrl)\s*\}/.test(s)) offenders.push(path.relative(ROOT, p));
    }
  })(path.join(ROOT, 'src'));
  assert.deepEqual(offenders, [], 'enlaces directos a archivos privados en UI');
});

test('[FUENTE] la ruta del endpoint existe y delega la autorización en RLS (cliente de usuario) antes de firmar con service_role', () => {
  const route = read('src/app/api/documents/signed-url/route.ts');
  assert.match(route, /await createClient\(\)/);
  assert.match(route, /userClient\.from\(table\)\.select\(column\)\.eq\('id', id\)/);
  assert.match(route, /admin\.storage\.from\(bucket\)\.createSignedUrl\(path, ttlSeconds\)/);
  assert.match(route, /no-store/);
  assert.doesNotMatch(route, /console\.(log|error)\([^)]*signedUrl/, 'no se registra la URL firmada');
});

// ---------------------------------------------------------------- [UNITARIA] vencimiento efectivo de contraseña temporal
test('[UNITARIA] contraseña temporal: estado none/pending/expired con reloj simulado y falla cerrada', () => {
  const issued = new Date('2026-01-10T10:00:00Z');
  const row = acct.buildTemporaryPasswordRow({ userId: 'u', issuedBy: 'a', issuedByRole: 'ADMIN', now: issued });
  const at = (h) => new Date(issued.getTime() + h * 3600_000);
  assert.equal(acct.evaluatePasswordChangeStatus(null), 'none');
  assert.equal(acct.evaluatePasswordChangeStatus({ must_change_password: false, temp_password_expires_at: row.temp_password_expires_at }), 'none');
  assert.equal(acct.evaluatePasswordChangeStatus(row, at(0)), 'pending');
  assert.equal(acct.evaluatePasswordChangeStatus(row, at(23.99)), 'pending');
  assert.equal(acct.evaluatePasswordChangeStatus(row, at(24)), 'expired', 'en el instante exacto ya venció');
  assert.equal(acct.evaluatePasswordChangeStatus(row, at(72)), 'expired');
  assert.equal(acct.evaluatePasswordChangeStatus({ must_change_password: true, temp_password_expires_at: null }), 'expired');
  assert.equal(acct.evaluatePasswordChangeStatus({ must_change_password: true, temp_password_expires_at: 'basura' }), 'expired');
});

test('[UNITARIA] credencial temporal vencida NO completa el cambio; enlace de recuperación sí', () => {
  const pwOnly = [{ method: 'password', timestamp: 1 }];
  const recovery = [{ method: 'recovery', timestamp: 1 }];
  assert.equal(acct.canCompletePasswordChange('pending', pwOnly), true);
  assert.equal(acct.canCompletePasswordChange('none', pwOnly), true);
  assert.equal(acct.canCompletePasswordChange('expired', pwOnly), false);
  assert.equal(acct.canCompletePasswordChange('expired', undefined), false);
  assert.equal(acct.canCompletePasswordChange('expired', null), false);
  assert.equal(acct.canCompletePasswordChange('expired', recovery), true);
  assert.equal(acct.canCompletePasswordChange('expired', [{ method: 'otp' }]), false, 'OTP ordinario no equivale a recuperación de contraseña');
  assert.equal(acct.canCompletePasswordChange('expired', [{ method: 'magiclink' }]), false, 'magiclink ordinario no equivale a recuperación de contraseña');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwt = `${b64({ alg: 'none' })}.${b64({ amr: recovery })}.sig`;
  assert.equal(acct.canCompletePasswordChange('expired', acct.decodeJwtAmr(jwt)), true);
  assert.equal(acct.decodeJwtAmr('no-es-un-jwt'), null);
});

test('[FUENTE] vencimiento aplicado en login y en cambio de contraseña + invalidación de otras sesiones', () => {
  const rp = fs.readFileSync(path.join(ROOT, 'src/app/(auth)/reset-password/actions.ts'), 'utf8');
  const lg = fs.readFileSync(path.join(ROOT, 'src/app/(auth)/login/actions.ts'), 'utf8');
  assert.match(rp, /getPasswordChangeStatus/); assert.match(rp, /canCompletePasswordChange/);
  assert.match(rp, /signOut\(\s*\{\s*scope:\s*'others'\s*\}\s*\)/);
  assert.ok(rp.indexOf("status === 'expired'") < rp.indexOf('auth.updateUser'), 'la verificación precede al cambio de contraseña');
  assert.match(lg, /temp_password_expired/);
});

test('[FUENTE] excepción MARCELA eliminada por completo de src/ y permisos funcionales aprobados respetados', () => {
  const srcFiles = [];
  (function walkDir(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'brain') walkDir(p); continue; }
      if (/\.(ts|tsx)$/.test(e.name)) srcFiles.push(p);
    }
  })(path.join(ROOT, 'src'));
  for (const file of srcFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!/MARCELA|isMarcela/i.test(content), `referencia residual a MARCELA en ${path.relative(ROOT, file)}`);
  }
  const roles = fs.readFileSync(path.join(ROOT, 'src/lib/auth/roles.ts'), 'utf8');
  const supBlock = roles.match(/SUPERVISOR:\s*\{([\s\S]*?)\n\s*\},/)?.[1] || '';
  assert.match(supBlock, /approveLeaves:\s*false/);
  assert.match(supBlock, /manageLeaves:\s*false/);
  for (const rel of ['src/app/(dashboard)/reports/geovictoria/actions.ts', 'src/app/(dashboard)/reports/geovictoria-permisos/actions.ts']) {
    const c = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(!/permission:\s*'viewReports'/.test(c), `${rel} no debe usar viewReports (exclusivo ADMIN/HR)`);
  }
});

test('[UNITARIA] fallback pre-1A.1 no se activa ante error de permisos (42501) ni errores genéricos', async () => {
  const pers = await import(pathToFileURL(path.join(ROOT, 'src/lib/operational/personnel.ts')).href);
  assert.equal(pers.isMissingFunctionError({ code: '42501', message: 'permission denied' }), false);
  assert.equal(pers.isMissingFunctionError({ code: '42501', message: 'No autorizado' }), false);
  assert.equal(pers.isMissingFunctionError({ code: 'XX000', message: 'relation personnel does not exist' }), false);
  assert.equal(pers.isMissingFunctionError({ code: '42883', message: 'function public.get_operational_personnel(boolean) does not exist' }), true);
  assert.equal(pers.isMissingFunctionError({ code: 'PGRST202', message: 'Could not find the function' }), true);
});

test('[REGRESIÓN] scripts de sesión remota [S] no usan process.exit() tras operaciones HTTP/async y storage-verified-copy cierra limpio', async () => {
  const { execFileSync } = await import('node:child_process');
  const http = await import('node:http');
  const { createClient } = await import('@supabase/supabase-js');
  const { copyVerified } = await import(pathToFileURL(path.join(ROOT, 'scripts/lib/storage-verified-copy.mjs')).href);

  // 1) Ninguno de los scripts de [S] usa process.exit() dentro de main() o tras abrir red
  const prep = fs.readFileSync(path.join(ROOT, 'scripts/prepare-institutional-media.mjs'), 'utf8');
  assert.ok(!/process\.exit\s*\(/.test(prep), 'prepare-institutional-media.mjs debe usar process.exitCode + return');
  const rem = fs.readFileSync(path.join(ROOT, 'scripts/verify-hrm-testing-remote-app.mjs'), 'utf8');
  const afterAdmin = rem.slice(rem.indexOf('createClient('));
  assert.ok(!/process\.exit\s*\(/.test(afterAdmin), 'verify-hrm-testing-remote-app.mjs no debe usar process.exit() tras crear cliente HTTP');
  const pg = fs.readFileSync(path.join(ROOT, 'scripts/verify-phase1a-postgres-integration.mjs'), 'utf8');
  assert.ok(!/main\(\)\.catch[\s\S]*process\.exit\s*\(/.test(pg), 'verify-phase1a-postgres-integration.mjs debe usar process.exitCode en catch');

  // 2) Barrera anti-producción de prepare-institutional-media.mjs intacta (sale con != 0)
  assert.throws(() => execFileSync(process.execPath, ['scripts/prepare-institutional-media.mjs', '--project-ref', 'pvcjaxqcgiqlhjxkpbuk'], {
    env: { ...process.env, SUPABASE_URL: 'https://pvcjaxqcgiqlhjxkpbuk.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_dummy' },
    stdio: 'pipe',
  }));

  // 3) Prueba controlada de copyVerified sobre servidor HTTP local simulando Guia_App.mp4 sintético (25 bytes)
  const payload = Buffer.alloc(25, 'G');
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ Key: 'institutional-media/Guia_App.mp4' })); return; }
    res.setHeader('Content-Type', 'video/mp4'); res.end(payload);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const sb = createClient(`http://127.0.0.1:${srv.address().port}`, 'sb_secret_dummy', { auth: { autoRefreshToken: false, persistSession: false } });
    const res = await copyVerified(sb, { srcBucket: 'media', srcPath: 'Guia_App.mp4', dstBucket: 'institutional-media', dstPath: 'Guia_App.mp4', contentType: 'video/mp4' });
    assert.equal(res.bytes, 25);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});
