import crypto from 'node:crypto';

/** Our own error tracker: free, nothing leaves the server, and numbers that could be a phone or a code are taken out. */
export function makeErrors(db) {
  const clean = (s, max) => String(s ?? '').replace(/\0/g, '').replace(/Bearer \S+/g, 'Bearer ***').replace(/\d{4,}/g, '#').slice(0, max);
  const lately = new Map(); // one crash in a loop must not become a flood of writes
  async function add(source, message, stack = '', version = '') {
    const m = clean(message, 300), s = clean(stack, 3000), hash = crypto.createHash('sha256').update(`${source}|${m}|${s.split('\n').slice(0, 4).join('|')}`).digest('hex').slice(0, 32);
    if (lately.get(hash) > Date.now() - 5000) return; if (lately.size > 500) lately.clear(); lately.set(hash, Date.now());
    const at = Date.now(); await db.put('errors', hash, { $set: { source, message: m, stack: s, version: clean(version, 30), last_at: at, done: false }, $setOnInsert: { first_at: at }, $inc: { count: 1 } }).catch((e) => console.error('The error could not be saved:', e.message));
  }
  return { add, list: async () => (await db.list('errors', {}, { sort: { done: 1, last_at: -1 }, limit: 100 })).map((e) => ({ hash: e.id, source: e.source, message: e.message, stack: e.stack, version: e.version, count: e.count, firstAt: e.first_at, lastAt: e.last_at, done: e.done })), done: (hash) => db.set('errors', { id: hash }, { done: true }) };
}
