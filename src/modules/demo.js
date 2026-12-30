import fs from 'node:fs';
import { art } from './art.js';
import { defaultSettings } from './settings.js';

const FILE = new URL('../../demo/demo.json', import.meta.url);

/** The numbers of the sample accounts. In production nobody can log in with them, and nobody can really order there. */
export const DEMO_PHONES = new Set((() => { const d = JSON.parse(fs.readFileSync(FILE, 'utf8')); return [...d.restaurants, ...d.riders].map((x) => x.phone); })());

/** Made-up restaurants and riders for showing the apps to somebody. What was added is written down in settings under "demo", so exactly that can be taken out again. */
export function makeDemo({ db, redis, sessions }) {
  const note = async (t) => (await t.one('settings', { id: 'demo' }))?.value;
  /** Also holds the settings, so that only one of two servers goes on. */
  const areasOf = async (t) => (await t.lock('settings', { id: 'platform' })).value.areas ?? defaultSettings.areas;
  const setAreas = (t, list) => t.set('settings', { id: 'platform' }, { 'value.areas': list });

  const read = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const coupon = async (t, made, c, owner) => made.coupons.push((await t.add('coupons', { restaurant_id: owner, code: c.code, title: c.title, type: c.type, value: c.value, max_discount: c.maxDiscount, min_order: c.minOrder, first_order: !!c.firstOrder, per_user: c.perUser ?? 0 })).id);
  async function kitchen(t, made, r) {
    const { id } = await t.add('restaurants', { phone: r.phone, status: 'live', name: r.name, owner_name: 'Demo', image: art(r.image, r.scene), cuisines: r.cuisines, pure_veg: !!r.pureVeg, address: r.address, area: r.area, lat: r.lat, lng: r.lng, fssai: r.fssai, price_for_two: r.priceForTwo, prep_minutes: r.prepMinutes, packing_fee: r.packingFee, open: true, opens: 0, closes: 1440 });
    made.restaurants.push(id);
    const sections = await t.addAll('sections', r.menu.map((s, i) => ({ restaurant_id: id, name: s.section, sort: i })));
    await t.addAll('dishes', r.menu.flatMap((s, i) => s.dishes.map((x, n) => ({ restaurant_id: id, section_id: sections[i].id, name: x.name, about: x.about, image: art(x.image, x.scene), diet: x.diet, price: x.price, options: x.options, star: !!x.star, sort: n }))));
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
      for (const r of d.riders) made.riders.push((await t.add('riders', { phone: r.phone, status: 'live', name: r.name, plate: r.plate, licence: r.licence, lat: r.lat, lng: r.lng })).id);
      await t.add('settings', { id: 'demo', value: made }); return made;
    });
    await redis.forget('settings');
    return done ? `Demo data added: ${done.restaurants.length} restaurants and ${done.riders.length} riders.` : `The demo data is already there. Changes: ${await refresh()}.`;
  }

  /** Brings demo data of an older version up to date: new pictures, places, areas and restaurants. Never over a photo the restaurant uploaded itself. Without demo data it does nothing. */
  async function refresh() {
    const d = read(); let n = 0;
    await db.tx(async (t) => {
      n = 0; await areasOf(t); const m = await note(t); if (!m) return; const moved = m.version !== d.version; if (moved) { n++; await places(t, m, d); }
      for (const r of d.restaurants) {
        const old = await t.one('restaurants', { id: { $in: m.restaurants }, $or: [{ phone: r.phone }, { name: r.name }] }), id = old?.id, mine = (x) => x === '' || x.startsWith('/photos/');
        if (!id) { if (moved && !await t.exists('restaurants', { phone: r.phone })) await kitchen(t, m, r); continue; }
        if (moved) await t.set('restaurants', { id }, { lat: r.lat, lng: r.lng, area: r.area, address: r.address });
        if (moved && r.offer && !await t.exists('coupons', { restaurant_id: id })) await coupon(t, m, r.offer, id);
        const cover = art(r.image, r.scene); if (old.image !== cover && mine(old.image)) n += await t.set('restaurants', { id }, { image: cover });
        const now = await t.list('dishes', { restaurant_id: id }); for (const x of r.menu.flatMap((s) => s.dishes)) { const pic = art(x.image, x.scene), hit = now.filter((y) => y.name === x.name && y.image !== pic && mine(y.image)); if (hit.length) n += await t.set('dishes', { id: { $in: hit.map((y) => y.id) } }, { image: pic }); }
      }
      if (moved) { for (const r of d.riders) await t.set('riders', { phone: r.phone, id: { $in: m.riders }, online: false }, { lat: r.lat, lng: r.lng }); m.version = d.version; await t.set('settings', { id: 'demo' }, { value: m }); }
    });
    if (n) await redis.forget('settings'); return n;
  }

  /** Takes out what add() made and the orders at those restaurants. Everything else stays: a demo rider or coupon that a real order points to is only switched off. */
  async function remove() {
    const gone = await db.tx(async (t) => {
      const areas = await areasOf(t), m = await note(t); if (!m) return null;
      const R = m.restaurants, force = { force: true }, wipe = (col, f) => t.del(col, f, force), O = (await t.list('orders', { restaurant_id: { $in: R } }, { project: { _id: 1 } })).map((o) => o.id); // the only place that may take records out, and only sample ones
      for (const x of ['wallet', 'adjustments', 'notices', 'issues']) await wipe(x, { order_id: { $in: O } }); await wipe('reviews', { id: { $in: O } }); await wipe('orders', { id: { $in: O } });
      const D = [], C = []; for (const i of m.riders) if (!await t.exists('orders', { $or: [{ rider_id: i }, { food_with: i }] })) D.push(i); for (const i of m.coupons) if (!await t.exists('orders', { coupon_id: i })) C.push(i);
      await wipe('chat', { room: { $in: [...O.map((i) => `order:${i}`), ...R.map((i) => `help:partner:${i}`), ...D.map((i) => `help:rider:${i}`)] } }); await wipe('goals_paid', { rider_id: { $in: D } });
      for (const x of ['adjustments', 'payouts']) await wipe(x, { $or: [{ restaurant_id: { $in: R } }, { rider_id: { $in: D } }] });
      await wipe('notices', { $or: [{ kind: 'partner', person_id: { $in: R } }, { kind: 'rider', person_id: { $in: D } }] });
      await wipe('coupons', { $or: [{ id: { $in: C } }, { restaurant_id: { $in: R } }] }); await t.set('coupons', { id: { $in: m.coupons } }, { active: false });
      for (const x of ['favorites', 'dishes', 'sections']) await wipe(x, { restaurant_id: { $in: R } });
      await wipe('restaurants', { id: { $in: R } }); await wipe('riders', { id: { $in: D } });
      await t.set('riders', { id: { $in: m.riders } }, { status: 'paused', online: false, reason: 'Demo rider' });
      await setAreas(t, areas.filter((a) => !m.areas.includes(a.name))); await wipe('settings', { id: 'demo' });
      return { ...m, orders: O.length };
    });
    if (!gone) return 'There is no demo data.';
    await redis.forget('settings'); for (const id of gone.restaurants) await sessions.endAll('partner', id); for (const id of gone.riders) await sessions.endAll('rider', id);
    return `Demo data removed: ${gone.restaurants.length} restaurants, ${gone.riders.length} riders and ${gone.orders} orders.`;
  }
  return { add, remove, refresh };
}
