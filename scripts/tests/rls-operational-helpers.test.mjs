/**
 * Prueba con RLS REAL de los helpers operacionales (src/lib/operational/*.ts importados tal cual) para los 6 roles.
 * Ejecutar: powershell -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-operational-helpers.test.mjs
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, userClient, ROLE_USERS, IDS } from '../lib/rls-test-kit.mjs';

const sql = connect();
after(() => sql.end());
const load = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
const P = await load('src/lib/operational/personnel.ts');
const L = await load('src/lib/operational/leaves.ts');
const client = (role) => userClient(sql, ROLE_USERS[role]);

test('directorio operacional: ADMIN/HR/SUPERVISOR/AIRPORT_ASSISTANT/SAFETY_OFFICER ven las 4 fichas activas (no solo la propia)', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER']) {
    const rows = await P.listOperationalPersonnel(client(role));
    assert.equal(rows.length, 4, `${role} debe ver todo el directorio operacional`);
    assert.ok(rows.some((r) => r.id === IDS.pWorkerA) && rows.some((r) => r.id === IDS.pWorkerB), role);
  }
});

test('proyección NO expone columnas confidenciales a ningún rol', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER']) {
    const rows = await P.listOperationalPersonnel(client(role));
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) assert.ok(!(col in rows[0]), `${role}: la columna confidencial ${col} no debe aparecer`);
    assert.ok(!('bank_account_number' in rows[0]) && !('afp' in rows[0]) && !('isapre' in rows[0]));
    assert.deepEqual(Object.keys(rows[0]).sort(), [...P.OPERATIONAL_PERSONNEL_COLUMNS].sort(), `${role}: columnas = contrato operacional`);
  }
});

test('USER (trabajador) no obtiene el directorio: acceso denegado por la función (42501)', async () => {
  await assert.rejects(P.listOperationalPersonnel(client('USER')), /No autorizado|42501|directorio operacional/);
});

test('filtros del helper: ids, empresa, cargo, onlyActive', async () => {
  const sup = client('SUPERVISOR');
  assert.equal((await P.listOperationalPersonnel(sup, { ids: [IDS.pWorkerA] })).length, 1);
  assert.equal((await P.listOperationalPersonnel(sup, { companyId: IDS.company })).length, 4);
  assert.equal((await P.listOperationalPersonnel(sup, { positionId: IDS.posOp })).length, 4);
  assert.equal((await P.listOperationalPersonnel(sup, { companyId: '00000000-0000-4000-8000-00000000dead' })).length, 0);
  assert.equal((await P.getOperationalPerson(sup, IDS.pWorkerB))?.id, IDS.pWorkerB);
  const map = await P.operationalPersonnelById(sup);
  assert.equal(map.size, 4);
});

test('datos de vestuario/EPP: SUPERVISOR y SAFETY_OFFICER los reciben; AIRPORT_ASSISTANT no (decisión aprobada de EPP)', async () => {
  await sql`UPDATE public.personnel SET clothing_shoe_size = '42' WHERE id = ${IDS.pWorkerA}`;
  const get = async (role) => (await P.getOperationalPerson(client(role), IDS.pWorkerA)).clothing_shoe_size;
  assert.equal(await get('SUPERVISOR'), '42');
  assert.equal(await get('SAFETY_OFFICER'), '42');
  assert.equal(await get('HR'), '42');
  assert.equal(await get('AIRPORT_ASSISTANT'), null);
});

test('proyección de ausencias: SUPERVISOR/AIRPORT_ASSISTANT ven fechas y estado, tipo médico enmascarado, sin reason', async () => {
  for (const role of ['SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const rows = await L.listOperationalLeaves(client(role));
    assert.equal(rows.length, 2, `${role} ve las ausencias del equipo`);
    assert.ok(!('reason' in rows[0]) && !('type' in rows[0]));
    const sick = rows.find((r) => r.personnel_id === IDS.pWorkerA);
    assert.equal(sick.operational_type, 'reserved_absence');
    assert.equal(sick.display_label, 'Ausencia Justificada');
  }
  const admin = await L.listOperationalLeaves(client('ADMIN'));
  assert.equal(admin.find((r) => r.personnel_id === IDS.pWorkerA).operational_type, 'sick');
});

test('proyección de ausencias: filtros por solape, estado y trabajador; SAFETY_OFFICER y USER denegados', async () => {
  const sup = client('SUPERVISOR');
  assert.equal((await L.listOperationalLeaves(sup, { startDate: '2026-12-02', endDate: '2026-12-02' })).length, 1);
  assert.equal((await L.approvedLeavesCovering(sup, '2026-12-02')).length, 1);
  assert.equal((await L.approvedLeavesCovering(sup, '2026-12-12')).length, 0, 'la vacación del Worker B está pendiente, no aprobada');
  assert.equal((await L.listOperationalLeaves(sup, { personnelIds: [IDS.pWorkerB] })).length, 1);
  await assert.rejects(L.listOperationalLeaves(client('SAFETY_OFFICER')), /No autorizado|42501/);
  await assert.rejects(L.listOperationalLeaves(client('USER')), /No autorizado|42501/);
});

test('el kit refleja RLS real: SUPERVISOR con from(personnel) directo ve 0 filas; USER solo la propia', async () => {
  assert.equal((await client('SUPERVISOR').from('personnel').select('id')).data.length, 0);
  const own = await client('USER').from('personnel').select('id');
  assert.deepEqual(own.data.map((r) => r.id), [IDS.pWorkerA]);
  const emb = client('SUPERVISOR');
  assert.throws(() => emb.from('shift_assignments').select('id, personnel:personnel(id)'), /embebidas/);
});

test('public.users bajo RLS: ADMIN/HR ven el directorio; SUPERVISOR/AIRPORT_ASSISTANT/SAFETY_OFFICER/USER solo su propia fila', async () => {
  for (const role of ['ADMIN', 'HR']) {
    const res = await client(role).from('users').select('id, role');
    assert.equal(res.error, null, role);
    assert.equal(res.data.length, 8, `${role} debe ver el directorio completo de usuarios`);
  }
  for (const role of ['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'USER']) {
    const res = await client(role).from('users').select('id, email, role');
    assert.equal(res.error, null, role);
    assert.equal(res.data.length, 1, `${role} solo debe ver su propia fila en public.users`);
    assert.equal(res.data[0].id, ROLE_USERS[role], `${role} debe ver únicamente su propio id`);
  }
});
