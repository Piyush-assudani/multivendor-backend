import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { start } from './helpers.js';

let f, neha, rasoi, ravi, imran, boss, dishes;
const eq = assert.equal;
before(async () => {
  f = await start('jhatpat_food_test_orders');
  neha = await f.customer('9811111111'); rasoi = await f.login('partner', '9000000201'); ravi = await f.login('rider', '9000000101'); imran = await f.login('rider', '9000000102'); boss = await f.admin();
  dishes = (await f.call('GET', '/partner/menu', rasoi)).sections.flatMap((s) => s.dishes);
});
after(() => f.stop());
const dish = (name) => dishes.find((d) => d.name === name).id;
const thali = (qty = 1) => [{ dishId: dish('Rasoi special thali'), qty, choices: [] }];
const order = async (who = neha, more, items = thali()) => f.call('POST', '/orders', who.token, await f.cart(who, 1, items, more));
const online = (t, on = true) => f.call('POST', '/rider/online', t, { online: on, ...f.HOME });

test('an order goes from the customer to the kitchen, the rider and the door, and the money adds up', async () => {
  const socket = io(f.url, { auth: { token: rasoi }, transports: ['websocket'] }); await new Promise((r) => socket.on('connect', r));
  const rang = new Promise((r) => socket.on('order:new', r));
  const o = await order(neha, { tip: 20 }); eq(o.code, 200); eq(o.status, 'placed'); eq((await rang).id, o.id); socket.close();
  await online(ravi);
  eq((await f.call('GET', '/rider/offers', ravi)).offers.length, 0, 'no rider before the kitchen says yes');
  eq((await f.call('POST', `/partner/orders/${o.id}/accept`, rasoi, { minutes: 15 })).status, 'accepted');
  eq((await f.call('POST', `/partner/orders/${o.id}/accept`, rasoi, { minutes: 15 })).code, 409);
  const [offer] = (await f.call('GET', '/rider/offers', ravi)).offers; eq(offer.id, o.id);
  eq((await f.call('POST', `/rider/orders/${o.id}/accept`, ravi)).code, 200);
  eq((await f.call('POST', `/rider/orders/${o.id}/picked`, ravi)).code, 409, 'not ready yet');
  eq((await f.call('POST', `/partner/orders/${o.id}/ready`, rasoi)).status, 'ready');
  eq((await f.call('POST', `/rider/orders/${o.id}/picked`, ravi)).status, 'picked');
  const seen = await f.call('GET', `/orders/${o.id}`, neha.token); eq(seen.rider.name, 'Ravi Solanki');
  eq((await f.call('POST', `/rider/orders/${o.id}/delivered`, ravi, { code: seen.deliveryCode === '1234' ? '4321' : '1234', paid: 'cash' })).code, 400, 'wrong code');
  eq((await f.call('POST', `/rider/orders/${o.id}/delivered`, ravi, { code: seen.deliveryCode, paid: 'cash' })).status, 'delivered');

  const b = o.bill, km = o.metres / 1000; eq(b.itemTotal, 280); eq(b.packing, 15); eq(b.platform, 6); eq(b.delivery, 25);
  eq(b.gst, Math.round(295 * .05) + Math.round(31 * .18)); eq(b.total, 280 + 15 + 25 + 6 + b.gst + 20);
  const full = await f.call('GET', `/admin/orders/${o.id}`, boss), m = full.money;
  eq(m.commission, Math.round(280 * .18)); eq(m.commissionGst, Math.round(m.commission * .18)); eq(m.restaurantDue, 295 - m.commission - m.commissionGst); eq(m.riderPay, 25 + Math.ceil(km * 7) + 20); eq(m.cashTaken, b.total);

  const owed = await f.call('GET', '/admin/restaurants/1/money', boss); eq(owed.due.amount, m.restaurantDue);
  eq((await f.call('POST', '/admin/restaurants/1/settle', boss, { expected: 1, until: owed.due.until, reference: 'UTR123' })).code, 409, 'the amount must be the one that was seen');
  const paid = await Promise.all([1, 2].map(() => f.call('POST', '/admin/restaurants/1/settle', boss, { expected: m.restaurantDue, until: owed.due.until, reference: 'UTR123' }))); assert.deepEqual(paid.map((p) => p.code).sort(), [200, 409], 'never paid twice');
  eq((await f.call('GET', '/partner/money', rasoi)).due.amount, 0);
  const mine = await f.call('GET', '/rider/money', ravi); eq(mine.due.amount, m.riderPay - b.total, 'the cash belongs to the platform');
  eq((await f.call('POST', '/admin/riders/1/settle', boss, { expected: mine.due.amount, until: mine.due.until, reference: 'cash at desk' })).code, 200);
  eq((await f.call('GET', '/rider/me', ravi)).cash, 0);

  eq((await f.call('POST', `/orders/${o.id}/review`, neha.token, { stars: 5, riderStars: 4, text: 'Garam aur tasty' })).stars, 5);
  eq((await f.call('POST', `/orders/${o.id}/review`, neha.token, { stars: 1 })).code, 400, 'one review per order');
});

test('each side sees only what it needs', async () => {
  const o = await order(); await f.call('POST', `/partner/orders/${o.id}/accept`, rasoi, { minutes: 15 });
  const kitchen = await f.call('GET', '/partner/orders', rasoi), k = JSON.stringify(kitchen); assert.ok(!k.includes('9811111111') && !k.includes('302, Shanti') && !k.includes(`"${o.deliveryCode}"`));
  await online(ravi); const r = await f.call('POST', `/rider/orders/${o.id}/accept`, ravi); eq(r.address.line1, '302, Shanti Residency'); assert.ok(o.deliveryCode && !JSON.stringify(r).includes(`"${o.deliveryCode}"`), 'the rider has to ask for the code');
  const other = await f.customer('9822222222');
  eq((await f.call('GET', `/orders/${o.id}`, other.token)).code, 404); eq((await f.call('POST', `/orders/${o.id}/cancel`, other.token, {})).code, 404);
  const wok = await f.login('partner', '9000000206'); eq((await f.call('POST', `/partner/orders/${o.id}/ready`, wok)).code, 404);
  eq((await f.call('POST', `/rider/orders/${o.id}/picked`, imran)).code, 404);
  for (const [p, t] of [['/partner/orders', neha.token], ['/rider/offers', rasoi], ['/orders', ravi], ['/admin/orders', neha.token], ['/admin/orders', null]]) eq((await f.call('GET', p, t)).code, 401, p);
  eq((await f.call('POST', `/orders/${o.id}/cancel`, neha.token, {})).code, 409, 'the kitchen has started');
  eq((await f.call('POST', `/admin/orders/${o.id}/cancel`, boss, { reason: 'Test order', fault: 'restaurant' })).status, 'cancelled');
});

test('two riders can never have the same order, and one rider never has two', async () => {
  const [a, b] = [await order(), await order()];
  for (const o of [a, b]) await f.call('POST', `/partner/orders/${o.id}/accept`, rasoi, { minutes: 15 });
  await online(ravi); await online(imran);
  const race = await Promise.all([ravi, imran].map((t) => f.call('POST', `/rider/orders/${a.id}/accept`, t))); assert.deepEqual(race.map((r) => r.code).sort(), [200, 409]);
  const winner = race[0].code === 200 ? ravi : imran, loser = winner === ravi ? imran : ravi;
  eq((await f.call('POST', `/rider/orders/${b.id}/accept`, winner)).code, 409);
  eq((await f.call('POST', `/rider/orders/${b.id}/decline`, loser)).code, 200); eq((await f.call('GET', '/rider/offers', loser)).offers.length, 0);
  const free = (await f.call('GET', `/admin/orders/${b.id}/riders`, boss)).riders; eq(free.length, 1);
  eq((await f.call('POST', `/admin/orders/${b.id}/rider`, boss, { riderId: free[0].id })).rider.id, free[0].id);
  for (const o of [a, b]) await f.call('POST', `/admin/orders/${o.id}/cancel`, boss, { reason: 'Test order', fault: 'restaurant' });
});

test('prices, choices and coupons are worked out on the server', async () => {
  const paneer = dish('Paneer butter masala'), pick = (...c) => [{ dishId: paneer, qty: 2, choices: c.map(([group, item]) => ({ group, item, price: -500 })) }];
  eq((await f.cart(neha, 1, pick(['Size', 'Full'], ['Add on', 'Extra cheese']))).q.bill.itemTotal, (240 + 120 + 40) * 2);
  for (const bad of [[], [['Size', 'Half'], ['Size', 'Full']], [['Size', 'Huge']], [['Size', 'Half'], ['Nope', 'x']]]) eq((await f.cart(neha, 1, pick(...bad))).q.changes.length, 1);
  const c = await f.cart(neha, 1, thali()); eq((await f.call('POST', '/orders', neha.token, { ...c, expectedTotal: 1 })).code, 409);
  const again = await Promise.all([1, 2].map(() => f.call('POST', '/orders', neha.token, c))); eq(again[0].id, again[1].id, 'a double tap makes one order');
  await f.call('POST', `/orders/${again[0].id}/cancel`, neha.token, {});

  const first = await f.customer('9833333333');
  const w = await f.cart(first, 1, thali(), { coupon: 'welcome50' }); eq(w.q.bill.discount, 100);
  const own = await f.cart(first, 1, thali(), { coupon: 'RASOI20' }); eq(own.q.bill.discount, 56); assert.ok(own.q.bill.gst < c.q.bill.gst, 'the restaurant sells for less, so there is less GST');
  eq((await f.cart(first, 2, [], {})).q.code, 400);
  const o = await f.call('POST', '/orders', first.token, w); eq(o.code, 200);
  assert.match((await f.cart(first, 1, thali(), { coupon: 'WELCOME50' })).q.couponError, /first order/);
  await f.call('POST', `/orders/${o.id}/cancel`, first.token, {}); eq((await f.cart(first, 1, thali(), { coupon: 'WELCOME50' })).q.couponError, '', 'cancelled, so it can be used again');
  assert.match((await f.cart(first, 1, thali(), { coupon: 'HANDI75' })).q.couponError, /not valid/, 'a coupon of another restaurant');
});

test('closed, sold out, too far and unanswered', async () => {
  const c = await f.cart(neha, 1, thali());
  await f.call('POST', '/partner/open', rasoi, { open: true, pauseMinutes: 30 });
  const shut = await f.call('POST', '/orders', neha.token, c); eq(shut.code, 409); assert.match(shut.error, /closed/);
  eq((await f.call('GET', '/restaurants?lat=23.03&lng=72.517', null)).restaurants.at(-1).name, 'Rasoi Junction', 'closed ones come last');
  await f.call('POST', '/partner/open', rasoi, { open: true });
  await f.db.run("UPDATE restaurants SET opens = ((extract(hour FROM now() AT TIME ZONE 'Asia/Kolkata')::int + 2) % 24) * 60, closes = ((extract(hour FROM now() AT TIME ZONE 'Asia/Kolkata')::int + 4) % 24) * 60 WHERE id = 1");
  eq((await f.call('GET', '/partner/me', rasoi)).nowOpen, false, 'outside its hours');
  await f.db.run('UPDATE restaurants SET opens = 0, closes = 1440 WHERE id = 1');
  await f.call('PATCH', `/partner/dishes/${dish('Rasoi special thali')}`, rasoi, { available: false });
  assert.match((await f.call('POST', '/orders', neha.token, c)).quote.changes[0].message, /sold out/);
  await f.call('PATCH', `/partner/dishes/${dish('Rasoi special thali')}`, rasoi, { available: true });
  const far = await f.call('POST', '/addresses', neha.token, { label: 'Far', name: 'Neha', phone: '9811111111', line1: '1', area: 'Gandhinagar', lat: 23.22, lng: 72.65 });
  assert.match((await f.cart({ ...neha, addressId: far.id }, 1, thali())).q.problem, /too far/); eq((await f.call('GET', '/home?lat=23.22&lng=72.65')).total, 0);
  const o = await order(); await f.orders.sweep(); eq((await f.call('GET', `/orders/${o.id}`, neha.token)).status, 'placed');
  await f.db.run("UPDATE orders SET asked_at = now() - interval '7 minutes' WHERE id = $1", o.id); await f.orders.sweep();
  const dead = await f.call('GET', `/orders/${o.id}`, neha.token); eq(dead.status, 'cancelled'); eq(dead.cancelledBy, 'nobody answered');
  const no = await order(); eq((await f.call('POST', `/partner/orders/${no.id}/reject`, rasoi, { reason: 'Sold out today', soldOut: [dish('Dal tadka')] })).status, 'cancelled');
  eq((await f.call('GET', '/partner/menu', rasoi)).sections.flatMap((s) => s.dishes).find((d) => d.name === 'Dal tadka').available, false);
});

test('a rider who holds too much cash gets no more cash orders', async () => {
  const o = await order(); await f.call('POST', `/partner/orders/${o.id}/accept`, rasoi, { minutes: 15 }); await online(imran);
  eq((await f.call('GET', '/rider/offers', imran)).offers.length, 1);
  await f.call('PUT', '/admin/settings', boss, { riderCashLimit: 0 }); eq((await f.call('GET', '/rider/offers', imran)).offers.length, 0); eq((await f.call('POST', `/rider/orders/${o.id}/accept`, imran)).code, 409);
});
