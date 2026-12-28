import { check } from '../lib/check.js';
import { ApiError, missing } from '../lib/errors.js';
import { orderNumber } from './orders.js';

const IST = "AT TIME ZONE 'Asia/Kolkata'";
const SIDE = {
  // what one delivered order is worth to each side. A rider keeps cash from customers, so that is taken off.
  restaurant: { col: 'restaurant_id', paid: 'restaurant_payout', worth: 'restaurant_due', table: 'restaurants' },
  rider: { col: 'rider_id', paid: 'rider_payout', worth: 'rider_pay - cash_taken', table: 'riders' },
};

export function makeMoney({ db, live }) {
  // orders and corrections in one list, up to a moment that both sides saw
  const LINES = (x) => `SELECT id, NULL::bigint adj, (${x.worth}) amount, delivered_at at FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND ${x.paid} IS NULL AND delivered_at <= $2
    UNION ALL SELECT order_id, id, amount, at FROM adjustments WHERE ${x.col} = $1 AND payout_id IS NULL AND at <= $2`;

  /** What is still to be settled, the last payouts, and the last 14 days. */
  async function statement(side, id) {
    const x = SIDE[side], until = new Date();
    const [due, open, payouts, days, orders, fixes] = await Promise.all([
      db.get(`SELECT COALESCE(sum(amount), 0)::int amount, count(*) FILTER (WHERE adj IS NULL) orders, COALESCE(sum(amount) FILTER (WHERE adj IS NOT NULL), 0)::int fixes FROM (${LINES(x)}) z`, id, until),
      db.get(`SELECT COALESCE(sum(cash_taken) FILTER (WHERE upi_state <> 'open'), 0)::int cash, COALESCE(sum(cash_taken) FILTER (WHERE upi_state = 'open'), 0)::int "upiOpen", COALESCE(sum((bill->>'tip')::int), 0)::int tips, COALESCE(sum(rider_pay), 0)::int earned FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND ${x.paid} IS NULL`, id),
      db.all(`SELECT id, amount, orders, reference, at FROM payouts WHERE ${x.col} = $1 ORDER BY id DESC LIMIT 20`, id),
      db.all(`SELECT to_char(d, 'YYYY-MM-DD') "day", COALESCE(o.n, 0)::int orders, COALESCE(o.amount, 0)::int amount FROM generate_series((now() ${IST})::date - 13, (now() ${IST})::date, '1 day') d
        LEFT JOIN (SELECT (delivered_at ${IST})::date "day", count(*) n, sum(${side === 'rider' ? 'rider_pay' : 'restaurant_due'}) amount FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND delivered_at > now() - interval '15 days' GROUP BY 1) o ON o."day" = d ORDER BY d`, id),
      db.all(`SELECT id, total, bill, commission + commission_gst fee, restaurant_due due, rider_pay pay, cash_taken cash, metres, delivered_at at, ${x.paid} IS NOT NULL paid FROM orders WHERE ${x.col} = $1 AND status = 'delivered' ORDER BY delivered_at DESC LIMIT 50`, id),
      db.all(`SELECT amount, reason, at, payout_id IS NOT NULL paid FROM adjustments WHERE ${x.col} = $1 ORDER BY id DESC LIMIT 30`, id),
    ]);
    return { due: { ...open, ...due, until: until.getTime() }, fixes, payouts, days, orders: orders.map(({ bill, total, ...o }) => ({ ...o, number: orderNumber(o.id), ...(side === 'restaurant' ? { food: bill.itemTotal + bill.packing } : {}) })) };
  }

  /** Writes down that the money moved. The bank or UPI transfer itself is made by the office. expected guards against an order that came in meanwhile. */
  async function settle(side, id, b, staff) {
    const x = SIDE[side], reference = check.text(b.reference, 'the bank or UPI reference', { min: 3, max: 80 });
    const p = await db.tx(async (t) => {
      const who = await t.get(`SELECT upi_changed_at FROM ${x.table} WHERE id = $1 FOR UPDATE`, id) ?? missing();
      if (who.upi_changed_at > Date.now() - 86400_000 && !b.sure) throw new ApiError(409, 'The UPI ID was changed less than a day ago. Call them and ask before you pay.', { ask: true });
      const until = new Date(check.int(b.until, 'Time', { max: Date.now() + 60_000 }));
      if (await t.get(`SELECT 1 FROM orders WHERE ${x.col} = $1 AND ${x.paid} IS NULL AND delivered_at <= $2 AND upi_state = 'open' AND ${side === 'rider'} LIMIT 1`, id, until)) throw new ApiError(409, 'First check the UPI payments of this rider.');
      await t.run(`SELECT 1 FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND ${x.paid} IS NULL ORDER BY id FOR UPDATE`, id);
      const rows = await t.all(LINES(x), id, until), amount = rows.reduce((n, r) => n + r.amount, 0);
      if (!rows.length) throw new ApiError(409, 'There is nothing to settle');
      if (amount !== b.expected) throw new ApiError(409, `The amount is now ₹${amount}. Look again before you pay.`);
      const p = await t.get(`INSERT INTO payouts (${x.col}, amount, orders, reference, paid_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, amount, orders, reference, at`, id, amount, rows.filter((r) => !r.adj).length, reference, staff);
      await t.run(`UPDATE orders SET ${x.paid} = $2 WHERE id = ANY($1)`, rows.filter((r) => !r.adj).map((r) => r.id), p.id);
      await t.run('UPDATE adjustments SET payout_id = $2 WHERE id = ANY($1)', rows.filter((r) => r.adj).map((r) => r.adj), p.id);
      return p;
    });
    live.to(side === 'rider' ? 'rider' : 'partner', id, 'money', {});
    return p;
  }
  /** Everybody with money open, the largest first. */
  const open = async (side) => { const x = SIDE[side]; return db.all(`SELECT p.id, p.name, p.phone, p.upi, sum(z.amount)::int amount, count(*) FILTER (WHERE NOT z.fix) orders, sum(z.cash)::int cash FROM (
    SELECT ${x.col} who, (${x.worth}) amount, cash_taken cash, false fix FROM orders WHERE status = 'delivered' AND ${x.paid} IS NULL AND ${x.col} IS NOT NULL UNION ALL SELECT ${x.col}, amount, 0, true FROM adjustments WHERE payout_id IS NULL AND ${x.col} IS NOT NULL) z JOIN ${x.table} p ON p.id = z.who GROUP BY p.id ORDER BY abs(sum(z.amount)) DESC LIMIT 1000`); };
  /** UPI payments the riders reported, for the office to find in the bank. */
  const upi = async () => (await db.all("SELECT o.id, o.total, o.upi_ref ref, o.delivered_at at, d.name rider FROM orders o JOIN riders d ON d.id = o.rider_id WHERE o.upi_state = 'open' AND o.rider_payout IS NULL ORDER BY o.id LIMIT 300")).map((o) => ({ ...o, number: orderNumber(o.id) }));

  const FROM = `FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status = 'delivered' AND (o.delivered_at ${IST})::date BETWEEN $1::date AND $2::date`;
  const span = (q) => { const ok = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d; if (!ok(q.from) || !ok(q.to)) throw new ApiError(400, 'Choose the days'); return [q.from, q.to]; };
  const tax = (i) => `COALESCE((o.bill#>>'{tax,${i},amount}')::int, 0)`;
  /** Sales, taxes and what is left, for any days. */
  async function report(q) {
    const p = span(q);
    const [all, restaurants, days, cancelled, fixes, gifts, owed] = await Promise.all([
      db.get(`SELECT count(*) orders, COALESCE(sum(total + wallet), 0)::int sales, COALESCE(sum((bill->>'itemTotal')::int + (bill->>'packing')::int), 0)::int food, COALESCE(sum((bill->>'discount')::int), 0)::int discount, COALESCE(sum((bill->>'delivery')::int), 0)::int delivery, COALESCE(sum((bill->>'platform')::int), 0)::int platform, COALESCE(sum((bill->>'tip')::int), 0)::int tips, COALESCE(sum(${tax(0)}), 0)::int "gstFood", COALESCE(sum(${tax(1)}), 0)::int "gstFees", COALESCE(sum(commission), 0)::int commission, COALESCE(sum(commission_gst), 0)::int "gstCommission", COALESCE(sum(restaurant_due), 0)::int "toRestaurants", COALESCE(sum(rider_pay), 0)::int "toRiders", COALESCE(sum(total + wallet - (bill->>'gst')::int - restaurant_due - rider_pay - commission_gst), 0)::int kept ${FROM}`, ...p),
      db.all(`SELECT r.id, r.name, count(*) orders, sum(o.total + o.wallet)::int sales, sum(commission)::int commission ${FROM} GROUP BY r.id ORDER BY 4 DESC LIMIT 100`, ...p),
      db.all(`SELECT to_char((o.delivered_at ${IST})::date, 'YYYY-MM-DD') "day", count(*) orders, sum(o.total + o.wallet)::int sales ${FROM} GROUP BY 1 ORDER BY 1`, ...p),
      db.all(`SELECT cancelled_by "by", count(*) orders FROM orders WHERE status = 'cancelled' AND (placed_at ${IST})::date BETWEEN $1::date AND $2::date GROUP BY 1 ORDER BY 2 DESC`, ...p),
      db.get(`SELECT COALESCE(sum(amount), 0)::int n FROM adjustments WHERE (at ${IST})::date BETWEEN $1::date AND $2::date`, ...p),
      // refunds and gifts cost money; what a refused order took from a wallet is not given back
      db.get(`SELECT COALESCE(sum(amount) FILTER (WHERE w.kind IN ('refund','gift')), 0)::int + COALESCE(sum(amount) FILTER (WHERE w.kind = 'use' AND o.status = 'cancelled' AND o.fault = 'customer'), 0)::int n FROM wallet w LEFT JOIN orders o ON o.id = w.order_id WHERE (w.at ${IST})::date BETWEEN $1::date AND $2::date`, ...p),
      db.get('SELECT COALESCE(sum(amount), 0)::int n FROM wallet'),
    ]);
    Object.assign(all, { fixes: fixes.n, gifts: gifts.n, left: all.kept - fixes.n - gifts.n, walletOwed: owed.n });
    return { all, restaurants, days, cancelled };
  }
  const cell = (v) => { const s = String(v ?? ''), safe = typeof v !== 'number' && /^[=+@\-\t\r]/.test(s) ? `'${s}` : s; return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe; };
  /** One line per delivered order, for the accountant. */
  async function* csv(q) {
    const p = span(q); yield `\ufeff${['Order', 'Delivered', 'Restaurant', 'GSTIN', 'Food', 'Packing', 'Discount', 'Delivery', 'Platform fee', 'GST food', 'GST fees', 'Tip', 'Wallet', 'Collected', 'Paid by', 'Commission', 'GST commission', 'Restaurant gets', 'Rider gets'].join(',')}\n`;
    for (let after = 0; ;) {
      const rows = await db.all(`SELECT o.id, to_char(o.delivered_at ${IST}, 'YYYY-MM-DD HH24:MI') at, r.name, r.gstin, o.bill, ${tax(0)} g1, ${tax(1)} g2, o.wallet, o.total, CASE WHEN o.upi_state = 'found' THEN 'UPI' ELSE 'Cash' END paid, o.commission, o.commission_gst, o.restaurant_due, o.rider_pay ${FROM} AND o.id > $3 ORDER BY o.id LIMIT 1000`, ...p, after);
      if (!rows.length) break;
      yield rows.map((o) => [orderNumber(o.id), o.at, o.name, o.gstin, o.bill.itemTotal, o.bill.packing, o.bill.discount, o.bill.delivery, o.bill.platform, o.g1, o.g2, o.bill.tip, o.wallet, o.total, o.paid, o.commission, o.commission_gst, o.restaurant_due, o.rider_pay].map(cell).join(',')).join('\n') + '\n';
      after = rows.at(-1).id;
    }
    const rest = await db.all(`SELECT to_char(a.at ${IST}, 'YYYY-MM-DD HH24:MI') at, COALESCE(r.name, d.name) who, a.reason, a.amount, a.order_id FROM adjustments a LEFT JOIN restaurants r ON r.id = a.restaurant_id LEFT JOIN riders d ON d.id = a.rider_id WHERE (a.at ${IST})::date BETWEEN $1::date AND $2::date
      UNION ALL SELECT to_char(at ${IST}, 'YYYY-MM-DD HH24:MI'), 'Customer wallet', reason, amount, order_id FROM wallet WHERE kind IN ('refund','gift') AND (at ${IST})::date BETWEEN $1::date AND $2::date ORDER BY 1`, ...p);
    if (rest.length) yield `\nCorrections and refunds\nOrder,When,To,Reason,Amount\n${rest.map((x) => [x.order_id ? orderNumber(x.order_id) : '', x.at, x.who, x.reason, x.amount].map(cell).join(',')).join('\n')}\n`;
  }
  return { statement, settle, open, upi, report, csv };
}
