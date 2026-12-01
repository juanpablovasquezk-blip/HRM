import { computeShiftWindowUtc } from './operational-period';

export type PunchModality = 'clock' | 'mobile_app' | 'web' | 'unknown';
export type GeofenceStatus = 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data';
export type AttendanceStatus =
  | 'scheduled'
  | 'present'
  | 'late'
  | 'missing_entry'
  | 'missing_exit'
  | 'missing_both'
  | 'absent'
  | 'early_exit'
  | 'leave'
  | 'day_off'
  | 'sync_pending';

export const OUTSIDE_GEOFENCE_COMMENT = 'MARCAJE FUERA DE GEOCERCA';

export interface CandidatePunch {
  id: string;
  punch_at: Date;
  punch_type: 'entry' | 'exit';
  origin: string | null;
  modality: PunchModality;
  box_sn: string | null;
  geofence_raw_status: string | null;
  is_regularized: boolean;
}

export interface AttendanceCalcPolicy {
  allowEarlyOvertime: boolean;
  allowPostOvertime: boolean;
  serviceAllowEarlyExit: boolean;
  allowedMarkingModality: 'clock' | 'mobile_app' | 'mixed';
  authorizedBoxSns: string[];
  breakMinutes: number;
  missingEntryAlertMinutes: number;
  missingExitAlertMinutes: number;
}

export interface AttendanceCalcInput {
  operationalDate: string;
  startTime: string;
  endTime: string;
  now: Date;
  isDayOff: boolean;
  hasApprovedLeave: boolean;
  syncHealthy: boolean;
  punches: CandidatePunch[];
  policy: AttendanceCalcPolicy;
  rectifiedOutsideGeofence?: boolean;
  existingIncidentType?: string | null;
}

export interface AttendanceCalcResult {
  scheduledStartAt: Date;
  scheduledEndAt: Date;
  crossesMidnight: boolean;
  entryPunch: CandidatePunch | null;
  exitPunch: CandidatePunch | null;
  status: AttendanceStatus;
  workedMinutes: number;
  tardinessMinutes: number;
  earlyExitMinutes: number;
  earlyArrivalMinutes: number;
  postExitOvertimeMinutes: number;
  earlyOvertimeMinutes: number;
  approvedOvertimeMinutes: number;
  geofenceStatus: GeofenceStatus;
  autoComment: string | null;
  earlyExitAuthorized: boolean;
  regularizationStatus: 'none' | 'pending_gv' | 'detected_in_gv';
  needsOriginIncident: boolean;
}

export function classifyPunchModality(origin: string | null | undefined, boxSn: string | null | undefined): PunchModality {
  const cleanBox = (boxSn || '').trim();
  const cleanOrigin = (origin || '').trim().toLowerCase();

  if (cleanBox || /^(rcgprs|gprs|reloj|clock|box|biometric)/i.test(cleanOrigin)) {
    return 'clock';
  }
  if (/^app/i.test(cleanOrigin)) {
    return 'mobile_app';
  }
  if (/^web/i.test(cleanOrigin)) {
    return 'web';
  }
  return 'unknown';
}

export function evaluateGeofenceTreatment(params: {
  modality: PunchModality;
  boxSn: string | null;
  geofenceRawStatus: string | null;
  authorizedBoxSns: string[];
  rectifiedOutsideGeofence?: boolean;
}): GeofenceStatus {
  const { modality, boxSn, geofenceRawStatus, authorizedBoxSns, rectifiedOutsideGeofence } = params;

  if (rectifiedOutsideGeofence) return 'outside_geofence';

  const rawNorm = (geofenceRawStatus || '').trim().toLowerCase();
  if (rawNorm && ['outside', 'outside_geofence', 'out_of_range', 'fuera_geocerca', 'false', '0'].includes(rawNorm)) {
    return 'outside_geofence';
  }

  if (modality === 'clock') {
    const cleanBox = (boxSn || '').trim();
    if (authorizedBoxSns.length === 0 || (cleanBox && authorizedBoxSns.includes(cleanBox))) {
      return 'authorized_clock';
    }
    return 'insufficient_data';
  }

  if (rawNorm && ['ok', 'inside', 'valid', 'true', '1'].includes(rawNorm)) {
    return 'ok';
  }

  if (modality === 'unknown') {
    return 'insufficient_data';
  }

  // No inventar validación GPS si la API no entregó coordenadas ni flag explícito.
  return 'not_reported';
}

export function matchPunchesToShift(
  punches: CandidatePunch[],
  scheduledStartAt: Date,
  scheduledEndAt: Date
): { entryPunch: CandidatePunch | null; exitPunch: CandidatePunch | null } {
  const entryWindowStart = scheduledStartAt.getTime() - 4 * 60 * 60 * 1000;
  const entryWindowEnd = scheduledEndAt.getTime();
  const exitWindowEnd = scheduledEndAt.getTime() + 12 * 60 * 60 * 1000;

  const sorted = [...punches].sort((a, b) => a.punch_at.getTime() - b.punch_at.getTime());

  const entryCandidates = sorted.filter((p) => {
    const t = p.punch_at.getTime();
    return p.punch_type === 'entry' && t >= entryWindowStart && t <= entryWindowEnd;
  });

  // Escoger la entrada más cercana al inicio programado (o la primera válida del turno)
  const entryPunch =
    entryCandidates.sort(
      (a, b) =>
        Math.abs(a.punch_at.getTime() - scheduledStartAt.getTime()) -
        Math.abs(b.punch_at.getTime() - scheduledStartAt.getTime())
    )[0] || null;

  const minExitMs = entryPunch ? entryPunch.punch_at.getTime() + 60 * 1000 : scheduledStartAt.getTime();

  const exitCandidates = sorted.filter((p) => {
    const t = p.punch_at.getTime();
    return p.punch_type === 'exit' && t >= minExitMs && t <= exitWindowEnd;
  });

  // Escoger la salida más cercana o última dentro de la ventana operacional
  const exitPunch = exitCandidates[exitCandidates.length - 1] || null;

  return { entryPunch, exitPunch };
}

export function calculateOperationalAttendance(input: AttendanceCalcInput): AttendanceCalcResult {
  const { operationalDate, startTime, endTime, now, isDayOff, hasApprovedLeave, syncHealthy, punches, policy } = input;
  const { startAt: scheduledStartAt, endAt: scheduledEndAt, crossesMidnight } = computeShiftWindowUtc(
    operationalDate,
    startTime,
    endTime
  );

  if (hasApprovedLeave) {
    return {
      scheduledStartAt,
      scheduledEndAt,
      crossesMidnight,
      entryPunch: null,
      exitPunch: null,
      status: 'leave',
      workedMinutes: 0,
      tardinessMinutes: 0,
      earlyExitMinutes: 0,
      earlyArrivalMinutes: 0,
      postExitOvertimeMinutes: 0,
      earlyOvertimeMinutes: 0,
      approvedOvertimeMinutes: 0,
      geofenceStatus: 'not_reported',
      autoComment: null,
      earlyExitAuthorized: true,
      regularizationStatus: 'none',
      needsOriginIncident: false,
    };
  }

  if (isDayOff) {
    return {
      scheduledStartAt,
      scheduledEndAt,
      crossesMidnight,
      entryPunch: null,
      exitPunch: null,
      status: 'day_off',
      workedMinutes: 0,
      tardinessMinutes: 0,
      earlyExitMinutes: 0,
      earlyArrivalMinutes: 0,
      postExitOvertimeMinutes: 0,
      earlyOvertimeMinutes: 0,
      approvedOvertimeMinutes: 0,
      geofenceStatus: 'not_reported',
      autoComment: null,
      earlyExitAuthorized: true,
      regularizationStatus: 'none',
      needsOriginIncident: false,
    };
  }

  const { entryPunch, exitPunch } = matchPunchesToShift(punches, scheduledStartAt, scheduledEndAt);
  const nowMs = now.getTime();
  const startMs = scheduledStartAt.getTime();
  const endMs = scheduledEndAt.getTime();

  const entryGeo = entryPunch
    ? evaluateGeofenceTreatment({
        modality: entryPunch.modality,
        boxSn: entryPunch.box_sn,
        geofenceRawStatus: entryPunch.geofence_raw_status,
        authorizedBoxSns: policy.authorizedBoxSns,
      })
    : 'not_reported';

  const exitGeo = exitPunch
    ? evaluateGeofenceTreatment({
        modality: exitPunch.modality,
        boxSn: exitPunch.box_sn,
        geofenceRawStatus: exitPunch.geofence_raw_status,
        authorizedBoxSns: policy.authorizedBoxSns,
        rectifiedOutsideGeofence: input.rectifiedOutsideGeofence,
      })
    : 'not_reported';

  const geofenceStatus: GeofenceStatus =
    exitGeo === 'outside_geofence' || entryGeo === 'outside_geofence'
      ? 'outside_geofence'
      : exitGeo === 'insufficient_data' || entryGeo === 'insufficient_data'
      ? 'insufficient_data'
      : entryPunch
      ? entryGeo
      : exitPunch
      ? exitGeo
      : 'not_reported';

  const regularizationStatus: 'none' | 'pending_gv' | 'detected_in_gv' =
    entryPunch?.is_regularized || exitPunch?.is_regularized ? 'detected_in_gv' : 'none';

  const needsOriginIncident =
    (entryPunch ? entryPunch.modality === 'unknown' || entryGeo === 'insufficient_data' : false) ||
    (exitPunch ? exitPunch.modality === 'unknown' || exitGeo === 'insufficient_data' : false);

  // Sin marcas aún
  if (!entryPunch && !exitPunch) {
    if (!syncHealthy) {
      return {
        scheduledStartAt,
        scheduledEndAt,
        crossesMidnight,
        entryPunch: null,
        exitPunch: null,
        status: 'sync_pending',
        workedMinutes: 0,
        tardinessMinutes: 0,
        earlyExitMinutes: 0,
        earlyArrivalMinutes: 0,
        postExitOvertimeMinutes: 0,
        earlyOvertimeMinutes: 0,
        approvedOvertimeMinutes: 0,
        geofenceStatus: 'not_reported',
        autoComment: null,
        earlyExitAuthorized: false,
        regularizationStatus: 'none',
        needsOriginIncident: false,
      };
    }

    const entryGraceMs = startMs + policy.missingEntryAlertMinutes * 60_000;
    const exitGraceMs = endMs + policy.missingExitAlertMinutes * 60_000;

    let status: AttendanceStatus = 'scheduled';
    if (input.existingIncidentType === 'unexcused_no_notice' || input.existingIncidentType === 'justified_absence' || input.existingIncidentType === 'called_sick') {
      status = 'absent';
    } else if (nowMs > exitGraceMs) {
      status = 'missing_both';
    } else if (nowMs > entryGraceMs) {
      status = 'missing_entry';
    }

    return {
      scheduledStartAt,
      scheduledEndAt,
      crossesMidnight,
      entryPunch: null,
      exitPunch: null,
      status,
      workedMinutes: 0,
      tardinessMinutes: 0,
      earlyExitMinutes: 0,
      earlyArrivalMinutes: 0,
      postExitOvertimeMinutes: 0,
      earlyOvertimeMinutes: 0,
      approvedOvertimeMinutes: 0,
      geofenceStatus: 'not_reported',
      autoComment: null,
      earlyExitAuthorized: false,
      regularizationStatus: status === 'missing_both' || status === 'missing_entry' ? 'pending_gv' : 'none',
      needsOriginIncident: false,
    };
  }

  // Cálculos exactos al minuto (Política Minerquim: sin redondeos arbitrarios)
  const tardinessMinutes = entryPunch
    ? Math.max(0, Math.floor((entryPunch.punch_at.getTime() - startMs) / 60_000))
    : 0;

  const earlyArrivalMinutes = entryPunch
    ? Math.max(0, Math.floor((startMs - entryPunch.punch_at.getTime()) / 60_000))
    : 0;

  const earlyExitMinutes = exitPunch
    ? Math.max(0, Math.floor((endMs - exitPunch.punch_at.getTime()) / 60_000))
    : 0;

  const postExitRawMinutes = exitPunch
    ? Math.max(0, Math.floor((exitPunch.punch_at.getTime() - endMs) / 60_000))
    : 0;

  const earlyOvertimeMinutes = policy.allowEarlyOvertime ? earlyArrivalMinutes : 0;

  let postExitOvertimeMinutes = 0;
  let approvedPostOvertimeMinutes = 0;
  let autoComment: string | null = null;

  if (exitPunch && postExitRawMinutes > 0) {
    if (exitGeo === 'outside_geofence') {
      postExitOvertimeMinutes = 0;
      approvedPostOvertimeMinutes = 0;
      autoComment = OUTSIDE_GEOFENCE_COMMENT;
    } else if (exitGeo === 'not_reported' || exitGeo === 'insufficient_data') {
      // No aprobar automáticamente HE si la API no entrega validación de geocerca o el reloj no está validado.
      postExitOvertimeMinutes = postExitRawMinutes;
      approvedPostOvertimeMinutes = 0;
      autoComment = 'HE PENDIENTE VALIDACIÓN GEOCERCA';
    } else if (policy.allowPostOvertime) {
      postExitOvertimeMinutes = postExitRawMinutes;
      approvedPostOvertimeMinutes = postExitRawMinutes;
    }
  } else if (geofenceStatus === 'outside_geofence') {
    autoComment = OUTSIDE_GEOFENCE_COMMENT;
  }

  let workedMinutes = 0;
  if (entryPunch && exitPunch) {
    const grossMinutes = Math.max(0, Math.floor((exitPunch.punch_at.getTime() - entryPunch.punch_at.getTime()) / 60_000));
    const applyBreak = policy.breakMinutes > 0 && grossMinutes > 240 ? policy.breakMinutes : 0;
    workedMinutes = Math.max(0, grossMinutes - applyBreak);
  }

  const exitGraceMs = endMs + policy.missingExitAlertMinutes * 60_000;
  let status: AttendanceStatus = 'present';
  if (!entryPunch && exitPunch) {
    status = 'missing_entry';
  } else if (entryPunch && !exitPunch) {
    if (nowMs > exitGraceMs) {
      status = 'missing_exit';
    } else {
      status = tardinessMinutes >= 1 ? 'late' : 'present';
    }
  } else if (earlyExitMinutes > 0 && !policy.serviceAllowEarlyExit) {
    status = 'early_exit';
  } else if (tardinessMinutes >= 1) {
    status = 'late';
  }

  const approvedOvertimeMinutes = earlyOvertimeMinutes + approvedPostOvertimeMinutes;

  return {
    scheduledStartAt,
    scheduledEndAt,
    crossesMidnight,
    entryPunch,
    exitPunch,
    status,
    workedMinutes,
    tardinessMinutes,
    earlyExitMinutes,
    earlyArrivalMinutes,
    postExitOvertimeMinutes,
    earlyOvertimeMinutes,
    approvedOvertimeMinutes,
    geofenceStatus,
    autoComment,
    earlyExitAuthorized: earlyExitMinutes > 0 ? policy.serviceAllowEarlyExit : false,
    regularizationStatus:
      regularizationStatus === 'detected_in_gv'
        ? 'detected_in_gv'
        : status === 'missing_entry' || status === 'missing_exit'
        ? 'pending_gv'
        : 'none',
    needsOriginIncident,
  };
}
