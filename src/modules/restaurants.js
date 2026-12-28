import { check, like } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { COUPON_RUNS, deliveryFee, travelMinutes } from './cart.js';
import { spot, upi } from './settings.js';

export const CUISINES = ['North Indian', 'Rajasthani', 'Gujarati', 'South Indian', 'Chinese', 'Biryani', 'Pizza', 'Burgers', 'Rolls', 'Street food', 'Thali', 'Momos', 'Sandwiches', 'Sweets', 'Ice cream', 'Cakes', 'Beverages', 'Healthy'];
const stars = (r) => (r.reviews ? Math.round((r.stars * 10) / r.reviews) / 10 : null);
const time = (v, what) => check.int(v, what, { max: 1440 });

const dishOut = (d) => ({ id: d.id, name: d.name, about: d.about, image: d.image, diet: d.diet, price: d.price, options: d.options, available: d.available, star: d.star, sectionId: d.section_id });
export const couponOut = (c) => ({ id: c.id, restaurantId: c.restaurant_id, code: c.code, title: c.title, type: c.type, value: c.value, maxDiscount: c.max_discount, minOrder: c.min_order, firstOrder: c.first_order, perUser: c.per_user, usageLimit: c.usage_limit, used: c.used, endsAt: c.ends_at, active: c.active });

export async function saveCoupon(db, id, b, restaurantId) {
  const type = check.one(b.type, ['flat', 'percent', 'delivery'], 'Choose the kind of coupon'), code = check.text(b.code, 'a code', { min: 3, max: 20 }).toUpperCase();
  if (!/^[A-Z0-9]+$/.test(code)) bad('A code has only letters and numbers');
  if (restaurantId && type === 'delivery') bad('Free delivery can only be given by the platform');
  const n = (k, name, max = 100000) => check.int(b[k] ?? 0, name, { max }), value = type === 'delivery' ? 0 : check.int(b.value, 'Discount', { min: 1, max: type === 'percent' ? 90 : 5000 }), min = n('minOrder', 'Smallest order');
  if (type === 'flat' && value >= min) bad('The smallest order must be more than the discount');
  const v = [code, check.text(b.title, 'a title', { min: 1, max: 60 }), type, value, n('maxDiscount', 'Highest discount'), min, !!b.firstOrder, n('perUser', 'Uses per customer'), n('usageLimit', 'Uses in all'), b.endsAt ? new Date(check.int(b.endsAt, 'End date', { max: 1e14 })) : null, b.active !== false, restaurantId ?? null];
  try {
    const r = id ? await db.get('UPDATE coupons SET code=$1, title=$2, type=$3, value=$4, max_discount=$5, min_order=$6, first_order=$7, per_user=$8, usage_limit=$9, ends_at=$10, active=$11 WHERE id=$13 AND restaurant_id IS NOT DISTINCT FROM $12 RETURNING *', ...v, id)
      : await db.get('INSERT INTO coupons (code, title, type, value, max_discount, min_order, first_order, per_user, usage_limit, ends_at, active, restaurant_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *', ...v);
    return couponOut(r ?? missing());
  } catch (e) { if (e.code === '23505') bad(`${code} already exists`); throw e; }
}

export function makeRestaurants({ db, redis, settings }) {
  const card = (r, s) => ({
    id: r.id, name: r.name, image: r.image, cuisines: r.cuisines, area: r.area, pureVeg: r.pure_veg, priceForTwo: r.price_for_two, rating: stars(r), reviews: r.reviews, isNew: !r.reviews, open: s.open && r.now_open, opens: r.opens, minOrder: r.min_order,
    metres: r.metres, minutes: r.prep_minutes + travelMinutes(r.metres), delivery: deliveryFee(s, r.metres), offer: r.offer ?? '',
  });
  // the best running offer of the restaurant itself, else none
  const CARDS = `SELECT r.*, is_open(r) now_open, metres($1, $2, r.lat, r.lng) metres, (SELECT c.title FROM coupons c WHERE c.restaurant_id = r.id AND ${COUPON_RUNS} ORDER BY c.value DESC LIMIT 1) offer FROM restaurants r WHERE r.status = 'live' AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.deleted_at IS NULL)`;

  /** Restaurants that deliver to this place. Open ones always come first. */
  async function list(q) {
    const s = await settings(), at = place(q), term = check.text(q.q, 'Search', { max: 60 }), p = [at.lat, at.lng, s.maxKm * 1000], where = ['metres <= $3'];
    const add = (sql, v) => { p.push(v); where.push(sql.replaceAll('?', `$${p.length}`)); };
    if (q.cuisine) add('? = ANY(cuisines)', String(q.cuisine).slice(0, 40));
    if (q.veg === '1') where.push('pure_veg');
    if (q.rating === '1') where.push('reviews > 0 AND stars >= 4 * reviews');
    if (q.offers === '1') where.push('offer IS NOT NULL');
    if (q.fast === '1') where.push('prep_minutes + metres * 0.0035 + 5 <= 30');
    if (term) add("(name ILIKE ? OR array_to_string(cuisines, ' ') ILIKE ? OR EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = x.id AND d.deleted_at IS NULL AND d.name ILIKE ?))", like(term));
    const sort = { rating: 'stars::real / GREATEST(1, reviews) DESC', time: 'prep_minutes + metres * 0.0035', cost: 'price_for_two', cost_desc: 'price_for_two DESC', near: 'metres' }[q.sort] ?? 'sold DESC', page = check.num(q.page, 1, { min: 1, max: 100 });
    const rows = await db.all(`SELECT *, count(*) OVER () total FROM (${CARDS}) x WHERE ${where.join(' AND ')} ORDER BY now_open DESC, ${sort}, id LIMIT 20 OFFSET ${(page - 1) * 20}`, ...p);
    return { restaurants: rows.map((r) => card(r, s)), total: rows[0]?.total ?? 0, page };
  }
  const place = (q) => { const lat = Number(q.lat), lng = Number(q.lng); return q.lat == null || q.lat === '' ? bad('Choose where the food should go') : spot({ lat, lng }); };

  async function home(q) {
    const s = await settings(), at = place(q);
    const [all, cuisines, coupons] = await Promise.all([list(q), db.all(`SELECT c name, count(*) n FROM (${CARDS}) x, unnest(cuisines) c WHERE metres <= $3 GROUP BY 1 ORDER BY 2 DESC, 1`, at.lat, at.lng, s.maxKm * 1000), db.all(`SELECT * FROM coupons WHERE restaurant_id IS NULL AND ${COUPON_RUNS} ORDER BY min_order, id LIMIT 10`)]);
    return { ...all, cuisines: cuisines.map((c) => c.name), coupons: coupons.map(couponOut) };
  }

  /** Dishes by name, from places that deliver here. */
  async function search(q) {
    const s = await settings(), at = place(q), term = check.text(q.q, 'Search', { max: 60 });
    if (term.length < 2) return { restaurants: [], dishes: [] };
    const [{ restaurants }, dishes] = await Promise.all([list(q), db.all(`SELECT d.*, x.name restaurant, x.now_open, x.metres, x.prep_minutes, x.stars, x.reviews FROM (${CARDS}) x JOIN dishes d ON d.restaurant_id = x.id WHERE x.metres <= $3 AND d.deleted_at IS NULL AND d.available AND d.name ILIKE $4 ${q.veg === '1' ? "AND d.diet = 'veg'" : ''} ORDER BY x.now_open DESC, d.sold DESC, d.id LIMIT 30`, at.lat, at.lng, s.maxKm * 1000, like(term))]);
    return { restaurants, dishes: dishes.map((d) => ({ ...dishOut(d), restaurantId: d.restaurant_id, restaurant: d.restaurant, open: s.open && d.now_open, rating: stars(d), minutes: d.prep_minutes + travelMinutes(d.metres) })) };
  }

  const menu = async (id) => {
    const [sections, dishes] = await Promise.all([db.all('SELECT id, name, sort FROM sections WHERE restaurant_id = $1 ORDER BY sort, id', id), db.all('SELECT * FROM dishes WHERE restaurant_id = $1 AND deleted_at IS NULL ORDER BY sort, id', id)]);
    return sections.map((s) => ({ id: s.id, name: s.name, dishes: dishes.filter((d) => d.section_id === s.id).map(dishOut) }));
  };
  async function detail(id, q) {
    const s = await settings(), at = place(q), r = await db.get(`${CARDS} AND r.id = $3`, at.lat, at.lng, id) ?? missing('This restaurant is not on the app any more');
    const [sections, coupons, reviews] = await Promise.all([menu(id), db.all(`SELECT * FROM coupons WHERE (restaurant_id = $1 OR restaurant_id IS NULL) AND ${COUPON_RUNS} ORDER BY restaurant_id NULLS LAST, min_order LIMIT 10`, id), db.all("SELECT v.stars, v.text, v.reply, v.at, COALESCE(NULLIF(split_part(u.name, ' ', 1), ''), 'Customer') who FROM reviews v JOIN users u ON u.id = v.user_id WHERE v.restaurant_id = $1 AND NOT v.hidden AND v.text <> '' ORDER BY v.at DESC LIMIT 20", id)]);
    return { ...card(r, s), about: r.about, address: r.address, fssai: r.fssai, closes: r.closes, tooFar: r.metres > s.maxKm * 1000, sections: sections.filter((x) => x.dishes.length), coupons: coupons.map(couponOut), said: reviews };
  }

  // ------- the restaurant's own side -------
  const mine = async (id) => {
    const r = await db.get('SELECT r.*, is_open(r) now_open FROM restaurants r WHERE id = $1', id) ?? missing(), s = await settings();
    return { id: r.id, phone: r.phone, status: r.status, reason: r.reason, name: r.name, ownerName: r.owner_name, about: r.about, image: r.image, cuisines: r.cuisines, pureVeg: r.pure_veg, address: r.address, area: r.area, lat: r.lat, lng: r.lng, fssai: r.fssai, gstin: r.gstin, upi: r.upi, priceForTwo: r.price_for_two, prepMinutes: r.prep_minutes, minOrder: r.min_order, packingFee: r.packing_fee, open: r.open, nowOpen: r.now_open, pausedUntil: r.paused_until, opens: r.opens, closes: r.closes, commission: r.commission_bps / 100, rating: stars(r), reviews: r.reviews, acceptMinutes: s.acceptMinutes, areas: s.areas, allCuisines: CUISINES, platformOpen: s.open };
  };
  /** What a restaurant may write about itself. Name, licence and place are checked by the office, so a live restaurant cannot change them alone. */
  async function saveMine(id, b, { office = false } = {}) {
    const r = await db.get('SELECT * FROM restaurants WHERE id = $1', id) ?? missing(), first = office || ['draft', 'rejected', 'pending'].includes(r.status);
    const cuisines = (Array.isArray(b.cuisines) ? b.cuisines : []).filter((c) => CUISINES.includes(c)).slice(0, 5);
    if (!cuisines.length) bad('Choose at least one kind of food');
    const set = {
      about: check.text(b.about, 'About', { max: 200 }), image: check.image(b.image), cuisines, pure_veg: !!b.pureVeg, upi: upi(b.upi), price_for_two: check.int(b.priceForTwo, 'Price for two', { min: 20, max: 20000 }), prep_minutes: check.int(b.prepMinutes, 'Cooking time', { min: 5, max: 120 }),
      min_order: check.int(b.minOrder ?? 0, 'Smallest order', { max: 2000 }), packing_fee: check.int(b.packingFee ?? 0, 'Packing charge', { max: 200 }), opens: time(b.opens, 'Opening time'), closes: time(b.closes, 'Closing time'),
    };
    if (set.opens === set.closes) bad('Opening and closing time cannot be the same');
    if (set.pure_veg && await db.get("SELECT 1 FROM dishes WHERE restaurant_id = $1 AND deleted_at IS NULL AND diet <> 'veg'", id)) bad('There are egg or non-veg dishes on the menu, so it cannot be pure veg');
    if (first) {
      const at = spot(b), fssai = check.text(b.fssai, 'FSSAI number', { max: 14 }), gstin = check.text(b.gstin, 'GSTIN', { max: 15 }).toUpperCase();
      if (!/^\d{14}$/.test(fssai)) bad('The FSSAI number has 14 digits');
      if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(gstin)) bad('That GSTIN does not look right');
      Object.assign(set, { name: check.text(b.name, 'the name of the restaurant', { min: 2, max: 60 }), owner_name: check.text(b.ownerName, 'your name', { min: 2, max: 60 }), address: check.text(b.address, 'the address', { min: 5, max: 160 }), area: check.text(b.area, 'the area', { min: 2, max: 60 }), fssai, gstin, ...at });
      if (!office) Object.assign(set, { status: 'pending', reason: '' });
    }
    const keys = Object.keys(set);
    await db.run(`UPDATE restaurants SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, id, ...Object.values(set));
    return mine(id);
  }
  async function setOpen(id, b) {
    const pause = check.int(b.pauseMinutes ?? 0, 'Pause', { max: 720 });
    if (!(await db.run("UPDATE restaurants SET open = $2, paused_until = CASE WHEN $3::int > 0 THEN now() + $3::int * interval '1 minute' END WHERE id = $1 AND status = 'live'", id, !!b.open, pause))) throw new ApiError(409, 'Your restaurant is not live yet');
    return mine(id);
  }

  async function saveSection(id, sectionId, b) {
    const name = check.text(b.name, 'a name', { min: 1, max: 40 });
    try {
      const r = sectionId ? await db.get('UPDATE sections SET name = $3 WHERE id = $2 AND restaurant_id = $1 RETURNING id, name', id, sectionId, name) : await db.get('INSERT INTO sections (restaurant_id, name, sort) VALUES ($1, $2, (SELECT COALESCE(max(sort), 0) + 1 FROM sections WHERE restaurant_id = $1)) RETURNING id, name', id, name);
      return r ?? missing();
    } catch (e) { if (e.code === '23505') bad(`${name} is already there`); throw e; }
  }
  /** The menu order: every section once, from top to bottom. */
  const sortSections = async (id, b) => { await db.run('UPDATE sections s SET sort = x.n FROM unnest($2::bigint[]) WITH ORDINALITY x(id, n) WHERE s.id = x.id AND s.restaurant_id = $1', id, check.ids(b.ids, 'sections', 100)); return { sections: await menu(id) }; };
  async function removeSection(id, sectionId) {
    if (await db.get('SELECT 1 FROM dishes WHERE section_id = $1 AND deleted_at IS NULL', sectionId)) bad('Move or delete its dishes first');
    // deleted dishes stay behind for old orders, so they move to another section
    await db.tx(async (t) => {
      const other = await t.get('SELECT id FROM sections WHERE restaurant_id = $1 AND id <> $2 LIMIT 1', id, sectionId);
      if (await t.get('SELECT 1 FROM dishes WHERE section_id = $1', sectionId)) { if (!other) bad('Keep at least one section'); await t.run('UPDATE dishes SET section_id = $2 WHERE section_id = $1 AND restaurant_id = $3', sectionId, other.id, id); }
      if (!(await t.run('DELETE FROM sections WHERE id = $1 AND restaurant_id = $2', sectionId, id))) missing();
    });
  }

  function readOptions(v) {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > 8) bad('At most 8 groups of choices');
    const groups = v.map((g) => {
      const items = (Array.isArray(g?.items) ? g.items : []).map((i) => ({ name: check.text(i?.name, 'the name of the choice', { min: 1, max: 60 }), price: check.int(i.price ?? 0, 'Extra price', { max: 5000 }) }));
      if (!items.length || items.length > 25) bad('Each group needs 1 to 25 choices');
      if (new Set(items.map((i) => i.name)).size < items.length) bad('Two choices in one group have the same name');
      const max = check.int(g.max, 'Most choices', { min: 1, max: items.length }), min = check.int(g.min ?? 0, 'Fewest choices', { max });
      return { name: check.text(g.name, 'the name of the group', { min: 1, max: 60 }), min, max, items };
    });
    if (new Set(groups.map((g) => g.name)).size < groups.length) bad('Two groups have the same name');
    return groups;
  }
  async function saveDish(id, dishId, b) {
    const r = await db.get('SELECT pure_veg FROM restaurants WHERE id = $1', id), diet = check.one(b.diet, ['veg', 'egg', 'nonveg'], 'Choose veg, egg or non-veg');
    if (r.pure_veg && diet !== 'veg') bad('Your restaurant is marked pure veg');
    if (!(await db.get('SELECT 1 FROM sections WHERE id = $1 AND restaurant_id = $2', check.id(b.sectionId, 'Section'), id))) bad('Choose a section of your menu');
    const v = [id, b.sectionId, check.text(b.name, 'the name of the dish', { min: 2, max: 80 }), check.text(b.about, 'Description', { max: 300 }), check.image(b.image), diet, check.int(b.price, 'Price', { min: 1, max: 20000 }), JSON.stringify(readOptions(b.options)), b.available !== false, !!b.star];
    return dishOut((dishId ? await db.get('UPDATE dishes SET section_id=$2, name=$3, about=$4, image=$5, diet=$6, price=$7, options=$8, available=$9, star=$10 WHERE restaurant_id=$1 AND id=$11 AND deleted_at IS NULL RETURNING *', ...v, dishId)
      : await db.get('INSERT INTO dishes (restaurant_id, section_id, name, about, image, diet, price, options, available, star) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *', ...v)) ?? missing());
  }
  const setAvailable = async (id, dishId, on) => dishOut(await db.get('UPDATE dishes SET available = $3 WHERE id = $2 AND restaurant_id = $1 AND deleted_at IS NULL RETURNING *', id, dishId, !!on) ?? missing());
  const removeDish = async (id, dishId) => { if (!(await db.run('UPDATE dishes SET deleted_at = now() WHERE id = $2 AND restaurant_id = $1 AND deleted_at IS NULL', id, dishId))) missing(); };

  return { list, home, search, detail, menu, mine, saveMine, setOpen, saveSection, sortSections, removeSection, saveDish, setAvailable, removeDish };
}
