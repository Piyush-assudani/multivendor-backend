import { MongoClient } from 'mongodb';

/** Optional MongoDB Atlas connection for document logs, media metadata, and activity events. */
export function openMongo(uri, dbName = 'multivendor') {
  if (!uri) {
    return {
      enabled: false,
      async connect() { return false; },
      async ping() { return false; },
      collection() { return null; },
      record() {},
      async close() {},
    };
  }

  const client = new MongoClient(uri, { maxPoolSize: 10, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 });
  let ready = null;

  async function connect() {
    if (!ready) {
      ready = client.connect().then(() => client.db(dbName)).catch((e) => {
        ready = null;
        console.error('MongoDB:', e.message);
        return null;
      });
    }
    return ready;
  }

  async function ping() {
    const db = await connect();
    if (!db) return false;
    try { await db.command({ ping: 1 }); return true; } catch (e) { console.error('MongoDB ping:', e.message); return false; }
  }

  async function collection(name) {
    const db = await connect();
    return db ? db.collection(name) : null;
  }

  /** Fire-and-forget document insert so MongoDB latency or network blips never block user requests. */
  function record(name, doc) {
    collection(name).then((col) => col?.insertOne({ ...doc, createdAt: new Date() })).catch((e) => console.error(`MongoDB (${name}):`, e.message));
  }

  async function close() {
    try { await client.close(); } catch { /* ignore */ }
  }

  return { enabled: true, connect, ping, collection, record, close };
}
