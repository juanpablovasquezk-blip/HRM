import type { SupabaseClient } from '@supabase/supabase-js';
import { getDetectedOvertimeMinutes } from './control-view';
import { type HolidayCalendarEntry } from './holidays';
import {
  loadPositionPoliciesService,
  type PositionAttendancePolicy,
} from './position-policies';
import { buildExtensionsIndex, resolveEffectiveAttendanceRecord } from './effective-resolution';
import { getCurrentChileDateStr } from './operational-period';
import { getApprovedMedicalLeaveOnDate } from './guards';

export type ClosurePeriodMode = 'calendar_month' | 'custom_range';

export interface FlexibleClosurePeriod {
  mode: ClosurePeriodMode;
  periodKey: string;
  periodStart: string; // YYYY-MM-DD
  periodEnd: string;   // YYYY-MM-DD
  periodLabel: string;
  daysCount: number;
}

export interface ClosureChecklist {
  // Conciliación y asistencia base
  total_records: number;
  reconciled_shifts_count: number;
  pending_punches_unresolved: number;
  // Ausencias aprobadas y sin justificar
  sick_leaves_count: number;
  vacations_count: number;
  other_leaves_count: number;
  absences_unexcused_count: number;
  // Atrasos (diferenciando pendientes, validados y transporte)
  tardiness_pending_count: number;
  tardiness_pending_minutes: number;
  tardiness_validated_count: number;
  tardiness_validated_minutes: number;
  tardiness_transport_justified_count: number;
  tardiness_transport_justified_minutes: number;
  // Omisiones
  omissions_entry_count: number;
  omissions_exit_count: number;
  // Horas extraordinarias ordinarias (detectadas, pendientes, validadas y no autorizadas)
  overtime_detected_minutes: number;
  overtime_pending_minutes: number;
  overtime_validated_minutes: number;
  overtime_non_authorized_minutes: number;
  overtime_outside_geofence_count: number;
  // Feriados (Etapa C, sin doble contabilización)
  holiday_worked_minutes: number;
  holiday_break_review_pending_count: number;
  // Salidas anticipadas y turnos extras
  early_exits_count: number;
  early_exits_minutes: number;
  extra_shifts_executed_count: number;
  // Informativos NO bloqueantes para remuneraciones (F.3)
  warning_letters_pending_signature: number;
  service_extensions_pending: number;
}

export interface ClosureRecordItem {
  id: string;
  personnel_id: string;
  operational_date: string;
  status: string;
  is_extra: boolean;
  actual_entry_at: string | null;
  actual_exit_at: string | null;
  scheduled_entry_at: string | null;
  scheduled_end_at: string | null;
  break_minutes: number;
  worked_minutes: number;
  tardiness_minutes: number;
  raw_tardiness_minutes: number;
  early_exit_minutes: number;
  approved_overtime_minutes: number;
  ordinary_overtime_detected_minutes: number;
  ordinary_overtime_validated_minutes: number;
  ordinary_overtime_non_authorized_minutes: number;
  ordinary_overtime_pending_minutes: number;
  overtime_validation_status: 'pending' | 'validated' | 'rejected' | 'excluded_by_policy';
  overtime_resolution_reason?: string;
  effective_status?: string;
  is_operational_presence?: boolean;
  is_covered_by_approved_leave?: boolean;
  is_assignment_cancelled?: boolean;
  early_exit_authorized?: boolean;
  overtime_validated_by: string | null;
  overtime_validated_at: string | null;
  overtime_validation_notes: string | null;
  geofence_status: string;
  incident_type: string | null;
  incident_status: string;
  auto_comment: string | null;
  transport_justified: boolean;
  holiday_worked_minutes: number;
  holiday_names: string[];
  holiday_break_review_required: boolean;
  holiday_break_minutes_adjusted: number | null;
  holiday_break_resolved_at: string | null;
  holiday_break_resolution_notes: string | null;
  personnel?: {
    id: string;
    first_name: string;
    last_name_father: string;
    last_name_mother?: string | null;
    rut: string;
    company?: { id: string; name: string } | null;
  } | null;
  area?: { name: string } | null;
  shift?: { name: string; start_time?: string | null; end_time?: string | null } | null;
  client?: { name: string } | null;
  service?: { name: string } | null;
  position?: { name?: string | null } | Array<{ name?: string | null }> | null;
}

export interface ClosureWorkerSummary {
  personnel_id: string;
  worker_name: string;
  rut: string;
  company_name: string;
  position_name: string;
  review_status: 'pending' | 'reviewed';
  reviewed_at: string | null;
  days_scheduled: number;
  days_attended: number;
  worked_minutes: number;
  absences_count: number;
  justified_absences_count: number;
  approved_leaves_days: number;
  sick_leave_days: number;
  vacation_days: number;
  paid_operational_leave_days: number;
  tardiness_original_minutes: number;
  tardiness_authorized_minutes: number;
  tardiness_validated_minutes: number;
  tardiness_justified_minutes: number;
  tardiness_pending_minutes: number;
  omissions_entry_count: number;
  omissions_exit_count: number;
  overtime_detected_minutes: number;
  overtime_validated_minutes: number;
  overtime_non_authorized_minutes: number;
  overtime_pending_minutes: number;
  operational_presence_days: number;
  holiday_worked_minutes: number;
  holiday_break_pending_count: number;
  early_exit_minutes: number;
  early_exit_authorized_minutes: number;
  early_exit_unauthorized_minutes: number;
  extra_shifts_executed: number;
  pending_attention_count: number;
}

export interface PayrollExportRow {
  Trabajador: string;
  RUT: string;
  Empresa: string;
  Periodo: string;
  Dias_Asistidos: number;
  Horas_Trabajadas_Min: number;
  Ausencias_Injustificadas: number;
  Licencias_Y_Vacaciones_Dias: number;
  Atrasos_Validados_Min: number;
  Atrasos_Justificados_Min: number;
  Omisiones_Entrada: number;
  Omisiones_Salida: number;
  HE_Ordinarias_Detectadas_Min: number;
  HE_Ordinarias_Validadas_Min: number;
  HE_Ordinarias_No_Autorizadas_Min: number;
  HE_Ordinarias_Pendientes_Min: number;
  Tiempo_Trabajado_Feriados_Min: number;
  Salidas_Anticipadas_Min: number;
  Turnos_Extras_Realizados: number;
}

/**
 * Resolves flexible closure periods (calendar month or custom date range across months)
 * without forcing 4- or 5-week blocks.
 */
export function resolveFlexibleClosurePeriod(params: {
  mode?: ClosurePeriodMode;
  monthKey?: string;
  startDate?: string;
  endDate?: string;
}): FlexibleClosurePeriod {
  const mode: ClosurePeriodMode = params.mode === 'custom_range' ? 'custom_range' : 'calendar_month';

  if (mode === 'custom_range') {
    const start = String(params.startDate || '').trim();
    const end = String(params.endDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      throw new Error('Debe indicar fechas Desde y Hasta válidas (YYYY-MM-DD).');
    }
    if (end < start) {
      throw new Error('La fecha Hasta no puede ser anterior a la fecha Desde.');
    }
    const startMs = Date.parse(`${start}T00:00:00Z`);
    const endMs = Date.parse(`${end}T00:00:00Z`);
    const daysCount = Math.floor((endMs - startMs) / 86400000) + 1;

    return {
      mode: 'custom_range',
      periodKey: `custom:${start}..${end}`,
      periodStart: start,
      periodEnd: end,
      periodLabel: `Rango personalizado (${start} al ${end})`,
      daysCount,
    };
  }

  const monthKey = String(params.monthKey || new Date().toISOString().slice(0, 7)).trim();
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) {
    throw new Error('El mes calendario debe tener formato YYYY-MM.');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new Error('Mes calendario inválido.');
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const periodStart = `${monthKey}-01`;
  const periodEnd = `${monthKey}-${String(lastDay).padStart(2, '0')}`;

  return {
    mode: 'calendar_month',
    periodKey: monthKey,
    periodStart,
    periodEnd,
    periodLabel: `Mes calendario ${monthKey}`,
    daysCount: lastDay,
  };
}

/**
 * Pure computation of checklist + per-worker aggregates + enriched daily records
 * for Etapa F (F.2 & F.4), preserving original punches and separating concepts.
 */
export function computeClosureSummary(params: {
  period: FlexibleClosurePeriod;
  records: Array<Record<string, unknown>>;
  leaves: Array<{ id: string; type: string; status: string; personnel_id: string; start_date: string; end_date: string }>;
  holidays: HolidayCalendarEntry[];
  positionPolicies?: PositionAttendancePolicy[];
  workerReviews: Array<{ personnel_id: string; review_status: string; reviewed_at?: string | null }>;
  letters?: Array<{ status: string }>;
  extensions?: Array<{
    status: string;
    extension_date?: string | null;
    client_name?: string | null;
    shift_id?: string | null;
    extension_minutes?: number | null;
  }>;
  extensionToleranceMinutes?: number;
}) {
  const { period, records, leaves, holidays, workerReviews, letters = [], extensions = [] } = params;
  const reviewMap = new Map(workerReviews.map((w) => [w.personnel_id, w]));
  const approvedLeaves = leaves.filter((lv) => lv.status === 'approved');
  const extensionsIndex = buildExtensionsIndex(extensions);
  const toleranceMinutes = Number.isFinite(params.extensionToleranceMinutes)
    ? Number(params.extensionToleranceMinutes)
    : 30;

  const leaveByPersonDays = new Map<string, number>();
  const sickDaysByPerson = new Map<string, number>();
  const vacationDaysByPerson = new Map<string, number>();
  for (const lv of approvedLeaves) {
    const start = lv.start_date > period.periodStart ? lv.start_date : period.periodStart;
    const end = lv.end_date < period.periodEnd ? lv.end_date : period.periodEnd;
    if (end >= start) {
      const days = Math.floor((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
      leaveByPersonDays.set(lv.personnel_id, (leaveByPersonDays.get(lv.personnel_id) || 0) + days);
      if (lv.type === 'sick') {
        sickDaysByPerson.set(lv.personnel_id, (sickDaysByPerson.get(lv.personnel_id) || 0) + days);
      } else if (lv.type === 'vacation') {
        vacationDaysByPerson.set(lv.personnel_id, (vacationDaysByPerson.get(lv.personnel_id) || 0) + days);
      }
    }
  }

  const enrichedRecords: ClosureRecordItem[] = records.map((raw) => {
    const r = raw as unknown as Omit<ClosureRecordItem, 'overtime_validation_status'> & {
      overtime_validation_status?: string | null;
      overtime_validation_notes?: string | null;
      holiday_break_minutes_adjusted?: number | null;
      holiday_break_resolved_at?: string | null;
      post_exit_overtime_minutes?: number | null;
      early_overtime_minutes?: number | null;
      shift_id?: string | null;
      shift_assignment?: { status?: string | null } | Array<{ status?: string | null }> | null;
    };

    const eff = resolveEffectiveAttendanceRecord({
      record: r as unknown as Parameters<typeof resolveEffectiveAttendanceRecord>[0]['record'],
      approvedLeaves,
      holidays,
      positionPolicies: params.positionPolicies,
      extensionsIndex,
      extensionToleranceMinutes: toleranceMinutes,
    });

    const breakReviewPending = Boolean(eff.holidayBreakReviewRequired && !r.holiday_break_resolved_at);

    return {
      ...r,
      break_minutes: Number(r.break_minutes || 0),
      worked_minutes: eff.creditedWorkedMinutes,
      tardiness_minutes: Number(r.tardiness_minutes || 0),
      raw_tardiness_minutes: eff.rawTardinessMinutes,
      early_exit_minutes: eff.rawEarlyExitMinutes,
      approved_overtime_minutes: Number(r.approved_overtime_minutes || 0),
      ordinary_overtime_detected_minutes: eff.ordinaryOvertimeDetectedMinutes,
      ordinary_overtime_validated_minutes: eff.ordinaryOvertimeAuthorizedMinutes,
      ordinary_overtime_non_authorized_minutes: eff.ordinaryOvertimeNonAuthorizedMinutes,
      ordinary_overtime_pending_minutes: eff.ordinaryOvertimePendingMinutes,
      overtime_validation_status: eff.overtimeValidationStatus,
      overtime_resolution_reason: eff.overtimeResolutionReason,
      effective_status: eff.effectiveStatus,
      is_operational_presence: eff.isOperationalPresence,
      is_covered_by_approved_leave: eff.isCoveredByApprovedLeave,
      is_assignment_cancelled: eff.isAssignmentCancelled,
      early_exit_authorized: eff.earlyExitAuthorized,
      overtime_validated_by: r.overtime_validated_by || null,
      overtime_validated_at: r.overtime_validated_at || null,
      overtime_validation_notes: r.overtime_validation_notes || null,
      geofence_status: r.geofence_status || 'unknown',
      incident_type: r.incident_type || null,
      incident_status: r.incident_status || 'none',
      auto_comment: r.auto_comment || null,
      transport_justified: eff.isTransportJustified,
      holiday_worked_minutes: eff.holidayWorkedMinutes,
      holiday_names: eff.holidayNames,
      holiday_break_review_required: breakReviewPending,
      holiday_break_minutes_adjusted: r.holiday_break_minutes_adjusted ?? null,
      holiday_break_resolved_at: r.holiday_break_resolved_at || null,
      holiday_break_resolution_notes: r.holiday_break_resolution_notes || null,
    };
  });

  const checklist: ClosureChecklist = {
    total_records: enrichedRecords.length,
    reconciled_shifts_count: enrichedRecords.filter((r) => !['scheduled'].includes(r.effective_status || r.status)).length,
    pending_punches_unresolved: enrichedRecords.filter((r) => {
      if (r.is_covered_by_approved_leave) return false;
      const effPos = resolveEffectiveAttendanceRecord({
        record: r as unknown as Parameters<typeof resolveEffectiveAttendanceRecord>[0]['record'],
        approvedLeaves,
        holidays,
        positionPolicies: params.positionPolicies,
      });
      if (!effPos.positionPolicy.usesPunchControl) return false;
      return (
        ['missing_entry', 'missing_exit', 'missing_both'].includes(r.status) &&
        !['admin_resolved', 'dismissed'].includes(r.incident_status)
      );
    }).length,
    sick_leaves_count: leaves.filter((l) => l.type === 'sick').length,
    vacations_count: leaves.filter((l) => l.type === 'vacation').length,
    other_leaves_count: leaves.filter((l) => !['sick', 'vacation'].includes(l.type)).length,
    absences_unexcused_count: enrichedRecords.filter(
      (r) =>
        !r.is_covered_by_approved_leave &&
        (r.effective_status || r.status) === 'absent' &&
        !['called_sick', 'medical_attention_receipt', 'justified_absence'].includes(r.incident_type || '')
    ).length,
    tardiness_pending_count: 0,
    tardiness_pending_minutes: 0,
    tardiness_validated_count: 0,
    tardiness_validated_minutes: 0,
    tardiness_transport_justified_count: 0,
    tardiness_transport_justified_minutes: 0,
    omissions_entry_count: 0,
    omissions_exit_count: 0,
    overtime_detected_minutes: 0,
    overtime_pending_minutes: 0,
    overtime_validated_minutes: 0,
    overtime_non_authorized_minutes: 0,
    overtime_outside_geofence_count: 0,
    holiday_worked_minutes: 0,
    holiday_break_review_pending_count: 0,
    early_exits_count: 0,
    early_exits_minutes: 0,
    extra_shifts_executed_count: 0,
    warning_letters_pending_signature: letters.filter((w) =>
      ['requested', 'pending_management_review', 'draft_pdf', 'management_signed', 'printed_pending_signature', 'delivered'].includes(w.status)
    ).length,
    service_extensions_pending: extensions.filter((e) => e.status === 'pending_supervisor').length,
  };

  const workerMap = new Map<string, ClosureWorkerSummary>();

  for (const r of enrichedRecords) {
    if (!workerMap.has(r.personnel_id)) {
      const rev = reviewMap.get(r.personnel_id);
      const workerName = r.personnel
        ? `${r.personnel.first_name} ${r.personnel.last_name_father} ${r.personnel.last_name_mother || ''}`.trim()
        : r.personnel_id;
      const posObj = Array.isArray(r.position) ? r.position[0] : r.position;
      workerMap.set(r.personnel_id, {
        personnel_id: r.personnel_id,
        worker_name: workerName,
        rut: r.personnel?.rut || '',
        company_name: r.personnel?.company?.name || 'Minerquim',
        position_name: posObj?.name || 'Sin cargo',
        review_status: rev?.review_status === 'reviewed' ? 'reviewed' : 'pending',
        reviewed_at: rev?.reviewed_at || null,
        days_scheduled: 0,
        days_attended: 0,
        worked_minutes: 0,
        absences_count: 0,
        justified_absences_count: 0,
        approved_leaves_days: leaveByPersonDays.get(r.personnel_id) || 0,
        sick_leave_days: sickDaysByPerson.get(r.personnel_id) || 0,
        vacation_days: vacationDaysByPerson.get(r.personnel_id) || 0,
        paid_operational_leave_days: 0,
        tardiness_original_minutes: 0,
        tardiness_authorized_minutes: 0,
        tardiness_validated_minutes: 0,
        tardiness_justified_minutes: 0,
        tardiness_pending_minutes: 0,
        omissions_entry_count: 0,
        omissions_exit_count: 0,
        overtime_detected_minutes: 0,
        overtime_validated_minutes: 0,
        overtime_non_authorized_minutes: 0,
        overtime_pending_minutes: 0,
        operational_presence_days: 0,
        holiday_worked_minutes: 0,
        holiday_break_pending_count: 0,
        early_exit_minutes: 0,
        early_exit_authorized_minutes: 0,
        early_exit_unauthorized_minutes: 0,
        extra_shifts_executed: 0,
        pending_attention_count: 0,
      });
    }

    const w = workerMap.get(r.personnel_id)!;
    const effStatus = r.effective_status || r.status;
    if (!r.is_assignment_cancelled && effStatus !== 'day_off') {
      w.days_scheduled += 1;
    }
    const asgObj = Array.isArray((r as unknown as { shift_assignment?: unknown }).shift_assignment)
      ? ((r as unknown as { shift_assignment?: Array<{ operational_leave_paid?: boolean | null }> }).shift_assignment?.[0])
      : ((r as unknown as { shift_assignment?: { operational_leave_paid?: boolean | null } | null }).shift_assignment);
    if (asgObj?.operational_leave_paid) {
      w.paid_operational_leave_days += 1;
    }
    const isAttended =
      !r.is_covered_by_approved_leave &&
      !asgObj?.operational_leave_paid &&
      !['absent', 'leave', 'day_off'].includes(effStatus) &&
      (Boolean(r.is_operational_presence) || Boolean(r.actual_entry_at) || ['present', 'late', 'early_exit'].includes(effStatus));
    if (isAttended) w.days_attended += 1;
    if (r.is_operational_presence) w.operational_presence_days += 1;
    w.worked_minutes += r.worked_minutes;
    if (!r.is_covered_by_approved_leave && effStatus === 'absent') {
      if (['called_sick', 'medical_attention_receipt', 'justified_absence'].includes(r.incident_type || '')) {
        w.justified_absences_count += 1;
      } else {
        w.absences_count += 1;
      }
    }

    const effPos = resolveEffectiveAttendanceRecord({
      record: r as unknown as Parameters<typeof resolveEffectiveAttendanceRecord>[0]['record'],
      approvedLeaves,
      holidays,
      positionPolicies: params.positionPolicies,
    });
    const posPolicy = effPos.positionPolicy;

    // Tardiness classification (respecting position policy & approved leave)
    const authorizedLate = Math.max(0, Number((r as unknown as { authorized_tardiness_minutes?: number | null }).authorized_tardiness_minutes || 0));
    if (!r.is_covered_by_approved_leave && posPolicy.standardTardinessTreatment && r.raw_tardiness_minutes > 0) {
      w.tardiness_original_minutes += r.raw_tardiness_minutes;
    }
    if (authorizedLate > 0 && !r.is_covered_by_approved_leave) {
      w.tardiness_authorized_minutes += authorizedLate;
    }
    if (r.is_covered_by_approved_leave || !posPolicy.standardTardinessTreatment) {
      // Excluded from habitual tardiness/discount flow; raw minutes remain preserved on record
    } else if (r.transport_justified && r.raw_tardiness_minutes > 0) {
      checklist.tardiness_transport_justified_count += 1;
      checklist.tardiness_transport_justified_minutes += r.raw_tardiness_minutes;
      w.tardiness_justified_minutes += r.raw_tardiness_minutes;
    } else if (r.tardiness_minutes > 0) {
      if (['admin_resolved', 'validated'].includes(r.incident_status)) {
        checklist.tardiness_validated_count += 1;
        checklist.tardiness_validated_minutes += r.tardiness_minutes;
        w.tardiness_validated_minutes += r.tardiness_minutes;
      } else if (r.incident_status === 'dismissed') {
        w.tardiness_justified_minutes += r.raw_tardiness_minutes;
      } else {
        checklist.tardiness_pending_count += 1;
        checklist.tardiness_pending_minutes += r.tardiness_minutes;
        w.tardiness_pending_minutes += r.tardiness_minutes;
        w.pending_attention_count += 1;
      }
    }

    if (!r.is_covered_by_approved_leave && posPolicy.usesPunchControl && (r.status === 'missing_entry' || r.status === 'missing_both')) {
      checklist.omissions_entry_count += 1;
      w.omissions_entry_count += 1;
      if (!['admin_resolved', 'dismissed'].includes(r.incident_status)) w.pending_attention_count += 1;
    }
    if (!r.is_covered_by_approved_leave && posPolicy.usesPunchControl && (r.status === 'missing_exit' || r.status === 'missing_both')) {
      checklist.omissions_exit_count += 1;
      w.omissions_exit_count += 1;
      if (!['admin_resolved', 'dismissed'].includes(r.incident_status)) w.pending_attention_count += 1;
    }

    // Ordinary overtime (unified effective resolution: policy + manual + extensions)
    if (r.ordinary_overtime_detected_minutes > 0 && posPolicy.standardOvertimeTreatment && !r.is_covered_by_approved_leave) {
      checklist.overtime_detected_minutes += r.ordinary_overtime_detected_minutes;
      w.overtime_detected_minutes += r.ordinary_overtime_detected_minutes;

      checklist.overtime_validated_minutes += r.ordinary_overtime_validated_minutes;
      w.overtime_validated_minutes += r.ordinary_overtime_validated_minutes;

      checklist.overtime_non_authorized_minutes += r.ordinary_overtime_non_authorized_minutes;
      w.overtime_non_authorized_minutes += r.ordinary_overtime_non_authorized_minutes;

      checklist.overtime_pending_minutes += r.ordinary_overtime_pending_minutes;
      w.overtime_pending_minutes += r.ordinary_overtime_pending_minutes;
      if (r.ordinary_overtime_pending_minutes > 0) {
        w.pending_attention_count += 1;
      }

      if (r.geofence_status === 'outside_geofence') {
        checklist.overtime_outside_geofence_count += 1;
      }
    }

    // Holidays (Etapa C)
    if (r.holiday_worked_minutes > 0) {
      checklist.holiday_worked_minutes += r.holiday_worked_minutes;
      w.holiday_worked_minutes += r.holiday_worked_minutes;
    }
    if (r.holiday_break_review_required) {
      checklist.holiday_break_review_pending_count += 1;
      w.holiday_break_pending_count += 1;
      w.pending_attention_count += 1;
    }

    // Early exit
    if (r.early_exit_minutes > 0) {
      checklist.early_exits_count += 1;
      checklist.early_exits_minutes += r.early_exit_minutes;
      w.early_exit_minutes += r.early_exit_minutes;
      if (r.early_exit_authorized) {
        w.early_exit_authorized_minutes += r.early_exit_minutes;
      } else {
        w.early_exit_unauthorized_minutes += r.early_exit_minutes;
      }
    }

    // Extra shifts executed
    if (r.is_extra && isAttended) {
      checklist.extra_shifts_executed_count += 1;
      w.extra_shifts_executed += 1;
    }
  }

  const workers = Array.from(workerMap.values()).sort((a, b) =>
    a.worker_name.localeCompare(b.worker_name, 'es')
  );
  const reviewedWorkersCount = workers.filter((w) => w.review_status === 'reviewed').length;
  const totalWorkersCount = workers.length;
  const pendingWorkersCount = totalWorkersCount - reviewedWorkersCount;
  const completionPercent = totalWorkersCount > 0 ? Math.round((reviewedWorkersCount / totalWorkersCount) * 100) : 0;

  return {
    checklist,
    workers,
    records: enrichedRecords,
    progress: {
      reviewedWorkersCount,
      pendingWorkersCount,
      totalWorkersCount,
      completionPercent,
    },
  };
}

export function formatClDateDdMmYyyy(iso?: string | null): string {
  if (!iso) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso).trim());
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return String(iso);
}

export function formatClTime24h(isoOrTime?: string | null): string {
  if (!isoOrTime) return '—';
  const s = String(isoOrTime).trim();
  if (/^\d{2}:\d{2}/.test(s)) return s.slice(0, 5);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return new Intl.DateTimeFormat('es-CL', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

const EFFECTIVE_STATUS_ES: Record<string, string> = {
  present: 'Presente',
  late: 'Atrasado',
  early_exit: 'Salida anticipada',
  absent: 'Ausente',
  leave: 'Ausencia aprobada',
  day_off: 'Libre',
  scheduled: 'Programado',
  missing_entry: 'Sin marcación de entrada',
  missing_exit: 'Sin marcación de salida',
  missing_both: 'Sin marcación (entrada y salida)',
};

export function buildClosureExcelSheets(params: {
  period: FlexibleClosurePeriod;
  closure: Record<string, unknown> | null;
  workers: ClosureWorkerSummary[];
  records: ClosureRecordItem[];
  events?: Array<Record<string, unknown>>;
  userNamesById?: Record<string, string>;
  currentUserLabel?: string;
}) {
  const { period, closure, workers, records, events = [], userNamesById = {}, currentUserLabel } = params;

  const consolidado = workers.map((w) => {
    const bonusRiskNotes: string[] = [];
    if (w.absences_count > 0) bonusRiskNotes.push(`${w.absences_count} aus. injustificada(s)`);
    if (w.tardiness_validated_minutes + w.tardiness_pending_minutes > 0) {
      bonusRiskNotes.push(`${w.tardiness_validated_minutes + w.tardiness_pending_minutes}m atraso no autorizado`);
    }
    if (w.omissions_entry_count + w.omissions_exit_count > 0) {
      bonusRiskNotes.push(`${w.omissions_entry_count + w.omissions_exit_count} omisión(es)`);
    }
    return {
      Trabajador: w.worker_name,
      RUT: w.rut,
      Empresa: w.company_name,
      Cargo: w.position_name,
      Dias_Programados: w.days_scheduled,
      Dias_Asistidos: w.days_attended,
      Dias_Presencia_Operacional_Presunta: w.operational_presence_days,
      Dias_Licencia_Medica: w.sick_leave_days,
      Dias_Vacaciones: w.vacation_days,
      Dias_Permiso_Con_Goce: w.paid_operational_leave_days,
      Ausencias_Justificadas: w.justified_absences_count,
      Ausencias_Injustificadas: w.absences_count,
      Horas_Trabajadas_Min: w.worked_minutes,
      Atrasos_Originales_Min: w.tardiness_original_minutes,
      Atrasos_Autorizados_Min: w.tardiness_authorized_minutes,
      Atrasos_Justificados_Transporte_Min: w.tardiness_justified_minutes,
      Atrasos_No_Autorizados_Min: w.tardiness_validated_minutes + w.tardiness_pending_minutes,
      Omisiones_Marcacion: w.omissions_entry_count + w.omissions_exit_count,
      HE_Detectadas_Min: w.overtime_detected_minutes,
      HE_Autorizadas_Min: w.overtime_validated_minutes,
      HE_No_Autorizadas_Min: w.overtime_non_authorized_minutes,
      HE_Pendientes_Min: w.overtime_pending_minutes,
      Feriados_Trabajados_Min: w.holiday_worked_minutes,
      Salidas_Anticipadas_Autorizadas_Min: w.early_exit_authorized_minutes,
      Salidas_Anticipadas_No_Autorizadas_Min: w.early_exit_unauthorized_minutes,
      Turnos_Extras: w.extra_shifts_executed,
      Antecedentes_Bono_Responsabilidad: bonusRiskNotes.length > 0 ? bonusRiskNotes.join('; ') : 'Sin observaciones negativas',
    };
  });

  const detalleJornadas = records.map((r) => {
    const ext = r as ClosureRecordItem & {
      authorized_tardiness_minutes?: number | null;
      rectification_reason?: string | null;
      rectified_by?: string | null;
      rectified_entry_at?: string | null;
      rectified_exit_at?: string | null;
      incident_notes?: string | null;
      early_exit_authorized?: boolean | null;
      early_exit_reason?: string | null;
    };
    const pName = r.personnel
      ? `${r.personnel.first_name} ${r.personnel.last_name_father} ${r.personnel.last_name_mother || ''}`.trim()
      : r.personnel_id;
    const posObj = Array.isArray(r.position) ? r.position[0] : r.position;
    const shObj = r.shift;
    const scheduled = shObj?.start_time
      ? `${shObj.name} (${String(shObj.start_time).slice(0, 5)}-${String(shObj.end_time || '').slice(0, 5)})`
      : '—';
    const originalPunches = `${formatClTime24h(r.actual_entry_at)} / ${formatClTime24h(r.actual_exit_at)}`;
    const accreditedPunches =
      ext.rectified_entry_at || ext.rectified_exit_at
        ? `${formatClTime24h(ext.rectified_entry_at || r.actual_entry_at)} / ${formatClTime24h(ext.rectified_exit_at || r.actual_exit_at)}`
        : '—';
    const effCode = r.effective_status || r.status;
    const effLabel = r.is_operational_presence
      ? 'Presente (presencia operacional presunta)'
      : EFFECTIVE_STATUS_ES[effCode] || effCode;

    const incidents: string[] = [];
    if (r.raw_tardiness_minutes > 0) incidents.push(`Atraso ${r.raw_tardiness_minutes}m`);
    if (r.early_exit_minutes > 0) incidents.push(`Salida anticipada ${r.early_exit_minutes}m`);
    if (r.ordinary_overtime_detected_minutes > 0) incidents.push(`HE detectadas ${r.ordinary_overtime_detected_minutes}m`);
    if (['missing_entry', 'missing_exit', 'missing_both'].includes(r.status)) incidents.push(EFFECTIVE_STATUS_ES[r.status] || r.status);

    const resolutions: string[] = [];
    if ((ext.authorized_tardiness_minutes || 0) > 0) resolutions.push(`Atraso autorizado: ${ext.authorized_tardiness_minutes}m`);
    if (r.transport_justified) resolutions.push('Atraso justificado por transporte');
    if (r.ordinary_overtime_validated_minutes > 0) resolutions.push(`HE autorizadas: ${r.ordinary_overtime_validated_minutes}m`);
    if (r.ordinary_overtime_non_authorized_minutes > 0) resolutions.push(`HE no autorizadas: ${r.ordinary_overtime_non_authorized_minutes}m`);
    if (ext.early_exit_authorized) resolutions.push('Salida anticipada autorizada');
    if (r.is_covered_by_approved_leave) resolutions.push('Cubierto por ausencia aprobada');

    const actorId = r.overtime_validated_by || ext.rectified_by || null;
    const actorName = (actorId && userNamesById[actorId]) || (r.overtime_resolution_reason ? 'Sistema / Validación' : '—');
    const notes = [ext.rectification_reason, ext.incident_notes, r.overtime_validation_notes, ext.early_exit_reason]
      .filter(Boolean)
      .join(' | ');

    return {
      Fecha_Operacional: formatClDateDdMmYyyy(r.operational_date),
      Trabajador: pName,
      RUT: r.personnel?.rut || '',
      Cargo: posObj?.name || '—',
      Horario_Programado: scheduled,
      Marcaciones_Originales: originalPunches,
      Marcaciones_Acreditadas: accreditedPunches,
      Horas_Acreditadas_Min: r.worked_minutes,
      Estado_Efectivo: effLabel,
      Incidencias: incidents.length > 0 ? incidents.join('; ') : 'Sin incidencias',
      Minutos_Detectados: r.raw_tardiness_minutes + r.early_exit_minutes + r.ordinary_overtime_detected_minutes,
      Resoluciones_Y_Autorizaciones: resolutions.length > 0 ? resolutions.join('; ') : (r.overtime_resolution_reason || '—'),
      Responsable: actorName,
      Antecedentes: notes || '—',
    };
  });

  const closedById = typeof closure?.closed_by === 'string' ? closure.closed_by : null;
  const reopenedById = typeof closure?.reopened_by === 'string' ? closure.reopened_by : null;
  const infoCierre = [
    {
      Periodo: `${formatClDateDdMmYyyy(period.periodStart)} al ${formatClDateDdMmYyyy(period.periodEnd)}`,
      Estado: closure?.status === 'closed' ? 'CERRADO (INMUTABLE)' : closure?.status === 'reopened' ? 'REABIERTO' : 'ABIERTO',
      Fecha_Generacion: `${formatClDateDdMmYyyy(new Date().toISOString().slice(0, 10))} ${formatClTime24h(new Date().toISOString())}`,
      Version: Number(closure?.version || 1),
      Responsable:
        (closedById && userNamesById[closedById]) ||
        (reopenedById && userNamesById[reopenedById]) ||
        currentUserLabel ||
        'Administrador HRM',
      Antecedentes_Rectificaciones_Reaperturas:
        events.length > 0
          ? events
              .slice(0, 10)
              .map((ev) => `${String(ev.event_type || 'evento')}: ${String(ev.reason || ev.notes || 'Sin detalle')}`)
              .join(' | ')
          : 'Sin eventos de reapertura/rectificación registrados',
    },
  ];

  return {
    Consolidado_Remuneraciones: consolidado,
    Detalle_Jornadas: detalleJornadas,
    Informacion_Cierre: infoCierre,
  };
}

/**
 * Pure non-monetary payroll export rows (Etapa F.4).
 */
export function buildPayrollExportRows(
  period: FlexibleClosurePeriod,
  workers: ClosureWorkerSummary[]
): PayrollExportRow[] {
  return workers.map((w) => ({
    Trabajador: w.worker_name,
    RUT: w.rut,
    Empresa: w.company_name,
    Periodo: `${period.periodStart} al ${period.periodEnd}`,
    Dias_Asistidos: w.days_attended,
    Horas_Trabajadas_Min: w.worked_minutes,
    Ausencias_Injustificadas: w.absences_count,
    Licencias_Y_Vacaciones_Dias: w.approved_leaves_days,
    Atrasos_Validados_Min: w.tardiness_validated_minutes,
    Atrasos_Justificados_Min: w.tardiness_justified_minutes,
    Omisiones_Entrada: w.omissions_entry_count,
    Omisiones_Salida: w.omissions_exit_count,
    HE_Ordinarias_Detectadas_Min: w.overtime_detected_minutes,
    HE_Ordinarias_Validadas_Min: w.overtime_validated_minutes,
    HE_Ordinarias_No_Autorizadas_Min: w.overtime_non_authorized_minutes,
    HE_Ordinarias_Pendientes_Min: w.overtime_pending_minutes,
    Tiempo_Trabajado_Feriados_Min: w.holiday_worked_minutes,
    Salidas_Anticipadas_Min: w.early_exit_minutes,
    Turnos_Extras_Realizados: w.extra_shifts_executed,
  }));
}

async function isDateCoveredByClosedPeriod(
  supabase: SupabaseClient,
  operationalDate: string
): Promise<{ closed: boolean; periodLabel?: string }> {
  const { data: closedMatch } = await supabase
    .from('attendance_monthly_closures')
    .select('id, operational_period, period_start, period_end')
    .eq('status', 'closed')
    .lte('period_start', operationalDate)
    .gte('period_end', operationalDate)
    .limit(1);

  if (closedMatch && closedMatch.length > 0) {
    const c = closedMatch[0] as { operational_period: string; period_start: string; period_end: string };
    return { closed: true, periodLabel: `${c.period_start} al ${c.period_end} (${c.operational_period})` };
  }
  return { closed: false };
}

export async function getAttendanceClosureDashboard(
  supabase: SupabaseClient,
  params: { mode?: ClosurePeriodMode; monthKey?: string; startDate?: string; endDate?: string }
) {
  const period = resolveFlexibleClosurePeriod(params);

  const [
    { data: closure },
    { data: overlappingClosed },
    { data: records },
    { data: leaves },
    { data: holidays },
    { data: workerReviews },
    { data: letters },
    { data: extensions },
  ] = await Promise.all([
    supabase
      .from('attendance_monthly_closures')
      .select('*')
      .eq('operational_period', period.periodKey)
      .maybeSingle(),
    supabase
      .from('attendance_monthly_closures')
      .select('id, operational_period, period_start, period_end, status, closed_at')
      .eq('status', 'closed')
      .lte('period_start', period.periodEnd)
      .gte('period_end', period.periodStart),
    supabase
      .from('attendance_records')
      .select(`
        *,
        personnel:personnel(id, first_name, last_name_father, last_name_mother, rut),
        company:companies(id, name),
        area:areas(name),
        shift:shifts(id, name, start_time, end_time, duration_hours),
        client:attendance_clients(name),
        service:attendance_services(name),
        position:positions(name),
        shift_assignment:shift_assignments(status, operational_leave_paid)
      `)
      .gte('operational_date', period.periodStart)
      .lte('operational_date', period.periodEnd)
      .order('operational_date', { ascending: true }),
    supabase
      .from('leaves')
      .select('id, type, status, personnel_id, start_date, end_date')
      .eq('status', 'approved')
      .lte('start_date', period.periodEnd)
      .gte('end_date', period.periodStart),
    supabase
      .from('chile_national_holidays')
      .select('date, name, irrenunciable, holiday_type, region_scope, is_active')
      .eq('is_active', true),
    supabase
      .from('attendance_closure_worker_reviews')
      .select('personnel_id, review_status, reviewed_at')
      .eq('period_key', period.periodKey),
    supabase
      .from('disciplinary_warning_letters')
      .select('id, status')
      .gte('created_at', `${period.periodStart}T00:00:00Z`)
      .lte('created_at', `${period.periodEnd}T23:59:59Z`),
    supabase
      .from('service_extensions')
      .select('id, status, extension_date, client_name, shift_id, extension_minutes')
      .gte('extension_date', period.periodStart)
      .lte('extension_date', period.periodEnd),
  ]);

  let events: Array<Record<string, unknown>> = [];
  if (closure?.id) {
    const { data: evs } = await supabase
      .from('attendance_closure_events')
      .select('*')
      .eq('closure_id', closure.id)
      .order('created_at', { ascending: false });
    events = (evs || []) as Array<Record<string, unknown>>;
  }

  const [positionPolicies, { data: sysSettings }, { data: usersRows }] = await Promise.all([
    loadPositionPoliciesService(supabase),
    supabase.from('system_settings').select('daily_report_extension_tolerance_minutes').limit(1).maybeSingle(),
    supabase.from('users').select('id, full_name, email'),
  ]);
  const userNamesById: Record<string, string> = {};
  for (const u of (usersRows || []) as Array<{ id: string; full_name?: string | null; email?: string | null }>) {
    userNamesById[u.id] = (u.full_name || '').trim() || (u.email || '').trim() || u.id;
  }
  const extensionToleranceMinutes = Number(
    (sysSettings as { daily_report_extension_tolerance_minutes?: number | null } | null)
      ?.daily_report_extension_tolerance_minutes ?? 30
  );

  const summary = computeClosureSummary({
    period,
    records: (records || []) as Array<Record<string, unknown>>,
    leaves: (leaves || []) as Array<{ id: string; type: string; status: string; personnel_id: string; start_date: string; end_date: string }>,
    holidays: (holidays || []) as HolidayCalendarEntry[],
    positionPolicies,
    workerReviews: (workerReviews || []) as Array<{ personnel_id: string; review_status: string; reviewed_at?: string | null }>,
    letters: (letters || []) as Array<{ status: string }>,
    extensions: (extensions || []) as Array<{
      status: string;
      extension_date?: string | null;
      client_name?: string | null;
      shift_id?: string | null;
      extension_minutes?: number | null;
    }>,
    extensionToleranceMinutes,
  });

  const conflicts = ((overlappingClosed || []) as Array<{ operational_period: string; period_start: string; period_end: string }>)
    .filter((c) => c.operational_period !== period.periodKey);

  return {
    period,
    closure: closure || null,
    overlappingClosedConflicts: conflicts,
    events,
    userNamesById,
    ...summary,
  };
}

export async function validateOvertimeRecordService(
  supabase: SupabaseClient,
  params: {
    recordId: string;
    decision: 'validated' | 'rejected';
    approvedMinutes: number;
    notes: string;
    actorUserId: string;
  }
): Promise<{ success: boolean; error?: string }> {
  const cleanNotes = params.notes.trim();
  if (cleanNotes.length < 3) {
    return { success: false, error: 'Debe ingresar un motivo de validación de horas extraordinarias.' };
  }

  const { data: rec } = await supabase
    .from('attendance_records')
    .select('id, personnel_id, operational_date, post_exit_overtime_minutes, early_overtime_minutes, approved_overtime_minutes')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!rec) return { success: false, error: 'Registro de asistencia no encontrado.' };

  const lock = await isDateCoveredByClosedPeriod(supabase, rec.operational_date);
  if (lock.closed) {
    return {
      success: false,
      error: `Período cerrado (${lock.periodLabel}). Los antecedentes cerrados son inmutables.`,
    };
  }

  const sickLeave = await getApprovedMedicalLeaveOnDate(supabase, rec.personnel_id, rec.operational_date);
  if (sickLeave.hasLeave) {
    return {
      success: false,
      error: 'Trabajador con licencia médica aprobada vigente; no corresponde validar HE.',
    };
  }

  const now = new Date().toISOString();
  const resolvedMinutes = params.decision === 'rejected' ? 0 : Math.max(0, Math.round(params.approvedMinutes));
  const existingDetected = Number(rec.post_exit_overtime_minutes || 0) + Number(rec.early_overtime_minutes || 0);
  const preservePostExit =
    existingDetected === 0 && Number(rec.approved_overtime_minutes || 0) > 0
      ? { post_exit_overtime_minutes: Number(rec.approved_overtime_minutes) }
      : {};

  const { error } = await supabase
    .from('attendance_records')
    .update({
      ...preservePostExit,
      overtime_validation_status: params.decision,
      approved_overtime_minutes: resolvedMinutes,
      overtime_validated_by: params.actorUserId,
      overtime_validated_at: now,
      overtime_validation_notes: cleanNotes,
      updated_at: now,
    })
    .eq('id', params.recordId);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

/**
 * Validates ordinary overtime in bulk for a given operational client and date range,
 * respecting closed-period locks and extension + tolerance thresholds.
 * Note: GeoVictoria HE synchronization remains pending (no compatible official API endpoint confirmed).
 */
export async function bulkValidateOvertimeByClientService(
  supabase: SupabaseClient,
  params: {
    startDate: string;
    endDate: string;
    clientName: string;
    extensionMinutes: number;
    toleranceMinutes: number;
    notes?: string;
    actorUserId: string;
  }
): Promise<{ success: boolean; updatedCount?: number; skippedCount?: number; error?: string }> {
  const cleanClient = params.clientName.trim();
  if (!cleanClient) {
    return { success: false, error: 'Debe indicar el cliente o servicio a validar.' };
  }

  const maxAllowedMinutes = Math.max(0, Math.round(params.extensionMinutes + params.toleranceMinutes));
  const now = new Date().toISOString();
  const baseNote =
    params.notes?.trim() ||
    `Validación agrupada por extensión de servicio ${cleanClient} (${params.extensionMinutes}m + ${params.toleranceMinutes}m tolerancia = hasta ${maxAllowedMinutes}m)`;

  const { data: rows, error } = await supabase
    .from('attendance_records')
    .select(
      'id, operational_date, post_exit_overtime_minutes, early_overtime_minutes, approved_overtime_minutes, overtime_validation_status, client:attendance_clients(name), area:areas(name), position:positions(name)'
    )
    .gte('operational_date', params.startDate)
    .lte('operational_date', params.endDate);

  if (error) return { success: false, error: error.message };

  const norm = (s: string | null | undefined) => String(s || '').trim().toLowerCase();
  const targetClient = norm(cleanClient);

  let updatedCount = 0;
  let skippedCount = 0;

  for (const r of (rows || []) as Array<{
    id: string;
    operational_date: string;
    approved_overtime_minutes: number;
    post_exit_overtime_minutes?: number | null;
    early_overtime_minutes?: number | null;
    overtime_validation_status?: string | null;
    client?: { name?: string } | Array<{ name?: string }> | null;
    area?: { name?: string } | Array<{ name?: string }> | null;
    position?: { name?: string } | Array<{ name?: string }> | null;
  }>) {
    const cObj = Array.isArray(r.client) ? r.client[0] : r.client;
    const aObj = Array.isArray(r.area) ? r.area[0] : r.area;
    const pObj = Array.isArray(r.position) ? r.position[0] : r.position;
    const rowClient = norm(cObj?.name);
    const rowArea = norm(aObj?.name);
    const rowPos = norm(pObj?.name);
    const matchesClient =
      (rowClient && (rowClient.includes(targetClient) || targetClient.includes(rowClient))) ||
      rowPos.includes(targetClient) ||
      rowArea.includes(targetClient);

    if (!matchesClient) continue;

    const detected = getDetectedOvertimeMinutes(r);
    if (detected <= 0 || r.overtime_validation_status === 'validated') continue;

    const lock = await isDateCoveredByClosedPeriod(supabase, r.operational_date);
    if (lock.closed) {
      skippedCount += 1;
      continue;
    }

    if (maxAllowedMinutes > 0 && detected > maxAllowedMinutes) {
      skippedCount += 1;
      continue;
    }

    const { error: updErr } = await supabase
      .from('attendance_records')
      .update({
        overtime_validation_status: 'validated',
        approved_overtime_minutes: detected,
        overtime_validated_by: params.actorUserId,
        overtime_validated_at: now,
        overtime_validation_notes: baseNote,
        updated_at: now,
      })
      .eq('id', r.id);

    if (!updErr) updatedCount += 1;
    else skippedCount += 1;
  }

  return { success: true, updatedCount, skippedCount };
}

export async function resolveHolidayBreakReviewService(
  supabase: SupabaseClient,
  params: {
    recordId: string;
    breakMinutes: number;
    notes: string;
    actorUserId: string;
  }
): Promise<{ success: boolean; error?: string }> {
  const cleanNotes = params.notes.trim();
  if (cleanNotes.length < 3) {
    return { success: false, error: 'Debe ingresar observación para resolver la colación de turno nocturno en feriado.' };
  }

  const { data: rec } = await supabase
    .from('attendance_records')
    .select('id, operational_date')
    .eq('id', params.recordId)
    .maybeSingle();

  if (!rec) return { success: false, error: 'Registro de asistencia no encontrado.' };

  const lock = await isDateCoveredByClosedPeriod(supabase, rec.operational_date);
  if (lock.closed) {
    return {
      success: false,
      error: `Período cerrado (${lock.periodLabel}). No se pueden modificar registros cerrados.`,
    };
  }

  const now = new Date().toISOString();
  const { error } = await supabase
    .from('attendance_records')
    .update({
      holiday_break_minutes_adjusted: Math.max(0, Math.round(params.breakMinutes)),
      holiday_break_resolved_by: params.actorUserId,
      holiday_break_resolved_at: now,
      holiday_break_resolution_notes: cleanNotes,
      updated_at: now,
    })
    .eq('id', params.recordId);

  if (error) return { success: false, error: error.message };
  return { success: true };
}

export async function setWorkerClosureReviewStatusService(
  supabase: SupabaseClient,
  params: {
    periodKey: string;
    periodStart: string;
    periodEnd: string;
    personnelId: string;
    status: 'reviewed' | 'pending';
    notes?: string;
    actorUserId: string;
  }
): Promise<{ success: boolean; error?: string }> {
  const { data: closedOverlap } = await supabase
    .from('attendance_monthly_closures')
    .select('id, operational_period')
    .eq('status', 'closed')
    .lte('period_start', params.periodEnd)
    .gte('period_end', params.periodStart)
    .limit(1);

  if (closedOverlap && closedOverlap.length > 0) {
    return {
      success: false,
      error: 'El período ya se encuentra cerrado y su estado de revisión es inmutable.',
    };
  }

  const now = new Date().toISOString();
  const { error } = await supabase
    .from('attendance_closure_worker_reviews')
    .upsert(
      {
        period_key: params.periodKey,
        personnel_id: params.personnelId,
        review_status: params.status,
        reviewed_by: params.status === 'reviewed' ? params.actorUserId : null,
        reviewed_at: params.status === 'reviewed' ? now : null,
        notes: params.notes || null,
        updated_at: now,
      },
      { onConflict: 'period_key,personnel_id' }
    );

  if (error) return { success: false, error: error.message };
  return { success: true };
}

export async function closeAttendancePeriodService(
  supabase: SupabaseClient,
  params: {
    mode?: ClosurePeriodMode;
    monthKey?: string;
    startDate?: string;
    endDate?: string;
    actorUserId: string;
  }
) {
  const dashboard = await getAttendanceClosureDashboard(supabase, params);
  if (dashboard.closure?.status === 'closed') {
    return { success: false as const, error: 'Este período ya se encuentra cerrado.' };
  }
  const todayChile = getCurrentChileDateStr();
  if (dashboard.period.periodEnd >= todayChile) {
    return {
      success: false as const,
      error: `No se puede cerrar un período cuyo término (${dashboard.period.periodEnd}) aún no concluye. Puede consultarlo y exportar antecedentes mientras permanezca abierto.`,
    };
  }
  if (dashboard.overlappingClosedConflicts.length > 0) {
    const conflict = dashboard.overlappingClosedConflicts[0];
    return {
      success: false as const,
      error: `No se puede cerrar: existe un cierre definitivo superpuesto (${conflict.period_start} al ${conflict.period_end}).`,
    };
  }

  const exportRows = buildPayrollExportRows(dashboard.period, dashboard.workers);
  const now = new Date().toISOString();

  const { data: saved, error } = await supabase
    .from('attendance_monthly_closures')
    .upsert(
      {
        operational_period: dashboard.period.periodKey,
        period_mode: dashboard.period.mode,
        period_label: dashboard.period.periodLabel,
        period_start: dashboard.period.periodStart,
        period_end: dashboard.period.periodEnd,
        weeks_count: null,
        status: 'closed',
        reviewed_workers_count: dashboard.progress.reviewedWorkersCount,
        total_workers_count: dashboard.progress.totalWorkersCount,
        checklist_snapshot: dashboard.checklist,
        payroll_snapshot: {
          period: dashboard.period,
          generated_at: now,
          workers: exportRows,
        },
        closed_by: params.actorUserId,
        closed_at: now,
        updated_at: now,
      },
      { onConflict: 'operational_period' }
    )
    .select('*')
    .single();

  if (error) {
    if (error.code === '23P01' || /overlapping/i.test(error.message)) {
      return {
        success: false as const,
        error: 'Conflicto de concurrencia: otro usuario cerró un período superpuesto simultáneamente.',
      };
    }
    return { success: false as const, error: error.message };
  }

  await supabase.from('attendance_closure_events').insert({
    closure_id: saved.id,
    action: 'closed',
    actor_user_id: params.actorUserId,
    snapshot: {
      checklist: dashboard.checklist,
      progress: dashboard.progress,
      period: dashboard.period,
    },
  });

  return { success: true as const, closure: saved };
}

export async function reopenAttendancePeriodService(
  supabase: SupabaseClient,
  params: {
    periodKey: string;
    reason: string;
    actorUserId: string;
  }
) {
  const cleanReason = params.reason.trim();
  if (cleanReason.length < 5) {
    return {
      success: false as const,
      error: 'Debe ingresar una justificación obligatoria (mínimo 5 caracteres) para reabrir el cierre.',
    };
  }

  const { data: existing } = await supabase
    .from('attendance_monthly_closures')
    .select('*')
    .eq('operational_period', params.periodKey)
    .maybeSingle();

  if (!existing || existing.status !== 'closed') {
    return { success: false as const, error: 'Solo se puede reabrir un período cerrado.' };
  }

  const now = new Date().toISOString();
  const { data: updated, error } = await supabase
    .from('attendance_monthly_closures')
    .update({
      status: 'reopened',
      reopened_by: params.actorUserId,
      reopened_at: now,
      reopen_reason: cleanReason,
      updated_at: now,
    })
    .eq('id', existing.id)
    .select('*')
    .single();

  if (error) return { success: false as const, error: error.message };

  await supabase.from('attendance_closure_events').insert({
    closure_id: existing.id,
    action: 'reopened',
    reason: cleanReason,
    actor_user_id: params.actorUserId,
    snapshot: existing.checklist_snapshot || {},
  });

  return { success: true as const, closure: updated };
}
