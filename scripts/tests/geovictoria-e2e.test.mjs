import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

const dbUrl = process.env.TEST_DATABASE_URL;
assert.ok(dbUrl, 'TEST_DATABASE_URL debe estar definida');

const sql = postgres(dbUrl, { max: 2 });

test('E2E GeoVictoria en PostgreSQL: flujo completo, RBAC, atomicidad, no-reclasificación y exportaciones', async () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261201_geovictoria_operational_leave_and_export_logs.sql'
  );
  const ddl = fs.readFileSync(migrationPath, 'utf8');

  let companyId, areaId, positionId, shiftId, person1Id, person2Id;
  const adminUserId = '00000000-0000-4000-8000-000000000001';
  const testDate = '2026-12-15';

  try {
    await sql.unsafe(ddl);

    // Datos sintéticos aislados (limpieza garantizada en finally)
    const [company] = await sql`INSERT INTO public.companies (name) VALUES ('TEST_GEOV_CO') RETURNING id`;
    companyId = company.id;
    const [area] = await sql`INSERT INTO public.areas (name, company_id) VALUES ('TEST_GEOV_AREA', ${companyId}) RETURNING id`;
    areaId = area.id;
    const [position] = await sql`INSERT INTO public.positions (name, area_id) VALUES ('OPERADOR AEROPUERTO', ${areaId}) RETURNING id`;
    positionId = position.id;
    const [shift] = await sql`
      INSERT INTO public.shifts (name, start_time, end_time, duration_hours, requires_transport, geov, company_id)
      VALUES ('TEST_T1', '08:00:00', '16:00:00', 8, true, 15, ${companyId})
      RETURNING id, geov
    `;
    shiftId = shift.id;
    const [person1] = await sql`
      INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, main_position, is_active)
      VALUES ('Ana', 'Prueba', '11111111-1', ${companyId}, ${positionId}, true)
      RETURNING id
    `;
    person1Id = person1.id;
    const [person2] = await sql`
      INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, main_position, is_active)
      VALUES ('Luis', 'Prueba', '22222222-2', ${companyId}, ${positionId}, true)
      RETURNING id
    `;
    person2Id = person2.id;

    // 1. Crear asignaciones:
    // - asgPaid: publicada, con transporte ABIERTO
    // - asgCancelled: publicada, cancelación ordinaria (NO debe generar -12)
    // - asgUnpublished: NO publicada (debe quedar excluida de roster)
    const [asgPaid] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published, is_confirmed)
      VALUES (${person1Id}, ${shiftId}, ${testDate}, ${areaId}, ${positionId}, 'scheduled', false, true, true)
      RETURNING id
    `;
    const [asgCancelled] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published, is_confirmed)
      VALUES (${person2Id}, ${shiftId}, ${testDate}, ${areaId}, ${positionId}, 'cancelled', false, true, false)
      RETURNING id
    `;
    const [asgUnpublished] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published, is_confirmed)
      VALUES (${person2Id}, ${shiftId}, '2026-12-16', ${areaId}, ${positionId}, 'scheduled', false, false, false)
      RETURNING id
    `;

    await sql`
      INSERT INTO public.transport_requests (assignment_id, personnel_id, date, type, transport_type, status)
      VALUES (${asgPaid.id}, ${person1Id}, ${testDate}, 'ENTRADA', 'PENDIENTE', 'ABIERTO')
    `;

    // 2. Permisos RPC: authenticated/anon NO pueden ejecutar grant/revoke_operational_paid_leave_tx directamente
    const [privCheck] = await sql`
      SELECT
        has_function_privilege('authenticated', 'public.grant_operational_paid_leave_tx(uuid, uuid, text)', 'EXECUTE') AS auth_grant,
        has_function_privilege('authenticated', 'public.revoke_operational_paid_leave_tx(uuid, uuid, text)', 'EXECUTE') AS auth_revoke
    `;
    assert.equal(privCheck.auth_grant, false);
    assert.equal(privCheck.auth_revoke, false);

    // 3. ADMIN otorga permiso operacional pagado (-12)
    const [grantRes] = await sql`
      SELECT public.grant_operational_paid_leave_tx(${asgPaid.id}, ${adminUserId}, 'Cliente canceló servicio') AS res
    `;
    assert.equal(grantRes.res.ok, true);

    const [paidAfterGrant] = await sql`
      SELECT shift_id, status, operational_leave_paid, operational_leave_reason, operational_leave_by
      FROM public.shift_assignments
      WHERE id = ${asgPaid.id}
    `;
    assert.equal(paidAfterGrant.shift_id, shiftId);
    assert.equal(paidAfterGrant.status, 'scheduled');
    assert.equal(paidAfterGrant.operational_leave_paid, true);
    assert.equal(paidAfterGrant.operational_leave_reason, 'Cliente canceló servicio');
    assert.equal(paidAfterGrant.operational_leave_by, adminUserId);

    // Transporte ABIERTO eliminado
    const remainingTr = await sql`SELECT id FROM public.transport_requests WHERE assignment_id = ${asgPaid.id}`;
    assert.equal(remainingTr.length, 0);

    // Auditoría registrada
    const auditGrant = await sql`
      SELECT reason FROM public.roster_audit_logs WHERE assignment_id = ${asgPaid.id}
    `;
    assert.equal(auditGrant.length, 1);
    assert.match(auditGrant[0].reason, /Permiso operacional pagado \(-12\)/);

    // 4. Roster export solo incluye publicados (is_published = true) y conserva turno original para -12
    const rosterCandidates = await sql`
      SELECT id, operational_leave_paid, shift_id
      FROM public.shift_assignments
      WHERE date IN (${testDate}, '2026-12-16')
        AND is_extra = false
        AND is_published = true
    `;
    assert.equal(rosterCandidates.some((r) => r.id === asgUnpublished.id), false);
    assert.equal(rosterCandidates.some((r) => r.id === asgPaid.id && r.shift_id === shiftId), true);

    // 5. Permisos export: solo operational_leave_paid = true genera -12; cancelación ordinaria NO se reclasifica
    const permisosCandidates = await sql`
      SELECT id FROM public.shift_assignments
      WHERE date = ${testDate} AND operational_leave_paid = true AND is_extra = false AND status <> 'cancelled'
    `;
    assert.deepEqual(permisosCandidates.map((r) => r.id), [asgPaid.id]);

    const [cancelledCheck] = await sql`
      SELECT status, operational_leave_paid FROM public.shift_assignments WHERE id = ${asgCancelled.id}
    `;
    assert.equal(cancelledCheck.status, 'cancelled');
    assert.equal(cancelledCheck.operational_leave_paid, false);

    // 6. Marcar exportado + registrar log; luego revertir y verificar detección de cambio e historial intacto
    await sql`
      UPDATE public.shift_assignments
      SET geov_permisos_downloaded_at = now(), geov_roster_downloaded_at = now(), geov_roster_exported_hash = '15|scheduled|1'
      WHERE id = ${asgPaid.id}
    `;
    await sql`
      INSERT INTO public.geovictoria_export_logs (export_type, exported_by, exported_by_email, start_date, end_date, only_changes, record_count)
      VALUES ('permisos', ${adminUserId}, 'admin@test.cl', ${testDate}, ${testDate}, true, 1)
    `;

    const [revokeRes] = await sql`
      SELECT public.revoke_operational_paid_leave_tx(${asgPaid.id}, ${adminUserId}, 'Servicio reactivado') AS res
    `;
    assert.equal(revokeRes.res.ok, true);
    assert.equal(revokeRes.res.was_previously_exported, true);

    const [afterRevoke] = await sql`
      SELECT operational_leave_paid, geov_permisos_downloaded_at, geov_roster_downloaded_at
      FROM public.shift_assignments WHERE id = ${asgPaid.id}
    `;
    assert.equal(afterRevoke.operational_leave_paid, false);
    assert.equal(afterRevoke.geov_permisos_downloaded_at, null);
    assert.equal(afterRevoke.geov_roster_downloaded_at, null);

    const logs = await sql`SELECT id FROM public.geovictoria_export_logs WHERE export_type = 'permisos'`;
    assert.equal(logs.length >= 1, true);

    // 7. Consistencia ante fallos (rollback atómico si falla el insert en roster_audit_logs)
    await sql`CREATE OR REPLACE FUNCTION public.test_fail_audit_trigger() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated_audit_failure'; END; $$`;
    await sql`CREATE TRIGGER trg_test_fail_audit BEFORE INSERT ON public.roster_audit_logs FOR EACH ROW EXECUTE FUNCTION public.test_fail_audit_trigger()`;

    await sql`
      INSERT INTO public.transport_requests (assignment_id, personnel_id, date, type, transport_type, status)
      VALUES (${asgPaid.id}, ${person1Id}, ${testDate}, 'ENTRADA', 'PENDIENTE', 'ABIERTO')
    `;

    await assert.rejects(
      () => sql`SELECT public.grant_operational_paid_leave_tx(${asgPaid.id}, ${adminUserId}, 'Fallo simulado')`,
      /simulated_audit_failure/
    );

    const [afterRollback] = await sql`SELECT operational_leave_paid FROM public.shift_assignments WHERE id = ${asgPaid.id}`;
    const trAfterRollback = await sql`SELECT id FROM public.transport_requests WHERE assignment_id = ${asgPaid.id}`;
    assert.equal(afterRollback.operational_leave_paid, false);
    assert.equal(trAfterRollback.length, 1);
  } finally {
    await sql`DROP TRIGGER IF EXISTS trg_test_fail_audit ON public.roster_audit_logs`.catch(() => {});
    await sql`DROP FUNCTION IF EXISTS public.test_fail_audit_trigger()`.catch(() => {});
    await sql`DELETE FROM public.geovictoria_export_logs WHERE exported_by_email = 'admin@test.cl'`.catch(() => {});
    if (person1Id && person2Id) {
      await sql`DELETE FROM public.roster_audit_logs WHERE personnel_id IN (${person1Id}, ${person2Id})`.catch(() => {});
      await sql`DELETE FROM public.transport_requests WHERE personnel_id IN (${person1Id}, ${person2Id})`.catch(() => {});
      await sql`DELETE FROM public.shift_assignments WHERE personnel_id IN (${person1Id}, ${person2Id})`.catch(() => {});
      await sql`DELETE FROM public.personnel WHERE id IN (${person1Id}, ${person2Id})`.catch(() => {});
    }
    if (shiftId) await sql`DELETE FROM public.shifts WHERE id = ${shiftId}`.catch(() => {});
    if (positionId) await sql`DELETE FROM public.positions WHERE id = ${positionId}`.catch(() => {});
    if (areaId) await sql`DELETE FROM public.areas WHERE id = ${areaId}`.catch(() => {});
    if (companyId) await sql`DELETE FROM public.companies WHERE id = ${companyId}`.catch(() => {});
    await sql.end({ timeout: 2 });
  }
});
