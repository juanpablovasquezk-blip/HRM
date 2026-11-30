import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Directorio operacional de personal (Fase 1A).
 *
 * Fuente: proyección SQL `public.get_operational_personnel(p_only_active)` (SECURITY DEFINER, valida el rol en la BD:
 * ADMIN, HR, SUPERVISOR, AIRPORT_ASSISTANT, SAFETY_OFFICER). Limita COLUMNAS (sin datos bancarios, AFP/ISAPRE, domicilio,
 * fecha de nacimiento, etc.) y los datos de vestuario/EPP solo se entregan a ADMIN/HR/SUPERVISOR/SAFETY_OFFICER.
 *
 * Se usa con el cliente DE USUARIO (no service_role): la identidad y el rol los valida la propia función.
 * Compatibilidad de despliegue: si la función aún no existe (migración 1A.1 sin aplicar) se cae a la lectura directa de
 * las MISMAS columnas operacionales, de modo que la aplicación funciona antes y después de la migración.
 */
export interface OperationalPerson {
  id: string;
  company_id: string | null;
  first_name: string;
  last_name_father: string;
  last_name_mother: string | null;
  rut: string;
  email: string | null;
  phone: string | null;
  main_position: string | null;
  secondary_positions: string[] | null;
  driver_licenses: string[] | null;
  prefers_night: boolean | null;
  avoids_night: boolean | null;
  is_active: boolean | null;
  fixed_shift_id: string | null;
  rotation_pattern: string | null;
  termination_date: string | null;
  requires_transport: boolean | null;
  requires_shifts: boolean | null;
  ns22_anchor_date: string | null;
  onboarding_status: string | null;
  dismissal_status: string | null;
  clothing_tshirt_size: string | null;
  clothing_polar_size: string | null;
  clothing_pants_size_letter: string | null;
  clothing_pants_size_number: string | null;
  clothing_shoe_size: string | null;
  clothing_parka_size: string | null;
  clothing_overall_size: string | null;
  custom_clothing_sizes: unknown;
  epp_contract_category: string | null;
}

export const OPERATIONAL_PERSONNEL_COLUMNS = [
  'id', 'company_id', 'first_name', 'last_name_father', 'last_name_mother', 'rut', 'email', 'phone', 'main_position',
  'secondary_positions', 'driver_licenses', 'prefers_night', 'avoids_night', 'is_active', 'fixed_shift_id', 'rotation_pattern',
  'termination_date', 'requires_transport', 'requires_shifts', 'ns22_anchor_date', 'onboarding_status', 'dismissal_status',
  'clothing_tshirt_size', 'clothing_polar_size', 'clothing_pants_size_letter', 'clothing_pants_size_number',
  'clothing_shoe_size', 'clothing_parka_size', 'clothing_overall_size', 'custom_clothing_sizes', 'epp_contract_category',
] as const;

/** Columnas de personnel que JAMÁS deben aparecer en una proyección operacional (prueba de regresión). */
export const CONFIDENTIAL_PERSONNEL_COLUMNS = [
  'bank_account_number', 'bank_name', 'account_type', 'afp', 'isapre', 'address', 'birth_date', 'nationality', 'marital_status',
  'emergency_contact_name', 'emergency_contact_phone', 'contract_url', 'salary', 'user_id',
] as const;

export function isMissingFunctionError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === 'PGRST202' || error.code === '42883' || /could not find the function|function .* does not exist/i.test(error.message || '');
}

export interface PersonnelFilter {
  /** Solo activos (por defecto true, igual que la función SQL). */
  onlyActive?: boolean;
  ids?: string[];
  companyId?: string;
  /** Coincide con cargo principal o secundario. */
  positionId?: string;
}

export async function listOperationalPersonnel(
  supabase: SupabaseClient,
  filter: PersonnelFilter = {}
): Promise<OperationalPerson[]> {
  const onlyActive = filter.onlyActive ?? true;
  let query = supabase.rpc('get_operational_personnel', { p_only_active: onlyActive });
  if (filter.ids) query = query.in('id', filter.ids);
  if (filter.companyId) query = query.eq('company_id', filter.companyId);

  let { data, error } = await query;

  if (error && isMissingFunctionError(error)) {
    // Respaldo previo a la migración 1A.1: mismas columnas operacionales por lectura directa
    let legacy = supabase.from('personnel').select(OPERATIONAL_PERSONNEL_COLUMNS.filter((c) => c !== 'epp_contract_category').join(','));
    if (onlyActive) legacy = legacy.eq('is_active', true);
    if (filter.ids) legacy = legacy.in('id', filter.ids);
    if (filter.companyId) legacy = legacy.eq('company_id', filter.companyId);
    const res = await legacy;
    data = (res.data as unknown as OperationalPerson[] | null)?.map((p) => ({ ...p, epp_contract_category: null })) ?? null;
    error = res.error;
  }
  if (error) throw new Error(`listOperationalPersonnel: ${error.message}`);

  let rows = (data ?? []) as OperationalPerson[];
  if (filter.positionId) {
    const pos = filter.positionId;
    rows = rows.filter((p) => p.main_position === pos || (p.secondary_positions ?? []).includes(pos));
  }
  return rows;
}

export async function getOperationalPerson(supabase: SupabaseClient, id: string): Promise<OperationalPerson | null> {
  const rows = await listOperationalPersonnel(supabase, { onlyActive: false, ids: [id] });
  return rows[0] ?? null;
}

/** Mapa id -> persona (útil para reemplazar uniones embebidas personnel:personnel!inner(...)). */
export async function operationalPersonnelById(
  supabase: SupabaseClient,
  filter: PersonnelFilter = { onlyActive: false }
): Promise<Map<string, OperationalPerson>> {
  const rows = await listOperationalPersonnel(supabase, { onlyActive: false, ...filter });
  return new Map(rows.map((p) => [p.id, p]));
}
