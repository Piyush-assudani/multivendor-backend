import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { ApiError, bad } from '../lib/errors.js';
import { taken } from '../infra/db.js';
import { box, DAY, dayName, dayStart, MIN } from '../lib/time.js';

const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Bring a friend, and the daily goals of riders. Both are switched on and priced by the office. */
export function makeGrowth({ db, redis, content }) {
  async function invite(userId) {
    const { invite: i } = await content.all(); let u = await db.one('users', { id: userId });
    for (let n = 0; !u.invite_code && n < 5; n++) { const code = [...crypto.randomBytes(7)].map((b) => ABC[b % ABC.length]).join(''); try { await db.set('users', { id: userId, invite_code: null }, { invite_code: code }); } catch (e) { if (!taken(e)) throw e; } u = await db.one('users', { id: userId }); }
    const [joined, ordered] = await Promise.all([db.count('users', { invited_by: userId }), db.count('users', { invited_by: userId, invite_paid: true })]);
    return { ...i, code: u.invite_code, used: !!u.invited_by, joined, ordered, canUse: !u.invited_by && !u.ordered && !(await db.exists('orders', { user_id: userId, status: { $ne: 'cancelled' } })) };
  }
  async function accept(userId, body) {
    const { invite: i } = await content.all(); if (!i.on) bad('Invites are switched off right now');
    await redis.limit(`invite:${userId}`, 10, 3600_000); const code = check.text(body.code, 'the code', { min: 4, max: 12 }).toUpperCase(), by = await db.one('users', { invite_code: code, blocked: false });
    if (!by) bad('This code does not exist'); if (by.id === userId) bad('This is your own code');
    if (!await db.tx(async (t) => { const u = await t.lock('users', { id: userId }); return !u.invited_by && !u.ordered && !await t.exists('orders', { user_id: userId, status: { $ne: 'cancelled' } }) && await t.set('users', { id: userId }, { invited_by: by.id }); })) throw new ApiError(409, 'A code counts only before your first order');
    return invite(userId);
  }
  /** Runs in the transaction of a delivery. Gives back what has to be told to whom. */
  async function delivered(t, o) {
    const c = await content.all(), tell = [];
    if (c.invite.on) {
      const u = await t.lock('users', { id: o.user_id, invited_by: { $ne: null }, invite_paid: false });
      if (u && o.bill.itemTotal >= c.invite.min) {
        await t.set('users', { id: o.user_id }, { invite_paid: true });
        const gift = async (id, amount, reason) => { if (amount) { await t.add('wallet', { user_id: id, amount, kind: 'gift', reason, order_id: o.id, actor: 'auto' }); tell.push(['customer', id, `₹${amount} is in your wallet`, reason]); } };
        await gift(o.user_id, c.invite.friend, 'Welcome gift for your first order');
        // twenty friends a month is plenty for a person, more than that is a business with many SIM cards
        if (await t.count('wallet', { user_id: u.invited_by, kind: 'gift', reason: 'A friend you invited has ordered', at: { $gt: Date.now() - 30 * DAY } }) < 20 && !(await t.exists('users', { id: u.invited_by, $or: [{ blocked: true }, { phone: /^deleted-/ }] }))) await gift(u.invited_by, c.invite.you, 'A friend you invited has ordered');
      }
    }
    if (o.rider_id && c.goals.length) {
      const done = 1 + await t.count('orders', { rider_id: o.rider_id, status: 'delivered', id: { $ne: o.id }, delivered_at: { $gte: dayStart() } });
      for (const g of c.goals.filter((x) => x.orders <= done)) if (await t.addNew('goals_paid', { id: `${o.rider_id}:${dayName()}:${g.orders}`, rider_id: o.rider_id, day: dayName(), orders: g.orders, bonus: g.bonus })) { await t.add('adjustments', { order_id: o.id, rider_id: o.rider_id, amount: g.bonus, reason: `Bonus for ${g.orders} orders in a day`, actor: 'auto' }); tell.push(['rider', o.rider_id, `₹${g.bonus} bonus is yours`, `${g.orders} orders today. Well done!`]); }
    }
    return tell;
  }
  /** Today of a rider: orders done, goals, and where kitchens are waiting. */
  async function today(riderId) {
    const c = await content.all(), [list, paid, me] = await Promise.all([db.list('orders', { rider_id: riderId, status: 'delivered', delivered_at: { $gte: dayStart() } }, { project: { rider_pay: 1 } }), db.list('goals_paid', { rider_id: riderId, day: dayName() }), db.one('riders', { id: riderId })]), d = { done: list.length, pay: list.reduce((n, o) => n + o.rider_pay, 0) };
    const busy = me?.lat == null ? [] : await (async () => {
      const near = new Map((await db.list('restaurants', box(me.lat, me.lng, 0.15), { project: { area: 1 } })).map((r) => [r.id, r.area])), n = {};
      for (const o of await db.list('orders', { placed_at: { $gt: Date.now() - 45 * MIN }, status: { $ne: 'cancelled' }, restaurant_id: { $in: [...near.keys()] } }, { project: { restaurant_id: 1 } })) { const a = near.get(o.restaurant_id); n[a] = (n[a] ?? 0) + 1; }
      return Object.entries(n).filter((x) => x[1] > 1).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([area, k]) => ({ area, n: k }));
    })();
    return { done: d.done, pay: d.pay + paid.reduce((n, x) => n + x.bonus, 0), goals: c.goals.map((g) => ({ ...g, paid: paid.some((p) => p.orders === g.orders) })), busy };
  }
  return { invite, accept, delivered, today };
}
