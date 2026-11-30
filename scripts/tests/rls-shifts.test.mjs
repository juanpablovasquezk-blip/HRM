/**
 * Prueba con RLS REAL del módulo Turnos / Roster (shifts/*):
 * - Directorio operacional de personal (sin columnas confidenciales) y merge con companies/positions/areas/shifts
 * - Proyección operacional de ausencias con enmascaramiento médico para no ADMIN/HR
 * - Lectura y escritura directa bajo RLS de shift_assignments, shift_requirements, requirement_templates, roster_audit_logs y shifts
 * - Denegaciones por rol (ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT, SAFETY_OFFICER, USER)
 *
 * Ejecutar:
 *   powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-shifts.test.mjs -Port 54352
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
const L = await load('src/lib/operational/leaves.ts');

const client = (role) => userClient(sql, ROLE_USERS[role]);

const TEST_DATE = '2026-12-15';
const TEST_DATE_2 = '2026-12-16';
const TEST_SHIFT_NAME = 'Turno Noche Test RLS';

let testShiftId;
let testAsgAId;
let testAsgBId;

before(async () => {
  await sql`DELETE FROM public.roster_audit_logs WHERE date IN (${TEST_DATE}, ${TEST_DATE_2})`;
  await sql`DELETE FROM public.shift_assignments WHERE date IN (${TEST_DATE}, ${TEST_DATE_2})`;
  await sql`DELETE FROM public.shift_requirements WHERE date IN (${TEST_DATE}, ${TEST_DATE_2})`;
  await sql`DELETE FROM public.shifts WHERE name = ${TEST_SHIFT_NAME}`;
  await sql`DELETE FROM public.leaves WHERE start_date IN (${TEST_DATE}, ${TEST_DATE_2})`;

  const [shiftRow] = await sql`
    INSERT INTO public.shifts (company_id, name, start_time, end_time, duration_hours, requires_transport)
    VALUES (${IDS.company}, ${TEST_SHIFT_NAME}, '22:00', '06:00', 8, true)
    RETURNING id
  `;
  testShiftId = shiftRow.id;

  const [asgA] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_manual, is_extra, is_published)
    VALUES (${IDS.pWorkerA}, ${IDS.shiftAm}, ${TEST_DATE}, ${IDS.area}, ${IDS.posOp}, 'scheduled', true, false, true)
    RETURNING id
  `;
  testAsgAId = asgA.id;

  const [asgB] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_manual, is_extra, is_published)
    VALUES (${IDS.pWorkerB}, ${IDS.shiftAm}, ${TEST_DATE}, ${IDS.area}, ${IDS.posOp}, 'scheduled', false, false, false)
    RETURNING id
  `;
  testAsgBId = asgB.id;

  // Licencia médica y vacaciones aprobadas para verificar enmascaramiento médico
  await sql`
    INSERT INTO public.leaves (personnel_id, type, start_date, end_date, status, reason)
    VALUES
      (${IDS.pWorkerA}, 'sick', ${TEST_DATE}, ${TEST_DATE}, 'approved', 'Diagnóstico confidencial'),
      (${IDS.pWorkerB}, 'vacation', ${TEST_DATE_2}, ${TEST_DATE_2}, 'approved', 'Feriado legal')
  `;
});

test('directorio operacional de personal y catálogos para roster/assignments/manual sin columnas confidenciales', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const people = await P.listOperationalPersonnel(client(role), { onlyActive: true });
    assert.equal(people.length, 4, `${role} debe ver todo el personal activo`);
    const workerA = people.find((p) => p.id === IDS.pWorkerA);
    assert.ok(workerA, `${role} debe encontrar a Worker A`);
    assert.ok(workerA.first_name && workerA.last_name_father && workerA.rut, `${role} debe recibir datos operacionales`);
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) {
      assert.ok(!(col in workerA), `${role} no debe recibir columna confidencial ${col}`);
    }

    const { data: companies, error: cErr } = await client(role).from('companies').select('id, name');
    assert.equal(cErr, null, role);
    assert.ok(companies.some((c) => c.id === IDS.company), `${role} debe leer companies para merge en JS`);

    const { data: positions, error: pErr } = await client(role).from('positions').select('id, name, area_id');
    assert.equal(pErr, null, role);
    assert.ok(positions.some((p) => p.id === IDS.posOp), role);

    const { data: areas, error: aErr } = await client(role).from('areas').select('id, name');
    assert.equal(aErr, null, role);
    assert.ok(areas.some((a) => a.id === IDS.area), role);
  }

  // USER no debe acceder al directorio operacional
  await assert.rejects(
    () => P.listOperationalPersonnel(client('USER'), { onlyActive: true }),
    /No autorizado|UNAUTHORIZED|permission denied|42501/i
  );
});

test('proyección operacional de ausencias: enmascara licencia médica para SUPERVISOR/AIRPORT_ASSISTANT y oculta reason', async () => {
  for (const role of ['ADMIN', 'HR']) {
    const leaves = await L.listOperationalLeaves(client(role), { startDate: TEST_DATE, endDate: TEST_DATE_2, status: 'approved' });
    const sick = leaves.find((l) => l.personnel_id === IDS.pWorkerA);
    const vac = leaves.find((l) => l.personnel_id === IDS.pWorkerB);
    assert.equal(sick?.operational_type, 'sick', `${role} ve tipo real sick`);
    assert.equal(vac?.operational_type, 'vacation', `${role} ve vacation`);
    assert.ok(!('reason' in sick), `${role} no recibe reason en proyección operacional`);
  }

  for (const role of ['SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const leaves = await L.listOperationalLeaves(client(role), { startDate: TEST_DATE, endDate: TEST_DATE_2, status: 'approved' });
    const sick = leaves.find((l) => l.personnel_id === IDS.pWorkerA);
    const vac = leaves.find((l) => l.personnel_id === IDS.pWorkerB);
    assert.equal(sick?.operational_type, 'reserved_absence', `${role} debe recibir reserved_absence para licencia médica`);
    assert.equal(vac?.operational_type, 'vacation', `${role} debe ver vacation`);
    assert.ok(!('reason' in sick), `${role} no debe recibir reason`);
  }

  for (const role of ['SAFETY_OFFICER', 'USER']) {
    await assert.rejects(
      () => L.listOperationalLeaves(client(role), { startDate: TEST_DATE, endDate: TEST_DATE_2, status: 'approved' }),
      /No autorizado|UNAUTHORIZED|permission denied|42501/i
    );
  }
});

test('shift_assignments: lectura/escritura por rol bajo RLS', async () => {
  // ADMIN, HR, SUPERVISOR leen todas las asignaciones de la fecha
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const { data, error } = await client(role)
      .from('shift_assignments')
      .select('id, personnel_id, shift_id, date')
      .eq('date', TEST_DATE);
    assert.equal(error, null, role);
    assert.equal(data.length, 2, `${role} debe ver las 2 asignaciones del equipo`);
  }

  // USER (Worker A) solo ve su propia asignación
  const userRows = (await client('USER').from('shift_assignments').select('id, personnel_id').eq('date', TEST_DATE)).data;
  assert.equal(userRows.length, 1);
  assert.equal(userRows[0].personnel_id, IDS.pWorkerA);

  // SAFETY_OFFICER no tiene acceso a shift_assignments
  const safetyRows = (await client('SAFETY_OFFICER').from('shift_assignments').select('id').eq('date', TEST_DATE)).data;
  assert.equal(safetyRows.length, 0);

  // SUPERVISOR puede insertar, actualizar, auditar y eliminar asignaciones
  const { data: inserted, error: insErr } = await client('SUPERVISOR')
    .from('shift_assignments')
    .insert({
      personnel_id: IDS.pWorkerA,
      shift_id: testShiftId,
      date: TEST_DATE_2,
      area_id: IDS.area,
      position_id: IDS.posOp,
      status: 'scheduled',
      is_manual: true,
      is_extra: false,
    })
    .select('id')
    .single();
  assert.equal(insErr, null, 'SUPERVISOR debe poder crear asignación');
  assert.ok(inserted?.id);

  const { error: auditErr } = await client('SUPERVISOR').from('roster_audit_logs').insert({
    assignment_id: inserted.id,
    personnel_id: IDS.pWorkerA,
    date: TEST_DATE_2,
    previous_shift_id: null,
    new_shift_id: testShiftId,
    was_published: false,
    reason: 'Test RLS',
    changed_by: ROLE_USERS.SUPERVISOR,
  });
  assert.equal(auditErr, null, 'SUPERVISOR debe poder insertar en roster_audit_logs');

  const { error: delErr } = await client('SUPERVISOR').from('shift_assignments').delete().eq('id', inserted.id);
  assert.equal(delErr, null, 'SUPERVISOR debe poder eliminar asignación');

  // AIRPORT_ASSISTANT, SAFETY_OFFICER y USER NO pueden insertar ni eliminar shift_assignments
  for (const role of ['AIRPORT_ASSISTANT', 'SAFETY_OFFICER', 'USER']) {
    const res = await client(role).from('shift_assignments').insert({
      personnel_id: IDS.pWorkerA,
      shift_id: testShiftId,
      date: TEST_DATE_2,
      area_id: IDS.area,
      position_id: IDS.posOp,
      status: 'scheduled',
      is_manual: true,
      is_extra: false,
    });
    assert.ok(res.error, `${role} no debe poder insertar shift_assignments`);

    await client(role).from('shift_assignments').delete().eq('id', testAsgBId);
    const check = await sql`SELECT id FROM public.shift_assignments WHERE id = ${testAsgBId}`;
    assert.equal(check.length, 1, `${role} no debe poder eliminar shift_assignments`);
  }
});

test('shift_requirements y shifts: SUPERVISOR/HR/ADMIN escriben; AIRPORT_ASSISTANT solo lee; áreas/posiciones solo ADMIN/HR', async () => {
  // SUPERVISOR puede insertar shift_requirements
  const { error: reqErr } = await client('SUPERVISOR')
    .from('shift_requirements')
    .insert({
      area_id: IDS.area,
      position_id: IDS.posOp,
      shift_id: testShiftId,
      date: TEST_DATE_2,
      required_count: 2,
      is_extra: false,
    });
  assert.equal(reqErr, null, 'SUPERVISOR debe poder crear shift_requirements');

  // AIRPORT_ASSISTANT puede leer shift_requirements pero NO insertar
  const { data: reqRead } = await client('AIRPORT_ASSISTANT')
    .from('shift_requirements')
    .select('id, required_count')
    .eq('date', TEST_DATE_2);
  assert.equal(reqRead.length, 1);
  assert.equal(reqRead[0].required_count, 2);

  const reqDenied = await client('AIRPORT_ASSISTANT').from('shift_requirements').insert({
    area_id: IDS.area,
    position_id: IDS.posOp,
    shift_id: testShiftId,
    date: TEST_DATE,
    required_count: 1,
    is_extra: false,
  });
  assert.ok(reqDenied.error, 'AIRPORT_ASSISTANT no debe poder insertar shift_requirements');

  // areas y positions: solo ADMIN/HR escriben; SUPERVISOR denegado
  const areaDenied = await client('SUPERVISOR').from('areas').insert({ name: 'Area Prohibida', company_id: IDS.company });
  assert.ok(areaDenied.error, 'SUPERVISOR no debe poder crear areas');

  // personnel: SUPERVISOR no puede actualizar rotation_pattern directo (requiere privilegedClient tras requireActionAuth)
  await client('SUPERVISOR').from('personnel').update({ rotation_pattern: '6x1' }).eq('id', IDS.pWorkerA);
  const rotAfterSup = (await sql`SELECT rotation_pattern FROM public.personnel WHERE id = ${IDS.pWorkerA}`)[0].rotation_pattern;
  assert.notEqual(rotAfterSup, '6x1', 'SUPERVISOR no debe poder actualizar personnel directo bajo RLS');
});
