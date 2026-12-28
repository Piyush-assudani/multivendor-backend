import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const serverRoot = path.resolve(import.meta.dirname, '..');

export function loadConfig(over = {}) {
  const envPath = path.join(serverRoot, '.env');
  if (!process.env.DATABASE_URL && !fs.existsSync(envPath)) {
    const example = fs.readFileSync(path.join(serverRoot, '.env.example'), 'utf8');
    fs.writeFileSync(envPath, example.replace('ADMIN_PASSWORD=', `ADMIN_PASSWORD=${crypto.randomBytes(9).toString('base64url')}`), { mode: 0o600 });
    console.log(`Created ${envPath} with a new admin password.`);
  }
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
  const e = process.env, production = e.NODE_ENV === 'production';
  const otpMode = e.OTP_MODE ?? 'off';
  if (production && otpMode === 'dev') throw new Error('OTP_MODE=dev shows login codes to anyone. It cannot be used with NODE_ENV=production.');
  return {
    production, port: Number(e.PORT || 4050), host: e.HOST || '127.0.0.1', trustProxy: e.TRUST_PROXY === '1',
    databaseUrl: e.DATABASE_URL || 'postgres://127.0.0.1:5432/jhatpat_food', redisUrl: e.REDIS_URL || 'redis://127.0.0.1:6379/7',
    prefix: e.APP_PREFIX || 'jhatpat_food',
    adminEmail: e.ADMIN_EMAIL, adminPassword: e.ADMIN_PASSWORD, otpMode, apiLimit: Number(e.API_LIMIT || 900), dataDir: e.DATA_DIR || path.join(serverRoot, 'data'),
    origins: (e.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean), ...over,
  };
}
