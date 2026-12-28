import { hashPassword } from './lib/password.js';
import { defaultSettings } from './modules/settings.js';

/** An empty database gets the first office login and the settings. Everything else is real and is added by people. */
export async function seedIfEmpty({ db, config }) {
  if (await db.get("SELECT 1 FROM settings WHERE key = 'platform'")) return false;
  if (!config.adminEmail || (config.adminPassword ?? '').length < 10) throw new Error('Set ADMIN_EMAIL and an ADMIN_PASSWORD of at least 10 characters in server/.env');
  const hash = await hashPassword(config.adminPassword);
  return db.tx(async (t) => {
    await t.run('SELECT pg_advisory_xact_lock(727004)');
    if (await t.get("SELECT 1 FROM settings WHERE key = 'platform'")) return false;
    await t.run("INSERT INTO settings (key, value) VALUES ('platform', $1)", defaultSettings);
    await t.run("INSERT INTO staff (name, email, password_hash, role) VALUES ('Owner', $1, $2, 'owner')", config.adminEmail, hash);
    return true;
  });
}
