/**
 * Lógica pura (sin imports) del estado de seguridad de la cuenta. Se prueba tal cual en Node
 * (scripts/verify-phase1a-app-layer.test.mjs) y la usa src/lib/auth/account-security.ts.
 */
export const TEMP_PASSWORD_TTL_HOURS = 24;

export function isMissingRelationError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(error.message || '');
}

export function buildTemporaryPasswordRow(params: {
  userId: string;
  issuedBy: string | null;
  issuedByRole: string | null;
  now?: Date;
}) {
  const now = params.now ?? new Date();
  const expires = new Date(now.getTime() + TEMP_PASSWORD_TTL_HOURS * 60 * 60 * 1000);
  return {
    user_id: params.userId,
    must_change_password: true,
    temp_password_issued_at: now.toISOString(),
    temp_password_expires_at: expires.toISOString(),
    issued_by: params.issuedBy,
    issued_by_role: params.issuedByRole,
    password_changed_at: null,
    updated_at: now.toISOString(),
  };
}

export type PasswordChangeStatus = 'none' | 'pending' | 'expired';

/**
 * Estado de la contraseña temporal. `expired` = el cambio sigue exigido pero la ventana de 24 h ya venció:
 * la credencial temporal NO sirve para completar el cambio (solo recuperación por enlace o reemisión autorizada).
 * Sin fecha de vencimiento con cambio exigido se trata como `expired` (falla cerrado).
 */
export function evaluatePasswordChangeStatus(
  state: { must_change_password?: boolean | null; temp_password_expires_at?: string | null } | null | undefined,
  now: Date = new Date()
): PasswordChangeStatus {
  if (!state || state.must_change_password !== true) return 'none';
  if (!state.temp_password_expires_at) return 'expired';
  const exp = Date.parse(state.temp_password_expires_at);
  if (Number.isNaN(exp)) return 'expired';
  return exp > now.getTime() ? 'pending' : 'expired';
}

/** Métodos de autenticación (claim `amr`) que prueban recuperación explícita de contraseña (no OTP ni magiclink ordinarios). */
export function sessionProvedEmailOwnership(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  return amr.some((e: any) => {
    const m = typeof e === 'string' ? e : e?.method;
    return m === 'recovery';
  });
}

/**
 * Decisión de si la sesión actual puede completar el cambio de contraseña.
 *  - none: sí (cambio voluntario / recuperación).
 *  - pending: sí (ventana de 24 h vigente).
 *  - expired: solo si la sesión nació de un enlace de recuperación del correo; nunca con la credencial temporal vencida.
 */
export function canCompletePasswordChange(status: PasswordChangeStatus, amr: unknown): boolean {
  if (status === 'none' || status === 'pending') return true;
  return sessionProvedEmailOwnership(amr);
}

export function decodeJwtAmr(accessToken: string | null | undefined): unknown {
  try {
    if (!accessToken) return null;
    const payload = accessToken.split('.')[1];
    const json = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return JSON.parse(json).amr ?? null;
  } catch {
    return null;
  }
}
