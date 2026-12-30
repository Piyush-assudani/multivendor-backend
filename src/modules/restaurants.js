import fs from 'node:fs';
import path from 'node:path';
import { check, like } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { COUPON_RUNS, deliveryFee, travelMinutes } from './cart.js';
import { cuisineArt } from './art.js';
import { makeFind, rankSql } from './find.js';
import { moment } from './words.js';
import { spot, upi } from './settings.js';

export const CUISINES = ['North Indian', 'Rajasthani', 'Gujarati', 'South Indian', 'Chinese', 'Biryani', 'Pizza', 'Burgers', 'Rolls', 'Street food', 'Thali', 'Momos', 'Sandwiches', 'Sweets', 'Ice cream', 'Cakes', 'Beverages', 'Healthy'];
const stars = (r) => (r.reviews ? Math.round((r.stars * 10) / r.reviews) / 10 : null);
const time = (v, what) => check.int(v, what, { max: 1440 });

const dishOut = (d) => ({ id: d.id, name: d.name, about: d.about, image: d.image, diet: d.diet, price: d.price, options: d.options, available: d.available, backAt: d.back_at, star: d.star, sectionId: d.section_id });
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

/** Veg people choose: 1 only from pure veg kitchens, 2 veg dishes of every kitchen. */
const VEG_THERE = "EXISTS (SELECT 1 FROM dishes v WHERE v.restaurant_id = x.id AND v.deleted_at IS NULL AND v.diet = 'veg')", veg = (q) => (q.veg === '1' ? "AND d.diet = 'veg' AND x.pure_veg" : q.veg === '2' ? "AND d.diet = 'veg'" : '');

export function makeRestaurants({ config, db, redis, settings, live, content }) {
  const card = (r, s) => ({
    id: r.id, name: r.name, image: r.image, cuisines: r.cuisines, area: r.area, pureVeg: r.pure_veg, priceForTwo: r.price_for_two, rating: stars(r), reviews: r.reviews, isNew: !r.reviews, open: s.open && r.now_open, opens: r.opens, closes: r.closes, pausedUntil: r.paused_until > Date.now() ? r.paused_until : null, shut: !r.open || !s.open, offDays: r.off_days, minOrder: r.min_order,
    metres: r.metres, minutes: r.prep_minutes + r.rush + travelMinutes(r.metres), delivery: deliveryFee(s, r.metres), offer: r.offer ?? '', tag: r.sold >= 100 ? `${Math.floor(r.sold / 100) * 100}+ orders so far` : '',
  });
  // the best running offer of the restaurant itself, else none
  const CARDS = `SELECT r.*, rush(r) rush, is_open(r) now_open, metres($1, $2, r.lat, r.lng) metres, (SELECT c.title FROM coupons c WHERE c.restaurant_id = r.id AND ${COUPON_RUNS} ORDER BY c.value DESC LIMIT 1) offer FROM restaurants r WHERE r.status = 'live' AND r.lat BETWEEN $1 - 0.3 AND $1 + 0.3 AND r.lng BETWEEN $2 - 0.3 AND $2 + 0.3 AND EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = r.id AND d.deleted_at IS NULL)`;

  /** Lists are the same for everybody in the same street, so one answer serves them all for some seconds. The bill always asks the database. */
  const near = (q) => { const at = place(q), r = (n) => Math.round(n * 1000) / 1000; return { ...q, lat: r(at.lat), lng: r(at.lng) }; };
  const quick = (name, q, fn) => (config.cacheSeconds ? redis.cached(`${name}:${JSON.stringify(['lat', 'lng', 'q', 'cuisine', 'veg', 'rating', 'offers', 'fast', 'cheap', 'sort', 'page', 'max'].map((k) => String(q[k] ?? '').slice(0, 60)))}`, config.cacheSeconds, fn) : fn());

  /** Restaurants that deliver to this place. Open ones always come first. */
  const list = async (raw) => { const q = near(raw); return quick('list', q, () => listNow(q)); };
  async function listNow(q, loose = false) {
    const s = await settings(), at = place(q), term = check.text(q.q, 'Search', { max: 60 }), p = [at.lat, at.lng, s.maxKm * 1000], where = ['metres <= $3'];
    const add = (sql, v) => { p.push(v); where.push(sql.replaceAll('?', `$${p.length}`)); };
    if (q.cuisine) add('? = ANY(cuisines)', String(q.cuisine).slice(0, 40));
    if (q.veg === '1') where.push('pure_veg'); if (q.veg === '2') where.push(VEG_THERE);
    if (q.rating === '1') where.push('reviews > 0 AND stars >= 4 * reviews');
    if (q.offers === '1') where.push('offer IS NOT NULL');
    if (q.cheap === '1') where.push('price_for_two <= 300');
    if (q.fast === '1') where.push('prep_minutes + rush + metres * 0.0035 + 5 <= 30');
    for (const w of words(term)) add(`(${fits("name || ' ' || array_to_string(cuisines, ' ')", w, loose)} OR EXISTS (SELECT 1 FROM dishes d WHERE d.restaurant_id = x.id AND d.deleted_at IS NULL AND ${fits('d.name', w, loose)}))`, w);
    // a place that is called this, or cooks this, comes before one that has it somewhere on the menu
    let best = ''; if (term && !loose) { p.push(like(term)); best = `(name ILIKE $${p.length} OR array_to_string(cuisines, ' ') ILIKE $${p.length}) DESC, `; }
    const sort = { rating: 'stars::real / GREATEST(1, reviews) DESC', time: 'prep_minutes + rush + metres * 0.0035', cost: 'price_for_two', cost_desc: 'price_for_two DESC', near: 'metres' }, order = typeof q.sort === 'string' && Object.hasOwn(sort, q.sort) ? sort[q.sort] : `${rankSql((await content.all()).ranking)} DESC`, page = check.num(q.page, 1, { min: 1, max: 100 });
    const rows = await db.all(`SELECT *, count(*) OVER () total FROM (${CARDS}) x WHERE ${where.join(' AND ')} ORDER BY now_open DESC, ${best}${order}, id LIMIT 20 OFFSET ${(page - 1) * 20}`, ...p);
    if (term && !rows.length && !loose && page === 1) return listNow(q, true);
    return { restaurants: rows.map((r) => card(r, s)), total: rows[0]?.total ?? 0, page };
  }
  /** Every word has to be there. Only when that finds nothing is a slip of the finger forgiven: "briyani" finds biryani. */
  const words = (term) => term.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1).slice(0, 5);
  const fits = (text, w, loose) => (loose && w.length > 3 ? `(${text} ILIKE '%' || ? || '%' OR word_similarity(?, ${text}) >= 0.35)` : `${text} ILIKE '%' || ? || '%'`);
  const place = (q) => { const lat = Number(q.lat), lng = Number(q.lng); return q.lat == null || q.lat === '' ? bad('Choose where the food should go') : spot({ lat, lng }); };

  async function home(raw, userId) {
    const q = near(raw), all = await quick('home', q, () => homeNow(q)); if (!userId) return all;
    const [old, h, w] = await Promise.all([db.get(ORDERED, userId), find.history(userId), content.all()]), list = all.restaurants.map((r, i) => {
      const times = h.places[r.id] ?? 0, same = r.cuisines.some((c) => h.kinds.includes(c));
      return [r.open, -i + w.ranking.own * (Math.min(times, 4) * .5 + (same ? .6 : 0)), times ? { ...r, tag: times === 1 ? 'You ordered here before' : `You ordered here ${times} times` } : r]; // each point of "own" lifts it by some places
    });
    return { ...all, restaurants: raw.sort ? all.restaurants : list.sort((a, b) => b[0] - a[0] || b[1] - a[1]).map((x) => x[2]), coupons: all.coupons.filter((c) => !(old && c.firstOrder)), forYou: await forYou(q, h) };
  }
  /** Dishes of the kinds this person likes, from kitchens they do not know yet. */
  async function forYou(q, h) {
    if (!h.kinds.length) return [];
    const s = await settings(), at = place(q);
    return (await db.all(`SELECT * FROM (SELECT d.*, x.name restaurant, x.now_open, x.metres, x.prep_minutes, x.rush, x.stars, x.reviews, row_number() OVER (PARTITION BY x.id ORDER BY d.star DESC, d.sold DESC, d.id) nth FROM (${CARDS}) x JOIN dishes d ON d.restaurant_id = x.id WHERE x.metres <= $3 AND x.now_open AND x.cuisines && $4 AND NOT (x.id = ANY($5::bigint[])) AND d.deleted_at IS NULL AND d.available ${veg(q)}) y WHERE nth <= 2 ORDER BY image = '', nth, sold DESC, id LIMIT 10`, at.lat, at.lng, s.maxKm * 1000, h.kinds, Object.keys(h.places).map(Number))).map((d) => dishCard(d, s));
  }
  const ORDERED = "SELECT 1 FROM orders WHERE user_id = $1 AND status <> 'cancelled' UNION ALL SELECT 1 FROM users WHERE id = $1 AND ordered LIMIT 1";
  async function homeNow(q) {
    const s = await settings(), at = place(q);
    const [all, cuisines, coupons] = await Promise.all([list(q), db.all(`SELECT c name, count(*) n FROM (${CARDS}) x, unnest(cuisines) c WHERE metres <= $3 ${q.veg === '1' ? 'AND pure_veg' : ''} GROUP BY 1 ORDER BY 2 DESC, 1`, at.lat, at.lng, s.maxKm * 1000), db.all(`SELECT * FROM coupons WHERE restaurant_id IS NULL AND ${COUPON_RUNS} ORDER BY min_order, id LIMIT 10`)]);
    const names = pictured(cuisines.map((c) => c.name)); return { ...all, cuisines: names, cuisineArt: cuisineArt(names), coupons: coupons.map(couponOut) };
  }

  /** All coupons somebody can use around here: ours, and those of the kitchens that reach them. */
  async function offers(q, userId) {
    const s = await settings(), at = place(q), [ours, theirs, old] = await Promise.all([db.all(`SELECT * FROM coupons WHERE restaurant_id IS NULL AND ${COUPON_RUNS} ORDER BY min_order, id LIMIT 20`), db.all(`SELECT c.*, x.name place, x.image FROM (${CARDS}) x JOIN coupons c ON c.restaurant_id = x.id WHERE x.metres <= $3 AND x.now_open AND ${COUPON_RUNS.replaceAll(/\b(active|ends_at|usage_limit|used)\b/g, 'c.$1')} ORDER BY c.value DESC, c.id LIMIT 40`, at.lat, at.lng, s.maxKm * 1000), userId && db.get(ORDERED, userId)]);
    return { ours: ours.filter((c) => !(old && c.first_order)).map(couponOut), theirs: theirs.map((c) => ({ ...couponOut(c), restaurant: c.place, image: c.image })) };
  }

  /** What this customer saved, also the ones that are closed or too far today. */
  async function saved(q, userId) { const s = await settings(), at = place(q); return { restaurants: (await db.all(`SELECT * FROM (${CARDS}) x WHERE id IN (SELECT restaurant_id FROM favorites WHERE user_id = $3) ORDER BY now_open DESC, name`, at.lat, at.lng, userId)).map((r) => card(r, s)) }; }

  /** The ones with a picture first, otherwise in the order they came. */
  const pictured = (names) => { const a = cuisineArt(names); return [...names.filter((n) => a[n]), ...names.filter((n) => !a[n])]; };
  const dishCard = (d, s) => ({ ...dishOut(d), restaurantId: d.restaurant_id, restaurant: d.restaurant, open: s.open && d.now_open, rating: stars(d), minutes: d.prep_minutes + d.rush + travelMinutes(d.metres) });
  /** What the search page shows before anything is typed: what sells most around here, at most two dishes of one restaurant. */
  const explore = async (raw) => { const q = near(raw); return quick('explore', q, async () => {
    const s = await settings(), at = place(q);
    const rows = await db.all(`SELECT * FROM (SELECT d.*, x.name restaurant, x.now_open, x.metres, x.prep_minutes, x.rush, x.stars, x.reviews, row_number() OVER (PARTITION BY x.id ORDER BY d.star DESC, d.sold DESC, d.id) nth FROM (${CARDS}) x JOIN dishes d ON d.restaurant_id = x.id WHERE x.metres <= $3 AND x.now_open AND d.deleted_at IS NULL AND d.available ${veg(q)}) y WHERE nth <= 2 ORDER BY image = '', nth, sold DESC, id LIMIT 12`, at.lat, at.lng, s.maxKm * 1000);
    const c = await db.all(`SELECT c name FROM (${CARDS}) x, unnest(cuisines) c WHERE metres <= $3 ${q.veg === '1' ? 'AND pure_veg' : ''} GROUP BY 1 ORDER BY count(*) DESC, 1`, at.lat, at.lng, s.maxKm * 1000), names = pictured(c.map((x) => x.name));
    const now = moment(), pick = (where, ...p) => db.all(`SELECT * FROM (SELECT d.*, x.name restaurant, x.now_open, x.metres, x.prep_minutes, x.rush, x.stars, x.reviews, row_number() OVER (PARTITION BY x.id ORDER BY d.image = '', d.star DESC, d.sold DESC, d.id) nth FROM (${CARDS}) x JOIN dishes d ON d.restaurant_id = x.id WHERE x.metres <= $3 AND x.now_open AND d.deleted_at IS NULL AND d.available ${veg(q)} AND ${where}) y WHERE nth <= 2 ORDER BY image = '', nth, sold DESC, id LIMIT 10`, at.lat, at.lng, s.maxKm * 1000, ...p);
    const [right, small] = await Promise.all([pick('d.name ILIKE ANY($4)', now.like.map((w) => `%${w}%`)), pick('d.price <= $4', 150)]);
    return { dishes: rows.map((d) => dishCard(d, s)), cuisines: names, cuisineArt: cuisineArt(names), moment: { key: now.key, title: now.title, dishes: right.map((d) => dishCard(d, s)) }, budget: { max: 150, dishes: small.map((d) => dishCard(d, s)) }, trending: await find.trending(q, rows.map((d) => d.name)) };
  }); };

  const find = makeFind({ db, redis, settings, content, quick, near, place, card, dishCard, CARDS });

  const menu = async (id) => {
    const [sections, dishes] = await Promise.all([db.all('SELECT id, name, sort FROM sections WHERE restaurant_id = $1 ORDER BY sort, id', id), db.all('SELECT * FROM dishes WHERE restaurant_id = $1 AND deleted_at IS NULL ORDER BY sort, id', id)]);
    return sections.map((s) => ({ id: s.id, name: s.name, dishes: dishes.filter((d) => d.section_id === s.id).map(dishOut) }));
  };
  async function detail(id, q, userId) {
    const s = await settings(), at = place(q), r = await db.get(`${CARDS} AND r.id = $3`, at.lat, at.lng, id) ?? missing('This restaurant is not on the app any more');
    const [sections, coupons, reviews] = await Promise.all([menu(id), db.all(`SELECT * FROM coupons WHERE (restaurant_id = $1 OR restaurant_id IS NULL) AND ${COUPON_RUNS} ORDER BY restaurant_id NULLS LAST, min_order LIMIT 10`, id), db.all("SELECT v.stars, v.text, v.reply, v.at, COALESCE(NULLIF(split_part(u.name, ' ', 1), ''), 'Customer') who FROM reviews v JOIN users u ON u.id = v.user_id WHERE v.restaurant_id = $1 AND NOT v.hidden AND v.text <> '' ORDER BY v.at DESC LIMIT 20", id)]);
    const old = userId && await db.get("SELECT 1 FROM orders WHERE user_id = $1 AND status <> 'cancelled' UNION ALL SELECT 1 FROM users WHERE id = $1 AND ordered LIMIT 1", userId);
    return { ...card(r, s), about: r.about, address: r.address, fssai: r.fssai, closes: r.closes, tooFar: r.metres > s.maxKm * 1000, sections: sections.filter((x) => x.dishes.length), coupons: coupons.filter((c) => !(c.first_order && old)).map(couponOut), said: reviews };
  }

  // ------- the restaurant's own side -------
  const mine = async (id) => {
    const r = await db.get('SELECT r.*, rush(r) rush, is_open(r) now_open FROM restaurants r WHERE id = $1', id) ?? missing(), s = await settings();
    return { id: r.id, phone: r.phone, status: r.status, reason: r.reason, name: r.name, ownerName: r.owner_name, about: r.about, image: r.image, cuisines: r.cuisines, pureVeg: r.pure_veg, address: r.address, area: r.area, lat: r.lat, lng: r.lng, fssai: r.fssai, gstin: r.gstin, upi: r.upi, priceForTwo: r.price_for_two, prepMinutes: r.prep_minutes, minOrder: r.min_order, packingFee: r.packing_fee, open: r.open, nowOpen: r.now_open, pausedUntil: r.paused_until, rush: r.rush, rushUntil: r.rush ? r.rush_until : null, opens: r.opens, closes: r.closes, offDays: r.off_days, commission: r.commission_bps / 100, rating: stars(r), reviews: r.reviews, acceptMinutes: s.acceptMinutes, areas: s.areas, allCuisines: CUISINES, platformOpen: s.open, closedMessage: s.closedMessage, supportPhone: s.supportPhone, paper: r.paper };
  };
  /** What a restaurant may write about itself. Name, licence and place are checked by the office, so a live restaurant cannot change them alone. */
  async function saveMine(id, b, { office = false } = {}) {
    const r = await db.get('SELECT * FROM restaurants WHERE id = $1', id) ?? missing(), first = office || ['draft', 'rejected', 'pending'].includes(r.status);
    const cuisines = (Array.isArray(b.cuisines) ? b.cuisines : []).filter((c) => CUISINES.includes(c)).slice(0, 5);
    if (!cuisines.length) bad('Choose at least one kind of food');
    const set = {
      about: check.text(b.about, 'About', { max: 200 }), image: check.image(b.image), cuisines, pure_veg: !!b.pureVeg, upi: upi(b.upi), price_for_two: check.int(b.priceForTwo, 'Price for two', { min: 20, max: 20000 }), prep_minutes: check.int(b.prepMinutes, 'Cooking time', { min: 5, max: 120 }),
      min_order: check.int(b.minOrder ?? 0, 'Smallest order', { max: 2000 }), packing_fee: check.int(b.packingFee ?? 0, 'Packing charge', { max: 200 }), opens: time(b.opens, 'Opening time'), closes: time(b.closes, 'Closing time'), off_days: [...new Set((Array.isArray(b.offDays) ? b.offDays : []).filter((d) => Number.isInteger(d) && d >= 0 && d < 7))],
    };
    if (set.off_days.length === 7) bad('Keep at least one day open');
    if (r.upi && set.upi !== r.upi) set.upi_changed_at = new Date();
    if (set.opens === set.closes) bad('Opening and closing time cannot be the same');
    if (set.pure_veg && await db.get("SELECT 1 FROM dishes WHERE restaurant_id = $1 AND deleted_at IS NULL AND diet <> 'veg'", id)) bad('There are egg or non-veg dishes on the menu, so it cannot be pure veg');
    if (first) {
      const at = spot(b), fssai = check.text(b.fssai, 'FSSAI number', { max: 14 }), gstin = check.text(b.gstin, 'GSTIN', { max: 15 }).toUpperCase();
      if (!/^\d{14}$/.test(fssai)) bad('The FSSAI number has 14 digits');
      if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(gstin)) bad('That GSTIN does not look right');
      Object.assign(set, { name: check.text(b.name, 'the name of the restaurant', { min: 2, max: 60 }), owner_name: check.text(b.ownerName, 'your name', { min: 2, max: 60 }), address: check.text(b.address, 'the address', { min: 5, max: 160 }), area: check.text(b.area, 'the area', { min: 2, max: 60 }), fssai, gstin, paper: check.paper(b.paper), ...at });
      if (!office) Object.assign(set, { status: 'pending', reason: '' });
    }
    const keys = Object.keys(set);
    await db.run(`UPDATE restaurants SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, id, ...Object.values(set));
    return mine(id);
  }
  async function setOpen(id, b) {
    const pause = check.int(b.pauseMinutes ?? 0, 'Pause', { max: 720 });
    if (!(await db.run("UPDATE restaurants SET open = $2, missed = 0, paused_until = CASE WHEN $3::int > 0 THEN now() + $3::int * interval '1 minute' END WHERE id = $1 AND status = 'live'", id, !!b.open, pause))) throw new ApiError(409, 'Your restaurant is not live yet');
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
  /** Off, and back by itself after some hours, or with -1 when the kitchen opens tomorrow. */
  /** Too much to do: for an hour every new order gets some more minutes. 0 ends it. */
  async function setRush(id, b) { const m = check.int(b.minutes, 'Minutes', { max: 45 }); await db.run("UPDATE restaurants SET rush_minutes = $2::int, rush_until = CASE WHEN $2::int > 0 THEN now() + interval '1 hour' END WHERE id = $1", id, m); live.to('partner', id, 'me', {}); return mine(id); }
  /** A whole section at once, like breakfast after eleven. */
  async function sectionOn(id, sectionId, on) { if (typeof on !== 'boolean') bad('On or off?'); if (!(await db.get('SELECT 1 FROM sections WHERE id = $1 AND restaurant_id = $2', sectionId, id))) missing(); await db.run('UPDATE dishes SET available = $3, back_at = NULL WHERE section_id = $2 AND restaurant_id = $1 AND deleted_at IS NULL', id, sectionId, on); return { sections: await menu(id) }; }
  const setAvailable = async (id, dishId, on, hours = 0) => dishOut(await db.get("UPDATE dishes SET available = $3, back_at = CASE WHEN NOT $3 AND $4::int > 0 THEN now() + $4::int * interval '1 hour' WHEN NOT $3 AND $4::int = -1 THEN ((now() AT TIME ZONE 'Asia/Kolkata')::date + 1 + (SELECT opens FROM restaurants WHERE id = $1) * interval '1 minute') AT TIME ZONE 'Asia/Kolkata' END WHERE id = $2 AND restaurant_id = $1 AND deleted_at IS NULL RETURNING *", id, dishId, !!on, check.int(hours, 'Hours', { min: -1, max: 72 })) ?? missing());
  const sortDishes = async (id, b) => { await db.run('UPDATE dishes d SET sort = x.n FROM unnest($2::bigint[]) WITH ORDINALITY x(id, n) WHERE d.id = x.id AND d.restaurant_id = $1', id, check.ids(b.ids, 'dishes', 300)); return { sections: await menu(id) }; };
  const bringBack = async () => { for (const id of new Set((await db.all('UPDATE dishes SET available = true, back_at = NULL WHERE back_at < now() RETURNING restaurant_id id')).map((r) => r.id))) live.to('partner', id, 'menu', {}); };
  /** How the last 30 days went for one kitchen. */
  async function numbers(id) {
    const [all, top, hours] = await Promise.all([
      db.get(`SELECT count(*) FILTER (WHERE status = 'delivered') delivered, count(*) FILTER (WHERE cancelled_by = 'restaurant') rejected, count(*) FILTER (WHERE cancelled_by = 'nobody answered') missed, COALESCE(sum((bill->>'itemTotal')::int) FILTER (WHERE status = 'delivered'), 0)::int food, round(extract(epoch FROM avg(ready_at - accepted_at)) / 60)::int minutes, count(DISTINCT user_id) people FROM orders WHERE restaurant_id = $1 AND placed_at > now() - interval '30 days'`, id),
      db.all("SELECT i.name, sum(i.qty)::int qty, sum(i.total)::int sales FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.restaurant_id = $1 AND o.status = 'delivered' AND o.placed_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 8", id),
      db.all("SELECT extract(hour FROM placed_at AT TIME ZONE 'Asia/Kolkata')::int AS hour, count(*) orders FROM orders WHERE restaurant_id = $1 AND status <> 'cancelled' AND placed_at > now() - interval '30 days' GROUP BY 1 ORDER BY 1", id),
    ]);
    return { ...all, top, hours };
  }
  const removeDish = async (id, dishId) => { if (!(await db.run('UPDATE dishes SET deleted_at = now() WHERE id = $2 AND restaurant_id = $1 AND deleted_at IS NULL', id, dishId))) missing(); };

  /** A restaurant leaves: its papers and numbers go, its name stays on old bills. */
  async function leave(id) {
    const paper = await db.tx(async (t) => {
      const r = await t.get('SELECT * FROM restaurants WHERE id = $1 FOR UPDATE', id);
      if (await t.get("SELECT 1 FROM orders WHERE restaurant_id = $1 AND status NOT IN ('delivered','cancelled')", id)) throw new ApiError(409, 'Finish the running orders first');
      if (await t.get("SELECT 1 FROM orders WHERE restaurant_id = $1 AND status = 'delivered' AND restaurant_payout IS NULL UNION ALL SELECT 1 FROM adjustments WHERE restaurant_id = $1 AND payout_id IS NULL LIMIT 1", id)) throw new ApiError(409, 'Your last money has to be paid first. Then you can delete the account.');
      await t.run("UPDATE restaurants SET phone = 'deleted-' || id, owner_name = '', upi = '', paper = '', image = '', about = '', open = false, status = 'paused', reason = 'Account deleted' WHERE id = $1", id);
      await t.run("DELETE FROM notices WHERE kind = 'partner' AND person_id = $1", id); await t.run('DELETE FROM chat WHERE room = $1', `help:partner:${id}`); await t.run('UPDATE coupons SET active = false WHERE restaurant_id = $1', id);
      return r.paper;
    });
    if (paper) for (const f of [paper, paper.replace('.webp', '-s.webp')]) await fs.promises.rm(path.join(config.dataDir, 'papers', path.basename(f)), { force: true });
  }

  return { offers, setRush, sectionOn, explore, leave, list, home, saved, search: find.search, suggest: find.suggest, history: find.history, detail, menu, mine, saveMine, setOpen, saveSection, sortSections, removeSection, saveDish, setAvailable, sortDishes, bringBack, numbers, removeDish };
}
