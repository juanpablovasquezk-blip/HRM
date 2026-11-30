import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Proyección operacional de ausencias (Fase 1A): `public.get_operational_leaves_projection(p_start_date, p_end_date, p_status)`.
 * Roles: ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT (validado en la BD). NO incluye `reason`. Para roles distintos de
 * ADMIN/HR el tipo médico se enmascara: sick/maternity => 'reserved_absence' / 'Ausencia Justificada'.
 * `p_start_date`/`p_end_date` filtran por SOLAPE (end_date >= start y start_date <= end).
 * Con el cliente DE USUARIO. Respaldo previo a la migración: lectura directa de las mismas columnas (sin reason).
 */
// Autocontenido (sin imports relativos) para poder ejecutarse tal cual en las pruebas Node con eliminación de tipos
function isMissingFunctionError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST202' || error.code === '42883' || /could not find the function|function .* does not exist/i.test(error.message || '');
}

export interface OperationalLeave {
  id: string;
  personnel_id: string;
  operational_type: string;
  display_label: string;
  start_date: string;
  end_date: string;
  status: string;
  approved_by: string | null;
  approved_at: string | null;
  created_at: string;
}

export interface LeaveFilter {
  /** Solape con el rango [startDate, endDate]; ambos opcionales. */
  startDate?: string;
  endDate?: string;
  status?: 'approved' | 'pending' | 'rejected' | string;
  personnelIds?: string[];
}

export async function listOperationalLeaves(supabase: SupabaseClient, filter: LeaveFilter = {}): Promise<OperationalLeave[]> {
  let query = supabase.rpc('get_operational_leaves_projection', {
    p_start_date: filter.startDate ?? null,
    p_end_date: filter.endDate ?? null,
    p_status: filter.status ?? null,
  });
  if (filter.personnelIds) query = query.in('personnel_id', filter.personnelIds);

  let { data, error } = await query;

  if (error && isMissingFunctionError(error)) {
    let legacy = supabase.from('leaves').select('id, personnel_id, type, start_date, end_date, status, approved_by, approved_at, created_at');
    if (filter.startDate) legacy = legacy.gte('end_date', filter.startDate);
    if (filter.endDate) legacy = legacy.lte('start_date', filter.endDate);
    if (filter.status) legacy = legacy.eq('status', filter.status);
    if (filter.personnelIds) legacy = legacy.in('personnel_id', filter.personnelIds);
    const res = await legacy;
    data = (res.data as unknown as Array<Record<string, any>> | null)?.map((l) => ({ ...l, operational_type: l.type, display_label: l.type })) ?? null;
    error = res.error;
  }
  if (error) throw new Error(`listOperationalLeaves: ${error.message}`);
  return (data ?? []) as OperationalLeave[];
}

/** Ausencias aprobadas que cubren una fecha (YYYY-MM-DD) para un conjunto de trabajadores. */
export async function approvedLeavesCovering(supabase: SupabaseClient, date: string, personnelIds?: string[]): Promise<OperationalLeave[]> {
  return listOperationalLeaves(supabase, { startDate: date, endDate: date, status: 'approved', personnelIds });
}
