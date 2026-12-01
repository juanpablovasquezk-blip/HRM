import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Consultas de planificación/transporte para App Supervisor y Transporte (Fase 1A, módulo "supervisor").
 *
 * Bajo RLS un cliente de usuario con rol SUPERVISOR / AIRPORT_ASSISTANT NO puede leer `personnel` directamente ni
 * mediante uniones embebidas (`personnel:personnel(*)` queda vacío). Aquí cada relación se resuelve con una consulta
 * separada y se une en JS; los datos de personal llegan por un cargador inyectado (`PersonnelLoader`, normalmente
 * `operationalPersonnelById` de src/lib/operational/personnel.ts), de modo que NUNCA se obtienen columnas confidenciales.
 *
 * Autocontenido (sin imports relativos ni alias) para poder ejecutarse tal cual en las pruebas Node con RLS real.
 */
type Row = Record<string, any>;

/** Carga fichas operacionales por id (incluye inactivos). */
export type PersonnelLoader = (ids: string[]) => Promise<Map<string, Row>>;

const NON_PLANNING_PERSON_KEYS = [
  'clothing_tshirt_size', 'clothing_polar_size', 'clothing_pants_size_letter', 'clothing_pants_size_number',
  'clothing_shoe_size', 'clothing_parka_size', 'clothing_overall_size', 'custom_clothing_sizes', 'epp_contract_category',
];

/** Quita tallas/EPP (irrelevantes para planificación y transporte) de la ficha operacional antes de enviarla al cliente. */
export function toPlanningPerson(person: Row | null | undefined): Row | null {
  if (!person) return null;
  const copy: Row = { ...person };
  for (const k of NON_PLANNING_PERSON_KEYS) delete copy[k];
  return copy;
}

function isMissingFunctionError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST202' || error.code === '42883' || /could not find the function|function .* does not exist/i.test(error.message || '');
}

const uniq = (ids: Array<string | null | undefined>): string[] => [...new Set(ids.filter((x): x is string => !!x))];

function mapBy(rows: Row[] | null | undefined): Map<string, Row> {
  return new Map((rows || []).map((r) => [r.id as string, r]));
}

const SESSION_COLUMNS = 'id, first_name, last_name_father, last_name_mother, email, phone, company_id, main_position, is_active';

/** Ficha operacional PROPIA (proyección get_supervisor_session_person). null si no hay ficha vinculada o rol no autorizado. */
export async function getSessionPerson(supabase: SupabaseClient, userId: string): Promise<Row | null> {
  const { data, error } = await supabase.rpc('get_supervisor_session_person'); // rls-migrated
  if (!error) {
    const rows = Array.isArray(data) ? data : data ? [data] : [];
    return (rows[0] as Row | undefined) ?? null;
  }
  if (!isMissingFunctionError(error)) return null; // 42501 u otro error: sin sesión (fail-closed)

  // Compatibilidad previa a la proyección: lectura directa de las MISMAS columnas operacionales, solo la fila propia.
  const legacy = await supabase // rls-migrated
    .from('personnel')
    .select(SESSION_COLUMNS)
    .eq('user_id', userId)
    .limit(2);
  if (legacy.error || !legacy.data || legacy.data.length !== 1) return null;
  return legacy.data[0] as unknown as Row;
}

async function byIds(supabase: SupabaseClient, table: 'shifts' | 'areas' | 'positions' | 'shift_assignments', cols: string, ids: string[]): Promise<Map<string, Row>> {
  if (ids.length === 0) return new Map();
  const { data, error } = await supabase.from(table).select(cols).in('id', ids); // rls-migrated
  if (error) throw new Error(`${table}: ${error.message}`);
  return mapBy(data as unknown as Row[]);
}

interface RelationCols { shift: string; area: string; position: string }

async function relationMaps(supabase: SupabaseClient, assignments: Row[], cols: RelationCols) {
  const [shifts, areas, positions] = await Promise.all([
    byIds(supabase, 'shifts', cols.shift, uniq(assignments.map((a) => a.shift_id))),
    byIds(supabase, 'areas', cols.area, uniq(assignments.map((a) => a.area_id))),
    byIds(supabase, 'positions', cols.position, uniq(assignments.map((a) => a.position_id))),
  ]);
  return { shifts, areas, positions };
}

function withRelations(a: Row, rel: Awaited<ReturnType<typeof relationMaps>>): Row {
  return {
    ...a,
    shift: rel.shifts.get(a.shift_id) ?? null,
    area: rel.areas.get(a.area_id) ?? null,
    position: rel.positions.get(a.position_id) ?? null,
  };
}

/** Planificación diaria (asistencia/transporte del supervisor): asignaciones + solicitudes de transporte + turnos. */
export async function fetchDailyPlanning(supabase: SupabaseClient, date: string, loadPersonnel: PersonnelLoader) {
  const [asgRes, trRes, shiftsRes] = await Promise.all([
    supabase.from('shift_assignments').select('*').eq('date', date).neq('status', 'cancelled'), // rls-migrated
    supabase.from('transport_requests').select('*').eq('date', date), // rls-migrated
    supabase.from('shifts').select('id, name, start_time, end_time').order('name'), // rls-migrated
  ]);
  if (asgRes.error) throw asgRes.error;
  if (trRes.error) throw trRes.error;

  const assignments = ((asgRes.data || []) as Row[]).filter((a) => a.operational_leave_paid !== true);
  const requests = (trRes.data || []) as Row[];
  const [people, rel] = await Promise.all([
    loadPersonnel(uniq([...assignments.map((a) => a.personnel_id), ...requests.map((r) => r.personnel_id)])),
    relationMaps(supabase, assignments, { shift: 'id, name, start_time, end_time, requires_transport', area: 'id, name', position: 'id, name, whatsapp_group_id' }),
  ]);

  return {
    assignments: assignments.map((a) => ({ ...withRelations(a, rel), personnel: toPlanningPerson(people.get(a.personnel_id)) })),
    transport: requests.map((r) => ({ ...r, personnel: toPlanningPerson(people.get(r.personnel_id)) })),
    shifts: (shiftsRes.data || []) as Row[],
  };
}

/** Solicitudes de transporte del día con persona, asignación, turno, área y cargo (reemplaza los embebidos). */
export async function fetchTransportRequestsWithRelations(supabase: SupabaseClient, date: string, loadPersonnel: PersonnelLoader) {
  const { data, error } = await supabase.from('transport_requests').select('*').eq('date', date); // rls-migrated
  if (error) throw new Error(error.message);
  const requests = (data || []) as Row[];

  const asgMap = await byIds(supabase, 'shift_assignments', '*', uniq(requests.map((r) => r.assignment_id)));
  const assignments = [...asgMap.values()];
  const [people, rel] = await Promise.all([
    loadPersonnel(uniq(requests.map((r) => r.personnel_id))),
    relationMaps(supabase, assignments, { shift: '*', area: '*', position: '*' }),
  ]);

  return requests.map((r) => {
    const asg = r.assignment_id ? asgMap.get(r.assignment_id) : undefined;
    return {
      ...r,
      personnel: toPlanningPerson(people.get(r.personnel_id)),
      assignment: asg ? withRelations(asg, rel) : null,
    };
  });
}

/** Roster mensual confirmado (solo asignaciones con turno/área/cargo; el personal se carga aparte). */
export async function fetchMonthlyAssignments(supabase: SupabaseClient, startDate: string, endDate: string) {
  const { data, error } = await supabase // rls-migrated
    .from('shift_assignments')
    .select('id, date, status, is_confirmed, personnel_id, shift_id, area_id, position_id')
    .eq('is_confirmed', true)
    .neq('status', 'cancelled')
    .gte('date', startDate)
    .lte('date', endDate);
  if (error) throw new Error(error.message);
  const assignments = (data || []) as Row[];
  const rel = await relationMaps(supabase, assignments, { shift: 'id, name, start_time, end_time', area: 'id, name', position: 'id, name' });
  return assignments.map((a) => withRelations(a, rel));
}

/** Supervisor de las 04:00 para la fecha (mensaje de transporte). Solo nombre y apellido paterno. */
export async function findSupervisor0400(
  supabase: SupabaseClient,
  date: string,
  loadPersonnel: PersonnelLoader
): Promise<{ first_name: string; last_name_father: string } | null> {
  const { data, error } = await supabase // rls-migrated
    .from('shift_assignments')
    .select('id, personnel_id, shift_id, position_id')
    .eq('date', date)
    .eq('status', 'scheduled');
  if (error) throw new Error(error.message);
  const assignments = (data || []) as Row[];
  if (assignments.length === 0) return null;

  const [shifts, positions] = await Promise.all([
    byIds(supabase, 'shifts', 'id, start_time', uniq(assignments.map((a) => a.shift_id))),
    byIds(supabase, 'positions', 'id, name', uniq(assignments.map((a) => a.position_id))),
  ]);
  const match = assignments.find((a) => {
    const start = shifts.get(a.shift_id)?.start_time || '';
    const posName = (positions.get(a.position_id)?.name || '').toUpperCase();
    return start.startsWith('04:00') && posName.includes('SUPERVISOR');
  });
  if (!match) return null;
  const person = (await loadPersonnel([match.personnel_id])).get(match.personnel_id);
  return person ? { first_name: person.first_name, last_name_father: person.last_name_father } : null;
}

function formatAddress(addr: unknown): string | null {
  if (!addr) return null;
  if (typeof addr === 'string') return addr.trim() || null;
  if (typeof addr === 'object') {
    const a = addr as Row;
    const parts = [a.street, a.city, a.commune ?? a.comuna, a.region].map((x) => (typeof x === 'string' ? x.trim() : x)).filter(Boolean);
    if (parts.length > 0) return parts.join(', ');
    return (typeof a.full_address === 'string' && a.full_address.trim()) || null;
  }
  return null;
}

/** Direcciones de recogida (solo texto) para trabajadores con asignación vigente; roles de transporte. */
export async function getPickupAddresses(supabase: SupabaseClient, personnelIds: string[]): Promise<Map<string, string | null>> {
  const ids = uniq(personnelIds);
  const out = new Map<string, string | null>();
  if (ids.length === 0) return out;
  const { data, error } = await supabase.rpc('get_transport_pickup_addresses', { p_personnel_ids: ids }); // rls-migrated
  if (!error) {
    for (const r of (data || []) as Row[]) out.set(r.personnel_id, r.pickup_address ?? null);
    return out;
  }
  if (!isMissingFunctionError(error)) throw new Error(`getPickupAddresses: ${error.message}`);

  // Compatibilidad previa a la proyección (BD sin la función): lectura directa solo de id + dirección.
  const legacy = await supabase.from('personnel').select('id, address').in('id', ids); // rls-migrated
  for (const r of (legacy.data || []) as unknown as Row[]) out.set(r.id, formatAddress(r.address));
  return out;
}
