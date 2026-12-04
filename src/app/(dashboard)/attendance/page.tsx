import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { resolveActorPersonnelId } from '@/lib/attendance/guards';
import { getAttendanceControlData } from '@/lib/attendance/service';
import { getCurrentChileDateStr } from '@/lib/attendance/operational-period';
import AttendanceControlClient from './attendance-client';

export const dynamic = 'force-dynamic';

export default async function AttendancePage() {
  const role = await getUserRole();
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR'].includes(role)) {
    redirect('/dashboard');
  }

  const today = getCurrentChileDateStr();
  const admin = createAdminClient();
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const actorPersonnelId = user ? await resolveActorPersonnelId(admin, user.id) : null;
  const actorLabel =
    (typeof user?.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()) ||
    user?.email ||
    'Sesión autenticada';
  const initialData = await getAttendanceControlData(admin, { startDate: today, endDate: today });

  return (
    <AttendanceControlClient
      initialData={initialData}
      userRole={role}
      actorPersonnelId={actorPersonnelId}
      actorLabel={actorLabel}
    />
  );
}
