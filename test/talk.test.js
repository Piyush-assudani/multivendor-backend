import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { start } from './helpers.js';

let f, boss, kitchen, rider, neha, dish; const eq = assert.equal, ok = assert.ok;
before(async () => { f = await start('jhatpat_food_test_talk'); boss = await f.admin(); kitchen = await f.login('partner', '9000000201'); rider = await f.login('rider', '9000000101'); neha = await f.customer('9811111111'); dish = (await f.call('GET', '/partner/menu', kitchen)).sections.flatMap((s) => s.dishes).find((d) => d.name === 'Rasoi special thali').id; await f.call('POST', '/rider/online', rider, { online: true, ...f.HOME }); });
after(() => f.stop());
const order = async (who) => { const o = await f.call('POST', '/orders', who.token, await f.cart(who, 1, [{ dishId: dish, qty: 1, choices: [] }])); eq(o.code, 200, o.error); await f.call('POST', `/partner/orders/${o.id}/accept`, kitchen, { minutes: 15 }); eq((await f.call('POST', `/rider/orders/${o.id}/accept`, rider)).code, 200); return o; };
const bring = async (who, o) => { await f.call('POST', `/partner/orders/${o.id}/ready`, kitchen); await f.call('POST', `/rider/orders/${o.id}/picked`, rider); const { deliveryCode } = await f.call('GET', `/orders/${o.id}`, who.token); eq((await f.call('POST', `/rider/orders/${o.id}/delivered`, rider, { code: deliveryCode, paid: 'cash' })).status, 'delivered'); };
const put = (body) => f.call('PUT', '/admin/content', boss, body);

test('the office changes the apps and open phones hear of it', async () => {
  const s = io(f.url, { auth: { token: neha.token }, transports: ['websocket'] }); await new Promise((r) => s.on('connect', r)); const news = new Promise((r) => s.on('content', r));
  const c = await f.call('GET', '/content/customer'); ok(c.home.length >= 8 && c.faqCustomer.some((x) => x.a.includes('8 km'))); eq(c.goals, undefined, 'what riders earn is not told to customers'); eq(JSON.stringify(c).includes('{accept}'), false);
  eq((await put({ notice: { customer: 'Rain today, food may be late', partner: '', rider: '' }, hints: ['idli'], tips: [15, 25], home: [{ type: 'cuisines', on: true, title: 'Hungry?' }, { type: 'banners', on: false, title: '' }], banners: [{ on: true, title: 'Diwali', text: 'Sweets for all', button: 'See', image: '', to: 'cuisine', value: 'Sweets' }, { on: false, title: 'Later', text: '', button: '', image: '', to: 'none', value: '' }] })).code, 200); await news; s.close();
  const n = await f.call('GET', '/content/customer'); eq(n.notice, 'Rain today, food may be late'); assert.deepEqual(n.hints, ['idli']); eq(n.banners.length, 1); eq(n.home.find((h) => h.type === 'cuisines').title, 'Hungry?'); ok(n.home.some((h) => h.type === 'moment'), 'parts of a newer version come in by themselves'); eq((await f.call('GET', '/content/partner')).rejectReasons.length, 3);
  for (const bad of [{}, { hints: [] }, { tips: ['x'] }, { home: [{ type: 'cuisines', on: true, title: '' }, { type: 'cuisines', on: true, title: '' }] }, { home: [{ type: 'hack', on: true, title: '' }] }, { banners: [{ on: true, title: 'x', text: '', button: '', image: 'https://evil.example/x.png', to: 'none', value: '' }] }, { banners: [{ on: true, title: 'x', text: '', button: '', image: '', to: 'restaurant', value: '999999' }] }, { invite: { on: true, friend: -5, you: 1, min: 0 } }, { goals: [{ orders: 2, bonus: 10 }, { orders: 2, bonus: 20 }] }, { pages: 'x' }]) eq((await put(bad)).code, 400, JSON.stringify(bad)); eq((await f.call('PUT', '/admin/content', neha.token, { hints: ['x'] })).code, 401);
});

test('the office can put in a picture', async () => {
  const png = await (await import('sharp')).default({ create: { width: 40, height: 40, channels: 3, background: '#a31' } }).png().toBuffer(), form = new FormData(); form.append('file', new Blob([png]), 'a.png'); const r = await fetch(`${f.url}/api/admin/uploads`, { method: 'POST', headers: { authorization: `Bearer ${boss}` }, body: form }); eq(r.status, 200); const { path } = await r.json();
  eq((await put({ banners: [{ on: true, title: 'With a picture', text: '', button: '', image: path, to: 'none', value: '' }] })).code, 200); eq((await fetch(f.url + path)).status, 200);
});

test('the legal pages come as text and can be rewritten', async () => {
  const p = await f.call('GET', '/pages/privacy'); eq(p.title, 'Privacy policy'); ok(p.parts.length > 5); eq((await f.call('GET', '/pages/constructor')).code, 404);
  await put({ pages: { privacy: 'We are nice.\n# What we keep\n- Your number\n- Your <b>name</b>\nThat is all.', terms: '', refunds: '' } }); const n = await f.call('GET', '/pages/privacy'); assert.deepEqual(n.parts, [['', 'We are nice.'], ['What we keep', ['Your number', 'Your <b>name</b>'], 'That is all.']]);
  ok((await (await fetch(`${f.url}/privacy`)).text()).includes('Your &lt;b&gt;name')); eq((await f.call('GET', '/pages/terms')).title, 'Terms of use');
});

test('customer and rider write to each other, and nobody else reads it', async () => {
  const o = await order(neha), room = `order-${o.id}`, other = await f.customer('9822222222'), imran = await f.login('rider', '9000000102');
  const s = io(f.url, { auth: { token: rider }, transports: ['websocket'] }); await new Promise((r) => s.on('connect', r)); const rang = new Promise((r) => s.on('chat', r));
  eq((await f.call('POST', `/chat/${room}`, neha.token, { text: 'Blue gate <script>' })).lines[0].mine, true); eq((await rang).text, 'Blue gate <script>'); s.close();
  const r = await f.call('GET', `/rider/chat/${room}`, rider); eq(r.lines[0].mine, false); await f.call('POST', `/rider/chat/${room}`, rider, { text: 'I see it' }); eq((await f.call('GET', `/chat/${room}`, neha.token)).lines.length, 2);
  eq((await f.call('GET', `/chat/${room}`, other.token)).code, 404); eq((await f.call('GET', `/rider/chat/${room}`, imran)).code, 404); eq((await f.call('GET', `/chat/${room}`, rider)).code, 401); eq((await f.call('GET', `/partner/chat/${room}`, kitchen)).code, 404); eq((await f.call('POST', `/chat/${room}`, neha.token, { text: '  ' })).code, 400); eq((await f.call('POST', `/chat/${room}`, neha.token, { text: 'x'.repeat(501) })).code, 400);
  await bring(neha, o); eq((await f.call('POST', `/rider/chat/${room}`, rider, { text: 'hello again' })).code, 409); eq((await f.call('GET', `/rider/chat/${room}`, rider)).lines.length, 0, 'after the delivery they are strangers again');
  let last; for (let i = 0; i < 22; i++) last = await f.call('POST', '/chat/help', other.token, { text: `spam ${i}` }); eq(last.code, 429);
});

test('everybody can write to the office and gets an answer', async () => {
  await f.call('POST', '/partner/chat/help', kitchen, { text: 'My UPI changed' }); const l = (await f.call('GET', '/admin/chats', boss)).rooms, r = l.find((x) => x.kind === 'partner'); eq(r.name, 'Rasoi Junction'); eq(r.fresh, 1); ok((await f.call('GET', '/admin/dashboard', boss)).waiting.chats >= 2);
  await f.call('POST', `/admin/chats/partner/${r.id}`, boss, { text: 'Change it under Details' }); const m = await f.call('GET', '/partner/chat/help', kitchen); eq(m.lines.at(-1).text, 'Change it under Details'); eq(m.lines.at(-1).mine, false); eq((await f.call('GET', '/admin/chats/staff/1', boss)).code, 404); eq((await f.call('GET', '/admin/chats', kitchen)).code, 401);
});

test('invites and goals pay once', async () => {
  eq((await put({ invite: { on: true, friend: 40, you: 60, min: 100 }, goals: [{ orders: 3, bonus: 80 }, { orders: 2, bonus: 30 }] })).code, 200);
  const get = (t) => fetch(`${f.url}/api/invite`, { headers: { authorization: `Bearer ${t}` } }).then((r) => r.json()), use = (t, code) => fetch(`${f.url}/api/invite`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify({ code }) }).then((r) => r.status);
  const { code } = await get(neha.token), amit = await f.customer('9833333333'); eq((await get(neha.token)).code, code, 'the code stays'); eq(await use(neha.token, code), 400, 'not the own one'); eq(await use(amit.token, 'NOTHERE'), 400);
  assert.deepEqual((await Promise.all([1, 2, 3].map(() => use(amit.token, code.toLowerCase())))).sort(), [200, 409, 409]); const wallet = async (w) => (await f.call('GET', '/me', w.token)).wallet; eq(await wallet(amit), 0, 'nothing before the food has arrived');
  await bring(amit, await order(amit)); eq(await wallet(amit), 40); eq(await wallet(neha), 60); await bring(amit, await order(amit)); eq(await wallet(neha), 60, 'once is once'); eq(await use(neha.token, code), 400);
  const t = await f.call('GET', '/rider/today', rider); eq(t.done, 3); assert.deepEqual(t.goals.map((g) => g.paid), [true, true]); const fixes = (await f.db.all("SELECT amount FROM adjustments WHERE rider_id = 1 AND reason LIKE 'Bonus%' ORDER BY amount")).map((x) => x.amount); assert.deepEqual(fixes, [30, 80]); ok((await f.call('GET', '/rider/money', rider)).due.amount !== undefined);
});

test('a busy kitchen and a section that is over', async () => {
  const list = async () => (await f.call('GET', '/restaurants/1?lat=23.03&lng=72.517')).minutes, was = await list(); eq((await f.call('POST', '/partner/rush', kitchen, { minutes: 20 })).rush, 20); eq(await list(), was + 20); eq((await f.call('POST', '/partner/rush', kitchen, { minutes: 500 })).code, 400); await f.call('POST', '/partner/rush', kitchen, { minutes: 0 }); eq(await list(), was);
  const s = (await f.call('GET', '/partner/menu', kitchen)).sections[0]; const off = await f.call('PATCH', `/partner/sections/${s.id}`, kitchen, { available: false }); ok(off.sections[0].dishes.every((d) => !d.available) && off.sections[1].dishes.some((d) => d.available)); eq((await f.call('PATCH', `/partner/sections/${s.id}`, await f.login('partner', '9000000202'), { available: true })).code, 404); await f.call('PATCH', `/partner/sections/${s.id}`, kitchen, { available: true });
  const q = await f.call('POST', '/quote', neha.token, { restaurantId: 1, items: [{ dishId: dish, qty: 1, choices: [] }], addressId: neha.addressId }); ok(q.add.length > 0 && q.add.every((d) => d.price <= 200 && d.diet === 'veg' && d.id !== dish));
});
