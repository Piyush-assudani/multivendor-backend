import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDemo } from '../src/modules/demo.js';
import { start } from './helpers.js';

let f, demo; const eq = assert.equal, AT = { lat: 25.8348, lng: 72.2411 };
const TABLES = ['orders', 'payouts', 'adjustments', 'wallet', 'restaurants', 'riders', 'dishes', 'sections', 'coupons', 'reviews', 'users', 'notices', 'favorites', 'settings'];
const count = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await f.db.count(t, {})])));
before(async () => { f = await start('jhatpat_food_test_demo'); demo = makeDemo(f);
  // the numbers of the demo are free here, and the real town of this test is far away
  for (const [col, from, to] of [['restaurants', '90000002', '80000002'], ['riders', '90000001', '80000001']]) for (const x of await f.db.list(col, {})) await f.db.set(col, { id: x.id }, { phone: x.phone.replace(from, to) }); await f.db.del('coupons', { restaurant_id: null }); });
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
  assert.match(await demo.add(), /16 restaurants and 2 riders/); assert.match(await demo.add(), /already/); eq((await f.call('GET', '/settings')).areas.length, areas + 4);
  assert.match(await demo.add(), /Changes: 0/);
  // a server that starts with a new release puts the new pictures in by itself, but leaves the restaurant's own photo alone
  await f.db.set('restaurants', { phone: '9000000201' }, { image: '/photos/dish-paneer.webp' }); await f.db.set('restaurants', { phone: '9000000203' }, { image: '/uploads/own.webp' });
  eq(await demo.refresh(), 1); const pic = async (n) => (await f.db.one('restaurants', { phone: n })).image; eq(await pic('9000000201'), '/photos/sw-paneer.webp'); eq(await pic('9000000203'), '/uploads/own.webp');
  // demo data of an older release, in another town: it moves, and what is new comes along
  const gone = await f.db.one('restaurants', { phone: '9000000216' }); await f.db.set('restaurants', { phone: /^90000002/ }, { lat: 26.9, lng: 75.7, area: 'Main Market' }); for (const c of ['dishes', 'sections']) await f.db.del(c, { restaurant_id: gone.id }); await f.db.del('restaurants', { id: gone.id }, { force: true });
  await f.db.set('settings', { id: 'demo' }, { $unset: { 'value.version': 1 }, $set: { 'value.areas': ['Main Market', 'Balotra', 'Jasol', 'Pachpadra', 'Housing Board'] } }); await f.db.set('settings', { id: 'platform' }, { $push: { 'value.areas': { name: 'Main Market', lat: 26.9, lng: 75.7 } } });
  assert.ok(await demo.refresh() > 0); eq(await demo.refresh(), 0); const names = (await f.call('GET', '/settings')).areas.map((x) => x.name); assert.ok(!names.includes('Main Market')); for (const x of ['Balotra', 'Pachpadra', 'Jasol', 'Housing Board']) assert.ok(names.includes(x));
  for (const x of (await f.call('GET', '/settings')).areas.filter((q) => ['Balotra', 'Pachpadra', 'Jasol', 'Housing Board'].includes(q.name))) { const h = await f.call('GET', `/home?lat=${x.lat}&lng=${x.lng}`), e = await f.call('GET', `/explore?lat=${x.lat}&lng=${x.lng}`); assert.ok(h.restaurants.length >= 5, x.name); assert.ok(h.cuisines.length >= 6 && e.dishes.length >= 6 && e.budget.dishes.length >= 4, x.name); }
  const home = await f.call('GET', `/home?lat=${AT.lat}&lng=${AT.lng}`); assert.ok(home.restaurants.length >= 10); eq(home.restaurants[0].rating, null, 'no invented ratings');

  const a = await f.call('POST', '/addresses', real.token, { label: 'Work', name: 'Neha', phone: '9811111111', line1: 'Office 4', area: 'Balotra', ...AT }), here = { ...real, addressId: a.id }, id = home.restaurants.find((r) => r.name === 'Rasoi Junction').id;
  const o = await whole(here, id, await f.login('partner', '9000000201'), await f.login('rider', '9000000101'), AT); await f.call('POST', `/orders/${o.id}/review`, real.token, { stars: 5, riderStars: 5 }); await f.call('PUT', `/favorites/${id}`, real.token, {});
  const boss = await f.admin(), due = (await f.call('GET', `/admin/restaurants/${id}/money`, boss)).due; eq((await f.call('POST', `/admin/restaurants/${id}/settle`, boss, { expected: due.amount, until: due.until, reference: 'DEMO' })).code, 200);
  const token = await f.login('partner', '9000000201');

  assert.match(await demo.remove(), /1[67] restaurants, 2 riders and 1 orders/); assert.match(await demo.remove(), /no demo/);
  const now = await count(); for (const t of TABLES.filter((x) => x !== 'notices')) eq(now[t], before[t], t); eq((await f.call('GET', '/settings')).areas.length, areas);
  eq((await f.call('GET', `/orders/${old.id}`, real.token)).total, old.total); eq((await f.call('GET', '/partner/me', token)).code, 401);
  await assert.rejects(f.db.del('orders', {}), /not allowed/, 'the lock on real data is still on'); await assert.rejects(f.db.del('restaurants', {}), /not allowed/);
  assert.match(await demo.add(), /added/, 'and it can come again');
});
