import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import HolidaysClient from './holidays-client';

export const dynamic = 'force-dynamic';

export default async function HolidaysSettingsPage() {
  const role = await getUserRole();
  if (role !== 'ADMIN') {
    redirect('/settings');
  }

  const admin = createAdminClient();
  const currentYear = new Date().getFullYear();
  const { data: rows } = await admin
    .from('chile_national_holidays')
    .select('*')
    .eq('year', currentYear)
    .order('date', { ascending: true });

  return <HolidaysClient initialYear={currentYear} initialHolidays={rows || []} />;
}
