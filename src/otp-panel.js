import { makeBreaker } from './infra/guard.js';
import { ApiError } from './lib/errors.js';

const guarded = makeBreaker();

/**
 * Login codes from our own WhatsApp panel. The panel makes the code, sends it and checks it; this server never sees it before the person types it.
 * Needs in .env: OTP_API_URL and OTP_API_KEY. The key goes only from this server to the panel, never to an app.
 */
export function makeOtpPanel({ url, key, minutes }) {
  async function call(path, body) {
    const once = async () => {
      const r = await fetch(`${url}/api/v1/otp/${path}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({})), e = j?.error; if (r.ok) return j;
      throw Object.assign(new Error('refused'), { status: r.status, reason: String(typeof e === 'object' && e ? e.code : e ?? j?.code ?? '').slice(0, 40), left: e?.attempts_remaining ?? j?.attempts_remaining, wait: Number(r.headers.get('retry-after') ?? e?.retry_after ?? j?.retry_after) || 0 });
    };
    try { return await guarded(once, (e) => !e.status || e.status >= 500); } catch (e) {
      // never the code, the key or the whole number
      if (!(e.status === 400 || e.status === 404 || e.status === 409 || e.status === 410 || e.status === 429)) console.error(`OTP panel, ${path}: ${e.status ?? e.name} ${e.reason ?? ''}${[401, 403].includes(e.status) ? '. Check OTP_API_KEY in .env.' : ''}`);
      throw e;
    }
  }
  const down = () => new ApiError(503, 'WhatsApp is not answering right now. Try again in a minute.');
  return {
    /** Gives back what is needed to check the code later. */
    async send(phone) {
      try {
        const j = await call('send', { to: `91${phone}`, purpose: 'login', length: 6, expiry_minutes: minutes, max_attempts: 5 });
        if (typeof j.otp_id !== 'string' || !/^[\w-]{8,80}$/.test(j.otp_id)) { console.error('OTP panel, send: the answer had no otp_id'); throw down(); } return j.otp_id;
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if (e.name === 'TimeoutError') return ''; // it may still arrive; sending again could cost twice. Then it is checked by the number.
        if (e.status === 429) throw new ApiError(429, 'You just asked for a code. Wait half a minute and try again.', { retryAfter: e.wait || 30 });
        if (e.status === 400 || e.status === 422) throw new ApiError(502, 'We could not send the code on WhatsApp. Check that this number has WhatsApp and try again.');
        throw down();
      }
    },
    /** True only when the panel says yes for exactly this number. */
    async verify(phone, id, code) {
      try {
        const j = await call('verify', { ...(id ? { otp_id: id } : { to: `91${phone}`, purpose: 'login' }), code });
        return j.verified === true && String(j.phone ?? '').replace(/\D/g, '') === `91${phone}`;
      } catch (e) {
        if (e.status === 400) return false;
        if (e.status === 404 || e.status === 409 || e.status === 410) throw new ApiError(400, 'This code has expired. Ask for a new one.');
        if (e.status === 429) throw new ApiError(429, 'Too many wrong codes. Ask for a new one.');
        throw down();
      }
    },
    /** For npm run ready: does the panel know our key? Sends nothing. */
    async knows() { try { await call('verify', { otp_id: '00000000-0000-4000-8000-000000000000', code: '000000' }); return true; } catch (e) { return [400, 404, 410, 422].includes(e.status) ? true : e.status === 401 || e.status === 403 ? false : null; } },
  };
}
