import fs from 'node:fs';
import postgres from 'postgres';

const envText = fs.readFileSync('.env.testing.local', 'utf8');
const env = {};
for (const line of envText.split(/\r?\n/)) {
  const m = line.match(/^([^#=]+)=(.*)$/);
  if (m) env[m[1].trim()] = m[2].trim();
}
if (!String(env.TEST_SUPABASE_URL || '').includes('pxtsmwxeyruabdottqnl')) {
  throw new Error('Aborting: target DB is not HRM Testing pxtsmwxeyruabdottqnl');
}

const sql = postgres(env.TEST_DATABASE_URL, { ssl: 'require', max: 2 });

async function main() {
  // Clean only our isolated E2E interactive fixtures (never touch 2026-12-01!)
  await sql`DELETE FROM public.disciplinary_labor_alerts WHERE alert_key LIKE 'e2e_r2_%'`;
  await sql`DELETE FROM public.disciplinary_omissions_ledger WHERE personnel_id IN (SELECT id FROM public.personnel WHERE rut IN ('88.100.001-1', '88.100.002-K'))`;
  await sql`DELETE FROM public.disciplinary_warning_letters WHERE summary_reason LIKE '%[E2E_R2]%'`;
  await sql`DELETE FROM public.personnel_letters WHERE reason LIKE '%[E2E_R2]%'`;
  await sql`DELETE FROM public.early_exit_authorizations WHERE reason LIKE '%[E2E_R2]%' OR authorization_date = '2026-12-03'`;
  await sql`DELETE FROM public.service_extensions WHERE observation LIKE '%[E2E_R2]%'`;
  await sql`DELETE FROM public.attendance_closure_events WHERE closure_id IN (SELECT id FROM public.attendance_monthly_closures WHERE operational_period = '2026-10')`;
  await sql`DELETE FROM public.attendance_monthly_closures WHERE operational_period = '2026-10'`;
  await sql`DELETE FROM public.shift_requirements WHERE date = '2026-12-03'`;
  await sql`DELETE FROM public.attendance_records WHERE operational_date IN ('2026-12-03', '2026-11-28', '2026-10-15') AND personnel_id IN (SELECT id FROM public.personnel WHERE rut IN ('88.100.001-1', '88.100.002-K'))`;
  await sql`DELETE FROM public.shift_assignments WHERE date IN ('2026-12-03', '2026-11-28', '2026-10-15') AND personnel_id IN (SELECT id FROM public.personnel WHERE rut IN ('88.100.001-1', '88.100.002-K'))`;
  await sql`DELETE FROM public.personnel WHERE rut IN ('88.100.001-1', '88.100.002-K')`;

  const [comp] = await sql`SELECT id FROM public.companies LIMIT 1`;
  const [area] = await sql`SELECT id FROM public.areas LIMIT 1`;
  const [posBlue] = await sql`SELECT id FROM public.positions WHERE name ILIKE '%Blue%' LIMIT 1`;
  const [posFallback] = await sql`SELECT id FROM public.positions LIMIT 1`;
  const posId = posBlue?.id || posFallback?.id;
  const [posGap] = await sql`SELECT id FROM public.positions WHERE id <> ${posId} LIMIT 1`;
  const [shiftAM] = await sql`SELECT id, start_time, end_time FROM public.shifts WHERE name = 'AM 08 H3' LIMIT 1`;
  const [shiftOther] = await sql`SELECT id FROM public.shifts WHERE id <> ${shiftAM.id} LIMIT 1`;
  const [cliBlue] = await sql`SELECT id FROM public.attendance_clients WHERE name = 'Blue Express' LIMIT 1`;

  const [p1] = await sql`
    INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, is_active)
    VALUES ('E2E', 'PruebaUno', '88.100.001-1', ${comp.id}, true)
    RETURNING id
  `;
  const [p2] = await sql`
    INSERT INTO public.personnel (first_name, last_name_father, rut, company_id, is_active)
    VALUES ('E2E', 'PruebaDos', '88.100.002-K', ${comp.id}, true)
    RETURNING id
  `;

  // Shift requirements for 2026-12-03 (1 covered with 1 surplus = 2 workers, plus 1 uncovered gap!)
  await sql`
    INSERT INTO public.shift_requirements (date, area_id, position_id, shift_id, required_count, is_extra)
    VALUES
      ('2026-12-03', ${area.id}, ${posId}, ${shiftAM.id}, 1, false),
      ('2026-12-03', ${area.id}, ${posGap?.id || posId}, ${shiftOther?.id || shiftAM.id}, 1, false)
  `;

  // Assignments & attendance for 2026-12-03 (within 48h window)
  const [asg1] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${p1.id}, '2026-12-03', ${area.id}, ${posId}, ${shiftAM.id}, true, false) RETURNING id
  `;
  const [asg2] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${p2.id}, '2026-12-03', ${area.id}, ${posId}, ${shiftAM.id}, true, false) RETURNING id
  `;

  const [recP1Dec03] = await sql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, client_id, area_id, position_id, shift_id,
      operational_date, scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at,
      status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes,
      post_exit_overtime_minutes, approved_overtime_minutes, overtime_validation_status, incident_status
    ) VALUES (
      ${p1.id}, ${asg1.id}, ${cliBlue.id}, ${area.id}, ${posId}, ${shiftAM.id},
      '2026-12-03', '2026-12-03T11:00:00Z', '2026-12-03T20:00:00Z', '2026-12-03T11:40:00Z', '2026-12-03T20:30:00Z',
      'late', 40, 40, 25, 30, 30, 'pending', 'none'
    ) RETURNING id
  `;
  await sql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, client_id, area_id, position_id, shift_id,
      operational_date, scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at,
      status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes,
      post_exit_overtime_minutes, approved_overtime_minutes, overtime_validation_status, incident_status
    ) VALUES (
      ${p2.id}, ${asg2.id}, ${cliBlue.id}, ${area.id}, ${posId}, ${shiftAM.id},
      '2026-12-03', '2026-12-03T11:00:00Z', '2026-12-03T20:00:00Z', '2026-12-03T11:00:00Z', '2026-12-03T19:30:00Z',
      'early_exit', 0, 0, 30, 0, 0, 'pending', 'none'
    )
  `;

  // 2026-11-28 (> 48h old) for supervisor 48h window block test
  const [asgOld] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${p1.id}, '2026-11-28', ${area.id}, ${posId}, ${shiftAM.id}, true, false) RETURNING id
  `;
  await sql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, client_id, area_id, position_id, shift_id,
      operational_date, scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at,
      status, tardiness_minutes, raw_tardiness_minutes, incident_status
    ) VALUES (
      ${p1.id}, ${asgOld.id}, ${cliBlue.id}, ${area.id}, ${posId}, ${shiftAM.id},
      '2026-11-28', '2026-11-28T11:00:00Z', '2026-11-28T20:00:00Z', '2026-11-28T11:20:00Z', '2026-11-28T20:00:00Z',
      'late', 20, 20, 'none'
    )
  `;

  // 2026-10-15 (ended period 2026-10) for Closure & Reopen test
  const [asgOct] = await sql`
    INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
    VALUES (${p1.id}, '2026-10-15', ${area.id}, ${posId}, ${shiftAM.id}, true, false) RETURNING id
  `;
  await sql`
    INSERT INTO public.attendance_records (
      personnel_id, shift_assignment_id, client_id, area_id, position_id, shift_id,
      operational_date, status, worked_minutes, incident_status
    ) VALUES (
      ${p1.id}, ${asgOct.id}, ${cliBlue.id}, ${area.id}, ${posId}, ${shiftAM.id},
      '2026-10-15', 'present', 540, 'none'
    )
  `;

  // Three warning letters (3 causals) for E2E PDF & delivery/annul tests
  await sql`
    INSERT INTO public.disciplinary_warning_letters (
      personnel_id, operational_period, trigger_type, event_dates, summary_reason, status
    ) VALUES
      (${p1.id}, '2026-12', 'tardiness_threshold', ${['2026-12-03']}, '[E2E_R2] Atraso 40m sin justificación', 'draft_pdf'),
      (${p1.id}, '2026-12', 'omission_x3', ${['2026-11-29', '2026-12-02', '2026-12-03']}, '[E2E_R2] Acumulación 3 omisiones', 'draft_pdf'),
      (${p2.id}, '2026-12', 'unexcused_absence', ${['2026-12-02']}, '[E2E_R2] Inasistencia sin aviso', 'draft_pdf')
  `;

  // Omissions across months (Nov + Dec) for rolling 30-day window check
  await sql`
    INSERT INTO public.disciplinary_omissions_ledger (
      attendance_record_id, personnel_id, operational_date, omission_slot, status
    ) VALUES
      (${recP1Dec03.id}, ${p1.id}, '2026-11-29', 'entry', 'confirmed'),
      (${recP1Dec03.id}, ${p1.id}, '2026-12-02', 'exit', 'confirmed')
  `;

  // Open critical labor alert (Art 160 N°3) for login banner & resolution test
  await sql`
    INSERT INTO public.disciplinary_labor_alerts (
      alert_key, personnel_id, area_id, alert_category, severity, status, event_dates, summary, legal_warning, assigned_role
    ) VALUES (
      'e2e_r2_crit_160_3', ${p2.id}, ${area.id}, 'consecutive_absences_3_critical', 'critical', 'open',
      ${['2026-12-01', '2026-12-02']},
      '[E2E_R2] Posible causal Art. 160 N°3 CT (2 días consecutivos sin justificación)',
      'Requiere evaluación humana de RRHH / ADMIN; no ejecuta despido automático.',
      'ADMIN'
    )
  `;

  console.log('SEED_E2E_R2_OK', { p1: p1.id, p2: p2.id });
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => sql.end({ timeout: 5 }));
