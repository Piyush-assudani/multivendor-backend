import crypto from 'node:crypto';
import { check } from '../lib/check.js';
import { cuisineArt } from './art.js';
import { alike, closest, edits, moment, repair, SAME, plain, split, understand } from './words.js';

const DAY = 86_400_000;
/** Of words for the same food only one spelling is right: briyani is never what somebody is corrected to. */
const SPELLED = SAME.flatMap((g) => g.filter((w, i) => !g.slice(0, i).some((v) => edits(v, w) <= 2))).flatMap(split);
/** How much each reason counts in the list of restaurants, 0 to 10. The office may change it. */
export const WEIGHTS = { rating: 7, popular: 6, near: 6, fast: 3, offer: 2, fresh: 3, steady: 3, own: 5 };
/** The order of the list. Few ratings pull towards 4 stars, so one single 5 does not beat a hundred 4.6; new kitchens get a push for three weeks, or nobody would ever find them. */
export const rankSql = (w) => `(${w.rating} * ((stars + 32.0) / (reviews + 8) / 5) + ${w.popular} * LEAST(1, ln(1 + sold) / 6.2) + ${w.near} * exp(-metres / 3500.0) + ${w.fast} * GREATEST(0, 1 - (prep_minutes + rush + metres * 0.0035 + 5) / 60.0) + ${w.offer} * (offer IS NOT NULL)::int + ${w.fresh} * (reviews < 5 AND created_at > now() - interval '21 days')::int + ${w.steady} * (1 - LEAST(missed, 3) / 3.0))::float8`;

/** Search, suggestions and what is searched a lot, on the food that can reach this place. */
export function makeFind({ db, redis, settings, content, quick, near, place, card, dishCard, CARDS }) {
  /** Lines of the office like "chai = tea, cha". */
  const groups = async () => (await content.all()).synonyms.map((l) => l.split(/[=,]/).map((w) => split(w).join(' ')).filter(Boolean)).filter((g) => g.length > 1);
  const pats = (alts) => alts.map((a) => `%${a}%`), starts = (alts) => `\\m(${alts.join('|')})`; // only letters, numbers and spaces come this far

  /** Every word on the menus that reach this place, with how often it is there. Slips are put right against it. */
  const vocabulary = async (q, s, at) => new Map(Object.entries(await quick('words', { lat: q.lat, lng: q.lng }, async () => {
    const rows = await db.all(`SELECT x.name || ' ' || array_to_string(x.cuisines, ' ') || ' ' || (SELECT string_agg(d.name, ' ') FROM dishes d WHERE d.restaurant_id = x.id AND d.deleted_at IS NULL) t FROM (${CARDS}) x WHERE metres <= $3`, at.lat, at.lng, s.maxKm * 1000), n = {};
    for (const w of [...rows.flatMap((r) => split(r.t ?? '')), ...SPELLED]) if (w.length > 2 && !/^\d+$/.test(w)) n[w] = (n[w] ?? 0) + 1; return n;
  })));

  /** Dishes that fit, best first: how well the words match, then how much it is loved, how near it is and how fast it comes. */
  async function dishes(q, s, at, u, { loose = false, limit = 40 } = {}) {
    const p = [at.lat, at.lng, s.maxKm * 1000], $ = (v) => `$${p.push(v)}`, where = ['x.metres <= $3', 'd.deleted_at IS NULL', 'd.available'], score = [];
    for (const alts of u.words) {
      if (loose) { const w = $(alts[0]); where.push(`word_similarity(${w}, d.name) >= 0.35`); score.push(`3 * word_similarity(${w}, d.name)`); continue; }
      const a = $(pats(alts)), r = $(starts(alts));
      where.push(`(d.name ILIKE ANY(${a}) OR c.name ILIKE ANY(${a}) OR d.about ILIKE ANY(${a}))`);
      score.push(`CASE WHEN d.name ~* ${r} THEN 4 WHEN d.name ILIKE ANY(${a}) THEN 2.5 WHEN c.name ILIKE ANY(${a}) THEN 2.2 ELSE .7 END`);
    }
    if (u.text && !loose) score.push(`CASE WHEN lower(d.name) = ${$(u.text)} THEN 3 WHEN starts_with(lower(d.name), $${p.length}) THEN 1.5 ELSE 0 END`);
    if (q.veg === '1') where.push('x.pure_veg'); if (q.veg === '1' || q.veg === '2' || u.diet === 'veg') where.push("d.diet = 'veg'"); else if (u.diet === 'nonveg') where.push("d.diet <> 'veg'");
    const max = check.num(q.max, u.max, { min: 0, max: 5000 }); if (max) where.push(`d.price <= ${$(max)}`);
    if (u.fast || q.fast === '1') where.push('x.prep_minutes + x.rush + x.metres * 0.0035 + 5 <= 30');
    if (q.rating === '1') where.push('x.reviews > 0 AND x.stars >= 4 * x.reviews'); if (u.offers || q.offers === '1') where.push('x.offer IS NOT NULL');
    score.push(`.35 * ln(1 + d.sold) + (d.star)::int * .4 + ${u.top ? 3 : 1} * ((x.stars + 32.0) / (x.reviews + 8) / 5) + 1.2 * exp(-x.metres / 3500.0) + (d.image <> '')::int * .15`);
    const by = { price: 'price, score DESC', time: 'prep_minutes + rush + metres * 0.0035, score DESC', rating: 'stars::real / GREATEST(1, reviews) DESC, score DESC' }, order = Object.hasOwn(by, q.sort ?? '') ? by[q.sort] : 'score DESC';
    // one kitchen cannot fill the whole page
    return db.all(`SELECT * FROM (SELECT y.*, row_number() OVER (PARTITION BY restaurant_id ORDER BY score DESC, id) nth FROM (SELECT d.*, c.name section, x.name restaurant, x.now_open, x.metres, x.prep_minutes, x.rush, x.stars, x.reviews, x.offer, (${score.join(' + ')})::float8 score FROM (${CARDS}) x JOIN dishes d ON d.restaurant_id = x.id JOIN sections c ON c.id = d.section_id WHERE ${where.join(' AND ')}) y) z WHERE nth <= 5 ORDER BY now_open DESC, ${order}, id LIMIT ${limit}`, ...p);
  }
  async function places(q, s, at, u, loose) {
    const p = [at.lat, at.lng, s.maxKm * 1000], $ = (v) => `$${p.push(v)}`, w = (await content.all()).ranking, where = ['metres <= $3'], hit = ['d.restaurant_id = x.id', 'd.deleted_at IS NULL'], self = [], own = [];
    for (const alts of u.words) {
      if (loose) { const t = $(alts[0]); hit.push(`word_similarity(${t}, d.name) >= 0.35`); self.push(`word_similarity(${t}, x.name) >= 0.35`); own.push(`4 * word_similarity(${t}, x.name)`); continue; }
      const a = $(pats(alts)), r = $(starts(alts)); hit.push(`(d.name ILIKE ANY(${a}) OR c.name ILIKE ANY(${a}))`); self.push(`(x.name ILIKE ANY(${a}) OR array_to_string(x.cuisines, ' ') ILIKE ANY(${a}))`); own.push(`CASE WHEN x.name ~* ${r} THEN 9 WHEN x.name ILIKE ANY(${a}) THEN 6 WHEN array_to_string(x.cuisines, ' ') ILIKE ANY(${a}) THEN 5 ELSE 0 END`);
    }
    const max = check.num(q.max, u.max, { min: 0, max: 5000 }); if (max) hit.push(`d.price <= ${$(max)}`);
    if (u.diet === 'veg') hit.push("d.diet = 'veg'"); else if (u.diet === 'nonveg') hit.push("d.diet <> 'veg'");
    if (q.veg === '1') where.push('pure_veg'); if (q.veg === '2') hit.push("d.diet = 'veg'"); if (q.rating === '1') where.push('reviews > 0 AND stars >= 4 * reviews'); if (u.offers || q.offers === '1') where.push('offer IS NOT NULL'); if (u.fast || q.fast === '1') where.push('prep_minutes + rush + metres * 0.0035 + 5 <= 30');
    where.push(`(hits > 0${self.length && !max && !u.diet ? ` OR (${self.join(' AND ')})` : ''})`);
    const by = { time: 'prep_minutes + rush + metres * 0.0035', rating: 'stars::real / GREATEST(1, reviews) DESC' }, order = Object.hasOwn(by, q.sort ?? '') ? `${by[q.sort]}, ` : '';
    const rows = await db.all(`SELECT *, (${[...own, `2 * ln(1 + hits)`, `.25 * ${rankSql(w)}`].join(' + ')})::float8 score FROM (SELECT x.*, (SELECT count(*) FROM dishes d JOIN sections c ON c.id = d.section_id WHERE ${hit.join(' AND ')}) hits FROM (${CARDS}) x) x WHERE ${where.join(' AND ')} ORDER BY now_open DESC, ${order}score DESC, id LIMIT 20`, ...p);
    return rows.map((r) => ({ ...card(r, s), hits: r.hits }));
  }

  /** The whole answer for one search. */
  async function search(raw, userId, who = '') {
    const term = check.text(raw.q, 'Search', { max: 60 }), u = understand(term, await groups()), rules = u.max || u.diet || u.fast || u.top || u.offers;
    const empty = { restaurants: [], dishes: [], meant: '', understood: [] }; if (term.length < 2 || (!u.words.length && !rules)) return empty;
    const q = { ...near(raw), q: term.toLowerCase() };
    const found = { ...await quick('search', q, async () => {
      const s = await settings(), at = place(q); let loose = false, right = '', [d, r] = await Promise.all([dishes(q, s, at, u), places(q, s, at, u)]);
      if (!d.length && !r.length && u.words.length) { const fix = repair(u.words, await vocabulary(q, s, at)); if (fix.meant) { const v = { ...understand(fix.meant, await groups()), max: u.max, diet: u.diet, fast: u.fast, top: u.top, offers: u.offers }; [d, r] = await Promise.all([dishes(q, s, at, v), places(q, s, at, v)]); if (d.length || r.length) right = fix.meant; } }
      if (!d.length && !r.length && u.words.length) { loose = true; [d, r] = await Promise.all([dishes(q, s, at, u, { loose }), places(q, s, at, u, loose)]); }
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
      const s = await settings(), q = near(raw), at = place(q), base = [at.lat, at.lng, s.maxKm * 1000], veg = q.veg === '1' || q.veg === '2' ? "AND d.diet = 'veg'" : '', groupsNow = await groups(), same = [...groupsNow, ...understand(term, groupsNow).words.filter((w) => w.length > 1)];
      const reach = await db.all(`SELECT id, name, cuisines, area, image, now_open, sold, prep_minutes + rush + metres * 0.0035 + 5 <= 30 quick FROM (${CARDS}) x WHERE metres <= $3 ${q.veg === '1' ? 'AND pure_veg' : ''}`, ...base); if (!reach.length) return { list: [] };
      const begins = (name) => { const n = split(name); return ws.every((w) => n.some((x) => x.startsWith(w))); }, ids = reach.map((r) => r.id);
      const kinds = [...new Set(reach.flatMap((r) => r.cuisines))], art = cuisineArt(kinds), re = ws.map((w, i) => `d.name ~* ('\\m' || $${i + 2})`).join(' AND ');
      const some = (where, p) => db.all(`SELECT min(d.name) name, max(d.image) image, count(DISTINCT d.restaurant_id)::int n, min(d.price) price FROM dishes d WHERE d.restaurant_id = ANY($1) AND d.deleted_at IS NULL AND d.available ${veg} AND ${where} GROUP BY regexp_replace(lower(d.name), ',.*$', '') ORDER BY (min(lower(d.name)) LIKE $${p.length + 1}) DESC, sum(d.sold) DESC, count(*) DESC, 1 LIMIT 6`, ...p, `${ws[0]}%`);
      let d = await some(re, [ids, ...ws]);
      if (d.length < 3) { const alts = [...new Set(same.filter((g) => g.some((x) => x.startsWith(term))).flat())]; if (alts.length) d = [...d, ...(await some('d.name ILIKE ANY($2)', [ids, alts.map((a) => `%${a}%`)])).filter((x) => !d.some((y) => y.name === x.name))].slice(0, 6); }
      const r = reach.filter((x) => begins(x.name)).sort((a, b) => b.now_open - a.now_open || b.sold - a.sold).slice(0, 3), c = kinds.filter(begins).slice(0, 2);
      if (!d.length && !r.length && !c.length && term.length > 2) { // a slip of the finger
        const known = await vocabulary(q, s, at), fixed = ws.map((w) => known.has(w) ? w : closest(w, known) || w); d = fixed.join() === ws.join() ? await some('word_similarity($2, d.name) >= 0.35', [ids, term]) : await some(fixed.map((w, i) => `d.name ILIKE ANY($${i + 2})`).join(' AND '), [ids, ...fixed.map((w) => pats(understand(w, groupsNow).words[0] ?? [w]))]); c.push(...kinds.filter((k) => fixed.every((w) => k.toLowerCase().includes(w))).slice(0, 1)); if (!c.length) c.push(...kinds.filter((k) => alike(term, k.toLowerCase()) >= .4).slice(0, 1)); r.push(...reach.filter((x) => split(x.name).some((n) => alike(term, n) >= .4)).slice(0, 2)); }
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
      const rows = await db.all("SELECT o.restaurant_id id, count(*)::int n, r.cuisines FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.user_id = $1 AND o.status = 'delivered' AND o.placed_at > now() - interval '180 days' GROUP BY 1, 3", userId), kinds = {};
      for (const r of rows) for (const c of r.cuisines) kinds[c] = (kinds[c] ?? 0) + r.n;
      return { places: Object.fromEntries(rows.map((r) => [r.id, r.n])), kinds: Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 4).map((x) => x[0]) };
    });
  }
  return { search, suggest, trending, history, moment };
}
