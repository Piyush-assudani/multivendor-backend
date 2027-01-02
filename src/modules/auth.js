import crypto from 'node:crypto';
import { taken } from '../infra/db.js';
import { makeBlocker } from '../infra/guard.js';
import { check } from '../lib/check.js';
import { ApiError, bad } from '../lib/errors.js';
import { checkPassword, hashPassword, DUMMY } from '../lib/password.js';
import { matches, newSecret } from '../lib/totp.js';
import { makeOtpPanel } from '../otp-panel.js';
import { sendLoginCode } from '../whatsapp.js';
import { DEMO_PHONES } from './demo.js';

const MIN = 60_000, HOUR = 60 * MIN, DAYS = 60 * 86400, STAFF_SECONDS = 12 * 3600;
const TABLE = { customer: 'users', partner: 'restaurants', rider: 'riders' };

export function makeAuth({ config, db, redis, sessions, live, audit }) {
  const blocker = makeBlocker(redis), panel = config.otpPanel && makeOtpPanel(config.otpPanel);
  const { client: r, k } = redis, mac = (id, code) => crypto.createHmac('sha256', id).update(code).digest('hex');
  const who = (kind, phone) => { check.one(kind, Object.keys(TABLE), 'Choose how you want to log in'); if (typeof phone !== 'string' || !/^[6-9]\d{9}$/.test(phone)) bad('Enter a 10-digit mobile number'); return `${kind}:${phone}`; };

  /** A keyed hash of a number: enough to recognise it, useless to anybody who reads the table. */
  const phoneMac = async (phone) => crypto.createHmac('sha256', (await db.one('settings', { id: 'secret' })).value).update(phone).digest('hex');

  async function sendCode({ kind = 'customer', phone }, ip) {
    const id = who(kind, phone);
    // on a public test server: only these numbers see their code on the screen, nobody can log in as somebody else
    if (config.otpMode === 'dev' && config.devPhones.length && !config.devPhones.includes(phone)) throw new ApiError(403, 'This is a test server. Your number is not on the list.');
    // the numbers of the sample restaurants are made up, but somebody may really have one
    if (config.production && kind !== 'customer' && DEMO_PHONES.has(phone)) throw new ApiError(403, 'This number belongs to a sample account. The office can put in the real number.');
    if (config.otpMode === 'off') throw new ApiError(503, 'Phone login is not set up yet');
    await redis.limit(`otp-ip:${ip}`, 200, HOUR); // phone companies put many people behind one address
    await blocker.check(ip);
    await redis.limit(`otp:${phone}`, 5, 10 * MIN, 'Too many codes for this number. Try again in a few minutes.');
    await redis.limit(`otp-day:${phone}`, 12, 24 * HOUR, 'Too many codes for this number today. Try again tomorrow.');
    // the people who check the app for the two stores cannot get our WhatsApp; this one number has a fixed code while REVIEW_PHONE is set
    if (config.review.phone === phone) { await r.set(k(`otp:${id}`), mac(id, config.review.code), 'EX', 300); return { sent: true, by: config.otpMode, resendAfter: 30 }; }
    // every WhatsApp message costs money, so there is a ceiling for all of them together
    if (config.otpMode === 'whatsapp') { const full = 'Too many people are logging in right now. Try again in a few minutes.'; await redis.limit('otp-all', config.otpBudget, HOUR, full); await redis.limit('otp-all-day', config.otpPerDay, 24 * HOUR, full); }
    if (panel) {
      await r.del(k(`otp:${id}`)); const sent = await panel.send(phone); // the panel keeps the code; here is only its number
      await r.multi().set(k(`otp:${id}`), `panel:${sent}`, 'EX', config.otpPanel.minutes * 60).del(k(`limit:otp-try:${id}`)).exec(); return { sent: true, by: 'whatsapp', resendAfter: 30 };
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await r.set(k(`otp:${id}`), mac(id, code), 'EX', 300);
    await r.del(k(`limit:otp-try:${id}`));
    // a code nobody received must not stay valid
    if (config.otpMode === 'whatsapp') await sendLoginCode(config.whatsapp, phone, code).catch(async (e) => { await r.del(k(`otp:${id}`)); throw e; });
    return { sent: true, by: config.otpMode, resendAfter: 30, ...(config.otpMode === 'dev' ? { devCode: code } : {}) };
  }

  /** A new number gets an account of this kind. Restaurants and riders start as a draft and cannot do anything until the office approves them. */
  async function verifyCode({ kind = 'customer', phone, code }, ip, device = '') {
    const id = who(kind, phone);
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) bad('Enter the 6-digit code');
    await blocker.check(ip);
    await redis.limit(`otp-try-ip:${ip}`, 400, HOUR);
    await redis.limit(`otp-try:${id}`, 5, 5 * MIN, 'Too many wrong codes. Ask for a new one.');
    const want = await r.get(k(`otp:${id}`));
    if (!want) bad('This code has expired. Ask for a new one.');
    const right = want.startsWith('panel:') ? !!panel && await panel.verify(phone, want.slice(6), code) : crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac(id, code)));
    if (!right) { await blocker.strike(ip); bad('That code is not right'); }
    if (!(await r.del(k(`otp:${id}`)))) bad('This code was already used. Ask for a new one.');
    const p = await db.one(TABLE[kind], { phone }) ?? await db.add(TABLE[kind], { phone }).catch((e) => { if (taken(e)) return db.one(TABLE[kind], { phone }); throw e; });
    if (kind === 'customer' && p.blocked) throw new ApiError(403, 'This account is blocked. Call us for help.');
    if (kind === 'customer') { const mark = await phoneMac(phone), g = await db.one('gone', { id: mark }); if (g) await db.tx(async (t) => { await t.set('users', { id: p.id }, { refused: g.refused, ordered: g.ordered }); await t.del('gone', { id: mark }); }); }
    return { token: await sessions.start({ kind, id: p.id, device, at: Date.now() }, DAYS) };
  }

  const me = (s) => ({ id: s.id, name: s.name, role: s.role });
  async function staffLogin(body, ip, device = '') {
    const email = check.email(body.email);
    if (typeof body.password !== 'string' || body.password.length > 200) bad('Enter your password');
    await blocker.check(ip);
    await redis.limit(`login-ip:${ip}`, 30, 15 * MIN);
    await redis.limit(`login:${email}`, 8, 15 * MIN, 'Too many tries for this account. Wait 15 minutes.');
    const s = await db.one('staff', { email }), ok = await checkPassword(body.password, s?.password_hash ?? DUMMY);
    if (!s || !ok || !s.active) { await blocker.strike(ip); await audit({ actor: email, action: 'login failed', entity: 'staff', ip }); throw new ApiError(401, 'Email or password is not right'); }
    if (s.totp_secret) {
      if (body.code === undefined || body.code === '') throw new ApiError(401, 'Type the 6 digits from your authenticator app', { needCode: true });
      if (!(await spend(s, body.code))) { await blocker.strike(ip); await audit({ actor: email, action: 'second step failed', entity: 'staff', entityId: s.id, ip }); throw new ApiError(401, 'That code is not right. Wait for the next one.', { needCode: true }); }
    }
    await r.del(k(`limit:login:${email}`));
    await db.set('staff', { id: s.id }, { last_login_at: Date.now() });
    await audit({ actor: s.name, action: 'logged in', entity: 'staff', entityId: s.id, ip });
    return { token: await sessions.start({ kind: 'staff', id: s.id, name: s.name, role: s.role, mustChange: s.must_change, device, at: Date.now() }, STAFF_SECONDS), me: me(s), mustChange: s.must_change };
  }
  /** Takes a code of the second step. The update lets each code through only once, also when two people send it at the same moment. */
  const spend = async (s, code) => { const step = matches(s.totp_secret, code, s.totp_used); return step > 0 && (await db.set('staff', { id: s.id, totp_used: { $lt: step } }, { totp_used: step })) === 1; };
  /** First a secret for the app on the phone; it counts only after one right code came back. */
  async function twoStart(x) {
    const s = await db.one('staff', { id: x.id }); if (s.totp_secret) bad('The second step is already on');
    const secret = newSecret(); await r.set(k(`totp:${x.id}`), secret, 'EX', 600);
    return { secret, uri: `otpauth://totp/${encodeURIComponent(`Jhatpat:${s.email}`)}?secret=${secret}&issuer=Jhatpat` };
  }
  async function twoOn(x, body) {
    await redis.limit(`totp:${x.id}`, 10, 15 * MIN); const secret = await r.get(k(`totp:${x.id}`)); if (!secret) bad('This took too long. Start again.');
    const step = matches(secret, body.code); if (!step) bad('That code is not right. Wait for the next one.');
    await db.set('staff', { id: x.id }, { totp_secret: secret, totp_used: step }); await r.del(k(`totp:${x.id}`)); const dropped = await sessions.endAll('staff', x.id, x.hash); for (const h of dropped) live.cut(`session:${h}`);
  }
  async function twoOff(x, body) {
    await redis.limit(`password:${x.id}`, 8, 15 * MIN); const s = await db.one('staff', { id: x.id });
    if (typeof body.password !== 'string' || !(await checkPassword(body.password, s.password_hash))) bad('Your password is not right');
    if (s.totp_secret && !(await spend(s, body.code))) bad('That code is not right. Wait for the next one.');
    await db.set('staff', { id: x.id }, { totp_secret: '' });
  }
  async function changePassword(session, body) {
    await redis.limit(`password:${session.id}`, 8, 15 * MIN);
    const s = await db.one('staff', { id: session.id });
    if (typeof body.current !== 'string' || !(await checkPassword(body.current, s.password_hash))) bad('Your current password is not right');
    await db.set('staff', { id: session.id }, { password_hash: await hashPassword(check.password(body.next)), must_change: false });
    await sessions.endAll('staff', session.id, session.hash);
    await sessions.change(session.hash, { mustChange: false });
    live.cut(`staff:${session.id}`); // the open panel connects again by itself, others are out
  }
  /** Ends every login of a person, on every device, also the live connection. */
  async function kick(kind, id) { await sessions.endAll(kind, id); live.cut(`${kind}:${id}`); }
  return { DAYS, STAFF_SECONDS, twoStart, twoOn, twoOff, phoneMac, sendCode, verifyCode, staffLogin, changePassword, me, kick };
}
