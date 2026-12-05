'use server';

import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { privilegedClient } from '@/lib/auth/privileged';
import {
  annulEarlyExitAuthorizationService,
  annulServiceExtensionService,
  authorizeEarlyExitService,
  buildMonthlyClosureChecklist,
  classifyAttendanceIncidentService,
  closeMonthlyAttendanceService,
  getAttendanceControlData,
  rectifyAttendanceService,
  rectifyServiceExtensionService,
  registerEarlyExitAuthorizationService,
  registerServiceExtensionService,
  reopenMonthlyAttendanceService,
  saveOperationalClientConfigService,
  resolveClientAreaScope,
  matchesOperationalClientScope,
  seedDefaultClientPoliciesService,
  toggleServicePolicyActiveService,
  validateTardinessService,
  runDailyPunchReconciliationService,
  approvePreparedRegularizationsService,
  type AttendanceFilters,
  type IncidentClassification,
} from '@/lib/attendance/service';
import {
  buildDailyOperationalReportData,
  renderDailyOperationalReportHtml,
} from '@/lib/attendance/daily-report';
import { syncDisciplinaryFromAttendance } from '@/lib/attendance/disciplinary';
import { resolveOperationalPeriod } from '@/lib/attendance/operational-period';
import {
  bulkValidateOvertimeByClientService,
  closeAttendancePeriodService,
  getAttendanceClosureDashboard,
  reopenAttendancePeriodService,
  resolveHolidayBreakReviewService,
  setWorkerClosureReviewStatusService,
  validateOvertimeRecordService,
  type ClosurePeriodMode,
} from '@/lib/attendance/closure';
import {
  createAbsenceJustificationRequestService,
  validateAbsenceJustificationService,
  type AbsenceReasonType,
  type JustificationDocumentType,
  type ReceptionChannel,
} from '@/lib/attendance/absence-justifications';

export async function fetchAttendanceControlAction(filters: AttendanceFilters = {}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const data = await getAttendanceControlData(admin, filters);
  return { success: true, data };
}

export async function classifyIncidentAction(params: {
  recordId: string;
  incidentType: IncidentClassification;
  notes?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const res = await classifyAttendanceIncidentService(admin, {
    ...params,
    actorUserId: auth.userId,
    actorRole: auth.role,
  });
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return res;
}

export async function rectifyAttendanceAction(params: {
  recordId: string;
  approvedOvertimeMinutes: number;
  geofenceStatus?: 'ok' | 'outside_geofence' | 'authorized_clock' | 'not_reported' | 'insufficient_data';
  tardinessMinutes?: number;
  authorizedTardinessMinutes?: number;
  incidentType?: IncidentClassification | null;
  earlyExitAuthorized?: boolean;
  creditedEntryTime?: string;
  creditedExitTime?: string;
  reason: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await rectifyAttendanceService(admin, { ...params, actorUserId: auth.userId });
  revalidatePath('/attendance');
  return res;
}

export async function validateTardinessAction(params: {
  recordId: string;
  decision: 'pending' | 'attributable' | 'transport' | 'authorized' | 'other';
  authorizedMinutes?: number;
  notes?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };
  if (!params.notes || params.notes.trim().length < 3) {
    return {
      success: false,
      error: 'Debe ingresar un motivo obligatorio (mínimo 3 caracteres) para modificar la atribución del atraso.',
    };
  }
  const admin = createAdminClient();
  const res = await validateTardinessService(admin, {
    ...params,
    actorUserId: auth.userId,
    actorRole: auth.role || 'SUPERVISOR',
  });
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return res;
}

export async function authorizeEarlyExitAction(params: {
  recordId: string;
  authorized: boolean;
  reason: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };
  const admin = createAdminClient();
  const res = await authorizeEarlyExitService(admin, {
    ...params,
    actorUserId: auth.userId,
    actorRole: auth.role || 'SUPERVISOR',
  });
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return res;
}

export async function seedDefaultClientPoliciesAction() {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };
  const admin = createAdminClient();
  const res = await seedDefaultClientPoliciesService(admin);
  revalidatePath('/attendance');
  return res;
}

export async function toggleServicePolicyActiveAction(params: { serviceId: string; isActive: boolean }) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };
  const admin = createAdminClient();
  const res = await toggleServicePolicyActiveService(admin, params);
  revalidatePath('/attendance');
  return res;
}

export async function managePendingAlertAction(alertId: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { error } = await admin
    .from('attendance_alerts')
    .update({
      status: 'managed',
      managed_by: auth.userId,
      managed_at: new Date().toISOString(),
    })
    .eq('id', alertId);

  if (error) return { success: false, error: error.message };
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return { success: true };
}

export async function registerServiceExtensionAction(params: {
  clientId?: string | null;
  clientName: string;
  shiftId?: string | null;
  shiftName?: string | null;
  extensionDate: string;
  extensionMinutes: number;
  observation?: string;
  areaId?: string | null;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const { data: userRow } = await admin.from('users').select('full_name, email').eq('id', auth.userId).maybeSingle();
  const actorName = userRow?.full_name || userRow?.email || auth.email || auth.role;

  const res = await registerServiceExtensionService(admin, {
    ...params,
    actorUserId: auth.userId,
    actorName,
    actorRole: auth.role,
  });

  revalidatePath('/attendance');
  revalidatePath('/shifts/daily');
  revalidatePath('/supervisor/attendance');
  return res;
}

export async function fetchOperationalShiftsForDateAction(
  date: string,
  clientName?: string,
  clientId?: string
) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error, shifts: [] };
  if (!date) return { success: true, shifts: [] };

  const admin = createAdminClient();
  const hasClientFilter = Boolean((clientId || '').trim() || (clientName || '').trim());

  const [
    clientScope,
    { data: recs },
    { data: asgs },
    { data: allAreas },
    { data: allPositions },
    { data: allShifts },
  ] = await Promise.all([
    resolveClientAreaScope(admin, { clientId, clientName }),
    admin
      .from('attendance_records')
      .select('shift_id, client_id, area_id, position_id, client:attendance_clients(name), position:positions(name), area:areas(name)')
      .eq('operational_date', date),
    admin
      .from('shift_assignments')
      .select('shift_id, area_id, position_id')
      .eq('date', date)
      .eq('is_published', true)
      .neq('status', 'cancelled'),
    admin.from('areas').select('id, name'),
    admin.from('positions').select('id, name'),
    admin.from('shifts').select('id, name, start_time, end_time').order('start_time'),
  ]);

  const areaNameById = new Map(((allAreas || []) as Array<{ id: string; name: string }>).map((a) => [a.id, a.name]));
  const posNameById = new Map(((allPositions || []) as Array<{ id: string; name: string }>).map((p) => [p.id, p.name]));

  const shiftIdsForClient = new Set<string>();
  const allDateShiftIds = new Set<string>();

  for (const r of (recs || []) as Array<Record<string, unknown>>) {
    const sid = r.shift_id ? String(r.shift_id) : '';
    if (!sid) continue;
    allDateShiftIds.add(sid);
    if (hasClientFilter) {
      const cObj = Array.isArray(r.client) ? r.client[0] : r.client;
      const pObj = Array.isArray(r.position) ? r.position[0] : r.position;
      const aObj = Array.isArray(r.area) ? r.area[0] : r.area;
      if (
        matchesOperationalClientScope(clientScope, {
          clientId: r.client_id ? String(r.client_id) : null,
          areaId: r.area_id ? String(r.area_id) : null,
          positionId: r.position_id ? String(r.position_id) : null,
          clientName: (cObj as { name?: string })?.name || null,
          areaName: (aObj as { name?: string })?.name || null,
          positionName: (pObj as { name?: string })?.name || null,
        })
      ) {
        shiftIdsForClient.add(sid);
      }
    }
  }

  for (const a of (asgs || []) as Array<Record<string, unknown>>) {
    const sid = a.shift_id ? String(a.shift_id) : '';
    if (!sid) continue;
    allDateShiftIds.add(sid);
    if (hasClientFilter) {
      const areaId = a.area_id ? String(a.area_id) : null;
      const posId = a.position_id ? String(a.position_id) : null;
      if (
        matchesOperationalClientScope(clientScope, {
          areaId,
          positionId: posId,
          areaName: areaId ? areaNameById.get(areaId) || null : null,
          positionName: posId ? posNameById.get(posId) || null : null,
        })
      ) {
        shiftIdsForClient.add(sid);
      }
    }
  }

  const effectiveShiftIds = hasClientFilter ? shiftIdsForClient : allDateShiftIds;
  const shifts = ((allShifts || []) as Array<{ id: string; name: string; start_time?: string | null; end_time?: string | null }>).filter(
    (sh) => effectiveShiftIds.has(sh.id)
  );
  return { success: true, shifts };
}

export async function fetchEarlyExitEligibleWorkersAction(params: {
  date: string;
  clientName?: string;
  clientId?: string;
  shiftId?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error, workers: [] };
  if (!params.date) return { success: true, workers: [] };

  const admin = createAdminClient();
  const hasClientFilter = Boolean((params.clientId || '').trim() || (params.clientName || '').trim());
  const [clientScope, { data: recs }, { data: leaves }] = await Promise.all([
    resolveClientAreaScope(admin, { clientId: params.clientId, clientName: params.clientName }),
    admin
      .from('attendance_records')
      .select(`
        id,
        personnel_id,
        shift_id,
        client_id,
        area_id,
        position_id,
        status,
        personnel:personnel(id, first_name, last_name_father, last_name_mother, rut),
        position:positions(name),
        area:areas(name),
        client:attendance_clients(name),
        shift:shifts(id, name, start_time, end_time),
        shift_assignment:shift_assignments(status, area_id, position_id)
      `)
      .eq('operational_date', params.date),
    admin
      .from('leaves')
      .select('personnel_id')
      .eq('status', 'approved')
      .lte('start_date', params.date)
      .gte('end_date', params.date),
  ]);

  const leaveSet = new Set(((leaves || []) as Array<{ personnel_id: string }>).map((l) => l.personnel_id));
  const seen = new Set<string>();
  const workers: Array<{
    personnelId: string;
    name: string;
    rut: string;
    positionName: string;
    areaName: string;
    clientName: string;
    shiftId: string;
    shiftName: string;
    startTime: string;
    endTime: string;
  }> = [];

  for (const raw of (recs || []) as Array<Record<string, unknown>>) {
    const pid = String(raw.personnel_id || '');
    if (!pid || seen.has(pid) || leaveSet.has(pid)) continue;
    if (['absent', 'leave', 'day_off'].includes(String(raw.status || ''))) continue;
    const asgObj = (Array.isArray(raw.shift_assignment) ? raw.shift_assignment[0] : raw.shift_assignment) as {
      status?: string;
      area_id?: string | null;
      position_id?: string | null;
    } | null;
    if (asgObj?.status === 'cancelled') continue;
    if (params.shiftId && String(raw.shift_id || '') !== params.shiftId) continue;

    const pObj = (Array.isArray(raw.personnel) ? raw.personnel[0] : raw.personnel) as {
      first_name?: string;
      last_name_father?: string;
      last_name_mother?: string;
      rut?: string;
    } | null;
    const posObj = (Array.isArray(raw.position) ? raw.position[0] : raw.position) as { name?: string } | null;
    const areaObj = (Array.isArray(raw.area) ? raw.area[0] : raw.area) as { name?: string } | null;
    const cliObj = (Array.isArray(raw.client) ? raw.client[0] : raw.client) as { name?: string } | null;
    const shObj = (Array.isArray(raw.shift) ? raw.shift[0] : raw.shift) as {
      id?: string;
      name?: string;
      start_time?: string;
      end_time?: string;
    } | null;

    if (
      hasClientFilter &&
      !matchesOperationalClientScope(clientScope, {
        clientId: raw.client_id ? String(raw.client_id) : null,
        areaId: asgObj?.area_id ? String(asgObj.area_id) : raw.area_id ? String(raw.area_id) : null,
        positionId: asgObj?.position_id ? String(asgObj.position_id) : raw.position_id ? String(raw.position_id) : null,
        clientName: cliObj?.name || null,
        areaName: areaObj?.name || null,
        positionName: posObj?.name || null,
      })
    ) {
      continue;
    }

    seen.add(pid);
    workers.push({
      personnelId: pid,
      name: `${pObj?.first_name || ''} ${pObj?.last_name_father || ''} ${pObj?.last_name_mother || ''}`.replace(/\s+/g, ' ').trim(),
      rut: pObj?.rut || '',
      positionName: posObj?.name || '—',
      areaName: areaObj?.name || '—',
      clientName: cliObj?.name || '—',
      shiftId: String(raw.shift_id || shObj?.id || ''),
      shiftName: shObj?.name || '—',
      startTime: shObj?.start_time ? String(shObj.start_time).slice(0, 5) : '',
      endTime: shObj?.end_time ? String(shObj.end_time).slice(0, 5) : '',
    });
  }

  return { success: true, workers };
}

export async function registerEarlyExitAuthorizationAction(params: {
  mode: 'collective' | 'individual';
  clientId?: string | null;
  clientName?: string | null;
  shiftId?: string | null;
  shiftName?: string | null;
  personnelId?: string | null;
  authorizationDate: string;
  authorizedMinutes: number;
  allMinutes?: boolean;
  reason?: string;
  observations?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const res = await registerEarlyExitAuthorizationService(admin, {
    ...params,
    actorUserId: auth.userId,
    actorRole: auth.role,
  });
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return res;
}

export async function annulEarlyExitAuthorizationAction(params: { authorizationId: string; reason: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const res = await annulEarlyExitAuthorizationService(admin, {
    authorizationId: params.authorizationId,
    reason: params.reason,
    actorRole: auth.role,
  });
  revalidatePath('/attendance');
  return res;
}

export async function saveOperationalClientConfigAction(params: {
  id?: string;
  name: string;
  areaId?: string | null;
  positionIds?: string[];
  isActive: boolean;
  requiresShiftSelection: boolean;
  enabledForExtensions: boolean;
  enabledForEarlyExits?: boolean;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const res = await saveOperationalClientConfigService(admin, {
    ...params,
    actorRole: auth.role,
  });
  revalidatePath('/attendance');
  revalidatePath('/shifts/daily');
  return res;
}

export async function rectifyServiceExtensionAction(params: {
  extensionId: string;
  extensionMinutes: number;
  observation?: string;
  reason: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };
  const admin = createAdminClient();
  const res = await rectifyServiceExtensionService(admin, { ...params, actorUserId: auth.userId });
  revalidatePath('/attendance');
  return res;
}

export async function annulServiceExtensionAction(params: { extensionId: string; reason: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };
  const admin = createAdminClient();
  const res = await annulServiceExtensionService(admin, { ...params, actorUserId: auth.userId });
  revalidatePath('/attendance');
  return res;
}

export async function previewDailyOperationalReportAction(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const cleanDate = (date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return { success: false as const, error: 'Debe indicar una fecha válida (YYYY-MM-DD).' };
  }
  const admin = createAdminClient();
  const data = await buildDailyOperationalReportData(admin, cleanDate);
  const html = renderDailyOperationalReportHtml(data);
  return { success: true as const, data, html };
}

export async function upsertClientAndServiceRuleAction(params: {
  clientName: string;
  serviceName: string;
  areaId?: string | null;
  positionId?: string | null;
  allowEarlyExit: boolean;
  allowedMarkingModality: 'clock' | 'mobile_app' | 'mixed';
  authorizedBoxSnsCsv?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const cleanClient = params.clientName.trim().toUpperCase();
  const cleanService = params.serviceName.trim().toUpperCase();
  if (!cleanClient || !cleanService) {
    return { success: false, error: 'Cliente y servicio son obligatorios.' };
  }

  const admin = createAdminClient();
  const { data: clientRow, error: cErr } = await admin
    .from('attendance_clients')
    .upsert({ name: cleanClient, area_id: params.areaId || null, is_active: true }, { onConflict: 'name' })
    .select('id')
    .single();

  if (cErr || !clientRow) return { success: false, error: cErr?.message || 'Error guardando cliente' };

  const boxSns = (params.authorizedBoxSnsCsv || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const { error: sErr } = await admin.from('attendance_services').upsert(
    {
      client_id: clientRow.id,
      name: cleanService,
      area_id: params.areaId || null,
      position_id: params.positionId || null,
      allow_early_exit: params.allowEarlyExit,
      allowed_marking_modality: params.allowedMarkingModality,
      authorized_box_sns: boxSns,
      is_active: true,
    },
    { onConflict: 'client_id,name' }
  );

  if (sErr) return { success: false, error: sErr.message };
  revalidatePath('/attendance');
  return { success: true };
}

export async function getDisciplinaryDashboardAction(operationalPeriod: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const [{ data: letters }, { data: omissions }, { data: bonusIncidents }] = await Promise.all([
    admin
      .from('disciplinary_warning_letters')
      .select('*, personnel:personnel(id, first_name, last_name_father, rut)')
      .order('created_at', { ascending: false })
      .limit(100),
    admin
      .from('disciplinary_omissions_ledger')
      .select('*, personnel:personnel(id, first_name, last_name_father, rut)')
      .in('status', ['confirmed', 'pending_confirmation'])
      .order('operational_date', { ascending: false })
      .limit(100),
    admin
      .from('responsibility_bonus_incidents')
      .select('*, personnel:personnel(id, first_name, last_name_father, rut)')
      .eq('operational_period', operationalPeriod)
      .order('created_at', { ascending: false }),
  ]);

  return {
    success: true,
    letters: letters || [],
    omissions: omissions || [],
    bonusIncidents: bonusIncidents || [],
  };
}

export async function syncDisciplinaryLettersAction(operationalPeriod: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const { data: settings } = await admin
    .from('geovictoria_integration_settings')
    .select('auto_warning_letters_enabled')
    .eq('id', 1)
    .maybeSingle();

  if (settings?.auto_warning_letters_enabled !== true) {
    return {
      success: false as const,
      error: 'La generación automática de cartas está desactivada en Panel GeoVictoria hasta validar la asistencia real.',
    };
  }

  const period = resolveOperationalPeriod(operationalPeriod);
  const res = await syncDisciplinaryFromAttendance(admin, {
    operationalPeriod: period.operationalPeriod,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    actorUserId: auth.userId,
  });

  revalidatePath('/attendance');
  revalidatePath('/reports/warnings');
  return { success: true, ...res };
}

export async function uploadSignedWarningLetterAction(formData: FormData) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const letterId = String(formData.get('letter_id') || '');
  const file = formData.get('file') as File | null;
  if (!letterId || !file || file.size === 0) {
    return { success: false, error: 'Debe adjuntar el archivo de la carta firmada.' };
  }

  const admin = createAdminClient();
  const { data: letter } = await admin
    .from('disciplinary_warning_letters')
    .select('id, personnel_id, personnel_letter_id')
    .eq('id', letterId)
    .maybeSingle();

  if (!letter) return { success: false, error: 'Carta no encontrada.' };

  const storageClient = privilegedClient(auth, 'cargar carta de amonestación firmada en storage privado');
  const ext = file.name.split('.').pop() || 'pdf';
  const filePath = `letters/${letter.personnel_id}/signed_warning_${letter.id}_${Date.now()}.${ext}`;

  const { error: uploadErr } = await storageClient.storage.from('documents').upload(filePath, file);
  if (uploadErr) return { success: false, error: `Error subiendo archivo: ${uploadErr.message}` };

  const { data: urlData } = storageClient.storage.from('documents').getPublicUrl(filePath);
  const nowIso = new Date().toISOString();

  await admin
    .from('disciplinary_warning_letters')
    .update({
      status: 'signed_uploaded',
      signed_file_path: urlData.publicUrl,
      signed_uploaded_by: auth.userId,
      signed_uploaded_at: nowIso,
      hr_notified_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', letter.id);

  if (letter.personnel_letter_id) {
    await admin
      .from('personnel_letters')
      .update({ file_url: urlData.publicUrl })
      .eq('id', letter.personnel_letter_id);
  }

  // Notificación automática en HRM para usuarios con rol HR
  const { data: hrUsers } = await admin.from('users').select('id').in('role', ['HR', 'ADMIN']);
  if (hrUsers && hrUsers.length > 0) {
    await admin.from('notifications').insert(
      (hrUsers as Array<{ id: string }>).map((u) => ({
        user_id: u.id,
        type: 'general',
        title: 'Carta de amonestación firmada cargada',
        message: 'Se cargó una carta firmada para trámite ante la Inspección del Trabajo.',
        data: { warning_letter_id: letter.id, personnel_id: letter.personnel_id },
      }))
    );
  }

  revalidatePath('/attendance');
  revalidatePath(`/personnel/${letter.personnel_id}`);
  revalidatePath('/reports/warnings');
  return { success: true };
}

export async function updateWarningLetterWorkflowAction(params: {
  letterId: string;
  action: 'refuse_signature' | 'dt_submit' | 'annul';
  notes?: string;
  dtReceiptNumber?: string;
}) {
  const requiredRoles = params.action === 'refuse_signature' ? (['ADMIN', 'HR', 'SUPERVISOR'] as const) : (['ADMIN', 'HR'] as const);
  const auth = await requireActionAuth({ roles: [...requiredRoles] });
  if (!auth.ok) return { success: false, error: auth.error };

  const admin = createAdminClient();
  const nowIso = new Date().toISOString();

  if (params.action === 'refuse_signature') {
    const { error } = await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'worker_refused_signature',
        refusal_witness_notes: params.notes?.trim() || 'Trabajador se negó a firmar (constancia registrada).',
        hr_notified_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', params.letterId);
    if (error) return { success: false, error: error.message };
  } else if (params.action === 'dt_submit') {
    const { error } = await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'dt_submitted',
        dt_inspection_status: 'Ingresada en Dirección del Trabajo',
        dt_receipt_number: params.dtReceiptNumber?.trim() || null,
        dt_submitted_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', params.letterId);
    if (error) return { success: false, error: error.message };
  } else {
    const reason = params.notes?.trim();
    if (!reason) return { success: false, error: 'Debe ingresar justificación para anular.' };
    const { error } = await admin
      .from('disciplinary_warning_letters')
      .update({
        status: 'annulled',
        annulled_by: auth.userId,
        annulled_reason: reason,
        annulled_at: nowIso,
        updated_at: nowIso,
      })
      .eq('id', params.letterId);
    if (error) return { success: false, error: error.message };

    // Liberar omisiones si se anuló una carta
    await admin
      .from('disciplinary_omissions_ledger')
      .update({ status: 'annulled' })
      .eq('warning_letter_id', params.letterId);
  }

  revalidatePath('/attendance');
  return { success: true };
}

export async function getMonthlyClosureAction(operationalPeriod: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const data = await buildMonthlyClosureChecklist(admin, operationalPeriod);
  return { success: true, data };
}

export async function closeMonthlyAttendanceAction(operationalPeriod: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await closeMonthlyAttendanceService(admin, operationalPeriod, auth.userId);
  revalidatePath('/attendance');
  return res;
}

export async function reopenMonthlyAttendanceAction(operationalPeriod: string, reason: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false, error: 'Solo ADMIN puede reabrir un cierre mensual.' };

  const admin = createAdminClient();
  const res = await reopenMonthlyAttendanceService(admin, operationalPeriod, reason, auth.userId);
  revalidatePath('/attendance');
  return res;
}

export async function getAttendanceClosureAction(params: {
  mode?: ClosurePeriodMode;
  monthKey?: string;
  startDate?: string;
  endDate?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  try {
    const admin = createAdminClient();
    const data = await getAttendanceClosureDashboard(admin, params);
    const currentUserName =
      data.userNamesById?.[auth.userId] ||
      auth.email ||
      'Administrador HRM';
    return { success: true as const, data: { ...data, currentUserName } };
  } catch (err) {
    return { success: false as const, error: err instanceof Error ? err.message : 'Error consultando cierre de asistencia.' };
  }
}

export async function validateOvertimeRecordAction(params: {
  recordId: string;
  decision: 'validated' | 'rejected';
  approvedMinutes: number;
  notes: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await validateOvertimeRecordService(admin, {
    ...params,
    actorUserId: auth.userId,
  });
  revalidatePath('/attendance');
  return res;
}

export async function bulkValidateOvertimeByClientAction(params: {
  startDate: string;
  endDate: string;
  clientName: string;
  extensionMinutes: number;
  toleranceMinutes: number;
  notes?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await bulkValidateOvertimeByClientService(admin, {
    ...params,
    actorUserId: auth.userId,
  });
  revalidatePath('/attendance');
  return res;
}

export async function resolveHolidayBreakReviewAction(params: {
  recordId: string;
  breakMinutes: number;
  notes: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await resolveHolidayBreakReviewService(admin, {
    ...params,
    actorUserId: auth.userId,
  });
  revalidatePath('/attendance');
  return res;
}

export async function setWorkerClosureReviewStatusAction(params: {
  periodKey: string;
  periodStart: string;
  periodEnd: string;
  personnelId: string;
  status: 'reviewed' | 'pending';
  notes?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await setWorkerClosureReviewStatusService(admin, {
    ...params,
    actorUserId: auth.userId,
  });
  revalidatePath('/attendance');
  return res;
}

export async function closeAttendancePeriodAction(params: {
  mode?: ClosurePeriodMode;
  monthKey?: string;
  startDate?: string;
  endDate?: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  try {
    const admin = createAdminClient();
    const res = await closeAttendancePeriodService(admin, {
      ...params,
      actorUserId: auth.userId,
    });
    revalidatePath('/attendance');
    return res;
  } catch (err) {
    return { success: false as const, error: err instanceof Error ? err.message : 'Error cerrando período de asistencia.' };
  }
}

export async function reopenAttendancePeriodAction(params: { periodKey: string; reason: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: 'Solo ADMIN puede reabrir un cierre de asistencia.' };

  const admin = createAdminClient();
  const res = await reopenAttendancePeriodService(admin, {
    ...params,
    actorUserId: auth.userId,
  });
  revalidatePath('/attendance');
  return res;
}

export async function getAbsenceJustificationsDashboardAction() {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  let allowedAreaIds: string[] | null = null;

  if (auth.role === 'SUPERVISOR') {
    const { data: supAreas } = await admin
      .from('area_supervisors')
      .select('area_id')
      .eq('user_id', auth.userId);
    allowedAreaIds = ((supAreas || []) as Array<{ area_id: string }>).map((a) => a.area_id);
  }

  let reqQuery = admin
    .from('absence_justification_requests')
    .select(`
      *,
      personnel:personnel(id, first_name, last_name_father, rut),
      files:absence_justification_files(id, file_name, mime_type, is_medical_document, is_complementary, uploaded_at)
    `)
    .order('created_at', { ascending: false })
    .limit(100);

  if (allowedAreaIds && allowedAreaIds.length > 0) {
    reqQuery = reqQuery.in('area_id', allowedAreaIds);
  }

  let persQuery = admin
    .from('personnel')
    .select('id, first_name, last_name_father, last_name_mother, rut')
    .eq('is_active', true)
    .order('first_name', { ascending: true });

  if (allowedAreaIds && allowedAreaIds.length > 0) {
    const { data: areaAsgs } = await admin
      .from('shift_assignments')
      .select('personnel_id')
      .in('area_id', allowedAreaIds)
      .limit(500);
    const scopedPersonnelIds = Array.from(
      new Set(((areaAsgs || []) as Array<{ personnel_id: string | null }>).map((a) => a.personnel_id).filter(Boolean) as string[])
    );
    if (scopedPersonnelIds.length > 0) {
      persQuery = persQuery.in('id', scopedPersonnelIds);
    }
  }

  const [{ data: requests, error: reqErr }, { data: personnelList, error: persErr }] = await Promise.all([
    reqQuery,
    persQuery,
  ]);
  if (reqErr || persErr) {
    return {
      success: false as const,
      error: reqErr?.message || persErr?.message || 'Error consultando respaldos documentales.',
    };
  }

  // Privacy guard: supervisors never receive references to private medical files
  const sanitizedRequests = ((requests || []) as Array<Record<string, unknown> & {
    is_medical_document?: boolean;
    files?: Array<{ id: string; file_name: string; is_medical_document: boolean }>;
  }>).map((r) => {
    if (auth.role === 'SUPERVISOR' && r.is_medical_document) {
      return {
        ...r,
        files: [],
        medicalFilesRestricted: true,
      };
    }
    return r;
  });

  return {
    success: true as const,
    requests: sanitizedRequests,
    personnelList: personnelList || [],
  };
}

export async function uploadAbsenceJustificationByStaffAction(formData: FormData) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  const personnelId = String(formData.get('personnel_id') || '').trim();
  const rawDates = String(formData.get('covered_dates') || '');
  const coveredDates = rawDates
    .split(',')
    .map((d) => d.trim())
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  const absenceReasonType = String(formData.get('absence_reason_type') || '') as AbsenceReasonType;
  const documentType = String(formData.get('document_type') || '') as JustificationDocumentType;
  const receptionChannel = String(formData.get('reception_channel') || 'supervisor_whatsapp') as ReceptionChannel;
  const effectiveReceivedAt = String(formData.get('effective_received_at') || '').trim() || undefined;
  const observations = String(formData.get('observations') || '').trim();

  if (!personnelId) return { success: false, error: 'Debe seleccionar un trabajador.' };

  const admin = createAdminClient();
  const { data: person } = await admin
    .from('personnel')
    .select('id')
    .eq('id', personnelId)
    .maybeSingle();

  if (!person) return { success: false, error: 'Trabajador no encontrado.' };

  let inferredAreaId: string | null = null;
  if (coveredDates.length > 0) {
    const { data: asgArea } = await admin
      .from('shift_assignments')
      .select('area_id')
      .eq('personnel_id', personnelId)
      .in('date', coveredDates)
      .not('area_id', 'is', null)
      .limit(1)
      .maybeSingle();
    inferredAreaId = asgArea?.area_id || null;
  }
  if (!inferredAreaId) {
    const { data: latestAsg } = await admin
      .from('shift_assignments')
      .select('area_id')
      .eq('personnel_id', personnelId)
      .not('area_id', 'is', null)
      .order('date', { ascending: false })
      .limit(1)
      .maybeSingle();
    inferredAreaId = latestAsg?.area_id || null;
  }

  if (auth.role === 'SUPERVISOR') {
    const { data: supAreas } = await admin
      .from('area_supervisors')
      .select('area_id')
      .eq('user_id', auth.userId);
    const allowed = new Set(((supAreas || []) as Array<{ area_id: string }>).map((a) => a.area_id));
    if (allowed.size > 0 && inferredAreaId && !allowed.has(inferredAreaId)) {
      return { success: false, error: 'No autorizado: el trabajador está fuera de su ámbito de supervisión.' };
    }
  }

  const rawFiles = formData.getAll('files').filter((f): f is File => f instanceof File && f.size > 0);
  const files = await Promise.all(
    rawFiles.map(async (f) => ({
      fileName: f.name,
      mimeType: f.type,
      buffer: new Uint8Array(await f.arrayBuffer()),
    }))
  );

  const storageClient = privilegedClient(auth, 'registrar respaldo documental de inasistencia en storage privado');
  const res = await createAbsenceJustificationRequestService(admin, storageClient, {
    personnelId,
    areaId: inferredAreaId,
    coveredDates,
    absenceReasonType,
    documentType,
    receptionChannel,
    effectiveReceivedAt,
    observations,
    actorUserId: auth.userId,
    actorRole: auth.role,
    files,
  });

  revalidatePath('/attendance');
  return res;
}

export async function validateAbsenceJustificationAction(params: {
  requestId: string;
  decision: 'validated' | 'requires_additional_info' | 'rejected';
  validatedDates?: string[];
  validationNotes: string;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR', 'SUPERVISOR'] });
  if (!auth.ok) return { success: false, error: 'Solo ADMIN o RRHH pueden validar respaldos documentales.' };

  const admin = createAdminClient();
  const res = await validateAbsenceJustificationService(admin, {
    ...params,
    actorUserId: auth.userId,
    actorRole: auth.role,
  });

  revalidatePath('/attendance');
  revalidatePath('/disciplinary');
  return res;
}

export async function runDailyPunchReconciliationAction(params: { operationalDate?: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await runDailyPunchReconciliationService(admin, {
    operationalDate: params.operationalDate,
    actorUserId: auth.userId,
    source: 'manual',
  });
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return res;
}

export async function approvePreparedRegularizationsAction(params: { recordIds: string[]; reason?: string }) {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const res = await approvePreparedRegularizationsService(admin, {
    recordIds: params.recordIds,
    actorUserId: auth.userId,
    reason: params.reason,
  });
  revalidatePath('/attendance');
  revalidatePath('/supervisor/attendance');
  return res;
}
