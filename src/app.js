import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { serverRoot } from './config.js';
import { check } from './lib/check.js';
import { ApiError, bad, missing } from './lib/errors.js';
import { saveImage } from './infra/images.js';
import { attachRealtime, allowedOrigin } from './infra/realtime.js';
import { quote } from './modules/cart.js';
import { couponOut, saveCoupon } from './modules/restaurants.js';
import { publicSettings, spot, upi } from './modules/settings.js';
import { orderNumber } from './modules/orders.js';

// Who may do what in the office.
const RIGHTS = {
  owner: ['orders', 'restaurants', 'riders', 'customers', 'offers', 'money', 'staff', 'settings', 'audit'],
  manager: ['orders', 'restaurants', 'riders', 'customers', 'offers', 'audit'],
  support: ['orders', 'customers'],
};
const MAPS = 'https://tile.openstreetmap.org';

export async function createApp(s) {
  const { config, db, redis, sessions, live, settings, audit, auth, restaurants, orders, money, admin } = s;
  const app = Fastify({ bodyLimit: 1_000_000, trustProxy: config.trustProxy, routerOptions: { maxParamLength: 200 }, forceCloseConnections: true, logger: config.production ? { level: 'warn', redact: ['req.headers.authorization'] } : false });
  const uploads = path.join(config.dataDir, 'uploads');
  fs.mkdirSync(uploads, { recursive: true });

  await app.register(helmet, {
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", "'wasm-unsafe-eval'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:', MAPS], connectSrc: ["'self'", 'https://fonts.gstatic.com', 'blob:', MAPS], fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'], workerSrc: ["'self'", 'blob:'], mediaSrc: ["'self'", 'blob:'], frameAncestors: ["'none'"], baseUri: ["'self'"], objectSrc: ["'none'"], formAction: ["'self'"] } },
    crossOriginEmbedderPolicy: false, strictTransportSecurity: config.production, referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
  // Logins travel in a header and never in a cookie, so another website can never act for a signed-in person.
  await app.register(cors, { origin: (origin, cb) => cb(null, !!origin && allowedOrigin(origin, config)), methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], maxAge: 86400 });
  await app.register(compress, { threshold: 1500, encodings: ['br', 'gzip'] });
  await app.register(multipart, { limits: { files: 1, fields: 5, fileSize: 8 * 1024 * 1024 } });

  app.setErrorHandler((e, req, reply) => {
    if (e instanceof ApiError) return reply.code(e.status).send({ error: e.message, ...e.extra });
    if (e.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'That file is too big' });
    if (e.statusCode >= 400 && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'The request was not valid' });
    console.error(req.method, req.routeOptions?.url, e);
    return reply.code(500).send({ error: 'Something broke on the server. Try again.' });
  });
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (req.url === '/api/health') return;
    await redis.limit(`api:${req.ip}`, config.apiLimit, 60_000, 'Too many requests. Wait a minute.');
    req.session = await sessions.read(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]);
  });

  /** access: 'open', 'customer', 'partner', 'rider', 'office' (any office login) or one of the RIGHTS */
  const on = (method, url, access, fn) => app.route({ method, url, handler: async (req, reply) => {
    const x = req.session, id = req.params?.id === undefined ? undefined : /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : missing();
    if (['customer', 'partner', 'rider'].includes(access)) { if (x?.kind !== access) throw new ApiError(401, 'Log in to continue'); } else if (access !== 'open') {
      if (x?.kind !== 'staff') throw new ApiError(401, 'Log in again');
      if (access !== 'office' && !RIGHTS[x.role]?.includes(access)) throw new ApiError(403, 'Your login cannot do this');
    }
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) bad('The request was not valid');
    const note = (action, entity, entityId, summary, change) => audit({ actor: x.name, action, entity, entityId, summary, change, ip: req.ip });
    return (await fn({ req, reply, body, id, q: req.query, x, ip: req.ip, note })) ?? { ok: true };
  } });
  const upload = async ({ req, x }) => { await redis.limit(`upload:${x.kind}:${x.id}`, 100, 3600_000, 'Too many pictures. Try again in an hour.'); const f = await req.file(); if (!f) bad('Choose a picture'); return { path: await saveImage(await f.toBuffer(), uploads) }; };

  // ---- everyone ----
  on('GET', '/api/health', 'open', async () => { await db.get('SELECT 1 ok'); });
  on('GET', '/api/settings', 'open', async () => publicSettings(await settings()));
  on('POST', '/api/auth/otp', 'open', ({ body, ip }) => auth.sendCode(body, ip));
  on('POST', '/api/auth/verify', 'open', ({ body, ip }) => auth.verifyCode(body, ip));
  app.post('/api/auth/logout', async (req) => { if (req.session) { await sessions.end(req.session.hash); live.cut(`session:${req.session.hash}`); } return { ok: true }; });

  // ---- customer app ----
  on('GET', '/api/home', 'open', ({ q }) => restaurants.home(q));
  on('GET', '/api/restaurants', 'open', ({ q }) => restaurants.list(q));
  on('GET', '/api/restaurants/:id', 'open', ({ id, q }) => restaurants.detail(id, q));
  on('GET', '/api/search', 'open', ({ q }) => restaurants.search(q));
  on('POST', '/api/quote', 'open', async ({ body, x }) => (await quote(db, await settings(), body, x?.kind === 'customer' ? x.id : null)).public);
  const address = (a) => ({ id: a.id, label: a.label, name: a.name, phone: a.phone, line1: a.line1, area: a.area, landmark: a.landmark, lat: a.lat, lng: a.lng });
  on('GET', '/api/me', 'customer', async ({ x }) => {
    const [u, addresses, fav] = await Promise.all([db.get('SELECT * FROM users WHERE id = $1', x.id), db.all('SELECT * FROM addresses WHERE user_id = $1 ORDER BY id DESC', x.id), db.all('SELECT restaurant_id id FROM favorites WHERE user_id = $1', x.id)]);
    return { id: u.id, phone: u.phone, name: u.name, addresses: addresses.map(address), favorites: fav.map((f) => f.id) };
  });
  on('PUT', '/api/me', 'customer', async ({ x, body }) => { const name = check.text(body.name, 'your name', { min: 1, max: 60 }); await db.run('UPDATE users SET name = $2 WHERE id = $1', x.id, name); return { name }; });
  const readAddress = (b) => { const at = spot(b); return [check.text(b.label, 'a label', { min: 1, max: 20 }), check.text(b.name, 'a name', { min: 1, max: 60 }), /^[6-9]\d{9}$/.test(b.phone ?? '') ? b.phone : bad('Enter a 10-digit mobile number'), check.text(b.line1, 'the house number and street', { min: 1, max: 120 }), check.text(b.area, 'the area', { min: 1, max: 80 }), check.text(b.landmark, 'Landmark', { max: 80 }), at.lat, at.lng]; };
  on('POST', '/api/addresses', 'customer', async ({ x, body }) => { const a = readAddress(body); return address(await db.tx(async (t) => {
    await t.run('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', x.id);
    if ((await t.get('SELECT count(*) n FROM addresses WHERE user_id = $1', x.id)).n >= 20) bad('You can save at most 20 addresses');
    await t.run("UPDATE users SET name = $2 WHERE id = $1 AND name = ''", x.id, a[1]);
    return t.get('INSERT INTO addresses (user_id, label, name, phone, line1, area, landmark, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', x.id, ...a);
  })); });
  on('PUT', '/api/addresses/:id', 'customer', async ({ x, body, id }) => address(await db.get('UPDATE addresses SET label=$1, name=$2, phone=$3, line1=$4, area=$5, landmark=$6, lat=$7, lng=$8 WHERE id=$9 AND user_id=$10 RETURNING *', ...readAddress(body), id, x.id) ?? missing()));
  on('DELETE', '/api/addresses/:id', 'customer', async ({ x, id }) => { if (!(await db.run('DELETE FROM addresses WHERE id = $1 AND user_id = $2', id, x.id))) missing(); });
  on('PUT', '/api/favorites/:id', 'customer', async ({ x, id }) => { await db.run('INSERT INTO favorites (user_id, restaurant_id) SELECT $1, id FROM restaurants WHERE id = $2 ON CONFLICT DO NOTHING', x.id, id); });
  on('DELETE', '/api/favorites/:id', 'customer', async ({ x, id }) => { await db.run('DELETE FROM favorites WHERE user_id = $1 AND restaurant_id = $2', x.id, id); });
  const own = async (col, x, id) => { if (!(await db.get(`SELECT 1 FROM orders WHERE id = $1 AND ${col} = $2`, id, x.id))) missing('This order was not found'); };
  on('POST', '/api/orders', 'customer', async ({ x, body }) => { await redis.limit(`order:${x.id}`, 30, 600_000); return orders.place(x.id, body); });
  on('GET', '/api/orders', 'customer', async ({ x, q }) => { const rows = await db.all('SELECT id FROM orders WHERE user_id = $1 AND id < $2 ORDER BY id DESC LIMIT 20', x.id, check.num(q.before, Number.MAX_SAFE_INTEGER)); return { orders: await Promise.all(rows.map((r) => orders.read(r.id, 'customer'))), more: rows.length === 20 }; });
  on('GET', '/api/orders/:id', 'customer', async ({ x, id }) => { await own('user_id', x, id); return orders.read(id, 'customer'); });
  on('POST', '/api/orders/:id/cancel', 'customer', async ({ x, id, body }) => { await orders.cancel(id, { customer: x.id }, check.text(body.reason, 'Reason', { max: 200 })); return orders.read(id, 'customer'); });
  on('POST', '/api/orders/:id/review', 'customer', ({ x, id, body }) => orders.review(x.id, id, body));

  // ---- restaurant app ----
  on('GET', '/api/partner/me', 'partner', ({ x }) => restaurants.mine(x.id));
  on('PUT', '/api/partner/me', 'partner', async ({ x, body }) => { const r = await restaurants.saveMine(x.id, body); if (r.status === 'pending') live.staff('applied', { kind: 'restaurant', name: r.name }); return r; });
  on('POST', '/api/partner/open', 'partner', ({ x, body }) => restaurants.setOpen(x.id, body));
  on('POST', '/api/partner/uploads', 'partner', upload);
  on('GET', '/api/partner/menu', 'partner', async ({ x }) => ({ sections: await restaurants.menu(x.id) }));
  on('POST', '/api/partner/sections', 'partner', ({ x, body }) => restaurants.saveSection(x.id, null, body));
  on('PUT', '/api/partner/sections/:id', 'partner', ({ x, id, body }) => restaurants.saveSection(x.id, id, body));
  on('POST', '/api/partner/sections/sort', 'partner', ({ x, body }) => restaurants.sortSections(x.id, body));
  on('DELETE', '/api/partner/sections/:id', 'partner', ({ x, id }) => restaurants.removeSection(x.id, id));
  on('POST', '/api/partner/dishes', 'partner', ({ x, body }) => restaurants.saveDish(x.id, null, body));
  on('PUT', '/api/partner/dishes/:id', 'partner', ({ x, id, body }) => restaurants.saveDish(x.id, id, body));
  on('PATCH', '/api/partner/dishes/:id', 'partner', ({ x, id, body }) => restaurants.setAvailable(x.id, id, body.available));
  on('DELETE', '/api/partner/dishes/:id', 'partner', ({ x, id }) => restaurants.removeDish(x.id, id));
  on('GET', '/api/partner/orders', 'partner', async ({ x, q }) => {
    const rows = q.past === '1' ? await db.all("SELECT id FROM orders WHERE restaurant_id = $1 AND status IN ('picked','delivered','cancelled') AND id < $2 ORDER BY id DESC LIMIT 30", x.id, check.num(q.before, Number.MAX_SAFE_INTEGER)) : await db.all("SELECT id FROM orders WHERE restaurant_id = $1 AND status IN ('placed','accepted','ready') ORDER BY id", x.id);
    return { orders: await Promise.all(rows.map((r) => orders.read(r.id, 'partner'))) };
  });
  const stepped = (fn) => async (c) => { await fn(c); return orders.read(c.id, c.x.kind); };
  on('POST', '/api/partner/orders/:id/accept', 'partner', stepped(({ x, id, body }) => orders.accept(x.id, id, check.int(body.minutes, 'Cooking time', { min: 5, max: 120 }))));
  on('POST', '/api/partner/orders/:id/ready', 'partner', stepped(({ x, id }) => orders.ready(x.id, id)));
  on('POST', '/api/partner/orders/:id/reject', 'partner', stepped(async ({ x, id, body }) => { await orders.cancel(id, { partner: x.id }, check.text(body.reason, 'a reason', { min: 3, max: 200 })); for (const d of check.ids(body.soldOut ?? [], 'dishes', 50)) await restaurants.setAvailable(x.id, d, false); }));
  on('GET', '/api/partner/money', 'partner', ({ x }) => money.statement('restaurant', x.id));
  on('GET', '/api/partner/coupons', 'partner', async ({ x }) => ({ coupons: (await db.all('SELECT * FROM coupons WHERE restaurant_id = $1 ORDER BY id DESC', x.id)).map(couponOut) }));
  on('POST', '/api/partner/coupons', 'partner', ({ x, body }) => saveCoupon(db, null, body, x.id));
  on('PUT', '/api/partner/coupons/:id', 'partner', ({ x, id, body }) => saveCoupon(db, id, body, x.id));
  on('GET', '/api/partner/reviews', 'partner', async ({ x }) => ({ reviews: await db.all("SELECT v.order_id id, v.stars, v.text, v.reply, v.at, COALESCE(NULLIF(split_part(u.name, ' ', 1), ''), 'Customer') who FROM reviews v JOIN users u ON u.id = v.user_id WHERE v.restaurant_id = $1 AND NOT v.hidden ORDER BY v.at DESC LIMIT 100", x.id) }));
  on('POST', '/api/partner/reviews/:id', 'partner', async ({ x, id, body }) => { if (!(await db.run('UPDATE reviews SET reply = $3 WHERE order_id = $1 AND restaurant_id = $2', id, x.id, check.text(body.reply, 'Reply', { max: 300 })))) missing(); });

  // ---- rider app ----
  const BUSY = "rider_id = $1 AND status IN ('accepted','ready','picked')";
  const rider = async (id) => {
    const d = await db.get('SELECT * FROM riders WHERE id = $1', id) ?? missing(), s = await settings(), now = await db.get(`SELECT id FROM orders WHERE ${BUSY}`, id);
    return { id: d.id, phone: d.phone, status: d.status, reason: d.reason, name: d.name, vehicle: d.vehicle, plate: d.plate, licence: d.licence, upi: d.upi, online: d.online, rating: d.reviews ? Math.round((d.stars * 10) / d.reviews) / 10 : null, cash: await orders.cashOf(db, id), cashLimit: s.riderCashLimit, shopUpi: s.upiId, appName: s.appName, areas: s.areas, order: now ? await orders.read(now.id, 'rider') : null };
  };
  on('GET', '/api/rider/me', 'rider', ({ x }) => rider(x.id));
  on('PUT', '/api/rider/me', 'rider', async ({ x, body }) => {
    const d = await db.get('SELECT status FROM riders WHERE id = $1', x.id), pay = upi(body.upi);
    if (['live', 'paused'].includes(d.status)) await db.run('UPDATE riders SET upi = $2 WHERE id = $1', x.id, pay);
    else {
      const vehicle = check.one(body.vehicle, ['Bike', 'Scooter', 'Electric', 'Cycle'], 'Choose your vehicle'), motor = !['Cycle', 'Electric'].includes(vehicle), name = check.text(body.name, 'your name', { min: 2, max: 60 });
      await db.run("UPDATE riders SET name=$2, vehicle=$3, plate=$4, licence=$5, upi=$6, status='pending', reason='' WHERE id=$1", x.id, name, vehicle, check.text(body.plate, 'the number of the vehicle', { min: motor ? 4 : 0, max: 15 }).toUpperCase(), check.text(body.licence, 'your driving licence number', { min: motor ? 8 : 0, max: 20 }).toUpperCase(), pay);
      live.staff('applied', { kind: 'rider', name });
    }
    return rider(x.id);
  });
  on('POST', '/api/rider/online', 'rider', async ({ x, body }) => {
    if (body.online) { const at = spot(body); if (!(await db.run("UPDATE riders SET online = true, lat = $2, lng = $3, seen_at = now() WHERE id = $1 AND status = 'live'", x.id, at.lat, at.lng))) throw new ApiError(409, 'Your account is not approved yet'); } else await db.run('UPDATE riders SET online = false WHERE id = $1', x.id);
    return rider(x.id);
  });
  on('POST', '/api/rider/spot', 'rider', async ({ x, body }) => {
    await redis.limit(`spot:${x.id}`, 40, 60_000);
    const at = spot(body); await db.run('UPDATE riders SET lat = $2, lng = $3, seen_at = now() WHERE id = $1', x.id, at.lat, at.lng);
    const o = await db.get(`SELECT id, user_id FROM orders WHERE ${BUSY}`, x.id);
    if (o) live.to('customer', o.user_id, 'rider', { id: o.id, ...at });
  });
  on('GET', '/api/rider/offers', 'rider', async ({ x }) => ({ offers: await orders.offers(x.id) }));
  on('POST', '/api/rider/orders/:id/accept', 'rider', stepped(({ x, id }) => orders.assign(id, x.id)));
  on('POST', '/api/rider/orders/:id/decline', 'rider', async ({ x, id }) => { await db.run('INSERT INTO declined (order_id, rider_id) SELECT id, $2 FROM orders WHERE id = $1 ON CONFLICT DO NOTHING', id, x.id); });
  on('POST', '/api/rider/orders/:id/picked', 'rider', stepped(({ x, id }) => orders.pick(x.id, id)));
  on('POST', '/api/rider/orders/:id/delivered', 'rider', stepped(async ({ x, id, body }) => { await redis.limit(`code:${id}`, 10, 600_000, 'Too many wrong codes. Wait ten minutes or call the office.'); await orders.deliver(x.id, id, body.code, body.paid); }));
  on('GET', '/api/rider/money', 'rider', ({ x }) => money.statement('rider', x.id));

  // ---- office ----
  on('POST', '/api/admin/login', 'open', ({ body, ip }) => auth.staffLogin(body, ip));
  on('GET', '/api/admin/me', 'office', async ({ x }) => ({ ...auth.me(x), rights: RIGHTS[x.role], shop: (await settings()).appName }));
  on('POST', '/api/admin/logout', 'office', async ({ x }) => { await sessions.end(x.hash); live.cut(`session:${x.hash}`); });
  on('POST', '/api/admin/password', 'office', async ({ x, body, note }) => { await auth.changePassword(x, body); await note('changed the password', 'staff', x.id); });
  on('GET', '/api/admin/dashboard', 'office', () => admin.dashboard());
  on('GET', '/api/admin/orders', 'orders', ({ q }) => admin.orderList(q));
  on('GET', '/api/admin/orders/:id', 'orders', ({ id }) => orders.read(id, 'staff'));
  on('GET', '/api/admin/orders/:id/riders', 'orders', async ({ id }) => ({ riders: await admin.ridersFor(id) }));
  on('POST', '/api/admin/orders/:id/rider', 'orders', async ({ id, body, x, note }) => { await orders.assign(id, check.id(body.riderId, 'Rider'), x.name); await note('gave a rider to', 'order', id, orderNumber(id)); return orders.read(id, 'staff'); });
  on('POST', '/api/admin/orders/:id/cancel', 'orders', async ({ id, body, x, note }) => { const reason = check.text(body.reason, 'a reason', { min: 3, max: 200 }); await orders.cancel(id, { staff: x.name }, reason); await note('cancelled', 'order', id, `${orderNumber(id)}: ${reason}`); return orders.read(id, 'staff'); });
  for (const [name, one, side] of [['restaurants', 'restaurant', 'restaurant'], ['riders', 'rider', 'rider']]) {
    on('GET', `/api/admin/${name}`, name, ({ q }) => admin[name].list(q));
    on('POST', `/api/admin/${name}/:id/status`, name, async ({ id, body, note }) => { const who = await admin[name].decide(id, body); await note({ live: 'approved', rejected: 'rejected', paused: 'paused' }[body.status], one, id, who); });
    on('GET', `/api/admin/${name}/:id/money`, 'money', ({ id }) => money.statement(side, id));
    on('POST', `/api/admin/${name}/:id/settle`, 'money', async ({ id, body, x, note }) => { const p = await money.settle(side, id, body, x.name); await note('settled money with', one, id, `₹${p.amount}, ${p.reference}`); return p; });
  }
  on('GET', '/api/admin/restaurants/:id', 'restaurants', async ({ id }) => ({ ...(await restaurants.mine(id)), sections: await admin.menu(id) }));
  on('PUT', '/api/admin/restaurants/:id', 'restaurants', async ({ id, body, note }) => { const r = await restaurants.saveMine(id, body, { office: true }); await note('changed', 'restaurant', id, r.name); return r; });
  on('POST', '/api/admin/restaurants/:id/commission', 'money', async ({ id, body, note }) => { await admin.setCommission(id, body.percent); await note('changed the commission of', 'restaurant', id, `${body.percent}%`); });
  on('GET', '/api/admin/money', 'money', async () => ({ restaurants: await money.open('restaurant'), riders: await money.open('rider') }));
  on('GET', '/api/admin/customers', 'customers', ({ q }) => admin.customers(q));
  on('POST', '/api/admin/customers/:id/block', 'customers', async ({ id, body, x, note }) => { if (x.role === 'support') throw new ApiError(403, 'Your login cannot do this'); await admin.block(id, !!body.blocked); await note(body.blocked ? 'blocked' : 'unblocked', 'customer', id); });
  on('GET', '/api/admin/reviews', 'customers', ({ q }) => admin.reviews(q));
  on('PATCH', '/api/admin/reviews/:id', 'customers', async ({ id, body, note }) => { await admin.hideReview(id, !!body.hidden); await note(body.hidden ? 'hid' : 'showed again', 'review', id); });
  on('GET', '/api/admin/coupons', 'offers', async () => ({ coupons: await admin.coupons.list() }));
  on('POST', '/api/admin/coupons', 'offers', async ({ body, note }) => { const c = await admin.coupons.save(null, body); await note('added', 'coupon', c.id, c.code); return c; });
  on('PUT', '/api/admin/coupons/:id', 'offers', async ({ id, body, note }) => { const c = await admin.coupons.save(id, body); await note('changed', 'coupon', id, c.code); return c; });
  on('GET', '/api/admin/staff', 'staff', async () => ({ staff: await admin.staff.list() }));
  on('POST', '/api/admin/staff', 'staff', async ({ body, x, note }) => { const r = await admin.staff.save(null, body, x); await note('added a login', 'staff', r.id, `${r.name} (${r.role})`); return r; });
  on('PUT', '/api/admin/staff/:id', 'staff', async ({ id, body, x, note }) => { const r = await admin.staff.save(id, body, x); await note(body.resetPassword ? 'reset a password' : 'changed a login', 'staff', id, `${r.name} (${r.role})`); return r; });
  on('GET', '/api/admin/settings', 'settings', () => settings());
  on('PUT', '/api/admin/settings', 'settings', async ({ body, note }) => { const before = await settings(), r = await admin.saveSettings(body); await note('changed', 'settings', '', '', { before, after: r }); return r; });
  on('GET', '/api/admin/audit', 'audit', ({ q }) => admin.audit(q));
  app.all('/api/*', () => missing('Not found'));

  // ---- pictures and the four web apps ----
  await app.register(fastifyStatic, { root: path.join(serverRoot, 'photos'), prefix: '/photos/', maxAge: '30d', index: false });
  await app.register(fastifyStatic, { root: uploads, prefix: '/uploads/', maxAge: '365d', immutable: true, index: false, decorateReply: false });
  for (const [dir, prefix] of [['admin', '/admin/'], ['vendor', '/restaurant/'], ['rider', '/rider/'], ['customer', '/']]) {
    const root = path.resolve(serverRoot, '..', dir, 'build/web');
    if (!fs.existsSync(root)) continue;
    await app.register(async (sub) => { await sub.register(fastifyStatic, { root, prefix, decorateReply: false, cacheControl: false, setHeaders: (res, file) => res.header('cache-control', /\.(woff2?|otf|ttf|webp|png|wasm)$/.test(file) ? 'public, max-age=86400' : 'no-cache') }); });
    if (prefix !== '/') app.get(prefix.slice(0, -1), (req, reply) => reply.redirect(prefix));
  }
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'Not found' }));

  const rt = attachRealtime(app.server, redis, sessions, config);
  const sweeper = config.sweep === false ? null : setInterval(() => orders.sweep().catch((e) => console.error('Sweep:', e.message)), 15_000);
  app.addHook('preClose', async () => { clearInterval(sweeper); await rt.close(); });
  return { app };
}
