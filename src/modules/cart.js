import { DEMO_PHONES } from './demo.js';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { metres as between, openAt, rushOf } from '../lib/time.js';
import { spot, surgeActive } from './settings.js';

function readItems(items) {
  if (!Array.isArray(items) || !items.length) bad('Your cart is empty');
  if (items.length > 50) bad('Too many different dishes in one order');
  return items.map((i) => ({
    dishId: check.id(i?.dishId, 'Dish'), qty: check.int(i.qty, 'Quantity', { min: 1, max: 20 }),
    choices: (Array.isArray(i.choices) ? i.choices : []).slice(0, 40).map((c) => ({ group: check.text(c?.group, 'Choice', { max: 60 }), item: check.text(c?.item, 'Choice', { max: 60 }) })),
  }));
}

/** The price of a dish with what was chosen, or null when the menu no longer has those choices. */
export function priceOf(dish, choices) {
  let price = dish.price, left = choices.length;
  const picked = [];
  for (const g of dish.options) {
    const mine = choices.filter((c) => c.group === g.name), names = new Set(mine.map((c) => c.item));
    if (names.size !== mine.length || mine.length < g.min || mine.length > g.max) return null;
    for (const name of names) { const i = g.items.find((x) => x.name === name); if (!i) return null; price += i.price; picked.push({ group: g.name, item: i.name, price: i.price }); }
    left -= mine.length;
  }
  return left ? null : { price, picked };
}

export const deliveryFee = (s, metres) => s.deliveryBase + Math.max(0, Math.ceil(metres / 1000 - s.deliveryBaseKm)) * s.deliveryPerKm;
export const riderPay = (s, metres) => s.riderBase + Math.ceil((metres / 1000) * s.riderPerKm);
/** The coupons that count right now. */
export const runs = () => ({ active: true, $and: [{ $or: [{ ends_at: null }, { ends_at: { $gt: Date.now() } }] }, { $or: [{ usage_limit: 0 }, { $expr: { $lt: ['$used', '$usage_limit'] } }] }] });
/** Those of a restaurant before ours, then the easiest first. */
export const couponOrder = (a, b) => (a.restaurant_id === null) - (b.restaurant_id === null) || a.min_order - b.min_order || a.id - b.id;

/** What a coupon does here: { error } or { off, freeDelivery }. */
function tryCoupon(c, itemTotal, mine) {
  if (mine && c.first_order && mine.orders) return { error: `${c.code} is only for your first order` };
  if (mine && c.per_user && (mine.used[c.id] ?? 0) >= c.per_user) return { error: `You have already used ${c.code}` };
  if (itemTotal < c.min_order) return { error: `Add ₹${c.min_order - itemTotal} more to use ${c.code}` };
  if (c.type === 'delivery') return { off: 0, freeDelivery: true };
  const off = c.type === 'flat' ? c.value : Math.floor((itemTotal * c.value) / 100);
  return { off: Math.min(itemTotal, c.type === 'percent' && c.max_discount ? Math.min(off, c.max_discount) : off) };
}

/** The bill. Prices, distance and offers are worked out here and never taken from the app. Inside a transaction everything is read from one moment, and lock takes the coupon, so its last use is given away once. */
export async function quote(t, s, body, userId, { lock = false, suggest = false } = {}) {
  const asks = readItems(body.items), rid = check.id(body.restaurantId, 'Restaurant');
  const at = body.addressId ? await t.one('addresses', { id: check.id(body.addressId, 'Address'), user_id: userId ?? 0 }) ?? missing('Choose your address again') : body.lat != null ? spot(body) : null;
  const when = body.when == null ? null : check.int(body.when, 'Delivery time', { min: 1, max: 1e14 });
  const r = await t.one('restaurants', { id: rid, status: 'live' }) ?? missing('This restaurant is not on the app any more'), metres = at ? between(at.lat, at.lng, r.lat, r.lng) : 0;
  // for later, the kitchen has to be open when it starts to cook and still when the food leaves
  const isOpen = when ? openAt(r, when - (r.prep_minutes + (at ? 15 + metres * 0.0035 : 25)) * 60_000) && openAt(r, when - 600_000) : openAt(r);
  const dishes = new Map((await t.list('dishes', { restaurant_id: rid, id: { $in: asks.map((a) => a.dishId) }, deleted_at: null })).map((d) => [d.id, d]));
  const lines = [], changes = [];
  asks.forEach((a, index) => {
    const d = dishes.get(a.dishId), p = d?.available ? priceOf(d, a.choices) : null;
    if (!p) return changes.push({ index, message: !d ? 'A dish is no longer on the menu' : !d.available ? `${d.name} is sold out` : `The choices for ${d.name} changed. Add it again.` });
    lines.push({ index, dish: d, qty: a.qty, price: p.price, choices: p.picked, total: p.price * a.qty });
  });
  const itemTotal = lines.reduce((n, l) => n + l.total, 0);

  const code = check.text(body.coupon, 'Coupon', { max: 30 }).toUpperCase();
  const known = lock && !code ? [] : (await t.list('coupons', { restaurant_id: { $in: [rid, null] }, ...(lock ? { code } : {}), ...runs() }, { limit: 200 })).sort(couponOrder).slice(0, 60);
  if (lock) for (const c of known) await t.lock('coupons', { id: c.id });
  const past = userId && known.length ? (await t.agg('orders', [{ $match: { user_id: userId, status: { $ne: 'cancelled' } } }, { $group: { _id: '$coupon_id', n: { $sum: 1 } } }])).map((x) => ({ coupon_id: x._id, n: x.n })) : null;
  const before = past && await t.one('users', { id: userId }, { project: { ordered: 1 } });
  const mine = past && { orders: past.reduce((n, x) => n + x.n, 0) + (before.ordered ? 1 : 0), used: Object.fromEntries(past.map((x) => [x.coupon_id, x.n])) };
  const tried = known.map((c) => ({ c, ...tryCoupon(c, itemTotal, mine) })), hit = code ? tried.find((x) => x.c.code === code) : null;
  const couponError = !code ? '' : hit ? hit.error ?? '' : 'This code is not valid here', use = hit && !hit.error ? hit : null;

  const discount = use?.off ?? 0, byRestaurant = use?.c.restaurant_id ? discount : 0, packing = lines.length ? r.packing_fee : 0;
  const surgeOn = !when && surgeActive(s), surge = surgeOn && at && lines.length ? (s.surgeFee || 0) : 0;
  const fullDelivery = at && lines.length ? deliveryFee(s, metres) : 0, freeDelivery = !!use?.freeDelivery || (s.freeDeliveryAbove > 0 && itemTotal >= s.freeDeliveryAbove), delivery = (freeDelivery ? 0 : fullDelivery) + surge;
  const platform = lines.length ? s.platformFee : 0, tip = check.int(body.tip ?? 0, 'Tip', { max: 500 });
  // GST on food is charged on what the restaurant really gets for it, so only the restaurant's own discount lowers it
  const tax = [{ of: 'Food', on: itemTotal + packing - byRestaurant, rate: s.foodGst }, { of: 'Delivery and platform fee', on: delivery + platform, rate: s.feeGst }].map((x) => ({ ...x, amount: Math.round((x.on * x.rate) / 100) }));
  const gst = tax[0].amount + tax[1].amount, sum = itemTotal + packing - discount + delivery + platform + gst + tip;
  const have = userId ? Math.max(0, await t.sum('wallet', { user_id: userId }, 'amount')) : 0, wallet = body.useWallet ? Math.min(have, sum) : 0, total = sum - wallet;
  const minutes = r.prep_minutes + (when ? 0 : rushOf(r) + (surgeOn ? (s.surgeMinutes || 0) : 0)) + travelMinutes(metres), soon = when && when < Date.now() + (minutes + 10) * 60_000, far = when && when > Date.now() + 2 * 86400_000;
  const problem = s.production && DEMO_PHONES.has(r.phone) ? 'This is a sample restaurant. You cannot order here yet.' : !s.open ? s.closedMessage : soon ? 'Choose a later time, or order for now' : far ? 'You can order at most two days ahead' : !isOpen ? `${r.name} is closed ${when ? 'at that time' : 'right now'}` : at && metres > s.maxKm * 1000 ? `${r.name} is too far from this address` : itemTotal < r.min_order ? `The smallest order here is ₹${r.min_order}` : '';
  // what goes well with it: small things of the same kitchen that need no choice
  const add = suggest && lines.length ? (await t.list('dishes', { restaurant_id: rid, deleted_at: null, available: true, id: { $nin: asks.map((a) => a.dishId) }, price: { $lte: 200 }, 'options.min': { $not: { $gt: 0 } }, ...(lines.some((l) => l.dish.diet !== 'veg') ? {} : { diet: 'veg' }) }, { sort: { sold: -1, price: 1, id: 1 }, limit: 6 })).map(({ id, name, image, diet, price }) => ({ id, name, image, diet, price })) : [];
  const commission = Math.round(((itemTotal - byRestaurant) * r.commission_bps) / 10000), commissionGst = Math.round((commission * s.commissionGst) / 100);
  return {
    restaurant: r, when, address: at, lines, coupon: use?.c ?? null, metres,
    money: { commission, commissionGst, restaurantDue: itemTotal + packing - byRestaurant - commission - commissionGst, riderPay: riderPay(s, metres) + tip },
    public: {
      lines: lines.map((l) => ({ index: l.index, price: l.price, total: l.total })), changes, ...(suggest ? { add } : {}), couponError, problem, metres, minutes, etaRange: { min: Math.max(10, minutes - 3), max: minutes + 5 }, walletHas: have, hours: { opens: r.opens, closes: r.closes, offDays: r.off_days, shut: !r.open },
      coupons: lock ? undefined : tried.filter((x) => !(x.c.first_order && mine?.orders)).map((x) => ({ code: x.c.code, title: x.c.title, error: x.error ?? '', saves: x.error ? 0 : x.freeDelivery ? fullDelivery : x.off })),
      bill: { itemTotal, packing, discount, coupon: use ? code : '', delivery, fullDelivery, ...(surge ? { surge, surgeReason: s.surgeReason || 'High demand' } : {}), platform, gst, tax, tip, wallet, total },
    },
  };
}
export const travelMinutes = (metres) => 5 + Math.ceil((metres / 1000) * 3.5);

/** Throws when this quote cannot become an order. */
export function mustBeOrderable(q, expected) {
  const p = q.public;
  if (p.changes.length) throw new ApiError(409, 'Something in your cart changed. Check it once.', { quote: p });
  if (p.problem || p.couponError) throw new ApiError(409, p.problem || p.couponError, { quote: p });
  if (expected !== p.bill.total) throw new ApiError(409, 'The bill changed. Check the new total.', { quote: p });
}
