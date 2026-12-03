import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getCurrentChileDateStr } from '@/lib/attendance/operational-period';
import { getUnifiedDisciplinaryDashboard } from '@/lib/attendance/disciplinary-module';
import DisciplinaryClient from './disciplinary-client';

export const dynamic = 'force-dynamic';

export default async function DisciplinaryPage() {
  const role = await getUserRole();
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR', 'AIRPORT_ASSISTANT'].includes(role)) {
    redirect('/dashboard');
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const admin = createAdminClient();
  let canSign = false;
  if (user && role === 'ADMIN') {
    const { data: userRow } = await admin
      .from('users')
      .select('can_sign_disciplinary_letters')
      .eq('id', user.id)
      .maybeSingle();
    canSign = Boolean(userRow?.can_sign_disciplinary_letters);
  }

  const initialPeriod = getCurrentChileDateStr().slice(0, 7);
  const initialData = await getUnifiedDisciplinaryDashboard(admin, initialPeriod, role);

  return (
    <DisciplinaryClient
      initialData={initialData}
      initialPeriod={initialPeriod}
      userRole={role}
      userCanSign={canSign}
      currentUserId={user?.id || null}
    />
  );
}
