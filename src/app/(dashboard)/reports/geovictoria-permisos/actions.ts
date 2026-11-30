'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { parseISO, eachDayOfInterval, differenceInCalendarDays, format } from 'date-fns';
import { reportDeps } from '../report-deps';
import { fetchActivePersonnelForFilter, fetchPermisosInputs, markGeovDownloaded, sanitizeIds } from '../report-queries';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GeoVictoriaPermisoRecord {
  RUT: string;
  'ID Tipo Permiso': number;
  Dia: number;
  Mes: number;
  'Año': number;
  Extension: number;
  Comentario: string;
  'Hora Inicio': null;
  'Hora Fin': null;
  Asignacion: null;
}

export interface PersonnelFilterItem {
  id: string;
  first_name: string;
  last_name_father: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanRut(rut: string | null | undefined): string {
  return (rut || '').replace(/[.\-]/g, '');
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function getPersonnelForFilter(): Promise<{ data: PersonnelFilterItem[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [] };
  const supabase = await createClient();
  // rls-migrated: proyección operacional vía report-queries
  const data = await fetchActivePersonnelForFilter(supabase, reportDeps);
  return { data };
}

export async function getGeoVictoriaPermisosData(filters: {
  startDate: string;
  endDate: string;
  onlyNew: boolean;          // true = SOLO CAMBIOS (not yet downloaded)
  personnelIds?: string[];
}): Promise<{ data: GeoVictoriaPermisoRecord[]; leaveIds: string[]; assignmentIds: string[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [], leaveIds: [], assignmentIds: [] };
  const supabase = await createClient();

  try {
    // rls-migrated: proyecciones operacionales (personnel + get_report_leaves_export) y shift_assignments con cliente de usuario
    const inputs = await fetchPermisosInputs(supabase, reportDeps, filters);
    if (!inputs) {
      return { data: [], leaveIds: [], assignmentIds: [] };
    }
    const { personnelList, leavesRaw, allVacSickLeaves, cancelledAssignments } = inputs;

    const personnelMap = new Map<string, string>(); // id → rut
    personnelList.forEach(p => personnelMap.set(p.id, p.rut));

    const leavesDatesSet = new Set<string>(); // "personnelId_yyyy-MM-dd"
    (allVacSickLeaves || []).forEach(l => {
      const start = parseISO(l.start_date);
      const end = parseISO(l.end_date);
      eachDayOfInterval({ start, end }).forEach(day => {
        leavesDatesSet.add(`${l.personnel_id}_${format(day, 'yyyy-MM-dd')}`);
      });
    });

    // Filter out assignments that are covered by a vacation/sick leave
    const manualCancellations = (cancelledAssignments || []).filter(a => {
      const key = `${a.personnel_id}_${a.date}`;
      return !leavesDatesSet.has(key);
    });

    // -------------------------------------------------------------------
    // 4. Build result rows
    // -------------------------------------------------------------------
    const results: GeoVictoriaPermisoRecord[] = [];
    const leaveIds: string[] = [];
    const assignmentIds: string[] = [];

    // Source A rows (one row per leave)
    (leavesRaw || []).forEach(leave => {
      const rut = cleanRut(personnelMap.get(leave.personnel_id));
      if (!rut) return;

      const startDate = parseISO(leave.start_date);
      const endDate = parseISO(leave.end_date);
      const extension = differenceInCalendarDays(endDate, startDate) + 1;
      const tipoPermiso = leave.type === 'vacation' ? -1 : -2;

      results.push({
        RUT: rut,
        'ID Tipo Permiso': tipoPermiso,
        Dia: startDate.getDate(),
        Mes: startDate.getMonth() + 1,
        'Año': startDate.getFullYear(),
        Extension: extension,
        Comentario: leave.reason || '',
        'Hora Inicio': null,
        'Hora Fin': null,
        Asignacion: null,
      });

      leaveIds.push(leave.id);
    });

    // Source B rows (one row per cancelled assignment day)
    manualCancellations.forEach(assignment => {
      const rut = cleanRut(personnelMap.get(assignment.personnel_id));
      if (!rut) return;

      const day = parseISO(assignment.date);

      results.push({
        RUT: rut,
        'ID Tipo Permiso': -12,
        Dia: day.getDate(),
        Mes: day.getMonth() + 1,
        'Año': day.getFullYear(),
        Extension: 1,
        Comentario: 'Cancelacion de turno',
        'Hora Inicio': null,
        'Hora Fin': null,
        Asignacion: null,
      });

      assignmentIds.push(assignment.id);
    });

    return { data: results, leaveIds, assignmentIds };
  } catch (error) {
    console.error('[GeoVictoriaPermisos] Error generating data:', error);
    return { data: [], leaveIds: [], assignmentIds: [] };
  }
}

/**
 * Mark the given leaves and shift_assignments as downloaded.
 * Called after the Excel file is generated and saved by the user.
 */
export async function markPermisosAsDownloaded(
  leaveIds: string[],
  assignmentIds: string[],
): Promise<{ success: boolean; error?: string }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { success: false, error: auth.error };

  try {
    const cleanLeaveIds = sanitizeIds(leaveIds);
    const cleanAssignmentIds = sanitizeIds(assignmentIds);
    const userDb = await createClient();

    // rls-migrated: ADMIN/HR actualizan leaves y shift_assignments directamente con cliente de usuario bajo RLS
    await markGeovDownloaded(userDb, userDb, cleanLeaveIds, cleanAssignmentIds, new Date().toISOString());

    return { success: true };
  } catch (err: any) {
    console.error('[GeoVictoriaPermisos] Error marking as downloaded:', err);
    return { success: false, error: err.message };
  }
}
