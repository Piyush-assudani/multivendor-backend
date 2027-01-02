import cluster from 'node:cluster';
import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import { prepare } from './infra/db.js';
import { makeServices } from './services.js';
import { createApp } from './app.js';
import { makeDemo } from './modules/demo.js';
import { seedIfEmpty } from './seed.js';

const config = loadConfig();

/** The first process prepares the database and keeps the others alive. No login or order lives in memory, so any process, or any server, can answer any request. */
async function lead() {
  const s = makeServices(config);
  // a database that is away for a while is waited for; the server opens by itself when it is back
  for (let n = 0; ; n++) try { await s.db.ping(); if (n) console.log('MongoDB is back.'); break; } catch (e) { if (n % 6 === 0) console.error(`MongoDB does not answer, trying again: ${e.message.slice(0, 120)}\nWith Atlas this is mostly Network Access: the internet address of this machine has to be on the list.`); await new Promise((r) => { setTimeout(r, 5000); }); }
  await prepare(s.db, crypto); await seedIfEmpty(s); console.log(`MongoDB: ${config.mongoDb}. Orders, customers and money are stored there.`);
  if (s.cloudinary.enabled) console.log(`Cloudinary uploads enabled (${s.cloudinary.config.cloudName})`);
  // for hosts without a command line: DEMO_DATA=add or DEMO_DATA=remove; without it demo data that is there already is brought up to date
  if (['add', 'remove'].includes(process.env.DEMO_DATA)) await makeDemo(s)[process.env.DEMO_DATA]().then(console.log, (e) => console.error('Demo data:', e.message));
  else await makeDemo(s).refresh().catch((e) => console.error('Demo data:', e.message));
  // while codes were shown on the screen anybody could log in as anybody, so none of those logins counts once real codes are sent
  if (config.otpMode === 'whatsapp' && await s.sessions.onlyReal(s.db)) console.log('Real login codes are on. Everybody has to log in once more.');
  await s.close();
  let stopping = false, crashes = 0;
  const start = () => { if (!stopping) cluster.fork(); };
  cluster.on('exit', (w, code) => {
    if (stopping) { if (!Object.keys(cluster.workers).length) process.exit(0); return; }
    crashes++; setTimeout(() => { crashes = Math.max(0, crashes - 1); }, 60_000).unref();
    const wait = Math.min(30_000, 500 * 2 ** Math.min(crashes, 6));
    console.error(`Process ${w.process.pid} stopped (${code}). A new one starts in ${wait} ms.`); setTimeout(start, wait);
  });
  for (let i = 0; i < config.workers; i++) start();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { stopping = true; for (const w of Object.values(cluster.workers)) w.kill('SIGTERM'); setTimeout(() => process.exit(0), 10_000).unref(); });
  const at = `http://localhost:${config.port}`;
  console.log(`Customer    ${at}/\nPartner     ${at}/partner/   (restaurants and riders)\nAdmin       ${at}/admin/   (login is in server/.env)\n${config.workers} process(es)`);
  if (config.otpMode === 'dev') console.log('OTP_MODE=dev: login codes are shown on screen. Never use this in production.');
}

async function work() {
  const s = makeServices(config), { app } = await createApp(s);
  await app.listen({ port: config.port, host: config.host, backlog: 2048 });
  let closing = false;
  const close = async (code) => { if (closing) return; closing = true; setTimeout(() => process.exit(code), 8000).unref(); await app.close().catch(() => {}); await s.close().catch(() => {}); process.exit(code); };
  process.on('SIGTERM', () => close(0)); process.on('SIGINT', () => close(0));
  // a forgotten promise is written down and life goes on; after a real crash this process is replaced by a fresh one
  process.on('unhandledRejection', (e) => { console.error('Unhandled:', e); s.errors.add('server', e?.message ?? e, e?.stack, config.version); });
  process.on('uncaughtException', async (e) => { console.error('Crash:', e); await Promise.race([s.errors.add('server', e.message, e.stack, config.version), new Promise((r) => { setTimeout(r, 1500); })]); close(1); });
}
await (cluster.isPrimary ? lead() : work());
