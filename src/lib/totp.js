import crypto from 'node:crypto';

/** Codes of an authenticator app (RFC 6238: SHA-1, 6 digits, 30 seconds), which Google Authenticator and all the others understand. */
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const newSecret = () => [...crypto.randomBytes(32)].map((b) => ABC[b & 31]).join('');
const bytes = (s) => { let bits = ''; for (const c of s) bits += ABC.indexOf(c).toString(2).padStart(5, '0'); return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))); };
export const stepNow = (at = Date.now()) => Math.floor(at / 30_000);
export function codeAt(secret, step) {
  const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', bytes(secret)).update(b).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** The step this code belongs to, or 0. The clock of a phone may be half a minute off. */
export function matches(secret, code, used = 0) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return 0;
  let hit = 0;
  for (const d of [-1, 0, 1]) { const s = stepNow() + d; if (crypto.timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(code)) && s > used) hit = s; }
  return hit;
}
