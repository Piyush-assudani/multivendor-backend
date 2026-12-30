import { DEMO_PHONES } from './demo.js';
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
export async function quote(t, s, body, userId, { lock = false, suggest = false } = {}) {
  const asks = readItems(body.items), rid = check.id(body.restaurantId, 'Restaurant');
  const at = body.addressId ? await t.get('SELECT * FROM addresses WHERE id = $1 AND user_id = $2', check.id(body.addressId, 'Address'), userId ?? 0) ?? missing('Choose your address again') : body.lat != null ? spot(body) : null;
  const when = body.when == null ? null : new Date(check.int(body.when, 'Delivery time', { max: 1e14 }));
  // for later, the kitchen has to be open when it starts to cook and still when the food leaves
  const sec = when && Math.floor(when.getTime() / 1000), lead = at ? '(r.prep_minutes + 15 + metres($2, $3, r.lat, r.lng) * 0.0035)' : 'r.prep_minutes + 25';
  const r = await t.get(`SELECT r.*, rush(r) rush, ${when ? `(is_open_at(r, to_timestamp(${sec}) - ${lead} * interval '1 minute') AND is_open_at(r, to_timestamp(${sec}) - interval '10 minutes'))` : 'is_open(r)'} now_open, ${at ? 'metres($2, $3, r.lat, r.lng)' : 'NULL::int'} metres FROM restaurants r WHERE r.id = $1 AND r.status = 'live' ${lock ? 'FOR SHARE' : ''}`, rid, ...(at ? [at.lat, at.lng] : [])) ?? missing('This restaurant is not on the app any more');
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
  const before = past && await t.get('SELECT ordered FROM users WHERE id = $1', userId);
  const mine = past && { orders: past.reduce((n, x) => n + x.n, 0) + (before.ordered ? 1 : 0), used: Object.fromEntries(past.map((x) => [x.coupon_id, x.n])) };
  const tried = known.map((c) => ({ c, ...tryCoupon(c, itemTotal, mine) })), hit = code ? tried.find((x) => x.c.code === code) : null;
  const couponError = !code ? '' : hit ? hit.error ?? '' : 'This code is not valid here', use = hit && !hit.error ? hit : null;

  const discount = use?.off ?? 0, byRestaurant = use?.c.restaurant_id ? discount : 0, packing = lines.length ? r.packing_fee : 0;
  const fullDelivery = at && lines.length ? deliveryFee(s, metres) : 0, freeDelivery = !!use?.freeDelivery || (s.freeDeliveryAbove > 0 && itemTotal >= s.freeDeliveryAbove), delivery = freeDelivery ? 0 : fullDelivery;
  const platform = lines.length ? s.platformFee : 0, tip = check.int(body.tip ?? 0, 'Tip', { max: 500 });
  // GST on food is charged on what the restaurant really gets for it, so only the restaurant's own discount lowers it
  const tax = [{ of: 'Food', on: itemTotal + packing - byRestaurant, rate: s.foodGst }, { of: 'Delivery and platform fee', on: delivery + platform, rate: s.feeGst }].map((x) => ({ ...x, amount: Math.round((x.on * x.rate) / 100) }));
  const gst = tax[0].amount + tax[1].amount, sum = itemTotal + packing - discount + delivery + platform + gst + tip;
  const have = userId ? Math.max(0, (await t.get('SELECT COALESCE(sum(amount), 0)::int n FROM wallet WHERE user_id = $1', userId)).n) : 0, wallet = body.useWallet ? Math.min(have, sum) : 0, total = sum - wallet;
  const minutes = r.prep_minutes + (when ? 0 : r.rush) + travelMinutes(metres), soon = when && when.getTime() < Date.now() + (minutes + 10) * 60_000, far = when && when.getTime() > Date.now() + 2 * 86400_000;
  const problem = s.production && DEMO_PHONES.has(r.phone) ? 'This is a sample restaurant. You cannot order here yet.' : !s.open ? s.closedMessage : soon ? 'Choose a later time, or order for now' : far ? 'You can order at most two days ahead' : !r.now_open ? `${r.name} is closed ${when ? 'at that time' : 'right now'}` : at && metres > s.maxKm * 1000 ? `${r.name} is too far from this address` : itemTotal < r.min_order ? `The smallest order here is ₹${r.min_order}` : '';
  // what goes well with it: small things of the same kitchen that need no choice
  const add = suggest && lines.length ? await t.all("SELECT id, name, image, diet, price FROM dishes d WHERE restaurant_id = $1 AND deleted_at IS NULL AND available AND NOT (id = ANY($2::bigint[])) AND price <= 200 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.options) g WHERE (g->>'min')::int > 0) AND ($3 OR diet = 'veg') ORDER BY sold DESC, price, id LIMIT 6", rid, asks.map((a) => a.dishId), lines.some((l) => l.dish.diet !== 'veg')) : [];
  const commission = Math.round(((itemTotal - byRestaurant) * r.commission_bps) / 10000), commissionGst = Math.round((commission * s.commissionGst) / 100);
  return {
    restaurant: r, when, address: at, lines, coupon: use?.c ?? null, metres,
    money: { commission, commissionGst, restaurantDue: itemTotal + packing - byRestaurant - commission - commissionGst, riderPay: riderPay(s, metres) + tip },
    public: {
      lines: lines.map((l) => ({ index: l.index, price: l.price, total: l.total })), changes, ...(suggest ? { add } : {}), couponError, problem, metres, minutes, walletHas: have, hours: { opens: r.opens, closes: r.closes, offDays: r.off_days, shut: !r.open },
      coupons: lock ? undefined : tried.filter((x) => !(x.c.first_order && mine?.orders)).map((x) => ({ code: x.c.code, title: x.c.title, error: x.error ?? '', saves: x.error ? 0 : x.freeDelivery ? fullDelivery : x.off })),
      bill: { itemTotal, packing, discount, coupon: use ? code : '', delivery, fullDelivery, platform, gst, tax, tip, wallet, total },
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
