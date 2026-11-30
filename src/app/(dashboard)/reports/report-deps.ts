import type { SupabaseClient } from '@supabase/supabase-js';
import { listOperationalPersonnel, getOperationalPerson, operationalPersonnelById } from '@/lib/operational/personnel';
import { listOperationalLeaves } from '@/lib/operational/leaves';
import type { ReportDeps } from './report-queries';

/** Dependencias de producción de report-queries.ts: helpers operacionales (proyecciones SQL de Fase 1A). */
export const reportDeps: ReportDeps = {
  listPersonnel: (supabase: SupabaseClient, filter) => listOperationalPersonnel(supabase, filter) as Promise<any[]>,
  personnelById: (supabase: SupabaseClient, filter) => operationalPersonnelById(supabase, filter) as Promise<Map<string, any>>,
  getPerson: (supabase: SupabaseClient, id: string) => getOperationalPerson(supabase, id),
  listLeaves: (supabase: SupabaseClient, filter) => listOperationalLeaves(supabase, filter) as Promise<any[]>,
};
