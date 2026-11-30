/**
 * Prueba con RLS REAL del módulo Reportes (src/app/(dashboard)/reports/*):
 * bonos, GeoVictoria, GeoVictoria Permisos (enmascaramiento médico), roster individual y amonestaciones/felicitaciones.
 * Ejecutar: powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-reports.test.mjs -Port 54354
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
const RQ = await load('src/app/(dashboard)/reports/report-queries.ts');
const client = (role) => userClient(sql, ROLE_USERS[role]);

const deps = {
  listPersonnel: (sb, filter) => P.listOperationalPersonnel(sb, filter),
  personnelById: (sb, filter) => P.operationalPersonnelById(sb, filter),
  getPerson: (sb, id) => P.getOperationalPerson(sb, id),
  listLeaves: (sb, filter) => L.listOperationalLeaves(sb, filter),
};

const REPORT_ROLES = ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'];
const FROM = '2026-11-01';
const TO = '2026-11-30';

let extraShiftId;
let cancelledShiftId;
let vacLeaveId;
let sickLeaveId;
let bonusTypeId;

before(async () => {
  await sql`DELETE FROM public.bonus_records WHERE ot_number = 'OT-REP-TEST'`;
  await sql`DELETE FROM public.bonus_types WHERE code = 'REP_TEST'`;
  await sql`DELETE FROM public.transport_requests WHERE observations = 'Transporte Reporte Test'`;
  await sql`DELETE FROM public.shift_assignments WHERE date BETWEEN ${FROM} AND ${TO}`;
  await sql`DELETE FROM public.leaves WHERE start_date BETWEEN ${FROM} AND ${TO}`;
  await sql`DELETE FROM public.personnel_letters WHERE reason = 'Carta Reporte Test'`;

  const [ex] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, area_id, position_id, shift_id, date, status, is_extra, is_manual)
    VALUES (${IDS.pWorkerA}, ${IDS.area}, ${IDS.posOp}, ${IDS.shiftAm}, '2026-11-10', 'assigned', true, true)
    RETURNING id
  `;
  extraShiftId = ex.id;

  const [ord] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, area_id, position_id, shift_id, date, status, is_extra, is_manual)
    VALUES (${IDS.pWorkerA}, ${IDS.area}, ${IDS.posOp}, ${IDS.shiftAm}, '2026-11-11', 'assigned', false, true)
    RETURNING id
  `;
  assert.ok(ord.id);

  const [canc] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, area_id, position_id, shift_id, date, status, is_extra)
    VALUES (${IDS.pWorkerB}, ${IDS.area}, ${IDS.posOp}, ${IDS.shiftAm}, '2026-11-12', 'cancelled', false)
    RETURNING id
  `;
  cancelledShiftId = canc.id;

  await sql`
    INSERT INTO public.transport_requests (personnel_id, assignment_id, date, type, transport_type, observations)
    VALUES (${IDS.pWorkerA}, ${extraShiftId}, '2026-11-10', 'IDA', 'PROPIO', 'Transporte Reporte Test')
  `;

  const [bt] = await sql`
    INSERT INTO public.bonus_types (name, code, default_amount)
    VALUES ('Bono Reporte Test', 'REP_TEST', 15000)
    RETURNING id
  `;
  bonusTypeId = bt.id;

  await sql`
    INSERT INTO public.bonus_records (personnel_id, bonus_type_id, date, amount, ot_number, observations, status)
    VALUES (${IDS.pWorkerA}, ${bonusTypeId}, '2026-11-10', 15000, 'OT-REP-TEST', 'Obs bono test', 'active')
  `;

  const [vl] = await sql`
    INSERT INTO public.leaves (personnel_id, type, start_date, end_date, status, reason)
    VALUES (${IDS.pWorkerA}, 'vacation', '2026-11-15', '2026-11-16', 'approved', 'Vacaciones anuales')
    RETURNING id
  `;
  vacLeaveId = vl.id;

  const [sl] = await sql`
    INSERT INTO public.leaves (personnel_id, type, start_date, end_date, status, reason)
    VALUES (${IDS.pWorkerA}, 'sick', '2026-11-18', '2026-11-19', 'approved', 'Diagnóstico médico confidencial')
    RETURNING id
  `;
  sickLeaveId = sl.id;

  await sql`
    INSERT INTO public.personnel_letters (personnel_id, type, date, reason)
    VALUES (${IDS.pWorkerA}, 'AMONESTACION', '2026-11-14', 'Carta Reporte Test')
  `;
});

test('fetchBonosReport: ADMIN, HR, SUPERVISOR y AIRPORT_ASSISTANT reciben extras, transportes y bonos; SAFETY_OFFICER/USER denegados', async () => {
  for (const role of REPORT_ROLES) {
    const res = await RQ.fetchBonosReport(client(role), deps, { from: FROM, to: TO });
    assert.ok(!('error' in res), `${role} no debe fallar: ${res.error}`);
    assert.ok(res.shifts.some((s) => s.id === extraShiftId), `${role} debe ver turno extra`);
    assert.ok(res.transports.some((t) => t.observations === 'Transporte Reporte Test'), `${role} debe ver transporte PROPIO`);
    assert.ok(res.specialBonuses.some((b) => b.ot_number === 'OT-REP-TEST' && Number(b.amount) === 15000), `${role} debe ver bono activo`);
  }

  const safetyRes = await RQ.fetchBonosReport(client('SAFETY_OFFICER'), deps, { from: FROM, to: TO });
  assert.deepEqual(safetyRes, { shifts: [], transports: [], specialBonuses: [] }, 'SAFETY_OFFICER no debe ver filas de bonos/extras/transportes');
  const safetyRpc = await client('SAFETY_OFFICER').rpc('get_report_bonus_records', { p_from: FROM, p_to: TO });
  assert.ok(safetyRpc.error, 'SAFETY_OFFICER debe ser denegado por get_report_bonus_records');

  await assert.rejects(
    RQ.fetchBonosReport(client('USER'), deps, { from: FROM, to: TO }),
    /42501|No autorizado/,
    'USER no debe consultar reporte de bonos'
  );
});

test('GeoVictoria y Permisos (get_report_leaves_export): enmascara tipo médico y oculta motivo fuera de ADMIN/HR', async () => {
  for (const role of ['ADMIN', 'HR']) {
    const gv = await RQ.fetchGeoVictoriaInputs(client(role), deps, { startDate: FROM, endDate: TO, onlyManual: false });
    const sick = gv.leaves.find((l) => l.id === sickLeaveId);
    assert.ok(sick, `${role} debe ver licencia`);
    assert.equal(sick.type, 'sick', `${role} ve tipo real sick`);
    assert.equal(sick.reason, 'Diagnóstico médico confidencial', `${role} ve motivo`);
  }

  for (const role of ['SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const perm = await RQ.fetchPermisosInputs(client(role), deps, { startDate: FROM, endDate: TO, onlyNew: false });
    assert.ok(perm, `${role} debe recibir inputs de permisos`);
    const vac = perm.leavesRaw.find((l) => l.id === vacLeaveId);
    const sick = perm.leavesRaw.find((l) => l.id === sickLeaveId);
    assert.ok(vac && vac.type === 'vacation', `${role} ve vacation`);
    assert.ok(sick, `${role} recibe la fila filtrada por tipo real sick en SQL`);
    assert.equal(sick.type, 'reserved_absence', `${role} debe recibir tipo enmascarado reserved_absence`);
    assert.equal(sick.reason, null, `${role} no debe recibir motivo médico`);
    assert.ok(perm.cancelledAssignments.some((a) => a.id === cancelledShiftId), `${role} ve cancelación manual`);
  }

  for (const denied of ['SAFETY_OFFICER', 'USER']) {
    await assert.rejects(
      RQ.fetchLeavesExport(client(denied), { start: FROM, end: TO }),
      /42501|No autorizado/,
      `${denied} no debe ejecutar get_report_leaves_export`
    );
  }
});

test('fetchIndividualRoster y fetchPersonnelLetters (warnings): datos operacionales correctos y sin columnas confidenciales', async () => {
  for (const role of REPORT_ROLES) {
    const roster = await RQ.fetchIndividualRoster(client(role), deps, IDS.pWorkerA, FROM, TO);
    assert.ok(!('error' in roster), `${role} debe obtener roster individual`);
    assert.equal(roster.personnel.id, IDS.pWorkerA);
    for (const col of P.CONFIDENTIAL_PERSONNEL_COLUMNS) {
      assert.ok(!(col in roster.personnel), `${role} no debe recibir ${col}`);
    }
    const sick = roster.leaves.find((l) => l.id === sickLeaveId);
    assert.ok(sick, `${role} debe ver ausencia en roster`);
    assert.ok(!('reason' in sick), 'proyección operacional de leaves nunca incluye reason');
    if (role === 'SUPERVISOR' || role === 'AIRPORT_ASSISTANT') {
      assert.equal(sick.type, 'reserved_absence');
    } else {
      assert.equal(sick.type, 'sick');
    }

    const letters = await RQ.fetchPersonnelLetters(client(role), deps, { startDate: FROM, endDate: TO, type: 'AMONESTACION' });
    assert.ok(letters.some((l) => l.reason === 'Carta Reporte Test' && l.personnel.id === IDS.pWorkerA), `${role} debe ver carta en warnings`);
  }
});

test('markGeovDownloaded: ADMIN/HR actualizan leaves y shift_assignments con cliente de usuario; SUPERVISOR no actualiza leaves directo', async () => {
  const now = new Date().toISOString();
  const supRes = await RQ.markGeovDownloaded(client('SUPERVISOR'), client('SUPERVISOR'), [vacLeaveId], [cancelledShiftId], now);
  assert.equal(supRes.leaves, 0, 'SUPERVISOR no debe poder actualizar leaves directamente bajo RLS');
  assert.equal(supRes.assignments, 1, 'SUPERVISOR sí puede actualizar shift_assignments bajo RLS');

  const hrRes = await RQ.markGeovDownloaded(client('HR'), client('HR'), [vacLeaveId], [cancelledShiftId], now);
  assert.equal(hrRes.leaves, 1, 'HR sí actualiza leaves bajo RLS');
  assert.equal(hrRes.assignments, 1, 'HR sí actualiza shift_assignments bajo RLS');
});
