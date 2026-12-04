import { getDetectedOvertimeMinutes, isLateJustifiedRecord, type IncidentClassification } from './control-view';
import { calculateHolidayWorkedBreakdown, type HolidayCalendarEntry } from './holidays';
import { resolvePositionPolicy, type PositionAttendancePolicy } from './position-policies';

export interface ExtensionIndexEntry {
  date: string;
  clientName: string;
  shiftId: string | null;
  extensionMinutes: number;
}

export interface ExtensionsIndex {
  byDateClient: Map<string, number>;
  byDateClientShift: Map<string, number>;
  datesWithShiftSpecific: Set<string>;
}

export function buildExtensionsIndex(
  extensions: Array<{
    extension_date?: string | null;
    client_name?: string | null;
    shift_id?: string | null;
    extension_minutes?: number | null;
    status?: string | null;
  }>
): ExtensionsIndex {
  const byDateClient = new Map<string, number>();
  const byDateClientShift = new Map<string, number>();
  const datesWithShiftSpecific = new Set<string>();

  for (const ext of extensions || []) {
    if (ext.status === 'annulled' || ext.status === 'cancelled') continue;
    const date = (ext.extension_date || '').trim();
    const client = (ext.client_name || '').trim().toLowerCase();
    const mins = Math.max(0, Number(ext.extension_minutes || 0));
    if (!date || !client || mins <= 0) continue;

    const dcKey = `${date}|${client}`;
    byDateClient.set(dcKey, (byDateClient.get(dcKey) || 0) + mins);

    const shiftId = (ext.shift_id || '').trim();
    if (shiftId) {
      datesWithShiftSpecific.add(dcKey);
      const dcsKey = `${dcKey}|${shiftId}`;
      byDateClientShift.set(dcsKey, (byDateClientShift.get(dcsKey) || 0) + mins);
    }
  }

  return { byDateClient, byDateClientShift, datesWithShiftSpecific };
}

export function resolveExtensionOvertimeMatch(params: {
  ordinaryMinutes: number;
  operationalDate: string;
  clientName: string;
  shiftId?: string | null;
  extensionsIndex: ExtensionsIndex;
  toleranceMinutes?: number;
}): {
  associatedMinutes: number;
  pendingMinutes: number;
  matchedExtensionMinutes: number;
  reason: string;
} {
  const { ordinaryMinutes, operationalDate, clientName, shiftId, extensionsIndex } = params;
  const tolerance = Number.isFinite(params.toleranceMinutes) ? Number(params.toleranceMinutes) : 30;
  if (ordinaryMinutes <= 0) {
    return {
      associatedMinutes: 0,
      pendingMinutes: 0,
      matchedExtensionMinutes: 0,
      reason: 'Sin horas extraordinarias',
    };
  }

  const normalizedClient = clientName.trim().toLowerCase();
  const normalizedShift = (shiftId || '').trim();
  let matchedExtMinutes = 0;

  if (normalizedClient) {
    for (const [dcKey, totalClientMins] of extensionsIndex.byDateClient.entries()) {
      const [keyDate, keyClient] = dcKey.split('|');
      if (keyDate !== operationalDate) continue;
      if (
        keyClient === normalizedClient ||
        normalizedClient.includes(keyClient) ||
        keyClient.includes(normalizedClient)
      ) {
        if (extensionsIndex.datesWithShiftSpecific.has(dcKey)) {
          if (normalizedShift) {
            matchedExtMinutes += extensionsIndex.byDateClientShift.get(`${dcKey}|${normalizedShift}`) || 0;
          }
        } else {
          matchedExtMinutes += totalClientMins;
        }
      }
    }
  }

  if (matchedExtMinutes <= 0) {
    return {
      associatedMinutes: 0,
      pendingMinutes: ordinaryMinutes,
      matchedExtensionMinutes: 0,
      reason: 'Pendiente de revisión / sin extensión comercial asociada',
    };
  }

  const threshold = matchedExtMinutes + tolerance;
  const associatedMinutes = Math.min(ordinaryMinutes, threshold);
  const pendingMinutes = Math.max(0, ordinaryMinutes - threshold);

  return {
    associatedMinutes,
    pendingMinutes,
    matchedExtensionMinutes: matchedExtMinutes,
    reason:
      pendingMinutes > 0
        ? `Extensión de servicio (${matchedExtMinutes}m + ${tolerance}m tol.); exceso ${pendingMinutes}m pendiente`
        : `Autorizada por extensión de servicio (${matchedExtMinutes}m + ${tolerance}m tol.)`,
  };
}

export interface EffectiveResolutionInput {
  record: {
    id: string;
    personnel_id: string;
    operational_date: string;
    status: string;
    actual_entry_at?: string | null;
    actual_exit_at?: string | null;
    interpreted_entry_at?: string | null;
    interpreted_exit_at?: string | null;
    entry_interpretation_status?: string | null;
    exit_interpretation_status?: string | null;
    rectified_entry_at?: string | null;
    rectified_exit_at?: string | null;
    scheduled_start_at?: string | null;
    scheduled_end_at?: string | null;
    break_minutes?: number | null;
    worked_minutes?: number | null;
    tardiness_minutes?: number | null;
    raw_tardiness_minutes?: number | null;
    authorized_tardiness_minutes?: number | null;
    early_exit_minutes?: number | null;
    early_exit_authorized?: boolean | null;
    post_exit_overtime_minutes?: number | null;
    early_overtime_minutes?: number | null;
    approved_overtime_minutes?: number | null;
    overtime_validation_status?: string | null;
    overtime_validation_notes?: string | null;
    incident_type?: IncidentClassification | string | null;
    incident_status?: string | null;
    auto_comment?: string | null;
    holiday_break_minutes_adjusted?: number | null;
    holiday_break_resolved_at?: string | null;
    shift_id?: string | null;
    shift_assignment?:
      | { status?: string | null; is_published?: boolean | null }
      | Array<{ status?: string | null; is_published?: boolean | null }>
      | null;
    position?: { name?: string | null } | Array<{ name?: string | null }> | null;
    client?: { name?: string | null } | Array<{ name?: string | null }> | null;
    shift?:
      | { id?: string | null; name?: string | null; start_time?: string | null; end_time?: string | null; duration_hours?: number | null }
      | Array<{ id?: string | null; name?: string | null; start_time?: string | null; end_time?: string | null; duration_hours?: number | null }>
      | null;
  };
  approvedLeaves?: Array<{
    id: string;
    personnel_id: string;
    type?: string | null;
    start_date: string;
    end_date: string;
  }>;
  holidays?: HolidayCalendarEntry[];
  positionPolicies?: PositionAttendancePolicy[];
  extensionsIndex?: ExtensionsIndex;
  extensionToleranceMinutes?: number;
}

export interface EffectiveAttendanceResolution {
  positionPolicy: PositionAttendancePolicy;
  isCoveredByApprovedLeave: boolean;
  approvedLeaveId: string | null;
  approvedLeaveType: string | null;
  isApprovedMedicalLeave: boolean;
  isAssignmentCancelled: boolean;
  excludedFromHabitual: boolean;
  hasRealPunchesDuringLeave: boolean;
  isOperationalPresence: boolean;
  creditedWorkedMinutes: number;
  effectiveStatus: string;
  rawTardinessMinutes: number;
  authorizedTardinessMinutes: number;
  isTransportJustified: boolean;
  pendingTardinessMinutes: number;
  hasEntryOmission: boolean;
  hasExitOmission: boolean;
  hasPendingOmission: boolean;
  rawEarlyExitMinutes: number;
  earlyExitAuthorized: boolean;
  pendingEarlyExitMinutes: number;
  holidayWorkedMinutes: number;
  holidayNames: string[];
  holidayBreakReviewRequired: boolean;
  holidayBenefitConcept: string | null;
  ordinaryOvertimeDetectedMinutes: number;
  ordinaryOvertimeAuthorizedMinutes: number;
  ordinaryOvertimeNonAuthorizedMinutes: number;
  ordinaryOvertimePendingMinutes: number;
  overtimeValidationStatus: 'pending' | 'validated' | 'rejected' | 'excluded_by_policy';
  overtimeResolutionReason: string;
}

export function resolveEffectiveAttendanceRecord(
  input: EffectiveResolutionInput
): EffectiveAttendanceResolution {
  const { record: r } = input;
  const posObj = Array.isArray(r.position) ? r.position[0] : r.position;
  const cliObj = Array.isArray(r.client) ? r.client[0] : r.client;
  const shObj = Array.isArray(r.shift) ? r.shift[0] : r.shift;
  const asgObj = Array.isArray(r.shift_assignment) ? r.shift_assignment[0] : r.shift_assignment;

  const positionPolicy = resolvePositionPolicy(posObj?.name, input.positionPolicies);

  // Prioridad 1: Licencias médicas y ausencias aprobadas
  const matchedLeave = (input.approvedLeaves || []).find(
    (lv) => lv.personnel_id === r.personnel_id && lv.start_date <= r.operational_date && lv.end_date >= r.operational_date
  );
  const isCoveredByApprovedLeave = Boolean(matchedLeave) || r.status === 'leave';
  const isApprovedMedicalLeave = matchedLeave?.type === 'sick';
  const isAssignmentCancelled = asgObj?.status === 'cancelled';
  const excludedFromHabitual = isAssignmentCancelled || isCoveredByApprovedLeave;
  const effectiveEntryAt = r.rectified_entry_at || r.interpreted_entry_at || r.actual_entry_at || null;
  const effectiveExitAt = r.rectified_exit_at || r.interpreted_exit_at || r.actual_exit_at || null;
  const hasRealPunchesDuringLeave = isCoveredByApprovedLeave && Boolean(r.actual_entry_at || r.actual_exit_at);

  const effectiveBreak =
    r.holiday_break_resolved_at &&
    r.holiday_break_minutes_adjusted !== null &&
    r.holiday_break_minutes_adjusted !== undefined
      ? Number(r.holiday_break_minutes_adjusted)
      : Number(r.break_minutes || 0);

  const detectedRaw = getDetectedOvertimeMinutes({
    approved_overtime_minutes: Number(r.approved_overtime_minutes || 0),
    post_exit_overtime_minutes: Number(r.post_exit_overtime_minutes || 0),
    early_overtime_minutes: Number(r.early_overtime_minutes || 0),
    overtime_validation_status: r.overtime_validation_status || null,
  });

  const holidayCalc = calculateHolidayWorkedBreakdown({
    actualEntryAt: effectiveEntryAt,
    actualExitAt: effectiveExitAt,
    scheduledEndAt: r.scheduled_end_at || null,
    breakMinutes: effectiveBreak,
    status: r.status,
    holidays: input.holidays || [],
    ordinaryDetectedOvertimeMinutes: detectedRaw,
  });

  // Prioridad 2-4: HE ordinarias (licencia -> política por cargo -> validación manual -> extensión -> pendiente)
  const ordinaryDetected = holidayCalc.ordinaryOvertimeMinutes;
  const rawApproved = Math.max(0, Number(r.approved_overtime_minutes || 0));
  let ordinaryAuthorized = 0;
  let ordinaryNonAuthorized = 0;
  let ordinaryPending = 0;
  let overtimeValidationStatus: 'pending' | 'validated' | 'rejected' | 'excluded_by_policy' = 'pending';
  let overtimeResolutionReason = 'Sin horas extraordinarias';

  if (ordinaryDetected > 0) {
    if (isCoveredByApprovedLeave) {
      overtimeValidationStatus = 'excluded_by_policy';
      overtimeResolutionReason = 'Cubierto por ausencia aprobada';
    } else if (!positionPolicy.standardOvertimeTreatment) {
      overtimeValidationStatus = 'excluded_by_policy';
      overtimeResolutionReason = `Excluido por política de cargo (${positionPolicy.positionName})`;
    } else if (r.overtime_validation_status === 'validated') {
      overtimeValidationStatus = 'validated';
      ordinaryAuthorized = Math.min(ordinaryDetected, rawApproved > 0 ? rawApproved : ordinaryDetected);
      ordinaryNonAuthorized = Math.max(0, ordinaryDetected - ordinaryAuthorized);
      ordinaryPending = 0;
      overtimeResolutionReason = r.overtime_validation_notes || 'Validada manualmente en HRM';
    } else if (r.overtime_validation_status === 'rejected') {
      overtimeValidationStatus = 'rejected';
      ordinaryAuthorized = 0;
      ordinaryNonAuthorized = ordinaryDetected;
      ordinaryPending = 0;
      overtimeResolutionReason = r.overtime_validation_notes || 'No autorizada por resolución administrativa';
    } else if (input.extensionsIndex) {
      const assoc = resolveExtensionOvertimeMatch({
        ordinaryMinutes: ordinaryDetected,
        operationalDate: r.operational_date,
        clientName: cliObj?.name || '',
        shiftId: r.shift_id || shObj?.id || null,
        extensionsIndex: input.extensionsIndex,
        toleranceMinutes: input.extensionToleranceMinutes,
      });
      ordinaryAuthorized = assoc.associatedMinutes;
      ordinaryPending = assoc.pendingMinutes;
      overtimeValidationStatus = ordinaryPending === 0 && ordinaryAuthorized > 0 ? 'validated' : 'pending';
      overtimeResolutionReason = assoc.reason;
    } else {
      ordinaryPending = ordinaryDetected;
      overtimeValidationStatus = 'pending';
      overtimeResolutionReason = 'Pendiente de validación';
    }
  } else if (r.overtime_validation_status === 'validated' || r.overtime_validation_status === 'rejected') {
    overtimeValidationStatus = r.overtime_validation_status;
  }

  // Atrasos
  const rawTardinessMinutes = Math.max(0, Number(r.raw_tardiness_minutes ?? r.tardiness_minutes ?? 0));
  const authorizedTardinessMinutes = Math.max(0, Number(r.authorized_tardiness_minutes ?? 0));
  const currentTardiness = Math.max(0, Number(r.tardiness_minutes ?? 0));
  const isTransportJustified = isLateJustifiedRecord({
    auto_comment: r.auto_comment || null,
    incident_type: (r.incident_type as IncidentClassification) || null,
    tardiness_minutes: currentTardiness,
  });

  const isTardinessResolved =
    isCoveredByApprovedLeave ||
    !positionPolicy.standardTardinessTreatment ||
    isTransportJustified ||
    ['admin_resolved', 'validated', 'dismissed'].includes(r.incident_status || '');

  const pendingTardinessMinutes = isTardinessResolved ? 0 : currentTardiness;

  // Omisiones (nunca si la marcación fue acreditada o interpretada confiablemente por HRM)
  const hasEntryOmission =
    !isCoveredByApprovedLeave &&
    positionPolicy.usesPunchControl &&
    !r.rectified_entry_at &&
    !r.interpreted_entry_at &&
    r.entry_interpretation_status !== 'interpreted' &&
    (r.status === 'missing_entry' || r.status === 'missing_both');
  const hasExitOmission =
    !isCoveredByApprovedLeave &&
    positionPolicy.usesPunchControl &&
    !r.rectified_exit_at &&
    !r.interpreted_exit_at &&
    r.exit_interpretation_status !== 'interpreted' &&
    (r.status === 'missing_exit' || r.status === 'missing_both');
  const hasPendingOmission =
    (hasEntryOmission || hasExitOmission) && !['admin_resolved', 'dismissed'].includes(r.incident_status || '');

  // Salidas anticipadas (nunca válidas si está ausente/licencia o si salió a la hora o después del término programado)
  const exitAfterOrAtScheduledEnd = Boolean(
    effectiveExitAt &&
      r.scheduled_end_at &&
      Number.isFinite(Date.parse(effectiveExitAt)) &&
      Number.isFinite(Date.parse(r.scheduled_end_at)) &&
      Date.parse(effectiveExitAt) >= Date.parse(r.scheduled_end_at)
  );
  const rawEarlyExitMinutes =
    isCoveredByApprovedLeave ||
    isAssignmentCancelled ||
    ['absent', 'leave', 'day_off'].includes(r.status) ||
    exitAfterOrAtScheduledEnd
      ? 0
      : Math.max(0, Number(r.early_exit_minutes || 0));
  const earlyExitAuthorized = rawEarlyExitMinutes > 0 && Boolean(r.early_exit_authorized);
  const pendingEarlyExitMinutes = isCoveredByApprovedLeave || earlyExitAuthorized ? 0 : rawEarlyExitMinutes;

  // Presencia operacional presunta (ej. Técnico en Mantención de Equipos sin novedades incompatibles)
  const incompatibleIncidentTypes = new Set([
    'called_sick',
    'medical_attention_receipt',
    'justified_absence',
    'unexcused_no_notice',
  ]);
  const isOperationalPresence =
    !isCoveredByApprovedLeave &&
    !isAssignmentCancelled &&
    !positionPolicy.usesPunchControl &&
    !['absent', 'leave', 'day_off'].includes(r.status) &&
    !incompatibleIncidentTypes.has(String(r.incident_type || ''));

  // Colación ordinaria del turno (ej. 08:00-17:00 con duration_hours=8 => 60m); en feriados completos se mantiene incluida
  let ordinaryBreakMinutes = Math.max(0, effectiveBreak);
  if (ordinaryBreakMinutes === 0) {
    const schedStartMs = r.scheduled_start_at ? Date.parse(r.scheduled_start_at) : NaN;
    const schedEndMs = r.scheduled_end_at ? Date.parse(r.scheduled_end_at) : NaN;
    const schedSpanMin =
      Number.isFinite(schedStartMs) && Number.isFinite(schedEndMs) && schedEndMs > schedStartMs
        ? Math.round((schedEndMs - schedStartMs) / 60_000)
        : 0;
    const shiftDurMin = shObj?.duration_hours && Number(shObj.duration_hours) > 0 ? Math.round(Number(shObj.duration_hours) * 60) : 0;
    if (schedSpanMin > 0 && shiftDurMin > 0 && schedSpanMin > shiftDurMin) {
      ordinaryBreakMinutes = schedSpanMin - shiftDurMin;
    } else if (schedSpanMin > 480) {
      ordinaryBreakMinutes = Math.min(60, schedSpanMin - 480);
    }
  }

  // Horas efectivamente acreditadas (descuenta colación en jornadas ordinarias; la mantiene incluida exclusivamente en feriados)
  let creditedWorkedMinutes = 0;
  if (!isCoveredByApprovedLeave && !isAssignmentCancelled && !['absent', 'leave', 'day_off'].includes(r.status)) {
    const dbWorked = Math.max(0, Number(r.worked_minutes || 0));
    if (effectiveEntryAt && effectiveExitAt) {
      const entryMs = Date.parse(effectiveEntryAt);
      const exitMs = Date.parse(effectiveExitAt);
      if (Number.isFinite(entryMs) && Number.isFinite(exitMs) && exitMs > entryMs) {
        const grossPunch = Math.round((exitMs - entryMs) / 60_000);
        const isFullHolidayShift = holidayCalc.holidayWorkedMinutes > 0 && holidayCalc.grossHolidayMinutes >= grossPunch;
        const appliedBreak = isFullHolidayShift ? 0 : ordinaryBreakMinutes;
        const punchNet = Math.max(0, grossPunch - appliedBreak);
        creditedWorkedMinutes = dbWorked > 0 && (isFullHolidayShift || dbWorked < grossPunch) ? dbWorked : punchNet;
      } else {
        creditedWorkedMinutes = dbWorked;
      }
    } else if (dbWorked > 0 && positionPolicy.usesPunchControl) {
      creditedWorkedMinutes = dbWorked;
    }
  }

  let effectiveStatus = r.status;
  if (isCoveredByApprovedLeave) {
    effectiveStatus = 'leave';
  } else if (isOperationalPresence) {
    effectiveStatus = 'present';
  } else if (
    r.status === 'late' &&
    (!positionPolicy.standardTardinessTreatment ||
      isTransportJustified ||
      (authorizedTardinessMinutes > 0 && currentTardiness === 0))
  ) {
    effectiveStatus = 'present';
  }

  return {
    positionPolicy,
    isCoveredByApprovedLeave,
    approvedLeaveId: matchedLeave?.id || null,
    approvedLeaveType: matchedLeave?.type || null,
    isApprovedMedicalLeave,
    isAssignmentCancelled,
    excludedFromHabitual,
    hasRealPunchesDuringLeave,
    isOperationalPresence,
    creditedWorkedMinutes,
    effectiveStatus,
    rawTardinessMinutes,
    authorizedTardinessMinutes,
    isTransportJustified,
    pendingTardinessMinutes,
    hasEntryOmission,
    hasExitOmission,
    hasPendingOmission,
    rawEarlyExitMinutes,
    earlyExitAuthorized,
    pendingEarlyExitMinutes,
    holidayWorkedMinutes: holidayCalc.holidayWorkedMinutes,
    holidayNames: holidayCalc.holidayNames,
    holidayBreakReviewRequired: holidayCalc.holidayBreakReviewRequired,
    holidayBenefitConcept: holidayCalc.holidayBenefitConcept,
    ordinaryOvertimeDetectedMinutes: ordinaryDetected,
    ordinaryOvertimeAuthorizedMinutes: ordinaryAuthorized,
    ordinaryOvertimeNonAuthorizedMinutes: ordinaryNonAuthorized,
    ordinaryOvertimePendingMinutes: ordinaryPending,
    overtimeValidationStatus,
    overtimeResolutionReason,
  };
}
