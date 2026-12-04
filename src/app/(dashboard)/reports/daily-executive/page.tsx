import { redirect } from 'next/navigation';
import { getUserRole } from '@/app/role-actions';
import { createAdminClient } from '@/lib/supabase/admin';
import {
  buildDailyOperationalReportData,
  renderDailyOperationalReportHtml,
} from '@/lib/attendance/daily-report';
import { getCurrentChileDateStr } from '@/lib/attendance/operational-period';
import { addDays, format, parseISO } from 'date-fns';
import DailyExecutiveClient from './daily-executive-client';

export const dynamic = 'force-dynamic';

export default async function DailyExecutiveReportPage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string }>;
}) {
  const role = await getUserRole();
  if (!role || !['ADMIN', 'HR', 'SUPERVISOR'].includes(role)) {
    redirect('/dashboard');
  }

  const sp = await searchParams;
  const defaultDate = format(addDays(parseISO(getCurrentChileDateStr()), -1), 'yyyy-MM-dd');
  const targetDate = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : defaultDate;

  const admin = createAdminClient();
  const reportData = await buildDailyOperationalReportData(admin, targetDate);
  const reportHtml = renderDailyOperationalReportHtml(reportData);

  return <DailyExecutiveClient targetDate={targetDate} reportHtml={reportHtml} />;
}
