import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDemo } from '../src/modules/demo.js';
import { start } from './helpers.js';

let f, demo; const eq = assert.equal, AT = { lat: 25.83, lng: 72.24 };
const TABLES = ['orders', 'order_items', 'order_events', 'payouts', 'adjustments', 'wallet', 'restaurants', 'riders', 'dishes', 'sections', 'coupons', 'reviews', 'users', 'notices', 'favorites', 'settings'];
const count = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await f.db.get(`SELECT count(*) n FROM ${t}`)).n])));
before(async () => { f = await start('jhatpat_food_test_demo'); demo = makeDemo(f);
  // the numbers of the demo are free here, and the real town of this test is far away
  await f.db.run("UPDATE restaurants SET phone = replace(phone, '90000002', '80000002')"); await f.db.run("UPDATE riders SET phone = replace(phone, '90000001', '80000001')"); await f.db.run('DELETE FROM coupons WHERE restaurant_id IS NULL'); });
after(() => f.stop());

/** One order from the app to the door. */
async function whole(who, restaurant, kitchen, rider, at) {
  const [dish] = (await f.call('GET', `/restaurants/${restaurant}?lat=${at.lat}&lng=${at.lng}`)).sections.flatMap((s) => s.dishes).filter((d) => !d.options.some((o) => o.min));
  const b = await f.cart(who, restaurant, [{ dishId: dish.id, qty: 2, choices: [] }], { tip: 10 }), o = await f.call('POST', '/orders', who.token, b); eq(o.code, 200, o.error);
  eq((await f.call('POST', `/partner/orders/${o.id}/accept`, kitchen, { minutes: 15 })).code, 200); eq((await f.call('POST', `/partner/orders/${o.id}/ready`, kitchen)).code, 200);
  eq((await f.call('POST', '/rider/online', rider, { online: true, ...at })).code, 200); assert.ok((await f.call('GET', '/rider/offers', rider)).offers.some((x) => x.id === o.id), 'the rider sees it');
  for (const s of ['accept', 'picked']) eq((await f.call('POST', `/rider/orders/${o.id}/${s}`, rider)).code, 200);
  const { deliveryCode } = await f.call('GET', `/orders/${o.id}`, who.token); eq((await f.call('POST', `/rider/orders/${o.id}/delivered`, rider, { code: deliveryCode, paid: 'cash' })).status, 'delivered'); return o;
}

test('the demo comes, works from the first tap to the door, and goes without touching real data', async () => {
  const real = await f.customer('9811111111'), kitchen = await f.login('partner', '8000000201'), rider = await f.login('rider', '8000000101'), old = await whole(real, 1, kitchen, rider, f.HOME), before = await count(), areas = (await f.call('GET', '/settings')).areas.length;
  await assert.rejects(demo.add(''), /DEMO_AT/); await assert.rejects(demo.add('200,10'), /DEMO_AT/);
  assert.match(await demo.add(`${AT.lat},${AT.lng}`), /11 restaurants and 2 riders/); assert.match(await demo.add('1,1'), /already/); eq((await f.call('GET', '/settings')).areas.length, areas + 8);
  assert.match(await demo.add('1,1'), /New pictures: 0/);
  // a server that starts with a new release puts the new pictures in by itself, but leaves the restaurant's own photo alone
  await f.db.run("UPDATE restaurants SET image = '/photos/dish-paneer.webp' WHERE phone = '9000000201'"); await f.db.run("UPDATE restaurants SET image = '/uploads/own.webp' WHERE phone = '9000000203'");
  eq(await demo.pictures(), 1); const pic = async (n) => (await f.db.get('SELECT image FROM restaurants WHERE phone = $1', n)).image; eq(await pic('9000000201'), '/photos/sw-paneer.webp'); eq(await pic('9000000203'), '/uploads/own.webp');
  const home = await f.call('GET', `/home?lat=${AT.lat}&lng=${AT.lng}`); assert.ok(home.restaurants.length >= 10); eq(home.restaurants[0].rating, null, 'no invented ratings');

  const a = await f.call('POST', '/addresses', real.token, { label: 'Work', name: 'Neha', phone: '9811111111', line1: 'Office 4', area: 'Main Market', ...AT }), here = { ...real, addressId: a.id }, id = home.restaurants.find((r) => r.name === 'Rasoi Junction').id;
  const o = await whole(here, id, await f.login('partner', '9000000201'), await f.login('rider', '9000000101'), AT); await f.call('POST', `/orders/${o.id}/review`, real.token, { stars: 5, riderStars: 5 }); await f.call('PUT', `/favorites/${id}`, real.token, {});
  const boss = await f.admin(), due = (await f.call('GET', `/admin/restaurants/${id}/money`, boss)).due; eq((await f.call('POST', `/admin/restaurants/${id}/settle`, boss, { expected: due.amount, until: due.until, reference: 'DEMO' })).code, 200);
  const token = await f.login('partner', '9000000201');

  assert.match(await demo.remove(), /11 restaurants, 2 riders and 1 orders/); assert.match(await demo.remove(), /no demo/);
  const now = await count(); for (const t of TABLES.filter((x) => x !== 'notices')) eq(now[t], before[t], t); eq((await f.call('GET', '/settings')).areas.length, areas);
  eq((await f.call('GET', `/orders/${old.id}`, real.token)).total, old.total); eq((await f.call('GET', '/partner/me', token)).code, 401);
  await assert.rejects(f.db.run('DELETE FROM orders'), /not allowed/, 'the lock on real data is on again'); await assert.rejects(f.db.run('DELETE FROM restaurants'), /not allowed/);
  assert.match(await demo.add(`${AT.lat},${AT.lng}`), /added/, 'and it can come again');
});
