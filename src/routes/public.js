import path from 'node:path';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { ApiError, missing } from '../lib/errors.js';
import { dropCookie, intoCookie } from '../http/cookie.js';
import { deviceOf } from '../lib/device.js';
import { check } from '../lib/check.js';
import { publicSettings } from '../modules/settings.js';
import { legalText } from '../modules/legal.js';
import { billPage, slipPage } from '../modules/bill.js';

/** For everybody: health, settings, logging in, private pictures and one-time links. */
export default function ({ content, chat, papers, guard, errors, intelligence, app, on, config, db, redis, sessions, live, settings, auth, restaurants, orders, money, roles, ticket }) {
  const talk = (req, kind, what) => { if (req.session?.kind !== kind) throw new ApiError(401, 'Log in to continue'); const b = req.body; return chat[what](req.session, String(req.params.room), b && typeof b === 'object' && !Array.isArray(b) ? b : {}); };
  app.get('/api/papers/:file', async (req, reply) => {
    const x = req.session, file = req.params.file, name = `/papers/${file.replace(/-s\.webp$/, '.webp')}`; if (!/^[\w-]+\.webp$/.test(file)) missing();
    const mine = x && { partner: 'restaurants', rider: 'riders' }[x.kind];
    if (x?.kind === 'staff') {
      if (x.mustChange) throw new ApiError(403, 'Choose your own password first');
      const [isRider, isShop] = await Promise.all([db.exists('riders', { paper: name }), db.exists('restaurants', { paper: name })]);
      const ok = (isRider && await roles.may(x.role, 'riders')) || (isShop && await roles.may(x.role, 'restaurants')) || (!isRider && !isShop && (await roles.may(x.role, 'riders') || await roles.may(x.role, 'restaurants')));
      if (!ok) missing();
    } else if (!mine || !((await db.one(mine, { id: x.id }))?.paper === name || await redis.client.get(redis.k(`paper:${name}`)) === `${x.kind}:${x.id}`)) missing();
    const base = path.resolve(papers) + path.sep, resolved = path.resolve(papers, file);
    if (!resolved.startsWith(base)) missing();
    return reply.type('image/webp').send(await fs.promises.readFile(resolved).catch(() => missing()));
  });

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => { guard.check(); await Promise.all([db.ping(), redis.client.ping()]); return { ok: true }; });

  on('GET', '/api/health', 'open', async () => { await Promise.all([db.ping(), redis.client.ping()]); });
  /** For a load balancer: can this process take more work? */
  on('GET', '/api/ready', 'open', async () => { guard.check(); await db.ping(); return guard.state(); });
  /** Crashes of the apps. Anybody can send this, so it is short, counted and never trusted. */
  on('POST', '/api/client-error', 'open', async ({ body, ip }) => { await redis.limit(`crash:${ip}`, 20, 3600_000); await errors.add(check.one(body.app, ['customer', 'partner', 'admin'], 'Unknown app'), String(body.message ?? '').slice(0, 300), String(body.stack ?? '').slice(0, 3000), String(body.version ?? '').slice(0, 30)); });
  /** Client device & location telemetry signals (mock GPS, root, VPN, network, UPI apps) for trust & fraud scoring. */
  on('POST', '/api/telemetry/signals', 'open', async ({ req, body, x, ip }) => { await redis.limit(`signals:${x ? `${x.kind}:${x.id}` : ip}`, 60, 3600_000); return intelligence.recordSignals(x, body, req, ip); });
  on('GET', '/api/settings', 'open', async () => publicSettings(await settings(), config.otpMode));
  on('GET', '/api/content/customer', 'open', () => content.forApp('customer'));
  on('GET', '/api/content/partner', 'open', () => content.forApp('partner'));
  /** The legal pages as text, so the apps show them on a page of their own. */
  on('GET', '/api/pages/:name', 'open', async ({ req }) => legalText(req.params.name, await settings(), (await content.all()).pages) ?? missing());
  // the same messages for everybody, each behind the login of its own app
  for (const [kind, at] of [['customer', '/api/chat'], ['partner', '/api/partner/chat'], ['rider', '/api/rider/chat']]) { app.get(`${at}/:room`, (req) => talk(req, kind, 'read')); app.post(`${at}/:room`, (req) => talk(req, kind, 'write')); }
  on('POST', '/api/auth/otp', 'open', ({ body, ip }) => auth.sendCode(body, ip));
  on('POST', '/api/auth/verify', 'open', async ({ req, reply, body, ip }) => intoCookie(req, reply, body.kind ?? 'customer', auth.DAYS, await auth.verifyCode(body, ip, deviceOf(req))));
  app.post('/api/auth/logout', async (req, reply) => { if (req.session) { await sessions.end(req.session.hash); live.cut(`session:${req.session.hash}`); dropCookie(req, reply, req.session.kind); } return { ok: true }; });

  app.get('/api/open/:ticket', async (req, reply) => {
    const raw = await redis.client.getdel(redis.k(`ticket:${req.params.ticket}`));
    if (!raw) throw new ApiError(410, 'This link was already used. Open it again from the app.');
    const { kind, id, q } = JSON.parse(raw);
    if (kind === 'csv') return reply.type('text/csv; charset=utf-8').header('content-disposition', `attachment; filename="orders-${q.from}-${q.to}.csv"`).send(Readable.from(money.csv(q)));
    const o = await orders.read(id, kind === 'slip' ? 'partner' : 'customer');
    return reply.type('text/html; charset=utf-8').send(kind === 'slip' ? slipPage(o, o.restaurant.name) : billPage(o, await db.one('restaurants', { id: o.restaurant.id }), await settings()));
  });
}
