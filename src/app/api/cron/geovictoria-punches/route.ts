import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { importGeoVictoriaPunches, processGeoVictoriaOutbox } from '@/lib/geovictoria/sync-engine';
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
    .select('*')
    .eq('id', 1)
    .maybeSingle();

  if (!force && !settings?.punch_import_enabled) {
    return NextResponse.json({
      success: true,
      skipped: true,
      reason: 'punch_import_enabled=false',
    });
  }

  const intervalMin = Number(settings?.punch_import_interval_minutes ?? 5);
  if (!force && settings?.last_punch_sync_at) {
    const elapsedMin = (Date.now() - new Date(settings.last_punch_sync_at).getTime()) / 60_000;
    if (elapsedMin < intervalMin - 0.5) {
      return NextResponse.json({
        success: true,
        skipped: true,
        reason: `interval_not_elapsed (${elapsedMin.toFixed(1)}m < ${intervalMin}m)`,
      });
    }
  }

  // Ventana de 48h para recuperar cortes y detectar regularizaciones hechas en GeoVictoria
  const endDate = new Date();
  const startDate = new Date(endDate.getTime() - 48 * 60 * 60 * 1000);
  const importRes = await importGeoVictoriaPunches(supabase, { startDate, endDate });

  let alertRes = null;
  if (importRes.success) {
    alertRes = await evaluateAndDispatchAttendanceAlerts(supabase, { now: endDate });
  }

  let outboxRes = null;
  if (settings?.sync_writes_enabled === true && process.env.GEOVICTORIA_ALLOW_WRITES === 'true') {
    outboxRes = await processGeoVictoriaOutbox(supabase, { simulationMode: false });
  }

  return NextResponse.json({
    success: importRes.success,
    import: importRes,
    alerts: alertRes,
    outbox: outboxRes,
  });
}
