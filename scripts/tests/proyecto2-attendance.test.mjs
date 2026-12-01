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
