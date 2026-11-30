/**
 * [INTEGRACIÓN PG REAL] Contraseña temporal: la cuenta con cambio exigido queda bloqueada en BD tanto con la ventana
 * vigente como VENCIDA (24 h), no hay forma de que el vencimiento "libere" el acceso, y la restricción de 24 h máximo
 * se cumple. Cubre acceso por API/Supabase directo (RLS), no solo Server Actions.
 * Ejecutar: powershell -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-account-security.test.mjs -Port 54355
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, userClient, runAsRole, ROLE_USERS, IDS } from '../lib/rls-test-kit.mjs';

const sql = connect();
after(() => sql.end());
const P = await import(pathToFileURL(path.join(process.cwd(), 'src/lib/operational/personnel.ts')).href);
const acct = await import(pathToFileURL(path.join(process.cwd(), 'src/lib/auth/account-security-core.ts')).href);

const setState = (uid, issuedAgoH, expiresInH, must = true) => sql.unsafe(
  `INSERT INTO public.account_security_state (user_id, must_change_password, temp_password_issued_at, temp_password_expires_at, updated_at)
   VALUES ($1, $2, now() - ($3 || ' hours')::interval, now() + ($4 || ' hours')::interval, now())
   ON CONFLICT (user_id) DO UPDATE SET must_change_password = EXCLUDED.must_change_password,
     temp_password_issued_at = EXCLUDED.temp_password_issued_at, temp_password_expires_at = EXCLUDED.temp_password_expires_at`,
  [uid, must, String(issuedAgoH), String(expiresInH)]);
const role = (uid) => runAsRole(sql, 'authenticated', uid, (tx) => tx.unsafe('SELECT public.current_app_role() AS r, public.current_personnel_id() AS p'));
const reset = () => sql.unsafe('DELETE FROM public.account_security_state');

test('sin estado: SUPERVISOR opera normalmente (línea base)', async () => {
  await reset();
  const [r] = await role(ROLE_USERS.SUPERVISOR);
  assert.equal(r.r, 'SUPERVISOR');
  assert.equal((await P.listOperationalPersonnel(userClient(sql, ROLE_USERS.SUPERVISOR))).length, 4);
});

test('contraseña temporal VIGENTE: la BD niega rol y datos (falla cerrada)', async () => {
  await reset(); await setState(IDS.uSup, 1, 23);
  const [r] = await role(IDS.uSup);
  assert.equal(r.r, null);
  await assert.rejects(P.listOperationalPersonnel(userClient(sql, IDS.uSup)));
});

test('contraseña temporal VENCIDA (>24 h): sigue bloqueada, el vencimiento NO libera el acceso', async () => {
  await reset(); await setState(IDS.uSup, 30, -6); // emitida hace 30 h, venció hace 6 h
  const [r] = await role(IDS.uSup);
  assert.equal(r.r, null, 'cuenta vencida no recupera rol');
  await assert.rejects(P.listOperationalPersonnel(userClient(sql, IDS.uSup)));
  const direct = await userClient(sql, IDS.uSup).from('shift_assignments').select('id').limit(5);
  assert.equal(direct.data?.length ?? 0, 0, 'acceso directo a tablas operacionales también denegado');
  // el helper puro del servidor coincide con el estado en BD
  const [row] = await sql.unsafe('SELECT must_change_password, temp_password_expires_at FROM public.account_security_state WHERE user_id = $1', [IDS.uSup]);
  assert.equal(acct.evaluatePasswordChangeStatus({ ...row, temp_password_expires_at: row.temp_password_expires_at.toISOString() }), 'expired');
});

test('otro usuario no se ve afectado por el bloqueo de una cuenta vencida', async () => {
  assert.equal((await role(IDS.uHr))[0].r, 'HR');
  assert.equal((await P.listOperationalPersonnel(userClient(sql, ROLE_USERS.ADMIN))).length, 4);
});

test('la BD impide ventanas temporales mayores a 24 h (CHECK)', async () => {
  await reset();
  await assert.rejects(setState(IDS.uSup, 0, 48), /chk_temp_password_max_24h|check constraint/i);
});

test('reemisión autorizada: nueva ventana vigente -> cambio completado levanta el bloqueo', async () => {
  await reset(); await setState(IDS.uSup, 30, -6);
  assert.equal((await role(IDS.uSup))[0].r, null);
  await setState(IDS.uSup, 0, 24); // reemisión (markTemporaryPassword)
  assert.equal((await role(IDS.uSup))[0].r, null, 'vigente sigue bloqueada hasta cambiar');
  await sql.unsafe('UPDATE public.account_security_state SET must_change_password = false, password_changed_at = now() WHERE user_id = $1', [IDS.uSup]);
  assert.equal((await role(IDS.uSup))[0].r, 'SUPERVISOR');
});

test('el usuario no puede levantar su propio bloqueo escribiendo en account_security_state', async () => {
  await reset(); await setState(IDS.uSup, 30, -6);
  const c = userClient(sql, IDS.uSup);
  const upd = await c.from('account_security_state').update({ must_change_password: false }).eq('user_id', IDS.uSup).select('user_id');
  const [row] = await sql.unsafe('SELECT must_change_password FROM public.account_security_state WHERE user_id = $1', [IDS.uSup]);
  assert.equal(row.must_change_password, true, `el estado debe seguir bloqueado (resultado: ${JSON.stringify(upd.error?.code || upd.data)})`);
  await reset();
});
