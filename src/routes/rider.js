import { check } from '../lib/check.js';
import { ApiError, missing } from '../lib/errors.js';
import { BUSY } from '../modules/orders.js';
import { spot, upi } from '../modules/settings.js';

/** The rider side of the partner app. */
export default function ({ growth, auth, removePaper, app, on, db, redis, sessions, live, settings, orders, money, stepped, notices, why, ownPaper }) {
  const busy = (id) => ({ rider_id: id, status: { $in: BUSY } });
  const rider = async (id) => {
    const d = await db.one('riders', { id }) ?? missing(), s = await settings(), now = await db.one('orders', busy(id), { project: { _id: 1 } });
    return { id: d.id, phone: d.phone, status: d.status, reason: d.reason, name: d.name, vehicle: d.vehicle, plate: d.plate, licence: d.licence, upi: d.upi, online: d.online, rating: d.reviews ? Math.round((d.stars * 10) / d.reviews) / 10 : null, cash: await orders.cashOf(db, id), cashLimit: s.riderCashLimit, shopUpi: s.upiId, appName: s.appName, supportPhone: s.supportPhone, upiOn: s.payments.includes('upi_on_delivery') && !!s.upiId, paper: d.paper, areas: s.areas, order: now ? await orders.read(now.id, 'rider') : null };
  };
  on('GET', '/api/rider/me', 'rider', async ({ x }) => { await sessions.keep(x.hash, 60 * 86400); return rider(x.id); });
  on('PUT', '/api/rider/me', 'rider', async ({ x, body }) => {
    const d = await db.one('riders', { id: x.id }) ?? missing(), pay = upi(body.upi);
    if (['live', 'paused'].includes(d.status)) await db.set('riders', { id: x.id }, { upi: pay, ...(d.upi !== '' && d.upi !== pay ? { upi_changed_at: Date.now() } : {}) });
    else {
      const vehicle = check.one(body.vehicle, ['Bike', 'Scooter', 'Electric', 'Cycle'], 'Choose your vehicle'), motor = !['Cycle', 'Electric'].includes(vehicle), name = check.text(body.name, 'your name', { min: 2, max: 60 });
      await db.set('riders', { id: x.id }, { name, vehicle, plate: check.text(body.plate, 'the number of the vehicle', { min: motor ? 4 : 0, max: 15 }).toUpperCase(), licence: check.text(body.licence, 'your driving licence number', { min: motor ? 8 : 0, max: 20 }).toUpperCase(), upi: pay, paper: check.paper(body.paper), status: 'pending', reason: '' });
      live.staff('applied', { kind: 'rider', name });
    }
    return rider(x.id);
  });
  on('DELETE', '/api/rider/me', 'rider', async ({ x }) => {
    const paper = await db.tx(async (t) => {
      const d = await t.lock('riders', { id: x.id }) ?? missing();
      if (await t.exists('orders', busy(x.id))) throw new ApiError(409, 'Finish your order first');
      if (await t.exists('orders', { rider_id: x.id, status: 'delivered', rider_payout: null }) || await t.exists('orders', { rider_id: x.id, upi_state: 'open' }) || await t.exists('adjustments', { rider_id: x.id, payout_id: null })) throw new ApiError(409, 'Settle your money with the office first');
      await t.set('riders', { id: x.id }, { phone: `deleted-${x.id}`, name: 'Former rider', plate: '', licence: '', upi: '', paper: '', lat: null, lng: null, online: false, status: 'paused', reason: 'Account deleted' });
      await t.del('notices', { kind: 'rider', person_id: x.id }); await t.del('chat', { $or: [{ room: `help:rider:${x.id}` }, { kind: 'rider', person_id: x.id }] });
      return d.paper;
    });
    await removePaper(paper); await auth.kick('rider', x.id);
  });
  on('POST', '/api/rider/online', 'rider', async ({ x, body }) => {
    if (body.online) { const at = spot(body); if (!(await db.set('riders', { id: x.id, status: 'live' }, { online: true, ...at, seen_at: Date.now() }))) throw new ApiError(409, 'Your account is not approved yet'); } else { if (await db.exists('orders', busy(x.id))) throw new ApiError(409, 'Finish your order first'); await db.set('riders', { id: x.id }, { online: false }); }
    return rider(x.id);
  });
  on('POST', '/api/rider/spot', 'rider', async ({ x, body }) => {
    await redis.limit(`spot:${x.id}`, 40, 60_000);
    const at = spot(body); await db.set('riders', { id: x.id }, { ...at, seen_at: Date.now() });
    const o = await db.one('orders', busy(x.id), { project: { user_id: 1 } });
    if (o) live.to('customer', o.user_id, 'rider', { id: o.id, ...at });
  });
  on('GET', '/api/rider/offers', 'rider', async ({ x }) => ({ offers: await orders.offers(x.id) }));
  on('POST', '/api/rider/orders/:id/accept', 'rider', stepped(({ x, id }) => orders.assign(id, x.id)));
  on('POST', '/api/rider/orders/:id/decline', 'rider', async ({ x, id }) => { await db.set('orders', { id }, { $addToSet: { declined: x.id } }); });
  on('POST', '/api/rider/orders/:id/picked', 'rider', stepped(({ x, id }) => orders.pick(x.id, id)));
  on('POST', '/api/rider/orders/:id/delivered', 'rider', stepped(({ x, id, body }) => orders.deliver(x.id, id, body)));
  on('POST', '/api/rider/papers', 'rider', ownPaper);
  on('POST', '/api/rider/orders/:id/release', 'rider', async ({ x, id, body }) => { await orders.release(x.id, id, why(body)); });
  on('POST', '/api/rider/orders/:id/problem', 'rider', stepped(({ x, id, body }) => orders.problem(x.id, id, why(body))));
  on('POST', '/api/rider/orders/:id/collected', 'rider', stepped(({ x, id }) => orders.collected(x.id, id)));
  on('GET', '/api/rider/notices', 'rider', notices('rider', 'riders'));
  on('GET', '/api/rider/today', 'rider', ({ x }) => growth.today(x.id));
  on('GET', '/api/rider/money', 'rider', ({ x }) => money.statement('rider', x.id));
}
