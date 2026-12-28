import { check, like } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { hashPassword, tempPassword } from '../lib/password.js';
import { defaultSettings, readSettings } from './settings.js';
import { orderNumber } from './orders.js';
import { couponOut, saveCoupon } from './restaurants.js';

const IST = "AT TIME ZONE 'Asia/Kolkata'", TODAY = `(now() ${IST})::date`;
const STATUS = ['pending', 'live', 'paused', 'rejected', 'draft'];

export function makeAdmin({ db, redis, live, auth, settings, restaurants, orders }) {
  /** One page of a list: { [key], total, page, size } */
  async function page(q, key, sql, where, params, order, out = (r) => r) {
    const size = check.num(q.size, 50, { min: 1, max: 100 }), at = check.num(q.page, 1, { min: 1, max: 10000 }), w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await db.all(`SELECT *, count(*) OVER () full_count FROM (${sql}) x ${w} ORDER BY ${order} LIMIT ${size} OFFSET ${(at - 1) * size}`, ...params);
    const total = rows[0]?.full_count ?? (at > 1 ? (await db.get(`SELECT count(*) n FROM (${sql}) x ${w}`, ...params)).n : 0);
    return { [key]: rows.map(({ full_count, ...r }) => out(r)), total, page: at, size };
  }

  async function dashboard() {
    const [now, days, top, waiting] = await Promise.all([
      db.get(`SELECT count(*) FILTER (WHERE status = 'placed') placed, count(*) FILTER (WHERE status = 'accepted') cooking, count(*) FILTER (WHERE status = 'ready') ready, count(*) FILTER (WHERE status = 'picked') "onWay", count(*) FILTER (WHERE status IN ('accepted','ready') AND rider_id IS NULL) "noRider",
        count(*) FILTER (WHERE status = 'delivered' AND (delivered_at ${IST})::date = ${TODAY}) delivered, count(*) FILTER (WHERE status = 'cancelled' AND (placed_at ${IST})::date = ${TODAY}) cancelled FROM orders WHERE placed_at > now() - interval '3 days'`),
      db.all(`SELECT to_char(d, 'YYYY-MM-DD') "day", COALESCE(o.n, 0)::int orders, COALESCE(o.sales, 0)::int sales, COALESCE(o.kept, 0)::int kept FROM generate_series(${TODAY} - 13, ${TODAY}, '1 day') d
        LEFT JOIN (SELECT (delivered_at ${IST})::date "day", count(*) n, sum(total) sales, sum(total - (bill->>'gst')::int - restaurant_due - rider_pay - commission_gst) kept FROM orders WHERE status = 'delivered' AND delivered_at > now() - interval '15 days' GROUP BY 1) o ON o."day" = d ORDER BY d`),
      db.all("SELECT r.id, r.name, count(*) orders, sum(o.total)::int sales FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.status = 'delivered' AND o.delivered_at > now() - interval '30 days' GROUP BY r.id ORDER BY 4 DESC LIMIT 5"),
      db.get(`SELECT (SELECT count(*) FROM restaurants WHERE status = 'pending') restaurants, (SELECT count(*) FROM riders WHERE status = 'pending') riders, (SELECT count(*) FROM restaurants r WHERE is_open(r)) "openNow", (SELECT count(*) FROM riders WHERE online AND status = 'live') "ridersOnline"`),
    ]);
    return { now, days, top, waiting };
  }

  const orderList = (q) => {
    const where = [], p = [], add = (sql, v) => { p.push(v); where.push(sql.replaceAll('?', `$${p.length}`)); };
    if (q.status === 'open') where.push("status IN ('placed','accepted','ready','picked')"); else if (q.status === 'norider') where.push("status IN ('accepted','ready') AND rider IS NULL"); else if (q.status) add('status = ?', String(q.status));
    if (q.restaurant) add('restaurant_id = ?', check.num(q.restaurant, 0));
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
        ...(table === 'restaurants' ? { image: r.image, area: r.area, cuisines: r.cuisines, open: r.now_open, dishes: r.dishes, sold: r.sold, commission: r.commission_bps / 100 } : { vehicle: r.vehicle, plate: r.plate, licence: r.licence, online: r.online, seenAt: r.seen_at, delivered: r.delivered, busy: r.busy ? orderNumber(r.busy) : null }) }));
    },
    async decide(id, b) {
      const to = check.one(b.status, ['live', 'rejected', 'paused'], 'Choose what to do'), reason = to === 'live' ? '' : check.text(b.reason, 'a reason', { min: 3, max: 200 });
      const r = await db.get(`SELECT * FROM ${table} WHERE id = $1`, id) ?? missing();
      if (r.status === 'draft') throw new ApiError(409, 'The form is not filled in yet');
      if (to === 'rejected' && r.status !== 'pending') throw new ApiError(409, 'Only a new application can be rejected. Pause it instead.');
      await db.run(`UPDATE ${table} SET status = $2, reason = $3 ${to === 'live' ? '' : table === 'riders' ? ', online = false' : ', open = false'} WHERE id = $1`, id, to, reason);
      live.to(kind, id, 'me', { status: to });
      return r.name;
    },
  });

  const staffOut = (s) => ({ id: s.id, name: s.name, email: s.email, role: s.role, active: s.active, lastLoginAt: s.last_login_at });
  const staff = {
    list: async () => (await db.all('SELECT * FROM staff ORDER BY id')).map(staffOut),
    async save(id, b, me) {
      const name = check.text(b.name, 'a name', { min: 1, max: 60 }), email = check.email(b.email), role = check.one(b.role, ['owner', 'manager', 'support'], 'Choose a role'), active = b.active !== false;
      if (id === me.id && (!active || role !== 'owner')) bad('You cannot take away your own access');
      const password = !id || b.resetPassword ? tempPassword() : null, hash = password && await hashPassword(password);
      try {
        const s = id ? await db.get('UPDATE staff SET name=$2, email=$3, role=$4, active=$5, password_hash=COALESCE($6, password_hash), must_change = must_change OR $6 IS NOT NULL WHERE id=$1 RETURNING *', id, name, email, role, active, hash) : await db.get('INSERT INTO staff (name, email, role, active, password_hash, must_change) VALUES ($1,$2,$3,$4,$5,true) RETURNING *', name, email, role, active, hash);
        if (!s) missing();
        if (id && id !== me.id) await auth.kick('staff', id); // a changed role counts at once
        return { ...staffOut(s), ...(password ? { password } : {}) };
      } catch (e) { if (e.code === '23505') bad('This email already has a login'); throw e; }
    },
  };

  const customers = (q) => {
    const p = [], where = [], term = check.text(q.q, 'Search', { max: 60 });
    if (term) { p.push(like(term)); where.push('(name ILIKE $1 OR phone LIKE $1)'); }
    if (q.blocked === '1') where.push('blocked');
    return page(q, 'customers', "SELECT u.id, u.phone, u.name, u.blocked, u.created_at \"createdAt\", (SELECT count(*) FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered') orders, (SELECT COALESCE(sum(total), 0)::int FROM orders o WHERE o.user_id = u.id AND o.status = 'delivered') spent, (SELECT max(placed_at) FROM orders o WHERE o.user_id = u.id) \"lastOrderAt\" FROM users u", where, p, q.sort === 'spent' ? 'spent DESC, id' : 'id DESC');
  };
  async function block(id, on) { if (!(await db.run('UPDATE users SET blocked = $2 WHERE id = $1', id, on))) missing(); if (on) await auth.kick('customer', id); }

  const coupons = {
    list: async () => (await db.all('SELECT c.*, r.name restaurant FROM coupons c LEFT JOIN restaurants r ON r.id = c.restaurant_id ORDER BY c.restaurant_id NULLS FIRST, c.id DESC LIMIT 300')).map((c) => ({ ...couponOut(c), restaurant: c.restaurant })),
    save: (id, b) => saveCoupon(db, id, b, null),
  };
  const reviews = (q) => page(q, 'reviews', "SELECT v.order_id id, v.stars, v.rider_stars \"riderStars\", v.text, v.reply, v.hidden, v.at, r.name restaurant, u.phone, COALESCE(NULLIF(u.name, ''), 'Customer') customer FROM reviews v JOIN restaurants r ON r.id = v.restaurant_id JOIN users u ON u.id = v.user_id", q.low === '1' ? ['stars <= 2'] : [], [], 'at DESC');
  const hideReview = async (id, hidden) => { if (!(await db.run('UPDATE reviews SET hidden = $2 WHERE order_id = $1', id, hidden))) missing(); };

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
  const ridersFor = async (orderId) => { const o = await orders.read(orderId, 'staff'); return db.all("SELECT id, name, phone, online, CASE WHEN lat IS NULL THEN NULL ELSE metres(lat, lng, $1, $2) END away FROM riders d WHERE status = 'live' AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.rider_id = d.id AND o.status IN ('accepted','ready','picked')) ORDER BY online DESC, away NULLS LAST LIMIT 30", o.restaurant.lat, o.restaurant.lng); };

  return { dashboard, orderList, restaurants: applicants('restaurants', 'partner'), riders: applicants('riders', 'rider'), staff, customers, block, coupons, reviews, hideReview, saveSettings, setCommission, audit, ridersFor, menu: restaurants.menu };
}
