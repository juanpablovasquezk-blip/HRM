'use server';

import { createClient } from '@/lib/supabase/server';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { format, parseISO, eachDayOfInterval, isWeekend } from 'date-fns';
import { reportDeps } from '../report-deps';
import { fetchActivePersonnelForFilter, fetchGeoVictoriaInputs } from '../report-queries';

export interface GeoVictoriaRecord {
  DNI: string;
  'ID Turno': number;
  Dia: number;
  Mes: number;
  Año: number;
  'ID Centro de Costo': string;
}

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

export async function getGeoVictoriaData(filters: {
  startDate: string;
  endDate: string;
  onlyManual: boolean;
  personnelIds?: string[];
  costCenterId?: string;
}): Promise<{ data: GeoVictoriaRecord[] }> {
  const auth = await requireActionAuth({ roles: ['ADMIN', 'HR'] });
  if (!auth.ok) return { data: [] };
  const supabase = await createClient();

  const start = parseISO(filters.startDate);
  const end = parseISO(filters.endDate);

  try {
    // rls-migrated: proyecciones operacionales (personnel + get_report_leaves_export) y shift_assignments sin embebidos
    const { personnelList, assignments, leaves } = await fetchGeoVictoriaInputs(supabase, reportDeps, filters);
    if (!personnelList || personnelList.length === 0) return { data: [] };

    // Create lookup maps for performance
    const assignmentMap = new Map();
    assignments?.forEach(a => {
      assignmentMap.set(`${a.personnel_id}_${a.date}`, a);
    });

    const daysInRange = eachDayOfInterval({ start, end });
    const results: GeoVictoriaRecord[] = [];

    // 4. Generate rows for each person and each day
    for (const person of personnelList) {
      const cleanRut = (person.rut || '').replace(/[.-]/g, '');

      for (const day of daysInRange) {
        const dateStr = format(day, 'yyyy-MM-dd');
        const assignment = assignmentMap.get(`${person.id}_${dateStr}`);
        
        // Check if person has a leave on this day
        const hasLeave = leaves?.some(l => 
          person.id === l.personnel_id && 
          dateStr >= l.start_date && 
          dateStr <= l.end_date
        );

        let geoVId = -1; // Default: Day Off / Free

        if (hasLeave) {
          const leave = leaves?.find(l => 
            person.id === l.personnel_id && 
            dateStr >= l.start_date && 
            dateStr <= l.end_date
          );

          if (leave?.type === 'free_request' || leave?.type === 'other') {
            geoVId = -1;
          } else {
            geoVId = isWeekend(day) ? -1 : 24;
          }
        } else if (assignment) {
          geoVId = assignment.shift?.geov ?? -1;
        }

        if (filters.onlyManual && (!assignment || !assignment.is_manual)) {
          continue;
        }

        results.push({
          DNI: cleanRut,
          'ID Turno': geoVId,
          Dia: day.getDate(),
          Mes: day.getMonth() + 1,
          Año: day.getFullYear(),
          'ID Centro de Costo': filters.costCenterId || ''
        });
      }
    }

    return { data: results };
  } catch (error) {
    console.error('Error generating GeoVictoria data:', error);
    return { data: [] };
  }
}
