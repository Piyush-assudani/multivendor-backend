import fs from 'node:fs';
import { art } from './art.js';
import { defaultSettings } from './settings.js';

const FILE = new URL('../../demo/demo.json', import.meta.url), KEEP = ['orders', 'order_items', 'order_events', 'payouts', 'adjustments', 'wallet', 'restaurants', 'riders'];

/** The numbers of the sample accounts. In production nobody can log in with them, and nobody can really order there. */
export const DEMO_PHONES = new Set((() => { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); return [...d.restaurants, ...d.riders].map((x) => x.phone); })());

/** Made-up restaurants and riders for showing the apps to somebody. What was added is written down in settings under "demo", so exactly that can be taken out again. */
export function makeDemo({ db, redis, sessions }) {
  const note = async (t) => (await t.get("SELECT value FROM settings WHERE key = 'demo'"))?.value;
  const areasOf = async (t) => (await t.get("SELECT value->'areas' a FROM settings WHERE key = 'platform' FOR UPDATE")).a ?? defaultSettings.areas;
  const setAreas = (t, list) => t.run("UPDATE settings SET value = value || jsonb_build_object('areas', $1::jsonb) WHERE key = 'platform'", JSON.stringify(list));

  const read = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const coupon = async (t, made, c, owner) => made.coupons.push((await t.get('INSERT INTO coupons (restaurant_id, code, title, type, value, max_discount, min_order, first_order, per_user) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id', owner, c.code, c.title, c.type, c.value, c.maxDiscount, c.minOrder, !!c.firstOrder, c.perUser ?? 0)).id);
  async function kitchen(t, made, r) {
    const { id } = await t.get(`INSERT INTO restaurants (phone, status, name, owner_name, image, cuisines, pure_veg, address, area, lat, lng, fssai, price_for_two, prep_minutes, packing_fee, min_order, open, opens, closes)
      VALUES ($1,'live',$2,'Demo',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0,true,0,1440) RETURNING id`, r.phone, r.name, art(r.image, r.scene), r.cuisines, r.pureVeg, r.address, r.area, r.lat, r.lng, r.fssai, r.priceForTwo, r.prepMinutes, r.packingFee);
    made.restaurants.push(id);
    for (const [i, s] of r.menu.entries()) {
      const sec = (await t.get('INSERT INTO sections (restaurant_id, name, sort) VALUES ($1,$2,$3) RETURNING id', id, s.section, i)).id;
      for (const [n, x] of s.dishes.entries()) await t.run('INSERT INTO dishes (restaurant_id, section_id, name, about, image, diet, price, options, star, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)', id, sec, x.name, x.about, art(x.image, x.scene), x.diet, x.price, JSON.stringify(x.options), x.star, n);
    }
    if (r.offer) await coupon(t, made, r.offer, id);
  }
  /** The areas of the demo take the place of the ones it brought before. Areas the office wrote stay. */
  async function places(t, made, d) { const areas = (await areasOf(t)).filter((a) => !made.areas.includes(a.name)); made.areas = []; for (const a of d.areas) if (!areas.some((x) => x.name === a.name)) { areas.push(a); made.areas.push(a.name); } await setAreas(t, areas); }

  async function add() {
    const d = read(), done = await db.tx(async (t) => {
      await areasOf(t); if (await note(t)) return null; // the lock on the settings lets only one through
      const made = { at: Date.now(), version: d.version, restaurants: [], riders: [], coupons: [], areas: [] }; await places(t, made, d);
      for (const r of d.restaurants) await kitchen(t, made, r);
      for (const c of d.coupons) await coupon(t, made, c, null);
      for (const r of d.riders) made.riders.push((await t.get("INSERT INTO riders (phone, status, name, plate, licence, lat, lng) VALUES ($1,'live',$2,$3,$4,$5,$6) RETURNING id", r.phone, r.name, r.plate, r.licence, r.lat, r.lng)).id);
      await t.run("INSERT INTO settings (key, value) VALUES ('demo', $1)", made); return made;
    });
    await redis.forget('settings');
    return done ? `Demo data added: ${done.restaurants.length} restaurants and ${done.riders.length} riders.` : `The demo data is already there. Changes: ${await refresh()}.`;
  }

  /** Brings demo data of an older version up to date: new pictures, places, areas and restaurants. Never over a photo the restaurant uploaded itself. Without demo data it does nothing. */
  async function refresh() {
    const d = read(); let n = 0;
    await db.tx(async (t) => {
      await areasOf(t); const m = await note(t); if (!m) return; const moved = m.version !== d.version; if (moved) { n++; await places(t, m, d); }
      for (const r of d.restaurants) {
        const id = (await t.get('SELECT id FROM restaurants WHERE (phone = $1 OR name = $3) AND id = ANY($2::bigint[]) LIMIT 1', r.phone, m.restaurants, r.name))?.id;
        if (!id) { if (moved && !await t.get('SELECT 1 FROM restaurants WHERE phone = $1', r.phone)) await kitchen(t, m, r); continue; }
        if (moved) await t.run('UPDATE restaurants SET lat = $2, lng = $3, area = $4, address = $5 WHERE id = $1', id, r.lat, r.lng, r.area, r.address);
        if (moved && r.offer && !await t.get('SELECT 1 FROM coupons WHERE restaurant_id = $1', id)) await coupon(t, m, r.offer, id);
        n += await t.run("UPDATE restaurants SET image = $2 WHERE id = $1 AND image <> $2 AND (image = '' OR image LIKE '/photos/%')", id, art(r.image, r.scene));
        for (const x of r.menu.flatMap((s) => s.dishes)) n += await t.run("UPDATE dishes SET image = $3 WHERE restaurant_id = $1 AND name = $2 AND image <> $3 AND (image = '' OR image LIKE '/photos/%')", id, x.name, art(x.image, x.scene));
      }
      if (moved) { for (const r of d.riders) await t.run('UPDATE riders SET lat = $2, lng = $3 WHERE phone = $1 AND id = ANY($4::bigint[]) AND NOT online', r.phone, r.lat, r.lng, m.riders); m.version = d.version; await t.run("UPDATE settings SET value = $1 WHERE key = 'demo'", m); }
    });
    if (n) await redis.forget('settings'); return n;
  }

  /** Takes out what add() made and the orders at those restaurants. Everything else stays: a demo rider or coupon that a real order points to is only switched off. */
  async function remove() {
    const gone = await db.tx(async (t) => {
      const areas = await areasOf(t), m = await note(t); if (!m) return null;
      for (const x of KEEP) await t.run(`ALTER TABLE ${x} DISABLE TRIGGER USER`); // back on below; a failure undoes this too
      const R = m.restaurants, O = (await t.all('SELECT id FROM orders WHERE restaurant_id = ANY($1::bigint[])', R)).map((o) => o.id);
      for (const x of ['wallet', 'adjustments', 'notices', 'issues', 'reviews', 'declined', 'order_events', 'order_items']) await t.run(`DELETE FROM ${x} WHERE order_id = ANY($1::bigint[])`, O);
      await t.run('DELETE FROM orders WHERE id = ANY($1::bigint[])', O);
      const D = (await t.all('SELECT id FROM riders d WHERE id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM orders o WHERE d.id IN (o.rider_id, o.food_with))', m.riders)).map((d) => d.id);
      const C = (await t.all('SELECT id FROM coupons c WHERE id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM orders WHERE coupon_id = c.id)', m.coupons)).map((c) => c.id);
      await t.run('DELETE FROM chat WHERE room = ANY($1::text[])', [...O.map((i) => `order:${i}`), ...R.map((i) => `help:partner:${i}`), ...D.map((i) => `help:rider:${i}`)]); await t.run('DELETE FROM goals_paid WHERE rider_id = ANY($1::bigint[])', D);
      await t.run('DELETE FROM adjustments WHERE restaurant_id = ANY($1::bigint[]) OR rider_id = ANY($2::bigint[])', R, D);
      await t.run('DELETE FROM payouts WHERE restaurant_id = ANY($1::bigint[]) OR rider_id = ANY($2::bigint[])', R, D);
      await t.run("DELETE FROM notices WHERE (kind = 'partner' AND person_id = ANY($1::bigint[])) OR (kind = 'rider' AND person_id = ANY($2::bigint[]))", R, D);
      await t.run('DELETE FROM declined WHERE rider_id = ANY($1::bigint[])', D);
      await t.run('DELETE FROM coupons WHERE id = ANY($1::bigint[]) OR restaurant_id = ANY($2::bigint[])', C, R); await t.run('UPDATE coupons SET active = false WHERE id = ANY($1::bigint[])', m.coupons);
      for (const x of ['favorites', 'dishes', 'sections']) await t.run(`DELETE FROM ${x} WHERE restaurant_id = ANY($1::bigint[])`, R);
      await t.run('DELETE FROM restaurants WHERE id = ANY($1::bigint[])', R); await t.run('DELETE FROM riders WHERE id = ANY($1::bigint[])', D);
      await t.run("UPDATE riders SET status = 'paused', online = false, reason = 'Demo rider' WHERE id = ANY($1::bigint[])", m.riders);
      for (const x of KEEP) await t.run(`ALTER TABLE ${x} ENABLE TRIGGER USER`);
      await setAreas(t, areas.filter((a) => !m.areas.includes(a.name))); await t.run("DELETE FROM settings WHERE key = 'demo'");
      return { ...m, orders: O.length };
    });
    if (!gone) return 'There is no demo data.';
    await redis.forget('settings'); for (const id of gone.restaurants) await sessions.endAll('partner', id); for (const id of gone.riders) await sessions.endAll('rider', id);
    return `Demo data removed: ${gone.restaurants.length} restaurants, ${gone.riders.length} riders and ${gone.orders} orders.`;
  }
  return { add, remove, refresh };
}
