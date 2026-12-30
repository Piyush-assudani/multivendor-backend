import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { alike, closest, edits, moment, plain, repair, understand } from '../src/modules/words.js';
import { quiet } from '../src/modules/news.js';
import { start } from './helpers.js';

let f, boss; const eq = assert.equal, ok = assert.ok, AT = 'lat=23.03&lng=72.517', NOON = new Date('2099-01-01T07:00:00Z');
const find = (q, more = '', token) => f.call('GET', `/search?${AT}&q=${encodeURIComponent(q)}${more}`, token), hint = async (q) => (await f.call('GET', `/suggest?${AT}&q=${encodeURIComponent(q)}`)).list;
before(async () => { f = await start('jhatpat_food_test_find'); boss = await f.admin(); });
after(() => f.stop());

test('a sentence is understood', () => {
  const u = understand('Veg biryani under 200'); eq(u.max, 200); eq(u.diet, 'veg'); eq(u.text, 'biryani'); ok(u.words[0].includes('briyani'));
  eq(understand('jaldi momos').fast, true); eq(understand('pizza in 30 min').max, 0, 'minutes are not rupees'); eq(understand('non veg roll').diet, 'nonveg'); eq(understand('150 se kam burger').max, 150); eq(understand('best chai near me').top, true); eq(understand('sasta khana').max, 150);
  ok(understand('gol gappa').words[0].includes('pani puri')); eq(understand('gol gappa').words.length, 1); ok(understand('snacks under 100').words[0].includes('roll')); ok(!understand('roll').words[0].includes('samosa')); eq(understand("%'; DROP TABLE x --").words.flat().every((w) => /^[\p{L}\p{N} ]+$/u.test(w)), true);
  const known = new Map([['paneer', 9], ['tikka', 4], ['biryani', 5]]); eq(repair([['panner'], ['tikka']], known).meant, 'paneer tikka'); eq(repair([['tikka']], known).meant, ''); eq(closest('briyni', known), 'biryani'); eq(closest('xqzwv', known), ''); eq(edits('ab', 'ba'), 1); eq(plain('Gulab jamun, 4 pieces'), 'Gulab jamun'); ok(alike('biryani', 'briyani') > .3);
  eq(moment(new Date('2026-01-01T03:00:00Z')).key, 'breakfast'); eq(moment(new Date('2026-01-01T15:00:00Z')).key, 'dinner'); eq(moment(new Date('2026-01-01T19:00:00Z')).key, 'night'); eq(quiet(new Date('2026-01-01T18:00:00Z')), true); eq(quiet(NOON), false);
});

test('search finds what is meant, best first', async () => {
  const b = await find('biryani'); ok(/biryani/i.test(b.dishes[0].name)); eq(b.restaurants[0].name, 'Dum Handi Biryani');
  const s = await find('veg biryani under 250'); ok(s.dishes.length && s.dishes.every((d) => d.diet === 'veg' && d.price <= 250)); assert.deepEqual(s.understood, ['Under ₹250', 'Veg']);
  ok((await find('golgappa')).dishes.some((d) => /pani puri/i.test(d.name)), 'another word for the same'); ok((await find('burgers')).dishes.some((d) => /burger/i.test(d.name)));
  const w = await find('panner'); ok(w.dishes.some((d) => /paneer/i.test(d.name))); eq(w.meant, 'paneer'); eq((await find('paneer')).meant, '');
  const p = (await find('paneer', '&sort=price')).dishes.map((d) => d.price); assert.deepEqual(p, [...p].sort((a, c) => a - c)); ok((await find('paneer', '&max=150')).dishes.every((d) => d.price <= 150));
  const n = {}; for (const d of (await find('veg')).dishes) n[d.restaurantId] = (n[d.restaurantId] ?? 0) + 1; ok(Math.max(...Object.values(n)) <= 5, 'one kitchen does not fill the page');
  for (const q of ["%'; --", '((((', '\\m(', '*', '🍕🍕', '₹₹', 'under 99999999', 'a'.repeat(60)]) { eq((await find(q)).code, 200, q); eq((await f.call('GET', `/suggest?${AT}&q=${encodeURIComponent(q.slice(0, 40))}`)).code, 200, q); } eq((await find('a'.repeat(80))).code, 400);
});

test('suggestions come with the first letters', async () => {
  const l = await hint('pan'); ok(l.some((x) => x.type === 'dish' && /^paneer|pani/i.test(x.text)) && l.some((x) => x.type === 'idea')); for (const q of ['pan', 'biry', 'piz', 'dos', 'rol']) for (const x of (await hint(q)).filter((i) => i.type === 'idea')) { const a = await find(x.text); ok(a.dishes.length, `${x.text} finds something`); } ok((await hint('biry')).some((x) => x.type === 'cuisine' && x.text === 'Biryani')); ok((await hint('dosa d')).some((x) => x.type === 'restaurant' && x.id)); ok((await hint('briyni')).some((x) => /biryani/i.test(x.text)), 'also with a slip'); eq((await find('briyni')).meant, 'biryani');
  assert.deepEqual(await hint('xqzwv'), []); eq((await f.call('GET', '/suggest?q=pa')).code, 400); ok((await f.call('GET', `/suggest?${AT}&q=chi&veg=1`)).list.every((x) => !/chicken/i.test(x.text)));
});

test('what many people search is trending, private words never are', async () => {
  const cell = f.redis.k(`trend:${Math.round(23.03 * 5)}:${Math.round(72.517 * 5)}:${new Date().toISOString().slice(0, 10)}`), score = (w) => f.redis.client.zscore(cell, w);
  await find('momos', '&done=1'); await find('momos', '&done=1'); eq(await score('momos'), '1', 'one person counts once'); const a = await f.login('customer', '9811111119'); await find('momos', '&done=1', a); eq(await score('momos'), '2');
  await find('9811111111 biryani', '&done=1'); await find('neha biryani', '&done=1'); eq((await f.redis.client.zrange(cell, 0, -1)).join(), 'momos');
  await f.redis.client.del(...await f.redis.client.keys(f.redis.k('cache:*'))); const e = await f.call('GET', `/explore?${AT}`); eq(e.trending[0], 'Momos'); ok(e.trending.length > 4); ok(e.moment.dishes.length && e.budget.dishes.every((d) => d.price <= 150));
});

test('the list is ordered by many reasons, and the office can change them', async () => {
  const names = async () => (await f.call('GET', `/home?${AT}`)).restaurants.filter((r) => r.open).map((r) => r.name), clear = async () => f.redis.client.del(...await f.redis.client.keys(f.redis.k('cache:*')));
  const w = (await f.call('GET', '/admin/content', boss)).ranking, zero = Object.fromEntries(Object.keys(w).map((k) => [k, 0])); await names();
  eq((await f.call('PUT', '/admin/content', boss, { ranking: { ...zero, near: 10 } })).code, 200); await clear(); const l = (await f.call('GET', `/home?${AT}`)).restaurants.filter((r) => r.open).map((r) => r.metres); assert.deepEqual(l, [...l].sort((a, b) => a - b));
  eq((await f.call('PUT', '/admin/content', boss, { ranking: { ...w, near: 11 } })).code, 400); eq((await f.call('PUT', '/admin/content', boss, { synonyms: ['no equals sign'] })).code, 400);
  await f.call('PUT', '/admin/content', boss, { ranking: w, synonyms: ['tikdi = momo'] }); await clear(); ok((await find('tikdi')).dishes.some((d) => /momo/i.test(d.name)), 'words of the office count too');
});

test('what somebody ordered before comes higher, only for them', async () => {
  const me = await f.customer('9811111121'), home = (t) => f.call('GET', `/home?${AT}`, t), last = (await home()).restaurants.filter((r) => r.open).at(-1);
  const menu = (await f.call('GET', `/restaurants/${last.id}?${AT}`)).sections.flatMap((s) => s.dishes), d = menu[0], items = [{ dishId: d.id, qty: 3, choices: d.options.filter((o) => o.min).map((o) => ({ group: o.name, item: o.items[0].name })) }];
  const before = (await home(me.token)).restaurants.findIndex((r) => r.id === last.id), o = await f.call('POST', '/orders', me.token, await f.cart(me, last.id, items)); eq(o.code, 200, o.error);
  await f.db.set('orders', { id: o.id }, { status: 'delivered', delivered_at: Date.now() - 3600_000 }); await f.redis.forget(`history:${(await f.call('GET', '/me', me.token)).id}`);
  const h = await home(me.token), now = h.restaurants.findIndex((r) => r.id === last.id); ok(now < before, `${before} to ${now}`); eq(h.restaurants[now].tag, 'You ordered here before'); ok(h.forYou.length && h.forYou.every((x) => x.restaurantId !== last.id)); ok(!(await home()).restaurants.some((r) => /You ordered/.test(r.tag)));

  // the reminder to rate it: once, by day only, and not for who does not want it
  eq(await f.news.remind(new Date('2099-01-01T20:00:00Z')), 0, 'not at night'); eq(await f.news.remind(NOON), 1); eq(await f.news.remind(NOON), 0);
  const n = (await f.call('GET', '/notices', me.token)).notices[0]; eq(n.topic, 'reminder'); eq(n.go, 'rate'); eq(n.orderId, o.id); eq(n.seen, false); eq((await f.call('GET', '/notices', me.token)).notices[0].seen, true);
});

test('messages of the office reach the right people, at the right time', async () => {
  const buyer = await f.login('customer', '9811111121'), fresh = await f.login('customer', '9811111122'), send = (b) => f.call('POST', '/admin/campaigns', boss, { title: 'Half price today', text: 'On your first order', topic: 'offer', who: 'new', go: 'search', value: 'biryani', image: '', ...b });
  const got = async (t, title = 'Half price today') => (await f.call('GET', '/notices', t)).notices.filter((n) => n.title === title).length;
  const c = await send(); eq(c.code, 200, c.error); await Promise.all([f.news.send(NOON), f.news.send(NOON)]); eq(await got(fresh), 1, 'two servers, one message'); eq(await got(buyer), 0, 'not new any more');
  eq((await f.call('PUT', '/notices/wants', fresh, { offers: false, reminders: true })).offers, false); eq((await f.call('GET', '/me', fresh)).wants.offers, false); await send({ title: 'For all of you', who: 'all' }); await f.news.send(NOON); eq(await got(fresh, 'For all of you'), 0); eq(await got(buyer, 'For all of you'), 1); eq((await f.call('GET', '/me', fresh)).unread, 0);
  const later = await send({ title: 'Tomorrow only', who: 'all', sendAt: Date.now() + 86_400_000 }); await f.news.send(new Date()); eq((await f.call('DELETE', `/admin/campaigns/${later.id}`, boss)).code, 200); await f.news.send(NOON); eq(await got(buyer, 'Tomorrow only'), 0); eq((await f.call('DELETE', `/admin/campaigns/${c.id}`, boss)).code, 404);
  for (const b of [{ go: 'restaurant', value: '99999' }, { go: 'https://evil.example' }, { who: 'everybody' }, { image: 'https://x.example/a.png' }, { title: '' }, { go: 'cuisine', value: '' }]) eq((await send(b)).code, 400, JSON.stringify(b)); eq((await f.call('POST', '/admin/campaigns', fresh, {})).code, 401);
  const l = await f.call('GET', '/admin/campaigns', boss); ok(l.campaigns.length >= 3 && l.sizes.all >= 3);
});

test('a whole sentence still gets ideas, and nonsense gets none', async () => {
  for (const q of ['veg biryani under 250', 'non veg']) ok((await f.call('GET', `/suggest?${AT}&q=${encodeURIComponent(q)}`)).list.length, q);
  eq((await f.call('GET', `/suggest?${AT}&q=xyzzyq`)).list.length, 0);
});
