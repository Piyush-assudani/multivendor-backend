import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/infra/db.js';
import { start } from './helpers.js';

let f, dir, back; const NEW = 'jhatpat_food_test_restored', run = (name, args, env = {}) => execFileSync(process.execPath, [`scripts/${name}.js`, ...args], { env: { ...process.env, MONGODB_URI: process.env.TEST_MONGODB_URI, ...env }, stdio: 'pipe' }).toString();
before(async () => { f = await start('jhatpat_food_test_backup'); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')); back = openDb(process.env.TEST_MONGODB_URI, NEW); await back.base.dropDatabase(); });
after(async () => { await f.stop(); fs.rmSync(dir, { recursive: true, force: true }); await back.base.dropDatabase(); await back.close(); });

test('the database is lost and comes back whole', async () => {
  const c = await f.customer('9811111111'), menu = (await f.call('GET', '/restaurants/1?lat=23.03&lng=72.517')).sections[0].dishes, o = await f.call('POST', '/orders', c.token, await f.cart(c, 1, [{ dishId: menu[1].id, qty: 2, choices: [] }]));
  fs.writeFileSync(path.join(f.config.dataDir, 'uploads', 'a.webp'), 'picture');
  const at = run('backup', [path.join(dir, 'b')], { MONGODB_DB: 'jhatpat_food_test_backup', DATA_DIR: f.config.dataDir, BACKUP_REMOTE: '' }).trim();
  assert.equal(fs.statSync(at).mode & 0o077, 0, 'nobody else can read it'); assert.ok((await f.call('GET', '/admin/system', await f.admin())).backup.at);
  const out = run('restore', [at, NEW, path.join(dir, 'data')]); assert.match(out, /orders 1\n/);
  const r = await back.one('orders', {}); assert.equal(r.total, o.total); assert.deepEqual(r.bill, o.bill); assert.ok((await back.add('users', { phone: '9711111111' })).id > 1, 'numbers go on where they were');
  assert.equal(fs.readFileSync(path.join(dir, 'data/uploads/a.webp'), 'utf8'), 'picture'); assert.throws(() => run('restore', [at, NEW, path.join(dir, 'data3')]), 'never writes over anything');
  fs.appendFileSync(path.join(at, 'orders.jsonl.gz'), 'x'); assert.throws(() => run('restore', [at, `${NEW}2`, path.join(dir, 'data2')]), /damaged/);
});
