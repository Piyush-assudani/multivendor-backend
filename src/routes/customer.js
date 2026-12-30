import { check } from '../lib/check.js';
import { quote } from '../modules/cart.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { spot } from '../modules/settings.js';

/** The customer app. */
export default function ({ live, content, growth, app, on, db, redis, sessions, settings, auth, restaurants, orders, ticket, own, notices, upload }) {
  const me = (x) => (x?.kind === 'customer' ? x.id : null);
  on('GET', '/api/home', 'open', ({ q, x }) => restaurants.home(q, me(x)));
  on('GET', '/api/favorites', 'customer', ({ q, x }) => restaurants.saved(q, x.id));
  on('GET', '/api/restaurants', 'open', ({ q }) => restaurants.list(q));
  on('GET', '/api/restaurants/:id', 'open', ({ id, q, x }) => restaurants.detail(id, q, me(x)));
  on('GET', '/api/explore', 'open', async ({ q, ip }) => { await redis.limit(`search:${ip}`, 600, 60_000); return restaurants.explore(q); });
  on('GET', '/api/search', 'open', async ({ q, x, ip }) => { await redis.limit(`search:${ip}`, 600, 60_000); return restaurants.search(q, me(x), me(x) ?? ip); });
  /** Asked with every letter, so it has a limit of its own. */
  on('GET', '/api/suggest', 'open', async ({ q, ip }) => { await redis.limit(`suggest:${ip}`, 900, 60_000); return restaurants.suggest(q); });
  on('POST', '/api/quote', 'open', async ({ body, x }) => (await quote(db, await settings(), body, x?.kind === 'customer' ? x.id : null, { suggest: (await content.all()).features.suggest })).public);
  const address = (a) => ({ id: a.id, label: a.label, name: a.name, phone: a.phone, line1: a.line1, area: a.area, landmark: a.landmark, lat: a.lat, lng: a.lng });
  on('GET', '/api/me', 'customer', async ({ x }) => {
    await sessions.keep(x.hash, 60 * 86400);
    const [u, addresses, fav, wallet, unread] = await Promise.all([db.get('SELECT * FROM users WHERE id = $1', x.id), db.all('SELECT * FROM addresses WHERE user_id = $1 ORDER BY id DESC', x.id), db.all('SELECT restaurant_id id FROM favorites WHERE user_id = $1', x.id), orders.walletOf(db, x.id), db.get("SELECT count(*) n FROM notices n, users u WHERE u.id = $1 AND n.kind = 'customer' AND (n.person_id = u.id OR (n.person_id IS NULL AND n.at > u.created_at)) AND (n.topic <> 'offer' OR u.wants_offers) AND n.at > u.notices_seen_at", x.id)]);
    return { id: u.id, phone: u.phone, name: u.name, wants: { offers: u.wants_offers, reminders: u.wants_reminders }, wallet, unread: unread.n, addresses: addresses.map(address), favorites: fav.map((f) => f.id) };
  });
  on('GET', '/api/offers', 'open', ({ q, x }) => restaurants.offers(q, me(x)));
  on('GET', '/api/me/reviews', 'customer', async ({ x }) => ({ reviews: await db.all('SELECT v.order_id "orderId", v.restaurant_id "restaurantId", r.name restaurant, r.image, v.stars, v.text, v.reply, v.at FROM reviews v JOIN restaurants r ON r.id = v.restaurant_id WHERE v.user_id = $1 ORDER BY v.at DESC LIMIT 100', x.id) }));
  on('GET', '/api/me/logins', 'customer', async ({ x }) => ({ logins: await sessions.list('customer', x.id, x.hash) }));
  /** Every other phone and browser has to log in again. */
  on('POST', '/api/me/logins/end', 'customer', async ({ x }) => { await sessions.endAll('customer', x.id, x.hash); live.to('customer', x.id, 'check', {}); return { logins: await sessions.list('customer', x.id, x.hash) }; });
  /** The law gives everybody the right to see what we keep about them. */
  on('GET', '/api/me/data', 'customer', async ({ x }) => {
    await redis.limit(`data:${x.id}`, 10, 3600_000, 'You just asked for this. Try again in an hour.');
    const [u, addresses, list, reviews, wallet, favorites, chat] = await Promise.all([db.get('SELECT phone, name, created_at "since", wants_offers "wantsOffers", wants_reminders "wantsReminders" FROM users WHERE id = $1', x.id), db.all('SELECT label, name, phone, line1, area, landmark, lat, lng FROM addresses WHERE user_id = $1', x.id), db.all('SELECT o.id, r.name restaurant, o.status, o.placed_at "placedAt", o.total, o.address, o.note, (SELECT json_agg(json_build_object(\'name\', i.name, \'qty\', i.qty, \'price\', i.price)) FROM order_items i WHERE i.order_id = o.id) items FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.user_id = $1 ORDER BY o.id DESC LIMIT 1000', x.id), db.all('SELECT order_id "order", stars, text, at FROM reviews WHERE user_id = $1', x.id), db.all('SELECT amount, reason, at FROM wallet WHERE user_id = $1 ORDER BY id', x.id), db.all('SELECT r.name FROM favorites f JOIN restaurants r ON r.id = f.restaurant_id WHERE f.user_id = $1', x.id), db.all("SELECT text, at FROM chat WHERE kind = 'customer' AND person_id = $1 ORDER BY id DESC LIMIT 1000", x.id)]);
    return { account: u, addresses, orders: list, reviews, wallet, favourites: favorites.map((f) => f.name), messages: chat };
  });
  on('GET', '/api/invite', 'customer', ({ x }) => growth.invite(x.id));
  on('POST', '/api/invite', 'customer', ({ x, body }) => growth.accept(x.id, body));
  on('PUT', '/api/me', 'customer', async ({ x, body }) => { const name = check.text(body.name, 'your name', { min: 1, max: 60 }); await db.run('UPDATE users SET name = $2 WHERE id = $1', x.id, name); return { name }; });
  on('GET', '/api/notices', 'customer', notices('customer', 'users'));
  on('PUT', '/api/notices/wants', 'customer', async ({ x, body }) => { const w = [body.offers !== false, body.reminders !== false]; await db.run('UPDATE users SET wants_offers = $2, wants_reminders = $3 WHERE id = $1', x.id, ...w); return { offers: w[0], reminders: w[1] }; });
  on('GET', '/api/wallet', 'customer', async ({ x }) => ({ amount: await orders.walletOf(db, x.id), lines: await db.all('SELECT amount, reason, order_id "orderId", at FROM wallet WHERE user_id = $1 ORDER BY id DESC LIMIT 100', x.id) }));
  /** Google Play and Apple ask for this. Bills have to be kept by law, so the orders stay, without the name, the number and the street. */
  on('DELETE', '/api/me', 'customer', async ({ x }) => {
    await db.tx(async (t) => {
      const u = await t.get('SELECT * FROM users WHERE id = $1 FOR UPDATE', x.id);
      if (u.blocked) throw new ApiError(403, 'This account is blocked. Call us to delete it.');
      if (await t.get("SELECT 1 FROM orders WHERE user_id = $1 AND status NOT IN ('delivered','cancelled')", x.id)) throw new ApiError(409, 'You have an order on the way. Delete the account after it is done.');
      const past = await t.get("SELECT count(*) FILTER (WHERE status = 'cancelled' AND fault = 'customer') refused, bool_or(status <> 'cancelled') ordered FROM orders WHERE user_id = $1", x.id), left = await orders.walletOf(t, x.id);
      await t.run('INSERT INTO gone (phone_mac, refused, ordered) VALUES ($1,$2,$3) ON CONFLICT (phone_mac) DO UPDATE SET refused = excluded.refused, ordered = excluded.ordered', await auth.phoneMac(u.phone), u.refused + past.refused, u.ordered || !!past.ordered);
      if (left) await t.run("INSERT INTO wallet (user_id, amount, kind, reason) VALUES ($1,$2,'closed','Account deleted')", x.id, -left);
      for (const w of ['addresses', 'favorites']) await t.run(`DELETE FROM ${w} WHERE user_id = $1`, x.id);
      await t.run("DELETE FROM notices WHERE kind = 'customer' AND person_id = $1", x.id); await t.run("DELETE FROM chat WHERE room = $1 OR (kind = 'customer' AND person_id = $2)", `help:customer:${x.id}`, x.id); await t.run('UPDATE users SET invite_code = NULL WHERE id = $1', x.id);
      await t.run(`UPDATE orders SET note = '', address = jsonb_build_object('name', 'Deleted', 'phone', '', 'line1', '', 'landmark', '', 'label', '', 'area', address->>'area', 'lat', round((address->>'lat')::numeric, 2), 'lng', round((address->>'lng')::numeric, 2)) WHERE user_id = $1`, x.id);
      await t.run("UPDATE issues SET text = '', photo = '', reply = CASE WHEN status = 'open' THEN 'The customer deleted the account' ELSE reply END, closed_at = COALESCE(closed_at, now()), status = 'closed' WHERE user_id = $1", x.id);
      await t.run("UPDATE reviews SET text = '' WHERE user_id = $1", x.id);
      await t.run("UPDATE users SET phone = 'deleted-' || id, name = '', office_note = '' WHERE id = $1", x.id);
    });
    await auth.kick('customer', x.id);
  });
  on('POST', '/api/uploads', 'customer', async (c) => { await redis.limit(`photo:${c.x.id}`, 10, 86400_000, 'Too many photos today. Try again tomorrow.'); return upload(c); });
  on('POST', '/api/orders/:id/bill', 'customer', async ({ x, id }) => { await own('user_id', x, id); return ticket({ kind: 'bill', id }); });
  on('POST', '/api/orders/:id/issue', 'customer', ({ x, id, body }) => orders.complain(x.id, id, body));
  on('GET', '/api/issue-kinds', 'open', async () => ({ kinds: orders.KINDS }));
  const readAddress = (b) => { const at = spot(b); return [check.text(b.label, 'a label', { min: 1, max: 20 }), check.text(b.name, 'a name', { min: 1, max: 60 }), typeof b.phone === 'string' && /^[6-9]\d{9}$/.test(b.phone) ? b.phone : bad('Enter a 10-digit mobile number'), check.text(b.line1, 'the house number and street', { min: 1, max: 120 }), check.text(b.area, 'the area', { min: 1, max: 80 }), check.text(b.landmark, 'Landmark', { max: 80 }), at.lat, at.lng]; };
  on('POST', '/api/addresses', 'customer', async ({ x, body }) => { const a = readAddress(body); return address(await db.tx(async (t) => {
    await t.run('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', x.id);
    if ((await t.get('SELECT count(*) n FROM addresses WHERE user_id = $1', x.id)).n >= 20) bad('You can save at most 20 addresses');
    await t.run("UPDATE users SET name = $2 WHERE id = $1 AND name = ''", x.id, a[1]);
    return t.get('INSERT INTO addresses (user_id, label, name, phone, line1, area, landmark, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', x.id, ...a);
  })); });
  on('PUT', '/api/addresses/:id', 'customer', async ({ x, body, id }) => address(await db.get('UPDATE addresses SET label=$1, name=$2, phone=$3, line1=$4, area=$5, landmark=$6, lat=$7, lng=$8 WHERE id=$9 AND user_id=$10 RETURNING *', ...readAddress(body), id, x.id) ?? missing()));
  on('DELETE', '/api/addresses/:id', 'customer', async ({ x, id }) => { if (!(await db.run('DELETE FROM addresses WHERE id = $1 AND user_id = $2', id, x.id))) missing(); });
  on('PUT', '/api/favorites/:id', 'customer', async ({ x, id }) => { await db.run('INSERT INTO favorites (user_id, restaurant_id) SELECT $1, id FROM restaurants WHERE id = $2 ON CONFLICT DO NOTHING', x.id, id); });
  on('DELETE', '/api/favorites/:id', 'customer', async ({ x, id }) => { await db.run('DELETE FROM favorites WHERE user_id = $1 AND restaurant_id = $2', x.id, id); });
  on('POST', '/api/orders', 'customer', async ({ x, body }) => { await redis.limit(`order:${x.id}`, 30, 600_000); return orders.place(x.id, body); });
  on('GET', '/api/orders', 'customer', async ({ x, q }) => { const rows = await db.all('SELECT id FROM orders WHERE user_id = $1 AND id < $2 ORDER BY id DESC LIMIT 20', x.id, check.num(q.before, Number.MAX_SAFE_INTEGER)); return { orders: await Promise.all(rows.map((r) => orders.read(r.id, 'customer'))), more: rows.length === 20 }; });
  on('GET', '/api/orders/:id', 'customer', async ({ x, id }) => { await own('user_id', x, id); return orders.read(id, 'customer'); });
  on('POST', '/api/orders/:id/cancel', 'customer', async ({ x, id, body }) => { await orders.cancel(id, { customer: x.id }, check.text(body.reason, 'Reason', { max: 200 })); return orders.read(id, 'customer'); });
  on('POST', '/api/orders/:id/review', 'customer', ({ x, id, body }) => orders.review(x.id, id, body));
}
