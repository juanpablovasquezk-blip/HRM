/**
 * [INTEGRACIÓN PG REAL] Ciclo de vida completo y reiniciabilidad de [S] (verify-phase1a-postgres-integration.mjs)
 * contra PostgreSQL local desechable. Simula fallos en cada etapa (bootstrap, 1A.1, proyecciones, 1A.2, Storage,
 * apply-testing y residuo exclusivo de handle_new_user()) y verifica que --phase=bootstrap recupera la línea base
 * sin intervención manual ni pérdida de objetos en storage.objects.
 *
 * Ejecutar: powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/lifecycle-recovery.test.mjs -Port 54365
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import postgres from 'postgres';

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL) throw new Error('TEST_DATABASE_URL requerida');
const sql = postgres(DB_URL, { max: 2, onnotice: () => {} });
after(() => sql.end());

const env = { ...process.env, TEST_DATABASE_URL: DB_URL, AUTHORIZED_HRM_TESTING_REFS: 'local' };
const runPhase = (phase) => execFileSync(process.execPath, ['scripts/verify-phase1a-postgres-integration.mjs', `--phase=${phase}`], { env, encoding: 'utf8', stdio: 'pipe' });

test('1. Línea base limpia: reset-1a -> bootstrap -> full -> apply-testing', () => {
  runPhase('reset-1a');
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[OK\] Línea base verificada/);
  const fullOut = runPhase('full');
  assert.match(fullOut, /TODAS LAS PRUEBAS DE INTEGRACIÓN POSTGRESQL/);
  const applyOut = runPhase('apply-testing');
  assert.match(applyOut, /\[APPLY-TESTING\]/);
});

test('2. Segunda ejecución consecutiva sobre estado apply-testing: bootstrap recupera y full vuelve a aprobar', () => {
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[RECUPERACIÓN\] Artefactos de 1A\.1 detectados/);
  assert.match(bootOut, /\[OK\] Línea base verificada/);
  const fullOut = runPhase('full');
  assert.match(fullOut, /TODAS LAS PRUEBAS DE INTEGRACIÓN POSTGRESQL/);
});

test('3. Fallo simulado durante bootstrap (columnas faltantes): siguiente bootstrap repara y verifica línea base', async () => {
  await sql`ALTER TABLE public.epp_delivery_events DROP COLUMN IF EXISTS created_by`;
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[OK\] Línea base verificada/);
});

test('4. Fallo simulado a mitad de 1A.1 (tablas/funciones parciales sin 1A.2): bootstrap recupera', async () => {
  await sql.unsafe(`
    CREATE TABLE IF NOT EXISTS public.account_security_state (user_id uuid PRIMARY KEY);
    CREATE OR REPLACE FUNCTION public.current_app_role() RETURNS text LANGUAGE sql AS $$ SELECT 'USER'::text $$;
  `);
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[RECUPERACIÓN\]/);
  assert.match(bootOut, /\[OK\] Línea base verificada/);
});

test('5. Fallo simulado después de aplicar proyecciones (sin 1A.2): bootstrap detecta y elimina las 9 proyecciones', async () => {
  await sql.unsafe(`CREATE OR REPLACE FUNCTION public.get_dashboard_leave_stats(p_start date, p_end date) RETURNS TABLE (kind text, leave_count integer, day_count integer) LANGUAGE sql AS $$ SELECT 'x'::text, 0, 0 $$`);
  await sql.unsafe(`CREATE OR REPLACE FUNCTION public.get_supervisor_session_person() RETURNS TABLE (id uuid, first_name text, last_name_father text, last_name_mother text, email text, phone text, company_id uuid, main_position text, is_active boolean) LANGUAGE sql AS $$ SELECT NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::uuid, NULL::text, NULL::boolean WHERE false $$`);
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[RECUPERACIÓN\]/);
  const fns = await sql`SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND proname IN ('get_dashboard_leave_stats','get_supervisor_session_person')`;
  assert.equal(fns.length, 0, 'proyecciones deben eliminarse en la recuperación');
});

test('6. Fallo simulado en 1A.2 (buckets privados + políticas storage.objects): bootstrap restaura sin borrar archivos', async () => {
  const beforeObjs = await sql`SELECT count(*)::int AS c FROM storage.objects`;
  await sql`UPDATE storage.buckets SET public = false WHERE id IN ('documents', 'media')`;
  await sql`CREATE POLICY institutional_media_public_read ON storage.objects FOR SELECT TO public USING (bucket_id = 'institutional-media')`;
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[RECUPERACIÓN\]/);
  const afterObjs = await sql`SELECT count(*)::int AS c FROM storage.objects`;
  assert.equal(afterObjs[0].c, beforeObjs[0].c, 'no debe eliminar objetos existentes de storage.objects');
});

test('7. Residuo exclusivo de handle_new_user() (caso real reportado tras reversión): bootstrap lo detecta y recupera', async () => {
  await sql.unsafe(`CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`);
  const bootOut = runPhase('bootstrap');
  assert.match(bootOut, /\[RECUPERACIÓN\]/);
  assert.match(bootOut, /"handle_new_user":true/);
  assert.match(bootOut, /\[OK\] Línea base verificada/);
  const hn = await sql`SELECT to_regprocedure('public.handle_new_user()') IS NOT NULL AS exists`;
  assert.equal(hn[0].exists, false, 'handle_new_user() eliminada de la línea base');
});
