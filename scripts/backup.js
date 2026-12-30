// npm run backup -- [folder]
// One backup: the whole database and all pictures, from one moment, checked, dated, old ones thinned out.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import zlib from 'node:zlib';
import { BSON } from 'mongodb';
import { loadConfig, serverRoot } from '../src/config.js';
import { openDb } from '../src/infra/db.js';
import { START } from '../src/infra/schema.js';

process.umask(0o077);
const config = loadConfig(), db = openDb(config.mongoUrl, config.mongoDb, { max: 2 }), out = path.resolve(process.argv[2] ?? process.env.BACKUP_DIR ?? path.join(config.dataDir, 'backups'));
const name = path.join(out, new Date().toISOString().slice(0, 19).replaceAll(/[-:]/g, '').replace('T', '-')), tmp = `${name}.part`;
fs.mkdirSync(tmp, { recursive: true });
try {
  const counts = {};
  // a snapshot: everything as it was at one moment, although people go on ordering
  await db.client.withSession({ snapshot: true }, async (session) => {
    for (const col of [...Object.keys(START), 'counters']) {
      const file = fs.createWriteStream(path.join(tmp, `${col}.jsonl.gz`)), gz = zlib.createGzip(); gz.pipe(file); let n = 0;
      for await (const d of db.base.collection(col).find({}, { session })) { n++; if (!gz.write(`${BSON.EJSON.stringify(d, { relaxed: false })}\n`)) await once(gz, 'drain'); }
      gz.end(); await finished(file); counts[col] = n;
    }
  });
  if (!('orders' in counts) || !counts.settings) throw new Error('The backup is not complete');
  fs.writeFileSync(path.join(tmp, 'counts.json'), JSON.stringify(counts));
  const pictures = ['uploads', 'papers'].filter((d) => fs.existsSync(path.join(config.dataDir, d)));
  if (pictures.length && spawnSync('tar', ['-czf', path.join(tmp, 'pictures.tar.gz'), '-C', config.dataDir, ...pictures]).status !== 0) throw new Error('The pictures could not be saved');
  const files = fs.readdirSync(tmp).sort(); let bytes = 0;
  fs.writeFileSync(path.join(tmp, 'SHA256SUMS'), files.map((f) => { const b = fs.readFileSync(path.join(tmp, f)); bytes += b.length; return `${crypto.createHash('sha256').update(b).digest('hex')}  ${f}\n`; }).join(''));
  fs.renameSync(tmp, name); await db.put('settings', 'backup', { value: { at: Date.now(), bytes }, updated_at: Date.now() });
  // the last 14 stay, and one of every month
  const seen = new Set(); fs.readdirSync(out).filter((d) => /^20\d{6}-\d{6}$/.test(d)).sort().reverse().forEach((d, i) => { const m = d.slice(0, 6); if (i >= 14 && seen.has(m)) fs.rmSync(path.join(out, d), { recursive: true, force: true }); seen.add(m); });
  // a copy somewhere else, if there is a place for it (rclone: https://rclone.org)
  if (process.env.BACKUP_REMOTE && spawnSync('rclone', ['copy', name, `${process.env.BACKUP_REMOTE}/${path.basename(name)}`], { stdio: 'inherit', cwd: serverRoot }).status !== 0) throw new Error('The copy to the other place failed; the backup itself is fine');
  console.log(name);
} catch (e) { console.error(e.message); process.exitCode = 1; } finally { fs.rmSync(tmp, { recursive: true, force: true }); await db.close(); }
