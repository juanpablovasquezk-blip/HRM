/**
 * Prueba con RLS REAL del módulo EPP (src/app/(dashboard)/epp/actions.ts): directorio operacional, entrega/devolución/eliminación
 * por funciones transaccionales (solo service_role, como privilegedClient) y denegaciones por rol.
 * Ejecutar: powershell -ExecutionPolicy Bypass -File scripts/run-local-module-test.ps1 -Test scripts/tests/rls-epp.test.mjs -Port 54354
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, userClient, runAsRole, ROLE_USERS, IDS } from '../lib/rls-test-kit.mjs';

const sql = connect();
after(() => sql.end());
const load = (p) => import(pathToFileURL(path.join(process.cwd(), p)).href);
const P = await load('src/lib/operational/personnel.ts');
const client = (role) => userClient(sql, ROLE_USERS[role]);
const OPERATIONAL = ['ADMIN', 'HR', 'SUPERVISOR', 'SAFETY_OFFICER'];

const PRODUCT = 'Casco Test EPP';
const asService = (fn) => runAsRole(sql, 'service_role', null, fn);
const stock = async () => Number((await sql`SELECT stock_qty FROM public.epp_inventory WHERE name = ${PRODUCT}`)[0].stock_qty);

before(async () => {
  await sql`DELETE FROM public.epp_delivery_items`;
  await sql`DELETE FROM public.epp_delivery_events`;
  await sql`DELETE FROM public.epp_position_requirements WHERE product_name = ${PRODUCT}`;
  await sql`DELETE FROM public.epp_product_catalog WHERE name = ${PRODUCT}`;
  await sql`DELETE FROM public.epp_inventory WHERE name = ${PRODUCT}`;
  await sql`INSERT INTO public.epp_product_catalog (product_type, name, is_active) VALUES ('EPP', ${PRODUCT}, true)`;
  await sql`INSERT INTO public.epp_product_catalog (product_type, name, is_active) VALUES ('EPP', 'Producto Inactivo Test', false)`;
  await sql`INSERT INTO public.epp_position_requirements (position_id, product_type, product_name, quantity, renewal_days) VALUES (${IDS.posOp}, 'EPP', ${PRODUCT}, 2, 180)`;
  await sql`INSERT INTO public.epp_inventory (company_id, type, name, size, price, invoice_number, stock_qty) VALUES (${IDS.company}, 'EPP', ${PRODUCT}, 'Única', 12345, 'FAC-SECRETA', 10)`;
});

test('requisitos y catálogo EPP: lectura directa bajo RLS para roles operacionales (sin proyección) con datos esperados', async () => {
  for (const role of OPERATIONAL) {
    const req = (await client(role).from('epp_position_requirements').select('id, position_id, product_name, quantity, renewal_days')).data;
    const row = req.find((r) => r.product_name === PRODUCT);
    assert.ok(row, `${role} debe ver el requisito`);
    assert.equal(row.position_id, IDS.posOp);
    assert.equal(row.quantity, 2);
    const cat = (await client(role).from('epp_product_catalog').select('id, name, product_type').eq('is_active', true)).data;
    assert.ok(cat.some((c) => c.name === PRODUCT), role);
    assert.ok(!cat.some((c) => c.name === 'Producto Inactivo Test'), `${role} no debe ver inactivos con el filtro is_active`);
  }
});

test('inventario EPP (costos/facturas): solo ADMIN/HR leen directo; SUPERVISOR/SAFETY_OFFICER/AIRPORT_ASSISTANT/USER no', async () => {
  for (const role of ['SUPERVISOR', 'SAFETY_OFFICER', 'AIRPORT_ASSISTANT', 'USER']) {
    const { data } = await client(role).from('epp_inventory').select('id');
    assert.equal(data.length, 0, `${role} no debe leer epp_inventory directo`);
  }
  for (const role of ['ADMIN', 'HR']) {
    const rows = (await client(role).from('epp_inventory').select('id, name, stock_qty')).data;
    assert.ok(rows.some((r) => r.name === PRODUCT && r.stock_qty === 10), role);
  }
});
test('personal para EPP: tallas y categoría de contrato para ADMIN/HR/SUPERVISOR/SAFETY_OFFICER; AIRPORT_ASSISTANT sin tallas; sin columnas confidenciales', async () => {
  await sql`UPDATE public.personnel SET clothing_shoe_size = '42' WHERE id = ${IDS.pWorkerA}`;
  for (const role of OPERATIONAL) {
    const rows = await P.listOperationalPersonnel(client(role), { onlyActive: true });
    assert.equal(rows.length, 4, `${role} debe ver todo el personal activo (no solo la propia ficha)`);
    const a = rows.find((r) => r.id === IDS.pWorkerA);
    assert.equal(a.clothing_shoe_size, '42', role);
    assert.ok(['PLAZO_FIJO', 'INDEFINIDO'].includes(a.epp_contract_category), `${role}: ${a.epp_contract_category}`);
    for (const c of P.CONFIDENTIAL_PERSONNEL_COLUMNS) assert.ok(!(c in a), `${role} no debe recibir ${c}`);
  }
  const asst = await P.listOperationalPersonnel(client('AIRPORT_ASSISTANT'), { onlyActive: true });
  assert.equal(asst.find((r) => r.id === IDS.pWorkerA).clothing_shoe_size, null);
});

test('cargos y áreas legibles (consultas separadas en lugar de embebidos) para SUPERVISOR y SAFETY_OFFICER', async () => {
  for (const role of ['SUPERVISOR', 'SAFETY_OFFICER']) {
    const pos = (await client(role).from('positions').select('id, name, area_id')).data;
    const areas = (await client(role).from('areas').select('id, name')).data;
    const companies = (await client(role).from('companies').select('id, name')).data;
    assert.ok(pos.some((p) => p.id === IDS.posOp && p.area_id === IDS.area), role);
    assert.ok(areas.some((a) => a.id === IDS.area), role);
    assert.ok(companies.some((c) => c.id === IDS.company), role);
  }
});

test('entrega EPP (registerDeliveryEvent): SUPERVISOR descuenta stock FIFO vía función transaccional; devolución y eliminación restituyen', async () => {
  assert.equal(await stock(), 10);
  const items = JSON.stringify([{ productName: PRODUCT, productType: 'EPP', size: 'Única', quantity: 3, reason: 'FIRST_TIME', renewalDays: 180 }]);
  const res = await asService((tx) => tx.unsafe('SELECT public.register_epp_delivery_tx($1::uuid, $2::uuid, $3::date, $4::text::jsonb, NULL, NULL) AS r', [IDS.uSup, IDS.pWorkerA, '2026-12-01', items]));
  const { event_id: eventId, form_number: formNumber } = res[0].r;
  assert.ok(eventId);
  assert.ok(formNumber >= 300);
  assert.equal(await stock(), 7, 'el stock debe descontarse aun si lo ejecuta SUPERVISOR');

  // SUPERVISOR y SAFETY_OFFICER leen la entrega bajo RLS (datos operacionales para el estado EPP); AIRPORT_ASSISTANT no
  for (const role of ['SUPERVISOR', 'SAFETY_OFFICER', 'HR']) {
    const ev = (await client(role).from('epp_delivery_events').select('id, personnel_id, form_number').eq('id', eventId)).data;
    assert.equal(ev.length, 1, role);
    assert.equal(ev[0].personnel_id, IDS.pWorkerA);
    const it = (await client(role).from('epp_delivery_items').select('id, product_name, quantity, returned_qty, inventory_id').eq('delivery_event_id', eventId)).data;
    assert.equal(it.length, 1, role);
    assert.equal(it[0].quantity, 3);
  }
  assert.equal((await client('AIRPORT_ASSISTANT').from('epp_delivery_events').select('id')).data.length, 0);
  // USER (Worker A, dueño de la entrega) solo ve lo propio: 1 ítem; la política own no expone entregas ajenas
  assert.equal((await client('USER').from('epp_delivery_items').select('id')).data.length, 1);

  // Vincular acta firmada (uploadSignedFormUrl con cliente de usuario): SUPERVISOR puede; SAFETY_OFFICER (solo lectura) no
  await client('SUPERVISOR').from('epp_delivery_events').update({ signed_form_url: 'https://x.test/acta.pdf' }).eq('id', eventId);
  assert.equal((await sql`SELECT signed_form_url FROM public.epp_delivery_events WHERE id = ${eventId}`)[0].signed_form_url, 'https://x.test/acta.pdf');
  await client('SAFETY_OFFICER').from('epp_delivery_events').update({ signed_form_url: 'https://x.test/hack.pdf' }).eq('id', eventId);
  assert.equal((await sql`SELECT signed_form_url FROM public.epp_delivery_events WHERE id = ${eventId}`)[0].signed_form_url, 'https://x.test/acta.pdf');

  // devolución parcial (returnDeliveryItem)
  const itemId = (await sql`SELECT id FROM public.epp_delivery_items WHERE delivery_event_id = ${eventId}`)[0].id;
  await asService((tx) => tx.unsafe('SELECT public.return_epp_delivery_item_tx($1::uuid, $2::uuid, 1, NULL)', [IDS.uSup, itemId]));
  assert.equal(await stock(), 8);
  assert.equal((await sql`SELECT returned_qty FROM public.epp_delivery_items WHERE id = ${itemId}`)[0].returned_qty, 1);
  await assert.rejects(asService((tx) => tx.unsafe('SELECT public.return_epp_delivery_item_tx($1::uuid, $2::uuid, 5, NULL)', [IDS.uSup, itemId])), /RETURN_EXCEEDS_DELIVERED/);

  // eliminación (deleteDeliveryEvent): restituye lo no devuelto (2) => 10
  await asService((tx) => tx.unsafe('SELECT public.delete_epp_delivery_event_tx($1::uuid, $2::uuid)', [IDS.uSup, eventId]));
  assert.equal(await stock(), 10);
  assert.equal((await sql`SELECT count(*)::int AS c FROM public.epp_delivery_events WHERE id = ${eventId}`)[0].c, 0);
});

test('funciones transaccionales: revalidan rol del actor y no son ejecutables por usuarios autenticados', async () => {
  const items = JSON.stringify([{ productName: PRODUCT, productType: 'EPP', size: 'Única', quantity: 1, reason: 'FIRST_TIME', renewalDays: 180 }]);
  const call = (actor) => asService((tx) => tx.unsafe('SELECT public.register_epp_delivery_tx($1::uuid, $2::uuid, $3::date, $4::text::jsonb, NULL, NULL)', [actor, IDS.pWorkerA, '2026-12-01', items]));
  for (const actor of [IDS.uSafety, IDS.uAssistLegacy, IDS.uWorkerA]) {
    await assert.rejects(call(actor), /UNAUTHORIZED_EPP_DELIVERY|42501/, `actor ${actor} no debe poder registrar entregas`);
  }
  // un usuario autenticado (cliente de usuario) no puede invocar directamente la función (solo service_role)
  await assert.rejects(
    runAsRole(sql, 'authenticated', IDS.uSup, (tx) => tx.unsafe('SELECT public.register_epp_delivery_tx($1::uuid, $2::uuid, $3::date, $4::text::jsonb, NULL, NULL)', [IDS.uSup, IDS.pWorkerA, '2026-12-01', items])),
    /permission denied|42501/
  );
  assert.equal(await stock(), 10, 'las llamadas denegadas no deben alterar el stock');
  // trabajador inactivo/inexistente
  await assert.rejects(
    asService((tx) => tx.unsafe('SELECT public.register_epp_delivery_tx($1::uuid, $2::uuid, $3::date, $4::text::jsonb, NULL, NULL)', [IDS.uSup, '99999999-0000-4000-8000-000000000000', '2026-12-01', items])),
    /PERSONNEL_NOT_ACTIVE/
  );
});

test('escrituras de catálogo/inventario siguen reservadas a ADMIN/HR (SUPERVISOR no modifica stock directamente)', async () => {
  const upd = await client('SUPERVISOR').from('epp_inventory').update({ stock_qty: 999 }).eq('name', PRODUCT);
  assert.equal(await stock(), 10, 'SUPERVISOR no debe alterar stock por la vía directa');
  assert.ok(upd.error || upd.data === null || upd.status === 204);
  const hr = await client('HR').from('epp_inventory').update({ stock_qty: 11 }).eq('name', PRODUCT);
  assert.equal(hr.error, null);
  assert.equal(await stock(), 11);
});
