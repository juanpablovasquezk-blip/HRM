import { NextResponse } from 'next/server';
import { addDays, format, parseISO } from 'date-fns';
import { createAdminClient } from '@/lib/supabase/admin';
import { runDailyPunchReconciliationService } from '@/lib/attendance/service';

export const runtime = 'nodejs';

function getChileDateAndHour(now = new Date()): { dateStr: string; hour: number } {
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const hourStr = parts.find((p) => p.type === 'hour')?.value || '0';
  const h = Number(hourStr);
  return { dateStr, hour: h === 24 ? 0 : h };
}

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  const isTestingMode = process.env.HRM_TESTING_MODE === 'true';

  if (!cronSecret) {
    if (!isTestingMode) {
      return new NextResponse('Unauthorized', { status: 401 });
    }
  } else {
    const authHeader = request.headers.get('authorization');
    if (authHeader !== `Bearer ${cronSecret}`) {
      return new NextResponse('Unauthorized', { status: 401 });
    }
  }

  const supabase = createAdminClient();
  const url = new URL(request.url);
  const force = url.searchParams.get('force') === '1';
  const targetDate = url.searchParams.get('date') || undefined;

  const { data: setting } = await supabase
    .from('system_settings')
    .select('value')
    .eq('key', 'daily_punch_reconciliation_enabled')
    .maybeSingle();

  if (!force && setting?.value !== 'true') {
    return NextResponse.json({
      success: true,
      skipped: true,
      reason: 'Conciliación diaria automática deshabilitada (daily_punch_reconciliation_enabled != true).',
    });
  }

  const { dateStr: chileToday, hour: chileHour } = getChileDateAndHour();
  const resolvedDate =
    targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate)
      ? targetDate
      : format(addDays(parseISO(chileToday), -1), 'yyyy-MM-dd');

  if (!force) {
    if (chileHour < 8) {
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: `Fuera de ventana horaria (hora actual America/Santiago: ${String(chileHour).padStart(2, '0')}:xx, mínimo 08:00).`,
      });
    }

    const { data: existingCronRun } = await supabase
      .from('attendance_daily_reconciliation_logs')
      .select('id')
      .eq('operational_date', resolvedDate)
      .eq('execution_source', 'cron')
      .limit(1)
      .maybeSingle();

    if (existingCronRun) {
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: `Conciliación diaria ya ejecutada por cron para ${resolvedDate}.`,
      });
    }
  }

  const res = await runDailyPunchReconciliationService(supabase, {
    operationalDate: resolvedDate,
    source: 'cron',
  });
  return NextResponse.json(res);
}
