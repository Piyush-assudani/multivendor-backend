import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { parseCloudinaryConfig } from './infra/cloudinary.js';

export const serverRoot = path.resolve(import.meta.dirname, '..');

/** Raise it with every release. Saved answers of another version are never read. */
export const version = '4.6.0';

export function loadConfig(over = {}) {
  const envPath = path.join(serverRoot, '.env');
  if (!process.env.MONGODB_URI && !fs.existsSync(envPath)) {
    const example = fs.readFileSync(path.join(serverRoot, '.env.example'), 'utf8');
    fs.writeFileSync(envPath, example.replace('ADMIN_PASSWORD=', `ADMIN_PASSWORD=${crypto.randomBytes(9).toString('base64url')}`), { mode: 0o600 });
    console.log(`Created ${envPath} with a new admin password.`);
  }
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
  const e = process.env, production = e.NODE_ENV === 'production';
  // a key for the WhatsApp panel is all it takes: with it, codes are really sent and never shown on the screen
  const otpMode = e.OTP_API_KEY && e.OTP_API_URL && e.OTP_MODE !== 'off' ? 'whatsapp' : e.OTP_MODE ?? 'off';
  if (production && otpMode === 'dev') throw new Error('OTP_MODE=dev shows login codes to anyone. It cannot be used with NODE_ENV=production.');
  const whatsapp = { api: (e.WHATSAPP_API || 'https://graph.facebook.com').replace(/\/+$/, ''), version: e.WHATSAPP_VERSION || 'v27.0', token: e.WHATSAPP_TOKEN || '', phoneId: e.WHATSAPP_PHONE_ID || '', template: e.WHATSAPP_TEMPLATE || 'login_code', lang: e.WHATSAPP_LANG || 'en_US' };
  if (!/^https:\/\/[\w.-]+(:\d+)?$/.test(whatsapp.api) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(whatsapp.api)) throw new Error('WHATSAPP_API must be an https:// origin.');
  if (!/^v\d+\.\d+$/.test(whatsapp.version)) throw new Error('WHATSAPP_VERSION looks like v27.0');
  if (whatsapp.phoneId && !/^\d{5,30}$/.test(whatsapp.phoneId)) throw new Error('WHATSAPP_PHONE_ID must be digits only.');
  if (!['dev', 'whatsapp', 'off'].includes(otpMode)) throw new Error('OTP_MODE is dev, whatsapp or off.');
  // our own WhatsApp panel, or Meta directly
  const otpPanel = e.OTP_API_KEY || e.OTP_API_URL ? { url: (e.OTP_API_URL || '').replace(/\/+$/, ''), key: e.OTP_API_KEY || '', minutes: 5 } : null;
  if (otpPanel && otpMode === 'whatsapp') {
    if (!otpPanel.key || !otpPanel.url) throw new Error('OTP_MODE=whatsapp needs both OTP_API_URL and OTP_API_KEY in server/.env.');
    if (!/^https:\/\/[\w.-]+(:\d+)?$/.test(otpPanel.url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(otpPanel.url)) throw new Error('OTP_API_URL has to be only the address with https, like https://panel.example.com');
  }
  if (otpMode === 'whatsapp' && !otpPanel && !(whatsapp.token && whatsapp.phoneId)) throw new Error('OTP_MODE=whatsapp needs OTP_API_URL and OTP_API_KEY (our panel), or WHATSAPP_TOKEN and WHATSAPP_PHONE_ID (Meta), in server/.env.');
  const review = { phone: e.REVIEW_PHONE || '', code: e.REVIEW_CODE || '' };
  if (review.phone && !(/^[6-9]\d{9}$/.test(review.phone) && /^\d{6}$/.test(review.code) && !/^(\d)\1+$|^123456$/.test(review.code))) throw new Error('REVIEW_PHONE needs a 10-digit number and REVIEW_CODE 6 digits that are not easy to guess.');
  const host = e.HOST || '127.0.0.1';
  if (otpMode === 'dev' && host !== '127.0.0.1' && host !== 'localhost') console.warn('OTP_MODE=dev shows login codes to everyone who can reach this server. Only for testing on your own Wi-Fi.');
  if (!/^mongodb(\+srv)?:\/\//.test(over.mongoUrl ?? e.MONGODB_URI ?? '')) throw new Error('MONGODB_URI is missing in server/.env. All orders, customers and money are stored there.');
  return {
    devPhones: (e.DEV_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean), adminIps: (e.ADMIN_IPS || '').split(',').map((s) => s.trim()).filter(Boolean), review, mapTiles: e.MAP_TILES || 'https://tile.openstreetmap.org', whatsapp, otpPanel: otpMode === 'whatsapp' ? otpPanel : null, production, port: Number(e.PORT || 4050), host: e.HOST || '127.0.0.1', otpBudget: Number(e.OTP_PER_HOUR || 500), otpPerDay: Number(e.OTP_PER_DAY || 2000), version, cacheSeconds: Number(e.CACHE_SECONDS ?? 15),
    workers: Math.max(1, Number(e.WORKERS || (production ? Math.min(4, os.availableParallelism()) : 1))), dbPool: Number(e.DB_POOL || 20), guestLimit: Number(e.GUEST_LIMIT || 1200), trustProxy: e.TRUST_PROXY === 'true' ? 1 : Number(e.TRUST_PROXY || 0) || false,
    allowedOrigins: (e.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter((s) => /^https?:\/\/[\w.-]+(:\d+)?$/.test(s)),
    redisUrl: e.REDIS_URL || 'redis://127.0.0.1:6379/7',
    mongoUrl: (e.MONGODB_URI || '').trim(), mongoDb: (e.MONGODB_DB || 'multivendor').trim(),
    cloudinary: parseCloudinaryConfig(e),
    prefix: e.APP_PREFIX || 'jhatpat_food',
    adminEmail: e.ADMIN_EMAIL, adminPassword: e.ADMIN_PASSWORD, otpMode, apiLimit: Number(e.API_LIMIT || 300), dataDir: e.DATA_DIR || path.join(serverRoot, 'data'),
    ...over,
  };
}
