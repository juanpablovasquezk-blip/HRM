import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, format, parseISO } from 'date-fns';
import { reconcileAttendanceRange } from '@/lib/geovictoria/sync-engine';
import { calculateHolidayWorkedBreakdown, type HolidayCalendarEntry } from './holidays';
import { isFreeDayRequest } from '@/lib/leaves/leave-overlap';
import { getDetectedOvertimeMinutes, isLateJustifiedRecord, type IncidentClassification } from './control-view';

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

export interface DailyOperationalReportData {
  targetDate: string;
  formattedDate: string;
  generatedAtChile: string;
  executiveSummary: {
    requiredHeadcount: number;
    scheduledOrdinary: number;
    coveredEffective: number;
    presentIncludingLate: number;
    nightShiftsCompleted: number;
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
    extensionsCount: number;
    extensionsMinutes: number;
    earlyExitsUnauthorized: number;
    pendingActionsCount: number;
  };
  staffingCompliance: Array<{
    areaName: string;
    required: number;
    scheduled: number;
    coveredEffective: number;
    gap: number;
  }>;
  tardinessDetails: Array<{
    workerName: string;
    areaName: string;
    scheduledTime: string;
    actualEntryTime: string;
    minutes: number;
    transportModality: string;
    validationStatus: string;
  }>;
  overtimeDetails: Array<{
    workerName: string;
    clientService: string;
    ordinaryMinutes: number;
    holidayMinutes: number;
  }>;
  holidayDetails: Array<{
    workerName: string;
    holidayMinutes: number;
    holidayNames: string[];
    breakReviewRequired: boolean;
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
    areaName: string;
    shiftName: string;
    typeLabel: string;
  }>;
  extraShifts: Array<{
    workerName: string;
    areaName: string;
    clientService: string;
    schedule: string;
    executed: boolean;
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
  }>;
  pendingActions: Array<{
    category: string;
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
    { data: assignments },
    { data: attRows },
    { data: approvedLeaves },
    { data: transportReqs },
    { data: holidays },
    { data: extRows },
    { data: pendingAlerts },
  ] = await Promise.all([
    supabase
      .from('shift_requirements')
      .select('id, count_needed, area:areas(name)')
      .eq('date', targetDate),
    supabase
      .from('shift_assignments')
      .select(`
        id, personnel_id, status, is_published, is_extra, operational_leave_paid,
        personnel:personnel(id, first_name, last_name_father, requires_transport),
        shift:shifts(name, start_time, end_time),
        area:areas(name)
      `)
      .eq('date', targetDate)
      .eq('is_published', true)
      .neq('status', 'cancelled'),
    supabase
      .from('attendance_records')
      .select(`
        *,
        personnel:personnel(id, first_name, last_name_father, requires_transport),
        shift:shifts(name, start_time, end_time),
        area:areas(name),
        client:attendance_clients(name),
        service:attendance_services(name)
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
      .select('assignment_id, personnel_id, transport_type, status')
      .eq('date', targetDate)
      .eq('type', 'INGRESO')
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
  ]);

  const leavePersonnelMap = new Map<string, string>();
  for (const l of (approvedLeaves || []) as Array<{ personnel_id: string; type?: string | null; reason?: string | null }>) {
    if (!isFreeDayRequest(l)) {
      const label =
        l.type === 'sick'
          ? 'Licencia médica aprobada'
          : l.type === 'vacation'
          ? 'Vacaciones aprobadas'
          : 'Permiso aprobado';
      leavePersonnelMap.set(l.personnel_id, label);
    }
  }

  const trByAsg = new Map<string, { transport_type?: string | null }>();
  const trByPerson = new Map<string, { transport_type?: string | null }>();
  for (const tr of (transportReqs || []) as Array<{ assignment_id?: string | null; personnel_id?: string | null; transport_type?: string | null }>) {
    if (tr.assignment_id) trByAsg.set(tr.assignment_id, tr);
    if (tr.personnel_id) trByPerson.set(tr.personnel_id, tr);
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
    client?: { name?: string } | null;
    service?: { name?: string } | null;
  }
  const attList = (attRows || []) as unknown as AttRec[];
  const attByAsg = new Map<string, AttRec>(attList.map((r) => [r.shift_assignment_id, r]));

  // 1. Cumplimiento por área
  const areaStats = new Map<string, { areaName: string; required: number; scheduled: number; coveredEffective: number }>();
  const ensureArea = (name: string) => {
    const key = name || 'Sin Área';
    if (!areaStats.has(key)) areaStats.set(key, { areaName: key, required: 0, scheduled: 0, coveredEffective: 0 });
    return areaStats.get(key)!;
  };

  for (const rq of (reqs || []) as Array<{ count_needed?: number | null; area?: { name?: string } | Array<{ name?: string }> | null }>) {
    const aObj = Array.isArray(rq.area) ? rq.area[0] : rq.area;
    ensureArea(aObj?.name || 'Sin Área').required += Number(rq.count_needed || 0);
  }

  const extraShifts: DailyOperationalReportData['extraShifts'] = [];
  let scheduledOrdinary = 0;

  type AsgRow = {
    id: string;
    is_extra?: boolean;
    area?: { name?: string } | Array<{ name?: string }> | null;
    personnel?: { first_name?: string; last_name_father?: string } | Array<{ first_name?: string; last_name_father?: string }> | null;
    shift?: { start_time?: string; end_time?: string } | Array<{ start_time?: string; end_time?: string }> | null;
  };
  for (const asg of (assignments || []) as AsgRow[]) {
    const areaObj = Array.isArray(asg.area) ? asg.area[0] : asg.area;
    const personObj = Array.isArray(asg.personnel) ? asg.personnel[0] : asg.personnel;
    const shiftObj = Array.isArray(asg.shift) ? asg.shift[0] : asg.shift;
    const areaName = areaObj?.name || 'Sin Área';
    const workerName = personObj ? `${personObj.first_name} ${personObj.last_name_father}`.trim() : 'Colaborador';
    const rec = attByAsg.get(asg.id);
    const isCovered = Boolean(
      rec &&
        (['present', 'late', 'early_exit'].includes(rec.status) || Boolean(rec.actual_entry_at)) &&
        !['absent', 'leave', 'day_off'].includes(rec.status)
    );

    if (asg.is_extra) {
      extraShifts.push({
        workerName,
        areaName,
        clientService: rec?.client?.name ? `${rec.client.name}${rec.service?.name ? ` / ${rec.service.name}` : ''}` : 'Operación',
        schedule: shiftObj?.start_time ? `${String(shiftObj.start_time).slice(0, 5)}–${String(shiftObj.end_time).slice(0, 5)}` : '—',
        executed: isCovered,
      });
    } else {
      scheduledOrdinary++;
      const bucket = ensureArea(areaName);
      bucket.scheduled += 1;
      if (isCovered) bucket.coveredEffective += 1;
    }
  }

  const tardinessDetails: DailyOperationalReportData['tardinessDetails'] = [];
  const overtimeDetails: DailyOperationalReportData['overtimeDetails'] = [];
  const holidayDetails: DailyOperationalReportData['holidayDetails'] = [];
  const justifiedAbsences: DailyOperationalReportData['justifiedAbsences'] = [];
  const unexcusedAbsences: DailyOperationalReportData['unexcusedAbsences'] = [];
  const omissions: DailyOperationalReportData['omissions'] = [];
  const earlyExits: DailyOperationalReportData['earlyExits'] = [];
  const pendingActions: DailyOperationalReportData['pendingActions'] = [];

  const seenJustifiedPerson = new Set<string>();
  let presentIncludingLate = 0;
  let nightShiftsCompleted = 0;
  let totalTardinessMin = 0;
  let totalOrdinaryOvertimeMin = 0;
  let totalHolidayMin = 0;
  let missingEntries = 0;
  let missingExits = 0;
  let earlyExitsUnauthorized = 0;

  for (const r of attList) {
    const workerName = r.personnel ? `${r.personnel.first_name} ${r.personnel.last_name_father}`.trim() : 'Colaborador';
    const areaName = r.area?.name || 'Sin Área';
    const shiftName = r.shift?.name || '—';
    const clientService = [r.client?.name, r.service?.name].filter(Boolean).join(' / ') || 'Sin asociar';
    const approvedLeaveLabel = leavePersonnelMap.get(r.personnel_id);

    const isPresent =
      !['day_off', 'leave', 'absent', 'scheduled', 'missing_both', 'missing_entry'].includes(r.status) &&
      (['present', 'late', 'early_exit'].includes(r.status) || Boolean(r.actual_entry_at));
    if (isPresent && !r.is_extra) {
      presentIncludingLate++;
      if (r.crosses_midnight) nightShiftsCompleted++;
    }

    // Ausencias justificadas vs injustificadas (nunca informar licencia aprobada como inasistencia injustificada)
    if (approvedLeaveLabel || r.status === 'leave' || r.incident_type === 'justified_absence' || r.incident_type === 'called_sick') {
      if (!seenJustifiedPerson.has(r.personnel_id)) {
        seenJustifiedPerson.add(r.personnel_id);
        justifiedAbsences.push({
          workerName,
          areaName,
          categoryLabel: approvedLeaveLabel || (r.incident_type === 'called_sick' ? 'Aviso enfermedad' : 'Ausencia justificada'),
        });
      }
    } else if (r.status === 'absent') {
      unexcusedAbsences.push({
        workerName,
        areaName,
        shiftName,
        notes: r.incident_notes || 'Sin justificación registrada',
      });
    } else {
      if (r.status === 'missing_entry' || r.status === 'missing_both') {
        missingEntries++;
        omissions.push({ workerName, areaName, shiftName, typeLabel: r.status === 'missing_both' ? 'Sin entrada ni salida' : 'Falta entrada' });
      }
      if (r.status === 'missing_exit' || r.status === 'missing_both') {
        missingExits++;
        if (r.status === 'missing_exit') {
          omissions.push({ workerName, areaName, shiftName, typeLabel: 'Falta salida' });
        }
      }
    }

    // Atrasos
    const lateMin = Math.max(Number(r.tardiness_minutes || 0), Number(r.raw_tardiness_minutes || 0));
    const isLateJust = isLateJustifiedRecord(r);
    if (r.tardiness_minutes >= 1 || isLateJust) {
      const tr = trByAsg.get(r.shift_assignment_id) || trByPerson.get(r.personnel_id);
      const transportModality = tr
        ? `Coordinado Minerquim (${tr.transport_type || 'Transporte'})`
        : r.personnel?.requires_transport === false
        ? 'Transporte propio / Sin req.'
        : 'Por confirmar';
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
        areaName,
        scheduledTime: r.shift?.start_time ? String(r.shift.start_time).slice(0, 5) : '—',
        actualEntryTime: fmtChileTime(r.actual_entry_at),
        minutes: lateMin,
        transportModality,
        validationStatus,
      });
      if (!isLateJust) totalTardinessMin += Number(r.tardiness_minutes || 0);
    }

    // Feriados + HE ordinarias sin doble contabilización
    const holCalc = calculateHolidayWorkedBreakdown({
      actualEntryAt: r.actual_entry_at,
      actualExitAt: r.actual_exit_at,
      scheduledEndAt: r.scheduled_end_at,
      breakMinutes: r.break_minutes,
      status: r.status,
      holidays: activeHolidays,
      ordinaryDetectedOvertimeMinutes: getDetectedOvertimeMinutes(r),
    });

    if (holCalc.ordinaryOvertimeMinutes > 0) {
      totalOrdinaryOvertimeMin += holCalc.ordinaryOvertimeMinutes;
      overtimeDetails.push({
        workerName,
        clientService,
        ordinaryMinutes: holCalc.ordinaryOvertimeMinutes,
        holidayMinutes: holCalc.holidayWorkedMinutes,
      });
    }
    if (holCalc.holidayWorkedMinutes > 0) {
      totalHolidayMin += holCalc.holidayWorkedMinutes;
      holidayDetails.push({
        workerName,
        holidayMinutes: holCalc.holidayWorkedMinutes,
        holidayNames: holCalc.holidayNames,
        breakReviewRequired: holCalc.holidayBreakReviewRequired,
      });
    }

    if (Number(r.early_exit_minutes || 0) > 0) {
      if (!r.early_exit_authorized) earlyExitsUnauthorized++;
      earlyExits.push({
        workerName,
        clientService,
        minutes: Number(r.early_exit_minutes || 0),
        authorized: Boolean(r.early_exit_authorized),
      });
    }

    if (
      (['missing_entry', 'missing_exit', 'missing_both', 'absent', 'early_exit'].includes(r.status) ||
        (r.tardiness_minutes >= 1 && !isLateJust)) &&
      !['admin_resolved', 'dismissed'].includes(r.incident_status) &&
      !approvedLeaveLabel
    ) {
      pendingActions.push({
        category: r.status === 'late' ? 'Validar atraso' : 'Regularizar incidencia',
        detail: `${workerName} (${areaName} · ${shiftName})`,
        responsible: 'Supervisor de Turno / RRHH',
      });
    }
  }

  for (const al of (pendingAlerts || []) as Array<{ alert_type: string; status: string }>) {
    if (al.status === 'pending_no_supervisor') {
      pendingActions.push({
        category: 'Alerta sin supervisor asignado',
        detail: `Alerta ${al.alert_type}`,
        responsible: 'ADMIN / RRHH',
      });
    }
  }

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
  const extensionsMinutes = extensions.reduce((a, e) => a + e.minutes, 0);

  const staffingCompliance = Array.from(areaStats.values()).map((s) => ({
    ...s,
    gap: s.coveredEffective - s.required,
  }));
  const requiredHeadcount = staffingCompliance.reduce((a, s) => a + s.required, 0);
  const coveredEffective = staffingCompliance.reduce((a, s) => a + s.coveredEffective, 0);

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
  if (requiredHeadcount > 0) {
    const pct = Math.round((coveredEffective / requiredHeadcount) * 100);
    conclusions.push(`Cobertura efectiva de dotación: ${coveredEffective}/${requiredHeadcount} (${pct}%).`);
  }
  if (unexcusedAbsences.length > 0) {
    conclusions.push(`Se registran ${unexcusedAbsences.length} inasistencia(s) injustificada(s) confirmada(s) y ${justifiedAbsences.length} ausencia(s) justificada(s).`);
  } else {
    conclusions.push(`Sin inasistencias injustificadas confirmadas (${justifiedAbsences.length} ausencia(s) justificada(s) vigente(s)).`);
  }
  if (pendingActions.length > 0) {
    conclusions.push(`Existen ${pendingActions.length} acción(es) pendiente(s) de revisión antes del Cierre de Asistencia.`);
  }

  return {
    targetDate,
    formattedDate,
    generatedAtChile,
    executiveSummary: {
      requiredHeadcount,
      scheduledOrdinary,
      coveredEffective,
      presentIncludingLate,
      nightShiftsCompleted,
      tardinessCount: tardinessDetails.length,
      tardinessMinutes: totalTardinessMin,
      ordinaryOvertimeMinutes: totalOrdinaryOvertimeMin,
      holidayWorkedMinutes: totalHolidayMin,
      justifiedAbsences: justifiedAbsences.length,
      unexcusedAbsences: unexcusedAbsences.length,
      missingEntries,
      missingExits,
      extraScheduled: extraShifts.length,
      extraExecuted: extraShifts.filter((e) => e.executed).length,
      extensionsCount: extensions.length,
      extensionsMinutes,
      earlyExitsUnauthorized,
      pendingActionsCount: pendingActions.length,
    },
    staffingCompliance,
    tardinessDetails,
    overtimeDetails,
    holidayDetails,
    justifiedAbsences,
    unexcusedAbsences,
    omissions,
    extraShifts,
    extensions,
    earlyExits,
    pendingActions,
    conclusions,
  };
}

export function renderDailyOperationalReportHtml(data: DailyOperationalReportData): string {
  const s = data.executiveSummary;
  const row = (cells: string[]) =>
    `<tr>${cells.map((c) => `<td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${c}</td>`).join('')}</tr>`;
  const th = (cols: string[]) =>
    `<tr>${cols.map((c) => `<th align="left" style="padding:6px 8px;background:#f1f5f9;border-bottom:1px solid #cbd5e1;font-size:11px;color:#0f172a;text-transform:uppercase;">${c}</th>`).join('')}</tr>`;

  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:16px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
  <div style="max-width:780px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
    <div style="background:#0f172a;color:#ffffff;padding:18px 24px;">
      <div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#fb923c;font-weight:700;">Grupo Minerquim · Operaciones y Asistencia</div>
      <h1 style="margin:4px 0 0 0;font-size:18px;">Informe Diario de Gestión Operacional y Asistencia</h1>
      <div style="font-size:12px;color:#cbd5e1;margin-top:4px;">Fecha informada: <strong>${escapeHtml(data.formattedDate)}</strong> (${escapeHtml(data.targetDate)}) · Generado: ${escapeHtml(data.generatedAtChile)} CL</div>
      <div style="display:inline-block;margin-top:8px;padding:3px 8px;border-radius:4px;background:#f97316;color:#fff;font-size:11px;font-weight:600;">PRELIMINAR · SUJETO A CIERRE DE ASISTENCIA</div>
    </div>

    <div style="padding:20px 24px;">
      <h2 style="font-size:14px;margin:0 0 10px 0;color:#0f172a;">1. Resumen Ejecutivo</h2>
      <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;margin-bottom:18px;">
        ${row([`<strong>Dotación req / prog / cubierta:</strong> ${s.requiredHeadcount} / ${s.scheduledOrdinary} / ${s.coveredEffective}`, `<strong>Presentes (incl. atrasados):</strong> ${s.presentIncludingLate}`])}
        ${row([`<strong>Turnos nocturnos finalizados:</strong> ${s.nightShiftsCompleted}`, `<strong>Atrasos:</strong> ${s.tardinessCount} (${s.tardinessMinutes} min)`])}
        ${row([`<strong>HE ordinarias detectadas:</strong> ${formatMinutesAsHoursMinutes(s.ordinaryOvertimeMinutes)} (${s.ordinaryOvertimeMinutes} min)`, `<strong>Tiempo trabajado en feriado:</strong> ${formatMinutesAsHoursMinutes(s.holidayWorkedMinutes)} (${s.holidayWorkedMinutes} min)`])}
        ${row([`<strong>Ausencias justificadas:</strong> ${s.justifiedAbsences}`, `<strong>Inasistencias injustificadas:</strong> ${s.unexcusedAbsences}`])}
        ${row([`<strong>Omisiones (Ent / Sal):</strong> ${s.missingEntries} / ${s.missingExits}`, `<strong>Salidas anticipadas s/aut.:</strong> ${s.earlyExitsUnauthorized}`])}
        ${row([`<strong>Turnos extras (realizados / prog):</strong> ${s.extraExecuted} / ${s.extraScheduled}`, `<strong>Extensiones de servicio:</strong> ${s.extensionsCount} (${formatMinutesAsHoursMinutes(s.extensionsMinutes)})`])}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">2. Cumplimiento de Dotación por Área</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Área', 'Requerida', 'Programada', 'Cubierta Efectiva', 'Brecha'])}
        ${data.staffingCompliance.length === 0 ? row(['Sin datos de dotación', '0', '0', '0', '0']) : data.staffingCompliance.map((a) => row([escapeHtml(a.areaName), String(a.required), String(a.scheduled), String(a.coveredEffective), String(a.gap)])).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">3. Detalle de Atrasos</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Área', 'Prog / Real', 'Min', 'Transporte', 'Estado'])}
        ${data.tardinessDetails.length === 0 ? row(['Sin atrasos registrados', '—', '—', '0', '—', '—']) : data.tardinessDetails.map((t) => row([escapeHtml(t.workerName), escapeHtml(t.areaName), `${t.scheduledTime} / ${t.actualEntryTime}`, String(t.minutes), escapeHtml(t.transportModality), escapeHtml(t.validationStatus)])).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">4. Horas Extraordinarias y 5. Tiempo en Feriados (Preliminar)</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Cliente / Servicio', 'HE Ordinarias', 'Tiempo Feriado'])}
        ${data.overtimeDetails.length === 0 && data.holidayDetails.length === 0
          ? row(['Sin HE ni trabajo en feriados detectados', '—', '0m', '0m'])
          : [
              ...data.overtimeDetails.map((o) => row([escapeHtml(o.workerName), escapeHtml(o.clientService), `${formatMinutesAsHoursMinutes(o.ordinaryMinutes)} (${o.ordinaryMinutes}m)`, `${formatMinutesAsHoursMinutes(o.holidayMinutes)}`])),
              ...data.holidayDetails.filter((h) => !data.overtimeDetails.some((o) => o.workerName === h.workerName)).map((h) => row([escapeHtml(h.workerName), escapeHtml(h.holidayNames.join(', ')), '0m', `${formatMinutesAsHoursMinutes(h.holidayMinutes)}${h.breakReviewRequired ? ' (colación por revisar)' : ''}`])),
            ].join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">6. Ausencias Justificadas e Injustificadas</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Tipo', 'Trabajador', 'Área', 'Detalle'])}
        ${data.justifiedAbsences.length === 0 && data.unexcusedAbsences.length === 0
          ? row(['—', 'Sin ausencias registradas', '—', '—'])
          : [
              ...data.justifiedAbsences.map((j) => row(['Justificada', escapeHtml(j.workerName), escapeHtml(j.areaName), escapeHtml(j.categoryLabel)])),
              ...data.unexcusedAbsences.map((u) => row(['<strong style="color:#b91c1c;">Injustificada</strong>', escapeHtml(u.workerName), escapeHtml(u.areaName), `${escapeHtml(u.shiftName)} · ${escapeHtml(u.notes)}`])),
            ].join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">7. Omisiones de Marcación y 10. Salidas Anticipadas</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Categoría', 'Trabajador', 'Área / Servicio', 'Detalle'])}
        ${data.omissions.length === 0 && data.earlyExits.length === 0
          ? row(['—', 'Sin omisiones ni salidas anticipadas', '—', '—'])
          : [
              ...data.omissions.map((o) => row(['Omisión', escapeHtml(o.workerName), escapeHtml(o.areaName), `${escapeHtml(o.shiftName)} · ${escapeHtml(o.typeLabel)}`])),
              ...data.earlyExits.map((e) => row(['Salida anticipada', escapeHtml(e.workerName), escapeHtml(e.clientService), `${e.minutes}m (${e.authorized ? 'Autorizada' : 'Sin autorización'})`])),
            ].join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">8. Turnos Extras Realizados</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Trabajador', 'Área', 'Cliente / Servicio', 'Horario', 'Ejecución'])}
        ${data.extraShifts.length === 0 ? row(['Sin turnos extras en la fecha', '—', '—', '—', '—']) : data.extraShifts.map((x) => row([escapeHtml(x.workerName), escapeHtml(x.areaName), escapeHtml(x.clientService), x.schedule, x.executed ? 'Realizado confirmado' : 'Programado sin marca'])).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">9. Extensiones de Servicio</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px;">
        ${th(['Cliente', 'Tiempo', 'Observación', 'Responsable'])}
        ${data.extensions.length === 0 ? row(['Sin extensiones registradas', '0m', '—', '—']) : data.extensions.map((e) => row([escapeHtml(e.clientName), `${formatMinutesAsHoursMinutes(e.minutes)} (${e.minutes}m)`, escapeHtml(e.observation || '—'), escapeHtml(e.responsible)])).join('')}
      </table>

      <h2 style="font-size:14px;margin:16px 0 8px 0;">11. Acciones Pendientes y Conclusiones</h2>
      <table style="width:100%;border-collapse:collapse;margin-bottom:12px;">
        ${th(['Acción', 'Detalle', 'Responsable'])}
        ${data.pendingActions.length === 0 ? row(['Sin acciones pendientes', '—', '—']) : data.pendingActions.map((p) => row([escapeHtml(p.category), escapeHtml(p.detail), escapeHtml(p.responsible)])).join('')}
      </table>
      <ul style="margin:8px 0 0 18px;padding:0;font-size:12px;color:#334155;">
        ${data.conclusions.map((c) => `<li style="margin-bottom:4px;">${escapeHtml(c)}</li>`).join('')}
      </ul>
    </div>
  </div>
</body>
</html>`;
}
