import { check } from '../lib/check.js';
import { quote } from '../modules/cart.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { spot } from '../modules/settings.js';

/** The customer app. */
export default function ({ live, content, growth, intelligence, app, on, db, redis, sessions, settings, auth, restaurants, orders, ticket, own, notices, upload }) {
  const shops = async (l) => new Map((await db.list('restaurants', { id: { $in: [...new Set(l.map((x) => x.restaurant_id))] } }, { project: { name: 1, image: 1 } })).map((r) => [r.id, r]));
  const me = (x) => (x?.kind === 'customer' ? x.id : null);
  on('GET', '/api/home', 'open', ({ q, x }) => restaurants.home(q, me(x)));
  on('GET', '/api/favorites', 'customer', ({ q, x }) => restaurants.saved(q, x.id));
  on('GET', '/api/restaurants', 'open', ({ q }) => restaurants.list(q));
  on('GET', '/api/restaurants/:id', 'open', ({ id, q, x }) => restaurants.detail(id, q, me(x)));
  on('GET', '/api/explore', 'open', async ({ q, ip }) => { await redis.limit(`search:${ip}`, 600, 60_000); return restaurants.explore(q); });
  on('GET', '/api/search', 'open', async ({ q, x, ip }) => { await redis.limit(`search:${ip}`, 600, 60_000); return restaurants.search(q, me(x), me(x) ?? ip); });
  /** Asked with every letter, so it has a limit of its own. */
  on('GET', '/api/suggest', 'open', async ({ q, ip }) => { await redis.limit(`suggest:${ip}`, 900, 60_000); return restaurants.suggest(q); });
  on('POST', '/api/quote', 'open', async ({ body, x }) => {
    const uid = x?.kind === 'customer' ? x.id : null;
    const q = (await quote(db, await settings(), body, uid, { suggest: (await content.all()).features.suggest })).public;
    const cod = await intelligence.codEligibility(uid, q.bill.total);
    return { ...q, ...cod };
  });
  const address = (a) => ({ id: a.id, label: a.label, name: a.name, phone: a.phone, line1: a.line1, area: a.area, landmark: a.landmark, lat: a.lat, lng: a.lng });
  on('GET', '/api/me', 'customer', async ({ x }) => {
    await sessions.keep(x.hash, 60 * 86400);
    const [u, addresses, fav, wallet, unread] = await Promise.all([db.one('users', { id: x.id }), db.list('addresses', { user_id: x.id }, { sort: { id: -1 } }), db.list('favorites', { user_id: x.id }), orders.walletOf(db, x.id), db.one('users', { id: x.id }).then((p) => db.count('notices', { kind: 'customer', person_id: { $in: [x.id, null] }, at: { $gt: p.notices_seen_at }, $or: [{ person_id: x.id }, { at: { $gt: p.created_at } }], ...(p.wants_offers ? {} : { topic: { $ne: 'offer' } }) }))]);
    return { id: u.id, phone: u.phone, name: u.name, wants: { offers: u.wants_offers, reminders: u.wants_reminders }, wallet, unread, addresses: addresses.map(address), favorites: fav.map((f) => f.restaurant_id) };
  });
  on('GET', '/api/offers', 'open', ({ q, x }) => restaurants.offers(q, me(x)));
  on('GET', '/api/me/for-you', 'customer', ({ x }) => intelligence.forYou(x.id));
  on('GET', '/api/aerobar', 'customer', ({ x }) => intelligence.customerAerobar(x.id));
  on('GET', '/api/me/reviews', 'customer', async ({ x }) => { const l = await db.list('reviews', { user_id: x.id }, { sort: { at: -1 }, limit: 100 }), r = await shops(l); return { reviews: l.map((v) => ({ orderId: v.id, restaurantId: v.restaurant_id, restaurant: r.get(v.restaurant_id).name, image: r.get(v.restaurant_id).image, stars: v.stars, text: v.text, reply: v.reply, at: v.at })) }; });
  on('GET', '/api/me/logins', 'customer', async ({ x }) => ({ logins: await sessions.list('customer', x.id, x.hash) }));
  /** Every other phone and browser has to log in again. */
  on('POST', '/api/me/logins/end', 'customer', async ({ x }) => { const dropped = await sessions.endAll('customer', x.id, x.hash); for (const h of dropped) live.cut(`session:${h}`); live.to('customer', x.id, 'check', {}); return { logins: await sessions.list('customer', x.id, x.hash) }; });
  /** The law gives everybody the right to see what we keep about them. */
  on('GET', '/api/me/data', 'customer', async ({ x }) => {
    await redis.limit(`data:${x.id}`, 10, 3600_000, 'You just asked for this. Try again in an hour.');
    const own = { user_id: x.id }, [u, addresses, list, reviews, wallet, favorites, chat] = await Promise.all([db.one('users', { id: x.id }), db.list('addresses', own), db.list('orders', own, { sort: { id: -1 }, limit: 1000 }), db.list('reviews', own), db.list('wallet', own, { sort: { id: 1 } }), db.list('favorites', own), db.list('chat', { kind: 'customer', person_id: x.id }, { sort: { id: -1 }, limit: 1000 })]), r = await shops([...list, ...favorites]);
    return { account: { phone: u.phone, name: u.name, since: u.created_at, wantsOffers: u.wants_offers, wantsReminders: u.wants_reminders }, addresses: addresses.map(({ id, user_id, created_at, ...a }) => a), orders: list.map((o) => ({ id: o.id, restaurant: r.get(o.restaurant_id).name, status: o.status, placedAt: o.placed_at, total: o.total, address: o.address, note: o.note, items: o.items.map((i) => ({ name: i.name, qty: i.qty, price: i.price })) })),
      reviews: reviews.map((v) => ({ order: v.id, stars: v.stars, text: v.text, at: v.at })), wallet: wallet.map((w) => ({ amount: w.amount, reason: w.reason, at: w.at })), favourites: favorites.map((f) => r.get(f.restaurant_id)?.name).filter(Boolean), messages: chat.map((m) => ({ text: m.text, at: m.at })) };
  });
  on('GET', '/api/invite', 'customer', ({ x }) => growth.invite(x.id));
  on('POST', '/api/invite', 'customer', ({ x, body }) => growth.accept(x.id, body));
  on('PUT', '/api/me', 'customer', async ({ x, body }) => { const name = check.text(body.name, 'your name', { min: 1, max: 60 }); await db.set('users', { id: x.id }, { name }); return { name }; });
  on('GET', '/api/notices', 'customer', notices('customer', 'users'));
  on('PUT', '/api/notices/wants', 'customer', async ({ x, body }) => { const w = [body.offers !== false, body.reminders !== false]; await db.set('users', { id: x.id }, { wants_offers: w[0], wants_reminders: w[1] }); return { offers: w[0], reminders: w[1] }; });
  on('GET', '/api/wallet', 'customer', async ({ x }) => ({ amount: await orders.walletOf(db, x.id), lines: (await db.list('wallet', { user_id: x.id }, { sort: { id: -1 }, limit: 100 })).map((w) => ({ amount: w.amount, reason: w.reason, orderId: w.order_id, at: w.at })) }));
  /** Google Play and Apple ask for this. Bills have to be kept by law, so the orders stay, without the name, the number and the street. */
  on('DELETE', '/api/me', 'customer', async ({ x }) => {
    const keyed = await auth.phoneMac((await db.one('users', { id: x.id })).phone);
    await db.tx(async (t) => {
      const u = await t.lock('users', { id: x.id }), mine = { user_id: x.id };
      if (u.blocked) throw new ApiError(403, 'This account is blocked. Call us to delete it.');
      if (await t.exists('orders', { ...mine, status: { $nin: ['delivered', 'cancelled'] } })) throw new ApiError(409, 'You have an order on the way. Delete the account after it is done.');
      const refused = await t.count('orders', { ...mine, status: 'cancelled', fault: 'customer' }), ordered = await t.exists('orders', { ...mine, status: { $ne: 'cancelled' } }), left = await orders.walletOf(t, x.id);
      await t.put('gone', keyed, { refused: u.refused + refused, ordered: u.ordered || ordered, at: Date.now() });
      if (left) await t.add('wallet', { ...mine, amount: -left, kind: 'closed', reason: 'Account deleted' });
      for (const w of ['addresses', 'favorites']) await t.del(w, mine);
      await t.del('notices', { kind: 'customer', person_id: x.id }); await t.del('chat', { $or: [{ room: `help:customer:${x.id}` }, { kind: 'customer', person_id: x.id }] });
      await t.set('orders', mine, [{ $set: { note: '', address: { name: 'Deleted', phone: '', line1: '', landmark: '', label: '', area: '$address.area', lat: { $round: ['$address.lat', 2] }, lng: { $round: ['$address.lng', 2] } } } }]);
      await t.set('issues', { ...mine, status: 'open' }, { reply: 'The customer deleted the account', closed_at: Date.now(), status: 'closed' }); await t.set('issues', mine, { text: '', photo: '' });
      await t.set('reviews', mine, { text: '' });
      await t.set('users', { id: x.id }, { $set: { phone: `deleted-${x.id}`, name: '', office_note: '' }, $unset: { invite_code: 1 } });
    });
    await auth.kick('customer', x.id);
  });
  on('POST', '/api/uploads', 'customer', async (c) => { await redis.limit(`photo:${c.x.id}`, 10, 86400_000, 'Too many photos today. Try again tomorrow.'); return upload(c); });
  on('POST', '/api/orders/:id/bill', 'customer', async ({ x, id }) => { await own('user_id', x, id); return ticket({ kind: 'bill', id }); });
  on('POST', '/api/orders/:id/issue', 'customer', ({ x, id, body }) => orders.complain(x.id, id, body));
  on('GET', '/api/issue-kinds', 'open', async () => ({ kinds: orders.KINDS }));
  const readAddress = (b) => { const at = spot(b); return { label: check.text(b.label, 'a label', { min: 1, max: 20 }), name: check.text(b.name, 'a name', { min: 1, max: 60 }), phone: typeof b.phone === 'string' && /^[6-9]\d{9}$/.test(b.phone) ? b.phone : bad('Enter a 10-digit mobile number'), line1: check.text(b.line1, 'the house number and street', { min: 1, max: 120 }), area: check.text(b.area, 'the area', { min: 1, max: 80 }), landmark: check.text(b.landmark, 'Landmark', { max: 80 }), ...at }; };
  on('POST', '/api/addresses', 'customer', async ({ x, body }) => { const a = readAddress(body); return address(await db.tx(async (t) => {
    const u = await t.lock('users', { id: x.id });
    if (await t.count('addresses', { user_id: x.id }) >= 20) bad('You can save at most 20 addresses');
    if (u.name === '') await t.set('users', { id: x.id }, { name: a.name });
    return t.add('addresses', { user_id: x.id, ...a });
  })); });
  on('PUT', '/api/addresses/:id', 'customer', async ({ x, body, id }) => address(await db.take('addresses', { id, user_id: x.id }, readAddress(body)) ?? missing()));
  on('DELETE', '/api/addresses/:id', 'customer', async ({ x, id }) => { if (!(await db.del('addresses', { id, user_id: x.id }))) missing(); });
  on('PUT', '/api/favorites/:id', 'customer', async ({ x, id }) => { if (await db.exists('restaurants', { id })) await db.addNew('favorites', { id: `${x.id}:${id}`, user_id: x.id, restaurant_id: id }); });
  on('DELETE', '/api/favorites/:id', 'customer', async ({ x, id }) => { await db.del('favorites', { id: `${x.id}:${id}` }); });
  on('POST', '/api/orders', 'customer', async ({ x, body }) => {
    await redis.limit(`order:${x.id}`, 30, 600_000);
    if (body.payment === 'cash') {
      const cod = await intelligence.codEligibility(x.id, Number(body.expectedTotal) || 0);
      if (!cod.codAllowed) throw new ApiError(409, cod.codReason);
    }
    return orders.place(x.id, body);
  });
  on('GET', '/api/orders', 'customer', async ({ x, q }) => { const rows = await db.list('orders', { user_id: x.id, id: { $lt: check.num(q.before, Number.MAX_SAFE_INTEGER) } }, { sort: { id: -1 }, limit: 20, project: { _id: 1 } }); return { orders: await Promise.all(rows.map((r) => orders.read(r.id, 'customer'))), more: rows.length === 20 }; });
  on('GET', '/api/orders/:id', 'customer', async ({ x, id }) => { await own('user_id', x, id); return orders.read(id, 'customer'); });
  on('POST', '/api/orders/:id/cancel', 'customer', async ({ x, id, body }) => { await orders.cancel(id, { customer: x.id }, check.text(body.reason, 'Reason', { max: 200 })); return orders.read(id, 'customer'); });
  on('POST', '/api/orders/:id/review', 'customer', ({ x, id, body }) => orders.review(x.id, id, body));
}
