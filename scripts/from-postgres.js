// npm run from-postgres
// Once: copies everything from the old PostgreSQL (DATABASE_URL) into MongoDB (MONGODB_URI, MONGODB_DB), and counts afterwards.
// The old database is only read. It stops when there is already something in MongoDB. Stop the server first, so that no order comes in between.
import crypto from 'node:crypto';
import os from 'node:os';
import pg from 'pg';
import { loadConfig } from '../src/config.js';
import { openDb, prepare } from '../src/infra/db.js';
import { NUMBERED, START } from '../src/infra/schema.js';

const T = pg.types; T.setTypeParser(20, Number); T.setTypeParser(1700, Number); T.setTypeParser(1184, (v) => new Date(v).getTime()); T.setTypeParser(1082, (v) => v); T.setTypeParser(1016, (v) => (v === '{}' ? [] : v.slice(1, -1).split(',').map(Number)));
const config = loadConfig(), url = new URL(process.env.DATABASE_URL || 'postgres://127.0.0.1:5432/jhatpat_food'); if (!url.username) url.username = os.userInfo().username;
const old = new pg.Client({ connectionString: String(url) }), db = openDb(config.mongoUrl, config.mongoDb), log = console.log;
try {
  await old.connect(); await old.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); const all = async (sql) => (await old.query(sql)).rows;
  await prepare(db, crypto);
  for (const c of ['users', 'orders', 'restaurants', 'riders', 'wallet']) if (await db.count(c, {})) throw new Error(`There is already something in ${c} of the MongoDB database ${config.mongoDb}. Nothing was copied.`);
  for (const c of ['settings', 'roles', 'staff']) await db.del(c, {});
  const group = (l, key) => Map.groupBy(l, (x) => x[key]), items = group(await all('SELECT * FROM order_items ORDER BY id'), 'order_id'), events = group(await all('SELECT * FROM order_events ORDER BY id'), 'order_id'), declined = group(await all('SELECT * FROM declined'), 'order_id'), rights = group(await all('SELECT * FROM role_permissions'), 'role');
  const shape = {
    orders: (o) => ({ ...o, items: (items.get(o.id) ?? []).map((i) => ({ id: i.id, dishId: i.dish_id, name: i.name, diet: i.diet, choices: i.choices, price: i.price, qty: i.qty, total: i.total })), events: (events.get(o.id) ?? []).map((e) => ({ status: e.status, actor: e.actor, at: e.at })), declined: (declined.get(o.id) ?? []).map((d) => d.rider_id) }),
    settings: ({ key, ...r }) => ({ id: key, ...r }), roles: ({ name, ...r }) => ({ id: name, ...r, rights: (rights.get(name) ?? []).map((x) => x.permission) }), reviews: ({ order_id, ...r }) => ({ id: order_id, ...r }), favorites: (f) => ({ id: `${f.user_id}:${f.restaurant_id}`, ...f }), staff: (s) => ({ ...s, email: s.email.toLowerCase() }),
    gone: ({ phone_mac, ...r }) => ({ id: phone_mac, ...r }), errors: ({ hash, ...r }) => ({ id: hash, ...r }), goals_paid: (g) => ({ id: `${g.rider_id}:${g.day}:${g.orders}`, ...g }), nudges: (n) => ({ id: `${n.user_id}:${n.kind}:${n.ref}`, ...n }), users: ({ invite_code, ...u }) => ({ ...u, ...(invite_code ? { invite_code } : {}) }),
  };
  for (const col of Object.keys(START)) {
    const rows = (await all(`SELECT * FROM ${col}`)).map(shape[col] ?? ((r) => r)), docs = rows.map(({ id, ...r }) => ({ _id: id, ...r }));
    for (let i = 0; i < docs.length; i += 500) await db.base.collection(col).insertMany(docs.slice(i, i + 500));
    if (NUMBERED.has(col)) await db.put('counters', col, { n: Number((await old.query(`SELECT GREATEST(COALESCE((SELECT max(id) FROM ${col}), 0), (SELECT last_value FROM ${col}_id_seq)) n`)).rows[0].n) });
    const n = await db.count(col, {}); if (n !== rows.length) throw new Error(`${col}: ${n} of ${rows.length} arrived`); if (n) log(`${col.padEnd(14)} ${n}`);
  }
  // the money has to be the same to the last rupee
  for (const [col, field] of [['wallet', 'amount'], ['orders', 'total'], ['orders', 'restaurant_due'], ['orders', 'rider_pay'], ['payouts', 'amount'], ['adjustments', 'amount']]) { const [a, b] = [Number((await all(`SELECT COALESCE(sum(${field}), 0) n FROM ${col}`))[0].n), await db.sum(col, {}, field)]; if (a !== b) throw new Error(`${col}.${field}: ₹${b} instead of ₹${a}`); }
  log('\nEverything is in MongoDB, and the money is the same to the last rupee. Now start the server. Keep the old PostgreSQL for some weeks.');
} catch (e) { console.error(`\nStopped: ${e.message}`); process.exitCode = 1; } finally { await old.end().catch(() => {}); await db.close(); }
