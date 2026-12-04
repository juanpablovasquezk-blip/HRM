import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Decisión aprobada por el propietario (Etapa E Complemento #6):
 * Prohibido bloquear trabajadores o desactivar cuentas GeoVictoria por inasistencias o alertas laborales.
 */
export const GEOVICTORIA_BLOCKING_FORBIDDEN = true as const;

export type LaborAlertCategory =
  | 'sick_notice_unbacked'
  | 'consecutive_absences_1'
  | 'consecutive_absences_2_preventive'
  | 'consecutive_absences_2_priority'
  | 'consecutive_absences_3_critical'
  | 'two_mondays_month'
  | 'three_days_month'
  | 'reincorporation_review'
  | 'pending_delivery_on_return'
  | 'dt_regularization_task'
  | 'worker_communication_task'
  | 'closed_period_regularization'
  | 'termination_legal_review';

export type LaborAlertSeverity = 'info' | 'warning' | 'priority' | 'critical';
export type LaborAlertStatus = 'open' | 'acknowledged' | 'resolved' | 'regularized_by_leave' | 'dismissed';

export interface LaborAlertInputRecord {
  id: string;
  personnel_id: string;
  area_id?: string | null;
  operational_date: string;
  status: string;
  incident_type?: string | null;
  actual_entry_at?: string | null;
  actual_exit_at?: string | null;
}

export interface LaborAlertInputLeave {
  personnel_id: string;
  start_date: string;
  end_date: string;
}

export interface LaborAlertInputLetter {
  id: string;
  personnel_id: string;
  status: string;
  trigger_type: string;
  event_dates?: unknown;
  management_signed_at?: string | null;
}

export interface EvaluatedLaborAlert {
  alert_key: string;
  personnel_id: string;
  area_id: string | null;
  alert_category: LaborAlertCategory;
  severity: LaborAlertSeverity;
  event_dates: string[];
  summary: string;
  legal_warning: string | null;
  last_attendance_at: string | null;
  reincorporation_at: string | null;
  linked_warning_letter_id: string | null;
  assigned_role: 'ADMIN' | 'HR' | 'SUPERVISOR';
}

export interface LaborAlertsKpis {
  sickNoticesUnbacked: number;
  consecutiveAbsences: number;
  possibleLaborCauses: number;
  criticalCases: number;
  reincorporationsPending: number;
  signedLettersPendingDelivery: number;
}

export function extractEventDatesList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && /^\d{4}-\d{2}-\d{2}/.test(item)) {
      out.push(item.slice(0, 10));
    } else if (item && typeof item === 'object' && 'date' in item) {
      const d = String((item as { date?: unknown }).date || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) out.push(d);
    }
  }
  return Array.from(new Set(out)).sort();
}

function isMondayYmd(ymd: string): boolean {
  const dt = new Date(`${ymd}T12:00:00Z`);
  return dt.getUTCDay() === 1;
}

function isConfirmedUnexcusedAbsence(rec: LaborAlertInputRecord, hasApprovedLeave: boolean): boolean {
  if (hasApprovedLeave) return false;
  if (rec.status !== 'absent') return false;
  // Never treat sick notices, medical receipts, or justified absences as unexcused absence
  if (
    rec.incident_type === 'called_sick' ||
    rec.incident_type === 'medical_attention_receipt' ||
    rec.incident_type === 'justified_absence'
  ) {
    return false;
  }
  // Never treat omissions as sufficient proof of absence
  return true;
}

/**
 * Pure Art. 160 N.º 3 CT evaluation + sick-notice tracking + reincorporation & tacit-pardon warning.
 * Never declares legal termination automatically and never blocks GeoVictoria.
 */
export function evaluateLaborAlertsPure(params: {
  records: LaborAlertInputRecord[];
  approvedLeaves: LaborAlertInputLeave[];
  letters: LaborAlertInputLetter[];
}): EvaluatedLaborAlert[] {
  const { records, approvedLeaves, letters } = params;
  const alerts: EvaluatedLaborAlert[] = [];

  const byPerson = new Map<string, LaborAlertInputRecord[]>();
  for (const r of records) {
    const arr = byPerson.get(r.personnel_id) || [];
    arr.push(r);
    byPerson.set(r.personnel_id, arr);
  }

  for (const [personnelId, list] of byPerson.entries()) {
    const sorted = [...list].sort((a, b) => a.operational_date.localeCompare(b.operational_date));
    const personLeaves = approvedLeaves.filter((l) => l.personnel_id === personnelId);
    const hasLeaveOn = (ymd: string) => personLeaves.some((l) => ymd >= l.start_date && ymd <= l.end_date);

    let lastAttendanceAt: string | null = null;
    for (const r of sorted) {
      if (r.actual_entry_at) lastAttendanceAt = r.actual_entry_at;
    }

    // 1. Track unbacked sick notices (no automatic warning letter or dismissal cause)
    const sickUnbackedDates: string[] = [];
    let latestAreaId: string | null = null;

    // 2. Track workdays with obligation to work (skip day_off & approved leaves) for consecutive absences
    let consecutiveWorkAbsences: string[] = [];
    const maxConsecutiveStreaks: string[][] = [];
    const unexcusedByMonth = new Map<string, string[]>();

    for (const r of sorted) {
      if (r.area_id) latestAreaId = r.area_id;
      const leaveActive = hasLeaveOn(r.operational_date) || r.status === 'leave';

      if (r.status === 'absent' && r.incident_type === 'called_sick' && !leaveActive) {
        sickUnbackedDates.push(r.operational_date);
      }

      if (r.status === 'day_off' || leaveActive) {
        // Rest days / approved leaves do not count as unexcused absence and preserve streak evaluation across workdays
        continue;
      }

      if (isConfirmedUnexcusedAbsence(r, leaveActive)) {
        consecutiveWorkAbsences.push(r.operational_date);
        const ym = r.operational_date.slice(0, 7);
        const monthArr = unexcusedByMonth.get(ym) || [];
        monthArr.push(r.operational_date);
        unexcusedByMonth.set(ym, monthArr);
      } else {
        if (consecutiveWorkAbsences.length > 0) {
          maxConsecutiveStreaks.push(consecutiveWorkAbsences);
          consecutiveWorkAbsences = [];
        }
      }
    }
    if (consecutiveWorkAbsences.length > 0) {
      maxConsecutiveStreaks.push(consecutiveWorkAbsences);
    }

    if (sickUnbackedDates.length > 0) {
      alerts.push({
        alert_key: `sick_unbacked:${personnelId}:${sickUnbackedDates[sickUnbackedDates.length - 1].slice(0, 7)}`,
        personnel_id: personnelId,
        area_id: latestAreaId,
        alert_category: 'sick_notice_unbacked',
        severity: sickUnbackedDates.length >= 2 ? 'warning' : 'info',
        event_dates: sickUnbackedDates,
        summary: `Enfermedad informada sin respaldo documental (${sickUnbackedDates.length} jornada(s): ${sickUnbackedDates.join(', ')}). Solicitar antecedente sin aplicar sanción automática.`,
        legal_warning: null,
        last_attendance_at: lastAttendanceAt,
        reincorporation_at: null,
        linked_warning_letter_id: null,
        assigned_role: 'SUPERVISOR',
      });
    }

    // Consecutive absence escalations
    for (const streak of maxConsecutiveStreaks) {
      if (streak.length === 1) {
        alerts.push({
          alert_key: `consec1:${personnelId}:${streak[0]}`,
          personnel_id: personnelId,
          area_id: latestAreaId,
          alert_category: 'consecutive_absences_1',
          severity: 'info',
          event_dates: streak,
          summary: `1ª inasistencia sin respaldo (${streak[0]}). Requiere seguimiento de antecedentes.`,
          legal_warning: null,
          last_attendance_at: lastAttendanceAt,
          reincorporation_at: null,
          linked_warning_letter_id: null,
          assigned_role: 'SUPERVISOR',
        });
      } else if (streak.length === 2) {
        alerts.push({
          alert_key: `consec2:${personnelId}:${streak[0]}_${streak[1]}`,
          personnel_id: personnelId,
          area_id: latestAreaId,
          alert_category: 'consecutive_absences_2_priority',
          severity: 'priority',
          event_dates: streak,
          summary: `2 días laborales seguidos de inasistencia sin causa acreditada (${streak.join(', ')}). Requiere evaluación conforme Art. 160 N.º 3 CT (no declara causal automáticamente).`,
          legal_warning: 'Evaluar eventual licencia médica o justificación antes de cualquier medida disciplinaria.',
          last_attendance_at: lastAttendanceAt,
          reincorporation_at: null,
          linked_warning_letter_id: null,
          assigned_role: 'ADMIN',
        });
      } else if (streak.length >= 3) {
        alerts.push({
          alert_key: `consec3:${personnelId}:${streak[0]}_${streak[streak.length - 1]}`,
          personnel_id: personnelId,
          area_id: latestAreaId,
          alert_category: 'consecutive_absences_3_critical',
          severity: 'critical',
          event_dates: streak,
          summary: `${streak.length} jornadas laborales seguidas sin asistencia acreditada (${streak.join(', ')}). Escalamiento crítico a revisión y decisión formal de Gerencia.`,
          legal_warning: 'Verificar existencia de licencia médica tardía. No se bloquea GeoVictoria ni se ejecuta desvinculación automática.',
          last_attendance_at: lastAttendanceAt,
          reincorporation_at: null,
          linked_warning_letter_id: null,
          assigned_role: 'ADMIN',
        });
      }
    }

    // Monthly rules: 2 Mondays in same month / 3 days in same month
    for (const [ym, dates] of unexcusedByMonth.entries()) {
      const mondays = dates.filter(isMondayYmd);
      if (mondays.length >= 2) {
        alerts.push({
          alert_key: `two_mondays:${personnelId}:${ym}`,
          personnel_id: personnelId,
          area_id: latestAreaId,
          alert_category: 'two_mondays_month',
          severity: 'priority',
          event_dates: mondays,
          summary: `${mondays.length} días lunes con inasistencia sin justificación en ${ym} (${mondays.join(', ')}). Requiere evaluación Art. 160 N.º 3 CT.`,
          legal_warning: 'Evaluación humana requerida; no configura automáticamente causal de término.',
          last_attendance_at: lastAttendanceAt,
          reincorporation_at: null,
          linked_warning_letter_id: null,
          assigned_role: 'ADMIN',
        });
      }
      if (dates.length >= 3) {
        alerts.push({
          alert_key: `three_days:${personnelId}:${ym}`,
          personnel_id: personnelId,
          area_id: latestAreaId,
          alert_category: 'three_days_month',
          severity: 'priority',
          event_dates: dates,
          summary: `${dates.length} días de inasistencia sin justificación dentro del mes ${ym} (${dates.join(', ')}). Requiere evaluación Art. 160 N.º 3 CT.`,
          legal_warning: 'Evaluación humana requerida; revisar riesgo de doble sanción si ya existen amonestaciones por los mismos hechos.',
          last_attendance_at: lastAttendanceAt,
          reincorporation_at: null,
          linked_warning_letter_id: null,
          assigned_role: 'ADMIN',
        });
      }
    }

    // Reincorporation detection after unexcused absences when labor alerts or pending signed letters exist
    const allAbsenceDates = Array.from(unexcusedByMonth.values()).flat().sort();
    const lastAbsenceDate = allAbsenceDates.length > 0 ? allAbsenceDates[allAbsenceDates.length - 1] : null;
    const reincorporationRecord = lastAbsenceDate
      ? sorted.find((r) => r.operational_date > lastAbsenceDate && Boolean(r.actual_entry_at))
      : null;

    const personLetters = letters.filter((l) => l.personnel_id === personnelId);
    const hasPriorityAlert = alerts.some(
      (a) =>
        a.personnel_id === personnelId &&
        ['consecutive_absences_2_priority', 'consecutive_absences_3_critical', 'two_mondays_month', 'three_days_month'].includes(a.alert_category)
    );

    if (reincorporationRecord && hasPriorityAlert) {
      alerts.push({
        alert_key: `reinc:${personnelId}:${reincorporationRecord.operational_date}`,
        personnel_id: personnelId,
        area_id: latestAreaId,
        alert_category: 'reincorporation_review',
        severity: 'critical',
        event_dates: allAbsenceDates,
        summary: `Reincorporación detectada el ${reincorporationRecord.operational_date} con alerta laboral vigente. Solicita decisión humana de Gerencia de Operaciones y RRHH.`,
        legal_warning: 'ADVERTENCIA: Riesgo de perdón tácito de la causal y doble sanción. No entregar cartas ni aplicar sanciones adicionales sin resolución previa de Gerencia.',
        last_attendance_at: lastAttendanceAt,
        reincorporation_at: reincorporationRecord.actual_entry_at || null,
        linked_warning_letter_id: personLetters[0]?.id || null,
        assigned_role: 'ADMIN',
      });
    }

    // Signed letters ready for delivery ONLY (never annulled or suspended)
    const deliverableLetters = personLetters.filter((l) =>
      ['management_signed', 'printed_pending_signature'].includes(l.status)
    );
    for (const dl of deliverableLetters) {
      const returnRec = sorted.find((r) => Boolean(r.actual_entry_at));
      if (returnRec) {
        alerts.push({
          alert_key: `pending_delivery:${dl.id}:${returnRec.operational_date}`,
          personnel_id: personnelId,
          area_id: latestAreaId,
          alert_category: 'pending_delivery_on_return',
          severity: 'warning',
          event_dates: extractEventDatesList(dl.event_dates),
          summary: `Carta firmada por Gerencia pendiente de entrega en reincorporación (${returnRec.operational_date}). Verificar vigencia de causal antes de entregar.`,
          legal_warning: null,
          last_attendance_at: returnRec.actual_entry_at || null,
          reincorporation_at: returnRec.actual_entry_at || null,
          linked_warning_letter_id: dl.id,
          assigned_role: 'SUPERVISOR',
        });
      }
    }
  }

  return alerts;
}

export function computeLaborAlertsKpis(
  alerts: Array<{ alert_category: string; severity: string; status: string }>
): LaborAlertsKpis {
  const open = alerts.filter((a) => a.status === 'open' || a.status === 'acknowledged');
  return {
    sickNoticesUnbacked: open.filter((a) => a.alert_category === 'sick_notice_unbacked').length,
    consecutiveAbsences: open.filter((a) =>
      ['consecutive_absences_1', 'consecutive_absences_2_preventive', 'consecutive_absences_2_priority', 'consecutive_absences_3_critical'].includes(a.alert_category)
    ).length,
    possibleLaborCauses: open.filter((a) =>
      ['consecutive_absences_2_priority', 'consecutive_absences_3_critical', 'two_mondays_month', 'three_days_month'].includes(a.alert_category)
    ).length,
    criticalCases: open.filter((a) => a.severity === 'critical').length,
    reincorporationsPending: open.filter((a) => a.alert_category === 'reincorporation_review').length,
    signedLettersPendingDelivery: open.filter((a) => a.alert_category === 'pending_delivery_on_return').length,
  };
}

export async function syncLaborAlertsFromAttendanceService(
  supabase: SupabaseClient,
  params: { startDate: string; endDate: string }
) {
  const [{ data: records }, { data: approvedLeaves }, { data: letters }] = await Promise.all([
    supabase
      .from('attendance_records')
      .select('id, personnel_id, area_id, operational_date, status, incident_type, actual_entry_at, actual_exit_at')
      .gte('operational_date', params.startDate)
      .lte('operational_date', params.endDate),
    supabase
      .from('leaves')
      .select('personnel_id, start_date, end_date')
      .eq('status', 'approved')
      .lte('start_date', params.endDate)
      .gte('end_date', params.startDate),
    supabase
      .from('disciplinary_warning_letters')
      .select('id, personnel_id, status, trigger_type, event_dates, management_signed_at')
      .not('status', 'in', '("annulled","suspended_partial","suspended_termination_pending")'),
  ]);

  const evaluated = evaluateLaborAlertsPure({
    records: (records || []) as LaborAlertInputRecord[],
    approvedLeaves: (approvedLeaves || []) as LaborAlertInputLeave[],
    letters: (letters || []) as LaborAlertInputLetter[],
  });

  if (evaluated.length === 0) return { synced: 0 };

  const { data: existingAlerts } = await supabase
    .from('disciplinary_labor_alerts')
    .select('alert_key, status')
    .in(
      'alert_key',
      evaluated.map((e) => e.alert_key)
    );

  const terminalKeys = new Set(
    ((existingAlerts || []) as Array<{ alert_key: string; status: string }>)
      .filter((a) => ['resolved', 'regularized_by_leave', 'dismissed'].includes(a.status))
      .map((a) => a.alert_key)
  );

  const toUpsert = evaluated
    .filter((e) => !terminalKeys.has(e.alert_key))
    .map((e) => ({
      ...e,
      status: 'open',
      updated_at: new Date().toISOString(),
    }));

  if (toUpsert.length > 0) {
    await supabase
      .from('disciplinary_labor_alerts')
      .upsert(toUpsert, { onConflict: 'alert_key' });
  }

  return { synced: toUpsert.length };
}

/**
 * Idempotent regularization executed when a medical leave is registered or approved retrospectively.
 */
export async function regularizeOnMedicalLeaveApprovedService(
  supabase: SupabaseClient,
  params: {
    leaveId: string;
    personnelId: string;
    startDate: string;
    endDate: string;
    actorUserId: string;
  }
) {
  const nowIso = new Date().toISOString();
  const reason = `Regularización automática por licencia médica aprobada (${params.startDate} al ${params.endDate}).`;

  // 1. Check if range overlaps any closed Attendance Closure (never silently mutate closed period)
  const { data: closedOverlaps } = await supabase
    .from('attendance_monthly_closures')
    .select('id, operational_period, period_start, period_end')
    .eq('status', 'closed')
    .lte('period_start', params.endDate)
    .gte('period_end', params.startDate);

  const closedPeriods = (closedOverlaps || []) as Array<{
    id: string;
    operational_period: string;
    period_start: string;
    period_end: string;
  }>;

  // 2. Reclassify open attendance_records covered by the leave
  const { data: attRecs } = await supabase
    .from('attendance_records')
    .select('id, operational_date, status, incident_type')
    .eq('personnel_id', params.personnelId)
    .gte('operational_date', params.startDate)
    .lte('operational_date', params.endDate);

  let recordsReclassified = 0;
  let closedPeriodIncidentsCreated = 0;

  for (const r of (attRecs || []) as Array<{ id: string; operational_date: string; status: string; incident_type: string | null }>) {
    const inClosed = closedPeriods.find(
      (c) => r.operational_date >= c.period_start && r.operational_date <= c.period_end
    );
    if (inClosed) {
      await supabase.from('disciplinary_labor_alerts').upsert(
        {
          alert_key: `closed_reg:${params.leaveId}:${r.operational_date}`,
          personnel_id: params.personnelId,
          alert_category: 'closed_period_regularization',
          severity: 'priority',
          status: 'open',
          event_dates: [r.operational_date],
          summary: `Licencia médica cubre el ${r.operational_date}, perteneciente a período cerrado (${inClosed.operational_period}). Requiere reapertura/regularización controlada sin alterar silenciosamente el cierre.`,
          assigned_role: 'ADMIN',
          updated_at: nowIso,
        },
        { onConflict: 'alert_key' }
      );
      closedPeriodIncidentsCreated++;
      continue;
    }

    if (r.status !== 'leave') {
      await supabase
        .from('attendance_records')
        .update({
          status: 'leave',
          tardiness_minutes: 0,
          sick_proof_type: 'medical_leave',
          reclassified_from: r.incident_type || r.status,
          reclassified_reason: reason,
          reclassified_at: nowIso,
          reclassified_by: params.actorUserId,
          incident_status: 'admin_resolved',
          updated_at: nowIso,
        })
        .eq('id', r.id);
      recordsReclassified++;
    }
  }

  // 3. Exempt covered omissions so they are never regenerated
  await supabase
    .from('disciplinary_omissions_ledger')
    .update({ status: 'annulled_exempt', updated_at: nowIso })
    .eq('personnel_id', params.personnelId)
    .gte('operational_date', params.startDate)
    .lte('operational_date', params.endDate)
    .in('status', ['pending_confirmation', 'confirmed', 'consumed_in_letter']);

  // 4. Review linked warning letters (preserve original docs/signatures/dates)
  const { data: letters } = await supabase
    .from('disciplinary_warning_letters')
    .select('id, status, event_dates')
    .eq('personnel_id', params.personnelId)
    .neq('status', 'annulled');

  const { data: activeDismissals } = await supabase
    .from('dismissal_records')
    .select('id, status')
    .eq('personnel_id', params.personnelId)
    .limit(1);

  const hasTerminationInProgress = Boolean(activeDismissals && activeDismissals.length > 0);
  let lettersAnnulled = 0;
  let lettersSuspended = 0;

  for (const l of (letters || []) as Array<{ id: string; status: string; event_dates: unknown }>) {
    const dates = extractEventDatesList(l.event_dates);
    if (dates.length === 0) continue;

    const covered = dates.filter((d) => d >= params.startDate && d <= params.endDate);
    if (covered.length === 0) continue;

    const allInvalidated = covered.length === dates.length;
    const nextStatus = allInvalidated ? 'annulled' : 'suspended_partial';

    await supabase
      .from('disciplinary_warning_letters')
      .update({
        status: nextStatus,
        ...(allInvalidated
          ? { annulled_by: params.actorUserId, annulled_at: nowIso, annulled_reason: reason }
          : {}),
        regularization_reason: reason,
        regularization_origin: `medical_leave:${params.leaveId}`,
        regularized_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', l.id);

    if (allInvalidated) lettersAnnulled++;
    else lettersSuspended++;

    if (['delivered', 'signed_uploaded', 'worker_refused_signature'].includes(l.status)) {
      await supabase.from('disciplinary_labor_alerts').upsert(
        {
          alert_key: `worker_comm:${l.id}:${params.leaveId}`,
          personnel_id: params.personnelId,
          alert_category: 'worker_communication_task',
          severity: 'warning',
          status: 'open',
          event_dates: covered,
          summary: `Carta ya entregada fue dejada sin efecto/suspendida por licencia médica posterior. Comunicar formalmente al trabajador.`,
          linked_warning_letter_id: l.id,
          assigned_role: 'HR',
          updated_at: nowIso,
        },
        { onConflict: 'alert_key' }
      );
    }

    if (l.status === 'dt_submitted') {
      await supabase.from('disciplinary_labor_alerts').upsert(
        {
          alert_key: `dt_reg:${l.id}:${params.leaveId}`,
          personnel_id: params.personnelId,
          alert_category: 'dt_regularization_task',
          severity: 'priority',
          status: 'open',
          event_dates: covered,
          summary: `Carta ya informada a la Inspección del Trabajo (DT) quedó invalidada/suspendida por licencia médica. Ejecutar regularización ante DT.`,
          linked_warning_letter_id: l.id,
          assigned_role: 'HR',
          updated_at: nowIso,
        },
        { onConflict: 'alert_key' }
      );
    }

    if (hasTerminationInProgress) {
      await supabase.from('disciplinary_labor_alerts').upsert(
        {
          alert_key: `term_legal:${l.id}:${params.leaveId}`,
          personnel_id: params.personnelId,
          alert_category: 'termination_legal_review',
          severity: 'critical',
          status: 'open',
          event_dates: covered,
          summary: `Existe desvinculación en trámite afectada por licencia médica posterior. Derivar a revisión de Gerencia, RRHH y asesoría jurídica.`,
          linked_warning_letter_id: l.id,
          assigned_role: 'ADMIN',
          updated_at: nowIso,
        },
        { onConflict: 'alert_key' }
      );
    }
  }

  // 5. Regularize open labor alerts covered by the leave
  const { data: openAlerts } = await supabase
    .from('disciplinary_labor_alerts')
    .select('id, event_dates, alert_category')
    .eq('personnel_id', params.personnelId)
    .in('status', ['open', 'acknowledged']);

  for (const a of (openAlerts || []) as Array<{ id: string; event_dates: unknown; alert_category: string }>) {
    if (['dt_regularization_task', 'worker_communication_task', 'closed_period_regularization', 'termination_legal_review'].includes(a.alert_category)) {
      continue;
    }
    const aDates = extractEventDatesList(a.event_dates);
    if (aDates.length > 0 && aDates.every((d) => d >= params.startDate && d <= params.endDate)) {
      await supabase
        .from('disciplinary_labor_alerts')
        .update({
          status: 'regularized_by_leave',
          resolved_by: params.actorUserId,
          resolved_at: nowIso,
          resolution_notes: reason,
          updated_at: nowIso,
        })
        .eq('id', a.id);
    }
  }

  // 5b. Cancelar solicitudes GeoVictoria pendientes incompatibles con la licencia y alertar si ya fueron confirmadas
  const { data: gvItems } = await supabase
    .from('geovictoria_sync_items')
    .select('id, operation_type, status, target_date, payload')
    .eq('personnel_id', params.personnelId)
    .gte('target_date', params.startDate)
    .lte('target_date', params.endDate)
    .neq('operation_type', 'timeoff_upsert');

  for (const item of (gvItems || []) as Array<{
    id: string;
    operation_type: string;
    status: string;
    target_date: string;
    payload?: Record<string, unknown> | null;
  }>) {
    if (['pending', 'queued', 'failed'].includes(item.status)) {
      await supabase
        .from('geovictoria_sync_items')
        .update({
          status: 'skipped_unchanged',
          error_message: reason,
          updated_at: nowIso,
        })
        .eq('id', item.id);
    } else if (
      item.status === 'confirmed' &&
      (item.operation_type !== 'planning_upsert' || String(item.payload?.external_shift_id ?? '') === '-1')
    ) {
      await supabase
        .from('disciplinary_labor_alerts')
        .upsert(
          {
            alert_key: `gv_leave_reconcile|${params.personnelId}|${item.target_date}|${item.id}`,
            personnel_id: params.personnelId,
            alert_category: 'closed_period_regularization',
            severity: 'warning',
            status: 'open',
            event_dates: [item.target_date],
            summary: `Conciliar en GeoVictoria regularización ya confirmada (${item.operation_type}) incompatible con licencia médica aprobada (${params.startDate} al ${params.endDate}).`,
            assigned_role: 'ADMIN',
            updated_at: nowIso,
          },
          { onConflict: 'alert_key' }
        );
    }
  }

  return {
    recordsReclassified,
    closedPeriodIncidentsCreated,
    lettersAnnulled,
    lettersSuspended,
  };
}
