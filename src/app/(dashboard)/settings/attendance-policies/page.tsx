import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { loadPositionPoliciesService } from '@/lib/attendance/position-policies';
import AttendancePoliciesClient from './policies-client';

export const dynamic = 'force-dynamic';

export default async function AttendancePoliciesPage() {
  const role = await getUserRole();
  if (role !== 'ADMIN') {
    redirect('/settings');
  }

  const admin = createAdminClient();
  const [policies, { data: positions }] = await Promise.all([
    loadPositionPoliciesService(admin),
    admin.from('positions').select('id, name').order('name'),
  ]);

  return (
    <AttendancePoliciesClient
      initialPolicies={policies}
      positions={(positions || []) as Array<{ id: string; name: string }>}
    />
  );
}
