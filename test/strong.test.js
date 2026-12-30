// The system against careless people, broken phones and attackers.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeBreaker } from '../src/infra/guard.js';
import { start } from './helpers.js';

let f, who, boss; const eq = assert.equal, ok = assert.ok;
before(async () => { f = await start('jhatpat_food_test_strong', { review: { phone: '9855555555', code: '480217' } }); boss = await f.admin(); who = { customer: (await f.customer('9811111111')).token, partner: await f.login('partner', '9000000201'), rider: await f.login('rider', '9000000101'), office: boss }; });
after(() => f.stop());

const routes = fs.readdirSync('src/routes').flatMap((n) => [...fs.readFileSync(`src/routes/${n}`, 'utf8').matchAll(/on\('(\w+)', '(\/api[^']+)', '(\w+)'/g)].map((m) => ({ method: m[1], url: m[2], access: m[3] })));
const NASTY = ['', ' ', '\u0000', "'; DROP TABLE orders; --", '<script>alert(1)</script>', '😀'.repeat(300), 'ह'.repeat(5000), '../../etc/passwd', '%00', -1, 0, 1.5, 1e308, 9007199254740993, null, true, [], {}, [[]], ['x'], { $gt: 1 }, '9'.repeat(400), '2026-02-31', 'constructor', '__proto__'];
const FIELDS = ['phone', 'code', 'kind', 'name', 'title', 'text', 'reason', 'items', 'restaurantId', 'addressId', 'payment', 'expectedTotal', 'key', 'tip', 'coupon', 'when', 'lat', 'lng', 'price', 'options', 'minutes', 'soldOut', 'ids', 'hours', 'offDays', 'cuisines', 'areas', 'amount', 'refund', 'from', 'to', 'until', 'expected', 'reference', 'stars', 'photo', 'image', 'paper', 'email', 'password', 'role', 'rights', 'status', 'fault', 'riderId', 'percent', 'value', 'type', 'sectionId', 'diet', 'upi', 'opens', 'closes', 'message', 'stack', 'app', 'paid', 'ref', 'endsAt', 'company', 'minVersion', 'storeLinks', 'payments', 'label', 'line1', 'area'];

test('every private route refuses strangers and the wrong kind of login', async () => {
  for (const r of routes.filter((x) => x.access !== 'open')) {
    const url = r.url.replace(/^\/api/, '').replace(/:\w+/g, '1'), other = who[r.access === 'customer' ? 'partner' : 'customer'];
    for (const t of [null, 'forged-token', other]) eq((await f.call(r.method, url, t, r.method === 'GET' ? undefined : {})).code, 401, `${r.method} ${url}`);
  }
});

test('broken requests get a short answer, not a stack', async () => {
  const send = (init, p = '/api/auth/otp') => fetch(f.url + p, { method: 'POST', ...init }).then(async (r) => [r.status, await r.text()]);
  eq((await send({ headers: { 'content-type': 'application/json' }, body: '{"phone":' }))[0], 400); eq((await send({ headers: { 'content-type': 'application/json' }, body: `"${'x'.repeat(300_000)}"` }))[0], 413); eq((await send({ headers: { 'content-type': 'text/xml' }, body: '<x/>' }))[0], 415);
  const r = await fetch(`${f.url}/api/settings`, { headers: { origin: 'https://evil.example' } }); eq(r.headers.get('access-control-allow-origin'), null, 'other websites cannot read it'); ok(!JSON.stringify(await r.json()).match(/commission|riderBase|secret|cashLimit/i)); ok(r.headers.get('content-security-policy').includes("default-src 'self'"));
  eq((await fetch(`${f.url}/api/v1/settings`)).status, 200); for (const p of ['/.env', '/api/../.env', '/uploads/..%2f..%2f.env', '/photos/../src/app.js']) ok((await fetch(f.url + p)).status >= 400, p);
});

test('money and history cannot be deleted or rewritten, not even by a command', async () => {
  await f.db.add('wallet', { user_id: 1, amount: 5, kind: 'gift', reason: 'x' });
  for (const [what, ...x] of [['del', 'wallet', {}], ['del', 'orders', {}], ['del', 'users', {}], ['set', 'wallet', {}, { amount: 9 }], ['set', 'audit_log', {}, { actor: 'x' }], ['take', 'payouts', {}, { amount: 1 }], ['del', 'restaurants', {}], ['del', 'audit_log', {}]]) await assert.rejects(f.db[what](...x), /not allowed/, x[0]);
});

test('roles are made in the panel and count at once', async () => {
  const r = await f.call('POST', '/admin/roles', boss, { title: 'Accounts clerk', rights: ['money'] }); eq(r.name, 'accounts-clerk');
  const s = await f.call('POST', '/admin/staff', boss, { name: 'Clerk', email: 'c@test.local', role: r.name }); let t = await f.admin('c@test.local', s.password); await f.call('POST', '/admin/password', t, { current: s.password, next: 'clerk-password-1' });
  eq((await f.call('GET', '/admin/money', t)).code, 200); for (const p of ['orders', 'staff', 'settings', 'system', 'customers']) eq((await f.call('GET', `/admin/${p}`, t)).code, 403, p);
  await f.call('PUT', `/admin/roles/${r.name}`, boss, { title: 'Accounts clerk', rights: ['orders'] }); eq((await f.call('GET', '/admin/money', t)).code, 403); eq((await f.call('GET', '/admin/orders', t)).code, 200);
  eq((await f.call('DELETE', `/admin/roles/${r.name}`, boss)).code, 409); eq((await f.call('PUT', '/admin/roles/owner', boss, { title: 'x', rights: ['orders'] })).code, 400); eq((await f.call('POST', '/admin/roles', t, { title: 'Super', rights: ['staff'] })).code, 403);
});

test('crashes are kept once, without numbers of people', async () => {
  for (let i = 0; i < 3; i++) await f.call('POST', '/client-error', null, { app: 'customer', message: 'Null check on 9811111111', stack: 'a.dart:1', version: '4.0.0' });
  const e = (await f.call('GET', '/admin/system', boss)).errors; eq(e.length, 1); ok(!e[0].message.includes('98111')); await f.call('POST', '/admin/system/done', boss, { hash: e[0].hash }); eq((await f.call('GET', '/admin/system', boss)).errors[0].done, true);
});

test('an old app is asked to update, a new one is not', async () => {
  const ask = (v) => fetch(`${f.url}/api/v1/settings`, { headers: { 'x-app': `customer/${v}` } }).then((r) => r.status);
  await f.call('PUT', '/admin/settings', boss, { minVersion: { customer: '4.1.0', partner: '1.0.0' } }); eq(await ask('4.0.9'), 426); eq(await ask('4.1.0'), 200); eq(await ask('10.0.0'), 200); await f.call('PUT', '/admin/settings', boss, { minVersion: { customer: '1.0.0', partner: '1.0.0' } });
});

test('declining what is not there is no accident', async () => { const d = await f.login('rider', '9000000101'); eq((await f.call('POST', '/rider/orders/999999/decline', d)).code, 200); });

test('two people who lock each other out both get through, and money is never spent twice', async () => {
  const a = await f.db.add('users', { phone: '9700000001' }), b = await f.db.add('users', { phone: '9700000002' }), slow = () => new Promise((r) => { setTimeout(r, 60); }), both = (x, y) => f.db.tx(async (t) => { await t.lock('users', { id: x }); await slow(); await t.lock('users', { id: y }); return 7; });
  assert.deepEqual(await Promise.all([both(a.id, b.id), both(b.id, a.id)]), [7, 7]);
  await f.db.add('wallet', { user_id: a.id, amount: 100, kind: 'gift', reason: 'x' });
  const spend = () => f.db.tx(async (t) => { await t.lock('users', { id: a.id }); if (await t.sum('wallet', { user_id: a.id }, 'amount') < 100) return 0; await t.add('wallet', { user_id: a.id, amount: -100, kind: 'use', reason: 'x' }); return 1; });
  eq((await Promise.all(Array.from({ length: 12 }, spend))).reduce((n, x) => n + x, 0), 1); eq(await f.db.sum('wallet', { user_id: a.id }, 'amount'), 0);
});

test('what makes no sense is refused by the database itself', async () => {
  for (const [col, d] of [['wallet', { user_id: 1, amount: 1.5, kind: 'gift', reason: 'x' }], ['wallet', { user_id: 1, amount: 0, kind: 'gift', reason: 'x' }], ['adjustments', { amount: 5, reason: 'x', actor: 'x' }], ['users', { phone: '12' }], ['orders', { user_id: 1 }], ['reviews', { id: 1, restaurant_id: 1, user_id: 1, stars: 9 }]]) await assert.rejects(f.db.add(col, d), /validation/, col);
});

test('a new release never reads what the old one saved', async () => {
  await f.redis.client.set(f.redis.k('cache:settings'), '{"areas":[]}'); await f.redis.client.set(f.redis.k('cache:3.0.0:settings'), '{"areas":[]}'); await f.redis.forget('settings'); eq((await f.call('GET', '/settings')).code, 200);
});

test('a network that keeps guessing is shut out', async () => {
  for (let i = 0; i < 60; i++) await f.redis.client.del(f.redis.k('limit:otp-try:customer:9866666666')) && 0 || await f.call('POST', '/auth/otp', null, { phone: '9866666666' }).then(() => f.call('POST', '/auth/verify', null, { phone: '9866666666', code: '000000' })), await f.redis.client.del(f.redis.k('limit:otp:9866666666'), f.redis.k('limit:otp-day:9866666666'));
  const r = await f.call('POST', '/admin/login', null, { email: 'owner@test.local', password: 'test-owner-password' }); eq(r.code, 429); await f.redis.client.del(f.redis.k('blocked:127.0.0.1'));
});

test('the store reviewer has one fixed code, nobody else', async () => {
  const a = await f.call('POST', '/auth/otp', null, { phone: '9855555555' }); eq(a.devCode, undefined); ok((await f.call('POST', '/auth/verify', null, { phone: '9855555555', code: '480217' })).token);
  await f.call('POST', '/auth/otp', null, { phone: '9844444444' }); eq((await f.call('POST', '/auth/verify', null, { phone: '9844444444', code: '480217' })).code, 400);
});

test('a service that is down is left alone for a while', async () => {
  let calls = 0; const go = makeBreaker({ failures: 3, restMs: 50 }), bad = () => go(async () => { calls++; throw new Error('down'); }).catch((e) => e.resting);
  for (let i = 0; i < 10; i++) await bad(); eq(calls, 3); await new Promise((r) => { setTimeout(r, 60); }); eq(await go(async () => 'back'), 'back');
});

test('a thousand taps at once make exactly the orders they should', async () => {
  const c = await f.customer('9877777777'), b = await f.cart(c, 1, [{ dishId: (await f.call('GET', '/partner/menu', who.partner)).sections[0].dishes[1].id, qty: 1, choices: [] }]);
  const r = (await Promise.all(Array.from({ length: 100 }, async () => { const l = []; for (let i = 0; i < 10; i++) l.push(await f.call('POST', '/orders', c.token, b)); return l; }))).flat(), good = r.filter((x) => x.code === 200); eq(new Set(good.map((x) => x.id)).size, 1); ok(r.every((x) => [200, 429, 503].includes(x.code)), [...new Set(r.map((x) => x.code))].join());
  eq(await f.db.count('orders', { user_id: (await f.db.one('users', { phone: '9877777777' })).id }), 1);
});

test('restaurants and riders can leave, but not with open work or money', async () => {
  const d = await f.login('rider', '9000000102'); eq((await f.call('DELETE', '/rider/me', d)).code, 200); eq((await f.call('GET', '/rider/me', d)).code, 401); eq((await f.call('DELETE', '/partner/me', who.partner)).code, 409, 'an order is waiting');
  const p = await f.login('partner', '9000000211'); eq((await f.call('DELETE', '/partner/me', p)).code, 200); eq((await f.call('GET', '/restaurants?lat=23.03&lng=72.517&q=green')).total, 0); eq((await f.call('GET', '/partner/me', await f.login('partner', '9000000211'))).status, 'draft', 'a fresh start with the same number');
});

test('the legal pages say who is behind the app', async () => {
  await f.call('PUT', '/admin/settings', boss, { company: { name: 'Test <b>Foods</b>', address: 'Road 1', gstin: '', fssai: '', officer: 'Officer', email: 'help@test.local' } });
  for (const p of ['privacy', 'terms', 'refunds', 'delete-account']) { const r = await fetch(`${f.url}/${p}`), h = await r.text(); eq(r.status, 200); ok(h.includes('Test &lt;b&gt;Foods') && !h.includes('<b>Foods'), p); }
});

// last, because it leaves a mess behind
test('no input whatsoever breaks a route', async () => {
  ok(routes.length > 110, `${routes.length} routes`); let n = 0; const broken = [];
  const skip = /logout|\/me$|password|staff|status$/; // these would end the logins this test needs
  await Promise.all(routes.map(async (r, i) => { for (let k = 0; k < 14; k++) {
    if (skip.test(r.url) && r.method !== 'GET') continue;
    const v = (j) => NASTY[(i * 7 + k * 5 + j * 3) % NASTY.length], url = r.url.replace(':id', ['1', '0', '999999999999999', 'abc', '-1'][k % 5]).replace(/:\w+/, encodeURIComponent(String(v(1)).slice(0, 80)) || 'x').replace(/:\w+/g, '1');
    const q = r.method === 'GET' ? `?${FIELDS.concat('q', 'page', 'size', 'sort', 'before', 'cuisine').map((x, j) => `${x}=${encodeURIComponent(String(v(j)).slice(0, 60))}`).slice(k, k + 30).join('&')}&lat=23.03&lng=72.5` : '';
    const res = await fetch(f.url + url + q, { method: r.method, headers: { authorization: `Bearer ${who[r.access] ?? (r.access === 'open' ? '' : boss)}`, ...(r.method === 'GET' ? {} : { 'content-type': 'application/json' }) }, ...(r.method === 'GET' ? {} : { body: JSON.stringify(Object.fromEntries(FIELDS.map((x, j) => [x, v(j)]))) }) });
    n++; const body = await res.text(); if (res.status >= 500 || !url.endsWith('/system') && /at .*\.js:\d+|SELECT |syntax error/.test(body)) broken.push(`${r.method} ${url} ${res.status} ${body.slice(0, 120)}`);
  } }));
  assert.deepEqual(broken, []); ok(n > 1200); eq((await f.call('GET', '/health')).ok, true);
});

