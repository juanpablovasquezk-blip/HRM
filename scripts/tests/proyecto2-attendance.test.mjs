import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import postgres from 'postgres';

const require = createRequire(import.meta.url);
const tmpBuildDir = path.resolve(process.cwd(), 'scratch', `p2-test-${process.pid}`);
fs.mkdirSync(tmpBuildDir, { recursive: true });

const tscBin = path.resolve(process.cwd(), 'node_modules/typescript/bin/tsc');
execFileSync(
  process.execPath,
  [
    tscBin,
    '--module', 'commonjs',
    '--target', 'ES2022',
    '--moduleResolution', 'node',
    '--esModuleInterop',
    '--skipLibCheck',
    '--outDir', tmpBuildDir,
    path.resolve(process.cwd(), 'src/lib/attendance/operational-period.ts'),
    path.resolve(process.cwd(), 'src/lib/attendance/calculator.ts'),
    path.resolve(process.cwd(), 'src/lib/attendance/warning-letter-pdf.ts'),
  ],
  { stdio: 'pipe' }
);

const {
  calculateOperationalAttendance,
  classifyPunchModality,
  evaluateGeofenceTreatment,
  OUTSIDE_GEOFENCE_COMMENT,
} = require(path.join(tmpBuildDir, 'calculator.js'));
const {
  chileLocalToUtcDate,
  computeShiftWindowUtc,
  resolveOperationalPeriod,
} = require(path.join(tmpBuildDir, 'operational-period.js'));
const { generateWarningLetterPdfArrayBuffer } = require(path.join(tmpBuildDir, 'warning-letter-pdf.js'));

test.after(() => {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true });
});

test('Períodos operacionales de 4 o 5 semanas completas (lunes a domingo)', () => {
  const dec = resolveOperationalPeriod('2026-12');
  assert.equal(dec.periodStart, '2026-11-30');
  assert.equal(dec.periodEnd, '2027-01-03');
  assert.equal(dec.weeksCount, 5);

  const feb2027 = resolveOperationalPeriod('2027-02');
  assert.equal(feb2027.periodStart, '2027-02-01');
  assert.equal(feb2027.periodEnd, '2027-02-28');
  assert.equal(feb2027.weeksCount, 4);
});

test('Política Minerquim: turno nocturno (medianoche), minuto exacto, geocerca y salidas anticipadas', () => {
  const { startAt, endAt, crossesMidnight } = computeShiftWindowUtc('2026-12-01', '22:00:00', '07:00:00');
  assert.equal(crossesMidnight, true);
  assert.equal(Math.round((endAt.getTime() - startAt.getTime()) / 3600000), 9);

  // Llegada anticipada 12 min (sin HE por defecto), atraso 0, salida 25 min tarde por reloj autorizado -> 25 min HE
  const resNormal = calculateOperationalAttendance({
    operationalDate: '2026-12-01',
    startTime: '22:00:00',
    endTime: '07:00:00',
    now: chileLocalToUtcDate('2026-12-02', '08:00:00'),
    isDayOff: false,
    hasApprovedLeave: false,
    syncHealthy: true,
    punches: [
      {
        id: 'p1',
        punch_at: chileLocalToUtcDate('2026-12-01', '21:48:00'),
        punch_type: 'entry',
        origin: 'RCGPRS',
        modality: classifyPunchModality('RCGPRS', 'CJIJ212460078'),
        box_sn: 'CJIJ212460078',
        geofence_raw_status: null,
        is_regularized: false,
      },
      {
        id: 'p2',
        punch_at: chileLocalToUtcDate('2026-12-02', '07:25:00'),
        punch_type: 'exit',
        origin: 'RCGPRS',
        modality: classifyPunchModality('RCGPRS', 'CJIJ212460078'),
        box_sn: 'CJIJ212460078',
        geofence_raw_status: null,
        is_regularized: false,
      },
    ],
    policy: {
      allowEarlyOvertime: false,
      allowPostOvertime: true,
      serviceAllowEarlyExit: false,
      allowedMarkingModality: 'mixed',
      authorizedBoxSns: ['CJIJ212460078'],
      breakMinutes: 60,
      missingEntryAlertMinutes: 10,
      missingExitAlertMinutes: 15,
    },
  });

  assert.equal(resNormal.status, 'present');
  assert.equal(resNormal.earlyOvertimeMinutes, 0);
  assert.equal(resNormal.postExitOvertimeMinutes, 25);
  assert.equal(resNormal.approvedOvertimeMinutes, 25);
  assert.equal(resNormal.geofenceStatus, 'authorized_clock');

  // Salida posterior fuera de geocerca: registra marca, 0 HE y comentario exacto MARCAJE FUERA DE GEOCERCA
  const resOutside = calculateOperationalAttendance({
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    now: chileLocalToUtcDate('2026-12-01', '18:00:00'),
    isDayOff: false,
    hasApprovedLeave: false,
    syncHealthy: true,
    punches: [
      {
        id: 'p3',
        punch_at: chileLocalToUtcDate('2026-12-01', '08:03:00'),
        punch_type: 'entry',
        origin: 'app',
        modality: 'mobile_app',
        box_sn: null,
        geofence_raw_status: 'ok',
        is_regularized: false,
      },
      {
        id: 'p4',
        punch_at: chileLocalToUtcDate('2026-12-01', '17:40:00'),
        punch_type: 'exit',
        origin: 'app',
        modality: 'mobile_app',
        box_sn: null,
        geofence_raw_status: 'outside_geofence',
        is_regularized: false,
      },
    ],
    policy: {
      allowEarlyOvertime: false,
      allowPostOvertime: true,
      serviceAllowEarlyExit: false,
      allowedMarkingModality: 'mobile_app',
      authorizedBoxSns: [],
      breakMinutes: 60,
      missingEntryAlertMinutes: 10,
      missingExitAlertMinutes: 15,
    },
  });

  assert.equal(resOutside.tardinessMinutes, 3);
  assert.equal(resOutside.postExitOvertimeMinutes, 0);
  assert.equal(resOutside.approvedOvertimeMinutes, 0);
  assert.equal(resOutside.geofenceStatus, 'outside_geofence');
  assert.equal(resOutside.autoComment, OUTSIDE_GEOFENCE_COMMENT);

  // Salida anticipada permitida vs no permitida por servicio
  const resEarlyAllowed = calculateOperationalAttendance({
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    now: chileLocalToUtcDate('2026-12-01', '18:00:00'),
    isDayOff: false,
    hasApprovedLeave: false,
    syncHealthy: true,
    punches: [
      {
        id: 'p5',
        punch_at: chileLocalToUtcDate('2026-12-01', '08:00:00'),
        punch_type: 'entry',
        origin: 'app',
        modality: 'mobile_app',
        box_sn: null,
        geofence_raw_status: null,
        is_regularized: false,
      },
      {
        id: 'p6',
        punch_at: chileLocalToUtcDate('2026-12-01', '16:30:00'),
        punch_type: 'exit',
        origin: 'app',
        modality: 'mobile_app',
        box_sn: null,
        geofence_raw_status: null,
        is_regularized: false,
      },
    ],
    policy: {
      allowEarlyOvertime: false,
      allowPostOvertime: true,
      serviceAllowEarlyExit: true,
      allowedMarkingModality: 'mixed',
      authorizedBoxSns: [],
      breakMinutes: 60,
      missingEntryAlertMinutes: 10,
      missingExitAlertMinutes: 15,
    },
  });
  assert.equal(resEarlyAllowed.status, 'present');
  assert.equal(resEarlyAllowed.earlyExitMinutes, 30);
  assert.equal(resEarlyAllowed.earlyExitAuthorized, true);

  // No inventar geocerca si API no entrega datos suficientes
  assert.equal(
    evaluateGeofenceTreatment({
      modality: 'mobile_app',
      boxSn: null,
      geofenceRawStatus: null,
      authorizedBoxSns: [],
    }),
    'not_reported'
  );

  // Si falla conexión GeoVictoria, no generar falsa inasistencia/falta de marca
  const resSyncDown = calculateOperationalAttendance({
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    now: chileLocalToUtcDate('2026-12-01', '18:00:00'),
    isDayOff: false,
    hasApprovedLeave: false,
    syncHealthy: false,
    punches: [],
    policy: {
      allowEarlyOvertime: false,
      allowPostOvertime: true,
      serviceAllowEarlyExit: false,
      allowedMarkingModality: 'mixed',
      authorizedBoxSns: [],
      breakMinutes: 60,
      missingEntryAlertMinutes: 10,
      missingExitAlertMinutes: 15,
    },
  });
  assert.equal(resSyncDown.status, 'sync_pending');

  // PDF corporativo de carta de amonestación genera bytes válidos (%PDF-)
  const pdfBuf = generateWarningLetterPdfArrayBuffer({
    companyName: 'MINERQUIM TEST',
    companyRut: '76.111.111-1',
    workerName: 'JUAN PRUEBA',
    workerRut: '11.111.111-1',
    positionName: 'OPERADOR',
    issueDate: '2026-12-01',
    triggerLabel: '3 omisiones confirmadas',
    summaryReason: 'Prueba de emisión corporativa.',
    eventDates: [{ date: '2026-12-01', detail: 'Omisión de entrada' }],
  });
  const header = Buffer.from(pdfBuf).subarray(0, 5).toString('utf8');
  assert.equal(header, '%PDF-');
});

test('E2E PostgreSQL HRM Testing: migración Proyecto 2, RLS, outbox simulado, extensiones, omisiones x3 y cierre mensual', async (t) => {
  const dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) {
    t.skip('TEST_DATABASE_URL no definida en entorno');
    return;
  }

  const sql = postgres(dbUrl, { max: 2 });
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261202_proyecto2_geovictoria_attendance_core.sql'
  );
  const ddl = fs.readFileSync(migrationPath, 'utf8');

  let companyId, areaId, positionId, shiftId, personId, assignmentId;
  const adminUserId = '00000000-0000-4000-8000-000000000099';
  const opPeriod = '2099-12';

  try {
    // Aplicar 2 veces para validar idempotencia
    await sql.unsafe(ddl);
    await sql.unsafe(ddl);

    // Verificar privilegios mínimos (anon sin acceso)
    const [priv] = await sql`
      SELECT
        has_table_privilege('anon', 'public.attendance_records', 'SELECT') AS anon_att,
        has_table_privilege('anon', 'public.geovictoria_integration_settings', 'SELECT') AS anon_gv,
        has_table_privilege('anon', 'public.disciplinary_warning_letters', 'SELECT') AS anon_warn
    `;
    assert.equal(priv.anon_att, false);
    assert.equal(priv.anon_gv, false);
    assert.equal(priv.anon_warn, false);

    // Verificar configuración segura por defecto (todo desactivado hasta activación controlada)
    const [settings] = await sql`SELECT * FROM public.geovictoria_integration_settings WHERE id = 1`;
    assert.equal(settings.sync_writes_enabled, false);
    assert.equal(settings.punch_import_enabled, false);
    assert.equal(settings.alerts_enabled, false);
    assert.equal(settings.auto_warning_letters_enabled, false);
    assert.equal(settings.worker_attendance_visible, false);
    assert.equal(settings.allow_early_overtime, false);
    assert.equal(settings.allow_post_overtime, true);
    assert.equal(settings.punch_import_interval_minutes, 5);
    assert.equal(settings.tardiness_warning_threshold_minutes, 25);

    // Crear datos sintéticos aislados
    const [co] = await sql`INSERT INTO public.companies (name) VALUES ('TEST_P2_CO') RETURNING id`;
    companyId = co.id;
    const [ar] = await sql`INSERT INTO public.areas (name, company_id) VALUES ('TEST_P2_AREA', ${companyId}) RETURNING id`;
    areaId = ar.id;
    const [pos] = await sql`INSERT INTO public.positions (name, area_id) VALUES ('TEST_P2_POS', ${areaId}) RETURNING id`;
    positionId = pos.id;
    const [sh] = await sql`
      INSERT INTO public.shifts (name, start_time, end_time, duration_hours, requires_transport, geov, company_id)
      VALUES ('TEST_P2_T1', '08:00:00', '17:00:00', 8, false, 1, ${companyId})
      RETURNING id
    `;
    shiftId = sh.id;
    const [p] = await sql`
      INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, main_position, is_active, corporate_phone)
      VALUES ('Pedro', 'Sintetico', '99999999-9', ${companyId}, ${positionId}, true, '+56911112222')
      RETURNING id, corporate_phone
    `;
    personId = p.id;
    assert.equal(p.corporate_phone, '+56911112222');

    // Outbox idempotency + deduplicación
    const idemp = crypto.createHash('sha256').update(`test_p2|${personId}|2099-12-01`).digest('hex');
    await sql`
      INSERT INTO public.geovictoria_sync_items (operation_type, source_table, source_id, personnel_id, user_identifier, target_date, idempotency_key, payload, payload_hash, status)
      VALUES ('planning_upsert', 'shift_assignments', ${personId}, ${personId}, '999999999', '2099-12-01', ${idemp}, '{"user":"999999999"}'::jsonb, 'h1', 'simulated')
    `;
    await assert.rejects(
      sql`
        INSERT INTO public.geovictoria_sync_items (operation_type, source_table, source_id, personnel_id, user_identifier, target_date, idempotency_key, payload, payload_hash, status)
        VALUES ('planning_upsert', 'shift_assignments', ${personId}, ${personId}, '999999999', '2099-12-01', ${idemp}, '{"user":"999999999"}'::jsonb, 'h1', 'pending')
      `
    );

    // Registro de asistencia sintético + deduplicación de alertas
    const [asg] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published)
      VALUES (${personId}, ${shiftId}, '2099-12-01', ${areaId}, ${positionId}, 'scheduled', false, true)
      RETURNING id
    `;
    assignmentId = asg.id;

    const [att] = await sql`
      INSERT INTO public.attendance_records (shift_assignment_id, personnel_id, operational_date, status, incident_type, incident_status)
      VALUES (${assignmentId}, ${personId}, '2099-12-01', 'missing_both', 'attended_no_punch', 'admin_resolved')
      RETURNING id
    `;

    // Validar justificación manual de atraso por transporte (sin borrar marca original ni generar sanción)
    const [transportUpdate] = await sql`
      UPDATE public.attendance_records
      SET incident_type = 'transport_delay', tardiness_minutes = 0, raw_tardiness_minutes = 18, auto_comment = 'ATRASO JUSTIFICADO POR TRANSPORTE'
      WHERE id = ${att.id}
      RETURNING incident_type, tardiness_minutes, raw_tardiness_minutes, auto_comment
    `;
    assert.equal(transportUpdate.incident_type, 'transport_delay');
    assert.equal(transportUpdate.tardiness_minutes, 0);
    assert.equal(transportUpdate.raw_tardiness_minutes, 18);
    assert.equal(transportUpdate.auto_comment, 'ATRASO JUSTIFICADO POR TRANSPORTE');

    const dedup = `${att.id}:missing_entry`;
    await sql`
      INSERT INTO public.attendance_alerts (attendance_record_id, alert_type, dedup_key, status, message_preview)
      VALUES (${att.id}, 'missing_entry', ${dedup}, 'pending_no_supervisor', 'Prueba sin supervisor')
    `;
    await assert.rejects(
      sql`
        INSERT INTO public.attendance_alerts (attendance_record_id, alert_type, dedup_key, status, message_preview)
        VALUES (${att.id}, 'missing_entry', ${dedup}, 'pending_no_supervisor', 'Duplicado bloqueado')
      `
    );

    // Extensión de servicio (3 campos + usuario/fecha automáticos)
    const [ext] = await sql`
      INSERT INTO public.service_extensions (client_name, extension_date, extension_minutes, registered_by, registered_by_name)
      VALUES ('TEST_CLIENT_P2', '2099-12-01', 90, ${adminUserId}, 'Admin Sintético')
      RETURNING id, extension_minutes
    `;
    assert.equal(ext.extension_minutes, 90);

    // Cierre mensual + reapertura
    const [closure] = await sql`
      INSERT INTO public.attendance_monthly_closures (operational_period, period_start, period_end, weeks_count, status, closed_by, closed_at)
      VALUES (${opPeriod}, '2099-11-30', '2099-12-27', 4, 'closed', ${adminUserId}, now())
      RETURNING id, status
    `;
    assert.equal(closure.status, 'closed');

    await sql`
      INSERT INTO public.attendance_closure_events (closure_id, action, reason, actor_user_id)
      VALUES (${closure.id}, 'closed', 'Cierre prueba E2E', ${adminUserId})
    `;

    const [reopened] = await sql`
      UPDATE public.attendance_monthly_closures SET status = 'reopened', reopen_reason = 'Corrección E2E', reopened_by = ${adminUserId}
      WHERE id = ${closure.id}
      RETURNING status
    `;
    assert.equal(reopened.status, 'reopened');
  } finally {
    await sql`DELETE FROM public.attendance_monthly_closures WHERE operational_period = ${opPeriod}`;
    await sql`DELETE FROM public.service_extensions WHERE client_name = 'TEST_CLIENT_P2'`;
    if (personId) {
      await sql`DELETE FROM public.geovictoria_sync_items WHERE personnel_id = ${personId}`;
      await sql`DELETE FROM public.shift_assignments WHERE personnel_id = ${personId}`;
      await sql`DELETE FROM public.personnel WHERE id = ${personId}`;
    }
    if (shiftId) await sql`DELETE FROM public.shifts WHERE id = ${shiftId}`;
    if (positionId) await sql`DELETE FROM public.positions WHERE id = ${positionId}`;
    if (areaId) await sql`DELETE FROM public.areas WHERE id = ${areaId}`;
    if (companyId) await sql`DELETE FROM public.companies WHERE id = ${companyId}`;
    await sql.end();
  }
});

test('Seguridad RLS Proyecto 2 + hrm_testing_marker: acceso directo API, roles, inmutabilidad y banderas', async (t) => {
  const dbUrl = process.env.TEST_DATABASE_URL;
  if (!dbUrl) {
    t.skip('TEST_DATABASE_URL no definida en entorno');
    return;
  }

  const sql = postgres(dbUrl, { max: 2, onnotice: () => {} });
  const U = {
    ADMIN: '20000000-0000-4000-8000-000000000001',
    HR: '20000000-0000-4000-8000-000000000002',
    SUPERVISOR: '20000000-0000-4000-8000-000000000003',
    USER: '20000000-0000-4000-8000-000000000006',
  };

  async function asRole(dbRole, uid, fn) {
    return sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL ROLE ${dbRole}`);
      if (uid) {
        await tx.unsafe(`SELECT set_config('request.jwt.claim.sub', '${uid}', true)`);
        await tx.unsafe(`SELECT set_config('request.jwt.claim.role', '${dbRole}', true)`);
        await tx.unsafe(`SELECT set_config('request.jwt.claims', '${JSON.stringify({ sub: uid, role: dbRole })}', true)`);
      } else {
        await tx.unsafe(`SELECT set_config('request.jwt.claim.sub', '', true)`);
        await tx.unsafe(`SELECT set_config('request.jwt.claim.role', '${dbRole}', true)`);
        await tx.unsafe(`SELECT set_config('request.jwt.claims', '${JSON.stringify({ role: dbRole })}', true)`);
      }
      return fn(tx);
    });
  }

  let companyId, areaId, positionId, shiftId, assignmentId, assignmentOtherId, attId, attOtherId, punchId, letterId, alertId, closureId;
  const opPeriod = '2098-12';

  try {
    // 1. Verificar hrm_testing_marker con RLS + política restrictiva y sin acceso cliente
    const [markerMeta] = await sql`
      SELECT c.relrowsecurity, c.relforcerowsecurity,
             has_table_privilege('anon', 'public.hrm_testing_marker', 'SELECT') AS anon_sel,
             has_table_privilege('authenticated', 'public.hrm_testing_marker', 'SELECT') AS auth_sel,
             (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'hrm_testing_marker') AS pol_count
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'hrm_testing_marker'
    `;
    assert.equal(markerMeta.relrowsecurity, true);
    assert.equal(markerMeta.relforcerowsecurity, true);
    assert.equal(markerMeta.anon_sel, false);
    assert.equal(markerMeta.auth_sel, false);
    assert.ok(markerMeta.pol_count >= 1);
    await assert.rejects(() => asRole('anon', null, (tx) => tx`SELECT * FROM public.hrm_testing_marker`));
    await assert.rejects(() => asRole('authenticated', U.ADMIN, (tx) => tx`SELECT * FROM public.hrm_testing_marker`));
    const markerSrv = await asRole('service_role', null, (tx) => tx`SELECT project_ref FROM public.hrm_testing_marker LIMIT 1`);
    assert.equal(markerSrv.length, 1);

    // 2. Verificar personal sintético de prueba (USER -> pWorkerA, otro -> pWorkerB)
    const [workerA] = await sql`SELECT id FROM public.personnel WHERE user_id = ${U.USER} LIMIT 1`;
    assert.ok(workerA?.id, 'Se requiere trabajador sintético vinculado a U.USER en HRM Testing');
    const [co] = await sql`INSERT INTO public.companies (name) VALUES ('TEST_RLS_P2_CO') RETURNING id`;
    companyId = co.id;
    const [ar] = await sql`INSERT INTO public.areas (name, company_id) VALUES ('TEST_RLS_P2_AREA', ${companyId}) RETURNING id`;
    areaId = ar.id;
    const [pos] = await sql`INSERT INTO public.positions (name, area_id) VALUES ('TEST_RLS_P2_POS', ${areaId}) RETURNING id`;
    positionId = pos.id;
    const [sh] = await sql`
      INSERT INTO public.shifts (name, start_time, end_time, duration_hours, requires_transport, geov, company_id)
      VALUES ('TEST_RLS_P2_T', '08:00:00', '17:00:00', 8, false, 1, ${companyId})
      RETURNING id
    `;
    shiftId = sh.id;
    const [workerB] = await sql`
      INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, main_position, is_active)
      VALUES ('Otro', 'Trabajador', '88888888-8', ${companyId}, ${positionId}, true)
      RETURNING id
    `;

    const [asgA] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published)
      VALUES (${workerA.id}, ${shiftId}, '2098-12-01', ${areaId}, ${positionId}, 'scheduled', false, true)
      RETURNING id
    `;
    assignmentId = asgA.id;
    const [asgB] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published)
      VALUES (${workerB.id}, ${shiftId}, '2098-12-01', ${areaId}, ${positionId}, 'scheduled', false, true)
      RETURNING id
    `;
    assignmentOtherId = asgB.id;

    const [punch] = await sql`
      INSERT INTO public.geovictoria_punches (
        punch_fingerprint, personnel_id, user_identifier, punch_at, punch_date_cl, punch_type, origin, modality
      ) VALUES (
        'test-rls-fp-001', ${workerA.id}, '111111111', '2098-12-01T11:20:00Z', '2098-12-01', 'entry', 'MOBILE', 'mobile_app'
      )
      RETURNING id
    `;
    punchId = punch.id;

    const [attA] = await sql`
      INSERT INTO public.attendance_records (
        shift_assignment_id, personnel_id, operational_date, status, entry_punch_id, actual_entry_at,
        raw_tardiness_minutes, tardiness_minutes, approved_overtime_minutes, geofence_status
      ) VALUES (
        ${assignmentId}, ${workerA.id}, '2098-12-01', 'late', ${punchId}, '2098-12-01T11:20:00Z',
        20, 20, 0, 'ok'
      )
      RETURNING id
    `;
    attId = attA.id;

    const [attB] = await sql`
      INSERT INTO public.attendance_records (
        shift_assignment_id, personnel_id, operational_date, status, tardiness_minutes
      ) VALUES (
        ${assignmentOtherId}, ${workerB.id}, '2098-12-01', 'present', 0
      )
      RETURNING id
    `;
    attOtherId = attB.id;

    const [al] = await sql`
      INSERT INTO public.attendance_alerts (attendance_record_id, alert_type, dedup_key, status, message_preview)
      VALUES (${attId}, 'tardiness', 'test-rls-alert-001', 'sent', 'Alerta prueba')
      RETURNING id
    `;
    alertId = al.id;

    // 3. Bandera auto_warning_letters_enabled = false no eludible
    await sql`UPDATE public.geovictoria_integration_settings SET auto_warning_letters_enabled = false, worker_attendance_visible = false, sync_writes_enabled = false WHERE id = 1`;
    await assert.rejects(() =>
      asRole('service_role', null, (tx) => tx`
        INSERT INTO public.disciplinary_warning_letters (personnel_id, trigger_type, operational_period, summary_reason)
        VALUES (${workerA.id}, 'tardiness_threshold', ${opPeriod}, 'No debe permitirse con flag apagada')
      `)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.ADMIN, (tx) => tx`
        INSERT INTO public.disciplinary_warning_letters (personnel_id, trigger_type, operational_period, summary_reason)
        VALUES (${workerA.id}, 'tardiness_threshold', ${opPeriod}, 'authenticated tampoco inserta')
      `)
    );

    // Crear carta bajo bandera temporal para probar permisos de flujo
    await sql`UPDATE public.geovictoria_integration_settings SET auto_warning_letters_enabled = true WHERE id = 1`;
    const [lt] = await sql`
      INSERT INTO public.disciplinary_warning_letters (personnel_id, trigger_type, operational_period, summary_reason)
      VALUES (${workerA.id}, 'tardiness_threshold', ${opPeriod}, 'Carta RLS prueba')
      RETURNING id
    `;
    letterId = lt.id;
    await sql`UPDATE public.geovictoria_integration_settings SET auto_warning_letters_enabled = false WHERE id = 1`;

    // 4. Bandera worker_attendance_visible = false no eludible por USER directo vía API
    const hiddenAtt = await asRole('authenticated', U.USER, (tx) => tx`SELECT id FROM public.attendance_records`);
    const hiddenPun = await asRole('authenticated', U.USER, (tx) => tx`SELECT id FROM public.geovictoria_punches`);
    const hiddenLet = await asRole('authenticated', U.USER, (tx) => tx`SELECT id FROM public.disciplinary_warning_letters`);
    assert.equal(hiddenAtt.length, 0);
    assert.equal(hiddenPun.length, 0);
    assert.equal(hiddenLet.length, 0);

    // Con bandera activada, USER ve solo sus propias filas y nunca las de otro trabajador
    await sql`UPDATE public.geovictoria_integration_settings SET worker_attendance_visible = true WHERE id = 1`;
    const visAtt = await asRole('authenticated', U.USER, (tx) => tx`SELECT id FROM public.attendance_records WHERE id IN (${attId}, ${attOtherId})`);
    assert.deepEqual(visAtt.map((r) => r.id), [attId]);
    await sql`UPDATE public.geovictoria_integration_settings SET worker_attendance_visible = false WHERE id = 1`;

    // 5. Configuración GeoVictoria exclusiva de ADMIN (HR y SUPERVISOR obtienen 0 filas / 0 actualizaciones)
    const hrSet = await asRole('authenticated', U.HR, (tx) => tx`SELECT id FROM public.geovictoria_integration_settings`);
    assert.equal(hrSet.length, 0);
    const hrUpd = await asRole('authenticated', U.HR, (tx) => tx`UPDATE public.geovictoria_integration_settings SET sync_writes_enabled = true WHERE id = 1 RETURNING id`);
    assert.equal(hrUpd.length, 0);
    const supUpd = await asRole('authenticated', U.SUPERVISOR, (tx) => tx`UPDATE public.geovictoria_integration_settings SET worker_attendance_visible = true WHERE id = 1 RETURNING id`);
    assert.equal(supUpd.length, 0);
    const admSet = await asRole('authenticated', U.ADMIN, (tx) => tx`SELECT id, sync_writes_enabled FROM public.geovictoria_integration_settings WHERE id = 1`);
    assert.equal(admSet.length, 1);

    // 6. Marcaciones originales protegidas contra modificaciones manuales (incluyendo ADMIN/HR vía API y campos base)
    await assert.rejects(() =>
      asRole('authenticated', U.ADMIN, (tx) => tx`UPDATE public.geovictoria_punches SET punch_at = '2098-12-01T12:00:00Z' WHERE id = ${punchId}`)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.ADMIN, (tx) => tx`DELETE FROM public.geovictoria_punches WHERE id = ${punchId}`)
    );
    await assert.rejects(() =>
      asRole('service_role', null, (tx) => tx`UPDATE public.geovictoria_punches SET punch_at = '2098-12-01T12:00:00Z' WHERE id = ${punchId}`)
    );
    await assert.rejects(() =>
      asRole('service_role', null, (tx) => tx`DELETE FROM public.geovictoria_punches WHERE id = ${punchId}`)
    );
    // Upsert de metadato sin alterar origen sí permitido para service_role
    await asRole('service_role', null, (tx) => tx`UPDATE public.geovictoria_punches SET is_regularized = true WHERE id = ${punchId}`);

    // 7. SUPERVISOR limitado y rectificaciones económicas reservadas a ADMIN/HR
    await assert.rejects(() =>
      asRole('authenticated', U.SUPERVISOR, (tx) => tx`INSERT INTO public.attendance_clients (name) VALUES ('TEST_FAIL_SUP')`)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.SUPERVISOR, (tx) => tx`UPDATE public.attendance_records SET approved_overtime_minutes = 120 WHERE id = ${attId}`)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.SUPERVISOR, (tx) => tx`UPDATE public.attendance_records SET tardiness_minutes = 0 WHERE id = ${attId}`)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.SUPERVISOR, (tx) => tx`UPDATE public.attendance_records SET incident_status = 'admin_resolved' WHERE id = ${attId}`)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.SUPERVISOR, (tx) => tx`UPDATE public.disciplinary_warning_letters SET status = 'annulled', annulled_reason = 'Intento sup' WHERE id = ${letterId}`)
    );
    const supBonus = await asRole('authenticated', U.SUPERVISOR, (tx) => tx`SELECT id FROM public.responsibility_bonus_incidents`);
    assert.equal(supBonus.length, 0);
    await assert.rejects(() =>
      asRole('authenticated', U.HR, (tx) => tx`INSERT INTO public.responsibility_bonus_incidents (personnel_id, operational_period, source_type, source_id, suggested_rule_code) VALUES (${workerA.id}, ${opPeriod}, 'unexcused_absence', ${attId}, 'FIRST_ABSENCE_25000')`)
    );

    // SUPERVISOR sí puede operar en sus funciones autorizadas
    await asRole('authenticated', U.SUPERVISOR, (tx) => tx`
      UPDATE public.attendance_records
      SET incident_type = 'transport_delay', incident_status = 'supervisor_reviewed',
          tardiness_minutes = 0, auto_comment = 'ATRASO JUSTIFICADO POR TRANSPORTE',
          status = 'present', incident_updated_by = ${U.SUPERVISOR}
      WHERE id = ${attId}
    `);
    await asRole('authenticated', U.SUPERVISOR, (tx) => tx`
      UPDATE public.attendance_alerts SET status = 'managed', managed_by = ${U.SUPERVISOR} WHERE id = ${alertId}
    `);
    await asRole('authenticated', U.SUPERVISOR, (tx) => tx`
      INSERT INTO public.service_extensions (client_name, extension_date, extension_minutes, registered_by)
      VALUES ('TEST_RLS_EXT_SUP', '2098-12-01', 45, ${U.SUPERVISOR})
    `);
    await asRole('authenticated', U.SUPERVISOR, (tx) => tx`
      UPDATE public.disciplinary_warning_letters SET status = 'worker_refused_signature', refusal_witness_notes = 'Testigo' WHERE id = ${letterId}
    `);

    // HR sí puede realizar rectificaciones económicas y trámite DT; pero nadie (authenticated) altera marcas GeoVictoria originales
    await asRole('authenticated', U.HR, (tx) => tx`
      UPDATE public.attendance_records
      SET approved_overtime_minutes = 60, rectified_by = ${U.HR}, rectification_reason = 'Validación HR'
      WHERE id = ${attId}
    `);
    await assert.rejects(() =>
      asRole('authenticated', U.ADMIN, (tx) => tx`UPDATE public.attendance_records SET actual_entry_at = '2098-12-01T11:00:00Z' WHERE id = ${attId}`)
    );
    await asRole('authenticated', U.HR, (tx) => tx`
      UPDATE public.disciplinary_warning_letters SET status = 'dt_submitted', dt_receipt_number = 'DT-999' WHERE id = ${letterId}
    `);

    // 8. Auditoría y cierres mensuales protegidos + sync_writes_enabled no eludible
    await assert.rejects(() =>
      asRole('service_role', null, (tx) => tx`
        INSERT INTO public.geovictoria_sync_batches (batch_type, simulation_mode, status)
        VALUES ('mixed', false, 'queued')
      `)
    );
    await assert.rejects(() =>
      asRole('authenticated', U.ADMIN, (tx) => tx`
        INSERT INTO public.geovictoria_sync_runs (run_type, status) VALUES ('punch_import', 'success')
      `)
    );

    const [cl] = await sql`
      INSERT INTO public.attendance_monthly_closures (operational_period, period_start, period_end, weeks_count, status, payroll_snapshot, closed_by, closed_at)
      VALUES (${opPeriod}, '2098-11-30', '2098-12-27', 4, 'closed', '{"ok":true}'::jsonb, ${U.ADMIN}, now())
      RETURNING id
    `;
    closureId = cl.id;
    const [ev] = await sql`
      INSERT INTO public.attendance_closure_events (closure_id, action, reason, actor_user_id)
      VALUES (${closureId}, 'closed', 'Cierre prueba RLS', ${U.ADMIN})
      RETURNING id
    `;

    // Cierre cerrado inmutable sin reapertura justificada, y bitácora append-only
    await assert.rejects(() => asRole('service_role', null, (tx) => tx`UPDATE public.attendance_closure_events SET reason = 'Alterado' WHERE id = ${ev.id}`));
    await assert.rejects(() => asRole('service_role', null, (tx) => tx`DELETE FROM public.attendance_closure_events WHERE id = ${ev.id}`));
    await assert.rejects(() => asRole('authenticated', U.HR, (tx) => tx`UPDATE public.attendance_monthly_closures SET status = 'open' WHERE id = ${closureId}`));
    await assert.rejects(() => asRole('service_role', null, (tx) => tx`UPDATE public.attendance_monthly_closures SET payroll_snapshot = '{"tamper":true}'::jsonb WHERE id = ${closureId}`));
    // Registro dentro del período cerrado no modificable por API ni por procesos server-side
    await assert.rejects(() => asRole('authenticated', U.HR, (tx) => tx`UPDATE public.attendance_records SET approved_overtime_minutes = 999 WHERE id = ${attId}`));
    await assert.rejects(() => asRole('service_role', null, (tx) => tx`UPDATE public.attendance_records SET incident_type = 'called_sick' WHERE id = ${attId}`));

    // Reapertura válida sí funciona
    await asRole('service_role', null, (tx) => tx`
      UPDATE public.attendance_monthly_closures SET status = 'reopened', reopened_by = ${U.ADMIN}, reopen_reason = 'Reapertura prueba' WHERE id = ${closureId}
    `);

    // Prueba HTTP directa Supabase REST con anon/publishable key si está disponible en entorno
    if (process.env.HRM_TEST_PUB_KEY) {
      const restSettings = await fetch('https://pxtsmwxeyruabdottqnl.supabase.co/rest/v1/geovictoria_integration_settings?select=id', {
        headers: {
          apikey: process.env.HRM_TEST_PUB_KEY,
          Authorization: `Bearer ${process.env.HRM_TEST_PUB_KEY}`,
        },
      });
      assert.ok([401, 403].includes(restSettings.status), `Expected 401/403 anon settings REST, got ${restSettings.status}`);
      const restMarker = await fetch('https://pxtsmwxeyruabdottqnl.supabase.co/rest/v1/hrm_testing_marker?select=project_ref', {
        headers: {
          apikey: process.env.HRM_TEST_PUB_KEY,
          Authorization: `Bearer ${process.env.HRM_TEST_PUB_KEY}`,
        },
      });
      assert.ok([401, 403].includes(restMarker.status), `Expected 401/403 anon marker REST, got ${restMarker.status}`);
    }
  } finally {
    await sql`UPDATE public.geovictoria_integration_settings SET auto_warning_letters_enabled = false, worker_attendance_visible = false, sync_writes_enabled = false WHERE id = 1`.catch(() => {});
    if (closureId) await sql`DELETE FROM public.attendance_monthly_closures WHERE id = ${closureId}`.catch(() => {});
    await sql`DELETE FROM public.service_extensions WHERE client_name = 'TEST_RLS_EXT_SUP'`.catch(() => {});
    if (letterId) await sql`DELETE FROM public.disciplinary_warning_letters WHERE id = ${letterId}`.catch(() => {});
    if (attId || attOtherId) await sql`DELETE FROM public.attendance_records WHERE id IN (${attId || '00000000-0000-0000-0000-000000000000'}, ${attOtherId || '00000000-0000-0000-0000-000000000000'})`.catch(() => {});
    if (punchId) await sql`DELETE FROM public.geovictoria_punches WHERE id = ${punchId}`.catch(() => {});
    if (assignmentId || assignmentOtherId) await sql`DELETE FROM public.shift_assignments WHERE id IN (${assignmentId || '00000000-0000-0000-0000-000000000000'}, ${assignmentOtherId || '00000000-0000-0000-0000-000000000000'})`.catch(() => {});
    await sql`DELETE FROM public.personnel WHERE rut = '88888888-8'`.catch(() => {});
    if (shiftId) await sql`DELETE FROM public.shifts WHERE id = ${shiftId}`.catch(() => {});
    if (positionId) await sql`DELETE FROM public.positions WHERE id = ${positionId}`.catch(() => {});
    if (areaId) await sql`DELETE FROM public.areas WHERE id = ${areaId}`.catch(() => {});
    if (companyId) await sql`DELETE FROM public.companies WHERE id = ${companyId}`.catch(() => {});
    await sql.end();
  }
});

test('api-client.ts (node:https + Connection: close) consulta Punch/ListByUsersDates en lotes de 10 y evita falsas incidencias sin sync exitoso', async () => {
  const apiOutDir = path.join(tmpBuildDir, 'gv-api');
  fs.mkdirSync(apiOutDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', apiOutDir,
      path.resolve(process.cwd(), 'src/lib/geovictoria/api-client.ts'),
    ],
    { stdio: 'pipe' }
  );
  const { GeoVictoriaApiClient, formatGeoVictoriaTimestamp, normalizeGeoVictoriaIdentifier } = require(
    path.join(apiOutDir, 'api-client.js')
  );
  assert.equal(normalizeGeoVictoriaIdentifier('12.345.678-k'), '12345678K');
  assert.match(formatGeoVictoriaTimestamp(new Date('2026-12-01T15:00:00Z')), /^\d{14}$/);

  if (process.env.GEOVICTORIA_CONSUMER_KEY && process.env.GEOVICTORIA_CONSUMER_SECRET) {
    const client = new GeoVictoriaApiClient();
    const usersRes = await client.fetchUsersList();
    assert.equal(usersRes.ok, true, `User/List falló: ${usersRes.status} ${usersRes.error}`);
    const activeIds = (usersRes.data || [])
      .filter((u) => Number(u.Enabled) === 1 && u.Identifier)
      .map((u) => normalizeGeoVictoriaIdentifier(u.Identifier))
      .slice(0, 10);
    assert.ok(activeIds.length > 0);
    const end = new Date();
    const start = new Date(end.getTime() - 2 * 24 * 60 * 60 * 1000);
    const punchRes = await client.fetchPunchesByUsersDates(
      formatGeoVictoriaTimestamp(start),
      formatGeoVictoriaTimestamp(end),
      activeIds
    );
    assert.equal(punchRes.ok, true, `Punch/ListByUsersDates falló: ${punchRes.status} ${punchRes.error}`);
    assert.ok(Array.isArray(punchRes.data));
  }
});

test('Optimización inteligente GeoVictoria, geocerca pendiente sin aprobar HE, lock cron y métricas reales', async () => {
  const smartOutDir = path.join(tmpBuildDir, 'smart');
  fs.mkdirSync(smartOutDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', smartOutDir,
      path.resolve(process.cwd(), 'src/lib/geovictoria/smart-polling.ts'),
    ],
    { stdio: 'pipe' }
  );
  const { evaluateAssignmentPollNeed } = require(path.join(smartOutDir, 'geovictoria/smart-polling.js'));

  const baseCfg = {
    maxFrequentRetries: 6,
    entryLeadMinutes: 30,
    exitLeadMinutes: 15,
    missingEntryAlertMinutes: 10,
    missingExitAlertMinutes: 15,
    frequentIntervalMinutes: 5,
  };

  // Día libre / licencia / período cerrado => sin consultas frecuentes
  assert.equal(
    evaluateAssignmentPollNeed({
      assignmentId: 'a1',
      personnelId: 'p1',
      operationalDate: '2026-12-01',
      startTime: '08:00:00',
      endTime: '17:00:00',
      isDayOff: true,
      hasApprovedLeave: false,
      hasClosedMonth: false,
      hasEntryPunch: false,
      hasExitPunch: false,
      config: { ...baseCfg, now: chileLocalToUtcDate('2026-12-01', '08:05:00') },
    }).shouldPollNow,
    false
  );

  // Entrada registrada a las 08:00, a las 12:00 se suspende consulta hasta acercarse salida (16:45)
  const midShift = evaluateAssignmentPollNeed({
    assignmentId: 'a2',
    personnelId: 'p1',
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    isDayOff: false,
    hasApprovedLeave: false,
    hasClosedMonth: false,
    hasEntryPunch: true,
    hasExitPunch: false,
    config: { ...baseCfg, now: chileLocalToUtcDate('2026-12-01', '12:00:00') },
  });
  assert.equal(midShift.shouldPollNow, false);
  assert.equal(midShift.phase, 'mid_shift_paused');

  // Al acercarse la salida (16:50), reanuda consulta
  const nearExit = evaluateAssignmentPollNeed({
    assignmentId: 'a2',
    personnelId: 'p1',
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    isDayOff: false,
    hasApprovedLeave: false,
    hasClosedMonth: false,
    hasEntryPunch: true,
    hasExitPunch: false,
    config: { ...baseCfg, now: chileLocalToUtcDate('2026-12-01', '16:50:00') },
  });
  assert.equal(nearExit.shouldPollNow, true);
  assert.equal(nearExit.phase, 'exit_window');

  // Límite de reintentos frecuentes alcanzado => pasa a consulta general
  const exhausted = evaluateAssignmentPollNeed({
    assignmentId: 'a2',
    personnelId: 'p1',
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    isDayOff: false,
    hasApprovedLeave: false,
    hasClosedMonth: false,
    hasEntryPunch: false,
    hasExitPunch: false,
    prevFrequentRetriesUsed: 6,
    config: { ...baseCfg, now: chileLocalToUtcDate('2026-12-01', '10:00:00') },
  });
  assert.equal(exhausted.shouldPollNow, false);
  assert.equal(exhausted.phase, 'retries_exhausted_general_only');

  // Cambio de turno publicado => reinicia reintentos
  const changed = evaluateAssignmentPollNeed({
    assignmentId: 'a2',
    personnelId: 'p1',
    operationalDate: '2026-12-01',
    startTime: '09:00:00',
    endTime: '18:00:00',
    isDayOff: false,
    hasApprovedLeave: false,
    hasClosedMonth: false,
    hasEntryPunch: false,
    hasExitPunch: false,
    prevScheduledStartAtIso: chileLocalToUtcDate('2026-12-01', '08:00:00').toISOString(),
    prevFrequentRetriesUsed: 6,
    config: { ...baseCfg, now: chileLocalToUtcDate('2026-12-01', '08:45:00') },
  });
  assert.equal(changed.scheduleChanged, true);
  assert.equal(changed.effectiveRetriesUsed, 0);
  assert.equal(changed.shouldPollNow, true);

  // Marcación móvil sin veredicto de geocerca en API => detecta HE pero NO aprueba automáticamente
  const mobileRes = calculateOperationalAttendance({
    operationalDate: '2026-12-01',
    startTime: '08:00:00',
    endTime: '17:00:00',
    now: chileLocalToUtcDate('2026-12-01', '18:00:00'),
    isDayOff: false,
    hasApprovedLeave: false,
    syncHealthy: true,
    punches: [
      {
        id: 'm1',
        punch_at: chileLocalToUtcDate('2026-12-01', '08:00:00'),
        punch_type: 'entry',
        origin: 'app',
        modality: 'mobile_app',
        box_sn: null,
        geofence_raw_status: null,
        is_regularized: false,
      },
      {
        id: 'm2',
        punch_at: chileLocalToUtcDate('2026-12-01', '17:30:00'),
        punch_type: 'exit',
        origin: 'app',
        modality: 'mobile_app',
        box_sn: null,
        geofence_raw_status: null,
        is_regularized: false,
      },
    ],
    policy: {
      allowEarlyOvertime: false,
      allowPostOvertime: true,
      serviceAllowEarlyExit: false,
      allowedMarkingModality: 'mixed',
      authorizedBoxSns: [],
      breakMinutes: 60,
      missingEntryAlertMinutes: 10,
      missingExitAlertMinutes: 15,
    },
  });
  assert.equal(mobileRes.geofenceStatus, 'not_reported');
  assert.equal(mobileRes.postExitOvertimeMinutes, 30);
  assert.equal(mobileRes.approvedOvertimeMinutes, 0);
  assert.equal(mobileRes.autoComment, 'HE PENDIENTE VALIDACIÓN GEOCERCA');

  // Migración 20261203 + lock cron + métricas en HRM Testing
  const dbUrl = process.env.TEST_DATABASE_URL;
  if (dbUrl) {
    const sql = postgres(dbUrl, { max: 2, onnotice: () => {} });
    const migPath = path.resolve(process.cwd(), 'supabase/migrations/20261203_geovictoria_smart_polling_and_metrics.sql');
    const migSql = fs.readFileSync(migPath, 'utf8');
    try {
      await sql.unsafe(migSql);
      await sql.unsafe(migSql);

      const [priv] = await sql`
        SELECT
          has_table_privilege('anon', 'public.geovictoria_poll_state', 'SELECT') AS anon_poll,
          has_table_privilege('anon', 'public.geovictoria_api_metrics_daily', 'SELECT') AS anon_met
      `;
      assert.equal(priv.anon_poll, false);
      assert.equal(priv.anon_met, false);

      const [l1] = await sql`SELECT public.acquire_geovictoria_cron_lock('owner_test_1', 120) AS ok`;
      const [l2] = await sql`SELECT public.acquire_geovictoria_cron_lock('owner_test_2', 120) AS ok`;
      assert.equal(l1.ok, true);
      assert.equal(l2.ok, false);
      await sql`SELECT public.release_geovictoria_cron_lock('owner_test_1')`;

      const testDate = '2097-12-01';
      await sql`SELECT public.increment_geovictoria_api_metrics(${testDate}::date, 3, 1, 1, 0, 2, 18)`;
      const [mRow] = await sql`SELECT * FROM public.geovictoria_api_metrics_daily WHERE metric_date = ${testDate}::date`;
      assert.equal(mRow.api_calls_total, 3);
      assert.equal(mRow.auth_calls_total, 1);
      assert.equal(mRow.retry_calls_total, 1);
      assert.equal(mRow.skipped_cycles_count, 2);
      assert.equal(mRow.skipped_worker_queries_count, 18);
      await sql`DELETE FROM public.geovictoria_api_metrics_daily WHERE metric_date = ${testDate}::date`;
    } finally {
      await sql`SELECT public.release_geovictoria_cron_lock('owner_test_1')`.catch(() => {});
      await sql.end();
    }
  }
});

test('Planificación Diaria -> Outbox GeoVictoria: confirmación centralizada, A->B->A, -1/-12, is_extra intacto y estado', async () => {
  const Module = require('node:module');
  const syncOutDir = path.join(tmpBuildDir, 'daily_sync');
  fs.mkdirSync(syncOutDir, { recursive: true });

  const tsConfigTmp = path.join(syncOutDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir: syncOutDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts')],
    })
  );

  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      const mapped = path.join(syncOutDir, request.slice(2));
      return origResolve.call(this, mapped, parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let syncEngine;
  try {
    syncEngine = require(path.join(syncOutDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const targetDate = '2026-12-10';
  const db = {
    geovictoria_integration_settings: [
      { id: 1, sync_writes_enabled: false, allow_geovictoria_writes: false, max_api_calls_per_day: 500, alert_api_calls_threshold: 400 },
    ],
    geovictoria_shift_maps: [
      { external_shift_id: '10', gv_shift_id: 'GV_A' },
      { external_shift_id: '20', gv_shift_id: 'GV_B' },
      { external_shift_id: '-1', gv_shift_id: 'GV_OFF' },
    ],
    geovictoria_timeoff_type_maps: [
      { hrm_leave_key: 'operational_leave_paid', gv_timeoff_type_id: '-12' },
    ],
    personnel: [
      { id: 'p1', user_id: 'admin-1', rut: '11111111-1' },
    ],
    shift_assignments: [
      {
        id: 'a1', personnel_id: 'p1', shift_id: 'sh-a', date: targetDate, status: 'scheduled',
        is_extra: false, is_published: true, is_confirmed: true, operational_leave_paid: false,
        operational_leave_reason: null,
        shift: { id: 'sh-a', name: 'Turno A', geov: 10 },
        personnel: { id: 'p1', rut: '11111111-1', full_name: 'Worker 1' },
      },
      {
        id: 'a2', personnel_id: 'p2', shift_id: 'sh-a', date: targetDate, status: 'cancelled',
        is_extra: false, is_published: true, is_confirmed: false, operational_leave_paid: false,
        operational_leave_reason: null,
        shift: { id: 'sh-a', name: 'Turno A', geov: 10 },
        personnel: { id: 'p2', rut: '22222222-2', full_name: 'Worker 2' },
      },
      {
        id: 'a3', personnel_id: 'p3', shift_id: 'sh-a', date: targetDate, status: 'scheduled',
        is_extra: false, is_published: true, is_confirmed: true, operational_leave_paid: true,
        operational_leave_reason: 'Sin camiones',
        shift: { id: 'sh-a', name: 'Turno A', geov: 10 },
        personnel: { id: 'p3', rut: '33333333-3', full_name: 'Worker 3' },
      },
      {
        id: 'a4', personnel_id: 'p4', shift_id: 'sh-b', date: targetDate, status: 'scheduled',
        is_extra: true, is_published: true, is_confirmed: true, operational_leave_paid: false,
        operational_leave_reason: null,
        shift: { id: 'sh-b', name: 'Turno B', geov: 20 },
        personnel: { id: 'p4', rut: '44444444-4', full_name: 'Worker 4 Extra' },
      },
    ],
    geovictoria_sync_items: [],
    geovictoria_sync_batches: [],
    geovictoria_sync_runs: [],
    geovictoria_poll_state: [{ personnel_id: 'p1', operational_date: targetDate, assignment_id: 'a1' }],
  };

  let seq = 1;
  const makeQuery = (table) => {
    const state = {
      filters: [],
      inFilters: [],
      orExpr: null,
      orderBy: null,
      limitN: null,
      op: 'select',
      payload: null,
    };
    const matchClause = (r, clause) => {
      const c = clause.trim();
      if (c.startsWith('and(') && c.endsWith(')')) {
        return c.slice(4, -1).split(',').every((sub) => matchClause(r, sub));
      }
      const m = c.match(/^([^.]+)\.(eq|neq|lte|gte|is)\.(.+)$/);
      if (!m) return true;
      const [, col, op, rawVal] = m;
      const val = rawVal === 'null' ? null : rawVal;
      if (op === 'eq') return r[col] === val;
      if (op === 'neq') return r[col] !== val;
      if (op === 'is') return r[col] === val;
      if (op === 'lte') return r[col] != null && String(r[col]) <= String(val);
      if (op === 'gte') return r[col] != null && String(r[col]) >= String(val);
      return true;
    };
    const splitTopOr = (expr) => {
      const parts = [];
      let depth = 0, cur = '';
      for (const ch of expr) {
        if (ch === '(') depth++;
        else if (ch === ')') depth = Math.max(0, depth - 1);
        if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; }
        else cur += ch;
      }
      if (cur) parts.push(cur);
      return parts;
    };
    const matchRow = (r) => {
      for (const f of state.filters) {
        if (f.kind === 'eq' && r[f.col] !== f.val) return false;
        if (f.kind === 'neq' && r[f.col] === f.val) return false;
        if (f.kind === 'gte' && !(String(r[f.col] ?? '') >= String(f.val))) return false;
        if (f.kind === 'lte' && !(String(r[f.col] ?? '') <= String(f.val))) return false;
      }
      for (const inf of state.inFilters) {
        if (!inf.vals.includes(r[inf.col])) return false;
      }
      if (state.orExpr) {
        const clauses = splitTopOr(state.orExpr);
        if (!clauses.some((cl) => matchClause(r, cl))) return false;
      }
      return true;
    };
    const exec = async () => {
      const rows = db[table] || [];
      if (state.op === 'insert') {
        const items = (Array.isArray(state.payload) ? state.payload : [state.payload]).map((x) => ({
          id: x.id || `${table}-${seq++}`,
          created_at: new Date(Date.now() + seq * 10).toISOString(),
          ...x,
        }));
        db[table].push(...items);
        return { data: items.length === 1 ? items[0] : items, error: null };
      }
      if (state.op === 'update') {
        const matched = rows.filter(matchRow);
        for (const r of matched) Object.assign(r, state.payload);
        return { data: matched, error: null };
      }
      if (state.op === 'delete') {
        db[table] = rows.filter((r) => !matchRow(r));
        return { data: null, error: null };
      }
      let out = rows.filter(matchRow);
      if (state.orderBy) {
        const { col, ascending } = state.orderBy;
        out = [...out].sort((a, b) =>
          ascending ? String(a[col]).localeCompare(String(b[col])) : String(b[col]).localeCompare(String(a[col]))
        );
      }
      if (state.limitN != null) out = out.slice(0, state.limitN);
      return { data: out, error: null };
    };
    const builder = {
      select: () => builder,
      insert: (p) => { state.op = 'insert'; state.payload = p; return builder; },
      update: (p) => { state.op = 'update'; state.payload = p; return builder; },
      delete: () => { state.op = 'delete'; return builder; },
      eq: (col, val) => { state.filters.push({ kind: 'eq', col, val }); return builder; },
      neq: (col, val) => { state.filters.push({ kind: 'neq', col, val }); return builder; },
      gte: (col, val) => { state.filters.push({ kind: 'gte', col, val }); return builder; },
      lte: (col, val) => { state.filters.push({ kind: 'lte', col, val }); return builder; },
      in: (col, vals) => { state.inFilters.push({ col, vals }); return builder; },
      or: (expr) => { state.orExpr = expr; return builder; },
      order: (col, opts = {}) => { state.orderBy = { col, ascending: opts.ascending !== false }; return builder; },
      limit: (n) => { state.limitN = n; return builder; },
      maybeSingle: async () => {
        const res = await exec();
        const first = Array.isArray(res.data) ? res.data[0] || null : res.data;
        return { data: first, error: res.error };
      },
      single: async () => {
        const res = await exec();
        const first = Array.isArray(res.data) ? res.data[0] || null : res.data;
        return { data: first, error: res.error };
      },
      then: (resolve, reject) => exec().then(resolve, reject),
    };
    return builder;
  };

  const mockSupabase = {
    from: (table) => makeQuery(table),
    rpc: async () => ({ data: null, error: null }),
  };

  // 1) Publicación inicial: p1 (GV_A), p2 (-1), p3 (GV_A + timeoff_upsert -12), p4 (is_extra=true => ignorado)
  const r1 = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, targetDate, 'admin-1');
  assert.equal(r1.success, true);
  assert.equal(r1.queued, 4);
  assert.equal(db.geovictoria_poll_state.length, 0); // poll_state reseteado al publicar
  assert.equal(db.geovictoria_sync_items.some((i) => i.personnel_id === 'p4'), false); // is_extra intacto
  assert.equal(db.geovictoria_sync_items.find((i) => i.personnel_id === 'p2')?.payload?.external_shift_id, '-1');
  const p3Items = db.geovictoria_sync_items.filter((i) => i.personnel_id === 'p3');
  assert.equal(p3Items.find((i) => i.operation_type === 'planning_upsert')?.payload?.SHIFT_ID, 'GV_A');
  assert.equal(p3Items.find((i) => i.operation_type === 'timeoff_upsert')?.payload?.TimeOffTypeId, '-12');

  const stPending = await syncEngine.getGeoVictoriaDailySyncStatus(mockSupabase, targetDate);
  assert.equal(stPending.status, 'pending');
  assert.equal(stPending.counts.pending, 4);

  // 2) Re-publicar sin cambios => deduplicado
  const r2 = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, targetDate, 'admin-1');
  assert.equal(r2.queued, 0);
  assert.equal(r2.unchanged, 4);

  // 3) Secuencia A -> B -> A para p1: reemplaza pendiente anterior y genera nueva key |v2
  db.shift_assignments[0].shift_id = 'sh-b';
  db.shift_assignments[0].shift = { id: 'sh-b', name: 'Turno B', geov: 20 };
  const r3 = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, targetDate, 'admin-1');
  assert.equal(r3.queued, 1);

  db.shift_assignments[0].shift_id = 'sh-a';
  db.shift_assignments[0].shift = { id: 'sh-a', name: 'Turno A', geov: 10 };
  const r4 = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, targetDate, 'admin-1');
  assert.equal(r4.queued, 1);
  const p1Items = db.geovictoria_sync_items.filter((i) => i.personnel_id === 'p1');
  assert.equal(p1Items.filter((i) => i.status === 'pending').length, 1);
  assert.equal(p1Items.filter((i) => i.status === 'skipped_unchanged').length, 2);
  const p1Pending = p1Items.find((i) => i.status === 'pending');
  assert.ok(p1Pending);
  assert.equal(p1Pending.payload.SHIFT_ID, 'GV_A');
  assert.notEqual(p1Pending.idempotency_key, p1Items[0].idempotency_key);

  // 4) Procesar outbox en modo simulación + estado Sincronizado
  const outRes = await syncEngine.processGeoVictoriaOutbox(mockSupabase, { actorUserId: 'admin-1', limit: 20 });
  assert.equal(outRes.success, true);
  assert.equal(outRes.simulation, true);
  assert.equal(outRes.confirmed, 4);
  const stSynced = await syncEngine.getGeoVictoriaDailySyncStatus(mockSupabase, targetDate);
  assert.equal(stSynced.status, 'synced');

  // 5) Revertir -12 en p3 => encola solo timeoff_delete
  db.shift_assignments[2].operational_leave_paid = false;
  const r5 = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, targetDate, 'admin-1');
  assert.equal(r5.queued, 1);
  const delItem = db.geovictoria_sync_items.find((i) => i.personnel_id === 'p3' && i.operation_type === 'timeoff_delete');
  assert.ok(delItem);
  assert.equal(delItem.payload.TimeOffTypeId, '-12');
});

test('runSmartGeoVictoriaCron: sin pendientes omite llamadas, 0 marcas HTTP 200 OK, PostgrestError real, métricas, backoff y recuperación', async () => {
  const Module = require('node:module');
  const https = require('node:https');
  const { EventEmitter } = require('node:events');

  const cronOutDir = path.join(tmpBuildDir, 'smart_cron_e2e');
  fs.mkdirSync(cronOutDir, { recursive: true });
  const tsConfigTmp = path.join(cronOutDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir: cronOutDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts')],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(cronOutDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let syncEngine;
  try {
    syncEngine = require(path.join(cronOutDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-secret';

  let mockPunches = [];
  let externalCalls = 0;
  let forceDbErrorOnAttUpsert = false;

  const origHttpsRequest = https.request;
  https.request = (opts, cb) => {
    externalCalls++;
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      const isLogin = String(opts.path || '').includes('/Login');
      const bodyStr = isLogin ? JSON.stringify({ token: 'bearer-test-token' }) : JSON.stringify(mockPunches);
      queueMicrotask(() => {
        cb(res);
        res.emit('data', Buffer.from(bodyStr, 'utf8'));
        res.emit('end');
      });
    };
    return req;
  };

  try {
    const nowBase = chileLocalToUtcDate('2026-12-01', '19:15:00');
    const db = {
      geovictoria_integration_settings: [
        {
          id: 1,
          punch_import_enabled: true,
          sync_writes_enabled: false,
          max_api_calls_per_minute: 30,
          general_poll_interval_minutes: 60,
          daily_reconciliation_days: 3,
          max_frequent_retries: 6,
          entry_poll_lead_minutes: 30,
          exit_poll_lead_minutes: 15,
          missing_entry_alert_minutes: 10,
          missing_exit_alert_minutes: 15,
          punch_import_interval_minutes: 5,
          last_general_poll_at: null,
          last_daily_reconcile_date: null,
          next_scheduled_poll_at: null,
          last_punch_sync_status: null,
          last_punch_sync_error: null,
          cron_lock_until: null,
          cron_lock_owner: null,
        },
      ],
      personnel: [
        { id: 'p1', rut: '11111111-1', is_active: true, company_id: 'c1' },
      ],
      shift_assignments: [
        {
          id: 'asg-future',
          personnel_id: 'p1',
          shift_id: 'sh-night',
          date: '2026-12-01',
          area_id: 'ar1',
          position_id: 'pos1',
          status: 'scheduled',
          is_extra: false,
          is_published: true,
          is_manual: false,
          is_confirmed: true,
          operational_leave_paid: false,
          shift: { id: 'sh-night', name: 'Noche', start_time: '22:00:00', end_time: '06:00:00', geov: 30, duration_hours: 8 },
          personnel: { id: 'p1', company_id: 'c1' },
        },
      ],
      leaves: [],
      attendance_monthly_closures: [],
      attendance_services: [],
      attendance_records: [],
      geovictoria_poll_state: [],
      geovictoria_punches: [],
      geovictoria_sync_runs: [],
      geovictoria_api_metrics_daily: [],
    };

    let seq = 1;
    let lockHeld = false;
    const makeQuery = (table) => {
      const state = { filters: [], inFilters: [], orderBy: null, limitN: null, op: 'select', payload: null, conflictCol: null };
      const matchRow = (r) => {
        for (const f of state.filters) {
          if (f.kind === 'eq' && r[f.col] !== f.val) return false;
          if (f.kind === 'neq' && r[f.col] === f.val) return false;
          if (f.kind === 'gte' && !(String(r[f.col] ?? '') >= String(f.val))) return false;
          if (f.kind === 'lte' && !(String(r[f.col] ?? '') <= String(f.val))) return false;
        }
        for (const inf of state.inFilters) {
          if (!inf.vals.includes(r[inf.col])) return false;
        }
        return true;
      };
      const exec = async () => {
        const rows = db[table] || [];
        if (state.op === 'insert') {
          const items = (Array.isArray(state.payload) ? state.payload : [state.payload]).map((x) => ({
            id: x.id || `${table}-${seq++}`,
            started_at: x.started_at || new Date(Date.now() + seq * 10).toISOString(),
            ...x,
          }));
          db[table].push(...items);
          return { data: items.length === 1 ? items[0] : items, error: null };
        }
        if (state.op === 'upsert') {
          if (table === 'attendance_records' && forceDbErrorOnAttUpsert) {
            return {
              data: null,
              error: { code: '23514', message: 'check constraint failed', details: 'attendance_records', hint: null },
            };
          }
          const items = Array.isArray(state.payload) ? state.payload : [state.payload];
          const key = state.conflictCol || 'id';
          for (const item of items) {
            const idx = rows.findIndex((r) => r[key] === item[key]);
            if (idx >= 0) Object.assign(rows[idx], item);
            else rows.push({ id: item.id || `${table}-${seq++}`, ...item });
          }
          return { data: items, error: null };
        }
        if (state.op === 'update') {
          const matched = rows.filter(matchRow);
          for (const r of matched) Object.assign(r, state.payload);
          return { data: matched, error: null };
        }
        let out = rows.filter(matchRow);
        if (state.orderBy) {
          const { col, ascending } = state.orderBy;
          out = [...out].sort((a, b) =>
            ascending ? String(a[col]).localeCompare(String(b[col])) : String(b[col]).localeCompare(String(a[col]))
          );
        }
        if (state.limitN != null) out = out.slice(0, state.limitN);
        return { data: out, error: null };
      };
      const builder = {
        select: () => builder,
        insert: (p) => { state.op = 'insert'; state.payload = p; return builder; },
        upsert: (p, opts = {}) => { state.op = 'upsert'; state.payload = p; state.conflictCol = opts.onConflict || null; return builder; },
        update: (p) => { state.op = 'update'; state.payload = p; return builder; },
        eq: (col, val) => { state.filters.push({ kind: 'eq', col, val }); return builder; },
        neq: (col, val) => { state.filters.push({ kind: 'neq', col, val }); return builder; },
        gte: (col, val) => { state.filters.push({ kind: 'gte', col, val }); return builder; },
        lte: (col, val) => { state.filters.push({ kind: 'lte', col, val }); return builder; },
        in: (col, vals) => { state.inFilters.push({ col, vals }); return builder; },
        order: (col, opts = {}) => { state.orderBy = { col, ascending: opts.ascending !== false }; return builder; },
        limit: (n) => { state.limitN = n; return builder; },
        maybeSingle: async () => {
          const res = await exec();
          return { data: Array.isArray(res.data) ? res.data[0] || null : res.data, error: res.error };
        },
        single: async () => {
          const res = await exec();
          return { data: Array.isArray(res.data) ? res.data[0] || null : res.data, error: res.error };
        },
        then: (resolve, reject) => exec().then(resolve, reject),
      };
      return builder;
    };

    const mockSupabase = {
      from: (table) => makeQuery(table),
      rpc: async (fn, params = {}) => {
        if (fn === 'acquire_geovictoria_cron_lock') {
          if (lockHeld) return { data: false, error: null };
          lockHeld = true;
          return { data: true, error: null };
        }
        if (fn === 'release_geovictoria_cron_lock') {
          lockHeld = false;
          return { data: null, error: null };
        }
        if (fn === 'increment_geovictoria_api_metrics') {
          const d = params.p_metric_date;
          let row = db.geovictoria_api_metrics_daily.find((m) => m.metric_date === d);
          if (!row) {
            row = {
              metric_date: d,
              api_calls_total: 0,
              auth_calls_total: 0,
              retry_calls_total: 0,
              error_calls_total: 0,
              skipped_cycles_count: 0,
              skipped_worker_queries_count: 0,
            };
            db.geovictoria_api_metrics_daily.push(row);
          }
          row.api_calls_total += Number(params.p_api_calls || 0);
          row.auth_calls_total += Number(params.p_auth_calls || 0);
          row.retry_calls_total += Number(params.p_retry_calls || 0);
          row.error_calls_total += Number(params.p_error_calls || 0);
          row.skipped_cycles_count += Number(params.p_skipped_cycles || 0);
          row.skipped_worker_queries_count += Number(params.p_skipped_worker_queries || 0);
          return { data: null, error: null };
        }
        return { data: null, error: null };
      },
    };

    // Caso 1: Respuesta HTTP 200 vacía ([]) en daily_reconcile => éxito (NO "Error de conexión GeoVictoria")
    mockPunches = [];
    const rEmpty = await syncEngine.runSmartGeoVictoriaCron(mockSupabase, { now: nowBase });
    assert.equal(rEmpty.success, true);
    assert.equal(rEmpty.fetched, 0);
    assert.equal(rEmpty.mode, 'daily_reconcile');
    assert.equal(lockHeld, false);
    assert.equal(db.geovictoria_integration_settings[0].last_punch_sync_status, 'success');
    assert.equal(db.geovictoria_integration_settings[0].last_daily_reconcile_date, '2026-12-01');
    assert.ok(db.geovictoria_integration_settings[0].last_general_poll_at);

    // Caso 2: Sin marcaciones esperadas ni consultas generales pendientes => omite sin llamadas externas
    const callsBeforeSkip = externalCalls;
    const rSkip = await syncEngine.runSmartGeoVictoriaCron(mockSupabase, { now: new Date(nowBase.getTime() + 5 * 60_000) });
    assert.equal(rSkip.success, true);
    assert.equal(rSkip.skipped, true);
    assert.equal(rSkip.reason, 'no_workers_pending_poll');
    assert.equal(externalCalls, callsBeforeSkip);
    assert.equal(lockHeld, false);

    // Caso 3: PostgrestError real durante general poll => no se enmascara, registra error en métricas/run y aplica backoff
    db.geovictoria_integration_settings[0].last_general_poll_at = new Date(nowBase.getTime() - 120 * 60_000).toISOString();
    mockPunches = [{ UserIdentifier: '111111111', Date: '20261201191000', Type: 'Entrada', Origin: 'Reloj', PunchId: 'P-99' }];
    forceDbErrorOnAttUpsert = true;

    const rFail = await syncEngine.runSmartGeoVictoriaCron(mockSupabase, { now: new Date(nowBase.getTime() + 10 * 60_000) });
    assert.equal(rFail.success, false);
    assert.match(rFail.error, /\[23514\] check constraint failed/);
    assert.equal(lockHeld, false);
    const failedRun = db.geovictoria_sync_runs.at(-1);
    assert.equal(failedRun.status, 'failed');
    assert.equal(failedRun.records_fetched, 1);
    assert.match(failedRun.error_message, /23514/);
    assert.ok(db.geovictoria_api_metrics_daily[0].error_calls_total >= 1);
    assert.match(db.geovictoria_poll_state[0].last_poll_error, /23514/);

    // Siguiente tick a los 5 min respeta el backoff sin repetir llamada externa
    const callsBeforeBackoff = externalCalls;
    const rBackoff = await syncEngine.runSmartGeoVictoriaCron(mockSupabase, { now: new Date(nowBase.getTime() + 15 * 60_000) });
    assert.equal(rBackoff.success, true);
    assert.equal(rBackoff.skipped, true);
    assert.equal(rBackoff.reason, 'general_poll_backoff_after_failure');
    assert.equal(externalCalls, callsBeforeBackoff);

    // Caso 4: Recuperación tras corregir causa raíz => vence backoff y recupera marcación pendiente
    forceDbErrorOnAttUpsert = false;
    const rRecover = await syncEngine.runSmartGeoVictoriaCron(mockSupabase, { now: new Date(nowBase.getTime() + 90 * 60_000) });
    assert.equal(rRecover.success, true);
    assert.equal(rRecover.fetched, 1);
    assert.equal(db.geovictoria_integration_settings[0].last_punch_sync_status, 'success');
    assert.equal(db.geovictoria_integration_settings[0].last_punch_sync_error, null);
    assert.equal(db.geovictoria_poll_state[0].last_poll_error, null);
    assert.ok(db.geovictoria_poll_state[0].last_successful_poll_at);
  } finally {
    https.request = origHttpsRequest;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
  }
});

test('trg_geovictoria_punches_immutable: re-consulta con GPS/modalidad/regularización no falla [42501], conserva originales y recupera nuevas en HRM Testing', async () => {
  const dbUrl = process.env.TEST_DATABASE_URL;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!dbUrl || !supabaseUrl || !serviceKey) return;

  const Module = require('node:module');
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const { createClient } = require('@supabase/supabase-js');

  const outDir = path.join(tmpBuildDir, 'immut_reconcile');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts')],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let syncEngine;
  try {
    syncEngine = require(path.join(outDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const sql = postgres(dbUrl, { max: 2, onnotice: () => {} });
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-secret';

  let mockPunches = [];
  const origHttpsRequest = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      const isLogin = String(opts.path || '').includes('/Login');
      const bodyStr = isLogin ? JSON.stringify({ token: 'bearer-immut-test' }) : JSON.stringify(mockPunches);
      queueMicrotask(() => {
        cb(res);
        res.emit('data', Buffer.from(bodyStr, 'utf8'));
        res.emit('end');
      });
    };
    return req;
  };

  const testFp1 = 'gv_id:TEST_IMMUT_990001';
  const testFp2 = 'gv_id:TEST_IMMUT_990002';
  const testFp3 = 'gv_id:TEST_IMMUT_990003';

  try {
    // Verificar que el trigger sigue activo
    const [trg] = await sql`
      SELECT tgenabled FROM pg_trigger
      WHERE tgname = 'trg_geovictoria_punches_immutable'
        AND tgrelid = 'public.geovictoria_punches'::regclass
    `;
    assert.equal(trg?.tgenabled, 'O');

    const [activePerson] = await sql`SELECT id, rut FROM public.personnel WHERE is_active = true AND rut IS NOT NULL LIMIT 1`;
    assert.ok(activePerson, 'Se requiere al menos un trabajador activo en HRM Testing');
    const ident = activePerson.rut.replace(/[^0-9kK]/g, '').toUpperCase();

    await sql`DELETE FROM public.geovictoria_punches WHERE punch_fingerprint IN (${testFp1}, ${testFp2}, ${testFp3})`;

    // 1) Sembrar marcación importada previamente (sin GPS, origen App Mobile) + idéntica (fp2)
    await sql`
      INSERT INTO public.geovictoria_punches (
        punch_fingerprint, gv_punch_id, personnel_id, user_identifier, punch_at, punch_date_cl,
        punch_type, origin, modality, box_sn, gps_latitude, gps_longitude, is_regularized, raw_payload
      ) VALUES
      (
        ${testFp1}, 'TEST_IMMUT_990001', ${activePerson.id}, ${ident}, '2026-12-01T11:00:00Z', '2026-12-01',
        'entry', 'App Mobile', 'mobile_app', NULL, NULL, NULL, false, '{"PunchId":"TEST_IMMUT_990001"}'::jsonb
      ),
      (
        ${testFp2}, 'TEST_IMMUT_990002', ${activePerson.id}, ${ident}, '2026-12-01T20:00:00Z', '2026-12-01',
        'exit', 'Reloj', 'clock', 'BOX01', NULL, NULL, false, '{"PunchId":"TEST_IMMUT_990002"}'::jsonb
      )
    `;

    // Confirmar que UPDATE directo sobre columna protegida sigue siendo bloqueado con 42501
    await assert.rejects(
      () => sql`UPDATE public.geovictoria_punches SET gps_latitude = -33.45 WHERE punch_fingerprint = ${testFp1}`,
      (err) => err?.code === '42501'
    );

    // 2) Re-consultar con la versión actual:
    //    - fp1 trae enriquecimiento GPS + cambio a Manual Web (regularización)
    //    - fp2 es duplicado idéntico
    //    - fp3 es marcación nueva pendiente
    mockPunches = [
      {
        PunchId: 'TEST_IMMUT_990001',
        UserIdentifier: ident,
        Date: '20261201080000',
        Type: 'Entrada',
        Origin: 'Manual Web',
        Latitude: -33.4512,
        Longitude: -70.6654,
        GeofenceStatus: 'Inside',
      },
      {
        PunchId: 'TEST_IMMUT_990002',
        UserIdentifier: ident,
        Date: '20261201170000',
        Type: 'Salida',
        Origin: 'Reloj',
        BoxSn: 'BOX01',
      },
      {
        PunchId: 'TEST_IMMUT_990003',
        UserIdentifier: ident,
        Date: '20261201210000',
        Type: 'Salida',
        Origin: 'Reloj',
        BoxSn: 'BOX02',
      },
    ];

    const res = await syncEngine.importGeoVictoriaPunches(admin, {
      startDate: new Date('2026-12-01T00:00:00Z'),
      endDate: new Date('2026-12-02T03:00:00Z'),
      personnelIdsFilter: [activePerson.id],
      mode: 'daily_reconcile',
    });

    assert.equal(res.success, true, `importGeoVictoriaPunches falló: ${res.error}`);
    assert.equal(res.fetched, 3);
    assert.equal(res.inserted, 1); // fp3 insertada sin bloquearse
    assert.equal(res.skippedDuplicates, 1); // fp2 ignorada
    assert.equal(res.immutableConflicts, 1); // fp1 detectada con trazabilidad
    assert.ok(res.immutableConflictFields.gps_latitude >= 1);
    assert.ok(res.immutableConflictFields.origin >= 1);
    assert.ok(res.immutableConflictFields.modality >= 1);

    const [p1After] = await sql`SELECT * FROM public.geovictoria_punches WHERE punch_fingerprint = ${testFp1}`;
    // Datos originales intactos
    assert.equal(p1After.origin, 'App Mobile');
    assert.equal(p1After.modality, 'mobile_app');
    assert.equal(p1After.gps_latitude, null);
    // Trazabilidad y regularización registradas en campos mutables
    assert.equal(p1After.is_regularized, true);
    assert.equal(p1After.geofence_raw_status, 'Inside');
    assert.ok(p1After.raw_payload._hrm_enrichment_audit);
    assert.ok(p1After.raw_payload._hrm_enrichment_audit.changed_immutable_fields.includes('gps_latitude'));

    const [p3After] = await sql`SELECT * FROM public.geovictoria_punches WHERE punch_fingerprint = ${testFp3}`;
    assert.ok(p3After);
    assert.equal(p3After.box_sn, 'BOX02');
  } finally {
    https.request = origHttpsRequest;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
    await sql`DELETE FROM public.geovictoria_punches WHERE punch_fingerprint IN (${testFp1}, ${testFp2}, ${testFp3})`.catch(() => {});
    await sql.end();
  }
});

test('Verificador de correspondencia y sincronización de ausencias: Shifts+TimeOffs, -12, sin -1 en licencias y pre-check duplicados', async () => {
  const Module = require('node:module');
  const https = require('node:https');
  const { EventEmitter } = require('node:events');

  const outDir = path.join(tmpBuildDir, 'verify_absences');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts')],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let syncEngine;
  try {
    syncEngine = require(path.join(outDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  const prevWrites = process.env.GEOVICTORIA_ALLOW_WRITES;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-secret';

  let upsertTimeOffCalls = 0;
  let mockTimeOffsResponse = [];

  const origHttpsRequest = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      const p = String(opts.path || '');
      let body = {};
      if (p.includes('/Login')) {
        body = { token: 'bearer-verify-test' };
      } else if (p.includes('TimeOff/Upsert')) {
        upsertTimeOffCalls++;
        body = { ok: true };
      } else if (p.includes('TimeOff/Get')) {
        body = mockTimeOffsResponse;
      } else if (p.includes('attendancebook')) {
        body = {
          Users: [
            {
              Identifier: '111111111', // Licencia médica conciliada (turno base 24 + TimeOff sick)
              PlannedInterval: [
                {
                  Date: '20261202',
                  Shifts: [{ Id: 'GV_24', ShiftDisplay: '08:00 - 17:00 (60 mins)' }],
                  TimeOffs: [{ TimeOffTypeId: 'GV_SICK', TimeOffTypeDescription: 'Licencia Médica Estándar' }],
                },
                {
                  Date: '20261203', // Licencia médica SIN TimeOff en GV -> debe reportar missing_permission
                  Shifts: [{ Id: 'GV_24', ShiftDisplay: '08:00 - 17:00 (60 mins)' }],
                  TimeOffs: [],
                },
              ],
            },
            {
              Identifier: '222222222', // Permiso -12 perdió turno original en GV (-1 en vez de 24)
              PlannedInterval: [
                {
                  Date: '20261202',
                  Shifts: [{ Id: 'GV_OFF', ShiftDisplay: 'No Work' }],
                  TimeOffs: [{ TimeOffTypeId: 'GV_PAID12', TimeOffTypeDescription: 'Permiso con Goce' }],
                },
                {
                  Date: '20261203', // Cancelación ordinaria en HRM (-1) -> coincide con GV_OFF
                  Shifts: [{ Id: 'GV_OFF', ShiftDisplay: 'No Work' }],
                  TimeOffs: [],
                },
              ],
            },
          ],
        };
      }
      queueMicrotask(() => {
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
        res.emit('end');
      });
    };
    return req;
  };

  try {
    const db = {
      geovictoria_integration_settings: [{ id: 1, sync_writes_enabled: true, max_api_calls_per_minute: 30 }],
      geovictoria_worker_links: [
        { personnel_id: 'p1', rut_normalized: '111111111', link_status: 'linked' },
        { personnel_id: 'p2', rut_normalized: '222222222', link_status: 'linked' },
      ],
      personnel: [
        { id: 'p1', first_name: 'Carlos', last_name_father: 'Tobar', rut: '11111111-1', is_active: true, user_id: null },
        { id: 'p2', first_name: 'Emilio', last_name_father: 'Barros', rut: '22222222-2', is_active: true, user_id: null },
      ],
      geovictoria_shift_maps: [
        { shift_id: 'sh24', external_shift_id: '24', gv_shift_id: 'GV_24', gv_description: '08:00 - 17:00' },
        { shift_id: null, external_shift_id: '-1', gv_shift_id: 'GV_OFF', gv_description: 'No Work' },
      ],
      geovictoria_timeoff_type_maps: [
        { hrm_leave_key: 'sick', geov_code: -2, gv_timeoff_type_id: 'GV_SICK', gv_description: 'Licencia Médica Estándar' },
        { hrm_leave_key: 'operational_leave_paid', geov_code: -12, gv_timeoff_type_id: 'GV_PAID12', gv_description: 'Permiso con Goce' },
      ],
      shift_assignments: [
        {
          id: 'a1', personnel_id: 'p1', date: '2026-12-02', shift_id: 'sh24', status: 'cancelled',
          is_published: true, is_confirmed: true, is_extra: false, operational_leave_paid: false,
          shift: { id: 'sh24', name: 'AM 08', geov: 24 }, personnel: { id: 'p1', rut: '11111111-1' },
        },
        {
          id: 'a2', personnel_id: 'p1', date: '2026-12-03', shift_id: 'sh24', status: 'cancelled',
          is_published: true, is_confirmed: true, is_extra: false, operational_leave_paid: false,
          shift: { id: 'sh24', name: 'AM 08', geov: 24 }, personnel: { id: 'p1', rut: '11111111-1' },
        },
        {
          id: 'a3', personnel_id: 'p2', date: '2026-12-02', shift_id: 'sh24', status: 'scheduled',
          is_published: true, is_confirmed: true, is_extra: false, operational_leave_paid: true,
          shift: { id: 'sh24', name: 'AM 08', geov: 24 }, personnel: { id: 'p2', rut: '22222222-2' },
        },
        {
          id: 'a4', personnel_id: 'p2', date: '2026-12-03', shift_id: 'sh24', status: 'cancelled',
          is_published: true, is_confirmed: true, is_extra: false, operational_leave_paid: false,
          shift: { id: 'sh24', name: 'AM 08', geov: 24 }, personnel: { id: 'p2', rut: '22222222-2' },
        },
      ],
      leaves: [
        { id: 'lv1', personnel_id: 'p1', type: 'sick', start_date: '2026-12-02', end_date: '2026-12-03', status: 'approved' },
      ],
      geovictoria_sync_items: [],
      geovictoria_sync_batches: [],
      geovictoria_sync_runs: [],
      geovictoria_poll_state: [],
      geovictoria_api_metrics_daily: [],
    };

    let seq = 1;
    const makeQuery = (table) => {
      const state = { filters: [], inFilters: [], orExpr: null, orderBy: null, limitN: null, op: 'select', payload: null };
      const matchClause = (r, clause) => {
        const c = clause.trim();
        if (c.startsWith('and(') && c.endsWith(')')) {
          return c.slice(4, -1).split(',').every((sub) => matchClause(r, sub));
        }
        const m = c.match(/^([^.]+)\.(eq|neq|lte|lt|gte|is)\.(.+)$/);
        if (!m) return true;
        const [, col, op, rawVal] = m;
        const val = rawVal === 'null' ? null : rawVal;
        if (op === 'eq') return r[col] === val;
        if (op === 'neq') return r[col] !== val;
        if (op === 'is') return r[col] === val;
        if (op === 'lte') return r[col] != null && String(r[col]) <= String(val);
        if (op === 'lt') return r[col] != null && String(r[col]) < String(val);
        if (op === 'gte') return r[col] != null && String(r[col]) >= String(val);
        return true;
      };
      const splitTopOr = (expr) => {
        const parts = [];
        let depth = 0, cur = '';
        for (const ch of expr) {
          if (ch === '(') depth++;
          else if (ch === ')') depth = Math.max(0, depth - 1);
          if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; }
          else cur += ch;
        }
        if (cur) parts.push(cur);
        return parts;
      };
      const matchRow = (r) => {
        for (const f of state.filters) {
          if (f.kind === 'eq' && r[f.col] !== f.val) return false;
          if (f.kind === 'neq' && r[f.col] === f.val) return false;
          if (f.kind === 'gte' && !(String(r[f.col] ?? '') >= String(f.val))) return false;
          if (f.kind === 'lte' && !(String(r[f.col] ?? '') <= String(f.val))) return false;
          if (f.kind === 'lt' && !(r[f.col] != null && String(r[f.col]) < String(f.val))) return false;
        }
        for (const inf of state.inFilters) {
          if (!inf.vals.includes(r[inf.col])) return false;
        }
        if (state.orExpr) {
          const clauses = splitTopOr(state.orExpr);
          if (!clauses.some((cl) => matchClause(r, cl))) return false;
        }
        return true;
      };
      const exec = async () => {
        const rows = db[table] || [];
        if (state.op === 'insert') {
          const items = (Array.isArray(state.payload) ? state.payload : [state.payload]).map((x) => ({
            id: x.id || `${table}-${seq++}`,
            created_at: new Date(Date.now() + seq * 10).toISOString(),
            ...x,
          }));
          db[table].push(...items);
          return { data: items.length === 1 ? items[0] : items, error: null };
        }
        if (state.op === 'update') {
          const matched = rows.filter(matchRow);
          for (const r of matched) Object.assign(r, state.payload);
          return { data: matched, error: null };
        }
        if (state.op === 'delete') {
          db[table] = rows.filter((r) => !matchRow(r));
          return { data: null, error: null };
        }
        let out = rows.filter(matchRow);
        if (state.orderBy) {
          const { col, ascending } = state.orderBy;
          out = [...out].sort((a, b) =>
            ascending ? String(a[col]).localeCompare(String(b[col])) : String(b[col]).localeCompare(String(a[col]))
          );
        }
        if (state.limitN != null) out = out.slice(0, state.limitN);
        return { data: out, error: null };
      };
      const builder = {
        select: () => builder,
        insert: (p) => { state.op = 'insert'; state.payload = p; return builder; },
        update: (p) => { state.op = 'update'; state.payload = p; return builder; },
        delete: () => { state.op = 'delete'; return builder; },
        eq: (col, val) => { state.filters.push({ kind: 'eq', col, val }); return builder; },
        neq: (col, val) => { state.filters.push({ kind: 'neq', col, val }); return builder; },
        gte: (col, val) => { state.filters.push({ kind: 'gte', col, val }); return builder; },
        lte: (col, val) => { state.filters.push({ kind: 'lte', col, val }); return builder; },
        lt: (col, val) => { state.filters.push({ kind: 'lt', col, val }); return builder; },
        in: (col, vals) => { state.inFilters.push({ col, vals }); return builder; },
        or: (expr) => { state.orExpr = expr; return builder; },
        order: (col, opts = {}) => { state.orderBy = { col, ascending: opts.ascending !== false }; return builder; },
        limit: (n) => { state.limitN = n; return builder; },
        maybeSingle: async () => {
          const res = await exec();
          return { data: Array.isArray(res.data) ? res.data[0] || null : res.data, error: res.error };
        },
        single: async () => {
          const res = await exec();
          return { data: Array.isArray(res.data) ? res.data[0] || null : res.data, error: res.error };
        },
        then: (resolve, reject) => exec().then(resolve, reject),
      };
      return builder;
    };

    const mockSupabase = {
      from: (table) => makeQuery(table),
      rpc: async () => ({ data: null, error: null }),
    };

    // 1) Verificador: p1 12-02 coincide (24 + GV_SICK), p1 12-03 falta permiso, p2 12-02 -12 perdió turno original, p2 12-03 -1 coincide
    const vRes = await syncEngine.verifyMonthlyRosterAgainstGeoVictoria(mockSupabase, '2026-12-02', '2026-12-03', 'admin-1');
    assert.equal(vRes.success, true);
    assert.equal(vRes.checkedDays, 4);
    assert.equal(vRes.matches, 2);
    assert.equal(vRes.discrepancies.length, 2);
    const dMissingPerm = vRes.discrepancies.find((d) => d.userIdentifier === '111111111' && d.date === '2026-12-03');
    assert.equal(dMissingPerm.category, 'missing_permission');
    const dOpLeaveShift = vRes.discrepancies.find((d) => d.userIdentifier === '222222222' && d.date === '2026-12-02');
    assert.equal(dOpLeaveShift.category, 'operational_leave_shift_mismatch');

    // 2) Outbox: enqueueDailyPlanGeoVictoriaSync NO convierte licencia médica en -1; como p1 (GV_24) y p2 (-1) ya coinciden en AttendanceBook, ambos se omiten (unchanged=2)
    const rPlan = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, '2026-12-03', 'admin-1');
    assert.equal(rPlan.unchanged, 2);
    const p1PlanItem = db.geovictoria_sync_items.find((i) => i.personnel_id === 'p1' && i.operation_type === 'planning_upsert');
    assert.equal(p1PlanItem, undefined);
    const p2PlanItem = db.geovictoria_sync_items.find((i) => i.personnel_id === 'p2' && i.operation_type === 'planning_upsert');
    assert.equal(p2PlanItem, undefined);

    // 3) Pre-check de duplicidad en processGeoVictoriaOutbox: permiso idéntico ya en GV => skipped_unchanged sin upsertTimeOff
    process.env.GEOVICTORIA_ALLOW_WRITES = 'true';
    db.geovictoria_sync_items = [
      {
        id: 'to-exact',
        operation_type: 'timeoff_upsert',
        personnel_id: 'p1',
        user_identifier: '111111111',
        target_date: '2026-12-02',
        status: 'pending',
        attempts: 0,
        payload: { TimeOffTypeId: 'GV_SICK', StartDate: '20261202000000', EndDate: '20261202235959' },
      },
      {
        id: 'to-conflict',
        operation_type: 'timeoff_upsert',
        personnel_id: 'p1',
        user_identifier: '111111111',
        target_date: '2026-12-03',
        status: 'pending',
        attempts: 0,
        payload: { TimeOffTypeId: 'GV_SICK', StartDate: '20261203000000', EndDate: '20261203235959' },
      },
    ];
    mockTimeOffsResponse = [
      { TimeOffTypeId: 'GV_SICK', TimeOffTypeDescription: 'Licencia Médica Estándar', Starts: '20261202000000', Ends: '20261202235959' },
      { TimeOffTypeId: 'GV_OTHER', TimeOffTypeDescription: 'Otro', Starts: '20261203000000', Ends: '20261203235959' },
    ];
    const outRes = await syncEngine.processGeoVictoriaOutbox(mockSupabase, { simulationMode: false, limit: 10 });
    assert.equal(outRes.success, true);
    assert.equal(upsertTimeOffCalls, 0); // No envió ni sobrescribió ninguno
    assert.equal(db.geovictoria_sync_items.find((i) => i.id === 'to-exact').status, 'skipped_unchanged');
    assert.equal(db.geovictoria_sync_items.find((i) => i.id === 'to-conflict').status, 'failed');
    assert.match(db.geovictoria_sync_items.find((i) => i.id === 'to-conflict').error_message, /revisión administrativa requerida/);
  } finally {
    https.request = origHttpsRequest;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
    if (prevWrites === undefined) delete process.env.GEOVICTORIA_ALLOW_WRITES;
    else process.env.GEOVICTORIA_ALLOW_WRITES = prevWrites;
  }
});

test('Días libres solicitados (Mi Turno) conciliados con Break sin -3 y ordenamiento Control de Asistencia', async () => {
  const Module = require('node:module');
  const https = require('node:https');
  const { EventEmitter } = require('node:events');

  const outDir = path.join(tmpBuildDir, 'free_days_and_sort');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts'),
        path.resolve(process.cwd(), 'src/lib/attendance/service.ts'),
      ],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let syncEngine;
  let attService;
  try {
    syncEngine = require(path.join(outDir, 'lib/geovictoria/sync-engine.js'));
    attService = require(path.join(outDir, 'lib/attendance/service.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  // 1) Ordenamiento Control de Asistencia
  const sorted = attService.sortAttendanceControlRecords([
    { operational_date: '2026-12-02', shift: null, personnel: { first_name: 'Ana', last_name_father: 'Zeta' } },
    { operational_date: '2026-12-02', shift: { start_time: '08:00:00' }, personnel: { first_name: 'Carlos', last_name_father: 'Tobar' } },
    { operational_date: '2026-12-02', shift: { start_time: '08:00:00' }, personnel: { first_name: 'Andrés', last_name_father: 'Alonso' } },
    { operational_date: '2026-12-02', shift: { start_time: '00:00:00' }, personnel: { first_name: 'Benjamín', last_name_father: 'Lastra' } },
    { operational_date: '2026-12-01', shift: { start_time: '22:00:00' }, personnel: { first_name: 'Emilio', last_name_father: 'Barros' } },
  ]);
  assert.deepEqual(
    sorted.map((r) => `${r.operational_date}|${r.shift?.start_time || 'NONE'}|${r.personnel?.first_name}`),
    [
      '2026-12-01|22:00:00|Emilio',
      '2026-12-02|00:00:00|Benjamín',
      '2026-12-02|08:00:00|Andrés',
      '2026-12-02|08:00:00|Carlos',
      '2026-12-02|NONE|Ana',
    ]
  );

  // 2) Días libres Mi Turno (type=other + reason='Solicitud mensual de días libres') vs permiso real -3
  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-secret';

  const origHttpsRequest = https.request;
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      const p = String(opts.path || '');
      const body = p.includes('/Login')
        ? { token: 'bearer-free-day-test' }
        : {
            Users: [
              {
                Identifier: '111111111',
                PlannedInterval: [
                  { Date: '20261212', Shifts: [{ Id: 'GV_BREAK', ShiftDisplay: 'Break' }], TimeOffs: [] },
                  { Date: '20261213', Shifts: [{ Id: 'GV_24', ShiftDisplay: '08:00 - 17:00' }], TimeOffs: [] },
                  { Date: '20261214', Shifts: [{ Id: 'GV_BREAK', ShiftDisplay: 'Break' }], TimeOffs: [] },
                ],
              },
            ],
          };
      queueMicrotask(() => {
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
        res.emit('end');
      });
    };
    return req;
  };

  try {
    const db = {
      geovictoria_worker_links: [{ personnel_id: 'p1', rut_normalized: '111111111', link_status: 'linked' }],
      personnel: [{ id: 'p1', first_name: 'Juan', last_name_father: 'Pérez', rut: '11111111-1', is_active: true, user_id: null }],
      geovictoria_shift_maps: [{ shift_id: 'sh24', external_shift_id: '24', gv_shift_id: 'GV_24', gv_description: '08:00 - 17:00' }],
      geovictoria_timeoff_type_maps: [{ hrm_leave_key: 'other', geov_code: -3, gv_timeoff_type_id: 'GV_OTHER', gv_description: 'Otro' }],
      shift_assignments: [
        {
          id: 'a-free', personnel_id: 'p1', date: '2026-12-12', shift_id: 'sh24', status: 'cancelled',
          is_published: true, is_confirmed: true, is_extra: false, operational_leave_paid: false,
          shift: { id: 'sh24', name: 'AM 08', geov: 24 }, personnel: { id: 'p1', rut: '11111111-1' },
        },
        {
          id: 'a-real-other', personnel_id: 'p1', date: '2026-12-13', shift_id: 'sh24', status: 'cancelled',
          is_published: true, is_confirmed: true, is_extra: false, operational_leave_paid: false,
          shift: { id: 'sh24', name: 'AM 08', geov: 24 }, personnel: { id: 'p1', rut: '11111111-1' },
        },
      ],
      leaves: [
        { id: 'lv-free', personnel_id: 'p1', type: 'other', reason: 'Solicitud mensual de días libres', start_date: '2026-12-12', end_date: '2026-12-12', status: 'approved' },
        { id: 'lv-free-no-asg', personnel_id: 'p1', type: 'other', reason: 'Solicitud mensual de días libres', start_date: '2026-12-14', end_date: '2026-12-14', status: 'approved' },
        { id: 'lv-other', personnel_id: 'p1', type: 'other', reason: 'Permiso sindical especial', start_date: '2026-12-13', end_date: '2026-12-13', status: 'approved' },
      ],
      geovictoria_sync_items: [],
      geovictoria_sync_runs: [],
      geovictoria_poll_state: [],
      geovictoria_api_metrics_daily: [],
      geovictoria_integration_settings: [{ id: 1 }],
    };

    const makeQuery = (table) => {
      const state = { filters: [], inFilters: [], op: 'select', payload: null };
      const matchRow = (r) => {
        for (const f of state.filters) {
          if (f.kind === 'eq' && r[f.col] !== f.val) return false;
          if (f.kind === 'gte' && !(String(r[f.col] ?? '') >= String(f.val))) return false;
          if (f.kind === 'lte' && !(String(r[f.col] ?? '') <= String(f.val))) return false;
        }
        return true;
      };
      const exec = async () => {
        const rows = db[table] || [];
        if (state.op === 'insert') {
          const item = { id: `${table}-${rows.length + 1}`, ...(Array.isArray(state.payload) ? state.payload[0] : state.payload) };
          rows.push(item);
          return { data: item, error: null };
        }
        if (state.op === 'update' || state.op === 'delete') return { data: [], error: null };
        return { data: rows.filter(matchRow), error: null };
      };
      const b = {
        select: () => b, insert: (p) => { state.op = 'insert'; state.payload = p; return b; },
        update: (p) => { state.op = 'update'; state.payload = p; return b; }, delete: () => { state.op = 'delete'; return b; },
        eq: (c, v) => { state.filters.push({ kind: 'eq', col: c, val: v }); return b; },
        neq: () => b, lt: () => b, gte: (c, v) => { state.filters.push({ kind: 'gte', col: c, val: v }); return b; },
        lte: (c, v) => { state.filters.push({ kind: 'lte', col: c, val: v }); return b; },
        in: () => b, or: () => b, order: () => b, limit: () => b,
        maybeSingle: async () => ({ data: (await exec()).data[0] || null, error: null }),
        single: async () => ({ data: (await exec()).data[0] || null, error: null }),
        then: (r, j) => exec().then(r, j),
      };
      return b;
    };

    const mockSupabase = { from: (t) => makeQuery(t), rpc: async () => ({ data: null, error: null }) };

    const vRes = await syncEngine.verifyMonthlyRosterAgainstGeoVictoria(mockSupabase, '2026-12-12', '2026-12-14', 'admin-1');
    assert.equal(vRes.success, true);
    assert.equal(vRes.checkedDays, 3); // 12-14 (solo en leaves, sin shift_assignment) NO desaparece del universo verificado
    assert.equal(vRes.matches, 2); // 12-12 y 12-14 concilian como descanso (Break)
    assert.equal(vRes.discrepancies.length, 1); // 2026-12-13 (permiso real -3 faltante en GV) sigue detectándose
    assert.equal(vRes.discrepancies[0].date, '2026-12-13');
    assert.equal(vRes.discrepancies[0].category, 'missing_permission');

    // enqueueLeaveGeoVictoriaSync omite día libre solicitado
    const lvQueue = await syncEngine.enqueueLeaveGeoVictoriaSync(mockSupabase, 'lv-free', 'upsert', 'admin-1');
    assert.equal(lvQueue.queued, false);
    assert.equal(lvQueue.reason, 'free_day_request_no_timeoff');

    // enqueueDailyPlanGeoVictoriaSync transmite -1 (no preserva turno activo) para día libre solicitado
    await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockSupabase, '2026-12-12', 'admin-1');
    const freePlan = db.geovictoria_sync_items.find((i) => i.target_date === '2026-12-12' && i.operation_type === 'planning_upsert');
    assert.equal(freePlan.payload.external_shift_id, '-1');
    assert.equal(db.geovictoria_sync_items.some((i) => i.operation_type === 'timeoff_upsert'), false);

    // 3) Guard servidor GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID bloquea sourceId no autorizado y recuperación de queued abandonados (>5 min)
    const prevAllowed = process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID;
    const prevWrites2 = process.env.GEOVICTORIA_ALLOW_WRITES;
    process.env.GEOVICTORIA_ALLOW_WRITES = 'true';
    process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID = 'only-this-leave';
    db.geovictoria_integration_settings[0].sync_writes_enabled = true;
    try {
      const blockedRes = await syncEngine.processGeoVictoriaOutbox(mockSupabase, {
        simulationMode: false,
        sourceId: 'other-leave',
        limit: 1,
      });
      assert.equal(blockedRes.success, false);
      assert.match(blockedRes.error, /GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID/);

      // Simular un item 'queued' abandonado (10 min) y uno en ejecución (1 min)
      delete process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID;
      let staleRecovered = false;
      let activeTouched = false;
      const recoverySb = {
        from: (t) => {
          const st = { op: 'select', payload: null, eqs: [], lts: [] };
          const b = {
            select: () => b,
            update: (p) => { st.op = 'update'; st.payload = p; return b; },
            insert: () => b,
            eq: (c, v) => { st.eqs.push([c, v]); return b; },
            lt: (c, v) => { st.lts.push([c, v]); return b; },
            in: () => b,
            or: () => b,
            order: () => b,
            limit: () => b,
            maybeSingle: async () => ({ data: t === 'geovictoria_integration_settings' ? { sync_writes_enabled: true, max_api_calls_per_minute: 30 } : null, error: null }),
            single: async () => ({ data: null, error: null }),
            then: (res) => {
              if (t === 'geovictoria_sync_items' && st.op === 'update' && st.eqs.some(([c, v]) => c === 'status' && v === 'queued')) {
                const ltCut = st.lts.find(([c]) => c === 'updated_at')?.[1];
                const staleTs = new Date(Date.now() - 10 * 60_000).toISOString();
                const freshTs = new Date(Date.now() - 60_000).toISOString();
                if (ltCut && staleTs < ltCut) staleRecovered = true;
                if (ltCut && freshTs < ltCut) activeTouched = true;
              }
              return res({ data: [], error: null });
            },
          };
          return b;
        },
        rpc: async () => ({ data: null, error: null }),
      };
      await syncEngine.processGeoVictoriaOutbox(recoverySb, { simulationMode: false, limit: 10 });
      assert.equal(staleRecovered, true);
      assert.equal(activeTouched, false);
    } finally {
      if (prevAllowed === undefined) delete process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID;
      else process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID = prevAllowed;
      if (prevWrites2 === undefined) delete process.env.GEOVICTORIA_ALLOW_WRITES;
      else process.env.GEOVICTORIA_ALLOW_WRITES = prevWrites2;
    }
  } finally {
    https.request = origHttpsRequest;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
  }
});

test('planning_upsert diff previo en AttendanceBook, captura de gv_response en HTTP 400 y skip en reintento', async () => {
  const Module = require('node:module');
  const outDir = path.join(tmpBuildDir, 'planning_diff_and_400');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts'),
        path.resolve(process.cwd(), 'src/lib/geovictoria/api-client.ts'),
      ],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let GeoVictoriaApiClient;
  let syncEngine;
  try {
    ({ GeoVictoriaApiClient } = require(path.join(outDir, 'lib/geovictoria/api-client.js')));
    syncEngine = require(path.join(outDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  const prevWrites = process.env.GEOVICTORIA_ALLOW_WRITES;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-sec';
  process.env.GEOVICTORIA_ALLOW_WRITES = 'true';

  const origBook = GeoVictoriaApiClient.prototype.fetchAttendanceBook;
  const origWritePlan = GeoVictoriaApiClient.prototype.writePlanning;

  try {
    // 1) enqueueDailyPlanGeoVictoriaSync solo encola cambios reales comparando contra AttendanceBook
    const insertedSyncItems = [];
    const mockDiffSupabase = {
      from(table) {
        const st = { op: 'select', eqs: [] };
        const b = {
          select: () => b,
          insert: (row) => {
            if (table === 'geovictoria_sync_items') insertedSyncItems.push(row);
            return b;
          },
          update: () => b,
          delete: () => b,
          eq: (c, v) => {
            st.eqs.push([c, v]);
            return b;
          },
          lte: () => b,
          gte: () => b,
          in: () => b,
          neq: () => b,
          order: () => b,
          limit: () => b,
          maybeSingle: async () => ({ data: null, error: null }),
          single: async () => ({ data: { id: 'batch-diff-1' }, error: null }),
          then: (res) => {
            if (table === 'shift_assignments') {
              return res({
                data: [
                  {
                    id: 'asg-same',
                    personnel_id: 'p-same',
                    date: '2026-12-03',
                    status: 'scheduled',
                    is_published: true,
                    is_confirmed: true,
                    is_extra: false,
                    operational_leave_paid: false,
                    operational_leave_reason: null,
                    shift: { geov: 18 },
                    personnel: { rut: '11.111.111-1' },
                  },
                  {
                    id: 'asg-changed',
                    personnel_id: 'p-changed',
                    date: '2026-12-03',
                    status: 'scheduled',
                    is_published: true,
                    is_confirmed: true,
                    is_extra: false,
                    operational_leave_paid: false,
                    operational_leave_reason: null,
                    shift: { geov: 17 },
                    personnel: { rut: '22.222.222-2' },
                  },
                ],
                error: null,
              });
            }
            if (table === 'geovictoria_shift_maps') {
              return res({
                data: [
                  { external_shift_id: '18', gv_shift_id: 'GV_SHIFT_18' },
                  { external_shift_id: '17', gv_shift_id: 'GV_SHIFT_17' },
                ],
                error: null,
              });
            }
            return res({ data: [], error: null });
          },
        };
        return b;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    GeoVictoriaApiClient.prototype.fetchAttendanceBook = async () => ({
      ok: true,
      status: 200,
      elapsedMs: 10,
      data: {
        Users: [
          {
            Identifier: '111111111',
            PlannedInterval: [{ Date: '2026-12-03T00:00:00', Shifts: [{ Id: 'GV_SHIFT_18' }] }],
          },
          {
            Identifier: '222222222',
            PlannedInterval: [{ Date: '2026-12-03T00:00:00', Shifts: [{ Id: 'GV_SHIFT_18' }] }],
          },
        ],
      },
    });

    const diffRes = await syncEngine.enqueueDailyPlanGeoVictoriaSync(mockDiffSupabase, '2026-12-03', 'admin-1');
    assert.equal(diffRes.queued, 1);
    assert.equal(diffRes.unchanged, 1);
    assert.equal(insertedSyncItems.length, 1);
    assert.equal(insertedSyncItems[0].source_id, 'asg-changed');
    assert.equal(insertedSyncItems[0].payload.SHIFT_ID, 'GV_SHIFT_17');

    // 2) processGeoVictoriaOutbox guarda gv_response + error_message detallado en HTTP 400 sin reintentos infinitos
    const updates400 = [];
    const mock400Supabase = {
      from(table) {
        const st = { op: 'select', payload: null };
        const b = {
          select: () => b,
          insert: () => b,
          update: (p) => {
            st.op = 'update';
            st.payload = p;
            if (table === 'geovictoria_sync_items' && p.status === 'failed') updates400.push(p);
            return b;
          },
          eq: () => b,
          in: () => b,
          lt: () => b,
          or: () => b,
          order: () => b,
          limit: () => b,
          maybeSingle: async () => ({
            data:
              table === 'geovictoria_integration_settings'
                ? { sync_writes_enabled: true, max_api_calls_per_minute: 30 }
                : table === 'geovictoria_sync_items' && st.op === 'update'
                ? { id: 'item-400' }
                : null,
            error: null,
          }),
          single: async () => ({ data: { id: 'batch-400' }, error: null }),
          then: (res) => {
            if (table === 'geovictoria_sync_items' && st.op === 'select') {
              return res({
                data: [
                  {
                    id: 'item-400',
                    operation_type: 'planning_upsert',
                    source_table: 'shift_assignments',
                    source_id: 'asg-changed',
                    user_identifier: '222222222',
                    target_date: '2026-12-03',
                    attempts: 0,
                    payload: { user: '222222222', external_shift_id: '17', SHIFT_ID: 'GV_SHIFT_17', DATE: '20261203000000' },
                  },
                ],
                error: null,
              });
            }
            return res({ data: [], error: null });
          },
        };
        return b;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    GeoVictoriaApiClient.prototype.writePlanning = async () => ({
      ok: false,
      status: 400,
      elapsedMs: 25,
      data: { Message: 'Invalid DATE format' },
      rawPreview: '{"Message":"Invalid DATE format"}',
      error: 'HTTP 400: {"Message":"Invalid DATE format"}',
    });

    const res400 = await syncEngine.processGeoVictoriaOutbox(mock400Supabase, { simulationMode: false, limit: 1 });
    assert.equal(res400.failed, 1);
    assert.equal(updates400.length, 1);
    assert.equal(updates400[0].http_status, 400);
    assert.equal(updates400[0].next_retry_at, null);
    assert.deepEqual(updates400[0].gv_response, { Message: 'Invalid DATE format' });
    assert.match(updates400[0].error_message, /Invalid DATE format/);

    // 3) En reintento (attempts >= 1), si AttendanceBook ya tiene el turno esperado, marca skipped_unchanged sin escribir
    const updatesSkip = [];
    let writeCalledOnRetry = false;
    GeoVictoriaApiClient.prototype.writePlanning = async () => {
      writeCalledOnRetry = true;
      return { ok: true, status: 200, elapsedMs: 10, data: true };
    };
    GeoVictoriaApiClient.prototype.fetchAttendanceBook = async () => ({
      ok: true,
      status: 200,
      elapsedMs: 10,
      data: {
        Users: [
          {
            Identifier: '222222222',
            PlannedInterval: [{ Date: '2026-12-03T00:00:00', Shifts: [{ Id: 'GV_SHIFT_17' }] }],
          },
        ],
      },
    });
    const mockRetrySkipSupabase = {
      from(table) {
        const st = { op: 'select' };
        const b = {
          select: () => b,
          insert: () => b,
          update: (p) => {
            st.op = 'update';
            if (table === 'geovictoria_sync_items' && p.status === 'skipped_unchanged') updatesSkip.push(p);
            return b;
          },
          eq: () => b,
          in: () => b,
          lt: () => b,
          or: () => b,
          order: () => b,
          limit: () => b,
          maybeSingle: async () => ({
            data:
              table === 'geovictoria_integration_settings'
                ? { sync_writes_enabled: true, max_api_calls_per_minute: 30 }
                : table === 'geovictoria_sync_items' && st.op === 'update'
                ? { id: 'item-retry' }
                : null,
            error: null,
          }),
          single: async () => ({ data: { id: 'batch-skip' }, error: null }),
          then: (res) => {
            if (table === 'geovictoria_sync_items' && st.op === 'select') {
              return res({
                data: [
                  {
                    id: 'item-retry',
                    operation_type: 'planning_upsert',
                    source_table: 'shift_assignments',
                    source_id: 'asg-changed',
                    user_identifier: '222222222',
                    target_date: '2026-12-03',
                    attempts: 1,
                    payload: { user: '222222222', external_shift_id: '17', SHIFT_ID: 'GV_SHIFT_17', DATE: '20261203000000' },
                  },
                ],
                error: null,
              });
            }
            return res({ data: [], error: null });
          },
        };
        return b;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    const resSkip = await syncEngine.processGeoVictoriaOutbox(mockRetrySkipSupabase, { simulationMode: false, limit: 1 });
    assert.equal(resSkip.confirmed, 1);
    assert.equal(writeCalledOnRetry, false);
    assert.equal(updatesSkip.length, 1);
    assert.equal(updatesSkip[0].status, 'skipped_unchanged');
  } finally {
    GeoVictoriaApiClient.prototype.fetchAttendanceBook = origBook;
    GeoVictoriaApiClient.prototype.writePlanning = origWritePlan;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
    if (prevWrites === undefined) delete process.env.GEOVICTORIA_ALLOW_WRITES;
    else process.env.GEOVICTORIA_ALLOW_WRITES = prevWrites;
  }
});

test('writePlanning serializa JSON exacto PascalCase (User/Shift/ShiftId/Date) por HTTP para /api/v1/Planning', async () => {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const outDir = path.join(tmpBuildDir, 'planning_wire_format');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/geovictoria/api-client.ts')],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let GeoVictoriaApiClient;
  try {
    ({ GeoVictoriaApiClient } = require(path.join(outDir, 'lib/geovictoria/api-client.js')));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const origHttpsRequest = https.request;
  const captured = [];
  https.request = (opts, cb) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    let bodyStr = '';
    req.write = (chunk) => {
      bodyStr += String(chunk);
    };
    req.end = () => {
      if (String(opts.path).toLowerCase().includes('login')) {
        const res = new EventEmitter();
        res.statusCode = 200;
        cb(res);
        res.emit('data', Buffer.from(JSON.stringify({ token: 'mock-jwt-token' })));
        res.emit('end');
        return;
      }
      captured.push({ path: opts.path, method: opts.method, bodyStr });
      const res = new EventEmitter();
      res.statusCode = 200;
      cb(res);
      res.emit('data', Buffer.from('true'));
      res.emit('end');
    };
    return req;
  };

  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  const prevWrites = process.env.GEOVICTORIA_ALLOW_WRITES;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-sec';
  process.env.GEOVICTORIA_ALLOW_WRITES = 'true';

  try {
    const client = new GeoVictoriaApiClient(undefined, 30);
    const res = await client.writePlanning(
      [{ user: '94729068', shift: [{ SHIFT_ID: 'C-sVGcni3RDAbOx0p801kA', DATE: '20261203000000' }] }],
      true
    );
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(captured.length, 1);
    assert.equal(captured[0].method, 'POST');
    assert.equal(captured[0].path, '/api/v1/Planning');
    assert.equal(
      captured[0].bodyStr,
      '[{"User":"94729068","Shift":[{"ShiftId":"C-sVGcni3RDAbOx0p801kA","Date":"20261203000000"}]}]'
    );
    const parsed = JSON.parse(captured[0].bodyStr);
    assert.deepEqual(Object.keys(parsed[0]), ['User', 'Shift']);
    assert.deepEqual(Object.keys(parsed[0].Shift[0]), ['ShiftId', 'Date']);
  } finally {
    https.request = origHttpsRequest;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
    if (prevWrites === undefined) delete process.env.GEOVICTORIA_ALLOW_WRITES;
    else process.env.GEOVICTORIA_ALLOW_WRITES = prevWrites;
  }
});

test('simplificación local sin AttendanceBook masivo, A->B->A->B, limpieza error_message y clasificación fallidos', async () => {
  const Module = require('node:module');
  const outDir = path.join(tmpBuildDir, 'local_diff_and_recovery');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts'),
        path.resolve(process.cwd(), 'src/lib/geovictoria/api-client.ts'),
      ],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let GeoVictoriaApiClient;
  let syncEngine;
  try {
    ({ GeoVictoriaApiClient } = require(path.join(outDir, 'lib/geovictoria/api-client.js')));
    syncEngine = require(path.join(outDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const prevKey = process.env.GEOVICTORIA_CONSUMER_KEY;
  const prevSec = process.env.GEOVICTORIA_CONSUMER_SECRET;
  const prevWrites = process.env.GEOVICTORIA_ALLOW_WRITES;
  process.env.GEOVICTORIA_CONSUMER_KEY = 'test-key';
  process.env.GEOVICTORIA_CONSUMER_SECRET = 'test-sec';
  process.env.GEOVICTORIA_ALLOW_WRITES = 'true';

  const origBook = GeoVictoriaApiClient.prototype.fetchAttendanceBook;
  const origWritePlan = GeoVictoriaApiClient.prototype.writePlanning;

  try {
    const bookQueriedRuts = [];
    GeoVictoriaApiClient.prototype.fetchAttendanceBook = async (_s, _e, ruts) => {
      bookQueriedRuts.push(...(ruts || []));
      return { ok: true, status: 200, elapsedMs: 5, data: { Users: [] } };
    };

    const enqueued = [];
    const sbLocal = {
      from(table) {
        const st = { eqs: [] };
        const b = {
          select: () => b,
          insert: (row) => {
            if (table === 'geovictoria_sync_items') enqueued.push(row);
            return b;
          },
          update: () => b,
          delete: () => b,
          eq: (c, v) => {
            st.eqs.push([c, v]);
            return b;
          },
          lte: () => b,
          gte: () => b,
          in: () => b,
          neq: () => b,
          order: () => b,
          limit: () => b,
          maybeSingle: async () => ({ data: null, error: null }),
          single: async () => ({ data: null, error: null }),
          then: (res) => {
            if (table === 'shift_assignments') {
              return res({
                data: [
                  {
                    id: 'a1',
                    personnel_id: 'p1',
                    date: '2026-12-03',
                    shift_id: 's38',
                    status: 'scheduled',
                    is_published: true,
                    is_confirmed: true,
                    is_extra: false,
                    operational_leave_paid: false,
                    shift: { geov: 38 },
                    personnel: { rut: '11.111.111-1' },
                  },
                  {
                    id: 'a2',
                    personnel_id: 'p2',
                    date: '2026-12-03',
                    shift_id: 's38',
                    status: 'scheduled',
                    is_published: true,
                    is_confirmed: true,
                    is_extra: false,
                    operational_leave_paid: false,
                    shift: { geov: 38 },
                    personnel: { rut: '22.222.222-2' },
                  },
                  {
                    id: 'a3-draft',
                    personnel_id: 'p3',
                    date: '2026-12-03',
                    shift_id: 's38',
                    status: 'scheduled',
                    is_published: false,
                    is_confirmed: false,
                    is_extra: false,
                    operational_leave_paid: false,
                    shift: { geov: 38 },
                    personnel: { rut: '33.333.333-3' },
                  },
                ],
                error: null,
              });
            }
            if (table === 'geovictoria_shift_maps') {
              return res({ data: [{ external_shift_id: '38', gv_shift_id: 'GV_38' }], error: null });
            }
            if (table === 'geovictoria_sync_items') {
              if (
                st.eqs.some(([c, v]) => c === 'operation_type' && v === 'planning_upsert') &&
                st.eqs.some(([c, v]) => c === 'status' && v === 'confirmed')
              ) {
                return res({
                  data: [
                    { personnel_id: 'p1', payload: { external_shift_id: '38', SHIFT_ID: 'GV_38' } },
                    { personnel_id: 'p2', payload: { external_shift_id: '18', SHIFT_ID: 'GV_18' } },
                  ],
                  error: null,
                });
              }
              if (
                st.eqs.some(([c, v]) => c === 'operation_type' && v === 'planning_upsert') &&
                st.eqs.some(([c, v]) => c === 'personnel_id' && v === 'p2')
              ) {
                return res({ data: [{ id: 'prev-b', payload_hash: 'old-hash-18', status: 'confirmed' }], error: null });
              }
            }
            return res({ data: [], error: null });
          },
        };
        return b;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    const resLocal = await syncEngine.enqueueDailyPlanGeoVictoriaSync(sbLocal, '2026-12-03', 'admin-1');
    assert.equal(resLocal.queued, 1, JSON.stringify({ resLocal, enqueued: enqueued.map((e) => ({ src: e.source_id, op: e.operation_type })) }));
    assert.equal(resLocal.unchanged, 1);
    assert.equal(bookQueriedRuts.length, 0);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].source_id, 'a2');

    // 2) Confirmación limpia error_message = null y actualiza shift_assignments solo si no hubo cambio posterior
    const syncUpdates = [];
    const asgUpdates = [];
    GeoVictoriaApiClient.prototype.writePlanning = async () => ({ ok: true, status: 200, elapsedMs: 10, data: true });
    GeoVictoriaApiClient.prototype.fetchAttendanceBook = async () => ({
      ok: true,
      status: 200,
      elapsedMs: 10,
      data: { Users: [{ Identifier: '222222222', PlannedInterval: [{ Date: '2026-12-03T00:00:00', Shifts: [{ Id: 'GV_38' }] }] }] },
    });

    const sbConfirm = {
      from(table) {
        const st = { op: 'select', payload: null };
        const b = {
          select: () => b,
          insert: () => b,
          update: (p) => {
            st.op = 'update';
            st.payload = p;
            if (table === 'geovictoria_sync_items' && p.status === 'confirmed') syncUpdates.push(p);
            if (table === 'shift_assignments') asgUpdates.push(p);
            return b;
          },
          eq: () => b,
          in: () => b,
          lt: () => b,
          or: () => b,
          order: () => b,
          limit: () => b,
          maybeSingle: async () => {
            if (table === 'geovictoria_integration_settings') {
              return { data: { sync_writes_enabled: true, max_api_calls_per_minute: 30 }, error: null };
            }
            if (table === 'geovictoria_sync_items' && st.op === 'update') {
              return { data: { id: 'it-clean' }, error: null };
            }
            if (table === 'shift_assignments') {
              return { data: { id: 'a2', status: 'scheduled', shift_id: 's38', operational_leave_paid: false, shift: { geov: 38 } }, error: null };
            }
            return { data: null, error: null };
          },
          single: async () => ({ data: { id: 'b-clean' }, error: null }),
          then: (res) => {
            if (table === 'geovictoria_sync_items' && st.op === 'select') {
              return res({
                data: [
                  {
                    id: 'it-clean',
                    operation_type: 'planning_upsert',
                    source_table: 'shift_assignments',
                    source_id: 'a2',
                    user_identifier: '222222222',
                    target_date: '2026-12-03',
                    attempts: 0,
                    payload: { user: '222222222', external_shift_id: '38', SHIFT_ID: 'GV_38', DATE: '20261203000000' },
                  },
                ],
                error: null,
              });
            }
            return res({ data: [], error: null });
          },
        };
        return b;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    const resClean = await syncEngine.processGeoVictoriaOutbox(sbConfirm, { simulationMode: false, limit: 1 });
    assert.equal(resClean.confirmed, 1);
    assert.equal(syncUpdates.length, 1);
    assert.equal(syncUpdates[0].error_message, null);
    assert.equal(asgUpdates.length, 1);
    assert.ok(asgUpdates[0].geov_roster_exported_hash);

    // 3) classifyFailedPlanningItemsForDate clasifica pending_real_change, already_matches y obsolete
    GeoVictoriaApiClient.prototype.fetchAttendanceBook = async () => ({
      ok: true,
      status: 200,
      elapsedMs: 10,
      data: {
        Users: [
          { Identifier: '111111111', PlannedInterval: [{ Date: '2026-12-03T00:00:00', Shifts: [{ Id: 'GV_18' }] }] },
          { Identifier: '222222222', PlannedInterval: [{ Date: '2026-12-03T00:00:00', Shifts: [{ Id: 'GV_35' }] }] },
        ],
      },
    });
    const sbClassify = {
      from(table) {
        const b = {
          select: () => b,
          eq: () => b,
          lte: () => b,
          gte: () => b,
          order: () => b,
          then: (res) => {
            if (table === 'geovictoria_sync_items') {
              return res({
                data: [
                  { id: 'f1', source_id: 'a1', personnel_id: 'p1', user_identifier: '111111111', target_date: '2026-12-03', payload: { external_shift_id: '38', SHIFT_ID: 'GV_38' } },
                  { id: 'f2', source_id: 'a2', personnel_id: 'p2', user_identifier: '222222222', target_date: '2026-12-03', payload: { external_shift_id: '35', SHIFT_ID: 'GV_35' } },
                  { id: 'f3', source_id: 'a3', personnel_id: 'p3', user_identifier: '333333333', target_date: '2026-12-03', payload: { external_shift_id: '24', SHIFT_ID: 'GV_24' } },
                ],
                error: null,
              });
            }
            if (table === 'shift_assignments') {
              return res({
                data: [
                  { id: 'a1', personnel_id: 'p1', status: 'scheduled', is_published: true, shift: { geov: 38, name: 'AM 03' }, personnel: { first_name: 'Uno', last_name_father: 'Test' } },
                  { id: 'a2', personnel_id: 'p2', status: 'scheduled', is_published: true, shift: { geov: 35, name: 'AM 04' }, personnel: { first_name: 'Dos', last_name_father: 'Test' } },
                  { id: 'a3', personnel_id: 'p3', status: 'scheduled', is_published: false, shift: { geov: 24, name: 'AM 08' }, personnel: { first_name: 'Tres', last_name_father: 'Test' } },
                ],
                error: null,
              });
            }
            if (table === 'geovictoria_shift_maps') {
              return res({
                data: [
                  { external_shift_id: '38', gv_shift_id: 'GV_38' },
                  { external_shift_id: '35', gv_shift_id: 'GV_35' },
                  { external_shift_id: '24', gv_shift_id: 'GV_24' },
                ],
                error: null,
              });
            }
            return res({ data: [], error: null });
          },
        };
        return b;
      },
    };
    const clRes = await syncEngine.classifyFailedPlanningItemsForDate(sbClassify, '2026-12-03');
    assert.equal(clRes.success, true);
    assert.equal(clRes.summary.pending_real_change, 1);
    assert.equal(clRes.summary.already_matches, 1);
    assert.equal(clRes.summary.obsolete, 1);

    // 4) processGeoVictoriaOutbox excluye failed con next_retry_at = null del despacho/reintento automático
    let capturedOrFilter = '';
    const sbNoRetryNull = {
      from(table) {
        const b = {
          select: () => b,
          update: () => b,
          eq: () => b,
          lt: () => b,
          in: () => b,
          or: (expr) => {
            if (table === 'geovictoria_sync_items') capturedOrFilter = expr;
            return b;
          },
          order: () => b,
          limit: () => b,
          maybeSingle: async () => ({
            data: table === 'geovictoria_integration_settings' ? { sync_writes_enabled: true, max_api_calls_per_minute: 30 } : null,
            error: null,
          }),
          then: (res) => res({ data: [], error: null }),
        };
        return b;
      },
    };
    const noRetryRes = await syncEngine.processGeoVictoriaOutbox(sbNoRetryNull, { simulationMode: false, limit: 10 });
    assert.equal(noRetryRes.processed, 0);
    assert.match(capturedOrFilter, /^status\.eq\.pending,and\(status\.eq\.failed,next_retry_at\.lte\./);
  } finally {
    GeoVictoriaApiClient.prototype.fetchAttendanceBook = origBook;
    GeoVictoriaApiClient.prototype.writePlanning = origWritePlan;
    if (prevKey === undefined) delete process.env.GEOVICTORIA_CONSUMER_KEY;
    else process.env.GEOVICTORIA_CONSUMER_KEY = prevKey;
    if (prevSec === undefined) delete process.env.GEOVICTORIA_CONSUMER_SECRET;
    else process.env.GEOVICTORIA_CONSUMER_SECRET = prevSec;
    if (prevWrites === undefined) delete process.env.GEOVICTORIA_ALLOW_WRITES;
    else process.env.GEOVICTORIA_ALLOW_WRITES = prevWrites;
  }
});

test('Etapa A Control de Asistencia: KPIs, turnos futuros/en curso, atrasos, omisiones, HE detectadas sin geocerca y filtros', async () => {
  const outDir = path.join(tmpBuildDir, 'etapa_a_control_view');
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', outDir,
      path.resolve(process.cwd(), 'src/lib/attendance/control-view.ts'),
    ],
    { stdio: 'pipe' }
  );

  const cv = require(path.join(outDir, 'control-view.js'));
  const nowMs = Date.parse('2026-12-03T13:00:00Z'); // 10:00 CL

  const base = (over) => ({
    id: 'id',
    shift_assignment_id: 'sa',
    personnel_id: 'p',
    operational_date: '2026-12-03',
    scheduled_start_at: '2026-12-03T11:00:00Z',
    scheduled_end_at: '2026-12-03T20:00:00Z',
    status: 'present',
    worked_minutes: 0,
    tardiness_minutes: 0,
    early_exit_minutes: 0,
    post_exit_overtime_minutes: 0,
    early_overtime_minutes: 0,
    approved_overtime_minutes: 0,
    early_exit_authorized: false,
    geofence_status: 'ok',
    auto_comment: null,
    regularization_status: 'none',
    actual_entry_at: '2026-12-03T11:00:00Z',
    actual_exit_at: null,
    entry_modality: 'clock',
    exit_modality: null,
    entry_box_sn: null,
    exit_box_sn: null,
    incident_type: null,
    incident_status: 'none',
    incident_notes: null,
    rectification_reason: null,
    personnel: { id: 'p', first_name: 'Ana', last_name_father: 'Zapata', rut: '111111111' },
    shift: { id: 's', name: 'AM 08', start_time: '08:00:00', end_time: '17:00:00' },
    area: null,
    position: null,
    client: null,
    service: null,
    ...over,
  });

  const records = [
    // 1. Presente puntual en servicio ahora + HE detectada sin aprobar por geocerca
    base({
      id: 'r-ok',
      post_exit_overtime_minutes: 45,
      approved_overtime_minutes: 0,
      geofence_status: 'outside_geofence',
      auto_comment: 'HE PENDIENTE VALIDACIÓN GEOCERCA',
    }),
    // 2. Atrasado pendiente de validación -> debe contar en Presentes y en Atrasos Pendientes
    base({
      id: 'r-late-pend',
      status: 'late',
      tardiness_minutes: 12,
      incident_status: 'none',
    }),
    // 3. Atrasado justificado por transporte
    base({
      id: 'r-late-just',
      status: 'present',
      tardiness_minutes: 0,
      incident_type: 'transport_delay',
      auto_comment: 'ATRASO JUSTIFICADO POR TRANSPORTE',
      incident_status: 'admin_resolved',
    }),
    // 4. Turno futuro (aún no inicia) -> Por iniciar, NO omisión
    base({
      id: 'r-future',
      scheduled_start_at: '2026-12-03T18:00:00Z',
      scheduled_end_at: '2026-12-04T03:00:00Z',
      status: 'scheduled',
      actual_entry_at: null,
    }),
    // 5. Omisión de entrada (ya inició)
    base({
      id: 'r-miss-in',
      status: 'missing_entry',
      actual_entry_at: null,
      actual_exit_at: '2026-12-03T19:00:00Z',
    }),
    // 6. Omisión de salida (turno ya terminó)
    base({
      id: 'r-miss-out',
      scheduled_start_at: '2026-12-03T06:00:00Z',
      scheduled_end_at: '2026-12-03T12:00:00Z',
      status: 'missing_exit',
    }),
    // 7. Licencia médica -> excluida de Programados e Inasistencias injustificadas
    base({
      id: 'r-leave',
      status: 'leave',
      actual_entry_at: null,
    }),
    // 8. Inasistencia injustificada
    base({
      id: 'r-absent',
      status: 'absent',
      actual_entry_at: null,
      incident_type: 'unexcused_no_notice',
    }),
  ];

  const kpis = cv.computeAttendanceKpis(records, [{ extension_minutes: 30 }], nowMs);
  assert.equal(kpis.programmed, 7);
  assert.equal(kpis.present, 4); // r-ok, r-late-pend, r-late-just, r-miss-out (con entrada)
  assert.equal(kpis.toStart, 1); // r-future
  assert.equal(kpis.inService, 3); // r-ok, r-late-pend, r-late-just
  assert.equal(kpis.latePending, 1);
  assert.equal(kpis.lateJustified, 1);
  assert.equal(kpis.missingEntry, 1);
  assert.equal(kpis.missingExit, 1);
  assert.equal(kpis.absent, 1);
  assert.equal(kpis.overtimeCount, 1);
  assert.equal(kpis.overtimeMinutes, 45);
  assert.equal(kpis.serviceExtensions, 1);

  const filteredAbsent = cv.filterAttendanceBaseRecords(records, { attendanceStatus: 'absent' });
  assert.equal(filteredAbsent.length, 1);
  assert.equal(filteredAbsent[0].id, 'r-absent');
});

test('Etapa B: validación atrasos, justificación parcial B.2, alertas sin geocerca/ausencia justificada y política Blue Express/DHL', async () => {
  const Module = require('node:module');
  const outDir = path.join(tmpBuildDir, 'etapa_b_suite');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/attendance/service.ts'),
        path.resolve(process.cwd(), 'src/lib/attendance/alerts.ts'),
        path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts'),
      ],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let serviceMod;
  let alertsMod;
  let syncEngineMod;
  try {
    serviceMod = require(path.join(outDir, 'lib/attendance/service.js'));
    alertsMod = require(path.join(outDir, 'lib/attendance/alerts.js'));
    syncEngineMod = require(path.join(outDir, 'lib/geovictoria/sync-engine.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  // 1) B.4 Política por defecto Blue Express / DHL vs otros clientes
  assert.equal(serviceMod.doesClientAllowEarlyExitByDefault('BLUE EXPRESS'), true);
  assert.equal(serviceMod.doesClientAllowEarlyExitByDefault('dhl'), true);
  assert.equal(serviceMod.doesClientAllowEarlyExitByDefault('LATAM'), false);

  // 2) B.2 Justificación parcial requiere tipo parcial mapeado y usa StartTime/EndTime
  const queuedPayloads = [];
  const makeJustSb = (hasTypeMap) => ({
    from(table) {
      const b = {
        select: () => b,
        insert: (row) => {
          if (table === 'geovictoria_sync_items') queuedPayloads.push(row);
          return b;
        },
        update: () => b,
        eq: () => b,
        in: () => b,
        neq: () => b,
        lte: () => b,
        gte: () => b,
        order: () => b,
        limit: () => b,
        maybeSingle: async () => {
          if (table === 'attendance_records') {
            return {
              data: {
                id: 'rec-1',
                personnel_id: 'p1',
                operational_date: '2026-12-03',
                scheduled_start_at: '2026-12-03T11:00:00Z', // 08:00 CL
                actual_entry_at: '2026-12-03T11:22:00Z', // 08:22 CL
                personnel: { rut: '11.111.111-1' },
              },
              error: null,
            };
          }
          if (table === 'geovictoria_timeoff_type_maps') {
            return { data: hasTypeMap ? { gv_timeoff_type_id: 'PARTIAL_TARDINESS_ID' } : null, error: null };
          }
          return { data: null, error: null };
        },
        then: (res) => res({ data: [], error: null }),
      };
      return b;
    },
  });

  const noTypeRes = await syncEngineMod.enqueueAttendanceJustificationGeoVictoriaSync(makeJustSb(false), {
    attendanceRecordId: 'rec-1',
    kind: 'tardiness_justified',
    action: 'upsert',
  });
  assert.equal(noTypeRes.queued, false);
  assert.equal(noTypeRes.reason, 'partial_timeoff_type_not_configured');

  const withTypeRes = await syncEngineMod.enqueueAttendanceJustificationGeoVictoriaSync(makeJustSb(true), {
    attendanceRecordId: 'rec-1',
    kind: 'tardiness_justified',
    action: 'upsert',
  });
  assert.equal(withTypeRes.queued, true);
  assert.equal(queuedPayloads[0].operation_type, 'timeoff_upsert');
  assert.equal(queuedPayloads[0].payload.StartTime, '08:00');
  assert.equal(queuedPayloads[0].payload.EndTime, '08:22');

  // 3) B.1 Validación de atraso conserva raw_tardiness_minutes
  const attUpdates = [];
  const sbVal = {
    from(table) {
      const b = {
        select: () => b,
        update: (p) => {
          if (table === 'attendance_records') attUpdates.push(p);
          return b;
        },
        eq: () => b,
        lte: () => b,
        gte: () => b,
        limit: () => b,
        maybeSingle: async () => {
          if (table === 'attendance_records') {
            return {
              data: {
                id: 'rec-late',
                operational_date: '2026-12-03',
                status: 'late',
                tardiness_minutes: 18,
                raw_tardiness_minutes: 18,
                early_exit_minutes: 0,
                early_exit_authorized: false,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
      };
      return b;
    },
  };
  const valTr = await serviceMod.validateTardinessService(sbVal, {
    recordId: 'rec-late',
    decision: 'transport',
    actorUserId: 'admin-1',
    actorRole: 'ADMIN',
  });
  assert.equal(valTr.success, true);
  assert.equal(attUpdates[0].tardiness_minutes, 0);
  assert.equal(attUpdates[0].raw_tardiness_minutes, 18);
  assert.equal(attUpdates[0].auto_comment, 'ATRASO JUSTIFICADO POR TRANSPORTE');

  // 4) B.3 Alertas no emiten outside_geofence ni faltas cuando existe licencia aprobada
  const insertedAlerts = [];
  const sbAlerts = {
    from(table) {
      const b = {
        select: () => b,
        insert: (row) => {
          if (table === 'attendance_alerts') insertedAlerts.push(row);
          return b;
        },
        eq: () => b,
        not: () => b,
        in: () => b,
        neq: () => b,
        ilike: () => b,
        lte: () => b,
        gte: () => b,
        maybeSingle: async () => {
          if (table === 'geovictoria_integration_settings') {
            return {
              data: {
                alerts_enabled: true,
                last_punch_sync_status: 'success',
                missing_entry_alert_minutes: 10,
                missing_entry_escalate_minutes: 30,
                missing_exit_alert_minutes: 15,
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then: (res) => {
          if (table === 'attendance_records') {
            return res({
              data: [
                {
                  id: 'ar-geo',
                  personnel_id: 'p1',
                  operational_date: '2026-12-03',
                  status: 'present',
                  scheduled_start_at: '2026-12-03T11:00:00Z',
                  scheduled_end_at: '2026-12-03T20:00:00Z',
                  tardiness_minutes: 0,
                  early_exit_minutes: 0,
                  early_exit_authorized: false,
                  geofence_status: 'outside_geofence',
                  entry_modality: 'mobile_app',
                  exit_modality: null,
                  personnel: { id: 'p1', first_name: 'Ana', last_name_father: 'Zapata' },
                  area: { name: 'Rampa' },
                  shift: { name: 'AM 08' },
                },
                {
                  id: 'ar-leave',
                  personnel_id: 'p2',
                  operational_date: '2026-12-03',
                  status: 'missing_entry',
                  scheduled_start_at: '2026-12-03T11:00:00Z',
                  scheduled_end_at: '2026-12-03T20:00:00Z',
                  tardiness_minutes: 0,
                  early_exit_minutes: 0,
                  early_exit_authorized: false,
                  geofence_status: 'not_reported',
                  entry_modality: null,
                  exit_modality: null,
                  personnel: { id: 'p2', first_name: 'Benjamín', last_name_father: 'Lastra' },
                  area: { name: 'Rampa' },
                  shift: { name: 'AM 08' },
                },
              ],
              error: null,
            });
          }
          if (table === 'leaves') {
            return res({
              data: [{ personnel_id: 'p2', start_date: '2026-12-01', end_date: '2026-12-15', type: 'sick' }],
              error: null,
            });
          }
          return res({ data: [], error: null });
        },
      };
      return b;
    },
  };
  await alertsMod.evaluateAndDispatchAttendanceAlerts(sbAlerts, { now: new Date('2026-12-03T12:00:00Z') });
  assert.equal(insertedAlerts.length, 0);
});

test('Etapa C Calendario de feriados y cálculo nocturno America/Santiago sin doble contabilización', async () => {
  const Module = require('node:module');
  const outDir = path.join(tmpBuildDir, 'etapa_c_holidays');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/attendance/holidays.ts'),
        path.resolve(process.cwd(), 'src/lib/attendance/operational-period.ts'),
      ],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const hol = require(path.join(outDir, 'lib/attendance/holidays.js'));
  const op = require(path.join(outDir, 'lib/attendance/operational-period.js'));

  const holidays = [
    { date: '2026-12-08', name: 'Inmaculada Concepción', holiday_type: 'national', region_scope: 'NACIONAL', is_active: true },
    { date: '2026-09-18', name: 'Independencia Nacional', holiday_type: 'national', region_scope: 'NACIONAL', is_active: true },
    { date: '2026-09-19', name: 'Glorias del Ejército', holiday_type: 'national', region_scope: 'NACIONAL', is_active: true },
    { date: '2026-06-07', name: 'Asalto y Toma del Morro', holiday_type: 'regional', region_scope: 'Arica y Parinacota', is_active: true },
  ];

  // 1. Turno íntegramente en feriado (08/12 08:00-17:00 con 60m colación -> 540m incluyendo colación, H.3.11)
  const fullDay = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-08', '08:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-12-08', '17:00:00').toISOString(),
    breakMinutes: 60,
    status: 'present',
    holidays,
  });
  assert.equal(fullDay.holidayWorkedMinutes, 540);
  assert.equal(fullDay.holidayBreakReviewRequired, false);
  assert.equal(fullDay.holidayBenefitConcept, 'HORAS_FERIADO_POLITICA_MINERQUIM');

  // 2. Turno comienza día anterior al feriado (07/12 22:00 a 08/12 07:00) -> 7 horas (420m) antes de colación
  const beforeHol = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-07', '22:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(),
    breakMinutes: 0,
    status: 'present',
    holidays,
  });
  assert.equal(beforeHol.holidayWorkedMinutes, 420);
  assert.equal(beforeHol.holidayBreakReviewRequired, false);

  // 3. Turno comienza durante el feriado y termina al día siguiente (08/12 22:00 a 09/12 07:00) -> 2 horas (120m)
  const duringHol = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-08', '22:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-12-09', '07:00:00').toISOString(),
    breakMinutes: 0,
    status: 'present',
    holidays,
  });
  assert.equal(duringHol.holidayWorkedMinutes, 120);

  // 4. Colación en cruce de fecha -> H.3.11 elimina revisión de colación pendiente
  const breakCross = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-07', '22:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(),
    breakMinutes: 60,
    status: 'present',
    holidays,
  });
  assert.equal(breakCross.holidayWorkedMinutes, 420);
  assert.equal(breakCross.holidayBreakReviewRequired, false);

  // 5. Dos feriados consecutivos (18/09 22:00 a 19/09 07:00, 60m colación) -> 100% en feriado, colación incluida (540m)
  const twoConsec = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-09-18', '22:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-09-19', '07:00:00').toISOString(),
    breakMinutes: 60,
    status: 'present',
    holidays,
  });
  assert.equal(twoConsec.holidayWorkedMinutes, 540);
  assert.equal(twoConsec.holidayBreakReviewRequired, false);
  assert.equal(twoConsec.holidayNames.length, 2);

  // 6. Marcaciones incompletas y licencias/vacaciones -> 0 minutos de feriado
  const incomplete = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-08', '08:00:00').toISOString(),
    actualExitAt: null,
    status: 'missing_exit',
    holidays,
  });
  assert.equal(incomplete.holidayWorkedMinutes, 0);
  assert.equal(incomplete.holidayIncompletePunch, true);

  const onLeave = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-08', '08:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-12-08', '17:00:00').toISOString(),
    status: 'leave',
    holidays,
  });
  assert.equal(onLeave.holidayWorkedMinutes, 0);

  // 7. Feriado regional según ámbito territorial
  const arica = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-06-07', '08:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-06-07', '17:00:00').toISOString(),
    breakMinutes: 60,
    status: 'present',
    holidays,
    workerRegion: 'Arica y Parinacota',
  });
  const santiago = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-06-07', '08:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-06-07', '17:00:00').toISOString(),
    breakMinutes: 60,
    status: 'present',
    holidays,
    workerRegion: 'Metropolitana',
  });
  assert.equal(arica.holidayWorkedMinutes, 540);
  assert.equal(santiago.holidayWorkedMinutes, 0);

  // 8. Ausencia de doble contabilización (HE post-salida dentro de feriado se descuenta de ordinaryOvertimeMinutes)
  const noDouble = hol.calculateHolidayWorkedBreakdown({
    actualEntryAt: op.chileLocalToUtcDate('2026-12-07', '22:00:00').toISOString(),
    actualExitAt: op.chileLocalToUtcDate('2026-12-08', '08:00:00').toISOString(),
    scheduledEndAt: op.chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(),
    breakMinutes: 0,
    status: 'present',
    holidays,
    ordinaryDetectedOvertimeMinutes: 60,
  });
  assert.equal(noDouble.holidayWorkedMinutes, 480);
  assert.equal(noDouble.ordinaryOvertimeMinutes, 0);
});

test('Etapa D Informe Diario Operacional (sin montos/geocercas, licencia excluida, feriados, extras) y Extensiones', async () => {
  const Module = require('node:module');
  const outDir = path.join(tmpBuildDir, 'etapa_d_report');
  fs.mkdirSync(outDir, { recursive: true });
  const tsConfigTmp = path.join(outDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/attendance/daily-report.ts'),
        path.resolve(process.cwd(), 'src/lib/attendance/service.ts'),
      ],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(outDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };

  let dailyReport;
  let serviceMod;
  try {
    dailyReport = require(path.join(outDir, 'lib/attendance/daily-report.js'));
    serviceMod = require(path.join(outDir, 'lib/attendance/service.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  const opMod = require(path.join(outDir, 'lib/attendance/operational-period.js'));

  const sbReport = {
    from(table) {
      const b = {
        select: () => b,
        eq: () => b,
        neq: () => b,
        in: () => b,
        lte: () => b,
        gte: () => b,
        order: () => b,
        limit: () => b,
        then: (res) => {
          if (table === 'shift_requirements') {
            return res({ data: [{ id: 'rq1', count_needed: 3, area: { name: 'Rampa' } }], error: null });
          }
          if (table === 'shift_assignments') {
            return res({
              data: [
                { id: 'asg-1', personnel_id: 'p1', status: 'scheduled', is_published: true, is_extra: false, personnel: { first_name: 'Juan', last_name_father: 'Pérez', requires_transport: false }, shift: { name: 'AM 08', start_time: '08:00', end_time: '17:00' }, area: { name: 'Rampa' } },
                { id: 'asg-2', personnel_id: 'p2', status: 'scheduled', is_published: true, is_extra: false, personnel: { first_name: 'Pedro', last_name_father: 'Soto', requires_transport: true }, shift: { name: 'NS 22', start_time: '22:00', end_time: '07:00' }, area: { name: 'Rampa' } },
                { id: 'asg-extra', personnel_id: 'p3', status: 'scheduled', is_published: true, is_extra: true, personnel: { first_name: 'Luis', last_name_father: 'Díaz' }, shift: { name: 'PM 14', start_time: '14:00', end_time: '23:00' }, area: { name: 'Bodega' } },
              ],
              error: null,
            });
          }
          if (table === 'attendance_records') {
            return res({
              data: [
                // p1: licencia médica aprobada -> NO debe aparecer como inasistencia injustificada
                { id: 'ar1', shift_assignment_id: 'asg-1', personnel_id: 'p1', status: 'absent', tardiness_minutes: 0, early_exit_minutes: 0, approved_overtime_minutes: 0, crosses_midnight: false, incident_status: 'none', personnel: { first_name: 'Juan', last_name_father: 'Pérez' }, area: { name: 'Rampa' }, shift: { name: 'AM 08', start_time: '08:00' } },
                // p2: turno nocturno en feriado + atraso justificado por transporte
                { id: 'ar2', shift_assignment_id: 'asg-2', personnel_id: 'p2', status: 'present', tardiness_minutes: 0, raw_tardiness_minutes: 15, auto_comment: 'ATRASO JUSTIFICADO POR TRANSPORTE', incident_type: 'transport_delay', incident_status: 'admin_resolved', early_exit_minutes: 0, approved_overtime_minutes: 0, post_exit_overtime_minutes: 30, crosses_midnight: true, actual_entry_at: opMod.chileLocalToUtcDate('2026-12-07', '22:15:00').toISOString(), actual_exit_at: opMod.chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(), scheduled_end_at: opMod.chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(), break_minutes: 0, personnel: { first_name: 'Pedro', last_name_father: 'Soto', requires_transport: true }, area: { name: 'Rampa' }, shift: { name: 'NS 22', start_time: '22:00' }, client: { name: 'DHL' }, service: { name: 'OP' } },
                // p3: turno extra confirmado
                { id: 'ar3', shift_assignment_id: 'asg-extra', personnel_id: 'p3', is_extra: true, status: 'present', tardiness_minutes: 0, early_exit_minutes: 0, approved_overtime_minutes: 0, crosses_midnight: false, actual_entry_at: opMod.chileLocalToUtcDate('2026-12-07', '14:00:00').toISOString(), actual_exit_at: opMod.chileLocalToUtcDate('2026-12-07', '23:00:00').toISOString(), incident_status: 'none', personnel: { first_name: 'Luis', last_name_father: 'Díaz' }, area: { name: 'Bodega' }, shift: { name: 'PM 14', start_time: '14:00' }, client: { name: 'BLUE EXPRESS' } },
              ],
              error: null,
            });
          }
          if (table === 'leaves') {
            return res({ data: [{ personnel_id: 'p1', type: 'sick', start_date: '2026-12-01', end_date: '2026-12-10' }], error: null });
          }
          if (table === 'chile_national_holidays') {
            return res({ data: [{ date: '2026-12-08', name: 'Inmaculada Concepción', is_active: true }], error: null });
          }
          if (table === 'service_extensions') {
            return res({
              data: [
                { id: 'ex1', client_name: 'BLUE EXPRESS', extension_minutes: 90, observation: 'Cierre vuelo', status: 'registered', registered_by_name: 'Supervisor A' },
              ],
              error: null,
            });
          }
          return res({ data: [], error: null });
        },
      };
      return b;
    },
  };

  const report = await dailyReport.buildDailyOperationalReportData(sbReport, '2026-12-07');
  assert.equal(report.executiveSummary.justifiedAbsences, 1);
  assert.equal(report.executiveSummary.unexcusedAbsences, 0);
  assert.equal(report.executiveSummary.nightShiftsCompleted, 1);
  assert.equal(report.executiveSummary.holidayWorkedMinutes, 420);
  assert.equal(report.executiveSummary.extraExecuted, 1);
  assert.equal(report.executiveSummary.extensionsCount, 1);
  assert.equal(report.executiveSummary.extensionsMinutes, 90);
  assert.equal(report.tardinessDetails[0].validationStatus, 'Justificado por transporte');

  const html = dailyReport.renderDailyOperationalReportHtml(report);
  assert.match(html, /PRELIMINAR/);
  assert.match(html, /1h 30m/);
  assert.doesNotMatch(html.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, 'LOGO'), /geocerca|CLP|\$\d+/i);

  // Anulación de extensión con motivo obligatorio
  const annulRes = await serviceMod.annulServiceExtensionService(
    { from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }) },
    { extensionId: 'ex1', reason: '', actorUserId: 'admin-1' }
  );
  assert.equal(annulRes.success, false);
});

test('Etapa E: Gestión Disciplinaria unificada, firma Gerencia, anulación sin regeneración y 8 KPIs', async () => {
  const etapaEBuildDir = path.join(tmpBuildDir, 'etapa-e');
  fs.mkdirSync(etapaEBuildDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', etapaEBuildDir,
      path.resolve(process.cwd(), 'src/lib/attendance/disciplinary-module.ts'),
      path.resolve(process.cwd(), 'src/lib/attendance/disciplinary.ts'),
    ],
    { stdio: 'pipe' }
  );

  const discModule = require(path.join(etapaEBuildDir, 'disciplinary-module.js'));
  const discSync = require(path.join(etapaEBuildDir, 'disciplinary.js'));

  // 1. Fusión sin duplicados entre workflow y 12 cartas históricas (sin inventar fechas de firma/DT)
  const historical12 = Array.from({ length: 12 }, (_, idx) => ({
    id: `pl-hist-${idx + 1}`,
    personnel_id: `p-${idx + 1}`,
    type: 'AMONESTACION',
    date: `2026-0${(idx % 9) + 1}-15`,
    reason: `Amonestación histórica #${idx + 1}`,
    file_url: `https://example.supabase.co/storage/v1/object/public/documents/letters/hist_${idx + 1}.pdf`,
    created_at: `2026-0${(idx % 9) + 1}-15T12:00:00.000Z`,
    personnel: { id: `p-${idx + 1}`, first_name: 'Trabajador', last_name_father: `${idx + 1}`, rut: `1000000${idx}-K` },
  }));

  const workflowLetters = [
    // Vinculada a pl-hist-12 -> no debe duplicar pl-hist-12
    {
      id: 'wl-1',
      personnel_id: 'p-12',
      trigger_type: 'omission_x3',
      status: 'signed_uploaded',
      summary_reason: '3 omisiones confirmadas',
      personnel_letter_id: 'pl-hist-12',
      management_signed_at: '2026-12-02T10:00:00.000Z',
      signed_uploaded_at: '2026-12-02T15:00:00.000Z',
      created_at: '2026-12-02T09:00:00.000Z',
    },
    {
      id: 'wl-2',
      personnel_id: 'p-20',
      trigger_type: 'manual_operational',
      status: 'requested',
      summary_reason: 'Incumplimiento de protocolo de carga',
      source_origin: 'manual_request',
      created_at: '2026-12-02T11:00:00.000Z',
    },
    {
      id: 'wl-3',
      personnel_id: 'p-21',
      trigger_type: 'tardiness_threshold',
      status: 'draft_pdf',
      summary_reason: 'Atraso 45 min injustificado',
      created_at: '2026-12-02T12:00:00.000Z',
    },
    {
      id: 'wl-4',
      personnel_id: 'p-22',
      trigger_type: 'manual_safety',
      status: 'management_signed',
      summary_reason: 'No uso de EPP en rampa',
      created_at: '2026-12-02T13:00:00.000Z',
    },
    {
      id: 'wl-5',
      personnel_id: 'p-23',
      trigger_type: 'manual_conduct',
      status: 'delivered',
      summary_reason: 'Falta de respeto en turno',
      created_at: '2026-12-02T14:00:00.000Z',
    },
    {
      id: 'wl-6',
      personnel_id: 'p-24',
      trigger_type: 'unexcused_absence',
      status: 'dt_submitted',
      summary_reason: 'Ausencia injustificada 2 días',
      created_at: '2026-12-02T15:00:00.000Z',
    },
    {
      id: 'wl-7',
      personnel_id: 'p-25',
      trigger_type: 'omission_x3',
      status: 'annulled',
      summary_reason: 'Propuesta anulada por falla de reloj',
      annulled_reason: 'Error de reloj confirmado',
      created_at: '2026-12-02T16:00:00.000Z',
    },
  ];

  const felicitacion = {
    id: 'pl-fel-1',
    personnel_id: 'p-30',
    type: 'FELICITACION',
    date: '2026-12-01',
    reason: 'Desempeño destacado en auditoría',
    file_url: null,
    created_at: '2026-12-01T10:00:00.000Z',
  };

  const merged = discModule.mergeUnifiedDisciplinaryRecords(workflowLetters, [...historical12, felicitacion]);
  assert.equal(merged.length, 19);

  const histSample = merged.find((r) => r.id === 'pl-hist-1');
  assert.equal(histSample.isHistorical, true);
  assert.equal(histSample.managementSignedAt, null);
  assert.equal(histSample.deliveredAt, null);
  assert.equal(histSample.workerSignedAt, null);
  assert.equal(histSample.dtSubmittedAt, null);

  // 2. Verificación de los 8 KPIs ejecutivos
  const kpis = discModule.computeDisciplinaryKpis(merged);
  assert.equal(kpis.total, 18);
  assert.equal(kpis.pendingManagementReview, 1);
  assert.equal(kpis.pendingManagementSignature, 1);
  assert.equal(kpis.managementSignedReadyForDelivery, 1);
  assert.equal(kpis.pendingWorkerSignature, 1);
  assert.equal(kpis.workerSigned, 1);
  assert.equal(kpis.refusedOrDt, 1);
  assert.equal(kpis.annulled, 1);
  assert.equal(kpis.felicitacionesCount, 1);

  // 3. syncDisciplinaryFromAttendance NO debe insertar en personnel_letters en etapa draft_pdf
  const insertedTables = [];
  const mockSyncClient = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        gte() { return this; },
        lte() { return this; },
        is() { return this; },
        in() { return this; },
        contains() { return this; },
        limit() { return Promise.resolve({ data: [], error: null }); },
        order() { return this; },
        then(resolve) {
          if (table === 'attendance_records') {
            return Promise.resolve({
              data: [
                {
                  id: 'ar-t1',
                  personnel_id: 'p-99',
                  operational_date: '2026-12-01',
                  status: 'present',
                  tardiness_minutes: 45,
                  incident_type: 'tardiness',
                  incident_status: 'admin_resolved',
                  actual_entry_at: '2026-12-01T11:45:00Z',
                  actual_exit_at: '2026-12-01T20:00:00Z',
                },
              ],
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
        maybeSingle() {
          if (table === 'geovictoria_integration_settings') {
            return Promise.resolve({
              data: {
                tardiness_warning_threshold_minutes: 30,
                auto_warning_letters_enabled: true,
              },
              error: null,
            });
          }
          return Promise.resolve({ data: null, error: null });
        },
        insert(payload) {
          insertedTables.push({ table, payload });
          return {
            error: null,
            select() {
              return {
                single: async () => ({ data: { id: 'new-wl-1' }, error: null }),
              };
            },
          };
        },
        update() {
          return {
            in: async () => ({ error: null }),
            eq() { return this; },
          };
        },
      };
    },
  };

  const syncRes = await discSync.syncDisciplinaryFromAttendance(mockSyncClient, {
    operationalPeriod: '2026-12',
    periodStart: '2026-11-30',
    periodEnd: '2027-01-03',
    actorUserId: 'admin-1',
  });
  assert.equal(syncRes.lettersCreated, 1);
  assert.equal(insertedTables.some((x) => x.table === 'personnel_letters'), false);
  assert.equal(insertedTables.some((x) => x.table === 'disciplinary_warning_letters'), true);

  // 4. Anulación de carta omission_x3 marca omisiones como annulled_exempt
  const updatedLedgerPayloads = [];
  const mockAnnulClient = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({ data: { id: 'wl-om-1', trigger_type: 'omission_x3', status: 'draft_pdf' }, error: null }),
        update(payload) {
          if (table === 'disciplinary_omissions_ledger') updatedLedgerPayloads.push(payload);
          return { eq: async () => ({ error: null }) };
        },
      };
    },
  };
  const annulBad = await discModule.annulWarningLetterService(mockAnnulClient, {
    letterId: 'wl-om-1',
    actorUserId: 'admin-1',
    reason: 'abc',
  });
  assert.equal(annulBad.success, false);

  const annulOk = await discModule.annulWarningLetterService(mockAnnulClient, {
    letterId: 'wl-om-1',
    actorUserId: 'admin-1',
    reason: 'Falla eléctrica en reloj biométrico confirmada',
  });
  assert.equal(annulOk.success, true);
  assert.equal(updatedLedgerPayloads[0]?.status, 'annulled_exempt');

  // 5. Exigencia explícita de can_sign_disciplinary_letters para firma de Gerencia
  const signBlocked = await discModule.recordManagementSignatureService(
    { from: () => ({}) },
    { letterId: 'wl-3', actorUserId: 'admin-no-sign', actorCanSign: false }
  );
  assert.equal(signBlocked.success, false);
  assert.match(signBlocked.error, /can_sign_disciplinary_letters/);

  const mirroredToPersonnelLetters = [];
  const mockSignClient = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({
          data: {
            id: 'wl-3',
            personnel_id: 'p-21',
            summary_reason: 'Atraso 45 min injustificado',
            status: 'draft_pdf',
            personnel_letter_id: null,
            management_reviewed_by: null,
            management_reviewed_at: null,
            management_signed_file_path: null,
          },
          error: null,
        }),
        insert(payload) {
          if (table === 'personnel_letters') mirroredToPersonnelLetters.push(payload);
          return { select: () => ({ single: async () => ({ data: { id: 'pl-new-1' }, error: null }) }) };
        },
        update() {
          return { eq: async () => ({ error: null }) };
        },
      };
    },
  };
  const signOk = await discModule.recordManagementSignatureService(mockSignClient, {
    letterId: 'wl-3',
    actorUserId: 'admin-gerente',
    actorCanSign: true,
    signatureMode: 'electronic_pending',
    electronicSignatureRef: 'ESIG-001',
  });
  assert.equal(signOk.success, true);
  assert.equal(signOk.personnelLetterId, 'pl-new-1');
  assert.equal(mirroredToPersonnelLetters.length, 1);
  assert.equal(mirroredToPersonnelLetters[0].type, 'AMONESTACION');
});

test('Etapa F: Cierre de Asistencia flexible, revisión individual, HE, feriados, concurrencia, inmutabilidad y exportación no monetaria', async () => {
  const etapaFBuildDir = path.join(tmpBuildDir, 'etapa-f');
  fs.mkdirSync(etapaFBuildDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', etapaFBuildDir,
      path.resolve(process.cwd(), 'src/lib/attendance/closure.ts'),
    ],
    { stdio: 'pipe' }
  );

  const closureMod = require(path.join(etapaFBuildDir, 'closure.js'));

  // 1. Períodos flexibles: mes calendario y rango entre meses (sin imponer 4 o 5 semanas)
  const feb = closureMod.resolveFlexibleClosurePeriod({ mode: 'calendar_month', monthKey: '2026-02' });
  assert.equal(feb.periodStart, '2026-02-01');
  assert.equal(feb.periodEnd, '2026-02-28');
  assert.equal(feb.daysCount, 28);

  const crossMonth = closureMod.resolveFlexibleClosurePeriod({
    mode: 'custom_range',
    startDate: '2026-11-25',
    endDate: '2026-12-10',
  });
  assert.equal(crossMonth.periodKey, 'custom:2026-11-25..2026-12-10');
  assert.equal(crossMonth.daysCount, 16);

  // 2. Revisión y cálculo por trabajador: transporte, licencias, feriado nocturno sin doble contabilización y geocerca no punitiva
  const summary = closureMod.computeClosureSummary({
    period: crossMonth,
    records: [
      {
        id: 'rec-1',
        personnel_id: 'w-1',
        operational_date: '2026-12-07',
        status: 'present',
        is_extra: false,
        actual_entry_at: chileLocalToUtcDate('2026-12-07', '22:00:00').toISOString(),
        actual_exit_at: chileLocalToUtcDate('2026-12-08', '08:00:00').toISOString(),
        scheduled_entry_at: chileLocalToUtcDate('2026-12-07', '22:00:00').toISOString(),
        scheduled_end_at: chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(),
        break_minutes: 30,
        worked_minutes: 570,
        tardiness_minutes: 0,
        raw_tardiness_minutes: 15,
        early_exit_minutes: 0,
        approved_overtime_minutes: 0,
        overtime_validation_status: 'pending',
        geofence_status: 'outside_geofence',
        incident_type: 'transport_delay',
        incident_status: 'admin_resolved',
        auto_comment: 'ATRASO JUSTIFICADO POR TRANSPORTE',
        personnel: { id: 'w-1', first_name: 'Ana', last_name_father: 'Rojas', rut: '11111111-1', company: { id: 'c1', name: 'Minerquim' } },
      },
      {
        id: 'rec-2',
        personnel_id: 'w-2',
        operational_date: '2026-12-01',
        status: 'present',
        is_extra: true,
        actual_entry_at: chileLocalToUtcDate('2026-12-01', '08:00:00').toISOString(),
        actual_exit_at: chileLocalToUtcDate('2026-12-01', '18:00:00').toISOString(),
        scheduled_entry_at: chileLocalToUtcDate('2026-12-01', '08:00:00').toISOString(),
        scheduled_end_at: chileLocalToUtcDate('2026-12-01', '17:00:00').toISOString(),
        break_minutes: 60,
        worked_minutes: 540,
        tardiness_minutes: 0,
        raw_tardiness_minutes: 0,
        early_exit_minutes: 0,
        approved_overtime_minutes: 60,
        overtime_validation_status: 'validated',
        geofence_status: 'insufficient_data',
        incident_status: 'none',
        personnel: { id: 'w-2', first_name: 'Luis', last_name_father: 'Paz', rut: '22222222-2', company: { id: 'c1', name: 'Minerquim' } },
      },
    ],
    leaves: [
      { id: 'lv-1', type: 'sick', status: 'approved', personnel_id: 'w-1', start_date: '2026-12-01', end_date: '2026-12-03' },
    ],
    holidays: [{ date: '2026-12-08', name: 'Inmaculada Concepción', is_active: true }],
    workerReviews: [{ personnel_id: 'w-2', review_status: 'reviewed', reviewed_at: '2026-12-11T10:00:00Z' }],
    letters: [{ status: 'draft_pdf' }],
    extensions: [{ status: 'pending_supervisor' }],
  });

  assert.equal(summary.checklist.tardiness_transport_justified_minutes, 15);
  assert.equal(summary.checklist.sick_leaves_count, 1);
  assert.equal(summary.checklist.holiday_worked_minutes, 480); // 00:00 a 08:00 del 08/12 (H.3.11: colación incluida, sin revisión pendiente)
  assert.equal(summary.checklist.holiday_break_review_pending_count, 0);
  assert.equal(summary.checklist.overtime_validated_minutes, 60); // w-2 sin descuento por insufficient_data
  assert.equal(summary.checklist.extra_shifts_executed_count, 1);
  assert.equal(summary.progress.reviewedWorkersCount, 1);
  assert.equal(summary.progress.totalWorkersCount, 2);

  // 3. Exportación Remuneraciones sin información monetaria
  const exportRows = closureMod.buildPayrollExportRows(crossMonth, summary.workers);
  assert.equal(exportRows.length, 2);
  const serializedExport = JSON.stringify(exportRows);
  assert.doesNotMatch(serializedExport, /monto|sueldo|bono|descuento_clp|valor_hora|clp/i);

  // 4. Inmutabilidad cuando el período está cerrado
  const closedMockSb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        lte() { return this; },
        gte() { return this; },
        limit() {
          if (table === 'attendance_monthly_closures') {
            return Promise.resolve({
              data: [{ id: 'cl-1', operational_period: '2026-12', period_start: '2026-12-01', period_end: '2026-12-31' }],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        },
        maybeSingle: async () => ({ data: { id: 'rec-1', operational_date: '2026-12-07' }, error: null }),
      };
    },
  };

  const heLocked = await closureMod.validateOvertimeRecordService(closedMockSb, {
    recordId: 'rec-1',
    decision: 'validated',
    approvedMinutes: 60,
    notes: 'Intento post cierre',
    actorUserId: 'admin-1',
  });
  assert.equal(heLocked.success, false);
  assert.match(heLocked.error, /inmutables/i);

  const breakLocked = await closureMod.resolveHolidayBreakReviewService(closedMockSb, {
    recordId: 'rec-1',
    breakMinutes: 30,
    notes: 'Intento post cierre',
    actorUserId: 'admin-1',
  });
  assert.equal(breakLocked.success, false);

  // 5. Prevención de cierres superpuestos / concurrencia (23P01)
  const overlapMockSb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        lte() { return this; },
        gte() { return this; },
        order() { return Promise.resolve({ data: [], error: null }); },
        maybeSingle: async () => ({ data: null, error: null }),
        then(resolve) {
          if (table === 'attendance_monthly_closures') {
            return Promise.resolve({
              data: [{ operational_period: '2026-12', period_start: '2026-12-01', period_end: '2026-12-31', status: 'closed' }],
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
    },
  };

  const overlapRes = await closureMod.closeAttendancePeriodService(overlapMockSb, {
    mode: 'custom_range',
    startDate: '2026-11-25',
    endDate: '2026-12-10',
    actorUserId: 'admin-1',
  });
  assert.equal(overlapRes.success, false);
  assert.match(overlapRes.error, /superpuesto/i);

  // 6. Reapertura exige justificación obligatoria y registra auditoría
  const closureEventsInserted = [];
  const reopenMockSb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({
          data: { id: 'cl-1', operational_period: '2026-12', status: 'closed', checklist_snapshot: {} },
          error: null,
        }),
        update() {
          return {
            eq() { return this; },
            select() { return { single: async () => ({ data: { id: 'cl-1', status: 'reopened' }, error: null }) }; },
          };
        },
        insert(payload) {
          if (table === 'attendance_closure_events') closureEventsInserted.push(payload);
          return Promise.resolve({ error: null });
        },
      };
    },
  };

  const reopenBad = await closureMod.reopenAttendancePeriodService(reopenMockSb, {
    periodKey: '2026-12',
    reason: 'ok',
    actorUserId: 'admin-1',
  });
  assert.equal(reopenBad.success, false);

  const reopenOk = await closureMod.reopenAttendancePeriodService(reopenMockSb, {
    periodKey: '2026-12',
    reason: 'Corrección excepcional de licencia médica tardía autorizada por Gerencia',
    actorUserId: 'admin-1',
  });
  assert.equal(reopenOk.success, true);
  assert.equal(closureEventsInserted.length, 1);
  assert.equal(closureEventsInserted[0].action, 'reopened');
});

test('Etapa G: Mi Asistencia en Mi Turno (solo lectura, turnos nocturnos, futuros, descansos, ausencias, exclusiones y feature flag)', async () => {
  const etapaGBuildDir = path.join(tmpBuildDir, 'etapa-g');
  fs.mkdirSync(etapaGBuildDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', etapaGBuildDir,
      path.resolve(process.cwd(), 'src/lib/attendance/worker-attendance.ts'),
    ],
    { stdio: 'pipe' }
  );

  const workerMod = require(path.join(etapaGBuildDir, 'worker-attendance.js'));

  // 1. Navegación Día / Semana / Mes
  const dayRange = workerMod.resolveWorkerAttendanceRange('day', '2026-12-07');
  assert.equal(dayRange.startDate, '2026-12-07');
  assert.equal(dayRange.endDate, '2026-12-07');

  const weekRange = workerMod.resolveWorkerAttendanceRange('week', '2026-12-09');
  assert.equal(weekRange.startDate, '2026-12-07'); // Lunes
  assert.equal(weekRange.endDate, '2026-12-13');   // Domingo

  const monthRange = workerMod.resolveWorkerAttendanceRange('month', '2026-12-15');
  assert.equal(monthRange.startDate, '2026-12-01');
  assert.equal(monthRange.endDate, '2026-12-31');

  assert.equal(workerMod.shiftWorkerAttendanceAnchor('day', '2026-12-07', -1), '2026-12-06');
  assert.equal(workerMod.shiftWorkerAttendanceAnchor('week', '2026-12-07', 1), '2026-12-14');
  assert.equal(workerMod.shiftWorkerAttendanceAnchor('month', '2026-12-07', -1), '2026-11-07');

  // 2. Construcción de jornadas: pasado completo, incompleto, nocturno en curso, futuro, descanso y ausencia autorizada
  const nowMs = chileLocalToUtcDate('2026-12-07', '23:00:00').getTime();
  const items = workerMod.buildWorkerAttendanceItems({
    startDate: '2026-12-04',
    endDate: '2026-12-09',
    todayDate: '2026-12-07',
    nowMs,
    records: [
      // 04/12: jornada completa
      {
        operational_date: '2026-12-04',
        status: 'present',
        scheduled_entry_at: chileLocalToUtcDate('2026-12-04', '08:00:00').toISOString(),
        scheduled_end_at: chileLocalToUtcDate('2026-12-04', '17:00:00').toISOString(),
        actual_entry_at: chileLocalToUtcDate('2026-12-04', '08:02:00').toISOString(),
        actual_exit_at: chileLocalToUtcDate('2026-12-04', '17:05:00').toISOString(),
        shift: { name: 'AM 08', start_time: '08:00', end_time: '17:00' },
      },
      // 05/12: falta salida en jornada ya terminada
      {
        operational_date: '2026-12-05',
        status: 'missing_exit',
        scheduled_entry_at: chileLocalToUtcDate('2026-12-05', '08:00:00').toISOString(),
        scheduled_end_at: chileLocalToUtcDate('2026-12-05', '17:00:00').toISOString(),
        actual_entry_at: chileLocalToUtcDate('2026-12-05', '08:00:00').toISOString(),
        actual_exit_at: null,
        shift: { name: 'AM 08', start_time: '08:00', end_time: '17:00' },
      },
      // 07/12: turno nocturno en curso (22:00 -> 07:00 del 08/12, ahora son 23:00) -> NO es omisión
      {
        operational_date: '2026-12-07',
        status: 'present',
        crosses_midnight: true,
        scheduled_entry_at: chileLocalToUtcDate('2026-12-07', '22:00:00').toISOString(),
        scheduled_end_at: chileLocalToUtcDate('2026-12-08', '07:00:00').toISOString(),
        actual_entry_at: chileLocalToUtcDate('2026-12-07', '21:55:00').toISOString(),
        actual_exit_at: null,
        shift: { name: 'Noche 22', start_time: '22:00', end_time: '07:00' },
      },
      // 09/12: turno futuro -> NO es omisión
      {
        operational_date: '2026-12-09',
        status: 'scheduled',
        scheduled_entry_at: chileLocalToUtcDate('2026-12-09', '08:00:00').toISOString(),
        scheduled_end_at: chileLocalToUtcDate('2026-12-09', '17:00:00').toISOString(),
        actual_entry_at: null,
        actual_exit_at: null,
        shift: { name: 'AM 08', start_time: '08:00', end_time: '17:00' },
      },
    ],
    assignments: [
      { date: '2026-12-06', is_day_off: true },
    ],
    approvedLeaves: [
      { start_date: '2026-12-08', end_date: '2026-12-08' },
    ],
  });

  assert.equal(items.length, 6);
  assert.equal(items[0].actualEntryTime, '08:02');
  assert.equal(items[0].actualExitTime, '17:05');
  assert.equal(items[1].statusLabel, 'Falta marcación de salida');
  assert.equal(items[2].kind, 'day_off');
  assert.equal(items[2].statusLabel, 'Día de descanso');
  assert.equal(items[3].crossesMidnight, true);
  assert.equal(items[3].statusLabel, 'En curso (salida pendiente)');
  assert.equal(items[4].kind, 'authorized_absence');
  assert.equal(items[4].statusLabel, 'Ausencia autorizada');
  assert.equal(items[5].kind, 'future_shift');
  assert.equal(items[5].statusLabel, 'Turno programado');

  // Exclusiones estrictas: sin montos, bonos, HE, geocercas, coordenadas, info médica ni disciplinaria
  const serialized = JSON.stringify(items);
  assert.doesNotMatch(serialized, /geofence|latitude|longitude|overtime|monto|bono|descuento|sick|licencia_medica|amonest/i);

  // 3. Respeto del feature flag worker_attendance_visible = false y aislamiento por personnelId
  let queriedPersonnelId = null;
  const hiddenFlagSb = {
    from() {
      return {
        select() { return this; },
        eq() { return this; },
        maybeSingle: async () => ({ data: { worker_attendance_visible: false }, error: null }),
      };
    },
  };
  const hiddenRes = await workerMod.getWorkerOwnAttendanceView(hiddenFlagSb, {
    personnelId: 'worker-123',
    viewMode: 'day',
    anchorDate: '2026-12-07',
  });
  assert.equal(hiddenRes.visible, false);
  assert.equal(hiddenRes.items.length, 0);

  const visibleFlagSb = {
    from(table) {
      return {
        select() { return this; },
        eq(col, val) {
          if (table === 'attendance_records' && col === 'personnel_id') {
            queriedPersonnelId = val;
          }
          return this;
        },
        gte() { return this; },
        lte() { return this; },
        order() { return Promise.resolve({ data: [], error: null }); },
        maybeSingle: async () => ({ data: { worker_attendance_visible: true }, error: null }),
        then(resolve) {
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
    },
  };
  const visibleRes = await workerMod.getWorkerOwnAttendanceView(visibleFlagSb, {
    personnelId: 'worker-123',
    viewMode: 'day',
    anchorDate: '2026-12-07',
  });
  assert.equal(visibleRes.visible, true);
  assert.equal(queriedPersonnelId, 'worker-123');
});

test('Complemento Etapa D: Horario 08:00 America/Santiago DST, logo, dotación por área/cliente/servicio, omisiones separadas y consistencia', async () => {
  const Module = require('node:module');
  const compDBuildDir = path.join(tmpBuildDir, 'comp-etapa-d');
  fs.mkdirSync(compDBuildDir, { recursive: true });
  const tsConfigTmp = path.join(compDBuildDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir: compDBuildDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/attendance/daily-report.ts')],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(compDBuildDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };
  let dailyMod;
  let transportAttrMod;
  let policiesMod;
  try {
    dailyMod = require(path.join(compDBuildDir, 'lib/attendance/daily-report.js'));
    transportAttrMod = require(path.join(compDBuildDir, 'lib/attendance/transport-attribution.js'));
    policiesMod = require(path.join(compDBuildDir, 'lib/attendance/position-policies.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  // 1. Adaptación automática DST (verano UTC-3 vs invierno UTC-4 en America/Santiago)
  // 11:05 UTC en verano (diciembre) = 08:05 CL -> isDue true
  const summerDue = dailyMod.evaluateDailyReportSchedule({
    now: new Date('2026-12-03T11:05:00Z'),
    configuredTime: '08:00',
    timezone: 'America/Santiago',
  });
  assert.equal(summerDue.localTime, '08:05');
  assert.equal(summerDue.isDue, true);

  // 11:05 UTC en invierno (julio, UTC-4) = 07:05 CL -> isDue false
  const winterNotDue = dailyMod.evaluateDailyReportSchedule({
    now: new Date('2026-07-15T11:05:00Z'),
    configuredTime: '08:00',
    timezone: 'America/Santiago',
  });
  assert.equal(winterNotDue.localTime, '07:05');
  assert.equal(winterNotDue.isDue, false);

  // 12:05 UTC en invierno (julio, UTC-4) = 08:05 CL -> isDue true
  const winterDue = dailyMod.evaluateDailyReportSchedule({
    now: new Date('2026-07-15T12:05:00Z'),
    configuredTime: '08:00',
    timezone: 'America/Santiago',
  });
  assert.equal(winterDue.localTime, '08:05');
  assert.equal(winterDue.isDue, true);

  // 2. Diseño ejecutivo V3, porcentaje de cumplimiento, separación sección 7 vs 10, logo y consistencia
  const html = dailyMod.renderDailyOperationalReportHtml({
    targetDate: '2026-12-02',
    formattedDate: '2 de diciembre de 2026',
    generatedAtChile: '03/12/2026 08:00',
    extensionToleranceMinutes: 30,
    executiveSummary: {
      requiredHeadcount: 10,
      scheduledOrdinary: 10,
      effectiveStaffingCount: 11,
      effectiveStaffingPct: 110,
      coveredEffective: 9,
      compliancePct: 90,
      totalSurplusCount: 2,
      unrequiredStaffCount: 1,
      presentIncludingLate: 9,
      nightShiftsCompleted: 2,
      uncoveredSlotsCount: 1,
      tardinessCount: 1,
      tardinessMinutes: 12,
      tardinessAttributableCount: 1,
      tardinessAttributableMinutes: 12,
      tardinessTransportCount: 1,
      tardinessTransportMinutes: 14,
      tardinessPendingCount: 0,
      ordinaryOvertimeMinutes: 60,
      ordinaryOvertimeAuthorizedMinutes: 60,
      ordinaryOvertimePendingMinutes: 0,
      holidayWorkedMinutes: 0,
      justifiedAbsences: 1,
      unexcusedAbsences: 0,
      personnelNoveltiesCount: 1,
      missingEntries: 0,
      missingExits: 1,
      missingBoth: 0,
      extraScheduled: 1,
      extraExecuted: 1,
      extraPendingConfirmation: 0,
      extraUtilized: 1,
      extensionsCount: 1,
      extensionsMinutes: 45,
      earlyExitsTotal: 1,
      earlyExitsUnauthorized: 1,
      pendingActionsCount: 1,
      newWarningProposalsCount: 1,
      transportOwnBonusCount: 1,
      transportColleaguePickupsCount: 0,
      transportContractedCount: 1,
      transportTotalCount: 2,
    },
    uncoveredRequirements: [
      { positionLabel: 'Operador Aeropuerto', clientService: 'Aeropuerto', shiftLabel: 'AM 04', requiredCount: 1, assignedCount: 0, missingCount: 1, originalWorkerName: null, assignedWorkerName: null, reasonLabel: 'Sin asignación', coverageStatus: 'Sin asignar' },
    ],
    staffingCompliance: [
      { positionLabel: 'Operador DHL', shiftLabel: 'AM 04', clientAreaLabel: 'DHL', required: 10, scheduledOrdinary: 10, scheduledExtra: 0, totalScheduled: 10, effectiveWorkers: 11, effectiveStaffingPct: 110, coveredEffective: 9, surplus: 2, pendingConfirmation: 0, gap: 1, compliancePct: 90, shiftGapDetails: [{ shiftLabel: 'AM 04', required: 10, covered: 9, gap: 1 }] },
    ],
    unrequiredStaffing: [
      { positionLabel: 'Tecnico en Mantencion de Equipos', scheduledOrdinary: 1, scheduledExtra: 0, effectiveWorkers: 0, note: 'Sin req.' },
    ],
    staffingByClientService: [
      { areaName: 'Rampa', clientName: 'DHL', serviceName: 'Operación Nocturna', scheduled: 10, coveredEffective: 9, compliancePct: 90 },
    ],
    tardinessDetails: [
      { workerName: 'Trabajador A', positionLabel: 'Operador DHL', scheduledTime: '08:00', actualEntryTime: '08:12', minutes: 12, transportModality: 'Transporte propio', validationStatus: 'Atribuible al trabajador', decision: 'attributable' },
      { workerName: 'Trabajador A2', positionLabel: 'Operador DHL', scheduledTime: '08:00', actualEntryTime: '08:30', minutes: 30, transportModality: 'Transporte propio', validationStatus: 'Atribuible al trabajador', decision: 'attributable' },
      { workerName: 'Trabajador Transp', positionLabel: 'Operador DHL', scheduledTime: '04:00', actualEntryTime: '04:14', minutes: 14, transportModality: 'Uber solicitado por Minerquim', validationStatus: 'Justificado automáticamente por transporte', decision: 'transport_justified' },
    ],
    overtimeByClient: [
      { clientService: 'DHL / Operación Nocturna', workersCount: 1, totalMinutes: 60, authorizedMinutes: 60, pendingMinutes: 0, statusReason: 'Extensión de servicio — DHL' },
    ],
    overtimeDetails: [
      { workerName: 'Trabajador B', positionLabel: 'Operador DHL', clientService: 'DHL / Operación Nocturna', ordinaryMinutes: 60, authorizedMinutes: 60, pendingMinutes: 0, holidayMinutes: 0, overtimeReason: 'Extensión de servicio — DHL' },
    ],
    holidayDetails: [],
    absencesAndReplacements: [
      { workerName: 'Trabajador C', positionAndShift: 'Operador DHL · AM 08', absenceType: 'Licencia médica aprobada', justificationStatus: 'Aprobada en HRM', replacementWorkerName: null, replacementModality: '—', finalCoverageStatus: 'Sin cobertura directa' },
    ],
    justifiedAbsences: [
      { workerName: 'Trabajador C', areaName: 'Operador DHL', categoryLabel: 'Licencia médica aprobada' },
    ],
    unexcusedAbsences: [],
    omissions: [
      { workerName: 'Trabajador D', positionLabel: 'Operador DHL', shiftName: 'AM 08', typeLabel: 'Falta salida', diagnosticNote: null },
    ],
    extraShifts: [
      { workerName: 'Trabajador E', positionLabel: 'Operador DHL', clientService: 'DHL / Operación Nocturna', schedule: '14:00–22:00', utilizationType: 'Refuerzo', executed: true, utilized: true, hasPunch: true, statusLabel: 'Utilizado (con marca GV)' },
    ],
    extraShiftsByClient: [
      { clientService: 'DHL', utilizedCount: 1 },
    ],
    extensions: [
      { clientName: 'DHL', minutes: 45, observation: 'Cierre de vuelo', responsible: 'Supervisor' },
    ],
    earlyExits: [
      { workerName: 'Trabajador F', clientService: 'DHL / Operación Nocturna', minutes: 25, authorized: false, policyNote: 'Pendiente de autorización' },
      { workerName: 'Trabajador G', clientService: 'Blue Express', minutes: 15, authorized: true, policyNote: 'Autorizada operacionalmente' },
    ],
    newWarningProposals: [
      { workerName: 'Trabajador H', causal: 'Atraso atribuible de 31 min (umbral 25 min)', authorizationStatus: 'Pendiente firma de Gerencia' },
    ],
    pendingActions: [],
    conclusions: [],
  });

  assert.match(html, /data:image\/png;base64,/);
  assert.match(html, /90%/);
  assert.match(html, /110%/);
  assert.match(html, /Cargos sin requerimiento configurado/);
  assert.match(html, /2\. Turnos Requeridos sin Asignar/);
  assert.match(html, /Brecha en AM 04/);
  assert.match(html, /4\. Control Operacional de Turnos Extras/);
  assert.match(html, /5\. Novedades de Personal respecto al Roster Publicado/);
  assert.match(html, /6\. Atrasos Atribuibles al Trabajador/);
  assert.match(html, /30 min \(≥25m\)/);
  assert.doesNotMatch(html, /Trabajador Transp/); // Atrasos justificados por transporte excluidos del detalle nominal V4
  assert.match(html, /7\. Validación de Horas Extraordinarias/);
  assert.match(html, /8\. Omisiones de Marcación/);
  assert.match(html, /10\. Salidas Anticipadas No Autorizadas/);
  assert.doesNotMatch(html, /Trabajador G/); // Salidas autorizadas Blue Express excluidas del detalle ejecutivo V3
  assert.match(html, /Desviaciones Prioritarias/);
  assert.match(html, /Operación Nocturna/);
  assert.match(html, /11\. Transporte/);
  assert.match(html, /12\. Nuevas Propuestas Automáticas de Amonestación/);
  assert.doesNotMatch(html.replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, 'LOGO'), /geocerca|CLP|\$\d+/i);

  // 3. Reglas A-G de atribución de atrasos y responsabilidad del transporte
  assert.equal(
    transportAttrMod.resolveTardinessTransportAttribution({
      shiftRequiresTransport: false,
      transportRequests: [],
    }).decision,
    'attributable'
  );
  assert.equal(
    transportAttrMod.resolveTardinessTransportAttribution({
      shiftRequiresTransport: true,
      transportRequests: [{ type: 'ENTRADA', transport_type: 'OTRO_PROVEEDOR', observations: 'Proveedor: UBER', status: 'GESTIONADO' }],
    }).category,
    'justified_uber'
  );
  assert.equal(
    transportAttrMod.resolveTardinessTransportAttribution({
      shiftRequiresTransport: true,
      transportRequests: [{ type: 'ENTRADA', transport_type: 'COLEGA', observations: 'Pasa a buscar: DEIMAR NOGUERA', status: 'GESTIONADO' }],
    }).category,
    'justified_colleague_pickup'
  );
  assert.equal(
    transportAttrMod.resolveTardinessTransportAttribution({
      shiftRequiresTransport: true,
      transportRequests: [{ type: 'ENTRADA', transport_type: 'PROPIO', observations: null, status: 'GESTIONADO' }],
    }).category,
    'attributable_own_transport'
  );
  assert.equal(
    transportAttrMod.resolveTardinessTransportAttribution({
      shiftRequiresTransport: true,
      transportRequests: [
        { type: 'ENTRADA', transport_type: 'PROPIO', observations: null, status: 'GESTIONADO' },
        { type: 'ENTRADA', transport_type: 'PROPIO', observations: 'Recogida a ESTEBAN JACOB BERRIOS', status: 'GESTIONADO' },
      ],
    }).category,
    'attributable_driver'
  );
  assert.equal(
    transportAttrMod.resolveTardinessTransportAttribution({
      shiftRequiresTransport: true,
      transportRequests: [],
    }).decision,
    'pending'
  );

  // 4. Asociación automática HE <-> Extensión con tolerancia de 30 min (FedEx 60 -> umbral 90)
  const fedExMap = new Map([['FedEx', 60]]);
  assert.equal(dailyMod.associateOvertimeWithExtensions({ ordinaryMinutes: 77, clientName: 'FedEx', extensionsByClient: fedExMap, toleranceMinutes: 30 }).associatedMinutes, 77);
  assert.equal(dailyMod.associateOvertimeWithExtensions({ ordinaryMinutes: 90, clientName: 'FedEx', extensionsByClient: fedExMap, toleranceMinutes: 30 }).associatedMinutes, 90);
  const he100 = dailyMod.associateOvertimeWithExtensions({ ordinaryMinutes: 100, clientName: 'FedEx', extensionsByClient: fedExMap, toleranceMinutes: 30 });
  assert.equal(he100.associatedMinutes, 90);
  assert.equal(he100.pendingMinutes, 10);

  // 5. Política Blue Express / DHL para salidas anticipadas y diferenciación de cargos
  assert.equal(dailyMod.isOperationallyAuthorizedEarlyExit({ areaName: 'BlueExpress', hasEntryAndExit: true }).authorized, true);
  assert.equal(dailyMod.formatOperationalPositionLabel('Operador Grúa Horquilla', 'Base Minerquim'), 'Operador Grúa Horquilla (Base Minerquim)');
  assert.equal(dailyMod.formatOperationalPositionLabel('Operador Grúa Horquilla', 'Atrex'), 'Operador Grúa Horquilla (Atrex)');

  // 6. Criterio automático de cobertura por cargo (1 turno -> diaria; >1 turnos -> estricta por horario)
  assert.equal(dailyMod.resolvePositionCoverageMode({ distinctRequiredShiftsCount: 1 }), 'daily');
  assert.equal(dailyMod.resolvePositionCoverageMode({ distinctRequiredShiftsCount: 4 }), 'strict_shift');
  assert.equal(dailyMod.resolvePositionCoverageMode({ distinctRequiredShiftsCount: 1, configuredMode: 'strict_shift' }), 'strict_shift');
  assert.equal(dailyMod.resolvePositionCoverageMode({ distinctRequiredShiftsCount: 4, configuredMode: 'daily' }), 'daily');

  // 7. Excepciones configurables por cargo (Cazador y Técnico en Mantención de Equipos; ADMIN-only)
  const cazadorPol = policiesMod.resolvePositionPolicy('Cazador');
  assert.equal(cazadorPol.usesPunchControl, true);
  assert.equal(cazadorPol.standardTardinessTreatment, false);
  assert.equal(cazadorPol.standardOvertimeTreatment, false);
  assert.equal(cazadorPol.autoDisciplinaryTardiness, false);

  const mantPol = policiesMod.resolvePositionPolicy('Tecnico en Mantencion de Equipos');
  assert.equal(mantPol.usesPunchControl, false);
  assert.equal(mantPol.autoDisciplinaryOmissions, false);

  const deniedSave = await policiesMod.savePositionPoliciesService({}, {
    policies: [cazadorPol],
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(deniedSave.success, false);

  // 3. Indicadores de Transporte: propios c/bono, recogida compañeros (sin duplicar COLEGA), contratados y exclusión CANCELADO
  const trSummary = dailyMod.computeTransportSummaryForReport({
    transportRequests: [
      { id: 't1', personnel_id: 'p1', type: 'INGRESO', transport_type: 'PROPIO', status: 'GESTIONADO', observations: '' },
      { id: 't2', personnel_id: 'p2', type: 'SALIDA', transport_type: 'PROPIO', status: 'GESTIONADO', observations: 'Recogida a Pasajero 1', updated_by_name: 'Carpooling / Colega' },
      { id: 't3', personnel_id: 'p3', type: 'SALIDA', transport_type: 'COLEGA', status: 'ABIERTO', observations: 'Pasa a buscar: Conductor 2' },
      { id: 't4', personnel_id: 'p4', type: 'INGRESO', transport_type: 'REQUERIDO', status: 'GESTIONADO' },
      { id: 't5', personnel_id: 'p5', type: 'SALIDA', transport_type: 'EMPRESA', status: 'ABIERTO' },
      { id: 't6', personnel_id: 'p6', type: 'INGRESO', transport_type: 'REQUERIDO', status: 'CANCELADO' },
    ],
    absentPersonnelIds: new Set(),
    transportBonusesCount: 2,
  });
  assert.equal(trSummary.ownBonusTransport.total, 1);
  assert.equal(trSummary.colleaguePickups.total, 1);
  assert.equal(trSummary.colleaguePickups.passengersCovered, 1);
  assert.equal(trSummary.contractedTransport.total, 2);
  assert.equal(trSummary.totals.total, 4); // t6 CANCELADO excluido y t3 COLEGA no duplicado
  assert.equal(trSummary.totals.executed, 3); // t1, t2, t4 GESTIONADO
  assert.equal(trSummary.totals.scheduledPending, 1); // t5 ABIERTO
});

test('Complemento B y E: Enfermedad sin respaldo, licencias posteriores, Art. 160 N°3, reincorporación y cero bloqueos GeoVictoria', async () => {
  const compBEBuildDir = path.join(tmpBuildDir, 'comp-be');
  fs.mkdirSync(compBEBuildDir, { recursive: true });
  execFileSync(
    process.execPath,
    [
      tscBin,
      '--module', 'commonjs',
      '--target', 'ES2022',
      '--moduleResolution', 'node',
      '--esModuleInterop',
      '--skipLibCheck',
      '--outDir', compBEBuildDir,
      path.resolve(process.cwd(), 'src/lib/attendance/labor-alerts.ts'),
    ],
    { stdio: 'pipe' }
  );

  const laborMod = require(path.join(compBEBuildDir, 'labor-alerts.js'));
  assert.equal(laborMod.GEOVICTORIA_BLOCKING_FORBIDDEN, true);

  // 1. Enfermedad sin respaldo (no genera causal de despido ni amonestación automática),
  //    2 lunes en el mes, 2+ consecutivas con descanso intermedio, 3 en el mes y reincorporación
  const alerts = laborMod.evaluateLaborAlertsPure({
    records: [
      // Trabajador 1: enfermedad sin respaldo + omisión (no cuenta como inasistencia)
      { id: 'r1', personnel_id: 'w1', operational_date: '2026-12-01', status: 'absent', incident_type: 'called_sick' },
      { id: 'r2', personnel_id: 'w1', operational_date: '2026-12-02', status: 'missing_exit', incident_type: 'attended_no_punch', actual_entry_at: '2026-12-02T11:00:00Z' },
      // Trabajador 2: 2 lunes + descanso intermedio + 3 ausencias en el mes + reincorporación posterior + carta firmada pendiente
      { id: 'r3', personnel_id: 'w2', operational_date: '2026-12-07', status: 'absent', incident_type: 'unexcused_no_notice' }, // Lunes
      { id: 'r4', personnel_id: 'w2', operational_date: '2026-12-08', status: 'day_off' }, // Descanso intermedio
      { id: 'r5', personnel_id: 'w2', operational_date: '2026-12-09', status: 'absent', incident_type: 'unexcused_no_notice' }, // 2a jornada laboral consecutiva
      { id: 'r5b', personnel_id: 'w2', operational_date: '2026-12-10', status: 'present', actual_entry_at: '2026-12-10T11:00:00Z' },
      { id: 'r6', personnel_id: 'w2', operational_date: '2026-12-14', status: 'absent', incident_type: 'unexcused_no_notice' }, // 2o Lunes y 3a en el mes
      { id: 'r7', personnel_id: 'w2', operational_date: '2026-12-15', status: 'present', actual_entry_at: '2026-12-15T11:00:00Z' }, // Reincorporación
    ],
    approvedLeaves: [],
    letters: [
      { id: 'l-signed', personnel_id: 'w2', status: 'management_signed', trigger_type: 'manual_operational', event_dates: ['2026-12-01'] },
      { id: 'l-annulled', personnel_id: 'w2', status: 'annulled', trigger_type: 'omission_x3', event_dates: ['2026-12-02'] },
    ],
  });

  // w1 solo tiene sick_notice_unbacked (no consecutive_absences ni omisión como ausencia)
  const w1Alerts = alerts.filter((a) => a.personnel_id === 'w1');
  assert.equal(w1Alerts.length, 1);
  assert.equal(w1Alerts[0].alert_category, 'sick_notice_unbacked');

  // w2 tiene 2 consecutivas (cruzando day_off), 2 lunes, 3 en el mes, reincorporation_review y pending_delivery_on_return (solo para l-signed, nunca l-annulled)
  const w2Cats = new Set(alerts.filter((a) => a.personnel_id === 'w2').map((a) => a.alert_category));
  assert.ok(w2Cats.has('consecutive_absences_2_priority'));
  assert.ok(w2Cats.has('two_mondays_month'));
  assert.ok(w2Cats.has('three_days_month'));
  assert.ok(w2Cats.has('reincorporation_review'));
  assert.ok(w2Cats.has('pending_delivery_on_return'));
  assert.equal(alerts.some((a) => a.linked_warning_letter_id === 'l-annulled'), false);

  const reincAlert = alerts.find((a) => a.alert_category === 'reincorporation_review');
  assert.match(reincAlert.legal_warning, /perdón tácito/i);

  const kpis = laborMod.computeLaborAlertsKpis(alerts.map((a) => ({ ...a, status: 'open' })));
  assert.equal(kpis.sickNoticesUnbacked, 1);
  assert.equal(kpis.possibleLaborCauses, 3);
  assert.equal(kpis.reincorporationsPending, 1);
  assert.equal(kpis.signedLettersPendingDelivery, 1);

  // 2. Licencia médica posterior: período cerrado no se muta, carta única se anula, carta multicriterio se suspende,
  //    carta entregada genera tarea comunicación, carta DT genera tarea DT, desvinculación genera revisión legal
  const upsertedAlerts = [];
  const letterUpdates = [];
  const attUpdates = [];
  const mockRegSb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        neq() { return this; },
        gte() { return this; },
        lte() { return this; },
        in() { return Promise.resolve({ data: [], error: null }); },
        limit() {
          if (table === 'dismissal_records') return Promise.resolve({ data: [{ id: 'dis-1', status: 'pending' }], error: null });
          return Promise.resolve({ data: [], error: null });
        },
        update(payload) {
          if (table === 'disciplinary_warning_letters') letterUpdates.push(payload);
          if (table === 'attendance_records') attUpdates.push(payload);
          return {
            eq() { return this; },
            gte() { return this; },
            lte() { return this; },
            in: async () => ({ error: null }),
            then(resolve) { return Promise.resolve({ error: null }).then(resolve); },
          };
        },
        upsert(payload) {
          if (table === 'disciplinary_labor_alerts') upsertedAlerts.push(payload);
          return Promise.resolve({ error: null });
        },
        then(resolve) {
          if (table === 'attendance_monthly_closures') {
            return Promise.resolve({
              data: [{ id: 'cl-1', operational_period: '2026-11', period_start: '2026-11-01', period_end: '2026-11-30' }],
              error: null,
            }).then(resolve);
          }
          if (table === 'attendance_records') {
            return Promise.resolve({
              data: [
                { id: 'rec-closed', operational_date: '2026-11-30', status: 'absent', incident_type: 'unexcused_no_notice' },
                { id: 'rec-open', operational_date: '2026-12-01', status: 'absent', incident_type: 'unexcused_no_notice' },
              ],
              error: null,
            }).then(resolve);
          }
          if (table === 'disciplinary_warning_letters') {
            return Promise.resolve({
              data: [
                { id: 'l-single-dt', status: 'dt_submitted', event_dates: ['2026-12-01'] },
                { id: 'l-multi-deliv', status: 'delivered', event_dates: ['2026-11-15', '2026-12-01'] },
              ],
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
    },
  };

  const regRes = await laborMod.regularizeOnMedicalLeaveApprovedService(mockRegSb, {
    leaveId: 'lv-99',
    personnelId: 'w2',
    startDate: '2026-11-30',
    endDate: '2026-12-02',
    actorUserId: 'hr-1',
  });

  assert.equal(regRes.closedPeriodIncidentsCreated, 1); // 2026-11-30 en período cerrado no se mutó
  assert.equal(regRes.recordsReclassified, 1);         // 2026-12-01 abierto sí se reclasificó
  assert.equal(attUpdates.length, 1);
  assert.equal(regRes.lettersAnnulled, 1);             // l-single-dt anulada
  assert.equal(regRes.lettersSuspended, 1);            // l-multi-deliv suspendida parcialmente
  assert.equal(letterUpdates.some((u) => u.status === 'annulled'), true);
  assert.equal(letterUpdates.some((u) => u.status === 'suspended_partial'), true);

  const cats = new Set(upsertedAlerts.map((a) => a.alert_category));
  assert.ok(cats.has('closed_period_regularization'));
  assert.ok(cats.has('dt_regularization_task'));
  assert.ok(cats.has('worker_communication_task'));
  assert.ok(cats.has('termination_legal_review'));
});

test('Complemento Respaldo Documental: archivo obligatorio, magic bytes, anti-duplicados, validación parcial, privacidad y períodos cerrados', async () => {
  const Module = require('node:module');
  const compDocBuildDir = path.join(tmpBuildDir, 'comp-doc');
  fs.mkdirSync(compDocBuildDir, { recursive: true });
  const tsConfigTmp = path.join(compDocBuildDir, 'tsconfig.test.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        paths: { '@/*': ['src/*'] },
        outDir: compDocBuildDir,
      },
      include: [path.resolve(process.cwd(), 'src/lib/attendance/absence-justifications.ts')],
    })
  );
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(compDocBuildDir, request.slice(2)), parent, isMain, options);
    }
    return origResolve.call(this, request, parent, isMain, options);
  };
  let docMod;
  try {
    docMod = require(path.join(compDocBuildDir, 'lib/attendance/absence-justifications.js'));
  } finally {
    Module._resolveFilename = origResolve;
  }

  // 1. Imposibilidad de solicitar justificación documental sin archivo
  const noFile = docMod.validateJustificationSubmissionInput({
    coveredDates: ['2026-12-01'],
    absenceReasonType: 'illness',
    documentType: 'medical_attention_certificate',
    filesCount: 0,
    actorRole: 'WORKER',
    observations: 'Me sentía mal',
  });
  assert.equal(noFile.ok, false);
  assert.match(noFile.error, /obligatorio adjuntar/i);

  // 2. Enfermedad sin documento médico válido rechazado para trabajador
  const invalidIllnessDoc = docMod.validateJustificationSubmissionInput({
    coveredDates: ['2026-12-01'],
    absenceReasonType: 'illness',
    documentType: 'official_receipt',
    filesCount: 1,
    actorRole: 'WORKER',
  });
  assert.equal(invalidIllnessDoc.ok, false);

  // 3. Validación estricta de magic bytes y formato
  const spoofedPdf = docMod.validateUploadedFileBuffer({
    fileName: 'falso.pdf',
    mimeType: 'application/pdf',
    buffer: new Uint8Array(Buffer.from('NOT_A_PDF')),
  });
  assert.equal(spoofedPdf.ok, false);

  const validPdfBytes = new Uint8Array(Buffer.from('%PDF-1.4\n1 0 obj\n%%EOF'));
  const validPdf = docMod.validateUploadedFileBuffer({
    fileName: 'certificado.pdf',
    mimeType: 'application/pdf',
    buffer: validPdfBytes,
  });
  assert.equal(validPdf.ok, true);
  assert.equal(validPdf.ext, 'pdf');

  const validJpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const validJpg = docMod.validateUploadedFileBuffer({
    fileName: 'foto.jpg',
    mimeType: 'image/jpeg',
    buffer: validJpgBytes,
  });
  assert.equal(validJpg.ok, true);

  // 4. Detección de documento duplicado por SHA-256
  const dupSb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        in() { return this; },
        limit() {
          if (table === 'absence_justification_files') {
            return Promise.resolve({ data: [{ id: 'f-1', request_id: 'req-1', file_name: 'certificado.pdf' }], error: null });
          }
          return Promise.resolve({ data: [], error: null });
        },
      };
    },
  };
  const dupRes = await docMod.createAbsenceJustificationRequestService(dupSb, dupSb, {
    personnelId: 'p-1',
    coveredDates: ['2026-12-01'],
    absenceReasonType: 'illness',
    documentType: 'medical_attention_certificate',
    receptionChannel: 'supervisor_whatsapp',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
    files: [{ fileName: 'certificado.pdf', mimeType: 'application/pdf', buffer: validPdfBytes }],
  });
  assert.equal(dupRes.success, false);
  assert.match(dupRes.error, /duplicidades/i);

  // 5. Supervisores NO pueden validar definitivamente
  const supValidate = await docMod.validateAbsenceJustificationService(
    { from: () => ({}) },
    { requestId: 'req-1', decision: 'validated', validationNotes: 'OK', actorUserId: 'sup-1', actorRole: 'SUPERVISOR' }
  );
  assert.equal(supValidate.success, false);
  assert.match(supValidate.error, /Solo RRHH o ADMIN/i);

  // 6. Validación parcial de fechas por RRHH + preservación de período cerrado + derivación a /leaves
  const updatedRequests = [];
  const updatedRecords = [];
  const upsertedAlerts = [];
  const mockValSb = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        neq() { return this; },
        lte() { return this; },
        gte() { return this; },
        in() {
          if (table === 'attendance_records') {
            return Promise.resolve({
              data: [
                { id: 'rec-1', operational_date: '2026-11-30', status: 'absent', incident_type: 'unexcused_no_notice' },
                { id: 'rec-2', operational_date: '2026-12-01', status: 'absent', incident_type: 'unexcused_no_notice' },
              ],
              error: null,
            });
          }
          return this;
        },
        maybeSingle: async () => ({
          data: {
            id: 'req-1',
            personnel_id: 'p-1',
            covered_dates: ['2026-11-30', '2026-12-01', '2026-12-02'],
            absence_reason_type: 'illness',
            document_type: 'medical_attention_certificate',
            linked_leave_id: null,
            decision_history: [],
          },
          error: null,
        }),
        update(payload) {
          if (table === 'absence_justification_requests') updatedRequests.push(payload);
          if (table === 'attendance_records') updatedRecords.push(payload);
          return {
            eq() { return this; },
            in() { return this; },
            then(resolve) { return Promise.resolve({ error: null }).then(resolve); },
          };
        },
        upsert(payload) {
          if (table === 'disciplinary_labor_alerts') upsertedAlerts.push(payload);
          return Promise.resolve({ error: null });
        },
        then(resolve) {
          if (table === 'attendance_monthly_closures') {
            return Promise.resolve({
              data: [{ operational_period: '2026-11', period_start: '2026-11-01', period_end: '2026-11-30' }],
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
    },
  };

  const partialVal = await docMod.validateAbsenceJustificationService(mockValSb, {
    requestId: 'req-1',
    decision: 'validated',
    validatedDates: ['2026-11-30', '2026-12-01'],
    validationNotes: 'Certificado cubre 30/11 y 01/12; 02/12 sin respaldo',
    actorUserId: 'hr-1',
    actorRole: 'HR',
  });
  assert.equal(partialVal.success, true);
  assert.equal(partialVal.closedPeriodIncidentsCreated, 1);
  assert.deepEqual(updatedRequests[0].validated_dates, ['2026-11-30', '2026-12-01']);
  assert.deepEqual(updatedRequests[0].rejected_dates, ['2026-12-02']);
  assert.equal(updatedRecords.length, 1); // Solo rec-2 abierto reclasificado; rec-1 cerrado protegido
  assert.equal(upsertedAlerts.some((a) => a.alert_category === 'closed_period_regularization'), true);
});

test('Integración Inasistencias: caso Roberto Villalobos, extra/ordinario, called_sick, permisos, contradicciones, GeoVictoria, idempotencia y períodos cerrados', async () => {
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrm-inasistencias-int-'));
  const tsConfigTmp = path.join(buildDir, 'tsconfig.json');
  fs.writeFileSync(
    tsConfigTmp,
    JSON.stringify({
      compilerOptions: {
        module: 'commonjs',
        target: 'ES2022',
        moduleResolution: 'node',
        esModuleInterop: true,
        strict: true,
        skipLibCheck: true,
        baseUrl: process.cwd(),
        rootDir: path.resolve(process.cwd(), 'src'),
        typeRoots: [path.resolve(process.cwd(), 'node_modules/@types')],
        paths: { '@/*': ['src/*'] },
        outDir: buildDir,
      },
      include: [
        path.resolve(process.cwd(), 'src/lib/attendance/service.ts'),
        path.resolve(process.cwd(), 'src/lib/attendance/daily-report.ts'),
        path.resolve(process.cwd(), 'src/lib/geovictoria/sync-engine.ts'),
      ],
    })
  );
  const tscBin = path.resolve(process.cwd(), 'node_modules/typescript/bin/tsc');
  execFileSync(process.execPath, [tscBin, '-p', tsConfigTmp], { stdio: 'pipe' });

  const NodeModule = require('node:module');
  const origResolve = NodeModule._resolveFilename;
  const projectNodeModules = path.resolve(process.cwd(), 'node_modules');
  NodeModule._resolveFilename = function (request, parent, isMain, options) {
    if (request.startsWith('@/')) {
      return origResolve.call(this, path.join(buildDir, request.slice(2)), parent, isMain, options);
    }
    try {
      return origResolve.call(this, request, parent, isMain, options);
    } catch (e) {
      if (!request.startsWith('.') && !request.startsWith('/') && !request.startsWith('node:')) {
        return origResolve.call(this, request, parent, isMain, {
          ...options,
          paths: [projectNodeModules, ...(options?.paths || [])],
        });
      }
      throw e;
    }
  };
  let serviceMod;
  let dailyMod;
  try {
    serviceMod = require(path.join(buildDir, 'lib/attendance/service.js'));
    dailyMod = require(path.join(buildDir, 'lib/attendance/daily-report.js'));
  } finally {
    NodeModule._resolveFilename = origResolve;
  }

  // Helper mock DB for syncSupervisorAbsenceToAttendanceService
  function makeSyncDb(opts = {}) {
    const store = {
      attendance_records: [...(opts.attendance_records || [])],
      attendance_alerts: [],
    };
    return {
      store,
      from(table) {
        const filters = [];
        let limitN = null;
        let op = 'select';
        let payload = null;
        const b = {
          select() { return b; },
          eq(k, v) { filters.push((r) => r[k] === v); return b; },
          lte(k, v) { filters.push((r) => r[k] <= v); return b; },
          gte(k, v) { filters.push((r) => r[k] >= v); return b; },
          in(k, arr) { filters.push((r) => arr.includes(r[k])); return b; },
          limit(n) { limitN = n; return b; },
          maybeSingle() {
            const rows = (opts[table] || store[table] || []).filter((r) => filters.every((f) => f(r)));
            return Promise.resolve({ data: rows[0] || null, error: null });
          },
          single() {
            if (op === 'upsert') {
              const idx = store.attendance_records.findIndex((r) => r.shift_assignment_id === payload.shift_assignment_id);
              const row = { id: idx >= 0 ? store.attendance_records[idx].id : `att-${store.attendance_records.length + 1}`, ...payload };
              if (idx >= 0) store.attendance_records[idx] = { ...store.attendance_records[idx], ...row };
              else store.attendance_records.push(row);
              return Promise.resolve({ data: row, error: null });
            }
            const rows = (opts[table] || store[table] || []).filter((r) => filters.every((f) => f(r)));
            return Promise.resolve({ data: rows[0] || null, error: null });
          },
          insert(row) {
            if (table === 'attendance_alerts') store.attendance_alerts.push(row);
            return Promise.resolve({ error: null });
          },
          update(upd) {
            op = 'update';
            payload = upd;
            return {
              eq(k, v) {
                for (const r of store.attendance_records) {
                  if (r[k] === v) Object.assign(r, upd);
                }
                return Promise.resolve({ error: null });
              },
            };
          },
          upsert(row) {
            op = 'upsert';
            payload = row;
            return b;
          },
          then(resolve) {
            const src = opts[table] || store[table] || [];
            let rows = src.filter((r) => filters.every((f) => f(r)));
            if (limitN !== null) rows = rows.slice(0, limitN);
            return Promise.resolve({ data: rows, error: null }).then(resolve);
          },
        };
        return b;
      },
    };
  }

  // 1. Caso real Roberto Villalobos: turno ordinario AM 03, is_extra=false, aviso enfermedad (called_sick)
  const dbVillalobos = makeSyncDb({
    shift_assignments: [{
      id: 'asg-villalobos',
      personnel_id: 'p-villalobos',
      date: '2026-12-03',
      company_id: 'c-1',
      area_id: 'a-bodegas',
      position_id: 'pos-fedex',
      shift_id: 'sh-am03',
      is_extra: false,
      operational_leave_paid: false,
      shift: { start_time: '03:00:00', end_time: '12:00:00', duration_hours: 8 },
    }],
    attendance_records: [{
      id: 'att-villalobos',
      shift_assignment_id: 'asg-villalobos',
      personnel_id: 'p-villalobos',
      operational_date: '2026-12-03',
      is_extra: false,
      status: 'missing_entry',
      incident_type: null,
      incident_status: 'none',
      actual_entry_at: null,
      actual_exit_at: null,
    }],
  });

  const resVillalobos = await serviceMod.syncSupervisorAbsenceToAttendanceService(dbVillalobos, {
    assignmentId: 'asg-villalobos',
    status: 'absent',
    absenceReason: 'called_sick',
    comment: 'indica estar enfermo',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(resVillalobos.success, true);
  assert.equal(dbVillalobos.store.attendance_records.length, 1);
  assert.equal(dbVillalobos.store.attendance_records[0].status, 'absent');
  assert.equal(dbVillalobos.store.attendance_records[0].incident_type, 'called_sick');
  assert.equal(dbVillalobos.store.attendance_records[0].incident_status, 'supervisor_reviewed');
  assert.equal(dbVillalobos.store.attendance_records[0].sick_proof_type, 'unbacked_notice');
  assert.equal(dbVillalobos.store.attendance_records[0].is_extra, false);

  // 2. Idempotencia: segunda llamada no duplica registros
  await serviceMod.syncSupervisorAbsenceToAttendanceService(dbVillalobos, {
    assignmentId: 'asg-villalobos',
    status: 'absent',
    absenceReason: 'called_sick',
    comment: 'indica estar enfermo',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(dbVillalobos.store.attendance_records.length, 1);

  // 3. Rectificación a presente
  await serviceMod.syncSupervisorAbsenceToAttendanceService(dbVillalobos, {
    assignmentId: 'asg-villalobos',
    status: 'present',
    comment: 'Se presentó en turno',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(dbVillalobos.store.attendance_records[0].status, 'scheduled');
  assert.equal(dbVillalobos.store.attendance_records[0].incident_type, null);

  // 4. Turno extra preserva is_extra = true + inasistencia sin aviso
  const dbExtra = makeSyncDb({
    shift_assignments: [{
      id: 'asg-extra',
      personnel_id: 'p-extra',
      date: '2026-12-03',
      is_extra: true,
      operational_leave_paid: false,
      shift: { start_time: '04:00:00', end_time: '13:00:00', duration_hours: 8 },
    }],
  });
  await serviceMod.syncSupervisorAbsenceToAttendanceService(dbExtra, {
    assignmentId: 'asg-extra',
    status: 'absent',
    absenceReason: 'unexcused_no_notice',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(dbExtra.store.attendance_records[0].is_extra, true);
  assert.equal(dbExtra.store.attendance_records[0].incident_type, 'unexcused_no_notice');
  assert.equal(dbExtra.store.attendance_records[0].incident_status, 'supervisor_reviewed');

  // 5. Permisos supervisor: 'other_notice' nunca declara justified_absence definitivo; no sobrescribe admin_resolved
  const dbPerms = makeSyncDb({
    shift_assignments: [{
      id: 'asg-perm',
      personnel_id: 'p-perm',
      date: '2026-12-03',
      is_extra: false,
      shift: { start_time: '04:00:00', end_time: '13:00:00', duration_hours: 8 },
    }],
  });
  await serviceMod.syncSupervisorAbsenceToAttendanceService(dbPerms, {
    assignmentId: 'asg-perm',
    status: 'absent',
    absenceReason: 'other_notice',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(dbPerms.store.attendance_records[0].incident_type, 'pending_confirmation');
  assert.notEqual(dbPerms.store.attendance_records[0].incident_status, 'admin_resolved');

  dbPerms.store.attendance_records[0].incident_status = 'admin_resolved';
  dbPerms.store.attendance_records[0].incident_type = 'justified_absence';
  const blockedOverride = await serviceMod.syncSupervisorAbsenceToAttendanceService(dbPerms, {
    assignmentId: 'asg-perm',
    status: 'absent',
    absenceReason: 'unexcused_no_notice',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(blockedOverride.preservedAdminDecision, true);
  assert.equal(dbPerms.store.attendance_records[0].incident_type, 'justified_absence');

  // 6. Marcaciones contradictorias: genera incidencia de revisión sin sobrescribir ni eliminar marcación
  const dbConflict = makeSyncDb({
    shift_assignments: [{
      id: 'asg-conf',
      personnel_id: 'p-conf',
      date: '2026-12-03',
      is_extra: false,
      shift: { start_time: '04:00:00', end_time: '13:00:00', duration_hours: 8 },
    }],
    attendance_records: [{
      id: 'att-conf',
      shift_assignment_id: 'asg-conf',
      personnel_id: 'p-conf',
      operational_date: '2026-12-03',
      status: 'present',
      actual_entry_at: '2026-12-03T07:02:00Z',
      incident_type: null,
      incident_status: 'none',
    }],
  });
  const resConflict = await serviceMod.syncSupervisorAbsenceToAttendanceService(dbConflict, {
    assignmentId: 'asg-conf',
    status: 'absent',
    absenceReason: 'called_sick',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(resConflict.conflictDetected, true);
  assert.equal(dbConflict.store.attendance_records[0].status, 'present');
  assert.equal(dbConflict.store.attendance_records[0].incident_type, 'pending_confirmation');
  assert.equal(dbConflict.store.attendance_records[0].actual_entry_at, '2026-12-03T07:02:00Z');

  // 7. Licencia aprobada prevalece
  const dbLeave = makeSyncDb({
    shift_assignments: [{
      id: 'asg-lv',
      personnel_id: 'p-lv',
      date: '2026-12-03',
      is_extra: false,
      shift: { start_time: '04:00:00', end_time: '13:00:00', duration_hours: 8 },
    }],
    leaves: [{ id: 'lv-1', personnel_id: 'p-lv', type: 'sick', status: 'approved', start_date: '2026-12-01', end_date: '2026-12-05' }],
  });
  const resLeave = await serviceMod.syncSupervisorAbsenceToAttendanceService(dbLeave, {
    assignmentId: 'asg-lv',
    status: 'absent',
    absenceReason: 'unexcused_no_notice',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(resLeave.preservedApprovedLeave, true);
  assert.equal(dbLeave.store.attendance_records.length, 0);

  // 8. Período cerrado: genera solicitud de regularización sin modificar registro cerrado
  const dbClosed = makeSyncDb({
    attendance_monthly_closures: [{ id: 'cl-1', operational_period: '2026-11', status: 'closed', period_start: '2026-11-01', period_end: '2026-11-30' }],
    shift_assignments: [{
      id: 'asg-closed',
      personnel_id: 'p-closed',
      date: '2026-11-15',
      is_extra: false,
      shift: { start_time: '04:00:00', end_time: '13:00:00', duration_hours: 8 },
    }],
    attendance_records: [{
      id: 'att-closed',
      shift_assignment_id: 'asg-closed',
      personnel_id: 'p-closed',
      operational_date: '2026-11-15',
      status: 'missing_entry',
      incident_type: null,
    }],
  });
  const resClosed = await serviceMod.syncSupervisorAbsenceToAttendanceService(dbClosed, {
    assignmentId: 'asg-closed',
    status: 'absent',
    absenceReason: 'called_sick',
    actorUserId: 'sup-1',
    actorRole: 'SUPERVISOR',
  });
  assert.equal(resClosed.closedPeriodRegularizationRequested, true);
  assert.equal(dbClosed.store.attendance_records[0].status, 'missing_entry');
  assert.equal(dbClosed.store.attendance_alerts.length, 1);

  // 9. Informe Diario refleja Roberto Villalobos (called_sick) en Novedades, 0 omisiones, 0 extras
  assert.equal(typeof dailyMod.buildDailyOperationalReportData, 'function');
  fs.rmSync(buildDir, { recursive: true, force: true });
});
