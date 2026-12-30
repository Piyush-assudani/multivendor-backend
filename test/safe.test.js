import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { start } from './helpers.js';

let f; const eq = assert.equal, ok = assert.ok, AT = 'lat=23.03&lng=72.517';
before(async () => { f = await start('jhatpat_food_test_safe'); });
after(() => f.stop());
const raw = (method, path, headers = {}, body) => fetch(`${f.url}/api${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body) });

test('a browser never gets to see the login', async () => {
  const web = { 'x-web': '1' }, { devCode } = await f.call('POST', '/auth/otp', null, { kind: 'customer', phone: '9811111131' });
  const res = await raw('POST', '/auth/verify', web, { kind: 'customer', phone: '9811111131', code: devCode }), said = await res.json(), set = res.headers.get('set-cookie'); eq(said.token, 'cookie');
  assert.match(set, /^jp_customer=[\w-]{40,}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict/); const cookie = set.split(';')[0], as = { authorization: 'Bearer cookie', cookie };
  eq((await raw('GET', '/me', as)).status, 200); eq((await raw('GET', '/me', { cookie })).status, 401, 'the cookie alone opens nothing, so no other website can use it'); eq((await raw('GET', '/me', { authorization: 'Bearer cookie' })).status, 401);
  eq((await raw('GET', '/partner/me', as)).status, 401); eq((await raw('GET', '/admin/me', { ...as, 'x-as': 'staff' })).status, 401); eq((await raw('GET', '/me', { ...as, cookie: cookie.replace('customer', 'staff') })).status, 401);
  const line = (auth, more = {}) => new Promise((done) => { const c = io(f.url, { transports: ['websocket'], reconnection: false, forceNew: true, auth, ...more }); c.on('connect', () => { c.close(); done('in'); }); c.on('connect_error', () => { c.close(); done('out'); }); });
  eq(await line({ token: 'cookie', as: 'customer' }, { extraHeaders: { cookie } }), 'in'); eq(await line({ token: 'cookie', as: 'customer' }), 'out'); eq(await line({ token: 'cookie', as: 'staff' }, { extraHeaders: { cookie } }), 'out'); eq(await line({ token: 'cookie', as: 'customer' }, { extraHeaders: { cookie, origin: 'https://evil.example' } }), 'out', 'not from another website');
  const out = await raw('POST', '/auth/logout', { ...as, ...web }); assert.match(out.headers.get('set-cookie'), /Max-Age=0/); eq((await raw('GET', '/me', as)).status, 401);
  const boss = await raw('POST', '/admin/login', web, { email: 'owner@test.local', password: 'test-owner-password' }), b = await boss.json(); eq(b.token, 'cookie'); eq((await raw('GET', '/admin/dashboard', { authorization: 'Bearer cookie', cookie: boss.headers.get('set-cookie').split(';')[0] })).status, 200);
  eq((await raw('OPTIONS', '/me', { origin: 'https://evil.example', 'access-control-request-method': 'GET' })).headers.get('access-control-allow-origin'), null);
});

test('a changed app gets nothing: the server reckons everything itself', async () => {
  const me = await f.customer('9811111132'), other = await f.customer('9811111133'), menu = (await f.call('GET', `/restaurants/1?${AT}`)).sections.flatMap((s) => s.dishes), d = menu.find((x) => !x.options.some((o) => o.min)), line = { dishId: d.id, qty: 1, choices: [] }, good = await f.cart(me, 1, [line]);
  const send = (b) => f.call('POST', '/orders', me.token, { ...good, key: `k-${Math.random()}-x`, ...b });
  eq((await send({ expectedTotal: 1 })).code, 409, 'a price of its own'); eq((await send({ items: [{ ...line, price: 1 }], total: 1, bill: { total: 1 } })).total, good.expectedTotal, 'a price in the order is not even read');
  for (const qty of [-1, 0, 1.5, 1e9, '2', null]) eq((await send({ items: [{ ...line, qty }] })).code, 400, `qty ${qty}`); ok((await send({ tip: -500 })).code >= 400); eq((await send({ addressId: other.addressId })).code >= 400, true, 'somebody else\'s address'); ok((await send({ status: 'delivered', userId: 1, discount: 999 })).status === 'placed');
  const o = await f.call('POST', '/orders', other.token, await f.cart(other, 1, [line])); for (const [m, p, b] of [['GET', `/orders/${o.id}`], ['POST', `/orders/${o.id}/cancel`, { reason: 'x' }], ['POST', `/orders/${o.id}/review`, { stars: 1 }], ['POST', `/orders/${o.id}/issue`, { kind: 'Wrong food', text: 'x', photo: '' }], ['POST', `/orders/${o.id}/bill`, {}], ['GET', `/chat/order-${o.id}`], ['DELETE', `/addresses/${other.addressId}`]]) ok((await f.call(m, p, me.token, b)).code >= 400, `${m} ${p}`);
  eq((await f.call('POST', `/orders/${o.id}/review`, other.token, { stars: 5 })).code >= 400, true, 'no review before the food came'); eq((await f.call('PUT', '/me', me.token, { name: 'A', wallet: 99999, id: 1 })).code, 200); eq((await f.call('GET', '/me', me.token)).wallet, 0);
});

test('logins, reviews, coupons and the own data', async () => {
  const a = await f.login('customer', '9811111132'), b = await f.login('customer', '9811111132'), l = (await f.call('GET', '/me/logins', a)).logins; ok(l.length >= 2); eq(l.filter((x) => x.here).length, 1); ok(!JSON.stringify(l).match(/[\w-]{40}/), 'no token, no hash');
  eq((await f.call('POST', '/me/logins/end', a, {})).logins.length, 1); eq((await f.call('GET', '/me', b)).code, 401); eq((await f.call('GET', '/me', a)).code, 200);
  const data = await f.call('GET', '/me/data', a); eq(data.account.phone, '9811111132'); ok(data.addresses.length === 1 && data.orders.length >= 1 && data.orders[0].items.length); ok(!JSON.stringify(data).includes('9811111133'), 'nothing of somebody else'); assert.deepEqual((await f.call('GET', '/me/reviews', a)).reviews, []); for (const p of ['/me/data', '/me/logins', '/me/reviews']) eq((await f.call('GET', p)).code, 401);
  const o = await f.call('GET', `/offers?${AT}`); ok(o.ours.length && o.theirs.length && o.theirs.every((c) => c.restaurant && c.code));
});

test('veg means what the person chose', async () => {
  const pure = await f.call('GET', `/home?${AT}&veg=1`), some = await f.call('GET', `/home?${AT}&veg=2`), all = await f.call('GET', `/home?${AT}`); ok(pure.restaurants.every((r) => r.pureVeg)); ok(some.total > pure.total && some.total <= all.total); ok(pure.cuisines.length < all.cuisines.length);
  for (const v of [1, 2]) { const e = await f.call('GET', `/explore?${AT}&veg=${v}`); for (const d of [...e.dishes, ...e.moment.dishes, ...e.budget.dishes, ...(await f.call('GET', `/search?${AT}&veg=${v}&q=biryani`)).dishes]) eq(d.diet, 'veg'); }
  const names = new Set(pure.restaurants.map((r) => r.name)); for (const d of (await f.call('GET', `/explore?${AT}&veg=1`)).dishes) ok(names.has(d.restaurant), 'a pure veg person sees no dish of another kitchen');
});
