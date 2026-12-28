import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { quote, mustBeOrderable, travelMinutes } from './cart.js';

export const orderNumber = (id) => `JP${1000 + id}`;
const OPEN = "('placed','accepted','ready','picked')", late = () => new ApiError(409, 'This order has already moved on. Refresh and look again.');

export function makeOrders({ db, settings, live }) {
  /** One order, with only what this person needs. who: 'customer', 'partner', 'rider' or 'staff'. */
  async function read(id, who, t = db) {
    const o = await t.get(`SELECT o.*, u.name customer, u.phone customer_phone, r.name restaurant, r.phone restaurant_phone, r.image, r.address restaurant_address, r.lat, r.lng, d.name rider, d.phone rider_phone, d.lat rider_lat, d.lng rider_lng, d.seen_at, v.stars, v.text review
      FROM orders o JOIN users u ON u.id = o.user_id JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN riders d ON d.id = o.rider_id LEFT JOIN reviews v ON v.order_id = o.id WHERE o.id = $1`, id) ?? missing('This order was not found');
    const items = await t.all('SELECT id, dish_id "dishId", name, diet, choices, price, qty, total FROM order_items WHERE order_id = $1 ORDER BY id', id), on = !['delivered', 'cancelled'].includes(o.status), a = o.address;
    const out = {
      id, number: orderNumber(id), status: o.status, items, payment: o.payment, note: o.note, placedAt: o.placed_at, acceptedAt: o.accepted_at, readyAt: o.ready_at, pickedAt: o.picked_at, deliveredAt: o.delivered_at, etaAt: o.eta_at, prepMinutes: o.prep_minutes, metres: o.metres, cancelReason: o.cancel_reason, cancelledBy: o.cancelled_by,
      restaurant: { id: o.restaurant_id, name: o.restaurant, image: o.image, address: o.restaurant_address, lat: o.lat, lng: o.lng, ...(who !== 'partner' && on ? { phone: o.restaurant_phone } : {}) },
      rider: o.rider_id ? { id: o.rider_id, name: o.rider, ...(who !== 'rider' && on ? { phone: o.rider_phone, ...(o.rider_lat != null ? { lat: o.rider_lat, lng: o.rider_lng } : {}) } : {}) } : null,
    };
    if (who === 'partner') return { ...out, customer: { name: a.name, area: a.area }, food: o.bill.itemTotal + o.bill.packing, bill: { itemTotal: o.bill.itemTotal, packing: o.bill.packing, commission: o.commission + o.commission_gst, due: o.restaurant_due }, stars: o.stars, review: o.review };
    // the street is only for the rider who carries the order, and only until it is there
    if (who === 'rider') return { ...out, total: o.total, pay: o.rider_pay, cashTaken: o.cash_taken, address: on ? a : { area: a.area, name: a.name }, collect: on ? o.total : 0 };
    const full = { ...out, address: a, bill: o.bill, total: o.total, deliveryCode: o.code, stars: o.stars, review: o.review };
    if (who === 'customer') return full;
    return { ...full, customer: { id: o.user_id, name: o.customer, phone: o.customer_phone }, money: { commission: o.commission, commissionGst: o.commission_gst, restaurantDue: o.restaurant_due, riderPay: o.rider_pay, cashTaken: o.cash_taken }, events: await t.all('SELECT status, actor, at FROM order_events WHERE order_id = $1 ORDER BY id', id) };
  }

  async function announce(id, event = 'order') {
    const o = await db.get('SELECT user_id, restaurant_id, rider_id, status FROM orders WHERE id = $1', id), news = { id, number: orderNumber(id), status: o.status };
    live.to('customer', o.user_id, 'order', news); live.to('partner', o.restaurant_id, event, news); live.staff(event, news);
    if (o.rider_id) live.to('rider', o.rider_id, 'order', news);
    if (['accepted', 'ready'].includes(o.status) && !o.rider_id) live.riders('offers', {});
  }
  const mark = (t, id, status, actor) => t.run('INSERT INTO order_events (order_id, status, actor) VALUES ($1,$2,$3)', id, status, actor);

  async function place(userId, body) {
    const key = check.text(body.key, 'Order key', { min: 8, max: 80 }), s = await settings();
    const { id, again } = await db.tx(async (t) => {
      // the same person cannot check out twice at once, and a retry after a lost connection finds the first order
      await t.run('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', userId);
      const old = await t.get('SELECT id FROM orders WHERE user_id = $1 AND idem_key = $2', userId, key);
      if (old) return { id: old.id, again: true };
      if (!body.addressId) bad('Choose a delivery address');
      if ((await t.get(`SELECT count(*) n FROM orders WHERE user_id = $1 AND status IN ${OPEN}`, userId)).n >= 5) throw new ApiError(409, 'You already have five orders on the way');
      check.one(body.payment, s.payments, 'Choose how you want to pay');
      const q = await quote(t, s, body, userId, { lock: true });
      mustBeOrderable(q, body.expectedTotal);
      const a = q.address, address = { label: a.label, name: a.name, phone: a.phone, line1: a.line1, area: a.area, landmark: a.landmark, lat: a.lat, lng: a.lng }, m = q.money;
      const o = await t.get(`INSERT INTO orders (user_id, restaurant_id, idem_key, address, bill, total, payment, coupon_id, note, code, metres, prep_minutes, eta_at, commission, commission_gst, restaurant_due, rider_pay)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() + $13 * interval '1 minute', $14,$15,$16,$17) RETURNING id`,
      userId, q.restaurant.id, key, address, q.public.bill, q.public.bill.total, body.payment, q.coupon?.id ?? null, check.text(body.note, 'Note', { max: 200 }), String(crypto.randomInt(1000, 10000)), q.metres, q.restaurant.prep_minutes, q.public.minutes, m.commission, m.commissionGst, m.restaurantDue, m.riderPay);
      for (const l of q.lines) await t.run('INSERT INTO order_items (order_id, dish_id, name, diet, choices, price, qty, total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', o.id, l.dish.id, l.dish.name, l.dish.diet, JSON.stringify(l.choices), l.price, l.qty, l.total);
      if (q.coupon) await t.run('UPDATE coupons SET used = used + 1 WHERE id = $1', q.coupon.id);
      await mark(t, o.id, 'placed', 'Customer');
      return { id: o.id };
    });
    if (!again) await announce(id, 'order:new');
    return read(id, 'customer');
  }

  /** Moves an order inside one locked transaction. fn gets the row and returns the columns to change. */
  async function move(id, status, actor, fn) {
    await db.tx(async (t) => {
      const o = await t.get('SELECT * FROM orders WHERE id = $1 FOR UPDATE', id) ?? missing('This order was not found');
      const set = { ...(await fn(o, t)), status }, keys = Object.keys(set);
      await t.run(`UPDATE orders SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, id, ...Object.values(set));
      await mark(t, id, status, actor);
    });
    await announce(id);
  }
  const eta = (minutes) => new Date(Date.now() + minutes * 60_000), now = () => new Date();

  const accept = (restaurantId, id, minutes) => move(id, 'accepted', 'Restaurant', (o) => {
    if (o.restaurant_id !== restaurantId) missing('This order was not found');
    if (o.status !== 'placed') throw late();
    return { accepted_at: now(), prep_minutes: minutes, eta_at: eta(minutes + travelMinutes(o.metres)) };
  });
  const ready = (restaurantId, id) => move(id, 'ready', 'Restaurant', (o) => { if (o.restaurant_id !== restaurantId) missing('This order was not found'); if (o.status !== 'accepted') throw late(); return { ready_at: now(), eta_at: eta(travelMinutes(o.metres) + 5) }; });

  /** by: { customer: id }, { partner: id }, { staff: name } or { auto: true } */
  const cancel = (id, by, reason) => move(id, 'cancelled', by.staff ?? (by.customer ? 'Customer' : by.partner ? 'Restaurant' : 'Nobody answered'), async (o, t) => {
    if ((by.customer && o.user_id !== by.customer) || (by.partner && o.restaurant_id !== by.partner)) missing('This order was not found');
    if (by.customer && o.status !== 'placed') throw new ApiError(409, 'The kitchen has started, so this order can no longer be cancelled. Call us for help.');
    if ((by.auto && o.status !== 'placed') || (by.partner && !['placed', 'accepted'].includes(o.status)) || ['delivered', 'cancelled'].includes(o.status)) throw late();
    if (o.coupon_id) await t.run('UPDATE coupons SET used = GREATEST(0, used - 1) WHERE id = $1', o.coupon_id);
    return { cancel_reason: reason, cancelled_by: by.customer ? 'customer' : by.partner ? 'restaurant' : by.staff ? 'office' : 'nobody answered' };
  });

  // ------- riders -------
  /** Orders without a rider that this rider may take, the nearest kitchen first. */
  async function offers(riderId) {
    const s = await settings(), me = await db.get("SELECT * FROM riders WHERE id = $1 AND status = 'live' AND online", riderId);
    if (!me || me.lat == null || await db.get("SELECT 1 FROM orders WHERE rider_id = $1 AND status IN ('accepted','ready','picked')", riderId)) return [];
    const cash = await cashOf(db, riderId);
    return (await db.all(`SELECT * FROM (SELECT o.id, o.metres, o.rider_pay pay, o.payment, o.total, o.status, o.address->>'area' area, r.name restaurant, r.area restaurant_area, r.lat, r.lng, (o.address->>'lat')::float to_lat, (o.address->>'lng')::float to_lng, o.accepted_at + o.prep_minutes * interval '1 minute' ready_by, metres($2, $3, r.lat, r.lng) away
      FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status IN ('accepted','ready') AND o.rider_id IS NULL AND NOT EXISTS (SELECT 1 FROM declined d WHERE d.order_id = o.id AND d.rider_id = $1)) x WHERE away <= $4 AND (payment <> 'cash' OR $5::int < $6::int) ORDER BY away, id LIMIT 10`, riderId, me.lat, me.lng, s.maxKm * 1000, cash, s.riderCashLimit))
      .map((o) => ({ id: o.id, number: orderNumber(o.id), metres: o.metres, pay: o.pay, payment: o.payment, total: o.total, ready: o.status === 'ready', readyBy: o.ready_by, area: o.area, restaurant: o.restaurant, restaurantArea: o.restaurant_area, lat: o.lat, lng: o.lng, toLat: o.to_lat, toLng: o.to_lng, away: o.away }));
  }
  const cashOf = async (t, riderId) => (await t.get("SELECT COALESCE(sum(cash_taken), 0)::int n FROM orders WHERE rider_id = $1 AND rider_payout IS NULL AND status = 'delivered'", riderId)).n;

  /** The first rider to say yes gets the order. staff may give it to anyone who is free. */
  async function assign(id, riderId, actor) {
    const s = await settings(), before = await db.tx(async (t) => {
      const d = await t.get("SELECT * FROM riders WHERE id = $1 AND status = 'live' FOR UPDATE", riderId) ?? missing('This rider was not found');
      const o = await t.get('SELECT * FROM orders WHERE id = $1 FOR UPDATE', id) ?? missing('This order was not found');
      if (!['accepted', 'ready'].includes(o.status)) throw late();
      if (!actor && o.rider_id && o.rider_id !== riderId) throw new ApiError(409, 'Another rider has taken this order');
      if (o.rider_id === riderId) return null;
      if (!actor && !d.online) throw new ApiError(409, 'Go online first');
      if (await t.get("SELECT 1 FROM orders WHERE rider_id = $1 AND status IN ('accepted','ready','picked')", riderId)) throw new ApiError(409, actor ? `${d.name} is already on another order` : 'Finish the order you have first');
      if (!actor && o.payment === 'cash' && await cashOf(t, riderId) >= s.riderCashLimit) throw new ApiError(409, 'You hold too much cash. Hand it in first.');
      await t.run('UPDATE orders SET rider_id = $2 WHERE id = $1', id, riderId);
      await mark(t, id, 'rider', actor ? `${actor}: ${d.name}` : d.name);
      return o.rider_id;
    });
    if (before) live.to('rider', before, 'order', { id });
    live.riders('offers', {});
    await announce(id);
  }
  const mineAs = (o, riderId) => { if (o.rider_id !== riderId) missing('This order is not yours'); };
  const pick = (riderId, id) => move(id, 'picked', 'Rider', (o) => {
    mineAs(o, riderId);
    if (o.status === 'accepted') throw new ApiError(409, 'The food is not ready yet. The restaurant marks it ready first.');
    if (o.status !== 'ready') throw late();
    return { picked_at: now(), eta_at: eta(travelMinutes(o.metres)) };
  });
  const deliver = (riderId, id, code, paid) => move(id, 'delivered', 'Rider', async (o, t) => {
    mineAs(o, riderId);
    if (o.status !== 'picked') throw late();
    if (code !== o.code) bad('That code is not right. Ask the customer for the 4-digit code in their app.');
    await t.run('UPDATE restaurants SET sold = sold + 1 WHERE id = $1', o.restaurant_id);
    await t.run('UPDATE dishes d SET sold = sold + x.n FROM (SELECT dish_id, sum(qty)::int n FROM order_items WHERE order_id = $1 GROUP BY 1) x WHERE d.id = x.dish_id', id);
    return { delivered_at: now(), cash_taken: check.one(paid, ['cash', 'upi'], 'Say how the customer paid') === 'cash' ? o.total : 0 };
  });

  async function review(userId, id, body) {
    const stars = check.int(body.stars, 'Stars', { min: 1, max: 5 }), rider = body.riderStars == null ? null : check.int(body.riderStars, 'Stars', { min: 1, max: 5 }), text = check.text(body.text, 'Review', { max: 500 });
    await db.tx(async (t) => {
      const o = await t.get("SELECT * FROM orders WHERE id = $1 AND user_id = $2 AND status = 'delivered' FOR UPDATE", id, userId) ?? bad('You can rate an order after it is delivered');
      if (!(await t.run('INSERT INTO reviews (order_id, restaurant_id, user_id, stars, rider_stars, text) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING', id, o.restaurant_id, userId, stars, rider, text))) bad('You have already rated this order');
      await t.run('UPDATE restaurants SET stars = stars + $2, reviews = reviews + 1 WHERE id = $1', o.restaurant_id, stars);
      if (rider && o.rider_id) await t.run('UPDATE riders SET stars = stars + $2, reviews = reviews + 1 WHERE id = $1', o.rider_id, rider);
    });
    return read(id, 'customer');
  }

  /** Orders no kitchen answered in time are cancelled, so nobody waits for food that is not coming. */
  async function sweep() {
    const s = await settings();
    for (const { id } of await db.all("SELECT id FROM orders WHERE status = 'placed' AND placed_at < now() - $1 * interval '1 minute' LIMIT 50", s.acceptMinutes)) {
      await cancel(id, { auto: true }, 'The restaurant did not answer in time').catch((e) => { if (!(e instanceof ApiError)) throw e; });
    }
  }
  return { read, place, accept, ready, cancel, offers, assign, pick, deliver, review, sweep, cashOf };
}
