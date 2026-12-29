import { check } from '../lib/check.js';
import { ApiError, missing } from '../lib/errors.js';
import { spot, upi } from '../modules/settings.js';

/** The rider side of the partner app. */
export default function ({ growth, auth, removePaper, app, on, db, redis, sessions, live, settings, orders, money, stepped, notices, why, ownPaper }) {
  const BUSY = "rider_id = $1 AND status IN ('accepted','ready','picked')";
  const rider = async (id) => {
    const d = await db.get('SELECT * FROM riders WHERE id = $1', id) ?? missing(), s = await settings(), now = await db.get(`SELECT id FROM orders WHERE ${BUSY}`, id);
    return { id: d.id, phone: d.phone, status: d.status, reason: d.reason, name: d.name, vehicle: d.vehicle, plate: d.plate, licence: d.licence, upi: d.upi, online: d.online, rating: d.reviews ? Math.round((d.stars * 10) / d.reviews) / 10 : null, cash: await orders.cashOf(db, id), cashLimit: s.riderCashLimit, shopUpi: s.upiId, appName: s.appName, supportPhone: s.supportPhone, upiOn: s.payments.includes('upi_on_delivery') && !!s.upiId, paper: d.paper, areas: s.areas, order: now ? await orders.read(now.id, 'rider') : null };
  };
  on('GET', '/api/rider/me', 'rider', async ({ x }) => { await sessions.keep(x.hash, 60 * 86400); return rider(x.id); });
  on('PUT', '/api/rider/me', 'rider', async ({ x, body }) => {
    const d = await db.get('SELECT status FROM riders WHERE id = $1', x.id), pay = upi(body.upi);
    if (['live', 'paused'].includes(d.status)) await db.run("UPDATE riders SET upi = $2, upi_changed_at = CASE WHEN upi <> '' AND upi <> $2 THEN now() ELSE upi_changed_at END WHERE id = $1", x.id, pay);
    else {
      const vehicle = check.one(body.vehicle, ['Bike', 'Scooter', 'Electric', 'Cycle'], 'Choose your vehicle'), motor = !['Cycle', 'Electric'].includes(vehicle), name = check.text(body.name, 'your name', { min: 2, max: 60 });
      await db.run("UPDATE riders SET name=$2, vehicle=$3, plate=$4, licence=$5, upi=$6, paper=$7, status='pending', reason='' WHERE id=$1", x.id, name, vehicle, check.text(body.plate, 'the number of the vehicle', { min: motor ? 4 : 0, max: 15 }).toUpperCase(), check.text(body.licence, 'your driving licence number', { min: motor ? 8 : 0, max: 20 }).toUpperCase(), pay, check.paper(body.paper));
      live.staff('applied', { kind: 'rider', name });
    }
    return rider(x.id);
  });
  on('DELETE', '/api/rider/me', 'rider', async ({ x }) => {
    const paper = await db.tx(async (t) => {
      const d = await t.get('SELECT * FROM riders WHERE id = $1 FOR UPDATE', x.id);
      if (await t.get(`SELECT 1 FROM orders WHERE ${BUSY}`, x.id)) throw new ApiError(409, 'Finish your order first');
      if ((await money.statement('rider', x.id)).due.amount) throw new ApiError(409, 'Settle your money with the office first');
      await t.run("UPDATE riders SET phone = 'deleted-' || id, name = 'Former rider', plate = '', licence = '', upi = '', paper = '', lat = NULL, lng = NULL, online = false, status = 'paused', reason = 'Account deleted' WHERE id = $1", x.id);
      await t.run("DELETE FROM notices WHERE kind = 'rider' AND person_id = $1", x.id); await t.run("DELETE FROM chat WHERE room = $1 OR (kind = 'rider' AND person_id = $2)", `help:rider:${x.id}`, x.id);
      return d.paper;
    });
    await removePaper(paper); await auth.kick('rider', x.id);
  });
  on('POST', '/api/rider/online', 'rider', async ({ x, body }) => {
    if (body.online) { const at = spot(body); if (!(await db.run("UPDATE riders SET online = true, lat = $2, lng = $3, seen_at = now() WHERE id = $1 AND status = 'live'", x.id, at.lat, at.lng))) throw new ApiError(409, 'Your account is not approved yet'); } else { if (await db.get(`SELECT 1 FROM orders WHERE ${BUSY}`, x.id)) throw new ApiError(409, 'Finish your order first'); await db.run('UPDATE riders SET online = false WHERE id = $1', x.id); }
    return rider(x.id);
  });
  on('POST', '/api/rider/spot', 'rider', async ({ x, body }) => {
    await redis.limit(`spot:${x.id}`, 40, 60_000);
    const at = spot(body); await db.run('UPDATE riders SET lat = $2, lng = $3, seen_at = now() WHERE id = $1', x.id, at.lat, at.lng);
    const o = await db.get(`SELECT id, user_id FROM orders WHERE ${BUSY}`, x.id);
    if (o) live.to('customer', o.user_id, 'rider', { id: o.id, ...at });
  });
  on('GET', '/api/rider/offers', 'rider', async ({ x }) => ({ offers: await orders.offers(x.id) }));
  on('POST', '/api/rider/orders/:id/accept', 'rider', stepped(({ x, id }) => orders.assign(id, x.id)));
  on('POST', '/api/rider/orders/:id/decline', 'rider', async ({ x, id }) => { await db.run('INSERT INTO declined (order_id, rider_id) SELECT id, $2 FROM orders WHERE id = $1 ON CONFLICT DO NOTHING', id, x.id); });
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
