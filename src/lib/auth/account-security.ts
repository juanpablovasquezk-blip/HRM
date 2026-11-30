import { createAdminClient } from '@/lib/supabase/admin';
import {
  TEMP_PASSWORD_TTL_HOURS,
  isMissingRelationError,
  buildTemporaryPasswordRow,
  evaluatePasswordChangeStatus,
  canCompletePasswordChange,
  decodeJwtAmr,
  type PasswordChangeStatus,
} from './account-security-core';

/**
 * Estado de seguridad de la cuenta (public.account_security_state, Fase 1A.1).
 *
 * Contraseña temporal: la contraseña inicial/restablecida es temporal; mientras `must_change_password = true`
 * (24 h como máximo, CHECK en BD) la cuenta solo puede usar el procedimiento de cambio de contraseña y cerrar sesión.
 * Las políticas RLS (current_app_role()/current_personnel_id()) fallan cerradas para esa cuenta.
 *
 * Compatibilidad de despliegue: si la tabla aún no existe (migración 1A.1 no aplicada) las funciones se comportan
 * como "sin cambio pendiente" para no bloquear la aplicación.
 */

export { TEMP_PASSWORD_TTL_HOURS, isMissingRelationError, buildTemporaryPasswordRow, evaluatePasswordChangeStatus, canCompletePasswordChange, decodeJwtAmr };
export type { PasswordChangeStatus };

export async function getPasswordChangeStatus(userId: string): Promise<PasswordChangeStatus> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('account_security_state')
    .select('must_change_password, temp_password_expires_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    if (isMissingRelationError(error)) return 'none';
    console.error('[ACCOUNT-SECURITY] No se pudo leer account_security_state:', error.code);
    return 'pending'; // falla cerrada (bloquea datos; el cambio decide con el estado real)
  }
  return evaluatePasswordChangeStatus(data);
}

/**
 * true si la cuenta está bloqueada por contraseña temporal: vigente (debe cambiarla) O vencida (24 h).
 * En ambos casos solo puede usar el procedimiento de cambio/recuperación y cerrar sesión.
 */
export async function isPasswordChangePending(userId: string): Promise<boolean> {
  return (await getPasswordChangeStatus(userId)) !== 'none';
}
/** Marca la cuenta con contraseña temporal (cambio obligatorio en el próximo acceso). */
export async function markTemporaryPassword(params: {
  userId: string;
  issuedBy: string | null;
  issuedByRole: string | null;
}): Promise<{ ok: boolean; skipped?: boolean }> {
  const admin = createAdminClient();
  const { error } = await admin
    .from('account_security_state')
    .upsert(buildTemporaryPasswordRow(params), { onConflict: 'user_id' });

  if (error) {
    if (isMissingRelationError(error)) {
      console.warn('[ACCOUNT-SECURITY] account_security_state no existe todavía (1A.1 pendiente); no se marcó contraseña temporal.');
      return { ok: true, skipped: true };
    }
    console.error('[ACCOUNT-SECURITY] No se pudo marcar contraseña temporal:', error.code, error.message);
    return { ok: false };
  }
  return { ok: true };
}

/** Levanta el cambio obligatorio tras un cambio de contraseña verificado por el servidor. */
export async function clearPasswordChangeRequirement(userId: string): Promise<{ ok: boolean }> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const { error } = await admin
    .from('account_security_state')
    .upsert(
      { user_id: userId, must_change_password: false, password_changed_at: now, updated_at: now },
      { onConflict: 'user_id' }
    );
  if (error) {
    if (isMissingRelationError(error)) return { ok: true };
    console.error('[ACCOUNT-SECURITY] No se pudo levantar el cambio obligatorio:', error.code, error.message);
    return { ok: false };
  }
  return { ok: true };
}
