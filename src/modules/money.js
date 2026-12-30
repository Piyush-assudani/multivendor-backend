import { check } from '../lib/check.js';
import { ApiError, missing } from '../lib/errors.js';
import { $day, DAY, dayAt, lastDays, MIN } from '../lib/time.js';
import { orderNumber } from './orders.js';

const SIDE = {
  // what one delivered order is worth to each side. A rider keeps cash from customers, so that is taken off.
  restaurant: { col: 'restaurant_id', paid: 'restaurant_payout', worth: (o) => o.restaurant_due, $worth: '$restaurant_due', table: 'restaurants' },
  rider: { col: 'rider_id', paid: 'rider_payout', worth: (o) => o.rider_pay - o.cash_taken, $worth: { $subtract: ['$rider_pay', '$cash_taken'] }, table: 'riders' },
};
const total = (list, f) => list.reduce((n, x) => n + f(x), 0);

export function makeMoney({ db, live }) {
  /** Orders and corrections that are not paid out yet, up to a moment that both sides saw. */
  async function lines(t, x, id, until) {
    const orders = await t.list('orders', { [x.col]: id, status: 'delivered', [x.paid]: null, delivered_at: { $lte: until } }, { project: { restaurant_due: 1, rider_pay: 1, cash_taken: 1, upi_state: 1, 'bill.tip': 1 } }), fixes = await t.list('adjustments', { [x.col]: id, payout_id: null, at: { $lte: until } });
    return { orders, fixes, amount: total(orders, x.worth) + total(fixes, (f) => f.amount) };
  }

  /** What is still to be settled, the last payouts, and the last 14 days. */
  async function statement(side, id) {
    const x = SIDE[side], until = Date.now();
    const [open, payouts, days, orders, fixes] = await Promise.all([
      lines(db, x, id, until), db.list('payouts', { [x.col]: id }, { sort: { id: -1 }, limit: 20 }),
      db.agg('orders', [{ $match: { [x.col]: id, status: 'delivered', delivered_at: { $gt: until - 15 * DAY } } }, { $group: { _id: $day('$delivered_at'), n: { $sum: 1 }, amount: { $sum: side === 'rider' ? '$rider_pay' : '$restaurant_due' } } }]),
      db.list('orders', { [x.col]: id, status: 'delivered' }, { sort: { delivered_at: -1 }, limit: 50 }), db.list('adjustments', { [x.col]: id }, { sort: { id: -1 }, limit: 30 }),
    ]);
    const by = new Map(days.map((d) => [d._id, d])), o = open.orders;
    return {
      due: { cash: total(o.filter((z) => z.upi_state !== 'open'), (z) => z.cash_taken), upiOpen: total(o.filter((z) => z.upi_state === 'open'), (z) => z.cash_taken), tips: total(o, (z) => z.bill.tip ?? 0), earned: total(o, (z) => z.rider_pay), amount: open.amount, orders: o.length, fixes: total(open.fixes, (f) => f.amount), until },
      fixes: fixes.map((f) => ({ amount: f.amount, reason: f.reason, at: f.at, paid: f.payout_id !== null })), payouts: payouts.map(payout), days: lastDays(14).map((day) => ({ day, orders: by.get(day)?.n ?? 0, amount: by.get(day)?.amount ?? 0 })),
      orders: orders.map((z) => ({ id: z.id, fee: z.commission + z.commission_gst, due: z.restaurant_due, pay: z.rider_pay, cash: z.cash_taken, metres: z.metres, at: z.delivered_at, paid: z[x.paid] !== null, number: orderNumber(z.id), ...(side === 'restaurant' ? { food: z.bill.itemTotal + z.bill.packing } : {}) })),
    };
  }
  const payout = (p) => ({ id: p.id, amount: p.amount, orders: p.orders, reference: p.reference, at: p.at });

  /** Writes down that the money moved. The bank or UPI transfer itself is made by the office. expected guards against an order that came in meanwhile. */
  async function settle(side, id, b, staff) {
    const x = SIDE[side], reference = check.text(b.reference, 'the bank or UPI reference', { min: 3, max: 80 });
    const p = await db.tx(async (t) => {
      const who = await t.lock(x.table, { id }) ?? missing();
      if (who.upi_changed_at > Date.now() - DAY && !b.sure) throw new ApiError(409, 'The UPI ID was changed less than a day ago. Call them and ask before you pay.', { ask: true });
      const until = check.int(b.until, 'Time', { max: Date.now() + MIN }), { orders, fixes, amount } = await lines(t, x, id, until);
      if (side === 'rider' && orders.some((o) => o.upi_state === 'open')) throw new ApiError(409, 'First check the UPI payments of this rider.');
      if (!orders.length && !fixes.length) throw new ApiError(409, 'There is nothing to settle');
      if (amount !== b.expected) throw new ApiError(409, `The amount is now ₹${amount}. Look again before you pay.`);
      const made = await t.add('payouts', { [x.col]: id, amount, orders: orders.length, reference, paid_by: staff });
      // every order and correction is marked here; when one of them changed meanwhile, all of this starts again
      if (await t.set('orders', { id: { $in: orders.map((o) => o.id) }, [x.paid]: null }, { [x.paid]: made.id }) !== orders.length || await t.set('adjustments', { id: { $in: fixes.map((f) => f.id) }, payout_id: null }, { payout_id: made.id }) !== fixes.length) throw new ApiError(409, 'Something changed just now. Look again before you pay.');
      return payout(made);
    });
    live.to(side === 'rider' ? 'rider' : 'partner', id, 'money', {});
    return p;
  }
  /** Everybody with money open, the largest first. */
  async function open(side) {
    const x = SIDE[side], [orders, fixes] = await Promise.all([
      db.agg('orders', [{ $match: { status: 'delivered', [x.paid]: null, [x.col]: { $ne: null } } }, { $group: { _id: `$${x.col}`, amount: { $sum: x.$worth }, orders: { $sum: 1 }, cash: { $sum: '$cash_taken' } } }]),
      db.agg('adjustments', [{ $match: { payout_id: null, [x.col]: { $ne: null } } }, { $group: { _id: `$${x.col}`, amount: { $sum: '$amount' } } }])]), all = new Map();
    for (const z of [...orders, ...fixes]) { const a = all.get(z._id) ?? { amount: 0, orders: 0, cash: 0 }; all.set(z._id, { amount: a.amount + z.amount, orders: a.orders + (z.orders ?? 0), cash: a.cash + (z.cash ?? 0) }); }
    return (await db.list(x.table, { id: { $in: [...all.keys()] } })).map((p) => ({ id: p.id, name: p.name, phone: p.phone, upi: p.upi, ...all.get(p.id) })).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 1000);
  }
  /** UPI payments the riders reported, for the office to find in the bank. */
  async function upi() {
    const list = await db.list('orders', { upi_state: 'open', rider_payout: null, rider_id: { $ne: null } }, { sort: { id: 1 }, limit: 300 }), names = new Map((await db.list('riders', { id: { $in: list.map((o) => o.rider_id) } })).map((d) => [d.id, d.name]));
    return list.map((o) => ({ id: o.id, total: o.total, ref: o.upi_ref, at: o.delivered_at, rider: names.get(o.rider_id), number: orderNumber(o.id) }));
  }

  /** From the first moment of one day to the last of another. */
  const span = (q) => { const ok = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d; if (!ok(q.from) || !ok(q.to)) throw new ApiError(400, 'Choose the days'); return { $gte: dayAt(q.from), $lt: dayAt(q.to) + DAY }; };
  const $tax = (i) => ({ $ifNull: [{ $arrayElemAt: ['$bill.tax.amount', i] }, 0] }), $sales = { $add: ['$total', '$wallet'] };
  /** What stays with us from one order. */
  const $kept = { $subtract: [$sales, { $add: ['$bill.gst', '$restaurant_due', '$rider_pay', '$commission_gst'] }] };
  /** Sales, taxes and what is left, for any days. */
  async function report(q) {
    const at = span(q), done = { $match: { status: 'delivered', delivered_at: at } }, sum = (v) => ({ $sum: v });
    const [[all], shops, days, cancelled, fixes, gifts, owed] = await Promise.all([
      db.agg('orders', [done, { $group: { _id: null, orders: sum(1), sales: sum($sales), food: sum({ $add: ['$bill.itemTotal', '$bill.packing'] }), discount: sum('$bill.discount'), delivery: sum('$bill.delivery'), platform: sum('$bill.platform'), tips: sum('$bill.tip'), gstFood: sum($tax(0)), gstFees: sum($tax(1)), commission: sum('$commission'), gstCommission: sum('$commission_gst'), toRestaurants: sum('$restaurant_due'), toRiders: sum('$rider_pay'), kept: sum($kept) } }]),
      db.agg('orders', [done, { $group: { _id: '$restaurant_id', orders: sum(1), sales: sum($sales), commission: sum('$commission') } }, { $sort: { sales: -1 } }, { $limit: 100 }, { $lookup: { from: 'restaurants', localField: '_id', foreignField: '_id', as: 'r' } }]),
      db.agg('orders', [done, { $group: { _id: $day('$delivered_at'), orders: sum(1), sales: sum($sales) } }, { $sort: { _id: 1 } }]),
      db.agg('orders', [{ $match: { status: 'cancelled', placed_at: at } }, { $group: { _id: '$cancelled_by', orders: sum(1) } }, { $sort: { orders: -1, _id: 1 } }]),
      db.sum('adjustments', { at }, 'amount'),
      // refunds and gifts cost money; what a refused order took from a wallet is not given back
      Promise.all([db.sum('wallet', { at, kind: { $in: ['refund', 'gift'] } }, 'amount'), db.agg('wallet', [{ $match: { at, kind: 'use' } }, { $lookup: { from: 'orders', localField: 'order_id', foreignField: '_id', as: 'o' } }, { $match: { 'o.status': 'cancelled', 'o.fault': 'customer' } }, { $group: { _id: null, n: sum('$amount') } }])]).then(([a, [b]]) => a + (b?.n ?? 0)),
      db.sum('wallet', {}, 'amount'),
    ]);
    const { _id, ...a } = all ?? Object.fromEntries(['orders', 'sales', 'food', 'discount', 'delivery', 'platform', 'tips', 'gstFood', 'gstFees', 'commission', 'gstCommission', 'toRestaurants', 'toRiders', 'kept'].map((k) => [k, 0]));
    return { all: { ...a, fixes, gifts, left: a.kept - fixes - gifts, walletOwed: owed }, restaurants: shops.map((r) => ({ id: r._id, name: r.r[0]?.name, orders: r.orders, sales: r.sales, commission: r.commission })), days: days.map((d) => ({ day: d._id, orders: d.orders, sales: d.sales })), cancelled: cancelled.map((c) => ({ by: c._id, orders: c.orders })) };
  }
  const cell = (v) => { const s = String(v ?? ''), safe = typeof v !== 'number' && /^[=+@\-\t\r]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; };
  const clock = (ms) => new Date(ms + 330 * MIN).toISOString().slice(0, 16).replace('T', ' ');
  /** One line per delivered order, for the accountant. */
  async function* csv(q) {
    const at = span(q), shops = new Map(), name = async (ids) => { const miss = [...new Set(ids)].filter((i) => !shops.has(i)); if (miss.length) for (const r of await db.list('restaurants', { id: { $in: miss } })) shops.set(r.id, r); };
    yield `\ufeff${['Order', 'Delivered', 'Restaurant', 'GSTIN', 'Food', 'Packing', 'Discount', 'Delivery', 'Platform fee', 'GST food', 'GST fees', 'Tip', 'Wallet', 'Collected', 'Paid by', 'Commission', 'GST commission', 'Restaurant gets', 'Rider gets'].join(',')}\n`;
    for (let after = 0; ;) {
      const rows = await db.list('orders', { status: 'delivered', delivered_at: at, id: { $gt: after } }, { sort: { id: 1 }, limit: 1000 }); if (!rows.length) break; await name(rows.map((o) => o.restaurant_id));
      yield rows.map((o) => { const r = shops.get(o.restaurant_id), b = o.bill; return [orderNumber(o.id), clock(o.delivered_at), r.name, r.gstin, b.itemTotal, b.packing, b.discount, b.delivery, b.platform, b.tax?.[0]?.amount ?? 0, b.tax?.[1]?.amount ?? 0, b.tip, o.wallet, o.total, o.upi_state === 'found' ? 'UPI' : 'Cash', o.commission, o.commission_gst, o.restaurant_due, o.rider_pay].map(cell).join(','); }).join('\n') + '\n';
      after = rows.at(-1).id;
    }
    const fixes = await db.list('adjustments', { at }), riders = new Map((await db.list('riders', { id: { $in: fixes.map((f) => f.rider_id).filter(Boolean) } })).map((d) => [d.id, d.name])); await name(fixes.map((f) => f.restaurant_id).filter(Boolean));
    const rest = [...fixes.map((f) => ({ ...f, who: f.restaurant_id ? shops.get(f.restaurant_id)?.name : riders.get(f.rider_id) })), ...(await db.list('wallet', { at, kind: { $in: ['refund', 'gift'] } })).map((w) => ({ ...w, who: 'Customer wallet' }))].sort((a, b) => a.at - b.at);
    if (rest.length) yield `\nCorrections and refunds\nOrder,When,To,Reason,Amount\n${rest.map((x) => [x.order_id ? orderNumber(x.order_id) : '', clock(x.at), x.who, x.reason, x.amount].map(cell).join(',')).join('\n')}\n`;
  }
  return { statement, settle, open, upi, report, csv, $kept, $sales };
}
