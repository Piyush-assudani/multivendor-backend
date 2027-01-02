import crypto from 'node:crypto';
import { Redis } from 'ioredis';
import { version } from '../config.js';
import { ApiError } from '../lib/errors.js';

export function openRedis(url, prefix) {
  const r = new Redis(url, { maxRetriesPerRequest: 2, commandTimeout: 4000, enableReadyCheck: true, retryStrategy: (n) => Math.min(n * 200, 3000) });
  r.on('error', (e) => console.error('Redis:', e.message));
  const k = (s) => `${prefix}:${s}`;
  const inflight = new Map();
  r.defineCommand('hit', { numberOfKeys: 1, lua: "local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return {n, redis.call('PTTL', KEYS[1])}" });

  return {
    client: r, k,
    /** Stops a caller after max calls in the window. */
    async limit(name, max, windowMs, message = 'Too many tries. Wait a little and try again.') {
      const [n, ttl] = await r.hit(k(`limit:${name}`), windowMs);
      if (n > max) throw new ApiError(429, message, { retryAfter: Math.ceil(ttl / 1000) });
    },
    /** Cached value, or the result of fn. Only one caller per process does the work when the cache is cold. */
    async cached(name, seconds, fn) {
      const key = k(`cache:${version}:${name}`), hit = await r.get(key);
      if (hit) return JSON.parse(hit);
      if (!inflight.has(key)) {
        inflight.set(key, (async () => {
          const v = await fn();
          await r.set(key, JSON.stringify(v), 'EX', seconds);
          return v;
        })().finally(() => inflight.delete(key)));
      }
      return inflight.get(key);
    },
    async forget(...names) { if (names.length) await r.del(...names.map((n) => k(`cache:${version}:${n}`))); },
  };
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Login sessions. The browser or phone holds a random token, Redis holds only its hash, so sessions can be ended at any time. */
export function makeSessions(redis) {
  const { client: r, k } = redis;
  return {
    async start(data, seconds) {
      const token = crypto.randomBytes(32).toString('base64url'), id = sha(token), owner = k(`sessions:${data.kind}:${data.id}`);
      await r.multi().set(k(`session:${id}`), JSON.stringify(data), 'EX', seconds).sadd(owner, id).expire(owner, seconds, 'GT').expire(owner, seconds, 'NX').exec();
      return token;
    },
    async read(token) {
      if (!token || token.length > 100) return null;
      const v = await r.get(k(`session:${sha(token)}`));
      return v ? { ...JSON.parse(v), hash: sha(token) } : null;
    },
    async change(hash, set) { const key = k(`session:${hash}`), v = await r.get(key); if (v) await r.set(key, JSON.stringify({ ...JSON.parse(v), ...set }), 'KEEPTTL'); },
    /** A phone that is used stays logged in, and keeps the user's revocation index alive too. */
    async keep(hash, seconds) {
      const key = k(`session:${hash}`), v = await r.get(key);
      if (!v) return;
      const s = JSON.parse(v), owner = k(`sessions:${s.kind}:${s.id}`);
      await r.multi().expire(key, seconds).expire(owner, seconds, 'GT').expire(owner, seconds, 'NX').exec();
    },
    end: (hash) => r.del(k(`session:${hash}`)),
    /** Where this person is logged in: the phone, since when, and whether it is this one. Never the token or its hash. */
    async list(kind, id, own) {
      const owner = k(`sessions:${kind}:${id}`), all = await r.smembers(owner), out = [], dead = [];
      for (const h of all) { const v = await r.get(k(`session:${h}`)); if (v) { const s = JSON.parse(v); out.push({ device: s.device || 'Unknown device', at: s.at ?? null, here: h === own }); } else dead.push(h); }
      if (dead.length) await r.srem(owner, ...dead); return out.sort((a, b) => b.here - a.here || (b.at ?? 0) - (a.at ?? 0));
    },
    /** Once, when real codes begin: ends every login of customers, restaurants and riders from the time before. */
    async onlyReal(db) {
      if (!await db.addNew('settings', { id: 'real_logins', value: Date.now() })) return false;
      let at = '0'; do { const [next, keys] = await r.scan(at, 'MATCH', k('session:*'), 'COUNT', 500); at = next; for (const key of keys) { const v = await r.get(key); if (v && JSON.parse(v).kind !== 'staff') await r.del(key); } } while (at !== '0'); return true;
    },
    async endAll(kind, id, except) {
      const owner = k(`sessions:${kind}:${id}`), all = (await r.smembers(owner)).filter((h) => h !== except);
      if (all.length) await r.multi().del(...all.map((h) => k(`session:${h}`))).srem(owner, ...all).exec();
      return all;
    },
  };
}
