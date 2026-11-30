'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  clearPasswordChangeRequirement,
  getPasswordChangeStatus,
  canCompletePasswordChange,
  decodeJwtAmr,
} from '@/lib/auth/account-security';

const MIN_PASSWORD_LENGTH = 8;

/**
 * Cambio de contraseña (obligatorio o por recuperación). Se ejecuta en el SERVIDOR con la sesión del usuario:
 *  - la contraseña la cambia Supabase Auth con el JWT verificado del propio usuario;
 *  - solo entonces se levanta el cambio obligatorio (el cliente no puede declarar "ya cambié");
 *  - no usa requireActionAuth a propósito: una cuenta con cambio pendiente debe poder completar ESTE procedimiento
 *    (evita bloqueo circular) y nada más.
 */
export async function completePasswordChangeAction(
  newPassword: string
): Promise<{ success: boolean; error?: string }> {
  try {
    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      return { success: false, error: `La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.` };
    }

    const supabase = await createClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();
    if (userError || !user) {
      return { success: false, error: 'Sesión no válida. Inicie sesión nuevamente.' };
    }

    // Contraseña temporal VENCIDA (24 h): la credencial temporal no puede usarse para fijar una nueva contraseña.
    // Solo se admite una sesión originada en el enlace de recuperación del correo (amr recovery/otp).
    const status = await getPasswordChangeStatus(user.id);
    if (status === 'expired') {
      const { data: sessionData } = await supabase.auth.getSession();
      const amr = decodeJwtAmr(sessionData.session?.access_token);
      if (!canCompletePasswordChange(status, amr)) {
        await supabase.auth.signOut();
        return {
          success: false,
          error: 'La contraseña temporal venció (24 h). Use "Olvidé mi contraseña" o solicite a un administrador que emita una nueva.',
        };
      }
    }

    // La contraseña temporal es el RUT sin puntos ni guion: no se permite reutilizarlo como contraseña definitiva
    const admin = createAdminClient();
    let personRut: string | null = null;
    const { data: byUser } = await admin.from('personnel').select('rut').eq('user_id', user.id).maybeSingle();
    personRut = byUser?.rut ?? null;
    if (!personRut && user.email) {
      const { data: byEmail } = await admin.from('personnel').select('rut').eq('email', user.email.trim().toLowerCase()).maybeSingle();
      personRut = byEmail?.rut ?? null;
    }
    const cleanRut = (personRut || '').replace(/[.-]/g, '').toUpperCase();
    if (cleanRut && newPassword.replace(/[.-]/g, '').toUpperCase() === cleanRut) {
      return { success: false, error: 'La nueva contraseña no puede ser su RUT. Elija una contraseña distinta.' };
    }

    const { error: updateError } = await supabase.auth.updateUser({ password: newPassword });
    if (updateError) {
      return { success: false, error: updateError.message };
    }

    const cleared = await clearPasswordChangeRequirement(user.id);
    if (!cleared.ok) {
      return { success: false, error: 'La contraseña se actualizó, pero no se pudo registrar el cambio. Contacte a un administrador.' };
    }
    // Invalidar cualquier sesión previa emitida con la credencial temporal en otros dispositivos/navegadores
    await supabase.auth.signOut({ scope: 'others' }).catch(() => {});
    return { success: true };
  } catch (err: any) {
    console.error('Error in completePasswordChangeAction:', err);
    return { success: false, error: 'Error inesperado al cambiar la contraseña.' };
  }
}
