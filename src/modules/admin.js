import { has, taken } from '../infra/db.js';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { hashPassword, tempPassword } from '../lib/password.js';
import { defaultSettings, readSettings } from './settings.js';
import { $day, DAY, dayAt, dayStart, lastDays, metres, MIN, openAt } from '../lib/time.js';
import { BUSY, OPEN, orderNumber } from './orders.js';
import { couponOut, saveCoupon } from './restaurants.js';

const STATUS = ['pending', 'live', 'paused', 'rejected', 'draft'];

export function makeAdmin({ db, redis, live, auth, settings, restaurants, orders, roles, chat }) {
  /** One page of a list: { [key], total, page, size }. out gets all documents of the page at once, so that it can look up what belongs to them. */
  async function page(q, key, col, filter, sort, out) {
    const size = check.num(q.size, 50, { min: 1, max: 100 }), at = check.num(q.page, 1, { min: 1, max: 10000 });
    const [rows, total] = await Promise.all([db.list(col, filter, { sort, limit: size, skip: (at - 1) * size }), db.count(col, filter)]);
    return { [key]: await out(rows), total, page: at, size };
  }
  /** The documents that others point to, by their number. */
  const by = async (col, ids, project) => new Map((await db.list(col, { id: { $in: [...new Set(ids)].filter((i) => i != null) } }, { project })).map((x) => [x.id, x])), who = { name: 1, phone: 1 };

  async function dashboard(money) {
    const at = Date.now(), today = dayStart(), from = dayStart(at - 13 * DAY), n = (c) => ({ $sum: { $cond: [c, 1, 0] } }), is = (s) => ({ $eq: ['$status', s] }), month = { status: 'delivered', delivered_at: { $gt: at - 30 * DAY } }, sales = { $add: ['$total', '$wallet'] };
    const sums = (col, more = {}) => db.agg(col, [{ $match: { at: { $gte: from }, ...more } }, { $group: { _id: $day('$at'), n: { $sum: '$amount' } } }]).then((l) => new Map(l.map((x) => [x._id, x.n])));
    const [[now], sold, fixes, gifts, top, dishes, live, counts, attention, chats] = await Promise.all([
      db.agg('orders', [{ $match: { placed_at: { $gt: at - 3 * DAY } } }, { $group: { _id: null, placed: n(is('placed')), cooking: n(is('accepted')), ready: n(is('ready')), onWay: n(is('picked')), noRider: n({ $and: [{ $in: ['$status', ['accepted', 'ready']] }, { $eq: ['$rider_id', null] }] }), delivered: n({ $and: [is('delivered'), { $gte: ['$delivered_at', today] }] }), cancelled: n({ $and: [is('cancelled'), { $gte: ['$placed_at', today] }] }) } }]),
      db.agg('orders', [{ $match: { status: 'delivered', delivered_at: { $gte: from } } }, { $group: { _id: $day('$delivered_at'), orders: { $sum: 1 }, sales: { $sum: sales }, kept: { $sum: { $subtract: [sales, { $add: ['$bill.gst', '$restaurant_due', '$rider_pay', '$commission_gst'] }] } } } }]),
      sums('adjustments'), sums('wallet', { kind: { $in: ['refund', 'gift'] } }),
      db.agg('orders', [{ $match: month }, { $group: { _id: '$restaurant_id', orders: { $sum: 1 }, sales: { $sum: sales } } }, { $sort: { sales: -1 } }, { $limit: 5 }]),
      db.agg('orders', [{ $match: month }, { $unwind: '$items' }, { $group: { _id: '$items.dishId', name: { $last: '$items.name' }, place: { $last: '$restaurant_id' }, qty: { $sum: '$items.qty' } } }, { $sort: { qty: -1, _id: 1 } }, { $limit: 5 }]),
      db.list('restaurants', { status: 'live', open: true }, { project: { status: 1, open: 1, paused_until: 1, opens: 1, closes: 1, off_days: 1 } }),
      Promise.all([db.count('restaurants', { status: 'pending' }), db.count('riders', { status: 'pending' }), db.count('riders', { online: true, status: 'live' }), db.count('issues', { status: 'open' }), db.count('orders', { upi_state: 'open', rider_payout: null })]), orders.attention(), chat.waiting(),
    ]);
    const { _id, ...states } = now ?? { placed: 0, cooking: 0, ready: 0, onWay: 0, noRider: 0, delivered: 0, cancelled: 0 }, day = new Map(sold.map((d) => [d._id, d])), names = await by('restaurants', [...top.map((x) => x._id), ...dishes.map((x) => x.place)], who);
    const days = lastDays(14).map((d) => ({ day: d, orders: day.get(d)?.orders ?? 0, ...(money ? { sales: day.get(d)?.sales ?? 0, kept: (day.get(d)?.kept ?? 0) - (fixes.get(d) ?? 0) - (gifts.get(d) ?? 0) } : {}) }));
    return { now: states, days, top: top.map((x) => ({ id: x._id, name: names.get(x._id).name, orders: x.orders, ...(money ? { sales: x.sales } : {}) })), waiting: { restaurants: counts[0], riders: counts[1], openNow: live.filter((r) => openAt(r)).length, ridersOnline: counts[2], issues: counts[3], upi: counts[4], chats }, dishes: dishes.map((x) => ({ name: x.name, restaurant: names.get(x.place).name, qty: x.qty })), attention };
  }

  async function orderList(q) {
    const f = [], day = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v ?? '') && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
    if (q.status === 'open') f.push({ status: { $in: OPEN } }); else if (q.status === 'late') f.push({ status: { $in: BUSY }, eta_at: { $lt: Date.now() } }); else if (q.status === 'norider') f.push({ status: { $in: ['accepted', 'ready'] }, rider_id: null }); else if (q.status) f.push({ status: String(q.status) });
    if (q.restaurant) f.push({ restaurant_id: check.num(q.restaurant, 0) }); if (day(q.from)) f.push({ placed_at: { $gte: dayAt(q.from) } }); if (day(q.to)) f.push({ placed_at: { $lt: dayAt(q.to) + DAY } });
    const term = check.text(q.q, 'Search', { max: 60 }), no = /^(?:jp)?(\d{4,12})$/i.exec(term);
    if (no && no[1].length < 10) f.push({ id: Number(no[1]) - 1000 });
    else if (term) { const [people, places] = await Promise.all([db.list('users', { $or: [{ name: has(term) }, { phone: has(term) }] }, { limit: 500, project: { _id: 1 } }), db.list('restaurants', { name: has(term) }, { limit: 500, project: { _id: 1 } })]); f.push({ $or: [{ user_id: { $in: people.map((x) => x.id) } }, { restaurant_id: { $in: places.map((x) => x.id) } }, { 'address.name': has(term) }] }); }
    return page(q, 'orders', 'orders', f.length ? { $and: f } : {}, { id: -1 }, async (l) => {
      const [u, r, d] = await Promise.all([by('users', l.map((o) => o.user_id), who), by('restaurants', l.map((o) => o.restaurant_id), who), by('riders', l.map((o) => o.rider_id), who)]);
      return l.map((o) => ({ id: o.id, number: orderNumber(o.id), status: o.status, total: o.total, payment: o.payment, placedAt: o.placed_at, etaAt: o.eta_at, restaurant: r.get(o.restaurant_id).name, rider: d.get(o.rider_id)?.name ?? null, customer: u.get(o.user_id).name || o.address.name, phone: u.get(o.user_id).phone, area: o.address.area }));
    });
  }

  /** Restaurants and riders share the way in: they apply, the office says yes or no, and can pause them later. */
  const applicants = (table, kind) => ({
    async list(q) {
      const term = check.text(q.q, 'Search', { max: 60 }), shops = table === 'restaurants', f = { status: STATUS.includes(q.status) && q.status !== 'draft' ? q.status : { $ne: 'draft' }, ...(term ? { $or: [{ name: has(term) }, { phone: has(term) }] } : {}) };
      const size = check.num(q.size, 50, { min: 1, max: 100 }), at = check.num(q.page, 1, { min: 1, max: 10000 }), skip = (at - 1) * size, waiting = await db.count(table, { $and: [f, { status: 'pending' }] }), total = await db.count(table, f);
      // who waits for an answer comes first
      const first = await db.list(table, { $and: [f, { status: 'pending' }] }, { sort: { id: -1 }, skip, limit: size }), l = first.length < size ? [...first, ...await db.list(table, { $and: [f, { status: { $ne: 'pending' } }] }, { sort: { id: -1 }, skip: Math.max(0, skip - waiting), limit: size - first.length })] : first, ids = l.map((r) => r.id);
      const count = async (col, key, m) => new Map((await db.agg(col, [{ $match: { [key]: { $in: ids }, ...m } }, { $group: { _id: `$${key}`, n: { $sum: 1 }, id: { $max: '$_id' } } }])).map((x) => [x._id, x]));
      const [dishes, done, busy] = shops ? [await count('dishes', 'restaurant_id', { deleted_at: null })] : [null, ...await Promise.all([count('orders', 'rider_id', { status: 'delivered' }), count('orders', 'rider_id', { status: { $in: BUSY } })])];
      return { [table]: l.map((r) => ({ id: r.id, name: r.name, phone: r.phone, status: r.status, reason: r.reason, createdAt: r.created_at, rating: r.reviews ? Math.round((r.stars * 10) / r.reviews) / 10 : null, reviews: r.reviews,
        ...(shops ? { image: r.image, area: r.area, cuisines: r.cuisines, open: openAt(r), dishes: dishes.get(r.id)?.n ?? 0, sold: r.sold, commission: r.commission_bps / 100, fssai: r.fssai } : { vehicle: r.vehicle, plate: r.plate, licence: r.licence, upi: r.upi, paper: r.paper, online: r.online, seenAt: r.seen_at, delivered: done.get(r.id)?.n ?? 0, busy: busy.has(r.id) ? orderNumber(busy.get(r.id).id) : null }) })), total, page: at, size };
    },
    async decide(id, b) {
      const to = check.one(b.status, ['live', 'rejected', 'paused'], 'Choose what to do'), reason = to === 'live' ? '' : check.text(b.reason, 'a reason', { min: 3, max: 200 });
      const r = await db.one(table, { id }) ?? missing();
      if (r.status === 'draft') throw new ApiError(409, 'The form is not filled in yet');
      if (to === 'rejected' && r.status !== 'pending') throw new ApiError(409, 'Only a new application can be rejected. Pause it instead.');
      await db.set(table, { id }, { status: to, reason, ...(to === 'live' ? (r.status === 'pending' && table === 'restaurants' ? { commission_bps: (await settings()).commissionBps } : {}) : { [table === 'riders' ? 'online' : 'open']: false }) });
      await orders.notify(db, kind, id, to === 'live' ? 'You are live!' : to === 'paused' ? 'You are paused' : 'Your form was not approved', reason || 'Welcome. You can start now.');
      live.to(kind, id, 'me', { status: to });
      return r.name;
    },
  });

  const staffOut = (s) => ({ id: s.id, name: s.name, email: s.email, role: s.role, active: s.active, lastLoginAt: s.last_login_at, twoSteps: s.totp_secret !== '' });
  const staff = {
    list: async () => (await db.list('staff', {}, { sort: { id: 1 } })).map(staffOut),
    async save(id, b, me) {
      const name = check.text(b.name, 'a name', { min: 1, max: 60 }), email = check.email(b.email), role = check.text(b.role, 'a role', { min: 2, max: 30 }), active = b.active !== false;
      if (id === me.id && (!active || role !== 'owner')) bad('You cannot take away your own access');
      // whoever may make logins still cannot make, change or take over an owner, or hand out more than they have
      if (me.role !== 'owner') { const old = id && (await db.one('staff', { id }))?.role, mine = await roles.rights(me.role); if (old === 'owner' || role === 'owner' || (await Promise.all([role, old].filter(Boolean).map((r) => roles.rights(r)))).flat().some((r) => !mine.includes(r))) throw new ApiError(403, 'Only an owner can do this'); }
      const password = !id || b.resetPassword ? tempPassword() : null, hash = password && await hashPassword(password);
      if (!await db.exists('roles', { id: role })) bad('Choose a role');
      try {
        const v = { name, email, role, active, ...(hash ? { password_hash: hash, totp_secret: '', must_change: true } : {}) }, s = id ? await db.take('staff', { id }, v) : await db.add('staff', v);
        if (!s) missing();
        if (id && id !== me.id) await auth.kick('staff', id); // a changed role counts at once
        return { ...staffOut(s), ...(password ? { password } : {}) };
      } catch (e) { if (taken(e)) bad('This email already has a login'); throw e; }
    },
  };

  async function customers(q) {
    const term = check.text(q.q, 'Search', { max: 60 }), f = { phone: { $not: /^deleted-/ }, ...(q.blocked === '1' ? { blocked: true } : {}), ...(term ? { $or: [{ name: has(term) }, { phone: has(term) }] } : {}) }, done = (x) => ({ $cond: [{ $eq: ['$status', 'delivered'] }, x, 0] });
    const sums = [{ $group: { _id: '$user_id', orders: { $sum: done(1) }, spent: { $sum: done('$total') }, lastOrderAt: { $max: '$placed_at' } } }], out = (u, s) => ({ id: u.id, phone: u.phone, name: u.name, blocked: u.blocked, createdAt: u.created_at, orders: s?.orders ?? 0, spent: s?.spent ?? 0, lastOrderAt: s?.lastOrderAt ?? null });
    if (q.sort !== 'spent') return page(q, 'customers', 'users', f, { id: -1 }, async (l) => { const s = new Map((await db.agg('orders', [{ $match: { user_id: { $in: l.map((u) => u.id) } } }, ...sums])).map((x) => [x._id, x])); return l.map((u) => out(u, s.get(u.id))); });
    const size = check.num(q.size, 50, { min: 1, max: 100 }), at = check.num(q.page, 1, { min: 1, max: 10000 }), all = await db.list('users', f, { project: { phone: 1, name: 1, blocked: 1, created_at: 1 } }), s = new Map((await db.agg('orders', sums)).map((x) => [x._id, x]));
    return { customers: all.map((u) => out(u, s.get(u.id))).sort((a, b) => b.spent - a.spent || a.id - b.id).slice((at - 1) * size, at * size), total: all.length, page: at, size };
  }
  async function block(id, on) { if (!(await db.set('users', { id }, { blocked: on }))) missing(); if (on) await auth.kick('customer', id); }
  /** One customer: orders, addresses, wallet, reviews. */
  async function customer(id) {
    const u = await db.one('users', { id }) ?? missing(), last = { sort: { id: -1 }, limit: 20 };
    const [recent, addresses, all, wallet, lines, reviews] = await Promise.all([db.list('orders', { user_id: id }, last), db.list('addresses', { user_id: id }, { sort: { id: -1 } }), db.agg('orders', [{ $match: { user_id: id } }, { $group: { _id: '$status', n: { $sum: 1 }, sum: { $sum: '$total' } } }]), orders.walletOf(db, id), db.list('wallet', { user_id: id }, last), db.list('reviews', { user_id: id }, { sort: { at: -1 }, limit: 10 })]);
    const of = (s) => all.find((x) => x._id === s), r = await by('restaurants', [...recent, ...reviews].map((x) => x.restaurant_id), who);
    return { id, phone: u.phone, name: u.name, blocked: u.blocked, note: u.office_note, createdAt: u.created_at, delivered: of('delivered')?.n ?? 0, cancelled: of('cancelled')?.n ?? 0, spent: of('delivered')?.sum ?? 0, wallet, lines: lines.map((l) => ({ amount: l.amount, reason: l.reason, actor: l.actor, at: l.at })), addresses: addresses.map((x) => ({ label: x.label, line1: x.line1, area: x.area })), reviews: reviews.map((v) => ({ stars: v.stars, text: v.text, restaurant: r.get(v.restaurant_id).name })), orders: recent.map((o) => ({ id: o.id, status: o.status, total: o.total, at: o.placed_at, restaurant: r.get(o.restaurant_id).name, number: orderNumber(o.id) })) };
  }
  async function noteCustomer(id, text) { if (!(await db.set('users', { id }, { office_note: check.text(text, 'Note', { max: 500 }) }))) missing(); }
  async function giveCredit(id, b, actor) {
    const amount = check.int(b.amount, 'Amount', { min: 1, max: 5000 }), reason = check.text(b.reason, 'a reason', { min: 3, max: 120 });
    await db.tx(async (t) => {
      const u = await t.lock('users', { id }) ?? missing(); if (u.phone.startsWith('deleted-')) bad('This account was deleted');
      if (await t.exists('wallet', { user_id: id, amount, reason, at: { $gt: Date.now() - 2 * MIN } })) throw new ApiError(409, 'You just gave exactly this. Wait two minutes if you mean it twice.');
      await t.add('wallet', { user_id: id, amount, kind: 'gift', reason, actor });
    }); await orders.notify(db, 'customer', id, `₹${amount} is in your wallet`, reason, null, actor);
  }
  const issues = (q) => page(q, 'issues', 'issues', { status: q.status === 'closed' ? 'closed' : 'open' }, { id: q.status === 'closed' ? -1 : 1 }, async (l) => {
    const o = await by('orders', l.map((i) => i.order_id)), all = [...o.values()], [u, r, d] = await Promise.all([by('users', l.map((i) => i.user_id), who), by('restaurants', all.map((x) => x.restaurant_id), who), by('riders', all.map((x) => x.rider_id), who)]);
    return l.map((i) => { const x = o.get(i.order_id), p = u.get(i.user_id); return { id: i.id, orderId: i.order_id, number: orderNumber(i.order_id), kind: i.kind, text: i.text, photo: i.photo, status: i.status, reply: i.reply, refund: i.refund, closedBy: i.closed_by, at: i.at, paid: x.total + x.wallet, restaurant: r.get(x.restaurant_id).name, rider: d.get(x.rider_id)?.name ?? null, customer: p.name || x.address.name, phone: p.phone }; });
  });
  /** A message in the app, to everybody of one kind. */
  async function tell(b, actor) { const kind = check.one(b.kind, ['customer', 'partner', 'rider'], 'Choose who gets it'), title = check.text(b.title, 'a title', { min: 2, max: 60 }), text = check.text(b.text, 'Message', { max: 300 }); await orders.notify(db, kind, null, title, text, null, actor); live.all(kind, 'notice', { title, text }); return { kind, title }; }
  const told = async () => ({ notices: await db.list('notices', { person_id: null }, { sort: { id: -1 }, limit: 50, project: { kind: 1, title: 1, text: 1, actor: 1, at: 1 } }) });
  /** Where everybody is right now. */
  async function map() {
    const [riders, open] = await Promise.all([db.list('riders', { online: true, status: 'live', lat: { $ne: null } }, { limit: 1000 }), db.list('orders', { status: { $in: ['placed', ...BUSY] } }, { sort: { id: -1 }, limit: 500 })]), r = await by('restaurants', open.map((o) => o.restaurant_id)), busy = new Map(open.filter((o) => o.rider_id && BUSY.includes(o.status)).map((o) => [o.rider_id, o.id]));
    return { riders: riders.map((d) => ({ id: d.id, name: d.name, phone: d.phone, lat: d.lat, lng: d.lng, seenAt: d.seen_at, busy: busy.get(d.id) ?? null })), orders: open.map((o) => { const x = r.get(o.restaurant_id); return { id: o.id, status: o.status, riderId: o.rider_id, late: o.eta_at < Date.now(), restaurant: x.name, lat: x.lat, lng: x.lng, toLat: o.address.lat, toLng: o.address.lng, number: orderNumber(o.id) }; }) };
  }

  const coupons = {
    list: async () => { const l = await db.list('coupons', {}, { sort: { restaurant_id: 1, id: -1 }, limit: 300 }), r = await by('restaurants', l.map((c) => c.restaurant_id), who); return l.map((c) => ({ ...couponOut(c), restaurant: r.get(c.restaurant_id)?.name ?? null })); },
    save: (id, b) => saveCoupon(db, id, b, null),
  };
  const reviews = (q) => page(q, 'reviews', 'reviews', q.low === '1' ? { stars: { $lte: 2 } } : {}, { at: -1 }, async (l) => {
    const [r, u] = await Promise.all([by('restaurants', l.map((v) => v.restaurant_id), who), by('users', l.map((v) => v.user_id), who)]);
    return l.map((v) => ({ id: v.id, stars: v.stars, riderStars: v.rider_stars, text: v.text, reply: v.reply, hidden: v.hidden, at: v.at, restaurant: r.get(v.restaurant_id).name, phone: u.get(v.user_id).phone, customer: u.get(v.user_id).name || 'Customer' }));
  });
  /** A hidden review also leaves the rating. */
  const hideReview = (id, hidden) => db.tx(async (t) => { const v = await t.lock('reviews', { id }) ?? missing(); if (v.hidden === hidden) return; const n = hidden ? -1 : 1; await t.set('reviews', { id }, { hidden }); await t.set('restaurants', { id: v.restaurant_id }, { $inc: { stars: n * v.stars, reviews: n } }); });

  async function saveSettings(b) {
    const v = readSettings({ ...defaultSettings, ...(await settings()), ...b });
    await db.put('settings', 'platform', { value: v, updated_at: Date.now() });
    await redis.forget('settings');
    return settings();
  }
  async function setCommission(id, percent) {
    if (typeof percent !== 'number' || percent < 0 || percent > 50) bad('Commission is between 0 and 50 per cent');
    if (!(await db.set('restaurants', { id }, { commission_bps: Math.round(percent * 100) }))) missing();
  }
  const audit = (q) => { const t = q.q && has(check.text(q.q, 'Search', { max: 60 })); return page(q, 'entries', 'audit_log', t ? { $or: [{ actor: t }, { action: t }, { summary: t }] } : {}, { id: -1 }, (l) => l.map((x) => ({ id: x.id, actor: x.actor, action: x.action, entity: x.entity, entityId: x.entity_id, summary: x.summary, change: x.change, at: x.at }))); };
  /** Free riders near a kitchen, for giving an order out by hand. */
  async function ridersFor(orderId) {
    const o = await orders.read(orderId, 'staff'), from = o.status === 'picked' && o.rider?.lat != null ? o.rider : o.restaurant, busy = await db.distinct('orders', 'rider_id', { status: { $in: BUSY }, rider_id: { $ne: null } });
    return (await db.list('riders', { status: 'live', id: { $nin: busy } })).map((d) => ({ id: d.id, name: d.name, phone: d.phone, online: d.online, away: d.lat == null ? null : metres(d.lat, d.lng, from.lat, from.lng) })).sort((a, b) => b.online - a.online || (a.away ?? Infinity) - (b.away ?? Infinity) || a.id - b.id).slice(0, 30);
  }

  return { customer, noteCustomer, giveCredit, issues, tell, told, map, dashboard, orderList, restaurants: applicants('restaurants', 'partner'), riders: applicants('riders', 'rider'), staff, customers, block, coupons, reviews, hideReview, saveSettings, setCommission, audit, ridersFor, menu: restaurants.menu };
}
