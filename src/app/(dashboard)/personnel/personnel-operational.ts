import type { SupabaseClient } from '@supabase/supabase-js';
import { isMissingFunctionError, type OperationalPerson } from '@/lib/operational/personnel';

/**
 * Utilidades de Personal bajo RLS (Fase 1A). Módulo SIN 'use server' (se importa desde actions y páginas).
 * Los roles distintos de ADMIN/HR no leen `personnel` directo: usan la proyección operacional.
 */

export function hasFullPersonnelAccess(role: string | null | undefined): boolean {
  const r = (role || '').toUpperCase();
  return r === 'ADMIN' || r === 'HR';
}

/** Fila del directorio operacional con la forma que esperan las vistas (company embebida resuelta en JS). */
export type OperationalPersonView = OperationalPerson & { company: { id?: string; name: string } | null };

export function withCompany(rows: OperationalPerson[], companies: Array<{ id: string; name: string }>): OperationalPersonView[] {
  const byId = new Map(companies.map((c) => [c.id, c]));
  return rows.map((p) => ({ ...p, company: p.company_id && byId.get(p.company_id) ? { id: p.company_id, name: byId.get(p.company_id)!.name } : null }));
}

export interface OperationalListFilters {
  /** 'active' | 'missing_docs' | 'pending_pdr' | 'missing_sizes' | 'dismissal_pending' | 'inactive' | 'pending' | 'all' | 'incomplete' */
  status?: string;
  companyId?: string;
  /** IDs de cargo ya expandidos (mismo nombre en distintas áreas). */
  positionIds?: string[];
  search?: string;
  /** Para 'pending_pdr': trabajadores con RIOHS completado. */
  completedRiohsIds?: string[];
  /** AIRPORT_ASSISTANT no recibe tallas (la proyección las devuelve NULL): 'missing_sizes' no es calculable. */
  sizesAvailable?: boolean;
}

/** Réplica en JS de los filtros del listado (la proyección no admite .or()/.not()). Solo columnas operacionales. */
export function filterOperationalPersonnel(rows: OperationalPersonView[], f: OperationalListFilters): OperationalPersonView[] {
  const status = f.status || 'active';
  const approvedOrNull = (p: OperationalPerson) => p.onboarding_status == null || p.onboarding_status === 'approved';
  let out = rows.filter((p) => {
    switch (status) {
      case 'active':
      case 'missing_docs':
        return !!p.is_active && approvedOrNull(p);
      case 'pending_pdr':
        return !!p.is_active && approvedOrNull(p) && !(f.completedRiohsIds ?? []).includes(p.id);
      case 'missing_sizes':
        return f.sizesAvailable === false
          ? false
          : !!p.is_active && (!p.clothing_tshirt_size || !p.clothing_shoe_size || !p.clothing_pants_size_letter || !p.clothing_pants_size_number);
      case 'incomplete':
        return false; // depende de AFP/banco/contacto de emergencia (solo ADMIN/HR)
      case 'dismissal_pending':
        return !p.is_active && p.dismissal_status === 'pending';
      case 'inactive':
        return !p.is_active
          && (p.dismissal_status == null || p.dismissal_status === 'completed')
          && (p.onboarding_status == null || p.onboarding_status === 'approved' || p.onboarding_status === 'rejected');
      case 'pending':
        return p.onboarding_status === 'pending' || p.dismissal_status === 'pending';
      default:
        return true;
    }
  });
  if (f.companyId) out = out.filter((p) => p.company_id === f.companyId);
  if (f.positionIds && f.positionIds.length > 0) out = out.filter((p) => !!p.main_position && f.positionIds!.includes(p.main_position));
  if (f.search) {
    const s = f.search.toLowerCase();
    out = out.filter((p) => [p.first_name, p.last_name_father, p.rut].some((v) => (v || '').toLowerCase().includes(s)));
  }
  return out.sort((a, b) => (a.last_name_father || '').localeCompare(b.last_name_father || ''));
}

export interface OperationalDismissalRecord {
  id: string;
  personnel_id: string;
  credential_type: string;
  refused_to_return: boolean | null;
  receipt_file_url: string | null;
  status: string | null;
  created_at: string | null;
}

/**
 * Estado operacional de bajas (TICA/PCP) vía RPC `get_operational_dismissal_records` (cliente de usuario).
 * Respaldo pre-proyección: lectura directa de las MISMAS columnas.
 */
export async function listOperationalDismissalRecords(
  supabase: SupabaseClient,
  personnelIds?: string[]
): Promise<OperationalDismissalRecord[]> {
  if (personnelIds && personnelIds.length === 0) return [];
  const rpc = await supabase.rpc('get_operational_dismissal_records', { p_personnel_ids: personnelIds ?? null });
  if (!rpc.error) return (rpc.data ?? []) as OperationalDismissalRecord[];
  if (!isMissingFunctionError(rpc.error)) throw new Error(`listOperationalDismissalRecords: ${rpc.error.message}`);
  let legacy = supabase.from('dismissal_records').select('id, personnel_id, credential_type, refused_to_return, receipt_file_url, status, created_at');
  if (personnelIds) legacy = legacy.in('personnel_id', personnelIds);
  const res = await legacy.order('created_at', { ascending: true });
  if (res.error) throw new Error(`listOperationalDismissalRecords: ${res.error.message}`);
  return (res.data ?? []) as unknown as OperationalDismissalRecord[];
}
