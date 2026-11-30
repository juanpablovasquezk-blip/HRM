/**
 * [INTEGRACIÓN PG REAL] Módulo Dashboard: proyecciones get_dashboard_leave_stats, get_dashboard_birthdays y
 * get_dashboard_compliance bajo RLS real para los 6 roles.
 * Ejecutar: powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-dashboard.test.mjs -Port 54351
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, userClient, ROLE_USERS, IDS } from '../lib/rls-test-kit.mjs';

const sql = connect();
after(() => sql.end());
const c = (role) => userClient(sql, ROLE_USERS[role]);

test('get_dashboard_birthdays: devuelve nombre + día/mes (sin año/birth_date) a roles operacionales; niega USER', async () => {
  await sql.unsafe(`UPDATE public.personnel SET birth_date = '1990-05-15' WHERE id = $1`, [IDS.pWorkerA]);
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER']) {
    const res = await c(role).rpc('get_dashboard_birthdays', { p_month: 5 });
    assert.equal(res.error, null, `${role}: ${res.error?.message}`);
    const row = res.data.find((r) => r.personnel_id === IDS.pWorkerA);
    assert.ok(row, `${role} debe ver cumpleaños del mes`);
    assert.equal(row.birth_month, 5);
    assert.equal(row.birth_day, 15);
    assert.ok(!('birth_date' in row) && !('birth_year' in row) && !('rut' in row), 'sin año ni datos confidenciales');
  }
  const u = await c('USER').rpc('get_dashboard_birthdays', { p_month: 5 });
  assert.ok(u.error, 'USER denegado');
});

test('get_dashboard_leave_stats: entrega agregados sin personas/motivos a gestión; niega SAFETY_OFFICER y USER', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT']) {
    const res = await c(role).rpc('get_dashboard_leave_stats', { p_start: '2026-01-01', p_end: '2026-12-31' });
    assert.equal(res.error, null, `${role}: ${res.error?.message}`);
    const kinds = new Set(res.data.map((r) => r.kind));
    assert.ok(kinds.has('sick') && kinds.has('vacation') && kinds.has('non_personal_total'));
    for (const row of res.data) {
      assert.ok(!('personnel_id' in row) && !('reason' in row), 'sin identidad ni motivo');
    }
  }
  for (const denied of ['SAFETY_OFFICER', 'USER']) {
    const res = await c(denied).rpc('get_dashboard_leave_stats', { p_start: '2026-01-01', p_end: '2026-12-31' });
    assert.ok(res.error, `${denied} debe ser denegado`);
  }
});

test('get_dashboard_compliance: entrega bandera booleana y documentos faltantes sin valores confidenciales; niega USER', async () => {
  for (const role of ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT', 'SAFETY_OFFICER']) {
    const res = await c(role).rpc('get_dashboard_compliance', { p_company_id: IDS.company });
    assert.equal(res.error, null, `${role}: ${res.error?.message}`);
    assert.ok(res.data.length >= 1, `${role} debe ver filas de cumplimiento de la empresa`);
    const row = res.data[0];
    assert.equal(typeof row.profile_incomplete, 'boolean');
    assert.ok(Array.isArray(row.missing_doc_names));
    for (const forbidden of ['afp', 'health_system', 'bank_account_number', 'emergency_contact_phone', 'file_url']) {
      assert.ok(!(forbidden in row), `no debe exponer ${forbidden}`);
    }
  }
  const u = await c('USER').rpc('get_dashboard_compliance', { p_company_id: IDS.company });
  assert.ok(u.error, 'USER denegado');
});
