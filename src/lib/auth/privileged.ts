import { createAdminClient } from '@/lib/supabase/admin';
import type { ActionAuthResult } from '@/lib/auth/action-guard';

/**
 * Cliente PRIVILEGIADO (service_role) con "prueba de autorización" a nivel de tipos.
 *
 * Solo se obtiene presentando el resultado `ok:true` de `requireActionAuth(...)` (identidad y rol autoritativos de
 * public.users). Esto impide el uso casual de service_role: cada uso queda asociado a un rol validado y a un motivo
 * auditable. NO sustituye la validación de ALCANCE: quien lo use debe además restringir filas y columnas a lo que el
 * rol puede ver/hacer (listas de columnas explícitas, filtros por empresa/propiedad, escrituras de columnas concretas).
 *
 * Uso típico (escritura que RLS reserva a ADMIN/HR pero que la regla de negocio permite a SUPERVISOR):
 *   const auth = await requireActionAuth({ roles: ['ADMIN','HR','SUPERVISOR'] });
 *   if (!auth.ok) return { success:false, error: auth.error };
 *   const db = privilegedClient(auth, 'aprobar ausencia (SUPERVISOR con approveLeaves)');
 *   await db.from('leaves').update({ status:'approved', approved_by: auth.userId }).eq('id', id);  // columnas acotadas
 */
export type AuthorizedActor = Extract<ActionAuthResult, { ok: true }>;

export function privilegedClient(auth: AuthorizedActor, reason: string) {
  if (!auth || auth.ok !== true || !auth.userId || !auth.role) {
    throw new Error('privilegedClient requiere una autorización válida de requireActionAuth.');
  }
  if (!reason || reason.trim().length < 8) {
    throw new Error('privilegedClient requiere un motivo explícito (>= 8 caracteres).');
  }
  console.info(`[PRIVILEGED] role=${auth.role} user=${auth.userId} reason="${reason}"`);
  return createAdminClient();
}
