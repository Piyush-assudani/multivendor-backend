import { check } from '../lib/check.js';
import { ApiError, missing } from '../lib/errors.js';
import { orderNumber } from './orders.js';

const TABLE = { customer: 'users', partner: 'restaurants', rider: 'riders' }, MIN = 60_000;

/** Messages between a customer and the rider of a running order, and between anybody and the office. */
export function makeChat({ db, redis, live, content }) {
  const lines = (room) => db.all('SELECT id, kind, text, seen, at FROM (SELECT * FROM chat WHERE room = $1 ORDER BY id DESC LIMIT 100) x ORDER BY id', room);
  /** The room this person means, and who is on the other side. Nobody gets into a room that is not theirs. */
  async function door(x, name) {
    if (name === 'help') return { room: `help:${x.kind}:${x.id}`, write: true };
    const id = /^order-(\d{1,15})$/.exec(name)?.[1]; if (!id || !['customer', 'rider'].includes(x.kind)) missing();
    const o = await db.get(`SELECT user_id, rider_id, status, delivered_at FROM orders WHERE id = $1 AND ${x.kind === 'customer' ? 'user_id' : 'rider_id'} = $2`, Number(id), x.id) ?? missing('This order was not found');
    const on = !!o.rider_id && ['accepted', 'ready', 'picked'].includes(o.status);
    return { room: `order:${id}`, orderId: Number(id), write: on, to: x.kind === 'customer' ? ['rider', o.rider_id] : ['customer', o.user_id] };
  }
  async function read(x, name) {
    const d = await door(x, name); if (d.orderId && !d.write) return { lines: [], write: false }; // after the delivery the two are strangers again
    await db.run('UPDATE chat SET seen = true WHERE room = $1 AND kind <> $2 AND NOT seen', d.room, x.kind);
    return { lines: (await lines(d.room)).map((l) => ({ ...l, mine: l.kind === x.kind })), write: d.write };
  }
  async function write(x, name, body) {
    if (!(await content.all()).features.chat) throw new ApiError(409, 'Messages are switched off right now');
    await redis.limit(`chat:${x.kind}:${x.id}`, 20, MIN, 'That was a lot of messages. Wait a minute.');
    const text = check.text(body.text, 'a message', { min: 1, max: 500 }), d = await door(x, name); if (!d.write) throw new ApiError(409, 'This order is done. Write to the office under Help.');
    await db.run('INSERT INTO chat (room, kind, person_id, text) VALUES ($1,$2,$3,$4)', d.room, x.kind, x.id, text);
    if (d.to) live.to(...d.to, 'chat', { room: name, title: x.kind === 'rider' ? 'Your rider' : 'Your customer', text }); else live.staff('chat', { kind: x.kind, id: x.id, text: text.slice(0, 80) });
    live.to(x.kind, x.id, 'chat', { room: name, own: true });
    return read(x, name);
  }
  const unread = async (kind, id) => (await db.get("SELECT count(*) n FROM chat WHERE room = $1 AND kind = 'staff' AND NOT seen", `help:${kind}:${id}`)).n;

  // ------- the office -------
  const waiting = async () => (await db.get("SELECT count(DISTINCT room) n FROM chat WHERE room LIKE 'help:%' AND kind <> 'staff' AND NOT seen")).n;
  const list = async () => ({ rooms: await db.all(`SELECT split_part(c.room, ':', 2) kind, split_part(c.room, ':', 3)::bigint id, c.text, c.at, c.kind = 'staff' answered, COALESCE(NULLIF(u.name, ''), NULLIF(r.name, ''), NULLIF(d.name, ''), 'No name yet') name, COALESCE(u.phone, r.phone, d.phone) phone, (SELECT count(*) FROM chat n WHERE n.room = c.room AND n.kind <> 'staff' AND NOT n.seen) fresh
    FROM (SELECT DISTINCT ON (room) * FROM chat WHERE room LIKE 'help:%' AND at > now() - interval '60 days' ORDER BY room, id DESC) c
    LEFT JOIN users u ON c.room = 'help:customer:' || u.id LEFT JOIN restaurants r ON c.room = 'help:partner:' || r.id LEFT JOIN riders d ON c.room = 'help:rider:' || d.id ORDER BY (SELECT count(*) FROM chat n WHERE n.room = c.room AND n.kind <> 'staff' AND NOT n.seen) = 0, c.id DESC LIMIT 200`) });
  const person = async (kind, id) => { if (!Object.hasOwn(TABLE, kind)) missing(); return await db.get(`SELECT id, name, phone FROM ${TABLE[kind]} WHERE id = $1`, id) ?? missing(); };
  async function open(kind, id) { const p = await person(kind, id), room = `help:${kind}:${id}`; await db.run("UPDATE chat SET seen = true WHERE room = $1 AND kind <> 'staff' AND NOT seen", room); return { person: p, lines: (await lines(room)).map((l) => ({ ...l, mine: l.kind === 'staff' })), orders: kind === 'partner' ? [] : (await db.all(`SELECT id, status, total, placed_at "placedAt" FROM orders WHERE ${kind === 'customer' ? 'user_id' : 'rider_id'} = $1 ORDER BY id DESC LIMIT 3`, id)).map((o) => ({ ...o, number: orderNumber(o.id) })) }; }
  async function answer(kind, id, staff, body) {
    await person(kind, id); const text = check.text(body.text, 'an answer', { min: 1, max: 500 });
    await db.run("INSERT INTO chat (room, kind, person_id, text) VALUES ($1,'staff',$2,$3)", `help:${kind}:${id}`, staff, text); live.to(kind, id, 'chat', { room: 'help', title: 'The office', text }); live.staff('chat', { kind, id, answered: true }); return open(kind, id);
  }
  return { read, write, unread, waiting, list, open, answer };
}
