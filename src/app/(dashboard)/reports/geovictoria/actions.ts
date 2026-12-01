'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { format, parseISO, eachDayOfInterval } from 'date-fns';
import { reportDeps } from '../report-deps';
import {
  fetchActivePersonnelForFilter,
  fetchGeoVictoriaExportLogs,
  fetchGeoVictoriaInputs,
  insertGeoVictoriaExportLog,
  markGeovRosterDownloaded,
} from '../report-queries';
import {
  resolveRosterDayExport,
  selectPrimaryOrdinaryAssignment,
  type GeoVictoriaRosterRow,
  type RosterAssignmentInput,
} from '@/lib/geovictoria/export-utils';

export type GeoVictoriaRecord = GeoVictoriaRosterRow;

export interface PersonnelFilterItem {
  id: string;
  first_name: string;
  last_name_father: string;
}

export interface RosterExportEntry {
  id: string;
  hash: string;
}

export async function getPersonnelForFilter(): Promise<{ data: PersonnelFilterItem[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [] };
  const supabase = await createClient();
  // rls-migrated: proyección operacional vía report-queries
  const data = await fetchActivePersonnelForFilter(supabase, reportDeps);
  return { data };
}

export async function getGeoVictoriaExportHistory(): Promise<{ data: any[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [] };
  const supabase = await createClient();
  const data = await fetchGeoVictoriaExportLogs(supabase, 'roster', 10);
  return { data };
}

export async function getGeoVictoriaData(filters: {
  startDate: string;
  endDate: string;
  onlyManual: boolean;
  personnelIds?: string[];
  costCenterId?: string;
}): Promise<{
  data: GeoVictoriaRecord[];
  exportEntries: RosterExportEntry[];
  duplicateCount: number;
}> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [], exportEntries: [], duplicateCount: 0 };
  const supabase = await createClient();

  const start = parseISO(filters.startDate);
  const end = parseISO(filters.endDate);

  try {
    // rls-migrated: proyecciones operacionales (personnel + get_report_leaves_export) y shift_assignments publicados
    const { personnelList, assignments, leaves } = await fetchGeoVictoriaInputs(supabase, reportDeps, filters);
    if (!personnelList || personnelList.length === 0) {
      return { data: [], exportEntries: [], duplicateCount: 0 };
    }

    const groupedAssignments = new Map<string, RosterAssignmentInput[]>();
    (assignments || []).forEach((a: RosterAssignmentInput) => {
      const key = `${a.personnel_id}_${a.date}`;
      const list = groupedAssignments.get(key) || [];
      list.push(a);
      groupedAssignments.set(key, list);
    });

    const daysInRange = eachDayOfInterval({ start, end });
    const results: GeoVictoriaRecord[] = [];
    const exportEntries: RosterExportEntry[] = [];
    let duplicateCount = 0;

    for (const person of personnelList) {
      for (const day of daysInRange) {
        const dateStr = format(day, 'yyyy-MM-dd');
        const key = `${person.id}_${dateStr}`;
        const { primary: assignment, hasDuplicate } = selectPrimaryOrdinaryAssignment(
          groupedAssignments.get(key) || []
        );
        if (hasDuplicate) duplicateCount += 1;

        const resolved = resolveRosterDayExport({
          personRut: person.rut,
          dateStr,
          day,
          assignment,
          leaves: leaves || [],
          personnelId: person.id,
          costCenterId: filters.costCenterId,
        });

        // onlyManual (UI: "Solo Cambios / No Exportados") exporta cambios nuevos o modificados post-exportación
        if (filters.onlyManual) {
          if (!assignment || !resolved.isChangedSinceLastExport) {
            continue;
          }
        }

        results.push(resolved.record);
        if (resolved.assignmentId && resolved.currentHash) {
          exportEntries.push({ id: resolved.assignmentId, hash: resolved.currentHash });
        }
      }
    }

    return { data: results, exportEntries, duplicateCount };
  } catch (error) {
    console.error('Error generating GeoVictoria data:', error);
    return { data: [], exportEntries: [], duplicateCount: 0 };
  }
}

export async function markRosterAsDownloaded(params: {
  entries: RosterExportEntry[];
  startDate: string;
  endDate: string;
  onlyChanges: boolean;
  recordCount: number;
  duplicateCount?: number;
}): Promise<{ success: boolean; error?: string }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  try {
    const supabase = await createClient();
    const nowIso = new Date().toISOString();
    await markGeovRosterDownloaded(supabase, params.entries || [], nowIso);
    await insertGeoVictoriaExportLog(supabase, {
      export_type: 'roster',
      exported_by: auth.userId,
      exported_by_email: auth.email ?? null,
      start_date: params.startDate,
      end_date: params.endDate,
      only_changes: params.onlyChanges,
      record_count: params.recordCount,
      details: {
        marked_assignments: (params.entries || []).length,
        duplicate_collisions_resolved: params.duplicateCount ?? 0,
      },
    });
    return { success: true };
  } catch (err: any) {
    console.error('[GeoVictoriaRoster] Error marking as downloaded:', err);
    return { success: false, error: err.message };
  }
}
