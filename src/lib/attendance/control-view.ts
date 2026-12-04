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
  rectified_entry_at?: string | null;
  rectified_exit_at?: string | null;
  interpreted_entry_at?: string | null;
  interpreted_exit_at?: string | null;
  entry_interpretation_status?: string | null;
  exit_interpretation_status?: string | null;
  rectified_by?: string | null;
  rectified_at?: string | null;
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
  effective_status?: string;
  is_operational_presence?: boolean;
  pending_tardiness_minutes?: number;
  has_pending_omission?: boolean;
  ordinary_overtime_detected_minutes?: number;
  ordinary_overtime_authorized_minutes?: number;
  ordinary_overtime_non_authorized_minutes?: number;
  ordinary_overtime_pending_minutes?: number;
  effective_overtime_validation_status?: 'pending' | 'validated' | 'rejected' | 'excluded_by_policy';
  overtime_resolution_reason?: string;
  overtime_validation_status?: string | null;
  overtime_validation_notes?: string | null;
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
  | 'omissions'
  | 'missing_entry'
  | 'missing_exit'
  | 'absent'
  | 'early_exit'
  | 'overtime'
  | 'overtime_pending'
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
  const effectiveStatus = r.effective_status || r.status;
  const pendingLate = r.pending_tardiness_minutes !== undefined
    ? Number(r.pending_tardiness_minutes) >= 1
    : Number(r.tardiness_minutes || 0) >= 1 && !isLateJustifiedRecord(r) && r.incident_status !== 'admin_resolved';
  const hasLate = Number(r.tardiness_minutes || 0) >= 1;
  const lateJustified = isLateJustifiedRecord(r);
  const pendingOvertime = r.ordinary_overtime_pending_minutes !== undefined
    ? Number(r.ordinary_overtime_pending_minutes) > 0
    : (r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r)) > 0 &&
      r.overtime_validation_status !== 'validated' &&
      r.overtime_validation_status !== 'rejected';
  const hasOmission = r.has_pending_omission !== undefined
    ? Boolean(r.has_pending_omission)
    : (r.status === 'missing_entry' || r.status === 'missing_exit' || r.status === 'missing_both') &&
      !['admin_resolved', 'dismissed'].includes(r.incident_status);

  switch (bucket) {
    case 'all':
      return !['day_off', 'leave'].includes(effectiveStatus);
    case 'present':
      return (
        Boolean(r.is_operational_presence) ||
        (!['day_off', 'leave', 'absent', 'scheduled', 'missing_both', 'missing_entry'].includes(effectiveStatus) &&
          (['present', 'late', 'early_exit'].includes(effectiveStatus) || Boolean(r.actual_entry_at)))
      );
    case 'to_start':
      // Exclusivamente turnos cuyo inicio todavía no ocurre (no fechas pasadas ni presencia operacional)
      return (
        !r.is_operational_presence &&
        !['day_off', 'leave', 'absent'].includes(effectiveStatus) &&
        !r.actual_entry_at &&
        !r.actual_exit_at &&
        schedStartMs !== null &&
        schedStartMs > nowMs
      );
    case 'in_service':
      return (
        !['day_off', 'leave', 'absent', 'missing_both', 'missing_exit'].includes(effectiveStatus) &&
        schedStartMs !== null &&
        schedEndMs !== null &&
        nowMs >= schedStartMs &&
        nowMs <= schedEndMs &&
        !r.actual_exit_at
      );
    case 'late_pending':
      return pendingLate;
    case 'late_validated':
      return hasLate && !lateJustified && r.incident_status === 'admin_resolved';
    case 'late_justified':
      return lateJustified;
    case 'omissions':
      return hasOmission && (schedStartMs === null || schedStartMs <= nowMs);
    case 'missing_entry':
      return (
        (r.status === 'missing_entry' || r.status === 'missing_both') &&
        (r.has_pending_omission !== false) &&
        (schedStartMs === null || schedStartMs <= nowMs)
      );
    case 'missing_exit':
      return (
        (r.status === 'missing_exit' || r.status === 'missing_both') &&
        (r.has_pending_omission !== false) &&
        (schedEndMs === null || schedEndMs <= nowMs)
      );
    case 'absent':
      return (
        effectiveStatus === 'absent' &&
        !['justified_absence', 'called_sick', 'medical_attention_receipt'].includes(r.incident_type || '') &&
        !['admin_resolved', 'dismissed'].includes(r.incident_status)
      );
    case 'early_exit':
      return Number(r.early_exit_minutes || 0) > 0 && !r.early_exit_authorized;
    case 'overtime':
      return (r.ordinary_overtime_detected_minutes ?? r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r)) > 0;
    case 'overtime_pending':
      return pendingOvertime;
    case 'holiday':
      return Number(r.holiday_worked_minutes || 0) > 0;
    case 'pending_incidents':
      return (
        hasOmission ||
        pendingLate ||
        pendingOvertime ||
        (effectiveStatus === 'absent' && !['admin_resolved', 'dismissed'].includes(r.incident_status)) ||
        (Number(r.early_exit_minutes || 0) > 0 && !r.early_exit_authorized)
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
  const overtimePendingRecords = records.filter((r) => matchesAttendanceBucket(r, 'overtime_pending', nowMs));
  const holidayRecords = records.filter((r) => matchesAttendanceBucket(r, 'holiday', nowMs));
  return {
    programmed: count('all'),
    present: count('present'),
    operationalPresence: records.filter((r) => Boolean(r.is_operational_presence)).length,
    toStart: count('to_start'),
    inService: count('in_service'),
    latePending: count('late_pending'),
    lateValidated: count('late_validated'),
    lateJustified: count('late_justified'),
    omissions: count('omissions'),
    missingEntry: count('missing_entry'),
    missingExit: count('missing_exit'),
    absent: count('absent'),
    earlyExit: count('early_exit'),
    overtimeCount: overtimeRecords.length,
    overtimeMinutes: overtimeRecords.reduce((acc, r) => acc + (r.ordinary_overtime_detected_minutes ?? r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r)), 0),
    overtimePendingCount: overtimePendingRecords.length,
    overtimePendingMinutes: overtimePendingRecords.reduce((acc, r) => acc + Number(r.ordinary_overtime_pending_minutes ?? (r.ordinary_overtime_minutes ?? getDetectedOvertimeMinutes(r))), 0),
    holidayCount: holidayRecords.length,
    holidayMinutes: holidayRecords.reduce((acc, r) => acc + Number(r.holiday_worked_minutes || 0), 0),
    pendingIncidents: count('pending_incidents'),
    serviceExtensions: extensions.length,
    serviceExtensionMinutes: extensions.reduce((acc, e) => acc + Number(e.extension_minutes || 0), 0),
  };
}
