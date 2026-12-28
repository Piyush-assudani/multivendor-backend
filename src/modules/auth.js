import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { ApiError, bad } from '../lib/errors.js';
import { checkPassword, hashPassword, DUMMY } from '../lib/password.js';
import { sendLoginCode } from '../sms.js';

const MIN = 60_000, HOUR = 60 * MIN, DAYS = 60 * 86400, STAFF_SECONDS = 12 * 3600;
const TABLE = { customer: 'users', partner: 'restaurants', rider: 'riders' };

export function makeAuth({ config, db, redis, sessions, live, audit }) {
  const { client: r, k } = redis, mac = (id, code) => crypto.createHmac('sha256', id).update(code).digest('hex');
  const who = (kind, phone) => { check.one(kind, Object.keys(TABLE), 'Choose how you want to log in'); if (!/^[6-9]\d{9}$/.test(phone ?? '')) bad('Enter a 10-digit mobile number'); return `${kind}:${phone}`; };

  async function sendCode({ kind = 'customer', phone }, ip) {
    const id = who(kind, phone);
    if (config.otpMode === 'off') throw new ApiError(503, 'Phone login is not set up yet');
    await redis.limit(`otp-ip:${ip}`, 30, HOUR);
    await redis.limit(`otp:${phone}`, 5, 10 * MIN, 'Too many codes for this number. Try again in a few minutes.');
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await r.set(k(`otp:${id}`), mac(id, code), 'EX', 300);
    await r.del(k(`limit:otp-try:${id}`));
    if (config.otpMode === 'sms') await sendLoginCode(phone, code);
    return { sent: true, resendAfter: 30, ...(config.otpMode === 'dev' ? { devCode: code } : {}) };
  }

  /** A new number gets an account of this kind. Restaurants and riders start as a draft and cannot do anything until the office approves them. */
  async function verifyCode({ kind = 'customer', phone, code }, ip) {
    const id = who(kind, phone);
    if (!/^\d{6}$/.test(code ?? '')) bad('Enter the 6-digit code');
    await redis.limit(`otp-try-ip:${ip}`, 60, HOUR);
    await redis.limit(`otp-try:${id}`, 5, 5 * MIN, 'Too many wrong codes. Ask for a new one.');
    const want = await r.get(k(`otp:${id}`));
    if (!want) bad('This code has expired. Ask for a new one.');
    if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac(id, code)))) bad('That code is not right');
    if (!(await r.del(k(`otp:${id}`)))) bad('This code was already used. Ask for a new one.');
    const p = await db.get(`INSERT INTO ${TABLE[kind]} (phone) VALUES ($1) ON CONFLICT (phone) DO UPDATE SET phone = excluded.phone RETURNING *`, phone);
    if (p.blocked) throw new ApiError(403, 'This account is blocked. Call us for help.');
    return { token: await sessions.start({ kind, id: p.id }, DAYS) };
  }

  const me = (s) => ({ id: s.id, name: s.name, role: s.role });
  async function staffLogin(body, ip) {
    const email = check.email(body.email);
    if (typeof body.password !== 'string' || body.password.length > 200) bad('Enter your password');
    await redis.limit(`login-ip:${ip}`, 30, 15 * MIN);
    await redis.limit(`login:${email}`, 8, 15 * MIN, 'Too many tries for this account. Wait 15 minutes.');
    const s = await db.get('SELECT * FROM staff WHERE lower(email) = $1', email), ok = await checkPassword(body.password, s?.password_hash ?? DUMMY);
    if (!s || !ok || !s.active) { await audit({ actor: email, action: 'login failed', entity: 'staff', ip }); throw new ApiError(401, 'Email or password is not right'); }
    await r.del(k(`limit:login:${email}`));
    await db.run('UPDATE staff SET last_login_at = now() WHERE id = $1', s.id);
    await audit({ actor: s.name, action: 'logged in', entity: 'staff', entityId: s.id, ip });
    return { token: await sessions.start({ kind: 'staff', id: s.id, name: s.name, role: s.role }, STAFF_SECONDS), me: me(s), mustChange: s.must_change };
  }
  async function changePassword(session, body) {
    await redis.limit(`password:${session.id}`, 8, 15 * MIN);
    const s = await db.get('SELECT password_hash FROM staff WHERE id = $1', session.id);
    if (typeof body.current !== 'string' || !(await checkPassword(body.current, s.password_hash))) bad('Your current password is not right');
    await db.run('UPDATE staff SET password_hash = $2, must_change = false WHERE id = $1', session.id, await hashPassword(check.password(body.next)));
    await sessions.endAll('staff', session.id, session.hash);
  }
  /** Ends every login of a person, on every device, also the live connection. */
  async function kick(kind, id) { await sessions.endAll(kind, id); live.cut(`${kind}:${id}`); }
  return { sendCode, verifyCode, staffLogin, changePassword, me, kick };
}
