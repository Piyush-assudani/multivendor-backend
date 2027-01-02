import { openDb } from './infra/db.js';
import { openRedis, makeSessions } from './infra/redis.js';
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
import { makeIntelligence } from './modules/intelligence.js';
import { defaultSettings } from './modules/settings.js';

export function makeServices(config) {
  const db = openDb(config.mongoUrl, config.mongoDb, { max: config.dbPool }), redis = openRedis(config.redisUrl, config.prefix), cloudinary = makeCloudinary(config.cloudinary), sessions = makeSessions(redis), live = makeLive(redis);
  const settings = () => redis.cached('settings', 30, async () => ({ ...defaultSettings, ...(await db.one('settings', { id: 'platform' }))?.value, production: config.production }));
  const audit = (a) => db.add('audit_log', { actor: a.actor, action: a.action, entity: a.entity, entity_id: String(a.entityId ?? ''), summary: (a.summary ?? '').slice(0, 300), change: a.change ?? null, ip: a.ip ?? '' });
  const errors = makeErrors(db);
  const roles = makeRoles({ db });
  const content = makeContent({ db, redis, settings, live }), growth = makeGrowth({ db, redis, content }), chat = makeChat({ db, redis, live, content });
  const auth = makeAuth({ config, db, redis, sessions, live, audit }), restaurants = makeRestaurants({ config, db, redis, settings, live, content }), orders = makeOrders({ db, settings, live, growth }), money = makeMoney({ db, live });
  const news = makeNews({ db, redis, live, content, notify: orders.notify });
  const admin = makeAdmin({ db, redis, live, auth, settings, restaurants, orders, roles, chat });
  const intelligence = makeIntelligence({ db, redis, live });
  return { config, db, redis, cloudinary, sessions, live, settings, audit, auth, restaurants, orders, money, admin, errors, roles, content, growth, chat, news, intelligence, async close() { await redis.client.quit().catch(() => {}); await db.close(); } };
}
