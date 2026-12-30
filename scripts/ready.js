// npm run ready: is this server set up for real customers? Shows what is missing, never a secret.
import fs from 'node:fs';
import path from 'node:path';
import { checkPassword } from '../src/lib/password.js';
import { DEMO_PHONES } from '../src/modules/demo.js';
import { makeOtpPanel } from '../src/otp-panel.js';
import { loadConfig, serverRoot } from '../src/config.js';
import { makeServices } from '../src/services.js';

let must = 0, should = 0; const yes = (t) => console.log(`  ok    ${t}`), no = (t, how) => { must++; console.log(`  NO    ${t}\n        -> ${how}`); }, soon = (t, how) => { should++; console.log(`  look  ${t}\n        -> ${how}`); };
let config; try { config = loadConfig(); } catch (e) { console.log(`  NO    The server would not start: ${e.message}`); process.exit(1); }
console.log('\nServer');
config.production ? yes('NODE_ENV=production') : no('This is not production mode', 'Put NODE_ENV=production in .env');
if (config.otpMode !== 'whatsapp') no(`Login codes: OTP_MODE=${config.otpMode}${config.otpMode === 'dev' ? ', everybody sees every code' : ''}`, 'Put OTP_MODE=whatsapp, OTP_API_URL and OTP_API_KEY in .env');
else if (config.otpPanel) { const k = await makeOtpPanel(config.otpPanel).knows(); k ? yes('The WhatsApp panel knows our key') : k === false ? no('The WhatsApp panel does not accept OTP_API_KEY', 'Make a new key in the panel under /api-access') : no('The WhatsApp panel does not answer', 'Check OTP_API_URL and that the panel runs'); }
else yes('Login codes go straight through Meta');
config.trustProxy ? yes(`TRUST_PROXY=${config.trustProxy}`) : soon('TRUST_PROXY is not set', 'Behind Cloudflare or nginx put TRUST_PROXY=1 (2 when both are in front). Without it one bad visitor can block everybody');
config.review.phone ? soon('REVIEW_PHONE is set: one number logs in with a fixed code', 'Take it out when the stores have checked the app') : yes('No number with a fixed code');
const env = path.join(serverRoot, '.env'); if (fs.existsSync(env)) (fs.statSync(env).mode & 0o077) === 0 ? yes('.env can only be read by its owner') : no('.env can be read by other people on this computer', 'chmod 600 .env');
const s = makeServices(config);
try {
  await s.db.get('SELECT 1'); await s.redis.client.ping(); yes('Database and Redis answer');
  /@(127\.0\.0\.1|localhost)|\/\/(127\.0\.0\.1|localhost)/.test(config.databaseUrl) || /sslmode=(require|verify)/.test(config.databaseUrl) ? yes('The way to the database is private') : soon('The database is on another machine without sslmode', 'Add ?sslmode=require to DATABASE_URL');
  const host = new URL(config.databaseUrl).hostname; console.log(`  info  Orders, customers and money are stored in PostgreSQL ${['127.0.0.1', 'localhost'].includes(host) ? 'on this machine' : 'on another machine'}`);
  if (config.mongoUrl) (await s.mongo.ping()) ? yes('MongoDB answers. It gets a copy of the logs, not orders or customers') : soon('MongoDB does not answer', 'Atlas, Network Access: allow the address of this server');
  s.cloudinary.enabled ? yes('New pictures go to Cloudinary') : soon('New pictures are stored on this machine', 'Put the CLOUDINARY lines in .env, or back up the data folder');
  console.log('\nOffice'); const owners = await s.db.all("SELECT email, password_hash, must_change, totp_secret FROM staff WHERE active AND role = 'owner'");
  const weak = []; for (const o of owners) for (const p of ['password', 'admin12345', 'jhatpat123', '1234567890', o.email]) if (await checkPassword(p, o.password_hash)) weak.push(o.email); weak.length ? no('An owner has a password that is easy to guess', 'Change it in the panel under Settings') : yes('No simple owner password');
  owners.every((o) => o.totp_secret) ? yes('Owners log in with a second step') : soon('Owners log in without a second step', 'Admin, Settings, "Second step at login"');
  const p = await s.settings(), c = p.company ?? {}; const gaps = [['name', 'company name'], ['address', 'address'], ['email', 'email'], ['officer', 'grievance officer']].filter(([k]) => !c[k]).map(([, w]) => w); gaps.length ? no(`Missing in Settings: ${gaps.join(', ')}`, 'The law asks for them on the privacy page: Admin, Settings') : yes('Company details are there');
  p.supportPhone ? yes('Customers can call somebody') : soon('No support phone', 'Admin, Settings'); p.areas.length ? yes(`Areas: ${p.areas.map((a) => a.name).join(', ')}`) : no('No area', 'Admin, Settings');
  console.log('\nFood'); const live = await s.db.all("SELECT phone, name FROM restaurants WHERE status = 'live'"), demo = live.filter((r) => DEMO_PHONES.has(r.phone)); const real = live.length - demo.length;
  real ? yes(`${real} real restaurants`) : no('No real restaurant yet', 'Restaurants join in the Partner app, or put a real number on a sample one: Admin, Restaurants, "Change number"'); if (demo.length) soon(`${demo.length} sample restaurants are shown. Nobody can order there`, 'When real ones are in: DEMO_DATA=remove and start again');
  const riders = (await s.db.all("SELECT phone FROM riders WHERE status = 'live'")).filter((r) => !DEMO_PHONES.has(r.phone)).length; riders ? yes(`${riders} real riders`) : no('No real rider yet', 'They join in the Partner app');
  const last = await s.db.get("SELECT value->>'at' at FROM settings WHERE key = 'backup'").catch(() => null); last?.at && Date.now() - new Date(Number(last.at) || last.at) < 2 * 86_400_000 ? yes('There is a backup of the last two days') : soon('No backup in the last two days', 'Run npm run backup every night (cron), and copy it to another machine');
} catch (e) { no(`Database or Redis: ${e.message}`, 'Check DATABASE_URL and REDIS_URL'); } finally { await s.close(); }
console.log(must ? `\nNot ready: ${must} things have to be done${should ? `, ${should} more to look at` : ''}.\n` : `\nReady.${should ? ` ${should} things to look at.` : ''}\n`); process.exitCode = must ? 1 : 0;
