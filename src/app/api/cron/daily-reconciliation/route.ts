import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { runDailyPunchReconciliationService } from '@/lib/attendance/service';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET;
  if (cronSecret) {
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

  const res = await runDailyPunchReconciliationService(supabase, {
    operationalDate: targetDate,
    source: 'cron',
  });
  return NextResponse.json(res);
}
