import { MongoClient } from 'mongodb';
import { FROZEN, INDEXES, KEPT, NUMBERED, RULES, START } from './schema.js';

/** Documents are kept with `_id`; the rest of the server calls it `id`. */
const inner = (f = {}) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k === 'id' ? '_id' : k, ['$and', '$or', '$nor'].includes(k) ? v.map(inner) : v]));
const row = (d) => { if (!d) return undefined; const { _id, _lock, ...r } = d; return { id: _id, ...r }; };
/** Plain values are set; $inc and the like, or a pipeline, go through as they are. */
const change = (c) => (Array.isArray(c) || Object.keys(c).some((k) => k.startsWith('$')) ? c : { $set: c });
/** Two people wrote the same thing that may exist only once. */
export const taken = (e) => e?.code === 11000;
/** Text from a person, as a harmless pattern. */
export const has = (s) => ({ $regex: String(s).replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'), $options: 'i' });

export function openDb(uri, name, { max = 20 } = {}) {
  if (!uri) throw new Error('MONGODB_URI is missing in server/.env. All orders, customers and money are stored there.');
  const client = new MongoClient(uri, { maxPoolSize: max, serverSelectionTimeoutMS: 6000, connectTimeoutMS: 6000, socketTimeoutMS: 30_000, waitQueueTimeoutMS: 10_000, retryWrites: true, writeConcern: { w: 'majority', journal: true }, readPreference: 'primary', ignoreUndefined: false, appName: 'jhatpat' });
  client.on('error', (e) => console.error('MongoDB connection lost:', e.message));
  const base = client.db(name); let out = 0, waiting = 0;
  client.on('connectionCheckOutStarted', () => { waiting++; }); client.on('connectionCheckOutFailed', () => { waiting--; }); client.on('connectionCheckedOut', () => { waiting--; out++; }); client.on('connectionCheckedIn', () => { out--; });

  /** The next number of a collection. Outside of transactions, so that two orders never wait for each other; a number may be left out. */
  const next = async (col, n = 1) => { for (let i = 0; ; i++) try { return (await base.collection('counters').findOneAndUpdate({ _id: col }, { $inc: { n } }, { upsert: true, returnDocument: 'after' })).n - n + 1; } catch (e) { if (!taken(e) || i > 3) throw e; } };
  const guard = (col, what, force) => { if (!force && (what === 'delete' ? KEPT : FROZEN).has(col)) throw new Error(`${what} on ${col} is not allowed: this is a permanent record`); };

  const wrap = (session) => {
    const s = session ? { session } : {}, c = (col) => base.collection(col), limit = { maxTimeMS: 15_000 };
    return {
      /** One document, or undefined. */
      one: async (col, f, { sort, project } = {}) => row(await c(col).findOne(inner(f), { ...s, ...limit, sort: sort && inner(sort), projection: project })),
      list: async (col, f, { sort, limit: n = 0, skip = 0, project } = {}) => (await c(col).find(inner(f), { ...s, ...limit, sort: sort && inner(sort), limit: n, skip, projection: project }).toArray()).map(row),
      count: (col, f) => c(col).countDocuments(inner(f), { ...s, ...limit }),
      exists: async (col, f) => !!(await c(col).findOne(inner(f), { ...s, ...limit, projection: { _id: 1 } })),
      distinct: (col, field, f) => c(col).distinct(field === 'id' ? '_id' : field, inner(f), { ...s, ...limit }),
      agg: (col, pipeline) => c(col).aggregate(pipeline, { ...s, ...limit, allowDiskUse: true }).toArray(),
      /** The sum of one field. */
      sum: async (col, f, field) => (await c(col).aggregate([{ $match: inner(f) }, { $group: { _id: null, n: { $sum: `$${field}` } } }], { ...s, ...limit }).toArray())[0]?.n ?? 0,
      async add(col, d) { const { id, ...rest } = d, full = { _id: NUMBERED.has(col) ? id ?? await next(col) : id, ...START[col]?.(), ...rest }; await c(col).insertOne(full, s); return row(full); },
      async addAll(col, list) { if (!list.length) return []; const first = NUMBERED.has(col) ? await next(col, list.length) : 0, docs = list.map(({ id, ...d }, i) => ({ _id: NUMBERED.has(col) ? first + i : id, ...START[col]?.(), ...d })); await c(col).insertMany(docs, s); return docs.map(row); },
      /** Adds it unless there is one like this. True when it was new. */
      async addNew(col, d) { const { id, ...rest } = d; try { return (await c(col).updateOne({ _id: id }, { $setOnInsert: { ...START[col]?.(), ...rest } }, { ...s, upsert: true })).upsertedCount === 1; } catch (e) { if (taken(e) && !session) return false; throw e; } },
      /** Writes the values over what is there, or adds it. */
      async put(col, id, d) { for (let i = 0; ; i++) try { return void await c(col).updateOne({ _id: id }, change(d), { ...s, upsert: true }); } catch (e) { if (!taken(e) || session || i > 3) throw e; } },
      /** Changes all that match and says how many that were. */
      set: async (col, f, d, { force = false } = {}) => { guard(col, 'update', force); return (await c(col).updateMany(inner(f), change(d), s)).matchedCount; },
      /** Changes one and gives it back as it is now, or as it was before. */
      take: async (col, f, d, { before = false, sort, force = false } = {}) => { guard(col, 'update', force); return row(await c(col).findOneAndUpdate(inner(f), change(d), { ...s, sort: sort && inner(sort), returnDocument: before ? 'before' : 'after' })); },
      /** Inside a transaction: holds a document until the end, so that nobody else changes it meanwhile. */
      lock: async (col, f) => row(await c(col).findOneAndUpdate(inner(f), { $inc: { _lock: 1 } }, { ...s, returnDocument: 'after' })),
      del: async (col, f, { force = false } = {}) => { guard(col, 'delete', force); return (await c(col).deleteMany(inner(f), s)).deletedCount; },
    };
  };
  return {
    ...wrap(null), client, base, next,
    load: () => ({ waiting, inUse: out }),
    /** All or nothing. When two transactions want the same document one of them starts again, so fn must not have side effects outside the database. Its steps run one after the other. */
    tx: (fn) => client.withSession((session) => session.withTransaction(() => fn(wrap(session)), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' })),
    ping: () => base.command({ ping: 1 }, { timeoutMS: 5000 }),
    size: async () => { const x = await base.stats({ scale: 1024 }); return x.dataSize + x.indexSize; },
    close: () => client.close(),
  };
}

export const PERMISSIONS = [['orders', 'See orders, give riders, cancel'], ['customers', 'See customers and reviews'], ['block', 'Block customers'], ['issues', 'Answer complaints'], ['refunds', 'Give money back'], ['restaurants', 'Approve and change restaurants'], ['riders', 'Approve and pause riders'], ['offers', 'Coupons and messages'], ['money', 'Payouts, reports, commission'], ['staff', 'Logins and roles'], ['settings', 'Settings of the platform'], ['audit', 'Read the activity log'], ['system', 'Errors and health of the system']].map(([name, about]) => ({ name, about }));
const ROLES = [['owner', 'Owner', PERMISSIONS.map((p) => p.name)], ['manager', 'Manager', PERMISSIONS.map((p) => p.name).filter((n) => !['money', 'staff', 'settings', 'system'].includes(n))], ['support', 'Support', ['orders', 'customers', 'issues']]];

/** Makes the database ready: rules, indexes and the three first roles. Safe to run every time, also by two servers at once. */
export async function prepare(db, crypto) {
  const there = new Map((await db.base.listCollections().toArray()).map((c) => [c.name, JSON.stringify(c.options?.validator ?? null)]));
  for (const col of [...Object.keys(START), 'counters']) {
    const validator = RULES[col];
    if (!there.has(col)) { try { await db.base.createCollection(col, validator ? { validator } : {}); } catch (e) { if (e.code !== 48) throw e; } }
    // only when a release changed a rule; many Atlas logins may write but not change rules, and then the old ones go on
    else if (validator && there.get(col) !== JSON.stringify(validator)) await db.base.command({ collMod: col, validator, validationLevel: 'strict', validationAction: 'error' }).catch((e) => { if (e.code !== 13 && e.code !== 8000) throw e; console.warn(`MongoDB: this login may not change the rules of ${col}. In Atlas give it the role "Atlas admin" once.`); });
  }
  await Promise.all(Object.entries(INDEXES).map(([col, list]) => db.base.collection(col).createIndexes(list.map(([key, o]) => ({ key, ...o })))));
  for (const [id, title, rights] of ROLES) await db.addNew('roles', { id, title, builtin: true, rights });
  await db.addNew('settings', { id: 'secret', value: `${crypto.randomUUID()}${crypto.randomUUID()}` });
}
