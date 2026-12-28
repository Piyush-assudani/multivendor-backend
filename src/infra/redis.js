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
    /** A phone that is used stays logged in. */
    keep: (hash, seconds) => r.expire(k(`session:${hash}`), seconds),
    end: (hash) => r.del(k(`session:${hash}`)),
    async endAll(kind, id, except) {
      const owner = k(`sessions:${kind}:${id}`), all = (await r.smembers(owner)).filter((h) => h !== except);
      if (all.length) await r.multi().del(...all.map((h) => k(`session:${h}`))).srem(owner, ...all).exec();
    },
  };
}
