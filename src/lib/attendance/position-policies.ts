import type { SupabaseClient } from '@supabase/supabase-js';

export interface PositionAttendancePolicy {
  positionId?: string | null;
  positionKey: string;
  positionName: string;
  isActive?: boolean;
  /** True if position uses habitual GeoVictoria punch control; false if no habitual punches (e.g. Técnico en Mantención de Equipos) */
  usesPunchControl: boolean;
  /** True if tardiness follows standard automatic treatment; false to exclude from habitual tardiness/discounts */
  standardTardinessTreatment: boolean;
  /** True if overtime enters habitual authorization/payment flow; false for admin review only */
  standardOvertimeTreatment: boolean;
  /** True if tardiness can trigger automatic warning letter proposals */
  autoDisciplinaryTardiness: boolean;
  /** True if omissions can trigger automatic warning letter proposals */
  autoDisciplinaryOmissions: boolean;
  notes?: string;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export function normalizePositionPolicyKey(name: string | null | undefined): string {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export const DEFAULT_STANDARD_POLICY: Omit<PositionAttendancePolicy, 'positionKey' | 'positionName'> = {
  usesPunchControl: true,
  standardTardinessTreatment: true,
  standardOvertimeTreatment: true,
  autoDisciplinaryTardiness: true,
  autoDisciplinaryOmissions: true,
};

export const BUILTIN_POSITION_POLICIES: PositionAttendancePolicy[] = [
  {
    positionKey: 'cazador',
    positionName: 'Cazador',
    usesPunchControl: true,
    standardTardinessTreatment: false,
    standardOvertimeTreatment: false,
    autoDisciplinaryTardiness: false,
    autoDisciplinaryOmissions: true,
    notes: 'Registra marcaciones y conserva tiempos reales, pero se excluye del tratamiento habitual automático de atrasos, HE y amonestaciones por atraso.',
  },
  {
    positionKey: 'tecnico en mantencion de equipos',
    positionName: 'Técnico en Mantención de Equipos',
    usesPunchControl: false,
    standardTardinessTreatment: false,
    standardOvertimeTreatment: false,
    autoDisciplinaryTardiness: false,
    autoDisciplinaryOmissions: false,
    notes: 'Sin marcaciones habituales disponibles: no genera omisiones automáticas, atrasos ni HE sin antecedentes suficientes; conserva cualquier marca real eventual.',
  },
];

export function resolvePositionPolicy(
  positionName: string | null | undefined,
  configuredPolicies?: PositionAttendancePolicy[] | null,
  positionId?: string | null
): PositionAttendancePolicy {
  const key = normalizePositionPolicyKey(positionName);
  const list =
    configuredPolicies && configuredPolicies.length > 0
      ? configuredPolicies
      : BUILTIN_POSITION_POLICIES;

  const found = list.find(
    (p) =>
      (positionId && p.positionId && p.positionId === positionId) ||
      normalizePositionPolicyKey(p.positionKey || p.positionName) === key
  );
  if (found) {
    if (found.isActive === false) {
      return {
        positionId: found.positionId ?? positionId ?? null,
        positionKey: key || 'default',
        positionName: positionName || found.positionName || 'Estándar',
        ...DEFAULT_STANDARD_POLICY,
      };
    }
    return found;
  }

  const builtin = BUILTIN_POSITION_POLICIES.find((p) => p.positionKey === key);
  if (builtin) return builtin;

  return {
    positionKey: key || 'default',
    positionName: positionName || 'Estándar',
    ...DEFAULT_STANDARD_POLICY,
  };
}

export async function loadPositionPoliciesService(
  supabase: SupabaseClient
): Promise<PositionAttendancePolicy[]> {
  try {
    const { data } = await supabase
      .from('system_settings')
      .select('key, value')
      .eq('key', 'position_attendance_policies')
      .maybeSingle();

    if (data && typeof (data as { value?: unknown }).value === 'string') {
      const parsed = JSON.parse((data as { value: string }).value);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as PositionAttendancePolicy[];
      }
    }
  } catch {
    // Fallback to built-in policies if system_settings key/value row is not present
  }
  return BUILTIN_POSITION_POLICIES;
}

export async function savePositionPoliciesService(
  supabase: SupabaseClient,
  params: {
    policies: PositionAttendancePolicy[];
    actorUserId: string;
    actorRole: string;
  }
): Promise<{ success: boolean; error?: string }> {
  if (params.actorRole !== 'ADMIN') {
    return {
      success: false,
      error: 'Solo un usuario ADMIN puede configurar excepciones de asistencia por cargo.',
    };
  }

  const nowIso = new Date().toISOString();
  const normalized = (params.policies || []).map((p) => ({
    ...p,
    positionKey: normalizePositionPolicyKey(p.positionKey || p.positionName),
    updatedBy: params.actorUserId,
    updatedAt: nowIso,
  }));

  const { error } = await supabase.from('system_settings').upsert(
    {
      key: 'position_attendance_policies',
      value: JSON.stringify(normalized),
      updated_at: nowIso,
    },
    { onConflict: 'key' }
  );

  if (error) return { success: false, error: error.message };
  return { success: true };
}
