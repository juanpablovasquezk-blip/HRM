'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { parseISO, eachDayOfInterval, format } from 'date-fns';
import { reportDeps } from '../report-deps';
import {
  fetchActivePersonnelForFilter,
  fetchGeoVictoriaExportLogs,
  fetchPermisosInputs,
  insertGeoVictoriaExportLog,
  markGeovDownloaded,
  sanitizeIds,
} from '../report-queries';
import { buildPermisosExportRows, type GeoVictoriaPermisoRow } from '@/lib/geovictoria/export-utils';

export type GeoVictoriaPermisoRecord = GeoVictoriaPermisoRow;

export interface PersonnelFilterItem {
  id: string;
  first_name: string;
  last_name_father: string;
}

export async function getPersonnelForFilter(): Promise<{ data: PersonnelFilterItem[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [] };
  const supabase = await createClient();
  // rls-migrated: proyección operacional vía report-queries
  const data = await fetchActivePersonnelForFilter(supabase, reportDeps);
  return { data };
}

export async function getGeoVictoriaPermisosHistory(): Promise<{ data: any[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [] };
  const supabase = await createClient();
  const data = await fetchGeoVictoriaExportLogs(supabase, 'permisos', 10);
  return { data };
}

export async function getGeoVictoriaPermisosData(filters: {
  startDate: string;
  endDate: string;
  onlyNew: boolean;
  personnelIds?: string[];
}): Promise<{
  data: GeoVictoriaPermisoRecord[];
  leaveIds: string[];
  assignmentIds: string[];
  pendingHistoricalReviewCount: number;
}> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [], leaveIds: [], assignmentIds: [], pendingHistoricalReviewCount: 0 };
  const supabase = await createClient();

  try {
    // rls-migrated: proyecciones operacionales (personnel + get_report_leaves_export) y shift_assignments con cliente de usuario
    const inputs = await fetchPermisosInputs(supabase, reportDeps, filters);
    if (!inputs) {
      return { data: [], leaveIds: [], assignmentIds: [], pendingHistoricalReviewCount: 0 };
    }
    const {
      personnelList,
      leavesRaw,
      allVacSickLeaves,
      operationalPaidAssignments,
      historicalCancelled,
    } = inputs;

    const personnelMap = new Map<string, string>();
    personnelList.forEach((p) => personnelMap.set(p.id, p.rut));

    // Identificar cancelaciones históricas ordinarias no cubiertas por vacaciones/licencias (sin reclasificarlas)
    const leavesDatesSet = new Set<string>();
    (allVacSickLeaves || []).forEach((l) => {
      const start = parseISO(l.start_date);
      const end = parseISO(l.end_date);
      eachDayOfInterval({ start, end }).forEach((day) => {
        leavesDatesSet.add(`${l.personnel_id}_${format(day, 'yyyy-MM-dd')}`);
      });
    });

    const pendingHistoricalReviewCount = (historicalCancelled || []).filter(
      (a) => !leavesDatesSet.has(`${a.personnel_id}_${a.date}`)
    ).length;

    const { data, leaveIds, assignmentIds } = buildPermisosExportRows({
      personnelMap,
      leavesRaw: leavesRaw || [],
      operationalPaidAssignments: operationalPaidAssignments || [],
      startDate: filters.startDate,
      endDate: filters.endDate,
    });

    return { data, leaveIds, assignmentIds, pendingHistoricalReviewCount };
  } catch (error) {
    console.error('[GeoVictoriaPermisos] Error generating data:', error);
    return { data: [], leaveIds: [], assignmentIds: [], pendingHistoricalReviewCount: 0 };
  }
}

/**
 * Marca los permisos exportados como descargados y registra el historial de exportación.
 */
export async function markPermisosAsDownloaded(
  leaveIds: string[],
  assignmentIds: string[],
  meta?: { startDate: string; endDate: string; onlyNew: boolean; recordCount: number }
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  try {
    const cleanLeaveIds = sanitizeIds(leaveIds);
    const cleanAssignmentIds = sanitizeIds(assignmentIds);
    const userDb = await createClient();
    const nowIso = new Date().toISOString();

    await markGeovDownloaded(userDb, userDb, cleanLeaveIds, cleanAssignmentIds, nowIso);
    if (meta) {
      await insertGeoVictoriaExportLog(userDb, {
        export_type: 'permisos',
        exported_by: auth.userId,
        exported_by_email: auth.email ?? null,
        start_date: meta.startDate,
        end_date: meta.endDate,
        only_changes: meta.onlyNew,
        record_count: meta.recordCount,
        details: {
          leaves_count: cleanLeaveIds.length,
          operational_paid_count: cleanAssignmentIds.length,
        },
      });
    }

    return { success: true };
  } catch (err: any) {
    console.error('[GeoVictoriaPermisos] Error marking as downloaded:', err);
    return { success: false, error: err.message };
  }
}
