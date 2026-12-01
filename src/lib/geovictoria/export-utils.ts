import { differenceInCalendarDays, isWeekend, parseISO } from 'date-fns';
import { GEOVICTORIA_ROSTER_CODES, getGeoVictoriaLeaveCode } from './catalog';

export interface RosterAssignmentInput {
  id: string;
  date: string;
  personnel_id: string;
  shift_id: string;
  status: string;
  is_manual?: boolean;
  is_published?: boolean;
  is_extra?: boolean;
  operational_leave_paid?: boolean;
  operational_leave_reason?: string | null;
  geov_roster_downloaded_at?: string | null;
  geov_roster_exported_hash?: string | null;
  geov_permisos_downloaded_at?: string | null;
  shift?: { geov?: number | null } | null;
}

export interface ExportLeaveInput {
  id: string;
  personnel_id: string;
  type: string;
  start_date: string;
  end_date: string;
  reason: string | null;
}

export interface GeoVictoriaRosterRow {
  DNI: string;
  'ID Turno': number;
  Dia: number;
  Mes: number;
  Año: number;
  'ID Centro de Costo': string;
}

export interface GeoVictoriaPermisoRow {
  RUT: string;
  'ID Tipo Permiso': number;
  Dia: number;
  Mes: number;
  'Año': number;
  Extension: number;
  Comentario: string;
  'Hora Inicio': null;
  'Hora Fin': null;
  Asignacion: null;
}

export function cleanGeoVictoriaRut(rut: string | null | undefined): string {
  return (rut || '').replace(/[.\-]/g, '').trim();
}

export function computeRosterExportHash(input: {
  geoVId: number;
  status: string;
  operationalLeavePaid: boolean;
  shiftId?: string | null;
}): string {
  return `${input.geoVId}|${input.status}|${input.operationalLeavePaid ? 1 : 0}|${input.shiftId || ''}`;
}

/**
 * Selección determinista cuando existen múltiples asignaciones ordinarias para
 * una misma persona y fecha, evitando sobrescrituras silenciosas.
 */
export function selectPrimaryOrdinaryAssignment<T extends RosterAssignmentInput>(
  rows: T[]
): { primary: T | undefined; hasDuplicate: boolean } {
  if (rows.length === 0) return { primary: undefined, hasDuplicate: false };
  if (rows.length === 1) return { primary: rows[0], hasDuplicate: false };

  const sorted = [...rows].sort((a, b) => {
    const paidDiff = Number(Boolean(b.operational_leave_paid)) - Number(Boolean(a.operational_leave_paid));
    if (paidDiff !== 0) return paidDiff;

    const activeA = a.status !== 'cancelled' ? 1 : 0;
    const activeB = b.status !== 'cancelled' ? 1 : 0;
    if (activeB !== activeA) return activeB - activeA;

    return String(b.id).localeCompare(String(a.id));
  });

  return { primary: sorted[0], hasDuplicate: true };
}

export function resolveRosterDayExport(params: {
  personRut: string | null | undefined;
  dateStr: string;
  day: Date;
  assignment?: RosterAssignmentInput;
  leaves: ExportLeaveInput[];
  personnelId: string;
  costCenterId?: string;
}): {
  record: GeoVictoriaRosterRow;
  assignmentId?: string;
  currentHash?: string;
  isChangedSinceLastExport: boolean;
} {
  const { personRut, dateStr, day, assignment, leaves, personnelId, costCenterId } = params;
  const cleanRut = cleanGeoVictoriaRut(personRut);

  const matchingLeave = leaves.find(
    (l) => l.personnel_id === personnelId && dateStr >= l.start_date && dateStr <= l.end_date
  );

  let geoVId: number = GEOVICTORIA_ROSTER_CODES.DAY_OFF;

  if (assignment?.operational_leave_paid && assignment.status !== 'cancelled') {
    // Regla prioritaria: permiso operacional pagado conserva el turno original programado.
    geoVId = assignment.shift?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF;
  } else if (matchingLeave) {
    if (matchingLeave.type === 'free_request' || matchingLeave.type === 'other') {
      geoVId = GEOVICTORIA_ROSTER_CODES.DAY_OFF;
    } else {
      geoVId = isWeekend(day)
        ? GEOVICTORIA_ROSTER_CODES.DAY_OFF
        : GEOVICTORIA_ROSTER_CODES.LEGACY_LEAVE_WEEKDAY;
    }
  } else if (assignment && assignment.status !== 'cancelled') {
    geoVId = assignment.shift?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF;
  }

  let currentHash: string | undefined;
  let isChangedSinceLastExport = false;

  if (assignment) {
    currentHash = computeRosterExportHash({
      geoVId,
      status: assignment.status,
      operationalLeavePaid: Boolean(assignment.operational_leave_paid),
      shiftId: assignment.shift_id,
    });
    isChangedSinceLastExport =
      !assignment.geov_roster_downloaded_at || assignment.geov_roster_exported_hash !== currentHash;
  }

  return {
    record: {
      DNI: cleanRut,
      'ID Turno': geoVId,
      Dia: day.getDate(),
      Mes: day.getMonth() + 1,
      Año: day.getFullYear(),
      'ID Centro de Costo': costCenterId || '',
    },
    assignmentId: assignment?.id,
    currentHash,
    isChangedSinceLastExport,
  };
}

/**
 * Recorta el rango de un permiso al período [periodStart, periodEnd] para
 * no exportar días fuera del rango seleccionado manteniendo el formato GeoVictoria.
 */
export function clampLeaveRangeToPeriod(
  leaveStart: string,
  leaveEnd: string,
  periodStart: string,
  periodEnd: string
): { effectiveStart: string; effectiveEnd: string; extensionDays: number } | null {
  const effectiveStart = leaveStart > periodStart ? leaveStart : periodStart;
  const effectiveEnd = leaveEnd < periodEnd ? leaveEnd : periodEnd;
  if (effectiveStart > effectiveEnd) return null;

  const extensionDays = differenceInCalendarDays(parseISO(effectiveEnd), parseISO(effectiveStart)) + 1;
  if (extensionDays <= 0) return null;

  return { effectiveStart, effectiveEnd, extensionDays };
}

export function buildPermisosExportRows(params: {
  personnelMap: Map<string, string>;
  leavesRaw: ExportLeaveInput[];
  operationalPaidAssignments: RosterAssignmentInput[];
  startDate: string;
  endDate: string;
}): {
  data: GeoVictoriaPermisoRow[];
  leaveIds: string[];
  assignmentIds: string[];
} {
  const { personnelMap, leavesRaw, operationalPaidAssignments, startDate, endDate } = params;
  const data: GeoVictoriaPermisoRow[] = [];
  const leaveIds: string[] = [];
  const assignmentIds: string[] = [];

  for (const leave of leavesRaw) {
    const rut = cleanGeoVictoriaRut(personnelMap.get(leave.personnel_id));
    if (!rut) continue;

    const clamped = clampLeaveRangeToPeriod(leave.start_date, leave.end_date, startDate, endDate);
    if (!clamped) continue;

    const effectiveStartDate = parseISO(clamped.effectiveStart);
    const tipoPermiso =
      leave.type === 'vacation'
        ? getGeoVictoriaLeaveCode('vacation')
        : getGeoVictoriaLeaveCode('sick');

    data.push({
      RUT: rut,
      'ID Tipo Permiso': tipoPermiso,
      Dia: effectiveStartDate.getDate(),
      Mes: effectiveStartDate.getMonth() + 1,
      'Año': effectiveStartDate.getFullYear(),
      Extension: clamped.extensionDays,
      Comentario: leave.reason || '',
      'Hora Inicio': null,
      'Hora Fin': null,
      Asignacion: null,
    });

    leaveIds.push(leave.id);
  }

  const paidLeaveCode = getGeoVictoriaLeaveCode('operational_leave_paid');
  const seenAssignmentKeys = new Set<string>();

  for (const assignment of operationalPaidAssignments) {
    if (!assignment.operational_leave_paid) continue;
    if (assignment.is_extra) continue;
    if (assignment.status === 'cancelled') continue;

    const rut = cleanGeoVictoriaRut(personnelMap.get(assignment.personnel_id));
    if (!rut) continue;

    const dedupKey = `${assignment.personnel_id}_${assignment.date}`;
    if (seenAssignmentKeys.has(dedupKey)) continue;
    seenAssignmentKeys.add(dedupKey);

    const day = parseISO(assignment.date);
    data.push({
      RUT: rut,
      'ID Tipo Permiso': paidLeaveCode,
      Dia: day.getDate(),
      Mes: day.getMonth() + 1,
      'Año': day.getFullYear(),
      Extension: 1,
      Comentario: assignment.operational_leave_reason?.trim() || 'Permiso operacional pagado',
      'Hora Inicio': null,
      'Hora Fin': null,
      Asignacion: null,
    });

    assignmentIds.push(assignment.id);
  }

  return { data, leaveIds, assignmentIds };
}
