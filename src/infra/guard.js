import { monitorEventLoopDelay } from 'node:perf_hooks';
import { ApiError } from '../lib/errors.js';

/** When there is more work than this process can do, it says so at once. A quick "try again" keeps everybody else going; a long queue would take all of them down. */
export function makeGuard(db) {
  const delay = monitorEventLoopDelay({ resolution: 20 }); delay.enable();
  let lag = 0; // the clock itself ticks every 20 ms, and that is not waiting
  const t = setInterval(() => { lag = Math.max(0, delay.percentile(90) / 1e6 - 20); delay.reset(); }, 1000); t.unref();
  return { check() { if (lag > 400 || db.pool.waitingCount > 400) throw new ApiError(503, 'It is very busy right now. Try again in a moment.', { retryAfter: 2 }); }, state: () => ({ lagMs: Math.round(lag), dbWaiting: db.pool.waitingCount, dbInUse: db.pool.totalCount - db.pool.idleCount }) };
}

/** Addresses that keep guessing codes or passwords are shut out for an hour. Only wrong tries count, because a phone company puts thousands of people behind one address. */
export function makeBlocker(redis) {
  const { client: r, k } = redis;
  return {
    async check(ip) { if (await r.exists(k(`blocked:${ip}`))) throw new ApiError(429, 'Too many wrong tries from your network. Try again in an hour.', { retryAfter: 3600 }); },
    async strike(ip) { const n = await r.incr(k(`strikes:${ip}`)); if (n === 1) await r.expire(k(`strikes:${ip}`), 900); if (n >= 60) await r.multi().set(k(`blocked:${ip}`), '1', 'EX', 3600).del(k(`strikes:${ip}`)).exec(); },
  };
}

/** Stops calling a service that is down, so its trouble does not become ours and nothing is paid for in vain. */
export function makeBreaker({ failures = 5, restMs = 60_000 } = {}) {
  let bad = 0, until = 0;
  return async (fn, isFault = () => true) => {
    if (Date.now() < until) throw Object.assign(new Error('resting'), { resting: true });
    try { const v = await fn(); bad = 0; return v; } catch (e) { if (isFault(e) && ++bad >= failures) { until = Date.now() + restMs; bad = 0; } throw e; }
  };
}
