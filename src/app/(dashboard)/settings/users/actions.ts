'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { requireActionAuth } from '@/lib/auth/action-guard';
import { markTemporaryPassword } from '@/lib/auth/account-security';
import { Role } from '@/types/database';

export interface SystemUserItem {
  id: string;
  email: string;
  full_name: string;
  role: Role;
  created_at: string;
  is_worker: boolean;
  worker_id?: string;
  worker_rut?: string;
}

export async function getSystemUsers(): Promise<{ success: boolean; data?: SystemUserItem[]; error?: string }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN'] });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const adminClient = createAdminClient();

    // 1. Fetch users from public.users
    const { data: users, error: usersError } = await adminClient
      .from('users')
      .select('id, email, full_name, role, created_at')
      .order('created_at', { ascending: false });

    if (usersError) {
      console.error('Error fetching users:', usersError);
      return { success: false, error: usersError.message };
    }

    // 2. Fetch linked personnel records
    const { data: personnelList } = await adminClient
      .from('personnel')
      .select('id, user_id, rut')
      .not('user_id', 'is', null);

    const workerMap = new Map<string, { id: string; rut: string }>();
    if (personnelList) {
      personnelList.forEach((p) => {
        if (p.user_id) {
          workerMap.set(p.user_id, { id: p.id, rut: p.rut });
        }
      });
    }

    const items: SystemUserItem[] = (users || []).map((u) => {
      const worker = workerMap.get(u.id);
      // Rol autoritativo: public.users (user_metadata es editable por el usuario y no se usa)
      const effectiveRole = u.role as Role;
      return {
        id: u.id,
        email: u.email,
        full_name: u.full_name || 'Sin Nombre',
        role: effectiveRole || 'USER',
        created_at: u.created_at,
        is_worker: !!worker,
        worker_id: worker?.id,
        worker_rut: worker?.rut,
      };
    });

    return { success: true, data: items };
  } catch (err: any) {
    console.error('Error in getSystemUsers:', err);
    return { success: false, error: err.message || 'Error de servidor' };
  }
}

export async function createSystemUser(data: {
  full_name: string;
  email: string;
  password: string;
  role: Role;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN'] });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const cleanEmail = data.email.trim().toLowerCase();
    const cleanName = (data.full_name || '').trim();

    if (!cleanEmail || !data.password || !cleanName) {
      return { success: false, error: 'Todos los campos son obligatorios.' };
    }

    if (data.password.length < 6) {
      return { success: false, error: 'La contraseña debe tener al menos 6 caracteres.' };
    }

    const adminClient = createAdminClient();

    // Step 1: Create user in Auth with USER role in metadata first to prevent Postgres trigger constraint failure
    const { data: authUser, error: authError } = await adminClient.auth.admin.createUser({
      email: cleanEmail,
      password: data.password,
      email_confirm: true,
      user_metadata: {
        full_name: cleanName,
        role: 'USER',
      },
    });

    if (authError) {
      return { success: false, error: `Error Auth: ${authError.message}` };
    }

    if (!authUser.user) {
      return { success: false, error: 'No se pudo crear el usuario en Auth.' };
    }

    const userId = authUser.user.id;

    // La contraseña la define un ADMIN y se le comunica al usuario: es TEMPORAL (cambio obligatorio al primer acceso, máx. 24 h)
    const tempMark = await markTemporaryPassword({ userId, issuedBy: auth.userId, issuedByRole: auth.role });
    if (!tempMark.ok) {
      return {
        success: false,
        error: 'El usuario se creó, pero no se pudo registrar su contraseña como temporal. Restablezca su contraseña antes de entregarla.',
      };
    }

    // Step 2: Immediately set actual role in Auth metadata
    await adminClient.auth.admin.updateUserById(userId, {
      user_metadata: {
        full_name: cleanName,
        role: data.role,
      },
    });

    // Step 3: Insert / Update in public.users table
    const { data: existingUser } = await adminClient
      .from('users')
      .select('id')
      .eq('id', userId)
      .maybeSingle();

    if (!existingUser) {
      const { error: insertError } = await adminClient.from('users').insert({
        id: userId,
        email: cleanEmail,
        full_name: cleanName,
        role: 'USER',
        created_at: new Date().toISOString(),
      });

      if (insertError) {
        console.error('Error inserting into public.users:', insertError);
      }
    }

    // Try updating public.users role to data.role (if DB constraint permits)
    const { error: updateError } = await adminClient
      .from('users')
      .update({ role: data.role, full_name: cleanName })
      .eq('id', userId);

    if (updateError) {
      console.warn('DB constraint warning when setting role in public.users:', updateError.message);
      // Fallback: update full_name only so record remains valid
      await adminClient
        .from('users')
        .update({ full_name: cleanName })
        .eq('id', userId);
    }

    return { success: true };
  } catch (err: any) {
    console.error('Error in createSystemUser:', err);
    return { success: false, error: err.message || 'Error inesperado al crear usuario.' };
  }
}

export async function updateSystemUserRole(
  userId: string,
  newRole: Role
): Promise<{ success: boolean; error?: string }> {
  try {
    const auth = await requireActionAuth({ roles: ['ADMIN'] });
    if (!auth.ok) {
      return { success: false, error: auth.error };
    }

    const adminClient = createAdminClient();

    // 1. Update in public.users
    const { error: dbError } = await adminClient
      .from('users')
      .update({ role: newRole })
      .eq('id', userId);

    if (dbError) {
      return { success: false, error: dbError.message };
    }

    // 2. Update metadata in Auth
    await adminClient.auth.admin.updateUserById(userId, {
      user_metadata: { role: newRole },
    });

    return { success: true };
  } catch (err: any) {
    console.error('Error in updateSystemUserRole:', err);
    return { success: false, error: err.message || 'Error al actualizar rol.' };
  }
}
