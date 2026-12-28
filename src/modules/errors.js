import crypto from 'node:crypto';

/** Our own error tracker: free, nothing leaves the server, and numbers that could be a phone or a code are taken out. */
export function makeErrors(db) {
  const clean = (s, max) => String(s ?? '').replace(/\0/g, '').replace(/Bearer \S+/g, 'Bearer ***').replace(/\d{4,}/g, '#').slice(0, max);
  const lately = new Map(); // one crash in a loop must not become a flood of writes
  async function add(source, message, stack = '', version = '') {
    const m = clean(message, 300), s = clean(stack, 3000), hash = crypto.createHash('sha256').update(`${source}|${m}|${s.split('\n').slice(0, 4).join('|')}`).digest('hex').slice(0, 32);
    if (lately.get(hash) > Date.now() - 5000) return; if (lately.size > 500) lately.clear(); lately.set(hash, Date.now());
    await db.run('INSERT INTO errors (hash, source, message, stack, version) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (hash) DO UPDATE SET count = errors.count + 1, last_at = now(), version = excluded.version, done = false', hash, source, m, s, clean(version, 30)).catch((e) => console.error('The error could not be saved:', e.message));
  }
  return { add, list: () => db.all('SELECT hash, source, message, stack, version, count, first_at "firstAt", last_at "lastAt", done FROM errors ORDER BY done, last_at DESC LIMIT 100'), done: (hash) => db.run('UPDATE errors SET done = true WHERE hash = $1', hash) };
}
