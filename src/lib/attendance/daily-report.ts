import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, format, parseISO } from 'date-fns';
import { reconcileAttendanceRange } from '@/lib/geovictoria/sync-engine';
import { calculateHolidayWorkedBreakdown, type HolidayCalendarEntry } from './holidays';
import { isFreeDayRequest } from '@/lib/leaves/leave-overlap';
import { getDetectedOvertimeMinutes, isLateJustifiedRecord, type IncidentClassification } from './control-view';
import {
  resolveTardinessTransportAttribution,
  type TransportRequestForAttribution,
} from './transport-attribution';
import {
  loadPositionPoliciesService,
  resolvePositionPolicy,
} from './position-policies';

let cachedLogoDataUri: string | null = null;
function getMinerquimLogoDataUri(): string | null {
  if (cachedLogoDataUri !== null) return cachedLogoDataUri || null;
  try {
    const logoPath = path.resolve(process.cwd(), 'public', 'logo.png');
    if (fs.existsSync(logoPath)) {
      const b64 = fs.readFileSync(logoPath).toString('base64');
      cachedLogoDataUri = `data:image/png;base64,${b64}`;
      return cachedLogoDataUri;
    }
  } catch {
    // fallback to text brand header if logo file cannot be read
  }
  cachedLogoDataUri = '';
  return null;
}

export function formatMinutesAsHoursMinutes(totalMinutes: number): string {
  const mins = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

function fmtChileTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(dt);
}

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function evaluateDailyReportSchedule(params: {
  now?: Date;
  configuredTime?: string;
  timezone?: string;
}): {
  localDate: string;
  localTime: string;
  configuredTime: string;
  timezone: string;
  isDue: boolean;
} {
  const now = params.now ?? new Date();
  const timezone = params.timezone || 'America/Santiago';
  const configuredTime = /^\d{2}:\d{2}$/.test(String(params.configuredTime || ''))
    ? String(params.configuredTime)
    : '08:00';

  const localDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(now);

  return {
    localDate,
    localTime,
    configuredTime,
    timezone,
    isDue: localTime >= configuredTime,
  };
}

/**
 * Resolves canonical operational client name from assigned position / area in Planificación Diaria.
 */
export function resolveOperationalClientFromAssignment(params: {
  explicitClientName?: string | null;
  areaName?: string | null;
  positionName?: string | null;
}): string {
  if (params.explicitClientName && params.explicitClientName.trim()) {
    return params.explicitClientName.trim();
  }
  const pos = String(params.positionName || '').toLowerCase();
  const area = String(params.areaName || '').toLowerCase();
  if (pos.includes('fedex')) return 'FedEx';
  if (pos.includes('dhl')) return 'DHL';
  if (area.includes('blue')) return 'Blue Express';
  if (area.includes('atrex')) return 'Atrex';
  if (area.includes('aeropuerto')) return 'Aeropuerto';
  if (area.includes('base')) return 'Base Minerquim';
  return params.areaName || 'Operación General';
}

/**
 * Formats exact position label differentiating Base Minerquim vs Atrex when both share "Operador Grúa Horquilla"
 * and Blue Express roles.
 */
export function formatOperationalPositionLabel(positionName?: string | null, areaName?: string | null): string {
  const pos = (positionName || 'Sin Cargo').trim();
  const area = (areaName || '').trim();
  if (/gr[uú]a horquilla/i.test(pos) && area) {
    return `${pos} (${area})`;
  }
  if (/^(conductor|ayudante)/i.test(pos) && /blue/i.test(area)) {
    return `${pos} Blue Express`;
  }
  return pos;
}

export type PositionCoverageCriterion = 'auto' | 'daily' | 'strict_shift';

/**
 * Determines whether an operational position's staffing coverage is evaluated
 * by daily headcount (when only 1 distinct shift is required on the day) or
 * strictly per shift/schedule (when multiple distinct shifts are required).
 */
export function resolvePositionCoverageMode(params: {
  distinctRequiredShiftsCount: number;
  configuredMode?: PositionCoverageCriterion | null;
}): 'daily' | 'strict_shift' {
  if (params.configuredMode === 'daily') return 'daily';
  if (params.configuredMode === 'strict_shift') return 'strict_shift';
  return params.distinctRequiredShiftsCount === 1 ? 'daily' : 'strict_shift';
}

/**
 * Applies approved Blue Express / DHL operational early-exit policy when worker completed
 * route/operation (valid entry and exit punches present) without overriding original minutes.
 */
export function isOperationallyAuthorizedEarlyExit(params: {
  explicitAuthorized?: boolean | null;
  serviceAllowEarlyExit?: boolean | null;
  areaName?: string | null;
  positionName?: string | null;
  hasEntryAndExit?: boolean;
}): { authorized: boolean; policyLabel: string } {
  if (params.explicitAuthorized) {
    return { authorized: true, policyLabel: 'Autorización expresa registrada' };
  }
  return { authorized: false, policyLabel: 'Requiere autorización expresa' };
}

/**
 * Associates ordinary overtime minutes with registered client service extensions using
 * configurable tolerance (default 30 min) without validating definitively or altering punches.
 */
export function associateOvertimeWithExtensions(params: {
  ordinaryMinutes: number;
  clientName: string;
  extensionsByClient: Map<string, number>;
  toleranceMinutes?: number;
}): {
  associatedMinutes: number;
  pendingMinutes: number;
  reason: string;
} {
  const { ordinaryMinutes, clientName, extensionsByClient } = params;
  const tolerance = Number.isFinite(params.toleranceMinutes) ? Number(params.toleranceMinutes) : 30;
  if (ordinaryMinutes <= 0) {
    return { associatedMinutes: 0, pendingMinutes: 0, reason: 'Sin horas extraordinarias' };
  }

  const normalizedClient = clientName.trim().toLowerCase();
  let matchedExtClient: string | null = null;
  let extMinutes = 0;

  for (const [k, mins] of extensionsByClient.entries()) {
    const lk = k.toLowerCase();
    if (lk === normalizedClient || normalizedClient.includes(lk) || lk.includes(normalizedClient)) {
      matchedExtClient = k;
      extMinutes += mins;
    }
  }

  if (extMinutes <= 0 || !matchedExtClient) {
    return {
      associatedMinutes: 0,
      pendingMinutes: ordinaryMinutes,
      reason: 'Pendiente de revisión / sin extensión comercial asociada',
    };
  }

  const threshold = extMinutes + tolerance;
  const associatedMinutes = Math.min(ordinaryMinutes, threshold);
  const pendingMinutes = Math.max(0, ordinaryMinutes - threshold);

  if (pendingMinutes > 0) {
    return {
      associatedMinutes,
      pendingMinutes,
      reason: `Extensión de servicio — ${matchedExtClient} (${associatedMinutes} min dentro de umbral ${threshold} min; ${pendingMinutes} min pendientes de justificar)`,
    };
  }

  return {
    associatedMinutes,
    pendingMinutes: 0,
    reason: `Autorizada por extensión de servicio — ${matchedExtClient} (${extMinutes} min + tol. ${tolerance} min)`,
  };
}

export interface RawDailyTransportRequest {
  id?: string;
  personnel_id?: string | null;
  assignment_id?: string | null;
  type?: string | null;
  transport_type?: string | null;
  status?: string | null;
  observations?: string | null;
  updated_by_name?: string | null;
}

export function computeTransportSummaryForReport(params: {
  transportRequests: RawDailyTransportRequest[];
  absentPersonnelIds?: Set<string>;
  transportBonusesCount?: number;
}) {
  const { transportRequests, absentPersonnelIds = new Set<string>(), transportBonusesCount = 0 } = params;

  const ownBonusTransport = { ingreso: 0, salida: 0, total: 0, executed: 0 };
  const colleaguePickups = { ingreso: 0, salida: 0, total: 0, executed: 0, passengersCovered: 0 };
  const contractedTransport = { ingreso: 0, salida: 0, total: 0, executed: 0 };
  const seenKeys = new Set<string>();

  for (const r of transportRequests) {
    const status = String(r.status || '').toUpperCase().trim();
    if (status === 'CANCELADO') continue;

    const dir = String(r.type || 'INGRESO').toUpperCase().trim() === 'SALIDA' ? 'salida' : 'ingreso';
    const tType = String(r.transport_type || '').toUpperCase().trim();
    const obs = String(r.observations || '').trim();
    const updatedBy = String(r.updated_by_name || '').trim();

    if (r.id) {
      if (seenKeys.has(r.id)) continue;
      seenKeys.add(r.id);
    }

    if (tType === 'COLEGA') {
      colleaguePickups.passengersCovered += 1;
      continue;
    }

    const isAbsent = Boolean(r.personnel_id && absentPersonnelIds.has(r.personnel_id));
    const isExecuted = status === 'GESTIONADO' && !isAbsent;

    if (tType === 'PROPIO') {
      const isPickupDriverRow = obs.startsWith('Recogida a ') || updatedBy === 'Carpooling / Colega';
      if (isPickupDriverRow) {
        colleaguePickups[dir] += 1;
        colleaguePickups.total += 1;
        if (isExecuted) colleaguePickups.executed += 1;
      } else {
        ownBonusTransport[dir] += 1;
        ownBonusTransport.total += 1;
        if (isExecuted) ownBonusTransport.executed += 1;
      }
      continue;
    }

    if (['REQUERIDO', 'EMPRESA', 'OTRO_PROVEEDOR', 'PENDIENTE'].includes(tType)) {
      contractedTransport[dir] += 1;
      contractedTransport.total += 1;
      if (isExecuted) contractedTransport.executed += 1;
    }
  }

  const totalOwnCombined = ownBonusTransport.total + colleaguePickups.total;
  const ingresoTotal = ownBonusTransport.ingreso + colleaguePickups.ingreso + contractedTransport.ingreso;
  const salidaTotal = ownBonusTransport.salida + colleaguePickups.salida + contractedTransport.salida;
  const totalServices = totalOwnCombined + contractedTransport.total;
  const executedServices = ownBonusTransport.executed + colleaguePickups.executed + contractedTransport.executed;

  return {
    ownBonusTransport,
    colleaguePickups,
    contractedTransport,
    totals: {
      ingreso: ingresoTotal,
      salida: salidaTotal,
      total: totalServices,
      executed: executedServices,
      scheduledPending: Math.max(0, totalServices - executedServices),
      transportBonusesCount,
    },
    accountingCriterion:
      'Excluye solicitudes CANCELADO y trabajadores sin bono que llegan por sus propios medios. Los transportes propios incluyen recogidas de compañeros (fila de conductor), evitando duplicar la solicitud del pasajero (COLEGA). El estado GESTIONADO acredita coordinación/confirmación registrada sin ausencia del titular; las solicitudes ABIERTO/PENDIENTE se informan como programadas sin asumir ejecución.',
  };
}

export interface DailyOperationalReportData {
  targetDate: string;
  formattedDate: string;
  generatedAtChile: string;
  extensionToleranceMinutes: number;
  reviewConfirmationsNote?: string | null;
  executiveSummary: {
    requiredHeadcount: number;
    scheduledOrdinary: number;
    effectiveStaffingCount: number;
    effectiveStaffingPct: number;
    coveredEffective: number;
    compliancePct: number;
    totalSurplusCount: number;
    unrequiredStaffCount: number;
    presentIncludingLate: number;
    nightShiftsCompleted: number;
    uncoveredSlotsCount: number;
    tardinessCount: number;
    tardinessMinutes: number;
    tardinessAttributableCount: number;
    tardinessAttributableMinutes: number;
    tardinessTransportCount: number;
    tardinessTransportMinutes: number;
    tardinessPendingCount: number;
    ordinaryOvertimeMinutes: number;
    ordinaryOvertimeAuthorizedMinutes: number;
    ordinaryOvertimeNonAuthorizedMinutes: number;
    ordinaryOvertimePendingMinutes: number;
    holidayWorkedMinutes: number;
    justifiedAbsences: number;
    unexcusedAbsences: number;
    personnelNoveltiesCount: number;
    missingEntries: number;
    missingExits: number;
    missingBoth: number;
    extraScheduled: number;
    extraExecuted: number;
    extraPendingConfirmation: number;
    extraUtilized: number;
    extensionsCount: number;
    extensionsMinutes: number;
    earlyExitsTotal: number;
    earlyExitsUnauthorized: number;
    pendingActionsCount: number;
    newWarningProposalsCount: number;
    transportOwnBonusCount: number;
    transportColleaguePickupsCount: number;
    transportContractedCount: number;
    transportTotalCount: number;
  };
  uncoveredRequirements: Array<{
    positionLabel: string;
    clientService: string;
    shiftLabel: string;
    requiredCount: number;
    assignedCount: number;
    missingCount: number;
    originalWorkerName: string | null;
    assignedWorkerName: string | null;
    reasonLabel: string;
    coverageStatus: string;
  }>;
  staffingCompliance: Array<{
    positionLabel: string;
    shiftLabel: string;
    clientAreaLabel: string;
    required: number;
    scheduledOrdinary: number;
    scheduledExtra: number;
    totalScheduled: number;
    effectiveWorkers: number;
    effectiveStaffingPct: number | null;
    coveredEffective: number;
    surplus: number;
    pendingConfirmation: number;
    gap: number;
    compliancePct: number | null;
    shiftGapDetails?: Array<{
      shiftLabel: string;
      required: number;
      covered: number;
      gap: number;
    }>;
  }>;
  unrequiredStaffing?: Array<{
    positionLabel: string;
    scheduledOrdinary: number;
    scheduledExtra: number;
    effectiveWorkers: number;
    note: string;
  }>;
  staffingByClientService: Array<{
    areaName: string;
    clientName: string;
    serviceName: string;
    scheduled: number;
    coveredEffective: number;
    compliancePct: number;
  }>;
  tardinessDetails: Array<{
    workerName: string;
    positionLabel: string;
    scheduledTime: string;
    actualEntryTime: string;
    minutes: number;
    transportModality: string;
    validationStatus: string;
    decision: 'attributable' | 'transport_justified' | 'pending';
  }>;
  overtimeByClient: Array<{
    clientService: string;
    workersCount: number;
    totalMinutes: number;
    authorizedMinutes: number;
    nonAuthorizedMinutes: number;
    pendingMinutes: number;
    statusReason: string;
  }>;
  overtimeDetails: Array<{
    workerName: string;
    positionLabel: string;
    clientService: string;
    ordinaryMinutes: number;
    authorizedMinutes: number;
    nonAuthorizedMinutes: number;
    pendingMinutes: number;
    holidayMinutes: number;
    overtimeReason: string;
  }>;
  holidayDetails: Array<{
    workerName: string;
    holidayMinutes: number;
    holidayNames: string[];
    breakReviewRequired: boolean;
  }>;
  absencesAndReplacements: Array<{
    workerName: string;
    positionAndShift: string;
    absenceType: string;
    justificationStatus: string;
    replacementWorkerName: string | null;
    replacementModality: string;
    finalCoverageStatus: string;
  }>;
  justifiedAbsences: Array<{
    workerName: string;
    areaName: string;
    categoryLabel: string;
  }>;
  unexcusedAbsences: Array<{
    workerName: string;
    areaName: string;
    shiftName: string;
    notes: string;
  }>;
  omissions: Array<{
    workerName: string;
    positionLabel: string;
    shiftName: string;
    typeLabel: string;
    diagnosticNote: string | null;
  }>;
  extraShifts: Array<{
    workerName: string;
    positionLabel: string;
    clientService: string;
    schedule: string;
    utilizationType: string;
    executed: boolean;
    utilized: boolean;
    hasPunch: boolean;
    statusLabel: string;
  }>;
  extraShiftsByClient: Array<{
    clientService: string;
    utilizedCount: number;
  }>;
  extensions: Array<{
    clientName: string;
    minutes: number;
    observation: string;
    responsible: string;
  }>;
  earlyExits: Array<{
    workerName: string;
    clientService: string;
    minutes: number;
    authorized: boolean;
    policyNote: string;
  }>;
  transportSummary: ReturnType<typeof computeTransportSummaryForReport>;
  newWarningProposals: Array<{
    workerName: string;
    causal: string;
    authorizationStatus: string;
  }>;
  pendingActions: Array<{
    actionType: string;
    workerOrTarget: string;
    detail: string;
    responsible: string;
  }>;
  conclusions: string[];
}

export interface ReviewConfirmedAttendanceEntry {
  assignmentId?: string;
  personnelId?: string;
  workerName?: string;
  reason: string;
  confirmedBy: string;
}

export async function buildDailyOperationalReportData(
  supabase: SupabaseClient,
  targetDate: string,
  options?: {
    reviewConfirmedAttendance?: ReviewConfirmedAttendanceEntry[];
  }
): Promise<DailyOperationalReportData> {
  await reconcileAttendanceRange(supabase, targetDate, targetDate).catch(() => 0);

  const positionPolicies = await loadPositionPoliciesService(supabase);
  const reviewConfirmedList = options?.reviewConfirmedAttendance || [];

  const holidayStart = format(addDays(parseISO(targetDate), -1), 'yyyy-MM-dd');
  const holidayEnd = format(addDays(parseISO(targetDate), 1), 'yyyy-MM-dd');

  const [
    { data: rawReqs },
    { data: rawAllAssignments },
    { data: attRows },
    { data: approvedLeaves },
    { data: transportReqs },
    { data: holidays },
    { data: extRows },
    { data: pendingAlerts },
    { data: workerBonusRows },
    { data: rawPunches },
    { data: sysSettings },
    { data: warningLetterRows },
    { data: auditLogs },
    { data: allAreas },
    { data: allPositions },
    { data: allShifts },
    { data: allPersonnel },
  ] = await Promise.all([
    supabase
      .from('shift_requirements')
      .select('id, required_count, is_extra, area_id, position_id, shift_id')
      .eq('date', targetDate),
    supabase
      .from('shift_assignments')
      .select(`
        id, personnel_id, status, is_published, is_extra, is_manual, is_confirmed, operational_leave_paid,
        attendance_status, attendance_comment,
        area_id, position_id, shift_id
      `)
      .eq('date', targetDate),
    supabase
      .from('attendance_records')
      .select(`
        *,
        personnel:personnel(id, first_name, last_name_father, requires_transport),
        shift:shifts(name, start_time, end_time, requires_transport),
        area:areas(name),
        position:positions(name),
        client:attendance_clients(name),
        service:attendance_services(name, allow_early_exit)
      `)
      .eq('operational_date', targetDate),
    supabase
      .from('leaves')
      .select('personnel_id, type, reason, start_date, end_date')
      .eq('status', 'approved')
      .lte('start_date', targetDate)
      .gte('end_date', targetDate),
    supabase
      .from('transport_requests')
      .select('id, assignment_id, personnel_id, type, transport_type, status, observations, updated_by_name')
      .eq('date', targetDate)
      .neq('status', 'CANCELADO'),
    supabase
      .from('chile_national_holidays')
      .select('*')
      .gte('date', holidayStart)
      .lte('date', holidayEnd),
    supabase
      .from('service_extensions')
      .select('*')
      .eq('extension_date', targetDate)
      .neq('status', 'annulled'),
    supabase
      .from('attendance_alerts')
      .select('id, alert_type, status, attendance_record_id')
      .in('status', ['pending_no_supervisor', 'sent', 'failed']),
    supabase
      .from('bonus_records')
      .select('id, bonus_type:bonus_types(name, code)')
      .eq('status', 'active')
      .eq('date', targetDate),
    supabase
      .from('geovictoria_punches')
      .select('personnel_id, punch_at, punch_date_cl, punch_type, origin, modality')
      .in('punch_date_cl', [targetDate, holidayEnd])
      .order('punch_at', { ascending: true }),
    supabase
      .from('system_settings')
      .select('*')
      .limit(10),
    supabase
      .from('disciplinary_warning_letters')
      .select('id, personnel_id, trigger_type, summary_reason, status, event_dates, created_at, personnel:personnel(first_name, last_name_father)')
      .in('status', ['draft_pdf', 'pending_signature', 'proposed'])
      .order('created_at', { ascending: false })
      .limit(50),
    supabase
      .from('roster_audit_logs')
      .select('assignment_id, personnel_id, previous_shift_id, new_shift_id, reason, new_shift:shifts!roster_audit_logs_new_shift_id_fkey(name, start_time, end_time)')
      .eq('date', targetDate),
    supabase.from('areas').select('id, name'),
    supabase.from('positions').select('id, name'),
    supabase.from('shifts').select('id, name, start_time, end_time, requires_transport'),
    supabase.from('personnel').select('id, first_name, last_name_father, requires_transport'),
  ]);

  const areaById = new Map(((allAreas || []) as Array<{ id: string; name: string }>).map((a) => [a.id, a]));
  const posById = new Map(((allPositions || []) as Array<{ id: string; name: string }>).map((p) => [p.id, p]));
  const shiftById = new Map(
    ((allShifts || []) as Array<{ id: string; name: string; start_time?: string | null; end_time?: string | null; requires_transport?: boolean | null }>).map((s) => [s.id, s])
  );
  const personnelById = new Map(
    ((allPersonnel || []) as Array<{ id: string; first_name?: string | null; last_name_father?: string | null; requires_transport?: boolean | null }>).map((p) => [p.id, p])
  );
  const reqs = ((rawReqs || []) as Array<Record<string, unknown>>).map((r) => ({
    ...r,
    area: r.area_id ? areaById.get(String(r.area_id)) || null : null,
    position: r.position_id ? posById.get(String(r.position_id)) || null : null,
    shift: r.shift_id ? shiftById.get(String(r.shift_id)) || null : null,
  }));
  const allAssignments = ((rawAllAssignments || []) as Array<Record<string, unknown>>).map((a) => ({
    ...a,
    area: a.area_id ? areaById.get(String(a.area_id)) || null : null,
    position: a.position_id ? posById.get(String(a.position_id)) || null : null,
    shift: a.shift_id ? shiftById.get(String(a.shift_id)) || null : null,
    personnel: a.personnel_id ? personnelById.get(String(a.personnel_id)) || null : null,
  }));

  let tolSetting = 30;
  for (const row of (sysSettings || []) as Array<{ key?: string | null; value?: string | null; daily_report_extension_tolerance_minutes?: number | null }>) {
    if (row.key === 'daily_report_extension_tolerance_minutes' && row.value != null) {
      tolSetting = Number(row.value);
      break;
    }
    if (row.daily_report_extension_tolerance_minutes != null) {
      tolSetting = Number(row.daily_report_extension_tolerance_minutes);
      break;
    }
  }
  const extensionToleranceMinutes = Number.isFinite(tolSetting) && tolSetting >= 0 ? tolSetting : 30;

  // Map approved leaves (excluding free days)
  const leaveByPersonnel = new Map<string, { label: string; workerName: string }>();
  for (const l of (approvedLeaves || []) as Array<{
    personnel_id: string;
    type?: string | null;
    reason?: string | null;
  }>) {
    if (!isFreeDayRequest(l)) {
      const pObj = personnelById.get(String(l.personnel_id));
      const wName = pObj ? `${pObj.first_name || ''} ${pObj.last_name_father || ''}`.trim() : 'Colaborador';
      const label =
        l.type === 'sick'
          ? 'Licencia médica aprobada'
          : l.type === 'vacation'
          ? 'Vacaciones aprobadas'
          : 'Permiso aprobado';
      leaveByPersonnel.set(l.personnel_id, { label, workerName: wName });
    }
  }

  // Index raw punches by personnel_id for read-only diagnostic & extra-shift execution verification
  const punchesByPerson = new Map<string, Array<{ punch_at: string; punch_date_cl: string; punch_type: string; origin?: string | null }>>();
  for (const p of (rawPunches || []) as Array<{ personnel_id: string; punch_at: string; punch_date_cl: string; punch_type: string; origin?: string | null }>) {
    const arr = punchesByPerson.get(p.personnel_id) || [];
    arr.push(p);
    punchesByPerson.set(p.personnel_id, arr);
  }

  // Transport lookups for tardiness (support both ENTRADA and INGRESO, preserving multiple requests per person)
  const trListByAsg = new Map<string, TransportRequestForAttribution[]>();
  const trListByPerson = new Map<string, TransportRequestForAttribution[]>();
  const driverIdsInColleaguePickups = new Set<string>();
  for (const tr of (transportReqs || []) as TransportRequestForAttribution[]) {
    const dir = String(tr.type || 'ENTRADA').toUpperCase().trim();
    if (dir === 'ENTRADA' || dir === 'INGRESO') {
      if (tr.assignment_id) {
        const arr = trListByAsg.get(tr.assignment_id) || [];
        arr.push(tr);
        trListByAsg.set(tr.assignment_id, arr);
      }
      if (tr.personnel_id) {
        const arr = trListByPerson.get(tr.personnel_id) || [];
        arr.push(tr);
        trListByPerson.set(tr.personnel_id, arr);
      }
      if (String(tr.transport_type || '').toUpperCase().trim() === 'COLEGA' && tr.observations) {
        const m = String(tr.observations).match(/DRIVER_ID:([0-9a-f-]+)/i);
        if (m) driverIdsInColleaguePickups.add(m[1]);
      }
    }
  }

  // Extensions map by client
  const extensions = ((extRows || []) as Array<{
    client_name?: string | null;
    extension_minutes?: number | null;
    observation?: string | null;
    registered_by_name?: string | null;
  }>).map((e) => ({
    clientName: String(e.client_name || ''),
    minutes: Number(e.extension_minutes || 0),
    observation: String(e.observation || ''),
    responsible: String(e.registered_by_name || 'Sistema'),
  }));
  const extensionsByClient = new Map<string, number>();
  for (const ex of extensions) {
    extensionsByClient.set(ex.clientName, (extensionsByClient.get(ex.clientName) || 0) + ex.minutes);
  }

  const activeHolidays = ((holidays || []) as HolidayCalendarEntry[]).filter((h) => h.is_active !== false);

  interface AttRec {
    shift_assignment_id: string;
    personnel_id: string;
    is_extra?: boolean;
    status: string;
    tardiness_minutes: number;
    raw_tardiness_minutes?: number | null;
    early_exit_minutes: number;
    early_exit_authorized?: boolean;
    approved_overtime_minutes: number;
    overtime_validation_status?: string | null;
    overtime_validation_notes?: string | null;
    post_exit_overtime_minutes?: number | null;
    early_overtime_minutes?: number | null;
    break_minutes?: number | null;
    crosses_midnight?: boolean;
    actual_entry_at?: string | null;
    actual_exit_at?: string | null;
    interpreted_entry_at?: string | null;
    interpreted_exit_at?: string | null;
    rectified_entry_at?: string | null;
    rectified_exit_at?: string | null;
    scheduled_end_at?: string | null;
    auto_comment: string | null;
    incident_type: IncidentClassification | null;
    incident_status: string;
    incident_notes?: string | null;
    personnel?: { first_name?: string; last_name_father?: string; requires_transport?: boolean | null } | null;
    shift?: { name?: string; start_time?: string; end_time?: string; requires_transport?: boolean | null } | null;
    area?: { name?: string } | null;
    position?: { name?: string } | null;
    client?: { name?: string } | null;
    service?: { name?: string; allow_early_exit?: boolean | null } | null;
  }
  const attList = (attRows || []) as unknown as AttRec[];
  const attByAsg = new Map<string, AttRec>(attList.map((r) => [r.shift_assignment_id, r]));

  type AsgRow = {
    id: string;
    personnel_id: string;
    status: string;
    is_published?: boolean;
    is_extra?: boolean;
    is_manual?: boolean;
    is_confirmed?: boolean;
    attendance_status?: string | null;
    attendance_comment?: string | null;
    operational_leave_paid?: boolean | null;
    area_id?: string | null;
    position_id?: string | null;
    shift_id?: string | null;
    area?: { name?: string } | Array<{ name?: string }> | null;
    position?: { name?: string } | Array<{ name?: string }> | null;
    personnel?: { first_name?: string; last_name_father?: string } | Array<{ first_name?: string; last_name_father?: string }> | null;
    shift?: { name?: string; start_time?: string; end_time?: string; requires_transport?: boolean | null } | Array<{ name?: string; start_time?: string; end_time?: string; requires_transport?: boolean | null }> | null;
  };
  const asgList = (allAssignments || []) as AsgRow[];

  // Build exact (positionLabel + shiftName) staffing slots (never compensating deficits across shifts or positions)
  interface SlotBucket {
    key: string;
    positionLabel: string;
    shiftLabel: string;
    clientAreaLabel: string;
    required: number;
    scheduledOrdinary: number;
    scheduledExtra: number;
    effectiveWorkers: number;
    pendingConfirmation: number;
  }
  const slotStats = new Map<string, SlotBucket>();
  const ensureSlotBucket = (positionLabel: string, shiftLabel: string, clientAreaLabel: string) => {
    const key = `${positionLabel}::${shiftLabel}`;
    if (!slotStats.has(key)) {
      slotStats.set(key, {
        key,
        positionLabel,
        shiftLabel,
        clientAreaLabel,
        required: 0,
        scheduledOrdinary: 0,
        scheduledExtra: 0,
        effectiveWorkers: 0,
        pendingConfirmation: 0,
      });
    }
    return slotStats.get(key)!;
  };

  const clientServiceStats = new Map<
    string,
    { areaName: string; clientName: string; serviceName: string; scheduled: number; coveredEffective: number }
  >();
  const ensureClientService = (areaName: string, clientName: string, serviceName: string) => {
    const key = `${areaName}||${clientName}||${serviceName}`;
    if (!clientServiceStats.has(key)) {
      clientServiceStats.set(key, { areaName, clientName, serviceName, scheduled: 0, coveredEffective: 0 });
    }
    return clientServiceStats.get(key)!;
  };

  type ReqRow = {
    id: string;
    required_count?: number | null;
    count_needed?: number | null;
    is_extra?: boolean | null;
    area_id?: string | null;
    position_id?: string | null;
    shift_id?: string | null;
    area?: { name?: string } | Array<{ name?: string }> | null;
    position?: { name?: string } | Array<{ name?: string }> | null;
    shift?: { name?: string; start_time?: string; end_time?: string } | Array<{ name?: string; start_time?: string; end_time?: string }> | null;
  };
  const rawReqList = (reqs || []) as ReqRow[];

  // Resolve verifiable schedule changes from Planificación Diaria (roster_audit_logs previous_shift_id -> new_shift_id)
  // Only replace a requirement's operational shift when:
  // 1) the original (position_id, shift_id) has 0 active assignments,
  // 2) roster_audit_logs records an explicit shift change from previous_shift_id -> new_shift_id for that position, and
  // 3) active confirmed/manual assignments exist in (position_id, new_shift_id).
  const activeOrdinaryOrExtraAsgs = asgList.filter(
    (a) => a.status !== 'cancelled' && (a.is_extra || a.is_published !== false)
  );
  const asgById = new Map(asgList.map((a) => [a.id, a]));
  const auditList = (auditLogs || []) as Array<{
    assignment_id?: string | null;
    personnel_id?: string | null;
    previous_shift_id?: string | null;
    new_shift_id?: string | null;
    new_shift?: { name?: string; start_time?: string; end_time?: string } | Array<{ name?: string; start_time?: string; end_time?: string }> | null;
  }>;

  const reqList: ReqRow[] = rawReqList.map((rq) => {
    if (rq.is_extra || !rq.position_id || !rq.shift_id) return rq;
    const hasOriginalAsg = activeOrdinaryOrExtraAsgs.some(
      (a) => a.position_id === rq.position_id && a.shift_id === rq.shift_id
    );
    if (hasOriginalAsg) return rq;

    const matchingLog = auditList.find((log) => {
      if (!log.previous_shift_id || !log.new_shift_id || log.previous_shift_id === log.new_shift_id) return false;
      if (log.previous_shift_id !== rq.shift_id) return false;
      const auditedAsg = log.assignment_id ? asgById.get(log.assignment_id) : null;
      const posMatches = auditedAsg
        ? auditedAsg.position_id === rq.position_id
        : activeOrdinaryOrExtraAsgs.some(
            (a) => a.personnel_id === log.personnel_id && a.position_id === rq.position_id
          );
      if (!posMatches) return false;
      return activeOrdinaryOrExtraAsgs.some(
        (a) =>
          a.position_id === rq.position_id &&
          a.shift_id === log.new_shift_id &&
          (a.is_confirmed || a.is_manual)
      );
    });

    if (!matchingLog?.new_shift_id) return rq;
    const newShiftObj = Array.isArray(matchingLog.new_shift) ? matchingLog.new_shift[0] : matchingLog.new_shift;
    return {
      ...rq,
      shift_id: matchingLog.new_shift_id,
      shift: newShiftObj || rq.shift,
    };
  });

  // Determine automatic coverage criterion per operational position:
  // 1 distinct shift required -> 'daily' (Cobertura diaria); >1 distinct shifts -> 'strict_shift' (Cobertura por horario)
  const distinctShiftsByPosLabel = new Map<string, Set<string>>();
  for (const rq of reqList) {
    if (rq.is_extra) continue;
    const count = Number(rq.required_count ?? rq.count_needed ?? 0);
    if (count <= 0) continue;
    const aObj = Array.isArray(rq.area) ? rq.area[0] : rq.area;
    const pObj = Array.isArray(rq.position) ? rq.position[0] : rq.position;
    const sObj = Array.isArray(rq.shift) ? rq.shift[0] : rq.shift;
    const areaName = aObj?.name || 'Sin Área';
    const posLabel = formatOperationalPositionLabel(pObj?.name || areaName, areaName);
    const shiftKey = rq.shift_id || sObj?.name || 'Turno';
    if (!distinctShiftsByPosLabel.has(posLabel)) distinctShiftsByPosLabel.set(posLabel, new Set());
    distinctShiftsByPosLabel.get(posLabel)!.add(shiftKey);
  }
  const coverageModeByPosLabel = new Map<string, 'daily' | 'strict_shift'>();
  for (const [posLabel, shiftSet] of distinctShiftsByPosLabel.entries()) {
    coverageModeByPosLabel.set(
      posLabel,
      resolvePositionCoverageMode({ distinctRequiredShiftsCount: shiftSet.size })
    );
  }

  for (const rq of reqList) {
    const aObj = Array.isArray(rq.area) ? rq.area[0] : rq.area;
    const pObj = Array.isArray(rq.position) ? rq.position[0] : rq.position;
    const sObj = Array.isArray(rq.shift) ? rq.shift[0] : rq.shift;
    const areaName = aObj?.name || 'Sin Área';
    const posLabel = formatOperationalPositionLabel(pObj?.name || areaName, areaName);
    const mode = coverageModeByPosLabel.get(posLabel) ?? 'strict_shift';
    const shiftLabel = mode === 'daily' ? 'Diario' : (sObj?.name || 'Turno');
    const clientLabel = resolveOperationalClientFromAssignment({ areaName, positionName: pObj?.name });
    const count = Number(rq.required_count ?? rq.count_needed ?? 0);
    if (!rq.is_extra) {
      ensureSlotBucket(posLabel, shiftLabel, clientLabel).required += count;
    }
  }

  const extraShifts: DailyOperationalReportData['extraShifts'] = [];
  const activeAsgs: Array<{
    asg: AsgRow;
    areaName: string;
    posName: string;
    posLabel: string;
    clientLabel: string;
    shiftName: string;
    schedule: string;
    workerName: string;
    confirmedCovered: boolean;
    operationallyUtilized: boolean;
    pendingConfirm: boolean;
  }> = [];

  for (const asg of asgList) {
    if (asg.status === 'cancelled') continue;
    // Ordinary assignments must be published unless marked extra
    if (!asg.is_extra && asg.is_published === false) continue;

    const aObj = Array.isArray(asg.area) ? asg.area[0] : asg.area;
    const pObj = Array.isArray(asg.position) ? asg.position[0] : asg.position;
    const sObj = Array.isArray(asg.shift) ? asg.shift[0] : asg.shift;
    const persObj = Array.isArray(asg.personnel) ? asg.personnel[0] : asg.personnel;

    const areaName = aObj?.name || 'Sin Área';
    const posName = pObj?.name || areaName;
    const posLabel = formatOperationalPositionLabel(posName, areaName);
    const clientLabel = resolveOperationalClientFromAssignment({ areaName, positionName: posName });
    const shiftName = sObj?.name || 'Turno';
    const schedule = sObj?.start_time
      ? `${String(sObj.start_time).slice(0, 5)}–${String(sObj.end_time || '').slice(0, 5)}`
      : '—';
    const workerName = persObj ? `${persObj.first_name || ''} ${persObj.last_name_father || ''}`.trim() : 'Colaborador';

    const rec = attByAsg.get(asg.id);
    const personDayPunches = (punchesByPerson.get(asg.personnel_id) || []).filter(
      (p) => p.punch_date_cl === targetDate
    );
    const hasPunch = personDayPunches.some((p) => p.punch_type === 'entry') || Boolean(rec?.actual_entry_at);
    const reviewConfirmedMatch = reviewConfirmedList.find(
      (rc) =>
        (rc.assignmentId && rc.assignmentId === asg.id) ||
        (rc.personnelId && rc.personnelId === asg.personnel_id)
    );
    const isConfirmedOperationalAttendance =
      rec?.incident_type === 'attended_no_punch' || Boolean(reviewConfirmedMatch);

    const hasLeave = leaveByPersonnel.has(asg.personnel_id) || Boolean(asg.operational_leave_paid);
    const confirmedCovered = !hasLeave && Boolean(
      (rec &&
        (['present', 'late', 'early_exit'].includes(rec.status) ||
          Boolean(rec.actual_entry_at) ||
          rec.incident_type === 'attended_no_punch') &&
        !['absent', 'leave', 'day_off'].includes(rec.status)) ||
        (!rec && personDayPunches.some((p) => p.punch_type === 'entry')) ||
        isConfirmedOperationalAttendance
    );

    const isConfirmedAbsent =
      hasLeave ||
      rec?.status === 'absent' ||
      rec?.status === 'leave' ||
      (asg.is_extra && asg.attendance_status === 'absent');
    // For extra shifts: default operational presumption is utilized unless supervisor informed absence
    const operationallyUtilized = asg.is_extra ? !isConfirmedAbsent : confirmedCovered;
    const pendingConfirm = !asg.is_extra && !confirmedCovered && !isConfirmedAbsent;

    activeAsgs.push({
      asg,
      areaName,
      posName,
      posLabel,
      clientLabel,
      shiftName,
      schedule,
      workerName,
      confirmedCovered,
      operationallyUtilized,
      pendingConfirm,
    });

    const slotBucketShiftLabel =
      (coverageModeByPosLabel.get(posLabel) ?? 'strict_shift') === 'daily' ? 'Diario' : shiftName;
    const bucket = ensureSlotBucket(posLabel, slotBucketShiftLabel, clientLabel);
    if (asg.is_extra) {
      if (!isConfirmedAbsent) bucket.scheduledExtra += 1;
      const coversExtraReq = reqList.some(
        (rq) =>
          rq.is_extra &&
          rq.position_id === asg.position_id &&
          rq.shift_id === asg.shift_id
      );
      extraShifts.push({
        workerName,
        positionLabel: posLabel,
        clientService: clientLabel,
        schedule: `${shiftName} (${schedule})`,
        utilizationType: coversExtraReq ? 'Requerimiento extra publicado' : 'Refuerzo / reemplazo operacional',
        executed: confirmedCovered,
        utilized: !isConfirmedAbsent,
        hasPunch,
        statusLabel: isConfirmedAbsent
          ? 'Inasistencia informada'
          : hasPunch
          ? 'Utilizado (con marca GV)'
          : 'Utilizado (control operacional)',
      });
    } else {
      bucket.scheduledOrdinary += 1;
    }

    if (operationallyUtilized) bucket.effectiveWorkers += 1;
    else if (pendingConfirm) bucket.pendingConfirmation += 1;

    const csBucket = ensureClientService(areaName, clientLabel, posName);
    csBucket.scheduled += 1;
    if (operationallyUtilized) csBucket.coveredEffective += 1;
  }

  // Group extra shifts utilized by client
  const extraClientMap = new Map<string, number>();
  for (const ex of extraShifts) {
    if (!ex.utilized) continue;
    extraClientMap.set(ex.clientService, (extraClientMap.get(ex.clientService) || 0) + 1);
  }
  const extraShiftsByClient: DailyOperationalReportData['extraShiftsByClient'] = Array.from(extraClientMap.entries())
    .map(([clientService, utilizedCount]) => ({ clientService, utilizedCount }))
    .sort((a, b) => b.utilizedCount - a.utilizedCount || a.clientService.localeCompare(b.clientService));

  // Unassigned required shifts (Section 2): ONLY requirements with 0 assigned workers (no pending punches, no covered replacements/extras)
  const uncoveredRequirements: DailyOperationalReportData['uncoveredRequirements'] = [];
  const cancelledAsgs = asgList.filter((a) => a.status === 'cancelled');

  // Aggregate ordinary requirements by (position_id, shift_id) or daily position when coverage mode is 'daily'
  const reqSlotMap = new Map<
    string,
    {
      positionId: string | null;
      shiftId: string | null;
      isDailyMode: boolean;
      positionLabel: string;
      clientService: string;
      shiftLabel: string;
      requiredCount: number;
    }
  >();
  for (const rq of reqList) {
    if (rq.is_extra) continue;
    const reqCount = Number(rq.required_count ?? rq.count_needed ?? 0);
    if (reqCount <= 0) continue;
    const aObj = Array.isArray(rq.area) ? rq.area[0] : rq.area;
    const pObj = Array.isArray(rq.position) ? rq.position[0] : rq.position;
    const sObj = Array.isArray(rq.shift) ? rq.shift[0] : rq.shift;
    const areaName = aObj?.name || 'Sin Área';
    const posName = pObj?.name || areaName;
    const posLabel = formatOperationalPositionLabel(posName, areaName);
    const clientLabel = resolveOperationalClientFromAssignment({ areaName, positionName: posName });
    const isDailyMode = (coverageModeByPosLabel.get(posLabel) ?? 'strict_shift') === 'daily';
    const shiftLabel = sObj?.name
      ? `${sObj.name} (${String(sObj.start_time || '').slice(0, 5)}–${String(sObj.end_time || '').slice(0, 5)})`
      : 'Turno';
    const key = isDailyMode ? `${posLabel}::__DAILY__` : `${rq.position_id || posLabel}::${rq.shift_id || shiftLabel}`;
    const prev = reqSlotMap.get(key);
    if (prev) {
      prev.requiredCount += reqCount;
    } else {
      reqSlotMap.set(key, {
        positionId: rq.position_id ?? null,
        shiftId: rq.shift_id ?? null,
        isDailyMode,
        positionLabel: posLabel,
        clientService: clientLabel,
        shiftLabel,
        requiredCount: reqCount,
      });
    }
  }

  for (const slot of reqSlotMap.values()) {
    const matchingActive = activeAsgs.filter(
      (item) =>
        item.posLabel === slot.positionLabel &&
        (slot.isDailyMode || !slot.shiftId || item.asg.shift_id === slot.shiftId)
    );
    const assignedCount = matchingActive.length;
    const unassignedCount = Math.max(0, slot.requiredCount - assignedCount);
    if (unassignedCount > 0) {
      uncoveredRequirements.push({
        positionLabel: slot.positionLabel,
        clientService: slot.clientService,
        shiftLabel: slot.shiftLabel,
        requiredCount: slot.requiredCount,
        assignedCount,
        missingCount: unassignedCount,
        originalWorkerName: null,
        assignedWorkerName: matchingActive.map((m) => m.workerName).join(', ') || null,
        reasonLabel: 'Requerimiento sin trabajador asignado en Planificación Diaria',
        coverageStatus: 'Sin asignar',
      });
    }
  }

  // Process attendance records for tardiness, overtime, holidays, omissions, early exits, and concrete pending actions
  const tardinessDetails: DailyOperationalReportData['tardinessDetails'] = [];
  const overtimeDetails: DailyOperationalReportData['overtimeDetails'] = [];
  const holidayDetails: DailyOperationalReportData['holidayDetails'] = [];
  const justifiedAbsences: DailyOperationalReportData['justifiedAbsences'] = [];
  const unexcusedAbsences: DailyOperationalReportData['unexcusedAbsences'] = [];
  const omissions: DailyOperationalReportData['omissions'] = [];
  const earlyExits: DailyOperationalReportData['earlyExits'] = [];
  const pendingActions: DailyOperationalReportData['pendingActions'] = [];
  const seenJustifiedPerson = new Set<string>();
  const seenActionKeys = new Set<string>();
  const addPendingAction = (actionType: string, workerOrTarget: string, detail: string, responsible: string) => {
    const key = `${actionType}|${workerOrTarget}|${detail}`;
    if (seenActionKeys.has(key)) return;
    seenActionKeys.add(key);
    pendingActions.push({ actionType, workerOrTarget, detail, responsible });
  };

  let presentIncludingLate = 0;
  let nightShiftsCompleted = 0;
  let totalTardinessMin = 0;

  for (const r of attList) {
    const workerName = r.personnel ? `${r.personnel.first_name} ${r.personnel.last_name_father}`.trim() : 'Colaborador';
    const areaName = r.area?.name || 'Sin Área';
    const posName = r.position?.name || areaName;
    const posLabel = formatOperationalPositionLabel(posName, areaName);
    const posPolicy = resolvePositionPolicy(posName, positionPolicies);
    const shiftName = r.shift?.name || '—';
    const clientName = resolveOperationalClientFromAssignment({
      explicitClientName: r.client?.name,
      areaName,
      positionName: posName,
    });
    const clientService = r.service?.name ? `${clientName} / ${r.service.name}` : clientName;
    const approvedLeave = leaveByPersonnel.get(r.personnel_id);
    const isOperationalPresence =
      !approvedLeave &&
      !posPolicy.usesPunchControl &&
      !['absent', 'leave', 'day_off'].includes(r.status) &&
      !['called_sick', 'medical_attention_receipt', 'justified_absence', 'unexcused_no_notice'].includes(
        r.incident_type || ''
      );

    const isPresent =
      !approvedLeave &&
      (isOperationalPresence ||
        (!['day_off', 'leave', 'absent', 'scheduled', 'missing_both', 'missing_entry'].includes(r.status) &&
          (['present', 'late', 'early_exit'].includes(r.status) || Boolean(r.actual_entry_at))));
    if (isPresent && !approvedLeave && !r.is_extra) {
      presentIncludingLate++;
      if (r.crosses_midnight) nightShiftsCompleted++;
    }

    if (
      approvedLeave ||
      r.status === 'leave' ||
      r.incident_type === 'justified_absence' ||
      r.incident_type === 'called_sick' ||
      r.incident_type === 'medical_attention_receipt'
    ) {
      if (!seenJustifiedPerson.has(r.personnel_id)) {
        seenJustifiedPerson.add(r.personnel_id);
        justifiedAbsences.push({
          workerName,
          areaName: posLabel,
          categoryLabel: approvedLeave
            ? approvedLeave.label
            : r.incident_type === 'medical_attention_receipt'
            ? 'Enfermedad con comprobante de atención'
            : r.incident_type === 'called_sick'
            ? 'Enfermedad informada sin respaldo'
            : 'Ausencia justificada',
        });
      }
    } else if (r.status === 'absent') {
      unexcusedAbsences.push({
        workerName,
        areaName: posLabel,
        shiftName,
        notes: r.incident_notes || 'Sin justificación registrada',
      });
    } else {
      // Check unpaired punches in geovictoria_punches for missing_exit diagnostic clarity
      const dayPunches = (punchesByPerson.get(r.personnel_id) || []).filter(
        (p) => p.punch_date_cl === targetDate && p.punch_at !== r.actual_entry_at
      );
      const unpairedNote =
        r.status === 'missing_exit' && dayPunches.length > 0
          ? `Registra marca reloj sin parear a las ${fmtChileTime(dayPunches[dayPunches.length - 1].punch_at)} (${dayPunches[dayPunches.length - 1].punch_type})`
          : null;

      if (posPolicy.usesPunchControl && r.status === 'missing_entry') {
        omissions.push({
          workerName,
          positionLabel: posLabel,
          shiftName,
          typeLabel: 'Falta marcación de entrada',
          diagnosticNote: null,
        });
        addPendingAction(
          'Regularizar omisión de entrada',
          workerName,
          `${posLabel} · ${shiftName}`,
          'Supervisor de Turno / RRHH'
        );
      } else if (posPolicy.usesPunchControl && r.status === 'missing_both') {
        const revMatch = reviewConfirmedList.find((rc) => rc.personnelId === r.personnel_id);
        omissions.push({
          workerName,
          positionLabel: posLabel,
          shiftName,
          typeLabel: 'Sin marcación de entrada ni salida',
          diagnosticNote: revMatch
            ? `Asistencia confirmada (${revMatch.confirmedBy}) — omisiones conservadas`
            : 'Sin marcas registradas en GeoVictoria',
        });
        addPendingAction(
          'Verificar asistencia',
          workerName,
          `${posLabel} · ${shiftName}`,
          'Supervisor de Turno / RRHH'
        );
      } else if (posPolicy.usesPunchControl && r.status === 'missing_exit') {
        omissions.push({
          workerName,
          positionLabel: posLabel,
          shiftName,
          typeLabel: 'Falta marcación de salida',
          diagnosticNote: unpairedNote,
        });
        addPendingAction(
          'Regularizar omisión de salida',
          workerName,
          `${posLabel} · ${shiftName}${unpairedNote ? ` (${unpairedNote})` : ''}`,
          'Supervisor de Turno / RRHH'
        );
      }
    }

    // Tardiness using unified transport attribution rules (A-G), respecting approved leave & position policy
    const rawLateMin = Math.max(0, Number(r.raw_tardiness_minutes ?? r.tardiness_minutes ?? 0));
    const lateMin = Math.max(0, Number(r.tardiness_minutes ?? 0));
    const isLateJust = isLateJustifiedRecord(r);
    if (!approvedLeave && posPolicy.standardTardinessTreatment && (lateMin >= 1 || rawLateMin >= 1 || isLateJust)) {
      const asgTrs = trListByAsg.get(r.shift_assignment_id) || [];
      const personTrs = trListByPerson.get(r.personnel_id) || [];
      const trsForRec = asgTrs.length > 0 ? asgTrs : personTrs;
      const attr = resolveTardinessTransportAttribution({
        shiftRequiresTransport: r.shift?.requires_transport ?? null,
        personnelRequiresTransport: r.personnel?.requires_transport ?? null,
        transportRequests: trsForRec,
        isDriverInColleaguePickups: driverIdsInColleaguePickups.has(r.personnel_id),
        existingIncidentType: r.incident_type,
        existingIncidentStatus: r.incident_status,
        existingAutoComment: r.auto_comment,
        existingIncidentNotes: r.incident_notes,
      });

      const displayLateMinutes =
        attr.decision === 'transport_justified'
          ? (rawLateMin > 0 ? rawLateMin : lateMin)
          : (lateMin > 0 ? lateMin : rawLateMin);

      tardinessDetails.push({
        workerName,
        positionLabel: posLabel,
        scheduledTime: r.shift?.start_time ? String(r.shift.start_time).slice(0, 5) : '—',
        actualEntryTime: fmtChileTime(r.rectified_entry_at || r.interpreted_entry_at || r.actual_entry_at),
        minutes: displayLateMinutes,
        transportModality: attr.modalityLabel,
        validationStatus: attr.statusLabel,
        decision: attr.decision,
      });

      if (attr.decision !== 'transport_justified') {
        totalTardinessMin += lateMin;
        if (attr.decision === 'pending' && !['admin_resolved', 'dismissed'].includes(r.incident_status)) {
          addPendingAction(
            'Validar atraso',
            workerName,
            `${lateMin} min · ${posLabel}`,
            'Supervisor de Turno / RRHH'
          );
        }
      }
    }

    // Holidays + Ordinary Overtime (associated automatically with client service extensions)
    const detectedHe = getDetectedOvertimeMinutes(r);
    const holCalc = calculateHolidayWorkedBreakdown({
      actualEntryAt: r.actual_entry_at,
      actualExitAt: r.actual_exit_at,
      scheduledEndAt: r.scheduled_end_at,
      breakMinutes: r.break_minutes,
      status: r.status,
      holidays: activeHolidays,
      ordinaryDetectedOvertimeMinutes: detectedHe,
    });

    if (!approvedLeave && posPolicy.standardOvertimeTreatment && holCalc.ordinaryOvertimeMinutes > 0) {
      const assoc = associateOvertimeWithExtensions({
        ordinaryMinutes: holCalc.ordinaryOvertimeMinutes,
        clientName,
        extensionsByClient,
        toleranceMinutes: extensionToleranceMinutes,
      });
      const isManuallyValidated = r.overtime_validation_status === 'validated';
      const isManuallyRejected = r.overtime_validation_status === 'rejected';
      const authorizedMinutes = isManuallyValidated
        ? Math.min(holCalc.ordinaryOvertimeMinutes, Number(r.approved_overtime_minutes || holCalc.ordinaryOvertimeMinutes))
        : isManuallyRejected
        ? 0
        : assoc.associatedMinutes;
      const nonAuthorizedMinutes = isManuallyValidated
        ? Math.max(0, holCalc.ordinaryOvertimeMinutes - authorizedMinutes)
        : isManuallyRejected
        ? holCalc.ordinaryOvertimeMinutes
        : 0;
      const pendingMinutes = isManuallyValidated || isManuallyRejected
        ? 0
        : assoc.pendingMinutes;
      const reasonText = isManuallyValidated
        ? r.overtime_validation_notes || 'Validada manualmente en HRM'
        : isManuallyRejected
        ? r.overtime_validation_notes || 'No autorizada por resolución administrativa'
        : assoc.reason;

      overtimeDetails.push({
        workerName,
        positionLabel: posLabel,
        clientService,
        ordinaryMinutes: holCalc.ordinaryOvertimeMinutes,
        authorizedMinutes,
        nonAuthorizedMinutes,
        pendingMinutes,
        holidayMinutes: holCalc.holidayWorkedMinutes,
        overtimeReason: reasonText,
      });
      if (pendingMinutes > 0) {
        addPendingAction(
          'Revisar horas extraordinarias',
          workerName,
          `${pendingMinutes} min pendientes (${reasonText})`,
          'RRHH / Cierre de Asistencia'
        );
      }
    }

    if (holCalc.holidayWorkedMinutes > 0) {
      holidayDetails.push({
        workerName,
        holidayMinutes: holCalc.holidayWorkedMinutes,
        holidayNames: holCalc.holidayNames,
        breakReviewRequired: holCalc.holidayBreakReviewRequired,
      });
    }

    // Early exits (applying Blue Express / DHL policy)
    if (Number(r.early_exit_minutes || 0) > 0) {
      const policy = isOperationallyAuthorizedEarlyExit({
        explicitAuthorized: r.early_exit_authorized,
        serviceAllowEarlyExit: r.service?.allow_early_exit,
        areaName,
        positionName: posName,
        hasEntryAndExit: Boolean(r.actual_entry_at && r.actual_exit_at),
      });
      earlyExits.push({
        workerName,
        clientService,
        minutes: Number(r.early_exit_minutes || 0),
        authorized: policy.authorized,
        policyNote: policy.policyLabel,
      });
      if (!policy.authorized && !['admin_resolved', 'dismissed'].includes(r.incident_status)) {
        addPendingAction(
          'Verificar salida anticipada',
          workerName,
          `${r.early_exit_minutes} min · ${clientService}`,
          'Supervisor de Turno'
        );
      }
    }
  }

  // Personnel novelties against published roster (Section 5)
  // Exclude pre-existing vacations/leaves where worker was NOT originally scheduled in the published roster
  const absencesAndReplacements: DailyOperationalReportData['absencesAndReplacements'] = [];
  const seenAbsencePerson = new Set<string>();

  for (const [pid, lv] of leaveByPersonnel.entries()) {
    const cancelledPublishedAsg = cancelledAsgs.find((c) => c.personnel_id === pid && c.is_published !== false);
    const activeAsgForPerson = activeAsgs.find((a) => a.asg.personnel_id === pid && !a.asg.is_extra);
    const relevantAsg = cancelledPublishedAsg || activeAsgForPerson?.asg;
    if (!relevantAsg) {
      // Pre-existing leave/vacation with no published shift on targetDate -> omit from daily novelties
      continue;
    }

    seenAbsencePerson.add(pid);
    const pObj = Array.isArray(relevantAsg.position) ? relevantAsg.position[0] : relevantAsg.position;
    const aObj = Array.isArray(relevantAsg.area) ? relevantAsg.area[0] : relevantAsg.area;
    const sObj = Array.isArray(relevantAsg.shift) ? relevantAsg.shift[0] : relevantAsg.shift;

    const posAndShift = `${formatOperationalPositionLabel(pObj?.name || aObj?.name, aObj?.name)} · ${sObj?.name || 'Turno'}`;

    const repl = activeAsgs.find(
      (m) =>
        m.asg.is_extra &&
        m.asg.position_id === relevantAsg.position_id &&
        m.asg.shift_id === relevantAsg.shift_id &&
        m.operationallyUtilized
    );

    absencesAndReplacements.push({
      workerName: lv.workerName,
      positionAndShift: posAndShift,
      absenceType: lv.label,
      justificationStatus: 'Aprobada en HRM',
      replacementWorkerName: repl ? repl.workerName : null,
      replacementModality: repl ? 'Turno extra' : 'Sin reemplazo asociado',
      finalCoverageStatus: repl ? 'Cubierto por reemplazo' : 'Sin cobertura directa',
    });

    if (!seenJustifiedPerson.has(pid)) {
      seenJustifiedPerson.add(pid);
      justifiedAbsences.push({
        workerName: lv.workerName,
        areaName: posAndShift,
        categoryLabel: lv.label,
      });
    }
  }

  for (const rec of attList) {
    if (seenAbsencePerson.has(rec.personnel_id)) continue;
    const approvedLv = leaveByPersonnel.get(rec.personnel_id);
    if (approvedLv) {
      seenAbsencePerson.add(rec.personnel_id);
      const wName = rec.personnel ? `${rec.personnel.first_name} ${rec.personnel.last_name_father}`.trim() : approvedLv.workerName;
      const posLbl = formatOperationalPositionLabel(rec.position?.name || rec.area?.name, rec.area?.name);
      absencesAndReplacements.push({
        workerName: wName,
        positionAndShift: `${posLbl} · ${rec.shift?.name || 'Turno'}`,
        absenceType: approvedLv.label,
        justificationStatus: 'Aprobada en HRM',
        replacementWorkerName: null,
        replacementModality: 'Sin reemplazo asociado',
        finalCoverageStatus: 'Ausencia aprobada (sin reemplazo)',
      });
      continue;
    }
    if (rec.status === 'absent' || rec.incident_type === 'called_sick' || rec.incident_type === 'medical_attention_receipt') {
      seenAbsencePerson.add(rec.personnel_id);
      const wName = rec.personnel ? `${rec.personnel.first_name} ${rec.personnel.last_name_father}`.trim() : 'Colaborador';
      const posLbl = formatOperationalPositionLabel(rec.position?.name || rec.area?.name, rec.area?.name);
      absencesAndReplacements.push({
        workerName: wName,
        positionAndShift: `${posLbl} · ${rec.shift?.name || 'Turno'}`,
        absenceType:
          rec.incident_type === 'called_sick'
            ? 'Enfermedad informada sin respaldo'
            : rec.incident_type === 'medical_attention_receipt'
            ? 'Enfermedad con comprobante de atención'
            : rec.incident_type === 'unexcused_no_notice'
            ? 'Inasistencia sin aviso'
            : 'Ausencia pendiente de clasificación',
        justificationStatus: rec.incident_type === 'called_sick' ? 'Enfermedad informada' : 'Inasistencia efectiva',
        replacementWorkerName: null,
        replacementModality: '—',
        finalCoverageStatus: 'Sin reemplazo',
      });
    }
  }

  for (const item of activeAsgs) {
    if (seenAbsencePerson.has(item.asg.personnel_id)) continue;
    if (item.asg.attendance_status === 'absent') {
      seenAbsencePerson.add(item.asg.personnel_id);
      absencesAndReplacements.push({
        workerName: item.workerName,
        positionAndShift: `${item.posLabel} · ${item.shiftName}`,
        absenceType: 'Ausencia informada por supervisor (pendiente de clasificación)',
        justificationStatus: 'Pendiente de revisión RRHH / ADMIN',
        replacementWorkerName: null,
        replacementModality: '—',
        finalCoverageStatus: 'Sin reemplazo',
      });
    }
  }

  // Overtime summary grouped by client (Section 7)
  const otClientMap = new Map<
    string,
    {
      clientService: string;
      workers: Set<string>;
      totalMinutes: number;
      authorizedMinutes: number;
      nonAuthorizedMinutes: number;
      pendingMinutes: number;
      reasons: Set<string>;
    }
  >();
  for (const o of overtimeDetails) {
    const key = o.clientService;
    if (!otClientMap.has(key)) {
      otClientMap.set(key, {
        clientService: key,
        workers: new Set(),
        totalMinutes: 0,
        authorizedMinutes: 0,
        nonAuthorizedMinutes: 0,
        pendingMinutes: 0,
        reasons: new Set(),
      });
    }
    const g = otClientMap.get(key)!;
    g.workers.add(o.workerName);
    g.totalMinutes += o.ordinaryMinutes;
    g.authorizedMinutes += o.authorizedMinutes;
    g.nonAuthorizedMinutes += o.nonAuthorizedMinutes;
    g.pendingMinutes += o.pendingMinutes;
    g.reasons.add(o.overtimeReason);
  }
  const overtimeByClient: DailyOperationalReportData['overtimeByClient'] = Array.from(otClientMap.values()).map((g) => ({
    clientService: g.clientService,
    workersCount: g.workers.size,
    totalMinutes: g.totalMinutes,
    authorizedMinutes: g.authorizedMinutes,
    nonAuthorizedMinutes: g.nonAuthorizedMinutes,
    pendingMinutes: g.pendingMinutes,
    statusReason:
      g.pendingMinutes === 0
        ? Array.from(g.reasons)[0] || 'Autorizadas'
        : g.authorizedMinutes > 0
        ? 'Parcialmente autorizadas por extensión; diferencia pendiente'
        : 'Pendiente de validación',
  }));

  // New automatic warning letter proposals (Section 12)
  const newWarningProposals: DailyOperationalReportData['newWarningProposals'] = [];
  const seenWarningWorkers = new Set<string>();
  for (const wl of (warningLetterRows || []) as Array<{
    personnel_id: string;
    trigger_type?: string | null;
    summary_reason?: string | null;
    status?: string | null;
    event_dates?: Array<{ date?: string }> | null;
    created_at?: string | null;
    personnel?: { first_name?: string; last_name_father?: string } | Array<{ first_name?: string; last_name_father?: string }> | null;
  }>) {
    const matchesTargetDate =
      (Array.isArray(wl.event_dates) && wl.event_dates.some((ev) => ev?.date === targetDate)) ||
      String(wl.created_at || '').slice(0, 10) === targetDate;
    if (!matchesTargetDate) continue;
    const pObj = Array.isArray(wl.personnel) ? wl.personnel[0] : wl.personnel;
    const wName = pObj ? `${pObj.first_name || ''} ${pObj.last_name_father || ''}`.trim() : 'Colaborador';
    seenWarningWorkers.add(`${wl.personnel_id}|${wl.trigger_type || ''}`);
    newWarningProposals.push({
      workerName: wName,
      causal: wl.summary_reason || wl.trigger_type || 'Causal disciplinaria',
      authorizationStatus: wl.status === 'pending_signature' ? 'Pendiente firma de Gerencia' : 'Propuesta en revisión (sin emitir)',
    });
  }
  const { data: gvWarningCfg } = await supabase
    .from('geovictoria_integration_settings')
    .select('tardiness_warning_threshold_minutes')
    .eq('id', 1)
    .maybeSingle();
  const tardinessWarningThreshold = Math.max(1, Number(gvWarningCfg?.tardiness_warning_threshold_minutes ?? 25));

  // Also surface eligible >= threshold attributable tardiness or confirmed unexcused absences not yet generated as proposals for targetDate
  for (const t of tardinessDetails) {
    const tPolicy = resolvePositionPolicy(t.positionLabel, positionPolicies);
    if (t.decision !== 'transport_justified' && t.minutes >= tardinessWarningThreshold && tPolicy.autoDisciplinaryTardiness) {
      const already = newWarningProposals.some((p) => p.workerName === t.workerName && /atraso/i.test(p.causal));
      if (!already) {
        newWarningProposals.push({
          workerName: t.workerName,
          causal: `Atraso atribuible de ${t.minutes} min (umbral ${tardinessWarningThreshold} min)`,
          authorizationStatus: 'Propuesta automática pendiente de firma Gerencia',
        });
      }
    }
  }
  for (const u of unexcusedAbsences) {
    const already = newWarningProposals.some((p) => p.workerName === u.workerName && /inasistencia/i.test(p.causal));
    if (!already) {
      newWarningProposals.push({
        workerName: u.workerName,
        causal: `Inasistencia injustificada confirmada (${u.shiftName})`,
        authorizationStatus: 'Propuesta automática pendiente de firma Gerencia',
      });
    }
  }

  for (const al of (pendingAlerts || []) as Array<{ alert_type: string; status: string }>) {
    if (al.status === 'pending_no_supervisor') {
      addPendingAction('Alerta sin supervisor asignado', 'Operación', `Alerta ${al.alert_type}`, 'ADMIN / RRHH');
    }
  }

  // Consolidate staffing by Cargo (maintaining exact per-slot calculation internally without cross-shift/cross-position compensation)
  interface PosAgg {
    positionLabel: string;
    clientAreaLabel: string;
    required: number;
    scheduledOrdinary: number;
    scheduledExtra: number;
    effectiveWorkers: number;
    coveredEffective: number;
    surplus: number;
    pendingConfirmation: number;
    gap: number;
    shiftGapDetails: Array<{ shiftLabel: string; required: number; covered: number; gap: number }>;
  }
  const posAggMap = new Map<string, PosAgg>();
  for (const b of slotStats.values()) {
    const slotCovered = b.required > 0 ? Math.min(b.required, b.effectiveWorkers) : 0;
    const slotSurplus = b.required > 0 ? Math.max(0, b.effectiveWorkers - b.required) : 0;
    const slotGap = b.required > 0 ? Math.max(0, b.required - slotCovered) : 0;

    let agg = posAggMap.get(b.positionLabel);
    if (!agg) {
      agg = {
        positionLabel: b.positionLabel,
        clientAreaLabel: b.clientAreaLabel,
        required: 0,
        scheduledOrdinary: 0,
        scheduledExtra: 0,
        effectiveWorkers: 0,
        coveredEffective: 0,
        surplus: 0,
        pendingConfirmation: 0,
        gap: 0,
        shiftGapDetails: [],
      };
      posAggMap.set(b.positionLabel, agg);
    }
    agg.required += b.required;
    agg.scheduledOrdinary += b.scheduledOrdinary;
    agg.scheduledExtra += b.scheduledExtra;
    agg.effectiveWorkers += b.effectiveWorkers;
    agg.coveredEffective += slotCovered;
    agg.surplus += slotSurplus;
    agg.pendingConfirmation += b.pendingConfirmation;
    agg.gap += slotGap;
    if (slotGap > 0) {
      agg.shiftGapDetails.push({
        shiftLabel: b.shiftLabel,
        required: b.required,
        covered: slotCovered,
        gap: slotGap,
      });
    }
  }

  const allConsolidated = Array.from(posAggMap.values());
  const staffingCompliance: DailyOperationalReportData['staffingCompliance'] = allConsolidated
    .filter((agg) => agg.required > 0)
    .map((agg) => {
      const totalScheduled = agg.scheduledOrdinary + agg.scheduledExtra;
      const effectiveStaffingPct = Number(((agg.effectiveWorkers / agg.required) * 100).toFixed(1));
      const compliancePct = Math.min(100, Number(((agg.coveredEffective / agg.required) * 100).toFixed(1)));
      return {
        positionLabel: agg.positionLabel,
        shiftLabel: agg.shiftGapDetails.map((g) => g.shiftLabel).join(', ') || 'Consolidado',
        clientAreaLabel: agg.clientAreaLabel,
        required: agg.required,
        scheduledOrdinary: agg.scheduledOrdinary,
        scheduledExtra: agg.scheduledExtra,
        totalScheduled,
        effectiveWorkers: agg.effectiveWorkers,
        effectiveStaffingPct,
        coveredEffective: agg.coveredEffective,
        surplus: agg.surplus,
        pendingConfirmation: agg.pendingConfirmation,
        gap: agg.gap,
        compliancePct,
        shiftGapDetails: agg.shiftGapDetails,
      };
    })
    .sort((a, b) => b.gap - a.gap || a.positionLabel.localeCompare(b.positionLabel));

  const unrequiredStaffing: NonNullable<DailyOperationalReportData['unrequiredStaffing']> = allConsolidated
    .filter((agg) => agg.required === 0)
    .map((agg) => ({
      positionLabel: agg.positionLabel,
      scheduledOrdinary: agg.scheduledOrdinary,
      scheduledExtra: agg.scheduledExtra,
      effectiveWorkers: agg.effectiveWorkers,
      note: 'Cargo sin requerimiento operacional configurado (excluido del % global)',
    }))
    .sort((a, b) => a.positionLabel.localeCompare(b.positionLabel));

  const staffingByClientService = Array.from(clientServiceStats.values()).map((s) => ({
    ...s,
    compliancePct: s.scheduled > 0 ? Math.round((s.coveredEffective / s.scheduled) * 100) : 100,
  }));

  const requiredHeadcount = staffingCompliance.reduce((a, s) => a + s.required, 0);
  const scheduledOrdinary = staffingCompliance.reduce((a, s) => a + s.scheduledOrdinary, 0);
  const effectiveStaffingCount = staffingCompliance.reduce((a, s) => a + s.effectiveWorkers, 0);
  const coveredEffective = staffingCompliance.reduce((a, s) => a + s.coveredEffective, 0);
  const totalSurplusCount = staffingCompliance.reduce((a, s) => a + s.surplus, 0);
  const unrequiredStaffCount = unrequiredStaffing.reduce((a, u) => a + u.scheduledOrdinary + u.scheduledExtra, 0);
  const complianceDenom = requiredHeadcount > 0 ? requiredHeadcount : scheduledOrdinary;
  const effectiveStaffingPct =
    requiredHeadcount > 0
      ? Number(((effectiveStaffingCount / requiredHeadcount) * 100).toFixed(1))
      : complianceDenom > 0
      ? 0
      : 0;
  const compliancePct =
    requiredHeadcount > 0 ? Number(((coveredEffective / requiredHeadcount) * 100).toFixed(1)) : 0;

  // Transport summary
  const absentPersonnelIds = new Set(attList.filter((r) => r.status === 'absent').map((r) => r.personnel_id));
  const transportBonusesCount = ((workerBonusRows || []) as Array<{
    bonus_type?: { name?: string | null } | Array<{ name?: string | null }> | null;
  }>).filter((b) => {
    const bt = Array.isArray(b.bonus_type) ? b.bonus_type[0] : b.bonus_type;
    return /transport|moviliz|veh[ií]culo|colega|propio/i.test(String(bt?.name || ''));
  }).length;
  const transportSummary = computeTransportSummaryForReport({
    transportRequests: (transportReqs || []) as RawDailyTransportRequest[],
    absentPersonnelIds,
    transportBonusesCount,
  });

  const formattedDate = new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    dateStyle: 'long',
  }).format(new Date(`${targetDate}T12:00:00`));

  const generatedAtChile = new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    dateStyle: 'short',
    timeStyle: 'short',
    hour12: false,
  }).format(new Date());

  const tardinessAttributable = tardinessDetails.filter((t) => t.decision === 'attributable');
  const tardinessTransport = tardinessDetails.filter((t) => t.decision === 'transport_justified');
  const tardinessPending = tardinessDetails.filter((t) => t.decision === 'pending');
  const missingBothCount = omissions.filter((o) => o.typeLabel === 'Sin marcación de entrada ni salida').length;

  const conclusions: string[] = [];
  conclusions.push(`Cumplimiento de dotación requerida: ${coveredEffective} de ${requiredHeadcount} (${compliancePct}%).`);
  if (uncoveredRequirements.length > 0) {
    const totalUnassigned = uncoveredRequirements.reduce((a, u) => a + u.missingCount, 0);
    conclusions.push(`Turnos requeridos sin asignar: ${totalUnassigned} (${uncoveredRequirements.length} bloque/s).`);
  }
  conclusions.push(`Turnos extras utilizados: ${extraShifts.filter((e) => e.utilized).length}.`);

  const reviewConfirmationsNote =
    reviewConfirmedList.length > 0
      ? `Antecedente de revisión no persistido en Producción: ${reviewConfirmedList
          .map((r) => `${r.workerName || r.personnelId || r.assignmentId} (${r.reason} — confirmado por ${r.confirmedBy})`)
          .join('; ')}.`
      : null;

  return {
    targetDate,
    formattedDate,
    generatedAtChile,
    extensionToleranceMinutes,
    reviewConfirmationsNote,
    executiveSummary: {
      requiredHeadcount,
      scheduledOrdinary,
      effectiveStaffingCount,
      effectiveStaffingPct,
      coveredEffective,
      compliancePct,
      totalSurplusCount,
      unrequiredStaffCount,
      presentIncludingLate,
      nightShiftsCompleted,
      uncoveredSlotsCount: uncoveredRequirements.reduce((a, u) => a + u.missingCount, 0),
      tardinessCount: tardinessDetails.length,
      tardinessMinutes: totalTardinessMin,
      tardinessAttributableCount: tardinessAttributable.length,
      tardinessAttributableMinutes: tardinessAttributable.reduce((a, t) => a + t.minutes, 0),
      tardinessTransportCount: tardinessTransport.length,
      tardinessTransportMinutes: tardinessTransport.reduce((a, t) => a + t.minutes, 0),
      tardinessPendingCount: tardinessPending.length,
      ordinaryOvertimeMinutes: overtimeDetails.reduce((a, o) => a + o.ordinaryMinutes, 0),
      ordinaryOvertimeAuthorizedMinutes: overtimeDetails.reduce((a, o) => a + o.authorizedMinutes, 0),
      ordinaryOvertimeNonAuthorizedMinutes: overtimeDetails.reduce((a, o) => a + o.nonAuthorizedMinutes, 0),
      ordinaryOvertimePendingMinutes: overtimeDetails.reduce((a, o) => a + o.pendingMinutes, 0),
      holidayWorkedMinutes: holidayDetails.reduce((a, h) => a + h.holidayMinutes, 0),
      justifiedAbsences: justifiedAbsences.length,
      unexcusedAbsences: unexcusedAbsences.length,
      personnelNoveltiesCount: absencesAndReplacements.length,
      missingEntries: omissions.filter((o) => o.typeLabel === 'Falta marcación de entrada').length,
      missingExits: omissions.filter((o) => o.typeLabel === 'Falta marcación de salida').length,
      missingBoth: missingBothCount,
      extraScheduled: extraShifts.length,
      extraExecuted: extraShifts.filter((e) => e.executed).length,
      extraPendingConfirmation: extraShifts.filter((e) => !e.executed).length,
      extraUtilized: extraShifts.filter((e) => e.utilized).length,
      extensionsCount: extensions.length,
      extensionsMinutes: extensions.reduce((a, e) => a + e.minutes, 0),
      earlyExitsTotal: earlyExits.length,
      earlyExitsUnauthorized: earlyExits.filter((e) => !e.authorized).length,
      pendingActionsCount: pendingActions.length,
      newWarningProposalsCount: newWarningProposals.length,
      transportOwnBonusCount: transportSummary.ownBonusTransport.total,
      transportColleaguePickupsCount: transportSummary.colleaguePickups.total,
      transportContractedCount: transportSummary.contractedTransport.total,
      transportTotalCount: transportSummary.totals.total,
    },
    uncoveredRequirements,
    staffingCompliance,
    unrequiredStaffing,
    staffingByClientService,
    tardinessDetails,
    overtimeByClient,
    overtimeDetails,
    holidayDetails,
    absencesAndReplacements,
    justifiedAbsences,
    unexcusedAbsences,
    omissions,
    extraShifts,
    extraShiftsByClient,
    extensions,
    earlyExits,
    transportSummary,
    newWarningProposals,
    pendingActions,
    conclusions,
  };
}

export function renderDailyOperationalReportHtml(data: DailyOperationalReportData): string {
  const s = data.executiveSummary;
  const logoUri = getMinerquimLogoDataUri();
  const priorityIssues: string[] = [];
  if (s.uncoveredSlotsCount > 0) {
    priorityIssues.push(`${s.uncoveredSlotsCount} turno(s) requerido(s) sin asignar`);
  }
  if (s.unexcusedAbsences > 0) {
    priorityIssues.push(`${s.unexcusedAbsences} inasistencia(s) injustificada(s)`);
  }
  if (s.missingEntries + s.missingExits > 0) {
    priorityIssues.push(`${s.missingEntries} falta(s) de entrada y ${s.missingExits} falta(s) de salida`);
  }
  if (s.earlyExitsUnauthorized > 0) {
    priorityIssues.push(`${s.earlyExitsUnauthorized} salida(s) anticipada(s) no autorizada(s)`);
  }
  if (s.ordinaryOvertimePendingMinutes > 0) {
    priorityIssues.push(`${formatMinutesAsHoursMinutes(s.ordinaryOvertimePendingMinutes)} de HE pendientes de validación`);
  }

  const row = (cells: string[]) =>
    `<tr>${cells.map((c) => `<td style="padding:6px 9px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${c}</td>`).join('')}</tr>`;
  const th = (cols: string[]) =>
    `<tr>${cols.map((c) => `<th align="left" style="padding:6px 9px;background:#f1f5f9;border-bottom:1px solid #cbd5e1;font-size:11px;color:#0f172a;text-transform:uppercase;">${c}</th>`).join('')}</tr>`;

  const ts = data.transportSummary || {
    ownBonusTransport: { ingreso: 0, salida: 0, total: 0, executed: 0 },
    colleaguePickups: { ingreso: 0, salida: 0, total: 0, executed: 0, passengersCovered: 0 },
    contractedTransport: { ingreso: 0, salida: 0, total: 0, executed: 0 },
    totals: { ingreso: 0, salida: 0, total: 0, executed: 0, scheduledPending: 0, transportBonusesCount: 0 },
    accountingCriterion: '',
  };

  const unauthorizedEarlyExits = (data.earlyExits || []).filter((e) => !e.authorized);
  const pendingOvertimeNominal = (data.overtimeDetails || []).filter((o) => o.pendingMinutes > 0);
  const otByClient = data.overtimeByClient || [];
  const extrasByClient = data.extraShiftsByClient || [];
  const proposals = data.newWarningProposals || [];

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <div style="max-width:920px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:16px 22px;display:flex;align-items:center;justify-content:space-between;gap:16px;">
      <div>
        <div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#fb923c;font-weight:700;">Grupo Minerquim · Informe Ejecutivo</div>
        <h1 style="margin:4px 0 0 0;font-size:18px;">Informe Diario de Gestión Operacional</h1>
        <div style="font-size:12px;color:#cbd5e1;margin-top:4px;">Fecha: <strong>${escapeHtml(data.formattedDate)}</strong> (${escapeHtml(data.targetDate)}) · Generado: ${escapeHtml(data.generatedAtChile)}</div>
        <div style="display:inline-block;margin-top:6px;padding:2px 8px;border-radius:4px;background:#f97316;color:#fff;font-size:11px;font-weight:600;">PRELIMINAR · SUJETO A CIERRE DE ASISTENCIA</div>
      </div>
      ${logoUri ? `<img src="${logoUri}" alt="Logo Grupo Minerquim" style="height:44px;width:auto;background:#ffffff;padding:4px 8px;border-radius:8px;" />` : ''}
    </div>

    <div style="padding:18px 22px;">
      ${data.reviewConfirmationsNote ? `<div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:8px 12px;margin-bottom:12px;font-size:11px;color:#1e3a8a;"><strong>Nota de revisión:</strong> ${escapeHtml(data.reviewConfirmationsNote)}</div>` : ''}
      <div style="display:flex;flex-wrap:wrap;gap:12px;margin-bottom:14px;">
        ${(() => {
          const pct = Number(s.compliancePct || 0);
          const covColors =
            s.requiredHeadcount <= 0
              ? { bg: '#f8fafc', border: '#cbd5e1', title: '#475569', val: '#334155', sub: '#64748b' }
              : pct >= 95
              ? { bg: '#ecfdf5', border: '#a7f3d0', title: '#065f46', val: '#047857', sub: '#065f46' }
              : pct >= 75
              ? { bg: '#fffbeb', border: '#fde68a', title: '#92400e', val: '#b45309', sub: '#92400e' }
              : { bg: '#fef2f2', border: '#fecaca', title: '#991b1b', val: '#b91c1c', sub: '#991b1b' };
          return `<div style="flex:1;min-width:190px;background:${covColors.bg};border:1px solid ${covColors.border};border-radius:8px;padding:10px 14px;">
          <div style="font-size:11px;text-transform:uppercase;color:${covColors.title};font-weight:700;">Cobertura de Requerimientos</div>
          <div style="font-size:24px;font-weight:800;color:${covColors.val};margin-top:2px;">${s.requiredHeadcount > 0 ? `${s.compliancePct}%` : 'No aplica'}</div>
          <div style="font-size:11px;color:${covColors.sub};">${s.requiredHeadcount > 0 ? `${s.coveredEffective} de ${s.requiredHeadcount} cubiertos · Dotación efectiva: ${s.effectiveStaffingCount ?? s.coveredEffective}/${s.requiredHeadcount} (${s.effectiveStaffingPct ?? s.compliancePct}%)` : 'Sin requerimientos operacionales registrados para esta fecha'}</div>
        </div>`;
        })()}
        <div style="flex:2;min-width:260px;background:${priorityIssues.length > 0 ? '#fef2f2' : '#f8fafc'};border:1px solid ${priorityIssues.length > 0 ? '#fecaca' : '#e2e8f0'};border-radius:8px;padding:10px 14px;">
          <div style="font-size:11px;text-transform:uppercase;color:${priorityIssues.length > 0 ? '#991b1b' : '#475569'};font-weight:700;">Desviaciones Prioritarias</div>
          <div style="font-size:12px;color:${priorityIssues.length > 0 ? '#7f1d1d' : '#334155'};margin-top:4px;">
            ${priorityIssues.length > 0 ? priorityIssues.map((p) => `• ${escapeHtml(p)}`).join('<br/>') : 'Sin desviaciones críticas pendientes.'}
          </div>
        </div>
      </div>

      <h2 style="font-size:14px;margin:0 0 8px 0;">1. Resumen Ejecutivo</h2>
      <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;margin-bottom:16px;">
        ${row([
          `<strong>Dotación efectiva (cargos c/req.):</strong> ${s.requiredHeadcount > 0 ? `${s.effectiveStaffingCount ?? s.coveredEffective}/${s.requiredHeadcount} (${s.effectiveStaffingPct ?? s.compliancePct}%)` : 'No aplica (sin requerimientos)'}`,
          `<strong>Cobertura de requerimientos:</strong> ${s.requiredHeadcount > 0 ? `${s.coveredEffective}/${s.requiredHeadcount} (${s.compliancePct}%)` : 'No aplica (sin requerimientos)'}`,
        ])}
        ${row([`<strong>Turnos requeridos sin asignar:</strong> ${s.uncoveredSlotsCount}`, `<strong>Excedentes sobre requerimientos:</strong> ${s.totalSurplusCount ?? 0}`])}
        ${row([`<strong>Turnos extras utilizados:</strong> ${s.extraUtilized}`, `<strong>Novedades de personal:</strong> ${s.personnelNoveltiesCount ?? (data.absencesAndReplacements || []).length}`])}
        ${row([`<strong>Atrasos atribuibles al trabajador:</strong> ${s.tardinessAttributableCount} (${s.tardinessAttributableMinutes} min)`, `<strong>Atrasos justificados por transporte:</strong> ${s.tardinessTransportCount} (${s.tardinessTransportMinutes} min)`])}
        ${row([`<strong>HE autorizadas:</strong> ${formatMinutesAsHoursMinutes(s.ordinaryOvertimeAuthorizedMinutes)} (${s.ordinaryOvertimeAuthorizedMinutes} min) · No aut.: ${s.ordinaryOvertimeNonAuthorizedMinutes ?? 0} min`, `<strong>HE pendientes de validación:</strong> ${formatMinutesAsHoursMinutes(s.ordinaryOvertimePendingMinutes)} (${s.ordinaryOvertimePendingMinutes} min)`])}
        ${row([`<strong>Omisiones de marcación:</strong> ${s.missingEntries} entrada · ${s.missingExits} salida · ${s.missingBoth ?? 0} ambas`, `<strong>Extensiones de servicio:</strong> ${s.extensionsCount} (${formatMinutesAsHoursMinutes(s.extensionsMinutes)})`])}
        ${row([`<strong>Salidas anticipadas no autorizadas:</strong> ${s.earlyExitsUnauthorized}`, `<strong>Transporte:</strong> ${s.transportOwnBonusCount} propio c/bono · ${s.transportColleaguePickupsCount ?? ts.colleaguePickups.total} recogidas · ${s.transportContractedCount} contratado`])}
        ${row([`<strong>Nuevas propuestas de amonestación:</strong> ${s.newWarningProposalsCount ?? proposals.length}`, `<strong>Trabajo en feriado:</strong> ${formatMinutesAsHoursMinutes(s.holidayWorkedMinutes)}`])}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;color:#991b1b;">2. Turnos Requeridos sin Asignar</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Cargo Requerido', 'Cliente / Servicio', 'Turno y Horario', 'Requeridos', 'Sin Asignar', 'Estado'])}
        ${(data.uncoveredRequirements || []).length === 0
          ? row([
              s.requiredHeadcount > 0 ? 'Todos los requerimientos cuentan con trabajador asignado' : 'Sin requerimientos operacionales registrados',
              '—',
              '—',
              '0',
              '0',
              s.requiredHeadcount > 0 ? 'OK' : 'No aplica',
            ])
          : data.uncoveredRequirements.map((u) =>
              row([
                `<strong>${escapeHtml(u.positionLabel)}</strong>`,
                escapeHtml(u.clientService),
                escapeHtml(u.shiftLabel),
                String(u.requiredCount),
                `<strong style="color:#b91c1c;">${u.missingCount}</strong>`,
                escapeHtml(u.coverageStatus),
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">3. Cumplimiento de Dotación por Cargo</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:${(data.unrequiredStaffing || []).length > 0 ? '6px' : '14px'};">
        ${th(['Cargo', 'Requeridos', 'Ordinarios', 'Extras', 'Dotación Efectiva', 'Brecha Req.', '% Dotación Efectiva'])}
        ${data.staffingCompliance.length === 0
          ? row(['Sin datos de dotación', '0', '0', '0', '0', '0', 'No aplica'])
          : data.staffingCompliance.map((a) => {
              const gapShiftInfo =
                a.gap > 0 && a.shiftGapDetails && a.shiftGapDetails.length > 0
                  ? `<div style="font-size:11px;color:#b91c1c;margin-top:2px;">Brecha en ${a.shiftGapDetails.map((g) => `${escapeHtml(g.shiftLabel)} (${g.covered}/${g.required})`).join(' · ')} · Cobertura esp.: ${a.compliancePct ?? 0}%</div>`
                  : '';
              const effWorkers = a.effectiveWorkers ?? a.coveredEffective;
              const effPct = a.effectiveStaffingPct ?? a.compliancePct;
              const effCell = a.surplus > 0 ? `${effWorkers} (+${a.surplus} exc.)` : String(effWorkers);
              const pctColor =
                effPct === null
                  ? '#475569'
                  : effPct >= 95
                  ? '#047857'
                  : effPct >= 75
                  ? '#b45309'
                  : '#b91c1c';
              return row([
                `<strong>${escapeHtml(a.positionLabel)}</strong>${gapShiftInfo}`,
                String(a.required),
                String(a.scheduledOrdinary),
                String(a.scheduledExtra),
                effCell,
                a.gap > 0 ? `<strong style="color:#b91c1c;">${a.gap}</strong>` : '0',
                effPct === null ? 'No aplica' : `<strong style="color:${pctColor};">${effPct}%</strong>`,
              ]);
            }).join('')}
      </table>
      ${(data.unrequiredStaffing || []).length > 0 ? `
      <div style="font-size:11px;color:#475569;margin-bottom:14px;background:#f8fafc;padding:6px 10px;border:1px solid #e2e8f0;border-radius:6px;">
        <strong>Cargos sin requerimiento configurado (excluidos del % global):</strong> ${(data.unrequiredStaffing || []).map((u) => `${escapeHtml(u.positionLabel)} (${u.scheduledOrdinary + u.scheduledExtra} programado)`).join(' · ')}.
      </div>` : ''}

      <h2 style="font-size:14px;margin:14px 0 6px 0;">4. Control Operacional de Turnos Extras</h2>
      <div style="font-size:12px;color:#334155;margin-bottom:6px;">
        <strong>Turnos extras utilizados:</strong> ${s.extraUtilized}${extrasByClient.length > 0 ? ` · ${extrasByClient.map((c) => `${escapeHtml(c.clientService)}: ${c.utilizedCount}`).join(' · ')}` : ''}
      </div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Trabajador', 'Cargo', 'Cliente', 'Horario', 'Estado Operacional'])}
        ${data.extraShifts.length === 0
          ? row(['Sin turnos extras en la fecha', '—', '—', '—', '—'])
          : data.extraShifts.map((x) =>
              row([
                escapeHtml(x.workerName),
                escapeHtml(x.positionLabel),
                escapeHtml(x.clientService),
                escapeHtml(x.schedule),
                x.utilized ? `<strong style="color:#047857;">${escapeHtml(x.statusLabel)}</strong>` : `<strong style="color:#b91c1c;">${escapeHtml(x.statusLabel)}</strong>`,
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">5. Novedades de Personal respecto al Roster Publicado</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Trabajador', 'Cargo y Turno', 'Novedad', 'Reemplazante', 'Cobertura'])}
        ${(data.absencesAndReplacements || []).length === 0
          ? row(['Sin novedades respecto al roster publicado', '—', '—', '—', '—'])
          : data.absencesAndReplacements.map((ab) =>
              row([
                `<strong>${escapeHtml(ab.workerName)}</strong>`,
                escapeHtml(ab.positionAndShift),
                escapeHtml(ab.absenceType),
                ab.replacementWorkerName ? escapeHtml(ab.replacementWorkerName) : 'Sin reemplazo',
                escapeHtml(ab.finalCoverageStatus),
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">6. Atrasos Atribuibles al Trabajador</h2>
      ${(() => {
        const attrTard = (data.tardinessDetails || [])
          .filter((t) => t.decision === 'attributable')
          .sort((a, b) => b.minutes - a.minutes);
        const pendingTardCount = s.tardinessPendingCount ?? (data.tardinessDetails || []).filter((t) => t.decision === 'pending').length;
        return `
      <table style="width:100%;border-collapse:collapse;margin-bottom:${pendingTardCount > 0 ? '6px' : '14px'};">
        ${th(['Trabajador', 'Cargo', 'Prog. / Real', 'Minutos', 'Motivo / Modalidad'])}
        ${attrTard.length === 0
          ? row(['Sin atrasos atribuibles al trabajador', '—', '—', '0', '—'])
          : attrTard.map((t) => {
              const isHigh = t.minutes >= 25;
              return `<tr${isHigh ? ' style="background:#fef2f2;"' : ''}>
                <td style="padding:6px 9px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${isHigh ? `<strong>${escapeHtml(t.workerName)}</strong>` : escapeHtml(t.workerName)}</td>
                <td style="padding:6px 9px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${escapeHtml(t.positionLabel)}</td>
                <td style="padding:6px 9px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${t.scheduledTime} / ${t.actualEntryTime}</td>
                <td style="padding:6px 9px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${isHigh ? `<strong style="color:#b91c1c;">${t.minutes} min (≥25m)</strong>` : `${t.minutes} min`}</td>
                <td style="padding:6px 9px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${escapeHtml(t.transportModality)}</td>
              </tr>`;
            }).join('')}
      </table>
      ${pendingTardCount > 0 ? `<div style="font-size:11px;color:#92400e;margin-bottom:14px;">Atrasos pendientes de clasificación: <strong>${pendingTardCount}</strong> (revisar en Control de Asistencia).</div>` : ''}`;
      })()}

      <h2 style="font-size:14px;margin:14px 0 6px 0;">7. Validación de Horas Extraordinarias</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
        ${th(['Cliente / Servicio', 'Trabajadores', 'Detectadas', 'Autorizadas', 'No autorizadas', 'Pendientes', 'Motivo / Estado'])}
        ${otByClient.length === 0
          ? row(['Sin horas extraordinarias detectadas', '0', '0 min', '0 min', '0 min', '0 min', '—'])
          : [
              ...otByClient.map((c) =>
                row([
                  `<strong>${escapeHtml(c.clientService)}</strong>`,
                  String(c.workersCount),
                  `${c.totalMinutes} min`,
                  `<strong style="color:#047857;">${c.authorizedMinutes} min</strong>`,
                  c.nonAuthorizedMinutes > 0 ? `<strong style="color:#b91c1c;">${c.nonAuthorizedMinutes} min</strong>` : '0 min',
                  c.pendingMinutes > 0 ? `<strong style="color:#b45309;">${c.pendingMinutes} min</strong>` : '0 min',
                  escapeHtml(c.statusReason),
                ])
              ),
              row([
                '<strong>Total</strong>',
                `<strong>${otByClient.reduce((a, c) => a + c.workersCount, 0)}</strong>`,
                `<strong>${s.ordinaryOvertimeMinutes} min</strong>`,
                `<strong style="color:#047857;">${s.ordinaryOvertimeAuthorizedMinutes} min</strong>`,
                `<strong>${s.ordinaryOvertimeNonAuthorizedMinutes ?? 0} min</strong>`,
                `<strong>${s.ordinaryOvertimePendingMinutes} min</strong>`,
                '—',
              ]),
            ].join('')}
      </table>
      ${pendingOvertimeNominal.length > 0 ? `
      <div style="font-size:12px;font-weight:700;margin:8px 0 4px 0;color:#92400e;">Detalle nominal de HE pendientes de revisión:</div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Trabajador', 'Cargo', 'Cliente / Servicio', 'HE Pendientes', 'Motivo'])}
        ${pendingOvertimeNominal.map((o) =>
          row([escapeHtml(o.workerName), escapeHtml(o.positionLabel), escapeHtml(o.clientService), `${o.pendingMinutes} min`, escapeHtml(o.overtimeReason)])
        ).join('')}
      </table>` : '<div style="margin-bottom:14px;"></div>'}

      <h2 style="font-size:14px;margin:14px 0 6px 0;">8. Omisiones de Marcación</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Trabajador', 'Cargo', 'Turno', 'Tipo de Omisión', 'Antecedente'])}
        ${data.omissions.length === 0
          ? row(['Sin omisiones de marcación', '—', '—', '—', '—'])
          : data.omissions.map((o) =>
              row([escapeHtml(o.workerName), escapeHtml(o.positionLabel), escapeHtml(o.shiftName), `<strong style="color:#b45309;">${escapeHtml(o.typeLabel)}</strong>`, escapeHtml(o.diagnosticNote || '—')])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">9. Extensiones de Servicio</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Cliente', 'Tiempo', 'Observación', 'Responsable'])}
        ${data.extensions.length === 0
          ? row(['Sin extensiones registradas', '0m', '—', '—'])
          : data.extensions.map((e) => row([escapeHtml(e.clientName), `${formatMinutesAsHoursMinutes(e.minutes)} (${e.minutes} min)`, escapeHtml(e.observation || '—'), escapeHtml(e.responsible)])).join('')}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">10. Salidas Anticipadas No Autorizadas</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Trabajador', 'Cliente / Servicio', 'Minutos', 'Estado'])}
        ${unauthorizedEarlyExits.length === 0
          ? row(['Sin salidas anticipadas no autorizadas', '—', '0', '—'])
          : unauthorizedEarlyExits.map((e) => row([escapeHtml(e.workerName), escapeHtml(e.clientService), `${e.minutes} min`, `<strong style="color:#b91c1c;">${escapeHtml(e.policyNote)}</strong>`])).join('')}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">11. Transporte</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:14px;">
        ${th(['Modalidad', 'Ingreso', 'Salida', 'Total'])}
        ${row(['Transporte propio asociado a bono', String(ts.ownBonusTransport.ingreso), String(ts.ownBonusTransport.salida), String(ts.ownBonusTransport.total)])}
        ${row([`Recogidas de compañeros (${ts.colleaguePickups.passengersCovered} pasajero/s)`, String(ts.colleaguePickups.ingreso), String(ts.colleaguePickups.salida), String(ts.colleaguePickups.total)])}
        ${row(['Transporte contratado', String(ts.contractedTransport.ingreso), String(ts.contractedTransport.salida), String(ts.contractedTransport.total)])}
        ${row(['<strong>Total Transportes</strong>', `<strong>${ts.totals.ingreso}</strong>`, `<strong>${ts.totals.salida}</strong>`, `<strong>${ts.totals.total}</strong>`])}
      </table>

      <h2 style="font-size:14px;margin:14px 0 6px 0;">12. Nuevas Propuestas Automáticas de Amonestación</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
        ${th(['Trabajador', 'Causal', 'Estado de Autorización'])}
        ${proposals.length === 0
          ? row(['Sin nuevas propuestas de amonestación en la fecha', '—', '—'])
          : proposals.map((p) => row([`<strong>${escapeHtml(p.workerName)}</strong>`, escapeHtml(p.causal), escapeHtml(p.authorizationStatus)])).join('')}
      </table>
    </div>
  </div>
</body>
</html>`;
}
