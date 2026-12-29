import { check } from '../lib/check.js';
import { missing } from '../lib/errors.js';
import { couponOut, saveCoupon } from '../modules/restaurants.js';

/** The restaurant side of the partner app. */
export default function ({ auth, app, on, db, sessions, live, restaurants, orders, money, ticket, own, stepped, notices, upload, ownPaper }) {
  on('GET', '/api/partner/me', 'partner', async ({ x }) => { await sessions.keep(x.hash, 60 * 86400); return restaurants.mine(x.id); });
  on('DELETE', '/api/partner/me', 'partner', async ({ x }) => { await restaurants.leave(x.id); await auth.kick('partner', x.id); });
  on('PUT', '/api/partner/me', 'partner', async ({ x, body }) => { const r = await restaurants.saveMine(x.id, body); if (r.status === 'pending') live.staff('applied', { kind: 'restaurant', name: r.name }); return r; });
  on('POST', '/api/partner/open', 'partner', ({ x, body }) => restaurants.setOpen(x.id, body));
  on('POST', '/api/partner/rush', 'partner', ({ x, body }) => restaurants.setRush(x.id, body));
  on('PATCH', '/api/partner/sections/:id', 'partner', ({ x, id, body }) => restaurants.sectionOn(x.id, id, body.available));
  on('POST', '/api/partner/uploads', 'partner', upload);
  on('POST', '/api/partner/papers', 'partner', ownPaper);
  on('GET', '/api/partner/menu', 'partner', async ({ x }) => ({ sections: await restaurants.menu(x.id) }));
  on('POST', '/api/partner/sections', 'partner', ({ x, body }) => restaurants.saveSection(x.id, null, body));
  on('PUT', '/api/partner/sections/:id', 'partner', ({ x, id, body }) => restaurants.saveSection(x.id, id, body));
  on('POST', '/api/partner/sections/sort', 'partner', ({ x, body }) => restaurants.sortSections(x.id, body));
  on('DELETE', '/api/partner/sections/:id', 'partner', ({ x, id }) => restaurants.removeSection(x.id, id));
  on('POST', '/api/partner/dishes', 'partner', ({ x, body }) => restaurants.saveDish(x.id, null, body));
  on('PUT', '/api/partner/dishes/:id', 'partner', ({ x, id, body }) => restaurants.saveDish(x.id, id, body));
  on('PATCH', '/api/partner/dishes/:id', 'partner', ({ x, id, body }) => restaurants.setAvailable(x.id, id, body.available, body.hours));
  on('POST', '/api/partner/dishes/sort', 'partner', ({ x, body }) => restaurants.sortDishes(x.id, body));
  on('GET', '/api/partner/numbers', 'partner', ({ x }) => restaurants.numbers(x.id));
  on('DELETE', '/api/partner/dishes/:id', 'partner', ({ x, id }) => restaurants.removeDish(x.id, id));
  on('GET', '/api/partner/orders', 'partner', async ({ x, q }) => {
    const rows = q.past === '1' ? await db.all("SELECT id FROM orders WHERE restaurant_id = $1 AND status IN ('picked','delivered','cancelled') AND id < $2 ORDER BY id DESC LIMIT 30", x.id, check.num(q.before, Number.MAX_SAFE_INTEGER)) : await db.all("SELECT id FROM orders WHERE restaurant_id = $1 AND status IN ('placed','accepted','ready') ORDER BY id LIMIT 80", x.id);
    return { orders: await Promise.all(rows.map((r) => orders.read(r.id, 'partner'))) };
  });
  on('POST', '/api/partner/orders/:id/accept', 'partner', stepped(({ x, id, body }) => orders.accept(x.id, id, check.int(body.minutes, 'Cooking time', { min: 5, max: 120 }))));
  on('POST', '/api/partner/orders/:id/more', 'partner', stepped(({ x, id, body }) => orders.moreTime(x.id, id, check.one(body.minutes, [5, 10, 15], 'Choose 5, 10 or 15 minutes'))));
  on('POST', '/api/partner/orders/:id/slip', 'partner', async ({ x, id }) => { await own('restaurant_id', x, id); return ticket({ kind: 'slip', id }); });
  on('POST', '/api/partner/orders/:id/ready', 'partner', stepped(({ x, id }) => orders.ready(x.id, id)));
  on('POST', '/api/partner/orders/:id/reject', 'partner', stepped(({ x, id, body }) => orders.cancel(id, { partner: x.id }, check.text(body.reason, 'a reason', { min: 3, max: 200 }), { soldOut: check.ids(body.soldOut ?? [], 'dishes', 50) })));
  on('GET', '/api/partner/notices', 'partner', notices('partner', 'restaurants'));
  on('GET', '/api/partner/money', 'partner', ({ x }) => money.statement('restaurant', x.id));
  on('GET', '/api/partner/coupons', 'partner', async ({ x }) => ({ coupons: (await db.all('SELECT * FROM coupons WHERE restaurant_id = $1 ORDER BY id DESC', x.id)).map(couponOut) }));
  on('POST', '/api/partner/coupons', 'partner', ({ x, body }) => saveCoupon(db, null, body, x.id));
  on('PUT', '/api/partner/coupons/:id', 'partner', ({ x, id, body }) => saveCoupon(db, id, body, x.id));
  on('GET', '/api/partner/reviews', 'partner', async ({ x }) => ({ reviews: await db.all("SELECT v.order_id id, v.stars, v.text, v.reply, v.at, COALESCE(NULLIF(split_part(u.name, ' ', 1), ''), 'Customer') who FROM reviews v JOIN users u ON u.id = v.user_id WHERE v.restaurant_id = $1 AND NOT v.hidden ORDER BY v.at DESC LIMIT 100", x.id) }));
  on('POST', '/api/partner/reviews/:id', 'partner', async ({ x, id, body }) => { if (!(await db.run('UPDATE reviews SET reply = $3 WHERE order_id = $1 AND restaurant_id = $2', id, x.id, check.text(body.reply, 'Reply', { max: 300 })))) missing(); });
}
