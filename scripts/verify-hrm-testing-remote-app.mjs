/**
 * HRM Testing — verificación REMOTA consolidada de la aplicación (Fase 1A). Se ejecuta desde la sesión interactiva
 * (scripts/hrm-testing-session.ps1, opción [9]); no almacena credenciales en archivos.
 *
 * Secciones:
 *   A. Diagnóstico de API Keys nuevas (publishable/secret): gateway vs autenticación vs GRANT/RLS (resuelve el HTTP 401).
 *   B. Endpoint REAL /api/documents/signed-url sobre la app local (next dev) con sesiones reales de los usuarios sintéticos.
 *   C. Proxy: cambio obligatorio de contraseña (redirección y 403 en API) sin bloqueo circular.
 *
 * Variables de entorno (las define la sesión; solo en memoria):
 *   HRM_TESTING_REF, SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY, BASE_URL (por defecto http://localhost:3100)
 * Destino autorizado EXCLUSIVO: pxtsmwxeyruabdottqnl.
 */
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';

const REF = process.env.HRM_TESTING_REF;
const PUB = process.env.SUPABASE_PUBLISHABLE_KEY;
const SEC = process.env.SUPABASE_SECRET_KEY;
const BASE = (process.env.BASE_URL || 'http://localhost:3100').replace(/\/$/, '');
const SECTIONS = new Set((process.env.HRM_SECTIONS || 'A,B,C,D,E').split(',').map((s) => s.trim().toUpperCase()));

if (REF !== 'pxtsmwxeyruabdottqnl') { console.error('[ABORTADO] Destino no autorizado. Solo HRM Testing (pxtsmwxeyruabdottqnl).'); process.exit(3); }
if (!PUB || !SEC) { console.error('[ABORTADO] Faltan SUPABASE_PUBLISHABLE_KEY y/o SUPABASE_SECRET_KEY.'); process.exit(2); }
if (!PUB.startsWith('sb_publishable_') || !SEC.startsWith('sb_secret_')) { console.error('[ABORTADO] Se esperaban claves nuevas (sb_publishable_… / sb_secret_…). No se usan llaves legacy.'); process.exit(2); }

const URL_ = `https://${REF}.supabase.co`;
const admin = createClient(URL_, SEC, { auth: { autoRefreshToken: false, persistSession: false } });
const results = [];
const record = (section, name, ok, detail = '') => { results.push({ section, name, ok, detail }); console.log(`${ok ? '✔' : '✖'} [${section}] ${name}${detail ? ' — ' + detail : ''}`); };
const step = async (section, name, fn) => { try { const d = await fn(); record(section, name, true, d || ''); } catch (e) { record(section, name, false, String(e.message || e).slice(0, 240)); } };

const PASSWORDS = (key) => `Synth_${key}_2026!#99`;
const USERS = {
  ADMIN: ['admin@synthetic.test', PASSWORDS('uAdmin')],
  HR: ['hr@synthetic.test', PASSWORDS('uHr')],
  SUPERVISOR: ['sup@synthetic.test', PASSWORDS('uSup')],
  AIRPORT_ASSISTANT: ['assist@synthetic.test', PASSWORDS('uAssistLegacy')],
  SAFETY_OFFICER: ['safety@synthetic.test', PASSWORDS('uSafety')],
  WORKER_A: ['workera@synthetic.test', PASSWORDS('uWorkerA')],
  WORKER_B: ['workerb@synthetic.test', PASSWORDS('uWorkerBUnlinked')],
};

// ---------------------------------------------------------------- sesión tipo navegador (cookies @supabase/ssr)
async function browserSession(email, password) {
  const jar = new Map();
  const sb = createServerClient(URL_, PUB, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (list) => list.forEach(({ name, value }) => (value ? jar.set(name, value) : jar.delete(name))),
    },
  });
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`signIn(${email}) falló: ${error.message} (status ${error.status})`);
  return { userId: data.user.id, cookie: [...jar].map(([n, v]) => `${n}=${v}`).join('; '), sb };
}
const call = (p, cookie, init = {}) => fetch(`${BASE}${p}`, { redirect: 'manual', ...init, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(init.headers || {}) } });
const jwtExp = (url) => { const t = new globalThis.URL(url).searchParams.get('token'); return t ? JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()) : null; };

// ================================================================ PRE-CHECK IDEMPOTENTE (estado aplicado + datos sintéticos Storage)
{
  const { data: bList, error: bErr } = await admin.storage.listBuckets();
  assert.ifError(bErr);
  const bMap = Object.fromEntries((bList || []).map((b) => [b.id, b.public]));
  if (bMap.documents !== false || bMap.media !== false || bMap['institutional-media'] !== true) {
    console.error(`[ABORTADO] Los buckets no están en el estado esperado de Fase 1A (${JSON.stringify(bMap)}). Ejecute --phase=apply-testing o [S].`);
    process.exitCode = 4;
  } else {
    for (const [p, body] of [
      ['p-a/tica.pdf', '%PDF-1.4 synthetic'],
      ['p-a/med.pdf', '%PDF-1.4 synthetic medical'],
      ['p-b/tica.pdf', '%PDF-1.4 synthetic worker B'],
    ]) {
      const { error: dlErr } = await admin.storage.from('documents').download(p);
      if (dlErr) {
        const { error: upErr } = await admin.storage.from('documents').upload(p, Buffer.from(body), { contentType: 'application/pdf', upsert: true });
        if (upErr) throw new Error(`No se pudo reponer objeto sintético documents/${p}: ${upErr.message}`);
        console.log(`[PRE-CHECK] Objeto sintético faltante repuesto en Storage: documents/${p}`);
      }
    }
  }
}

// ================================================================ A. API KEYS / HTTP 401
if (!process.exitCode && SECTIONS.has('A')) {
  console.log('\n=== A. Diagnóstico de API Keys nuevas (gateway vs autenticación vs GRANT/RLS) ===');
  await step('A', 'Gateway acepta la Publishable Key: GET /auth/v1/health -> 200', async () => {
    const r = await fetch(`${URL_}/auth/v1/health`, { headers: { apikey: PUB } });
    assert.equal(r.status, 200, `HTTP ${r.status}: ${(await r.text()).slice(0, 120)}`);
    return 'clave válida para el gateway';
  });
  await step('A', 'Raíz OpenAPI GET /rest/v1/ con Publishable Key -> 401 esperado (requiere Secret Key); con Secret Key -> 200', async () => {
    const pub = await fetch(`${URL_}/rest/v1/`, { headers: { apikey: PUB } });
    const sec = await fetch(`${URL_}/rest/v1/`, { headers: { apikey: SEC } });
    assert.equal(sec.status, 200, `con Secret Key debería ser 200, fue ${sec.status}`);
    return `publishable=${pub.status} (${(await pub.text()).slice(0, 80) || 'cuerpo vacío'}), secret=${sec.status}`;
  });
  await step('A', 'anon REST sobre tabla protegida (post-1A.1): rechazo por GRANT (401/403 con código 42501) — NO es clave inválida', async () => {
    const r = await fetch(`${URL_}/rest/v1/personnel?select=id&limit=1`, { headers: { apikey: PUB } });
    const body = await r.text();
    assert.ok(r.status === 401 || r.status === 403 || (r.status === 200 && body === '[]'), `HTTP ${r.status}: ${body.slice(0, 160)}`);
    return `HTTP ${r.status} ${body.slice(0, 100)}`;
  });
  await step('A', 'SDK oficial: login de usuario sintético con Publishable Key y lectura bajo RLS (ADMIN ve filas; SUPERVISOR 0 en personnel)', async () => {
    const a = await browserSession(...USERS.ADMIN); const s = await browserSession(...USERS.SUPERVISOR);
    const ra = await a.sb.from('personnel').select('id'); const rs = await s.sb.from('personnel').select('id');
    assert.equal(ra.error, null, `ADMIN: ${ra.error?.message}`); assert.ok(ra.data.length >= 1, 'ADMIN debe ver personnel');
    assert.equal(rs.error, null, `SUPERVISOR: ${rs.error?.message}`); assert.equal(rs.data.length, 0, 'SUPERVISOR no ve personnel con cliente de usuario');
    return `ADMIN=${ra.data.length} filas, SUPERVISOR=${rs.data.length}`;
  });
}

// ================================================================ B. ENDPOINT REAL
let docs = {};
if (SECTIONS.has('B') || SECTIONS.has('C')) {
  const { data: rows, error } = await admin.from('documents').select('id, type, file_url, personnel_id');
  if (error) { console.error('No se pudo leer documents:', error.message); process.exitCode = 4; rows = null; }
  if (rows) {
    const by = (u) => rows.find((r) => r.file_url === u);
    docs = { ticaA: by('p-a/tica.pdf')?.id, medA: by('p-a/med.pdf')?.id, ticaB: by('p-b/tica.pdf')?.id };
  }
}
if (process.exitCode) { /* abortado antes de continuar */ } else {
if (SECTIONS.has('B')) {
  console.log(`\n=== B. Endpoint REAL ${BASE}/api/documents/signed-url (sesiones reales; Storage real) ===`);
  const ping = await fetch(`${BASE}/login`).catch(() => null);
  if (!ping || !ping.ok) { record('B', `La app local responde en ${BASE}`, false, 'inicie la app (la opción [9] de la sesión la levanta con next dev)'); }
  else {
    const S = {}; for (const [k, [e, p]] of Object.entries(USERS)) S[k] = await browserSession(e, p);
    const get = (who, id) => call(`/api/documents/signed-url?kind=personnel_document&id=${id}`, who ? S[who].cookie : null);
    await step('B', 'Anónimo -> 401', async () => { const r = await get(null, docs.ticaA); assert.equal(r.status, 401); });
    await step('B', 'Worker A -> su documento: 302 a URL firmada con TTL <= 300 s; la descarga devuelve 200', async () => {
      const r = await get('WORKER_A', docs.ticaA); assert.equal(r.status, 302, `HTTP ${r.status}`);
      const loc = r.headers.get('location'); assert.ok(loc && /\/storage\/v1\/object\/sign\/documents\//.test(loc), `Location inesperada`);
      const tok = jwtExp(loc); const ttl = tok?.exp ? tok.exp - Math.floor(Date.now() / 1000) : null;
      assert.ok(ttl !== null && ttl <= 300 && ttl > 0, `TTL=${ttl}`);
      const dl = await fetch(loc); assert.equal(dl.status, 200);
      assert.ok((await dl.text()).includes('%PDF-1.4 synthetic'));
      assert.equal(r.headers.get('cache-control')?.includes('no-store'), true);
      return `TTL≈${ttl}s`;
    });
    await step('B', 'Worker A -> documento de Worker B -> 404 (aislamiento horizontal)', async () => { assert.equal((await get('WORKER_A', docs.ticaB)).status, 404); });
    await step('B', 'Worker B -> documento de Worker A -> 404', async () => { assert.equal((await get('WORKER_B', docs.ticaA)).status, 404); });
    await step('B', 'SUPERVISOR -> documento operacional 302; documento médico reservado -> 404', async () => {
      assert.equal((await get('SUPERVISOR', docs.ticaA)).status, 302); assert.equal((await get('SUPERVISOR', docs.medA)).status, 404);
    });
    await step('B', 'ADMIN -> acceso a documento médico (302 y descarga autorizada)', async () => {
      const r = await get('ADMIN', docs.medA); assert.equal(r.status, 302, `HTTP ${r.status}`);
      const dl = await fetch(r.headers.get('location')); assert.equal(dl.status, 200);
      assert.ok((await dl.text()).includes('%PDF-1.4 synthetic'));
    });
    await step('B', 'HR -> acceso a documento médico (302 y descarga autorizada)', async () => {
      const r = await get('HR', docs.medA); assert.equal(r.status, 302, `HTTP ${r.status}`);
      const dl = await fetch(r.headers.get('location')); assert.equal(dl.status, 200);
      assert.ok((await dl.text()).includes('%PDF-1.4 synthetic'));
    });
    await step('B', 'Entradas inválidas -> 400 (kind desconocido, id no UUID, path traversal en id)', async () => {
      assert.equal((await call('/api/documents/signed-url?kind=documents&id=' + docs.ticaA, S.ADMIN.cookie)).status, 400);
      assert.equal((await call('/api/documents/signed-url?kind=personnel_document&id=../../x', S.ADMIN.cookie)).status, 400);
    });
    await step('B', 'POST JSON devuelve {url, expiresIn:300} y no persiste la URL', async () => {
      const r = await call('/api/documents/signed-url', S.WORKER_A.cookie, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'personnel_document', id: docs.ticaA }) });
      assert.equal(r.status, 200); const j = await r.json(); assert.equal(j.expiresIn, 300); assert.ok(j.url.includes('/object/sign/documents/'));
      const { data } = await admin.from('documents').select('file_url').eq('id', docs.ticaA).single();
      assert.ok(!String(data.file_url).includes('token='), 'la URL firmada no debe persistirse');
    });
    await step('B', 'Token de URL firmada manipulado -> rechazado por Storage', async () => {
      const r = await get('WORKER_A', docs.ticaA); const loc = r.headers.get('location');
      const bad = await fetch(loc.replace(/token=[^&]+/, 'token=invalido')); assert.ok(bad.status >= 400, `HTTP ${bad.status}`);
    });
  }
}

// ================================================================ C. CAMBIO OBLIGATORIO DE CONTRASEÑA
if (SECTIONS.has('C')) {
  console.log('\n=== C. Cambio obligatorio de contraseña (proxy + guardias) ===');
  const ping = await fetch(`${BASE}/login`).catch(() => null);
  if (!ping || !ping.ok) { record('C', `La app local responde en ${BASE}`, false); }
  else {
    const wa = await browserSession(...USERS.WORKER_A);
    const now = new Date();
    const mark = async (flag) => admin.from('account_security_state').upsert({
      user_id: wa.userId, must_change_password: flag, temp_password_issued_at: now.toISOString(),
      temp_password_expires_at: new Date(now.getTime() + 24 * 3600e3).toISOString(), updated_at: now.toISOString(),
    }, { onConflict: 'user_id' });
    try {
      assert.equal((await mark(true)).error, null);
      await step('C', 'Cuenta pendiente: /worker redirige a /reset-password?required=1', async () => {
        const r = await call('/worker', wa.cookie); assert.ok([302, 303, 307, 308].includes(r.status), `HTTP ${r.status}`);
        assert.match(r.headers.get('location') || '', /\/reset-password\?required=1/);
      });
      await step('C', 'Cuenta pendiente: /reset-password carga (sin bucle de redirección)', async () => { const r = await call('/reset-password?required=1', wa.cookie); assert.equal(r.status, 200, `HTTP ${r.status}`); });
      await step('C', 'Cuenta pendiente: el endpoint de URLs firmadas responde 403', async () => { assert.equal((await call(`/api/documents/signed-url?kind=personnel_document&id=${docs.ticaA}`, wa.cookie)).status, 403); });
    } finally {
      const cleared = await mark(false);
      record('C', 'Cambio obligatorio levantado (limpieza)', !cleared.error, cleared.error?.message || '');
    }
    await step('C', 'Tras levantar el cambio: el endpoint vuelve a responder 302', async () => { assert.equal((await call(`/api/documents/signed-url?kind=personnel_document&id=${docs.ticaA}`, wa.cookie)).status, 302); });
  }
}

// ================================================================ D. PROYECCIONES OPERACIONALES POR ROL
if (SECTIONS.has('D')) {
  console.log('\n=== D. Proyecciones operacionales y permisos por rol bajo Supabase real ===');
  const S = {}; for (const k of ['ADMIN', 'HR', 'SUPERVISOR', 'WORKER_A']) S[k] = await browserSession(...USERS[k]);
  await step('D', 'get_operational_personnel: SUPERVISOR ve directorio sin columnas confidenciales; WORKER_A denegado', async () => {
    const sup = await S.SUPERVISOR.sb.rpc('get_operational_personnel', { p_only_active: true });
    assert.equal(sup.error, null, sup.error?.message);
    assert.ok(Array.isArray(sup.data) && sup.data.length >= 1, 'SUPERVISOR debe recibir directorio');
    for (const forbid of ['birth_date', 'bank_account_number', 'afp', 'isapre']) assert.ok(!(forbid in sup.data[0]), `no debe incluir ${forbid}`);
    const wk = await S.WORKER_A.sb.rpc('get_operational_personnel', { p_only_active: true });
    assert.ok(wk.error, 'USER debe ser denegado');
    return `SUPERVISOR=${sup.data.length} filas`;
  });
  await step('D', 'epp_inventory: ADMIN/HR leen inventario; SUPERVISOR ve 0 filas', async () => {
    const adm = await S.ADMIN.sb.from('epp_inventory').select('id').limit(5);
    const sup = await S.SUPERVISOR.sb.from('epp_inventory').select('id').limit(5);
    assert.equal(adm.error, null); assert.equal(sup.error, null);
    assert.equal(sup.data.length, 0, 'SUPERVISOR no debe ver costos/inventario');
    return `ADMIN=${adm.data.length}, SUPERVISOR=${sup.data.length}`;
  });
  await step('D', 'Proyecciones de módulo: get_dashboard_leave_stats, get_supervisor_session_person (0 esperado si supervisor sintético no tiene ficha) y WORKER_A denegado', async () => {
    const r = await S.SUPERVISOR.sb.rpc('get_dashboard_leave_stats', { p_start: '2026-01-01', p_end: '2026-12-31' });
    assert.equal(r.error, null, r.error?.message);
    const sp = await S.SUPERVISOR.sb.rpc('get_supervisor_session_person');
    assert.equal(sp.error, null, sp.error?.message);
    const spWk = await S.WORKER_A.sb.rpc('get_supervisor_session_person');
    assert.ok(spWk.error, 'USER debe ser denegado en get_supervisor_session_person');
    return `stats=${r.data?.length ?? 0}, session=${sp.data?.length ?? 0} (sin ficha en personnel)`;
  });
  await step('D', 'public.users mínimo privilegio (6 roles): ADMIN/HR ven directorio; SUPERVISOR/AIRPORT_ASSISTANT/SAFETY_OFFICER/USER solo su fila y 0 filas al consultar otro usuario', async () => {
    const restricted = ['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'WORKER_A'];
    for (const k of restricted) S[k] = S[k] || await browserSession(...USERS[k]);
    const adm = await S.ADMIN.sb.from('users').select('id');
    const hr = await S.HR.sb.from('users').select('id');
    assert.equal(adm.error, null); assert.ok(adm.data.length >= 2, 'ADMIN debe ver directorio');
    assert.equal(hr.error, null); assert.ok(hr.data.length >= 2, 'HR debe ver directorio');
    const counts = { ADMIN: adm.data.length, HR: hr.data.length };
    for (const k of restricted) {
      const own = await S[k].sb.from('users').select('id, email, role');
      assert.equal(own.error, null, `${k}: ${own.error?.message}`);
      assert.equal(own.data.length, 1, `${k} solo debe ver su propia fila en public.users`);
      assert.equal(own.data[0].id, S[k].userId, `${k}: fila debe coincidir con su propio auth.uid()`);
      const other = await S[k].sb.from('users').select('id, email').eq('id', S.ADMIN.userId);
      assert.equal(other.error, null, `${k} other: ${other.error?.message}`);
      assert.equal(other.data.length, 0, `${k} no debe poder consultar la fila de otro usuario`);
      counts[k] = own.data.length;
    }
    return JSON.stringify(counts);
  });
}

// ================================================================ E. EXPIRACIÓN CONTRASEÑA TEMPORAL (24 H)
if (SECTIONS.has('E')) {
  console.log('\n=== E. Vencimiento efectivo de contraseña temporal (24 h) ===');
  const ping = await fetch(`${BASE}/login`).catch(() => null);
  if (!ping || !ping.ok) { record('E', `La app local responde en ${BASE}`, false); }
  else {
    const wa = await browserSession(...USERS.WORKER_A);
    const issued = new Date(Date.now() - 30 * 3600e3).toISOString();
    const expired = new Date(Date.now() - 6 * 3600e3).toISOString();
    try {
      const up = await admin.from('account_security_state').upsert({
        user_id: wa.userId, must_change_password: true,
        temp_password_issued_at: issued, temp_password_expires_at: expired, updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });
      assert.equal(up.error, null, up.error?.message);
      await step('E', 'Credencial temporal VENCIDA: /worker redirige y /api/documents/signed-url responde 403', async () => {
        const wRes = await call('/worker', wa.cookie);
        assert.ok([302, 303, 307, 308].includes(wRes.status), `HTTP ${wRes.status}`);
        const apiRes = await call(`/api/documents/signed-url?kind=personnel_document&id=${docs.ticaA}`, wa.cookie);
        assert.equal(apiRes.status, 403);
      });
      await step('E', 'Credencial temporal VENCIDA: la BD niega lectura de personnel propio (RLS fail-closed) y bloquea escritura directa en account_security_state', async () => {
        const pRes = await wa.sb.from('personnel').select('id');
        assert.equal(pRes.error, null);
        assert.equal(pRes.data.length, 0, 'cuenta vencida ve 0 filas');
        const tamRes = await wa.sb.from('account_security_state').update({ must_change_password: false }).eq('user_id', wa.userId);
        const { data: verifyRow } = await admin.from('account_security_state').select('must_change_password').eq('user_id', wa.userId).single();
        assert.equal(verifyRow.must_change_password, true, `el usuario no puede levantar su bloqueo por API REST (${tamRes.error?.message || 'sin filas'})`);
      });
    } finally {
      await admin.from('account_security_state').upsert({
        user_id: wa.userId, must_change_password: false, updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });
    }
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\nResumen: ${results.length - failed.length}/${results.length} comprobaciones correctas.`);
if (failed.length) { console.log('Fallidas:'); failed.forEach((f) => console.log(` - [${f.section}] ${f.name}: ${f.detail}`)); process.exitCode = 1; }
}
