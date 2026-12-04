import fs from 'node:fs';
import postgres from 'postgres';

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

const DB_URL = process.env.TEST_DATABASE_URL || '';
if (!DB_URL.includes('pxtsmwxeyruabdottqnl') || DB_URL.includes('pvcjaxqcgiqlhjxkpbuk')) {
  throw new Error('Aborting: target must be pxtsmwxeyruabdottqnl only');
}

const sql = postgres(DB_URL, { ssl: 'require', max: 1, connect_timeout: 15 });
const H3_DATE = '2026-12-01';
const H3_PERIOD = '2026-12';

async function getOrCreate(table, col, val, insertSql) {
  const rows = await sql.unsafe(`SELECT id FROM public.${table} WHERE ${col} = $1 LIMIT 1`, [val]);
  if (rows.length > 0) return rows[0].id;
  const created = await insertSql();
  return created[0].id;
}

(async () => {
  let [comp] = await sql`SELECT id FROM public.companies LIMIT 1`;
  if (!comp) {
    [comp] = await sql`INSERT INTO public.companies (name, rut) VALUES ('Grupo Minerquim Testing', '76111222-3') RETURNING id`;
  }

  const areaBaseId = await getOrCreate('areas', 'name', 'Base Testing H3', () =>
    sql`INSERT INTO public.areas (name, company_id) VALUES ('Base Testing H3', ${comp.id}) RETURNING id`
  );
  const areaAeroId = await getOrCreate('areas', 'name', 'Aeropuerto Testing H3', () =>
    sql`INSERT INTO public.areas (name, company_id) VALUES ('Aeropuerto Testing H3', ${comp.id}) RETURNING id`
  );

  const posAyudBx = await getOrCreate('positions', 'name', 'Ayudante Blue Express', () =>
    sql`INSERT INTO public.positions (name) VALUES ('Ayudante Blue Express') RETURNING id`
  );
  const posAero = await getOrCreate('positions', 'name', 'Operador Aeropuerto', () =>
    sql`INSERT INTO public.positions (name) VALUES ('Operador Aeropuerto') RETURNING id`
  );
  const posSupBase = await getOrCreate('positions', 'name', 'Supervisor Base', () =>
    sql`INSERT INTO public.positions (name) VALUES ('Supervisor Base') RETURNING id`
  );
  const posCazador = await getOrCreate('positions', 'name', 'Cazador', () =>
    sql`INSERT INTO public.positions (name) VALUES ('Cazador') RETURNING id`
  );
  const posMant = await getOrCreate('positions', 'name', 'Tecnico en Mantencion de Equipos', () =>
    sql`INSERT INTO public.positions (name) VALUES ('Tecnico en Mantencion de Equipos') RETURNING id`
  );

  const shiftAM08 = await getOrCreate('shifts', 'name', 'AM 08 H3', () =>
    sql`INSERT INTO public.shifts (name, start_time, end_time) VALUES ('AM 08 H3', '08:00:00', '17:00:00') RETURNING id`
  );
  const shiftAM04 = await getOrCreate('shifts', 'name', 'AM 04 H3', () =>
    sql`INSERT INTO public.shifts (name, start_time, end_time) VALUES ('AM 04 H3', '04:00:00', '13:00:00') RETURNING id`
  );

  const cliBx = await getOrCreate('attendance_clients', 'name', 'Blue Express', () =>
    sql`INSERT INTO public.attendance_clients (name, is_active) VALUES ('Blue Express', true) RETURNING id`
  );
  const cliAero = await getOrCreate('attendance_clients', 'name', 'Aeropuerto', () =>
    sql`INSERT INTO public.attendance_clients (name, is_active) VALUES ('Aeropuerto', true) RETURNING id`
  );

  // Synthetic anonymized workers for H.3
  const workers = [
    { id: '30000000-0000-4000-8000-000000000001', rut: '10000001-1', fn: 'Trabajador', ln: 'SinteticoA' },
    { id: '30000000-0000-4000-8000-000000000002', rut: '10000002-2', fn: 'Trabajador', ln: 'SinteticoB' },
    { id: '30000000-0000-4000-8000-000000000003', rut: '10000003-3', fn: 'Trabajador', ln: 'SinteticoC' },
    { id: '30000000-0000-4000-8000-000000000004', rut: '10000004-4', fn: 'Trabajador', ln: 'SinteticoD' },
    { id: '30000000-0000-4000-8000-000000000011', rut: '10000011-7', fn: 'Cazador', ln: 'SinteticoH3' },
    { id: '30000000-0000-4000-8000-000000000012', rut: '10000012-5', fn: 'Tecnico', ln: 'MantencionH3' },
  ];
  for (const w of workers.slice(4)) {
    await sql`
      INSERT INTO public.personnel (id, first_name, last_name_father, rut, company_id)
      VALUES (${w.id}, ${w.fn}, ${w.ln}, ${w.rut}, ${comp.id})
      ON CONFLICT (id) DO NOTHING
    `;
  }

  // Clean previous H3 seed for H3_DATE
  await sql`DELETE FROM public.disciplinary_warning_letters WHERE operational_period = ${H3_PERIOD} AND summary_reason LIKE '%[H3]%'`;
  await sql`DELETE FROM public.service_extensions WHERE extension_date = ${H3_DATE}`;
  await sql`DELETE FROM public.leaves WHERE start_date = ${H3_DATE} AND personnel_id = '30000000-0000-4000-8000-000000000004'`;
  await sql`DELETE FROM public.attendance_records WHERE operational_date = ${H3_DATE}`;
  await sql`DELETE FROM public.shift_assignments WHERE date = ${H3_DATE}`;
  await sql`DELETE FROM public.shift_requirements WHERE date = ${H3_DATE}`;

  // Requirements: Sobredotación en Ayudante Blue Express (req 1, 2 asignados) + Brecha en Supervisor Base (req 1, 0 asignados)
  await sql`
    INSERT INTO public.shift_requirements (date, area_id, position_id, shift_id, required_count, is_extra)
    VALUES
      (${H3_DATE}, ${areaBaseId}, ${posAyudBx}, ${shiftAM08}, 1, false),
      (${H3_DATE}, ${areaBaseId}, ${posSupBase}, ${shiftAM08}, 1, false),
      (${H3_DATE}, ${areaAeroId}, ${posAero}, ${shiftAM04}, 1, false),
      (${H3_DATE}, ${areaAeroId}, ${posCazador}, ${shiftAM08}, 1, false)
  `;

  // Assignments & Attendance Records covering all 11 scenarios
  const scenarios = [
    // 1) SinteticoA: Asistencia efectiva sin marcaciones por problema de celular (missing_both) + omisión
    { pid: workers[0].id, area: areaBaseId, pos: posAyudBx, shift: shiftAM08, cli: cliBx, status: 'missing_both', schedStart: `${H3_DATE}T11:00:00Z`, schedEnd: `${H3_DATE}T20:00:00Z`, entry: null, exit: null, tard: 0, rawTard: 0, postOt: 0, ot: 0, otStatus: 'pending', incType: 'attended_no_punch', incStatus: 'admin_resolved', comment: '[H3] Asistió sin marcar por problema de celular' },
    // 2) SinteticoB: Atraso justificado por transporte + HE automática pendiente (75m)
    { pid: workers[1].id, area: areaBaseId, pos: posAyudBx, shift: shiftAM08, cli: cliBx, status: 'late', schedStart: `${H3_DATE}T11:00:00Z`, schedEnd: `${H3_DATE}T20:00:00Z`, entry: `${H3_DATE}T11:18:00Z`, exit: `${H3_DATE}T21:15:00Z`, tard: 0, rawTard: 18, postOt: 75, ot: 75, otStatus: 'pending', incType: 'transport_delay', incStatus: 'admin_resolved', comment: '[H3] Atraso transporte (18m) + HE pendiente (75m)' },
    // 3) SinteticoC (Dup Uno): HE parcial validada (45m detectados reales 13:00 -> 13:45) en Operador Aeropuerto AM 04
    { pid: workers[2].id, area: areaAeroId, pos: posAero, shift: shiftAM04, cli: cliAero, status: 'present', schedStart: `${H3_DATE}T07:00:00Z`, schedEnd: `${H3_DATE}T16:00:00Z`, entry: `${H3_DATE}T07:00:00Z`, exit: `${H3_DATE}T16:45:00Z`, tard: 0, rawTard: 0, postOt: 45, ot: 45, otStatus: 'validated', incType: null, incStatus: 'none', comment: '[H3] HE parcial validada (45m)' },
    // 4) SinteticoD: Ausencia por enfermedad + licencia médica posterior aprobada
    { pid: workers[3].id, area: areaBaseId, pos: posAyudBx, shift: shiftAM08, cli: cliBx, status: 'absent', schedStart: `${H3_DATE}T11:00:00Z`, schedEnd: `${H3_DATE}T20:00:00Z`, entry: null, exit: null, tard: 0, rawTard: 0, postOt: 0, ot: 0, otStatus: 'pending', incType: 'called_sick', incStatus: 'admin_resolved', comment: '[H3] Ausencia enfermedad regularizada por licencia posterior' },
    // 5) Cazador: Excepción Cazador (atraso 25m y HE 60m excluidos del flujo habitual)
    { pid: workers[4].id, area: areaAeroId, pos: posCazador, shift: shiftAM08, cli: cliAero, status: 'late', schedStart: `${H3_DATE}T11:00:00Z`, schedEnd: `${H3_DATE}T20:00:00Z`, entry: `${H3_DATE}T11:25:00Z`, exit: `${H3_DATE}T21:00:00Z`, tard: 25, rawTard: 25, postOt: 60, ot: 60, otStatus: 'pending', incType: null, incStatus: 'none', comment: '[H3] Excepción cargo Cazador' },
    // 6) Técnico en Mantención: Sin requerimiento diario y sin control de marcación
    { pid: workers[5].id, area: areaBaseId, pos: posMant, shift: shiftAM08, cli: cliBx, status: 'scheduled', schedStart: `${H3_DATE}T11:00:00Z`, schedEnd: `${H3_DATE}T20:00:00Z`, entry: null, exit: null, tard: 0, rawTard: 0, postOt: 0, ot: 0, otStatus: 'pending', incType: null, incStatus: 'none', comment: '[H3] Excepción Técnico en Mantención' },
  ];

  for (const s of scenarios) {
    const [asg] = await sql`
      INSERT INTO public.shift_assignments (personnel_id, date, area_id, position_id, shift_id, is_published, is_extra)
      VALUES (${s.pid}, ${H3_DATE}, ${s.area}, ${s.pos}, ${s.shift}, true, false)
      RETURNING id
    `;
    await sql`
      INSERT INTO public.attendance_records (
        personnel_id, shift_assignment_id, operational_date, company_id, area_id, position_id, shift_id, client_id,
        scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at,
        status, tardiness_minutes, raw_tardiness_minutes, post_exit_overtime_minutes, approved_overtime_minutes, overtime_validation_status,
        incident_type, incident_status, auto_comment, is_extra
      ) VALUES (
        ${s.pid}, ${asg.id}, ${H3_DATE}, ${comp.id}, ${s.area}, ${s.pos}, ${s.shift}, ${s.cli},
        ${s.schedStart}, ${s.schedEnd}, ${s.entry}, ${s.exit},
        ${s.status}, ${s.tard}, ${s.rawTard}, ${s.postOt}, ${s.ot}, ${s.otStatus},
        ${s.incType}, ${s.incStatus}, ${s.comment}, false
      )
    `;
  }

  // Licencia médica posterior para SinteticoD
  await sql`
    INSERT INTO public.leaves (personnel_id, type, status, start_date, end_date)
    VALUES (${workers[3].id}, 'sick', 'approved', ${H3_DATE}, ${H3_DATE})
  `;

  // Extensión operacional Blue Express (60 min)
  await sql`
    INSERT INTO public.service_extensions (client_name, extension_date, extension_minutes)
    VALUES ('Blue Express', ${H3_DATE}, 60)
  `;

  // Propuesta disciplinaria en borrador para revisión de Gestión Disciplinaria
  await sql`
    INSERT INTO public.disciplinary_warning_letters (
      personnel_id, operational_period, trigger_type, event_dates, summary_reason, status
    ) VALUES (
      ${workers[2].id}, ${H3_PERIOD}, 'tardiness_threshold', ${[H3_DATE]}, '[H3] Propuesta disciplinaria de prueba para revisión funcional', 'draft_pdf'
    )
  `;

  await sql.end({ timeout: 5 });
  console.log('H3_SEED_OK:', H3_DATE);
})();
