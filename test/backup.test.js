import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import pg from 'pg';
import { start } from './helpers.js';

let f, dir; const NEW = 'jhatpat_food_test_restored';
before(async () => { f = await start('jhatpat_food_test_backup'); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')); execFileSync('dropdb', ['--if-exists', NEW]); });
after(async () => { await f.stop(); fs.rmSync(dir, { recursive: true, force: true }); execFileSync('dropdb', ['--if-exists', NEW]); });

test('the database is lost and comes back whole', async () => {
  const c = await f.customer('9811111111'), menu = (await f.call('GET', '/restaurants/1?lat=23.03&lng=72.517')).sections[0].dishes, o = await f.call('POST', '/orders', c.token, await f.cart(c, 1, [{ dishId: menu[1].id, qty: 2, choices: [] }]));
  fs.writeFileSync(path.join(f.config.dataDir, 'uploads', 'a.webp'), 'picture');
  const env = { ...process.env, DATABASE_URL: f.db.url, DATA_DIR: f.config.dataDir, BACKUP_REMOTE: '' }, at = execFileSync('scripts/backup.sh', [path.join(dir, 'b')], { env }).toString().trim();
  assert.equal(fs.statSync(at).mode & 0o077, 0, 'nobody else can read it'); assert.ok((await f.call('GET', '/admin/system', await f.admin())).backup.at);
  const out = execFileSync('scripts/restore.sh', [at, NEW, path.join(dir, 'data')]).toString(); assert.match(out, /orders 1\n/);
  const db = new pg.Client({ database: NEW, host: '127.0.0.1' }); await db.connect(); const r = (await db.query('SELECT total, bill FROM orders')).rows[0]; assert.equal(r.total, o.total); assert.deepEqual(r.bill, o.bill); await assert.rejects(db.query('DELETE FROM orders'), /not allowed/); await db.end();
  assert.equal(fs.readFileSync(path.join(dir, 'data/uploads/a.webp'), 'utf8'), 'picture'); assert.throws(() => execFileSync('scripts/restore.sh', [at, NEW, path.join(dir, 'data')], { stdio: 'pipe' }), 'never writes over anything');
  fs.appendFileSync(path.join(at, 'database.dump'), 'x'); assert.throws(() => execFileSync('scripts/restore.sh', [at, `${NEW}2`, path.join(dir, 'data2')], { stdio: 'pipe' }), /damaged/);
});
