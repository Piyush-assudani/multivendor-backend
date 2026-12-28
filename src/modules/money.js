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
  /** What is still to be settled, the last payouts, and the last 14 days. */
  async function statement(side, id) {
    const x = SIDE[side];
    const [due, payouts, days, orders] = await Promise.all([
      db.get(`SELECT COALESCE(sum(${x.worth}), 0)::int amount, count(*) orders, COALESCE(sum(cash_taken), 0)::int cash, COALESCE(sum(rider_pay), 0)::int earned FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND ${x.paid} IS NULL`, id),
      db.all(`SELECT id, amount, orders, reference, at FROM payouts WHERE ${x.col} = $1 ORDER BY id DESC LIMIT 20`, id),
      db.all(`SELECT to_char(d, 'YYYY-MM-DD') "day", COALESCE(o.n, 0)::int orders, COALESCE(o.amount, 0)::int amount FROM generate_series((now() ${IST})::date - 13, (now() ${IST})::date, '1 day') d
        LEFT JOIN (SELECT (delivered_at ${IST})::date "day", count(*) n, sum(${side === 'rider' ? 'rider_pay' : 'restaurant_due'}) amount FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND delivered_at > now() - interval '15 days' GROUP BY 1) o ON o."day" = d ORDER BY d`, id),
      db.all(`SELECT id, total, bill, commission + commission_gst fee, restaurant_due due, rider_pay pay, cash_taken cash, metres, delivered_at at, ${x.paid} IS NOT NULL paid FROM orders WHERE ${x.col} = $1 AND status = 'delivered' ORDER BY delivered_at DESC LIMIT 50`, id),
    ]);
    return { due, payouts, days, orders: orders.map(({ bill, total, ...o }) => ({ ...o, number: orderNumber(o.id), ...(side === 'restaurant' ? { food: bill.itemTotal + bill.packing } : {}) })) };
  }

  /** Writes down that the money moved. The bank or UPI transfer itself is made by the office. expected guards against an order that came in meanwhile. */
  async function settle(side, id, b, staff) {
    const x = SIDE[side], reference = check.text(b.reference, 'the bank or UPI reference', { min: 3, max: 80 });
    const p = await db.tx(async (t) => {
      await t.get(`SELECT 1 FROM ${x.table} WHERE id = $1 FOR UPDATE`, id) ?? missing();
      const rows = await t.all(`SELECT id, (${x.worth}) amount FROM orders WHERE ${x.col} = $1 AND status = 'delivered' AND ${x.paid} IS NULL ORDER BY id FOR UPDATE`, id), amount = rows.reduce((n, r) => n + r.amount, 0);
      if (!rows.length) throw new ApiError(409, 'There is nothing to settle');
      if (amount !== b.expected) throw new ApiError(409, `The amount is now ₹${amount}. Look again before you pay.`);
      const p = await t.get(`INSERT INTO payouts (${x.col}, amount, orders, reference, paid_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, amount, orders, reference, at`, id, amount, rows.length, reference, staff);
      await t.run(`UPDATE orders SET ${x.paid} = $2 WHERE id = ANY($1)`, rows.map((r) => r.id), p.id);
      return p;
    });
    live.to(side === 'rider' ? 'rider' : 'partner', id, 'money', {});
    return p;
  }
  /** Everybody with money open, the largest first. */
  const open = async (side) => { const x = SIDE[side]; return db.all(`SELECT p.id, p.name, p.phone, p.upi, sum(${x.worth})::int amount, count(*) orders, sum(o.cash_taken)::int cash FROM orders o JOIN ${x.table} p ON p.id = o.${x.col} WHERE o.status = 'delivered' AND o.${x.paid} IS NULL GROUP BY p.id ORDER BY abs(sum(${x.worth})) DESC LIMIT 200`); };
  return { statement, settle, open };
}
