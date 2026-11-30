'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getPasswordChangeStatus } from '@/lib/auth/account-security';

const MANAGEMENT_ROLES = ['ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER', 'AIRPORT_ASSISTANT', 'ASSISTANT'];

export type PostLoginCheck =
  | { ok: true; mustChangePassword: boolean }
  | { ok: false; reason: 'unauthenticated' | 'inactive' | 'temp_password_expired' };

/**
 * Verificación posterior al inicio de sesión (reemplaza la consulta directa a `personnel` desde el navegador y la
 * lectura de user_metadata.role): el rol se toma SOLO de public.users y los estados de cuenta se leen en el servidor.
 */
export async function postLoginCheckAction(): Promise<PostLoginCheck> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, reason: 'unauthenticated' };

  const admin = createAdminClient();
  const { data: dbUser } = await admin.from('users').select('role').eq('id', user.id).maybeSingle();
  const role = String(dbUser?.role || '').toUpperCase().trim();
  const isManagement = MANAGEMENT_ROLES.includes(role);

  if (user.email && !isManagement) {
    const { data: personnel } = await admin
      .from('personnel')
      .select('is_active')
      .eq('email', user.email.trim().toLowerCase())
      .maybeSingle();
    if (personnel && personnel.is_active === false) {
      await supabase.auth.signOut();
      return { ok: false, reason: 'inactive' };
    }
  }

  const pwStatus = await getPasswordChangeStatus(user.id);
  if (pwStatus === 'expired') {
    // La credencial temporal venció: no hay sesión válida con ella; debe recuperar por enlace o pedir reemisión.
    await supabase.auth.signOut();
    return { ok: false, reason: 'temp_password_expired' };
  }
  return { ok: true, mustChangePassword: pwStatus === 'pending' };
}
