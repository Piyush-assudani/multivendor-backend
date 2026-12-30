// npm run restore -- <backup folder> <new database name> <new data folder>
// Brings a backup back into a NEW database and folder. It never writes over anything that exists.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { BSON } from 'mongodb';
import { loadConfig } from '../src/config.js';
import { openDb, prepare } from '../src/infra/db.js';

const [from, name, data] = process.argv.slice(2), stop = (m) => { console.error(m); process.exit(1); };
if (!from || !data || !/^[\w-]{3,60}$/.test(name ?? '')) stop('Usage: npm run restore -- <backup folder> <new database name> <new data folder>');
if (fs.existsSync(data)) stop(`${data} already exists. Choose a new folder.`);
for (const line of fs.readFileSync(path.join(from, 'SHA256SUMS'), 'utf8').trim().split('\n')) { const [sum, f] = line.split('  '); if (crypto.createHash('sha256').update(fs.readFileSync(path.join(from, path.basename(f)))).digest('hex') !== sum) stop('The backup is damaged'); }
const db = openDb(loadConfig().mongoUrl, name, { max: 4 });
try {
  if ((await db.base.listCollections({}, { nameOnly: true }).toArray()).length) throw new Error(`The database ${name} already exists. Choose a new name.`);
  const counts = JSON.parse(fs.readFileSync(path.join(from, 'counts.json'), 'utf8')); await prepare(db, crypto); for (const col of ['roles', 'settings']) await db.del(col, {});
  for (const [col, want] of Object.entries(counts)) {
    let batch = [], n = 0; const put = async () => { if (batch.length) { await db.base.collection(col).insertMany(batch); n += batch.length; batch = []; } };
    for await (const l of readline.createInterface({ input: fs.createReadStream(path.join(from, `${col}.jsonl.gz`)).pipe(zlib.createGunzip()) })) { batch.push(BSON.EJSON.parse(l)); if (batch.length >= 500) await put(); }
    await put(); if (n !== want) throw new Error(`${col}: ${n} instead of ${want}`);
  }
  fs.mkdirSync(data, { recursive: true }); const pics = path.join(from, 'pictures.tar.gz'); if (fs.existsSync(pics) && spawnSync('tar', ['-xzf', pics, '-C', data]).status !== 0) throw new Error('The pictures did not come back');
  console.log(['orders', 'users', 'restaurants', 'payouts'].map((c) => `${c} ${counts[c]}`).join('\n')); console.log(`Now set MONGODB_DB to ${name} and DATA_DIR to ${data} in server/.env and start the server.`);
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { await db.close(); }
