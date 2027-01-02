import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { sessionOf } from './http/cookie.js';
import helmet from '@fastify/helmet';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { serverRoot } from './config.js';
import { ApiError, missing } from './lib/errors.js';
import { makeContext } from './http/context.js';
import { attachRealtime } from './infra/realtime.js';
import { makeGuard } from './infra/guard.js';
import { legalPage } from './modules/legal.js';
import publicRoutes from './routes/public.js';
import customerRoutes from './routes/customer.js';
import partnerRoutes from './routes/partner.js';
import riderRoutes from './routes/rider.js';
import officeRoutes from './routes/office.js';

const older = (a, b) => { const [x, y] = [a, b].map((v) => v.split('.').map(Number)); for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0); return false; };
const down = (e) => ['MaxRetriesPerRequestError'].includes(e.name) || ['ECONNREFUSED', 'ECONNRESET', '57P01', '57P03', '53300'].includes(e.code) || /Command timed out|Connection is closed|timeout exceeded when trying to connect|statement timeout/.test(e.message);

/** Puts the server together: safety headers, limits, errors, routes, pictures and the web versions of the apps. */
export async function createApp(s) {
  const { config, db, redis, sessions, settings, orders, restaurants, news, errors, intelligence } = s;
  const MAPS = config.mapTiles, guard = makeGuard(db), uploads = path.join(config.dataDir, 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  const app = Fastify({
    bodyLimit: 200_000, requestTimeout: 25_000, keepAliveTimeout: 65_000, trustProxy: config.trustProxy, routerOptions: { maxParamLength: 200 }, forceCloseConnections: true,
    // apps call /api/v1, so a later version can live beside it and old phones keep working
    rewriteUrl: (req) => (req.url.startsWith('/api/v1/') ? `/api/${req.url.slice(8)}` : req.url),
    logger: config.production ? { level: 'warn', redact: ['req.headers.authorization', 'req.headers.cookie'] } : false,
    genReqId: (req) => { const h = req.headers['x-request-id']; return typeof h === 'string' && /^[\w-]{6,64}$/.test(h) ? h : crypto.randomUUID(); },
  });

  app.server.headersTimeout = 15_000;
  await app.register(helmet, {
    frameguard: { action: 'deny' },
    contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'", "'wasm-unsafe-eval'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:', 'https://res.cloudinary.com', MAPS], connectSrc: ["'self'", 'https://fonts.gstatic.com', 'blob:', 'https://res.cloudinary.com', MAPS], fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'], workerSrc: ["'self'", 'blob:'], mediaSrc: ["'self'", 'blob:'], frameAncestors: ["'none'"], baseUri: ["'self'"], objectSrc: ["'none'"], formAction: ["'self'"] } },
    crossOriginEmbedderPolicy: false, crossOriginOpenerPolicy: { policy: 'same-origin' }, strictTransportSecurity: config.production, referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
  // No CORS: the web apps come from this same address and phone apps do not need it, so other websites cannot read anything here.
  await app.register(compress, { threshold: 1500, encodings: ['br', 'gzip'] });
  await app.register(multipart, { limits: { files: 1, fields: 5, fileSize: 8 * 1024 * 1024 } });

  app.setErrorHandler((e, req, reply) => {
    if (e instanceof ApiError) { if (e.extra?.retryAfter) reply.header('retry-after', e.extra.retryAfter); return reply.code(e.status).send({ error: e.message, ...e.extra }); }
    if (e.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'That picture is too big. Use one under 8 MB.' });
    if (e.statusCode >= 400 && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'The request was not valid' });
    if (down(e)) { console.error('A service is down:', e.message); return reply.code(503).header('retry-after', 5).send({ error: 'We are having a short problem. Try again in a minute.', retryAfter: 5 }); }
    console.error(`[${req.id}]`, req.method, req.routeOptions?.url, e);
    errors.add('server', `[${req.id}] ${req.method} ${req.routeOptions?.url}: ${e.message}`, e.stack, config.version);
    return reply.code(500).send({ error: 'Something broke on the server. We have been told. Try again.', requestId: req.id });
  });
  // how long the server itself worked, so a slow network can be told from a slow server
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('permissions-policy', 'camera=(self), geolocation=(self), microphone=(), payment=(), usb=()');
    reply.header('server-timing', `app;dur=${reply.elapsedTime.toFixed(1)}`);
  });
  let warned = false;
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    const sameOrigin = (() => { if (!origin) return true; try { return new URL(origin).host === req.headers.host; } catch { return false; } })();
    if (origin && config.allowedOrigins.includes(origin)) {
      reply.header('access-control-allow-origin', origin);
      reply.header('vary', 'Origin');
      reply.header('access-control-allow-credentials', 'true');
      reply.header('access-control-allow-headers', 'Authorization, Content-Type, X-Web, X-As, X-App, X-Request-Id, X-Device-Id, X-Network-Type, X-App-Version, X-App-Language, X-Present-Lat, X-Present-Lng, X-Present-Accuracy, X-Vpn-Active, X-Device-Rooted, X-Mock-Location, X-Battery-Level');
      reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') return reply.code(204).send();
    } else if (origin && !sameOrigin && (req.method === 'OPTIONS' || (req.url.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method)))) {
      return reply.code(403).send({ error: 'Origin not allowed' });
    }
    if (!req.url.startsWith('/api/')) return;
    reply.header('cache-control', 'no-store');
    if (req.url === '/api/health') return;
    if (config.adminIps.length && req.url.startsWith('/api/admin') && !config.adminIps.includes(req.ip)) missing('Not found'); // the office only from known places
    if (!req.session && config.production && !config.trustProxy && req.headers['x-forwarded-for'] && !warned) { warned = true; errors.add('server', 'TRUST_PROXY is not set, but a proxy is in front. All visitors look like one address, so the limits hit everybody together. See .env.example.'); }
    guard.check();
    req.session = await sessionOf(sessions, req);
    const x = req.session; // many phones share one address, so people who are logged in are counted one by one
    await redis.limit(x ? `api:${x.kind}:${x.id}` : `api:${req.ip}`, x ? config.apiLimit : config.guestLimit, 60_000, 'Too many requests. Wait a minute.');
    const [, name, version] = /^(customer|partner)\/(\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(req.headers['x-app'] ?? '') ?? [];
    if (name && older(version, (await settings()).minVersion[name])) throw new ApiError(426, 'This version of the app is too old. Please update it.', { update: true });
  });

  const c = { ...makeContext(app, s, uploads), guard };
  for (const routes of [publicRoutes, customerRoutes, partnerRoutes, riderRoutes, officeRoutes]) routes(c);
  app.all('/api/*', () => missing('Not found'));
  for (const name of ['privacy', 'terms', 'refunds', 'delete-account']) app.get(`/${name}`, async (req, reply) => reply.type('text/html; charset=utf-8').header('cache-control', 'public, max-age=300').send(legalPage(name, await settings(), (await s.content.all()).pages)));
  app.get('/robots.txt', (req, reply) => reply.type('text/plain').send('User-agent: *\nDisallow: /api/\nDisallow: /admin/\nDisallow: /partner/\n'));

  await app.register(fastifyStatic, { root: path.join(serverRoot, 'photos'), prefix: '/photos/', maxAge: '30d', index: false });
  await app.register(fastifyStatic, { root: uploads, prefix: '/uploads/', maxAge: '365d', immutable: true, index: false, decorateReply: false });
  for (const [dir, prefix] of [['admin', '/admin/'], ['partner', '/partner/'], ['customer', '/']]) {
    // the program itself (.js, .mjs, .wasm) is asked for again each time, which costs nothing when it is the same: its parts have to be of one release
    // server/web holds what is sent along with the server; next to it lie the builds of this computer
    const root = [path.resolve(serverRoot, '..', dir, 'build/web'), path.resolve(serverRoot, 'web', dir)].find((p) => fs.existsSync(path.join(p, 'index.html')));
    if (!root) continue;
    const headers = (res, file) => res.header('cache-control', /\.(woff2?|otf|ttf|webp|png)$/.test(file) ? 'public, max-age=86400' : 'no-cache'), engine = path.join(serverRoot, 'web/canvaskit');
    // npm run web keeps the drawing engine once for all three apps
    if (!fs.existsSync(path.join(root, 'canvaskit')) && fs.existsSync(engine)) await app.register(async (sub) => { await sub.register(fastifyStatic, { root: engine, prefix: `${prefix}canvaskit/`, decorateReply: false, cacheControl: false, setHeaders: headers }); });
    await app.register(async (sub) => { await sub.register(fastifyStatic, { root, prefix, decorateReply: false, cacheControl: false, setHeaders: headers }); });
    if (prefix !== '/') app.get(prefix.slice(0, -1), (req, reply) => reply.redirect(prefix));
  }
  for (const old of ['restaurant', 'rider']) { app.get(`/${old}`, (req, reply) => reply.redirect('/partner/')); app.get(`/${old}/*`, (req, reply) => reply.redirect('/partner/')); } // the two apps that became one
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'Not found' }));

  const rt = attachRealtime(app.server, redis, sessions);
  let sweeping = false;
  const sweeper = config.sweep === false ? null : setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    Promise.all([orders.sweep(), restaurants.bringBack(), news.sweep(), intelligence.checkDelays()])
      .catch((e) => { console.error('Sweep:', e.message); if (!down(e)) errors.add('sweep', e.message, e.stack, config.version); })
      .finally(() => { sweeping = false; });
  }, 15_000);
  app.addHook('preClose', async () => { clearInterval(sweeper); await rt.close(); });
  return { app };
}
