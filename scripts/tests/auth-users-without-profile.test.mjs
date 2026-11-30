import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connect } from '../lib/rls-test-kit.mjs';
const sql = connect(); after(() => sql.end());
test('[INTEGRACIÓN PG] consulta 17 es de solo lectura y detecta Auth users sin perfil válido', async () => {
  const text = fs.readFileSync('docs/migrations/phase1a/testing-env/17_auth_users_without_profile_readonly.sql', 'utf8');
  assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|GRANT)\b/i.test(text.replace(/--.*$/gm, '')), 'sin DML/DDL');
  // el auth.users simulado del arnés es mínimo; Supabase real trae estas columnas estándar
  await sql.unsafe('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(), ADD COLUMN IF NOT EXISTS last_sign_in_at timestamptz, ADD COLUMN IF NOT EXISTS banned_until timestamptz');
  const before = await sql.unsafe('SELECT (SELECT count(*) FROM auth.users) a, (SELECT count(*) FROM public.users) p');
  await sql.unsafe("INSERT INTO auth.users (id, email) VALUES ('99999999-0000-4000-8000-000000000001','huerfano@example.test') ON CONFLICT DO NOTHING");
  const mid = await sql.unsafe('SELECT (SELECT count(*) FROM auth.users) a, (SELECT count(*) FROM public.users) p');
  const rows = await sql.unsafe(text.replace(/^BEGIN TRANSACTION READ ONLY;/m, '').replace(/^ROLLBACK;/m, '').replace(/^--.*$/gm, ''));
  const orphan = rows.find((r) => r.auth_user_id === '99999999-0000-4000-8000-000000000001');
  assert.ok(orphan, 'detecta el usuario sin perfil'); assert.equal(orphan.problema, 'SIN_PERFIL');
  assert.equal(orphan.correo_enmascarado, 'hu***@example.test');
  assert.ok(!rows.some((r) => ['ADMIN','HR','SUPERVISOR'].includes(r.problema)));
  const after_ = await sql.unsafe('SELECT (SELECT count(*) FROM auth.users) a, (SELECT count(*) FROM public.users) p');
  assert.deepEqual(after_, mid, 'la consulta no modificó datos');
  // modo READ ONLY real: una escritura dentro de la transacción debe fallar
  await assert.rejects(sql.begin('READ ONLY', (tx) => tx.unsafe("INSERT INTO auth.users (id,email) VALUES ('99999999-0000-4000-8000-000000000002','x@y.z')")), /read-only/i);
  await sql.unsafe("DELETE FROM auth.users WHERE id='99999999-0000-4000-8000-000000000001'");
  assert.equal(Number(before[0].a), Number((await sql.unsafe('SELECT count(*) a FROM auth.users'))[0].a));
});
