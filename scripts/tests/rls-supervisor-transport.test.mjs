/**
 * Prueba con RLS REAL de Supervisor, Transporte y Worker (Fase 1A):
 *  - Proyecciones de supervisor.sql (get_supervisor_session_person, get_transport_pickup_addresses)
 *  - Consultas de planning-queries.ts (fetchDailyPlanning, fetchTransportRequestsWithRelations, findSupervisor0400)
 *  - Lecturas/escrituras de transport_requests y shift_assignments por rol (ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT, SAFETY_OFFICER, USER)
 *  - Consultas propias del trabajador (USER) y denegación de DELETE directo en leaves (justifica privilegedClient tras validación)
 *
 * Ejecutar: powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-supervisor-transport.test.mjs -Port 54353
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, userClient, runAsRole, ROLE_USERS, IDS } from '../lib/rls-test-kit.mjs';

const sql = connect();
after(() => sql.end());
const load = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
const P = await load('src/lib/operational/personnel.ts');
const S = await load('src/lib/supervisor/planning-queries.ts');

const client = (role) => userClient(sql, ROLE_USERS[role]);
const loadPersonnel = (c) => (ids) => P.operationalPersonnelById(c, { onlyActive: false, ids });

const TEST_DATE = '2026-12-15';
const ASG_A = '40000000-0000-4000-8000-000000000001';
const ASG_B = '40000000-0000-4000-8000-000000000002';
const TR_A = '50000000-0000-4000-8000-000000000001';
const TR_B = '50000000-0000-4000-8000-000000000002';
const LEAVE_A_PENDING = '60000000-0000-4000-8000-000000000001';
const LEAVE_B_PENDING = '60000000-0000-4000-8000-000000000002';

before(async () => {
  await sql`DELETE FROM public.transport_requests WHERE id IN (${TR_A}, ${TR_B}) OR date = ${TEST_DATE}`;
  await sql`DELETE FROM public.shift_assignments WHERE id IN (${ASG_A}, ${ASG_B})`;
  await sql`DELETE FROM public.leaves WHERE id IN (${LEAVE_A_PENDING}, ${LEAVE_B_PENDING})`;

  await sql`
    UPDATE public.personnel
    SET address = '{"street":"Av. Test 123","comuna":"Pudahuel","region":"RM"}'::jsonb,
        requires_transport = true
    WHERE id IN (${IDS.pWorkerA}, ${IDS.pWorkerB})
  `;

  await sql`
    INSERT INTO public.shift_assignments (id, personnel_id, date, shift_id, area_id, position_id, status, is_confirmed)
    VALUES
      (${ASG_A}, ${IDS.pWorkerA}, ${TEST_DATE}, ${IDS.shiftAm}, ${IDS.area}, ${IDS.posOp}, 'scheduled', true),
      (${ASG_B}, ${IDS.pWorkerB}, ${TEST_DATE}, ${IDS.shiftAm}, ${IDS.area}, ${IDS.posOp}, 'scheduled', true)
  `;

  await sql`
    INSERT INTO public.transport_requests (id, personnel_id, assignment_id, date, type, transport_type, status, pickup_address)
    VALUES
      (${TR_A}, ${IDS.pWorkerA}, ${ASG_A}, ${TEST_DATE}, 'ENTRADA', 'REQUERIDO', 'ABIERTO', 'Av. Test 123, Pudahuel'),
      (${TR_B}, ${IDS.pWorkerB}, ${ASG_B}, ${TEST_DATE}, 'ENTRADA', 'REQUERIDO', 'ABIERTO', 'Av. Test 123, Pudahuel')
  `;

  await sql`
    INSERT INTO public.leaves (id, personnel_id, type, start_date, end_date, status, reason)
    VALUES
      (${LEAVE_A_PENDING}, ${IDS.pWorkerA}, 'vacation', '2026-12-20', '2026-12-21', 'pending', 'Vacaciones'),
      (${LEAVE_B_PENDING}, ${IDS.pWorkerB}, 'vacation', '2026-12-22', '2026-12-23', 'pending', 'Vacaciones')
  `;
});

test('proyección get_transport_pickup_addresses: permitida a roles de transporte, denegada a SAFETY_OFFICER y USER', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const map = await S.getPickupAddresses(client(role), [IDS.pWorkerA]);
    const addr = map.get(IDS.pWorkerA);
    assert.ok(addr && addr.includes('Av. Test 123'), `${role} debe recibir dirección de recogida`);
  }
  for (const role of ['SAFETY_OFFICER', 'USER']) {
    await assert.rejects(
      S.getPickupAddresses(client(role), [IDS.pWorkerA]),
      /42501|No autorizado/,
      `${role} no debe poder consultar direcciones de recogida`
    );
  }
});

test('proyección get_supervisor_session_person: USER fail-closed (null), staff sin ficha retorna null y con ficha vinculada devuelve solo columnas operacionales', async () => {
  const asUser = await S.getSessionPerson(client('USER'), IDS.uWorkerA);
  assert.equal(asUser, null, 'USER no debe acceder a get_supervisor_session_person');
  const asSup = await S.getSessionPerson(client('SUPERVISOR'), IDS.uSup);
  assert.equal(asSup, null, 'SUPERVISOR sin ficha vinculada retorna null limpiamente');

  // Caso positivo: supervisor sintético vinculado temporalmente a una ficha propia en personnel
  const supPersId = '30000000-0000-4000-8000-000000000099';
  await sql`
    INSERT INTO public.personnel (id, user_id, company_id, first_name, last_name_father, rut, email, main_position, is_active, bank_account_number, afp, isapre)
    VALUES (${supPersId}, ${IDS.uSup}, ${IDS.company}, 'Supervisor', 'Vinculado', '19999999-9', 'sup@synthetic.test', ${IDS.posOp}, true, 'ACC-CONF-SUP', 'AFP-CONF', 'ISAPRE-CONF')
    ON CONFLICT (id) DO UPDATE SET user_id = EXCLUDED.user_id, first_name = EXCLUDED.first_name
  `;
  try {
    const linked = await S.getSessionPerson(client('SUPERVISOR'), IDS.uSup);
    assert.ok(linked, 'SUPERVISOR vinculado debe recibir su ficha operacional');
    assert.equal(linked.id, supPersId);
    assert.equal(linked.first_name, 'Supervisor');
    assert.equal(linked.last_name_father, 'Vinculado');
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) {
      assert.ok(!(col in linked), `get_supervisor_session_person no debe exponer ${col}`);
    }
    assert.ok(!('bank_account_number' in linked) && !('afp' in linked) && !('isapre' in linked));
  } finally {
    await sql`DELETE FROM public.personnel WHERE id = ${supPersId}`;
  }
});

test('planning-queries (fetchDailyPlanning & fetchTransportRequestsWithRelations): datos operacionales para SUPERVISOR/AIRPORT_ASSISTANT sin columnas confidenciales', async () => {
  for (const role of ['ADMIN', 'SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const c = client(role);
    const planning = await S.fetchDailyPlanning(c, TEST_DATE, loadPersonnel(c));
    assert.ok(planning.assignments.some((a) => a.id === ASG_A && a.personnel?.id === IDS.pWorkerA), role);
    assert.ok(planning.transport.some((t) => t.id === TR_A), role);
    assert.ok(planning.shifts.some((s) => s.id === IDS.shiftAm), role);

    const reqs = await S.fetchTransportRequestsWithRelations(c, TEST_DATE, loadPersonnel(c));
    const reqA = reqs.find((r) => r.id === TR_A);
    assert.ok(reqA, `${role} debe ver solicitud TR_A`);
    assert.equal(reqA.personnel?.id, IDS.pWorkerA);
    assert.equal(reqA.assignment?.shift?.id, IDS.shiftAm);
    assert.equal(reqA.assignment?.area?.id, IDS.area);
    assert.equal(reqA.assignment?.position?.id, IDS.posOp);
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) {
      assert.ok(!(col in reqA.personnel), `${role} no debe recibir columna confidencial ${col}`);
    }
  }

  // SAFETY_OFFICER no tiene acceso a transport_requests ni shift_assignments
  const safetyReqs = await client('SAFETY_OFFICER').from('transport_requests').select('id').eq('date', TEST_DATE);
  assert.equal(safetyReqs.data.length, 0);
});

test('transport_requests: SUPERVISOR y AIRPORT_ASSISTANT operan bajo RLS; USER solo ve los propios y no escribe; SAFETY_OFFICER denegado', async () => {
  // USER solo ve TR_A (propio), nunca TR_B
  const userReqs = (await client('USER').from('transport_requests').select('id').eq('date', TEST_DATE)).data;
  assert.deepEqual(userReqs.map((r) => r.id), [TR_A]);

  // USER no puede actualizar transport_requests
  await client('USER').from('transport_requests').update({ status: 'GESTIONADO' }).eq('id', TR_A);
  assert.equal((await sql`SELECT status FROM public.transport_requests WHERE id = ${TR_A}`)[0].status, 'ABIERTO');

  // AIRPORT_ASSISTANT y SUPERVISOR sí pueden actualizar transport_requests bajo RLS
  await client('AIRPORT_ASSISTANT').from('transport_requests').update({ cost: 5500 }).eq('id', TR_A);
  assert.equal(Number((await sql`SELECT cost FROM public.transport_requests WHERE id = ${TR_A}`)[0].cost), 5500);

  await client('SUPERVISOR').from('transport_requests').update({ status: 'GESTIONADO' }).eq('id', TR_A);
  assert.equal((await sql`SELECT status FROM public.transport_requests WHERE id = ${TR_A}`)[0].status, 'GESTIONADO');

  // SAFETY_OFFICER no puede insertar
  const insSafety = await client('SAFETY_OFFICER').from('transport_requests').insert({
    personnel_id: IDS.pWorkerA, assignment_id: ASG_A, date: TEST_DATE, type: 'SALIDA', transport_type: 'REQUERIDO', status: 'ABIERTO',
  });
  assert.ok(insSafety.error, 'SAFETY_OFFICER no debe poder insertar transport_requests');
});

test('shift_assignments UPDATE bajo RLS: SUPERVISOR permitido, AIRPORT_ASSISTANT y USER denegados (requiere privilegedClient en updateAssignmentShift)', async () => {
  await client('AIRPORT_ASSISTANT').from('shift_assignments').update({ is_manual: true }).eq('id', ASG_A);
  assert.notEqual((await sql`SELECT is_manual FROM public.shift_assignments WHERE id = ${ASG_A}`)[0].is_manual, true);

  await client('USER').from('shift_assignments').update({ is_manual: true }).eq('id', ASG_A);
  assert.notEqual((await sql`SELECT is_manual FROM public.shift_assignments WHERE id = ${ASG_A}`)[0].is_manual, true);

  await client('SUPERVISOR').from('shift_assignments').update({ is_manual: true }).eq('id', ASG_A);
  assert.equal((await sql`SELECT is_manual FROM public.shift_assignments WHERE id = ${ASG_A}`)[0].is_manual, true);
});

test('worker (USER): lee sus propios turnos/ausencias/ficha pero no ajenos; DELETE directo en leaves denegado por RLS', async () => {
  // Propios turnos y ficha
  const ownAsg = (await client('USER').from('shift_assignments').select('id').eq('date', TEST_DATE)).data;
  assert.deepEqual(ownAsg.map((a) => a.id), [ASG_A]);

  const ownPerson = (await client('USER').from('personnel').select('id, first_name')).data;
  assert.deepEqual(ownPerson.map((p) => p.id), [IDS.pWorkerA]);

  // Propias ausencias (no las de Worker B)
  const ownLeaves = (await client('USER').from('leaves').select('id, status').eq('status', 'pending')).data;
  assert.deepEqual(ownLeaves.map((l) => l.id), [LEAVE_A_PENDING]);

  // DELETE directo con cliente USER falla por RLS (0 filas borradas)
  await client('USER').from('leaves').delete().eq('id', LEAVE_A_PENDING).eq('personnel_id', IDS.pWorkerA).eq('status', 'pending');
  assert.equal((await sql`SELECT count(*)::int AS c FROM public.leaves WHERE id = ${LEAVE_A_PENDING}`)[0].c, 1);

  // service_role (privilegedClient tras validar propiedad y estado pending) sí elimina la fila propia
  await runAsRole(sql, 'service_role', null, (tx) =>
    tx`DELETE FROM public.leaves WHERE id = ${LEAVE_A_PENDING} AND personnel_id = ${IDS.pWorkerA} AND status = 'pending'`
  );
  assert.equal((await sql`SELECT count(*)::int AS c FROM public.leaves WHERE id = ${LEAVE_A_PENDING}`)[0].c, 0);
  // La ausencia de Worker B permanece intacta
  assert.equal((await sql`SELECT count(*)::int AS c FROM public.leaves WHERE id = ${LEAVE_B_PENDING}`)[0].c, 1);
});
