import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { taken } from '../infra/db.js';
import { box, DAY, metres as between, openAt } from '../lib/time.js';
import { quote, mustBeOrderable, travelMinutes } from './cart.js';

export const orderNumber = (id) => `JP${1000 + id}`;
export const FAULTS = ['customer', 'restaurant', 'rider', 'platform'];
export const OPEN = ['scheduled', 'placed', 'accepted', 'ready', 'picked'], BUSY = ['accepted', 'ready', 'picked'];
const late = () => new ApiError(409, 'This order has already moved on. Refresh and look again.');
const WRONG = 8, MIN = 60_000;

export function makeOrders({ db, settings, live, growth }) {
  /** One order, with only what this person needs. who: 'customer', 'partner', 'rider' or 'staff'. */
  async function read(id, who, t = db) {
    const o = await t.one('orders', { id }) ?? missing('This order was not found'), pick = (col, key, ...f) => (key ? t.one(col, { id: key }, { project: Object.fromEntries(f.map((k) => [k, 1])) }) : null);
    // a transaction takes its steps one after the other, so this does it too
    const u = who === 'staff' ? await pick('users', o.user_id, 'name', 'phone') : null, r = await pick('restaurants', o.restaurant_id, 'name', 'phone', 'image', 'address', 'lat', 'lng'), d = await pick('riders', o.rider_id, 'name', 'phone', 'lat', 'lng', 'stars', 'reviews'), w = who === 'rider' ? await pick('riders', o.food_with, 'name', 'phone', 'lat', 'lng') : null;
    const v = who === 'rider' ? null : await t.one('reviews', { id }), i = ['customer', 'staff'].includes(who) ? await t.one('issues', { order_id: id }) : null, fixes = ['partner', 'staff'].includes(who) ? await t.list('adjustments', { order_id: id }, { sort: { id: 1 } }) : [];
    const kitchenFix = fixes.reduce((n, a) => n + (a.restaurant_id ? a.amount : 0), 0), items = o.items, on = !['delivered', 'cancelled'].includes(o.status), a = o.address;
    const out = {
      id, number: orderNumber(id), status: o.status, items, payment: o.payment, note: o.note, placedAt: o.placed_at, askedAt: o.asked_at, scheduledFor: o.scheduled_for, acceptedAt: o.accepted_at, readyAt: o.ready_at, pickedAt: o.picked_at, deliveredAt: o.delivered_at, etaAt: o.eta_at, prepMinutes: o.prep_minutes, metres: o.metres, cancelReason: o.cancel_reason, cancelledBy: o.cancelled_by,
      restaurant: { id: o.restaurant_id, name: r.name, image: r.image, address: r.address, lat: r.lat, lng: r.lng, ...(who !== 'partner' && on ? { phone: r.phone } : {}) },
      rider: o.rider_id ? { id: o.rider_id, name: d.name, rating: d.reviews ? Math.round((d.stars * 10) / d.reviews) / 10 : null, ...(who !== 'rider' && on ? { phone: d.phone, ...(d.lat != null ? { lat: d.lat, lng: d.lng } : {}) } : {}) } : null,
    };
    if (who === 'partner') return { ...out, customer: { name: a.name, area: a.area }, food: o.bill.itemTotal + o.bill.packing, bill: { itemTotal: o.bill.itemTotal, packing: o.bill.packing, commission: o.commission + o.commission_gst, due: o.status === 'cancelled' ? kitchenFix : o.restaurant_due + kitchenFix }, stars: v && !v.hidden ? v.stars : null, review: v && !v.hidden ? v.text : null };
    // the street is only for the rider who carries the order, and only until it is there
    if (who === 'rider') return { ...out, total: o.total, pay: o.rider_pay, cashTaken: o.cash_taken, problem: o.problem, foodWith: on && o.food_with ? { name: w.name, phone: w.phone, lat: w.lat ?? r.lat, lng: w.lng ?? r.lng } : null, address: on ? a : { area: a.area, name: a.name }, collect: on ? o.total : 0 };
    const issue = i ? { id: i.id, kind: i.kind, text: i.text, photo: i.photo, status: i.status, reply: i.reply, refund: i.refund } : null;
    const full = { ...out, address: a, bill: o.bill, total: o.total, deliveryCode: o.code, stars: v?.stars ?? null, review: v?.text ?? null, reply: v?.reply ?? null, issue, canCancel: canCancel(o), walletKept: o.fault === 'customer' };
    if (who === 'customer') return full;
    return { ...full, customer: { id: o.user_id, name: u.name, phone: u.phone }, fault: o.fault, problem: o.problem, officeNote: o.office_note, upiRef: o.upi_ref, upiState: o.upi_state, locked: o.wrong_codes >= WRONG, money: { commission: o.commission, commissionGst: o.commission_gst, restaurantDue: o.restaurant_due, riderPay: o.rider_pay, cashTaken: o.cash_taken },
      adjustments: fixes.map((x) => ({ amount: x.amount, reason: x.reason, actor: x.actor, at: x.at, side: x.rider_id ? 'rider' : 'restaurant' })), events: o.events };
  }
  /** Free until the kitchen says yes, and again when the food is very late and nobody has picked it up. */
  const canCancel = (o) => ['scheduled', 'placed'].includes(o.status) || (['accepted', 'ready'].includes(o.status) && Date.now() > o.eta_at + 30 * MIN);

  const SAY = {
    placed: (o) => ['partner', o.restaurant_id, 'New order', `${orderNumber(o.id)}. Say yes or no in time.`], accepted: (o) => ['customer', o.user_id, 'Your food is being made', `${o.restaurant} has started on ${orderNumber(o.id)}.`], picked: (o) => ['customer', o.user_id, 'Your food is on the way', `${o.rider ?? 'The rider'} has picked it up. Keep your code ready.`],
    delivered: (o) => ['customer', o.user_id, 'Delivered. Enjoy your meal!', `How was ${o.restaurant}? Rate your order.`], cancelled: (o) => ['customer', o.user_id, `${orderNumber(o.id)} was cancelled`, o.cancel_reason],
  };
  async function announce(id, { fresh = false } = {}) {
    const x = await db.one('orders', { id }), [r, d] = await Promise.all([db.one('restaurants', { id: x.restaurant_id }), x.rider_id ? db.one('riders', { id: x.rider_id }) : null]), o = { ...x, restaurant: r.name, lat: r.lat, lng: r.lng, rider: d?.name ?? null }, news = { id, number: orderNumber(id), status: o.status }, event = fresh ? 'order:new' : 'order';
    live.to('customer', o.user_id, 'order', news); live.staff(event, news);
    if (o.status !== 'scheduled') live.to('partner', o.restaurant_id, event, news);
    if (o.rider_id) live.to('rider', o.rider_id, 'order', news);
    if (!o.rider_id && ['accepted', 'ready', 'cancelled'].includes(o.status)) await callRiders(o.lat, o.lng);
    return o;
  }
  /** Tells free riders near a kitchen to look at the offers again. */
  async function callRiders(lat, lng) {
    for (const r of await db.list('riders', { online: true, status: 'live', ...box(lat, lng) }, { limit: 300, project: { _id: 1 } })) live.to('rider', r.id, 'offers', {});
  }
  const mark = (t, id, status, actor) => t.set('orders', { id }, { $push: { events: { status, actor, at: Date.now() } } });
  /** more: topic, and where a tap leads. An order always leads to its own page. */
  async function notify(t, kind, person, title, text, orderId = null, actor = 'auto', more = {}) {
    const topic = more.topic ?? (/wallet/.test(title) ? 'wallet' : orderId ? 'order' : 'news'), go = more.go ?? 'none', value = more.value ?? '', image = more.image ?? '';
    await t.add('notices', { kind, person_id: person, title, text, order_id: orderId, actor, topic, go, value, image }); if (person) live.to(kind, person, 'notice', { title, text, orderId, topic, go, value, image });
  }

  async function place(userId, body) {
    const key = check.text(body.key, 'Order key', { min: 8, max: 80 }), s = await settings();
    const { id, again } = await db.tx(async (t) => {
      // the same person cannot check out twice at once, and a retry after a lost connection finds the first order
      const u = await t.lock('users', { id: userId });
      const old = await t.one('orders', { user_id: userId, idem_key: key }, { project: { _id: 1 } });
      if (old) return { id: old.id, again: true };
      if (u.blocked) throw new ApiError(403, 'This account cannot order. Call us for help.');
      if (!body.addressId) bad('Choose a delivery address');
      if (await t.count('orders', { user_id: userId, status: { $in: OPEN } }) >= 5) throw new ApiError(409, 'You already have five orders on the way');
      check.one(body.payment, s.payments, 'Choose how you want to pay');
      if (body.payment === 'cash' && u.refused + await t.count('orders', { user_id: userId, status: 'cancelled', fault: 'customer', cancelled_at: { $gt: Date.now() - 90 * DAY } }) >= 2) throw new ApiError(409, 'Two orders were not taken at the door, so cash is switched off for you. Call us for help.');
      const q = await quote(t, s, body, userId, { lock: true });
      mustBeOrderable(q, body.expectedTotal);
      const a = q.address, address = { label: a.label, name: a.name, phone: a.phone, line1: a.line1, area: a.area, landmark: a.landmark, lat: a.lat, lng: a.lng }, m = q.money, b = q.public.bill, when = q.when;
      const o = await t.add('orders', {
        user_id: userId, restaurant_id: q.restaurant.id, idem_key: key, status: when ? 'scheduled' : 'placed', address, bill: b, total: b.total, wallet: b.wallet, payment: body.payment, coupon_id: q.coupon?.id ?? null, note: check.text(body.note, 'Note', { max: 300 }), code: String(crypto.randomInt(1000, 10000)), metres: q.metres, prep_minutes: q.restaurant.prep_minutes, scheduled_for: when, eta_at: when ?? eta(q.public.minutes),
        // fixed when the order is placed, so a new commission never changes old orders
        commission: m.commission, commission_gst: m.commissionGst, restaurant_due: m.restaurantDue, rider_pay: m.riderPay,
        items: q.lines.map((l, i) => ({ id: i + 1, dishId: l.dish.id, name: l.dish.name, diet: l.dish.diet, choices: l.choices, price: l.price, qty: l.qty, total: l.total })), events: [{ status: when ? 'scheduled' : 'placed', actor: 'Customer', at: Date.now() }],
      });
      if (q.coupon) await t.set('coupons', { id: q.coupon.id }, { $inc: { used: 1 } });
      if (b.wallet) await t.add('wallet', { user_id: userId, amount: -b.wallet, kind: 'use', reason: 'Used for an order', order_id: o.id });
      return { id: o.id };
    });
    if (!again) await announce(id, { fresh: true });
    return read(id, 'customer');
  }

  /** Moves an order inside one locked transaction. fn gets the row and returns the columns to change. */
  async function move(id, status, actor, fn) {
    await db.tx(async (t) => {
      const o = await t.lock('orders', { id }) ?? missing('This order was not found');
      await t.set('orders', { id }, { $set: { ...(await fn(o, t)), status }, $push: { events: { status, actor, at: Date.now() } } });
    });
    const o = await announce(id, { fresh: status === 'placed' });
    if (SAY[status] && !(status === 'cancelled' && o.cancelled_by === 'customer')) { const [kind, person, title, text] = SAY[status](o); await notify(db, kind, person, title, text, id); }
  }
  const eta = (minutes) => Date.now() + Math.round(minutes * MIN), now = () => Date.now();

  const accept = (restaurantId, id, minutes) => move(id, 'accepted', 'Restaurant', async (o, t) => {
    if (o.restaurant_id !== restaurantId) missing('This order was not found');
    if (o.status !== 'placed') throw late();
    await t.set('restaurants', { id: restaurantId }, { missed: 0 });
    const ready = eta(minutes + travelMinutes(o.metres));
    return { accepted_at: now(), prep_minutes: minutes, eta_at: Math.max(o.scheduled_for ?? 0, ready) };
  });
  /** The kitchen needs longer than it said. */
  async function moreTime(restaurantId, id, minutes) {
    if (!(await db.set('orders', { id, restaurant_id: restaurantId, status: 'accepted', prep_minutes: { $lte: 150 - minutes } }, { $inc: { prep_minutes: minutes, eta_at: minutes * MIN } }))) throw late();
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
    const started = BUSY.includes(o.status), blame = !started ? '' : by.staff ? check.one(fault, FAULTS, 'Say whose fault it is, so the right side is paid') : by.partner ? 'restaurant' : 'platform';
    const actor = by.staff ?? 'auto', pay = (side, person, amount, why) => amount && t.add('adjustments', { order_id: id, [side]: person, amount, reason: why, actor });
    // a late order the customer walked away from is only paid when the food was already packed
    if (blame && blame !== 'restaurant' && !(by.customer && o.status === 'accepted')) await pay('restaurant_id', o.restaurant_id, o.restaurant_due, `Food made for cancelled ${orderNumber(id)}`);
    if (blame && blame !== 'rider' && o.status === 'picked') await pay('rider_id', o.rider_id, o.rider_pay - (o.bill.tip ?? 0), `Ride for cancelled ${orderNumber(id)}`);
    // who sends food away at the door loses the coupon and what the wallet paid
    const refused = blame === 'customer';
    if (o.coupon_id && !refused) await t.set('coupons', { id: o.coupon_id, used: { $gt: 0 } }, { $inc: { used: -1 } });
    if (o.wallet && !refused) await t.add('wallet', { user_id: o.user_id, amount: o.wallet, kind: 'back', reason: 'Back from a cancelled order', order_id: id, actor });
    if (soldOut.length && await t.set('dishes', { id: { $in: soldOut }, restaurant_id: o.restaurant_id }, { available: false }) !== soldOut.length) missing('A dish was not found');
    if (by.auto && !by.closed) {
      // a kitchen that misses three in a row is probably not there
      const r = await t.take('restaurants', { id: o.restaurant_id }, [{ $set: { missed: { $add: ['$missed', 1] }, open: { $and: ['$open', { $lt: ['$missed', 2] }] } } }]);
      if (r.missed === 3) await notify(t, 'partner', o.restaurant_id, 'We closed your restaurant for now', 'Three orders in a row were not answered. Open again when you are ready.');
    }
    if (o.rider_id) await notify(t, 'rider', o.rider_id, `${orderNumber(id)} was cancelled`, `${reason}.${o.status === 'picked' ? ' Call the office about the food.' : ''}`, id);
    return { cancel_reason: reason, cancelled_at: now(), fault: blame, cancelled_by: by.customer ? 'customer' : by.partner ? 'restaurant' : by.staff ? 'office' : by.closed ? 'restaurant' : 'nobody answered' };
  });

  // ------- riders -------
  /** Orders without a rider that this rider may take, the nearest kitchen first. The door is only shown to about a kilometre until the order is theirs. */
  async function offers(riderId) {
    const s = await settings(), me = await db.one('riders', { id: riderId, status: 'live', online: true });
    if (!me || me.lat == null || await db.exists('orders', { rider_id: riderId, status: { $in: BUSY } })) return [];
    const near = await db.list('restaurants', box(me.lat, me.lng), { project: { name: 1, area: 1, lat: 1, lng: 1 } }), kitchens = new Map(near.map((r) => [r.id, { ...r, away: between(me.lat, me.lng, r.lat, r.lng) }]).filter(([, r]) => r.away <= s.maxKm * 1000)), cash = await cashOf(db, riderId), round = (n) => Math.round(n * 100) / 100;
    return (await db.list('orders', { status: { $in: ['accepted', 'ready'] }, rider_id: null, declined: { $ne: riderId }, restaurant_id: { $in: [...kitchens.keys()] }, ...(cash < s.riderCashLimit ? {} : { payment: { $ne: 'cash' } }) }, { sort: { id: 1 }, limit: 200 }))
      .map((o) => ({ o, r: kitchens.get(o.restaurant_id) })).sort((a, b) => a.r.away - b.r.away || a.o.id - b.o.id).slice(0, 10)
      .map(({ o, r }) => ({ id: o.id, number: orderNumber(o.id), metres: o.metres, pay: o.rider_pay, payment: o.payment, total: o.total, ready: o.status === 'ready', readyBy: o.accepted_at + o.prep_minutes * MIN, area: o.address.area, restaurant: r.name, restaurantArea: r.area, lat: r.lat, lng: r.lng, toLat: round(o.address.lat), toLng: round(o.address.lng), away: r.away }));
  }
  const cashOf = (t, riderId) => t.sum('orders', { rider_id: riderId, rider_payout: null, status: 'delivered' }, 'cash_taken');

  /** The first rider to say yes gets the order. staff may give it to anyone who is free, also after a breakdown on the way. */
  async function assign(id, riderId, actor, payFirst = 0) {
    const s = await settings(), before = await db.tx(async (t) => {
      const d = await t.lock('riders', { id: riderId, status: 'live' }) ?? missing('This rider was not found');
      const o = await t.lock('orders', { id }) ?? missing('This order was not found');
      if (!['accepted', 'ready', ...(actor ? ['picked'] : [])].includes(o.status)) throw late();
      if (!actor && o.rider_id && o.rider_id !== riderId) throw new ApiError(409, 'Another rider has taken this order');
      if (o.rider_id === riderId) return null;
      if (!actor && !d.online) throw new ApiError(409, 'Go online first');
      if (await t.exists('orders', { rider_id: riderId, status: { $in: BUSY } })) throw new ApiError(409, actor ? `${d.name} is already on another order` : 'Finish the order you have first');
      if (!actor && o.payment === 'cash' && await cashOf(t, riderId) >= s.riderCashLimit) throw new ApiError(409, 'You hold too much cash. Hand it in first.');
      await t.set('orders', { id }, { rider_id: riderId, problem: '', wrong_codes: 0, ...(o.status === 'picked' ? { food_with: o.rider_id } : {}) });
      if (payFirst && o.rider_id && o.status === 'picked') await t.add('adjustments', { order_id: id, rider_id: o.rider_id, amount: Math.min(payFirst, o.rider_pay), reason: `Part of the ride for ${orderNumber(id)}`, actor });
      await mark(t, id, 'rider', actor ? `${actor}: ${d.name}` : d.name);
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
      const o = await t.lock('orders', { id }) ?? missing('This order was not found');
      if (actor ? !o.rider_id : false) throw late();
      if (!actor) mineAs(o, riderId);
      if (!['accepted', 'ready'].includes(o.status)) throw new ApiError(409, 'The food is already with the rider');
      await t.set('orders', { id }, { $set: { rider_id: null }, $addToSet: { declined: o.rider_id } });
      await mark(t, id, 'released', `${actor ?? 'Rider'}: ${reason}`);
      live.to('rider', o.rider_id, 'order', { id });
    });
    await announce(id);
  }
  async function problem(riderId, id, text) {
    if (!(await db.set('orders', { id, rider_id: riderId, status: { $in: BUSY } }, { problem: text }))) missing('This order is not yours');
    await mark(db, id, 'problem', text); live.staff('problem', { id, number: orderNumber(id), text }); await announce(id);
  }
  /** The second rider has taken the food over from the first. */
  async function collected(riderId, id) { if (!(await db.set('orders', { id, rider_id: riderId }, { food_with: null }))) missing('This order is not yours'); await mark(db, id, 'collected', 'Rider'); await announce(id); }
  async function handled(id) { if (!(await db.set('orders', { id, problem: { $ne: '' } }, { problem: '' }))) throw late(); await announce(id); }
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
    const mine = await db.one('orders', { id }) ?? missing('This order was not found'); mineAs(mine, riderId);
    if (mine.status !== 'picked') throw late();
    // counted before the answer is given, so guessing on in many requests at once does not help
    const { wrong_codes: tries } = await db.take('orders', { id }, { $inc: { wrong_codes: 1 } });
    if (tries > WRONG) { if (tries === WRONG + 1) await problem(riderId, id, 'Too many wrong delivery codes'); throw new ApiError(429, 'Too many wrong codes. Call the office.'); }
    if (code !== mine.code) bad('That code is not right. Ask the customer for the 4-digit code in their app.');
    const upiRef = upi && mine.total ? check.text(ref, 'UPI reference', { max: 40 }).replace(/\s/g, '') : '';
    if (upi && mine.total && !/^\d{12}$/.test(upiRef)) { await unlock(id, 1); bad('Type the 12-digit UPI reference from the customer\'s phone'); }
    let tell = [];
    await move(id, 'delivered', 'Rider', async (o, t) => {
      mineAs(o, riderId);
      if (o.status !== 'picked') throw late();
      tell = await growth.delivered(t, o);
      await t.set('restaurants', { id: o.restaurant_id }, { $inc: { sold: 1 } });
      for (const i of o.items) await t.set('dishes', { id: i.dishId }, { $inc: { sold: i.qty } });
      return { delivered_at: now(), cash_taken: o.total, upi_ref: upiRef, upi_state: upiRef ? 'open' : '' };
    }).catch(async (e) => { if (taken(e)) { await unlock(id, 1); bad('This UPI reference was already used for another order'); } throw e; });
    for (const [kind, person, title, text] of tell) await notify(db, kind, person, title, text, id);
  }
  /** The right code with something else missing does not count as a guess; the office can also clear the count. */
  async function unlock(id, by) { if (!(await db.set('orders', { id }, [{ $set: { wrong_codes: { $max: [0, { $subtract: ['$wrong_codes', by ?? 1_000_000] }] } } }]))) missing('This order was not found'); }
  /** The office found the UPI payment, or did not. */
  async function confirmUpi(id, ok) {
    if (!(await db.set('orders', { id, upi_state: 'open', rider_payout: null, status: 'delivered' }, ok ? { cash_taken: 0, upi_state: 'found' } : { upi_state: 'missing' }))) throw late();
    const o = await db.one('orders', { id }); live.to('rider', o.rider_id, 'money', {});
  }

  async function review(userId, id, body) {
    const stars = check.int(body.stars, 'Stars', { min: 1, max: 5 }), rider = body.riderStars == null ? null : check.int(body.riderStars, 'Stars', { min: 1, max: 5 }), text = check.text(body.text, 'Review', { max: 500 });
    await db.tx(async (t) => {
      const o = await t.lock('orders', { id, user_id: userId, status: 'delivered' }) ?? bad('You can rate an order after it is delivered');
      if (!(await t.addNew('reviews', { id, restaurant_id: o.restaurant_id, user_id: userId, stars, rider_stars: rider, text }))) bad('You have already rated this order');
      await t.set('restaurants', { id: o.restaurant_id }, { $inc: { stars, reviews: 1 } });
      if (rider && o.rider_id) await t.set('riders', { id: o.rider_id }, { $inc: { stars: rider, reviews: 1 } });
    });
    return read(id, 'customer');
  }

  // ------- complaints and wallet -------
  const KINDS = ['Something is missing', 'Wrong food', 'Bad taste or quality', 'Spilled or damaged', 'Very late', 'Rider behaviour', 'Something else'];
  async function complain(userId, id, body) {
    const o = await db.one('orders', { id, user_id: userId, status: 'delivered' }) ?? bad('You can report a problem after the delivery');
    if (o.delivered_at < Date.now() - 48 * 60 * MIN) bad('A problem can be reported for two days after the delivery');
    const made = await db.add('issues', { order_id: id, user_id: userId, kind: check.one(body.kind, KINDS, 'Choose what went wrong'), text: check.text(body.text, 'What happened', { max: 500 }), photo: check.image(body.photo) }).catch((e) => { if (taken(e)) return null; throw e; });
    if (!made) bad('You have already reported this order. We will answer soon.');
    live.staff('issue', { id, number: orderNumber(id), kind: body.kind }); return read(id, 'customer');
  }
  /** Answers a complaint. Money goes to the wallet, and can be taken from the side that caused it. */
  async function settleIssue(issueId, body, actor) {
    const refund = check.int(body.refund ?? 0, 'Refund', { max: 100000 }), from = check.one(body.from ?? 'platform', ['platform', 'restaurant', 'rider'], 'Choose who pays'), reply = check.text(body.reply, 'an answer for the customer', { min: 3, max: 400 });
    return db.tx(async (t) => {
      const i = await t.lock('issues', { id: issueId }) ?? missing(), o = await t.one('orders', { id: i.order_id }), u = await t.one('users', { id: i.user_id });
      if (i.status !== 'open') throw late();
      if (refund && u.phone.startsWith('deleted-')) bad('This account was deleted, so there is no wallet');
      if (refund > o.total + o.wallet) bad(`The customer paid only ₹${o.total + o.wallet}`);
      await t.set('issues', { id: issueId }, { status: 'closed', reply, refund, closed_by: actor, closed_at: now() });
      if (refund) {
        await t.add('wallet', { user_id: i.user_id, amount: refund, kind: 'refund', reason: `Refund for ${orderNumber(i.order_id)}`, order_id: i.order_id, actor });
        if (from !== 'platform') await t.add('adjustments', { order_id: i.order_id, [`${from}_id`]: o[`${from}_id`], amount: -refund, reason: `${i.kind}, ${orderNumber(i.order_id)}`, actor });
      }
      await notify(t, 'customer', i.user_id, refund ? `₹${refund} is in your wallet` : 'We answered you', reply, i.order_id, actor);
      return { orderId: i.order_id, refund };
    });
  }
  const walletOf = (t, userId) => t.sum('wallet', { user_id: userId }, 'amount');

  /** Runs every 15 seconds, by whichever server is first: nobody waits for food that is not coming, and nothing gets stuck unseen. The turn ends by itself when that server dies. */
  async function sweep() {
    const at = Date.now(); await db.addNew('settings', { id: 'sweep', until: 0 });
    if (!await db.set('settings', { id: 'sweep', until: { $lt: at } }, { until: at + MIN })) return;
    try { await sweepNow(); } finally { await db.set('settings', { id: 'sweep', until: at + MIN }, { until: 0 }); }
  }
  async function sweepNow() {
    // one bad order must not stop the others
    const s = await settings(), skip = (e) => { if (!(e instanceof ApiError)) console.error('Sweep:', e.message); }, at = Date.now();
    // orders for later go to the kitchen in time to cook and ride
    for (const o of await db.list('orders', { status: 'scheduled', $expr: { $lt: [{ $subtract: ['$scheduled_for', { $multiply: [{ $add: ['$prep_minutes', 15, { $multiply: ['$metres', 0.0035] }] }, MIN] }] }, at] } }, { limit: 50 })) {
      const r = await db.one('restaurants', { id: o.restaurant_id }), ids = [...new Set(o.items.map((i) => i.dishId))], have = await db.count('dishes', { id: { $in: ids }, available: true, deleted_at: null }) === ids.length;
      if (!s.open || !openAt(r) || !have) await cancel(o.id, { auto: true, closed: true }, have ? 'The restaurant is closed today' : 'Something you ordered is sold out today').catch(skip);
      else await move(o.id, 'placed', 'Automatic', (x) => { if (x.status !== 'scheduled') throw late(); return { asked_at: now() }; }).catch(skip);
    }
    for (const { id } of await db.list('orders', { status: 'placed', asked_at: { $lt: at - s.acceptMinutes * MIN } }, { limit: 50 })) await cancel(id, { auto: true }, 'The restaurant did not answer in time').catch(skip);
    // ring again, in case the first ring was lost
    for (const o of await db.list('orders', { status: 'placed', asked_at: { $lt: at - 20_000 } }, { limit: 200 })) live.to('partner', o.restaurant_id, 'order:new', { id: o.id, number: orderNumber(o.id), status: 'placed' });
    // a phone that has been silent for ten minutes is not working
    const riding = await db.distinct('orders', 'rider_id', { status: { $in: BUSY }, rider_id: { $ne: null } });
    for (const { id } of await db.list('riders', { online: true, seen_at: { $lt: at - 10 * MIN }, id: { $nin: riding } }, { limit: 300 })) if (await db.set('riders', { id, seen_at: { $lt: at - 10 * MIN } }, { online: false })) live.to('rider', id, 'me', {});
    for (const r of await db.list('restaurants', { id: { $in: await db.distinct('orders', 'restaurant_id', { status: { $in: ['accepted', 'ready'] }, rider_id: null }) } }, { limit: 100 })) await callRiders(r.lat, r.lng);
  }
  /** Orders a person has to look at, with the reason. */
  async function attention() {
    const at = Date.now(), open = await db.list('orders', { status: { $in: BUSY } }, { sort: { id: 1 }, limit: 2000 }), by = async (col, ids) => new Map((await db.list(col, { id: { $in: [...new Set(ids)] } })).map((x) => [x.id, x])), riders = await by('riders', open.map((o) => o.rider_id).filter(Boolean));
    const why = (o) => { const silent = riders.get(o.rider_id)?.seen_at < at - 5 * MIN; return o.problem ? `Rider: ${o.problem}` : o.status === 'picked' ? silent ? 'The rider\'s phone is silent' : o.eta_at < at - 15 * MIN ? 'On the road for too long' : '' : !o.rider_id && o.accepted_at < at - 5 * MIN ? 'No rider takes it' : o.status === 'accepted' && o.accepted_at + (o.prep_minutes + 10) * MIN < at ? 'The kitchen is late' : ''; };
    const list = open.map((o) => ({ o, why: why(o) })).filter((x) => x.why).sort((a, b) => !!b.o.problem - !!a.o.problem || (b.o.status === 'picked') - (a.o.status === 'picked') || a.o.id - b.o.id).slice(0, 30), places = await by('restaurants', list.map((x) => x.o.restaurant_id));
    return list.map(({ o, why: w }) => ({ id: o.id, status: o.status, restaurant: places.get(o.restaurant_id).name, rider: riders.get(o.rider_id)?.name ?? null, eta_at: o.eta_at, why: w, problem: o.problem !== '', number: orderNumber(o.id) }));
  }

  return { read, place, accept, moreTime, ready, cancel, offers, assign, release, problem, handled, collected, pick, deliver, unlock, confirmUpi, review, complain, settleIssue, walletOf, notify, sweep, cashOf, attention, KINDS };
}
