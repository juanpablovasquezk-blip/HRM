import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, format, parseISO } from 'date-fns';
import { resolveOperationalPeriod, getCurrentChileDateStr } from './operational-period';
import { calculateHolidayWorkedBreakdown, type HolidayCalendarEntry } from './holidays';
import { resolveAvailableSupervisors } from './alerts';
import { syncDisciplinaryFromAttendance } from './disciplinary';
import { syncLaborAlertsFromAttendanceService } from './labor-alerts';
import { enqueueAttendanceJustificationGeoVictoriaSync, reconcileAttendanceRange } from '@/lib/geovictoria/sync-engine';
import {
  resolveTardinessTransportAttribution,
  type TransportRequestForAttribution,
} from './transport-attribution';
import {
  sortAttendanceControlRecords,
  computeAttendanceKpis,
  doesClientAllowEarlyExitByDefault,
  getDetectedOvertimeMinutes,
  type AttendanceControlRecord,
  type IncidentClassification,
} from './control-view';

export {
  sortAttendanceControlRecords,
  computeAttendanceKpis,
  matchesAttendanceBucket,
  filterAttendanceBaseRecords,
  getDetectedOvertimeMinutes,
  isLateJustifiedRecord,
  doesClientAllowEarlyExitByDefault,
  type AttendanceControlRecord,
  type AttendanceKpiBucket,
  type IncidentClassification,
} from './control-view';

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
      personnel:personnel(id, first_name, last_name_father, last_name_mother, rut, corporate_phone, company_id, requires_transport),
      shift:shifts(id, name, start_time, end_time, geov, duration_hours, requires_transport),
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

  const holidayWindowStart = format(addDays(parseISO(startDate), -1), 'yyyy-MM-dd');
  const holidayWindowEnd = format(addDays(parseISO(endDate), 1), 'yyyy-MM-dd');

  const [
    { data: records, error },
    { data: pendingAlerts },
    { data: extensions },
    { data: transportReqs },
    { data: holidays },
    { data: companies },
    { data: areas },
    { data: positions },
    { data: shifts },
    { data: clients },
    { data: services },
    { data: sysSettings },
  ] = await Promise.all([
    query,
    supabase
      .from('attendance_alerts')
      .select(`
        *,
        recipient:personnel!attendance_alerts_recipient_personnel_id_fkey(first_name, last_name_father),
        attendance_record:attendance_records(
          operational_date,
          scheduled_start_at,
          personnel:personnel(first_name, last_name_father),
          company:companies(name),
          area:areas(name),
          client:attendance_clients(name),
          service:attendance_services(name)
        )
      `)
      .order('created_at', { ascending: false })
      .limit(100),
    supabase
      .from('service_extensions')
      .select('*')
      .gte('extension_date', startDate)
      .lte('extension_date', endDate)
      .order('extension_date', { ascending: false }),
    supabase
      .from('transport_requests')
      .select('id, assignment_id, personnel_id, date, type, transport_type, status, observations')
      .gte('date', startDate)
      .lte('date', endDate)
      .in('type', ['ENTRADA', 'INGRESO'])
      .neq('status', 'CANCELADO'),
    supabase
      .from('chile_national_holidays')
      .select('*')
      .gte('date', holidayWindowStart)
      .lte('date', holidayWindowEnd),
    supabase.from('companies').select('id, name').order('name'),
    supabase.from('areas').select('id, name').order('name'),
    supabase.from('positions').select('id, name, area_id').order('name'),
    supabase.from('shifts').select('id, name, start_time, end_time').order('start_time'),
    supabase.from('attendance_clients').select('*').order('name'),
    supabase.from('attendance_services').select('*').order('name'),
    supabase
      .from('system_settings')
      .select('daily_report_extension_tolerance_minutes')
      .limit(1)
      .maybeSingle(),
  ]);

  if (error) throw new Error(error.message);

  const activeHolidays = ((holidays || []) as HolidayCalendarEntry[]).filter((h) => h.is_active !== false);

  type TransportReqRow = TransportRequestForAttribution & { date?: string | null };
  const trListByAsg = new Map<string, TransportReqRow[]>();
  const trListByPersonDate = new Map<string, TransportReqRow[]>();
  const driverIdsByDate = new Map<string, Set<string>>();
  for (const tr of (transportReqs || []) as TransportReqRow[]) {
    if (tr.assignment_id) {
      const arr = trListByAsg.get(tr.assignment_id) || [];
      arr.push(tr);
      trListByAsg.set(tr.assignment_id, arr);
    }
    if (tr.personnel_id && tr.date) {
      const k = `${tr.personnel_id}|${tr.date}`;
      const arr = trListByPersonDate.get(k) || [];
      arr.push(tr);
      trListByPersonDate.set(k, arr);
    }
    if (String(tr.transport_type || '').toUpperCase().trim() === 'COLEGA' && tr.date && tr.observations) {
      const m = String(tr.observations).match(/DRIVER_ID:([0-9a-f-]+)/i);
      if (m) {
        if (!driverIdsByDate.has(tr.date)) driverIdsByDate.set(tr.date, new Set());
        driverIdsByDate.get(tr.date)!.add(m[1]);
      }
    }
  }

  const enrichedRecords = ((records || []) as unknown as AttendanceControlRecord[]).map((r) => {
    const asgTrs = trListByAsg.get(r.shift_assignment_id) || [];
    const personDateTrs = trListByPersonDate.get(`${r.personnel_id}|${r.operational_date}`) || [];
    const combinedTrs = asgTrs.length > 0 ? asgTrs : personDateTrs;
    const isDriverInColleaguePickups = Boolean(
      driverIdsByDate.get(r.operational_date)?.has(r.personnel_id)
    );
    const shiftObj = r.shift as { requires_transport?: boolean | null } | null | undefined;
    const attr = resolveTardinessTransportAttribution({
      shiftRequiresTransport: shiftObj?.requires_transport ?? null,
      personnelRequiresTransport: r.personnel?.requires_transport ?? null,
      transportRequests: combinedTrs,
      isDriverInColleaguePickups,
      existingIncidentType: r.incident_type,
      existingIncidentStatus: r.incident_status,
      existingAutoComment: r.auto_comment,
      existingIncidentNotes: r.incident_notes,
    });
    const transport_modality: 'coordinated' | 'own_or_none' | 'unknown' =
      attr.decision === 'transport_justified'
        ? 'coordinated'
        : attr.decision === 'attributable'
        ? 'own_or_none'
        : 'unknown';
    const transport_detail: string | null = `${attr.modalityLabel} · ${attr.statusLabel}`;

    const holidayCalc = calculateHolidayWorkedBreakdown({
      actualEntryAt: r.actual_entry_at,
      actualExitAt: r.actual_exit_at,
      scheduledEndAt: r.scheduled_end_at,
      breakMinutes: r.break_minutes,
      status: r.status,
      holidays: activeHolidays,
      ordinaryDetectedOvertimeMinutes: getDetectedOvertimeMinutes(r),
    });

    return {
      ...r,
      transport_modality,
      transport_detail,
      holiday_worked_minutes: holidayCalc.holidayWorkedMinutes,
      ordinary_overtime_minutes: holidayCalc.ordinaryOvertimeMinutes,
      holiday_names: holidayCalc.holidayNames,
      holiday_break_review_required: holidayCalc.holidayBreakReviewRequired,
      holiday_benefit_concept: holidayCalc.holidayBenefitConcept,
    };
  });

  const allRecords = sortAttendanceControlRecords(enrichedRecords);
  const kpis = {
    ...computeAttendanceKpis(allRecords, (extensions || []) as Array<{ extension_minutes?: number | null }>),
    pendingAlerts: (pendingAlerts || []).length,
  };

  return {
    startDate,
    endDate,
    records: allRecords,
    kpis,
    pendingAlerts: pendingAlerts || [],
    extensions: extensions || [],
    extensionToleranceMinutes: Number(
      (sysSettings as { daily_report_extension_tolerance_minutes?: number | null } | null)
        ?.daily_report_extension_tolerance_minutes ?? 30
    ),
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
    .select('operational_date, status, incident_type, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, early_exit_authorized')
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
  const nowIso = new Date().toISOString();

  const updates: Record<string, unknown> = {
    incident_type: params.incidentType,
    incident_status: nextStatus,
    incident_notes: params.notes?.trim() || null,
    incident_updated_by: params.actorUserId,
    incident_updated_at: nowIso,
    updated_at: nowIso,
  };

  if (curr.incident_type && curr.incident_type !== params.incidentType) {
    updates.reclassified_from = curr.incident_type;
    updates.reclassified_reason = params.notes?.trim() || `Reclasificación a ${params.incidentType}`;
    updates.reclassified_at = nowIso;
    updates.reclassified_by = params.actorUserId;
  }

  if (
    params.incidentType === 'unexcused_no_notice' ||
    params.incidentType === 'justified_absence' ||
    params.incidentType === 'called_sick' ||
    params.incidentType === 'medical_attention_receipt'
  ) {
    updates.status = 'absent';
  }

  if (params.incidentType === 'called_sick' || params.incidentType === 'medical_attention_receipt') {
    updates.sick_notice_at = nowIso;
    updates.sick_notice_received_by = params.actorUserId;
    updates.sick_notice_notes = params.notes?.trim() || null;
    updates.sick_proof_type =
      params.incidentType === 'medical_attention_receipt' ? 'medical_attention_receipt' : 'unbacked_notice';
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

  // Conectar evaluación automática de alertas laborales Art. 160 N.º 3 CT al clasificar incidencias
  try {
    const monthStart = `${curr.operational_date.slice(0, 7)}-01`;
    const [y, m] = curr.operational_date.slice(0, 7).split('-').map(Number);
    const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    await syncLaborAlertsFromAttendanceService(supabase, {
      startDate: monthStart,
      endDate: monthEnd,
    });
  } catch {
    // Non-blocking operational alert sync
  }

  return { success: true as const };
}

export async function validateTardinessService(
  supabase: SupabaseClient,
  params: {
    recordId: string;
    decision: 'pending' | 'attributable' | 'transport' | 'other';
    notes?: string;
    actorUserId: string;
    actorRole: string;
  }
) {
  if (!['ADMIN', 'HR', 'SUPERVISOR'].includes(params.actorRole)) {
    return { success: false as const, error: 'Rol no autorizado para validar atrasos.' };
  }

  const { data: curr } = await supabase
    .from('attendance_records')
    .select('operational_date, status, incident_type, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, early_exit_authorized')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!curr) return { success: false as const, error: 'Registro de asistencia no encontrado.' };
  if (await isOperationalDateClosed(supabase, curr.operational_date)) {
    return { success: false as const, error: 'El período operacional ya se encuentra cerrado.' };
  }

  const rawLate = Math.max(Number(curr.raw_tardiness_minutes || 0), Number(curr.tardiness_minutes || 0));
  const nowIso = new Date().toISOString();
  const baseExitStatus = Number(curr.early_exit_minutes || 0) > 0 && !curr.early_exit_authorized ? 'early_exit' : 'present';

  let updates: Record<string, unknown>;
  let gvSyncAction: 'upsert' | 'delete' | null = null;

  if (params.decision === 'pending') {
    updates = {
      tardiness_minutes: rawLate,
      raw_tardiness_minutes: rawLate,
      status: rawLate >= 1 ? 'late' : baseExitStatus,
      incident_type: null,
      incident_status: 'none',
      auto_comment: null,
      incident_notes: params.notes?.trim() || null,
      incident_updated_by: params.actorUserId,
      incident_updated_at: nowIso,
      updated_at: nowIso,
    };
    gvSyncAction = 'delete';
  } else if (params.decision === 'attributable') {
    updates = {
      tardiness_minutes: rawLate,
      raw_tardiness_minutes: rawLate,
      status: rawLate >= 1 ? 'late' : baseExitStatus,
      incident_type: 'pending_confirmation',
      incident_status: 'admin_resolved',
      auto_comment: 'ATRASO VALIDADO ATRIBUIBLE',
      incident_notes: params.notes?.trim() || 'Validado atribuible al trabajador',
      incident_updated_by: params.actorUserId,
      incident_updated_at: nowIso,
      updated_at: nowIso,
    };
    gvSyncAction = 'delete';
  } else if (params.decision === 'transport') {
    updates = {
      tardiness_minutes: 0,
      raw_tardiness_minutes: rawLate,
      status: baseExitStatus,
      incident_type: 'transport_delay',
      incident_status: 'admin_resolved',
      auto_comment: 'ATRASO JUSTIFICADO POR TRANSPORTE',
      incident_notes: params.notes?.trim() || 'Atraso atribuible a transporte coordinado por Minerquim',
      incident_updated_by: params.actorUserId,
      incident_updated_at: nowIso,
      updated_at: nowIso,
    };
    gvSyncAction = 'upsert';
  } else {
    updates = {
      tardiness_minutes: 0,
      raw_tardiness_minutes: rawLate,
      status: baseExitStatus,
      incident_type: 'justified_absence',
      incident_status: 'admin_resolved',
      auto_comment: 'ATRASO JUSTIFICADO POR OTRO MOTIVO',
      incident_notes: params.notes?.trim() || 'Atraso justificado por otro motivo',
      incident_updated_by: params.actorUserId,
      incident_updated_at: nowIso,
      updated_at: nowIso,
    };
    gvSyncAction = 'upsert';
  }

  const { error } = await supabase.from('attendance_records').update(updates).eq('id', params.recordId);
  if (error) return { success: false as const, error: error.message };

  let gvSync: { queued: boolean; reason?: string } = { queued: false, reason: 'not_applicable' };
  if (gvSyncAction) {
    gvSync = await enqueueAttendanceJustificationGeoVictoriaSync(supabase, {
      attendanceRecordId: params.recordId,
      kind: 'tardiness_justified',
      action: gvSyncAction,
      actorUserId: params.actorUserId,
    });
  }

  return { success: true as const, gvSync };
}

export async function authorizeEarlyExitService(
  supabase: SupabaseClient,
  params: {
    recordId: string;
    authorized: boolean;
    reason: string;
    actorUserId: string;
    actorRole: string;
  }
) {
  if (!['ADMIN', 'HR', 'SUPERVISOR'].includes(params.actorRole)) {
    return { success: false as const, error: 'Rol no autorizado para autorizar salidas anticipadas.' };
  }
  const cleanReason = (params.reason || '').trim();
  if (params.authorized && !cleanReason) {
    return { success: false as const, error: 'Debe indicar el motivo o término de operación.' };
  }

  const { data: curr } = await supabase
    .from('attendance_records')
    .select('operational_date, status, tardiness_minutes, early_exit_minutes')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!curr) return { success: false as const, error: 'Registro no encontrado.' };
  if (await isOperationalDateClosed(supabase, curr.operational_date)) {
    return { success: false as const, error: 'El período operacional ya se encuentra cerrado.' };
  }

  const nextStatus = params.authorized
    ? Number(curr.tardiness_minutes || 0) >= 1
      ? 'late'
      : 'present'
    : Number(curr.early_exit_minutes || 0) > 0
    ? 'early_exit'
    : curr.status;

  const { error } = await supabase
    .from('attendance_records')
    .update({
      early_exit_authorized: params.authorized,
      status: nextStatus,
      incident_status: params.authorized ? 'admin_resolved' : 'none',
      incident_notes: cleanReason || null,
      incident_updated_by: params.actorUserId,
      incident_updated_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', params.recordId);

  if (error) return { success: false as const, error: error.message };

  const gvSync = await enqueueAttendanceJustificationGeoVictoriaSync(supabase, {
    attendanceRecordId: params.recordId,
    kind: 'early_exit_authorized',
    action: params.authorized ? 'upsert' : 'delete',
    actorUserId: params.actorUserId,
  });

  return { success: true as const, gvSync };
}

export async function seedDefaultClientPoliciesService(supabase: SupabaseClient) {
  const defaults = [
    { clientName: 'BLUE EXPRESS', serviceName: 'OPERACIÓN GENERAL', allowEarlyExit: true },
    { clientName: 'DHL', serviceName: 'OPERACIÓN GENERAL', allowEarlyExit: true },
  ];
  for (const d of defaults) {
    const { data: clientRow, error: cErr } = await supabase
      .from('attendance_clients')
      .upsert({ name: d.clientName, is_active: true }, { onConflict: 'name' })
      .select('id')
      .single();
    if (cErr || !clientRow) return { success: false as const, error: cErr?.message || 'Error creando cliente base' };
    const { error: sErr } = await supabase.from('attendance_services').upsert(
      {
        client_id: clientRow.id,
        name: d.serviceName,
        allow_early_exit: d.allowEarlyExit || doesClientAllowEarlyExitByDefault(d.clientName),
        allowed_marking_modality: 'mixed',
        is_active: true,
      },
      { onConflict: 'client_id,name' }
    );
    if (sErr) return { success: false as const, error: sErr.message };
  }
  return { success: true as const };
}

export async function toggleServicePolicyActiveService(
  supabase: SupabaseClient,
  params: { serviceId: string; isActive: boolean }
) {
  const { error } = await supabase
    .from('attendance_services')
    .update({ is_active: params.isActive, updated_at: new Date().toISOString() })
    .eq('id', params.serviceId);
  if (error) return { success: false as const, error: error.message };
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
    observation?: string;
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
  const cleanObs = params.observation?.trim() || null;

  const basePayload = {
    client_id: params.clientId || null,
    client_name: cleanClient,
    extension_date: params.extensionDate,
    extension_minutes: Math.round(params.extensionMinutes),
    area_id: params.areaId || null,
    status,
    registered_by: params.actorUserId,
    registered_by_name: params.actorName,
  };

  let { data, error } = await supabase
    .from('service_extensions')
    .insert(cleanObs ? { ...basePayload, observation: cleanObs } : basePayload)
    .select('*')
    .single();

  if (error && cleanObs && error.message.includes('observation')) {
    ({ data, error } = await supabase.from('service_extensions').insert(basePayload).select('*').single());
  }

  if (error) return { success: false as const, error: error.message };
  return { success: true as const, data };
}

export async function rectifyServiceExtensionService(
  supabase: SupabaseClient,
  params: {
    extensionId: string;
    extensionMinutes: number;
    observation?: string;
    reason: string;
    actorUserId: string;
  }
) {
  const cleanReason = (params.reason || '').trim();
  if (!cleanReason || !Number.isFinite(params.extensionMinutes) || params.extensionMinutes <= 0) {
    return { success: false as const, error: 'Tiempo válido (>0) y motivo de rectificación son obligatorios.' };
  }
  const { error } = await supabase
    .from('service_extensions')
    .update({
      extension_minutes: Math.round(params.extensionMinutes),
      observation: params.observation?.trim() || null,
      status: 'rectified',
      rectified_by: params.actorUserId,
      rectified_at: new Date().toISOString(),
      rectification_reason: cleanReason,
    })
    .eq('id', params.extensionId);
  if (error) return { success: false as const, error: error.message };
  return { success: true as const };
}

export async function annulServiceExtensionService(
  supabase: SupabaseClient,
  params: {
    extensionId: string;
    reason: string;
    actorUserId: string;
  }
) {
  const cleanReason = (params.reason || '').trim();
  if (!cleanReason) {
    return { success: false as const, error: 'El motivo de anulación es obligatorio.' };
  }
  const { error } = await supabase
    .from('service_extensions')
    .update({
      status: 'annulled',
      annulled_by: params.actorUserId,
      annulled_at: new Date().toISOString(),
      annulment_reason: cleanReason,
    })
    .eq('id', params.extensionId);
  if (error) return { success: false as const, error: error.message };
  return { success: true as const };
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
