import crypto from 'node:crypto';
import { promisify } from 'node:util';
const scrypt = promisify(crypto.scrypt), N = 2 ** 15, r = 8, p = 1, maxmem = 64 * 1024 * 1024;

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${N}$${salt.toString('base64')}$${(await scrypt(pw.normalize('NFKC'), salt, 32, { N, r, p, maxmem })).toString('base64')}`;
}
export async function checkPassword(pw, stored) {
  const [, n, salt, want] = stored.split('$');
  const got = await scrypt(pw.normalize('NFKC'), Buffer.from(salt, 'base64'), 32, { N: Number(n), r, p, maxmem });
  return crypto.timingSafeEqual(got, Buffer.from(want, 'base64'));
}
// compared against when the email is unknown, so the answer takes equally long either way
export const DUMMY = await hashPassword(crypto.randomBytes(12).toString('hex'));
export const tempPassword = () => crypto.randomBytes(9).toString('base64url');
