/**
 * Prueba con RLS REAL del módulo Personal (src/app/(dashboard)/personnel/*):
 * directorio operacional, bajas (dismissal_records), documentos, cartas y denegaciones por rol.
 * Ejecutar: powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-personnel.test.mjs -Port 54354
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, userClient, ROLE_USERS, IDS } from '../lib/rls-test-kit.mjs';

const sql = connect();
after(() => sql.end());
const load = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
const P = await load('src/lib/operational/personnel.ts');
const client = (role) => userClient(sql, ROLE_USERS[role]);

const VIEW_ROLES = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'];
const NON_HR_STAFF = ['SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER'];

before(async () => {
  await sql`DELETE FROM public.dismissal_records WHERE personnel_id = ${IDS.pWorkerB}`;
  await sql`DELETE FROM public.personnel_letters WHERE personnel_id = ${IDS.pWorkerA} AND reason = 'Carta Test Personal'`;
  await sql`INSERT INTO public.dismissal_records (personnel_id, credential_type, refused_to_return, status) VALUES (${IDS.pWorkerB}, 'TICA', false, 'pending')`;
  await sql`INSERT INTO public.personnel_letters (personnel_id, type, date, reason) VALUES (${IDS.pWorkerA}, 'FELICITACION', '2026-11-15', 'Carta Test Personal')`;
});

test('directorio operacional de personal: roles viewPersonnel ven los 4 activos sin columnas confidenciales; USER denegado', async () => {
  const { data: companies } = await client('SUPERVISOR').from('companies').select('id, name');
  for (const role of VIEW_ROLES) {
    const rows = await P.listOperationalPersonnel(client(role), { onlyActive: true });
    assert.equal(rows.length, 4, `${role} debe ver 4 trabajadores activos`);
    const workerA = rows.find((r) => r.id === IDS.pWorkerA);
    assert.ok(workerA, `${role} debe encontrar a Worker A`);
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) {
      assert.ok(!(col in workerA), `${role} no debe recibir columna confidencial ${col}`);
    }
    assert.equal(workerA.company_id, IDS.company);
    assert.ok(companies.some((c) => c.id === workerA.company_id), `${role} debe poder unir company en JS`);
  }

  await assert.rejects(
    P.listOperationalPersonnel(client('USER'), { onlyActive: true }),
    /42501|No autorizado/,
    'USER no debe poder consultar get_operational_personnel'
  );
});

test('ficha individual (getOperationalPerson): visible para staff; lectura directa de personnel restringida a ADMIN/HR/own', async () => {
  for (const role of NON_HR_STAFF) {
    const person = await P.getOperationalPerson(client(role), IDS.pWorkerA);
    assert.ok(person && person.id === IDS.pWorkerA, `${role} debe obtener ficha operacional`);
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) {
      assert.ok(!(col in person), `${role} no debe recibir ${col}`);
    }
    // Lectura directa sobre personnel no expone fichas ajenas
    const direct = (await client(role).from('personnel').select('id').eq('id', IDS.pWorkerA)).data;
    assert.equal(direct.length, 0, `${role} no debe leer personnel directo`);
  }

  for (const role of ['ADMIN', 'HR']) {
    const direct = (await client(role).from('personnel').select('id, rut').eq('id', IDS.pWorkerA)).data;
    assert.equal(direct.length, 1, `${role} sí lee personnel directo`);
  }

  // USER solo ve su propia fila en lectura directa
  assert.equal((await client('USER').from('personnel').select('id').eq('id', IDS.pWorkerA)).data.length, 1);
  assert.equal((await client('USER').from('personnel').select('id').eq('id', IDS.pWorkerB)).data.length, 0);
});

test('bajas operacionales (get_operational_dismissal_records): SAFETY_OFFICER lee vía proyección aunque RLS bloquee lectura directa; USER denegado', async () => {
  assert.equal((await client('SAFETY_OFFICER').from('dismissal_records').select('id')).data.length, 0);

  for (const role of VIEW_ROLES) {
    const { data: recs, error } = await client(role).rpc('get_operational_dismissal_records', { p_personnel_ids: [IDS.pWorkerB] });
    assert.equal(error, null, `${role} no debe fallar en get_operational_dismissal_records`);
    assert.ok(recs.some((r) => r.personnel_id === IDS.pWorkerB && r.credential_type === 'TICA' && r.status === 'pending'), `${role} debe ver estado operacional de baja`);
  }

  const userRes = await client('USER').rpc('get_operational_dismissal_records', { p_personnel_ids: [IDS.pWorkerB] });
  assert.ok(userRes.error, 'USER no debe consultar proyección de bajas');
});

test('cartas e historial contractual: RLS respeta permisos por rol', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const letters = (await client(role).from('personnel_letters').select('id, type, reason').eq('personnel_id', IDS.pWorkerA)).data;
    assert.ok(letters.some((l) => l.reason === 'Carta Test Personal'), `${role} debe leer cartas`);
  }
  assert.equal((await client('SAFETY_OFFICER').from('personnel_letters').select('id')).data.length, 0, 'SAFETY_OFFICER no lee cartas');

  // AIRPORT_ASSISTANT puede insertar y eliminar cartas (letters-actions.ts)
  const ins = await client('AIRPORT_ASSISTANT')
    .from('personnel_letters')
    .insert({ personnel_id: IDS.pWorkerA, type: 'AMONESTACION', date: '2026-11-16', reason: 'Carta Temp Assistant' })
    .select('id')
    .single();
  assert.equal(ins.error, null);
  const del = await client('AIRPORT_ASSISTANT').from('personnel_letters').delete().eq('id', ins.data.id);
  assert.equal(del.error, null);

  // Historial contractual: solo ADMIN/HR (y own); SUPERVISOR/SAFETY_OFFICER/AIRPORT_ASSISTANT no leen
  for (const role of NON_HR_STAFF) {
    const hist = (await client(role).from('personnel_contract_history').select('id').eq('personnel_id', IDS.pWorkerA)).data;
    assert.equal(hist.length, 0, `${role} no debe leer historial contractual`);
  }
});
