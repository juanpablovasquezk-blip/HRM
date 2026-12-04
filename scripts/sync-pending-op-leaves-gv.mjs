/**
 * Sincronización idempotente de permisos operacionales pagados (-12) publicados
 * que no quedaron encolados en geovictoria_sync_items.
 *
 * Uso:
 *   node scripts/sync-pending-op-leaves-gv.mjs [--env=.env.local] [--date=2026-12-06] [--apply]
 * Por defecto ejecuta en modo solo-lectura (dry-run).
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const envArg = args.find((a) => a.startsWith('--env='))?.split('=')[1] || '.env.testing.local';
const dateArg = args.find((a) => a.startsWith('--date='))?.split('=')[1] || null;

const env = Object.fromEntries(
  fs.readFileSync(envArg, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.match(/^([^#=]+)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1].trim(), m[2].trim()])
);

const url = env.TEST_SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.TEST_SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error(`Missing Supabase credentials in ${envArg}`);

const sb = createClient(url, key);

let q = sb
  .from('shift_assignments')
  .select('id, date, personnel_id, operational_leave_reason, is_published, status, geov_permisos_downloaded_at, personnel:personnel(first_name, last_name_father, rut), shift:shifts(geov, name)')
  .eq('operational_leave_paid', true)
  .eq('is_published', true)
  .eq('is_extra', false)
  .neq('status', 'cancelled')
  .is('geov_permisos_downloaded_at', null);

if (dateArg) q = q.eq('date', dateArg);

const { data: pending, error } = await q.order('date', { ascending: true });
if (error) throw error;

console.log(`Found ${(pending || []).length} published operational_leave_paid assignments without GV export (apply=${apply}):`);

for (const row of pending || []) {
  const { data: existingItems } = await sb
    .from('geovictoria_sync_items')
    .select('id, status, operation_type')
    .eq('source_table', 'shift_assignments')
    .eq('source_id', row.id)
    .eq('operation_type', 'timeoff_upsert')
    .in('status', ['pending', 'processing', 'succeeded']);

  const alreadyQueued = (existingItems || []).length > 0;
  console.log(`- ${row.date} | ${row.personnel?.first_name} ${row.personnel?.last_name_father} (${row.personnel?.rut}) | alreadyQueued=${alreadyQueued}`);

  if (apply && !alreadyQueued) {
    const rut = String(row.personnel?.rut || '').replace(/[.\-]/g, '').toUpperCase();
    const { data: toMap } = await sb
      .from('geovictoria_timeoff_type_maps')
      .select('gv_timeoff_type_id')
      .eq('hrm_leave_key', 'operational_leave_paid')
      .maybeSingle();

    const dateCompact = String(row.date).replace(/-/g, '');
    const payload = {
      UserIdentifier: rut,
      hrm_leave_key: 'operational_leave_paid',
      TimeOffTypeId: toMap?.gv_timeoff_type_id || null,
      StartDate: `${dateCompact}000000`,
      EndDate: `${dateCompact}235959`,
      CreatedByIdentifier: rut,
      Reason: row.operational_leave_reason || 'Permiso operacional pagado',
    };
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const idempotencyKey = crypto
      .createHash('sha256')
      .update(`timeoff_upsert|${row.id}|${rut}|${row.date}|${payloadHash}`)
      .digest('hex');

    const { error: insErr } = await sb
      .from('geovictoria_sync_items')
      .upsert(
        {
          operation_type: 'timeoff_upsert',
          source_table: 'shift_assignments',
          source_id: row.id,
          personnel_id: row.personnel_id,
          user_identifier: rut,
          target_date: row.date,
          status: 'pending',
          idempotency_key: idempotencyKey,
          payload_hash: payloadHash,
          payload,
        },
        { onConflict: 'idempotency_key', ignoreDuplicates: true }
      );
    if (insErr) throw insErr;
    console.log(`  -> Enqueued idempotently (${idempotencyKey})`);
  }
}
