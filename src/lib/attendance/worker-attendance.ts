import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, addMonths, endOfMonth, format, parseISO, startOfMonth, startOfWeek, endOfWeek } from 'date-fns';
import { formatChileTime, getCurrentChileDateStr } from './operational-period';

export type WorkerAttendanceViewMode = 'day' | 'week' | 'month';

export interface WorkerAttendanceRange {
  viewMode: WorkerAttendanceViewMode;
  anchorDate: string; // YYYY-MM-DD
  startDate: string;  // YYYY-MM-DD
  endDate: string;    // YYYY-MM-DD
}

export interface WorkerAttendanceItem {
  operationalDate: string;
  kind: 'work' | 'day_off' | 'authorized_absence' | 'future_shift';
  shiftName: string | null;
  scheduledStartTime: string | null;
  scheduledEndTime: string | null;
  actualEntryTime: string | null;
  actualExitTime: string | null;
  statusLabel: string;
  crossesMidnight: boolean;
}

export interface WorkerAttendanceViewResult {
  visible: boolean;
  range: WorkerAttendanceRange;
  todayDate: string;
  items: WorkerAttendanceItem[];
}

export function resolveWorkerAttendanceRange(
  viewMode: WorkerAttendanceViewMode = 'day',
  anchorDate?: string
): WorkerAttendanceRange {
  const today = getCurrentChileDateStr();
  const safeAnchor = anchorDate && /^\d{4}-\d{2}-\d{2}$/.test(anchorDate) ? anchorDate : today;
  const parsed = parseISO(safeAnchor);

  if (viewMode === 'week') {
    const start = startOfWeek(parsed, { weekStartsOn: 1 });
    const end = endOfWeek(parsed, { weekStartsOn: 1 });
    return {
      viewMode: 'week',
      anchorDate: safeAnchor,
      startDate: format(start, 'yyyy-MM-dd'),
      endDate: format(end, 'yyyy-MM-dd'),
    };
  }

  if (viewMode === 'month') {
    const start = startOfMonth(parsed);
    const end = endOfMonth(parsed);
    return {
      viewMode: 'month',
      anchorDate: safeAnchor,
      startDate: format(start, 'yyyy-MM-dd'),
      endDate: format(end, 'yyyy-MM-dd'),
    };
  }

  return {
    viewMode: 'day',
    anchorDate: safeAnchor,
    startDate: safeAnchor,
    endDate: safeAnchor,
  };
}

export function shiftWorkerAttendanceAnchor(
  viewMode: WorkerAttendanceViewMode,
  anchorDate: string,
  direction: -1 | 1
): string {
  const safeAnchor = /^\d{4}-\d{2}-\d{2}$/.test(anchorDate) ? anchorDate : getCurrentChileDateStr();
  const parsed = parseISO(safeAnchor);

  if (viewMode === 'week') {
    return format(addDays(parsed, direction * 7), 'yyyy-MM-dd');
  }
  if (viewMode === 'month') {
    return format(addMonths(parsed, direction), 'yyyy-MM-dd');
  }
  return format(addDays(parsed, direction), 'yyyy-MM-dd');
}

function formatShiftHm(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d{2}:\d{2}/.test(trimmed)) return trimmed.slice(0, 5);
  return null;
}

export interface RawWorkerAttendanceRecord {
  operational_date: string;
  status: string;
  scheduled_entry_at?: string | null;
  scheduled_end_at?: string | null;
  actual_entry_at?: string | null;
  actual_exit_at?: string | null;
  crosses_midnight?: boolean | null;
  shift?: { name?: string | null; start_time?: string | null; end_time?: string | null } | null;
}

export interface RawWorkerAssignmentRow {
  date: string;
  is_day_off?: boolean | null;
  shift?: { name?: string | null; start_time?: string | null; end_time?: string | null } | null;
}

export interface RawWorkerApprovedLeave {
  start_date: string;
  end_date: string;
}

/**
 * Pure builder for worker self-service attendance view.
 * Guarantees strict field exclusions (no amounts, bonuses, discounts, overtime,
 * geofences, coordinates, disciplinary notes, or medical details) and ensures
 * future or in-progress shifts are never marked as missing punches.
 */
export function buildWorkerAttendanceItems(params: {
  startDate: string;
  endDate: string;
  todayDate: string;
  nowMs?: number;
  records: RawWorkerAttendanceRecord[];
  assignments: RawWorkerAssignmentRow[];
  approvedLeaves: RawWorkerApprovedLeave[];
}): WorkerAttendanceItem[] {
  const { startDate, endDate, todayDate, records, assignments, approvedLeaves } = params;
  const nowMs = params.nowMs ?? Date.now();

  const recordByDate = new Map<string, RawWorkerAttendanceRecord>();
  for (const r of records) {
    // Prefer primary shift row if multiple exist for same operational date
    if (!recordByDate.has(r.operational_date)) {
      recordByDate.set(r.operational_date, r);
    }
  }

  const assignmentByDate = new Map<string, RawWorkerAssignmentRow>();
  for (const a of assignments) {
    if (!assignmentByDate.has(a.date)) {
      assignmentByDate.set(a.date, a);
    }
  }

  const isDateInApprovedLeave = (dateStr: string) =>
    approvedLeaves.some((l) => dateStr >= l.start_date && dateStr <= l.end_date);

  const items: WorkerAttendanceItem[] = [];
  let cursor = parseISO(startDate);
  const endObj = parseISO(endDate);

  while (cursor <= endObj) {
    const dateStr = format(cursor, 'yyyy-MM-dd');
    const rec = recordByDate.get(dateStr);
    const asg = assignmentByDate.get(dateStr);

    // 1. Approved leave / authorized absence (never exposes medical info)
    if (isDateInApprovedLeave(dateStr) || rec?.status === 'leave') {
      items.push({
        operationalDate: dateStr,
        kind: 'authorized_absence',
        shiftName: rec?.shift?.name || asg?.shift?.name || null,
        scheduledStartTime: formatShiftHm(rec?.shift?.start_time || asg?.shift?.start_time),
        scheduledEndTime: formatShiftHm(rec?.shift?.end_time || asg?.shift?.end_time),
        actualEntryTime: null,
        actualExitTime: null,
        statusLabel: 'Ausencia autorizada',
        crossesMidnight: Boolean(rec?.crosses_midnight),
      });
      cursor = addDays(cursor, 1);
      continue;
    }

    // 2. Day off
    if (rec?.status === 'day_off' || asg?.is_day_off === true) {
      items.push({
        operationalDate: dateStr,
        kind: 'day_off',
        shiftName: 'Libre',
        scheduledStartTime: null,
        scheduledEndTime: null,
        actualEntryTime: null,
        actualExitTime: null,
        statusLabel: 'Día de descanso',
        crossesMidnight: false,
      });
      cursor = addDays(cursor, 1);
      continue;
    }

    const shiftName = rec?.shift?.name || asg?.shift?.name || null;
    const schedStart = formatShiftHm(rec?.shift?.start_time || asg?.shift?.start_time);
    const schedEnd = formatShiftHm(rec?.shift?.end_time || asg?.shift?.end_time);
    const rawEntryTime = rec?.actual_entry_at ? formatChileTime(rec.actual_entry_at) : null;
    const rawExitTime = rec?.actual_exit_at ? formatChileTime(rec.actual_exit_at) : null;
    const actualEntry = rawEntryTime && rawEntryTime !== '—' ? rawEntryTime : null;
    const actualExit = rawExitTime && rawExitTime !== '—' ? rawExitTime : null;
    const crossesMidnight = Boolean(
      rec?.crosses_midnight ||
        (schedStart && schedEnd && schedEnd < schedStart)
    );

    const schedStartMs = rec?.scheduled_entry_at ? Date.parse(rec.scheduled_entry_at) : null;
    const schedEndMs = rec?.scheduled_end_at ? Date.parse(rec.scheduled_end_at) : null;

    // 3. Future shift or shift that hasn't started yet -> NEVER show as missing punch
    const isFutureDay = dateStr > todayDate;
    const notStartedYet = schedStartMs !== null && nowMs < schedStartMs;
    const shiftInProgress =
      schedStartMs !== null &&
      schedEndMs !== null &&
      nowMs >= schedStartMs &&
      nowMs < schedEndMs;

    if (isFutureDay || (notStartedYet && !actualEntry)) {
      if (shiftName || rec) {
        items.push({
          operationalDate: dateStr,
          kind: 'future_shift',
          shiftName: shiftName || 'Turno programado',
          scheduledStartTime: schedStart,
          scheduledEndTime: schedEnd,
          actualEntryTime: null,
          actualExitTime: null,
          statusLabel: 'Turno programado',
          crossesMidnight,
        });
      }
      cursor = addDays(cursor, 1);
      continue;
    }

    if (!rec && !asg) {
      cursor = addDays(cursor, 1);
      continue;
    }

    // 4. Ongoing shift (has not reached scheduled end yet)
    if (shiftInProgress && !actualExit) {
      items.push({
        operationalDate: dateStr,
        kind: 'work',
        shiftName: shiftName || 'Turno',
        scheduledStartTime: schedStart,
        scheduledEndTime: schedEnd,
        actualEntryTime: actualEntry,
        actualExitTime: null,
        statusLabel: actualEntry ? 'En curso (salida pendiente)' : 'Turno iniciado',
        crossesMidnight,
      });
      cursor = addDays(cursor, 1);
      continue;
    }

    // 5. Completed or past operational day
    let statusLabel = 'Registrado';
    if (actualEntry && actualExit) {
      statusLabel = 'Marcación completa';
    } else if (actualEntry && !actualExit) {
      statusLabel = 'Falta marcación de salida';
    } else if (!actualEntry && actualExit) {
      statusLabel = 'Falta marcación de entrada';
    } else if (rec?.status === 'absent') {
      statusLabel = 'Inasistencia registrada';
    } else {
      statusLabel = 'Sin marcaciones registradas';
    }

    items.push({
      operationalDate: dateStr,
      kind: 'work',
      shiftName: shiftName || 'Turno',
      scheduledStartTime: schedStart,
      scheduledEndTime: schedEnd,
      actualEntryTime: actualEntry,
      actualExitTime: actualExit,
      statusLabel,
      crossesMidnight,
    });

    cursor = addDays(cursor, 1);
  }

  return items;
}

/**
 * Server-side read-only query scoped strictly to the authenticated worker's personnelId.
 * Never calls GeoVictoria API and never selects excluded/sensitive fields.
 */
export async function getWorkerOwnAttendanceView(
  supabase: SupabaseClient,
  params: {
    personnelId: string;
    viewMode?: WorkerAttendanceViewMode;
    anchorDate?: string;
  }
): Promise<WorkerAttendanceViewResult> {
  const todayDate = getCurrentChileDateStr();
  const range = resolveWorkerAttendanceRange(params.viewMode || 'day', params.anchorDate);

  const { data: gvSettings } = await supabase
    .from('geovictoria_integration_settings')
    .select('worker_attendance_visible')
    .eq('id', 1)
    .maybeSingle();

  if (gvSettings?.worker_attendance_visible !== true) {
    return {
      visible: false,
      range,
      todayDate,
      items: [],
    };
  }

  const [recordsRes, assignmentsRes, leavesRes] = await Promise.all([
    supabase
      .from('attendance_records')
      .select(`
        operational_date, status, scheduled_entry_at, scheduled_end_at,
        actual_entry_at, actual_exit_at, crosses_midnight,
        shift:shifts(name, start_time, end_time)
      `)
      .eq('personnel_id', params.personnelId)
      .gte('operational_date', range.startDate)
      .lte('operational_date', range.endDate)
      .order('operational_date', { ascending: true }),
    supabase
      .from('shift_assignments')
      .select(`
        date, is_day_off,
        shift:shifts(name, start_time, end_time)
      `)
      .eq('personnel_id', params.personnelId)
      .gte('date', range.startDate)
      .lte('date', range.endDate)
      .order('date', { ascending: true }),
    supabase
      .from('leaves')
      .select('start_date, end_date')
      .eq('personnel_id', params.personnelId)
      .eq('status', 'approved')
      .lte('start_date', range.endDate)
      .gte('end_date', range.startDate),
  ]);

  const items = buildWorkerAttendanceItems({
    startDate: range.startDate,
    endDate: range.endDate,
    todayDate,
    records: (recordsRes.data || []) as unknown as RawWorkerAttendanceRecord[],
    assignments: (assignmentsRes.data || []) as unknown as RawWorkerAssignmentRow[],
    approvedLeaves: (leavesRes.data || []) as RawWorkerApprovedLeave[],
  });

  return {
    visible: true,
    range,
    todayDate,
    items,
  };
}
