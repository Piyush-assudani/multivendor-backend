import fs from 'node:fs';
import path from 'node:path';
import { taken } from '../infra/db.js';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';
import { $hour, box, DAY, dayStart, HOUR, metres, MIN, openAt, rushOf } from '../lib/time.js';
import { couponOrder, deliveryFee, runs, travelMinutes } from './cart.js';
import { cuisineArt } from './art.js';
import { makeFind, rank } from './find.js';
import { moment, within } from './words.js';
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
  const v = { code, title: check.text(b.title, 'a title', { min: 1, max: 60 }), type, value, max_discount: n('maxDiscount', 'Highest discount'), min_order: min, first_order: !!b.firstOrder, per_user: n('perUser', 'Uses per customer'), usage_limit: n('usageLimit', 'Uses in all'), ends_at: b.endsAt ? check.int(b.endsAt, 'End date', { max: 1e14 }) : null, active: b.active !== false }, owner = restaurantId ?? null;
  try {
    const r = id ? await db.take('coupons', { id, restaurant_id: owner }, v) : await db.add('coupons', { ...v, restaurant_id: owner });
    return couponOut(r ?? missing());
  } catch (e) { if (taken(e)) bad(`${code} already exists`); throw e; }
}

export function makeRestaurants({ config, db, redis, settings, live, content }) {
  const card = (r, s) => ({
    id: r.id, name: r.name, image: r.image, cuisines: r.cuisines, area: r.area, pureVeg: r.pure_veg, priceForTwo: r.price_for_two, rating: stars(r), reviews: r.reviews, isNew: !r.reviews, open: s.open && r.now_open, opens: r.opens, closes: r.closes, pausedUntil: r.paused_until > Date.now() ? r.paused_until : null, shut: !r.open || !s.open, offDays: r.off_days, minOrder: r.min_order,
    metres: r.metres, minutes: r.prep_minutes + r.rush + travelMinutes(r.metres), delivery: deliveryFee(s, r.metres), offer: r.offer ?? '', tag: r.sold >= 100 ? `${Math.floor(r.sold / 100) * 100}+ orders so far` : '',
  });
  /**
   * The kitchens around a place with what they cook: { now_open, rush, metres, offer, dishes }. offer is the best running one of the restaurant itself, else ''.
   * Only kitchens with something on the menu count. most: how far, in metres.
   */
  async function around(at, most, more = {}) {
    const list = (await db.list('restaurants', { status: 'live', ...box(at.lat, at.lng), ...more })).map((r) => ({ ...r, rush: rushOf(r), now_open: openAt(r), metres: metres(at.lat, at.lng, r.lat, r.lng) })).filter((r) => r.metres <= most), ids = list.map((r) => r.id); if (!ids.length) return [];
    const [dishes, coupons] = await Promise.all([db.list('dishes', { restaurant_id: { $in: ids }, deleted_at: null }, { project: { options: 0 } }), db.list('coupons', { restaurant_id: { $in: ids }, ...runs() })]);
    const menu = Map.groupBy(dishes, (d) => d.restaurant_id), offers = Map.groupBy(coupons, (c) => c.restaurant_id);
    return list.filter((r) => menu.has(r.id)).map((r) => ({ ...r, dishes: menu.get(r.id), offer: offers.get(r.id)?.sort((a, b) => b.value - a.value || a.id - b.id)[0].title ?? '' }));
  }
  /** A dish that somebody can order now, together with its kitchen. */
  const sold = (r) => (d) => ({ ...d, restaurant: r.name, now_open: r.now_open, metres: r.metres, prep_minutes: r.prep_minutes, rush: r.rush, stars: r.stars, reviews: r.reviews, offer: r.offer });
  const vegOf = (q) => (r, d) => (q.veg === '1' ? r.pure_veg && d.diet === 'veg' : q.veg === '2' ? d.diet === 'veg' : true);
  const quickly = (r) => r.prep_minutes + r.rush + r.metres * 0.0035 + 5 <= 30, loved = (r) => r.reviews > 0 && r.stars >= 4 * r.reviews, photoFirst = (a, b) => (a.image === '') - (b.image === '');
  /** The best of many kitchens, at most two of each: with a photo first, then what sells. */
  function best(places, q, fits, n, first = (a, b) => b.star - a.star) {
    const ok = vegOf(q), list = places.filter((r) => r.now_open).flatMap((r) => r.dishes.filter((d) => d.available && ok(r, d) && fits(d)).sort((a, b) => first(a, b) || b.sold - a.sold || a.id - b.id).slice(0, 2).map((d, nth) => ({ ...sold(r)(d), nth })));
    return list.sort((a, b) => photoFirst(a, b) || a.nth - b.nth || b.sold - a.sold || a.id - b.id).slice(0, n);
  }
  /** Lists leave the choices out while they are searched; the few that are shown get them back. */
  const whole = async (list) => { const o = new Map((await db.list('dishes', { id: { $in: list.map((d) => d.id) } }, { project: { options: 1 } })).map((d) => [d.id, d.options])); return list.map((d) => ({ ...d, options: o.get(d.id) ?? [] })); };
  const kindsOf = (places) => { const n = {}; for (const r of places) for (const c of r.cuisines) n[c] = (n[c] ?? 0) + 1; return Object.entries(n).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map((x) => x[0]); };

  /** Lists are the same for everybody in the same street, so one answer serves them all for some seconds. The bill always asks the database. */
  const near = (q) => { const at = place(q), r = (n) => Math.round(n * 1000) / 1000; return { ...q, lat: r(at.lat), lng: r(at.lng) }; };
  const quick = (name, q, fn) => (config.cacheSeconds ? redis.cached(`${name}:${JSON.stringify(['lat', 'lng', 'q', 'cuisine', 'veg', 'rating', 'offers', 'fast', 'cheap', 'sort', 'page', 'max'].map((k) => String(q[k] ?? '').slice(0, 60)))}`, config.cacheSeconds, fn) : fn());

  /** Restaurants that deliver to this place. Open ones always come first. */
  const list = async (raw) => { const q = near(raw); return quick('list', q, () => listNow(q)); };
  async function listNow(q) {
    const s = await settings(), term = check.text(q.q, 'Search', { max: 60 }), page = check.num(q.page, 1, { min: 1, max: 100 }), w = (await content.all()).ranking, kind = q.cuisine && String(q.cuisine).slice(0, 40);
    const all = (await around(place(q), s.maxKm * 1000)).filter((r) => (!kind || r.cuisines.includes(kind)) && (q.veg !== '1' || r.pure_veg) && (q.veg !== '2' || r.dishes.some((d) => d.diet === 'veg')) && (q.rating !== '1' || loved(r)) && (q.offers !== '1' || r.offer) && (q.cheap !== '1' || r.price_for_two <= 300) && (q.fast !== '1' || quickly(r)));
    // every word has to be there. Only when that finds nothing is a slip of the finger forgiven: "briyani" finds biryani
    const words = term.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length > 1).slice(0, 5), text = (r) => `${r.name} ${r.cuisines.join(' ')}`.toLowerCase();
    const hit = (loose) => (words.length ? all.filter((r) => words.every((x) => [text(r), ...r.dishes.map((d) => d.name.toLowerCase())].some((t) => t.includes(x) || (loose && x.length > 3 && within(x, t) >= .35)))) : all), sure = hit(false), found = sure.length || !term ? sure : hit(true);
    // a place that is called this, or cooks this, comes before one that has it somewhere on the menu
    const exact = (r) => term !== '' && (r.name.toLowerCase().includes(term.toLowerCase()) || r.cuisines.join(' ').toLowerCase().includes(term.toLowerCase())), slow = (r) => r.prep_minutes + r.rush + r.metres * 0.0035, mark = (r) => r.stars / Math.max(1, r.reviews);
    const by = { rating: (a, b) => mark(b) - mark(a), time: (a, b) => slow(a) - slow(b), cost: (a, b) => a.price_for_two - b.price_for_two, cost_desc: (a, b) => b.price_for_two - a.price_for_two, near: (a, b) => a.metres - b.metres }, order = typeof q.sort === 'string' && Object.hasOwn(by, q.sort) ? by[q.sort] : (a, b) => rank(w, b) - rank(w, a);
    found.sort((a, b) => b.now_open - a.now_open || exact(b) - exact(a) || order(a, b) || a.id - b.id);
    return { restaurants: found.slice((page - 1) * 20, page * 20).map((r) => card(r, s)), total: found.length, page };
  }
  const place = (q) => { const lat = Number(q.lat), lng = Number(q.lng); return q.lat == null || q.lat === '' ? bad('Choose where the food should go') : spot({ lat, lng }); };

  async function home(raw, userId) {
    const q = near(raw), all = await quick('home', q, () => homeNow(q)); if (!userId) return all;
    const [old, h, w] = await Promise.all([orderedBefore(userId), find.history(userId), content.all()]), list = all.restaurants.map((r, i) => {
      const times = h.places[r.id] ?? 0, same = r.cuisines.some((c) => h.kinds.includes(c));
      return [r.open, -i + w.ranking.own * (Math.min(times, 4) * .5 + (same ? .6 : 0)), times ? { ...r, tag: times === 1 ? 'You ordered here before' : `You ordered here ${times} times` } : r]; // each point of "own" lifts it by some places
    });
    return { ...all, restaurants: raw.sort ? all.restaurants : list.sort((a, b) => b[0] - a[0] || b[1] - a[1]).map((x) => x[2]), coupons: all.coupons.filter((c) => !(old && c.firstOrder)), forYou: await forYou(q, h) };
  }
  /** Dishes of the kinds this person likes, from kitchens they do not know yet. */
  async function forYou(q, h) {
    if (!h.kinds.length) return [];
    const s = await settings(), known = new Set(Object.keys(h.places).map(Number)), places = (await around(place(q), s.maxKm * 1000, { cuisines: { $in: h.kinds } })).filter((r) => !known.has(r.id));
    return (await whole(best(places, q, () => true, 10))).map((d) => dishCard(d, s));
  }
  const orderedBefore = async (userId) => !!(await db.exists('orders', { user_id: userId, status: { $ne: 'cancelled' } }) || await db.exists('users', { id: userId, ordered: true }));
  const ours = (n) => db.list('coupons', { restaurant_id: null, ...runs() }, { sort: { min_order: 1, id: 1 }, limit: n });
  async function homeNow(q) {
    const s = await settings(), [all, places, coupons] = await Promise.all([list(q), around(place(q), s.maxKm * 1000), ours(10)]);
    const names = pictured(kindsOf(q.veg === '1' ? places.filter((r) => r.pure_veg) : places)); return { ...all, cuisines: names, cuisineArt: cuisineArt(names), coupons: coupons.map(couponOut) };
  }

  /** All coupons somebody can use around here: ours, and those of the kitchens that reach them. */
  async function offers(q, userId) {
    const s = await settings(), at = place(q), [mine, places, old] = await Promise.all([ours(20), around(at, s.maxKm * 1000), userId && orderedBefore(userId)]), open = new Map(places.filter((r) => r.now_open).map((r) => [r.id, r]));
    const theirs = (await db.list('coupons', { restaurant_id: { $in: [...open.keys()] }, ...runs() })).sort((a, b) => b.value - a.value || a.id - b.id).slice(0, 40);
    return { ours: mine.filter((c) => !(old && c.first_order)).map(couponOut), theirs: theirs.map((c) => ({ ...couponOut(c), restaurant: open.get(c.restaurant_id).name, image: open.get(c.restaurant_id).image })) };
  }

  /** What this customer saved, also the ones that are closed or too far today. */
  async function saved(q, userId) { const s = await settings(), ids = (await db.list('favorites', { user_id: userId })).map((f) => f.restaurant_id); return { restaurants: (await around(place(q), Infinity, { id: { $in: ids } })).sort((a, b) => b.now_open - a.now_open || a.name.localeCompare(b.name)).map((r) => card(r, s)) }; }

  /** The ones with a picture first, otherwise in the order they came. */
  const pictured = (names) => { const a = cuisineArt(names); return [...names.filter((n) => a[n]), ...names.filter((n) => !a[n])]; };
  const dishCard = (d, s) => ({ ...dishOut(d), restaurantId: d.restaurant_id, restaurant: d.restaurant, open: s.open && d.now_open, rating: stars(d), minutes: d.prep_minutes + d.rush + travelMinutes(d.metres) });
  /** What the search page shows before anything is typed: what sells most around here, at most two dishes of one restaurant. */
  const explore = async (raw) => { const q = near(raw); return quick('explore', q, async () => {
    const s = await settings(), places = await around(place(q), s.maxKm * 1000), rows = await whole(best(places, q, () => true, 12)), names = pictured(kindsOf(q.veg === '1' ? places.filter((r) => r.pure_veg) : places));
    const now = moment(), looks = (a, b) => photoFirst(a, b) || b.star - a.star, [right, small] = await Promise.all([whole(best(places, q, (d) => now.like.some((w) => d.name.toLowerCase().includes(w.toLowerCase())), 10, looks)), whole(best(places, q, (d) => d.price <= 150, 10, looks))]);
    return { dishes: rows.map((d) => dishCard(d, s)), cuisines: names, cuisineArt: cuisineArt(names), moment: { key: now.key, title: now.title, dishes: right.map((d) => dishCard(d, s)) }, budget: { max: 150, dishes: small.map((d) => dishCard(d, s)) }, trending: await find.trending(q, rows.map((d) => d.name)) };
  }); };

  const find = makeFind({ db, redis, settings, content, quick, near, place, card, dishCard, around, sold, whole, quickly, loved });

  const menu = async (id) => {
    const [sections, dishes] = await Promise.all([db.list('sections', { restaurant_id: id }, { sort: { sort: 1, id: 1 } }), db.list('dishes', { restaurant_id: id, deleted_at: null }, { sort: { sort: 1, id: 1 } })]);
    return sections.map((s) => ({ id: s.id, name: s.name, dishes: dishes.filter((d) => d.section_id === s.id).map(dishOut) }));
  };
  /** Reviews with the first name of who wrote them. */
  async function signed(list) { const names = new Map((await db.list('users', { id: { $in: list.map((v) => v.user_id) } }, { project: { name: 1 } })).map((u) => [u.id, u.name.split(' ')[0]])); return list.map((v) => ({ id: v.id, stars: v.stars, text: v.text, reply: v.reply, at: v.at, who: names.get(v.user_id) || 'Customer' })); }
  async function detail(id, q, userId) {
    const s = await settings(), [r] = await around(place(q), Infinity, { id }); if (!r) missing('This restaurant is not on the app any more');
    const [sections, coupons, reviews] = await Promise.all([menu(id), db.list('coupons', { restaurant_id: { $in: [id, null] }, ...runs() }), db.list('reviews', { restaurant_id: id, hidden: false, text: { $ne: '' } }, { sort: { at: -1 }, limit: 20 })]), said = await signed(reviews);
    const old = userId && await orderedBefore(userId);
    return { ...card(r, s), about: r.about, address: r.address, fssai: r.fssai, closes: r.closes, tooFar: r.metres > s.maxKm * 1000, sections: sections.filter((x) => x.dishes.length), coupons: coupons.sort(couponOrder).slice(0, 10).filter((c) => !(c.first_order && old)).map(couponOut), said: said.map(({ id: _, ...v }) => v) };
  }

  // ------- the restaurant's own side -------
  const mine = async (id) => {
    const r = await db.one('restaurants', { id }) ?? missing(), rush = rushOf(r), s = await settings();
    return { id: r.id, phone: r.phone, status: r.status, reason: r.reason, name: r.name, ownerName: r.owner_name, about: r.about, image: r.image, cuisines: r.cuisines, pureVeg: r.pure_veg, address: r.address, area: r.area, lat: r.lat, lng: r.lng, fssai: r.fssai, gstin: r.gstin, upi: r.upi, priceForTwo: r.price_for_two, prepMinutes: r.prep_minutes, minOrder: r.min_order, packingFee: r.packing_fee, open: r.open, nowOpen: openAt(r), pausedUntil: r.paused_until, rush, rushUntil: rush ? r.rush_until : null, opens: r.opens, closes: r.closes, offDays: r.off_days, commission: r.commission_bps / 100, rating: stars(r), reviews: r.reviews, acceptMinutes: s.acceptMinutes, areas: s.areas, allCuisines: CUISINES, platformOpen: s.open, closedMessage: s.closedMessage, supportPhone: s.supportPhone, paper: r.paper };
  };
  /** What a restaurant may write about itself. Name, licence and place are checked by the office, so a live restaurant cannot change them alone. */
  async function saveMine(id, b, { office = false } = {}) {
    const r = await db.one('restaurants', { id }) ?? missing(), first = office || ['draft', 'rejected', 'pending'].includes(r.status);
    const cuisines = (Array.isArray(b.cuisines) ? b.cuisines : []).filter((c) => CUISINES.includes(c)).slice(0, 5);
    if (!cuisines.length) bad('Choose at least one kind of food');
    const set = {
      about: check.text(b.about, 'About', { max: 200 }), image: check.image(b.image), cuisines, pure_veg: !!b.pureVeg, upi: upi(b.upi), price_for_two: check.int(b.priceForTwo, 'Price for two', { min: 20, max: 20000 }), prep_minutes: check.int(b.prepMinutes, 'Cooking time', { min: 5, max: 120 }),
      min_order: check.int(b.minOrder ?? 0, 'Smallest order', { max: 2000 }), packing_fee: check.int(b.packingFee ?? 0, 'Packing charge', { max: 200 }), opens: time(b.opens, 'Opening time'), closes: time(b.closes, 'Closing time'), off_days: [...new Set((Array.isArray(b.offDays) ? b.offDays : []).filter((d) => Number.isInteger(d) && d >= 0 && d < 7))],
    };
    if (set.off_days.length === 7) bad('Keep at least one day open');
    if (r.upi && set.upi !== r.upi) set.upi_changed_at = Date.now();
    if (set.opens === set.closes) bad('Opening and closing time cannot be the same');
    if (set.pure_veg && await db.exists('dishes', { restaurant_id: id, deleted_at: null, diet: { $ne: 'veg' } })) bad('There are egg or non-veg dishes on the menu, so it cannot be pure veg');
    if (first) {
      const at = spot(b), fssai = check.text(b.fssai, 'FSSAI number', { max: 14 }), gstin = check.text(b.gstin, 'GSTIN', { max: 15 }).toUpperCase();
      if (!/^\d{14}$/.test(fssai)) bad('The FSSAI number has 14 digits');
      if (gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(gstin)) bad('That GSTIN does not look right');
      Object.assign(set, { name: check.text(b.name, 'the name of the restaurant', { min: 2, max: 60 }), owner_name: check.text(b.ownerName, 'your name', { min: 2, max: 60 }), address: check.text(b.address, 'the address', { min: 5, max: 160 }), area: check.text(b.area, 'the area', { min: 2, max: 60 }), fssai, gstin, paper: check.paper(b.paper), ...at });
      if (!office) Object.assign(set, { status: 'pending', reason: '' });
    }
    await db.set('restaurants', { id }, set);
    return mine(id);
  }
  async function setOpen(id, b) {
    const pause = check.int(b.pauseMinutes ?? 0, 'Pause', { max: 720 });
    if (!(await db.set('restaurants', { id, status: 'live' }, { open: !!b.open, missed: 0, paused_until: pause ? Date.now() + pause * MIN : null }))) throw new ApiError(409, 'Your restaurant is not live yet');
    return mine(id);
  }

  async function saveSection(id, sectionId, b) {
    const name = check.text(b.name, 'a name', { min: 1, max: 40 });
    try {
      const r = sectionId ? await db.take('sections', { id: sectionId, restaurant_id: id }, { name }) ?? missing() : await db.add('sections', { restaurant_id: id, name, sort: ((await db.one('sections', { restaurant_id: id }, { sort: { sort: -1 } }))?.sort ?? 0) + 1 });
      return { id: r.id, name: r.name };
    } catch (e) { if (taken(e)) bad(`${name} is already there`); throw e; }
  }
  const sorted = async (col, id, ids) => { if (ids.length) await db.base.collection(col).bulkWrite(ids.map((x, i) => ({ updateOne: { filter: { _id: x, restaurant_id: id }, update: { $set: { sort: i + 1 } } } }))); };
  /** The menu order: every section once, from top to bottom. */
  const sortSections = async (id, b) => { await sorted('sections', id, check.ids(b.ids, 'sections', 100)); return { sections: await menu(id) }; };
  async function removeSection(id, sectionId) {
    if (await db.exists('dishes', { section_id: sectionId, restaurant_id: id, deleted_at: null })) bad('Move or delete its dishes first');
    // deleted dishes stay behind for old orders, so they move to another section
    await db.tx(async (t) => {
      const other = await t.one('sections', { restaurant_id: id, id: { $ne: sectionId } });
      if (await t.exists('dishes', { section_id: sectionId, restaurant_id: id })) { if (!other) bad('Keep at least one section'); await t.set('dishes', { section_id: sectionId, restaurant_id: id }, { section_id: other.id }); }
      if (!(await t.del('sections', { id: sectionId, restaurant_id: id }))) missing();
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
    const r = await db.one('restaurants', { id }), diet = check.one(b.diet, ['veg', 'egg', 'nonveg'], 'Choose veg, egg or non-veg');
    if (r.pure_veg && diet !== 'veg') bad('Your restaurant is marked pure veg');
    if (!(await db.exists('sections', { id: check.id(b.sectionId, 'Section'), restaurant_id: id }))) bad('Choose a section of your menu');
    const v = { section_id: b.sectionId, name: check.text(b.name, 'the name of the dish', { min: 2, max: 80 }), about: check.text(b.about, 'Description', { max: 300 }), image: check.image(b.image), diet, price: check.int(b.price, 'Price', { min: 1, max: 20000 }), options: readOptions(b.options), available: b.available !== false, star: !!b.star };
    return dishOut((dishId ? await db.take('dishes', { id: dishId, restaurant_id: id, deleted_at: null }, v) : await db.add('dishes', { ...v, restaurant_id: id })) ?? missing());
  }
  /** Too much to do: for an hour every new order gets some more minutes. 0 ends it. */
  async function setRush(id, b) { const m = check.int(b.minutes, 'Minutes', { max: 45 }); await db.set('restaurants', { id }, { rush_minutes: m, rush_until: m ? Date.now() + HOUR : null }); live.to('partner', id, 'me', {}); return mine(id); }
  /** A whole section at once, like breakfast after eleven. */
  async function sectionOn(id, sectionId, on) { if (typeof on !== 'boolean') bad('On or off?'); if (!(await db.exists('sections', { id: sectionId, restaurant_id: id }))) missing(); await db.set('dishes', { section_id: sectionId, restaurant_id: id, deleted_at: null }, { available: on, back_at: null }); return { sections: await menu(id) }; }
  /** Off, and back by itself after some hours, or with -1 when the kitchen opens tomorrow. */
  async function setAvailable(id, dishId, on, hours = 0) {
    const h = check.int(hours, 'Hours', { min: -1, max: 72 }), back = on || !h ? null : h > 0 ? Date.now() + h * HOUR : dayStart() + DAY + (await db.one('restaurants', { id })).opens * MIN;
    return dishOut(await db.take('dishes', { id: dishId, restaurant_id: id, deleted_at: null }, { available: !!on, back_at: back }) ?? missing());
  }
  const sortDishes = async (id, b) => { await sorted('dishes', id, check.ids(b.ids, 'dishes', 300)); return { sections: await menu(id) }; };
  const bringBack = async () => { const due = await db.list('dishes', { back_at: { $lt: Date.now(), $ne: null } }, { limit: 1000 }); for (const d of due) await db.set('dishes', { id: d.id, back_at: d.back_at }, { available: true, back_at: null }); for (const id of new Set(due.map((d) => d.restaurant_id))) live.to('partner', id, 'menu', {}); };
  /** How the last 30 days went for one kitchen. */
  async function numbers(id) {
    const at = { restaurant_id: id, placed_at: { $gt: Date.now() - 30 * DAY } }, when = (c, v = 1) => ({ $sum: { $cond: [c, v, 0] } }), done = { $eq: ['$status', 'delivered'] };
    const [[all], top, hours] = await Promise.all([
      db.agg('orders', [{ $match: at }, { $group: { _id: null, delivered: when(done), rejected: when({ $eq: ['$cancelled_by', 'restaurant'] }), missed: when({ $eq: ['$cancelled_by', 'nobody answered'] }), food: when(done, '$bill.itemTotal'), ms: { $avg: { $cond: [{ $and: ['$ready_at', '$accepted_at'] }, { $subtract: ['$ready_at', '$accepted_at'] }, null] } }, who: { $addToSet: '$user_id' } } }]),
      db.agg('orders', [{ $match: { ...at, status: 'delivered' } }, { $unwind: '$items' }, { $group: { _id: '$items.name', qty: { $sum: '$items.qty' }, sales: { $sum: '$items.total' } } }, { $sort: { qty: -1, _id: 1 } }, { $limit: 8 }]),
      db.agg('orders', [{ $match: { ...at, status: { $ne: 'cancelled' } } }, { $group: { _id: $hour('$placed_at'), orders: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
    ]);
    return { delivered: all?.delivered ?? 0, rejected: all?.rejected ?? 0, missed: all?.missed ?? 0, food: all?.food ?? 0, minutes: all?.ms == null ? null : Math.round(all.ms / MIN), people: all?.who.length ?? 0, top: top.map((x) => ({ name: x._id, qty: x.qty, sales: x.sales })), hours: hours.map((x) => ({ hour: x._id, orders: x.orders })) };
  }
  const removeDish = async (id, dishId) => { if (!await db.set('dishes', { id: dishId, restaurant_id: id, deleted_at: null }, { deleted_at: Date.now() })) missing(); };

  /** A restaurant leaves: its papers and numbers go, its name stays on old bills. */
  async function leave(id) {
    const paper = await db.tx(async (t) => {
      const r = await t.lock('restaurants', { id });
      if (await t.exists('orders', { restaurant_id: id, status: { $nin: ['delivered', 'cancelled'] } })) throw new ApiError(409, 'Finish the running orders first');
      if (await t.exists('orders', { restaurant_id: id, status: 'delivered', restaurant_payout: null }) || await t.exists('adjustments', { restaurant_id: id, payout_id: null })) throw new ApiError(409, 'Your last money has to be paid first. Then you can delete the account.');
      await t.set('restaurants', { id }, { phone: `deleted-${id}`, owner_name: '', upi: '', paper: '', image: '', about: '', open: false, status: 'paused', reason: 'Account deleted' });
      await t.del('notices', { kind: 'partner', person_id: id }); await t.del('chat', { room: `help:partner:${id}` }); await t.set('coupons', { restaurant_id: id }, { active: false });
      return r.paper;
    });
    if (paper) for (const f of [paper, paper.replace('.webp', '-s.webp')]) await fs.promises.rm(path.join(config.dataDir, 'papers', path.basename(f)), { force: true });
  }

  return { signed, offers, setRush, sectionOn, explore, leave, list, home, saved, search: find.search, suggest: find.suggest, history: find.history, detail, menu, mine, saveMine, setOpen, saveSection, sortSections, removeSection, saveDish, setAvailable, sortDishes, bringBack, numbers, removeDish };
}
