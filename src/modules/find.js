import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { cuisineArt } from './art.js';
import { DAY } from '../lib/time.js';
import { alike, closest, edits, moment, repair, SAME, plain, split, understand, within } from './words.js';

/** Of words for the same food only one spelling is right: briyani is never what somebody is corrected to. */
const SPELLED = SAME.flatMap((g) => g.filter((w, i) => !g.slice(0, i).some((v) => edits(v, w) <= 2))).flatMap(split);
/** How much each reason counts in the list of restaurants, 0 to 10. The office may change it. */
export const WEIGHTS = { rating: 7, popular: 6, near: 6, fast: 3, offer: 2, fresh: 3, steady: 3, own: 5 };
/** The order of the list. Few ratings pull towards 4 stars, so one single 5 does not beat a hundred 4.6; new kitchens get a push for three weeks, or nobody would ever find them. */
export const rank = (w, r) => w.rating * ((r.stars + 32) / (r.reviews + 8) / 5) + w.popular * Math.min(1, Math.log(1 + r.sold) / 6.2) + w.near * Math.exp(-r.metres / 3500) + w.fast * Math.max(0, 1 - (r.prep_minutes + r.rush + r.metres * 0.0035 + 5) / 60) + w.offer * !!r.offer + w.fresh * (r.reviews < 5 && r.created_at > Date.now() - 21 * DAY) + w.steady * (1 - Math.min(r.missed, 3) / 3);

/** Search, suggestions and what is searched a lot, on the food that can reach this place. */
export function makeFind({ db, redis, settings, content, quick, near, place, card, dishCard, around, sold, whole, quickly, loved }) {
  /** Lines of the office like "chai = tea, cha". */
  const groups = async () => (await content.all()).synonyms.map((l) => l.split(/[=,]/).map((w) => split(w).join(' ')).filter(Boolean)).filter((g) => g.length > 1);
  /** Whether one of these words is somewhere in the text, and whether a word of the text begins with it. Only letters, numbers and spaces come this far. */
  const inside = (alts, t) => alts.some((a) => t.toLowerCase().includes(a)), begun = (alts, t) => { const s = ` ${split(t).join(' ')}`; return alts.some((a) => s.includes(` ${a}`)); };
  const kitchens = (q, s, at) => around(at, s.maxKm * 1000), slow = (r) => r.prep_minutes + r.rush + r.metres * 0.0035, mark = (r) => r.stars / Math.max(1, r.reviews);

  /** Every word on the menus that reach this place, with how often it is there. Slips are put right against it. */
  const vocabulary = async (q, s, at) => new Map(Object.entries(await quick('words', { lat: q.lat, lng: q.lng }, async () => {
    const rows = await kitchens(q, s, at), n = {};
    for (const w of [...rows.flatMap((r) => split([r.name, ...r.cuisines, ...r.dishes.map((d) => d.name)].join(' '))), ...SPELLED]) if (w.length > 2 && !/^\d+$/.test(w)) n[w] = (n[w] ?? 0) + 1; return n;
  })));

  const sectionNames = async (places) => new Map((await db.list('sections', { restaurant_id: { $in: places.map((r) => r.id) } }, { project: { name: 1 } })).map((c) => [c.id, c.name]));
  /** Dishes that fit, best first: how well the words match, then how much it is loved, how near it is and how fast it comes. */
  async function dishes(q, s, places, names, u, { loose = false, limit = 40 } = {}) {
    const max = check.num(q.max, u.max, { min: 0, max: 5000 }), veg = q.veg === '1' || q.veg === '2' || u.diet === 'veg', out = [];
    for (const r of places) {
      if ((q.veg === '1' && !r.pure_veg) || ((u.fast || q.fast === '1') && !quickly(r)) || (q.rating === '1' && !loved(r)) || ((u.offers || q.offers === '1') && !r.offer)) continue;
      const some = [];
      for (const d of r.dishes) {
        if (!d.available || (max && d.price > max) || (veg ? d.diet !== 'veg' : u.diet === 'nonveg' && d.diet === 'veg')) continue; let score = 0, fits = true;
        for (const alts of u.words) {
          if (loose) { const w = within(alts[0], d.name); if (w < .35) { fits = false; break; } score += 3 * w; continue; }
          const n = begun(alts, d.name) ? 4 : inside(alts, d.name) ? 2.5 : inside(alts, names.get(d.section_id) ?? '') ? 2.2 : inside(alts, d.about) ? .7 : 0; if (!n) { fits = false; break; } score += n;
        }
        if (!fits) continue; const low = d.name.toLowerCase(); if (u.text && !loose) score += low === u.text ? 3 : low.startsWith(u.text) ? 1.5 : 0;
        some.push({ ...sold(r)(d), score: score + .35 * Math.log(1 + d.sold) + d.star * .4 + (u.top ? 3 : 1) * ((r.stars + 32) / (r.reviews + 8) / 5) + 1.2 * Math.exp(-r.metres / 3500) + (d.image !== '') * .15 });
      }
      out.push(...some.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, 5)); // one kitchen cannot fill the whole page
    }
    const by = { price: (a, b) => a.price - b.price, time: (a, b) => slow(a) - slow(b), rating: (a, b) => mark(b) - mark(a) }, order = Object.hasOwn(by, q.sort ?? '') ? by[q.sort] : () => 0;
    return whole(out.sort((a, b) => b.now_open - a.now_open || order(a, b) || b.score - a.score || a.id - b.id).slice(0, limit));
  }
  async function places(q, s, all, names, u, loose) {
    const w = (await content.all()).ranking, max = check.num(q.max, u.max, { min: 0, max: 5000 }), out = [];
    for (const r of all) {
      if ((q.veg === '1' && !r.pure_veg) || (q.rating === '1' && !loved(r)) || ((u.offers || q.offers === '1') && !r.offer) || ((u.fast || q.fast === '1') && !quickly(r))) continue;
      const hits = r.dishes.filter((d) => (!max || d.price <= max) && (u.diet === 'veg' || q.veg === '2' ? d.diet === 'veg' : u.diet !== 'nonveg' || d.diet !== 'veg') && u.words.every((a) => (loose ? within(a[0], d.name) >= .35 : inside(a, d.name) || inside(a, names.get(d.section_id) ?? '')))).length;
      const kinds = r.cuisines.join(' '), self = u.words.length && !max && !u.diet && u.words.every((a) => (loose ? within(a[0], r.name) >= .35 : inside(a, r.name) || inside(a, kinds))); if (!hits && !self) continue;
      const own = u.words.reduce((n, a) => n + (loose ? 4 * within(a[0], r.name) : begun(a, r.name) ? 9 : inside(a, r.name) ? 6 : inside(a, kinds) ? 5 : 0), 0);
      out.push({ ...r, hits, score: own + 2 * Math.log(1 + hits) + .25 * rank(w, r) });
    }
    const by = { time: (a, b) => slow(a) - slow(b), rating: (a, b) => mark(b) - mark(a) }, order = Object.hasOwn(by, q.sort ?? '') ? by[q.sort] : () => 0;
    return out.sort((a, b) => b.now_open - a.now_open || order(a, b) || b.score - a.score || a.id - b.id).slice(0, 20).map((r) => ({ ...card(r, s), hits: r.hits }));
  }

  /** The whole answer for one search. */
  async function search(raw, userId, who = '') {
    const term = check.text(raw.q, 'Search', { max: 60 }), u = understand(term, await groups()), rules = u.max || u.diet || u.fast || u.top || u.offers;
    const empty = { restaurants: [], dishes: [], meant: '', understood: [] }; if (term.length < 2 || (!u.words.length && !rules)) return empty;
    const q = { ...near(raw), q: term.toLowerCase() };
    const found = { ...await quick('search', q, async () => {
      const s = await settings(), at = place(q), all = await kitchens(q, s, at), names = await sectionNames(all), both = (v, l = false) => Promise.all([dishes(q, s, all, names, v, { loose: l }), places(q, s, all, names, v, l)]); let loose = false, right = '', [d, r] = await both(u);
      if (!d.length && !r.length && u.words.length) { const fix = repair(u.words, await vocabulary(q, s, at)); if (fix.meant) { const v = { ...understand(fix.meant, await groups()), max: u.max, diet: u.diet, fast: u.fast, top: u.top, offers: u.offers }; [d, r] = await both(v); if (d.length || r.length) right = fix.meant; } }
      if (!d.length && !r.length && u.words.length) { loose = true; [d, r] = await both(u, true); }
      return { restaurants: r, dishes: d.map((x) => ({ ...dishCard(x, s), score: x.score })), meant: right, loose,
        understood: [u.max && `Under ₹${u.max}`, u.diet === 'veg' && 'Veg', u.diet === 'nonveg' && 'Egg and non-veg', u.fast && 'Under 30 min', u.top && 'Best rated', u.offers && 'With an offer'].filter(Boolean) };
    }) };
    // where this person ordered before comes a little higher; that is never part of the shared answer
    if (userId && !raw.sort) { const h = await history(userId); const lift = (id) => (h.places[id] ? 1.2 : 0); found.dishes = found.dishes.map((d, i) => [d, i]).sort(([a, i], [b, j]) => b.open - a.open || (b.score + lift(b.restaurantId)) - (a.score + lift(a.restaurantId)) || i - j).map(([d]) => d); }
    const { dishes: list, ...rest } = found, out = { ...empty, ...rest, dishes: list.map(({ score, ...d }) => d) };
    // only words that really are on a menu are counted, so nobody's phone number ever shows up as "trending"
    delete out.loose;
    if (raw.done === '1' && !found.loose && !out.meant && u.text && (out.dishes.length || out.restaurants.length)) await count(q, u, who, out).catch(() => {});
    return out;
  }

  // ------- what is searched a lot around here -------
  const cell = (q) => `${Math.round(q.lat * 5)}:${Math.round(q.lng * 5)}`, dayKey = (q, ago) => redis.k(`trend:${cell(q)}:${new Date(Date.now() - ago * DAY).toISOString().slice(0, 10)}`);
  async function count(q, u, who, out) {
    const all = [...out.dishes.map((d) => plain(d.name).toLowerCase()), ...out.dishes.map((d) => d.name.toLowerCase()), ...out.restaurants.flatMap((r) => r.cuisines.map((c) => c.toLowerCase()))].join(' | ');
    if (!u.text.split(' ').every((w) => all.includes(w)) || /\d/.test(u.text)) return;
    const once = redis.k(`trended:${crypto.createHash('sha256').update(`${who}:${u.text}`).digest('base64url').slice(0, 22)}`); if (!await redis.client.set(once, 1, 'EX', 86_400, 'NX')) return;
    await redis.client.multi().zincrby(dayKey(q, 0), 1, u.text).expire(dayKey(q, 0), 8 * 86_400).exec();
  }
  /** Of the last seven days, newer days count more. Until enough people searched, what sells best fills the list. */
  async function trending(q, names) {
    const days = [0, 1, 2, 3, 4, 5, 6], raw = await redis.client.zunion(7, ...days.map((d) => dayKey(q, d)), 'WEIGHTS', ...days.map((d) => 7 - d), 'WITHSCORES').catch(() => []), seen = [];
    for (let i = raw.length - 2; i >= 0; i -= 2) if (Number(raw[i + 1]) >= 14) seen.push([Number(raw[i + 1]), raw[i]]); // at least two people today
    const list = [...seen.sort((a, b) => b[0] - a[0]).map((x) => x[1]), ...names.map((n) => plain(n).toLowerCase())], out = [];
    for (const t of list) if (!out.some((o) => o === t || o.includes(t) || t.includes(o))) out.push(t); return out.slice(0, 8).map((t) => t[0].toUpperCase() + t.slice(1));
  }

  /** While somebody types: kinds of food, dishes and restaurants that begin like this, and a few complete ideas. */
  async function suggest(raw) {
    const term = check.text(raw.q, 'Search', { max: 40 }).toLowerCase(), ws = split(term).slice(0, 4); if (!ws.length) return { list: [] };
    return quick('suggest', { ...near(raw), q: ws.join(' ') }, async () => {
      const s = await settings(), q = near(raw), at = place(q), veg = q.veg === '1' || q.veg === '2', groupsNow = await groups(), same = [...groupsNow, ...understand(term, groupsNow).words.filter((w) => w.length > 1)];
      const reach = (await kitchens(q, s, at)).filter((r) => q.veg !== '1' || r.pure_veg).map((r) => ({ ...r, quick: quickly(r) })); if (!reach.length) return { list: [] };
      const begins = (name) => { const n = split(name); return ws.every((w) => n.some((x) => x.startsWith(w))); };
      const kinds = [...new Set(reach.flatMap((r) => r.cuisines))], art = cuisineArt(kinds);
      /** The names of dishes that fit, each once: how many kitchens have it, and from which price. */
      const some = (fits) => {
        const g = new Map(); for (const x of reach) for (const d of x.dishes) if (d.available && (!veg || d.diet === 'veg') && fits(d.name)) { const k = d.name.toLowerCase().replace(/,.*$/, ''), a = g.get(k) ?? { name: d.name, image: '', at: new Set(), price: d.price, sold: 0, n: 0 }; g.set(k, { name: d.name < a.name ? d.name : a.name, image: d.image > a.image ? d.image : a.image, at: a.at.add(x.id), price: Math.min(a.price, d.price), sold: a.sold + d.sold, n: a.n + 1 }); }
        const first = (a) => a.name.toLowerCase().startsWith(ws[0]); return [...g.values()].sort((a, b) => first(b) - first(a) || b.sold - a.sold || b.n - a.n || (a.name < b.name ? -1 : 1)).slice(0, 6).map((a) => ({ name: a.name, image: a.image, n: a.at.size, price: a.price }));
      };
      let d = some((t) => ws.every((w) => begun([w], t)));
      if (d.length < 3) { const alts = [...new Set(same.filter((g) => g.some((x) => x.startsWith(term))).flat())]; if (alts.length) d = [...d, ...some((t) => inside(alts, t)).filter((x) => !d.some((y) => y.name === x.name))].slice(0, 6); }
      const r = reach.filter((x) => begins(x.name)).sort((a, b) => b.now_open - a.now_open || b.sold - a.sold || a.id - b.id).slice(0, 3), c = kinds.filter(begins).slice(0, 2);
      if (!d.length && !r.length && !c.length && term.length > 2) { // a slip of the finger
        const known = await vocabulary(q, s, at), fixed = ws.map((w) => known.has(w) ? w : closest(w, known) || w); d = fixed.join() === ws.join() ? some((t) => within(term, t) >= .35) : some((t) => fixed.every((w) => inside(understand(w, groupsNow).words[0] ?? [w], t))); c.push(...kinds.filter((k) => fixed.every((w) => k.toLowerCase().includes(w))).slice(0, 1)); if (!c.length) c.push(...kinds.filter((k) => alike(term, k.toLowerCase()) >= .4).slice(0, 1)); r.push(...reach.filter((x) => split(x.name).some((n) => alike(term, n) >= .4)).slice(0, 2)); }
      const list = [...c.map((n) => ({ type: 'cuisine', text: n, sub: 'Kind of food', image: art[n] ?? '' })), ...d.map((x) => ({ type: 'dish', text: plain(x.name), sub: x.n > 1 ? `${x.n} restaurants, from ₹${x.price}` : `From ₹${x.price}`, image: x.image })), ...r.map((x) => ({ type: 'restaurant', id: x.id, text: x.name, sub: x.now_open ? x.area : 'Closed now', image: x.image }))];
      const top = c[0] ?? (d[0] && plain(d[0].name)); // an idea is only shown when it finds something
      const stem = c[0]?.toLowerCase().slice(0, 5), costs = c[0] ? d.filter((x) => x.name.toLowerCase().includes(stem)).map((x) => x.price) : d.length ? [d[0].price] : [];
      if (top && costs.length) list.splice(Math.min(3, list.length), 0, { type: 'idea', text: `${top} under ₹${(Math.floor(Math.min(...costs) / 50) + 1) * 50}`, sub: 'Search with a price', image: '' }, ...(c[0] && reach.some((x) => x.quick && x.now_open && x.cuisines.includes(c[0])) ? [{ type: 'idea', text: `${top} in 30 min`, sub: 'Only what comes fast', image: '' }] : []));
      return { list: list.slice(0, 10) };
    });
  }

  /** What somebody ordered in the last half year: restaurants, dishes and kinds of food. */
  async function history(userId) {
    return redis.cached(`history:${userId}`, 60, async () => {
      const list = await db.agg('orders', [{ $match: { user_id: userId, status: 'delivered', placed_at: { $gt: Date.now() - 180 * DAY } } }, { $group: { _id: '$restaurant_id', n: { $sum: 1 } } }]), shops = new Map((await db.list('restaurants', { id: { $in: list.map((x) => x._id) } }, { project: { cuisines: 1 } })).map((r) => [r.id, r.cuisines])), rows = list.map((x) => ({ id: x._id, n: x.n, cuisines: shops.get(x._id) ?? [] })), kinds = {};
      for (const r of rows) for (const c of r.cuisines) kinds[c] = (kinds[c] ?? 0) + r.n;
      return { places: Object.fromEntries(rows.map((r) => [r.id, r.n])), kinds: Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0]) };
    });
  }
  return { search, suggest, trending, history, moment };
}
