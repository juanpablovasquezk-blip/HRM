import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, format, parseISO } from 'date-fns';
import { reconcileAttendanceRange } from '@/lib/geovictoria/sync-engine';
import { calculateHolidayWorkedBreakdown, type HolidayCalendarEntry } from './holidays';
import { isFreeDayRequest } from '@/lib/leaves/leave-overlap';
import { getDetectedOvertimeMinutes, isLateJustifiedRecord, type IncidentClassification } from './control-view';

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
    return { authorized: true, policyLabel: 'Autorizada por supervisor/servicio' };
  }
  const combined = `${params.areaName || ''} ${params.positionName || ''}`.toLowerCase();
  const isBlueOrDhl = combined.includes('blue') || combined.includes('dhl');
  if ((params.serviceAllowEarlyExit || isBlueOrDhl) && params.hasEntryAndExit !== false) {
    return {
      authorized: true,
      policyLabel: isBlueOrDhl
        ? 'Autorizada operacionalmente (Política Blue Express / DHL)'
        : 'Autorizada por política de servicio',
    };
  }
  return { authorized: false, policyLabel: 'Pendiente de autorización' };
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
    reason: `Extensión de servicio — ${matchedExtClient} (ext. ${extMinutes} min + tol. ${tolerance} min; en validación)`,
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
  executiveSummary: {
    requiredHeadcount: number;
    scheduledOrdinary: number;
    coveredEffective: number;
    compliancePct: number;
    presentIncludingLate: number;
    nightShiftsCompleted: number;
    uncoveredSlotsCount: number;
    tardinessCount: number;
    tardinessMinutes: number;
    ordinaryOvertimeMinutes: number;
    holidayWorkedMinutes: number;
    justifiedAbsences: number;
    unexcusedAbsences: number;
    missingEntries: number;
    missingExits: number;
    extraScheduled: number;
    extraExecuted: number;
    extraPendingConfirmation: number;
    extensionsCount: number;
    extensionsMinutes: number;
    earlyExitsTotal: number;
    earlyExitsUnauthorized: number;
    pendingActionsCount: number;
    transportOwnBonusCount: number;
    transportContractedCount: number;
    transportTotalCount: number;
  };
  uncoveredRequirements: Array<{
    positionLabel: string;
    clientService: string;
    shiftLabel: string;
    requiredCount: number;
    missingCount: number;
    originalWorkerName: string | null;
    assignedWorkerName: string | null;
    reasonLabel: string;
    coverageStatus: string;
  }>;
  staffingCompliance: Array<{
    positionLabel: string;
    clientAreaLabel: string;
    required: number;
    scheduledOrdinary: number;
    scheduledExtra: number;
    totalScheduled: number;
    coveredEffective: number;
    pendingConfirmation: number;
    gap: number;
    compliancePct: number;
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
  }>;
  overtimeDetails: Array<{
    workerName: string;
    positionLabel: string;
    clientService: string;
    ordinaryMinutes: number;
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
    statusLabel: string;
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
  pendingActions: Array<{
    actionType: string;
    workerOrTarget: string;
    detail: string;
    responsible: string;
  }>;
  conclusions: string[];
}

export async function buildDailyOperationalReportData(
  supabase: SupabaseClient,
  targetDate: string
): Promise<DailyOperationalReportData> {
  await reconcileAttendanceRange(supabase, targetDate, targetDate).catch(() => 0);

  const holidayStart = format(addDays(parseISO(targetDate), -1), 'yyyy-MM-dd');
  const holidayEnd = format(addDays(parseISO(targetDate), 1), 'yyyy-MM-dd');

  const [
    { data: reqs },
    { data: allAssignments },
    { data: attRows },
    { data: approvedLeaves },
    { data: transportReqs },
    { data: holidays },
    { data: extRows },
    { data: pendingAlerts },
    { data: workerBonusRows },
    { data: rawPunches },
    { data: sysSettings },
  ] = await Promise.all([
    supabase
      .from('shift_requirements')
      .select('id, required_count, is_extra, area_id, position_id, shift_id, area:areas(name), position:positions(name), shift:shifts(name, start_time, end_time)')
      .eq('date', targetDate),
    supabase
      .from('shift_assignments')
      .select(`
        id, personnel_id, status, is_published, is_extra, operational_leave_paid,
        area_id, position_id, shift_id,
        personnel:personnel(id, first_name, last_name_father, requires_transport),
        shift:shifts(name, start_time, end_time),
        area:areas(name),
        position:positions(name)
      `)
      .eq('date', targetDate),
    supabase
      .from('attendance_records')
      .select(`
        *,
        personnel:personnel(id, first_name, last_name_father, requires_transport),
        shift:shifts(name, start_time, end_time),
        area:areas(name),
        position:positions(name),
        client:attendance_clients(name),
        service:attendance_services(name, allow_early_exit)
      `)
      .eq('operational_date', targetDate),
    supabase
      .from('leaves')
      .select('personnel_id, type, reason, start_date, end_date, personnel:personnel(first_name, last_name_father, main_position)')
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
      .select('key, value')
      .eq('key', 'daily_report_extension_tolerance_minutes'),
  ]);

  const tolSetting = Number(
    ((sysSettings || []) as Array<{ value?: string | null }>)[0]?.value ?? 30
  );
  const extensionToleranceMinutes = Number.isFinite(tolSetting) && tolSetting >= 0 ? tolSetting : 30;

  // Map approved leaves (excluding free days)
  const leaveByPersonnel = new Map<string, { label: string; workerName: string }>();
  for (const l of (approvedLeaves || []) as Array<{
    personnel_id: string;
    type?: string | null;
    reason?: string | null;
    personnel?: { first_name?: string; last_name_father?: string } | Array<{ first_name?: string; last_name_father?: string }> | null;
  }>) {
    if (!isFreeDayRequest(l)) {
      const pObj = Array.isArray(l.personnel) ? l.personnel[0] : l.personnel;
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

  // Transport lookups for tardiness
  const trByAsg = new Map<string, { transport_type?: string | null; status?: string | null; observations?: string | null }>();
  const trByPerson = new Map<string, { transport_type?: string | null; status?: string | null; observations?: string | null }>();
  for (const tr of (transportReqs || []) as Array<{ assignment_id?: string | null; personnel_id?: string | null; type?: string | null; transport_type?: string | null; status?: string | null; observations?: string | null }>) {
    if (String(tr.type || 'INGRESO').toUpperCase() === 'INGRESO') {
      if (tr.assignment_id) trByAsg.set(tr.assignment_id, tr);
      if (tr.personnel_id) trByPerson.set(tr.personnel_id, tr);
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
    post_exit_overtime_minutes?: number | null;
    early_overtime_minutes?: number | null;
    break_minutes?: number | null;
    crosses_midnight?: boolean;
    actual_entry_at?: string | null;
    actual_exit_at?: string | null;
    scheduled_end_at?: string | null;
    auto_comment: string | null;
    incident_type: IncidentClassification | null;
    incident_status: string;
    incident_notes?: string | null;
    personnel?: { first_name?: string; last_name_father?: string; requires_transport?: boolean | null } | null;
    shift?: { name?: string; start_time?: string; end_time?: string } | null;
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
    area_id?: string | null;
    position_id?: string | null;
    shift_id?: string | null;
    area?: { name?: string } | Array<{ name?: string }> | null;
    position?: { name?: string } | Array<{ name?: string }> | null;
    personnel?: { first_name?: string; last_name_father?: string } | Array<{ first_name?: string; last_name_father?: string }> | null;
    shift?: { name?: string; start_time?: string; end_time?: string } | Array<{ name?: string; start_time?: string; end_time?: string }> | null;
  };
  const asgList = (allAssignments || []) as AsgRow[];

  // Build position-based staffing buckets (never compensating one position's deficit with another's surplus)
  interface PosBucket {
    positionLabel: string;
    clientAreaLabel: string;
    required: number;
    scheduledOrdinary: number;
    scheduledExtra: number;
    coveredEffective: number;
    pendingConfirmation: number;
  }
  const posStats = new Map<string, PosBucket>();
  const ensurePosBucket = (positionLabel: string, clientAreaLabel: string) => {
    if (!posStats.has(positionLabel)) {
      posStats.set(positionLabel, {
        positionLabel,
        clientAreaLabel,
        required: 0,
        scheduledOrdinary: 0,
        scheduledExtra: 0,
        coveredEffective: 0,
        pendingConfirmation: 0,
      });
    }
    return posStats.get(positionLabel)!;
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
  const reqList = (reqs || []) as ReqRow[];

  for (const rq of reqList) {
    const aObj = Array.isArray(rq.area) ? rq.area[0] : rq.area;
    const pObj = Array.isArray(rq.position) ? rq.position[0] : rq.position;
    const areaName = aObj?.name || 'Sin Área';
    const posLabel = formatOperationalPositionLabel(pObj?.name || areaName, areaName);
    const clientLabel = resolveOperationalClientFromAssignment({ areaName, positionName: pObj?.name });
    const count = Number(rq.required_count ?? rq.count_needed ?? 0);
    if (!rq.is_extra) {
      ensurePosBucket(posLabel, clientLabel).required += count;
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

    const confirmedCovered = Boolean(
      (rec &&
        (['present', 'late', 'early_exit'].includes(rec.status) || Boolean(rec.actual_entry_at)) &&
        !['absent', 'leave', 'day_off'].includes(rec.status)) ||
        (!rec && personDayPunches.some((p) => p.punch_type === 'entry'))
    );

    const hasLeave = leaveByPersonnel.has(asg.personnel_id);
    const isConfirmedAbsent = rec?.status === 'absent' || rec?.status === 'leave' || hasLeave;
    const pendingConfirm = !confirmedCovered && !isConfirmedAbsent;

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
      pendingConfirm,
    });

    const bucket = ensurePosBucket(posLabel, clientLabel);
    if (asg.is_extra) {
      bucket.scheduledExtra += 1;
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
        statusLabel: confirmedCovered ? 'Realizado confirmado' : 'Programado, pendiente de confirmar',
      });
    } else {
      bucket.scheduledOrdinary += 1;
    }

    if (confirmedCovered) bucket.coveredEffective += 1;
    else if (pendingConfirm) bucket.pendingConfirmation += 1;

    const csBucket = ensureClientService(areaName, clientLabel, posName);
    csBucket.scheduled += 1;
    if (confirmedCovered) csBucket.coveredEffective += 1;
  }

  // Uncovered requirements reconciliation (Section 2)
  const uncoveredRequirements: DailyOperationalReportData['uncoveredRequirements'] = [];
  const cancelledAsgs = asgList.filter((a) => a.status === 'cancelled');

  for (const rq of reqList) {
    const reqCount = Number(rq.required_count ?? rq.count_needed ?? 0);
    if (reqCount <= 0) continue;

    const aObj = Array.isArray(rq.area) ? rq.area[0] : rq.area;
    const pObj = Array.isArray(rq.position) ? rq.position[0] : rq.position;
    const sObj = Array.isArray(rq.shift) ? rq.shift[0] : rq.shift;
    const areaName = aObj?.name || 'Sin Área';
    const posName = pObj?.name || areaName;
    const posLabel = formatOperationalPositionLabel(posName, areaName);
    const clientLabel = resolveOperationalClientFromAssignment({ areaName, positionName: posName });
    const shiftLabel = sObj?.name
      ? `${sObj.name} (${String(sObj.start_time || '').slice(0, 5)}–${String(sObj.end_time || '').slice(0, 5)})`
      : 'Turno';

    const matchingActive = activeAsgs.filter(
      (item) =>
        Boolean(item.asg.is_extra) === Boolean(rq.is_extra) &&
        (!rq.position_id || item.asg.position_id === rq.position_id) &&
        (!rq.shift_id || item.asg.shift_id === rq.shift_id)
    );
    const confirmedCount = matchingActive.filter((m) => m.confirmedCovered).length;
    const missingCount = Math.max(0, reqCount - confirmedCount);

    // Only consider a requirement covered by another shift when the position has a single requirement slot whose schedule shifted (e.g. AM 04 -> AM 03)
    const reqSlotsForPos = reqList.filter((x) => !x.is_extra && x.position_id === rq.position_id).length;
    const posBucketForReq = posStats.get(posLabel);
    const positionFullyCovered = Boolean(
      !rq.is_extra &&
        reqSlotsForPos === 1 &&
        posBucketForReq &&
        posBucketForReq.required > 0 &&
        posBucketForReq.coveredEffective >= posBucketForReq.required
    );

    if (missingCount > 0 && !positionFullyCovered) {
      const matchingCancelled = cancelledAsgs.filter(
        (c) =>
          (!rq.position_id || c.position_id === rq.position_id) &&
          (!rq.shift_id || c.shift_id === rq.shift_id)
      );
      const origPerson = matchingCancelled[0]
        ? (() => {
            const p = Array.isArray(matchingCancelled[0].personnel)
              ? matchingCancelled[0].personnel[0]
              : matchingCancelled[0].personnel;
            return p ? `${p.first_name || ''} ${p.last_name_father || ''}`.trim() : null;
          })()
        : null;

      const assignedNames = matchingActive.map((m) => m.workerName).join(', ') || null;
      const leaveForOrig = matchingCancelled[0] ? leaveByPersonnel.get(matchingCancelled[0].personnel_id) : null;
      const pendingAssigned = matchingActive.some((m) => m.pendingConfirm);
      const absentAssigned = matchingActive.find((m) => {
        const r = attByAsg.get(m.asg.id);
        return r?.status === 'absent';
      });

      let reasonLabel = 'Sin asignación registrada';
      let coverageStatus = 'Turno sin asignación';

      if (matchingActive.length === 0 && !origPerson) {
        reasonLabel = 'Requerimiento sin trabajador asignado en Planificación Diaria';
        coverageStatus = 'Turno sin asignación';
      } else if (leaveForOrig) {
        reasonLabel = leaveForOrig.label;
        coverageStatus = leaveForOrig.label.includes('Licencia') ? 'Licencia médica' : 'Vacaciones o permisos';
      } else if (absentAssigned) {
        const r = attByAsg.get(absentAssigned.asg.id);
        if (r?.incident_type === 'called_sick') {
          reasonLabel = 'Enfermedad informada sin respaldo';
          coverageStatus = 'Enfermedad informada sin respaldo';
        } else {
          reasonLabel = 'Inasistencia confirmada';
          coverageStatus = 'Inasistencia confirmada';
        }
      } else if (pendingAssigned) {
        reasonLabel = 'Trabajador asignado sin marcación de entrada importada';
        coverageStatus = 'Asistencia pendiente de confirmar';
      }

      uncoveredRequirements.push({
        positionLabel: posLabel,
        clientService: clientLabel,
        shiftLabel,
        requiredCount: reqCount,
        missingCount,
        originalWorkerName: origPerson,
        assignedWorkerName: assignedNames,
        reasonLabel,
        coverageStatus,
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
  let missingEntries = 0;
  let missingExits = 0;

  for (const r of attList) {
    const workerName = r.personnel ? `${r.personnel.first_name} ${r.personnel.last_name_father}`.trim() : 'Colaborador';
    const areaName = r.area?.name || 'Sin Área';
    const posName = r.position?.name || areaName;
    const posLabel = formatOperationalPositionLabel(posName, areaName);
    const shiftName = r.shift?.name || '—';
    const clientName = resolveOperationalClientFromAssignment({
      explicitClientName: r.client?.name,
      areaName,
      positionName: posName,
    });
    const clientService = r.service?.name ? `${clientName} / ${r.service.name}` : clientName;
    const approvedLeave = leaveByPersonnel.get(r.personnel_id);

    const isPresent =
      !['day_off', 'leave', 'absent', 'scheduled', 'missing_both', 'missing_entry'].includes(r.status) &&
      (['present', 'late', 'early_exit'].includes(r.status) || Boolean(r.actual_entry_at));
    if (isPresent && !r.is_extra) {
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
          categoryLabel:
            approvedLeave?.label ||
            (r.incident_type === 'medical_attention_receipt'
              ? 'Enfermedad con comprobante de atención'
              : r.incident_type === 'called_sick'
              ? 'Enfermedad informada sin respaldo'
              : 'Ausencia justificada'),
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

      if (r.status === 'missing_entry' || r.status === 'missing_both') {
        missingEntries++;
        omissions.push({
          workerName,
          positionLabel: posLabel,
          shiftName,
          typeLabel: r.status === 'missing_both' ? 'Sin marcación de entrada ni salida' : 'Falta marcación de entrada',
          diagnosticNote: r.status === 'missing_both' ? 'Asistencia pendiente de confirmar (sin marcas en GeoVictoria)' : null,
        });
        addPendingAction(
          r.status === 'missing_both' ? 'Verificar asistencia' : 'Regularizar omisión de entrada',
          workerName,
          `${posLabel} · ${shiftName}`,
          'Supervisor de Turno / RRHH'
        );
      }
      if (r.status === 'missing_exit' || r.status === 'missing_both') {
        missingExits++;
        if (r.status === 'missing_exit') {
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
    }

    // Tardiness
    const lateMin = Math.max(Number(r.tardiness_minutes || 0), Number(r.raw_tardiness_minutes || 0));
    const isLateJust = isLateJustifiedRecord(r);
    if (r.tardiness_minutes >= 1 || isLateJust) {
      const tr = trByAsg.get(r.shift_assignment_id) || trByPerson.get(r.personnel_id);
      const transportModality = tr
        ? `Coordinado Minerquim (${tr.transport_type || 'Transporte'} · ${tr.status || 'Registrado'}${tr.observations ? ` · ${tr.observations}` : ''})`
        : r.personnel?.requires_transport === false
        ? 'Transporte propio / Sin requerimiento'
        : 'Sin solicitud de transporte asociada';
      const validationStatus =
        r.auto_comment === 'ATRASO JUSTIFICADO POR TRANSPORTE' || r.incident_type === 'transport_delay'
          ? 'Justificado por transporte'
          : r.auto_comment === 'ATRASO JUSTIFICADO POR OTRO MOTIVO'
          ? 'Justificado otro motivo'
          : r.incident_status === 'admin_resolved'
          ? 'Validado atribuible'
          : 'Pendiente de validación';
      tardinessDetails.push({
        workerName,
        positionLabel: posLabel,
        scheduledTime: r.shift?.start_time ? String(r.shift.start_time).slice(0, 5) : '—',
        actualEntryTime: fmtChileTime(r.actual_entry_at),
        minutes: lateMin,
        transportModality,
        validationStatus,
      });
      if (!isLateJust) {
        totalTardinessMin += Number(r.tardiness_minutes || 0);
        if (!['admin_resolved', 'dismissed'].includes(r.incident_status)) {
          addPendingAction(
            tr ? 'Confirmar transporte coordinado' : 'Validar atraso',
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

    if (holCalc.ordinaryOvertimeMinutes > 0) {
      const assoc = associateOvertimeWithExtensions({
        ordinaryMinutes: holCalc.ordinaryOvertimeMinutes,
        clientName,
        extensionsByClient,
        toleranceMinutes: extensionToleranceMinutes,
      });
      overtimeDetails.push({
        workerName,
        positionLabel: posLabel,
        clientService,
        ordinaryMinutes: holCalc.ordinaryOvertimeMinutes,
        holidayMinutes: holCalc.holidayWorkedMinutes,
        overtimeReason: assoc.reason,
      });
      addPendingAction(
        'Revisar horas extraordinarias',
        workerName,
        `${holCalc.ordinaryOvertimeMinutes} min (${assoc.reason})`,
        'RRHH / Cierre de Asistencia'
      );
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

  // Extra shifts pending confirmation actions
  for (const ex of extraShifts) {
    if (!ex.executed) {
      addPendingAction(
        'Confirmar ejecución de turno extra',
        ex.workerName,
        `${ex.positionLabel} · ${ex.schedule}`,
        'Supervisor de Turno / RRHH'
      );
    }
  }

  // Absences, leaves & replacements reconciliation (including Benjamín Lastra and other cancelled-due-to-leave assignments)
  const absencesAndReplacements: DailyOperationalReportData['absencesAndReplacements'] = [];
  const seenAbsencePerson = new Set<string>();

  for (const [pid, lv] of leaveByPersonnel.entries()) {
    seenAbsencePerson.add(pid);
    const cancelledAsg = cancelledAsgs.find((c) => c.personnel_id === pid);
    const pObj = cancelledAsg ? (Array.isArray(cancelledAsg.position) ? cancelledAsg.position[0] : cancelledAsg.position) : null;
    const aObj = cancelledAsg ? (Array.isArray(cancelledAsg.area) ? cancelledAsg.area[0] : cancelledAsg.area) : null;
    const sObj = cancelledAsg ? (Array.isArray(cancelledAsg.shift) ? cancelledAsg.shift[0] : cancelledAsg.shift) : null;

    const posAndShift = cancelledAsg
      ? `${formatOperationalPositionLabel(pObj?.name || aObj?.name, aObj?.name)} · ${sObj?.name || 'Turno'}`
      : 'Sin turno activo en Planificación Diaria (licencia vigente)';

    // Find verifiable replacement in same position/shift
    const repl = cancelledAsg
      ? activeAsgs.find(
          (m) =>
            m.asg.is_extra &&
            m.asg.position_id === cancelledAsg.position_id &&
            m.asg.shift_id === cancelledAsg.shift_id
        )
      : null;

    absencesAndReplacements.push({
      workerName: lv.workerName,
      positionAndShift: posAndShift,
      absenceType: lv.label,
      justificationStatus: 'Aprobada en HRM (sin datos médicos)',
      replacementWorkerName: repl ? repl.workerName : null,
      replacementModality: repl ? (repl.confirmedCovered ? 'Turno extra confirmado' : 'Turno extra programado') : 'Sin reemplazo asociado',
      finalCoverageStatus: repl ? (repl.confirmedCovered ? 'Cubierto por turno extra' : 'Reemplazo pendiente de confirmar') : 'Sin cobertura directa asociada',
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
            : 'Inasistencia sin justificar',
        justificationStatus: rec.incident_type === 'called_sick' ? 'Pendiente de respaldo documental' : 'Pendiente',
        replacementWorkerName: null,
        replacementModality: '—',
        finalCoverageStatus: 'Sin cobertura',
      });
    }
  }

  for (const al of (pendingAlerts || []) as Array<{ alert_type: string; status: string }>) {
    if (al.status === 'pending_no_supervisor') {
      addPendingAction('Alerta sin supervisor asignado', 'Operación', `Alerta ${al.alert_type}`, 'ADMIN / RRHH');
    }
  }

  // Staffing summary by position
  const staffingCompliance = Array.from(posStats.values()).map((b) => {
    const totalScheduled = b.scheduledOrdinary + b.scheduledExtra;
    const denom = b.required > 0 ? b.required : totalScheduled;
    return {
      ...b,
      totalScheduled,
      gap: b.coveredEffective - b.required,
      compliancePct: denom > 0 ? Math.round((b.coveredEffective / denom) * 100) : 100,
    };
  });
  const staffingByClientService = Array.from(clientServiceStats.values()).map((s) => ({
    ...s,
    compliancePct: s.scheduled > 0 ? Math.round((s.coveredEffective / s.scheduled) * 100) : 100,
  }));

  const requiredHeadcount = staffingCompliance.reduce((a, s) => a + s.required, 0);
  const scheduledOrdinary = staffingCompliance.reduce((a, s) => a + s.scheduledOrdinary, 0);
  const coveredEffective = staffingCompliance.reduce((a, s) => a + s.coveredEffective, 0);
  const complianceDenom = requiredHeadcount > 0 ? requiredHeadcount : scheduledOrdinary;
  const compliancePct = complianceDenom > 0 ? Math.round((coveredEffective / complianceDenom) * 100) : 100;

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

  const conclusions: string[] = [];
  conclusions.push(`Cobertura efectiva de dotación por cargo: ${coveredEffective}/${complianceDenom} (${compliancePct}%).`);
  if (uncoveredRequirements.length > 0) {
    conclusions.push(`Se detectan ${uncoveredRequirements.length} requerimiento(s) con falta de cobertura o asistencia pendiente de confirmar.`);
  }
  conclusions.push(
    `Turnos extras: ${extraShifts.length} programados (${extraShifts.filter((e) => e.executed).length} realizados confirmados, ${extraShifts.filter((e) => !e.executed).length} pendientes de confirmar).`
  );
  conclusions.push(
    `Ausencias: ${justifiedAbsences.length} justificada(s) vigente(s) y ${unexcusedAbsences.length} inasistencia(s) injustificada(s).`
  );

  return {
    targetDate,
    formattedDate,
    generatedAtChile,
    extensionToleranceMinutes,
    executiveSummary: {
      requiredHeadcount,
      scheduledOrdinary,
      coveredEffective,
      compliancePct,
      presentIncludingLate,
      nightShiftsCompleted,
      uncoveredSlotsCount: uncoveredRequirements.length,
      tardinessCount: tardinessDetails.length,
      tardinessMinutes: totalTardinessMin,
      ordinaryOvertimeMinutes: overtimeDetails.reduce((a, o) => a + o.ordinaryMinutes, 0),
      holidayWorkedMinutes: holidayDetails.reduce((a, h) => a + h.holidayMinutes, 0),
      justifiedAbsences: justifiedAbsences.length,
      unexcusedAbsences: unexcusedAbsences.length,
      missingEntries,
      missingExits,
      extraScheduled: extraShifts.length,
      extraExecuted: extraShifts.filter((e) => e.executed).length,
      extraPendingConfirmation: extraShifts.filter((e) => !e.executed).length,
      extensionsCount: extensions.length,
      extensionsMinutes: extensions.reduce((a, e) => a + e.minutes, 0),
      earlyExitsTotal: earlyExits.length,
      earlyExitsUnauthorized: earlyExits.filter((e) => !e.authorized).length,
      pendingActionsCount: pendingActions.length,
      transportOwnBonusCount: transportSummary.ownBonusTransport.total + transportSummary.colleaguePickups.total,
      transportContractedCount: transportSummary.contractedTransport.total,
      transportTotalCount: transportSummary.totals.total,
    },
    uncoveredRequirements,
    staffingCompliance,
    staffingByClientService,
    tardinessDetails,
    overtimeDetails,
    holidayDetails,
    absencesAndReplacements,
    justifiedAbsences,
    unexcusedAbsences,
    omissions,
    extraShifts,
    extensions,
    earlyExits,
    transportSummary,
    pendingActions,
    conclusions,
  };
}

export function renderDailyOperationalReportHtml(data: DailyOperationalReportData): string {
  const s = data.executiveSummary;
  const logoUri = getMinerquimLogoDataUri();
  const priorityIssues: string[] = [];
  if (s.uncoveredSlotsCount > 0) {
    priorityIssues.push(`${s.uncoveredSlotsCount} turno(s) requerido(s) sin cobertura confirmada`);
  }
  if (s.unexcusedAbsences > 0) {
    priorityIssues.push(`${s.unexcusedAbsences} inasistencia(s) injustificada(s)`);
  }
  if (s.missingEntries + s.missingExits > 0) {
    priorityIssues.push(`${s.missingEntries} omisión(es) de entrada y ${s.missingExits} de salida`);
  }
  if (s.extraPendingConfirmation > 0) {
    priorityIssues.push(`${s.extraPendingConfirmation} turno(s) extra(s) programado(s) sin marcación confirmada`);
  }

  const row = (cells: string[]) =>
    `<tr>${cells.map((c) => `<td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${c}</td>`).join('')}</tr>`;
  const th = (cols: string[]) =>
    `<tr>${cols.map((c) => `<th align="left" style="padding:7px 10px;background:#f1f5f9;border-bottom:1px solid #cbd5e1;font-size:11px;color:#0f172a;text-transform:uppercase;">${c}</th>`).join('')}</tr>`;

  const ts = data.transportSummary || {
    ownBonusTransport: { ingreso: 0, salida: 0, total: 0, executed: 0 },
    colleaguePickups: { ingreso: 0, salida: 0, total: 0, executed: 0, passengersCovered: 0 },
    contractedTransport: { ingreso: 0, salida: 0, total: 0, executed: 0 },
    totals: { ingreso: 0, salida: 0, total: 0, executed: 0, scheduledPending: 0, transportBonusesCount: 0 },
    accountingCriterion: 'Sin datos de transporte registrados.',
  };

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <div style="max-width:900px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:18px 24px;display:flex;align-items:center;justify-content:space-between;gap:16px;">
      <div>
        <div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#fb923c;font-weight:700;">Grupo Minerquim · Operaciones y Asistencia</div>
        <h1 style="margin:4px 0 0 0;font-size:18px;">Informe Diario de Gestión Operacional y Asistencia</h1>
        <div style="font-size:12px;color:#cbd5e1;margin-top:4px;">Fecha informada: <strong>${escapeHtml(data.formattedDate)}</strong> (${escapeHtml(data.targetDate)}) · Generado: ${escapeHtml(data.generatedAtChile)} hora Chile</div>
        <div style="display:inline-block;margin-top:8px;padding:3px 8px;border-radius:4px;background:#f97316;color:#fff;font-size:11px;font-weight:600;">PRELIMINAR · SUJETO A CIERRE DE ASISTENCIA</div>
      </div>
      ${logoUri ? `<img src="${logoUri}" alt="Logo Grupo Minerquim" style="height:46px;width:auto;background:#ffffff;padding:4px 8px;border-radius:8px;" />` : ''}
    </div>

    <div style="padding:20px 24px;">
      <div style="display:flex;flex-wrap:wrap;gap:12px;margin-bottom:16px;">
        <div style="flex:1;min-width:190px;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:12px 14px;">
          <div style="font-size:11px;text-transform:uppercase;color:#065f46;font-weight:700;">Cumplimiento de Dotación</div>
          <div style="font-size:24px;font-weight:800;color:#047857;margin-top:2px;">${s.compliancePct}%</div>
          <div style="font-size:11px;color:#065f46;">${s.coveredEffective} cubiertos de ${s.requiredHeadcount > 0 ? s.requiredHeadcount : s.scheduledOrdinary} requeridos</div>
        </div>
        <div style="flex:2;min-width:260px;background:${priorityIssues.length > 0 ? '#fef2f2' : '#f8fafc'};border:1px solid ${priorityIssues.length > 0 ? '#fecaca' : '#e2e8f0'};border-radius:8px;padding:12px 14px;">
          <div style="font-size:11px;text-transform:uppercase;color:${priorityIssues.length > 0 ? '#991b1b' : '#475569'};font-weight:700;">Incidencias Prioritarias que Requieren Intervención</div>
          <div style="font-size:12px;color:${priorityIssues.length > 0 ? '#7f1d1d' : '#334155'};margin-top:4px;">
            ${priorityIssues.length > 0 ? priorityIssues.map((p) => `• ${escapeHtml(p)}`).join('<br/>') : 'Sin incidencias críticas pendientes de intervención inmediata.'}
          </div>
        </div>
      </div>

      <h2 style="font-size:14px;margin:0 0 10px 0;">1. Resumen Ejecutivo</h2>
      <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;margin-bottom:18px;">
        ${row([`<strong>Dotación Requerida / Ordinaria / Cubierta:</strong> ${s.requiredHeadcount} / ${s.scheduledOrdinary} / ${s.coveredEffective} (${s.compliancePct}%)`, `<strong>Trabajadores Presentes (incluye atrasados):</strong> ${s.presentIncludingLate}`])}
        ${row([`<strong>Requerimientos sin Cobertura Confirmada:</strong> ${s.uncoveredSlotsCount}`, `<strong>Atrasos Registrados:</strong> ${s.tardinessCount} (${s.tardinessMinutes} minutos afectos)`])}
        ${row([`<strong>Horas Extraordinarias Ordinarias Detectadas:</strong> ${formatMinutesAsHoursMinutes(s.ordinaryOvertimeMinutes)} (${s.ordinaryOvertimeMinutes} min)`, `<strong>Tiempo Trabajado en Feriado:</strong> ${formatMinutesAsHoursMinutes(s.holidayWorkedMinutes)} (${s.holidayWorkedMinutes} min)`])}
        ${row([`<strong>Ausencias Justificadas / Licencias:</strong> ${s.justifiedAbsences}`, `<strong>Inasistencias Injustificadas:</strong> ${s.unexcusedAbsences}`])}
        ${row([`<strong>Omisiones (Entrada / Salida):</strong> ${s.missingEntries} / ${s.missingExits}`, `<strong>Salidas Anticipadas (Total / Sin Aut.):</strong> ${s.earlyExitsTotal} / ${s.earlyExitsUnauthorized}`])}
        ${row([`<strong>Turnos Extras (Prog. / Realizados / Pend.):</strong> ${s.extraScheduled} / ${s.extraExecuted} / ${s.extraPendingConfirmation}`, `<strong>Extensiones de Servicio:</strong> ${s.extensionsCount} (${formatMinutesAsHoursMinutes(s.extensionsMinutes)})`])}
        ${row([`<strong>Transportes Propios c/Bono (incl. recogidas):</strong> ${s.transportOwnBonusCount}`, `<strong>Transportes Contratados / Total:</strong> ${s.transportContractedCount} / ${s.transportTotalCount}`])}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;color:#991b1b;">2. Turnos Requeridos sin Cobertura Confirmada</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Cargo Requerido', 'Cliente / Servicio', 'Turno y Horario', 'Req / Falt.', 'Prog. Original', 'Asignado Final', 'Motivo y Estado'])}
        ${(data.uncoveredRequirements || []).length === 0
          ? row(['Todos los requerimientos cubiertos y confirmados', '—', '—', '0', '—', '—', '—'])
          : data.uncoveredRequirements.map((u) =>
              row([
                `<strong>${escapeHtml(u.positionLabel)}</strong>`,
                escapeHtml(u.clientService),
                escapeHtml(u.shiftLabel),
                `${u.requiredCount} / <strong style="color:#b91c1c;">${u.missingCount}</strong>`,
                escapeHtml(u.originalWorkerName || '—'),
                escapeHtml(u.assignedWorkerName || 'Sin asignar'),
                `<strong>${escapeHtml(u.coverageStatus)}</strong> · ${escapeHtml(u.reasonLabel)}`,
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">3. Cumplimiento de Dotación por Cargo</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Cargo Operacional', 'Cliente / Área', 'Req.', 'Ord.', 'Extra', 'Total Prog.', 'Cubierta', 'Pend. Conf.', 'Brecha', '% Cumpl.'])}
        ${data.staffingCompliance.length === 0
          ? row(['Sin datos de dotación', '—', '0', '0', '0', '0', '0', '0', '0', '100%'])
          : data.staffingCompliance.map((a) =>
              row([
                `<strong>${escapeHtml(a.positionLabel)}</strong>`,
                escapeHtml(a.clientAreaLabel),
                String(a.required),
                String(a.scheduledOrdinary),
                String(a.scheduledExtra),
                String(a.totalScheduled),
                String(a.coveredEffective),
                String(a.pendingConfirmation),
                String(a.gap),
                `<strong>${a.compliancePct}%</strong>`,
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">4. Turnos Extras</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cargo', 'Cliente', 'Horario', 'Motivo de Utilización', 'Estado'])}
        ${data.extraShifts.length === 0
          ? row(['Sin turnos extras en la fecha', '—', '—', '—', '—', '—'])
          : data.extraShifts.map((x) =>
              row([
                escapeHtml(x.workerName),
                escapeHtml(x.positionLabel),
                escapeHtml(x.clientService),
                escapeHtml(x.schedule),
                escapeHtml(x.utilizationType),
                x.executed ? '<strong style="color:#047857;">Realizado confirmado</strong>' : '<strong style="color:#b45309;">Programado, pendiente de confirmar</strong>',
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">5. Ausencias, Licencias y Reemplazos</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cargo y Turno Original', 'Tipo de Ausencia', 'Estado Justificación', 'Reemplazante y Modalidad', 'Cobertura Final'])}
        ${(data.absencesAndReplacements || []).length === 0
          ? row(['Sin ausencias ni licencias vigentes en la fecha', '—', '—', '—', '—', '—'])
          : data.absencesAndReplacements.map((ab) =>
              row([
                `<strong>${escapeHtml(ab.workerName)}</strong>`,
                escapeHtml(ab.positionAndShift),
                escapeHtml(ab.absenceType),
                escapeHtml(ab.justificationStatus),
                ab.replacementWorkerName ? `${escapeHtml(ab.replacementWorkerName)} (${escapeHtml(ab.replacementModality)})` : 'Sin reemplazo asociado',
                escapeHtml(ab.finalCoverageStatus),
              ])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">6. Detalle Individual de Atrasos</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cargo', 'Programado / Real', 'Minutos', 'Transporte', 'Estado'])}
        ${data.tardinessDetails.length === 0
          ? row(['Sin atrasos registrados', '—', '—', '0', '—', '—'])
          : data.tardinessDetails.map((t) =>
              row([escapeHtml(t.workerName), escapeHtml(t.positionLabel), `${t.scheduledTime} / ${t.actualEntryTime}`, String(t.minutes), escapeHtml(t.transportModality), escapeHtml(t.validationStatus)])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">7. Horas Extraordinarias y Extensiones de Servicio (Tolerancia ${data.extensionToleranceMinutes ?? 30} min)</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cargo', 'Cliente / Servicio', 'HE Ordinarias', 'Feriado', 'Motivo de las Horas Extraordinarias'])}
        ${data.overtimeDetails.length === 0 && data.holidayDetails.length === 0
          ? row(['Sin horas extraordinarias ni trabajo en feriados detectados', '—', '—', '0m', '0m', '—'])
          : [
              ...data.overtimeDetails.map((o) =>
                row([escapeHtml(o.workerName), escapeHtml(o.positionLabel), escapeHtml(o.clientService), `${formatMinutesAsHoursMinutes(o.ordinaryMinutes)} (${o.ordinaryMinutes} min)`, formatMinutesAsHoursMinutes(o.holidayMinutes), escapeHtml(o.overtimeReason)])
              ),
              ...data.holidayDetails.filter((h) => !data.overtimeDetails.some((o) => o.workerName === h.workerName)).map((h) =>
                row([escapeHtml(h.workerName), '—', escapeHtml(h.holidayNames.join(', ')), '0m', `${formatMinutesAsHoursMinutes(h.holidayMinutes)}${h.breakReviewRequired ? ' (colación por revisar)' : ''}`, 'Trabajo en feriado'])
              ),
            ].join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">8. Omisiones de Marcación</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cargo', 'Turno', 'Tipo de Omisión', 'Antecedente Técnico'])}
        ${data.omissions.length === 0
          ? row(['Sin omisiones de marcación', '—', '—', '—', '—'])
          : data.omissions.map((o) =>
              row([escapeHtml(o.workerName), escapeHtml(o.positionLabel), escapeHtml(o.shiftName), `<strong style="color:#b45309;">${escapeHtml(o.typeLabel)}</strong>`, escapeHtml(o.diagnosticNote || '—')])
            ).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">9. Extensiones de Servicio</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Cliente', 'Tiempo', 'Observación', 'Responsable'])}
        ${data.extensions.length === 0
          ? row(['Sin extensiones registradas', '0m', '—', '—'])
          : data.extensions.map((e) => row([escapeHtml(e.clientName), `${formatMinutesAsHoursMinutes(e.minutes)} (${e.minutes} min)`, escapeHtml(e.observation || '—'), escapeHtml(e.responsible)])).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">10. Salidas Anticipadas</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cliente / Servicio', 'Minutos', 'Estado de Autorización'])}
        ${data.earlyExits.length === 0
          ? row(['Sin salidas anticipadas registradas', '—', '0', '—'])
          : data.earlyExits.map((e) => row([escapeHtml(e.workerName), escapeHtml(e.clientService), `${e.minutes} min`, e.authorized ? `<span style="color:#047857;font-weight:600;">${escapeHtml(e.policyNote)}</span>` : `<strong style="color:#b91c1c;">${escapeHtml(e.policyNote)}</strong>`])).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">11. Gestión de Transporte de Personal</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
        ${th(['Modalidad', 'Ingreso', 'Salida', 'Total Servicios', 'Confirmados (GESTIONADO)', 'Programados / Pend.'])}
        ${row(['Transporte propio asociado a bono', String(ts.ownBonusTransport.ingreso), String(ts.ownBonusTransport.salida), String(ts.ownBonusTransport.total), String(ts.ownBonusTransport.executed), String(ts.ownBonusTransport.total - ts.ownBonusTransport.executed)])}
        ${row([`Recogida de compañeros (conductores; ${ts.colleaguePickups.passengersCovered} pasajero(s))`, String(ts.colleaguePickups.ingreso), String(ts.colleaguePickups.salida), String(ts.colleaguePickups.total), String(ts.colleaguePickups.executed), String(ts.colleaguePickups.total - ts.colleaguePickups.executed)])}
        ${row(['Transporte contratado (móvil / proveedor)', String(ts.contractedTransport.ingreso), String(ts.contractedTransport.salida), String(ts.contractedTransport.total), String(ts.contractedTransport.executed), String(ts.contractedTransport.total - ts.contractedTransport.executed)])}
        ${row(['<strong>Total Transportes</strong>', `<strong>${ts.totals.ingreso}</strong>`, `<strong>${ts.totals.salida}</strong>`, `<strong>${ts.totals.total}</strong>`, `<strong>${ts.totals.executed}</strong>`, `<strong>${ts.totals.scheduledPending}</strong>`])}
      </table>
      <div style="font-size:11px;color:#475569;margin-bottom:16px;background:#f8fafc;padding:8px 10px;border:1px solid #e2e8f0;border-radius:6px;">
        <strong>Criterio de contabilización:</strong> ${escapeHtml(ts.accountingCriterion)} Bonos de transporte registrados en <code>bonus_records</code>: ${ts.totals.transportBonusesCount}.
      </div>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">12. Acciones Pendientes Concretas y Conclusiones</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:12px;">
        ${th(['Acción Requerida', 'Trabajador / Caso', 'Detalle', 'Responsable'])}
        ${data.pendingActions.length === 0
          ? row(['Sin acciones pendientes', '—', '—', '—'])
          : data.pendingActions.map((p) => row([`<strong>${escapeHtml(p.actionType)}</strong>`, escapeHtml(p.workerOrTarget), escapeHtml(p.detail), escapeHtml(p.responsible)])).join('')}
      </table>
      <ul style="margin:8px 0 0 18px;padding:0;font-size:12px;color:#334155;">
        ${data.conclusions.map((c) => `<li style="margin-bottom:4px;">${escapeHtml(c)}</li>`).join('')}
      </ul>
    </div>
  </div>
</body>
</html>`;
}
