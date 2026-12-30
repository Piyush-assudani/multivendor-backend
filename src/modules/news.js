import { check } from '../lib/check.js';
import { bad, missing } from '../lib/errors.js';

/** Who a message is for, as a condition on users u. */
const WHO = {
  all: 'true',
  new: "NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered')",
  sleeping: "EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered') AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.placed_at > now() - interval '14 days')",
  loyal: "(SELECT count(*) FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered' AND o.placed_at > now() - interval '30 days') >= 3",
};
const GO = ['none', 'restaurant', 'cuisine', 'search', 'cart', 'invite', 'home'];
/** Nobody wants to hear about offers at night: from ten in the evening until nine, India time, messages wait. */
export const quiet = (now = new Date()) => { const h = (now.getUTCHours() + (now.getUTCMinutes() + 30) / 60 + 5) % 24; return h >= 22 || h < 9; };

export function makeNews({ db, redis, live, content, notify }) {
  const out = (c) => ({ id: c.id, title: c.title, text: c.text, topic: c.topic, who: c.who, go: c.go, value: c.value, image: c.image, sendAt: c.send_at, sentAt: c.sent_at, reached: c.reached, stopped: c.stopped, actor: c.actor });
  const list = async () => ({ campaigns: (await db.all('SELECT * FROM campaigns ORDER BY COALESCE(sent_at, send_at) DESC, id DESC LIMIT 60')).map(out), quiet: quiet(), sizes: Object.fromEntries(await Promise.all(Object.entries(WHO).map(async ([k, sql]) => [k, (await db.get(`SELECT count(*)::int n FROM users u WHERE NOT u.blocked AND u.phone NOT LIKE 'deleted-%' AND ${sql}`)).n]))) });
  async function plan(b, actor) {
    const go = check.one(b.go ?? 'none', GO, 'Choose where a tap leads'), value = check.text(b.value, 'Where it leads', { max: 60, min: ['restaurant', 'cuisine', 'search'].includes(go) ? 1 : 0 }), at = b.sendAt == null ? Date.now() : check.int(b.sendAt, 'Time', { max: 1e14 });
    if (go === 'restaurant' && !(/^\d{1,12}$/.test(value) && await db.get("SELECT 1 FROM restaurants WHERE id = $1 AND status = 'live'", Number(value)))) bad('Choose the restaurant');
    if (at > Date.now() + 90 * 86_400_000) bad('At most 90 days ahead');
    const c = await db.get('INSERT INTO campaigns (title, text, topic, who, go, value, image, send_at, actor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', check.text(b.title, 'a title', { min: 2, max: 60 }), check.text(b.text, 'Message', { max: 300 }), check.one(b.topic, ['offer', 'news'], 'Offer or news?'), check.one(b.who, Object.keys(WHO), 'Choose who gets it'), go, value, check.image(b.image), new Date(Math.max(at, Date.now())), actor);
    if (at <= Date.now() + 5000) await send(); return out(await db.get('SELECT * FROM campaigns WHERE id = $1', c.id));
  }
  const stop = async (id) => { if (!await db.run('UPDATE campaigns SET stopped = true WHERE id = $1 AND sent_at IS NULL', id)) missing('It was sent already'); return { ok: true }; };

  /** Sends what is due. Two servers can run this at once: each message is taken by one of them. */
  async function send(now = new Date()) {
    if (quiet(now)) return 0;
    for (let n = 0; ; n++) {
      const done = await db.tx(async (t) => {
        const c = await t.get('SELECT * FROM campaigns WHERE sent_at IS NULL AND NOT stopped AND send_at <= $1 ORDER BY send_at, id LIMIT 1 FOR UPDATE SKIP LOCKED', now); if (!c) return null;
        let ids = null, reached;
        if (c.who === 'all') { await t.run("INSERT INTO notices (kind, title, text, actor, topic, go, value, image) VALUES ('customer',$1,$2,$3,$4,$5,$6,$7)", c.title, c.text, c.actor, c.topic, c.go, c.value, c.image); reached = (await t.get(`SELECT count(*)::int n FROM users WHERE NOT blocked AND phone NOT LIKE 'deleted-%' ${c.topic === 'offer' ? 'AND wants_offers' : ''}`)).n; }
        else { ids = (await t.all(`INSERT INTO notices (kind, person_id, title, text, actor, topic, go, value, image) SELECT 'customer', u.id, $1, $2, $3, $4, $5, $6, $7 FROM users u WHERE NOT u.blocked AND u.phone NOT LIKE 'deleted-%' ${c.topic === 'offer' ? 'AND u.wants_offers' : ''} AND ${WHO[c.who]} RETURNING person_id id`, c.title, c.text, c.actor, c.topic, c.go, c.value, c.image)).map((x) => x.id); reached = ids.length; }
        await t.run('UPDATE campaigns SET sent_at = now(), reached = $2 WHERE id = $1', c.id, reached); return { c, ids };
      });
      if (!done) return n;
      const { title, text, topic, go, value, image } = done.c, msg = { title, text, orderId: null, topic, go, value, image };
      if (done.ids) for (const id of done.ids.slice(0, 5000)) live.to('customer', id, 'notice', msg); else live.all('customer', 'notice', msg);
    }
  }

  /** Reminders that write themselves. Each reason once, never at night, and at most one that is not about an order in five days. */
  async function remind(now = new Date()) {
    if (quiet(now)) return 0; const { auto } = await content.all(); let n = 0;
    const calm = "u.wants_reminders AND NOT u.blocked AND NOT EXISTS (SELECT 1 FROM nudges x WHERE x.user_id = u.id AND x.kind <> 'rate' AND x.at > now() - interval '5 days')";
    const each = async (kind, sql, say) => { for (const r of await db.all(`WITH who AS (${sql}), fresh AS (INSERT INTO nudges (user_id, kind, ref) SELECT user_id, '${kind}', ref FROM who ON CONFLICT DO NOTHING RETURNING user_id, ref) SELECT who.* FROM who JOIN fresh USING (user_id, ref)`)) { const [title, text, orderId, more] = say(r); await notify(db, 'customer', r.user_id, title, text, orderId, 'auto', { topic: 'reminder', ...more }); n++; } };
    if (auto.rate) await each('rate', "SELECT o.user_id, o.id ref, r.name FROM orders o JOIN users u ON u.id = o.user_id JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status = 'delivered' AND o.delivered_at BETWEEN now() - interval '20 hours' AND now() - interval '40 minutes' AND u.wants_reminders AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.order_id = o.id) LIMIT 500", (r) => [`How was ${r.name}?`, 'Two taps, and the next person knows what to order.', r.ref, { go: 'rate' }]);
    if (auto.first) await each('first', `SELECT u.id user_id, 0::bigint ref FROM users u WHERE u.created_at BETWEEN now() - interval '7 days' AND now() - interval '1 day' AND u.phone NOT LIKE 'deleted-%' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id) AND ${calm} LIMIT 500`, () => ['Your first meal is waiting', 'Look at what is cooked near you right now.', null, { go: 'home' }]);
    if (auto.comeback) await each('comeback', `SELECT u.id user_id, o.id ref, r.id place, r.name FROM users u JOIN LATERAL (SELECT * FROM orders WHERE user_id = u.id AND status = 'delivered' ORDER BY id DESC LIMIT 1) o ON true JOIN restaurants r ON r.id = o.restaurant_id WHERE r.status = 'live' AND o.delivered_at BETWEEN now() - interval '30 days' AND now() - interval '10 days' AND NOT EXISTS (SELECT 1 FROM orders p WHERE p.user_id = u.id AND p.id > o.id) AND ${calm} LIMIT 500`, (r) => [`Hungry for ${r.name} again?`, 'Your last order is two taps away.', null, { go: 'restaurant', value: String(r.place) }]);
    return n;
  }
  /** Once a minute, by whichever server is first. */
  async function sweep() { if (!await redis.client.set(redis.k('news:turn'), 1, 'EX', 55, 'NX')) return; await send(); await remind(); }
  return { list, plan, stop, send, remind, sweep };
}
