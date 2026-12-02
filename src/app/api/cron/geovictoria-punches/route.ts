import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { processGeoVictoriaOutbox, runSmartGeoVictoriaCron } from '@/lib/geovictoria/sync-engine';
import { evaluateAndDispatchAttendanceAlerts } from '@/lib/attendance/alerts';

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

  const { data: settings } = await supabase
    .from('geovictoria_integration_settings')
    .select('sync_writes_enabled, punch_import_enabled')
    .eq('id', 1)
    .maybeSingle();

  const importRes = await runSmartGeoVictoriaCron(supabase, { force });

  let alertRes = null;
  if (importRes.success && !('skipped' in importRes && importRes.skipped)) {
    alertRes = await evaluateAndDispatchAttendanceAlerts(supabase, { now: new Date() });
  }

  let outboxRes = null;
  if (
    settings?.sync_writes_enabled === true &&
    process.env.GEOVICTORIA_ALLOW_WRITES === 'true' &&
    process.env.GEOVICTORIA_CRON_OUTBOX_ENABLED === 'true'
  ) {
    outboxRes = await processGeoVictoriaOutbox(supabase, { simulationMode: false });
  }

  return NextResponse.json({
    success: importRes.success,
    import: importRes,
    alerts: alertRes,
    outbox: outboxRes,
  });
}
