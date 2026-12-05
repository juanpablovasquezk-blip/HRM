import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, format, parseISO } from 'date-fns';
import { resolveOperationalPeriod, getCurrentChileDateStr, chileLocalToUtcDate } from './operational-period';
import { calculateOperationalAttendance, type CandidatePunch } from './calculator';
import { type HolidayCalendarEntry } from './holidays';
import { loadPositionPoliciesService, resolvePositionPolicy } from './position-policies';
import { buildExtensionsIndex, resolveEffectiveAttendanceRecord } from './effective-resolution';
import { resolveAvailableSupervisors } from './alerts';
import { syncDisciplinaryFromAttendance } from './disciplinary';
import { syncLaborAlertsFromAttendanceService } from './labor-alerts';
import {
  assertSupervisorManagementWindow,
  assertSupervisorNotSelf,
  getApprovedMedicalLeaveOnDate,
  resolveActorPersonnelId,
} from './guards';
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
      service:attendance_services(id, name, allow_early_exit, allowed_marking_modality),
      shift_assignment:shift_assignments(id, status, is_published)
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
    { data: approvedSickLeaves },
    { data: earlyExitAuthorizations },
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
    supabase
      .from('leaves')
      .select('id, personnel_id, type, start_date, end_date')
      .eq('status', 'approved')
      .lte('start_date', endDate)
      .gte('end_date', startDate),
    supabase
      .from('early_exit_authorizations')
      .select('*, personnel:personnel(id, first_name, last_name_father, rut)')
      .gte('authorization_date', startDate)
      .lte('authorization_date', endDate)
      .order('created_at', { ascending: false }),
  ]);

  if (error) throw new Error(error.message);

  const [activeHolidays, positionPolicies] = [
    ((holidays || []) as HolidayCalendarEntry[]).filter((h) => h.is_active !== false),
    await loadPositionPoliciesService(supabase),
  ];
  const extensionToleranceMinutes = Number(
    (sysSettings as { daily_report_extension_tolerance_minutes?: number | null } | null)
      ?.daily_report_extension_tolerance_minutes ?? 30
  );
  const extensionsIndex = buildExtensionsIndex(
    (extensions || []) as Array<{
      extension_date?: string | null;
      client_name?: string | null;
      shift_id?: string | null;
      extension_minutes?: number | null;
      status?: string | null;
    }>
  );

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

    const approvedLeavesList = (approvedSickLeaves || []) as Array<{
      id: string;
      personnel_id: string;
      type?: string | null;
      start_date: string;
      end_date: string;
    }>;
    const eff = resolveEffectiveAttendanceRecord({
      record: r as unknown as Parameters<typeof resolveEffectiveAttendanceRecord>[0]['record'],
      approvedLeaves: approvedLeavesList,
      holidays: activeHolidays,
      positionPolicies,
      extensionsIndex,
      extensionToleranceMinutes,
    });
    const hasScheduledLeaveConflict =
      eff.isApprovedMedicalLeave && Boolean(r.shift_assignment_id) && !eff.isAssignmentCancelled && r.status !== 'absent' && r.status !== 'leave';

    return {
      ...r,
      approved_leave: eff.isCoveredByApprovedLeave,
      approved_leave_type: eff.approvedLeaveType,
      approved_medical_leave: eff.isApprovedMedicalLeave,
      approved_medical_leave_id: eff.approvedLeaveId,
      assignment_cancelled: eff.isAssignmentCancelled,
      has_real_punches_during_leave: eff.hasRealPunchesDuringLeave,
      has_scheduled_leave_conflict: hasScheduledLeaveConflict,
      excluded_from_habitual: eff.excludedFromHabitual,
      effective_status: eff.effectiveStatus,
      is_operational_presence: eff.isOperationalPresence,
      pending_tardiness_minutes: eff.pendingTardinessMinutes,
      has_pending_omission: eff.hasPendingOmission,
      ordinary_overtime_detected_minutes: eff.ordinaryOvertimeDetectedMinutes,
      ordinary_overtime_authorized_minutes: eff.ordinaryOvertimeAuthorizedMinutes,
      ordinary_overtime_non_authorized_minutes: eff.ordinaryOvertimeNonAuthorizedMinutes,
      ordinary_overtime_pending_minutes: eff.ordinaryOvertimePendingMinutes,
      effective_overtime_validation_status: eff.overtimeValidationStatus,
      overtime_resolution_reason: eff.overtimeResolutionReason,
      transport_modality,
      transport_detail,
      holiday_worked_minutes: eff.holidayWorkedMinutes,
      ordinary_overtime_minutes: eff.ordinaryOvertimeDetectedMinutes,
      holiday_names: eff.holidayNames,
      holiday_break_review_required: eff.holidayBreakReviewRequired,
      holiday_benefit_concept: eff.holidayBenefitConcept,
    };
  });

  const sortedAll = sortAttendanceControlRecords(enrichedRecords);
  const habitualRecords = sortedAll.filter(
    (r) => !(r as AttendanceControlRecord & { excluded_from_habitual?: boolean }).excluded_from_habitual
  );
  const approvedLeaveRecords = sortedAll.filter(
    (r) => Boolean((r as AttendanceControlRecord & { approved_leave?: boolean }).approved_leave) || r.status === 'leave'
  );
  const kpis = {
    ...computeAttendanceKpis(habitualRecords, (extensions || []) as Array<{ extension_minutes?: number | null }>),
    pendingAlerts: (pendingAlerts || []).length,
  };

  const shiftById = new Map(
    ((shifts || []) as Array<{ id: string; name: string; start_time?: string | null; end_time?: string | null }>).map((s) => [s.id, s])
  );
  const enrichedExtensions = (extensions || []).map((ext) => {
    const e = ext as {
      id: string;
      client_name: string;
      shift_id?: string | null;
      shift_name?: string | null;
      extension_date: string;
      extension_minutes: number;
      observation?: string | null;
      status: string;
      registered_by_name: string | null;
      created_at: string;
    };
    const sh = e.shift_id ? shiftById.get(String(e.shift_id)) : undefined;
    const shiftTime = sh?.start_time ? `${String(sh.start_time).slice(0, 5)}–${String(sh.end_time || '').slice(0, 5)}` : null;
    return {
      ...e,
      shift_name: e.shift_name || sh?.name || null,
      shift_time_range: shiftTime,
    };
  });
  const enrichedEarlyExits = (earlyExitAuthorizations || []).map((ee) => {
    const row = ee as {
      id: string;
      mode: 'collective' | 'individual';
      client_name?: string | null;
      shift_id?: string | null;
      shift_name?: string | null;
      personnel_id?: string | null;
      personnel?: { id: string; first_name: string; last_name_father: string; rut: string } | null;
      authorization_date: string;
      authorized_minutes: number;
      all_minutes?: boolean;
      reason?: string | null;
      observations?: string | null;
      created_at: string;
    };
    const sh = row.shift_id ? shiftById.get(String(row.shift_id)) : undefined;
    const shiftTime = sh?.start_time ? `${String(sh.start_time).slice(0, 5)}–${String(sh.end_time || '').slice(0, 5)}` : null;
    return {
      ...row,
      shift_name: row.shift_name || sh?.name || null,
      shift_time_range: shiftTime,
    };
  });

  return {
    startDate,
    endDate,
    records: habitualRecords,
    approvedLeaveRecords,
    kpis,
    pendingAlerts: pendingAlerts || [],
    extensions: enrichedExtensions,
    earlyExitAuthorizations: enrichedEarlyExits,
    extensionToleranceMinutes,
    positionPolicies,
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
    .select('personnel_id, operational_date, scheduled_end_at, status, incident_type, incident_status, tardiness_minutes, raw_tardiness_minutes, early_exit_minutes, early_exit_authorized')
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

  const win = assertSupervisorManagementWindow({
    actorRole: params.actorRole,
    operationalDate: curr.operational_date,
    scheduledEndAt: curr.scheduled_end_at,
  });
  if (!win.ok) return { success: false as const, error: win.error };

  if (params.actorRole === 'SUPERVISOR' && curr.incident_status === 'admin_resolved') {
    return {
      success: false as const,
      error: 'Esta incidencia ya fue resuelta definitivamente por ADMIN o RRHH y no puede ser modificada por supervisor.',
    };
  }

  if (params.actorRole === 'SUPERVISOR') {
    const actorPersonnelId = await resolveActorPersonnelId(supabase, params.actorUserId);
    const favorableTypes: IncidentClassification[] = [
      'attended_no_punch',
      'medical_attention_receipt',
      'justified_absence',
      'device_or_system_failure',
      'transport_delay',
      'authorized_tardiness',
    ];
    if (favorableTypes.includes(params.incidentType)) {
      const notSelf = assertSupervisorNotSelf({
        actorRole: params.actorRole,
        actorPersonnelId,
        targetPersonnelId: curr.personnel_id,
      });
      if (!notSelf.ok) return { success: false as const, error: notSelf.error };
    }
  }

  const sickLeave = await getApprovedMedicalLeaveOnDate(supabase, curr.personnel_id, curr.operational_date);
  if (sickLeave.hasLeave) {
    return {
      success: false as const,
      error: 'Trabajador con licencia médica aprobada vigente. Las incidencias cubiertas se regularizan automáticamente.',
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

  if (curr.incident_type && (curr.incident_type !== params.incidentType || params.incidentType === 'attended_no_punch')) {
    updates.reclassified_from = curr.incident_type;
    updates.reclassified_reason =
      curr.incident_type === params.incidentType
        ? 'Regularización de jornada completa sobre clasificación previa'
        : params.notes?.trim() || `Reclasificación a ${params.incidentType}`;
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
  } else if (params.incidentType === 'authorized_tardiness') {
    const rawLate = Math.max(Number(curr.raw_tardiness_minutes || 0), Number(curr.tardiness_minutes || 0));
    updates.raw_tardiness_minutes = rawLate;
    updates.tardiness_minutes = 0;
    updates.authorized_tardiness_minutes = rawLate;
    updates.tardiness_authorized_by = params.actorUserId;
    updates.tardiness_authorized_at = nowIso;
    updates.tardiness_authorization_reason = params.notes?.trim() || 'Atraso autorizado';
    updates.auto_comment = 'ATRASO AUTORIZADO';
    if (curr.status === 'late') {
      updates.status = Number(curr.early_exit_minutes || 0) > 0 && !curr.early_exit_authorized ? 'early_exit' : 'present';
    }
  }

  if (params.incidentType === 'attended_no_punch' && params.notes) {
    const matchHor = /\[HORARIO_ACREDITADO:(\d{2}:\d{2})-(\d{2}:\d{2})\]/.exec(params.notes);
    if (matchHor) {
      const { data: fullRec } = await supabase
        .from('attendance_records')
        .select('actual_entry_at, actual_exit_at, break_minutes, crosses_midnight, shift:shifts(start_time, end_time, duration_hours)')
        .eq('id', params.recordId)
        .maybeSingle();
      const shObj = Array.isArray(fullRec?.shift) ? fullRec?.shift[0] : fullRec?.shift;
      const startHHmm = shObj?.start_time ? String(shObj.start_time).slice(0, 5) : null;
      const entryIso = chileLocalToUtcDate(curr.operational_date, `${matchHor[1]}:00`).toISOString();
      const exitDate =
        fullRec?.crosses_midnight || (startHHmm && matchHor[2] < startHHmm) || matchHor[2] < matchHor[1]
          ? format(addDays(parseISO(curr.operational_date), 1), 'yyyy-MM-dd')
          : curr.operational_date;
      const exitIso = chileLocalToUtcDate(exitDate, `${matchHor[2]}:00`).toISOString();

      if (!fullRec?.actual_entry_at) {
        updates.rectified_entry_at = entryIso;
        updates.entry_interpretation_status = 'correct';
      }
      if (!fullRec?.actual_exit_at) {
        updates.rectified_exit_at = exitIso;
        updates.exit_interpretation_status = 'correct';
      }
      updates.regularization_status = 'pending_gv';
      updates.rectified_by = params.actorUserId;
      updates.rectified_at = nowIso;
      updates.rectification_reason = params.notes.trim();

      const calcEntryDate = fullRec?.actual_entry_at ? new Date(String(fullRec.actual_entry_at)) : new Date(entryIso);
      const calcExitDate = fullRec?.actual_exit_at ? new Date(String(fullRec.actual_exit_at)) : new Date(exitIso);

      if (shObj?.start_time && shObj?.end_time) {
        const calc = calculateOperationalAttendance({
          operationalDate: curr.operational_date,
          startTime: String(shObj.start_time),
          endTime: String(shObj.end_time),
          now: new Date(Math.max(Date.now(), calcExitDate.getTime() + 60_000)),
          isDayOff: false,
          hasApprovedLeave: false,
          syncHealthy: true,
          punches: [
            { id: 'rec_in', punch_at: calcEntryDate, punch_type: 'entry', origin: fullRec?.actual_entry_at ? 'GV' : 'HRM_RECTIFIED', modality: 'web', box_sn: null, geofence_raw_status: 'ok', is_regularized: true },
            { id: 'rec_out', punch_at: calcExitDate, punch_type: 'exit', origin: fullRec?.actual_exit_at ? 'GV' : 'HRM_RECTIFIED', modality: 'web', box_sn: null, geofence_raw_status: 'ok', is_regularized: true },
          ],
          policy: {
            allowEarlyOvertime: false,
            allowPostOvertime: true,
            serviceAllowEarlyExit: false,
            allowedMarkingModality: 'mixed',
            authorizedBoxSns: [],
            breakMinutes: Number(fullRec?.break_minutes || 0) || (shObj.duration_hours ? Math.max(0, 540 - Number(shObj.duration_hours) * 60) : 60),
            missingEntryAlertMinutes: 10,
            missingExitAlertMinutes: 15,
          },
        });
        updates.status = calc.status;
        updates.worked_minutes = calc.workedMinutes;
        updates.raw_tardiness_minutes = calc.tardinessMinutes;
        updates.tardiness_minutes = calc.tardinessMinutes;
        updates.early_exit_minutes = calc.earlyExitMinutes;
        updates.post_exit_overtime_minutes = calc.postExitOvertimeMinutes;
        updates.early_overtime_minutes = calc.earlyOvertimeMinutes;
      }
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
    decision: 'pending' | 'attributable' | 'transport' | 'authorized' | 'other';
    authorizedMinutes?: number;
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
    .select('personnel_id, operational_date, scheduled_end_at, status, incident_type, incident_status, tardiness_minutes, raw_tardiness_minutes, authorized_tardiness_minutes, tardiness_authorization_history, early_exit_minutes, early_exit_authorized')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!curr) return { success: false as const, error: 'Registro de asistencia no encontrado.' };
  if (await isOperationalDateClosed(supabase, curr.operational_date)) {
    return { success: false as const, error: 'El período operacional ya se encuentra cerrado.' };
  }
  const win = assertSupervisorManagementWindow({
    actorRole: params.actorRole,
    operationalDate: curr.operational_date,
    scheduledEndAt: curr.scheduled_end_at,
  });
  if (!win.ok) return { success: false as const, error: win.error };

  if (params.actorRole === 'SUPERVISOR' && curr.incident_status === 'admin_resolved') {
    return {
      success: false as const,
      error: 'Atraso ya resuelto definitivamente por ADMIN o RRHH.',
    };
  }
  if (params.actorRole === 'SUPERVISOR' && params.decision !== 'pending') {
    const actorPersonnelId = await resolveActorPersonnelId(supabase, params.actorUserId);
    const notSelf = assertSupervisorNotSelf({
      actorRole: params.actorRole,
      actorPersonnelId,
      targetPersonnelId: curr.personnel_id,
    });
    if (!notSelf.ok) return { success: false as const, error: notSelf.error };
  }

  const sickLeave = await getApprovedMedicalLeaveOnDate(supabase, curr.personnel_id, curr.operational_date);
  if (sickLeave.hasLeave) {
    return {
      success: false as const,
      error: 'Trabajador con licencia médica aprobada vigente; no corresponde validar atrasos.',
    };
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
      authorized_tardiness_minutes: 0,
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
  } else if (params.decision === 'authorized') {
    const requestedAuth = params.authorizedMinutes !== undefined ? Number(params.authorizedMinutes) : rawLate;
    const authMins = Math.min(rawLate, Math.max(0, Math.round(Number.isFinite(requestedAuth) ? requestedAuth : rawLate)));
    const unauthorizedMins = Math.max(0, rawLate - authMins);
    const prevHist = Array.isArray((curr as { tardiness_authorization_history?: unknown }).tardiness_authorization_history)
      ? ((curr as { tardiness_authorization_history: unknown[] }).tardiness_authorization_history)
      : [];
    const nextHist = [
      ...prevHist,
      {
        at: nowIso,
        by: params.actorUserId,
        role: params.actorRole,
        detected_minutes: rawLate,
        authorized_minutes: authMins,
        unauthorized_minutes: unauthorizedMins,
        reason: params.notes?.trim() || 'Atraso autorizado',
      },
    ];
    updates = {
      tardiness_minutes: unauthorizedMins,
      raw_tardiness_minutes: rawLate,
      authorized_tardiness_minutes: authMins,
      tardiness_authorized_by: params.actorUserId,
      tardiness_authorized_at: nowIso,
      tardiness_authorization_reason: params.notes?.trim() || 'Atraso autorizado',
      tardiness_authorization_history: nextHist,
      status: unauthorizedMins >= 1 ? 'late' : baseExitStatus,
      incident_type: 'authorized_tardiness',
      incident_status:
        unauthorizedMins === 0
          ? params.actorRole === 'SUPERVISOR'
            ? 'supervisor_reviewed'
            : 'admin_resolved'
          : 'none',
      auto_comment: unauthorizedMins === 0 ? 'ATRASO AUTORIZADO' : `ATRASO AUTORIZADO PARCIAL (${authMins}m)`,
      incident_notes: params.notes?.trim() || 'Atraso autorizado',
      incident_updated_by: params.actorUserId,
      incident_updated_at: nowIso,
      updated_at: nowIso,
    };
    gvSyncAction = null; // Nunca genera marcaciones ni envíos a GeoVictoria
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

  // Si la autorización de atraso deja los minutos no autorizados bajo umbral reglamentario, anular propuestas pendientes derivadas (sin tocar entregadas/firmadas)
  const { data: gvCfg } = await supabase
    .from('geovictoria_integration_settings')
    .select('tardiness_warning_threshold_minutes')
    .eq('id', 1)
    .maybeSingle();
  const tardinessThreshold = Math.max(1, Number(gvCfg?.tardiness_warning_threshold_minutes ?? 25));
  if (params.decision === 'authorized' && Number(updates.tardiness_minutes || 0) < tardinessThreshold) {
    const { data: draftLetters } = await supabase
      .from('disciplinary_warning_letters')
      .select('id')
      .eq('personnel_id', curr.personnel_id)
      .eq('trigger_type', 'tardiness_threshold')
      .eq('status', 'draft_pdf')
      .contains('event_dates', [{ attendance_record_id: params.recordId }]);

    for (const dl of (draftLetters || []) as Array<{ id: string }>) {
      await supabase
        .from('disciplinary_warning_letters')
        .update({
          status: 'annulled',
          annulled_by: params.actorUserId,
          annulled_at: nowIso,
          annulled_reason: 'Regularización automática: atraso autorizado bajo umbral reglamentario.',
          updated_at: nowIso,
        })
        .eq('id', dl.id);
    }
  }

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
    .select('personnel_id, operational_date, scheduled_end_at, status, incident_status, tardiness_minutes, early_exit_minutes')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!curr) return { success: false as const, error: 'Registro no encontrado.' };
  if (await isOperationalDateClosed(supabase, curr.operational_date)) {
    return { success: false as const, error: 'El período operacional ya se encuentra cerrado.' };
  }
  const win = assertSupervisorManagementWindow({
    actorRole: params.actorRole,
    operationalDate: curr.operational_date,
    scheduledEndAt: curr.scheduled_end_at,
  });
  if (!win.ok) return { success: false as const, error: win.error };

  if (params.actorRole === 'SUPERVISOR' && curr.incident_status === 'admin_resolved') {
    return {
      success: false as const,
      error: 'Salida anticipada ya resuelta definitivamente por ADMIN o RRHH.',
    };
  }
  if (params.actorRole === 'SUPERVISOR') {
    const actorPersonnelId = await resolveActorPersonnelId(supabase, params.actorUserId);
    const notSelf = assertSupervisorNotSelf({
      actorRole: params.actorRole,
      actorPersonnelId,
      targetPersonnelId: curr.personnel_id,
    });
    if (!notSelf.ok) return { success: false as const, error: notSelf.error };
  }

  const sickLeave = await getApprovedMedicalLeaveOnDate(supabase, curr.personnel_id, curr.operational_date);
  if (sickLeave.hasLeave) {
    return {
      success: false as const,
      error: 'Trabajador con licencia médica aprobada vigente.',
    };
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
    geofenceStatus?: 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data';
    tardinessMinutes?: number;
    authorizedTardinessMinutes?: number;
    incidentType?: IncidentClassification | null;
    earlyExitAuthorized?: boolean;
    creditedEntryTime?: string;
    creditedExitTime?: string;
    reason: string;
    actorUserId: string;
  }
) {
  const cleanReason = params.reason
    .replace(/\s*\[(?:Entrada|Salida) acreditada:\s*\d{2}:\d{2}(?:\s*·\s*(?:Entrada|Salida) acreditada:\s*\d{2}:\d{2})*\]/gi, '')
    .trim();
  if (!cleanReason) {
    return { success: false as const, error: 'Debe ingresar una justificación para rectificar el registro.' };
  }

  const { data: curr } = await supabase
    .from('attendance_records')
    .select(`
      personnel_id, operational_date, status, geofence_status, approved_overtime_minutes,
      tardiness_minutes, authorized_tardiness_minutes, incident_type, early_exit_authorized,
      post_exit_overtime_minutes, early_overtime_minutes, actual_entry_at, actual_exit_at,
      rectified_entry_at, rectified_exit_at, break_minutes, crosses_midnight,
      shift:shifts(start_time, end_time, duration_hours),
      service:attendance_services(allow_early_exit, allowed_marking_modality, authorized_box_sns)
    `)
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

  const sickLeave = await getApprovedMedicalLeaveOnDate(supabase, curr.personnel_id, curr.operational_date);
  if (sickLeave.hasLeave) {
    return {
      success: false as const,
      error: 'Trabajador con licencia médica aprobada vigente; no se permiten rectificaciones ni marcaciones manuales.',
    };
  }

  const nowIso = new Date().toISOString();
  const nextOvertime = Math.max(0, Math.round(params.approvedOvertimeMinutes));
  const patch: Record<string, unknown> = {
    approved_overtime_minutes: nextOvertime,
    geofence_status: params.geofenceStatus || curr.geofence_status || 'not_reported',
    rectified_by: params.actorUserId,
    rectified_at: nowIso,
    rectification_reason: cleanReason,
    updated_at: nowIso,
  };

  if (
    nextOvertime !== Number(curr.approved_overtime_minutes || 0) ||
    Number(curr.post_exit_overtime_minutes || 0) > 0 ||
    Number(curr.early_overtime_minutes || 0) > 0
  ) {
    patch.overtime_validation_status = 'validated';
    patch.overtime_validated_by = params.actorUserId;
    patch.overtime_validated_at = nowIso;
    patch.overtime_validation_notes = cleanReason;
  }

  if (typeof params.tardinessMinutes === 'number' && Number.isFinite(params.tardinessMinutes)) {
    patch.tardiness_minutes = Math.max(0, Math.round(params.tardinessMinutes));
  }
  if (typeof params.authorizedTardinessMinutes === 'number' && Number.isFinite(params.authorizedTardinessMinutes)) {
    patch.authorized_tardiness_minutes = Math.max(0, Math.round(params.authorizedTardinessMinutes));
    if ((patch.authorized_tardiness_minutes as number) > 0) {
      patch.tardiness_authorization_reason = cleanReason;
    }
  }
  if (params.incidentType !== undefined) {
    patch.incident_type = params.incidentType || null;
    if (params.incidentType) {
      patch.incident_status = 'admin_resolved';
      patch.incident_notes = cleanReason;
    }
  }
  if (typeof params.earlyExitAuthorized === 'boolean') {
    patch.early_exit_authorized = params.earlyExitAuthorized;
  }

  const shiftObj = Array.isArray(curr.shift) ? curr.shift[0] : curr.shift;
  const serviceObj = Array.isArray(curr.service) ? curr.service[0] : curr.service;
  const schedStartHHmm = shiftObj?.start_time ? String(shiftObj.start_time).slice(0, 5) : null;

  const entryInput = params.creditedEntryTime?.trim() || '';
  const exitInput = params.creditedExitTime?.trim() || '';
  const hasEntryInput = /^\d{2}:\d{2}$/.test(entryInput);
  const hasExitInput = /^\d{2}:\d{2}$/.test(exitInput);

  if (params.creditedEntryTime !== undefined) {
    patch.rectified_entry_at = hasEntryInput
      ? chileLocalToUtcDate(curr.operational_date, `${entryInput}:00`).toISOString()
      : null;
  }
  if (params.creditedExitTime !== undefined) {
    if (hasExitInput) {
      const refEntryHHmm = hasEntryInput ? entryInput : schedStartHHmm;
      const exitDate =
        curr.crosses_midnight || (refEntryHHmm && exitInput < refEntryHHmm)
          ? format(addDays(parseISO(curr.operational_date), 1), 'yyyy-MM-dd')
          : curr.operational_date;
      patch.rectified_exit_at = chileLocalToUtcDate(exitDate, `${exitInput}:00`).toISOString();
    } else {
      patch.rectified_exit_at = null;
    }
  }

  const effectiveEntryIso =
    (patch.rectified_entry_at !== undefined ? (patch.rectified_entry_at as string | null) : curr.rectified_entry_at) ||
    curr.actual_entry_at ||
    null;
  const effectiveExitIso =
    (patch.rectified_exit_at !== undefined ? (patch.rectified_exit_at as string | null) : curr.rectified_exit_at) ||
    curr.actual_exit_at ||
    null;

  if (
    (patch.rectified_entry_at !== undefined || patch.rectified_exit_at !== undefined) &&
    shiftObj?.start_time &&
    shiftObj?.end_time
  ) {
    const hasAccredited = Boolean(
      (patch.rectified_entry_at !== undefined ? patch.rectified_entry_at : curr.rectified_entry_at) ||
        (patch.rectified_exit_at !== undefined ? patch.rectified_exit_at : curr.rectified_exit_at)
    );
    patch.regularization_status = hasAccredited ? 'pending_gv' : 'none';

    const { data: gvSettings } = await supabase
      .from('geovictoria_integration_settings')
      .select('allow_early_overtime, allow_post_overtime, missing_entry_alert_minutes, missing_exit_alert_minutes')
      .eq('id', 1)
      .maybeSingle();

    const syntheticPunches: CandidatePunch[] = [];
    if (effectiveEntryIso) {
      syntheticPunches.push({
        id: 'rectified_entry',
        punch_at: new Date(effectiveEntryIso),
        punch_type: 'entry',
        origin: patch.rectified_entry_at ? 'HRM_RECTIFIED' : 'RCGPRS',
        modality: patch.rectified_entry_at ? 'web' : 'clock',
        box_sn: null,
        geofence_raw_status: 'ok',
        is_regularized: Boolean(patch.rectified_entry_at),
      });
    }
    if (effectiveExitIso) {
      syntheticPunches.push({
        id: 'rectified_exit',
        punch_at: new Date(effectiveExitIso),
        punch_type: 'exit',
        origin: patch.rectified_exit_at ? 'HRM_RECTIFIED' : 'RCGPRS',
        modality: patch.rectified_exit_at ? 'web' : 'clock',
        box_sn: null,
        geofence_raw_status: 'ok',
        is_regularized: Boolean(patch.rectified_exit_at),
      });
    }

    const schedSpanMin = (() => {
      const [sh, sm] = String(shiftObj.start_time).slice(0, 5).split(':').map(Number);
      const [eh, em] = String(shiftObj.end_time).slice(0, 5).split(':').map(Number);
      let diff = (eh * 60 + em) - (sh * 60 + sm);
      if (diff <= 0) diff += 1440;
      return diff;
    })();
    const durMin = shiftObj.duration_hours ? Math.round(Number(shiftObj.duration_hours) * 60) : 0;
    const breakMin =
      Number(curr.break_minutes || 0) > 0
        ? Number(curr.break_minutes)
        : durMin > 0 && schedSpanMin > durMin
        ? schedSpanMin - durMin
        : 0;

    const calc = calculateOperationalAttendance({
      operationalDate: curr.operational_date,
      startTime: String(shiftObj.start_time),
      endTime: String(shiftObj.end_time),
      now: new Date(Math.max(Date.now(), effectiveExitIso ? Date.parse(effectiveExitIso) + 60_000 : Date.now())),
      isDayOff: false,
      hasApprovedLeave: false,
      syncHealthy: true,
      punches: syntheticPunches,
      policy: {
        allowEarlyOvertime: Boolean(gvSettings?.allow_early_overtime ?? false),
        allowPostOvertime: Boolean(gvSettings?.allow_post_overtime ?? true),
        serviceAllowEarlyExit: Boolean(serviceObj?.allow_early_exit ?? false),
        allowedMarkingModality: (serviceObj?.allowed_marking_modality as 'clock' | 'mobile_app' | 'mixed') || 'mixed',
        authorizedBoxSns: Array.isArray(serviceObj?.authorized_box_sns) ? serviceObj.authorized_box_sns : [],
        breakMinutes: breakMin,
        missingEntryAlertMinutes: Number(gvSettings?.missing_entry_alert_minutes ?? 10),
        missingExitAlertMinutes: Number(gvSettings?.missing_exit_alert_minutes ?? 15),
      },
      rectifiedOutsideGeofence: Boolean((patch.geofence_status || curr.geofence_status) === 'outside_geofence'),
      existingIncidentType: (patch.incident_type !== undefined ? patch.incident_type : curr.incident_type) as string | null,
    });

    const authLate = Number(
      patch.authorized_tardiness_minutes !== undefined ? patch.authorized_tardiness_minutes : curr.authorized_tardiness_minutes || 0
    );
    const effIncident = (patch.incident_type !== undefined ? patch.incident_type : curr.incident_type) as string | null;
    const isTransp = effIncident === 'transport_delay';
    const effTardiness =
      typeof params.tardinessMinutes === 'number' && Number.isFinite(params.tardinessMinutes)
        ? Math.max(0, Math.round(params.tardinessMinutes))
        : isTransp
        ? 0
        : Math.max(0, calc.tardinessMinutes - authLate);

    patch.worked_minutes = calc.workedMinutes;
    patch.raw_tardiness_minutes = calc.tardinessMinutes;
    patch.tardiness_minutes = effTardiness;
    patch.early_exit_minutes = calc.earlyExitMinutes;
    patch.post_exit_overtime_minutes = calc.postExitOvertimeMinutes;
    patch.early_overtime_minutes = calc.earlyOvertimeMinutes;
    if (!['absent', 'leave', 'day_off'].includes(curr.status)) {
      patch.status =
        (isTransp || (authLate > 0 && effTardiness === 0)) && calc.status === 'late' ? 'present' : calc.status;
    }
  }

  const { error } = await supabase
    .from('attendance_records')
    .update(patch)
    .eq('id', params.recordId);

  if (error) return { success: false as const, error: error.message };
  return { success: true as const };
}

export interface OperationalClientRule {
  areaId: string | null;
  positionId: string | null;
}

export interface OperationalClientScope {
  clientId: string | null;
  clientName: string;
  linkedAreaIds: Set<string>;
  linkedPositionIds: Set<string>;
  rules: OperationalClientRule[];
}

function normalizeClientMatchKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .trim();
}

/**
 * Resuelve el ámbito operacional de un cliente priorizando identificadores únicos
 * (`attendance_clients.id`, `attendance_clients.area_id` y `attendance_services.area_id` / `position_id`),
 * permitiendo distinguir clientes que comparten área por el cargo asignado al turno.
 */
export async function resolveClientAreaScope(
  supabase: SupabaseClient,
  params: { clientId?: string | null; clientName?: string | null }
): Promise<OperationalClientScope> {
  const rawName = (params.clientName || '').trim();
  const rawId = (params.clientId || '').trim();
  const linkedAreaIds = new Set<string>();
  const linkedPositionIds = new Set<string>();
  const rules: OperationalClientRule[] = [];

  if (!rawId && !rawName) {
    return { clientId: null, clientName: '', linkedAreaIds, linkedPositionIds, rules };
  }

  const { data: clients } = await supabase
    .from('attendance_clients')
    .select('id, name, area_id');

  const clientList = (clients || []) as Array<{ id: string; name: string; area_id?: string | null }>;
  const targetKey = normalizeClientMatchKey(rawName);
  const matchedClient =
    (rawId ? clientList.find((c) => c.id === rawId) : undefined) ||
    (rawName ? clientList.find((c) => c.name.trim().toLowerCase() === rawName.toLowerCase()) : undefined) ||
    (targetKey ? clientList.find((c) => normalizeClientMatchKey(c.name) === targetKey) : undefined) ||
    null;

  const clientAreaId = matchedClient?.area_id ? String(matchedClient.area_id) : null;
  if (clientAreaId) {
    linkedAreaIds.add(clientAreaId);
  }

  if (matchedClient?.id) {
    const { data: svcRows } = await supabase
      .from('attendance_services')
      .select('area_id, position_id')
      .eq('client_id', matchedClient.id)
      .eq('is_active', true);
    for (const s of (svcRows || []) as Array<{ area_id?: string | null; position_id?: string | null }>) {
      const ruleAreaId = s.area_id ? String(s.area_id) : clientAreaId;
      const rulePosId = s.position_id ? String(s.position_id) : null;
      if (ruleAreaId) linkedAreaIds.add(ruleAreaId);
      if (rulePosId) linkedPositionIds.add(rulePosId);
      if (ruleAreaId || rulePosId) {
        rules.push({ areaId: ruleAreaId, positionId: rulePosId });
      }
    }
  }

  if (rules.length === 0 && clientAreaId) {
    rules.push({ areaId: clientAreaId, positionId: null });
  }

  return {
    clientId: matchedClient?.id || rawId || null,
    clientName: matchedClient?.name || rawName,
    linkedAreaIds,
    linkedPositionIds,
    rules,
  };
}

export function matchesOperationalClientScope(
  scope: OperationalClientScope,
  row: {
    clientId?: string | null;
    areaId?: string | null;
    positionId?: string | null;
    clientName?: string | null;
    areaName?: string | null;
    positionName?: string | null;
  }
): boolean {
  if (!scope.clientId && !scope.clientName) return true;
  if (scope.rules.length > 0) {
    return scope.rules.some(
      (rule) =>
        (!rule.areaId || (row.areaId ? String(row.areaId) === rule.areaId : false)) &&
        (!rule.positionId || (row.positionId ? String(row.positionId) === rule.positionId : false))
    );
  }
  if (scope.clientId && row.clientId && String(row.clientId) === scope.clientId) return true;
  const targetKey = normalizeClientMatchKey(scope.clientName);
  if (!targetKey) return true;
  const textKey = normalizeClientMatchKey(
    `${row.clientName || ''} ${row.areaName || ''} ${row.positionName || ''}`
  );
  return textKey.includes(targetKey);
}

export async function applyExtensionOvertimeSync(
  supabase: SupabaseClient,
  params: {
    extensionDate: string;
    clientId?: string | null;
    clientName: string;
    shiftId?: string | null;
    extensionMinutes: number;
    actorUserId: string;
  }
) {
  const [{ data: sys }, clientScope] = await Promise.all([
    supabase
      .from('system_settings')
      .select('daily_report_extension_tolerance_minutes')
      .limit(1)
      .maybeSingle(),
    resolveClientAreaScope(supabase, { clientId: params.clientId, clientName: params.clientName }),
  ]);
  const tolerance = Number(
    (sys as { daily_report_extension_tolerance_minutes?: number | null } | null)
      ?.daily_report_extension_tolerance_minutes ?? 30
  );
  const maxAllowed = Math.max(0, Math.round(params.extensionMinutes)) + tolerance;

  let query = supabase
    .from('attendance_records')
    .select(`
      id, shift_id, client_id, area_id, position_id, post_exit_overtime_minutes, early_overtime_minutes, approved_overtime_minutes,
      overtime_validation_status,
      client:attendance_clients(name),
      position:positions(name),
      area:areas(name),
      shift_assignment:shift_assignments(area_id, position_id)
    `)
    .eq('operational_date', params.extensionDate);

  if (params.shiftId) {
    query = query.eq('shift_id', params.shiftId);
  }

  const { data: recs } = await query;
  const targetClientNorm = normalizeClientMatchKey(clientScope.clientName || params.clientName);
  const isBlueExpress = targetClientNorm.includes('blueexpress');
  const nowIso = new Date().toISOString();

  for (const r of (recs || []) as Array<Record<string, unknown>>) {
    if (r.overtime_validation_status === 'validated' || r.overtime_validation_status === 'rejected') {
      continue;
    }
    const cObj = Array.isArray(r.client) ? r.client[0] : r.client;
    const pObj = Array.isArray(r.position) ? r.position[0] : r.position;
    const aObj = Array.isArray(r.area) ? r.area[0] : r.area;
    const asgObj = (Array.isArray(r.shift_assignment) ? r.shift_assignment[0] : r.shift_assignment) as {
      area_id?: string | null;
      position_id?: string | null;
    } | null;
    const matchesClient = matchesOperationalClientScope(clientScope, {
      clientId: r.client_id ? String(r.client_id) : null,
      areaId: asgObj?.area_id ? String(asgObj.area_id) : r.area_id ? String(r.area_id) : null,
      positionId: asgObj?.position_id ? String(asgObj.position_id) : r.position_id ? String(r.position_id) : null,
      clientName: (cObj as { name?: string })?.name || null,
      areaName: (aObj as { name?: string })?.name || null,
      positionName: (pObj as { name?: string })?.name || null,
    });
    if (!matchesClient) continue;
    if (isBlueExpress && params.shiftId) {
      const posName = String((pObj as { name?: string })?.name || '').toLowerCase();
      if (!posName.includes('conductor') && !posName.includes('ayudante')) continue;
    }

    const detected = Number(r.post_exit_overtime_minutes || 0) + Number(r.early_overtime_minutes || 0);
    if (detected <= 0) continue;

    const autoApproved = Math.min(detected, maxAllowed);
    await supabase
      .from('attendance_records')
      .update({
        approved_overtime_minutes: autoApproved,
        overtime_validation_status: detected <= maxAllowed ? 'validated' : 'pending',
        overtime_validated_by: params.actorUserId,
        overtime_validated_at: nowIso,
        overtime_validation_notes: `Extensión ${params.clientName} (${params.extensionMinutes}m + ${tolerance}m tol.)`,
        updated_at: nowIso,
      })
      .eq('id', String(r.id));
  }
}

export async function registerServiceExtensionService(
  supabase: SupabaseClient,
  params: {
    clientId?: string | null;
    clientName: string;
    shiftId?: string | null;
    shiftName?: string | null;
    extensionDate: string;
    extensionMinutes: number;
    observation?: string;
    areaId?: string | null;
    actorUserId: string;
    actorName: string;
    actorRole?: string;
  }
) {
  const cleanClient = params.clientName.trim();
  if (!cleanClient || !params.extensionDate || !Number.isFinite(params.extensionMinutes) || params.extensionMinutes <= 0) {
    return { success: false as const, error: 'Cliente, fecha y tiempo de extensión son obligatorios.' };
  }

  const clientQuery = supabase
    .from('attendance_clients')
    .select('id, name, area_id, requires_shift_selection');
  const { data: clientMeta } = params.clientId
    ? await clientQuery.eq('id', params.clientId).limit(1).maybeSingle()
    : await clientQuery.ilike('name', cleanClient).limit(1).maybeSingle();

  if (clientMeta?.requires_shift_selection && !params.shiftId) {
    return {
      success: false as const,
      error: `Para ${cleanClient} es obligatorio seleccionar el turno operacional de la fecha.`,
    };
  }

  const availableSups = await resolveAvailableSupervisors(supabase, new Date()).catch(() => []);
  const status =
    params.actorRole === 'ADMIN' || params.actorRole === 'HR' || availableSups.length > 0
      ? 'registered'
      : 'pending_supervisor';
  const cleanObs = params.observation?.trim() || null;

  const basePayload = {
    client_id: params.clientId || clientMeta?.id || null,
    client_name: clientMeta?.name || cleanClient,
    shift_id: params.shiftId || null,
    shift_name: params.shiftName || null,
    extension_date: params.extensionDate,
    extension_minutes: Math.round(params.extensionMinutes),
    area_id: params.areaId || clientMeta?.area_id || null,
    status,
    registered_by: params.actorUserId,
    registered_by_name: params.actorName,
  };

  let { data, error } = await supabase
    .from('service_extensions')
    .insert(cleanObs ? { ...basePayload, observation: cleanObs, notes: cleanObs } : basePayload)
    .select('*')
    .single();

  if (error && cleanObs && (error.message.includes('observation') || error.message.includes('notes'))) {
    ({ data, error } = await supabase.from('service_extensions').insert(basePayload).select('*').single());
  }

  if (error) return { success: false as const, error: error.message };

  await applyExtensionOvertimeSync(supabase, {
    extensionDate: params.extensionDate,
    clientId: params.clientId || clientMeta?.id || null,
    clientName: clientMeta?.name || cleanClient,
    shiftId: params.shiftId || null,
    extensionMinutes: Math.round(params.extensionMinutes),
    actorUserId: params.actorUserId,
  });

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
  const { data: extRow, error } = await supabase
    .from('service_extensions')
    .update({
      extension_minutes: Math.round(params.extensionMinutes),
      observation: params.observation?.trim() || null,
      status: 'rectified',
      rectified_by: params.actorUserId,
      rectified_at: new Date().toISOString(),
      rectification_reason: cleanReason,
    })
    .eq('id', params.extensionId)
    .select('extension_date, client_id, client_name, shift_id')
    .single();
  if (error) return { success: false as const, error: error.message };

  if (extRow) {
    await applyExtensionOvertimeSync(supabase, {
      extensionDate: extRow.extension_date,
      clientId: extRow.client_id || null,
      clientName: extRow.client_name,
      shiftId: extRow.shift_id || null,
      extensionMinutes: Math.round(params.extensionMinutes),
      actorUserId: params.actorUserId,
    });
  }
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

export async function registerEarlyExitAuthorizationService(
  supabase: SupabaseClient,
  params: {
    mode: 'collective' | 'individual';
    clientId?: string | null;
    clientName?: string | null;
    shiftId?: string | null;
    shiftName?: string | null;
    personnelId?: string | null;
    authorizationDate: string;
    authorizedMinutes: number;
    allMinutes?: boolean;
    reason?: string;
    observations?: string;
    actorUserId: string;
    actorRole: string;
  }
) {
  if (!['ADMIN', 'HR', 'SUPERVISOR'].includes(params.actorRole)) {
    return { success: false as const, error: 'Rol no autorizado para autorizar salidas anticipadas.' };
  }
  const useAllMinutes = Boolean(params.allMinutes);
  const safeMinutes = useAllMinutes ? Math.max(0, Math.round(Number(params.authorizedMinutes || 0))) : Math.round(params.authorizedMinutes);
  if (!params.authorizationDate || (!useAllMinutes && (!Number.isFinite(params.authorizedMinutes) || params.authorizedMinutes <= 0))) {
    return { success: false as const, error: 'Fecha y minutos autorizados (>0) son obligatorios.' };
  }
  const win = assertSupervisorManagementWindow({
    actorRole: params.actorRole,
    operationalDate: params.authorizationDate,
  });
  if (!win.ok) return { success: false as const, error: win.error };

  if (await isOperationalDateClosed(supabase, params.authorizationDate)) {
    return { success: false as const, error: 'El período operacional ya se encuentra cerrado.' };
  }

  if (params.mode === 'collective') {
    const cleanClient = (params.clientName || '').trim();
    if (!cleanClient && !params.clientId) return { success: false as const, error: 'Debe seleccionar un cliente.' };
    const clientQuery = supabase
      .from('attendance_clients')
      .select('id, name, requires_shift_selection');
    const { data: clientMeta } = params.clientId
      ? await clientQuery.eq('id', params.clientId).limit(1).maybeSingle()
      : await clientQuery.ilike('name', cleanClient).limit(1).maybeSingle();
    if (clientMeta?.requires_shift_selection && !params.shiftId) {
      return { success: false as const, error: `Para ${clientMeta.name || cleanClient} debe seleccionar el turno operacional.` };
    }

    const clientScope = await resolveClientAreaScope(supabase, {
      clientId: params.clientId || clientMeta?.id || null,
      clientName: clientMeta?.name || cleanClient,
    });

    let recQuery = supabase
      .from('attendance_records')
      .select(
        'id, personnel_id, status, client_id, area_id, position_id, early_exit_minutes, tardiness_minutes, shift_assignment_id, client:attendance_clients(name), position:positions(name), area:areas(name), shift_assignment:shift_assignments(area_id, position_id)'
      )
      .eq('operational_date', params.authorizationDate);
    if (params.shiftId) recQuery = recQuery.eq('shift_id', params.shiftId);
    const [{ data: recs }, { data: activeLeaves }, { data: paidLeaveAsgs }] = await Promise.all([
      recQuery,
      supabase
        .from('leaves')
        .select('personnel_id')
        .eq('status', 'approved')
        .lte('start_date', params.authorizationDate)
        .gte('end_date', params.authorizationDate),
      supabase
        .from('shift_assignments')
        .select('id, personnel_id')
        .eq('date', params.authorizationDate)
        .eq('operational_leave_paid', true)
        .neq('status', 'cancelled'),
    ]);

    const leavePersonIds = new Set(((activeLeaves || []) as Array<{ personnel_id: string }>).map((l) => l.personnel_id));
    const paidLeavePersonIds = new Set(((paidLeaveAsgs || []) as Array<{ personnel_id: string }>).map((a) => a.personnel_id));
    const actorPersonnelId =
      params.actorRole === 'SUPERVISOR' ? await resolveActorPersonnelId(supabase, params.actorUserId) : null;
    let excludedSelf = false;
    const eligible: Array<Record<string, unknown>> = [];

    for (const r of (recs || []) as Array<Record<string, unknown>>) {
      const pid = String(r.personnel_id || '');
      if (['absent', 'leave', 'day_off'].includes(String(r.status || ''))) continue;
      if (leavePersonIds.has(pid) || paidLeavePersonIds.has(pid)) continue;
      const cObj = Array.isArray(r.client) ? r.client[0] : r.client;
      const pObj = Array.isArray(r.position) ? r.position[0] : r.position;
      const aObj = Array.isArray(r.area) ? r.area[0] : r.area;
      const asgObj = (Array.isArray(r.shift_assignment) ? r.shift_assignment[0] : r.shift_assignment) as {
        area_id?: string | null;
        position_id?: string | null;
      } | null;
      if (
        !matchesOperationalClientScope(clientScope, {
          clientId: r.client_id ? String(r.client_id) : null,
          areaId: asgObj?.area_id ? String(asgObj.area_id) : r.area_id ? String(r.area_id) : null,
          positionId: asgObj?.position_id ? String(asgObj.position_id) : r.position_id ? String(r.position_id) : null,
          clientName: (cObj as { name?: string })?.name || null,
          areaName: (aObj as { name?: string })?.name || null,
          positionName: (pObj as { name?: string })?.name || null,
        })
      ) {
        continue;
      }
      if (actorPersonnelId && pid === actorPersonnelId) {
        excludedSelf = true;
        continue;
      }
      eligible.push(r);
    }

    if (eligible.length === 0) {
      return {
        success: false as const,
        error: excludedSelf
          ? 'No existen otros trabajadores elegibles para autorización colectiva (su propia asistencia no puede autoautorizarse).'
          : 'No existen trabajadores elegibles para el cliente, fecha y turno seleccionados.',
      };
    }

    const { data: authRow, error } = await supabase
      .from('early_exit_authorizations')
      .insert({
        mode: 'collective',
        client_id: params.clientId || clientMeta?.id || null,
        client_name: clientMeta?.name || cleanClient,
        shift_id: params.shiftId || null,
        shift_name: params.shiftName || null,
        authorization_date: params.authorizationDate,
        authorized_minutes: safeMinutes,
        all_minutes: useAllMinutes,
        reason: params.reason?.trim() || `Término anticipado ${clientMeta?.name || cleanClient}`,
        observations: params.observations?.trim() || null,
        created_by: params.actorUserId,
      })
      .select('*')
      .single();
    if (error) return { success: false as const, error: error.message };

    const nowIso = new Date().toISOString();
    for (const r of eligible) {
      if (useAllMinutes || Number(r.early_exit_minutes || 0) <= safeMinutes) {
        await supabase
          .from('attendance_records')
          .update({
            early_exit_authorized: true,
            status: Number(r.tardiness_minutes || 0) >= 1 ? 'late' : 'present',
            incident_notes:
              params.observations?.trim() ||
              `Salida anticipada colectiva autorizada (${useAllMinutes ? 'todos los minutos' : `${safeMinutes}m`})`,
            incident_updated_by: params.actorUserId,
            incident_updated_at: nowIso,
            updated_at: nowIso,
          })
          .eq('id', String(r.id));
      }
    }
    return { success: true as const, data: authRow, excludedSelf, eligibleCount: eligible.length };
  }

  if (!params.personnelId) {
    return { success: false as const, error: 'Debe seleccionar el trabajador.' };
  }
  if (params.actorRole === 'SUPERVISOR') {
    const actorPersonnelId = await resolveActorPersonnelId(supabase, params.actorUserId);
    const notSelf = assertSupervisorNotSelf({
      actorRole: params.actorRole,
      actorPersonnelId,
      targetPersonnelId: params.personnelId,
    });
    if (!notSelf.ok) return { success: false as const, error: notSelf.error };
  }
  const { data: approvedLeave } = await supabase
    .from('leaves')
    .select('id, type')
    .eq('personnel_id', params.personnelId)
    .eq('status', 'approved')
    .lte('start_date', params.authorizationDate)
    .gte('end_date', params.authorizationDate)
    .limit(1)
    .maybeSingle();
  if (approvedLeave) {
    return {
      success: false as const,
      error: 'El trabajador cuenta con licencia o ausencia aprobada vigente en la fecha seleccionada.',
    };
  }
  const { data: authRow, error } = await supabase
    .from('early_exit_authorizations')
    .insert({
      mode: 'individual',
      personnel_id: params.personnelId,
      authorization_date: params.authorizationDate,
      authorized_minutes: safeMinutes,
      all_minutes: useAllMinutes,
      reason: params.reason?.trim() || 'Situación particular autorizada',
      observations: params.observations?.trim() || null,
      created_by: params.actorUserId,
    })
    .select('*')
    .single();
  if (error) return { success: false as const, error: error.message };

  const nowIso = new Date().toISOString();
  const { data: recs } = await supabase
    .from('attendance_records')
    .select('id, status, early_exit_minutes, tardiness_minutes')
    .eq('personnel_id', params.personnelId)
    .eq('operational_date', params.authorizationDate);
  for (const r of (recs || []) as Array<{ id: string; status: string; early_exit_minutes: number; tardiness_minutes: number }>) {
    if (['absent', 'leave', 'day_off'].includes(r.status)) continue;
    if (useAllMinutes || Number(r.early_exit_minutes || 0) <= safeMinutes) {
      await supabase
        .from('attendance_records')
        .update({
          early_exit_authorized: true,
          status: Number(r.tardiness_minutes || 0) >= 1 ? 'late' : 'present',
          incident_notes: params.observations?.trim() || params.reason?.trim() || 'Salida anticipada individual autorizada',
          incident_updated_by: params.actorUserId,
          incident_updated_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', r.id);
    }
  }
  return { success: true as const, data: authRow };
}

export async function annulEarlyExitAuthorizationService(
  supabase: SupabaseClient,
  params: { authorizationId: string; reason: string; actorRole: string }
) {
  if (!['ADMIN', 'HR'].includes(params.actorRole)) {
    return { success: false as const, error: 'Solo ADMIN o RRHH pueden anular autorizaciones de salida anticipada.' };
  }
  const cleanReason = (params.reason || '').trim();
  if (!cleanReason) {
    return { success: false as const, error: 'El motivo de anulación es obligatorio.' };
  }
  const { error } = await supabase
    .from('early_exit_authorizations')
    .delete()
    .eq('id', params.authorizationId);
  if (error) return { success: false as const, error: error.message };
  return { success: true as const };
}

export async function saveOperationalClientConfigService(
  supabase: SupabaseClient,
  params: {
    id?: string;
    name: string;
    areaId?: string | null;
    positionIds?: string[];
    isActive: boolean;
    requiresShiftSelection: boolean;
    enabledForExtensions: boolean;
    enabledForEarlyExits?: boolean;
    actorRole: string;
  }
) {
  if (params.actorRole !== 'ADMIN') {
    return { success: false as const, error: 'Solo ADMIN puede configurar clientes operacionales.' };
  }
  const cleanName = params.name.trim();
  if (!cleanName) return { success: false as const, error: 'Nombre del cliente obligatorio.' };

  const cleanAreaId = params.areaId?.trim() || null;
  const payload = {
    name: cleanName,
    area_id: cleanAreaId,
    is_active: params.isActive,
    requires_shift_selection: params.requiresShiftSelection,
    enabled_for_extensions: params.enabledForExtensions,
    enabled_for_early_exits: params.enabledForEarlyExits ?? params.enabledForExtensions,
    updated_at: new Date().toISOString(),
  };

  let savedClientId = params.id || '';
  if (params.id) {
    const { error } = await supabase
      .from('attendance_clients')
      .update(payload)
      .eq('id', params.id);
    if (error) return { success: false as const, error: error.message };
  } else {
    const { data: inserted, error } = await supabase
      .from('attendance_clients')
      .insert(payload)
      .select('id')
      .single();
    if (error) return { success: false as const, error: error.message };
    savedClientId = String(inserted?.id || '');
  }

  if (savedClientId && Array.isArray(params.positionIds)) {
    const wantedPosIds = Array.from(new Set(params.positionIds.map((p) => p.trim()).filter(Boolean)));
    const [{ data: existingServices }, { data: posRows }] = await Promise.all([
      supabase
        .from('attendance_services')
        .select('id, name, position_id, is_active')
        .eq('client_id', savedClientId),
      wantedPosIds.length > 0
        ? supabase.from('positions').select('id, name').in('id', wantedPosIds)
        : Promise.resolve({ data: [] as Array<{ id: string; name: string }> }),
    ]);

    const posNameById = new Map(((posRows || []) as Array<{ id: string; name: string }>).map((p) => [p.id, p.name]));
    const existingList = (existingServices || []) as Array<{
      id: string;
      name: string;
      position_id?: string | null;
      is_active: boolean;
    }>;

    for (const existing of existingList) {
      if (existing.position_id && !wantedPosIds.includes(existing.position_id) && existing.is_active) {
        await supabase.from('attendance_services').update({ is_active: false }).eq('id', existing.id);
      }
    }

    for (const posId of wantedPosIds) {
      const existing = existingList.find((e) => e.position_id === posId);
      const posName = posNameById.get(posId) || posId;
      if (existing) {
        await supabase
          .from('attendance_services')
          .update({ area_id: cleanAreaId, name: posName, is_active: true })
          .eq('id', existing.id);
      } else {
        await supabase.from('attendance_services').upsert(
          {
            client_id: savedClientId,
            name: posName,
            area_id: cleanAreaId,
            position_id: posId,
            is_active: true,
          },
          { onConflict: 'client_id,name' }
        );
      }
    }
  }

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

export type SupervisorAbsenceReason =
  | 'called_sick'
  | 'other_notice'
  | 'unexcused_no_notice'
  | 'pending_confirmation';

export const SUPERVISOR_ABSENCE_REASON_LABELS: Record<SupervisorAbsenceReason, string> = {
  called_sick: 'Avisó estar enfermo',
  other_notice: 'Avisó por otro motivo',
  unexcused_no_notice: 'No asistió ni avisó',
  pending_confirmation: 'Motivo pendiente de confirmar',
};

/**
 * Idempotently synchronizes an absence/presence reported by a supervisor on `shift_assignments`
 * into `attendance_records` (keyed by `shift_assignment_id`), preserving `is_extra`, punches,
 * closed-period immutability, approved leaves, and ADMIN/HR authority.
 */
export async function syncSupervisorAbsenceToAttendanceService(
  supabase: SupabaseClient,
  params: {
    assignmentId: string;
    status: 'present' | 'absent';
    absenceReason?: SupervisorAbsenceReason;
    comment?: string;
    actorUserId: string;
    actorRole: string;
  }
): Promise<{
  success: boolean;
  attendanceRecordId?: string;
  conflictDetected?: boolean;
  closedPeriodRegularizationRequested?: boolean;
  preservedApprovedLeave?: boolean;
  preservedAdminDecision?: boolean;
  error?: string;
}> {
  if (!['ADMIN', 'HR', 'SUPERVISOR'].includes(params.actorRole)) {
    return { success: false, error: 'Rol no autorizado para informar asistencia operacional.' };
  }

  const { data: asg, error: asgErr } = await supabase
    .from('shift_assignments')
    .select(
      'id, personnel_id, date, company_id, area_id, position_id, shift_id, is_extra, operational_leave_paid, shift:shifts(start_time, end_time, duration_hours)'
    )
    .eq('id', params.assignmentId)
    .maybeSingle();

  if (asgErr || !asg) {
    return { success: false, error: asgErr?.message || 'Asignación de turno no encontrada.' };
  }

  const actorPersonnelId = await resolveActorPersonnelId(supabase, params.actorUserId);
  const notSelf = assertSupervisorNotSelf({
    actorRole: params.actorRole,
    actorPersonnelId,
    targetPersonnelId: asg.personnel_id,
  });
  if (!notSelf.ok) return { success: false, error: notSelf.error };

  const nowIso = new Date().toISOString();
  const cleanComment = params.comment?.trim() || null;

  // 1. Closed period protection: never silently alter closed records; create regularization request
  if (await isOperationalDateClosed(supabase, asg.date)) {
    const { data: currClosed } = await supabase
      .from('attendance_records')
      .select('id')
      .eq('shift_assignment_id', asg.id)
      .maybeSingle();

    await supabase.from('attendance_alerts').insert({
      attendance_record_id: currClosed?.id || null,
      personnel_id: asg.personnel_id,
      alert_type: 'absence_regularization_closed_period',
      status: 'pending_no_supervisor',
      message: `Solicitud de regularización en período cerrado (${asg.date}): supervisor informó ${
        params.status === 'absent'
          ? `inasistencia (${params.absenceReason || 'pending_confirmation'})`
          : 'rectificación a presente'
      }${cleanComment ? ` · Obs: ${cleanComment}` : ''}.`,
      created_at: nowIso,
    });

    return { success: true, closedPeriodRegularizationRequested: true };
  }

  // 2. Approved leaves / paid operational leave prevail over incompatible classifications
  const { data: approvedLeaves } = await supabase
    .from('leaves')
    .select('id, type')
    .eq('personnel_id', asg.personnel_id)
    .eq('status', 'approved')
    .lte('start_date', asg.date)
    .gte('end_date', asg.date)
    .limit(1);

  if ((approvedLeaves && approvedLeaves.length > 0) || asg.operational_leave_paid) {
    return { success: true, preservedApprovedLeave: true };
  }

  // 3. Look up existing attendance_records row by shift_assignment_id (idempotent)
  const { data: curr } = await supabase
    .from('attendance_records')
    .select(
      'id, status, is_extra, actual_entry_at, actual_exit_at, incident_type, incident_status'
    )
    .eq('shift_assignment_id', asg.id)
    .maybeSingle();

  if (curr?.incident_status === 'admin_resolved' && params.actorRole === 'SUPERVISOR') {
    return { success: true, attendanceRecordId: curr.id, preservedAdminDecision: true };
  }

  // 4. Rectification back to present
  if (params.status === 'present') {
    if (!curr) return { success: true };
    const restoredStatus = curr.actual_entry_at ? 'present' : 'scheduled';
    const { error: updErr } = await supabase
      .from('attendance_records')
      .update({
        status: restoredStatus,
        incident_type: null,
        incident_status: 'none',
        incident_notes: cleanComment || 'Rectificado a presente por supervisor',
        incident_updated_by: params.actorUserId,
        incident_updated_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', curr.id);
    if (updErr) return { success: false, error: updErr.message };
    return { success: true, attendanceRecordId: curr.id };
  }

  // 5. Check for contradictory punches in attendance_records or geovictoria_punches
  let hasContradictoryPunches = Boolean(curr?.actual_entry_at || curr?.actual_exit_at);
  if (!hasContradictoryPunches) {
    const { data: gvPunches } = await supabase
      .from('geovictoria_punches')
      .select('id')
      .eq('personnel_id', asg.personnel_id)
      .eq('punch_date_cl', asg.date)
      .limit(1);
    hasContradictoryPunches = Boolean(gvPunches && gvPunches.length > 0);
  }

  const shiftObj = Array.isArray(asg.shift) ? asg.shift[0] : asg.shift;
  const scheduledStartIso = shiftObj?.start_time
    ? new Date(`${asg.date}T${shiftObj.start_time}-03:00`).toISOString()
    : new Date(`${asg.date}T08:00:00-03:00`).toISOString();
  const scheduledEndIso = shiftObj?.end_time
    ? new Date(`${asg.date}T${shiftObj.end_time}-03:00`).toISOString()
    : new Date(`${asg.date}T17:00:00-03:00`).toISOString();

  if (hasContradictoryPunches) {
    const conflictNote = `Incidencia de revisión: supervisor informó inasistencia (${
      params.absenceReason ? SUPERVISOR_ABSENCE_REASON_LABELS[params.absenceReason] : 'sin causal'
    }) pero existen marcaciones registradas.${cleanComment ? ` Obs: ${cleanComment}` : ''}`;

    if (curr) {
      const { error: cErr } = await supabase
        .from('attendance_records')
        .update({
          incident_type: 'pending_confirmation',
          incident_status: 'supervisor_reviewed',
          incident_notes: conflictNote,
          incident_updated_by: params.actorUserId,
          incident_updated_at: nowIso,
          updated_at: nowIso,
        })
        .eq('id', curr.id);
      if (cErr) return { success: false, error: cErr.message };
      return { success: true, attendanceRecordId: curr.id, conflictDetected: true };
    }

    const { data: inserted, error: iErr } = await supabase
      .from('attendance_records')
      .upsert(
        {
          shift_assignment_id: asg.id,
          personnel_id: asg.personnel_id,
          operational_date: asg.date,
          company_id: asg.company_id || null,
          area_id: asg.area_id,
          position_id: asg.position_id,
          shift_id: asg.shift_id,
          is_extra: Boolean(asg.is_extra),
          scheduled_start_at: scheduledStartIso,
          scheduled_end_at: scheduledEndIso,
          status: 'scheduled',
          incident_type: 'pending_confirmation',
          incident_status: 'supervisor_reviewed',
          incident_notes: conflictNote,
          incident_updated_by: params.actorUserId,
          incident_updated_at: nowIso,
          updated_at: nowIso,
        },
        { onConflict: 'shift_assignment_id' }
      )
      .select('id')
      .single();

    if (iErr) return { success: false, error: iErr.message };
    return { success: true, attendanceRecordId: inserted?.id, conflictDetected: true };
  }

  // 6. Map structured causal strictly (never interpret free-text comments)
  const resolvedIncidentType: IncidentClassification =
    params.absenceReason === 'called_sick'
      ? 'called_sick'
      : params.absenceReason === 'unexcused_no_notice'
      ? 'unexcused_no_notice'
      : 'pending_confirmation';

  const payload: Record<string, unknown> = {
    shift_assignment_id: asg.id,
    personnel_id: asg.personnel_id,
    operational_date: asg.date,
    company_id: asg.company_id || null,
    area_id: asg.area_id,
    position_id: asg.position_id,
    shift_id: asg.shift_id,
    is_extra: Boolean(curr?.is_extra ?? asg.is_extra),
    scheduled_start_at: scheduledStartIso,
    scheduled_end_at: scheduledEndIso,
    status: 'absent',
    incident_type: resolvedIncidentType,
    incident_status: 'supervisor_reviewed',
    incident_notes: cleanComment,
    incident_updated_by: params.actorUserId,
    incident_updated_at: nowIso,
    updated_at: nowIso,
  };

  if (resolvedIncidentType === 'called_sick') {
    payload.sick_notice_at = nowIso;
    payload.sick_notice_received_by = params.actorUserId;
    payload.sick_notice_notes = cleanComment;
    payload.sick_proof_type = 'unbacked_notice';
  }

  let savedId = curr?.id;
  if (curr) {
    const { error: uErr } = await supabase
      .from('attendance_records')
      .update(payload)
      .eq('id', curr.id);
    if (uErr) return { success: false, error: uErr.message };
  } else {
    const { data: upserted, error: upErr } = await supabase
      .from('attendance_records')
      .upsert(payload, { onConflict: 'shift_assignment_id' })
      .select('id')
      .single();
    if (upErr) return { success: false, error: upErr.message };
    savedId = upserted?.id;
  }

  // 7. Non-blocking labor alert sync
  try {
    const monthStart = `${asg.date.slice(0, 7)}-01`;
    const [y, m] = asg.date.slice(0, 7).split('-').map(Number);
    const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    await syncLaborAlertsFromAttendanceService(supabase, {
      startDate: monthStart,
      endDate: monthEnd,
    });
  } catch {
    // non-blocking
  }

  return { success: true, attendanceRecordId: savedId };
}

/**
 * Motor de Conciliación Diaria de Marcaciones (08:00 America/Santiago).
 * Reevalúa jornadas finalizadas, consolida interpretaciones confiables de reloj,
 * detecta omisiones efectivas y prepara regularizaciones de horas faltantes.
 */
export async function runDailyPunchReconciliationService(
  supabase: SupabaseClient,
  params: {
    operationalDate?: string;
    actorUserId?: string | null;
    source?: 'cron' | 'manual';
  }
) {
  const targetDate =
    params.operationalDate && /^\d{4}-\d{2}-\d{2}$/.test(params.operationalDate)
      ? params.operationalDate
      : format(addDays(parseISO(getCurrentChileDateStr()), -1), 'yyyy-MM-dd');

  const now = new Date();
  const nowIso = now.toISOString();

  await reconcileAttendanceRange(supabase, targetDate, targetDate, { now });

  const [{ data: records }, { data: approvedLeaves }, positionPolicies] = await Promise.all([
    supabase
      .from('attendance_records')
      .select(`
        id, personnel_id, operational_date, status, scheduled_start_at, scheduled_end_at,
        actual_entry_at, actual_exit_at, interpreted_entry_at, interpreted_exit_at,
        entry_interpretation_status, exit_interpretation_status,
        rectified_entry_at, rectified_exit_at, rectified_by,
        incident_type, incident_status, incident_notes, auto_comment,
        shift_assignment:shift_assignments(operational_leave_paid),
        position:positions(name),
        shift:shifts(start_time, end_time)
      `)
      .eq('operational_date', targetDate),
    supabase
      .from('leaves')
      .select('id, personnel_id, start_date, end_date')
      .eq('status', 'approved')
      .lte('start_date', targetDate)
      .gte('end_date', targetDate),
    loadPositionPoliciesService(supabase),
  ]);

  const leaveSet = new Set(((approvedLeaves || []) as Array<{ personnel_id: string }>).map((l) => l.personnel_id));
  let evaluatedCount = 0;
  let interpretedConsolidatedCount = 0;
  let effectiveOmissionsCount = 0;
  let preparedRegularizationsCount = 0;
  let skippedExcludedCount = 0;
  const details: Array<Record<string, unknown>> = [];

  for (const raw of (records || []) as Array<Record<string, unknown>>) {
    const posObj = Array.isArray(raw.position) ? raw.position[0] : raw.position;
    const shObj = Array.isArray(raw.shift) ? raw.shift[0] : raw.shift;
    const asgObj = Array.isArray(raw.shift_assignment) ? raw.shift_assignment[0] : raw.shift_assignment;
    const posPolicy = resolvePositionPolicy((posObj as { name?: string | null } | null)?.name, positionPolicies);

    const status = String(raw.status || '');
    const isOpLeave = Boolean((asgObj as { operational_leave_paid?: boolean | null } | null)?.operational_leave_paid);
    const hasLeave = leaveSet.has(String(raw.personnel_id));
    const schedEndMs = raw.scheduled_end_at ? Date.parse(String(raw.scheduled_end_at)) : NaN;
    const isUnfinished = Number.isFinite(schedEndMs) && schedEndMs > now.getTime();
    const incompatibleIncident = ['called_sick', 'medical_attention_receipt', 'justified_absence', 'unexcused_no_notice'].includes(
      String(raw.incident_type || '')
    );

    if (
      hasLeave ||
      isOpLeave ||
      isUnfinished ||
      incompatibleIncident ||
      ['absent', 'leave', 'day_off'].includes(status)
    ) {
      skippedExcludedCount += 1;
      continue;
    }

    evaluatedCount += 1;

    if (raw.rectified_by || raw.rectified_entry_at || raw.rectified_exit_at) {
      details.push({ record_id: raw.id, action: 'preserved_rectification' });
      continue;
    }

    const hasInterpreted =
      raw.entry_interpretation_status === 'interpreted' || raw.exit_interpretation_status === 'interpreted';

    if (hasInterpreted) {
      const updatePatch: Record<string, unknown> = {
        reconciled_at: nowIso,
        reconciled_by: params.actorUserId || 'system_daily_reconcile',
        regularization_status: 'pending_gv',
        updated_at: nowIso,
      };
      if (!raw.incident_type) {
        updatePatch.incident_type = 'attended_no_punch';
        updatePatch.incident_status = 'admin_resolved';
        updatePatch.incident_notes =
          '[OMISION:clock_classification_error] Conciliación diaria automática: error de clasificación del reloj (sin omisión disciplinaria).';
      }
      await supabase.from('attendance_records').update(updatePatch).eq('id', raw.id);
      interpretedConsolidatedCount += 1;
      details.push({ record_id: raw.id, action: 'consolidated_interpreted_clock_error' });
      continue;
    }

    const isOmission =
      posPolicy.usesPunchControl && ['missing_entry', 'missing_exit', 'missing_both'].includes(status);

    if (isOmission) {
      effectiveOmissionsCount += 1;
      const startHHmm = (shObj as { start_time?: string | null } | null)?.start_time
        ? String((shObj as { start_time?: string | null }).start_time).slice(0, 5)
        : null;
      const endHHmm = (shObj as { end_time?: string | null } | null)?.end_time
        ? String((shObj as { end_time?: string | null }).end_time).slice(0, 5)
        : null;
      if (startHHmm && endHHmm) {
        const suggestedTag = `[CONCILIACION_SUGERIDA:${startHHmm}-${endHHmm}]`;
        const prevAuto = String(raw.auto_comment || '');
        const nextAuto = prevAuto.includes('[CONCILIACION_SUGERIDA:')
          ? prevAuto
          : prevAuto
          ? `${prevAuto} ${suggestedTag}`
          : suggestedTag;
        await supabase
          .from('attendance_records')
          .update({
            auto_comment: nextAuto,
            reconciled_at: nowIso,
            reconciled_by: params.actorUserId || 'system_daily_reconcile',
            updated_at: nowIso,
          })
          .eq('id', raw.id);
        preparedRegularizationsCount += 1;
        details.push({ record_id: raw.id, action: 'prepared_omission_regularization', suggested: `${startHHmm}-${endHHmm}` });
      }
    }
  }

  await supabase.from('attendance_daily_reconciliation_logs').insert({
    operational_date: targetDate,
    executed_at: nowIso,
    executed_by: params.actorUserId || null,
    execution_source: params.source || 'cron',
    evaluated_count: evaluatedCount,
    interpreted_consolidated_count: interpretedConsolidatedCount,
    effective_omissions_count: effectiveOmissionsCount,
    prepared_regularizations_count: preparedRegularizationsCount,
    skipped_excluded_count: skippedExcludedCount,
    details,
  });

  return {
    success: true as const,
    operationalDate: targetDate,
    evaluatedCount,
    interpretedConsolidatedCount,
    effectiveOmissionsCount,
    preparedRegularizationsCount,
    skippedExcludedCount,
  };
}

/**
 * Acreditación colectiva de regularizaciones preparadas usando el horario programado,
 * conservando intacto el antecedente disciplinario si la omisión es atribuible al trabajador.
 */
export async function approvePreparedRegularizationsService(
  supabase: SupabaseClient,
  params: {
    recordIds: string[];
    actorUserId: string;
    reason?: string;
  }
) {
  let updated = 0;
  const reason = params.reason?.trim() || 'Acreditación colectiva desde Conciliación Diaria (horario programado)';
  for (const recordId of params.recordIds) {
    const { data: rec } = await supabase
      .from('attendance_records')
      .select('id, actual_entry_at, actual_exit_at, rectified_entry_at, rectified_exit_at, approved_overtime_minutes, geofence_status, incident_type, shift:shifts(start_time, end_time)')
      .eq('id', recordId)
      .maybeSingle();
    if (!rec) continue;
    const shObj = Array.isArray(rec.shift) ? rec.shift[0] : rec.shift;
    if (!shObj?.start_time || !shObj?.end_time) continue;
    const creditedEntryTime = !rec.actual_entry_at && !rec.rectified_entry_at ? String(shObj.start_time).slice(0, 5) : undefined;
    const creditedExitTime = !rec.actual_exit_at && !rec.rectified_exit_at ? String(shObj.end_time).slice(0, 5) : undefined;
    if (!creditedEntryTime && !creditedExitTime) continue;

    const res = await rectifyAttendanceService(supabase, {
      recordId,
      approvedOvertimeMinutes: Number(rec.approved_overtime_minutes || 0),
      geofenceStatus: (rec.geofence_status as 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data') || 'not_reported',
      incidentType: (rec.incident_type as IncidentClassification) || 'attended_no_punch',
      creditedEntryTime,
      creditedExitTime,
      reason,
      actorUserId: params.actorUserId,
    });
    if (res.success) updated += 1;
  }
  return { success: true as const, updated };
}
