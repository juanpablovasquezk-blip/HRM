import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { addDays, eachDayOfInterval, format, parseISO } from 'date-fns';
import {
  GeoVictoriaApiClient,
  formatGeoVictoriaTimestamp,
  normalizeGeoVictoriaIdentifier,
  type GeoVictoriaApiCallMeta,
  type GeoVictoriaPunchRaw,
} from './api-client';
import { evaluateAssignmentPollNeed } from './smart-polling';
import { GEOVICTORIA_LEAVE_CATALOG, GEOVICTORIA_ROSTER_CODES } from './catalog';
import { computeRosterExportHash } from './export-utils';
import {
  calculateOperationalAttendance,
  classifyPunchModality,
  type CandidatePunch,
  type PunchModality,
} from '@/lib/attendance/calculator';
import { getCurrentChileDateStr, parseGeoVictoriaDateTime } from '@/lib/attendance/operational-period';
import { isFreeDayRequest } from '@/lib/leaves/leave-overlap';

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function formatUnknownError(err: unknown, fallback = 'Error interno en sincronización GeoVictoria'): string {
  if (err instanceof Error) {
    return err.message || fallback;
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const msg = typeof rec.message === 'string' ? rec.message.trim() : '';
    const code = typeof rec.code === 'string' || typeof rec.code === 'number' ? String(rec.code).trim() : '';
    const details = typeof rec.details === 'string' ? rec.details.trim() : '';
    const hint = typeof rec.hint === 'string' ? rec.hint.trim() : '';
    if (msg) {
      const prefix = code ? `[${code}] ` : '';
      const extra = [details, hint].filter(Boolean).join(' | ');
      return extra ? `${prefix}${msg} (${extra})` : `${prefix}${msg}`;
    }
    try {
      const serialized = JSON.stringify(err);
      if (serialized && serialized !== '{}') return serialized.slice(0, 500);
    } catch {
      // ignore
    }
  }
  if (typeof err === 'string' && err.trim()) return err.trim();
  return fallback;
}

function createApiMetricsCollector(supabase: SupabaseClient) {
  const counts = { api: 0, auth: 0, retry: 0, error: 0 };
  const onApiCall = (meta: GeoVictoriaApiCallMeta) => {
    counts.api += 1;
    if (meta.isAuth) counts.auth += 1;
    if (meta.isRetry) counts.retry += 1;
    if (!meta.ok) counts.error += 1;
  };
  const flush = async (extraSkippedCycles = 0, extraSkippedWorkers = 0, extraErrors = 0) => {
    if (
      counts.api === 0 &&
      extraSkippedCycles === 0 &&
      extraSkippedWorkers === 0 &&
      extraErrors === 0
    ) {
      return;
    }
    const todayCl = getCurrentChileDateStr();
    await supabase
      .rpc('increment_geovictoria_api_metrics', {
        p_metric_date: todayCl,
        p_api_calls: counts.api,
        p_auth_calls: counts.auth,
        p_retry_calls: counts.retry,
        p_error_calls: counts.error + extraErrors,
        p_skipped_cycles: extraSkippedCycles,
        p_skipped_worker_queries: extraSkippedWorkers,
      })
      .then(() => undefined, () => undefined);
  };
  return { onApiCall, flush, counts };
}

function getBackoffMinutes(attempts: number): number {
  const schedule = [1, 2, 10, 30, 60];
  return schedule[Math.min(Math.max(0, attempts - 1), schedule.length - 1)];
}

export function buildPunchFingerprint(userIdentifier: string, punch: GeoVictoriaPunchRaw): string {
  if (punch.PunchId !== undefined && punch.PunchId !== null && String(punch.PunchId).trim() !== '') {
    return `gv_id:${String(punch.PunchId).trim()}`;
  }
  return `gv_fp:${sha256(`${userIdentifier}|${punch.Date || ''}|${punch.Type || ''}|${punch.Origin || ''}|${punch.BoxSn || ''}`)}`;
}

function normalizePunchType(raw: string | undefined): 'entry' | 'exit' {
  const norm = (raw || '').trim().toLowerCase();
  if (norm.includes('salida') || norm === 'exit' || norm === 'out') return 'exit';
  return 'entry';
}

function normalizeCatalogMatchText(value: string | null | undefined): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

export async function syncGeoVictoriaCatalogs(supabase: SupabaseClient, actorUserId?: string | null) {
  const startedAt = new Date().toISOString();
  const { data: runRow } = await supabase
    .from('geovictoria_sync_runs')
    .insert({ run_type: 'catalog_sync', status: 'running', triggered_by: actorUserId || null, started_at: startedAt })
    .select('id')
    .single();

  const metrics = createApiMetricsCollector(supabase);

  try {
    const client = new GeoVictoriaApiClient(undefined, 30, metrics.onApiCall);
    const [usersRes, shiftsRes, typesRes] = await Promise.all([
      client.fetchUsersList(),
      client.fetchShiftsList(),
      client.fetchTimeOffTypes(),
    ]);

    if (!usersRes.ok || !shiftsRes.ok || !typesRes.ok) {
      const errMsg = [
        !usersRes.ok ? `User/List(${usersRes.status})` : null,
        !shiftsRes.ok ? `Shift/List(${shiftsRes.status})` : null,
        !typesRes.ok ? `TimeOff/GetTypes(${typesRes.status})` : null,
      ]
        .filter(Boolean)
        .join(', ');
      throw new Error(`Error consultando catálogos GeoVictoria: ${errMsg}`);
    }

    const gvUsers = Array.isArray(usersRes.data) ? usersRes.data : [];
    const gvShifts = Array.isArray(shiftsRes.data) ? shiftsRes.data : [];
    const gvTypes = Array.isArray(typesRes.data) ? typesRes.data : [];

    const { data: hrmPersonnel } = await supabase
      .from('personnel')
      .select('id, rut, is_active');

    const allPersonnel = (hrmPersonnel || []) as Array<{ id: string; rut: string; is_active: boolean }>;
    const activePersonnel = allPersonnel.filter((p) => p.is_active);
    const inactiveIds = allPersonnel.filter((p) => !p.is_active).map((p) => p.id);

    const gvByIdent = new Map<string, (typeof gvUsers)[number]>();
    for (const u of gvUsers) {
      const ident = normalizeGeoVictoriaIdentifier(u.Identifier);
      if (ident) gvByIdent.set(ident, u);
    }

    const workerLinks = activePersonnel.map((p) => {
      const rutNorm = normalizeGeoVictoriaIdentifier(p.rut);
      const gvMatch = rutNorm ? gvByIdent.get(rutNorm) : undefined;
      const gvEnabled =
        gvMatch === undefined
          ? null
          : gvMatch.Enabled === 1 || gvMatch.Enabled === true || String(gvMatch.Enabled).toLowerCase() === 'true';

      let linkStatus: 'linked' | 'missing_in_gv' | 'inactive_in_gv' | 'rut_mismatch' = 'linked';
      if (!rutNorm) linkStatus = 'rut_mismatch';
      else if (!gvMatch) linkStatus = 'missing_in_gv';
      else if (gvEnabled === false) linkStatus = 'inactive_in_gv';

      return {
        personnel_id: p.id,
        rut_normalized: rutNorm,
        gv_user_id: gvMatch?.Id !== undefined ? String(gvMatch.Id) : null,
        gv_identifier: gvMatch?.Identifier ? String(gvMatch.Identifier) : null,
        gv_enabled: gvEnabled,
        gv_group_description: typeof gvMatch?.GroupIdentifier === 'string' ? gvMatch.GroupIdentifier : null,
        link_status: linkStatus,
        last_checked_at: new Date().toISOString(),
      };
    });

    if (workerLinks.length > 0) {
      const { error: linkErr } = await supabase
        .from('geovictoria_worker_links')
        .upsert(workerLinks, { onConflict: 'personnel_id' });
      if (linkErr) throw linkErr;
    }

    if (inactiveIds.length > 0) {
      await supabase
        .from('geovictoria_worker_links')
        .delete()
        .in('personnel_id', inactiveIds);
    }

    const { data: hrmShifts } = await supabase.from('shifts').select('id, geov, name');
    const shiftIdByGeov = new Map<string, string>();
    for (const hs of (hrmShifts || []) as Array<{ id: string; geov: number | null }>) {
      if (hs.geov !== null && hs.geov !== undefined) {
        shiftIdByGeov.set(String(hs.geov), hs.id);
      }
    }

    const shiftMaps = gvShifts
      .filter((s) => s.EXTERNAL_SHIFT_ID !== undefined && s.EXTERNAL_SHIFT_ID !== null && s.ID_SHIFT)
      .map((s) => {
        const ext = String(s.EXTERNAL_SHIFT_ID).trim();
        return {
          shift_id: shiftIdByGeov.get(ext) || null,
          external_shift_id: ext,
          gv_shift_id: String(s.ID_SHIFT),
          gv_description: s.DESCRIPTION ? String(s.DESCRIPTION) : null,
          start_hour: s.START_HOUR ? String(s.START_HOUR) : null,
          end_hour: s.END_HOUR ? String(s.END_HOUR) : null,
          break_minutes: Number(s.BREAK_MINUTES || 0) || 0,
          last_synced_at: new Date().toISOString(),
        };
      });

    if (shiftMaps.length > 0) {
      const { error: shiftErr } = await supabase
        .from('geovictoria_shift_maps')
        .upsert(shiftMaps, { onConflict: 'external_shift_id' });
      if (shiftErr) throw shiftErr;
    }

    const timeoffMaps = GEOVICTORIA_LEAVE_CATALOG.map((entry) => {
      const targetLabel = normalizeCatalogMatchText(entry.label);
      const matched = gvTypes.find((t) => {
        const desc = normalizeCatalogMatchText(t.TranslatedDescription || t.Description);
        if (!desc) return false;
        if (entry.key === 'vacation') return desc.includes('VACACION');
        if (entry.key === 'sick') return desc.includes('LICENCIA');
        if (entry.key === 'operational_leave_paid') return desc.includes('CON GOCE');
        if (entry.key === 'unpaid_leave') return desc.includes('SIN GOCE');
        return desc.includes(targetLabel);
      });

      return {
        hrm_leave_key: entry.key,
        geov_code: entry.code,
        gv_timeoff_type_id: matched?.Id ? String(matched.Id) : null,
        gv_description: matched ? String(matched.TranslatedDescription || matched.Description || '') : null,
        is_payable: matched?.IsPayable ?? null,
        last_synced_at: new Date().toISOString(),
      };
    });

    const { error: toErr } = await supabase
      .from('geovictoria_timeoff_type_maps')
      .upsert(timeoffMaps, { onConflict: 'hrm_leave_key' });
    if (toErr) throw toErr;

    const linkedCount = workerLinks.filter((w) => w.link_status === 'linked').length;
    const summary = {
      gvUsersCount: gvUsers.length,
      linkedWorkers: linkedCount,
      unlinkedWorkers: workerLinks.length - linkedCount,
      mappedShifts: shiftMaps.length,
      mappedTimeOffTypes: timeoffMaps.filter((t) => Boolean(t.gv_timeoff_type_id)).length,
    };

    if (runRow?.id) {
      await supabase
        .from('geovictoria_sync_runs')
        .update({
          status: 'success',
          records_fetched: gvUsers.length + gvShifts.length + gvTypes.length,
          records_updated: workerLinks.length + shiftMaps.length + timeoffMaps.length,
          details: summary,
          finished_at: new Date().toISOString(),
        })
        .eq('id', runRow.id);
    }

    return { success: true as const, summary };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error desconocido en sincronización de catálogos';
    if (runRow?.id) {
      await supabase
        .from('geovictoria_sync_runs')
        .update({
          status: 'failed',
          error_message: msg,
          finished_at: new Date().toISOString(),
        })
        .eq('id', runRow.id);
    } else {
      await supabase.from('geovictoria_sync_runs').insert({
        run_type: 'catalog_sync',
        status: 'failed',
        error_message: msg,
        triggered_by: actorUserId || null,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      });
    }
    return { success: false as const, error: msg };
  } finally {
    await metrics.flush();
  }
}

export interface MonthlyVerificationDiscrepancy {
  userIdentifier: string;
  personnelName: string;
  date: string;
  hrmShiftCode: string;
  hrmLeaveLabel?: string | null;
  gvShiftDisplay: string;
  gvTimeOffDisplay?: string | null;
  category?:
    | 'missing_gv_day'
    | 'missing_permission'
    | 'incorrect_permission'
    | 'unexpected_permission'
    | 'shift_mismatch'
    | 'operational_leave_shift_mismatch';
  reason: string;
}

function mapHrmLeaveTypeToGvKey(leaveType: string | null | undefined): string {
  const norm = String(leaveType || '').trim().toLowerCase();
  if (norm === 'vacation') return 'vacation';
  if (norm === 'sick') return 'sick';
  if (norm === 'personal' || norm === 'administrative') return 'administrative';
  if (norm === 'unpaid' || norm === 'unpaid_leave') return 'unpaid_leave';
  if (norm === 'bereavement') return 'bereavement';
  if (norm === 'training') return 'training';
  if (norm === 'union') return 'union';
  if (norm === 'meeting') return 'meeting';
  if (norm === 'accident') return 'accident';
  if (norm === 'compensation') return 'compensation';
  if (norm === 'nursing') return 'nursing';
  return 'other';
}

export async function verifyMonthlyRosterAgainstGeoVictoria(
  supabase: SupabaseClient,
  startDate: string,
  endDate: string,
  actorUserId?: string | null
): Promise<{
  success: boolean;
  checkedDays?: number;
  matches?: number;
  discrepancies?: MonthlyVerificationDiscrepancy[];
  error?: string;
}> {
  const { data: runRow } = await supabase
    .from('geovictoria_sync_runs')
    .insert({
      run_type: 'monthly_verify',
      status: 'running',
      period_start: `${startDate}T00:00:00Z`,
      period_end: `${endDate}T23:59:59Z`,
      triggered_by: actorUserId || null,
    })
    .select('id')
    .single();

  const metrics = createApiMetricsCollector(supabase);

  try {
    const client = new GeoVictoriaApiClient(undefined, 30, metrics.onApiCall);
    const [
      { data: links },
      { data: personnelRows },
      { data: shiftMaps },
      { data: timeOffMaps },
      { data: assignments },
      { data: approvedLeaves },
    ] = await Promise.all([
      supabase.from('geovictoria_worker_links').select('personnel_id, rut_normalized, link_status'),
      supabase.from('personnel').select('id, first_name, last_name_father, rut').eq('is_active', true),
      supabase.from('geovictoria_shift_maps').select('shift_id, external_shift_id, gv_shift_id, gv_description'),
      supabase
        .from('geovictoria_timeoff_type_maps')
        .select('hrm_leave_key, geov_code, gv_timeoff_type_id, gv_description'),
      supabase
        .from('shift_assignments')
        .select('id, personnel_id, date, shift_id, status, is_published, is_extra, operational_leave_paid, shift:shifts(id, name, geov)')
        .gte('date', startDate)
        .lte('date', endDate)
        .eq('is_published', true)
        .eq('is_extra', false),
      supabase
        .from('leaves')
        .select('id, personnel_id, type, reason, start_date, end_date, status')
        .eq('status', 'approved')
        .lte('start_date', endDate)
        .gte('end_date', startDate),
    ]);

    type PersonLite = { id: string; first_name: string; last_name_father: string; rut: string };
    type LinkLite = { personnel_id: string; rut_normalized: string; link_status: string };
    type ShiftMapLite = { shift_id: string | null; external_shift_id: string; gv_shift_id: string };
    type TimeOffMapLite = {
      hrm_leave_key: string;
      geov_code: number;
      gv_timeoff_type_id: string;
      gv_description: string;
    };
    type LeaveLite = { id: string; personnel_id: string; type: string; reason?: string | null; start_date: string; end_date: string };
    type AsgLite = {
      id: string;
      personnel_id: string;
      date: string;
      status: string;
      operational_leave_paid: boolean | null;
      shift: { id?: string; name?: string; geov?: number | null } | Array<{ id?: string; name?: string; geov?: number | null }> | null;
    };

    const personMap = new Map(((personnelRows || []) as PersonLite[]).map((p) => [p.id, p]));
    const linkByPerson = new Map(((links || []) as LinkLite[]).map((l) => [l.personnel_id, l]));
    const gvShiftById = new Map(((shiftMaps || []) as ShiftMapLite[]).map((m) => [m.gv_shift_id, m]));
    const toMapByKey = new Map(((timeOffMaps || []) as TimeOffMapLite[]).map((m) => [m.hrm_leave_key, m]));
    const toMapByGvId = new Map(((timeOffMaps || []) as TimeOffMapLite[]).map((m) => [m.gv_timeoff_type_id, m]));

    const userIds: string[] = [];
    const personByRut = new Map<string, PersonLite>();
    for (const p of (personnelRows || []) as PersonLite[]) {
      const link = linkByPerson.get(p.id);
      const ident = link?.rut_normalized || normalizeGeoVictoriaIdentifier(p.rut);
      if (ident && (!link || link.link_status === 'linked')) {
        userIds.push(ident);
        personByRut.set(ident, p);
      }
    }

    const from14 = `${startDate.replace(/-/g, '')}000000`;
    const to14 = `${endDate.replace(/-/g, '')}235959`;

    const gvIntervals = new Map<
      string,
      {
        shiftIds: string[];
        shiftDisplay: string;
        timeOffs: Array<{ typeId: string; description: string; starts?: string; ends?: string }>;
        timeOffDisplay: string;
      }
    >();
    for (let i = 0; i < userIds.length; i += 10) {
      const batch = userIds.slice(i, i + 10);
      const res = await client.fetchAttendanceBook(from14, to14, batch);
      if (!res.ok) {
        throw new Error(`Error consultando attendancebook (${res.status}): ${res.error || res.rawPreview}`);
      }
      for (const u of res.data?.Users || []) {
        const ident = normalizeGeoVictoriaIdentifier(u.Identifier);
        for (const iv of u.PlannedInterval || []) {
          const rawDate = String(iv.Date || '');
          const isoDate = /^\d{8}/.test(rawDate)
            ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
            : rawDate.slice(0, 10);
          if (!isoDate) continue;
          const shifts = Array.isArray(iv.Shifts) ? iv.Shifts : [];
          const timeOffsRaw = Array.isArray(iv.TimeOffs) ? iv.TimeOffs : [];
          const timeOffs = timeOffsRaw.map((t) => ({
            typeId: String(t.TimeOffTypeId || t.Id || '').trim(),
            description: String(t.TimeOffTypeDescription || t.Description || t.TimeOffTypeId || 'Permiso').trim(),
            starts: t.Starts,
            ends: t.Ends,
          }));
          gvIntervals.set(`${ident}|${isoDate}`, {
            shiftIds: shifts.map((s) => String(s.Id || '')).filter(Boolean),
            shiftDisplay: shifts.map((s) => s.ShiftDisplay || s.Id || '').join(', ') || 'Sin turno',
            timeOffs,
            timeOffDisplay: timeOffs.map((t) => t.description).join(', ') || 'Sin permiso',
          });
        }
      }
    }

    const hrmByKey = new Map<string, AsgLite>();
    for (const a of (assignments || []) as unknown as AsgLite[]) {
      const p = personMap.get(a.personnel_id);
      if (!p) continue;
      const ident = normalizeGeoVictoriaIdentifier(p.rut);
      if (!ident) continue;
      hrmByKey.set(`${ident}|${a.date}`, a);
    }

    const hrmLeaveByKey = new Map<string, LeaveLite>();
    const freeDayKeys = new Set<string>();
    const rangeStart = parseISO(startDate);
    const rangeEnd = parseISO(endDate);
    for (const lv of (approvedLeaves || []) as LeaveLite[]) {
      const p = personMap.get(lv.personnel_id);
      if (!p) continue;
      const ident = normalizeGeoVictoriaIdentifier(p.rut);
      if (!ident) continue;
      const lvStart = parseISO(lv.start_date) < rangeStart ? rangeStart : parseISO(lv.start_date);
      const lvEnd = parseISO(lv.end_date) > rangeEnd ? rangeEnd : parseISO(lv.end_date);
      if (lvStart > lvEnd) continue;
      const isFreeReq = isFreeDayRequest(lv);
      for (const d of eachDayOfInterval({ start: lvStart, end: lvEnd })) {
        const key = `${ident}|${format(d, 'yyyy-MM-dd')}`;
        if (isFreeReq) {
          freeDayKeys.add(key);
        } else {
          hrmLeaveByKey.set(key, lv);
        }
      }
    }

    const allKeys = new Set<string>([...hrmByKey.keys(), ...hrmLeaveByKey.keys(), ...freeDayKeys]);
    const discrepancies: MonthlyVerificationDiscrepancy[] = [];
    let checkedDays = 0;
    let matches = 0;

    for (const key of allKeys) {
      checkedDays++;
      const [ident, date] = key.split('|');
      const p = personByRut.get(ident);
      const personnelName = p ? `${p.first_name} ${p.last_name_father}` : ident;
      const asg = hrmByKey.get(key);
      const approvedLeave = hrmLeaveByKey.get(key);
      const shiftObj = asg ? (Array.isArray(asg.shift) ? asg.shift[0] : asg.shift) : null;

      const isOpPaidLeave = Boolean(asg && asg.operational_leave_paid && asg.status !== 'cancelled');
      const isCancelledByLeave = Boolean(asg && asg.status === 'cancelled' && approvedLeave);
      const isOrdinaryCancel = Boolean(asg && asg.status === 'cancelled' && !approvedLeave);

      const baseCode = asg
        ? isOrdinaryCancel
          ? String(GEOVICTORIA_ROSTER_CODES.DAY_OFF)
          : String(shiftObj?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF)
        : String(GEOVICTORIA_ROSTER_CODES.DAY_OFF);

      const expectedLeaveKey = isOpPaidLeave
        ? 'operational_leave_paid'
        : approvedLeave
        ? mapHrmLeaveTypeToGvKey(approvedLeave.type)
        : null;
      const expectedToMap = expectedLeaveKey ? toMapByKey.get(expectedLeaveKey) : undefined;
      const hrmLeaveLabel = isOpPaidLeave
        ? 'Permiso con Goce (-12)'
        : approvedLeave
        ? `${expectedToMap?.gv_description || approvedLeave.type} (${expectedToMap?.geov_code ?? ''})`.trim()
        : null;

      const gvDay = gvIntervals.get(key);
      if (!gvDay) {
        discrepancies.push({
          userIdentifier: ident,
          personnelName,
          date,
          hrmShiftCode: baseCode,
          hrmLeaveLabel,
          gvShiftDisplay: 'Sin registro en GeoVictoria',
          gvTimeOffDisplay: null,
          category: 'missing_gv_day',
          reason: 'Día publicado o con ausencia en HRM no presente en AttendanceBook de GeoVictoria',
        });
        continue;
      }

      const isGvDayOff =
        gvDay.shiftIds.length === 0 ||
        gvDay.shiftDisplay.trim().toLowerCase() === 'break' ||
        gvDay.shiftIds.some((gvId) => String(gvShiftById.get(gvId)?.external_shift_id) === '-1');

      const baseShiftMatches = asg
        ? gvDay.shiftIds.some((gvId) => {
            const mapped = gvShiftById.get(gvId);
            return mapped && String(mapped.external_shift_id) === baseCode;
          }) || (baseCode === '-1' && isGvDayOff)
        : freeDayKeys.has(key)
        ? isGvDayOff
        : true;

      if (expectedToMap) {
        const hasAnyTimeOff = gvDay.timeOffs.length > 0;
        const matchedTimeOff = gvDay.timeOffs.some((t) => {
          if (t.typeId && t.typeId === expectedToMap.gv_timeoff_type_id) return true;
          const mapped = t.typeId ? toMapByGvId.get(t.typeId) : undefined;
          if (mapped && mapped.hrm_leave_key === expectedToMap.hrm_leave_key) return true;
          return t.description.toLowerCase() === expectedToMap.gv_description.toLowerCase();
        });

        if (!hasAnyTimeOff) {
          discrepancies.push({
            userIdentifier: ident,
            personnelName,
            date,
            hrmShiftCode: baseCode,
            hrmLeaveLabel,
            gvShiftDisplay: gvDay.shiftDisplay,
            gvTimeOffDisplay: gvDay.timeOffDisplay,
            category: 'missing_permission',
            reason: isOpPaidLeave
              ? `Permiso operacional pagado (-12) faltante en GeoVictoria (turno base en GV: ${gvDay.shiftDisplay})`
              : `Permiso faltante en GeoVictoria: HRM registra ${hrmLeaveLabel} (${approvedLeave?.start_date} a ${approvedLeave?.end_date}), pero GeoVictoria no tiene permiso cargado`,
          });
          continue;
        }

        if (!matchedTimeOff) {
          discrepancies.push({
            userIdentifier: ident,
            personnelName,
            date,
            hrmShiftCode: baseCode,
            hrmLeaveLabel,
            gvShiftDisplay: gvDay.shiftDisplay,
            gvTimeOffDisplay: gvDay.timeOffDisplay,
            category: 'incorrect_permission',
            reason: `Permiso incorrecto en GeoVictoria: HRM espera ${hrmLeaveLabel}, pero GeoVictoria registra "${gvDay.timeOffDisplay}"`,
          });
          continue;
        }

        if (isOpPaidLeave && !baseShiftMatches) {
          discrepancies.push({
            userIdentifier: ident,
            personnelName,
            date,
            hrmShiftCode: baseCode,
            hrmLeaveLabel,
            gvShiftDisplay: gvDay.shiftDisplay,
            gvTimeOffDisplay: gvDay.timeOffDisplay,
            category: 'operational_leave_shift_mismatch',
            reason: `Permiso -12 presente en GeoVictoria, pero el turno original (${baseCode}) no se conservó (GV muestra: ${gvDay.shiftDisplay})`,
          });
          continue;
        }

        if (!baseShiftMatches) {
          discrepancies.push({
            userIdentifier: ident,
            personnelName,
            date,
            hrmShiftCode: baseCode,
            hrmLeaveLabel,
            gvShiftDisplay: gvDay.shiftDisplay,
            gvTimeOffDisplay: gvDay.timeOffDisplay,
            category: 'shift_mismatch',
            reason: isCancelledByLeave
              ? `Permiso ${hrmLeaveLabel} coincide en GeoVictoria, pero el horario base difiere (HRM: ${shiftObj?.name || baseCode} vs GV: ${gvDay.shiftDisplay})`
              : `Permiso coincide, pero el turno base difiere (HRM: ${baseCode} vs GV: ${gvDay.shiftDisplay})`,
          });
          continue;
        }

        matches++;
        continue;
      }

      if (gvDay.timeOffs.length > 0) {
        discrepancies.push({
          userIdentifier: ident,
          personnelName,
          date,
          hrmShiftCode: baseCode,
          hrmLeaveLabel: null,
          gvShiftDisplay: gvDay.shiftDisplay,
          gvTimeOffDisplay: gvDay.timeOffDisplay,
          category: 'unexpected_permission',
          reason: `GeoVictoria registra permiso "${gvDay.timeOffDisplay}" sin licencia, vacaciones ni permiso aprobado equivalente en HRM`,
        });
        continue;
      }

      if (baseShiftMatches) {
        matches++;
      } else {
        discrepancies.push({
          userIdentifier: ident,
          personnelName,
          date,
          hrmShiftCode: baseCode,
          hrmLeaveLabel: null,
          gvShiftDisplay: gvDay.shiftDisplay,
          gvTimeOffDisplay: gvDay.timeOffDisplay,
          category: 'shift_mismatch',
          reason: isOrdinaryCancel
            ? `Cancelación ordinaria en HRM (-1) no reflejada en GeoVictoria (GV muestra: ${gvDay.shiftDisplay})`
            : `Diferencia real de horario: HRM programa turno ${shiftObj?.name || baseCode} y GeoVictoria refleja ${gvDay.shiftDisplay}`,
        });
      }
    }

    if (runRow?.id) {
      await supabase
        .from('geovictoria_sync_runs')
        .update({
          status: discrepancies.length > 0 ? 'partial' : 'success',
          records_fetched: checkedDays,
          discrepancies_count: discrepancies.length,
          details: { checkedDays, matches, discrepancies: discrepancies.slice(0, 100) },
          finished_at: new Date().toISOString(),
        })
        .eq('id', runRow.id);
    }

    return { success: true, checkedDays, matches, discrepancies };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error en verificación mensual';
    if (runRow?.id) {
      await supabase
        .from('geovictoria_sync_runs')
        .update({
          status: 'failed',
          error_message: msg,
          finished_at: new Date().toISOString(),
        })
        .eq('id', runRow.id);
    } else {
      await supabase.from('geovictoria_sync_runs').insert({
        run_type: 'monthly_verify',
        status: 'failed',
        error_message: msg,
        triggered_by: actorUserId || null,
        finished_at: new Date().toISOString(),
      });
    }
    return { success: false, error: msg };
  } finally {
    await metrics.flush();
  }
}

export async function enqueueGeoVictoriaSyncItem(
  supabase: SupabaseClient,
  input: {
    operationType: 'planning_upsert' | 'timeoff_upsert' | 'timeoff_delete';
    sourceTable: string;
    sourceId: string;
    personnelId: string;
    userIdentifier: string;
    targetDate: string;
    payload: Record<string, unknown>;
    actorUserId?: string | null;
  }
): Promise<{ queued: boolean; reason?: string }> {
  try {
    const cleanIdent = normalizeGeoVictoriaIdentifier(input.userIdentifier);
    if (!cleanIdent) return { queued: false, reason: 'missing_rut' };

    const payloadJson = JSON.stringify(input.payload);
    const payloadHash = sha256(payloadJson);
    const nowIso = new Date().toISOString();

    // Verificar último estado registrado para (personnel_id, target_date, operation_type) y soportar A -> B -> A
    const { data: latestRows } = await supabase
      .from('geovictoria_sync_items')
      .select('id, payload_hash, status')
      .eq('personnel_id', input.personnelId)
      .eq('target_date', input.targetDate)
      .eq('operation_type', input.operationType)
      .order('created_at', { ascending: false })
      .limit(1);

    const latest = latestRows?.[0] as { id: string; payload_hash: string; status: string } | undefined;
    if (
      latest &&
      latest.payload_hash === payloadHash &&
      ['pending', 'queued', 'sent', 'confirmed', 'simulated'].includes(latest.status)
    ) {
      return { queued: false, reason: 'duplicate_idempotency' };
    }

    // Reemplazar ítems pendientes/fallidos obsoletos del mismo trabajador/fecha/operación conservando su historial
    await supabase
      .from('geovictoria_sync_items')
      .update({
        status: 'skipped_unchanged',
        error_message: 'Reemplazado por publicación más reciente',
        updated_at: nowIso,
      })
      .eq('personnel_id', input.personnelId)
      .eq('target_date', input.targetDate)
      .eq('operation_type', input.operationType)
      .in('status', ['pending', 'queued', 'failed'])
      .neq('payload_hash', payloadHash);

    const baseKey = sha256(
      `${input.operationType}|${input.sourceId}|${cleanIdent}|${input.targetDate}|${payloadHash}`
    );
    const { data: sameHashRows } = await supabase
      .from('geovictoria_sync_items')
      .select('id')
      .eq('personnel_id', input.personnelId)
      .eq('target_date', input.targetDate)
      .eq('operation_type', input.operationType)
      .eq('payload_hash', payloadHash);

    const seq = sameHashRows?.length || 0;
    const idempotencyKey =
      seq === 0
        ? baseKey
        : sha256(`${input.operationType}|${input.sourceId}|${cleanIdent}|${input.targetDate}|${payloadHash}|v${seq + 1}`);

    const { error } = await supabase.from('geovictoria_sync_items').insert({
      operation_type: input.operationType,
      source_table: input.sourceTable,
      source_id: input.sourceId,
      personnel_id: input.personnelId,
      user_identifier: cleanIdent,
      target_date: input.targetDate,
      idempotency_key: idempotencyKey,
      payload: input.payload,
      payload_hash: payloadHash,
      status: 'pending',
      created_by: input.actorUserId || null,
    });

    if (error) {
      console.warn('[enqueueGeoVictoriaSyncItem] No se pudo encolar:', error.message);
      return { queued: false, reason: error.message };
    }

    return { queued: true };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error desconocido';
    console.warn('[enqueueGeoVictoriaSyncItem] Excepción no bloqueante:', msg);
    return { queued: false, reason: msg };
  }
}

export interface GeoVictoriaDailySyncSummary {
  status: 'error' | 'pending' | 'synced' | 'unchanged';
  counts: { pending: number; synced: number; failed: number; skipped: number };
  lastError: string | null;
}

export async function getGeoVictoriaDailySyncStatus(
  supabase: SupabaseClient,
  date: string
): Promise<GeoVictoriaDailySyncSummary> {
  try {
    const [{ data: items }, { data: failedRuns }] = await Promise.all([
      supabase
        .from('geovictoria_sync_items')
        .select('status, error_message')
        .eq('target_date', date)
        .order('created_at', { ascending: false }),
      supabase
        .from('geovictoria_sync_runs')
        .select('error_message, details')
        .eq('run_type', 'outbox_dispatch')
        .eq('status', 'failed')
        .order('started_at', { ascending: false })
        .limit(5),
    ]);

    const rows = (items || []) as Array<{ status: string; error_message: string | null }>;
    const counts = { pending: 0, synced: 0, failed: 0, skipped: 0 };
    let lastError: string | null = null;

    for (const r of rows) {
      if (r.status === 'failed') {
        counts.failed++;
        if (!lastError && r.error_message) lastError = r.error_message;
      } else if (r.status === 'pending' || r.status === 'queued') {
        counts.pending++;
      } else if (r.status === 'confirmed' || r.status === 'sent' || r.status === 'simulated') {
        counts.synced++;
      } else {
        counts.skipped++;
      }
    }

    const runErr = ((failedRuns || []) as Array<{ error_message: string | null; details: { date?: string } | null }>).find(
      (r) => r.details?.date === date
    );
    if (runErr && counts.pending === 0 && counts.synced === 0) {
      counts.failed++;
      if (!lastError) lastError = runErr.error_message;
    }

    const status: GeoVictoriaDailySyncSummary['status'] =
      counts.failed > 0
        ? 'error'
        : counts.pending > 0
        ? 'pending'
        : counts.synced > 0
        ? 'synced'
        : 'unchanged';

    return { status, counts, lastError };
  } catch {
    return { status: 'unchanged', counts: { pending: 0, synced: 0, failed: 0, skipped: 0 }, lastError: null };
  }
}

function doesGeoVictoriaPlanMatchTarget(
  plannedIntervals: Array<{ Date?: string; Shifts?: Array<{ Id?: string | number }> }> | undefined,
  targetDate: string,
  expectedExtCode: string,
  expectedGvShiftId: string | null | undefined
): boolean {
  const compactDate = String(targetDate).replace(/-/g, '');
  const iv = plannedIntervals?.find((x) =>
    String(x.Date || '').replace(/-/g, '').startsWith(compactDate)
  );
  if (!iv) return false;
  const shifts = iv.Shifts || [];
  if (expectedExtCode === String(GEOVICTORIA_ROSTER_CODES.DAY_OFF)) {
    return shifts.length === 0 || (Boolean(expectedGvShiftId) && shifts.some((s) => String(s.Id) === String(expectedGvShiftId)));
  }
  return Boolean(expectedGvShiftId) && shifts.some((s) => String(s.Id) === String(expectedGvShiftId));
}

export async function enqueueDailyPlanGeoVictoriaSync(
  supabase: SupabaseClient,
  date: string,
  actorUserId?: string | null,
  options?: { client?: GeoVictoriaApiClient }
): Promise<{ success: boolean; queued: number; unchanged: number; errors: number; error?: string }> {
  try {
    await supabase
      .from('geovictoria_poll_state')
      .delete()
      .eq('operational_date', date)
      .then(() => undefined, () => undefined);
    await supabase
      .from('geovictoria_integration_settings')
      .update({ next_scheduled_poll_at: null })
      .eq('id', 1)
      .then(() => undefined, () => undefined);

    const [
      { data: rawAssignments, error: asgErr },
      { data: shiftMaps },
      { data: toMap },
      { data: actorUser },
      { data: dayLeaves },
      { data: confirmedPlanningRows },
    ] =
      await Promise.all([
        supabase
          .from('shift_assignments')
          .select(
            'id, personnel_id, date, shift_id, status, is_published, is_confirmed, is_extra, operational_leave_paid, operational_leave_reason, geov_roster_downloaded_at, geov_roster_exported_hash, shift:shifts(id, geov), personnel:personnel(id, rut)'
          )
          .eq('date', date)
          .eq('is_extra', false),
        supabase.from('geovictoria_shift_maps').select('external_shift_id, gv_shift_id'),
        supabase
          .from('geovictoria_timeoff_type_maps')
          .select('gv_timeoff_type_id')
          .eq('hrm_leave_key', 'operational_leave_paid')
          .maybeSingle(),
        actorUserId
          ? supabase.from('personnel').select('rut').eq('user_id', actorUserId).maybeSingle()
          : Promise.resolve({ data: null }),
        supabase
          .from('leaves')
          .select('personnel_id, type, reason')
          .eq('status', 'approved')
          .lte('start_date', date)
          .gte('end_date', date),
        supabase
          .from('geovictoria_sync_items')
          .select('personnel_id, payload, confirmed_at, updated_at')
          .eq('target_date', date)
          .eq('operation_type', 'planning_upsert')
          .eq('status', 'confirmed')
          .order('confirmed_at', { ascending: false })
          .order('updated_at', { ascending: false }),
      ]);

    if (asgErr) throw asgErr;
    const leavePersonnelOnDate = new Set(
      ((dayLeaves || []) as Array<{ personnel_id: string; type?: string | null; reason?: string | null }>)
        .filter((l) => !isFreeDayRequest(l))
        .map((l) => l.personnel_id)
    );

    const latestConfirmedByPersonnel = new Map<string, { external_shift_id: string; SHIFT_ID: string }>();
    for (const row of (confirmedPlanningRows || []) as Array<{
      personnel_id?: string | null;
      payload?: Record<string, unknown> | null;
    }>) {
      if (row.personnel_id && !latestConfirmedByPersonnel.has(row.personnel_id)) {
        latestConfirmedByPersonnel.set(row.personnel_id, {
          external_shift_id: String(row.payload?.external_shift_id ?? ''),
          SHIFT_ID: String(row.payload?.SHIFT_ID ?? ''),
        });
      }
    }

    const shiftIdByExtCode = new Map(
      ((shiftMaps || []) as Array<{ external_shift_id: string; gv_shift_id: string }>).map((m) => [
        String(m.external_shift_id),
        m.gv_shift_id,
      ])
    );
    const actorRut = normalizeGeoVictoriaIdentifier((actorUser as { rut?: string } | null)?.rut);

    type DailyAsg = {
      id: string;
      personnel_id: string;
      date: string;
      shift_id: string | null;
      status: string;
      is_published: boolean;
      is_confirmed: boolean;
      is_extra: boolean;
      operational_leave_paid: boolean;
      operational_leave_reason: string | null;
      geov_roster_downloaded_at?: string | null;
      geov_roster_exported_hash?: string | null;
      shift: { geov?: number | null } | Array<{ geov?: number | null }> | null;
      personnel: { rut?: string } | Array<{ rut?: string }> | null;
    };

    const assignments = ((rawAssignments || []) as unknown as DailyAsg[]).filter(
      (a) => !a.is_extra && a.is_published === true
    );

    let queued = 0;
    let unchanged = 0;
    let errors = 0;
    const date14Start = `${String(date).replace(/-/g, '')}000000`;
    const date14End = `${String(date).replace(/-/g, '')}235959`;

    // Solo para trabajadores SIN línea base confirmada en Outbox se realiza comprobación puntual contra AttendanceBook
    const rutsWithoutConfirmedBaseline = Array.from(
      new Set(
        assignments
          .filter((a) => !latestConfirmedByPersonnel.has(a.personnel_id))
          .map((a) => {
            const pObj = Array.isArray(a.personnel) ? a.personnel[0] : a.personnel;
            return normalizeGeoVictoriaIdentifier(pObj?.rut);
          })
          .filter((r): r is string => Boolean(r))
      )
    );
    const gvPlannedByRut = new Map<string, Array<{ Date?: string; Shifts?: Array<{ Id?: string | number }> }>>();
    const diffClient =
      options?.client ??
      (process.env.GEOVICTORIA_CONSUMER_KEY && process.env.GEOVICTORIA_CONSUMER_SECRET
        ? new GeoVictoriaApiClient(undefined, 30)
        : null);
    if (diffClient && rutsWithoutConfirmedBaseline.length > 0) {
      try {
        for (let i = 0; i < rutsWithoutConfirmedBaseline.length; i += 10) {
          const batch = rutsWithoutConfirmedBaseline.slice(i, i + 10);
          const bookRes = await diffClient.fetchAttendanceBook(date14Start, date14End, batch);
          if (bookRes.ok && Array.isArray(bookRes.data?.Users)) {
            for (const u of bookRes.data.Users) {
              const uRut = normalizeGeoVictoriaIdentifier(u.Identifier);
              if (uRut && Array.isArray(u.PlannedInterval)) {
                gvPlannedByRut.set(uRut, u.PlannedInterval);
              }
            }
          }
        }
      } catch (diffErr) {
        console.warn('[enqueueDailyPlanGeoVictoriaSync] No se pudo consultar AttendanceBook para comprobación puntual:', diffErr);
      }
    }

    for (const asg of assignments) {
      const personObj = Array.isArray(asg.personnel) ? asg.personnel[0] : asg.personnel;
      const shiftObj = Array.isArray(asg.shift) ? asg.shift[0] : asg.shift;
      const rut = normalizeGeoVictoriaIdentifier(personObj?.rut);
      if (!rut) {
        unchanged++;
        continue;
      }

      // Cancelación ordinaria -> código -1 (No Work); Ausencia aprobada o Permiso -12 -> conserva turno base
      const hasApprovedLeave = leavePersonnelOnDate.has(asg.personnel_id);
      const targetCode =
        asg.status === 'cancelled' && !hasApprovedLeave
          ? String(GEOVICTORIA_ROSTER_CODES.DAY_OFF)
          : String(shiftObj?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF);

      const gvShiftId = shiftIdByExtCode.get(targetCode) || null;
      const confirmedBaseline = latestConfirmedByPersonnel.get(asg.personnel_id);
      let isAlreadyConfirmedInGv = false;
      if (confirmedBaseline) {
        isAlreadyConfirmedInGv =
          confirmedBaseline.external_shift_id === targetCode &&
          confirmedBaseline.SHIFT_ID === String(gvShiftId || '');
      } else {
        const gvIntervals = gvPlannedByRut.get(rut);
        if (gvIntervals) {
          isAlreadyConfirmedInGv = doesGeoVictoriaPlanMatchTarget(gvIntervals, asg.date, targetCode, gvShiftId);
        } else if (!diffClient) {
          const targetHash = computeRosterExportHash({
            geoVId: Number(targetCode),
            status: asg.status,
            operationalLeavePaid: Boolean(asg.operational_leave_paid),
            shiftId: asg.shift_id ?? null,
          });
          isAlreadyConfirmedInGv = Boolean(
            asg.geov_roster_downloaded_at && asg.geov_roster_exported_hash === targetHash
          );
        }
      }

      if (isAlreadyConfirmedInGv) {
        unchanged++;
      } else {
        const planRes = await enqueueGeoVictoriaSyncItem(supabase, {
          operationType: 'planning_upsert',
          sourceTable: 'shift_assignments',
          sourceId: asg.id,
          personnelId: asg.personnel_id,
          userIdentifier: rut,
          targetDate: asg.date,
          payload: {
            user: rut,
            external_shift_id: targetCode,
            SHIFT_ID: gvShiftId,
            DATE: date14Start,
          },
          actorUserId,
        });

        if (planRes.queued) queued++;
        else if (planRes.reason === 'duplicate_idempotency') unchanged++;
        else errors++;
      }

      if (asg.operational_leave_paid && asg.status !== 'cancelled') {
        const toRes = await enqueueGeoVictoriaSyncItem(supabase, {
          operationType: 'timeoff_upsert',
          sourceTable: 'shift_assignments',
          sourceId: asg.id,
          personnelId: asg.personnel_id,
          userIdentifier: rut,
          targetDate: asg.date,
          payload: {
            UserIdentifier: rut,
            hrm_leave_key: 'operational_leave_paid',
            TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
            StartDate: date14Start,
            EndDate: date14End,
            CreatedByIdentifier: actorRut || rut,
            Reason: asg.operational_leave_reason || 'Permiso operacional pagado',
          },
          actorUserId,
        });
        if (toRes.queued) queued++;
        else if (toRes.reason === 'duplicate_idempotency') unchanged++;
        else errors++;
      } else {
        const { data: prevSent } = await supabase
          .from('geovictoria_sync_items')
          .select('id')
          .eq('personnel_id', asg.personnel_id)
          .eq('target_date', asg.date)
          .eq('operation_type', 'timeoff_upsert')
          .in('status', ['pending', 'queued', 'sent', 'confirmed', 'simulated'])
          .limit(1);

        if (prevSent && prevSent.length > 0) {
          const delRes = await enqueueGeoVictoriaSyncItem(supabase, {
            operationType: 'timeoff_delete',
            sourceTable: 'shift_assignments',
            sourceId: asg.id,
            personnelId: asg.personnel_id,
            userIdentifier: rut,
            targetDate: asg.date,
            payload: {
              UserIdentifier: rut,
              TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
              StartDate: date14Start,
              EndDate: date14End,
            },
            actorUserId,
          });
          if (delRes.queued) queued++;
          else if (delRes.reason === 'duplicate_idempotency') unchanged++;
          else errors++;
        }
      }
    }

    return { success: true, queued, unchanged, errors };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error encolando publicación diaria GeoVictoria';
    await supabase
      .from('geovictoria_sync_runs')
      .insert({
        run_type: 'outbox_dispatch',
        status: 'failed',
        error_message: msg,
        details: { phase: 'daily_enqueue', date },
        triggered_by: actorUserId || null,
        finished_at: new Date().toISOString(),
      })
      .then(() => undefined, () => undefined);

    return { success: false, queued: 0, unchanged: 0, errors: 1, error: msg };
  }
}

export async function enqueueAssignmentGeoVictoriaSync(
  supabase: SupabaseClient,
  assignmentId: string,
  actorUserId?: string | null
) {
  try {
    await supabase
      .from('geovictoria_poll_state')
      .delete()
      .eq('shift_assignment_id', assignmentId)
      .then(() => undefined, () => undefined);
    await supabase
      .from('geovictoria_integration_settings')
      .update({ next_scheduled_poll_at: null })
      .eq('id', 1)
      .then(() => undefined, () => undefined);

    const { data: rawAsg } = await supabase
      .from('shift_assignments')
      .select('id, personnel_id, date, shift_id, status, is_published, is_extra, operational_leave_paid, operational_leave_reason, shift:shifts(id, geov), personnel:personnel(id, rut)')
      .eq('id', assignmentId)
      .maybeSingle();

    const asg = rawAsg as unknown as {
      id: string;
      personnel_id: string;
      date: string;
      status: string;
      is_published: boolean;
      is_extra: boolean;
      operational_leave_paid: boolean;
      operational_leave_reason: string | null;
      shift: { geov?: number | null } | null;
      personnel: { rut?: string } | null;
    } | null;

    if (!asg || !asg.is_published || asg.is_extra) {
      return { queued: false, reason: 'not_published_or_extra' };
    }

    const rut = normalizeGeoVictoriaIdentifier(asg.personnel?.rut);
    if (!rut) return { queued: false, reason: 'missing_rut' };

    const { data: activeLeave } = await supabase
      .from('leaves')
      .select('id, type, reason')
      .eq('personnel_id', asg.personnel_id)
      .eq('status', 'approved')
      .lte('start_date', asg.date)
      .gte('end_date', asg.date)
      .limit(1)
      .maybeSingle();

    const hasGvSyncedLeave = Boolean(activeLeave && !isFreeDayRequest(activeLeave));
    const targetCode =
      asg.status === 'cancelled' && !hasGvSyncedLeave
        ? String(GEOVICTORIA_ROSTER_CODES.DAY_OFF)
        : String(asg.shift?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF);

    const { data: shiftMap } = await supabase
      .from('geovictoria_shift_maps')
      .select('gv_shift_id')
      .eq('external_shift_id', targetCode)
      .maybeSingle();

    await enqueueGeoVictoriaSyncItem(supabase, {
      operationType: 'planning_upsert',
      sourceTable: 'shift_assignments',
      sourceId: asg.id,
      personnelId: asg.personnel_id,
      userIdentifier: rut,
      targetDate: asg.date,
      payload: {
        user: rut,
        external_shift_id: targetCode,
        SHIFT_ID: shiftMap?.gv_shift_id || null,
        DATE: `${String(asg.date).replace(/-/g, '')}000000`,
      },
      actorUserId,
    });

    const { data: toMap } = await supabase
      .from('geovictoria_timeoff_type_maps')
      .select('gv_timeoff_type_id')
      .eq('hrm_leave_key', 'operational_leave_paid')
      .maybeSingle();

    const date14Start = `${String(asg.date).replace(/-/g, '')}000000`;
    const date14End = `${String(asg.date).replace(/-/g, '')}235959`;

    if (asg.operational_leave_paid && asg.status !== 'cancelled') {
      await enqueueGeoVictoriaSyncItem(supabase, {
        operationType: 'timeoff_upsert',
        sourceTable: 'shift_assignments',
        sourceId: asg.id,
        personnelId: asg.personnel_id,
        userIdentifier: rut,
        targetDate: asg.date,
        payload: {
          UserIdentifier: rut,
          hrm_leave_key: 'operational_leave_paid',
          TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
          StartDate: date14Start,
          EndDate: date14End,
          Reason: asg.operational_leave_reason || 'Permiso operacional pagado',
        },
        actorUserId,
      });
    } else if (!asg.operational_leave_paid) {
      const { data: prevSent } = await supabase
        .from('geovictoria_sync_items')
        .select('id')
        .eq('source_id', asg.id)
        .eq('operation_type', 'timeoff_upsert')
        .in('status', ['sent', 'confirmed', 'simulated'])
        .limit(1);

      if (prevSent && prevSent.length > 0) {
        await enqueueGeoVictoriaSyncItem(supabase, {
          operationType: 'timeoff_delete',
          sourceTable: 'shift_assignments',
          sourceId: asg.id,
          personnelId: asg.personnel_id,
          userIdentifier: rut,
          targetDate: asg.date,
          payload: {
            UserIdentifier: rut,
            TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
            StartDate: date14Start,
            EndDate: date14End,
          },
          actorUserId,
        });
      }
    }

    return { queued: true };
  } catch (err: unknown) {
    return { queued: false, reason: err instanceof Error ? err.message : 'error' };
  }
}

export async function enqueueLeaveGeoVictoriaSync(
  supabase: SupabaseClient,
  leaveId: string,
  action: 'upsert' | 'delete',
  actorUserId?: string | null,
  overrideSnapshot?: {
    personnel_id: string;
    type: string;
    start_date: string;
    end_date: string;
    status?: string;
  }
) {
  try {
    let leave = overrideSnapshot as
      | { personnel_id: string; type: string; reason?: string | null; start_date: string; end_date: string; status?: string }
      | undefined;
    if (!leave) {
      const { data } = await supabase
        .from('leaves')
        .select('id, personnel_id, type, reason, start_date, end_date, status')
        .eq('id', leaveId)
        .maybeSingle();
      leave = data || undefined;
    }
    if (!leave) return { queued: false, reason: 'leave_not_found' };
    if (isFreeDayRequest(leave)) {
      return { queued: false, reason: 'free_day_request_no_timeoff' };
    }
    if (action === 'upsert' && leave.status !== 'approved') {
      return { queued: false, reason: 'leave_not_approved' };
    }
    if (!['vacation', 'sick'].includes(leave.type)) {
      return { queued: false, reason: 'non_gv_leave_type' };
    }

    const { data: person } = await supabase
      .from('personnel')
      .select('id, rut')
      .eq('id', leave.personnel_id)
      .maybeSingle();
    const rut = normalizeGeoVictoriaIdentifier(person?.rut);
    if (!rut) return { queued: false, reason: 'missing_rut' };

    const hrmKey = leave.type === 'vacation' ? 'vacation' : 'sick';
    const { data: toMap } = await supabase
      .from('geovictoria_timeoff_type_maps')
      .select('gv_timeoff_type_id')
      .eq('hrm_leave_key', hrmKey)
      .maybeSingle();

    const days = eachDayOfInterval({
      start: parseISO(leave.start_date),
      end: parseISO(leave.end_date),
    });

    if (action === 'upsert') {
      await enqueueGeoVictoriaSyncItem(supabase, {
        operationType: 'timeoff_upsert',
        sourceTable: 'leaves',
        sourceId: leaveId,
        personnelId: leave.personnel_id,
        userIdentifier: rut,
        targetDate: leave.start_date,
        payload: {
          UserIdentifier: rut,
          hrm_leave_key: hrmKey,
          TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
          StartDate: `${leave.start_date.replace(/-/g, '')}000000`,
          EndDate: `${leave.end_date.replace(/-/g, '')}235959`,
        },
        actorUserId,
      });
    } else {
      for (const day of days) {
        const dStr = format(day, 'yyyy-MM-dd');
        const compact = dStr.replace(/-/g, '');
        await enqueueGeoVictoriaSyncItem(supabase, {
          operationType: 'timeoff_delete',
          sourceTable: 'leaves',
          sourceId: leaveId,
          personnelId: leave.personnel_id,
          userIdentifier: rut,
          targetDate: dStr,
          payload: {
            UserIdentifier: rut,
            TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
            StartDate: `${compact}000000`,
            EndDate: `${compact}235959`,
          },
          actorUserId,
        });
      }
    }

    return { queued: true };
  } catch (err: unknown) {
    return { queued: false, reason: err instanceof Error ? err.message : 'error' };
  }
}

export async function inspectLeaveInGeoVictoria(
  supabase: SupabaseClient,
  leaveId: string
): Promise<{
  success: boolean;
  leave?: { id: string; personnel_id: string; type: string; start_date: string; end_date: string; status: string };
  userIdentifier?: string;
  expectedTimeOffTypeId?: string | null;
  existingTimeOffs?: unknown[];
  hasExactMatch?: boolean;
  hasConflict?: boolean;
  baseShiftsPreview?: Array<{ date: string; shiftDisplay: string; timeOffsCount: number }>;
  error?: string;
}> {
  const { data: leave, error: lErr } = await supabase
    .from('leaves')
    .select('id, personnel_id, type, start_date, end_date, status')
    .eq('id', leaveId)
    .maybeSingle();
  if (lErr || !leave) return { success: false, error: lErr?.message || 'Ausencia no encontrada en HRM.' };

  const { data: person } = await supabase
    .from('personnel')
    .select('rut')
    .eq('id', leave.personnel_id)
    .maybeSingle();
  const rut = normalizeGeoVictoriaIdentifier(person?.rut);
  if (!rut) return { success: false, error: 'Trabajador sin RUT normalizable para GeoVictoria.' };

  const hrmKey = mapHrmLeaveTypeToGvKey(leave.type);
  const { data: toMap } = await supabase
    .from('geovictoria_timeoff_type_maps')
    .select('gv_timeoff_type_id')
    .eq('hrm_leave_key', hrmKey)
    .maybeSingle();

  const start14 = `${String(leave.start_date).replace(/-/g, '')}000000`;
  const end14 = `${String(leave.end_date).replace(/-/g, '')}235959`;
  const client = new GeoVictoriaApiClient();
  const [toRes, bookRes] = await Promise.all([
    client.fetchTimeOffGet(start14, end14, [rut]),
    client.fetchAttendanceBook(start14, end14, [rut]),
  ]);

  if (!toRes.ok) {
    return { success: false, error: `Error consultando TimeOff/Get (${toRes.status}): ${toRes.error || toRes.rawPreview}` };
  }

  const existingTimeOffs = Array.isArray(toRes.data) ? toRes.data : [];
  const normYmd = (v: unknown) => String(v || '').replace(/\D/g, '').slice(0, 8);
  const reqStart = normYmd(start14);
  const reqEnd = normYmd(end14);
  const expectedTypeId = toMap?.gv_timeoff_type_id || null;

  const hasExactMatch = Boolean(
    expectedTypeId &&
      existingTimeOffs.some(
        (t) =>
          String(t.TimeOffTypeId || '') === expectedTypeId &&
          normYmd(t.Starts) === reqStart &&
          normYmd(t.Ends) === reqEnd
      )
  );
  const hasConflict =
    !hasExactMatch &&
    existingTimeOffs.some((t) => {
      const s = normYmd(t.Starts);
      const e = normYmd(t.Ends);
      return Boolean(s && e && s <= reqEnd && e >= reqStart);
    });

  const userBook = bookRes.data?.Users?.[0];
  const baseShiftsPreview = (userBook?.PlannedInterval || []).map((iv) => ({
    date: String(iv.Date || '').slice(0, 10),
    shiftDisplay: (iv.Shifts || []).map((s) => s.ShiftDisplay || s.Id || '').join(', ') || 'Sin turno',
    timeOffsCount: Array.isArray(iv.TimeOffs) ? iv.TimeOffs.length : 0,
  }));

  return {
    success: true,
    leave,
    userIdentifier: rut,
    expectedTimeOffTypeId: expectedTypeId,
    existingTimeOffs,
    hasExactMatch,
    hasConflict,
    baseShiftsPreview,
  };
}

export async function processGeoVictoriaOutbox(
  supabase: SupabaseClient,
  options: {
    simulationMode?: boolean;
    actorUserId?: string | null;
    limit?: number;
    itemIds?: string[];
    sourceId?: string;
    targetDate?: string;
  } = {}
) {
  const { data: settings } = await supabase
    .from('geovictoria_integration_settings')
    .select('sync_writes_enabled, max_api_calls_per_minute')
    .eq('id', 1)
    .maybeSingle();

  const realWriteAllowed =
    !options.simulationMode &&
    settings?.sync_writes_enabled === true &&
    process.env.GEOVICTORIA_ALLOW_WRITES === 'true';

  const simulation = !realWriteAllowed;
  const nowIso = new Date().toISOString();

  // Recuperar operaciones abandonadas en estado 'queued' (> 5 min sin actualización) sin tocar las que siguen en ejecución
  if (!simulation) {
    const staleQueuedBeforeIso = new Date(Date.now() - 5 * 60_000).toISOString();
    await supabase
      .from('geovictoria_sync_items')
      .update({ status: 'pending', updated_at: nowIso })
      .eq('status', 'queued')
      .lt('updated_at', staleQueuedBeforeIso);
  }

  const allowedSourceId = process.env.GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID?.trim() || null;
  const effectiveSourceId = options.sourceId || (realWriteAllowed ? allowedSourceId : null);
  if (realWriteAllowed && allowedSourceId && options.sourceId && options.sourceId !== allowedSourceId) {
    return {
      success: false as const,
      simulation: false,
      processed: 0,
      confirmed: 0,
      failed: 0,
      error: 'Operación bloqueada: sourceId no coincide con GEOVICTORIA_ALLOWED_OUTBOX_SOURCE_ID.',
    };
  }

  let itemsQuery = supabase
    .from('geovictoria_sync_items')
    .select('*')
    // Solo 'pending' o 'failed' con ventana de reintento vencida; 'failed' con next_retry_at = null queda excluido de reintentos automáticos
    .or(`status.eq.pending,and(status.eq.failed,next_retry_at.lte.${nowIso})`)
    .order('created_at', { ascending: true })
    .limit(options.limit || 25);

  if (options.itemIds && options.itemIds.length > 0) {
    itemsQuery = itemsQuery.in('id', options.itemIds);
  }
  if (effectiveSourceId) {
    itemsQuery = itemsQuery.eq('source_id', effectiveSourceId);
  }
  if (options.targetDate) {
    itemsQuery = itemsQuery.eq('target_date', options.targetDate);
  }

  const { data: items } = await itemsQuery;

  const pendingItems = (items || []) as Array<{
    id: string;
    source_id?: string | null;
    operation_type: 'planning_upsert' | 'timeoff_upsert' | 'timeoff_delete';
    user_identifier: string;
    target_date: string;
    attempts: number;
    payload: Record<string, unknown>;
  }>;
  if (pendingItems.length === 0) {
    return { success: true as const, simulation, processed: 0, confirmed: 0, failed: 0 };
  }

  const { data: batch } = await supabase
    .from('geovictoria_sync_batches')
    .insert({
      batch_type: 'mixed',
      simulation_mode: simulation,
      status: 'processing',
      total_items: pendingItems.length,
      triggered_by: options.actorUserId || null,
    })
    .select('id')
    .single();

  let confirmed = 0;
  let failed = 0;
  const metrics = createApiMetricsCollector(supabase);
  const client = realWriteAllowed
    ? new GeoVictoriaApiClient(undefined, settings?.max_api_calls_per_minute || 30, metrics.onApiCall)
    : null;

  for (const item of pendingItems) {
    // Prioridad absoluta de licencia médica (H.3.5): nunca enviar marcaciones/regularizaciones incompatibles si existe licencia médica aprobada
    if (item.operation_type !== 'timeoff_upsert' && item.operation_type !== 'timeoff_delete') {
      const itemPersonnelId = (item as unknown as { personnel_id?: string | null }).personnel_id;
      if (itemPersonnelId && item.target_date) {
        const { data: activeSickLeave } = await supabase
          .from('leaves')
          .select('id')
          .eq('personnel_id', itemPersonnelId)
          .eq('status', 'approved')
          .eq('type', 'sick')
          .lte('start_date', item.target_date)
          .gte('end_date', item.target_date)
          .limit(1)
          .maybeSingle();

        if (activeSickLeave?.id && item.operation_type !== 'planning_upsert') {
          await supabase
            .from('geovictoria_sync_items')
            .update({
              status: 'skipped_unchanged',
              error_message: 'Cancelado automáticamente por licencia médica aprobada vigente',
              updated_at: new Date().toISOString(),
            })
            .eq('id', item.id);
          continue;
        }
      }
    }

    if (!simulation) {
      const { data: claimed } = await supabase
        .from('geovictoria_sync_items')
        .update({
          status: 'queued',
          batch_id: batch?.id || null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id)
        .in('status', ['pending', 'failed'])
        .select('id')
        .maybeSingle();
      if (!claimed) continue;
    }

    const attempts = (item.attempts || 0) + 1;

    if (simulation) {
      await supabase
        .from('geovictoria_sync_items')
        .update({
          batch_id: batch?.id || null,
          status: 'simulated',
          attempts,
          gv_response: { simulated: true, note: 'Simulación segura sin escritura real en GeoVictoria.' },
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id);
      confirmed++;
      continue;
    }

    try {
      let writeRes: { ok: boolean; status: number; data: unknown; error?: string; rawPreview?: string };

      if (item.operation_type === 'planning_upsert') {
        const p = item.payload || {};
        if (!p.SHIFT_ID) throw new Error('Falta SHIFT_ID mapeado para envío a GeoVictoria.');
        if (attempts > 1) {
          const d14Start = `${String(item.target_date).replace(/-/g, '')}000000`;
          const d14End = `${String(item.target_date).replace(/-/g, '')}235959`;
          const preCheck = await client!.fetchAttendanceBook(d14Start, d14End, [item.user_identifier]);
          const userBook = preCheck.data?.Users?.[0];
          if (
            preCheck.ok &&
            userBook &&
            doesGeoVictoriaPlanMatchTarget(
              userBook.PlannedInterval,
              item.target_date,
              String(p.external_shift_id || ''),
              String(p.SHIFT_ID)
            )
          ) {
            await supabase
              .from('geovictoria_sync_items')
              .update({
                batch_id: batch?.id || null,
                status: 'skipped_unchanged',
                attempts,
                next_retry_at: null,
                error_message: null,
                gv_response: { precheck_skipped: true, planned_interval: userBook.PlannedInterval },
                confirmed_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .eq('id', item.id);
            confirmed++;
            continue;
          }
        }
        writeRes = await client!.writePlanning(
          [{ user: item.user_identifier, shift: [{ SHIFT_ID: String(p.SHIFT_ID), DATE: String(p.DATE) }] }],
          true
        );
      } else if (item.operation_type === 'timeoff_upsert') {
        const p = item.payload || {};
        if (!p.TimeOffTypeId) throw new Error('Falta TimeOffTypeId mapeado para envío a GeoVictoria.');
        const preCheck = await client!.fetchTimeOffGet(String(p.StartDate), String(p.EndDate), [item.user_identifier]);
        if (preCheck.ok && Array.isArray(preCheck.data)) {
          const normYmd = (v: unknown) => String(v || '').replace(/\D/g, '').slice(0, 8);
          const reqStart = normYmd(p.StartDate);
          const reqEnd = normYmd(p.EndDate);
          const exactMatch = preCheck.data.find(
            (t) =>
              String(t.TimeOffTypeId || '') === String(p.TimeOffTypeId) &&
              normYmd(t.Starts) === reqStart &&
              normYmd(t.Ends) === reqEnd
          );
          if (exactMatch) {
            await supabase
              .from('geovictoria_sync_items')
              .update({
                batch_id: batch?.id || null,
                status: 'skipped_unchanged',
                attempts,
                next_retry_at: null,
                error_message: null,
                gv_response: {
                  skipped_precheck: 'already_exists_exact_match_in_gv',
                  existing_timeoff: exactMatch,
                },
                confirmed_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .eq('id', item.id);
            confirmed++;
            continue;
          }

          const overlappingDiff = preCheck.data.find((t) => {
            const gvStart = normYmd(t.Starts);
            const gvEnd = normYmd(t.Ends);
            return gvStart && gvEnd && gvStart <= reqEnd && gvEnd >= reqStart;
          });
          if (overlappingDiff) {
            await supabase
              .from('geovictoria_sync_items')
              .update({
                batch_id: batch?.id || null,
                status: 'failed',
                attempts,
                next_retry_at: null,
                error_message: `Conflicto de permiso en GeoVictoria (${overlappingDiff.TimeOffTypeDescription || overlappingDiff.TimeOffTypeId} ${normYmd(overlappingDiff.Starts)}-${normYmd(overlappingDiff.Ends)}): revisión administrativa requerida sin sobrescritura automática.`,
                gv_response: { conflict_precheck: overlappingDiff },
                updated_at: new Date().toISOString(),
              })
              .eq('id', item.id);
            failed++;
            continue;
          }
        }
        writeRes = await client!.upsertTimeOff(
          {
            UserIdentifier: item.user_identifier,
            TimeOffTypeId: String(p.TimeOffTypeId),
            StartDate: String(p.StartDate),
            EndDate: String(p.EndDate),
            CreatedByIdentifier: String(p.CreatedByIdentifier || item.user_identifier),
            ...(p.StartTime ? { StartTime: String(p.StartTime) } : {}),
            ...(p.EndTime ? { EndTime: String(p.EndTime) } : {}),
          },
          true
        );
      } else {
        const p = item.payload || {};
        writeRes = await client!.deleteTimeOff(
          {
            UserIdentifier: item.user_identifier,
            StartDate: String(p.StartDate),
            EndDate: String(p.EndDate),
            ...(p.TimeOffTypeId ? { TimeOffTypeId: String(p.TimeOffTypeId) } : {}),
          },
          true
        );
      }

      if (!writeRes.ok) {
        const isTransient = writeRes.status === 0 || writeRes.status === 429 || writeRes.status >= 500;
        if (item.operation_type === 'timeoff_upsert' && (writeRes.status === 0 || writeRes.status >= 500)) {
          const p = item.payload || {};
          const rangeStart14 = String(p.StartDate || `${String(item.target_date).replace(/-/g, '')}000000`);
          const rangeEnd14 = String(p.EndDate || `${String(item.target_date).replace(/-/g, '')}235959`);
          const postErrGet = await client!.fetchTimeOffGet(rangeStart14, rangeEnd14, [item.user_identifier]);
          const list = Array.isArray(postErrGet.data) ? postErrGet.data : [];
          const normYmd = (v: unknown) => String(v || '').replace(/\D/g, '').slice(0, 8);
          const matchedAfterAmbiguous = list.find(
            (t) =>
              String(t.TimeOffTypeId || '') === String(p.TimeOffTypeId || '') &&
              normYmd(t.Starts) === normYmd(rangeStart14) &&
              normYmd(t.Ends) === normYmd(rangeEnd14)
          );
          if (postErrGet.ok && matchedAfterAmbiguous) {
            await supabase
              .from('geovictoria_sync_items')
              .update({
                batch_id: batch?.id || null,
                status: 'confirmed',
                attempts,
                next_retry_at: null,
                http_status: writeRes.status,
                gv_response: { recovered_via_post_error_get: true, timeoff: matchedAfterAmbiguous },
                confirmed_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              })
              .eq('id', item.id);
            confirmed++;
            continue;
          }
        }
        const nextRetry =
          isTransient && attempts < 5
            ? new Date(Date.now() + getBackoffMinutes(attempts) * 60_000).toISOString()
            : null;
        const rawPreview = (writeRes.rawPreview || '').trim();
        const baseError = writeRes.error || rawPreview || 'Error HTTP GeoVictoria';
        const detailedError =
          rawPreview && !baseError.includes(rawPreview) ? `${baseError}: ${rawPreview}` : baseError;
        const gvErrResponse =
          writeRes.data !== null && writeRes.data !== undefined
            ? writeRes.data
            : rawPreview
            ? { rawPreview }
            : { status: writeRes.status };
        await supabase
          .from('geovictoria_sync_items')
          .update({
            batch_id: batch?.id || null,
            status: 'failed',
            attempts,
            next_retry_at: nextRetry,
            http_status: writeRes.status,
            error_message: detailedError.slice(0, 1000),
            gv_response: gvErrResponse,
            updated_at: new Date().toISOString(),
          })
          .eq('id', item.id);
        failed++;
        continue;
      }

      let readConfirmed = false;
      const d14 = `${String(item.target_date).replace(/-/g, '')}000000`;
      const d14End = `${String(item.target_date).replace(/-/g, '')}235959`;
      if (item.operation_type === 'planning_upsert') {
        const verify = await client!.fetchAttendanceBook(d14, d14End, [item.user_identifier]);
        const userBook = verify.data?.Users?.[0];
        const expectedExt = String((item.payload || {}).external_shift_id || '');
        const iv = userBook?.PlannedInterval?.find((x) =>
          String(x.Date || '').replace(/-/g, '').startsWith(String(item.target_date).replace(/-/g, ''))
        );
        if (verify.ok && userBook) {
          if (expectedExt === '-1') {
            readConfirmed = Boolean(iv) && (!iv?.Shifts || iv.Shifts.length === 0 || iv.Shifts.some((s) => String(s.Id) === String((item.payload || {}).SHIFT_ID)));
          } else {
            readConfirmed = Boolean(iv?.Shifts && iv.Shifts.length > 0);
          }
        }
      } else if (item.operation_type === 'timeoff_upsert') {
        const rangeStart14 = String((item.payload || {}).StartDate || d14);
        const rangeEnd14 = String((item.payload || {}).EndDate || d14End);
        const verify = await client!.fetchTimeOffGet(rangeStart14, rangeEnd14, [item.user_identifier]);
        const list = Array.isArray(verify.data) ? verify.data : [];
        const expectedTypeId = String((item.payload || {}).TimeOffTypeId || '');
        readConfirmed = verify.ok && (!expectedTypeId || list.some((t) => String(t.TimeOffTypeId || '') === expectedTypeId));
      } else {
        const verify = await client!.fetchTimeOffGet(d14, d14End, [item.user_identifier]);
        const list = Array.isArray(verify.data) ? verify.data : [];
        const deletedTypeId = String((item.payload || {}).TimeOffTypeId || '');
        readConfirmed = verify.ok && (!deletedTypeId || !list.some((t) => String(t.TimeOffTypeId || '') === deletedTypeId));
      }

      const confirmedAtIso = readConfirmed ? new Date().toISOString() : null;
      await supabase
        .from('geovictoria_sync_items')
        .update({
          batch_id: batch?.id || null,
          status: readConfirmed ? 'confirmed' : 'sent',
          attempts,
          next_retry_at: null,
          http_status: writeRes.status,
          error_message: readConfirmed ? null : undefined,
          gv_response: writeRes.data || {},
          confirmed_at: confirmedAtIso,
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id);

      if (readConfirmed && item.operation_type === 'planning_upsert' && item.source_id) {
        const { data: currentAsg } = await supabase
          .from('shift_assignments')
          .select('id, status, shift_id, operational_leave_paid, shift:shifts(geov)')
          .eq('id', item.source_id)
          .maybeSingle();
        if (currentAsg) {
          const shiftObj = Array.isArray(currentAsg.shift) ? currentAsg.shift[0] : currentAsg.shift;
          const expectedExt = String((item.payload || {}).external_shift_id ?? '');
          const currentCode =
            currentAsg.status === 'cancelled'
              ? String(GEOVICTORIA_ROSTER_CODES.DAY_OFF)
              : String((shiftObj as { geov?: number | null } | null)?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF);
          // No sobrescribir si hubo una modificación posterior en HRM mientras la escritura estaba en curso
          if (currentCode === expectedExt) {
            const confirmedHash = computeRosterExportHash({
              geoVId: Number(expectedExt),
              status: currentAsg.status,
              operationalLeavePaid: Boolean(currentAsg.operational_leave_paid),
              shiftId: currentAsg.shift_id ?? null,
            });
            await supabase
              .from('shift_assignments')
              .update({
                geov_roster_downloaded_at: confirmedAtIso,
                geov_roster_exported_hash: confirmedHash,
              })
              .eq('id', currentAsg.id);
          }
        }
      }
      confirmed++;
    } catch (err: unknown) {
      await supabase
        .from('geovictoria_sync_items')
        .update({
          batch_id: batch?.id || null,
          status: 'failed',
          attempts,
          next_retry_at: attempts < 5 ? new Date(Date.now() + getBackoffMinutes(attempts) * 60_000).toISOString() : null,
          error_message: err instanceof Error ? err.message : 'Excepción procesando outbox',
          updated_at: new Date().toISOString(),
        })
        .eq('id', item.id);
      failed++;
    }
  }

  if (batch?.id) {
    await supabase
      .from('geovictoria_sync_batches')
      .update({
        status: simulation ? 'simulated' : failed > 0 ? (confirmed > 0 ? 'partial_error' : 'failed') : 'completed',
        confirmed_items: confirmed,
        failed_items: failed,
        finished_at: new Date().toISOString(),
      })
      .eq('id', batch.id);
  }

  await metrics.flush();

  return { success: true as const, simulation, processed: pendingItems.length, confirmed, failed };
}

async function persistGeoVictoriaPunches(
  supabase: SupabaseClient,
  rows: Array<Record<string, unknown>>
): Promise<{
  inserted: number;
  updatedMutable: number;
  skippedDuplicates: number;
  immutableConflicts: number;
  immutableConflictFields: Record<string, number>;
  rowErrors: Array<{ punch_fingerprint: string; error: string }>;
}> {
  if (rows.length === 0) {
    return {
      inserted: 0,
      updatedMutable: 0,
      skippedDuplicates: 0,
      immutableConflicts: 0,
      immutableConflictFields: {},
      rowErrors: [],
    };
  }

  interface ExistingPunchRow {
    id: string;
    punch_fingerprint: string;
    gv_punch_id: string | null;
    personnel_id: string | null;
    user_identifier: string;
    punch_at: string;
    punch_date_cl: string;
    punch_type: string;
    origin: string | null;
    modality: string;
    box_sn: string | null;
    gps_latitude: number | null;
    gps_longitude: number | null;
    group_description: string | null;
    assigned_in_book: boolean | null;
    gv_checksum: string | null;
    geofence_raw_status: string | null;
    is_regularized: boolean;
    upload_date: string | null;
  }

  const existingByFp = new Map<string, ExistingPunchRow>();
  const fps = rows.map((r) => String(r.punch_fingerprint));
  for (let i = 0; i < fps.length; i += 200) {
    const chunkFps = fps.slice(i, i + 200);
    const { data: existingRows, error: fetchErr } = await supabase
      .from('geovictoria_punches')
      .select(
        'id, punch_fingerprint, gv_punch_id, personnel_id, user_identifier, punch_at, punch_date_cl, punch_type, origin, modality, box_sn, gps_latitude, gps_longitude, group_description, assigned_in_book, gv_checksum, geofence_raw_status, is_regularized, upload_date'
      )
      .in('punch_fingerprint', chunkFps);
    if (fetchErr) throw fetchErr;
    for (const r of (existingRows || []) as ExistingPunchRow[]) {
      existingByFp.set(r.punch_fingerprint, r);
    }
  }

  const toInsert: Array<Record<string, unknown>> = [];
  const toMutableUpdate: Array<{ id: string; fp: string; patch: Record<string, unknown>; hasImmutableDiff: boolean }> = [];
  let skippedDuplicates = 0;
  let immutableConflicts = 0;
  const immutableConflictFields: Record<string, number> = {};
  const rowErrors: Array<{ punch_fingerprint: string; error: string }> = [];

  const normStr = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const normNum = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
  const normTime = (v: unknown) => {
    if (!v) return null;
    const ms = new Date(String(v)).getTime();
    return Number.isFinite(ms) ? ms : null;
  };

  for (const row of rows) {
    const fp = String(row.punch_fingerprint);
    const existing = existingByFp.get(fp);
    if (!existing) {
      toInsert.push(row);
      continue;
    }

    const diffFields: string[] = [];
    if (normStr(existing.user_identifier) !== normStr(row.user_identifier)) diffFields.push('user_identifier');
    if (normTime(existing.punch_at) !== normTime(row.punch_at)) diffFields.push('punch_at');
    if (normStr(existing.punch_date_cl)?.slice(0, 10) !== normStr(row.punch_date_cl)?.slice(0, 10)) {
      diffFields.push('punch_date_cl');
    }
    if (normStr(existing.punch_type) !== normStr(row.punch_type)) diffFields.push('punch_type');
    if (normStr(existing.origin) !== normStr(row.origin)) diffFields.push('origin');
    if (normStr(existing.modality) !== normStr(row.modality)) diffFields.push('modality');
    if (normStr(existing.box_sn) !== normStr(row.box_sn)) diffFields.push('box_sn');
    if (normNum(existing.gps_latitude) !== normNum(row.gps_latitude)) diffFields.push('gps_latitude');
    if (normNum(existing.gps_longitude) !== normNum(row.gps_longitude)) diffFields.push('gps_longitude');

    const mutableChanged =
      normStr(existing.gv_punch_id) !== normStr(row.gv_punch_id) ||
      normStr(existing.personnel_id) !== normStr(row.personnel_id) ||
      normStr(existing.group_description) !== normStr(row.group_description) ||
      (existing.assigned_in_book ?? null) !== (row.assigned_in_book ?? null) ||
      normStr(existing.gv_checksum) !== normStr(row.gv_checksum) ||
      normStr(existing.geofence_raw_status) !== normStr(row.geofence_raw_status) ||
      Boolean(existing.is_regularized) !== Boolean(row.is_regularized) ||
      normTime(existing.upload_date) !== normTime(row.upload_date);

    if (diffFields.length === 0 && !mutableChanged) {
      skippedDuplicates++;
      continue;
    }

    if (diffFields.length > 0) {
      immutableConflicts++;
      for (const f of diffFields) {
        immutableConflictFields[f] = (immutableConflictFields[f] || 0) + 1;
      }
    }

    const baseRaw: Record<string, unknown> =
      row.raw_payload && typeof row.raw_payload === 'object'
        ? { ...(row.raw_payload as Record<string, unknown>) }
        : { value: row.raw_payload };
    if (diffFields.length > 0) {
      baseRaw._hrm_enrichment_audit = {
        detected_at: new Date().toISOString(),
        changed_immutable_fields: diffFields,
        incoming_values: Object.fromEntries(diffFields.map((f) => [f, row[f] ?? null])),
      };
    }

    toMutableUpdate.push({
      id: existing.id,
      fp,
      hasImmutableDiff: diffFields.length > 0,
      patch: {
        gv_punch_id: row.gv_punch_id ?? existing.gv_punch_id,
        personnel_id: row.personnel_id ?? existing.personnel_id,
        group_description: row.group_description ?? existing.group_description,
        assigned_in_book: row.assigned_in_book ?? existing.assigned_in_book,
        gv_checksum: row.gv_checksum ?? existing.gv_checksum,
        geofence_raw_status: row.geofence_raw_status ?? existing.geofence_raw_status,
        is_regularized: Boolean(existing.is_regularized || row.is_regularized),
        upload_date: row.upload_date ?? existing.upload_date,
        raw_payload: baseRaw,
        updated_at: new Date().toISOString(),
      },
    });
  }

  let inserted = 0;
  for (let i = 0; i < toInsert.length; i += 200) {
    const chunk = toInsert.slice(i, i + 200);
    const { error: insErr } = await supabase.from('geovictoria_punches').insert(chunk);
    if (!insErr) {
      inserted += chunk.length;
      continue;
    }
    for (const singleRow of chunk) {
      const { error: singleErr } = await supabase.from('geovictoria_punches').insert(singleRow);
      if (!singleErr) {
        inserted++;
      } else {
        rowErrors.push({
          punch_fingerprint: String(singleRow.punch_fingerprint),
          error: formatUnknownError(singleErr),
        });
      }
    }
  }

  let updatedMutable = 0;
  for (const upd of toMutableUpdate) {
    const { error: updErr } = await supabase
      .from('geovictoria_punches')
      .update(upd.patch)
      .eq('id', upd.id);
    if (!updErr) {
      updatedMutable++;
    } else {
      rowErrors.push({
        punch_fingerprint: upd.fp,
        error: formatUnknownError(updErr),
      });
    }
  }

  return {
    inserted,
    updatedMutable,
    skippedDuplicates,
    immutableConflicts,
    immutableConflictFields,
    rowErrors,
  };
}

export async function importGeoVictoriaPunches(
  supabase: SupabaseClient,
  options: {
    startDate?: Date;
    endDate?: Date;
    actorUserId?: string | null;
    maxWorkersPerBatch?: number;
    personnelIdsFilter?: string[];
    mode?: 'manual' | 'smart' | 'general' | 'daily_reconcile';
    skippedWorkersCount?: number;
  } = {}
) {
  const endDate = options.endDate || new Date();
  const startDate = options.startDate || new Date(endDate.getTime() - 48 * 60 * 60 * 1000);
  const mode = options.mode || 'manual';
  const metrics = createApiMetricsCollector(supabase);

  const { data: settings } = await supabase
    .from('geovictoria_integration_settings')
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  const { data: runRow } = await supabase
    .from('geovictoria_sync_runs')
    .insert({
      run_type: 'punch_import',
      status: 'running',
      period_start: startDate.toISOString(),
      period_end: endDate.toISOString(),
      triggered_by: options.actorUserId || null,
      details: { mode },
    })
    .select('id')
    .single();

  let phase: 'init' | 'api_fetch' | 'punches_upsert' | 'reconcile' = 'init';
  let fetchedCount = 0;
  let runFailed = false;

  try {
    phase = 'api_fetch';
    const client = new GeoVictoriaApiClient(
      undefined,
      settings?.max_api_calls_per_minute || 30,
      metrics.onApiCall
    );

    const { data: activePeople } = await supabase
      .from('personnel')
      .select('id, rut')
      .eq('is_active', true);

    const filterSet = options.personnelIdsFilter ? new Set(options.personnelIdsFilter) : null;
    const rutToPersonId = new Map<string, string>();
    const userIds: string[] = [];
    const polledPersonnelIds = new Set<string>();
    for (const p of (activePeople || []) as Array<{ id: string; rut: string }>) {
      if (filterSet && !filterSet.has(p.id)) continue;
      const ident = normalizeGeoVictoriaIdentifier(p.rut);
      if (ident && !rutToPersonId.has(ident)) {
        rutToPersonId.set(ident, p.id);
        userIds.push(ident);
        polledPersonnelIds.add(p.id);
      }
    }

    if (userIds.length === 0) {
      if (runRow?.id) {
        await supabase
          .from('geovictoria_sync_runs')
          .update({
            status: 'success',
            details: { mode, workersPolled: 0, apiCalls: 0 },
            finished_at: new Date().toISOString(),
          })
          .eq('id', runRow.id);
      }
      return { success: true as const, fetched: 0, upserted: 0, reconciled: 0, apiCalls: 0 };
    }

    const from14 = formatGeoVictoriaTimestamp(startDate);
    const to14 = formatGeoVictoriaTimestamp(endDate);
    const batchSize = options.maxWorkersPerBatch || 10;
    const rawPunches: GeoVictoriaPunchRaw[] = [];

    for (let i = 0; i < userIds.length; i += batchSize) {
      const batch = userIds.slice(i, i + batchSize);
      const res = await client.fetchPunchesByUsersDates(from14, to14, batch);
      if (!res.ok) {
        throw new Error(`Falla consultando Punch/ListByUsersDates (${res.status}): ${res.error || res.rawPreview}`);
      }
      if (Array.isArray(res.data)) {
        rawPunches.push(...res.data);
      }
    }

    fetchedCount = rawPunches.length;
    const rowsToUpsert: Array<Record<string, unknown>> = [];
    const seenFingerprints = new Set<string>();

    for (const p of rawPunches) {
      const ident = normalizeGeoVictoriaIdentifier(p.UserIdentifier);
      if (!ident) continue;
      const punchAt = parseGeoVictoriaDateTime(p.Date);
      if (!punchAt) continue;

      const fingerprint = buildPunchFingerprint(ident, p);
      if (seenFingerprints.has(fingerprint)) continue;
      seenFingerprints.add(fingerprint);

      const punchDateCl = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(punchAt);

      const boxSn = p.BoxSn && String(p.BoxSn).trim() !== '' ? String(p.BoxSn).trim() : null;
      const modality = classifyPunchModality(p.Origin, boxSn);
      const isRegularized =
        modality === 'web' || String(p.Origin || '').toLowerCase().includes('manual');

      const latRaw = p.Latitude ?? p.gps_latitude;
      const lngRaw = p.Longitude ?? p.gps_longitude;
      const latNum = latRaw !== null && latRaw !== undefined && String(latRaw).trim() !== '' ? Number(latRaw) : NaN;
      const lngNum = lngRaw !== null && lngRaw !== undefined && String(lngRaw).trim() !== '' ? Number(lngRaw) : NaN;

      rowsToUpsert.push({
        punch_fingerprint: fingerprint,
        gv_punch_id: p.PunchId !== undefined && p.PunchId !== null ? String(p.PunchId) : null,
        personnel_id: rutToPersonId.get(ident) || null,
        user_identifier: ident,
        punch_at: punchAt.toISOString(),
        punch_date_cl: punchDateCl,
        punch_type: normalizePunchType(p.Type),
        origin: p.Origin ? String(p.Origin) : null,
        modality,
        box_sn: boxSn,
        group_description: p.GroupDescription ? String(p.GroupDescription) : null,
        assigned_in_book: typeof p.AssignedInBook === 'boolean' ? p.AssignedInBook : null,
        gv_checksum: p.Checksum ? String(p.Checksum) : null,
        gps_latitude: Number.isFinite(latNum) ? latNum : null,
        gps_longitude: Number.isFinite(lngNum) ? lngNum : null,
        geofence_raw_status: p.GeofenceStatus ? String(p.GeofenceStatus) : null,
        is_regularized: isRegularized,
        upload_date: parseGeoVictoriaDateTime(p.UploadDate)?.toISOString() || null,
        raw_payload: p,
        updated_at: new Date().toISOString(),
      });
    }

    phase = 'punches_upsert';
    const persistStats = await persistGeoVictoriaPunches(supabase, rowsToUpsert);

    const syncedAtIso = new Date().toISOString();
    await supabase
      .from('geovictoria_integration_settings')
      .update({
        last_punch_sync_at: syncedAtIso,
        last_punch_sync_status: 'success',
        last_punch_sync_error: null,
        updated_at: syncedAtIso,
      })
      .eq('id', 1);

    phase = 'reconcile';
    const opStart = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(
      new Date(startDate.getTime() - 24 * 60 * 60 * 1000)
    );
    const opEnd = getCurrentChileDateStr(endDate);
    const reconciled = await reconcileAttendanceRange(supabase, opStart, opEnd, {
      syncHealthy: true,
      polledPersonnelIds,
    });

    const runDetails = {
      mode,
      workersPolled: userIds.length,
      apiCalls: metrics.counts.api,
      reconciled,
      inserted: persistStats.inserted,
      updatedMutable: persistStats.updatedMutable,
      skippedDuplicates: persistStats.skippedDuplicates,
      immutableConflicts: persistStats.immutableConflicts,
      immutableConflictFields: persistStats.immutableConflictFields,
      rowErrorsCount: persistStats.rowErrors.length,
      rowErrorsPreview: persistStats.rowErrors.slice(0, 5),
    };

    if (runRow?.id) {
      await supabase
        .from('geovictoria_sync_runs')
        .update({
          status: 'success',
          records_fetched: rawPunches.length,
          records_inserted: persistStats.inserted,
          details: runDetails,
          finished_at: new Date().toISOString(),
        })
        .eq('id', runRow.id);
    } else {
      await supabase.from('geovictoria_sync_runs').insert({
        run_type: 'punch_import',
        status: 'success',
        period_start: startDate.toISOString(),
        period_end: endDate.toISOString(),
        records_fetched: rawPunches.length,
        records_inserted: persistStats.inserted,
        details: runDetails,
        triggered_by: options.actorUserId || null,
        finished_at: new Date().toISOString(),
      });
    }

    return {
      success: true as const,
      fetched: rawPunches.length,
      upserted: persistStats.inserted + persistStats.updatedMutable,
      inserted: persistStats.inserted,
      skippedDuplicates: persistStats.skippedDuplicates,
      immutableConflicts: persistStats.immutableConflicts,
      immutableConflictFields: persistStats.immutableConflictFields,
      reconciled,
      apiCalls: metrics.counts.api,
      workersPolled: userIds.length,
    };
  } catch (err: unknown) {
    runFailed = true;
    const msg = formatUnknownError(err, 'Error interno en sincronización GeoVictoria');
    await supabase
      .from('geovictoria_integration_settings')
      .update({
        last_punch_sync_status: 'failed',
        last_punch_sync_error: msg,
        updated_at: new Date().toISOString(),
      })
      .eq('id', 1);

    if (runRow?.id) {
      await supabase
        .from('geovictoria_sync_runs')
        .update({
          status: 'failed',
          records_fetched: fetchedCount,
          error_message: msg,
          details: { mode, phase, apiCalls: metrics.counts.api },
          finished_at: new Date().toISOString(),
        })
        .eq('id', runRow.id);
    } else {
      await supabase.from('geovictoria_sync_runs').insert({
        run_type: 'punch_import',
        status: 'failed',
        period_start: startDate.toISOString(),
        period_end: endDate.toISOString(),
        records_fetched: fetchedCount,
        error_message: msg,
        details: { mode, phase, apiCalls: metrics.counts.api },
        triggered_by: options.actorUserId || null,
        finished_at: new Date().toISOString(),
      });
    }

    return { success: false as const, error: msg, apiCalls: metrics.counts.api, phase, fetched: fetchedCount };
  } finally {
    const extraErrors = runFailed && metrics.counts.error === 0 ? 1 : 0;
    await metrics.flush(0, options.skippedWorkersCount || 0, extraErrors);
  }
}

export async function runSmartGeoVictoriaCron(
  supabase: SupabaseClient,
  options: { now?: Date; force?: boolean; actorUserId?: string | null } = {}
) {
  const now = options.now || new Date();
  const lockOwner = `cron_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  const { data: lockOk } = await supabase.rpc('acquire_geovictoria_cron_lock', {
    p_owner: lockOwner,
    p_ttl_seconds: 240,
  });

  if (lockOk === false) {
    return { success: true as const, skipped: true as const, reason: 'concurrent_cron_locked' };
  }

  try {
    const { data: settings } = await supabase
      .from('geovictoria_integration_settings')
      .select('*')
      .eq('id', 1)
      .maybeSingle();

    if (!options.force && !settings?.punch_import_enabled) {
      return { success: true as const, skipped: true as const, reason: 'punch_import_enabled=false' };
    }

    const todayCl = getCurrentChileDateStr(now);
    const yesterdayCl = format(addDays(parseISO(todayCl), -1), 'yyyy-MM-dd');

    const [
      { data: activePeople },
      { data: assignments },
      { data: leaves },
      { data: closedClosures },
      { data: existingRecords },
      { data: pollStates },
    ] = await Promise.all([
      supabase.from('personnel').select('id').eq('is_active', true),
      supabase
        .from('shift_assignments')
        .select(`
          id, personnel_id, date, is_published, status, operational_leave_paid,
          shift:shifts(start_time, end_time, geov)
        `)
        .gte('date', yesterdayCl)
        .lte('date', todayCl)
        .eq('is_published', true)
        .neq('status', 'cancelled'),
      supabase
        .from('leaves')
        .select('personnel_id, start_date, end_date')
        .eq('status', 'approved')
        .lte('start_date', todayCl)
        .gte('end_date', yesterdayCl),
      supabase
        .from('attendance_monthly_closures')
        .select('period_start, period_end')
        .eq('status', 'closed')
        .lte('period_start', todayCl)
        .gte('period_end', yesterdayCl),
      supabase
        .from('attendance_records')
        .select('shift_assignment_id, entry_punch_id, exit_punch_id')
        .gte('operational_date', yesterdayCl)
        .lte('operational_date', todayCl),
      supabase
        .from('geovictoria_poll_state')
        .select('*')
        .gte('operational_date', yesterdayCl)
        .lte('operational_date', todayCl),
    ]);

    const activeCount = (activePeople || []).length;
    const approvedLeaves = (leaves || []) as Array<{ personnel_id: string; start_date: string; end_date: string }>;
    const closedRanges = (closedClosures || []) as Array<{ period_start: string; period_end: string }>;
    const recByAsg = new Map(
      ((existingRecords || []) as Array<{ shift_assignment_id: string; entry_punch_id: string | null; exit_punch_id: string | null }>).map(
        (r) => [r.shift_assignment_id, r]
      )
    );
    const pollByAsg = new Map(
      ((pollStates || []) as Array<{
        shift_assignment_id: string;
        scheduled_start_at: string;
        scheduled_end_at: string;
        frequent_retries_used: number;
        last_successful_poll_at: string | null;
      }>).map((p) => [p.shift_assignment_id, p])
    );

    const pollConfig = {
      now,
      maxFrequentRetries: Number(settings?.max_frequent_retries ?? 6),
      entryLeadMinutes: Number(settings?.entry_poll_lead_minutes ?? 30),
      exitLeadMinutes: Number(settings?.exit_poll_lead_minutes ?? 15),
      missingEntryAlertMinutes: Number(settings?.missing_entry_alert_minutes ?? 10),
      missingExitAlertMinutes: Number(settings?.missing_exit_alert_minutes ?? 15),
      frequentIntervalMinutes: Number(settings?.punch_import_interval_minutes ?? 5),
    };

    const pendingWorkerIds = new Set<string>();
    const stateUpserts: Array<Record<string, unknown>> = [];
    const retryIncrementAsgs: Array<{ id: string; nextRetries: number }> = [];
    let earliestNextPollMs: number | null = null;

    for (const rawAsg of (assignments || []) as Array<{
      id: string;
      personnel_id: string;
      date: string;
      operational_leave_paid: boolean | null;
      shift: { start_time?: string; end_time?: string; geov?: number | null } | Array<{ start_time?: string; end_time?: string; geov?: number | null }> | null;
    }>) {
      const shiftObj = Array.isArray(rawAsg.shift) ? rawAsg.shift[0] : rawAsg.shift;
      if (!shiftObj?.start_time || !shiftObj?.end_time) continue;

      const hasLeave =
        Boolean(rawAsg.operational_leave_paid) ||
        approvedLeaves.some(
          (l) => l.personnel_id === rawAsg.personnel_id && rawAsg.date >= l.start_date && rawAsg.date <= l.end_date
        );
      const hasClosedMonth = closedRanges.some((c) => rawAsg.date >= c.period_start && rawAsg.date <= c.period_end);
      const isDayOff = Number(shiftObj.geov) === GEOVICTORIA_ROSTER_CODES.DAY_OFF;
      const rec = recByAsg.get(rawAsg.id);
      const prev = pollByAsg.get(rawAsg.id);

      const decision = evaluateAssignmentPollNeed({
        assignmentId: rawAsg.id,
        personnelId: rawAsg.personnel_id,
        operationalDate: rawAsg.date,
        startTime: shiftObj.start_time,
        endTime: shiftObj.end_time,
        isDayOff,
        hasApprovedLeave: hasLeave,
        hasClosedMonth,
        hasEntryPunch: Boolean(rec?.entry_punch_id),
        hasExitPunch: Boolean(rec?.exit_punch_id),
        prevScheduledStartAtIso: prev?.scheduled_start_at || null,
        prevScheduledEndAtIso: prev?.scheduled_end_at || null,
        prevFrequentRetriesUsed: prev?.frequent_retries_used ?? 0,
        prevLastSuccessfulPollAtIso: prev?.last_successful_poll_at || null,
        config: pollConfig,
      });

      if (decision.shouldPollNow) {
        pendingWorkerIds.add(rawAsg.personnel_id);
        if (decision.incrementRetryOnMiss) {
          retryIncrementAsgs.push({ id: rawAsg.id, nextRetries: decision.effectiveRetriesUsed + 1 });
        }
      }

      if (decision.nextPollAt) {
        const ms = decision.nextPollAt.getTime();
        if (earliestNextPollMs === null || ms < earliestNextPollMs) {
          earliestNextPollMs = ms;
        }
      }

      stateUpserts.push({
        shift_assignment_id: rawAsg.id,
        personnel_id: rawAsg.personnel_id,
        operational_date: rawAsg.date,
        scheduled_start_at: decision.scheduledStartAt.toISOString(),
        scheduled_end_at: decision.scheduledEndAt.toISOString(),
        frequent_retries_used: decision.effectiveRetriesUsed,
        next_poll_at: decision.nextPollAt ? decision.nextPollAt.toISOString() : null,
        updated_at: now.toISOString(),
      });
    }

    if (stateUpserts.length > 0) {
      const { error: pollUpsertErr } = await supabase
        .from('geovictoria_poll_state')
        .upsert(stateUpserts, { onConflict: 'shift_assignment_id' });
      if (pollUpsertErr) throw pollUpsertErr;
    }

    const generalIntervalMin = Number(settings?.general_poll_interval_minutes ?? 60);
    const generalPollDue =
      !settings?.last_general_poll_at ||
      (now.getTime() - new Date(settings.last_general_poll_at).getTime()) / 60_000 >= generalIntervalMin - 0.5;
    const dailyReconcileDue = settings?.last_daily_reconcile_date !== todayCl;

    const nextGeneralMs = settings?.last_general_poll_at
      ? new Date(settings.last_general_poll_at).getTime() + generalIntervalMin * 60_000
      : now.getTime();
    const effectiveNextMs =
      earliestNextPollMs !== null ? Math.min(earliestNextPollMs, nextGeneralMs) : nextGeneralMs;

    const inGeneralFailureBackoff =
      !options.force &&
      settings?.last_punch_sync_status === 'failed' &&
      Boolean(settings?.next_scheduled_poll_at) &&
      now.getTime() < new Date(String(settings.next_scheduled_poll_at)).getTime();

    if (!options.force && pendingWorkerIds.size === 0 && ((!generalPollDue && !dailyReconcileDue) || inGeneralFailureBackoff)) {
      const preservedNextIso = inGeneralFailureBackoff
        ? String(settings?.next_scheduled_poll_at)
        : new Date(effectiveNextMs).toISOString();

      await supabase
        .from('geovictoria_integration_settings')
        .update({
          next_scheduled_poll_at: preservedNextIso,
          updated_at: now.toISOString(),
        })
        .eq('id', 1);

      await supabase
        .rpc('increment_geovictoria_api_metrics', {
          p_metric_date: todayCl,
          p_skipped_cycles: 1,
          p_skipped_worker_queries: activeCount,
        })
        .then(() => undefined, () => undefined);

      return {
        success: true as const,
        skipped: true as const,
        reason: inGeneralFailureBackoff ? 'general_poll_backoff_after_failure' : 'no_workers_pending_poll',
        pendingWorkers: 0,
        nextScheduledPollAt: preservedNextIso,
        apiCalls: 0,
      };
    }

    let mode: 'smart' | 'general' | 'daily_reconcile' = 'smart';
    let lookbackHours = 36;
    let personnelIdsFilter: string[] | undefined = Array.from(pendingWorkerIds);
    let skippedWorkersCount = Math.max(0, activeCount - pendingWorkerIds.size);

    if (dailyReconcileDue && !inGeneralFailureBackoff) {
      mode = 'daily_reconcile';
      const days = Math.max(1, Math.min(14, Number(settings?.daily_reconciliation_days ?? 3)));
      lookbackHours = days * 24;
      personnelIdsFilter = undefined;
      skippedWorkersCount = 0;
    } else if ((generalPollDue && !inGeneralFailureBackoff) || options.force) {
      mode = 'general';
      lookbackHours = 48;
      personnelIdsFilter = undefined;
      skippedWorkersCount = 0;
    }

    const startDate = new Date(now.getTime() - lookbackHours * 60 * 60 * 1000);
    const importRes = await importGeoVictoriaPunches(supabase, {
      startDate,
      endDate: now,
      actorUserId: options.actorUserId || null,
      maxWorkersPerBatch: 10,
      personnelIdsFilter,
      mode,
      skippedWorkersCount,
    });

    const polledSet = personnelIdsFilter ? new Set(personnelIdsFilter) : null;
    const polledAsgIds = stateUpserts
      .filter((s) => !polledSet || polledSet.has(String(s.personnel_id)))
      .map((s) => String(s.shift_assignment_id));

    if (importRes.success) {
      if (polledAsgIds.length > 0) {
        await supabase
          .from('geovictoria_poll_state')
          .update({
            last_successful_poll_at: now.toISOString(),
            last_poll_error: null,
            updated_at: now.toISOString(),
          })
          .in('shift_assignment_id', polledAsgIds);
      }

      for (const item of retryIncrementAsgs) {
        await supabase
          .from('geovictoria_poll_state')
          .update({ frequent_retries_used: item.nextRetries, updated_at: now.toISOString() })
          .eq('shift_assignment_id', item.id);
      }

      const settingsPatch: Record<string, unknown> = {
        next_scheduled_poll_at: new Date(effectiveNextMs).toISOString(),
        updated_at: now.toISOString(),
      };
      if (mode === 'general' || mode === 'daily_reconcile') {
        settingsPatch.last_general_poll_at = now.toISOString();
      }
      if (mode === 'daily_reconcile') {
        settingsPatch.last_daily_reconcile_date = todayCl;
      }
      await supabase.from('geovictoria_integration_settings').update(settingsPatch).eq('id', 1);

      return {
        ...importRes,
        skipped: false as const,
        mode,
        pendingWorkers: pendingWorkerIds.size,
        nextScheduledPollAt: new Date(effectiveNextMs).toISOString(),
      };
    }

    if (polledAsgIds.length > 0) {
      await supabase
        .from('geovictoria_poll_state')
        .update({
          last_poll_error: importRes.error,
          updated_at: now.toISOString(),
        })
        .in('shift_assignment_id', polledAsgIds);
    }

    let nextPollIso = new Date(effectiveNextMs).toISOString();
    if (mode === 'general' || mode === 'daily_reconcile') {
      const { data: recentRuns } = await supabase
        .from('geovictoria_sync_runs')
        .select('status')
        .eq('run_type', 'punch_import')
        .order('started_at', { ascending: false })
        .limit(5);
      let consecutiveFailures = 0;
      for (const r of (recentRuns || []) as Array<{ status: string }>) {
        if (r.status === 'failed') consecutiveFailures++;
        else break;
      }
      const backoffSchedule = [15, 30, 60];
      const backoffMinutes = Math.max(
        backoffSchedule[Math.min(Math.max(0, consecutiveFailures - 1), backoffSchedule.length - 1)],
        Math.min(60, generalIntervalMin)
      );
      nextPollIso = new Date(now.getTime() + backoffMinutes * 60_000).toISOString();
      await supabase
        .from('geovictoria_integration_settings')
        .update({
          next_scheduled_poll_at: nextPollIso,
          updated_at: now.toISOString(),
        })
        .eq('id', 1);
    }

    return {
      ...importRes,
      skipped: false as const,
      mode,
      pendingWorkers: pendingWorkerIds.size,
      nextScheduledPollAt: nextPollIso,
    };
  } catch (err: unknown) {
    const msg = formatUnknownError(err, 'Error interno en cron inteligente GeoVictoria');
    await supabase
      .from('geovictoria_integration_settings')
      .update({
        last_punch_sync_status: 'failed',
        last_punch_sync_error: msg,
        updated_at: now.toISOString(),
      })
      .eq('id', 1)
      .then(() => undefined, () => undefined);

    await supabase
      .from('geovictoria_sync_runs')
      .insert({
        run_type: 'punch_import',
        status: 'failed',
        period_start: now.toISOString(),
        period_end: now.toISOString(),
        records_fetched: 0,
        error_message: msg,
        details: { mode: 'smart_cron', phase: 'cron_orchestrator' },
        triggered_by: options.actorUserId || null,
        finished_at: now.toISOString(),
      })
      .then(() => undefined, () => undefined);

    await supabase
      .rpc('increment_geovictoria_api_metrics', {
        p_metric_date: getCurrentChileDateStr(now),
        p_error_calls: 1,
      })
      .then(() => undefined, () => undefined);

    return {
      success: false as const,
      error: msg,
      skipped: false as const,
      mode: 'smart' as const,
      pendingWorkers: 0,
      apiCalls: 0,
    };
  } finally {
    await supabase.rpc('release_geovictoria_cron_lock', { p_owner: lockOwner }).then(() => undefined, () => undefined);
  }
}

export async function reconcileAttendanceRange(
  supabase: SupabaseClient,
  startDate: string,
  endDate: string,
  opts: { syncHealthy?: boolean; now?: Date; polledPersonnelIds?: Set<string> } = {}
): Promise<number> {
  const now = opts.now || new Date();

  const [
    { data: settings },
    { data: assignments },
    { data: leaves },
    { data: services },
    { data: existingRecords },
    { data: closedClosures },
    { data: pollStates },
    { data: allShifts },
    { data: allPersonnel },
  ] = await Promise.all([
    supabase.from('geovictoria_integration_settings').select('*').eq('id', 1).maybeSingle(),
    supabase
      .from('shift_assignments')
      .select(
        'id, personnel_id, shift_id, date, area_id, position_id, status, is_extra, is_published, is_manual, is_confirmed, operational_leave_paid'
      )
      .gte('date', startDate)
      .lte('date', endDate)
      .eq('is_published', true),
    supabase
      .from('leaves')
      .select('id, personnel_id, type, start_date, end_date, status')
      .eq('status', 'approved')
      .lte('start_date', endDate)
      .gte('end_date', startDate),
    supabase.from('attendance_services').select('*').eq('is_active', true),
    supabase
      .from('attendance_records')
      .select(
        'shift_assignment_id, status, incident_type, incident_status, incident_notes, geofence_status, rectified_by, rectified_entry_at, rectified_exit_at, regularization_status, early_exit_authorized, authorized_tardiness_minutes, approved_overtime_minutes'
      )
      .gte('operational_date', startDate)
      .lte('operational_date', endDate),
    supabase
      .from('attendance_monthly_closures')
      .select('period_start, period_end')
      .eq('status', 'closed')
      .lte('period_start', endDate)
      .gte('period_end', startDate),
    supabase
      .from('geovictoria_poll_state')
      .select('shift_assignment_id, last_successful_poll_at')
      .gte('operational_date', startDate)
      .lte('operational_date', endDate),
    supabase.from('shifts').select('id, name, start_time, end_time, geov, duration_hours'),
    supabase.from('personnel').select('id, company_id'),
  ]);

  const hasSuccessfulPunchImport =
    settings?.last_punch_sync_status === 'success' && Boolean(settings?.last_punch_sync_at);
  const syncHealthy =
    opts.syncHealthy === false ? false : opts.syncHealthy === true ? true : hasSuccessfulPunchImport;

  const pollStateByAsg = new Map(
    ((pollStates || []) as Array<{ shift_assignment_id: string; last_successful_poll_at: string | null }>).map((p) => [
      p.shift_assignment_id,
      p,
    ])
  );

  const closedRanges = (closedClosures || []) as Array<{ period_start: string; period_end: string }>;
  const isClosedDate = (d: string) => closedRanges.some((c) => d >= c.period_start && d <= c.period_end);

  if (!assignments || assignments.length === 0) return 0;

  const punchEndIso = `${format(addDays(parseISO(endDate), 1), 'yyyy-MM-dd')}T23:59:59Z`;
  const punchStartIso = `${format(addDays(parseISO(startDate), -1), 'yyyy-MM-dd')}T00:00:00Z`;
  const { data: punchesRaw } = await supabase
    .from('geovictoria_punches')
    .select('id, personnel_id, punch_at, punch_type, origin, modality, box_sn, geofence_raw_status, is_regularized')
    .gte('punch_at', punchStartIso)
    .lte('punch_at', punchEndIso);

  const punchesByPerson = new Map<string, CandidatePunch[]>();
  for (const p of (punchesRaw || []) as Array<{
    id: string;
    personnel_id: string | null;
    punch_at: string;
    punch_type: 'entry' | 'exit';
    origin: string | null;
    modality: PunchModality;
    box_sn: string | null;
    geofence_raw_status: string | null;
    is_regularized: boolean;
  }>) {
    if (!p.personnel_id) continue;
    const list = punchesByPerson.get(p.personnel_id) || [];
    list.push({
      id: p.id,
      punch_at: new Date(p.punch_at),
      punch_type: p.punch_type,
      origin: p.origin,
      modality: p.modality,
      box_sn: p.box_sn,
      geofence_raw_status: p.geofence_raw_status,
      is_regularized: Boolean(p.is_regularized),
    });
    punchesByPerson.set(p.personnel_id, list);
  }

  interface ExistingAttLite {
    shift_assignment_id: string;
    status?: string | null;
    incident_type: string | null;
    incident_status?: string | null;
    incident_notes?: string | null;
    geofence_status: string;
    rectified_by: string | null;
    rectified_entry_at?: string | null;
    rectified_exit_at?: string | null;
    regularization_status?: string | null;
    early_exit_authorized?: boolean | null;
    authorized_tardiness_minutes?: number | null;
    approved_overtime_minutes: number;
  }

  const existingByAsg = new Map<string, ExistingAttLite>(
    ((existingRecords || []) as ExistingAttLite[]).map((r) => [r.shift_assignment_id, r])
  );

  interface ServiceLite {
    id: string;
    client_id: string;
    area_id: string | null;
    position_id: string | null;
    allow_early_exit: boolean;
    allowed_marking_modality: 'clock' | 'mobile_app' | 'mixed';
    authorized_box_sns: string[];
  }

  const activeServices = (services || []) as ServiceLite[];
  const approvedLeaves = (leaves || []) as Array<{ personnel_id: string; start_date: string; end_date: string }>;

  interface ShiftLite {
    id: string;
    name?: string | null;
    start_time?: string;
    end_time?: string;
    geov?: number | null;
    duration_hours?: number | null;
  }

  interface PersonnelLite {
    id: string;
    company_id?: string | null;
  }

  const shiftById = new Map<string, ShiftLite>(
    ((allShifts || []) as ShiftLite[]).map((s) => [s.id, s])
  );
  const personnelById = new Map<string, PersonnelLite>(
    ((allPersonnel || []) as PersonnelLite[]).map((p) => [p.id, p])
  );

  interface ReconcileAsgRow {
    id: string;
    personnel_id: string;
    shift_id: string;
    date: string;
    area_id: string;
    position_id: string;
    is_extra: boolean | null;
    is_manual: boolean | null;
    is_confirmed: boolean | null;
    operational_leave_paid: boolean | null;
    shift: ShiftLite | null;
    personnel: PersonnelLite | null;
  }

  const upserts: Array<Record<string, unknown>> = [];
  for (const asgRaw of assignments as unknown as Array<Omit<ReconcileAsgRow, 'shift' | 'personnel'>>) {
    const asg: ReconcileAsgRow = {
      ...asgRaw,
      shift: shiftById.get(asgRaw.shift_id) || null,
      personnel: personnelById.get(asgRaw.personnel_id) || null,
    };
    if (!asg.shift?.start_time || !asg.shift?.end_time || !asg.personnel) continue;
    if (isClosedDate(asg.date)) continue;

    const existing = existingByAsg.get(asg.id);
    const hasLeave = approvedLeaves.some(
      (l) => l.personnel_id === asg.personnel_id && asg.date >= l.start_date && asg.date <= l.end_date
    );
    const isCancelledAsg = (asg as { status?: string | null }).status === 'cancelled';
    if (isCancelledAsg && !existing && !hasLeave) {
      continue;
    }
    const service =
      activeServices.find((s) => s.position_id === asg.position_id && s.area_id === asg.area_id) ||
      activeServices.find((s) => s.area_id === asg.area_id) ||
      null;

    const isDayOff = Number(asg.shift?.geov) === GEOVICTORIA_ROSTER_CODES.DAY_OFF || (isCancelledAsg && !hasLeave);

    const scheduledHours = Number(asg.shift?.duration_hours || 8);
    const spanApproxHours =
      asg.shift.end_time > asg.shift.start_time
        ? Number(asg.shift.end_time.slice(0, 2)) - Number(asg.shift.start_time.slice(0, 2))
        : 24 - Number(asg.shift.start_time.slice(0, 2)) + Number(asg.shift.end_time.slice(0, 2));
    const breakMinutes = Math.max(0, Math.round((spanApproxHours - scheduledHours) * 60));

    const personPunches = punchesByPerson.get(asg.personnel_id) || [];
    const pollState = pollStateByAsg.get(asg.id);
    const hasRecentWorkerPoll =
      !pollState ||
      Boolean(pollState.last_successful_poll_at) ||
      Boolean(opts.polledPersonnelIds?.has(asg.personnel_id)) ||
      personPunches.length > 0;
    const isUnconfirmedManualEdit = !asg.is_extra && Boolean(asg.is_manual) && !asg.is_confirmed;
    const assignmentSyncHealthy = syncHealthy && hasRecentWorkerPoll && !isUnconfirmedManualEdit;

    const calcRaw = calculateOperationalAttendance({
      operationalDate: asg.date,
      startTime: asg.shift.start_time,
      endTime: asg.shift.end_time,
      now,
      isDayOff,
      hasApprovedLeave: hasLeave || Boolean(asg.operational_leave_paid),
      syncHealthy: assignmentSyncHealthy,
      punches: personPunches,
      policy: {
        allowEarlyOvertime: Boolean(settings?.allow_early_overtime ?? false),
        allowPostOvertime: Boolean(settings?.allow_post_overtime ?? true),
        serviceAllowEarlyExit: Boolean(service?.allow_early_exit ?? false),
        allowedMarkingModality: service?.allowed_marking_modality || 'mixed',
        authorizedBoxSns: Array.isArray(service?.authorized_box_sns) ? service.authorized_box_sns : [],
        breakMinutes,
        missingEntryAlertMinutes: Number(settings?.missing_entry_alert_minutes ?? 10),
        missingExitAlertMinutes: Number(settings?.missing_exit_alert_minutes ?? 15),
      },
      rectifiedOutsideGeofence: Boolean(existing?.rectified_by && existing?.geofence_status === 'outside_geofence'),
      existingIncidentType: existing?.incident_type || null,
    });

    const hasRectifiedEntry = Boolean(existing?.rectified_entry_at);
    const hasRectifiedExit = Boolean(existing?.rectified_exit_at);
    const effectivePunches: CandidatePunch[] =
      hasRectifiedEntry || hasRectifiedExit
        ? [
            ...personPunches.filter(
              (p) => !(hasRectifiedEntry && p.punch_type === 'entry') && !(hasRectifiedExit && p.punch_type === 'exit')
            ),
            ...(hasRectifiedEntry
              ? [
                  {
                    id: `rectified_entry_${asg.id}`,
                    punch_at: new Date(existing!.rectified_entry_at!),
                    punch_type: 'entry' as const,
                    origin: 'HRM_RECTIFIED',
                    modality: 'web' as const,
                    box_sn: null,
                    geofence_raw_status: 'ok',
                    is_regularized: true,
                  },
                ]
              : []),
            ...(hasRectifiedExit
              ? [
                  {
                    id: `rectified_exit_${asg.id}`,
                    punch_at: new Date(existing!.rectified_exit_at!),
                    punch_type: 'exit' as const,
                    origin: 'HRM_RECTIFIED',
                    modality: 'web' as const,
                    box_sn: null,
                    geofence_raw_status: 'ok',
                    is_regularized: true,
                  },
                ]
              : []),
          ]
        : personPunches;

    const calc =
      hasRectifiedEntry || hasRectifiedExit
        ? calculateOperationalAttendance({
            operationalDate: asg.date,
            startTime: asg.shift.start_time,
            endTime: asg.shift.end_time,
            now,
            isDayOff,
            hasApprovedLeave: hasLeave || Boolean(asg.operational_leave_paid),
            syncHealthy: assignmentSyncHealthy,
            punches: effectivePunches,
            policy: {
              allowEarlyOvertime: Boolean(settings?.allow_early_overtime ?? false),
              allowPostOvertime: Boolean(settings?.allow_post_overtime ?? true),
              serviceAllowEarlyExit: Boolean(service?.allow_early_exit ?? false),
              allowedMarkingModality: service?.allowed_marking_modality || 'mixed',
              authorizedBoxSns: Array.isArray(service?.authorized_box_sns) ? service.authorized_box_sns : [],
              breakMinutes,
              missingEntryAlertMinutes: Number(settings?.missing_entry_alert_minutes ?? 10),
              missingExitAlertMinutes: Number(settings?.missing_exit_alert_minutes ?? 15),
            },
            rectifiedOutsideGeofence: Boolean(existing?.rectified_by && existing?.geofence_status === 'outside_geofence'),
            existingIncidentType: existing?.incident_type || null,
          })
        : calcRaw;

    const isTransportJustified = existing?.incident_type === 'transport_delay';
    const isAuthorizedTardiness = existing?.incident_type === 'authorized_tardiness';
    const authorizedLateMins = isAuthorizedTardiness
      ? Math.max(0, Number((existing as { authorized_tardiness_minutes?: number | null })?.authorized_tardiness_minutes || 0))
      : 0;
    const isClassifiedAbsence =
      existing?.incident_status === 'admin_resolved' ||
      ['called_sick', 'medical_attention_receipt', 'justified_absence', 'unexcused_no_notice'].includes(
        existing?.incident_type || ''
      );
    const hasRealPunches = Boolean(calc.entryPunch || calc.exitPunch);

    const effectiveTardiness = isTransportJustified
      ? 0
      : isAuthorizedTardiness
      ? Math.max(0, calc.tardinessMinutes - authorizedLateMins)
      : calc.tardinessMinutes;
    let effectiveStatus: string =
      (isTransportJustified || (isAuthorizedTardiness && effectiveTardiness === 0)) && calc.status === 'late'
        ? 'present'
        : calc.status;
    let effectiveAutoComment: string | null = isTransportJustified
      ? 'ATRASO JUSTIFICADO POR TRANSPORTE'
      : isAuthorizedTardiness
      ? effectiveTardiness === 0
        ? 'ATRASO AUTORIZADO'
        : `ATRASO AUTORIZADO PARCIAL (${authorizedLateMins}m)`
      : calc.autoComment;
    let preservedIncidentType: string | null | undefined = undefined;
    let preservedIncidentNotes: string | null | undefined = undefined;

    if (isClassifiedAbsence && !hasRealPunches && existing?.status) {
      // Preserve valid absence classification when no GeoVictoria punches exist
      effectiveStatus = existing.status;
      effectiveAutoComment = null;
    } else if (
      isClassifiedAbsence &&
      hasRealPunches &&
      existing?.incident_status === 'supervisor_reviewed'
    ) {
      // Contradictory punches arrived after supervisor reported absence: flag for review without erasing punches
      preservedIncidentType = 'pending_confirmation';
      preservedIncidentNotes = `Contradicción: ausencia informada por supervisor (${existing.incident_type}) con marcación posterior en GeoVictoria.`;
    }

    upserts.push({
      shift_assignment_id: asg.id,
      personnel_id: asg.personnel_id,
      operational_date: asg.date,
      company_id: asg.personnel?.company_id || null,
      area_id: asg.area_id,
      position_id: asg.position_id,
      shift_id: asg.shift_id,
      client_id: service?.client_id || null,
      service_id: service?.id || null,
      is_extra: Boolean(asg.is_extra),
      scheduled_start_at: calc.scheduledStartAt.toISOString(),
      scheduled_end_at: calc.scheduledEndAt.toISOString(),
      break_minutes: breakMinutes,
      crosses_midnight: calc.crossesMidnight,
      entry_punch_id: calcRaw.entryPunch?.id || null,
      exit_punch_id: calcRaw.exitPunch?.id || null,
      actual_entry_at: calcRaw.entryPunch?.punch_at.toISOString() || null,
      actual_exit_at: calcRaw.exitPunch?.punch_at.toISOString() || null,
      interpreted_entry_at: calcRaw.interpretedEntryAt ? calcRaw.interpretedEntryAt.toISOString() : null,
      interpreted_exit_at: calcRaw.interpretedExitAt ? calcRaw.interpretedExitAt.toISOString() : null,
      entry_interpretation_status: hasRectifiedEntry ? 'correct' : calcRaw.entryInterpretationStatus,
      exit_interpretation_status: hasRectifiedExit ? 'correct' : calcRaw.exitInterpretationStatus,
      rectified_entry_at: existing?.rectified_entry_at || null,
      rectified_exit_at: existing?.rectified_exit_at || null,
      entry_origin: calcRaw.entryPunch?.origin || null,
      exit_origin: calcRaw.exitPunch?.origin || null,
      entry_modality: calcRaw.entryPunch?.modality || null,
      exit_modality: calcRaw.exitPunch?.modality || null,
      entry_box_sn: calcRaw.entryPunch?.box_sn || null,
      exit_box_sn: calcRaw.exitPunch?.box_sn || null,
      status: effectiveStatus,
      worked_minutes: calc.workedMinutes,
      raw_tardiness_minutes: calc.tardinessMinutes,
      tardiness_minutes: effectiveTardiness,
      early_exit_minutes: calc.earlyExitMinutes,
      early_arrival_minutes: calc.earlyArrivalMinutes,
      post_exit_overtime_minutes: calc.postExitOvertimeMinutes,
      early_overtime_minutes: calc.earlyOvertimeMinutes,
      approved_overtime_minutes: existing?.rectified_by
        ? existing.approved_overtime_minutes
        : calc.approvedOvertimeMinutes,
      geofence_status: existing?.rectified_by ? existing.geofence_status : calc.geofenceStatus,
      auto_comment: effectiveAutoComment,
      early_exit_authorized: existing?.rectified_by ? Boolean(existing.early_exit_authorized) : calc.earlyExitAuthorized,
      regularization_status:
        existing?.rectified_by && (hasRectifiedEntry || hasRectifiedExit)
          ? existing.regularization_status || 'pending_gv'
          : calc.regularizationStatus,
      ...(preservedIncidentType ? { incident_type: preservedIncidentType } : {}),
      ...(preservedIncidentNotes ? { incident_notes: preservedIncidentNotes } : {}),
      updated_at: new Date().toISOString(),
    });
  }

  for (let i = 0; i < upserts.length; i += 200) {
    const chunk = upserts.slice(i, i + 200);
    const { error: recErr } = await supabase
      .from('attendance_records')
      .upsert(chunk, { onConflict: 'shift_assignment_id' });
    if (recErr) throw recErr;
  }

  return upserts.length;
}

export type FailedPlanningClassification = 'pending_real_change' | 'already_matches' | 'obsolete' | 'conflict';

export interface ClassifiedFailedPlanningItem {
  itemId: string;
  sourceId: string;
  personnelId: string | null;
  personnelName: string;
  userIdentifier: string;
  classification: FailedPlanningClassification;
  reason: string;
  queuedExternalShiftId: string;
  queuedGvShiftId: string;
  hrmTargetCode: string | null;
  gvCurrentShiftIds: string[];
}

export async function classifyFailedPlanningItemsForDate(
  supabase: SupabaseClient,
  date: string,
  options?: { client?: GeoVictoriaApiClient }
): Promise<{
  success: boolean;
  date: string;
  totalFailed: number;
  items: ClassifiedFailedPlanningItem[];
  summary: Record<FailedPlanningClassification, number>;
  error?: string;
}> {
  const emptySummary: Record<FailedPlanningClassification, number> = {
    pending_real_change: 0,
    already_matches: 0,
    obsolete: 0,
    conflict: 0,
  };

  try {
    const [{ data: failedItems, error: fErr }, { data: asgs }, { data: dayLeaves }, { data: shiftMaps }] =
      await Promise.all([
        supabase
          .from('geovictoria_sync_items')
          .select('id, source_id, personnel_id, user_identifier, target_date, payload')
          .eq('target_date', date)
          .eq('operation_type', 'planning_upsert')
          .eq('status', 'failed')
          .order('created_at', { ascending: true }),
        supabase
          .from('shift_assignments')
          .select('id, personnel_id, status, is_published, is_extra, shift:shifts(geov, name), personnel:personnel(first_name, last_name_father)')
          .eq('date', date)
          .eq('is_extra', false),
        supabase
          .from('leaves')
          .select('personnel_id, type, reason')
          .eq('status', 'approved')
          .lte('start_date', date)
          .gte('end_date', date),
        supabase.from('geovictoria_shift_maps').select('external_shift_id, gv_shift_id'),
      ]);

    if (fErr) throw fErr;
    const rows = (failedItems || []) as Array<{
      id: string;
      source_id: string;
      personnel_id: string | null;
      user_identifier: string;
      target_date: string;
      payload: Record<string, unknown> | null;
    }>;

    if (rows.length === 0) {
      return { success: true, date, totalFailed: 0, items: [], summary: emptySummary };
    }

    const asgById = new Map<string, Record<string, unknown>>();
    for (const a of (asgs || []) as Array<Record<string, unknown>>) {
      asgById.set(String(a.id), a);
    }

    const leavePersonnelOnDate = new Set(
      ((dayLeaves || []) as Array<{ personnel_id: string; type?: string | null; reason?: string | null }>)
        .filter((l) => !isFreeDayRequest(l))
        .map((l) => l.personnel_id)
    );

    const shiftIdByExtCode = new Map(
      ((shiftMaps || []) as Array<{ external_shift_id: string; gv_shift_id: string }>).map((m) => [
        String(m.external_shift_id),
        m.gv_shift_id,
      ])
    );

    const client = options?.client ?? new GeoVictoriaApiClient(undefined, 30);
    const d14Start = `${date.replace(/-/g, '')}000000`;
    const d14End = `${date.replace(/-/g, '')}235959`;
    const uniqueRuts = Array.from(new Set(rows.map((r) => normalizeGeoVictoriaIdentifier(r.user_identifier)).filter((r): r is string => Boolean(r))));
    const gvIntervalsByRut = new Map<string, Array<{ Date?: string; Shifts?: Array<{ Id?: string | number }> }>>();

    for (let i = 0; i < uniqueRuts.length; i += 10) {
      const batch = uniqueRuts.slice(i, i + 10);
      const bookRes = await client.fetchAttendanceBook(d14Start, d14End, batch);
      if (!bookRes.ok) {
        return {
          success: false,
          date,
          totalFailed: rows.length,
          items: [],
          summary: emptySummary,
          error: bookRes.error || bookRes.rawPreview || 'Error consultando AttendanceBook en GeoVictoria',
        };
      }
      for (const u of bookRes.data?.Users || []) {
        const uRut = normalizeGeoVictoriaIdentifier(u.Identifier);
        if (uRut && Array.isArray(u.PlannedInterval)) {
          gvIntervalsByRut.set(uRut, u.PlannedInterval);
        }
      }
    }

    const compactDate = date.replace(/-/g, '');
    const classified: ClassifiedFailedPlanningItem[] = [];

    for (const row of rows) {
      const p = row.payload || {};
      const queuedExt = String(p.external_shift_id ?? '');
      const queuedGvShiftId = String(p.SHIFT_ID ?? '');
      const asg = asgById.get(String(row.source_id));
      const personObj = asg
        ? Array.isArray(asg.personnel)
          ? (asg.personnel[0] as Record<string, unknown>)
          : (asg.personnel as Record<string, unknown>)
        : null;
      const shiftObj = asg
        ? Array.isArray(asg.shift)
          ? (asg.shift[0] as Record<string, unknown>)
          : (asg.shift as Record<string, unknown>)
        : null;
      const personnelName = personObj
        ? `${String(personObj.first_name || '')} ${String(personObj.last_name_father || '')}`.trim()
        : row.user_identifier;

      const rut = normalizeGeoVictoriaIdentifier(row.user_identifier) || row.user_identifier;
      const intervals = gvIntervalsByRut.get(rut);
      const iv = intervals?.find((x) => String(x.Date || '').replace(/-/g, '').startsWith(compactDate));
      const gvCurrentShiftIds = (iv?.Shifts || []).map((s) => String(s.Id || '')).filter(Boolean);

      let classification: FailedPlanningClassification;
      let reason: string;
      let hrmTargetCode: string | null = null;

      if (!asg || asg.is_published !== true) {
        classification = 'obsolete';
        reason = 'Asignación inexistente o no publicada actualmente en HRM';
      } else {
        const hasApprovedLeave = leavePersonnelOnDate.has(String(asg.personnel_id));
        hrmTargetCode =
          asg.status === 'cancelled' && !hasApprovedLeave
            ? String(GEOVICTORIA_ROSTER_CODES.DAY_OFF)
            : String(shiftObj?.geov ?? GEOVICTORIA_ROSTER_CODES.DAY_OFF);
        const hrmGvShiftId = shiftIdByExtCode.get(hrmTargetCode) || '';

        if (hrmTargetCode !== queuedExt || (hrmGvShiftId && hrmGvShiftId !== queuedGvShiftId)) {
          classification = 'obsolete';
          reason = `El ítem encolado (${queuedExt}) ya no coincide con el estado vigente en HRM (${hrmTargetCode})`;
        } else if (!intervals) {
          classification = 'conflict';
          reason = 'Trabajador sin respuesta en AttendanceBook de GeoVictoria; revisar vinculación de RUT';
        } else if (!queuedGvShiftId) {
          classification = 'conflict';
          reason = `Falta SHIFT_ID mapeado en geovictoria_shift_maps para código ${queuedExt}`;
        } else if (doesGeoVictoriaPlanMatchTarget(intervals, date, queuedExt, queuedGvShiftId)) {
          classification = 'already_matches';
          reason = 'GeoVictoria ya tiene este turno programado; no requiere escritura';
        } else if (hasApprovedLeave) {
          classification = 'conflict';
          reason = 'Licencia/permiso aprobado vigente en HRM con diferencia de turno base en GeoVictoria';
        } else {
          classification = 'pending_real_change';
          reason = 'Diferencia real entre HRM publicado y GeoVictoria';
        }
      }

      emptySummary[classification]++;
      classified.push({
        itemId: row.id,
        sourceId: row.source_id,
        personnelId: row.personnel_id,
        personnelName,
        userIdentifier: row.user_identifier,
        classification,
        reason,
        queuedExternalShiftId: queuedExt,
        queuedGvShiftId,
        hrmTargetCode,
        gvCurrentShiftIds,
      });
    }

    return {
      success: true,
      date,
      totalFailed: rows.length,
      items: classified,
      summary: emptySummary,
    };
  } catch (err: unknown) {
    return {
      success: false,
      date,
      totalFailed: 0,
      items: [],
      summary: emptySummary,
      error: formatUnknownError(err, 'Error clasificando ítems fallidos'),
    };
  }
}

function formatChileHHmm(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

/**
 * B.2: Encola justificación parcial (atraso o salida anticipada) o su reversión hacia GeoVictoria.
 * Usa exclusivamente TimeOff/Upsert con StartTime/EndTime (HH:mm) o TimeOff/Delete, nunca permisos de día completo.
 * Requiere un tipo parcial explícito mapeado en geovictoria_timeoff_type_maps (tardiness_justified / early_exit_authorized).
 */
export async function enqueueAttendanceJustificationGeoVictoriaSync(
  supabase: SupabaseClient,
  params: {
    attendanceRecordId: string;
    kind: 'tardiness_justified' | 'early_exit_authorized';
    action: 'upsert' | 'delete';
    actorUserId?: string | null;
  }
): Promise<{ queued: boolean; reason?: string }> {
  const [{ data: rec }, { data: typeMap }] = await Promise.all([
    supabase
      .from('attendance_records')
      .select('id, personnel_id, operational_date, scheduled_start_at, scheduled_end_at, actual_entry_at, actual_exit_at, personnel:personnel(rut)')
      .eq('id', params.attendanceRecordId)
      .maybeSingle(),
    supabase
      .from('geovictoria_timeoff_type_maps')
      .select('gv_timeoff_type_id')
      .eq('hrm_leave_key', params.kind)
      .maybeSingle(),
  ]);

  if (!rec) return { queued: false, reason: 'record_not_found' };
  const { data: activeSickLeave } = await supabase
    .from('leaves')
    .select('id')
    .eq('personnel_id', rec.personnel_id)
    .eq('status', 'approved')
    .eq('type', 'sick')
    .lte('start_date', rec.operational_date)
    .gte('end_date', rec.operational_date)
    .limit(1)
    .maybeSingle();
  if (activeSickLeave?.id) {
    return { queued: false, reason: 'blocked_by_approved_medical_leave' };
  }

  if (!typeMap?.gv_timeoff_type_id) {
    return { queued: false, reason: 'partial_timeoff_type_not_configured' };
  }

  const personObj = Array.isArray(rec.personnel) ? rec.personnel[0] : rec.personnel;
  const rut = normalizeGeoVictoriaIdentifier((personObj as { rut?: string } | null)?.rut);
  if (!rut) return { queued: false, reason: 'missing_rut' };

  const startTime =
    params.kind === 'tardiness_justified'
      ? formatChileHHmm(rec.scheduled_start_at)
      : formatChileHHmm(rec.actual_exit_at);
  const endTime =
    params.kind === 'tardiness_justified'
      ? formatChileHHmm(rec.actual_entry_at)
      : formatChileHHmm(rec.scheduled_end_at);

  if (!startTime || !endTime || startTime >= endTime) {
    return { queued: false, reason: 'insufficient_partial_time_window' };
  }

  const compactDate = String(rec.operational_date).replace(/-/g, '');
  const StartDate = `${compactDate}000000`;
  const EndDate = `${compactDate}235959`;

  if (params.action === 'delete') {
    return enqueueGeoVictoriaSyncItem(supabase, {
      operationType: 'timeoff_delete',
      sourceTable: 'attendance_records',
      sourceId: rec.id,
      personnelId: rec.personnel_id,
      userIdentifier: rut,
      targetDate: rec.operational_date,
      payload: {
        UserIdentifier: rut,
        TimeOffTypeId: typeMap.gv_timeoff_type_id,
        StartDate,
        EndDate,
        StartTime: startTime,
        EndTime: endTime,
      },
      actorUserId: params.actorUserId,
    });
  }

  return enqueueGeoVictoriaSyncItem(supabase, {
    operationType: 'timeoff_upsert',
    sourceTable: 'attendance_records',
    sourceId: rec.id,
    personnelId: rec.personnel_id,
    userIdentifier: rut,
    targetDate: rec.operational_date,
    payload: {
      UserIdentifier: rut,
      TimeOffTypeId: typeMap.gv_timeoff_type_id,
      StartDate,
      EndDate,
      StartTime: startTime,
      EndTime: endTime,
      CreatedByIdentifier: rut,
      justification_kind: params.kind,
    },
    actorUserId: params.actorUserId,
  });
}
