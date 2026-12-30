import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createDatabase, migrate } from '../src/infra/pg.js';
import { makeServices } from '../src/services.js';
import { createApp } from '../src/app.js';
import { seedIfEmpty } from '../src/seed.js';
import { addSample } from './sample.js';

/** The whole platform on a database and Redis prefix of its own, so test files can run side by side. */
export async function start(name, over = {}) {
  if (!/_test\w*$/.test(name)) throw new Error('Tests only run on a _test database');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'food-')), config = loadConfig({ databaseUrl: `postgres://127.0.0.1:5432/${name}`, redisUrl: 'redis://127.0.0.1:6379/7', prefix: name, dataDir, mongoUrl: '', cloudinary: null, otpMode: 'dev', production: false, adminEmail: 'owner@test.local', adminPassword: 'test-owner-password', apiLimit: 1e6, guestLimit: 1e6, cacheSeconds: 0, sweep: false, ...over });
  await createDatabase(config.databaseUrl);
  const s = makeServices(config);
  await s.db.run('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const keys = await s.redis.client.keys(`${name}:*`);
  if (keys.length) await s.redis.client.del(...keys);
  await migrate(s.db); await seedIfEmpty(s); await addSample(s.db);
  const { app } = await createApp(s), url = await app.listen({ port: 0, host: '127.0.0.1' });
  /** Returns { code, ...answer } */
  const call = async (method, p, token, body) => { const r = await fetch(`${url}/api${p}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) }); return { ...(await r.json()), code: r.status }; };
  const login = async (kind, phone) => { const { devCode } = await call('POST', '/auth/otp', null, { kind, phone }); return (await call('POST', '/auth/verify', null, { kind, phone, code: devCode })).token; };
  const admin = async (email = 'owner@test.local', password = 'test-owner-password') => (await call('POST', '/admin/login', null, { email, password })).token;
  const HOME = { lat: 23.03, lng: 72.517 };
  const customer = async (phone) => { const token = await login('customer', phone), a = await call('POST', '/addresses', token, { label: 'Home', name: 'Neha Joshi', phone, line1: '302, Shanti Residency', area: 'Satellite', ...HOME }); return { token, addressId: a.id }; };
  /** A cart body with its total filled in, ready to order. */
  const cart = async (who, restaurantId, items, more = {}) => { const b = { restaurantId, items, addressId: who.addressId, payment: 'cash', key: `key-${Math.random()}-x`, ...more }, q = await call('POST', '/quote', who.token, b); return { ...b, expectedTotal: q.bill?.total, q }; };
  return { ...s, url, call, login, admin, customer, cart, HOME, stop: async () => { await app.close(); await s.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}
