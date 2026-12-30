import { openPg } from './infra/pg.js';
import { openRedis, makeSessions } from './infra/redis.js';
import { openMongo } from './infra/mongo.js';
import { makeCloudinary } from './infra/cloudinary.js';
import { makeLive } from './infra/realtime.js';
import { makeAuth } from './modules/auth.js';
import { makeRestaurants } from './modules/restaurants.js';
import { makeOrders } from './modules/orders.js';
import { makeMoney } from './modules/money.js';
import { makeContent } from './modules/content.js';
import { makeGrowth } from './modules/growth.js';
import { makeChat } from './modules/chat.js';
import { makeNews } from './modules/news.js';
import { makeErrors } from './modules/errors.js';
import { makeRoles } from './modules/roles.js';
import { makeAdmin } from './modules/admin.js';
import { defaultSettings } from './modules/settings.js';

export function makeServices(config) {
  const db = openPg(config.databaseUrl, { max: config.dbPool }), redis = openRedis(config.redisUrl, config.prefix), mongo = openMongo(config.mongoUrl, config.mongoDb), cloudinary = makeCloudinary(config.cloudinary), sessions = makeSessions(redis), live = makeLive(redis);
  const settings = () => redis.cached('settings', 30, async () => ({ ...defaultSettings, ...(await db.get("SELECT value FROM settings WHERE key = 'platform'"))?.value, production: config.production }));
  const audit = (a) => { mongo.record('audit_logs', { actor: a.actor, action: a.action, entity: a.entity, entityId: String(a.entityId ?? ''), summary: (a.summary ?? '').slice(0, 300), change: a.change ?? null, ip: a.ip ?? '' }); return db.run('INSERT INTO audit_log (actor, action, entity, entity_id, summary, change, ip) VALUES ($1,$2,$3,$4,$5,$6,$7)', a.actor, a.action, a.entity, String(a.entityId ?? ''), (a.summary ?? '').slice(0, 300), a.change ? JSON.stringify(a.change) : null, a.ip ?? ''); };
  const rawErrors = makeErrors(db);
  const errors = { ...rawErrors, add: (source, message, stack, version) => { mongo.record('error_logs', { source, message: String(message ?? '').slice(0, 500), stack: stack ? String(stack).slice(0, 4000) : '', version }); return rawErrors.add(source, message, stack, version); } };
  const roles = makeRoles({ db });
  const content = makeContent({ db, redis, settings, live }), growth = makeGrowth({ db, redis, content }), chat = makeChat({ db, redis, live, content });
  const auth = makeAuth({ config, db, redis, sessions, live, audit }), restaurants = makeRestaurants({ config, db, redis, settings, live, content }), orders = makeOrders({ db, settings, live, growth }), money = makeMoney({ db, live });
  const news = makeNews({ db, redis, live, content, notify: orders.notify });
  const admin = makeAdmin({ db, redis, live, auth, settings, restaurants, orders, roles, chat });
  return { config, db, redis, mongo, cloudinary, sessions, live, settings, audit, auth, restaurants, orders, money, admin, errors, roles, content, growth, chat, news, async close() { redis.client.disconnect(); await mongo.close(); await db.close(); } };
}
