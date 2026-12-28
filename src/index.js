import { loadConfig } from './config.js';
import { createDatabase, migrate } from './infra/pg.js';
import { makeServices } from './services.js';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';

const config = loadConfig();
await createDatabase(config.databaseUrl);
const s = makeServices(config);
await migrate(s.db);
await seedIfEmpty(s);
const { app } = await createApp(s);
await app.listen({ port: config.port, host: config.host });
const at = `http://localhost:${config.port}`;
console.log(`Customer    ${at}/\nRestaurant  ${at}/restaurant/\nRider       ${at}/rider/\nAdmin       ${at}/admin/   (login is in server/.env)`);
if (config.otpMode === 'dev') console.log('OTP_MODE=dev: login codes are shown on screen. Never use this in production.');
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => { setTimeout(() => process.exit(1), 8000).unref(); await app.close(); await s.close(); process.exit(0); });
