import type { SupabaseClient } from '@supabase/supabase-js';

export const SUPERVISOR_WINDOW_HOURS = 48;

export function getSupervisorWindowDeadline(
  operationalDate: string,
  scheduledEndAt?: string | null
): Date {
  if (scheduledEndAt) {
    const parsed = new Date(scheduledEndAt);
    if (!Number.isNaN(parsed.getTime())) {
      return new Date(parsed.getTime() + SUPERVISOR_WINDOW_HOURS * 3600 * 1000);
    }
  }
  // Fallback: end of operational day in America/Santiago (-03:00) + 48h
  const fallback = new Date(`${operationalDate}T23:59:59-03:00`);
  return new Date(fallback.getTime() + SUPERVISOR_WINDOW_HOURS * 3600 * 1000);
}

export function assertSupervisorManagementWindow(params: {
  actorRole: string;
  operationalDate: string;
  scheduledEndAt?: string | null;
  now?: Date;
}): { ok: true } | { ok: false; error: string } {
  if (params.actorRole === 'ADMIN' || params.actorRole === 'HR') {
    return { ok: true };
  }
  if (params.actorRole !== 'SUPERVISOR') {
    return { ok: false, error: 'Rol no autorizado para gestionar incidencias de asistencia.' };
  }
  const now = params.now ?? new Date();
  const deadline = getSupervisorWindowDeadline(params.operationalDate, params.scheduledEndAt);
  if (now.getTime() > deadline.getTime()) {
    return {
      ok: false,
      error:
        'Ventana de gestión de 48 horas expirada para supervisor. Esta incidencia debe ser gestionada por ADMIN o RRHH.',
    };
  }
  return { ok: true };
}

export async function getApprovedMedicalLeaveOnDate(
  supabase: SupabaseClient,
  personnelId: string,
  operationalDate: string
): Promise<{ hasLeave: boolean; leaveId?: string; startDate?: string; endDate?: string }> {
  const { data } = await supabase
    .from('leaves')
    .select('id, start_date, end_date')
    .eq('personnel_id', personnelId)
    .eq('status', 'approved')
    .eq('type', 'sick')
    .lte('start_date', operationalDate)
    .gte('end_date', operationalDate)
    .limit(1)
    .maybeSingle();

  if (!data) return { hasLeave: false };
  return {
    hasLeave: true,
    leaveId: data.id as string,
    startDate: data.start_date as string,
    endDate: data.end_date as string,
  };
}

export const SELF_AUTHORIZATION_ERROR =
  'No puedes autorizar incidencias correspondientes a tu propia asistencia. Esta gestión debe ser realizada por Administración o Recursos Humanos.';

export async function resolveActorPersonnelId(
  supabase: SupabaseClient,
  actorUserId: string
): Promise<string | null> {
  if (!actorUserId) return null;
  const { data } = await supabase
    .from('personnel')
    .select('id')
    .eq('user_id', actorUserId)
    .limit(1)
    .maybeSingle();
  return (data?.id as string) || null;
}

export function assertSupervisorNotSelf(params: {
  actorRole: string;
  actorPersonnelId: string | null;
  targetPersonnelId: string | null | undefined;
}): { ok: true } | { ok: false; error: string } {
  if (
    params.actorRole === 'SUPERVISOR' &&
    params.actorPersonnelId &&
    params.targetPersonnelId &&
    params.actorPersonnelId === params.targetPersonnelId
  ) {
    return { ok: false, error: SELF_AUTHORIZATION_ERROR };
  }
  return { ok: true };
}
