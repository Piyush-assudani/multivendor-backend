import { hashPassword } from './lib/password.js';
import { defaultSettings } from './modules/settings.js';

/** An empty database gets the first office login and the settings. Everything else is real and is added by people. */
export async function seedIfEmpty({ db, config }) {
  if (await db.exists('settings', { id: 'platform' })) return false;
  if (!config.adminEmail || (config.adminPassword ?? '').length < 10) throw new Error('Set ADMIN_EMAIL and an ADMIN_PASSWORD of at least 10 characters in server/.env');
  const hash = await hashPassword(config.adminPassword);
  if (!await db.addNew('settings', { id: 'platform', value: defaultSettings })) return false; // another server was first
  if (!await db.exists('staff', {})) await db.add('staff', { name: 'Owner', email: config.adminEmail.toLowerCase(), password_hash: hash, role: 'owner' });
  return true;
}
