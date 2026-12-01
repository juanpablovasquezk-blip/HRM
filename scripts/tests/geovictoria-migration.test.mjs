import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

const dbUrl = process.env.TEST_DATABASE_URL;
assert.ok(dbUrl, 'TEST_DATABASE_URL debe estar definida por run-local-module-test.ps1');

const sql = postgres(dbUrl, { max: 2 });

test('Migración aditiva GeoVictoria aplica idempotentemente sobre baseline + 1A.1 y respeta RLS', async () => {
  const migrationPath = path.resolve(
    process.cwd(),
    'supabase/migrations/20261201_geovictoria_operational_leave_and_export_logs.sql'
  );
  const ddl = fs.readFileSync(migrationPath, 'utf8');

  // Aplicar 2 veces para comprobar idempotencia
  await sql.unsafe(ddl);
  await sql.unsafe(ddl);

  const cols = await sql`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'shift_assignments'
      AND column_name IN (
        'operational_leave_paid',
        'operational_leave_reason',
        'operational_leave_by',
        'operational_leave_at',
        'geov_roster_downloaded_at',
        'geov_roster_exported_hash',
        'geov_permisos_downloaded_at'
      )
    ORDER BY column_name
  `;
  assert.equal(cols.length, 7);

  const rlsRow = await sql`
    SELECT relrowsecurity
    FROM pg_class
    WHERE relnamespace = 'public'::regnamespace
      AND relname = 'geovictoria_export_logs'
  `;
  assert.equal(rlsRow[0]?.relrowsecurity, true);

  await sql.end();
});
