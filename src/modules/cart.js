import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { spot } from './settings.js';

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
export const COUPON_RUNS = 'active AND (ends_at IS NULL OR ends_at > now()) AND (usage_limit = 0 OR used < usage_limit)';

/** What a coupon does here: { error } or { off, freeDelivery }. */
function tryCoupon(c, itemTotal, mine) {
  if (mine && c.first_order && mine.orders) return { error: `${c.code} is only for your first order` };
  if (mine && c.per_user && (mine.used[c.id] ?? 0) >= c.per_user) return { error: `You have already used ${c.code}` };
  if (itemTotal < c.min_order) return { error: `Add ₹${c.min_order - itemTotal} more to use ${c.code}` };
  if (c.type === 'delivery') return { off: 0, freeDelivery: true };
  const off = c.type === 'flat' ? c.value : Math.floor((itemTotal * c.value) / 100);
  return { off: Math.min(itemTotal, c.type === 'percent' && c.max_discount ? Math.min(off, c.max_discount) : off) };
}

/** The bill. Prices, distance and offers are worked out here and never taken from the app. Inside a transaction, lock also holds the rows until the order is written. */
export async function quote(t, s, body, userId, { lock = false } = {}) {
  const asks = readItems(body.items), rid = check.id(body.restaurantId, 'Restaurant');
  const at = body.addressId ? await t.get('SELECT * FROM addresses WHERE id = $1 AND user_id = $2', check.id(body.addressId, 'Address'), userId ?? 0) ?? missing('Choose your address again') : body.lat != null ? spot(body) : null;
  const r = await t.get(`SELECT r.*, is_open(r) now_open, ${at ? 'metres($2, $3, r.lat, r.lng)' : 'NULL::int'} metres FROM restaurants r WHERE r.id = $1 AND r.status = 'live' ${lock ? 'FOR SHARE' : ''}`, rid, ...(at ? [at.lat, at.lng] : [])) ?? missing('This restaurant is not on the app any more');
  const dishes = new Map((await t.all(`SELECT * FROM dishes WHERE restaurant_id = $1 AND id = ANY($2) AND deleted_at IS NULL ${lock ? 'ORDER BY id FOR SHARE' : ''}`, rid, asks.map((a) => a.dishId))).map((d) => [d.id, d]));
  const lines = [], changes = [];
  asks.forEach((a, index) => {
    const d = dishes.get(a.dishId), p = d?.available ? priceOf(d, a.choices) : null;
    if (!p) return changes.push({ index, message: !d ? 'A dish is no longer on the menu' : !d.available ? `${d.name} is sold out` : `The choices for ${d.name} changed. Add it again.` });
    lines.push({ index, dish: d, qty: a.qty, price: p.price, choices: p.picked, total: p.price * a.qty });
  });
  const itemTotal = lines.reduce((n, l) => n + l.total, 0), metres = r.metres ?? 0;

  const code = check.text(body.coupon, 'Coupon', { max: 30 }).toUpperCase();
  const known = lock ? (code ? await t.all(`SELECT * FROM coupons WHERE code = $1 AND (restaurant_id = $2 OR restaurant_id IS NULL) AND ${COUPON_RUNS} ORDER BY restaurant_id NULLS LAST FOR UPDATE`, code, rid) : [])
    : await t.all(`SELECT * FROM coupons WHERE (restaurant_id = $1 OR restaurant_id IS NULL) AND ${COUPON_RUNS} ORDER BY restaurant_id NULLS LAST, min_order, id LIMIT 60`, rid);
  const past = userId && known.length ? await t.all("SELECT coupon_id, count(*) n FROM orders WHERE user_id = $1 AND status <> 'cancelled' GROUP BY 1", userId) : null;
  const mine = past && { orders: past.reduce((n, x) => n + x.n, 0), used: Object.fromEntries(past.map((x) => [x.coupon_id, x.n])) };
  const tried = known.map((c) => ({ c, ...tryCoupon(c, itemTotal, mine) })), hit = code ? tried.find((x) => x.c.code === code) : null;
  const couponError = !code ? '' : hit ? hit.error ?? '' : 'This code is not valid here', use = hit && !hit.error ? hit : null;

  const discount = use?.off ?? 0, byRestaurant = use?.c.restaurant_id ? discount : 0, packing = lines.length ? r.packing_fee : 0;
  const fullDelivery = at && lines.length ? deliveryFee(s, metres) : 0, freeDelivery = !!use?.freeDelivery || (s.freeDeliveryAbove > 0 && itemTotal >= s.freeDeliveryAbove), delivery = freeDelivery ? 0 : fullDelivery;
  const platform = lines.length ? s.platformFee : 0, tip = check.int(body.tip ?? 0, 'Tip', { max: 500 });
  // GST on food is charged on what the restaurant really gets for it, so only the restaurant's own discount lowers it
  const gst = Math.round(((itemTotal + packing - byRestaurant) * s.foodGst) / 100 + ((delivery + platform) * s.feeGst) / 100);
  const total = itemTotal + packing - discount + delivery + platform + gst + tip;
  const problem = !s.open ? s.closedMessage : !r.now_open ? `${r.name} is closed right now` : at && metres > s.maxKm * 1000 ? `${r.name} is too far from this address` : itemTotal < r.min_order ? `The smallest order here is ₹${r.min_order}` : '';
  const commission = Math.round(((itemTotal - byRestaurant) * r.commission_bps) / 10000), commissionGst = Math.round((commission * s.commissionGst) / 100);
  return {
    restaurant: r, address: at, lines, coupon: use?.c ?? null, metres,
    money: { commission, commissionGst, restaurantDue: itemTotal + packing - byRestaurant - commission - commissionGst, riderPay: riderPay(s, metres) + tip },
    public: {
      lines: lines.map((l) => ({ index: l.index, price: l.price, total: l.total })), changes, couponError, problem, metres, minutes: r.prep_minutes + travelMinutes(metres),
      coupons: lock ? [] : tried.map((x) => ({ code: x.c.code, title: x.c.title, error: x.error ?? '', saves: x.error ? 0 : x.freeDelivery ? fullDelivery : x.off })),
      bill: { itemTotal, packing, discount, coupon: use ? code : '', delivery, fullDelivery, platform, gst, tip, total },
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
