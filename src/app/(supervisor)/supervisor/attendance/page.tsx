import React from 'react';
import { redirect } from 'next/navigation';
import { getDailyPlanning, getSupervisorSession } from '../../actions';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { createClient } from '@/lib/supabase/server';
import { resolveActorPersonnelId } from '@/lib/attendance/guards';
import { getAttendanceControlData } from '@/lib/attendance/service';
import AttendanceClient from './attendance-client';

export const dynamic = 'force-dynamic';

export default async function AttendancePage({
  searchParams,
}: {
  searchParams: { date?: string };
}) {
  const session = await getSupervisorSession();
  if (!session) redirect('/supervisor/login');

  const { date } = await searchParams;
  const data = await getDailyPlanning(date);
  if (!data) return null;

  const admin = createAdminClient();
  const supabase = await createClient();
  const [{ data: { user } }, role, controlData] = await Promise.all([
    supabase.auth.getUser(),
    getUserRole(),
    getAttendanceControlData(admin, { startDate: data.date, endDate: data.date }),
  ]);
  const actorPersonnelId = user ? await resolveActorPersonnelId(admin, user.id) : null;
  const actorLabel =
    (typeof user?.user_metadata?.full_name === 'string' && user.user_metadata.full_name.trim()) ||
    user?.email ||
    `${session.first_name || ''} ${session.last_name || ''}`.trim() ||
    'Supervisor';

  return (
    <AttendanceClient
      key={data.date}
      initialData={data as unknown as React.ComponentProps<typeof AttendanceClient>['initialData']}
      controlRecords={[...(controlData.records || []), ...(controlData.approvedLeaveRecords || [])]}
      actorPersonnelId={actorPersonnelId}
      actorLabel={actorLabel}
      userRole={role || 'SUPERVISOR'}
    />
  );
}
