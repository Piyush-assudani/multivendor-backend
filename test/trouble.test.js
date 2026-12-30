// What happens when something goes wrong, and who pays for it.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers.js';

let f, neha, rasoi, ravi, imran, boss, thaliId;
const eq = assert.equal, ok = assert.ok, near = { online: true, lat: 23.03, lng: 72.517 };
before(async () => {
  f = await start('jhatpat_food_test_trouble'); neha = await f.customer('9811111111'); rasoi = await f.login('partner', '9000000201'); ravi = await f.login('rider', '9000000101'); imran = await f.login('rider', '9000000102'); boss = await f.admin();
  thaliId = (await f.call('GET', '/partner/menu', rasoi)).sections[0].dishes[1].id;
});
after(() => f.stop());
const thali = [{ get dishId() { return thaliId; }, qty: 1, choices: [] }], A = (p, body, t = boss, m = 'POST') => f.call(m, p, t, body), get = (p, t = boss) => f.call('GET', p, t);
const order = async (more, who = neha) => { const o = await A('/orders', await f.cart(who, 1, thali, more), who.token); eq(o.code, 200, o.error); return o; };
/** Takes an order to a step with this rider. */
const upTo = async (step, rider = ravi, more) => {
  const o = await order(more); if (step === 'placed') return o; await A(`/partner/orders/${o.id}/accept`, { minutes: 15 }, rasoi); if (step === 'accepted') return o;
  await A('/rider/online', near, rider); eq((await A(`/rider/orders/${o.id}/accept`, undefined, rider)).code, 200); if (step === 'taken') return o;
  await A(`/partner/orders/${o.id}/ready`, undefined, rasoi); if (step === 'ready') return o; eq((await A(`/rider/orders/${o.id}/picked`, undefined, rider)).code, 200); return o;
};
const deliver = async (o, body = { paid: 'cash' }, rider = ravi) => A(`/rider/orders/${o.id}/delivered`, { code: o.deliveryCode, ...body }, rider);
const cancel = (o, fault) => A(`/admin/orders/${o.id}/cancel`, { reason: 'Test reason', fault });

test('a rider cannot keep cash by calling it UPI', async () => {
  const o = await upTo('picked'); eq((await deliver(o, { paid: 'upi', ref: '412345678901' })).code, 400, 'UPI is off');
  await A('/admin/settings', { payments: ['cash', 'upi_on_delivery'], upiId: 'shop@upi' }, boss, 'PUT');
  eq((await deliver(o, { paid: 'upi' })).code, 400, 'no reference'); eq((await deliver(o, { paid: 'upi', ref: '4455' })).code, 400, 'all 12 digits'); eq((await deliver(o, { paid: 'upi', ref: '412345678901' })).cashTaken, o.total); const p = await upTo('picked'); eq((await deliver(p, { paid: 'upi', ref: '412345678901' })).code, 400, 'the same payment twice'); await deliver(p);
  const m = await get('/rider/money', ravi); ok(m.due.amount < 0, 'counts as cash until the office finds it'); eq((await get('/admin/money')).upi[0].ref, '412345678901');
  eq((await A('/admin/riders/1/settle', { expected: m.due.amount, until: m.due.until, reference: 'desk' })).code, 409, 'check the UPI first');
  eq((await A(`/admin/orders/${o.id}/upi`, { ok: true })).code, 200); const g = (await get('/rider/money', ravi)).due; eq(g.amount, g.earned - p.total); eq((await A(`/admin/orders/${o.id}/upi`, { ok: true })).code, 409);
});

test('when an order is cancelled late, whoever is not at fault is paid', async () => {
  const due = async () => [(await get('/partner/money', rasoi)).due.amount, (await get('/rider/money', ravi)).due.amount];
  const [k0, r0] = await due(), o = await upTo('picked', ravi, { tip: 20 }), m = (await get(`/admin/orders/${o.id}`)).money;
  eq((await cancel(o)).code, 400, 'has to say whose fault'); eq((await cancel(o, 'customer')).status, 'cancelled');
  assert.deepEqual(await due(), [k0 + m.restaurantDue, r0 + m.riderPay - 20], 'food and ride are paid, the tip is not');
  await cancel(await upTo('picked'), 'restaurant'); eq((await due())[0], k0 + m.restaurantDue); await cancel(await upTo('accepted'), 'restaurant'); await cancel(await upTo('ready'), 'platform'); eq((await due())[0], k0 + 2 * m.restaurantDue);
  const s = await get('/admin/restaurants/1/money'); ok(s.fixes.length >= 2); eq((await A('/admin/restaurants/1/settle', { expected: s.due.amount, until: s.due.until, reference: 'UTR1' })).code, 200); eq((await due())[0], 0);
  await cancel(await upTo('picked'), 'customer'); const c = await f.cart(neha, 1, thali); eq((await A('/orders', c, neha.token)).code, 409, 'twice not at the door: no more cash'); await f.db.run("UPDATE orders SET fault = 'platform' WHERE fault = 'customer'");
});

test('an order never gets stuck with one rider', async () => {
  const o = await upTo('taken'); eq((await A('/rider/online', { online: false }, ravi)).code, 409); eq((await A(`/rider/orders/${o.id}/release`, { reason: 'Puncture' }, imran)).code, 404);
  eq((await A(`/rider/orders/${o.id}/release`, { reason: 'Puncture' }, ravi)).code, 200); eq((await get('/rider/offers', ravi)).offers.length, 0, 'not offered to the same rider again');
  await A('/rider/online', near, imran); const [offer] = (await get('/rider/offers', imran)).offers; eq(offer.id, o.id); ok(offer.toLat !== near.lat || String(offer.toLat).length <= 5, 'only about where it goes');
  await A(`/rider/orders/${o.id}/accept`, undefined, imran); await A(`/partner/orders/${o.id}/ready`, undefined, rasoi); await A(`/rider/orders/${o.id}/picked`, undefined, imran);
  eq((await A(`/rider/orders/${o.id}/release`, { reason: 'Accident' }, imran)).code, 409, 'the food is on the bike'); await A(`/rider/orders/${o.id}/problem`, { reason: 'Accident' }, imran);
  eq((await get('/admin/dashboard')).attention[0].why, 'Rider: Accident'); eq((await A(`/admin/orders/${o.id}/rider`, { riderId: 1 })).rider.name, 'Ravi Solanki'); eq((await get('/rider/me', imran)).order, null); eq((await deliver(o)).status, 'delivered');
  await f.db.run("UPDATE riders SET seen_at = now() - interval '11 minutes'"); await f.orders.sweep(); eq((await get('/rider/me', ravi)).online, false, 'a silent phone goes offline');
});

test('the delivery code cannot be guessed', async () => {
  const o = await upTo('picked'), tries = await Promise.all(Array.from({ length: 30 }, (_, i) => A(`/rider/orders/${o.id}/delivered`, { code: String(1000 + i).replace(o.deliveryCode, '9999'), paid: 'cash' }, ravi)));
  eq(tries.filter((r) => r.code === 400).length, 8); eq((await deliver(o)).code, 429, 'now even the right code waits for the office'); ok((await get('/admin/dashboard')).attention.some((x) => /wrong delivery codes/.test(x.why)));
  await A(`/admin/orders/${o.id}/unlock`); eq((await deliver(o)).status, 'delivered');
});

test('deleting an account does not wipe the slate', async () => {
  const phone = '9855555555', who = await f.customer(phone), a = await order({}, who); await A(`/partner/orders/${a.id}/accept`, { minutes: 15 }, rasoi); await cancel(a, 'customer');
  const b = await order({ coupon: '' }, who); await A(`/partner/orders/${b.id}/accept`, { minutes: 15 }, rasoi); await cancel(b, 'customer'); eq((await A('/me', undefined, who.token, 'DELETE')).code, 200);
  const back = await f.customer(phone); eq((await A('/orders', await f.cart(back, 1, thali), back.token)).code, 409, 'still no cash');
  const u = (await get('/admin/customers?q=9855555555')).customers[0]; await A(`/admin/customers/${u.id}/block`, { blocked: true }); eq((await A('/me', undefined, back.token, 'DELETE')).code, 403);
});

test('who refuses food at the door does not get the wallet back, and the first rider can be paid', async () => {
  const id = (await get('/admin/customers?q=9811111111')).customers[0].id; eq((await A(`/admin/customers/${id}/credit`, { amount: 50, reason: 'Sorry' })).code, 200); eq((await A(`/admin/customers/${id}/credit`, { amount: 50, reason: 'Sorry' })).code, 409, 'a double click');
  const has = (await get('/wallet', neha.token)).amount, o = await upTo('picked', ravi, { useWallet: true }); await cancel(o, 'customer'); eq((await get('/wallet', neha.token)).amount, has - o.bill.wallet); await f.db.run("UPDATE orders SET fault = 'platform' WHERE fault = 'customer'");
  const p = await upTo('picked'), before = (await get('/rider/money', ravi)).due.amount; await A('/rider/online', near, imran); await A(`/admin/orders/${p.id}/rider`, { riderId: 2, payFirst: 20 }); eq((await get('/rider/money', ravi)).due.amount, before + 20); eq((await get('/rider/me', imran)).order.foodWith.name, 'Ravi Solanki'); ok((await get('/rider/notices', ravi)).notices[0].title.includes('went to Imran')); eq((await A(`/rider/orders/${p.id}/collected`, undefined, imran)).foodWith, null); await deliver(p, { paid: 'cash' }, imran);
});

test('licences are private', async () => {
  const sharp = (await import('sharp')).default, b = new FormData(); b.append('file', new Blob([await sharp({ create: { width: 90, height: 90, channels: 3, background: '#a33' } }).jpeg().toBuffer()]), 'a.jpg');
  const r = await (await fetch(`${f.url}/api/rider/papers`, { method: 'POST', headers: { authorization: `Bearer ${ravi}` }, body: b })).json(), see = async (t) => (await fetch(`${f.url}/api${r.path}`, { headers: t ? { authorization: `Bearer ${t}` } : {} })).status;
  eq(await see(ravi), 200); eq(await see(boss), 200); for (const t of [null, imran, rasoi, neha.token]) eq(await see(t), 404); eq((await fetch(f.url + r.path)).status, 404);
});

test('nobody can lock the delivery code of another rider', async () => {
  const o = await upTo('picked'), draft = await f.login('rider', '9700000099');
  for (let i = 0; i < 12; i++) eq((await A(`/rider/orders/${o.id}/delivered`, { code: '0000', paid: 'cash' }, draft)).code, 404);
  eq((await deliver(o)).status, 'delivered');
});

test('a number is one account, whatever is sent', async () => {
  for (const phone of [['9811111111'], { a: 1 }, 9811111111, ' 9811111111']) eq((await A('/auth/otp', { phone }, null)).code, 400);
  await assert.rejects(f.db.run("INSERT INTO users (phone) VALUES ('{\"98\"}')")); eq((await get('/restaurants?lat=23.03&lng=72.517&sort=constructor', null)).code, 200);
});

test('a complaint becomes wallet money, and the wallet pays for the next order', async () => {
  const o = await upTo('picked'); eq((await A(`/orders/${o.id}/issue`, { kind: 'Wrong food' }, neha.token)).code, 400, 'not delivered yet'); await deliver(o);
  eq((await A(`/orders/${o.id}/issue`, { kind: 'Wrong food', text: 'Got dal' }, neha.token)).issue.status, 'open'); eq((await A(`/orders/${o.id}/issue`, { kind: 'Wrong food' }, neha.token)).code, 400);
  const i = (await get('/admin/issues')).issues[0], before = (await get('/partner/money', rasoi)).due.amount; eq((await A(`/admin/issues/${i.id}`, { refund: i.paid + 1, reply: 'Sorry' })).code, 400);
  const twice = await Promise.all([1, 2].map(() => A(`/admin/issues/${i.id}`, { refund: 100, from: 'restaurant', reply: 'Sorry about that' }))); assert.deepEqual(twice.map((r) => r.code).sort(), [200, 409]);
  eq((await get('/partner/money', rasoi)).due.amount, before - 100); eq((await get('/me', neha.token)).wallet, 100); ok((await get('/notices', neha.token)).notices[0].title.includes('₹100'));
  const c = await f.cart(neha, 1, thali, { useWallet: true }); eq(c.q.bill.wallet, 100); const n = await A('/orders', c, neha.token); eq(n.total, o.total - 100); eq((await get('/wallet', neha.token)).amount, 0);
  await A(`/orders/${n.id}/cancel`, {}, neha.token); eq((await get('/wallet', neha.token)).amount, 100, 'back after cancelling');
});

test('an order for later never rings a closed kitchen', async () => {
  const ist = new Date(Date.now() + 330 * 60_000), tomorrow = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + 1, 10) - 330 * 60_000;
  await f.db.run('UPDATE restaurants SET opens = 600, closes = 1380 WHERE id = 1'); ok((await f.cart(neha, 1, thali, { when: tomorrow })).q.problem, 'at opening time nothing is cooked yet'); eq((await f.cart(neha, 1, thali, { when: tomorrow + 90 * 60_000 })).q.problem, ''); await f.db.run('UPDATE restaurants SET opens = 0, closes = 1440 WHERE id = 1');
  const o = await order({ when: Date.now() + 5 * 3600_000 }); await A('/partner/open', { open: false }, rasoi); await f.db.run("UPDATE orders SET scheduled_for = now() + interval '20 minutes' WHERE id = $1", o.id); await f.db.run('UPDATE restaurants SET missed = 0 WHERE id = 1');
  await Promise.all([f.orders.sweep(), f.orders.sweep()]); eq((await get(`/orders/${o.id}`, neha.token)).status, 'cancelled'); eq((await f.db.get('SELECT missed FROM restaurants WHERE id = 1')).missed, 0, 'not the fault of the kitchen'); await A('/partner/open', { open: true }, rasoi);
});

test('an order for later waits, then rings in time', async () => {
  const at = Date.now() + 5 * 3600_000; ok((await f.cart(neha, 1, thali, { when: Date.now() + 60_000 })).q.problem); ok((await f.cart(neha, 1, thali, { when: Date.now() + 4 * 86400_000 })).q.problem);
  const o = await order({ when: at }); eq(o.status, 'scheduled'); eq((await get('/partner/orders', rasoi)).orders.filter((x) => x.id === o.id).length, 0); await f.orders.sweep(); eq((await get(`/orders/${o.id}`, neha.token)).status, 'scheduled');
  await f.db.run("UPDATE orders SET scheduled_for = now() + interval '30 minutes' WHERE id = $1", o.id); await f.orders.sweep(); eq((await get(`/orders/${o.id}`, neha.token)).status, 'placed'); await A(`/orders/${o.id}/cancel`, {}, neha.token);
});

test('a rider hears why an order is gone, and a dish comes back when the kitchen opens', async () => {
  const o = await upTo('taken'); await cancel(o, 'platform'); const n = (await get('/rider/notices', ravi)).notices[0]; ok(n.title.includes('was cancelled') && n.text.includes('Test reason'));
  await f.db.run('UPDATE restaurants SET opens = 600 WHERE id = 1'); const back = new Date((await A(`/partner/dishes/${thaliId}`, { available: false, hours: -1 }, rasoi, 'PATCH')).backAt + 330 * 60_000); eq(back.getUTCHours(), 10); ok(back > Date.now()); await A(`/partner/dishes/${thaliId}`, { available: true }, rasoi, 'PATCH'); await f.db.run('UPDATE restaurants SET opens = 0 WHERE id = 1');
});

test('days off, more time, dishes that come back, and a kitchen that does not answer', async () => {
  const day = new Date(Date.now() + 330 * 60_000).getUTCDay(); await f.db.run('UPDATE restaurants SET off_days = $1 WHERE id = 1', [day]); eq((await get('/partner/me', rasoi)).nowOpen, false); await f.db.run("UPDATE restaurants SET off_days = '{}' WHERE id = 1");
  const o = await upTo('accepted'), eta = (await get(`/orders/${o.id}`, neha.token)).etaAt; eq((await A(`/partner/orders/${o.id}/more`, { minutes: 10 }, rasoi)).etaAt, eta + 600_000); eq((await A(`/orders/${o.id}/cancel`, {}, neha.token)).code, 409);
  await f.db.run("UPDATE orders SET eta_at = now() - interval '31 minutes' WHERE id = $1", o.id); eq((await A(`/orders/${o.id}/cancel`, {}, neha.token)).status, 'cancelled', 'very late, so free');
  eq((await A(`/partner/dishes/${thaliId}`, { available: false, hours: 2 }, rasoi, 'PATCH')).available, false); await f.db.run("UPDATE dishes SET back_at = now() - interval '1 minute' WHERE id = $1", thaliId); await f.restaurants.bringBack(); eq((await get('/partner/menu', rasoi)).sections[0].dishes[1].available, true);
  for (let i = 0; i < 3; i++) { const x = await order(); await f.db.run("UPDATE orders SET asked_at = now() - interval '9 minutes' WHERE id = $1", x.id); await f.orders.sweep(); } eq((await get('/partner/me', rasoi)).open, false); await A('/partner/open', { open: true }, rasoi);
});

test('slips of the finger, any word order, and coupons that no longer count', async () => {
  const names = async (q) => (await get(`/search?lat=23.03&lng=72.517&q=${encodeURIComponent(q)}`, null)).dishes.map((d) => d.name);
  ok((await names('briyani')).some((n) => /biryani/i.test(n))); assert.deepEqual(await names('biryani chicken'), ['Chicken dum biryani']); assert.deepEqual(await names('xqzwv'), []); ok(/pizza/i.test((await names('pizza'))[0]), 'what is called so comes first'); assert.deepEqual(await names('water'), []); eq((await get('/restaurants?lat=23.03&lng=72.517&q=pizza', null)).restaurants[0].name, 'Slice & Fire Pizza');
  ok(!(await get('/home?lat=23.03&lng=72.517', neha.token)).coupons.some((c) => c.firstOrder)); ok((await get('/home?lat=23.03&lng=72.517', null)).coupons.some((c) => c.firstOrder));
});

test('bills, reports, the map and deleting an account', async () => {
  const o = await upTo('picked'); await deliver(o); const { url } = await A(`/orders/${o.id}/bill`, undefined, neha.token), page = await fetch(f.url + url); eq(page.status, 200); const html = await page.text(); ok(html.includes('GST 5% on food') && html.includes('FSSAI')); eq((await fetch(f.url + url)).status, 410, 'works once');
  const to = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10), r = await get(`/admin/reports?from=2026-01-01&to=${to}`), a = r.all; ok(a.orders > 3); eq(a.kept, a.sales - a.gstFood - a.gstFees - a.toRestaurants - a.toRiders - a.gstCommission); eq(a.left, a.kept - a.fixes - a.gifts); for (const d of ['x', '2026-02-31']) { eq((await get(`/admin/reports?from=${d}&to=${d}`)).code, 400); eq((await get(`/admin/orders?from=${d}`)).code, 200); }
  const csv = await (await fetch(f.url + (await A('/admin/reports/csv', { from: '2026-01-01', to })).url)).text(); eq(csv.split('\n\n')[0].trim().split('\n').length, a.orders + 1); ok(csv.includes('Corrections and refunds')); ok(!csv.includes('9811111111')); ok((await get('/admin/map')).riders.length);
  await A('/admin/notices', { kind: 'customer', title: 'Hello all', text: '' }); eq((await get('/notices', neha.token)).notices[0].title, 'Hello all'); eq((await get('/partner/numbers', rasoi)).missed, 3); ok((await get(`/admin/customers/1`)).orders.length);
  eq((await A('/me', undefined, neha.token, 'DELETE')).code, 200); eq((await get('/me', neha.token)).code, 401); const left = JSON.stringify(await get(`/admin/orders/${o.id}`)); ok(!left.includes('9811111111') && !left.includes('Shanti'));
});
