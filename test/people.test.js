import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { start } from './helpers.js';

let f, boss;
const eq = assert.equal, AT = 'lat=23.03&lng=72.517';
before(async () => { f = await start('jhatpat_food_test_people'); boss = await f.admin(); });
after(() => f.stop());
const form = { name: 'Naya Dhaba', ownerName: 'Mahesh Patel', cuisines: ['North Indian'], address: 'Shop 9, Ring Road', area: 'Satellite', lat: 23.031, lng: 72.516, fssai: '12345678901234', priceForTwo: 300, prepMinutes: 20, opens: 0, closes: 1440 };

test('a restaurant joins, waits for the office, makes a menu and then sells', async () => {
  const t = await f.login('partner', '9700000001'); eq((await f.call('GET', '/partner/me', t)).status, 'draft');
  eq((await f.call('PUT', '/partner/me', t, { ...form, fssai: '123' })).code, 400);
  const r = await f.call('PUT', '/partner/me', t, form); eq(r.status, 'pending');
  eq((await f.call('POST', '/partner/open', t, { open: true })).code, 409, 'not before it is approved');
  const row = (await f.call('GET', '/admin/restaurants?status=pending', boss)).restaurants[0]; eq(row.name, 'Naya Dhaba');
  eq((await f.call('POST', `/admin/restaurants/${r.id}/status`, boss, { status: 'live' })).code, 200);
  eq((await f.call('POST', '/partner/open', t, { open: true })).nowOpen, true);
  const has = async () => (await f.call('GET', `/restaurants?${AT}&q=naya`)).total; eq(await has(), 0, 'no menu yet');
  const sec = await f.call('POST', '/partner/sections', t, { name: 'Mains' });
  const d = { sectionId: sec.id, name: 'Shahi paneer', diet: 'veg', price: 200, options: [{ name: 'Size', min: 1, max: 1, items: [{ name: 'Half', price: 0 }, { name: 'Full', price: 90 }] }] };
  const made = await f.call('POST', '/partner/dishes', t, d); eq(made.code, 200); eq(await has(), 1);
  eq((await f.call('POST', '/partner/dishes', t, { ...d, options: [{ name: 'x', min: 2, max: 1, items: [{ name: 'a' }] }] })).code, 400);
  const wok = await f.login('partner', '9000000206'); eq((await f.call('PUT', `/partner/dishes/${made.id}`, wok, d)).code, 400); eq((await f.call('DELETE', `/partner/dishes/${made.id}`, wok)).code, 404);
  eq((await f.call('DELETE', `/partner/sections/${sec.id}`, t)).code, 400, 'still has dishes');
  const live = await f.call('PUT', '/partner/me', t, { ...form, name: 'Another name', fssai: '99999999999999', packingFee: 10 }); eq(live.name, 'Naya Dhaba', 'checked details stay'); eq(live.packingFee, 10); eq(live.status, 'live');
  eq((await f.call('POST', '/partner/coupons', t, { code: 'naya10', title: '10% off', type: 'percent', value: 10, maxDiscount: 50, minOrder: 100 })).active, true);
  await f.call('POST', `/admin/restaurants/${r.id}/status`, boss, { status: 'paused', reason: 'Licence ran out' }); eq(await has(), 0); eq((await f.call('GET', '/partner/me', t)).reason, 'Licence ran out');
});

test('a rider joins and works only after approval', async () => {
  const t = await f.login('rider', '9700000002'), at = { online: true, ...f.HOME };
  eq((await f.call('PUT', '/rider/me', t, { name: 'Sunil', vehicle: 'Bike', plate: '', licence: '' })).code, 400);
  const r = await f.call('PUT', '/rider/me', t, { name: 'Sunil Kumar', vehicle: 'Bike', plate: 'gj01xy9999', licence: 'GJ0120200012345', upi: 'sunil@upi' }); eq(r.status, 'pending'); eq((await f.call('POST', '/rider/online', t, at)).code, 409);
  await f.call('POST', `/admin/riders/${r.id}/status`, boss, { status: 'live' }); eq((await f.call('POST', '/rider/online', t, at)).online, true);
  await f.call('POST', `/admin/riders/${r.id}/status`, boss, { status: 'paused', reason: 'Too many complaints' }); eq((await f.call('GET', '/rider/me', t)).online, false);
});

test('search, filters and the menu', async () => {
  const names = async (q) => (await f.call('GET', `/restaurants?${AT}&${q}`)).restaurants.map((r) => r.name);
  assert.ok((await names('cuisine=Pizza')).includes('Slice & Fire Pizza')); assert.ok(!(await names('veg=1')).includes('Burger Adda')); assert.deepEqual(await names('q=biryani'), ['Dum Handi Biryani']);
  assert.ok(!(await names('offers=1')).includes('Dosa Darbar')); assert.ok(!(await names('rating=1')).includes('Green Bowl Kitchen'));
  const s = await f.call('GET', `/search?${AT}&q=paneer&veg=1`); assert.ok(s.dishes.length > 3 && s.dishes.every((d) => d.diet === 'veg')); eq((await f.call('GET', `/search?${AT}&q=${encodeURIComponent("%'; --")}`)).code, 200);
  const d = await f.call('GET', `/restaurants/1?${AT}`); eq(d.sections[0].name, 'Must try'); eq(d.coupons[0].code, 'RASOI20'); eq((await f.call('GET', '/home')).code, 400); eq((await f.call('GET', '/home?lat=abc&lng=2')).code, 400);
});

test('office logins have limits', async () => {
  const add = await f.call('POST', '/admin/staff', boss, { name: 'Kavita', email: 'k@test.local', role: 'support' }), t = await f.admin('k@test.local', add.password); eq((await f.call('GET', '/admin/orders', t)).code, 403, 'own password first'); eq((await f.call('POST', '/admin/password', t, { current: add.password, next: 'my-own-password' })).code, 200);
  eq((await f.call('GET', '/admin/orders', t)).code, 200); for (const p of ['money', 'settings', 'staff', 'restaurants']) eq((await f.call('GET', `/admin/${p}`, t)).code, 403, p);
  for (const p of ['dashboard', 'orders', 'restaurants', 'riders', 'customers', 'reviews', 'coupons', 'money', 'settings', 'staff', 'audit', 'restaurants/1', 'orders?status=open&q=jp1001', 'customers?sort=spent&q=9']) eq((await f.call('GET', `/admin/${p}`, boss)).code, 200, p);
  eq((await f.call('PUT', '/admin/settings', boss, { payments: ['cash', 'upi_on_delivery'] })).code, 400, 'needs a UPI ID'); const ok = await f.call('PUT', '/admin/settings', boss, { payments: ['cash', 'upi_on_delivery'], upiId: 'shop@upi' }); eq(ok.upiId, 'shop@upi');
  const open = await f.call('GET', '/settings'); assert.ok(!('commissionBps' in open) && !('upiId' in open));
  const c = await f.customer('9844444444'), u = (await f.call('GET', '/admin/customers?q=9844', boss)).customers[0]; await f.call('POST', `/admin/customers/${u.id}/block`, boss, { blocked: true }); eq((await f.call('GET', '/me', c.token)).code, 200, 'still sees the order on the way'); const cart = await f.cart(c, 3, [{ dishId: (await f.call('GET', `/restaurants/3?${AT}`)).sections[0].dishes[2].id, qty: 1, choices: [] }]); eq((await f.call('POST', '/orders', c.token, cart)).code, 403);
  eq((await f.call('GET', '/admin/dashboard', t)).days[0].sales, undefined, 'support does not see the money');
});

test('pictures are remade, and other files are refused', async () => {
  const t = await f.login('partner', '9000000201'), send = async (bytes, token = t) => { const b = new FormData(); b.append('file', new Blob([bytes]), 'a.jpg'); const r = await fetch(`${f.url}/api/partner/uploads`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: b }); return { code: r.status, ...(await r.json()) }; };
  const ok = await send(await sharp({ create: { width: 600, height: 600, channels: 3, background: '#a33' } }).jpeg().toBuffer()); assert.match(ok.path, /^\/uploads\/[\w-]+\.webp$/); eq((await fetch(f.url + ok.path)).status, 200);
  eq((await send(Buffer.from('<svg onload="alert(1)"/>'))).code, 400); eq((await send(Buffer.from('x'), 'nope')).code, 401);
});
