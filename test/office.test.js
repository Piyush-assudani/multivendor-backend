import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { codeAt, stepNow } from '../src/lib/totp.js';
import { start } from './helpers.js';

let f, boss; const eq = assert.equal, OWNER = { email: 'owner@test.local', password: 'test-owner-password' };
before(async () => { f = await start('jhatpat_food_test_office', { devPhones: ['9811111111', '9000000201'] }); boss = await f.admin(); });
after(() => f.stop());

test('the codes are the ones every authenticator app makes', () => { // from RFC 6238
  const s = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; eq(codeAt(s, stepNow(59_000)), '287082'); eq(codeAt(s, stepNow(1111111109_000)), '081804'); eq(codeAt(s, stepNow(2000000000_000)), '279037');
});

test('a login with a second step', async () => {
  const { secret, uri } = await f.call('POST', '/admin/two/start', boss, {}); assert.match(uri, /^otpauth:\/\/totp\/Jhatpat/); eq((await f.call('POST', '/admin/two/on', boss, { code: '000000' })).code, 400);
  eq((await f.call('POST', '/admin/two/on', boss, { code: codeAt(secret, stepNow() - 1) })).code, 200); eq((await f.call('GET', '/admin/me', boss)).twoSteps, true);
  const ask = await f.call('POST', '/admin/login', null, OWNER); eq(ask.code, 401); eq(ask.needCode, true); eq((await f.call('POST', '/admin/login', null, { ...OWNER, password: 'wrong-password-1' })).needCode, undefined, 'a wrong password does not tell that there is a second step');
  const code = codeAt(secret, stepNow()), two = await Promise.all([1, 2].map(() => fetch(`${f.url}/api/admin/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...OWNER, code }) }).then((r) => r.status)));
  assert.deepEqual(two.sort(), [200, 401], 'one code, one login'); assert.ok(!JSON.stringify(await f.call('GET', '/admin/staff', boss)).includes(secret));
  eq((await f.call('POST', '/admin/two/off', boss, { password: OWNER.password, code })).code, 400, 'a spent code'); await f.db.run('UPDATE staff SET totp_used = 0'); eq((await f.call('POST', '/admin/two/off', boss, { password: OWNER.password, code: codeAt(secret, stepNow()) })).code, 200); eq((await f.call('POST', '/admin/login', null, OWNER)).code, 200);
});

test('nobody makes themselves more than they are', async () => {
  await f.call('POST', '/admin/roles', boss, { title: 'Hiring', rights: ['staff', 'orders'] }); const s = await f.call('POST', '/admin/staff', boss, { name: 'H', email: 'h@test.local', role: 'hiring' }), t = await f.admin('h@test.local', s.password); await f.call('POST', '/admin/password', t, { current: s.password, next: 'hiring-password-1' });
  const add = (role) => f.call('POST', '/admin/staff', t, { name: 'X', email: `x${Math.random()}@test.local`, role });
  eq((await add('owner')).code, 403); eq((await add('manager')).code, 403); eq((await f.call('PUT', '/admin/staff/1', t, { name: 'O', email: OWNER.email, role: 'owner', resetPassword: true })).code, 403, 'and cannot take over the owner');
  eq((await f.call('POST', '/admin/roles', t, { title: 'Big', rights: ['money'] })).code, 403); eq((await f.call('PUT', '/admin/roles/hiring', t, { title: 'Hiring', rights: ['staff', 'orders'] })).code, 400); eq((await f.call('POST', '/admin/roles', t, { title: 'Small', rights: ['orders'] })).code, 200); eq((await add('small')).code, 200);
});

test('on a public test server only the listed numbers get in', async () => { eq((await f.call('POST', '/auth/otp', null, { phone: '9822222222' })).code, 403); assert.ok(await f.login('partner', '9000000201')); });

test('the search page has something to show before anybody types', async () => {
  const e = await f.call('GET', '/explore?lat=23.03&lng=72.517'); assert.ok(e.dishes.length > 8 && e.cuisines.length > 5); const n = {}; for (const d of e.dishes) n[d.restaurantId] = (n[d.restaurantId] ?? 0) + 1; assert.ok(Math.max(...Object.values(n)) <= 2);
  assert.ok((await f.call('GET', '/explore?lat=23.03&lng=72.517&veg=1')).dishes.every((d) => d.diet === 'veg')); eq((await f.call('GET', '/explore')).code, 400);
  const cheap = (await f.call('GET', '/restaurants?lat=23.03&lng=72.517&cheap=1')).restaurants; assert.ok(cheap.length && cheap.every((r) => r.priceForTwo <= 300));
});

test('pictures come in by their number', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-')), out = path.join(dir, 'out'); fs.mkdirSync(out);
  const list = JSON.parse(fs.readFileSync('demo/photos.json')), dish = list.find((x) => x.group === 'Dishes');
  await sharp({ create: { width: 900, height: 900, channels: 3, background: '#fff' } }).composite([{ input: Buffer.from('<svg width="900" height="900"><circle cx="450" cy="450" r="250" fill="#a31"/><circle cx="450" cy="450" r="90" fill="#fff"/></svg>') }]).png().toFile(path.join(dir, '01.png'));
  await sharp({ create: { width: 1400, height: 1000, channels: 3, background: '#863' } }).jpeg().toFile(path.join(dir, `${dish.n}.jpg`)); await sharp({ create: { width: 100, height: 100, channels: 3, background: '#863' } }).png().toFile(path.join(dir, '2.png')); fs.writeFileSync(path.join(dir, '3.png'), 'no picture');
  const said = execFileSync('node', ['scripts/add-photos.js', dir, out], { env: { ...process.env, LIFT: 'off' } }).toString(); assert.match(said, /^2 pictures are in/); assert.match(said, /2\.png: only 100/); assert.match(said, /Still missing: 2, 3/);
  const { data, info } = await sharp(path.join(out, `${list[0].file}.webp`)).raw().toBuffer({ resolveWithObject: true }), at = (x, y) => data[(y * info.width + x) * 4 + 3]; eq(info.width, 512); eq(at(2, 2), 0, 'the white around it is gone'); assert.ok(at(256, 256) > 250, 'the white inside stays');
  const m = await sharp(path.join(out, `${dish.file}-s.webp`)).metadata(); eq(m.width, 400); eq(m.height, 400); fs.rmSync(dir, { recursive: true });
});
