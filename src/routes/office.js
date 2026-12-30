import { dropCookie, intoCookie } from '../http/cookie.js';
import { deviceOf } from '../lib/device.js';
import { check } from '../lib/check.js';
import { orderNumber } from '../modules/orders.js';
import { taken } from '../infra/db.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { upi } from '../modules/settings.js';

/** The admin panel. The third word of every line is the permission it needs. */
export default function ({ news, content, chat, upload, config, guard, errors, intelligence, on, db, cloudinary, sessions, live, settings, auth, restaurants, orders, money, admin, roles, ticket, why }) {
  on('POST', '/api/admin/login', 'open', async ({ req, reply, body, ip }) => intoCookie(req, reply, 'staff', auth.STAFF_SECONDS, await auth.staffLogin(body, ip, deviceOf(req))));
  on('GET', '/api/admin/me', 'office', async ({ x }) => ({ ...auth.me(x), mustChange: !!x.mustChange, rights: await roles.rights(x.role), title: (await db.one('roles', { id: x.role }))?.title, twoSteps: !!(await db.one('staff', { id: x.id }))?.totp_secret, shop: (await settings()).appName }));
  on('POST', '/api/admin/logout', 'office', async ({ x, req, reply }) => { dropCookie(req, reply, 'staff'); await sessions.end(x.hash); live.cut(`session:${x.hash}`); });
  on('POST', '/api/admin/password', 'office', async ({ x, body, note }) => { await auth.changePassword(x, body); await note('changed the password', 'staff', x.id); });
  on('POST', '/api/admin/two/start', 'office', ({ x }) => auth.twoStart(x));
  on('POST', '/api/admin/two/on', 'office', async ({ x, body, note }) => { await auth.twoOn(x, body); await note('turned the second step on', 'staff', x.id); });
  on('POST', '/api/admin/two/off', 'office', async ({ x, body, note }) => { await auth.twoOff(x, body); await note('turned the second step off', 'staff', x.id); });
  on('GET', '/api/admin/dashboard', 'office', async ({ x }) => admin.dashboard(await roles.may(x.role, 'money')));
  on('GET', '/api/admin/map', 'orders', () => admin.map());
  on('GET', '/api/admin/orders', 'orders', ({ q }) => admin.orderList(q));
  on('GET', '/api/admin/orders/:id', 'orders', ({ id }) => orders.read(id, 'staff'));
  on('GET', '/api/admin/orders/:id/riders', 'orders', async ({ id }) => ({ riders: await admin.ridersFor(id) }));
  on('POST', '/api/admin/orders/:id/rider', 'orders', async ({ id, body, x, note }) => { await orders.assign(id, check.id(body.riderId, 'Rider'), x.name, check.int(body.payFirst ?? 0, 'Pay', { max: 5000 })); await note('gave a rider to', 'order', id, orderNumber(id)); return orders.read(id, 'staff'); });
  on('POST', '/api/admin/orders/:id/cancel', 'orders', async ({ id, body, x, note }) => { const reason = check.text(body.reason, 'a reason', { min: 3, max: 200 }); await orders.cancel(id, { staff: x.name }, reason, { fault: body.fault }); await note('cancelled', 'order', id, `${orderNumber(id)}: ${reason}${body.fault ? ` (fault: ${body.fault})` : ''}`); return orders.read(id, 'staff'); });
  on('POST', '/api/admin/orders/:id/release', 'orders', async ({ id, body, x, note }) => { await orders.release(null, id, why(body), x.name); await note('took the rider off', 'order', id, orderNumber(id)); return orders.read(id, 'staff'); });
  on('POST', '/api/admin/orders/:id/handled', 'orders', async ({ id, note }) => { await orders.handled(id); await note('handled the problem of', 'order', id, orderNumber(id)); });
  on('POST', '/api/admin/orders/:id/unlock', 'orders', async ({ id, note }) => { await orders.unlock(id); await note('allowed new delivery code tries for', 'order', id, orderNumber(id)); return orders.read(id, 'staff'); });
  on('PUT', '/api/admin/orders/:id/note', 'orders', async ({ id, body }) => { if (!(await db.set('orders', { id }, { office_note: check.text(body.note, 'Note', { max: 500 }) }))) missing(); return orders.read(id, 'staff'); });
  on('POST', '/api/admin/orders/:id/bill', 'orders', ({ id }) => ticket({ kind: 'bill', id }));
  on('POST', '/api/admin/orders/:id/upi', 'money', async ({ id, body, note }) => { await orders.confirmUpi(id, !!body.ok); await note(body.ok ? 'found the UPI payment of' : 'did not find the UPI payment of', 'order', id, orderNumber(id)); });
  on('GET', '/api/admin/issues', 'issues', ({ q }) => admin.issues(q));
  on('POST', '/api/admin/issues/:id', 'issues', async ({ id, body, x, note }) => { if (body.refund > 0 && !(await roles.may(x.role, 'refunds'))) throw new ApiError(403, 'Your login cannot give money back'); const r = await orders.settleIssue(id, body, x.name); await note('answered a complaint about', 'order', r.orderId, `${orderNumber(r.orderId)}, refund ₹${r.refund}, paid by ${body.from ?? 'platform'}`); });
  on('GET', '/api/admin/notices', 'offers', () => admin.told());
  on('POST', '/api/admin/notices', 'offers', async ({ body, x, note }) => { const r = await admin.tell(body, x.name); await note(`sent a message to every ${r.kind}`, 'notice', '', r.title); });
  on('GET', '/api/admin/campaigns', 'offers', () => news.list());
  on('POST', '/api/admin/campaigns', 'offers', async ({ body, x, note }) => { const c = await news.plan(body, x.name); await note('wrote a message to customers', 'campaign', c.id, c.title); return c; });
  on('DELETE', '/api/admin/campaigns/:id', 'offers', async ({ id, note }) => { const r = await news.stop(id); await note('stopped the message', 'campaign', id); return r; });
  on('GET', '/api/admin/reports', 'money', ({ q }) => money.report(q));
  on('POST', '/api/admin/reports/csv', 'money', async ({ body, note }) => { await money.report(body); await note('exported', 'report', '', `${body.from} to ${body.to}`); return ticket({ kind: 'csv', q: { from: body.from, to: body.to } }); });
  for (const [name, one, side] of [['restaurants', 'restaurant', 'restaurant'], ['riders', 'rider', 'rider']]) {
    on('GET', `/api/admin/${name}`, name, ({ q }) => admin[name].list(q));
    on('POST', `/api/admin/${name}/:id/status`, name, async ({ id, body, note }) => { const who = await admin[name].decide(id, body); await note({ live: 'approved', rejected: 'rejected', paused: 'paused' }[body.status], one, id, who); });
    on('GET', `/api/admin/${name}/:id/money`, 'money', ({ id }) => money.statement(side, id));
    on('POST', `/api/admin/${name}/:id/settle`, 'money', async ({ id, body, x, note }) => { const p = await money.settle(side, id, body, x.name); await note('settled money with', one, id, `₹${p.amount}, ${p.reference}`); return p; });
  }
  // a new SIM, or a sample restaurant that becomes a real one. Whoever has the number has the login, so this needs the right for money too
  for (const [name, one, table, kind] of [['restaurants', 'restaurant', 'restaurants', 'partner'], ['riders', 'rider', 'riders', 'rider']]) on('POST', `/api/admin/${name}/:id/phone`, name, async ({ id, body, x, note }) => {
    if (!(await roles.may(x.role, 'money'))) throw new ApiError(403, 'Only the owner can change the number somebody logs in with');
    const phone = typeof body.phone === 'string' && /^[6-9]\d{9}$/.test(body.phone) ? body.phone : bad('Enter a 10-digit mobile number'), old = await db.one(table, { id }) ?? missing(); if (old.phone.startsWith('deleted-')) bad('This account was deleted');
    try { await db.set(table, { id }, { phone }); } catch (e) { if (taken(e)) bad('Another account already uses this number'); throw e; }
    await sessions.endAll(kind, id); live.to(kind, id, 'me', {}); await note('changed the login number of', one, id, old.name, { from: `...${old.phone.slice(-3)}`, to: `...${phone.slice(-3)}` }); return { phone };
  });
  on('GET', '/api/admin/restaurants/:id', 'restaurants', async ({ id }) => ({ ...(await restaurants.mine(id)), sections: await admin.menu(id) }));
  on('GET', '/api/admin/restaurants/:id/insights', 'restaurants', ({ id }) => intelligence.partnerInsights(id));
  on('GET', '/api/admin/risk', 'customers', ({ q }) => intelligence.riskList(check.num(q.minRisk, 25, { max: 100 })));
  on('PUT', '/api/admin/restaurants/:id', 'restaurants', async ({ id, body, x, note }) => { const old = await restaurants.mine(id); if (body.upi !== old.upi && !(await roles.may(x.role, 'money'))) throw new ApiError(403, 'Only the owner can change where the money goes'); const r = await restaurants.saveMine(id, body, { office: true }), keys = Object.keys(r).filter((k) => typeof r[k] !== 'object' && r[k] !== old[k]); await note('changed', 'restaurant', id, r.name, { before: Object.fromEntries(keys.map((k) => [k, old[k]])), after: Object.fromEntries(keys.map((k) => [k, r[k]])) }); return r; });
  on('POST', '/api/admin/restaurants/:id/commission', 'money', async ({ id, body, note }) => { await admin.setCommission(id, body.percent); await note('changed the commission of', 'restaurant', id, `${body.percent}%`); });
  on('GET', '/api/admin/money', 'money', async () => ({ restaurants: await money.open('restaurant'), riders: await money.open('rider'), upi: await money.upi() }));
  on('GET', '/api/admin/customers', 'customers', ({ q }) => admin.customers(q));
  on('GET', '/api/admin/customers/:id', 'customers', ({ id }) => admin.customer(id));
  on('PUT', '/api/admin/customers/:id/note', 'customers', async ({ id, body }) => { await admin.noteCustomer(id, body.note); });
  on('POST', '/api/admin/customers/:id/credit', 'money', async ({ id, body, x, note }) => { await admin.giveCredit(id, body, x.name); await note('gave wallet money to', 'customer', id, `₹${body.amount}, ${body.reason}`); });
  on('POST', '/api/admin/customers/:id/block', 'block', async ({ id, body, note }) => { await admin.block(id, !!body.blocked); await note(body.blocked ? 'blocked' : 'unblocked', 'customer', id); });
  on('GET', '/api/admin/reviews', 'customers', ({ q }) => admin.reviews(q));
  on('PATCH', '/api/admin/reviews/:id', 'customers', async ({ id, body, note }) => { await admin.hideReview(id, !!body.hidden); await note(body.hidden ? 'hid' : 'showed again', 'review', id); });
  on('GET', '/api/admin/coupons', 'offers', async () => ({ coupons: await admin.coupons.list() }));
  on('POST', '/api/admin/coupons', 'offers', async ({ body, note }) => { const c = await admin.coupons.save(null, body); await note('added', 'coupon', c.id, c.code); return c; });
  on('PUT', '/api/admin/coupons/:id', 'offers', async ({ id, body, note }) => { const c = await admin.coupons.save(id, body); await note('changed', 'coupon', id, c.code); return c; });
  on('GET', '/api/admin/roles', 'staff', () => roles.list());
  on('POST', '/api/admin/roles', 'staff', async ({ x, body, note }) => { const r = await roles.save(null, body, x.role); await note('added a role', 'role', r.name, r.rights.join(', ')); return r; });
  on('PUT', '/api/admin/roles/:name', 'staff', async ({ x, req, body, note }) => { const r = await roles.save(req.params.name, body, x.role); await note('changed a role', 'role', r.name, r.rights.join(', ')); return r; });
  on('DELETE', '/api/admin/roles/:name', 'staff', async ({ req, note }) => { await roles.remove(req.params.name); await note('deleted a role', 'role', req.params.name); });
  on('GET', '/api/admin/system', 'system', async () => ({ version: config.version, process: guard.state(), mongo: { enabled: true, ok: true }, cloudinary: { enabled: cloudinary.enabled, cloudName: cloudinary.config?.cloudName ?? null }, errors: await errors.list(), size: await db.size().then((kb) => (kb > 2048 ? `${Math.round(kb / 1024)} MB` : `${Math.round(kb)} kB`), () => ''), backup: (await db.one('settings', { id: 'backup' }))?.value ?? null }));
  on('POST', '/api/admin/system/done', 'system', async ({ body }) => { await errors.done(String(body.hash ?? '')); });
  on('GET', '/api/admin/staff', 'staff', async () => ({ staff: await admin.staff.list() }));
  on('POST', '/api/admin/staff', 'staff', async ({ body, x, note }) => { const r = await admin.staff.save(null, body, x); await note('added a login', 'staff', r.id, `${r.name} (${r.role})`); return r; });
  on('PUT', '/api/admin/staff/:id', 'staff', async ({ id, body, x, note }) => { const r = await admin.staff.save(id, body, x); await note(body.resetPassword ? 'reset a password' : 'changed a login', 'staff', id, `${r.name} (${r.role})`); return r; });
  on('POST', '/api/admin/uploads', 'office', upload);
  on('GET', '/api/admin/content', 'settings', () => content.all());
  on('PUT', '/api/admin/content', 'settings', async ({ body, note }) => { const c = await content.save(body); await note('changed the apps', 'content', '', Object.keys(body).join(', ')); return c; });
  on('GET', '/api/admin/chats', 'issues', () => chat.list());
  on('GET', '/api/admin/chats/:kind/:id', 'issues', ({ req, id }) => chat.open(req.params.kind, id));
  on('POST', '/api/admin/chats/:kind/:id', 'issues', ({ req, id, x, body }) => chat.answer(req.params.kind, id, x.id, body));
  on('GET', '/api/admin/settings', 'settings', () => settings());
  on('PUT', '/api/admin/settings', 'settings', async ({ body, note }) => { const before = await settings(), r = await admin.saveSettings(body); await note('changed', 'settings', '', '', { before, after: r }); return r; });
  on('GET', '/api/admin/audit', 'audit', ({ q }) => admin.audit(q));
}
