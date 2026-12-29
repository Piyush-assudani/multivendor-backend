import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { ApiError, bad } from '../lib/errors.js';

const TODAY = "(now() AT TIME ZONE 'Asia/Kolkata')::date", ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Bring a friend, and the daily goals of riders. Both are switched on and priced by the office. */
export function makeGrowth({ db, redis, content }) {
  async function invite(userId) {
    const { invite: i } = await content.all(); let u = await db.get('SELECT invite_code, invited_by FROM users WHERE id = $1', userId);
    for (let n = 0; !u.invite_code && n < 5; n++) { const code = [...crypto.randomBytes(7)].map((b) => ABC[b % ABC.length]).join(''); try { await db.run('UPDATE users SET invite_code = $2 WHERE id = $1 AND invite_code IS NULL', userId, code); } catch (e) { if (e.code !== '23505') throw e; } u = await db.get('SELECT invite_code, invited_by FROM users WHERE id = $1', userId); }
    const c = await db.get('SELECT count(*) joined, count(*) FILTER (WHERE invite_paid) ordered FROM users WHERE invited_by = $1', userId);
    return { ...i, code: u.invite_code, used: !!u.invited_by, joined: c.joined, ordered: c.ordered, canUse: !u.invited_by && !(await db.get("SELECT 1 FROM orders WHERE user_id = $1 AND status <> 'cancelled' UNION ALL SELECT 1 FROM users WHERE id = $1 AND ordered LIMIT 1", userId)) };
  }
  async function accept(userId, body) {
    const { invite: i } = await content.all(); if (!i.on) bad('Invites are switched off right now');
    await redis.limit(`invite:${userId}`, 10, 3600_000); const code = check.text(body.code, 'the code', { min: 4, max: 12 }).toUpperCase(), by = await db.get('SELECT id FROM users WHERE invite_code = $1 AND NOT blocked', code);
    if (!by) bad('This code does not exist'); if (by.id === userId) bad('This is your own code');
    if (!(await db.run("UPDATE users u SET invited_by = $2 WHERE id = $1 AND invited_by IS NULL AND NOT ordered AND NOT EXISTS (SELECT 1 FROM orders WHERE user_id = u.id AND status <> 'cancelled')", userId, by.id))) throw new ApiError(409, 'A code counts only before your first order');
    return invite(userId);
  }
  /** Runs in the transaction of a delivery. Gives back what has to be told to whom. */
  async function delivered(t, o) {
    const c = await content.all(), tell = [];
    if (c.invite.on) {
      const u = await t.get('SELECT invited_by FROM users WHERE id = $1 AND invited_by IS NOT NULL AND NOT invite_paid FOR UPDATE', o.user_id);
      if (u && o.bill.itemTotal >= c.invite.min) {
        await t.run('UPDATE users SET invite_paid = true WHERE id = $1', o.user_id);
        const gift = async (id, amount, reason) => { if (amount) { await t.run("INSERT INTO wallet (user_id, amount, kind, reason, order_id, actor) VALUES ($1,$2,'gift',$3,$4,'auto')", id, amount, reason, o.id); tell.push(['customer', id, `₹${amount} is in your wallet`, reason]); } };
        await gift(o.user_id, c.invite.friend, 'Welcome gift for your first order');
        // twenty friends a month is plenty for a person, more than that is a business with many SIM cards
        if ((await t.get("SELECT count(*) n FROM wallet WHERE user_id = $1 AND kind = 'gift' AND reason = 'A friend you invited has ordered' AND at > now() - interval '30 days'", u.invited_by)).n < 20 && !(await t.get("SELECT 1 FROM users WHERE id = $1 AND (blocked OR phone LIKE 'deleted-%')", u.invited_by))) await gift(u.invited_by, c.invite.you, 'A friend you invited has ordered');
      }
    }
    if (o.rider_id && c.goals.length) {
      const done = 1 + (await t.get(`SELECT count(*) n FROM orders WHERE rider_id = $1 AND status = 'delivered' AND id <> $2 AND (delivered_at AT TIME ZONE 'Asia/Kolkata')::date = ${TODAY}`, o.rider_id, o.id)).n;
      for (const g of c.goals.filter((x) => x.orders <= done)) if (await t.run(`INSERT INTO goals_paid (rider_id, day, orders, bonus) VALUES ($1, ${TODAY}, $2, $3) ON CONFLICT DO NOTHING`, o.rider_id, g.orders, g.bonus)) { await t.run("INSERT INTO adjustments (order_id, rider_id, amount, reason, actor) VALUES ($1,$2,$3,$4,'auto')", o.id, o.rider_id, g.bonus, `Bonus for ${g.orders} orders in a day`); tell.push(['rider', o.rider_id, `₹${g.bonus} bonus is yours`, `${g.orders} orders today. Well done!`]); }
    }
    return tell;
  }
  /** Today of a rider: orders done, goals, and where kitchens are waiting. */
  async function today(riderId) {
    const c = await content.all(), d = await db.get(`SELECT count(*) done, COALESCE(sum(rider_pay), 0)::int pay FROM orders WHERE rider_id = $1 AND status = 'delivered' AND (delivered_at AT TIME ZONE 'Asia/Kolkata')::date = ${TODAY}`, riderId), paid = await db.all(`SELECT orders, bonus FROM goals_paid WHERE rider_id = $1 AND day = ${TODAY}`, riderId);
    const busy = await db.all("SELECT r.area, count(*) n FROM orders o JOIN restaurants r ON r.id = o.restaurant_id JOIN riders d ON d.id = $1 AND d.lat IS NOT NULL WHERE o.placed_at > now() - interval '45 minutes' AND o.status <> 'cancelled' AND r.lat BETWEEN d.lat - 0.15 AND d.lat + 0.15 AND r.lng BETWEEN d.lng - 0.15 AND d.lng + 0.15 GROUP BY 1 HAVING count(*) > 1 ORDER BY 2 DESC LIMIT 3", riderId);
    return { done: d.done, pay: d.pay + paid.reduce((n, x) => n + x.bonus, 0), goals: c.goals.map((g) => ({ ...g, paid: paid.some((p) => p.orders === g.orders) })), busy };
  }
  return { invite, accept, delivered, today };
}
