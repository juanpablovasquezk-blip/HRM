import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import postgres from 'postgres';
import { createClient } from '@supabase/supabase-js';
import { createJiti } from 'jiti';

function loadTestingEnv() {
  if (fs.existsSync('.env.testing.local')) {
    for (const line of fs.readFileSync('.env.testing.local', 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const eq = t.indexOf('=');
      if (eq > 0) {
        const k = t.slice(0, eq).trim();
        const v = t.slice(eq + 1).trim();
        if (!process.env[k]) process.env[k] = v;
      }
    }
  }
}

loadTestingEnv();

const TEST_DB_URL = process.env.TEST_DATABASE_URL || '';
const TEST_SB_URL = process.env.TEST_SUPABASE_URL || '';
const TEST_SB_ANON = process.env.TEST_SUPABASE_ANON_KEY || '';
const TEST_SB_SVC = process.env.TEST_SUPABASE_SERVICE_ROLE_KEY || '';

assert.ok(TEST_DB_URL.includes('pxtsmwxeyruabdottqnl'), 'TEST_DATABASE_URL must target pxtsmwxeyruabdottqnl');
assert.ok(TEST_SB_URL.includes('pxtsmwxeyruabdottqnl'), 'TEST_SUPABASE_URL must target pxtsmwxeyruabdottqnl');
assert.equal(TEST_DB_URL.includes('pvcjaxqcgiqlhjxkpbuk'), false, 'Never touch production');
assert.equal(TEST_SB_URL.includes('pvcjaxqcgiqlhjxkpbuk'), false, 'Never touch production');

const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  alias: { '@': path.resolve(process.cwd(), 'src') },
});
const attendanceSvc = await jiti.import('../../src/lib/attendance/service.ts');
const closureMod = await jiti.import('../../src/lib/attendance/closure.ts');
const disciplinaryMod = await jiti.import('../../src/lib/attendance/disciplinary.ts');
const disciplinaryWorkflow = await jiti.import('../../src/lib/attendance/disciplinary-module.ts');
const alertsMod = await jiti.import('../../src/lib/attendance/alerts.ts');
const dailyReportMod = await jiti.import('../../src/lib/attendance/daily-report.ts');
const policiesMod = await jiti.import('../../src/lib/attendance/position-policies.ts');
const laborAlertsMod = await jiti.import('../../src/lib/attendance/labor-alerts.ts');
const justifMod = await jiti.import('../../src/lib/attendance/absence-justifications.ts');

const IDS = {
  uAdmin: '20000000-0000-4000-8000-000000000001',
  uHr: '20000000-0000-4000-8000-000000000002',
  uSup: '20000000-0000-4000-8000-000000000003',
  uWorkerA: '20000000-0000-4000-8000-000000000006',
  pWorkerA: '30000000-0000-4000-8000-000000000001',
  pWorkerB: '30000000-0000-4000-8000-000000000002',
};

async function signInAs(email, password) {
  const client = createClient(TEST_SB_URL, TEST_SB_ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  assert.equal(error, null, `Login failed for ${email}: ${error?.message}`);
  assert.ok(data.session?.access_token, `No session token for ${email}`);
  return client;
}

const svc = createClient(TEST_SB_URL, TEST_SB_SVC, { auth: { persistSession: false, autoRefreshToken: false } });
const sql = postgres(TEST_DB_URL, { ssl: 'require', max: 3, connect_timeout: 15 });

test('H.2 Real Integration Suite on HRM Testing (pxtsmwxeyruabdottqnl)', async (t) => {
  const testDate = '2026-11-25';
  const testMonth = '2026-11';
  const cleanup = {
    recordIds: [],
    assignmentIds: [],
    reqIds: [],
    leaveIds: [],
    extensionIds: [],
    justifReqIds: [],
    justifFileIds: [],
    letterIds: [],
    personnelLetterIds: [],
    storagePaths: [],
    shiftIds: [],
    positionIds: [],
    areaIds: [],
    clientIds: [],
    serviceIds: [],
    closureIds: [],
  };

  t.after(async () => {
    try {
      if (cleanup.storagePaths.length > 0) {
        await svc.storage.from('documents').remove(cleanup.storagePaths);
      }
      if (cleanup.justifFileIds.length > 0) await sql`DELETE FROM public.absence_justification_files WHERE id = ANY(${cleanup.justifFileIds})`;
      if (cleanup.justifReqIds.length > 0) await sql`DELETE FROM public.absence_justification_requests WHERE id = ANY(${cleanup.justifReqIds})`;
      if (cleanup.letterIds.length > 0) await sql`DELETE FROM public.disciplinary_warning_letters WHERE id = ANY(${cleanup.letterIds})`;
      if (cleanup.personnelLetterIds.length > 0) await sql`DELETE FROM public.personnel_letters WHERE id = ANY(${cleanup.personnelLetterIds})`;
      if (cleanup.recordIds.length > 0) {
        await sql`DELETE FROM public.disciplinary_labor_alerts WHERE personnel_id = ANY(${[IDS.pWorkerA, IDS.pWorkerB]})`;
        await sql`DELETE FROM public.disciplinary_omissions_ledger WHERE attendance_record_id = ANY(${cleanup.recordIds})`;
        await sql`DELETE FROM public.attendance_alerts WHERE attendance_record_id = ANY(${cleanup.recordIds})`;
        await sql`DELETE FROM public.attendance_records WHERE id = ANY(${cleanup.recordIds})`;
      }
      if (cleanup.extensionIds.length > 0) await sql`DELETE FROM public.service_extensions WHERE id = ANY(${cleanup.extensionIds})`;
      if (cleanup.leaveIds.length > 0) await sql`DELETE FROM public.leaves WHERE id = ANY(${cleanup.leaveIds})`;
      if (cleanup.assignmentIds.length > 0) await sql`DELETE FROM public.shift_assignments WHERE id = ANY(${cleanup.assignmentIds})`;
      if (cleanup.reqIds.length > 0) await sql`DELETE FROM public.shift_requirements WHERE id = ANY(${cleanup.reqIds})`;
      await sql`DELETE FROM public.attendance_closure_events WHERE closure_id IN (SELECT id FROM public.attendance_monthly_closures WHERE operational_period = ${testMonth})`;
      await sql`DELETE FROM public.attendance_closure_worker_reviews WHERE period_key = ${testMonth}`;
      await sql`DELETE FROM public.attendance_monthly_closures WHERE operational_period = ${testMonth}`;
      if (cleanup.serviceIds.length > 0) await sql`DELETE FROM public.attendance_services WHERE id = ANY(${cleanup.serviceIds})`;
      if (cleanup.clientIds.length > 0) await sql`DELETE FROM public.attendance_clients WHERE id = ANY(${cleanup.clientIds})`;
      if (cleanup.positionIds.length > 0) await sql`DELETE FROM public.positions WHERE id = ANY(${cleanup.positionIds})`;
      if (cleanup.shiftIds.length > 0) await sql`DELETE FROM public.shifts WHERE id = ANY(${cleanup.shiftIds})`;
      if (cleanup.areaIds.length > 0) await sql`DELETE FROM public.areas WHERE id = ANY(${cleanup.areaIds})`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  // 1. Authenticated sessions for ADMIN, HR, SUPERVISOR, worker
  const adminClient = await signInAs('admin@synthetic.test', 'Synth_uAdmin_2026!#99');
  const hrClient = await signInAs('hr@synthetic.test', 'Synth_uHr_2026!#99');
  const supClient = await signInAs('sup@synthetic.test', 'Synth_uSup_2026!#99');
  const workerAClient = await signInAs('workera@synthetic.test', 'Synth_uWorkerA_2026!#99');

  // Pre-clean any leftover H2 rows from prior interrupted runs on testDate / testMonth
  await sql`DELETE FROM public.attendance_closure_events WHERE closure_id IN (SELECT id FROM public.attendance_monthly_closures WHERE operational_period = ${testMonth})`;
  await sql`DELETE FROM public.attendance_closure_worker_reviews WHERE period_key = ${testMonth}`;
  await sql`DELETE FROM public.attendance_monthly_closures WHERE operational_period = ${testMonth}`;
  await sql`DELETE FROM public.disciplinary_labor_alerts WHERE personnel_id = ANY(${[IDS.pWorkerA, IDS.pWorkerB]})`;
  await sql`DELETE FROM public.disciplinary_warning_letters WHERE operational_period = ${testMonth} AND personnel_id = ANY(${[IDS.pWorkerA, IDS.pWorkerB]})`;
  await sql`DELETE FROM public.personnel_letters WHERE personnel_id = ANY(${[IDS.pWorkerA, IDS.pWorkerB]}) AND reason LIKE '%H2%'`;
  await sql`DELETE FROM public.leaves WHERE personnel_id = ANY(${[IDS.pWorkerA, IDS.pWorkerB]}) AND start_date = ${testDate}`;
  await sql`DELETE FROM public.service_extensions WHERE extension_date = ${testDate} AND client_name = 'H2 Cliente Test'`;
  await sql`DELETE FROM public.attendance_records WHERE operational_date = ${testDate}`;
  await sql`DELETE FROM public.shift_assignments WHERE date = ${testDate}`;
  await sql`DELETE FROM public.shift_requirements WHERE date = ${testDate}`;

  // Seed isolated master rows for testDate
  let [comp] = await sql`SELECT id FROM public.companies LIMIT 1`;
  if (!comp) {
    [comp] = await sql`INSERT INTO public.companies (name, rut) VALUES ('Empresa H2 Test', '76000000-1') RETURNING id`;
  }
  const [area] = await sql`INSERT INTO public.areas (name, company_id) VALUES ('H2 Test Area', ${comp.id}) RETURNING id, name`;
  cleanup.areaIds.push(area.id);
  const getOrCreatePosition = async (name) => {
    const [existing] = await sql`SELECT id, name FROM public.positions WHERE name = ${name} LIMIT 1`;
    if (existing) return existing;
    const [created] = await sql`INSERT INTO public.positions (name) VALUES (${name}) RETURNING id, name`;
    cleanup.positionIds.push(created.id);
    return created;
  };
  const posOp = await getOrCreatePosition('Operador H2 Test');
  const posCaz = await getOrCreatePosition('Cazador');
  const posMant = await getOrCreatePosition('Tecnico en Mantencion de Equipos');
  const [shiftAM] = await sql`INSERT INTO public.shifts (name, start_time, end_time) VALUES ('AM 08 H2', '08:00:00', '17:00:00') RETURNING id, name`;
  cleanup.shiftIds.push(shiftAM.id);
  const [cli] = await sql`
    INSERT INTO public.attendance_clients (name, is_active) VALUES ('H2 Cliente Test', true)
    ON CONFLICT (name) DO UPDATE SET is_active = true
    RETURNING id, name
  `;
  cleanup.clientIds.push(cli.id);
  const [srv] = await sql`
    INSERT INTO public.attendance_services (client_id, name, is_active) VALUES (${cli.id}, 'H2 Servicio Test', true)
    ON CONFLICT DO NOTHING
    RETURNING id, name
  `.then(async (rows) => rows.length ? rows : await sql`SELECT id, name FROM public.attendance_services WHERE client_id = ${cli.id} AND name = 'H2 Servicio Test' LIMIT 1`);
  cleanup.serviceIds.push(srv.id);

  // Requirement & Assignments
  const [req1] = await sql`
    INSERT INTO public.shift_requirements (date, area_id, position_id, shift_id, required_count, is_extra)
    VALUES (${testDate}, ${area.id}, ${posOp.id}, ${shiftAM.id}, 1, false) RETURNING id
  `;
  cleanup.reqIds.push(req1.id);

  const [asgA] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${IDS.pWorkerA}, ${testDate}, ${area.id}, ${posOp.id}, ${shiftAM.id}, true, false) RETURNING id
  `;
  const [asgB] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${IDS.pWorkerB}, ${testDate}, ${area.id}, ${posCaz.id}, ${shiftAM.id}, true, false) RETURNING id
  `;
  cleanup.assignmentIds.push(asgA.id, asgB.id);

  const [recA] = await sql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, operational_date, area_id, position_id, shift_id, client_id, service_id,
      scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at,
      status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, worked_minutes,
      approved_overtime_minutes, incident_status, is_extra
    ) VALUES (
      ${IDS.pWorkerA}, ${asgA.id}, ${testDate}, ${area.id}, ${posOp.id}, ${shiftAM.id}, ${cli.id}, ${srv.id},
      ${`${testDate}T11:00:00Z`}, ${`${testDate}T20:00:00Z`}, null, null,
      'missing_both', 0, 0, 0, 0, 0, 'none', false
    ) RETURNING id
  `;
  const [recB] = await sql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, operational_date, area_id, position_id, shift_id, client_id, service_id,
      scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at,
      status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, worked_minutes,
      approved_overtime_minutes, incident_status, is_extra
    ) VALUES (
      ${IDS.pWorkerB}, ${asgB.id}, ${testDate}, ${area.id}, ${posCaz.id}, ${shiftAM.id}, ${cli.id}, ${srv.id},
      ${`${testDate}T11:00:00Z`}, ${`${testDate}T20:00:00Z`}, ${`${testDate}T11:20:00Z`}, ${`${testDate}T21:00:00Z`},
      'late', 20, 20, 0, 520, 60, 'none', false
    ) RETURNING id
  `;
  cleanup.recordIds.push(recA.id, recB.id);

  // 2. RLS Cross-role access & Private Storage + Absence Justification (Defect #1 verification)
  const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
  const storagePath = `absence-justifications/${IDS.pWorkerA}/h2-test-${Date.now()}.pdf`;
  const upRes = await svc.storage.from('documents').upload(storagePath, pdfBytes, { contentType: 'application/pdf', upsert: true });
  assert.equal(upRes.error, null, `Storage upload failed: ${upRes.error?.message}`);
  cleanup.storagePaths.push(storagePath);

  // Verify bucket is private: unauthenticated public URL fails
  const pubUrl = svc.storage.from('documents').getPublicUrl(storagePath).data.publicUrl;
  const pubFetch = await fetch(pubUrl);
  assert.notEqual(pubFetch.status, 200, 'Private bucket must not allow anonymous public access');

  // Signed URL succeeds
  const signed = await svc.storage.from('documents').createSignedUrl(storagePath, 60);
  assert.equal(signed.error, null);
  const signedFetch = await fetch(signed.data.signedUrl);
  assert.equal(signedFetch.status, 200);

  // Create justification request via service + verify authenticated RLS SELECT per role
  const [jReq] = await sql`
    INSERT INTO public.absence_justification_requests (
      personnel_id, area_id, covered_dates, absence_reason_type, document_type, is_medical_document, reception_channel, observations
    ) VALUES (
      ${IDS.pWorkerA}, ${area.id}, ${[testDate]}, 'illness', 'medical_attention_certificate', true, 'worker_portal', 'Prueba RLS H2 trabajador'
    ) RETURNING id
  `;
  cleanup.justifReqIds.push(jReq.id);

  const fileSha = crypto.createHash('sha256').update(pdfBytes).update(String(Date.now())).digest('hex');
  const [jFile] = await sql`
    INSERT INTO public.absence_justification_files (
      request_id, personnel_id, storage_path, file_name, mime_type, file_size_bytes, file_sha256, is_medical_document
    ) VALUES (
      ${jReq.id}, ${IDS.pWorkerA}, ${storagePath}, 'respaldo-h2.pdf', 'application/pdf', ${pdfBytes.length}, ${fileSha}, true
    ) RETURNING id
  `;
  cleanup.justifFileIds.push(jFile.id);

  const [jReqB] = await sql`
    INSERT INTO public.absence_justification_requests (
      personnel_id, area_id, covered_dates, absence_reason_type, document_type, is_medical_document, reception_channel, observations
    ) VALUES (
      ${IDS.pWorkerB}, ${area.id}, ${[testDate]}, 'illness', 'medical_attention_certificate', true, 'worker_portal', 'Prueba RLS WorkerB'
    ) RETURNING id
  `;
  cleanup.justifReqIds.push(jReqB.id);

  // WorkerA CAN read own request & medical file via RLS (Defect #1: current_personnel_id())
  const { data: wAReqs, error: wAReqErr } = await workerAClient
    .from('absence_justification_requests')
    .select('id, personnel_id');
  assert.equal(wAReqErr, null, `WorkerA RLS select failed: ${wAReqErr?.message}`);
  assert.ok(wAReqs.some((r) => r.id === jReq.id), 'WorkerA must see own justification request');
  assert.equal(wAReqs.some((r) => r.id === jReqB.id), false, 'WorkerA must NOT see WorkerB request');

  const { data: wAFiles } = await workerAClient
    .from('absence_justification_files')
    .select('id, personnel_id');
  assert.ok(wAFiles.some((f) => f.id === jFile.id), 'WorkerA must see own medical file');

  // Supervisor CANNOT read medical file (is_medical_document = true), HR CAN
  const { data: supFiles } = await supClient
    .from('absence_justification_files')
    .select('id')
    .eq('id', jFile.id);
  assert.equal(supFiles?.length || 0, 0, 'SUPERVISOR must NOT see private medical file');

  const { data: hrFiles } = await hrClient
    .from('absence_justification_files')
    .select('id')
    .eq('id', jFile.id);
  assert.equal(hrFiles?.length || 0, 1, 'HR must see justification file');

  // WorkerA CANNOT write closures or service_extensions
  const { error: workerClosureErr } = await workerAClient
    .from('attendance_monthly_closures')
    .insert({ operational_period: testMonth, period_start: '2026-11-01', period_end: '2026-11-30', status: 'closed' });
  assert.ok(workerClosureErr, 'WorkerA must be blocked from writing attendance_monthly_closures');

  // Supervisor CANNOT write daily_report_recipients (ADMIN only)
  const { error: supRecipErr } = await supClient
    .from('daily_report_recipients')
    .insert({ email: 'unauth@test.cl', is_active: true });
  assert.ok(supRecipErr, 'SUPERVISOR must be blocked from writing daily_report_recipients');

  // 3. Position policies (ADMIN only) + Cazador / Tecnico Mantencion
  const nonAdminPol = await policiesMod.savePositionPoliciesService(svc, {
    policies: [],
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(nonAdminPol.success, false, 'Non-ADMIN must not save position policies');
  const existingPolicies = await policiesMod.loadPositionPoliciesService(svc);
  const adminPol = await policiesMod.savePositionPoliciesService(svc, {
    policies: existingPolicies,
    actorUserId: IDS.uAdmin,
    actorRole: 'ADMIN',
  });
  assert.equal(adminPol.success, true, `ADMIN savePositionPolicies failed: ${adminPol.error}`);

  // 4. Supervisor 48h window guard + Confirmación de asistencia sin marcaciones (attended_no_punch) preserving missing_both
  const expiredSupRes = await attendanceSvc.classifyAttendanceIncidentService(svc, {
    recordId: recA.id,
    incidentType: 'attended_no_punch',
    notes: 'Intento supervisor > 48h',
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(expiredSupRes.success, false, 'SUPERVISOR must be blocked after 48h window');
  assert.match(expiredSupRes.error || '', /48 horas/i);

  const confRes = await attendanceSvc.classifyAttendanceIncidentService(svc, {
    recordId: recA.id,
    incidentType: 'attended_no_punch',
    notes: 'Confirmado sin marcación H2',
    actorUserId: IDS.uHr,
    actorRole: 'HR',
  });
  assert.equal(confRes.success, true);
  const [recAAfterConf] = await sql`SELECT status, incident_type, actual_entry_at, actual_exit_at FROM public.attendance_records WHERE id = ${recA.id}`;
  assert.equal(recAAfterConf.status, 'missing_both');
  assert.equal(recAAfterConf.incident_type, 'attended_no_punch');
  assert.equal(recAAfterConf.actual_entry_at, null);
  assert.equal(recAAfterConf.actual_exit_at, null);

  // 5b. Atraso autorizado parcial (75m detectados -> 60m autorizados / 15m pendientes) y total, preservando marcaciones y sin envío GV
  await sql`UPDATE public.attendance_records SET tardiness_minutes = 75, raw_tardiness_minutes = 75, status = 'late' WHERE id = ${recB.id}`;
  const authPartial = await attendanceSvc.validateTardinessService(svc, {
    recordId: recB.id,
    decision: 'authorized',
    authorizedMinutes: 60,
    notes: 'Autorización parcial 60m por jefatura',
    actorUserId: IDS.uHr,
    actorRole: 'HR',
  });
  assert.equal(authPartial.success, true);
  assert.equal(authPartial.gvSync?.queued, false);
  const [recBAfterAuthPartial] = await sql`
    SELECT tardiness_minutes, raw_tardiness_minutes, authorized_tardiness_minutes, incident_type, actual_entry_at, tardiness_authorization_history
    FROM public.attendance_records WHERE id = ${recB.id}
  `;
  assert.equal(recBAfterAuthPartial.raw_tardiness_minutes, 75);
  assert.equal(recBAfterAuthPartial.authorized_tardiness_minutes, 60);
  assert.equal(recBAfterAuthPartial.tardiness_minutes, 15);
  assert.equal(recBAfterAuthPartial.incident_type, 'authorized_tardiness');
  assert.ok(recBAfterAuthPartial.actual_entry_at);
  assert.ok(Array.isArray(recBAfterAuthPartial.tardiness_authorization_history) && recBAfterAuthPartial.tardiness_authorization_history.length >= 1);

  // 5. Tardiness validation (transport justification preserves raw_tardiness_minutes)
  const tardRes = await attendanceSvc.validateTardinessService(svc, {
    recordId: recB.id,
    decision: 'transport',
    notes: 'Atraso transporte H2',
    actorUserId: IDS.uHr,
    actorRole: 'HR',
  });
  assert.equal(tardRes.success, true);
  const [recBAfterTard] = await sql`SELECT tardiness_minutes, raw_tardiness_minutes FROM public.attendance_records WHERE id = ${recB.id}`;
  assert.equal(recBAfterTard.tardiness_minutes, 0);
  assert.equal(recBAfterTard.raw_tardiness_minutes, 75);

  // 6. Partial, individual & bulk HE authorization
  const otPartial = await closureMod.validateOvertimeRecordService(svc, {
    recordId: recB.id,
    decision: 'validated',
    approvedMinutes: 45,
    notes: 'Autorización parcial H2 (45m de 60m)',
    actorUserId: IDS.uHr,
  });
  assert.equal(otPartial.success, true);
  const [recBAfterOt] = await sql`SELECT overtime_validation_status, approved_overtime_minutes FROM public.attendance_records WHERE id = ${recB.id}`;
  assert.equal(recBAfterOt.overtime_validation_status, 'validated');
  assert.equal(recBAfterOt.approved_overtime_minutes, 45);

  // 7. Service Extension
  const extRes = await attendanceSvc.registerServiceExtensionService(svc, {
    clientName: 'H2 Cliente Test',
    extensionDate: testDate,
    extensionMinutes: 60,
    notes: 'Extensión H2',
    actorUserId: IDS.uAdmin,
    actorRole: 'ADMIN',
  });
  assert.equal(extRes.success, true);
  const exts = await sql`SELECT id FROM public.service_extensions WHERE client_name = 'H2 Cliente Test' AND extension_date = ${testDate}`;
  for (const e of exts) cleanup.extensionIds.push(e.id);

  // 8. Subsequent Medical Leave + Labor Alert sync (Defect #2 verification)
  const [lv] = await sql`
    INSERT INTO public.leaves (personnel_id, type, status, start_date, end_date)
    VALUES (${IDS.pWorkerA}, 'sick', 'approved', ${testDate}, ${testDate}) RETURNING id
  `;
  cleanup.leaveIds.push(lv.id);
  const regLeave = await laborAlertsMod.regularizeOnMedicalLeaveApprovedService(svc, {
    leaveId: lv.id,
    personnelId: IDS.pWorkerA,
    startDate: testDate,
    endDate: testDate,
    actorUserId: IDS.uHr,
  });
  assert.equal(typeof regLeave.recordsReclassified, 'number');
  assert.ok(regLeave.recordsReclassified >= 1, 'Subsequent medical leave must regularize prior attendance record');

  // Prioridad absoluta licencia médica (H.3.5): bloquea clasificación/HE manual sobre fecha cubierta
  const blockedByLeave = await attendanceSvc.classifyAttendanceIncidentService(svc, {
    recordId: recA.id,
    incidentType: 'attended_no_punch',
    notes: 'Intento sobre licencia médica',
    actorUserId: IDS.uAdmin,
    actorRole: 'ADMIN',
  });
  assert.equal(blockedByLeave.success, false, 'Approved medical leave must block manual classification');
  assert.match(blockedByLeave.error || '', /licencia médica/i);

  // Caso Roberto Villalobos: trabajador con licencia médica aprobada queda excluido de la lista habitual de Control de Asistencia, pero disponible en approvedLeaveRecords
  const attAfterLeave = await attendanceSvc.getAttendanceControlData(svc, { startDate: testDate, endDate: testDate });
  assert.equal(
    attAfterLeave.records.some((r) => r.personnel_id === IDS.pWorkerA),
    false,
    'Worker with approved medical leave must NOT appear in habitual scheduled list'
  );
  assert.equal(
    attAfterLeave.approvedLeaveRecords.some((r) => r.personnel_id === IDS.pWorkerA),
    true,
    'Worker with approved medical leave must remain accessible in approvedLeaveRecords'
  );

  // 9. Disciplinary + personnel_letters integration
  const [wl] = await sql`
    INSERT INTO public.disciplinary_warning_letters (
      personnel_id, operational_period, trigger_type, event_dates, summary_reason, status
    ) VALUES (
      ${IDS.pWorkerB}, ${testMonth}, 'tardiness_threshold', ${[testDate]}, 'Prueba integración H2', 'draft_pdf'
    ) RETURNING id
  `;
  cleanup.letterIds.push(wl.id);
  const sigRes = await disciplinaryWorkflow.recordManagementSignatureService(svc, {
    letterId: wl.id,
    actorUserId: IDS.uAdmin,
    actorCanSign: true,
    signatureMode: 'electronic_signed',
    electronicSignatureRef: 'H2-GERENCIA-001',
    signedFilePath: storagePath,
  });
  assert.equal(sigRes.success, true, `Management signature failed: ${sigRes.error}`);
  assert.ok(sigRes.personnelLetterId, 'Formal signature must mirror into personnel_letters');
  cleanup.personnelLetterIds.push(sigRes.personnelLetterId);

  const unified = await disciplinaryWorkflow.getUnifiedDisciplinaryDashboard(svc, testMonth);
  const mirroredCount = unified.records.filter((i) => i.personnelLetterId === sigRes.personnelLetterId).length;
  assert.equal(mirroredCount, 1, 'Unified dashboard must merge disciplinary_warning_letters and personnel_letters without duplicates');

  // 10. Daily Executive Report reflects regularizations
  const rep = await dailyReportMod.buildDailyOperationalReportData(svc, testDate);
  console.log('H2_DAILY_REP_SUMMARY:', JSON.stringify(rep.executiveSummary));
  assert.ok(rep.executiveSummary.justifiedAbsences >= 1);
  assert.ok(rep.executiveSummary.presentIncludingLate >= 1);

  // 11. Attendance Closure Concurrency + Immutability
  const [c1, c2] = await Promise.all([
    closureMod.closeAttendancePeriodService(svc, { mode: 'calendar_month', monthKey: testMonth, actorUserId: IDS.uAdmin }),
    closureMod.closeAttendancePeriodService(svc, { mode: 'calendar_month', monthKey: testMonth, actorUserId: IDS.uHr }),
  ]);
  const closedSuccesses = [c1, c2].filter((r) => r.success).length;
  assert.ok(closedSuccesses >= 1, 'At least one closure must succeed');
  const closuresInDb = await sql`SELECT id, status FROM public.attendance_monthly_closures WHERE operational_period = ${testMonth}`;
  assert.equal(closuresInDb.length, 1, 'Concurrency must never create duplicate closure rows');
  assert.equal(closuresInDb[0].status, 'closed');

  // Immutability check on closed period
  const mutAfterClose = await closureMod.validateOvertimeRecordService(svc, {
    recordId: recB.id,
    decision: 'rejected',
    approvedMinutes: 0,
    notes: 'Intento post-cierre',
    actorUserId: IDS.uAdmin,
  });
  assert.equal(mutAfterClose.success, false);
  assert.match(mutAfterClose.error || '', /cerrado/i);
});

test('H3 Complemento: Prohibición de autoautorizaciones para SUPERVISOR (directa, trigger DB y colectiva)', async (t) => {
  const localSql = postgres(TEST_DB_URL, { ssl: 'require', max: 2, connect_timeout: 15 });
  const supClient = await signInAs('sup@synthetic.test', 'Synth_uSup_2026!#99');
  const selfTestDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
  const selfTestMonth = selfTestDate.slice(0, 7);
  const createdRecordIds = [];
  const createdAssignmentIds = [];
  const createdPersonnelIds = [];
  let createdClientId = null;

  t.after(async () => {
    try {
      if (createdRecordIds.length > 0) {
        await localSql`DELETE FROM public.attendance_records WHERE id = ANY(${createdRecordIds})`;
      }
      if (createdAssignmentIds.length > 0) {
        await localSql`DELETE FROM public.shift_assignments WHERE id = ANY(${createdAssignmentIds})`;
      }
      await localSql`DELETE FROM public.early_exit_authorizations WHERE authorization_date = ${selfTestDate} AND client_name = 'Cliente Colectivo Autoauth H3'`;
      if (createdPersonnelIds.length > 0) {
        await localSql`DELETE FROM public.personnel WHERE id = ANY(${createdPersonnelIds})`;
      }
      if (createdClientId) {
        await localSql`DELETE FROM public.attendance_clients WHERE id = ${createdClientId}`;
      }
    } finally {
      await localSql.end({ timeout: 5 });
    }
  });

  // Ensure current month period is open for this test and clean any prior interrupted run
  await localSql`DELETE FROM public.attendance_monthly_closures WHERE operational_period = ${selfTestMonth}`;
  await localSql`DELETE FROM public.attendance_records WHERE operational_date = ${selfTestDate} AND personnel_id IN (SELECT id FROM public.personnel WHERE rut IN ('99.888.777-K', '99.888.776-1'))`;
  await localSql`DELETE FROM public.shift_assignments WHERE date = ${selfTestDate} AND personnel_id IN (SELECT id FROM public.personnel WHERE rut IN ('99.888.777-K', '99.888.776-1'))`;
  await localSql`DELETE FROM public.personnel WHERE rut IN ('99.888.777-K', '99.888.776-1')`;

  const [comp] = await localSql`SELECT id FROM public.companies LIMIT 1`;
  const [area] = await localSql`SELECT id FROM public.areas LIMIT 1`;
  const [pos] = await localSql`SELECT id FROM public.positions LIMIT 1`;
  const [sh] = await localSql`SELECT id FROM public.shifts LIMIT 1`;
  assert.ok(comp?.id && area?.id && pos?.id && sh?.id, 'Base company/area/position/shift required');

  const [supPerson] = await localSql`
    INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, is_active, user_id)
    VALUES ('Supervisor', 'Autoauth H3', '99.888.777-K', ${comp.id}, true, ${IDS.uSup})
    RETURNING id
  `;
  const [otherPerson] = await localSql`
    INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, is_active)
    VALUES ('Trabajador', 'Colectivo H3', '99.888.776-1', ${comp.id}, true)
    RETURNING id
  `;
  createdPersonnelIds.push(supPerson.id, otherPerson.id);
  const createdSupPersonnelId = supPerson.id;

  const clientName = 'Cliente Colectivo Autoauth H3';
  const [cli] = await localSql`
    INSERT INTO public.attendance_clients (name, is_active)
    VALUES (${clientName}, true)
    ON CONFLICT (name) DO UPDATE SET is_active = true
    RETURNING id
  `;
  createdClientId = cli.id;

  const [asgSup] = await localSql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${createdSupPersonnelId}, ${selfTestDate}, ${area.id}, ${pos.id}, ${sh.id}, true, false)
    RETURNING id
  `;
  const [asgOther] = await localSql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${otherPerson.id}, ${selfTestDate}, ${area.id}, ${pos.id}, ${sh.id}, true, false)
    RETURNING id
  `;
  createdAssignmentIds.push(asgSup.id, asgOther.id);

  const [recSup] = await localSql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, client_id, operational_date, area_id, position_id, shift_id,
      status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, early_exit_authorized
    ) VALUES (
      ${createdSupPersonnelId}, ${asgSup.id}, ${createdClientId}, ${selfTestDate}, ${area.id}, ${pos.id}, ${sh.id},
      'late', 30, 30, 20, false
    ) RETURNING id
  `;
  createdRecordIds.push(recSup.id);

  const [recOther] = await localSql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, client_id, operational_date, area_id, position_id, shift_id,
      status, early_exit_minutes, early_exit_authorized
    ) VALUES (
      ${otherPerson.id}, ${asgOther.id}, ${createdClientId}, ${selfTestDate}, ${area.id}, ${pos.id}, ${sh.id},
      'early_exit', 15, false
    )
    RETURNING id
  `;
  createdRecordIds.push(recOther.id);

  // 1. Direct favorable classification blocked for own attendance
  const selfClassifyBlocked = await attendanceSvc.classifyAttendanceIncidentService(svc, {
    recordId: recSup.id,
    incidentType: 'attended_no_punch',
    notes: 'Intento autoautorización asistencia',
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(selfClassifyBlocked.success, false);
  assert.match(selfClassifyBlocked.error || '', /propia asistencia/i);

  // 2. Direct tardiness authorization blocked for own attendance
  const selfTardinessBlocked = await attendanceSvc.validateTardinessService(svc, {
    recordId: recSup.id,
    decision: 'authorized',
    authorizedMinutes: 30,
    notes: 'Intento autoautorizar atraso',
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(selfTardinessBlocked.success, false);
  assert.match(selfTardinessBlocked.error || '', /propia asistencia/i);

  // 3. Direct early exit authorization blocked for own attendance
  const selfEarlyExitBlocked = await attendanceSvc.authorizeEarlyExitService(svc, {
    recordId: recSup.id,
    reason: 'Intento autoautorizar salida',
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(selfEarlyExitBlocked.success, false);
  assert.match(selfEarlyExitBlocked.error || '', /propia asistencia/i);

  // 4. DB trigger blocks direct SUPERVISOR self-approval
  const { error: dbTriggerErr } = await supClient
    .from('attendance_records')
    .update({
      incident_type: 'attended_no_punch',
    })
    .eq('id', recSup.id);
  assert.ok(dbTriggerErr, 'DB trigger must block direct SUPERVISOR self-approval');
  assert.match(dbTriggerErr.message || '', /propia asistencia/i);

  // 5. Collective early-exit authorization authorizes others while excluding supervisor's own row
  const collectiveRes = await attendanceSvc.registerEarlyExitAuthorizationService(svc, {
    mode: 'collective',
    authorizationDate: selfTestDate,
    clientId: createdClientId,
    clientName,
    authorizedMinutes: 30,
    reason: 'Término operación colectiva H3',
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(collectiveRes.success, true, `Collective auth failed: ${collectiveRes.error}`);
  assert.equal(collectiveRes.excludedSelf, true);

  const [supAfterCol] = await localSql`SELECT early_exit_authorized FROM public.attendance_records WHERE id = ${recSup.id}`;
  const [otherAfterCol] = await localSql`SELECT early_exit_authorized FROM public.attendance_records WHERE id = ${recOther.id}`;
  assert.equal(supAfterCol.early_exit_authorized, false, 'Supervisor own row must remain pending ADMIN/HR resolution');
  assert.equal(otherAfterCol.early_exit_authorized, true, 'Other workers in collective authorization must be authorized');

  // 6. Supervisor CAN still inform own absence ('called_sick')
  const selfInformAllowed = await attendanceSvc.classifyAttendanceIncidentService(svc, {
    recordId: recSup.id,
    incidentType: 'called_sick',
    notes: 'Aviso propio de enfermedad',
    actorUserId: IDS.uSup,
    actorRole: 'SUPERVISOR',
  });
  assert.equal(selfInformAllowed.success, true, `Self inform failed: ${selfInformAllowed.error}`);
});
