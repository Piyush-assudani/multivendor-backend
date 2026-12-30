import { check } from '../lib/check.js';
import { ApiError, missing } from '../lib/errors.js';
import { orderNumber } from './orders.js';

const TABLE = { customer: 'users', partner: 'restaurants', rider: 'riders' }, MIN = 60_000;

/** Messages between a customer and the rider of a running order, and between anybody and the office. */
export function makeChat({ db, redis, live, content }) {
  const lines = (room) => db.list('chat', { room }, { sort: { id: -1 }, limit: 100, project: { kind: 1, text: 1, seen: 1, at: 1 } }).then((l) => l.reverse());
  /** The room this person means, and who is on the other side. Nobody gets into a room that is not theirs. */
  async function door(x, name) {
    if (name === 'help') return { room: `help:${x.kind}:${x.id}`, write: true };
    const id = /^order-(\d{1,15})$/.exec(name)?.[1]; if (!id || !['customer', 'rider'].includes(x.kind)) missing();
    const o = await db.one('orders', { id: Number(id), [x.kind === 'customer' ? 'user_id' : 'rider_id']: x.id }) ?? missing('This order was not found');
    const on = !!o.rider_id && ['accepted', 'ready', 'picked'].includes(o.status);
    return { room: `order:${id}`, orderId: Number(id), write: on, to: x.kind === 'customer' ? ['rider', o.rider_id] : ['customer', o.user_id] };
  }
  async function read(x, name) {
    const d = await door(x, name); if (d.orderId && !d.write) return { lines: [], write: false }; // after the delivery the two are strangers again
    await db.set('chat', { room: d.room, kind: { $ne: x.kind }, seen: false }, { seen: true });
    return { lines: (await lines(d.room)).map((l) => ({ ...l, mine: l.kind === x.kind })), write: d.write };
  }
  async function write(x, name, body) {
    if (!(await content.all()).features.chat) throw new ApiError(409, 'Messages are switched off right now');
    await redis.limit(`chat:${x.kind}:${x.id}`, 20, MIN, 'That was a lot of messages. Wait a minute.');
    const text = check.text(body.text, 'a message', { min: 1, max: 500 }), d = await door(x, name); if (!d.write) throw new ApiError(409, 'This order is done. Write to the office under Help.');
    await db.add('chat', { room: d.room, kind: x.kind, person_id: x.id, text });
    if (d.to) live.to(...d.to, 'chat', { room: name, title: x.kind === 'rider' ? 'Your rider' : 'Your customer', text }); else live.staff('chat', { kind: x.kind, id: x.id, text: text.slice(0, 80) });
    live.to(x.kind, x.id, 'chat', { room: name, own: true });
    return read(x, name);
  }
  const unread = (kind, id) => db.count('chat', { room: `help:${kind}:${id}`, kind: 'staff', seen: false });

  // ------- the office -------
  const asked = { room: /^help:/, kind: { $ne: 'staff' }, seen: false }, waiting = async () => (await db.distinct('chat', 'room', asked)).length;
  /** The rooms of the last 60 days, those with something new first. */
  async function list() {
    const [rooms, fresh] = await Promise.all([db.agg('chat', [{ $match: { room: /^help:/, at: { $gt: Date.now() - 60 * 1440 * MIN } } }, { $sort: { room: 1, _id: -1 } }, { $group: { _id: '$room', last: { $first: '$$ROOT' } } }]), db.agg('chat', [{ $match: asked }, { $group: { _id: '$room', n: { $sum: 1 } } }])]), news = new Map(fresh.map((x) => [x._id, x.n]));
    const all = rooms.map((x) => { const [, kind, id] = x._id.split(':'); return { kind, id: Number(id), text: x.last.text, at: x.last.at, answered: x.last.kind === 'staff', fresh: news.get(x._id) ?? 0, nth: x.last._id }; }).sort((a, b) => !!b.fresh - !!a.fresh || b.nth - a.nth).slice(0, 200), who = {};
    for (const kind of Object.keys(TABLE)) who[kind] = new Map((await db.list(TABLE[kind], { id: { $in: all.filter((x) => x.kind === kind).map((x) => x.id) } }, { project: { name: 1, phone: 1 } })).map((p) => [p.id, p]));
    return { rooms: all.map(({ nth, ...x }) => ({ ...x, name: who[x.kind].get(x.id)?.name || 'No name yet', phone: who[x.kind].get(x.id)?.phone ?? null })) };
  }
  const person = async (kind, id) => { if (!Object.hasOwn(TABLE, kind)) missing(); return await db.one(TABLE[kind], { id }, { project: { name: 1, phone: 1 } }) ?? missing(); };
  async function open(kind, id) { const p = await person(kind, id), room = `help:${kind}:${id}`; await db.set('chat', { room, kind: { $ne: 'staff' }, seen: false }, { seen: true }); return { person: p, lines: (await lines(room)).map((l) => ({ ...l, mine: l.kind === 'staff' })), orders: kind === 'partner' ? [] : (await db.list('orders', { [kind === 'customer' ? 'user_id' : 'rider_id']: id }, { sort: { id: -1 }, limit: 3 })).map((o) => ({ id: o.id, status: o.status, total: o.total, placedAt: o.placed_at, number: orderNumber(o.id) })) }; }
  async function answer(kind, id, staff, body) {
    await person(kind, id); const text = check.text(body.text, 'an answer', { min: 1, max: 500 });
    await db.add('chat', { room: `help:${kind}:${id}`, kind: 'staff', person_id: staff, text }); live.to(kind, id, 'chat', { room: 'help', title: 'The office', text }); live.staff('chat', { kind, id, answered: true }); return open(kind, id);
  }
  return { read, write, unread, waiting, list, open, answer };
}
