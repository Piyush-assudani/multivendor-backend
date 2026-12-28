import crypto from 'node:crypto';
import { makeBlocker } from '../infra/guard.js';
import { check } from '../lib/check.js';
import { ApiError, bad } from '../lib/errors.js';
import { checkPassword, hashPassword, DUMMY } from '../lib/password.js';
import { sendLoginCode } from '../whatsapp.js';

const MIN = 60_000, HOUR = 60 * MIN, DAYS = 60 * 86400, STAFF_SECONDS = 12 * 3600;
const TABLE = { customer: 'users', partner: 'restaurants', rider: 'riders' };

export function makeAuth({ config, db, redis, sessions, live, audit }) {
  const blocker = makeBlocker(redis);
  const { client: r, k } = redis, mac = (id, code) => crypto.createHmac('sha256', id).update(code).digest('hex');
  const who = (kind, phone) => { check.one(kind, Object.keys(TABLE), 'Choose how you want to log in'); if (typeof phone !== 'string' || !/^[6-9]\d{9}$/.test(phone)) bad('Enter a 10-digit mobile number'); return `${kind}:${phone}`; };

  /** A keyed hash of a number: enough to recognise it, useless to anybody who reads the table. */
  const phoneMac = async (phone) => crypto.createHmac('sha256', (await db.get("SELECT value FROM settings WHERE key = 'secret'")).value).update(phone).digest('hex');

  async function sendCode({ kind = 'customer', phone }, ip) {
    const id = who(kind, phone);
    if (config.otpMode === 'off') throw new ApiError(503, 'Phone login is not set up yet');
    await redis.limit(`otp-ip:${ip}`, 200, HOUR); // phone companies put many people behind one address
    await blocker.check(ip);
    await redis.limit(`otp:${phone}`, 5, 10 * MIN, 'Too many codes for this number. Try again in a few minutes.');
    await redis.limit(`otp-day:${phone}`, 12, 24 * HOUR, 'Too many codes for this number today. Try again tomorrow.');
    // the people who check the app for the two stores cannot get our WhatsApp; this one number has a fixed code while REVIEW_PHONE is set
    if (config.review.phone === phone) { await r.set(k(`otp:${id}`), mac(id, config.review.code), 'EX', 300); return { sent: true, by: config.otpMode, resendAfter: 30 }; }
    // every WhatsApp message costs money, so there is a ceiling for all of them together
    if (config.otpMode === 'whatsapp') { const full = 'Too many people are logging in right now. Try again in a few minutes.'; await redis.limit('otp-all', config.otpBudget, HOUR, full); await redis.limit('otp-all-day', config.otpPerDay, 24 * HOUR, full); }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await r.set(k(`otp:${id}`), mac(id, code), 'EX', 300);
    await r.del(k(`limit:otp-try:${id}`));
    // a code nobody received must not stay valid
    if (config.otpMode === 'whatsapp') await sendLoginCode(config.whatsapp, phone, code).catch(async (e) => { await r.del(k(`otp:${id}`)); throw e; });
    return { sent: true, by: config.otpMode, resendAfter: 30, ...(config.otpMode === 'dev' ? { devCode: code } : {}) };
  }

  /** A new number gets an account of this kind. Restaurants and riders start as a draft and cannot do anything until the office approves them. */
  async function verifyCode({ kind = 'customer', phone, code }, ip) {
    const id = who(kind, phone);
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) bad('Enter the 6-digit code');
    await blocker.check(ip);
    await redis.limit(`otp-try-ip:${ip}`, 400, HOUR);
    await redis.limit(`otp-try:${id}`, 5, 5 * MIN, 'Too many wrong codes. Ask for a new one.');
    const want = await r.get(k(`otp:${id}`));
    if (!want) bad('This code has expired. Ask for a new one.');
    if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac(id, code)))) { await blocker.strike(ip); bad('That code is not right'); }
    if (!(await r.del(k(`otp:${id}`)))) bad('This code was already used. Ask for a new one.');
    const p = await db.get(`INSERT INTO ${TABLE[kind]} (phone) VALUES ($1) ON CONFLICT (phone) DO UPDATE SET phone = excluded.phone RETURNING *`, phone);
    if (kind === 'customer') { const g = await db.get('DELETE FROM gone WHERE phone_mac = $1 RETURNING refused, ordered', await phoneMac(phone)); if (g) await db.run('UPDATE users SET refused = $2, ordered = $3 WHERE id = $1', p.id, g.refused, g.ordered); }
    return { token: await sessions.start({ kind, id: p.id }, DAYS) };
  }

  const me = (s) => ({ id: s.id, name: s.name, role: s.role });
  async function staffLogin(body, ip) {
    const email = check.email(body.email);
    if (typeof body.password !== 'string' || body.password.length > 200) bad('Enter your password');
    await blocker.check(ip);
    await redis.limit(`login-ip:${ip}`, 30, 15 * MIN);
    await redis.limit(`login:${email}`, 8, 15 * MIN, 'Too many tries for this account. Wait 15 minutes.');
    const s = await db.get('SELECT * FROM staff WHERE lower(email) = $1', email), ok = await checkPassword(body.password, s?.password_hash ?? DUMMY);
    if (!s || !ok || !s.active) { await blocker.strike(ip); await audit({ actor: email, action: 'login failed', entity: 'staff', ip }); throw new ApiError(401, 'Email or password is not right'); }
    await r.del(k(`limit:login:${email}`));
    await db.run('UPDATE staff SET last_login_at = now() WHERE id = $1', s.id);
    await audit({ actor: s.name, action: 'logged in', entity: 'staff', entityId: s.id, ip });
    return { token: await sessions.start({ kind: 'staff', id: s.id, name: s.name, role: s.role, mustChange: s.must_change }, STAFF_SECONDS), me: me(s), mustChange: s.must_change };
  }
  async function changePassword(session, body) {
    await redis.limit(`password:${session.id}`, 8, 15 * MIN);
    const s = await db.get('SELECT password_hash FROM staff WHERE id = $1', session.id);
    if (typeof body.current !== 'string' || !(await checkPassword(body.current, s.password_hash))) bad('Your current password is not right');
    await db.run('UPDATE staff SET password_hash = $2, must_change = false WHERE id = $1', session.id, await hashPassword(check.password(body.next)));
    await sessions.endAll('staff', session.id, session.hash);
    await sessions.change(session.hash, { mustChange: false });
    live.cut(`staff:${session.id}`); // the open panel connects again by itself, others are out
  }
  /** Ends every login of a person, on every device, also the live connection. */
  async function kick(kind, id) { await sessions.endAll(kind, id); live.cut(`${kind}:${id}`); }
  return { phoneMac, sendCode, verifyCode, staffLogin, changePassword, me, kick };
}
