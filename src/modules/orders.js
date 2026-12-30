import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { quote, mustBeOrderable, travelMinutes } from './cart.js';

export const orderNumber = (id) => `JP${1000 + id}`;
export const FAULTS = ['customer', 'restaurant', 'rider', 'platform'];
const OPEN = "('scheduled','placed','accepted','ready','picked')", BUSY = "('accepted','ready','picked')", late = () => new ApiError(409, 'This order has already moved on. Refresh and look again.');
const WRONG = 8, MIN = 60_000, NEAR = 0.3; // degrees, wider than any delivery distance

export function makeOrders({ db, settings, live, growth }) {
  /** One order, with only what this person needs. who: 'customer', 'partner', 'rider' or 'staff'. */
  async function read(id, who, t = db) {
    const o = await t.get(`SELECT o.*, u.name customer, u.phone customer_phone, r.name restaurant, r.phone restaurant_phone, r.image, r.address restaurant_address, r.lat, r.lng, d.name rider, d.phone rider_phone, d.lat rider_lat, d.lng rider_lng, d.stars rider_stars, d.reviews rider_reviews, v.stars, v.text review, v.hidden, v.reply, i.kind issue, i.text issue_text, i.photo issue_photo, i.status issue_status, i.reply issue_reply, i.refund, i.id issue_id, w.name with_name, w.phone with_phone, w.lat with_lat, w.lng with_lng, (SELECT COALESCE(sum(a.amount), 0)::int FROM adjustments a WHERE a.order_id = o.id AND a.restaurant_id IS NOT NULL) kitchen_fix
      FROM orders o JOIN users u ON u.id = o.user_id JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN riders d ON d.id = o.rider_id LEFT JOIN reviews v ON v.order_id = o.id LEFT JOIN issues i ON i.order_id = o.id LEFT JOIN riders w ON w.id = o.food_with WHERE o.id = $1`, id) ?? missing('This order was not found');
    const items = await t.all('SELECT id, dish_id "dishId", name, diet, choices, price, qty, total FROM order_items WHERE order_id = $1 ORDER BY id', id), on = !['delivered', 'cancelled'].includes(o.status), a = o.address;
    const out = {
      id, number: orderNumber(id), status: o.status, items, payment: o.payment, note: o.note, placedAt: o.placed_at, askedAt: o.asked_at, scheduledFor: o.scheduled_for, acceptedAt: o.accepted_at, readyAt: o.ready_at, pickedAt: o.picked_at, deliveredAt: o.delivered_at, etaAt: o.eta_at, prepMinutes: o.prep_minutes, metres: o.metres, cancelReason: o.cancel_reason, cancelledBy: o.cancelled_by,
      restaurant: { id: o.restaurant_id, name: o.restaurant, image: o.image, address: o.restaurant_address, lat: o.lat, lng: o.lng, ...(who !== 'partner' && on ? { phone: o.restaurant_phone } : {}) },
      rider: o.rider_id ? { id: o.rider_id, name: o.rider, rating: o.rider_reviews ? Math.round((o.rider_stars * 10) / o.rider_reviews) / 10 : null, ...(who !== 'rider' && on ? { phone: o.rider_phone, ...(o.rider_lat != null ? { lat: o.rider_lat, lng: o.rider_lng } : {}) } : {}) } : null,
    };
    if (who === 'partner') return { ...out, customer: { name: a.name, area: a.area }, food: o.bill.itemTotal + o.bill.packing, bill: { itemTotal: o.bill.itemTotal, packing: o.bill.packing, commission: o.commission + o.commission_gst, due: o.status === 'cancelled' ? o.kitchen_fix : o.restaurant_due + o.kitchen_fix }, stars: o.hidden ? null : o.stars, review: o.hidden ? null : o.review };
    // the street is only for the rider who carries the order, and only until it is there
    if (who === 'rider') return { ...out, total: o.total, pay: o.rider_pay, cashTaken: o.cash_taken, problem: o.problem, foodWith: on && o.food_with ? { name: o.with_name, phone: o.with_phone, lat: o.with_lat ?? o.lat, lng: o.with_lng ?? o.lng } : null, address: on ? a : { area: a.area, name: a.name }, collect: on ? o.total : 0 };
    const issue = o.issue_id ? { id: o.issue_id, kind: o.issue, text: o.issue_text, photo: o.issue_photo, status: o.issue_status, reply: o.issue_reply, refund: o.refund } : null;
    const full = { ...out, address: a, bill: o.bill, total: o.total, deliveryCode: o.code, stars: o.stars, review: o.review, reply: o.reply, issue, canCancel: canCancel(o) };
    if (who === 'customer') return full;
    return { ...full, customer: { id: o.user_id, name: o.customer, phone: o.customer_phone }, fault: o.fault, problem: o.problem, officeNote: o.office_note, upiRef: o.upi_ref, upiState: o.upi_state, locked: o.wrong_codes >= WRONG, money: { commission: o.commission, commissionGst: o.commission_gst, restaurantDue: o.restaurant_due, riderPay: o.rider_pay, cashTaken: o.cash_taken },
      adjustments: await t.all('SELECT a.amount, a.reason, a.actor, a.at, CASE WHEN a.rider_id IS NULL THEN \'restaurant\' ELSE \'rider\' END side FROM adjustments a WHERE a.order_id = $1 ORDER BY id', id), events: await t.all('SELECT status, actor, at FROM order_events WHERE order_id = $1 ORDER BY id', id) };
  }
  /** Free until the kitchen says yes, and again when the food is very late and nobody has picked it up. */
  const canCancel = (o) => ['scheduled', 'placed'].includes(o.status) || (['accepted', 'ready'].includes(o.status) && Date.now() > new Date(o.eta_at).getTime() + 30 * MIN);

  const SAY = {
    placed: (o) => ['partner', o.restaurant_id, 'New order', `${orderNumber(o.id)}. Say yes or no in time.`], accepted: (o) => ['customer', o.user_id, 'Your food is being made', `${o.restaurant} has started on ${orderNumber(o.id)}.`], picked: (o) => ['customer', o.user_id, 'Your food is on the way', `${o.rider ?? 'The rider'} has picked it up. Keep your code ready.`],
    delivered: (o) => ['customer', o.user_id, 'Delivered. Enjoy your meal!', `How was ${o.restaurant}? Rate your order.`], cancelled: (o) => ['customer', o.user_id, `${orderNumber(o.id)} was cancelled`, o.cancel_reason],
  };
  async function announce(id, { fresh = false } = {}) {
    const o = await db.get('SELECT o.*, r.name restaurant, r.lat, r.lng, d.name rider FROM orders o JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN riders d ON d.id = o.rider_id WHERE o.id = $1', id), news = { id, number: orderNumber(id), status: o.status }, event = fresh ? 'order:new' : 'order';
    live.to('customer', o.user_id, 'order', news); live.staff(event, news);
    if (o.status !== 'scheduled') live.to('partner', o.restaurant_id, event, news);
    if (o.rider_id) live.to('rider', o.rider_id, 'order', news);
    if (!o.rider_id && ['accepted', 'ready', 'cancelled'].includes(o.status)) await callRiders(o.lat, o.lng);
    return o;
  }
  /** Tells free riders near a kitchen to look at the offers again. */
  async function callRiders(lat, lng) {
    for (const r of await db.all(`SELECT id FROM riders d WHERE online AND status = 'live' AND lat BETWEEN $1 - ${NEAR} AND $1 + ${NEAR} AND lng BETWEEN $2 - ${NEAR} AND $2 + ${NEAR} LIMIT 300`, lat, lng)) live.to('rider', r.id, 'offers', {});
  }
  const mark = (t, id, status, actor) => t.run('INSERT INTO order_events (order_id, status, actor) VALUES ($1,$2,$3)', id, status, actor);
  /** more: topic, and where a tap leads. An order always leads to its own page. */
  async function notify(t, kind, person, title, text, orderId = null, actor = 'auto', more = {}) {
    const topic = more.topic ?? (/wallet/.test(title) ? 'wallet' : orderId ? 'order' : 'news'), go = more.go ?? 'none', value = more.value ?? '', image = more.image ?? '';
    await t.run('INSERT INTO notices (kind, person_id, title, text, order_id, actor, topic, go, value, image) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', kind, person, title, text, orderId, actor, topic, go, value, image); if (person) live.to(kind, person, 'notice', { title, text, orderId, topic, go, value, image });
  }

  async function place(userId, body) {
    const key = check.text(body.key, 'Order key', { min: 8, max: 80 }), s = await settings();
    const { id, again } = await db.tx(async (t) => {
      // the same person cannot check out twice at once, and a retry after a lost connection finds the first order
      const u = await t.get('SELECT blocked, refused FROM users WHERE id = $1 FOR UPDATE', userId);
      const old = await t.get('SELECT id FROM orders WHERE user_id = $1 AND idem_key = $2', userId, key);
      if (old) return { id: old.id, again: true };
      if (u.blocked) throw new ApiError(403, 'This account cannot order. Call us for help.');
      if (!body.addressId) bad('Choose a delivery address');
      if ((await t.get(`SELECT count(*) n FROM orders WHERE user_id = $1 AND status IN ${OPEN}`, userId)).n >= 5) throw new ApiError(409, 'You already have five orders on the way');
      check.one(body.payment, s.payments, 'Choose how you want to pay');
      if (body.payment === 'cash' && u.refused + (await t.get("SELECT count(*) n FROM orders WHERE user_id = $1 AND status = 'cancelled' AND fault = 'customer' AND cancelled_at > now() - interval '90 days'", userId)).n >= 2) throw new ApiError(409, 'Two orders were not taken at the door, so cash is switched off for you. Call us for help.');
      const q = await quote(t, s, body, userId, { lock: true });
      mustBeOrderable(q, body.expectedTotal);
      const a = q.address, address = { label: a.label, name: a.name, phone: a.phone, line1: a.line1, area: a.area, landmark: a.landmark, lat: a.lat, lng: a.lng }, m = q.money, b = q.public.bill, when = q.when;
      const o = await t.get(`INSERT INTO orders (user_id, restaurant_id, idem_key, status, address, bill, total, wallet, payment, coupon_id, note, code, metres, prep_minutes, scheduled_for, eta_at, commission, commission_gst, restaurant_due, rider_pay)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
      userId, q.restaurant.id, key, when ? 'scheduled' : 'placed', address, b, b.total, b.wallet, body.payment, q.coupon?.id ?? null, check.text(body.note, 'Note', { max: 300 }), String(crypto.randomInt(1000, 10000)), q.metres, q.restaurant.prep_minutes, when, when ?? eta(q.public.minutes), m.commission, m.commissionGst, m.restaurantDue, m.riderPay);
      for (const l of q.lines) await t.run('INSERT INTO order_items (order_id, dish_id, name, diet, choices, price, qty, total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', o.id, l.dish.id, l.dish.name, l.dish.diet, JSON.stringify(l.choices), l.price, l.qty, l.total);
      if (q.coupon) await t.run('UPDATE coupons SET used = used + 1 WHERE id = $1', q.coupon.id);
      if (b.wallet) await t.run('INSERT INTO wallet (user_id, amount, kind, reason, order_id) VALUES ($1,$2,$3,$4,$5)', userId, -b.wallet, 'use', 'Used for an order', o.id);
      await mark(t, o.id, when ? 'scheduled' : 'placed', 'Customer');
      return { id: o.id };
    });
    if (!again) await announce(id, { fresh: true });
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
    const o = await announce(id, { fresh: status === 'placed' });
    if (SAY[status] && !(status === 'cancelled' && o.cancelled_by === 'customer')) { const [kind, person, title, text] = SAY[status](o); await notify(db, kind, person, title, text, id); }
  }
  const eta = (minutes) => new Date(Date.now() + minutes * MIN), now = () => new Date();

  const accept = (restaurantId, id, minutes) => move(id, 'accepted', 'Restaurant', async (o, t) => {
    if (o.restaurant_id !== restaurantId) missing('This order was not found');
    if (o.status !== 'placed') throw late();
    await t.run('UPDATE restaurants SET missed = 0 WHERE id = $1', restaurantId);
    const ready = eta(minutes + travelMinutes(o.metres));
    return { accepted_at: now(), prep_minutes: minutes, eta_at: o.scheduled_for && o.scheduled_for > ready.getTime() ? new Date(o.scheduled_for) : ready };
  });
  /** The kitchen needs longer than it said. */
  async function moreTime(restaurantId, id, minutes) {
    if (!(await db.run("UPDATE orders SET prep_minutes = prep_minutes + $3::int, eta_at = eta_at + $3::int * interval '1 minute' WHERE id = $1 AND restaurant_id = $2 AND status = 'accepted' AND prep_minutes + $3::int <= 150", id, restaurantId, minutes))) throw late();
    const o = await announce(id); await notify(db, 'customer', o.user_id, 'A little longer', `${o.restaurant} needs ${minutes} more minutes.`, id);
  }
  const ready = (restaurantId, id) => move(id, 'ready', 'Restaurant', (o) => { if (o.restaurant_id !== restaurantId) missing('This order was not found'); if (o.status !== 'accepted') throw late(); return { ready_at: now(), eta_at: eta(travelMinutes(o.metres) + 5) }; });

  /**
   * by: { customer: id }, { partner: id }, { staff: name } or { auto: true }. Once the kitchen has started, somebody carries the loss:
   * a kitchen that is not at fault is paid for the food, and a rider who had picked it up and is not at fault is paid for the ride.
   */
  const cancel = (id, by, reason, { fault, soldOut = [] } = {}) => move(id, 'cancelled', by.staff ?? (by.customer ? 'Customer' : by.partner ? 'Restaurant' : 'Automatic'), async (o, t) => {
    if ((by.customer && o.user_id !== by.customer) || (by.partner && o.restaurant_id !== by.partner)) missing('This order was not found');
    if (by.customer && !canCancel(o) && !['delivered', 'cancelled'].includes(o.status)) throw new ApiError(409, 'The kitchen has started, so this order can no longer be cancelled. Call us for help.');
    if ((by.auto && o.status !== (by.closed ? 'scheduled' : 'placed')) || (by.partner && !['placed', 'accepted'].includes(o.status)) || ['delivered', 'cancelled'].includes(o.status)) throw late();
    const started = BUSY.includes(`'${o.status}'`), blame = !started ? '' : by.staff ? check.one(fault, FAULTS, 'Say whose fault it is, so the right side is paid') : by.partner ? 'restaurant' : 'platform';
    const actor = by.staff ?? 'auto', pay = (side, person, amount, why) => amount && t.run(`INSERT INTO adjustments (order_id, ${side}, amount, reason, actor) VALUES ($1,$2,$3,$4,$5)`, id, person, amount, why, actor);
    // a late order the customer walked away from is only paid when the food was already packed
    if (blame && blame !== 'restaurant' && !(by.customer && o.status === 'accepted')) await pay('restaurant_id', o.restaurant_id, o.restaurant_due, `Food made for cancelled ${orderNumber(id)}`);
    if (blame && blame !== 'rider' && o.status === 'picked') await pay('rider_id', o.rider_id, o.rider_pay - (o.bill.tip ?? 0), `Ride for cancelled ${orderNumber(id)}`);
    // who sends food away at the door loses the coupon and what the wallet paid
    const refused = blame === 'customer';
    if (o.coupon_id && !refused) await t.run('UPDATE coupons SET used = GREATEST(0, used - 1) WHERE id = $1', o.coupon_id);
    if (o.wallet && !refused) await t.run('INSERT INTO wallet (user_id, amount, kind, reason, order_id, actor) VALUES ($1,$2,$3,$4,$5,$6)', o.user_id, o.wallet, 'back', 'Back from a cancelled order', id, actor);
    if (soldOut.length && await t.run('UPDATE dishes SET available = false WHERE id = ANY($1) AND restaurant_id = $2', soldOut, o.restaurant_id) !== soldOut.length) missing('A dish was not found');
    if (by.auto && !by.closed) {
      // a kitchen that misses three in a row is probably not there
      const r = await t.get('UPDATE restaurants SET missed = missed + 1, open = open AND missed < 2 WHERE id = $1 RETURNING missed', o.restaurant_id);
      if (r.missed === 3) await notify(t, 'partner', o.restaurant_id, 'We closed your restaurant for now', 'Three orders in a row were not answered. Open again when you are ready.');
    }
    if (o.rider_id) await notify(t, 'rider', o.rider_id, `${orderNumber(id)} was cancelled`, `${reason}.${o.status === 'picked' ? ' Call the office about the food.' : ''}`, id);
    return { cancel_reason: reason, cancelled_at: now(), fault: blame, cancelled_by: by.customer ? 'customer' : by.partner ? 'restaurant' : by.staff ? 'office' : by.closed ? 'restaurant' : 'nobody answered' };
  });

  // ------- riders -------
  /** Orders without a rider that this rider may take, the nearest kitchen first. The door is only shown to about a kilometre until the order is theirs. */
  async function offers(riderId) {
    const s = await settings(), me = await db.get("SELECT * FROM riders WHERE id = $1 AND status = 'live' AND online", riderId);
    if (!me || me.lat == null || await db.get(`SELECT 1 FROM orders WHERE rider_id = $1 AND status IN ${BUSY}`, riderId)) return [];
    const cash = await cashOf(db, riderId);
    return (await db.all(`SELECT * FROM (SELECT o.id, o.metres, o.rider_pay pay, o.payment, o.total, o.status, o.address->>'area' area, r.name restaurant, r.area restaurant_area, r.lat, r.lng, round((o.address->>'lat')::numeric, 2)::float to_lat, round((o.address->>'lng')::numeric, 2)::float to_lng, o.accepted_at + o.prep_minutes * interval '1 minute' ready_by, metres($2, $3, r.lat, r.lng) away
      FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status IN ('accepted','ready') AND o.rider_id IS NULL AND NOT EXISTS (SELECT 1 FROM declined d WHERE d.order_id = o.id AND d.rider_id = $1)) x WHERE away <= $4 AND (payment <> 'cash' OR $5::int < $6::int) ORDER BY away, id LIMIT 10`, riderId, me.lat, me.lng, s.maxKm * 1000, cash, s.riderCashLimit))
      .map((o) => ({ id: o.id, number: orderNumber(o.id), metres: o.metres, pay: o.pay, payment: o.payment, total: o.total, ready: o.status === 'ready', readyBy: o.ready_by, area: o.area, restaurant: o.restaurant, restaurantArea: o.restaurant_area, lat: o.lat, lng: o.lng, toLat: o.to_lat, toLng: o.to_lng, away: o.away }));
  }
  const cashOf = async (t, riderId) => (await t.get("SELECT COALESCE(sum(cash_taken), 0)::int n FROM orders WHERE rider_id = $1 AND rider_payout IS NULL AND status = 'delivered'", riderId)).n;

  /** The first rider to say yes gets the order. staff may give it to anyone who is free, also after a breakdown on the way. */
  async function assign(id, riderId, actor, payFirst = 0) {
    const s = await settings(), before = await db.tx(async (t) => {
      const d = await t.get("SELECT * FROM riders WHERE id = $1 AND status = 'live' FOR UPDATE", riderId) ?? missing('This rider was not found');
      const o = await t.get('SELECT * FROM orders WHERE id = $1 FOR UPDATE', id) ?? missing('This order was not found');
      if (!['accepted', 'ready', ...(actor ? ['picked'] : [])].includes(o.status)) throw late();
      if (!actor && o.rider_id && o.rider_id !== riderId) throw new ApiError(409, 'Another rider has taken this order');
      if (o.rider_id === riderId) return null;
      if (!actor && !d.online) throw new ApiError(409, 'Go online first');
      if (await t.get(`SELECT 1 FROM orders WHERE rider_id = $1 AND status IN ${BUSY}`, riderId)) throw new ApiError(409, actor ? `${d.name} is already on another order` : 'Finish the order you have first');
      if (!actor && o.payment === 'cash' && await cashOf(t, riderId) >= s.riderCashLimit) throw new ApiError(409, 'You hold too much cash. Hand it in first.');
      await t.run("UPDATE orders SET rider_id = $2, problem = '', wrong_codes = 0 WHERE id = $1", id, riderId);
      if (payFirst && o.rider_id && o.status === 'picked') await t.run('INSERT INTO adjustments (order_id, rider_id, amount, reason, actor) VALUES ($1,$2,$3,$4,$5)', id, o.rider_id, Math.min(payFirst, o.rider_pay), `Part of the ride for ${orderNumber(id)}`, actor);
      await mark(t, id, 'rider', actor ? `${actor}: ${d.name}` : d.name);
      if (o.status === 'picked') await t.run('UPDATE orders SET food_with = $2 WHERE id = $1', id, o.rider_id);
      if (actor && o.rider_id) await notify(t, 'rider', o.rider_id, `${orderNumber(id)} went to ${d.name}`, o.status === 'picked' ? 'Wait with the food until they come.' : 'The office gave it to another rider.', id);
      if (actor) await notify(t, 'rider', riderId, `${orderNumber(id)} is yours`, o.status === 'picked' ? 'Collect the food from the other rider first.' : 'The office gave you this order.', id);
      return o.rider_id;
    });
    if (before) live.to('rider', before, 'order', { id });
    const o = await announce(id); await callRiders(o.lat, o.lng);
  }
  const mineAs = (o, riderId) => { if (o.rider_id !== riderId) missing('This order is not yours'); };
  /** Before the pick-up a rider may give an order back; after it, only the office can move it. */
  async function release(riderId, id, reason, actor) {
    await db.tx(async (t) => {
      const o = await t.get('SELECT * FROM orders WHERE id = $1 FOR UPDATE', id) ?? missing('This order was not found');
      if (actor ? !o.rider_id : false) throw late();
      if (!actor) mineAs(o, riderId);
      if (!['accepted', 'ready'].includes(o.status)) throw new ApiError(409, 'The food is already with the rider');
      await t.run('UPDATE orders SET rider_id = NULL WHERE id = $1', id);
      await t.run('INSERT INTO declined (order_id, rider_id) SELECT id, $2 FROM orders WHERE id = $1 ON CONFLICT DO NOTHING', id, o.rider_id);
      await mark(t, id, 'released', `${actor ?? 'Rider'}: ${reason}`);
      live.to('rider', o.rider_id, 'order', { id });
    });
    await announce(id);
  }
  async function problem(riderId, id, text) {
    if (!(await db.run(`UPDATE orders SET problem = $3 WHERE id = $1 AND rider_id = $2 AND status IN ${BUSY}`, id, riderId, text))) missing('This order is not yours');
    await mark(db, id, 'problem', text); live.staff('problem', { id, number: orderNumber(id), text }); await announce(id);
  }
  /** The second rider has taken the food over from the first. */
  async function collected(riderId, id) { if (!(await db.run('UPDATE orders SET food_with = NULL WHERE id = $1 AND rider_id = $2', id, riderId))) missing('This order is not yours'); await mark(db, id, 'collected', 'Rider'); await announce(id); }
  async function handled(id) { if (!(await db.run("UPDATE orders SET problem = '' WHERE id = $1 AND problem <> ''", id))) throw late(); await announce(id); }
  const pick = (riderId, id) => move(id, 'picked', 'Rider', (o) => {
    mineAs(o, riderId);
    if (o.status === 'accepted') throw new ApiError(409, 'The food is not ready yet. The restaurant marks it ready first.');
    if (o.status !== 'ready') throw late();
    return { picked_at: now(), eta_at: eta(travelMinutes(o.metres)) };
  });
  /** UPI counts as money the rider holds until the office has found it in the bank, so nobody can keep cash and call it UPI. */
  async function deliver(riderId, id, { code, paid, ref }) {
    const s = await settings(), upi = check.one(paid, ['cash', 'upi'], 'Say how the customer paid') === 'upi';
    if (upi && !(s.payments.includes('upi_on_delivery') && s.upiId)) bad('UPI is switched off. Take cash.');
    const mine = await db.get('SELECT rider_id, code, total, status, wrong_codes FROM orders WHERE id = $1', id) ?? missing('This order was not found'); mineAs(mine, riderId);
    if (mine.status !== 'picked') throw late();
    // counted before the answer is given, so guessing on in many requests at once does not help
    const { wrong_codes: tries } = await db.get('UPDATE orders SET wrong_codes = wrong_codes + 1 WHERE id = $1 RETURNING wrong_codes', id);
    if (tries > WRONG) { if (tries === WRONG + 1) await problem(riderId, id, 'Too many wrong delivery codes'); throw new ApiError(429, 'Too many wrong codes. Call the office.'); }
    if (code !== mine.code) bad('That code is not right. Ask the customer for the 4-digit code in their app.');
    const upiRef = upi && mine.total ? check.text(ref, 'UPI reference', { max: 40 }).replace(/\s/g, '') : '';
    if (upi && mine.total && !/^\d{12}$/.test(upiRef)) { await unlock(id, 1); bad('Type the 12-digit UPI reference from the customer\'s phone'); }
    let tell = [];
    await move(id, 'delivered', 'Rider', async (o, t) => {
      mineAs(o, riderId);
      if (o.status !== 'picked') throw late();
      tell = await growth.delivered(t, o);
      await t.run('UPDATE restaurants SET sold = sold + 1 WHERE id = $1', o.restaurant_id);
      await t.run('UPDATE dishes d SET sold = sold + x.n FROM (SELECT dish_id, sum(qty)::int n FROM order_items WHERE order_id = $1 GROUP BY 1) x WHERE d.id = x.dish_id', id);
      return { delivered_at: now(), cash_taken: o.total, upi_ref: upiRef, upi_state: upiRef ? 'open' : '' };
    }).catch(async (e) => { if (e.code === '23505') { await unlock(id, 1); bad('This UPI reference was already used for another order'); } throw e; });
    for (const [kind, person, title, text] of tell) await notify(db, kind, person, title, text, id);
  }
  /** The right code with something else missing does not count as a guess; the office can also clear the count. */
  async function unlock(id, by) { if (!(await db.run('UPDATE orders SET wrong_codes = GREATEST(0, wrong_codes - $2::int) WHERE id = $1', id, by ?? 1_000_000))) missing('This order was not found'); }
  /** The office found the UPI payment, or did not. */
  async function confirmUpi(id, ok) {
    if (!(await db.run(`UPDATE orders SET ${ok ? "cash_taken = 0, upi_state = 'found'" : "upi_state = 'missing'"} WHERE id = $1 AND upi_state = 'open' AND rider_payout IS NULL AND status = 'delivered'`, id))) throw late();
    const o = await db.get('SELECT rider_id FROM orders WHERE id = $1', id); live.to('rider', o.rider_id, 'money', {});
  }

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

  // ------- complaints and wallet -------
  const KINDS = ['Something is missing', 'Wrong food', 'Bad taste or quality', 'Spilled or damaged', 'Very late', 'Rider behaviour', 'Something else'];
  async function complain(userId, id, body) {
    const o = await db.get("SELECT * FROM orders WHERE id = $1 AND user_id = $2 AND status = 'delivered'", id, userId) ?? bad('You can report a problem after the delivery');
    if (o.delivered_at < Date.now() - 48 * 60 * MIN) bad('A problem can be reported for two days after the delivery');
    const made = await db.run('INSERT INTO issues (order_id, user_id, kind, text, photo) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', id, userId, check.one(body.kind, KINDS, 'Choose what went wrong'), check.text(body.text, 'What happened', { max: 500 }), check.image(body.photo));
    if (!made) bad('You have already reported this order. We will answer soon.');
    live.staff('issue', { id, number: orderNumber(id), kind: body.kind }); return read(id, 'customer');
  }
  /** Answers a complaint. Money goes to the wallet, and can be taken from the side that caused it. */
  async function settleIssue(issueId, body, actor) {
    const refund = check.int(body.refund ?? 0, 'Refund', { max: 100000 }), from = check.one(body.from ?? 'platform', ['platform', 'restaurant', 'rider'], 'Choose who pays'), reply = check.text(body.reply, 'an answer for the customer', { min: 3, max: 400 });
    return db.tx(async (t) => {
      const i = await t.get("SELECT i.*, o.restaurant_id, o.rider_id, o.total, o.wallet, u.phone FROM issues i JOIN orders o ON o.id = i.order_id JOIN users u ON u.id = i.user_id WHERE i.id = $1 FOR UPDATE OF i", issueId) ?? missing();
      if (i.status !== 'open') throw late();
      if (refund && i.phone.startsWith('deleted-')) bad('This account was deleted, so there is no wallet');
      if (refund > i.total + i.wallet) bad(`The customer paid only ₹${i.total + i.wallet}`);
      await t.run("UPDATE issues SET status = 'closed', reply = $2, refund = $3, closed_by = $4, closed_at = now() WHERE id = $1", issueId, reply, refund, actor);
      if (refund) {
        await t.run('INSERT INTO wallet (user_id, amount, kind, reason, order_id, actor) VALUES ($1,$2,$3,$4,$5,$6)', i.user_id, refund, 'refund', `Refund for ${orderNumber(i.order_id)}`, i.order_id, actor);
        if (from !== 'platform') await t.run(`INSERT INTO adjustments (order_id, ${from}_id, amount, reason, actor) VALUES ($1,$2,$3,$4,$5)`, i.order_id, i[`${from}_id`], -refund, `${i.kind}, ${orderNumber(i.order_id)}`, actor);
      }
      await notify(t, 'customer', i.user_id, refund ? `₹${refund} is in your wallet` : 'We answered you', reply, i.order_id, actor);
      return { orderId: i.order_id, refund };
    });
  }
  const walletOf = async (t, userId) => (await t.get('SELECT COALESCE(sum(amount), 0)::int n FROM wallet WHERE user_id = $1', userId)).n;

  /** Runs every 15 seconds: nobody waits for food that is not coming, and nothing gets stuck unseen. */
  const sweep = () => db.tx(async (lock) => { if ((await lock.get('SELECT pg_try_advisory_xact_lock(727010) ok')).ok) await sweepNow(); });
  async function sweepNow() {
    // one bad order must not stop the others
    const s = await settings(), skip = (e) => { if (!(e instanceof ApiError)) console.error('Sweep:', e.message); };
    // orders for later go to the kitchen in time to cook and ride
    for (const { id } of await db.all(`SELECT id FROM orders WHERE status = 'scheduled' AND scheduled_for - (prep_minutes + 15 + metres * 0.0035) * interval '1 minute' < now() LIMIT 50`)) {
      const x = await db.get(`SELECT is_open(r) open, NOT EXISTS (SELECT 1 FROM order_items i JOIN dishes d ON d.id = i.dish_id WHERE i.order_id = o.id AND (NOT d.available OR d.deleted_at IS NOT NULL)) have FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.id = $1`, id);
      if (!s.open || !x.open || !x.have) await cancel(id, { auto: true, closed: true }, x.have ? 'The restaurant is closed today' : 'Something you ordered is sold out today').catch(skip);
      else await move(id, 'placed', 'Automatic', (o) => { if (o.status !== 'scheduled') throw late(); return { asked_at: now() }; }).catch(skip);
    }
    for (const { id } of await db.all("SELECT id FROM orders WHERE status = 'placed' AND asked_at < now() - $1 * interval '1 minute' LIMIT 50", s.acceptMinutes)) await cancel(id, { auto: true }, 'The restaurant did not answer in time').catch(skip);
    // ring again, in case the first ring was lost
    for (const o of await db.all("SELECT id, restaurant_id FROM orders WHERE status = 'placed' AND asked_at < now() - interval '20 seconds' LIMIT 200")) live.to('partner', o.restaurant_id, 'order:new', { id: o.id, number: orderNumber(o.id), status: 'placed' });
    // a phone that has been silent for ten minutes is not working
    for (const { id } of await db.all(`UPDATE riders d SET online = false WHERE online AND seen_at < now() - interval '10 minutes' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = d.id AND o.status IN ${BUSY}) RETURNING id`)) live.to('rider', id, 'me', {});
    for (const r of await db.all("SELECT DISTINCT r.lat, r.lng FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status IN ('accepted','ready') AND o.rider_id IS NULL LIMIT 100")) await callRiders(r.lat, r.lng);
  }
  /** Orders a person has to look at, with the reason. */
  const attention = async () => (await db.all(`SELECT o.id, o.status, r.name restaurant, d.name rider, o.eta_at, CASE WHEN o.problem <> '' THEN 'Rider: ' || o.problem WHEN o.status = 'picked' AND d.seen_at < now() - interval '5 minutes' THEN 'The rider''s phone is silent' WHEN o.status = 'picked' THEN 'On the road for too long' WHEN o.rider_id IS NULL THEN 'No rider takes it' ELSE 'The kitchen is late' END why, o.problem <> '' problem
    FROM orders o JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN riders d ON d.id = o.rider_id WHERE o.status IN ${BUSY} AND (o.problem <> '' OR (o.rider_id IS NULL AND o.accepted_at < now() - interval '5 minutes') OR (o.status = 'accepted' AND o.accepted_at + (o.prep_minutes + 10) * interval '1 minute' < now()) OR (o.status = 'picked' AND (o.eta_at < now() - interval '15 minutes' OR d.seen_at < now() - interval '5 minutes'))) ORDER BY (o.problem <> '') DESC, (o.status = 'picked') DESC, o.id LIMIT 30`)).map((o) => ({ ...o, number: orderNumber(o.id) }));

  return { read, place, accept, moreTime, ready, cancel, offers, assign, release, problem, handled, collected, pick, deliver, unlock, confirmUpi, review, complain, settleIssue, walletOf, notify, sweep, cashOf, attention, KINDS };
}
