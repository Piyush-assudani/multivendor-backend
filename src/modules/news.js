import { check } from '../lib/check.js';
import { bad, missing } from '../lib/errors.js';
import { DAY, HOUR, MIN } from '../lib/time.js';

/** Who a message is for, from what somebody ordered: done all in all, done in the last 30 days, and anything in the last 14. */
const WHO = { all: () => true, new: (o) => !o?.done, sleeping: (o) => !!o?.done && !o.lately, loyal: (o) => o?.month >= 3 };
const there = { blocked: false, phone: { $not: /^deleted-/ } };
async function people(t, who, offer = false) {
  const users = await t.list('users', { ...there, ...(offer ? { wants_offers: true } : {}) }, { project: { _id: 1 } }); if (who === 'all') return users.map((u) => u.id);
  const at = Date.now(), done = { $eq: ['$status', 'delivered'] }, n = (c) => ({ $sum: { $cond: [c, 1, 0] } });
  const by = new Map((await t.agg('orders', [{ $group: { _id: '$user_id', done: n(done), month: n({ $and: [done, { $gt: ['$placed_at', at - 30 * DAY] }] }), lately: n({ $gt: ['$placed_at', at - 14 * DAY] }) } }])).map((o) => [o._id, o]));
  return users.map((u) => u.id).filter((id) => WHO[who](by.get(id)));
}
/** Computes all 4 audience segment sizes in a single pass instead of 4× full scans. */
async function segmentSizes(t) {
  const users = await t.list('users', there, { project: { _id: 1 } });
  const at = Date.now(), done = { $eq: ['$status', 'delivered'] }, n = (c) => ({ $sum: { $cond: [c, 1, 0] } });
  const by = new Map((await t.agg('orders', [{ $group: { _id: '$user_id', done: n(done), month: n({ $and: [done, { $gt: ['$placed_at', at - 30 * DAY] }] }), lately: n({ $gt: ['$placed_at', at - 14 * DAY] }) } }])).map((o) => [o._id, o]));
  const counts = { all: users.length, new: 0, sleeping: 0, loyal: 0 };
  for (const u of users) { const o = by.get(u.id); if (WHO.new(o)) counts.new++; if (WHO.sleeping(o)) counts.sleeping++; if (WHO.loyal(o)) counts.loyal++; }
  return counts;
}
const GO = ['none', 'restaurant', 'cuisine', 'search', 'cart', 'invite', 'home'];
/** Nobody wants to hear about offers at night: from ten in the evening until nine, India time, messages wait. */
export const quiet = (now = new Date()) => { const h = (now.getUTCHours() + (now.getUTCMinutes() + 30) / 60 + 5) % 24; return h >= 22 || h < 9; };

export function makeNews({ db, redis, live, content, notify }) {
  const out = (c) => ({ id: c.id, title: c.title, text: c.text, topic: c.topic, who: c.who, go: c.go, value: c.value, image: c.image, sendAt: c.send_at, sentAt: c.sent_at, reached: c.reached, stopped: c.stopped, actor: c.actor });
  const list = async () => ({ campaigns: (await db.list('campaigns', {}, { sort: { id: -1 }, limit: 200 })).sort((a, b) => (b.sent_at ?? b.send_at) - (a.sent_at ?? a.send_at) || b.id - a.id).slice(0, 60).map(out), quiet: quiet(), sizes: await redis.cached('campaign-sizes', 60, () => segmentSizes(db)) });
  async function plan(b, actor) {
    const go = check.one(b.go ?? 'none', GO, 'Choose where a tap leads'), value = check.text(b.value, 'Where it leads', { max: 60, min: ['restaurant', 'cuisine', 'search'].includes(go) ? 1 : 0 }), at = b.sendAt == null ? Date.now() : check.int(b.sendAt, 'Time', { max: 1e14 });
    if (go === 'restaurant' && !(/^\d{1,12}$/.test(value) && await db.exists('restaurants', { id: Number(value), status: 'live' }))) bad('Choose the restaurant');
    if (at > Date.now() + 90 * 86_400_000) bad('At most 90 days ahead');
    const c = await db.add('campaigns', { title: check.text(b.title, 'a title', { min: 2, max: 60 }), text: check.text(b.text, 'Message', { max: 300 }), topic: check.one(b.topic, ['offer', 'news'], 'Offer or news?'), who: check.one(b.who, Object.keys(WHO), 'Choose who gets it'), go, value, image: check.image(b.image), send_at: Math.max(at, Date.now()), actor });
    if (at <= Date.now() + 5000) await send(); return out(await db.one('campaigns', { id: c.id }));
  }
  const stop = async (id) => { if (!await db.set('campaigns', { id, sent_at: null }, { stopped: true })) missing('It was sent already'); return { ok: true }; };

  /** Sends what is due. Two servers can run this at once: each message is taken by one of them. */
  async function send(now = new Date()) {
    if (quiet(now)) return 0;
    for (let n = 0; ; n++) {
      const done = await db.tx(async (t) => {
        const c = await t.take('campaigns', { sent_at: null, stopped: false, send_at: { $lte: now.getTime() } }, { sent_at: Date.now() }, { sort: { send_at: 1, id: 1 } }); if (!c) return null;
        const ids = await people(t, c.who, c.topic === 'offer'), note = { kind: 'customer', title: c.title, text: c.text, actor: c.actor, topic: c.topic, go: c.go, value: c.value, image: c.image };
        await t.addAll('notices', c.who === 'all' ? [note] : ids.map((id) => ({ ...note, person_id: id })));
        await t.set('campaigns', { id: c.id }, { reached: ids.length }); return { c, ids: c.who === 'all' ? null : ids };
      });
      if (!done) return n;
      const { title, text, topic, go, value, image } = done.c, msg = { title, text, orderId: null, topic, go, value, image };
      if (done.ids) for (const id of done.ids.slice(0, 5000)) live.to('customer', id, 'notice', msg); else live.all('customer', 'notice', msg);
    }
  }

  /** Reminders that write themselves. Each reason once, never at night, and at most one that is not about an order in five days. */
  async function remind(now = new Date()) {
    if (quiet(now)) return 0; const { auto } = await content.all(); let n = 0;
    const at = Date.now(), byId = async (col, ids) => new Map((await db.list(col, { id: { $in: [...new Set(ids)] } })).map((x) => [x.id, x]));
    const each = async (kind, list, say) => { for (const r of list) if (await db.addNew('nudges', { id: `${r.user_id}:${kind}:${r.ref}`, user_id: r.user_id, kind, ref: r.ref })) { const [title, text, orderId, more] = say(r); await notify(db, 'customer', r.user_id, title, text, orderId, 'auto', { topic: 'reminder', ...more }); n++; } };
    /** People who want reminders and got none in five days. */
    const calm = async (more) => { const l = await db.list('users', { ...there, wants_reminders: true, ...more }, { limit: 2000 }), had = new Set(await db.distinct('nudges', 'user_id', { user_id: { $in: l.map((u) => u.id) }, kind: { $ne: 'rate' }, at: { $gt: at - 5 * DAY } })); return l.filter((u) => !had.has(u.id)); };
    if (auto.rate) {
      const o = await db.list('orders', { status: 'delivered', delivered_at: { $gte: at - 20 * HOUR, $lte: at - 40 * MIN } }, { limit: 500 }), rated = new Set((await db.list('reviews', { id: { $in: o.map((x) => x.id) } }, { project: { _id: 1 } })).map((v) => v.id)), users = await byId('users', o.map((x) => x.user_id)), shops = await byId('restaurants', o.map((x) => x.restaurant_id));
      await each('rate', o.filter((x) => !rated.has(x.id) && users.get(x.user_id)?.wants_reminders && shops.get(x.restaurant_id)?.name).map((x) => ({ user_id: x.user_id, ref: x.id, name: shops.get(x.restaurant_id).name })), (r) => [`How was ${r.name}?`, 'Two taps, and the next person knows what to order.', r.ref, { go: 'rate' }]);
    }
    if (auto.first) { const l = await calm({ created_at: { $gte: at - 7 * DAY, $lte: at - DAY } }), ate = new Set(await db.distinct('orders', 'user_id', { user_id: { $in: l.map((u) => u.id) } })); await each('first', l.filter((u) => !ate.has(u.id)).slice(0, 500).map((u) => ({ user_id: u.id, ref: 0 })), () => ['Your first meal is waiting', 'Look at what is cooked near you right now.', null, { go: 'home' }]); }
    if (auto.comeback) {
      // the last delivered order of each person, when nothing came after it
      const last = (await db.agg('orders', [{ $match: { placed_at: { $gt: at - 40 * DAY } } }, { $sort: { _id: -1 } }, { $group: { _id: '$user_id', o: { $first: { id: '$_id', status: '$status', at: '$delivered_at', place: '$restaurant_id' } } } }, { $match: { 'o.status': 'delivered', 'o.at': { $gte: at - 30 * DAY, $lte: at - 10 * DAY } } }, { $limit: 2000 }])), ok = new Set((await calm({ id: { $in: last.map((x) => x._id) } })).map((u) => u.id)), shops = await byId('restaurants', last.map((x) => x.o.place));
      await each('comeback', last.filter((x) => ok.has(x._id) && shops.get(x.o.place)?.status === 'live').slice(0, 500).map((x) => ({ user_id: x._id, ref: x.o.id, place: x.o.place, name: shops.get(x.o.place).name })), (r) => [`Hungry for ${r.name} again?`, 'Your last order is two taps away.', null, { go: 'restaurant', value: String(r.place) }]);
    }
    return n;
  }
  /** Once a minute, by whichever server is first. */
  async function sweep() { if (!await redis.client.set(redis.k('news:turn'), 1, 'EX', 55, 'NX')) return; await send(); await remind(); }
  return { list, plan, stop, send, remind, sweep };
}
