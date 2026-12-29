import { check, like } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { hashPassword, tempPassword } from '../lib/password.js';
import { defaultSettings, readSettings } from './settings.js';
import { orderNumber } from './orders.js';
import { couponOut, saveCoupon } from './restaurants.js';

const IST = "AT TIME ZONE 'Asia/Kolkata'", TODAY = `(now() ${IST})::date`;
const STATUS = ['pending', 'live', 'paused', 'rejected', 'draft'];

export function makeAdmin({ db, redis, live, auth, settings, restaurants, orders, roles, chat }) {
  /** One page of a list: { [key], total, page, size } */
  async function page(q, key, sql, where, params, order, out = (r) => r) {
    const size = check.num(q.size, 50, { min: 1, max: 100 }), at = check.num(q.page, 1, { min: 1, max: 10000 }), w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await db.all(`SELECT *, count(*) OVER () full_count FROM (${sql}) x ${w} ORDER BY ${order} LIMIT ${size} OFFSET ${(at - 1) * size}`, ...params);
    const total = rows[0]?.full_count ?? (at > 1 ? (await db.get(`SELECT count(*) n FROM (${sql}) x ${w}`, ...params)).n : 0);
    return { [key]: rows.map(({ full_count, ...r }) => out(r)), total, page: at, size };
  }

  async function dashboard(money) {
    const [now, days, top, waiting, dishes, attention] = await Promise.all([
      db.get(`SELECT count(*) FILTER (WHERE status = 'placed') placed, count(*) FILTER (WHERE status = 'accepted') cooking, count(*) FILTER (WHERE status = 'ready') ready, count(*) FILTER (WHERE status = 'picked') "onWay", count(*) FILTER (WHERE status IN ('accepted','ready') AND rider_id IS NULL) "noRider",
        count(*) FILTER (WHERE status = 'delivered' AND (delivered_at ${IST})::date = ${TODAY}) delivered, count(*) FILTER (WHERE status = 'cancelled' AND (placed_at ${IST})::date = ${TODAY}) cancelled FROM orders WHERE placed_at > now() - interval '3 days'`),
      db.all(`SELECT to_char(d, 'YYYY-MM-DD') "day", COALESCE(o.n, 0)::int orders, COALESCE(o.sales, 0)::int sales, (COALESCE(o.kept, 0) - COALESCE((SELECT sum(amount) FROM adjustments a WHERE (a.at ${IST})::date = d), 0) - COALESCE((SELECT sum(amount) FROM wallet w WHERE w.kind IN ('refund','gift') AND (w.at ${IST})::date = d), 0))::int kept FROM generate_series(${TODAY} - 13, ${TODAY}, '1 day') d
        LEFT JOIN (SELECT (delivered_at ${IST})::date "day", count(*) n, sum(total + wallet) sales, sum(total + wallet - (bill->>'gst')::int - restaurant_due - rider_pay - commission_gst) kept FROM orders WHERE status = 'delivered' AND delivered_at > now() - interval '15 days' GROUP BY 1) o ON o."day" = d ORDER BY d`),
      db.all("SELECT r.id, r.name, count(*) orders, sum(o.total + o.wallet)::int sales FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status = 'delivered' AND o.delivered_at > now() - interval '30 days' GROUP BY r.id ORDER BY 4 DESC LIMIT 5"),
      db.get(`SELECT (SELECT count(*) FROM restaurants WHERE status = 'pending') restaurants, (SELECT count(*) FROM riders WHERE status = 'pending') riders, (SELECT count(*) FROM restaurants r WHERE is_open(r)) "openNow", (SELECT count(*) FROM riders WHERE online AND status = 'live') "ridersOnline", (SELECT count(*) FROM issues WHERE status = 'open') issues, (SELECT count(*) FROM orders WHERE upi_state = 'open' AND rider_payout IS NULL) upi`),
      db.all("SELECT i.name, r.name restaurant, sum(i.qty)::int qty FROM order_items i JOIN orders o ON o.id = i.order_id JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status = 'delivered' AND o.delivered_at > now() - interval '30 days' GROUP BY i.dish_id, i.name, r.name ORDER BY 3 DESC LIMIT 5"),
      orders.attention(),
    ]);
    if (!money) for (const d of days) { delete d.sales; delete d.kept; }
    return { now, days, top: money ? top : top.map(({ sales, ...r }) => r), waiting: { ...waiting, chats: await chat.waiting() }, dishes, attention };
  }

  const orderList = (q) => {
    const where = [], p = [], add = (sql, v) => { p.push(v); where.push(sql.replaceAll('?', `$${p.length}`)); };
    if (q.status === 'open') where.push("status IN ('scheduled','placed','accepted','ready','picked')"); else if (q.status === 'late') where.push("status IN ('accepted','ready','picked') AND eta_at < now()"); else if (q.status === 'norider') where.push("status IN ('accepted','ready') AND rider IS NULL"); else if (q.status) add('status = ?', String(q.status));
    if (q.restaurant) add('restaurant_id = ?', check.num(q.restaurant, 0));
    for (const [k, op] of [['from', '>='], ['to', '<=']]) if (/^\d{4}-\d{2}-\d{2}$/.test(q[k] ?? '') && !Number.isNaN(Date.parse(q[k])) && new Date(q[k]).toISOString().slice(0, 10) === q[k]) add(`(placed_at ${IST})::date ${op} ?::date`, q[k]);
    const term = check.text(q.q, 'Search', { max: 60 }), no = /^(?:jp)?(\d{4,12})$/i.exec(term);
    if (no && no[1].length < 10) add('id = ?', Number(no[1]) - 1000); else if (term) add('(customer ILIKE ? OR phone LIKE ? OR restaurant ILIKE ?)', like(term));
    return page(q, 'orders', 'SELECT o.id, o.status, o.total, o.payment, o.placed_at, o.eta_at, o.restaurant_id, r.name restaurant, d.name rider, u.phone, COALESCE(NULLIF(u.name, \'\'), o.address->>\'name\') customer, o.address->>\'area\' area FROM orders o JOIN users u ON u.id = o.user_id JOIN restaurants r ON r.id = o.restaurant_id LEFT JOIN riders d ON d.id = o.rider_id', where, p, 'id DESC',
      (o) => ({ id: o.id, number: orderNumber(o.id), status: o.status, total: o.total, payment: o.payment, placedAt: o.placed_at, etaAt: o.eta_at, restaurant: o.restaurant, rider: o.rider, customer: o.customer, phone: o.phone, area: o.area }));
  };

  /** Restaurants and riders share the way in: they apply, the office says yes or no, and can pause them later. */
  const applicants = (table, kind) => ({
    list(q) {
      const where = ["status <> 'draft'"], p = [], term = check.text(q.q, 'Search', { max: 60 });
      if (STATUS.includes(q.status)) { p.push(q.status); where.push(`status = $${p.length}`); }
      if (term) { p.push(like(term)); where.push(`(name ILIKE $${p.length} OR phone LIKE $${p.length})`); }
      const extra = table === 'restaurants' ? "is_open(z) now_open, (SELECT count(*) FROM dishes d WHERE d.restaurant_id = z.id AND d.deleted_at IS NULL) dishes" : "(SELECT count(*) FROM orders o WHERE o.rider_id = z.id AND o.status = 'delivered') delivered, (SELECT o.id FROM orders o WHERE o.rider_id = z.id AND o.status IN ('accepted','ready','picked')) busy";
      return page(q, table, `SELECT z.*, ${extra} FROM ${table} z`, where, p, "status = 'pending' DESC, id DESC", (r) => ({ id: r.id, name: r.name, phone: r.phone, status: r.status, reason: r.reason, createdAt: r.created_at, rating: r.reviews ? Math.round((r.stars * 10) / r.reviews) / 10 : null, reviews: r.reviews,
        ...(table === 'restaurants' ? { image: r.image, area: r.area, cuisines: r.cuisines, open: r.now_open, dishes: r.dishes, sold: r.sold, commission: r.commission_bps / 100, fssai: r.fssai } : { vehicle: r.vehicle, plate: r.plate, licence: r.licence, upi: r.upi, paper: r.paper, online: r.online, seenAt: r.seen_at, delivered: r.delivered, busy: r.busy ? orderNumber(r.busy) : null }) }));
    },
    async decide(id, b) {
      const to = check.one(b.status, ['live', 'rejected', 'paused'], 'Choose what to do'), reason = to === 'live' ? '' : check.text(b.reason, 'a reason', { min: 3, max: 200 });
      const r = await db.get(`SELECT * FROM ${table} WHERE id = $1`, id) ?? missing();
      if (r.status === 'draft') throw new ApiError(409, 'The form is not filled in yet');
      if (to === 'rejected' && r.status !== 'pending') throw new ApiError(409, 'Only a new application can be rejected. Pause it instead.');
      await db.run(`UPDATE ${table} SET status = $2, reason = $3 ${to === 'live' ? '' : table === 'riders' ? ', online = false' : ', open = false'} WHERE id = $1`, id, to, reason);
      if (to === 'live' && r.status === 'pending' && table === 'restaurants') await db.run('UPDATE restaurants SET commission_bps = $2 WHERE id = $1', id, (await settings()).commissionBps);
      await orders.notify(db, kind, id, to === 'live' ? 'You are live!' : to === 'paused' ? 'You are paused' : 'Your form was not approved', reason || 'Welcome. You can start now.');
      live.to(kind, id, 'me', { status: to });
      return r.name;
    },
  });

  const staffOut = (s) => ({ id: s.id, name: s.name, email: s.email, role: s.role, active: s.active, lastLoginAt: s.last_login_at, twoSteps: s.totp_secret !== '' });
  const staff = {
    list: async () => (await db.all('SELECT * FROM staff ORDER BY id')).map(staffOut),
    async save(id, b, me) {
      const name = check.text(b.name, 'a name', { min: 1, max: 60 }), email = check.email(b.email), role = check.text(b.role, 'a role', { min: 2, max: 30 }), active = b.active !== false;
      if (id === me.id && (!active || role !== 'owner')) bad('You cannot take away your own access');
      // whoever may make logins still cannot make, change or take over an owner, or hand out more than they have
      if (me.role !== 'owner') { const old = id && (await db.get('SELECT role FROM staff WHERE id = $1', id))?.role, mine = await roles.rights(me.role); if (old === 'owner' || role === 'owner' || (await Promise.all([role, old].filter(Boolean).map((r) => roles.rights(r)))).flat().some((r) => !mine.includes(r))) throw new ApiError(403, 'Only an owner can do this'); }
      const password = !id || b.resetPassword ? tempPassword() : null, hash = password && await hashPassword(password);
      try {
        const s = id ? await db.get('UPDATE staff SET name=$2, email=$3, role=$4, active=$5, password_hash=COALESCE($6, password_hash), totp_secret = CASE WHEN $6::text IS NULL THEN totp_secret ELSE \'\' END, must_change = must_change OR $6 IS NOT NULL WHERE id=$1 RETURNING *', id, name, email, role, active, hash) : await db.get('INSERT INTO staff (name, email, role, active, password_hash, must_change) VALUES ($1,$2,$3,$4,$5,true) RETURNING *', name, email, role, active, hash);
        if (!s) missing();
        if (id && id !== me.id) await auth.kick('staff', id); // a changed role counts at once
        return { ...staffOut(s), ...(password ? { password } : {}) };
      } catch (e) { if (e.code === '23503') bad('Choose a role'); if (e.code === '23505') bad('This email already has a login'); throw e; }
    },
  };

  const customers = (q) => {
    const p = [], where = ["phone NOT LIKE 'deleted-%'"], term = check.text(q.q, 'Search', { max: 60 });
    if (term) { p.push(like(term)); where.push('(name ILIKE $1 OR phone LIKE $1)'); }
    if (q.blocked === '1') where.push('blocked');
    return page(q, 'customers', "SELECT u.id, u.phone, u.name, u.blocked, u.created_at \"createdAt\", (SELECT count(*) FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered') orders, (SELECT COALESCE(sum(total), 0)::int FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered') spent, (SELECT max(placed_at) FROM orders o WHERE o.user_id = u.id) \"lastOrderAt\" FROM users u", where, p, q.sort === 'spent' ? 'spent DESC, id' : 'id DESC');
  };
  async function block(id, on) { if (!(await db.run('UPDATE users SET blocked = $2 WHERE id = $1', id, on))) missing(); }
  /** One customer: orders, addresses, wallet, reviews. */
  async function customer(id) {
    const u = await db.get('SELECT * FROM users WHERE id = $1', id) ?? missing();
    const [recent, addresses, sums, wallet, lines, reviews] = await Promise.all([
      db.all('SELECT o.id, o.status, o.total, o.placed_at at, r.name restaurant FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.user_id = $1 ORDER BY o.id DESC LIMIT 20', id), db.all('SELECT label, line1, area FROM addresses WHERE user_id = $1 ORDER BY id DESC', id),
      db.get("SELECT count(*) FILTER (WHERE status = 'delivered') delivered, count(*) FILTER (WHERE status = 'cancelled') cancelled, COALESCE(sum(total) FILTER (WHERE status = 'delivered'), 0)::int spent FROM orders WHERE user_id = $1", id), orders.walletOf(db, id),
      db.all('SELECT amount, reason, actor, at FROM wallet WHERE user_id = $1 ORDER BY id DESC LIMIT 20', id), db.all('SELECT v.stars, v.text, r.name restaurant FROM reviews v JOIN restaurants r ON r.id = v.restaurant_id WHERE v.user_id = $1 ORDER BY v.at DESC LIMIT 10', id)]);
    return { id, phone: u.phone, name: u.name, blocked: u.blocked, note: u.office_note, createdAt: u.created_at, ...sums, wallet, lines, addresses, reviews, orders: recent.map((o) => ({ ...o, number: orderNumber(o.id) })) };
  }
  async function noteCustomer(id, text) { if (!(await db.run('UPDATE users SET office_note = $2 WHERE id = $1', id, check.text(text, 'Note', { max: 500 })))) missing(); }
  async function giveCredit(id, b, actor) {
    const amount = check.int(b.amount, 'Amount', { min: 1, max: 5000 }), reason = check.text(b.reason, 'a reason', { min: 3, max: 120 });
    await db.tx(async (t) => {
      const u = await t.get('SELECT phone FROM users WHERE id = $1 FOR UPDATE', id) ?? missing(); if (u.phone.startsWith('deleted-')) bad('This account was deleted');
      if (await t.get("SELECT 1 FROM wallet WHERE user_id = $1 AND amount = $2 AND reason = $3 AND at > now() - interval '2 minutes'", id, amount, reason)) throw new ApiError(409, 'You just gave exactly this. Wait two minutes if you mean it twice.');
      await t.run("INSERT INTO wallet (user_id, amount, kind, reason, actor) VALUES ($1,$2,'gift',$3,$4)", id, amount, reason, actor);
    }); await orders.notify(db, 'customer', id, `₹${amount} is in your wallet`, reason, null, actor);
  }
  const issues = (q) => page(q, 'issues', 'SELECT i.*, o.total, o.wallet, r.name restaurant, d.name rider, u.phone, COALESCE(NULLIF(u.name, \'\'), o.address->>\'name\') customer FROM issues i JOIN orders o ON o.id = i.order_id JOIN restaurants r ON r.id = o.restaurant_id JOIN users u ON u.id = i.user_id LEFT JOIN riders d ON d.id = o.rider_id', q.status === 'closed' ? ["status = 'closed'"] : ["status = 'open'"], [], q.status === 'closed' ? 'id DESC' : 'id',
    (i) => ({ id: i.id, orderId: i.order_id, number: orderNumber(i.order_id), kind: i.kind, text: i.text, photo: i.photo, status: i.status, reply: i.reply, refund: i.refund, closedBy: i.closed_by, at: i.at, paid: i.total + i.wallet, restaurant: i.restaurant, rider: i.rider, customer: i.customer, phone: i.phone }));
  /** A message in the app, to everybody of one kind. */
  async function tell(b, actor) { const kind = check.one(b.kind, ['customer', 'partner', 'rider'], 'Choose who gets it'), title = check.text(b.title, 'a title', { min: 2, max: 60 }), text = check.text(b.text, 'Message', { max: 300 }); await orders.notify(db, kind, null, title, text, null, actor); live.all(kind, 'notice', { title, text }); return { kind, title }; }
  const told = async () => ({ notices: await db.all("SELECT id, kind, title, text, actor, at FROM notices WHERE person_id IS NULL ORDER BY id DESC LIMIT 50") });
  /** Where everybody is right now. */
  const map = async () => ({ riders: await db.all(`SELECT d.id, d.name, d.phone, d.lat, d.lng, d.seen_at "seenAt", (SELECT o.id FROM orders o WHERE o.rider_id = d.id AND o.status IN ('accepted','ready','picked')) busy FROM riders d WHERE d.online AND d.status = 'live' AND d.lat IS NOT NULL LIMIT 1000`),
    orders: (await db.all("SELECT o.id, o.status, o.rider_id \"riderId\", o.eta_at < now() late, r.name restaurant, r.lat, r.lng, (o.address->>'lat')::float \"toLat\", (o.address->>'lng')::float \"toLng\" FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status IN ('placed','accepted','ready','picked') ORDER BY o.id DESC LIMIT 500")).map((o) => ({ ...o, number: orderNumber(o.id) })) });

  const coupons = {
    list: async () => (await db.all('SELECT c.*, r.name restaurant FROM coupons c LEFT JOIN restaurants r ON r.id = c.restaurant_id ORDER BY c.restaurant_id NULLS FIRST, c.id DESC LIMIT 300')).map((c) => ({ ...couponOut(c), restaurant: c.restaurant })),
    save: (id, b) => saveCoupon(db, id, b, null),
  };
  const reviews = (q) => page(q, 'reviews', "SELECT v.order_id id, v.stars, v.rider_stars \"riderStars\", v.text, v.reply, v.hidden, v.at, r.name restaurant, u.phone, COALESCE(NULLIF(u.name, ''), 'Customer') customer FROM reviews v JOIN restaurants r ON r.id = v.restaurant_id JOIN users u ON u.id = v.user_id", q.low === '1' ? ['stars <= 2'] : [], [], 'at DESC');
  /** A hidden review also leaves the rating. */
  const hideReview = (id, hidden) => db.tx(async (t) => { const v = await t.get('SELECT * FROM reviews WHERE order_id = $1 FOR UPDATE', id) ?? missing(); if (v.hidden === hidden) return; const n = hidden ? -1 : 1; await t.run('UPDATE reviews SET hidden = $2 WHERE order_id = $1', id, hidden); await t.run('UPDATE restaurants SET stars = stars + $2, reviews = reviews + $3 WHERE id = $1', v.restaurant_id, n * v.stars, n); });

  async function saveSettings(b) {
    const v = readSettings({ ...defaultSettings, ...(await settings()), ...b });
    await db.run("INSERT INTO settings (key, value) VALUES ('platform', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()", v);
    await redis.forget('settings');
    return settings();
  }
  async function setCommission(id, percent) {
    if (typeof percent !== 'number' || percent < 0 || percent > 50) bad('Commission is between 0 and 50 per cent');
    if (!(await db.run('UPDATE restaurants SET commission_bps = $2 WHERE id = $1', id, Math.round(percent * 100)))) missing();
  }
  const audit = (q) => page(q, 'entries', 'SELECT id, actor, action, entity, entity_id "entityId", summary, change, at FROM audit_log', q.q ? ['(actor ILIKE $1 OR action ILIKE $1 OR summary ILIKE $1)'] : [], q.q ? [like(check.text(q.q, 'Search', { max: 60 }))] : [], 'id DESC');
  /** Free riders near a kitchen, for giving an order out by hand. */
  const ridersFor = async (orderId) => { const o = await orders.read(orderId, 'staff'), from = o.status === 'picked' && o.rider?.lat != null ? o.rider : o.restaurant; return db.all("SELECT id, name, phone, online, CASE WHEN lat IS NULL THEN NULL ELSE metres(lat, lng, $1, $2) END away FROM riders d WHERE status = 'live' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = d.id AND o.status IN ('accepted','ready','picked')) ORDER BY online DESC, away NULLS LAST LIMIT 30", from.lat, from.lng); };

  return { customer, noteCustomer, giveCredit, issues, tell, told, map, dashboard, orderList, restaurants: applicants('restaurants', 'partner'), riders: applicants('riders', 'rider'), staff, customers, block, coupons, reviews, hideReview, saveSettings, setCommission, audit, ridersFor, menu: restaurants.menu };
}
