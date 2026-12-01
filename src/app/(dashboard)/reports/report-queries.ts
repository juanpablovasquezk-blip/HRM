/**
 * Capa de consultas de REPORTES bajo RLS (Fase 1A).
 *
 * - Cliente DE USUARIO (RLS) para todo. Los datos de `personnel` / `leaves` llegan por los helpers operacionales
 *   (proyecciones SQL) y se unen en JS: las uniones embebidas `personnel:personnel_id(...)` / `personnel!inner` quedan
 *   vacías bajo RLS para roles distintos de ADMIN/HR.
 * - Las tablas de catálogo (companies, areas, positions, shifts, bonus_types) son legibles por cualquier autenticado y
 *   se unen también en JS (consultas simples, compatibles con el kit de pruebas).
 * - Autocontenido (solo `import type`) para poder ejecutarse en las pruebas Node con eliminación de tipos; los helpers
 *   operacionales se inyectan mediante `ReportDeps` (ver report-deps.ts).
 * - Ninguna función de este archivo usa service_role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export interface ReportDeps {
  listPersonnel(supabase: SupabaseClient, filter?: { onlyActive?: boolean; ids?: string[]; companyId?: string }): Promise<any[]>;
  personnelById(supabase: SupabaseClient, filter?: { onlyActive?: boolean; ids?: string[]; companyId?: string }): Promise<Map<string, any>>;
  getPerson(supabase: SupabaseClient, id: string): Promise<any | null>;
  listLeaves(
    supabase: SupabaseClient,
    filter?: { startDate?: string; endDate?: string; status?: string; personnelIds?: string[] }
  ): Promise<any[]>;
}

function isMissingFunctionError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST202' || error.code === '42883' || /could not find the function|function .* does not exist/i.test(error.message || '');
}

const CHUNK = 100;

async function selectByIds(supabase: SupabaseClient, table: string, cols: string, ids: string[]): Promise<any[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  const out: any[] = [];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const { data, error } = await supabase.from(table).select(cols).in('id', unique.slice(i, i + CHUNK));
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...((data as any[]) || []));
  }
  return out;
}

async function companiesById(supabase: SupabaseClient): Promise<Map<string, string>> {
  const { data } = await supabase.from('companies').select('id, name');
  return new Map(((data as any[]) || []).map((c) => [c.id, c.name]));
}

async function lookupMaps(supabase: SupabaseClient, shiftCols = 'id, name, start_time, end_time, geov') {
  const [areas, positions, shifts] = await Promise.all([
    supabase.from('areas').select('id, name'),
    supabase.from('positions').select('id, name'),
    supabase.from('shifts').select(shiftCols),
  ]);
  const toMap = (r: { data: any }) => new Map<string, any>(((r.data as any[]) || []).map((x) => [x.id, x]));
  return { areas: toMap(areas), positions: toMap(positions), shifts: toMap(shifts) };
}

/** Proyección mínima de persona para reportes (sin datos de vestuario ni contacto). */
function reportPerson(p: any, companies: Map<string, string>) {
  return {
    id: p.id,
    first_name: p.first_name,
    last_name_father: p.last_name_father,
    last_name_mother: p.last_name_mother,
    rut: p.rut,
    company_id: p.company_id,
    company: p.company_id ? { name: companies.get(p.company_id) ?? null } : null,
  };
}

// -----------------------------------------------------------------------------
// Turnos extra (Reporte de extras + base de Liquidación de bonos)
// -----------------------------------------------------------------------------
export async function fetchExtraAssignments(
  supabase: SupabaseClient,
  deps: ReportDeps,
  filters: { from: string; to: string; companyId?: string }
): Promise<{ data?: any[]; error?: string }> {
  const { data, error } = await supabase
    .from('shift_assignments')
    .select('id, date, status, is_extra, paid_month, personnel_id, attendance_status, operational_leave_paid, area_id, position_id, shift_id')
    .eq('is_extra', true)
    .neq('status', 'cancelled')
    .gte('date', filters.from)
    .lte('date', filters.to)
    .order('date', { ascending: true });
  if (error) return { error: error.message };

  // attendance_status NULL o distinto de 'absent', y excluir permiso operacional pagado
  const rows = ((data as any[]) || []).filter((a) => a.attendance_status !== 'absent' && a.operational_leave_paid !== true);
  const [people, companies, lk] = await Promise.all([deps.personnelById(supabase), companiesById(supabase), lookupMaps(supabase)]);

  const out: any[] = [];
  for (const a of rows) {
    const person = people.get(a.personnel_id);
    if (!person) continue; // sin ficha visible no se puede atribuir el pago
    if (filters.companyId && person.company_id !== filters.companyId) continue;
    const sh = lk.shifts.get(a.shift_id);
    out.push({
      id: a.id, date: a.date, status: a.status, is_extra: a.is_extra, paid_month: a.paid_month, personnel_id: a.personnel_id,
      personnel: reportPerson(person, companies),
      area: lk.areas.get(a.area_id) ? { name: lk.areas.get(a.area_id).name } : null,
      position: lk.positions.get(a.position_id) ? { name: lk.positions.get(a.position_id).name } : null,
      shift: sh ? { name: sh.name, start_time: sh.start_time, end_time: sh.end_time } : null,
    });
  }
  return { data: out };
}

// -----------------------------------------------------------------------------
// Liquidación de bonos
// -----------------------------------------------------------------------------
export async function fetchBonosReport(
  supabase: SupabaseClient,
  deps: ReportDeps,
  filters: { from: string; to: string; companyId?: string }
): Promise<{ error: string } | { shifts: any[]; transports: any[]; specialBonuses: any[] }> {
  const { from, to, companyId } = filters;

  // 1. Turnos extra
  const extra = await fetchExtraAssignments(supabase, deps, filters);
  if (extra.error) return { error: extra.error };

  // 2. Transportes propios
  const { data: rawTransports, error: transportsError } = await supabase
    .from('transport_requests')
    .select('id, date, type, transport_type, paid_month, observations, personnel_id, assignment_id')
    .eq('transport_type', 'PROPIO')
    .gte('date', from)
    .lte('date', to)
    .order('date', { ascending: true });
  if (transportsError) return { error: transportsError.message };

  const [people, companies, lk] = await Promise.all([deps.personnelById(supabase), companiesById(supabase), lookupMaps(supabase)]);
  const assignments = new Map<string, any>(
    (await selectByIds(supabase, 'shift_assignments', 'id, shift_id, area_id, position_id', ((rawTransports as any[]) || []).map((t) => t.assignment_id))).map((a) => [a.id, a])
  );

  const transports: any[] = [];
  for (const t of (rawTransports as any[]) || []) {
    const person = people.get(t.personnel_id);
    if (!person) continue;
    if (companyId && person.company_id !== companyId) continue;
    const a = t.assignment_id ? assignments.get(t.assignment_id) : null;
    const sh = a ? lk.shifts.get(a.shift_id) : null;
    transports.push({
      id: t.id, date: t.date, type: t.type, transport_type: t.transport_type, paid_month: t.paid_month,
      observations: t.observations, personnel_id: t.personnel_id,
      personnel: reportPerson(person, companies),
      assignment: a
        ? {
            id: a.id,
            shift: sh ? { name: sh.name, start_time: sh.start_time, end_time: sh.end_time } : null,
            area: lk.areas.get(a.area_id) ? { name: lk.areas.get(a.area_id).name } : null,
            position: lk.positions.get(a.position_id) ? { name: lk.positions.get(a.position_id).name } : null,
          }
        : null,
    });
  }

  // 3. Bonos (bonus_records activos) con respaldo a special_bonuses
  let specialBonuses: any[] = [];
  try {
    let recs: any[] | null = null;
    let bError: { code?: string; message?: string } | null = null;
    {
      const res = await supabase.rpc('get_report_bonus_records', { p_from: from, p_to: to });
      recs = res.data as any[] | null;
      bError = res.error;
      if (bError && isMissingFunctionError(bError)) {
        // Respaldo previo a la proyección: lectura directa (solo ADMIN/HR/SUPERVISOR la reciben por RLS)
        const direct = await supabase
          .from('bonus_records')
          .select('id, personnel_id, bonus_type_id, date, amount, ot_number, observations, paid_month, status, created_by, created_at')
          .eq('status', 'active')
          .gte('date', from)
          .lte('date', to)
          .order('date', { ascending: true });
        bError = direct.error;
        if (!direct.error) {
          const { data: types } = await supabase.from('bonus_types').select('id, name, code');
          const tmap = new Map<string, any>(((types as any[]) || []).map((t) => [t.id, t]));
          recs = ((direct.data as any[]) || []).map((r) => ({
            ...r, bonus_type_name: tmap.get(r.bonus_type_id)?.name ?? null, bonus_type_code: tmap.get(r.bonus_type_id)?.code ?? null,
          }));
        }
      }
    }

    if (!bError && recs) {
      specialBonuses = recs
        .map((r: any) => {
          const person = people.get(r.personnel_id);
          if (!person || (companyId && person.company_id !== companyId)) return null;
          const code = (r.bonus_type_code || '').toUpperCase();
          const isOt = code === 'STALL' || code === 'DERRAME' || Boolean(r.ot_number);
          return {
            id: r.id,
            date: r.date,
            amount: r.amount,
            code: code || 'ESPECIAL',
            bonus_type_name: r.bonus_type_name || 'Bono Especial',
            ot_number: r.ot_number || null,
            observations: r.observations || null,
            is_ot_bonus: isOt,
            reason: `${r.bonus_type_name || 'Bono'}${r.ot_number ? ` [OT: ${r.ot_number}]` : ''}${r.observations ? ` - ${r.observations}` : ''}`,
            paid_month: r.paid_month,
            personnel_id: r.personnel_id,
            personnel: reportPerson(person, companies),
            created_by: r.created_by,
            created_at: r.created_at,
          };
        })
        .filter(Boolean);
    } else {
      // Respaldo histórico: special_bonuses
      let legacy: any[] | null = null;
      const res = await supabase.rpc('get_report_special_bonuses', { p_from: from, p_to: to });
      legacy = res.data as any[] | null;
      if (res.error && isMissingFunctionError(res.error)) {
        const direct = await supabase
          .from('special_bonuses')
          .select('id, personnel_id, date, reason, amount, paid_month, created_by, created_at')
          .gte('date', from)
          .lte('date', to)
          .order('date', { ascending: true });
        legacy = (direct.data as any[] | null) ?? null;
      }
      specialBonuses = (legacy || [])
        .map((b: any) => {
          const person = people.get(b.personnel_id);
          if (!person || (companyId && person.company_id !== companyId)) return null;
          return {
            ...b,
            personnel: reportPerson(person, companies),
            code: 'ESPECIAL',
            bonus_type_name: 'Bono Especial',
            ot_number: null,
            observations: null,
            is_ot_bonus: false,
          };
        })
        .filter(Boolean);
    }
  } catch (err) {
    console.error('Error fetching bonuses for report:', err);
  }

  return { shifts: extra.data || [], transports, specialBonuses };
}

/** Búsqueda de personal (autocompletar de bonos): filtra en JS (sin .or()) sobre el directorio operacional. */
export async function searchPersonnelDirectory(supabase: SupabaseClient, deps: ReportDeps, query: string) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return [] as any[];
  const [people, companies] = await Promise.all([deps.listPersonnel(supabase, { onlyActive: false }), companiesById(supabase)]);
  return people
    .filter((p) => [p.first_name, p.last_name_father, p.last_name_mother, p.rut].some((v) => String(v ?? '').toLowerCase().includes(q)))
    .slice(0, 10)
    .map((p) => ({
      id: p.id, first_name: p.first_name, last_name_father: p.last_name_father, last_name_mother: p.last_name_mother, rut: p.rut,
      company: p.company_id ? { name: companies.get(p.company_id) ?? null } : null,
    }));
}

// -----------------------------------------------------------------------------
// Transporte
// -----------------------------------------------------------------------------
export async function fetchTransportReport(
  supabase: SupabaseClient,
  deps: ReportDeps,
  filters: { startDate?: string; endDate?: string; companyId?: string }
): Promise<{ data?: any[]; error?: string }> {
  let query = supabase.from('transport_requests').select('*');
  if (filters.startDate) query = query.gte('date', filters.startDate);
  if (filters.endDate) query = query.lte('date', filters.endDate);
  const { data, error } = await query.order('date', { ascending: false });
  if (error) return { error: error.message };

  const rows = (data as any[]) || [];
  const [people, companies, lk] = await Promise.all([
    deps.personnelById(supabase),
    companiesById(supabase),
    lookupMaps(supabase, '*'),
  ]);
  const assignments = new Map<string, any>(
    (await selectByIds(supabase, 'shift_assignments', '*', rows.map((r) => r.assignment_id))).map((a) => [a.id, a])
  );

  let results = rows.map((r) => {
    const person = r.personnel_id ? people.get(r.personnel_id) : null;
    const a = r.assignment_id ? assignments.get(r.assignment_id) : null;
    return {
      ...r,
      personnel: person ? { ...person, company: person.company_id ? { name: companies.get(person.company_id) ?? null } : null } : null,
      assignment: a ? { ...a, shift: lk.shifts.get(a.shift_id) ?? null, area: lk.areas.get(a.area_id) ?? null, position: lk.positions.get(a.position_id) ?? null } : null,
    };
  });

  // Excluir transportes PROPIO si la asignación está marcada ausente
  results = results.filter((r) => !(r.transport_type === 'PROPIO' && r.assignment?.attendance_status === 'absent'));
  if (filters.companyId) results = results.filter((r) => r.personnel?.company_id === filters.companyId);
  return { data: results };
}

// -----------------------------------------------------------------------------
// GeoVictoria (turnos)
// -----------------------------------------------------------------------------
export async function fetchActivePersonnelForFilter(supabase: SupabaseClient, deps: ReportDeps) {
  const rows = await deps.listPersonnel(supabase, { onlyActive: true });
  return rows
    .filter((p) => !p.termination_date)
    .sort((a, b) => String(a.first_name).localeCompare(String(b.first_name)))
    .map((p) => ({ id: p.id, first_name: p.first_name, last_name_father: p.last_name_father }));
}

export async function fetchGeoVictoriaInputs(
  supabase: SupabaseClient,
  deps: ReportDeps,
  filters: { startDate: string; endDate: string; onlyManual?: boolean; onlyChanges?: boolean; personnelIds?: string[] }
) {
  const ids = filters.personnelIds && filters.personnelIds.length > 0 ? filters.personnelIds : undefined;
  const personnelList = (await deps.listPersonnel(supabase, { onlyActive: true, ids }))
    .filter((p) => !p.termination_date)
    .map((p) => ({ id: p.id, rut: p.rut }));

  let q = supabase
    .from('shift_assignments')
    .select('id, date, personnel_id, is_manual, is_published, status, shift_id, operational_leave_paid, operational_leave_reason, geov_roster_downloaded_at, geov_roster_exported_hash')
    .gte('date', filters.startDate)
    .lte('date', filters.endDate)
    .eq('is_extra', false)
    .eq('is_published', true);
  if (ids) q = q.in('personnel_id', ids);
  const { data: rawAssignments, error } = await q;
  if (error) throw new Error(`shift_assignments: ${error.message}`);

  const { data: shifts } = await supabase.from('shifts').select('id, geov');
  const geov = new Map<string, any>(((shifts as any[]) || []).map((s) => [s.id, s.geov]));
  const assignments = ((rawAssignments as any[]) || []).map((a) => ({ ...a, shift: { geov: geov.get(a.shift_id) ?? null } }));

  const leaves = await fetchLeavesExport(supabase, { start: filters.startDate, end: filters.endDate, ids });
  return { personnelList, assignments, leaves };
}

/** Ausencias aprobadas para exportación (proyección get_report_leaves_export). */
export async function fetchLeavesExport(
  supabase: SupabaseClient,
  opts: { start?: string; end?: string; types?: string[]; onlyNew?: boolean; ids?: string[] }
): Promise<Array<{ id: string; personnel_id: string; type: string; start_date: string; end_date: string; reason: string | null }>> {
  let query = supabase.rpc('get_report_leaves_export', {
    p_start: opts.start ?? null,
    p_end: opts.end ?? null,
    p_types: opts.types ?? null,
    p_only_new: Boolean(opts.onlyNew),
  });
  if (opts.ids) query = query.in('personnel_id', opts.ids);
  let { data, error } = await query;

  if (error && isMissingFunctionError(error)) {
    // Respaldo previo a la proyección: lectura directa de columnas acotadas (ADMIN/HR por RLS)
    let legacy = supabase.from('leaves').select('id, personnel_id, type, start_date, end_date, reason').eq('status', 'approved');
    if (opts.types) legacy = legacy.in('type', opts.types);
    if (opts.start) legacy = legacy.gte('end_date', opts.start);
    if (opts.end) legacy = legacy.lte('start_date', opts.end);
    if (opts.onlyNew) legacy = legacy.is('geov_permisos_downloaded_at', null);
    if (opts.ids) legacy = legacy.in('personnel_id', opts.ids);
    const res = await legacy;
    data = ((res.data as any[]) || []).map((l) => ({ id: l.id, personnel_id: l.personnel_id, export_type: l.type, start_date: l.start_date, end_date: l.end_date, comment: l.reason }));
    error = res.error;
  }
  if (error) throw new Error(`get_report_leaves_export: ${error.message}`);
  return ((data as any[]) || []).map((l) => ({
    id: l.id, personnel_id: l.personnel_id, type: l.export_type, start_date: l.start_date, end_date: l.end_date, reason: l.comment ?? null,
  }));
}

// -----------------------------------------------------------------------------
// GeoVictoria Permisos
// -----------------------------------------------------------------------------
export async function fetchPermisosInputs(
  supabase: SupabaseClient,
  deps: ReportDeps,
  filters: { startDate: string; endDate: string; onlyNew: boolean; personnelIds?: string[] }
) {
  const ids = filters.personnelIds && filters.personnelIds.length > 0 ? filters.personnelIds : undefined;
  const personnelList = (await deps.listPersonnel(supabase, { onlyActive: true, ids }))
    .filter((p) => !p.termination_date)
    .map((p) => ({ id: p.id, rut: p.rut }));
  if (personnelList.length === 0) return null;
  const allIds = personnelList.map((p) => p.id);

  // Fuente A: vacaciones (-1) y licencias (-2) aprobadas que solapan el rango
  const leavesRaw = await fetchLeavesExport(supabase, {
    start: filters.startDate, end: filters.endDate, types: ['vacation', 'sick'], onlyNew: filters.onlyNew, ids: allIds,
  });
  // Todas las vacaciones/licencias aprobadas (para excluirlas de las cancelaciones manuales)
  const allVacSickLeaves = await fetchLeavesExport(supabase, { types: ['vacation', 'sick'], ids: allIds });

  // Fuente B: permisos operacionales pagados (-12) explícitos (no cancelaciones genéricas)
  let paidQ = supabase
    .from('shift_assignments')
    .select('id, personnel_id, date, shift_id, status, is_extra, operational_leave_paid, operational_leave_reason, geov_permisos_downloaded_at')
    .eq('operational_leave_paid', true)
    .eq('is_extra', false)
    .neq('status', 'cancelled')
    .gte('date', filters.startDate)
    .lte('date', filters.endDate)
    .in('personnel_id', allIds);
  if (filters.onlyNew) paidQ = paidQ.is('geov_permisos_downloaded_at', null);
  const { data: operationalPaidAssignments } = await paidQ;

  // Cancelaciones históricas ordinarias (solo identificación para revisión, sin reclasificación automática)
  const { data: historicalCancelled } = await supabase
    .from('shift_assignments')
    .select('id, personnel_id, date')
    .eq('status', 'cancelled')
    .eq('is_extra', false)
    .eq('operational_leave_paid', false)
    .gte('date', filters.startDate)
    .lte('date', filters.endDate)
    .in('personnel_id', allIds);

  return {
    personnelList,
    leavesRaw,
    allVacSickLeaves,
    operationalPaidAssignments: (operationalPaidAssignments as any[]) || [],
    historicalCancelled: (historicalCancelled as any[]) || [],
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_MARK_IDS = 5000;

/** Valida y normaliza identificadores recibidos desde el cliente (UUID únicos, tope de cantidad). */
export function sanitizeIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) throw new Error('Lista de identificadores inválida.');
  const clean = [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)))];
  if (clean.length !== new Set(ids).size) throw new Error('Identificadores inválidos.');
  if (clean.length > MAX_MARK_IDS) throw new Error('Demasiados registros en una sola operación.');
  return clean;
}

/**
 * Marca como descargados solo las filas del alcance del reporte y SOLO la columna geov_permisos_downloaded_at.
 * `leavesDb` / `assignmentsDb`: cliente de usuario cuando RLS lo permite; cliente privilegiado en caso contrario.
 */
export async function markGeovDownloaded(
  leavesDb: SupabaseClient,
  assignmentsDb: SupabaseClient,
  leaveIds: string[],
  assignmentIds: string[],
  nowIso: string
): Promise<{ leaves: number; assignments: number }> {
  let leaves = 0;
  let assignments = 0;
  if (leaveIds.length > 0) {
    const { data, error } = await leavesDb
      .from('leaves')
      .update({ geov_permisos_downloaded_at: nowIso })
      .in('id', leaveIds)
      .eq('status', 'approved')
      .in('type', ['vacation', 'sick'])
      .select('id');
    if (error) throw new Error(`leaves: ${error.message}`);
    leaves = (data as any[] | null)?.length ?? 0;
  }
  if (assignmentIds.length > 0) {
    const { data, error } = await assignmentsDb
      .from('shift_assignments')
      .update({ geov_permisos_downloaded_at: nowIso })
      .in('id', assignmentIds)
      .eq('operational_leave_paid', true)
      .eq('is_extra', false)
      .neq('status', 'cancelled')
      .select('id');
    if (error) throw new Error(`shift_assignments: ${error.message}`);
    assignments = (data as any[] | null)?.length ?? 0;
  }
  return { leaves, assignments };
}

export async function markGeovRosterDownloaded(
  db: SupabaseClient,
  entries: Array<{ id: string; hash: string }>,
  nowIso: string
): Promise<number> {
  let updated = 0;
  for (const entry of entries) {
    if (!UUID_RE.test(entry.id)) continue;
    const { data, error } = await db
      .from('shift_assignments')
      .update({
        geov_roster_downloaded_at: nowIso,
        geov_roster_exported_hash: entry.hash,
      })
      .eq('id', entry.id)
      .select('id');
    if (error) throw new Error(`shift_assignments roster mark: ${error.message}`);
    if ((data as any[] | null)?.length) updated += 1;
  }
  return updated;
}

export async function insertGeoVictoriaExportLog(
  db: SupabaseClient,
  log: {
    export_type: 'roster' | 'permisos';
    exported_by: string | null;
    exported_by_email: string | null;
    start_date: string;
    end_date: string;
    only_changes: boolean;
    record_count: number;
    details?: Record<string, unknown>;
  }
): Promise<void> {
  const { error } = await db.from('geovictoria_export_logs').insert({
    export_type: log.export_type,
    exported_by: log.exported_by,
    exported_by_email: log.exported_by_email,
    start_date: log.start_date,
    end_date: log.end_date,
    only_changes: log.only_changes,
    record_count: log.record_count,
    details: log.details ?? {},
  });
  if (error) {
    console.warn('[GeoVictoria] Error logging export history:', error.message);
  }
}

export async function fetchGeoVictoriaExportLogs(
  db: SupabaseClient,
  exportType: 'roster' | 'permisos',
  limit = 10
): Promise<any[]> {
  const { data, error } = await db
    .from('geovictoria_export_logs')
    .select('id, export_type, exported_by_email, start_date, end_date, only_changes, record_count, details, created_at')
    .eq('export_type', exportType)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) return [];
  return (data as any[]) || [];
}

// -----------------------------------------------------------------------------
// Roster individual
// -----------------------------------------------------------------------------
export async function fetchIndividualRoster(
  supabase: SupabaseClient,
  deps: ReportDeps,
  personnelId: string,
  startDate: string,
  endDate: string
): Promise<{ error: string } | { personnel: any; assignments: any[]; leaves: any[]; auditLogs: any[]; startDate: string; endDate: string }> {
  const person = await deps.getPerson(supabase, personnelId);
  if (!person) return { error: 'Trabajador no encontrado' };

  const companies = await companiesById(supabase);
  let positionName = 'TRABAJADOR';
  if (person.main_position) {
    const { data: pos } = await supabase.from('positions').select('name').eq('id', person.main_position).single();
    if (pos) positionName = (pos as any).name;
  }
  const personnel = {
    ...person,
    company: person.company_id ? { name: companies.get(person.company_id) ?? null } : null,
    position: { name: positionName },
  };

  const { data: rawAssignments, error: aErr } = await supabase
    .from('shift_assignments')
    .select('*')
    .eq('personnel_id', personnelId)
    .gte('date', startDate)
    .lte('date', endDate)
    .eq('is_extra', false)
    .order('date', { ascending: true });
  if (aErr) return { error: aErr.message };
  const lk = await lookupMaps(supabase, '*');
  const assignments = ((rawAssignments as any[]) || []).map((a) => ({
    ...a,
    shift: lk.shifts.get(a.shift_id) ?? null,
    area: lk.areas.get(a.area_id) ? { name: lk.areas.get(a.area_id).name } : null,
    position: lk.positions.get(a.position_id) ? { name: lk.positions.get(a.position_id).name } : null,
  }));

  // Ausencias vía proyección operacional: sin `reason`; tipo médico enmascarado (reserved_absence) salvo ADMIN/HR
  const leaves = (await deps.listLeaves(supabase, { startDate, endDate, personnelIds: [personnelId] })).map((l) => ({
    id: l.id,
    personnel_id: l.personnel_id,
    type: l.operational_type,
    label: l.display_label,
    start_date: l.start_date,
    end_date: l.end_date,
    status: l.status,
    approved_by: l.approved_by,
    approved_at: l.approved_at,
    created_at: l.created_at,
  }));

  const { data: auditLogs } = await supabase
    .from('roster_audit_logs')
    .select('date, previous_shift_id, new_shift_id, was_published')
    .eq('personnel_id', personnelId)
    .gte('date', startDate)
    .lte('date', endDate)
    .eq('was_published', true);

  return { personnel, assignments, leaves, auditLogs: (auditLogs as any[]) || [], startDate, endDate };
}

// -----------------------------------------------------------------------------
// Cartas (amonestaciones / felicitaciones)
// -----------------------------------------------------------------------------
export async function fetchPersonnelLetters(
  supabase: SupabaseClient,
  deps: ReportDeps,
  filters: { startDate: string; endDate: string; companyId?: string; type?: string }
): Promise<any[]> {
  let q = supabase
    .from('personnel_letters')
    .select('id, personnel_id, type, date, reason, file_url')
    .gte('date', filters.startDate)
    .lte('date', filters.endDate);
  if (filters.type && filters.type !== 'all') q = q.eq('type', filters.type);
  const { data, error } = await q;
  if (error) throw new Error(error.message);

  const [people, companies] = await Promise.all([deps.personnelById(supabase), companiesById(supabase)]);
  const out: any[] = [];
  for (const l of (data as any[]) || []) {
    const person = people.get(l.personnel_id);
    if (!person) continue; // equivalente a personnel!inner
    if (filters.companyId && filters.companyId !== 'all' && person.company_id !== filters.companyId) continue;
    out.push({
      id: l.id, type: l.type, date: l.date, reason: l.reason, file_url: l.file_url,
      personnel: reportPerson(person, companies),
    });
  }
  return out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
}
