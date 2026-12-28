import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import pg from 'pg';
import { serverRoot } from '../config.js';

pg.types.setTypeParser(20, Number); // bigint
pg.types.setTypeParser(1016, (v) => (v === '{}' ? [] : v.slice(1, -1).split(',').map(Number))); // list of bigint
pg.types.setTypeParser(1700, Number); // numeric
pg.types.setTypeParser(1184, (v) => new Date(v).getTime()); // timestamptz as epoch ms

const wrap = (c) => ({
  all: async (sql, ...p) => (await c.query(sql, p)).rows,
  get: async (sql, ...p) => (await c.query(sql, p)).rows[0],
  run: async (sql, ...p) => (await c.query(sql, p)).rowCount,
});

export function openPg(url, { max = 20 } = {}) {
  const u = new URL(url);
  if (!u.username) u.username = os.userInfo().username;
  const pool = new pg.Pool({ connectionString: String(u), max, statement_timeout: 15000, idle_in_transaction_session_timeout: 20000, connectionTimeoutMillis: 5000 });
  pool.on('error', (e) => console.error('PostgreSQL connection lost:', e.message));
  return {
    ...wrap(pool), pool, url: String(u),
    /** Runs fn in one transaction. Deadlocks are retried, so fn must not have side effects outside the database. */
    async tx(fn) {
      for (let attempt = 1; ; attempt++) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(wrap(c));
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          if ((e.code === '40P01' || e.code === '40001') && attempt < 4) continue;
          throw e;
        } finally { c.release(); }
      }
    },
    close: () => pool.end(),
  };
}

export async function createDatabase(url) {
  const u = new URL(url), name = u.pathname.slice(1);
  if (!u.username) u.username = os.userInfo().username;
  u.pathname = '/postgres';
  const c = new pg.Client({ connectionString: String(u) });
  await c.connect();
  try {
    if (!(await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount) await c.query(`CREATE DATABASE ${pg.escapeIdentifier(name)}`);
  } finally { await c.end(); }
}

export async function migrate(db) {
  await db.tx(async (t) => {
    await t.run('SELECT pg_advisory_xact_lock(727001)');
    await t.run('CREATE TABLE IF NOT EXISTS migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())');
    const dir = path.join(serverRoot, 'migrations');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
      if (await t.get('SELECT 1 FROM migrations WHERE name = $1', f)) continue;
      await t.run(fs.readFileSync(path.join(dir, f), 'utf8'));
      await t.run('INSERT INTO migrations (name) VALUES ($1)', f);
    }
  });
}
