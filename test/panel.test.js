import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { makeDemo } from '../src/modules/demo.js';
import { start } from './helpers.js';

const eq = assert.equal, ok = assert.ok, KEY = 'ac_test_key_that_is_secret'; let f, panel, url, seen = [], sent = {}, bend = null, said = [];
const was = console.error;
before(async () => {
  console.error = (...a) => said.push(a.join(' '));
  // a small copy of the panel, with the answers of its description
  panel = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }).on('end', () => {
    const body = JSON.parse(b), out = (code, j) => r.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(j)), no = (code, c, more) => out(code, { error: { code: c, message: c, ...more } }); seen.push({ url: q.url, auth: q.headers.authorization, body });
    if (bend) return bend(out, no); if (q.headers.authorization !== `Bearer ${KEY}`) return no(401, 'invalid_key');
    if (q.url.endsWith('/send')) { const id = `otp-${Object.keys(sent).length}-abcdef`; sent[id] = { to: body.to, code: String(100000 + Object.keys(sent).length * 7919 % 900000), used: false, tries: 0 }; return out(201, { otp_id: id, to: body.to, expires_in_seconds: 300, status: 'sent' }); }
    const o = sent[body.otp_id]; if (!o) return no(404, 'otp_not_found'); if (o.used) return no(409, 'otp_already_used'); if (o.code !== body.code) return ++o.tries >= 5 ? no(429, 'too_many_attempts') : no(400, 'invalid_otp', { attempts_remaining: 5 - o.tries }); o.used = true; return out(200, { verified: true, otp_id: body.otp_id, phone: o.to, purpose: 'login' });
  }); });
  await new Promise((r) => { panel.listen(0, '127.0.0.1', r); }); url = `http://127.0.0.1:${panel.address().port}`;
  f = await start('jhatpat_food_test_panel', { otpMode: 'whatsapp', production: true, otpPanel: { url, key: KEY, minutes: 5 } });
});
after(async () => { console.error = was; await f.stop(); panel.close(); });
const ask = (phone, kind = 'customer') => f.call('POST', '/auth/otp', null, { kind, phone }), tell = (phone, code, kind = 'customer') => f.call('POST', '/auth/verify', null, { kind, phone, code }), codeOf = (phone) => Object.values(sent).filter((o) => o.to === `91${phone}`).at(-1).code, wrong = (c) => (c === '111111' ? '222222' : '111111');

test('the panel sends and checks the code; the app never sees code, number or key', async () => {
  const r = await ask('9811113301'); eq(r.code, 200, r.error); eq(r.by, 'whatsapp'); const code = codeOf('9811113301'); ok(!JSON.stringify(r).includes(code) && !/otp-|ac_/.test(JSON.stringify(r)));
  const { body, auth, url: u } = seen.at(-1); eq(u, '/api/v1/otp/send'); eq(auth, `Bearer ${KEY}`); assert.deepEqual({ to: body.to, length: body.length, purpose: body.purpose }, { to: '919811113301', length: 6, purpose: 'login' });
  eq((await tell('9811113301', wrong(code))).code, 400); eq((await tell('9811113302', code)).code, 400, 'the code of another number'); const both = await Promise.all([tell('9811113301', code), tell('9811113301', code)]); eq(both.filter((x) => x.token).length, 1, 'one code, one login'); eq((await tell('9811113301', code)).code, 400);
  ok(!JSON.stringify(await f.call('GET', '/settings')).match(/ac_|otpPanel|127\.0\.0\.1/));
});

test('when the panel is slow, broken or says no, nobody gets in and people read why', async () => {
  await ask('9811113303'); const answers = [[(out) => out(200, { verified: true, phone: '919999999999' }), 400], [(out) => out(200, { verified: 'true', phone: '919811113303' }), 400], [(out) => out(200, {}), 400], [(o, no) => no(410, 'otp_expired'), 400], [(o, no) => no(500, 'x'), 503]];
  for (const [b, code] of answers) { bend = b; const r = await tell('9811113303', '123456'); bend = null; eq(r.code, code); ok(!r.token && r.error); }
  bend = (o, no) => no(429, 'otp_cooldown'); const c = await ask('9811113304'); eq(c.code, 429); assert.match(c.error, /Wait half a minute/); bend = (o, no) => no(401, 'invalid_key'); const k = await ask('9811113305'); eq(k.code, 503); bend = (out) => out(201, { status: 'sent' }); eq((await ask('9811113306')).code, 503); bend = null; ok((await tell('9811113305', '123456')).code === 400);
  ok(said.some((x) => /Check OTP_API_KEY/.test(x))); ok(!said.join('\n').includes(KEY) && !/98111133\d\d/.test(said.join('\n')), 'neither key nor number in the log');
});

test('sample accounts stay shut until the office puts in a real number', async () => {
  for (const [col, from, to] of [['restaurants', '90000002', '80000002'], ['riders', '90000001', '80000001']]) for (const x of await f.db.list(col, {})) await f.db.set(col, { id: x.id }, { phone: x.phone.replace(from, to) }); await f.db.del('coupons', { restaurant_id: null }); await makeDemo(f).add(); const id = (await f.db.one('restaurants', { phone: '9000000201' })).id, boss = await f.admin();
  eq((await ask('9000000201', 'partner')).code, 403); eq((await ask('9000000101', 'rider')).code, 403); const at = 'lat=25.8348&lng=72.2411', d = (await f.call('GET', `/restaurants/${id}?${at}`)).sections.flatMap((s) => s.dishes).find((x) => !x.options.some((o) => o.min)), q = () => f.call('POST', '/quote', null, { restaurantId: id, items: [{ dishId: d.id, qty: 3, choices: [] }], lat: 25.8348, lng: 72.2411 });
  assert.match((await q()).problem, /sample restaurant/); eq((await f.call('POST', `/admin/restaurants/${id}/phone`, boss, { phone: '123' })).code, 400); eq((await f.call('POST', `/admin/restaurants/${id}/phone`, boss, { phone: '9000000202' })).code, 400, 'somebody else has it'); eq((await f.call('POST', `/admin/restaurants/${id}/phone`, null, { phone: '9811113310' })).code, 401);
  eq((await f.call('POST', `/admin/restaurants/${id}/phone`, boss, { phone: '9811113310' })).code, 200); eq((await q()).problem, ''); await ask('9811113310', 'partner'); const t = (await tell('9811113310', codeOf('9811113310'), 'partner')).token; eq((await f.call('GET', '/partner/me', t)).id, id);
  await f.db.set('settings', { id: 'demo' }, { $unset: { 'value.version': 1 } }); await makeDemo(f).refresh(); eq(await f.db.count('restaurants', { name: 'Rasoi Junction', phone: { $ne: '8000000201' } }), 1, 'an update makes no second one'); eq((await f.db.one('restaurants', { id })).phone, '9811113310');
});

test('logins from the time of shown codes end once, the office stays', async () => {
  const boss = await f.admin(), one = await f.sessions.start({ kind: 'customer', id: 1 }, 600); ok(await f.sessions.read(one)); eq(await f.sessions.onlyReal(f.db), true); eq(await f.sessions.read(one), null); eq((await f.call('GET', '/admin/me', boss)).code, 200); const two = await f.sessions.start({ kind: 'customer', id: 1 }, 600); eq(await f.sessions.onlyReal(f.db), false); ok(await f.sessions.read(two));
});

test('it does not start half set up', () => {
  const keep = { ...process.env }, set = (o) => { for (const k of ['OTP_MODE', 'OTP_API_URL', 'OTP_API_KEY', 'NODE_ENV', 'WHATSAPP_TOKEN']) delete process.env[k]; Object.assign(process.env, { MONGODB_URI: 'mongodb://127.0.0.1/' }, o); };
  try {
    set({ OTP_MODE: 'whatsapp', OTP_API_URL: 'https://panel.example' }); assert.throws(() => loadConfig(), /OTP_API_KEY/); set({ OTP_MODE: 'whatsapp', OTP_API_URL: 'http://panel.example', OTP_API_KEY: 'x' }); assert.throws(() => loadConfig(), /https/); set({ OTP_MODE: 'dev', NODE_ENV: 'production' }); assert.throws(() => loadConfig(), /cannot be used/);
    set({ OTP_MODE: 'whatsapp', OTP_API_URL: 'https://panel.example/', OTP_API_KEY: 'x', NODE_ENV: 'production' }); eq(loadConfig().otpPanel.url, 'https://panel.example');
  } finally { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); }
});
