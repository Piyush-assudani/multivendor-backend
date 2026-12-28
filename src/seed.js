import { hashPassword } from './lib/password.js';
import { defaultSettings } from './modules/settings.js';
import { AREAS, COUPONS, RESTAURANTS, RIDERS } from './seed-data.js';

/** Fills an empty database with the first admin login and the settings. Sample restaurants only where login codes are shown on screen, so never on a real server. */
export async function seedIfEmpty({ db, config }) {
  const hash = await hashPassword(config.adminPassword ?? '');
  return db.tx(async (t) => {
    await t.run('SELECT pg_advisory_xact_lock(727004)');
    if (await t.get("SELECT 1 FROM settings WHERE key = 'platform'")) return false;
    if (!config.adminEmail || (config.adminPassword ?? '').length < 10) throw new Error('Set ADMIN_EMAIL and an ADMIN_PASSWORD of at least 10 characters in server/.env');
    await t.run("INSERT INTO settings (key, value) VALUES ('platform', $1)", { ...defaultSettings, areas: AREAS });
    await t.run("INSERT INTO staff (name, email, password_hash, role) VALUES ('Owner', $1, $2, 'owner')", config.adminEmail, hash);
    if (config.otpMode !== 'dev') return true;
    for (const [i, r] of RESTAURANTS.entries()) {
      const a = AREAS[r.area], { id } = await t.get(`INSERT INTO restaurants (phone, status, name, owner_name, about, image, cuisines, pure_veg, address, area, lat, lng, fssai, price_for_two, prep_minutes, packing_fee, min_order, open, opens, closes, commission_bps, stars, reviews, sold)
        VALUES ($1,'live',$2,'Sample owner','',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,99,true,0,1440,$14,$15,$16,$17) RETURNING id`, `90000002${String(i + 1).padStart(2, '0')}`, r.name, `/photos/dish-${r.image}.webp`, r.cuisines, !!r.veg, `Shop ${i + 3}, Main Road, ${a.name}`, a.name, ...r.at, `100000000000${String(i + 1).padStart(2, '0')}`, r.two, r.prep, r.pack, defaultSettings.commissionBps, r.rate[1], r.rate[0], r.sold);
      for (const [s, [name, dishes]] of Object.entries(r.menu).entries()) {
        const { id: sec } = await t.get('INSERT INTO sections (restaurant_id, name, sort) VALUES ($1,$2,$3) RETURNING id', id, name, s);
        for (const [n, [dish, about, price, pic, diet, options = [], star]] of dishes.entries()) await t.run('INSERT INTO dishes (restaurant_id, section_id, name, about, image, diet, price, options, star, sold, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', id, sec, dish, about, `/photos/dish-${pic}.webp`, diet, price, JSON.stringify(options), !!star, star ? 100 : 10, n);
      }
      if (r.offer) { const [code, title, type, value, max, min] = r.offer; await t.run('INSERT INTO coupons (restaurant_id, code, title, type, value, max_discount, min_order) VALUES ($1,$2,$3,$4,$5,$6,$7)', id, code, title, type, value, max, min); }
    }
    for (const c of COUPONS) await t.run('INSERT INTO coupons (code, title, type, value, max_discount, min_order, first_order, per_user) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', ...c);
    for (const [phone, name, plate, lat, lng] of RIDERS) await t.run("INSERT INTO riders (phone, status, name, plate, licence, lat, lng) VALUES ($1,'live',$2,$3,'SAMPLE0000',$4,$5)", phone, name, plate, lat, lng);
    return true;
  });
}
