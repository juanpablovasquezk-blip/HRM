import type { SupabaseClient } from '@supabase/supabase-js';
import { sendWhatsAppMessage } from '@/lib/ultramsg';
import { computeShiftWindowUtc, formatChileTime, getCurrentChileDateStr } from './operational-period';
import { GEOVICTORIA_ROSTER_CODES } from '@/lib/geovictoria/catalog';
import { isFreeDayRequest } from '@/lib/leaves/leave-overlap';
import { loadPositionPoliciesService, resolvePositionPolicy } from './position-policies';

interface SupervisorAssignmentRow {
  id: string;
  personnel_id: string;
  position_id: string | null;
  date: string;
  status: string;
  operational_leave_paid: boolean | null;
  shift: { start_time?: string; end_time?: string; geov?: number | null } | null;
  personnel: {
    id: string;
    user_id: string | null;
    first_name: string;
    last_name_father: string;
    corporate_phone: string | null;
    is_active: boolean;
  } | null;
}

interface LeaveDateRow {
  personnel_id: string;
  start_date: string;
  end_date: string;
}

interface AlertAttendanceRow {
  id: string;
  personnel_id: string;
  operational_date: string;
  status: string;
  scheduled_start_at: string | null;
  scheduled_end_at: string | null;
  tardiness_minutes: number;
  early_exit_minutes: number;
  early_exit_authorized: boolean;
  geofence_status: string;
  entry_modality: string | null;
  exit_modality: string | null;
  incident_type?: string | null;
  personnel: { id: string; first_name: string; last_name_father: string } | null;
  area: { name?: string } | null;
  shift: { name?: string } | null;
}

export interface AvailableSupervisor {
  personnelId: string;
  fullName: string;
  corporatePhone: string;
  shiftStartAt: Date;
  shiftEndAt: Date;
}

export function normalizeWhatsAppRecipient(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, '');
  if (!digits) return null;
  if (digits.length === 8) digits = `569${digits}`;
  if (digits.length === 9 && !digits.startsWith('56')) digits = `56${digits}`;
  if (digits.length < 11) return null;
  return `${digits}@c.us`;
}

/**
 * Determina qué supervisores están laboralmente disponibles en el instante `now`
 * según la planificación vigente (excluye días libres, vacaciones, licencias y
 * supervisores sin teléfono corporativo). Jamás recurre al teléfono personal.
 */
export async function resolveAvailableSupervisors(
  supabase: SupabaseClient,
  now = new Date()
): Promise<AvailableSupervisor[]> {
  const todayStr = getCurrentChileDateStr(now);
  const yesterdayStr = getCurrentChileDateStr(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  const [{ data: supervisorUsers }, { data: supervisorPositions }, { data: assignments }, { data: leaves }] =
    await Promise.all([
      supabase.from('users').select('id').eq('role', 'SUPERVISOR'),
      supabase.from('positions').select('id, name').ilike('name', '%SUPERVISOR%'),
      supabase
        .from('shift_assignments')
        .select(`
          id, personnel_id, date, status, operational_leave_paid,
          shift:shifts(start_time, end_time, geov),
          personnel:personnel(id, user_id, first_name, last_name_father, corporate_phone, is_active)
        `)
        .in('date', [yesterdayStr, todayStr])
        .eq('is_published', true)
        .neq('status', 'cancelled'),
      supabase
        .from('leaves')
        .select('personnel_id, start_date, end_date')
        .eq('status', 'approved')
        .lte('start_date', todayStr)
        .gte('end_date', yesterdayStr),
    ]);

  const supUserIds = new Set<string>(
    (supervisorUsers || []).map((u: { id: string }) => u.id)
  );
  const supPosIds = new Set<string>(
    (supervisorPositions || []).map((p: { id: string }) => p.id)
  );

  const available: AvailableSupervisor[] = [];
  const seenPersonnel = new Set<string>();

  for (const asg of (assignments || []) as unknown as SupervisorAssignmentRow[]) {
    const p = asg.personnel;
    if (!p || !p.is_active) continue;
    if (seenPersonnel.has(p.id)) continue;
    if (asg.operational_leave_paid) continue;
    if (Number(asg.shift?.geov) === GEOVICTORIA_ROSTER_CODES.DAY_OFF) continue;

    const isSupervisor =
      (p.user_id && supUserIds.has(p.user_id)) || (asg.position_id && supPosIds.has(asg.position_id));
    if (!isSupervisor) continue;

    // Regla estricta: únicamente teléfono corporativo (nunca personal)
    const corpPhone = normalizeWhatsAppRecipient(p.corporate_phone);
    if (!corpPhone) continue;

    const onLeave = ((leaves || []) as LeaveDateRow[]).some(
      (l) => l.personnel_id === p.id && asg.date >= l.start_date && asg.date <= l.end_date
    );
    if (onLeave) continue;

    if (!asg.shift?.start_time || !asg.shift?.end_time) continue;
    const { startAt, endAt } = computeShiftWindowUtc(asg.date, asg.shift.start_time, asg.shift.end_time);

    if (now >= startAt && now <= endAt) {
      seenPersonnel.add(p.id);
      available.push({
        personnelId: p.id,
        fullName: `${p.first_name} ${p.last_name_father}`.trim(),
        corporatePhone: corpPhone,
        shiftStartAt: startAt,
        shiftEndAt: endAt,
      });
    }
  }

  return available;
}

export async function evaluateAndDispatchAttendanceAlerts(
  supabase: SupabaseClient,
  opts: { now?: Date; simulationMode?: boolean; forceAlerts?: boolean } = {}
): Promise<{
  evaluated: number;
  sent: number;
  pendingNoSupervisor: number;
  skippedSyncDown: boolean;
}> {
  const now = opts.now || new Date();

  const { data: settings } = await supabase
    .from('geovictoria_integration_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  // Activación controlada: no enviar alertas operacionales hasta habilitación explícita de ADMIN
  if (!opts.forceAlerts && !opts.simulationMode && settings?.alerts_enabled !== true) {
    return { evaluated: 0, sent: 0, pendingNoSupervisor: 0, skippedSyncDown: false };
  }

  // No generar falsas alertas ante problemas de conexión con GeoVictoria
  if (settings?.last_punch_sync_status === 'failed') {
    return { evaluated: 0, sent: 0, pendingNoSupervisor: 0, skippedSyncDown: true };
  }

  const todayStr = getCurrentChileDateStr(now);
  const yesterdayStr = getCurrentChileDateStr(new Date(now.getTime() - 24 * 60 * 60 * 1000));

  const [{ data: records }, { data: approvedLeaves }, positionPolicies] = await Promise.all([
    supabase
      .from('attendance_records')
      .select(`
        id, personnel_id, operational_date, status, scheduled_start_at, scheduled_end_at,
        tardiness_minutes, early_exit_minutes, early_exit_authorized, geofence_status,
        entry_modality, exit_modality, incident_type,
        interpreted_entry_at, interpreted_exit_at, rectified_entry_at, rectified_exit_at,
        entry_interpretation_status, exit_interpretation_status,
        personnel:personnel(id, first_name, last_name_father),
        area:areas(name),
        position:positions(name),
        shift:shifts(name)
      `)
      .in('operational_date', [yesterdayStr, todayStr])
      .not('status', 'in', '(day_off,leave,sync_pending)'),
    supabase
      .from('leaves')
      .select('personnel_id, start_date, end_date, type, reason')
      .eq('status', 'approved')
      .lte('start_date', todayStr)
      .gte('end_date', yesterdayStr),
    loadPositionPoliciesService(supabase),
  ]);

  if (!records || records.length === 0) {
    return { evaluated: 0, sent: 0, pendingNoSupervisor: 0, skippedSyncDown: false };
  }

  const leaveRanges = ((approvedLeaves || []) as Array<{
    personnel_id: string;
    start_date: string;
    end_date: string;
    type?: string | null;
    reason?: string | null;
  }>).filter((l) => !isFreeDayRequest(l));

  const hasValidAbsence = (personnelId: string, opDate: string, incidentType?: string | null) =>
    incidentType === 'justified_absence' ||
    incidentType === 'called_sick' ||
    leaveRanges.some((l) => l.personnel_id === personnelId && l.start_date <= opDate && l.end_date >= opDate);

  const entryAlertMin = Number(settings?.missing_entry_alert_minutes ?? 10);
  const entryEscalateMin = Number(settings?.missing_entry_escalate_minutes ?? 30);
  const exitAlertMin = Number(settings?.missing_exit_alert_minutes ?? 15);

  const supervisors = await resolveAvailableSupervisors(supabase, now);
  let sent = 0;
  let pendingNoSupervisor = 0;
  let evaluated = 0;

  // Teléfonos corporativos únicos (soporta teléfonos compartidos por distintos supervisores)
  const primarySupervisor = supervisors[0] || null;

  for (const rec of records as unknown as AlertAttendanceRow[]) {
    evaluated++;
    const posObj = (rec as { position?: { name?: string } | Array<{ name?: string }> | null }).position;
    const posName = Array.isArray(posObj) ? posObj[0]?.name : posObj?.name;
    const posPolicy = resolvePositionPolicy(posName, positionPolicies);
    const workerName = rec.personnel ? `${rec.personnel.first_name} ${rec.personnel.last_name_father}` : 'Colaborador';
    const areaName = rec.area?.name || 'Operación';
    const shiftName = rec.shift?.name || 'Turno';
    const schedStart = rec.scheduled_start_at ? new Date(rec.scheduled_start_at) : null;
    const schedEnd = rec.scheduled_end_at ? new Date(rec.scheduled_end_at) : null;

    const candidateAlerts: Array<{ type: string; msg: string }> = [];
    const justifiedAbsence = hasValidAbsence(rec.personnel_id, rec.operational_date, rec.incident_type);

    const hasInterpretedOrRectifiedEntry = Boolean(
      (rec as { interpreted_entry_at?: string | null; rectified_entry_at?: string | null; entry_interpretation_status?: string | null }).interpreted_entry_at ||
        (rec as { rectified_entry_at?: string | null }).rectified_entry_at ||
        (rec as { entry_interpretation_status?: string | null }).entry_interpretation_status === 'interpreted'
    );
    const hasInterpretedOrRectifiedExit = Boolean(
      (rec as { interpreted_exit_at?: string | null; rectified_exit_at?: string | null; exit_interpretation_status?: string | null }).interpreted_exit_at ||
        (rec as { rectified_exit_at?: string | null }).rectified_exit_at ||
        (rec as { exit_interpretation_status?: string | null }).exit_interpretation_status === 'interpreted'
    );

    if (posPolicy.usesPunchControl && !justifiedAbsence && !hasInterpretedOrRectifiedEntry && (rec.status === 'missing_entry' || rec.status === 'missing_both') && schedStart) {
      const minsSinceStart = Math.floor((now.getTime() - schedStart.getTime()) / 60_000);
      if (minsSinceStart >= entryAlertMin) {
        candidateAlerts.push({
          type: 'missing_entry',
          msg: `⚠️ [Asistencia] Falta marcación de ENTRADA (${minsSinceStart} min).\nColaborador: *${workerName}*\nÁrea/Turno: ${areaName} · ${shiftName} (${formatChileTime(schedStart)})`,
        });
      }
      if (minsSinceStart >= entryEscalateMin) {
        candidateAlerts.push({
          type: 'missing_entry_escalation',
          msg: `🚨 [Escalamiento Asistencia] ${minsSinceStart} min sin ENTRADA.\nColaborador: *${workerName}*\nÁrea/Turno: ${areaName} · ${shiftName}`,
        });
      }
    }

    if (posPolicy.usesPunchControl && !justifiedAbsence && !hasInterpretedOrRectifiedExit && (rec.status === 'missing_exit' || rec.status === 'missing_both') && schedEnd) {
      const minsSinceEnd = Math.floor((now.getTime() - schedEnd.getTime()) / 60_000);
      if (minsSinceEnd >= exitAlertMin) {
        candidateAlerts.push({
          type: 'missing_exit',
          msg: `⚠️ [Asistencia] Falta marcación de SALIDA (+${minsSinceEnd} min).\nColaborador: *${workerName}*\nÁrea/Turno: ${areaName} · ${shiftName} (${formatChileTime(schedEnd)})`,
        });
      }
    }

    if (rec.tardiness_minutes >= 1 && (rec.status === 'late' || rec.status === 'early_exit')) {
      candidateAlerts.push({
        type: 'tardiness',
        msg: `⏱️ [Atraso] ${rec.tardiness_minutes} min de atraso detectado.\nColaborador: *${workerName}*\nÁrea/Turno: ${areaName} · ${shiftName}`,
      });
    }

    if (rec.status === 'early_exit' && !rec.early_exit_authorized) {
      candidateAlerts.push({
        type: 'early_exit',
        msg: `🚪 [Salida Anticipada] Retiro ${rec.early_exit_minutes} min antes del término en servicio no autorizado.\nColaborador: *${workerName}*\nÁrea/Turno: ${areaName} · ${shiftName}`,
      });
    }

    if (rec.entry_modality === 'unknown' || rec.exit_modality === 'unknown') {
      candidateAlerts.push({
        type: 'unknown_origin',
        msg: `❓ [Origen Desconocido] Marcación sin origen válido en GeoVictoria.\nColaborador: *${workerName}*\nÁrea/Turno: ${areaName} · ${shiftName}`,
      });
    }

    for (const al of candidateAlerts) {
      const dedupKey = `${rec.id}:${al.type}`;
      const { data: existingAlert } = await supabase
        .from('attendance_alerts')
        .select('id')
        .eq('dedup_key', dedupKey)
        .maybeSingle();

      if (existingAlert) continue;

      if (!primarySupervisor) {
        await supabase.from('attendance_alerts').insert({
          attendance_record_id: rec.id,
          alert_type: al.type,
          dedup_key: dedupKey,
          status: 'pending_no_supervisor',
          message_preview: al.msg,
        });
        pendingNoSupervisor++;
        continue;
      }

      if (opts.simulationMode) {
        await supabase.from('attendance_alerts').insert({
          attendance_record_id: rec.id,
          alert_type: al.type,
          dedup_key: dedupKey,
          recipient_personnel_id: primarySupervisor.personnelId,
          recipient_corporate_phone: primarySupervisor.corporatePhone,
          status: 'sent',
          message_preview: al.msg,
          provider_response: { simulated: true },
          sent_at: now.toISOString(),
        });
        sent++;
        continue;
      }

      // Enviar a teléfonos corporativos únicos de supervisores activos en turno
      const uniquePhones = Array.from(new Set(supervisors.map((s) => s.corporatePhone)));
      let anySuccess = false;
      let lastRes: unknown = null;
      for (const phone of uniquePhones) {
        const sendRes = await sendWhatsAppMessage(phone, al.msg);
        lastRes = sendRes;
        if (sendRes?.success) anySuccess = true;
      }

      await supabase.from('attendance_alerts').insert({
        attendance_record_id: rec.id,
        alert_type: al.type,
        dedup_key: dedupKey,
        recipient_personnel_id: primarySupervisor.personnelId,
        recipient_corporate_phone: uniquePhones.join(','),
        status: anySuccess ? 'sent' : 'failed',
        message_preview: al.msg,
        provider_response: lastRes || {},
        sent_at: anySuccess ? now.toISOString() : null,
      });

      if (anySuccess) sent++;
    }
  }

  return { evaluated, sent, pendingNoSupervisor, skippedSyncDown: false };
}
