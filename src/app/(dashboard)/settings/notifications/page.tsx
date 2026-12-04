import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import { loadPositionPoliciesService } from '@/lib/attendance/position-policies';
import NotificationsSettingsClient from './notifications-client';

export const dynamic = 'force-dynamic';

export default async function NotificationsSettingsPage() {
  const role = await getUserRole();
  if (role !== 'ADMIN') {
    redirect('/settings');
  }

  const admin = createAdminClient();
  const [{ data: recipients }, { data: sysSettings }, positionPolicies] = await Promise.all([
    admin
      .from('daily_report_recipients')
      .select('*')
      .order('created_at', { ascending: true }),
    admin
      .from('system_settings')
      .select('key, value')
      .in('key', [
        'daily_report_send_time',
        'daily_report_timezone',
        'daily_report_enabled',
        'daily_report_extension_tolerance_minutes',
        'email_recipients',
      ]),
    loadPositionPoliciesService(admin),
  ]);

  const getVal = (k: string, fallback: string) =>
    sysSettings?.find((s: { key: string; value: string | null }) => s.key === k)?.value || fallback;

  return (
    <NotificationsSettingsClient
      initialPolicies={positionPolicies}
      initialRecipients={(recipients || []) as Array<{
        id: string;
        email: string;
        full_name: string;
        role_group: string;
        is_active: boolean;
        notes: string | null;
      }>}
      initialSchedule={{
        sendTime: getVal('daily_report_send_time', '08:00'),
        timezone: getVal('daily_report_timezone', 'America/Santiago'),
        enabled: getVal('daily_report_enabled', 'true') !== 'false',
        extensionToleranceMinutes: Number(getVal('daily_report_extension_tolerance_minutes', '30')) || 30,
        legacyAdminRecipients: getVal('email_recipients', ''),
      }}
    />
  );
}
