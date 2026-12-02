'use server';

import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { GeoVictoriaApiClient, resolveEnvCredentials } from '@/lib/geovictoria/api-client';
import {
  classifyFailedPlanningItemsForDate,
  enqueueLeaveGeoVictoriaSync,
  importGeoVictoriaPunches,
  inspectLeaveInGeoVictoria,
  processGeoVictoriaOutbox,
  syncGeoVictoriaCatalogs,
  verifyMonthlyRosterAgainstGeoVictoria,
} from '@/lib/geovictoria/sync-engine';
import { evaluateAndDispatchAttendanceAlerts } from '@/lib/attendance/alerts';
import { getCurrentChileDateStr, resolveOperationalPeriod } from '@/lib/attendance/operational-period';

export async function getGeoVictoriaAdminDashboard() {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const credsConfigured = Boolean(resolveEnvCredentials());

  const todayCl = getCurrentChileDateStr();
  const monthStartCl = `${todayCl.slice(0, 7)}-01`;

  const [
    { data: settings },
    { data: workerLinks },
    { data: shiftMaps },
    { data: timeoffMaps },
    { data: syncItems },
    { data: syncRuns },
    { data: personnelRows },
    { data: metricsRows },
    { data: pendingPollRows },
    { data: todayAttendanceRows },
  ] = await Promise.all([
    admin.from('geovictoria_integration_settings').select('*').eq('id', 1).maybeSingle(),
    admin.from('geovictoria_worker_links').select('*').order('link_status'),
    admin.from('geovictoria_shift_maps').select('*').order('external_shift_id'),
    admin.from('geovictoria_timeoff_type_maps').select('*').order('geov_code', { ascending: false }),
    admin.from('geovictoria_sync_items').select('*').order('created_at', { ascending: false }).limit(80),
    admin.from('geovictoria_sync_runs').select('*').order('started_at', { ascending: false }).limit(30),
    admin.from('personnel').select('id, first_name, last_name_father, last_name_mother, rut, is_active'),
    admin.from('geovictoria_api_metrics_daily').select('*').gte('metric_date', monthStartCl),
    admin
      .from('geovictoria_poll_state')
      .select('shift_assignment_id, personnel_id, scheduled_start_at, scheduled_end_at, next_poll_at')
      .eq('operational_date', todayCl)
      .not('next_poll_at', 'is', null),
    admin
      .from('attendance_records')
      .select('shift_assignment_id, entry_punch_id, exit_punch_id')
      .eq('operational_date', todayCl),
  ]);

  const metricsList = (metricsRows || []) as Array<{
    metric_date: string;
    api_calls_total: number;
    auth_calls_total: number;
    retry_calls_total: number;
    error_calls_total: number;
    skipped_cycles_count: number;
    skipped_worker_queries_count: number;
  }>;
  const todayMetric = metricsList.find((m) => m.metric_date === todayCl);
  const monthTotals = metricsList.reduce(
    (acc, m) => ({
      apiCallsMonth: acc.apiCallsMonth + Number(m.api_calls_total || 0),
      skippedCyclesMonth: acc.skippedCyclesMonth + Number(m.skipped_cycles_count || 0),
      skippedWorkerQueriesMonth: acc.skippedWorkerQueriesMonth + Number(m.skipped_worker_queries_count || 0),
      retriesMonth: acc.retriesMonth + Number(m.retry_calls_total || 0),
      errorsMonth: acc.errorsMonth + Number(m.error_calls_total || 0),
    }),
    { apiCallsMonth: 0, skippedCyclesMonth: 0, skippedWorkerQueriesMonth: 0, retriesMonth: 0, errorsMonth: 0 }
  );
  const nowMs = Date.now();
  const attByAsg = new Map(
    ((todayAttendanceRows || []) as Array<{ shift_assignment_id: string; entry_punch_id: string | null; exit_punch_id: string | null }>).map(
      (r) => [r.shift_assignment_id, r]
    )
  );
  const pendingWorkersCount = new Set(
    ((pendingPollRows || []) as Array<{
      shift_assignment_id: string;
      personnel_id: string;
      scheduled_start_at: string;
      scheduled_end_at: string;
    }>)
      .filter((r) => {
        const startMs = new Date(r.scheduled_start_at).getTime();
        const endMs = new Date(r.scheduled_end_at).getTime();
        const att = attByAsg.get(r.shift_assignment_id);
        const hasEntry = Boolean(att?.entry_punch_id);
        const hasExit = Boolean(att?.exit_punch_id);
        if (nowMs < startMs) return false;
        if (!hasEntry && nowMs >= startMs) return true;
        if (!hasExit && nowMs >= endMs) return true;
        return false;
      })
      .map((r) => r.personnel_id)
  ).size;

  const monitoring = {
    apiCallsToday: Number(todayMetric?.api_calls_total || 0),
    authCallsToday: Number(todayMetric?.auth_calls_total || 0),
    retriesToday: Number(todayMetric?.retry_calls_total || 0),
    errorsToday: Number(todayMetric?.error_calls_total || 0),
    skippedCyclesToday: Number(todayMetric?.skipped_cycles_count || 0),
    skippedWorkerQueriesToday: Number(todayMetric?.skipped_worker_queries_count || 0),
    ...monthTotals,
    pendingWorkersCount,
    nextScheduledPollAt: settings?.next_scheduled_poll_at || null,
    lastGeneralPollAt: settings?.last_general_poll_at || null,
    lastPunchSyncError: settings?.last_punch_sync_error || null,
  };

  const personById = new Map(
    (personnelRows || []).map((p: { id: string; first_name: string; last_name_father: string; last_name_mother?: string | null; is_active?: boolean }) => [p.id, p])
  );
  const enrichedLinks = (
    (workerLinks || []) as Array<{ personnel_id: string; rut_normalized: string; link_status: string }>
  )
    .map((l) => {
      const p = personById.get(l.personnel_id);
      const fullName = p ? `${p.first_name} ${p.last_name_father}${p.last_name_mother ? ` ${p.last_name_mother}` : ''}`.trim() : null;
      return {
        ...l,
        personnel_name: fullName ? (p?.is_active === false ? `${fullName} (Inactivo)` : fullName) : l.rut_normalized || 'Trabajador sin ficha',
      };
    })
    .sort((a, b) => a.personnel_name.localeCompare(b.personnel_name, 'es'));

  return {
    success: true,
    credsConfigured,
    writesAllowedByEnv: process.env.GEOVICTORIA_ALLOW_WRITES === 'true',
    settings,
    monitoring,
    workerLinks: enrichedLinks,
    shiftMaps: shiftMaps || [],
    timeoffMaps: timeoffMaps || [],
    syncItems: syncItems || [],
    syncRuns: syncRuns || [],
  };
}

export async function testGeoVictoriaConnectionAction() {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  try {
    const client = new GeoVictoriaApiClient();
    const [login, users, shifts, types] = await Promise.all([
      client.getBearerToken(true),
      client.fetchUsersList(),
      client.fetchShiftsList(),
      client.fetchTimeOffTypes(),
    ]);

    return {
      success: Boolean(login.ok && users.ok && shifts.ok && types.ok),
      details: {
        customerApiLogin: { ok: login.ok, status: login.status },
        usersList: { ok: users.ok, status: users.status, count: Array.isArray(users.data) ? users.data.length : 0 },
        shiftsList: { ok: shifts.ok, status: shifts.status, count: Array.isArray(shifts.data) ? shifts.data.length : 0 },
        timeOffTypes: { ok: types.ok, status: types.status, count: Array.isArray(types.data) ? types.data.length : 0 },
      },
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error probando conexión GeoVictoria';
    return { success: false as const, error: msg };
  }
}

export async function saveGeoVictoriaSettingsAction(payload: {
  sync_writes_enabled: boolean;
  punch_import_enabled: boolean;
  alerts_enabled: boolean;
  auto_warning_letters_enabled: boolean;
  worker_attendance_visible: boolean;
  punch_import_interval_minutes: number;
  general_poll_interval_minutes: number;
  daily_reconciliation_days: number;
  max_frequent_retries: number;
  max_api_calls_per_minute: number;
  allow_early_overtime: boolean;
  allow_post_overtime: boolean;
  missing_entry_alert_minutes: number;
  missing_entry_escalate_minutes: number;
  missing_exit_alert_minutes: number;
  daily_report_hour: string;
  tardiness_warning_threshold_minutes: number;
}) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const admin = createAdminClient();
  const { error } = await admin
    .from('geovictoria_integration_settings')
    .update({
      ...payload,
      updated_by: auth.userId,
      updated_at: new Date().toISOString(),
    })
    .eq('id', 1);

  if (error) return { success: false, error: error.message };
  revalidatePath('/settings/geovictoria');
  return { success: true };
}

export async function syncCatalogsAction() {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const res = await syncGeoVictoriaCatalogs(admin, auth.userId);
  revalidatePath('/settings/geovictoria');
  return res;
}

export async function verifyMonthlyRosterAction(
  input: string | { monthKey?: string; startDate?: string; endDate?: string }
) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const period =
    typeof input === 'string'
      ? resolveOperationalPeriod(input)
      : input.startDate && input.endDate
      ? {
          periodStart: input.startDate,
          periodEnd: input.endDate,
          label: `${input.startDate} al ${input.endDate}`,
        }
      : resolveOperationalPeriod(input.monthKey || new Date().toISOString().slice(0, 7));

  if (period.periodStart > period.periodEnd) {
    return { success: false as const, error: 'La fecha de inicio no puede ser posterior a la fecha de término.' };
  }

  const res = await verifyMonthlyRosterAgainstGeoVictoria(admin, period.periodStart, period.periodEnd, auth.userId);
  revalidatePath('/settings/geovictoria');
  return { ...res, period };
}

export async function inspectLeaveInGeoVictoriaAction(leaveId: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  return inspectLeaveInGeoVictoria(admin, leaveId);
}

export async function runControlledSingleLeaveWriteAction(leaveId: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const cleanLeaveId = (leaveId || '').trim();
  if (!cleanLeaveId) return { success: false as const, error: 'Debe indicar el ID de la licencia/ausencia.' };

  const allowedSourceId = process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID?.trim();
  if (allowedSourceId && cleanLeaveId !== allowedSourceId) {
    return {
      success: false as const,
      error: 'El ID indicado no coincide con GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID configurado en el servidor.',
    };
  }

  const admin = createAdminClient();
  const { data: settings } = await admin
    .from('geovictoria_integration_settings')
    .select('sync_writes_enabled')
    .eq('id', 1)
    .maybeSingle();

  if (settings?.sync_writes_enabled !== true || process.env.GEOVICTORIA_ALLOW_WRITES !== 'true') {
    return {
      success: false as const,
      error: 'Las escrituras hacia GeoVictoria están bloqueadas (sync_writes_enabled / GEOVICTORIA_ALLOW_WRITES).',
    };
  }

  try {
    const preFlight = await inspectLeaveInGeoVictoria(admin, cleanLeaveId);
    if (!preFlight.success) {
      return { success: false as const, error: preFlight.error || 'Falló pre-chequeo TimeOff/Get.', preFlight };
    }
    if (preFlight.hasConflict) {
      return {
        success: false as const,
        error: 'Se detectó un permiso superpuesto o conflictivo en GeoVictoria. No se ejecutó escritura.',
        preFlight,
      };
    }

    const enq = await enqueueLeaveGeoVictoriaSync(admin, cleanLeaveId, 'upsert', auth.userId);
    if (!enq.queued) {
      return { success: false as const, error: `No se pudo encolar la licencia (${enq.reason}).`, preFlight };
    }

    const outboxRes = await processGeoVictoriaOutbox(admin, {
      simulationMode: false,
      actorUserId: auth.userId,
      sourceId: cleanLeaveId,
      limit: 1,
    });
    const postFlight = await inspectLeaveInGeoVictoria(admin, cleanLeaveId);

    return {
      success: outboxRes.success && outboxRes.failed === 0,
      preFlight,
      outboxRes,
      postFlight,
      writesReLocked: true,
    };
  } finally {
    await admin
      .from('geovictoria_integration_settings')
      .update({ sync_writes_enabled: false, updated_by: auth.userId, updated_at: new Date().toISOString() })
      .eq('id', 1);
    revalidatePath('/settings/geovictoria');
  }
}

export async function inspectPlanningItemInGeoVictoriaAction(itemOrSourceId: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const cleanId = (itemOrSourceId || '').trim();
  if (!cleanId) return { success: false as const, error: 'Debe indicar el ID del ítem Outbox o source_id de planificación.' };

  const admin = createAdminClient();
  const { data: item, error: itemErr } = await admin
    .from('geovictoria_sync_items')
    .select('id, source_id, operation_type, user_identifier, target_date, payload, status, attempts, http_status, error_message, gv_response')
    .eq('operation_type', 'planning_upsert')
    .or(`id.eq.${cleanId},source_id.eq.${cleanId}`)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (itemErr || !item) {
    return { success: false as const, error: itemErr?.message || 'No se encontró ítem planning_upsert con ese ID.' };
  }

  const d14Start = `${String(item.target_date).replace(/-/g, '')}000000`;
  const d14End = `${String(item.target_date).replace(/-/g, '')}235959`;
  const client = new GeoVictoriaApiClient(undefined, 30);
  const book = await client.fetchAttendanceBook(d14Start, d14End, [item.user_identifier]);
  const userBook = book.data?.Users?.[0] || null;

  return {
    success: book.ok,
    error: book.ok ? undefined : book.error || book.rawPreview || 'Error consultando AttendanceBook',
    item: {
      id: item.id,
      source_id: item.source_id,
      user_identifier: item.user_identifier,
      target_date: item.target_date,
      status: item.status,
      attempts: item.attempts,
      http_status: item.http_status,
      error_message: item.error_message,
      gv_response: item.gv_response,
      payload: item.payload,
    },
    geovictoriaCurrent: userBook?.PlannedInterval || [],
  };
}

export async function runControlledSinglePlanningWriteAction(itemOrSourceId: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };

  const cleanId = (itemOrSourceId || '').trim();
  if (!cleanId) return { success: false as const, error: 'Debe indicar el ID del ítem Outbox o source_id de planificación.' };

  const admin = createAdminClient();
  const { data: item, error: itemErr } = await admin
    .from('geovictoria_sync_items')
    .select('id, source_id, operation_type, user_identifier, target_date, payload, status')
    .eq('operation_type', 'planning_upsert')
    .or(`id.eq.${cleanId},source_id.eq.${cleanId}`)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (itemErr || !item) {
    return { success: false as const, error: itemErr?.message || 'No se encontró ítem planning_upsert con ese ID.' };
  }

  const allowedSourceId = process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID?.trim();
  if (allowedSourceId && item.source_id !== allowedSourceId && item.id !== allowedSourceId) {
    return {
      success: false as const,
      error: 'El ítem indicado no coincide con GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID configurado en el servidor.',
    };
  }

  const { data: settings } = await admin
    .from('geovictoria_integration_settings')
    .select('sync_writes_enabled')
    .eq('id', 1)
    .maybeSingle();

  if (settings?.sync_writes_enabled !== true || process.env.GEOVICTORIA_ALLOW_WRITES !== 'true') {
    return {
      success: false as const,
      error: 'Las escrituras hacia GeoVictoria están bloqueadas (sync_writes_enabled / GEOVICTORIA_ALLOW_WRITES).',
    };
  }

  try {
    const preFlight = await inspectPlanningItemInGeoVictoriaAction(item.id);
    if (!preFlight.success) {
      return { success: false as const, error: preFlight.error || 'Falló pre-chequeo AttendanceBook.', preFlight };
    }

    // Habilita únicamente este ítem puntual para despacho aislado sin alterar los demás ítems fallidos
    await admin
      .from('geovictoria_sync_items')
      .update({ status: 'pending', next_retry_at: null, updated_at: new Date().toISOString() })
      .eq('id', item.id);

    const outboxRes = await processGeoVictoriaOutbox(admin, {
      simulationMode: false,
      actorUserId: auth.userId,
      itemIds: [item.id],
      sourceId: item.source_id,
      limit: 1,
    });
    const postFlight = await inspectPlanningItemInGeoVictoriaAction(item.id);

    return {
      success: outboxRes.success && outboxRes.failed === 0,
      preFlight,
      outboxRes,
      postFlight,
      writesReLocked: true,
    };
  } finally {
    await admin
      .from('geovictoria_integration_settings')
      .update({ sync_writes_enabled: false, updated_by: auth.userId, updated_at: new Date().toISOString() })
      .eq('id', 1);
    revalidatePath('/settings/geovictoria');
  }
}

export async function classifyFailedPlanningDateAction(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const cleanDate = (date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return { success: false as const, error: 'Debe indicar una fecha válida (YYYY-MM-DD).' };
  }
  const admin = createAdminClient();
  return classifyFailedPlanningItemsForDate(admin, cleanDate);
}

export async function markNonPendingPlanningItemsSkippedAction(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const cleanDate = (date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return { success: false as const, error: 'Debe indicar una fecha válida (YYYY-MM-DD).' };
  }
  const admin = createAdminClient();
  const classified = await classifyFailedPlanningItemsForDate(admin, cleanDate);
  if (!classified.success) {
    return { success: false as const, error: classified.error || 'No se pudo clasificar los ítems.' };
  }

  const skipIds = classified.items
    .filter((i) => i.classification === 'already_matches' || i.classification === 'obsolete')
    .map((i) => i.itemId);

  if (skipIds.length > 0) {
    const { error } = await admin
      .from('geovictoria_sync_items')
      .update({
        status: 'skipped_unchanged',
        next_retry_at: null,
        error_message: null,
        gv_response: { closed_by_classification: true, date: cleanDate },
        confirmed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .in('id', skipIds)
      .eq('status', 'failed');
    if (error) return { success: false as const, error: error.message };
  }

  revalidatePath('/settings/geovictoria');
  return { success: true as const, skippedCount: skipIds.length, classified };
}

export async function recoverPendingPlanningItemsAction(date: string) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const cleanDate = (date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    return { success: false as const, error: 'Debe indicar una fecha válida (YYYY-MM-DD).' };
  }

  const allowedSourceId = process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID?.trim();
  if (allowedSourceId) {
    return {
      success: false as const,
      error: 'Retire GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID del servidor antes de ejecutar la recuperación por lotes.',
    };
  }

  const admin = createAdminClient();
  const { data: settings } = await admin
    .from('geovictoria_integration_settings')
    .select('sync_writes_enabled')
    .eq('id', 1)
    .maybeSingle();

  if (settings?.sync_writes_enabled !== true || process.env.GEOVICTORIA_ALLOW_WRITES !== 'true') {
    return {
      success: false as const,
      error: 'Las escrituras hacia GeoVictoria están bloqueadas (sync_writes_enabled / GEOVICTORIA_ALLOW_WRITES).',
    };
  }

  try {
    const classified = await classifyFailedPlanningItemsForDate(admin, cleanDate);
    if (!classified.success) {
      return { success: false as const, error: classified.error || 'No se pudo clasificar los ítems fallidos.' };
    }

    const pendingIds = classified.items
      .filter((i) => i.classification === 'pending_real_change')
      .map((i) => i.itemId);

    if (pendingIds.length === 0) {
      return {
        success: true as const,
        dispatched: 0,
        classified,
        outboxRes: null,
        writesReLocked: true,
      };
    }

    await admin
      .from('geovictoria_sync_items')
      .update({ status: 'pending', next_retry_at: null, updated_at: new Date().toISOString() })
      .in('id', pendingIds)
      .eq('status', 'failed');

    const outboxRes = await processGeoVictoriaOutbox(admin, {
      simulationMode: false,
      actorUserId: auth.userId,
      itemIds: pendingIds,
      limit: pendingIds.length,
    });

    return {
      success: outboxRes.success && outboxRes.failed === 0,
      dispatched: pendingIds.length,
      classified,
      outboxRes,
      writesReLocked: true,
    };
  } finally {
    await admin
      .from('geovictoria_integration_settings')
      .update({ sync_writes_enabled: false, updated_by: auth.userId, updated_at: new Date().toISOString() })
      .eq('id', 1);
    revalidatePath('/settings/geovictoria');
  }
}

export async function processOutboxAction(simulationMode: boolean) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const res = await processGeoVictoriaOutbox(admin, { simulationMode, actorUserId: auth.userId });
  revalidatePath('/settings/geovictoria');
  return res;
}

export async function retryFailedSyncItemsAction() {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const { error } = await admin
    .from('geovictoria_sync_items')
    .update({ status: 'pending', next_retry_at: null, updated_at: new Date().toISOString() })
    .eq('status', 'failed');
  if (error) return { success: false, error: error.message };
  revalidatePath('/settings/geovictoria');
  return { success: true };
}

export async function runManualPunchImportAction(daysBack = 2) {
  const auth = await requireActionAuth({ roles: ['ADMIN'] });
  if (!auth.ok) return { success: false as const, error: auth.error };
  const admin = createAdminClient();
  const end = new Date();
  const start = new Date(end.getTime() - Math.max(1, Math.min(30, daysBack)) * 24 * 60 * 60 * 1000);
  const importRes = await importGeoVictoriaPunches(admin, { startDate: start, endDate: end, actorUserId: auth.userId });
  let alertsRes = null;
  if (importRes.success) {
    alertsRes = await evaluateAndDispatchAttendanceAlerts(admin, { now: end });
  }
  revalidatePath('/settings/geovictoria');
  revalidatePath('/attendance');
  return { ...importRes, alerts: alertsRes, today: getCurrentChileDateStr(end) };
}
