export type IncidentClassification =
  | 'attended_no_punch'
  | 'called_sick'
  | 'medical_attention_receipt'
  | 'justified_absence'
  | 'unexcused_no_notice'
  | 'pending_confirmation'
  | 'device_or_system_failure'
  | 'transport_delay'
  | 'authorized_tardiness';

export interface AttendanceControlRecord {
  id: string;
  shift_assignment_id: string;
  personnel_id: string;
  operational_date: string;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
  status: string;
  worked_minutes: number;
  tardiness_minutes: number;
  raw_tardiness_minutes?: number | null;
  authorized_tardiness_minutes?: number | null;
  tardiness_authorization_reason?: string | null;
  early_exit_minutes: number;
  post_exit_overtime_minutes?: number | null;
  early_overtime_minutes?: number | null;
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
  break_minutes?: number | null;
  transport_modality?: 'coordinated' | 'own_or_none' | 'unknown';
  transport_detail?: string | null;
  holiday_worked_minutes?: number;
  ordinary_overtime_minutes?: number;
  holiday_names?: string[];
  holiday_break_review_required?: boolean;
  holiday_benefit_concept?: string | null;
  personnel: {
    id: string;
    first_name: string;
    last_name_father: string;
    last_name_mother?: string | null;
    rut: string;
    corporate_phone?: string | null;
    requires_transport?: boolean | null;
  } | null;
  shift: { id: string; name: string; start_time: string; end_time: string } | null;
  area: { id: string; name: string } | null;
  position: { id: string; name: string } | null;
  client: { id: string; name: string } | null;
  service: { id: string; name: string; allow_early_exit: boolean; allowed_marking_modality: string } | null;
}

export type AttendanceKpiBucket =
  | 'all'
  | 'present'
  | 'to_start'
  | 'in_service'
  | 'late_pending'
  | 'late_validated'
  | 'late_justified'
  | 'missing_entry'
  | 'missing_exit'
  | 'absent'
  | 'early_exit'
  | 'overtime'
  | 'holiday'
  | 'pending_incidents';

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

export function getDetectedOvertimeMinutes(
  r: Pick<
    AttendanceControlRecord,
    'approved_overtime_minutes' | 'post_exit_overtime_minutes' | 'early_overtime_minutes'
  > & { overtime_validation_status?: string | null }
): number {
  const detectedParts = Number(r.post_exit_overtime_minutes || 0) + Number(r.early_overtime_minutes || 0);
  if (detectedParts > 0) return detectedParts;
  // Solo usar approved_overtime_minutes como respaldo si aún está pendiente (nunca tras validación parcial/rechazo)
  const valStatus = r.overtime_validation_status;
  if (valStatus === 'validated' || valStatus === 'rejected') return 0;
  return Number(r.approved_overtime_minutes || 0);
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function isLateJustifiedRecord(
  r: Pick<AttendanceControlRecord, 'auto_comment' | 'incident_type' | 'tardiness_minutes'>
): boolean {
  return (
    r.auto_comment === 'ATRASO JUSTIFICADO POR TRANSPORTE' ||
    r.auto_comment === 'ATRASO JUSTIFICADO POR OTRO MOTIVO' ||
    r.incident_type === 'transport_delay' ||
    (r.incident_type === 'authorized_tardiness' && Number(r.tardiness_minutes || 0) === 0)
  );
}

export function doesClientAllowEarlyExitByDefault(clientName: string | null | undefined): boolean {
  const norm = (clientName || '').trim().toUpperCase();
  return norm === 'BLUE EXPRESS' || norm === 'DHL';
}

export function matchesAttendanceBucket(
  r: AttendanceControlRecord,
  bucket: AttendanceKpiBucket,
  nowMs: number = Date.now()
): boolean {
  const schedStartMs = parseMs(r.scheduled_start_at);
  const schedEndMs = parseMs(r.scheduled_end_at);
  const hasLate = Number(r.tardiness_minutes || 0) >= 1;
  const lateJustified = isLateJustifiedRecord(r);

  switch (bucket) {
    case 'all':
      return !['day_off', 'leave'].includes(r.status);
    case 'present':
      return (
        !['day_off', 'leave', 'absent', 'scheduled', 'missing_both', 'missing_entry'].includes(r.status) &&
        (['present', 'late', 'early_exit'].includes(r.status) || Boolean(r.actual_entry_at))
      );
    case 'to_start':
      return (
        !['day_off', 'leave', 'absent'].includes(r.status) &&
        !r.actual_entry_at &&
        !r.actual_exit_at &&
        (r.status === 'scheduled' || (schedStartMs !== null && schedStartMs > nowMs))
      );
    case 'in_service':
      return (
        !['day_off', 'leave', 'absent', 'missing_both', 'missing_exit'].includes(r.status) &&
        schedStartMs !== null &&
        schedEndMs !== null &&
        nowMs >= schedStartMs &&
        nowMs <= schedEndMs &&
        !r.actual_exit_at
      );
    case 'late_pending':
      return hasLate && !lateJustified && r.incident_status !== 'admin_resolved';
    case 'late_validated':
      return hasLate && !lateJustified && r.incident_status === 'admin_resolved';
    case 'late_justified':
      return lateJustified;
    case 'missing_entry':
      return (
        (r.status === 'missing_entry' || r.status === 'missing_both') &&
        (schedStartMs === null || schedStartMs <= nowMs)
      );
    case 'missing_exit':
      return (
        (r.status === 'missing_exit' || r.status === 'missing_both') &&
        (schedEndMs === null || schedEndMs <= nowMs)
      );
    case 'absent':
      return r.status === 'absent' && r.incident_type !== 'justified_absence' && r.incident_type !== 'called_sick';
    case 'early_exit':
      return Number(r.early_exit_minutes || 0) > 0 && !r.early_exit_authorized;
    case 'overtime':
      return (r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r)) > 0;
    case 'holiday':
      return Number(r.holiday_worked_minutes || 0) > 0;
    case 'pending_incidents':
      return (
        (['missing_entry', 'missing_exit', 'missing_both', 'absent', 'early_exit'].includes(r.status) ||
          (hasLate && !lateJustified) ||
          r.entry_modality === 'unknown' ||
          r.exit_modality === 'unknown') &&
        !['admin_resolved', 'dismissed'].includes(r.incident_status)
      );
    default:
      return true;
  }
}

export function filterAttendanceBaseRecords(
  records: AttendanceControlRecord[],
  opts: { workerSearch?: string; attendanceStatus?: string; incidentType?: string }
): AttendanceControlRecord[] {
  const q = (opts.workerSearch || '').trim().toLowerCase();
  const statusFilter = opts.attendanceStatus || 'all';
  const incidentFilter = opts.incidentType || 'all';

  return records.filter((r) => {
    if (q) {
      const full = `${r.personnel?.first_name || ''} ${r.personnel?.last_name_father || ''} ${r.personnel?.last_name_mother || ''} ${r.personnel?.rut || ''}`.toLowerCase();
      if (!full.includes(q)) return false;
    }
    if (statusFilter !== 'all' && r.status !== statusFilter) return false;
    if (incidentFilter === 'none' && r.incident_type) return false;
    if (incidentFilter !== 'all' && incidentFilter !== 'none' && r.incident_type !== incidentFilter) return false;
    return true;
  });
}

export function computeAttendanceKpis(
  records: AttendanceControlRecord[],
  extensions: Array<{ extension_minutes?: number | null }> = [],
  nowMs: number = Date.now()
) {
  const count = (b: AttendanceKpiBucket) => records.filter((r) => matchesAttendanceBucket(r, b, nowMs)).length;
  const overtimeRecords = records.filter((r) => matchesAttendanceBucket(r, 'overtime', nowMs));
  const holidayRecords = records.filter((r) => matchesAttendanceBucket(r, 'holiday', nowMs));
  return {
    programmed: count('all'),
    present: count('present'),
    toStart: count('to_start'),
    inService: count('in_service'),
    latePending: count('late_pending'),
    lateValidated: count('late_validated'),
    lateJustified: count('late_justified'),
    missingEntry: count('missing_entry'),
    missingExit: count('missing_exit'),
    absent: count('absent'),
    earlyExit: count('early_exit'),
    overtimeCount: overtimeRecords.length,
    overtimeMinutes: overtimeRecords.reduce((acc, r) => acc + (r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r)), 0),
    holidayCount: holidayRecords.length,
    holidayMinutes: holidayRecords.reduce((acc, r) => acc + Number(r.holiday_worked_minutes || 0), 0),
    pendingIncidents: count('pending_incidents'),
    serviceExtensions: extensions.length,
    serviceExtensionMinutes: extensions.reduce((acc, e) => acc + Number(e.extension_minutes || 0), 0),
  };
}
