import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveOperationalPeriod, getCurrentChileDateStr } from './operational-period';
import { resolveAvailableSupervisors } from './alerts';
import { syncDisciplinaryFromAttendance } from './disciplinary';
import { reconcileAttendanceRange } from '@/lib/geovictoria/sync-engine';

export type IncidentClassification =
  | 'attended_no_punch'
  | 'called_sick'
  | 'justified_absence'
  | 'unexcused_no_notice'
  | 'pending_confirmation'
  | 'device_or_system_failure'
  | 'transport_delay';

export interface AttendanceFilters {
  startDate?: string;
  endDate?: string;
  operationalPeriod?: string;
  companyId?: string;
  areaId?: string;
  clientId?: string;
  serviceId?: string;
  positionId?: string;
  personnelId?: string;
  shiftId?: string;
  tab?: string;
}

export interface AttendanceControlRecord {
  id: string;
  shift_assignment_id: string;
  personnel_id: string;
  operational_date: string;
  status: string;
  worked_minutes: number;
  tardiness_minutes: number;
  early_exit_minutes: number;
  approved_overtime_minutes: number;
  early_exit_authorized: boolean;
  geofence_status: string;
  auto_comment: string | null;
  regularization_status: string;
  actual_entry_at: string | null;
  actual_exit_at: string | null;
  entry_modality: string | null;
  exit_modality: string | null;
  entry_box_sn: string | null;
  exit_box_sn: string | null;
  incident_type: IncidentClassification | null;
  incident_status: string;
  incident_notes: string | null;
  rectification_reason: string | null;
  personnel: {
    id: string;
    first_name: string;
    last_name_father: string;
    last_name_mother?: string | null;
    rut: string;
    corporate_phone?: string | null;
  } | null;
  shift: { id: string; name: string; start_time: string; end_time: string } | null;
  area: { id: string; name: string } | null;
  position: { id: string; name: string } | null;
  client: { id: string; name: string } | null;
  service: { id: string; name: string; allow_early_exit: boolean; allowed_marking_modality: string } | null;
}

export function sortAttendanceControlRecords<
  T extends {
    operational_date: string;
    shift?: { start_time?: string | null } | null;
    personnel?: { first_name?: string | null; last_name_father?: string | null; last_name_mother?: string | null } | null;
  },
>(records: T[]): T[] {
  const getTimeKey = (r: T) => {
    const raw = r.shift?.start_time?.trim();
    if (!raw || !/^\d{2}:\d{2}/.test(raw)) return '99:99:99';
    return raw.slice(0, 8);
  };
  const getWorkerName = (r: T) =>
    `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.last_name_mother || ''}`
      .replace(/\s+/g, ' ')
      .trim();

  return [...records].sort((a, b) => {
    const dateCmp = String(a.operational_date || '').localeCompare(String(b.operational_date || ''));
    if (dateCmp !== 0) return dateCmp;

    const timeCmp = getTimeKey(a).localeCompare(getTimeKey(b));
    if (timeCmp !== 0) return timeCmp;

    return getWorkerName(a).localeCompare(getWorkerName(b), 'es', { sensitivity: 'base' });
  });
}

export async function getAttendanceControlData(supabase: SupabaseClient, filters: AttendanceFilters = {}) {
  const period = filters.operationalPeriod
    ? resolveOperationalPeriod(filters.operationalPeriod)
    : null;
  const startDate = filters.startDate || period?.periodStart || getCurrentChileDateStr();
  const endDate = filters.endDate || period?.periodEnd || startDate;

  await reconcileAttendanceRange(supabase, startDate, endDate).catch(() => 0);

  let query = supabase
    .from('attendance_records')
    .select(`
      *,
      personnel:personnel(id, first_name, last_name_father, last_name_mother, rut, corporate_phone, company_id),
      shift:shifts(id, name, start_time, end_time, geov, duration_hours),
      area:areas(id, name),
      position:positions(id, name),
      client:attendance_clients(id, name),
      service:attendance_services(id, name, allow_early_exit, allowed_marking_modality)
    `)
    .gte('operational_date', startDate)
    .lte('operational_date', endDate)
    .order('operational_date', { ascending: true });

  if (filters.companyId && filters.companyId !== 'all') query = query.eq('company_id', filters.companyId);
  if (filters.areaId && filters.areaId !== 'all') query = query.eq('area_id', filters.areaId);
  if (filters.clientId && filters.clientId !== 'all') query = query.eq('client_id', filters.clientId);
  if (filters.serviceId && filters.serviceId !== 'all') query = query.eq('service_id', filters.serviceId);
  if (filters.positionId && filters.positionId !== 'all') query = query.eq('position_id', filters.positionId);
  if (filters.personnelId && filters.personnelId !== 'all') query = query.eq('personnel_id', filters.personnelId);
  if (filters.shiftId && filters.shiftId !== 'all') query = query.eq('shift_id', filters.shiftId);

  const [
    { data: records, error },
    { data: pendingAlerts },
    { data: extensions },
    { data: companies },
    { data: areas },
    { data: positions },
    { data: shifts },
    { data: clients },
    { data: services },
  ] = await Promise.all([
    query,
    supabase
      .from('attendance_alerts')
      .select('*, attendance_record:attendance_records(operational_date, personnel:personnel(first_name, last_name_father))')
      .in('status', ['pending_no_supervisor', 'failed'])
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('service_extensions')
      .select('*')
      .gte('extension_date', startDate)
      .lte('extension_date', endDate)
      .order('extension_date', { ascending: false }),
    supabase.from('companies').select('id, name').order('name'),
    supabase.from('areas').select('id, name').order('name'),
    supabase.from('positions').select('id, name, area_id').order('name'),
    supabase.from('shifts').select('id, name, start_time, end_time').order('start_time'),
    supabase.from('attendance_clients').select('*').eq('is_active', true).order('name'),
    supabase.from('attendance_services').select('*').eq('is_active', true).order('name'),
  ]);

  if (error) throw new Error(error.message);

  const allRecords = sortAttendanceControlRecords((records || []) as unknown as AttendanceControlRecord[]);
  const kpis = {
    programmed: allRecords.filter((r) => !['day_off', 'leave'].includes(r.status)).length,
    present: allRecords.filter((r) => ['present', 'late', 'early_exit'].includes(r.status)).length,
    late: allRecords.filter((r) => r.tardiness_minutes >= 1).length,
    missingPunch: allRecords.filter((r) => ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status)).length,
    absent: allRecords.filter((r) => r.status === 'absent').length,
    earlyExit: allRecords.filter((r) => r.early_exit_minutes > 0 && !r.early_exit_authorized).length,
    overtimeCount: allRecords.filter((r) => r.approved_overtime_minutes > 0).length,
    overtimeMinutes: allRecords.reduce((acc, r) => acc + Number(r.approved_overtime_minutes || 0), 0),
    outsideGeofence: allRecords.filter((r) => r.geofence_status === 'outside_geofence').length,
    pendingIncidents: allRecords.filter(
      (r) =>
        (['missing_entry', 'missing_exit', 'missing_both', 'absent', 'early_exit'].includes(r.status) ||
          r.entry_modality === 'unknown' ||
          r.exit_modality === 'unknown') &&
        !['admin_resolved', 'dismissed'].includes(r.incident_status)
    ).length,
    pendingAlerts: (pendingAlerts || []).length,
    serviceExtensions: (extensions || []).length,
  };

  return {
    startDate,
    endDate,
    records: allRecords,
    kpis,
    pendingAlerts: pendingAlerts || [],
    extensions: extensions || [],
    catalogs: {
      companies: companies || [],
      areas: areas || [],
      positions: positions || [],
      shifts: shifts || [],
      clients: clients || [],
      services: services || [],
    },
  };
}

async function isOperationalDateClosed(supabase: SupabaseClient, operationalDate: string): Promise<boolean> {
  const { data } = await supabase
    .from('attendance_monthly_closures')
    .select('id')
    .eq('status', 'closed')
    .lte('period_start', operationalDate)
    .gte('period_end', operationalDate)
    .limit(1)
    .maybeSingle();
  return Boolean(data?.id);
}

export async function classifyAttendanceIncidentService(
  supabase: SupabaseClient,
  params: {
    recordId: string;
    incidentType: IncidentClassification;
    notes?: string;
    actorUserId: string;
    actorRole: string;
  }
) {
  if (!['ADMIN', 'HR', 'SUPERVISOR'].includes(params.actorRole)) {
    return { success: false as const, error: 'Rol no autorizado para clasificar incidencias.' };
  }

  const { data: curr } = await supabase
    .from('attendance_records')
    .select('operational_date, status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, early_exit_authorized')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!curr) {
    return { success: false as const, error: 'Registro de asistencia no encontrado.' };
  }

  if (await isOperationalDateClosed(supabase, curr.operational_date)) {
    return {
      success: false as const,
      error: 'El período operacional ya se encuentra cerrado y requiere reapertura por ADMIN.',
    };
  }

  const isFinalAdminHr = params.actorRole === 'ADMIN' || params.actorRole === 'HR';
  const nextStatus = isFinalAdminHr ? 'admin_resolved' : 'supervisor_reviewed';

  const updates: Record<string, unknown> = {
    incident_type: params.incidentType,
    incident_status: nextStatus,
    incident_notes: params.notes?.trim() || null,
    incident_updated_by: params.actorUserId,
    incident_updated_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  if (
    params.incidentType === 'unexcused_no_notice' ||
    params.incidentType === 'justified_absence' ||
    params.incidentType === 'called_sick'
  ) {
    updates.status = 'absent';
  }

  if (params.incidentType === 'transport_delay') {
    const rawLate = Math.max(Number(curr.raw_tardiness_minutes || 0), Number(curr.tardiness_minutes || 0));
    updates.raw_tardiness_minutes = rawLate;
    updates.tardiness_minutes = 0;
    updates.auto_comment = 'ATRASO JUSTIFICADO POR TRANSPORTE';
    if (curr.status === 'late') {
      updates.status = Number(curr.early_exit_minutes || 0) > 0 && !curr.early_exit_authorized ? 'early_exit' : 'present';
    }
  }

  const { error } = await supabase
    .from('attendance_records')
    .update(updates)
    .eq('id', params.recordId);

  if (error) return { success: false as const, error: error.message };

  await supabase
    .from('attendance_alerts')
    .update({
      status: 'managed',
      managed_by: params.actorUserId,
      managed_at: new Date().toISOString(),
    })
    .eq('attendance_record_id', params.recordId)
    .in('status', ['pending_no_supervisor', 'sent', 'failed']);

  return { success: true as const };
}

export async function rectifyAttendanceService(
  supabase: SupabaseClient,
  params: {
    recordId: string;
    approvedOvertimeMinutes: number;
    geofenceStatus: 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data';
    reason: string;
    actorUserId: string;
  }
) {
  const cleanReason = params.reason.trim();
  if (!cleanReason) {
    return { success: false as const, error: 'Debe ingresar una justificación para rectificar el registro.' };
  }

  const { data: curr } = await supabase
    .from('attendance_records')
    .select('operational_date')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!curr) {
    return { success: false as const, error: 'Registro de asistencia no encontrado.' };
  }

  if (await isOperationalDateClosed(supabase, curr.operational_date)) {
    return {
      success: false as const,
      error: 'El período operacional ya se encuentra cerrado y requiere reapertura por ADMIN.',
    };
  }

  const { error } = await supabase
    .from('attendance_records')
    .update({
      approved_overtime_minutes: Math.max(0, Math.round(params.approvedOvertimeMinutes)),
      geofence_status: params.geofenceStatus,
      rectified_by: params.actorUserId,
      rectified_at: new Date().toISOString(),
      rectification_reason: cleanReason,
      updated_at: new Date().toISOString(),
    })
    .eq('id', params.recordId);

  if (error) return { success: false as const, error: error.message };
  return { success: true as const };
}

export async function registerServiceExtensionService(
  supabase: SupabaseClient,
  params: {
    clientId?: string | null;
    clientName: string;
    extensionDate: string;
    extensionMinutes: number;
    areaId?: string | null;
    actorUserId: string;
    actorName: string;
  }
) {
  const cleanClient = params.clientName.trim();
  if (!cleanClient || !params.extensionDate || !Number.isFinite(params.extensionMinutes) || params.extensionMinutes <= 0) {
    return { success: false as const, error: 'Cliente, fecha y tiempo de extensión son obligatorios.' };
  }

  const availableSups = await resolveAvailableSupervisors(supabase, new Date()).catch(() => []);
  const status = availableSups.length > 0 ? 'registered' : 'pending_supervisor';

  const { data, error } = await supabase
    .from('service_extensions')
    .insert({
      client_id: params.clientId || null,
      client_name: cleanClient,
      extension_date: params.extensionDate,
      extension_minutes: Math.round(params.extensionMinutes),
      area_id: params.areaId || null,
      status,
      registered_by: params.actorUserId,
      registered_by_name: params.actorName,
    })
    .select('*')
    .single();

  if (error) return { success: false as const, error: error.message };
  return { success: true as const, data };
}

export async function buildMonthlyClosureChecklist(supabase: SupabaseClient, operationalPeriod: string) {
  const period = resolveOperationalPeriod(operationalPeriod);
  await reconcileAttendanceRange(supabase, period.periodStart, period.periodEnd).catch(() => 0);

  const [
    { data: closure },
    { data: records },
    { data: leaves },
    { data: letters },
    { data: extensions },
    { data: bonusIncidents },
  ] = await Promise.all([
    supabase
      .from('attendance_monthly_closures')
      .select('*')
      .eq('operational_period', period.operationalPeriod)
      .maybeSingle(),
    supabase
      .from('attendance_records')
      .select('*')
      .gte('operational_date', period.periodStart)
      .lte('operational_date', period.periodEnd),
    supabase
      .from('leaves')
      .select('id, type, status, personnel_id, start_date, end_date')
      .eq('status', 'approved')
      .lte('start_date', period.periodEnd)
      .gte('end_date', period.periodStart),
    supabase
      .from('disciplinary_warning_letters')
      .select('id, status, trigger_type, personnel_id')
      .eq('operational_period', period.operationalPeriod),
    supabase
      .from('service_extensions')
      .select('id, status, extension_minutes, client_name')
      .gte('extension_date', period.periodStart)
      .lte('extension_date', period.periodEnd),
    supabase
      .from('responsibility_bonus_incidents')
      .select('*')
      .eq('operational_period', period.operationalPeriod),
  ]);

  const recs = (records || []) as Array<Record<string, unknown> & {
    personnel_id: string;
    status: string;
    incident_status: string;
    tardiness_minutes: number;
    approved_overtime_minutes: number;
    geofence_status: string;
    early_exit_minutes: number;
    worked_minutes: number;
  }>;

  const checklist = {
    missing_punches_total: recs.filter((r) => ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status)).length,
    missing_punches_unresolved: recs.filter(
      (r) =>
        ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status) &&
        !['admin_resolved', 'dismissed'].includes(r.incident_status)
    ).length,
    absences_total: recs.filter((r) => r.status === 'absent').length,
    tardiness_events: recs.filter((r) => r.tardiness_minutes >= 1).length,
    tardiness_minutes_total: recs.reduce((a, r) => a + Number(r.tardiness_minutes || 0), 0),
    overtime_events: recs.filter((r) => r.approved_overtime_minutes > 0).length,
    overtime_minutes_total: recs.reduce((a, r) => a + Number(r.approved_overtime_minutes || 0), 0),
    outside_geofence_total: recs.filter((r) => r.geofence_status === 'outside_geofence').length,
    early_exits_total: recs.filter((r) => r.early_exit_minutes > 0).length,
    vacations_count: (leaves || []).filter((l: { type: string }) => l.type === 'vacation').length,
    sick_leaves_count: (leaves || []).filter((l: { type: string }) => l.type === 'sick').length,
    other_leaves_count: (leaves || []).filter((l: { type: string }) => !['vacation', 'sick'].includes(l.type)).length,
    warning_letters_total: (letters || []).length,
    warning_letters_pending_signature: (letters || []).filter((w: { status: string }) =>
      ['draft_pdf', 'printed_pending_signature'].includes(w.status)
    ).length,
    service_extensions_total: (extensions || []).length,
    service_extensions_pending: (extensions || []).filter((e: { status: string }) => e.status === 'pending_supervisor').length,
  };

  interface WorkerPayrollAgg {
    personnel_id: string;
    worked_minutes: number;
    tardiness_minutes: number;
    approved_overtime_minutes: number;
    early_exit_minutes: number;
    absences_count: number;
    missing_punches_count: number;
    outside_geofence_count: number;
  }

  const byPerson = new Map<string, WorkerPayrollAgg>();
  for (const r of recs) {
    if (!byPerson.has(r.personnel_id)) {
      byPerson.set(r.personnel_id, {
        personnel_id: r.personnel_id,
        worked_minutes: 0,
        tardiness_minutes: 0,
        approved_overtime_minutes: 0,
        early_exit_minutes: 0,
        absences_count: 0,
        missing_punches_count: 0,
        outside_geofence_count: 0,
      });
    }
    const p = byPerson.get(r.personnel_id)!;
    p.worked_minutes += Number(r.worked_minutes || 0);
    p.tardiness_minutes += Number(r.tardiness_minutes || 0);
    p.approved_overtime_minutes += Number(r.approved_overtime_minutes || 0);
    p.early_exit_minutes += Number(r.early_exit_minutes || 0);
    if (r.status === 'absent') p.absences_count += 1;
    if (['missing_entry', 'missing_exit', 'missing_both'].includes(r.status)) p.missing_punches_count += 1;
    if (r.geofence_status === 'outside_geofence') p.outside_geofence_count += 1;
  }

  return {
    period,
    closure: closure || null,
    checklist,
    payrollSnapshot: {
      operational_period: period.operationalPeriod,
      period_start: period.periodStart,
      period_end: period.periodEnd,
      weeks_count: period.weeksCount,
      generated_at: new Date().toISOString(),
      workers: Array.from(byPerson.values()),
      responsibility_bonus_incidents: bonusIncidents || [],
    },
  };
}

export async function closeMonthlyAttendanceService(
  supabase: SupabaseClient,
  operationalPeriod: string,
  actorUserId: string
) {
  const period = resolveOperationalPeriod(operationalPeriod);
  const { data: settings } = await supabase
    .from('geovictoria_integration_settings')
    .select('auto_warning_letters_enabled')
    .eq('id', 1)
    .maybeSingle();

  if (settings?.auto_warning_letters_enabled === true) {
    await syncDisciplinaryFromAttendance(supabase, {
      operationalPeriod: period.operationalPeriod,
      periodStart: period.periodStart,
      periodEnd: period.periodEnd,
      actorUserId,
    });
  }

  const data = await buildMonthlyClosureChecklist(supabase, operationalPeriod);
  if (data.closure?.status === 'closed') {
    return { success: false as const, error: 'Este período ya se encuentra cerrado.' };
  }

  const { data: saved, error } = await supabase
    .from('attendance_monthly_closures')
    .upsert(
      {
        operational_period: period.operationalPeriod,
        period_start: period.periodStart,
        period_end: period.periodEnd,
        weeks_count: period.weeksCount,
        status: 'closed',
        checklist_snapshot: data.checklist,
        payroll_snapshot: data.payrollSnapshot,
        closed_by: actorUserId,
        closed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'operational_period' }
    )
    .select('*')
    .single();

  if (error) return { success: false as const, error: error.message };

  await supabase.from('attendance_closure_events').insert({
    closure_id: saved.id,
    action: 'closed',
    actor_user_id: actorUserId,
    snapshot: data.checklist,
  });

  return { success: true as const, closure: saved };
}

export async function reopenMonthlyAttendanceService(
  supabase: SupabaseClient,
  operationalPeriod: string,
  reason: string,
  actorUserId: string
) {
  const cleanReason = reason.trim();
  if (!cleanReason) {
    return { success: false as const, error: 'Debe ingresar la justificación para reabrir el cierre mensual.' };
  }

  const { data: existing } = await supabase
    .from('attendance_monthly_closures')
    .select('*')
    .eq('operational_period', operationalPeriod)
    .maybeSingle();

  if (!existing || existing.status !== 'closed') {
    return { success: false as const, error: 'Solo se puede reabrir un período cerrado.' };
  }

  const { data: updated, error } = await supabase
    .from('attendance_monthly_closures')
    .update({
      status: 'reopened',
      reopened_by: actorUserId,
      reopened_at: new Date().toISOString(),
      reopen_reason: cleanReason,
      updated_at: new Date().toISOString(),
    })
    .eq('id', existing.id)
    .select('*')
    .single();

  if (error) return { success: false as const, error: error.message };

  await supabase.from('attendance_closure_events').insert({
    closure_id: existing.id,
    action: 'reopened',
    reason: cleanReason,
    actor_user_id: actorUserId,
    snapshot: existing.checklist_snapshot || {},
  });

  return { success: true as const, closure: updated };
}
