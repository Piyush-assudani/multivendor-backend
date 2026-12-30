/** Understands what somebody types into the search: "veg biryani under 200", "jaldi momos", "best pizza near me". */

/** Words for the same food. A list of the office comes on top. */
export const SAME = [['tea', 'chai'], ['chicken', 'murgh', 'murg'], ['egg', 'anda', 'omelette'], ['potato', 'aloo', 'alu'], ['cauliflower', 'gobi', 'gobhi'], ['curd', 'dahi', 'raita'], ['rice', 'chawal', 'pulao'], ['roti', 'chapati', 'phulka', 'rotli', 'fulka'], ['sweets', 'mithai', 'dessert', 'meetha'], ['cold drink', 'coke', 'soda', 'soft drink'], ['chhaas', 'chaas', 'buttermilk'], ['khaman', 'dhokla'], ['fries', 'french fries'], ['pani puri', 'golgappa', 'gol gappa', 'puchka'], ['paneer', 'panir'], ['noodles', 'chowmein', 'chow mein', 'hakka'], ['biryani', 'biriyani', 'briyani', 'biriani'], ['lentil', 'dal', 'daal'], ['burger', 'burgar'], ['coffee', 'cappuccino', 'kaapi'], ['ice cream', 'icecream', 'sundae', 'kulfi'], ['chole', 'chickpea', 'chana', 'chhole'], ['wrap', 'roll', 'frankie'], ['paratha', 'parantha', 'parotta']];
/** Words for many foods at once. Only this way round: who searches a roll does not want samosas. */
const MANY = { snack: ['roll', 'fries', 'puri', 'pav', 'momo', 'sandwich', 'samosa', 'vada', 'khaman', 'burger', 'chaat'], breakfast: ['idli', 'dosa', 'poha', 'paratha', 'sandwich', 'upma', 'khaman', 'omelette'], lunch: ['thali', 'dal', 'rice', 'pulao', 'biryani', 'paneer', 'roti'], dinner: ['biryani', 'thali', 'paneer', 'chicken', 'noodles', 'pizza', 'dal'], drink: ['coffee', 'tea', 'chai', 'lassi', 'juice', 'shake', 'chhaas', 'soda', 'cappuccino'], bread: ['roti', 'naan', 'paratha', 'kulcha', 'pav'] };
MANY.nashta = MANY.breakfast; MANY.namkeen = MANY.snack; MANY.beverage = MANY.drink;
const SKIP = new Set(['food', 'order', 'me', 'the', 'a', 'an', 'ka', 'ki', 'ke', 'ko', 'wala', 'wali', 'and', 'with', 'for', 'in', 'of', 'some', 'online', 'delivery', 'please', 'mujhe', 'chahiye', 'khana', 'restaurant', 'restaurants', 'near', 'nearby', 'paas']);
export const split = (s) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** burgers finds burger, momos finds momo. */
const bare = (w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

export function understand(raw, more = []) {
  let s = ` ${raw.toLowerCase().replace(/\s+/g, ' ').trim()} `; const out = { max: 0, diet: '', fast: false, top: false, offers: false };
  const take = (re, fn) => { s = s.replace(re, (...m) => { fn(...m); return ' '; }); };
  take(/\b(?:under|within|in)?\s*(?:20|25|30)\s*min(?:ute)?s?\b/g, () => { out.fast = true; }); take(/\b(fast|quick|quickly|jaldi)\b/g, () => { out.fast = true; });
  const price = (n) => { out.max = Math.min(5000, Math.max(10, Number(n))); };
  take(/\b(?:under|below|upto|up to|within|less than|max)\s*(?:rs\.?|₹|inr)?\s*(\d{2,4})\s*(?:rs|rupees|rupaye|\/-)?/g, (_, n) => price(n)); take(/(?:rs\.?|₹)?\s*(\d{2,4})\s*(?:rs|rupees|rupaye|₹)?\s*(?:se kam|ke andar|tak|or less)\b/g, (_, n) => price(n)); take(/₹\s*(\d{2,4})\b/g, (_, n) => price(n));
  take(/\b(cheap|sasta|sasti|saste|budget)\b/g, () => { out.max ||= 150; }); take(/\bnon[- ]?veg(?:etarian)?\b/g, () => { out.diet = 'nonveg'; }); take(/\b(?:pure\s+)?veg(?:etarian)?\b/g, () => { out.diet ||= 'veg'; });
  take(/\b(best|top|top rated|famous|popular|mashhoor)\b/g, () => { out.top = true; }); take(/\b(offers?|discount|deals?)\b/g, () => { out.offers = true; });
  const groups = [...SAME, ...more], text = split(s).filter((w) => !SKIP.has(w)).slice(0, 5), all = ` ${text.join(' ')} `, words = []; let left = all;
  // "gol gappa" is one thing, so words that belong together are found first
  for (const g of groups) for (const w of g) if (w.includes(' ') && left.includes(` ${w} `)) { words.push([...new Set([w, ...g])]); left = left.replace(` ${w} `, ' '); break; }
  for (const w of split(left)) if (w.length > 1) { const b = bare(w), g = groups.filter((x) => x.includes(w) || x.includes(b)).flat(); words.push([...new Set([b, ...g, ...(MANY[b] ?? [])])]); }
  return { ...out, text: text.join(' '), words };
}

const tri = (s) => { const t = `  ${s} `, r = new Set(); for (let i = 0; i < t.length - 2; i++) r.add(t.slice(i, i + 3)); return r; };
/** How much of what was typed is somewhere in a longer text, 0 to 1, by groups of three letters. Works for one word and for a whole sentence. */
export function within(typed, text) { const parts = (s) => new Set(split(s).flatMap((w) => [...tri(w)])), a = parts(typed), b = parts(text); let n = 0; for (const t of a) if (b.has(t)) n++; return a.size ? n / a.size : 0; }
/** How alike two words are, 0 to 1, by the groups of three letters they share. */
export function alike(a, b) { const x = tri(a), y = tri(b); let n = 0; for (const t of x) if (y.has(t)) n++; return n / (x.size + y.size - n); }
/** How many letters have to be put in, taken out, changed or swapped to get from one word to the other. */
export function edits(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]); for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) { d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1); }
  return d[a.length][b.length];
}
/** The word of a menu that somebody meant: "briyni" is biryani. '' when none is close. The most common one wins a tie. */
export function closest(w, known) {
  const most = w.length >= 6 ? 2 : w.length >= 4 ? 1 : 0; let best = '', score = 99;
  for (const [k, n] of known) { if (Math.abs(k.length - w.length) > most || k.length < 3) continue; const e = edits(w, k); if (e > most) continue; const v = e + (k[0] === w[0] ? 0 : .6) - Math.min(.4, Math.log1p(n) / 10); if (v < score) { score = v; best = k; } }
  return best;
}
/** The words with slips put right, and the sentence to show. known is a map from a word to how often it is on the menus. */
export function repair(words, known) {
  const list = [...known.keys()]; let changed = false;
  const said = words.map((alts) => { if (alts.some((a) => list.some((k) => k.includes(a) || a.includes(' ')))) return alts; const c = closest(alts[0], known); if (!c) return alts; changed = true; return [c]; });
  return { words: said, meant: changed ? said.map((a) => a[0]).join(' ') : '' };
}
/** "Gulab jamun, 4 pieces" is searched as "Gulab jamun". */
export const plain = (name) => name.replace(/,.*$/, '').replace(/\s*\(.*\)$/, '').trim();

/** What people eat at this time of the day in India. */
export function moment(now = new Date()) {
  const h = (now.getUTCHours() + (now.getUTCMinutes() + 30) / 60 + 5) % 24;
  return h >= 5 && h < 11 ? { key: 'breakfast', title: 'Good for breakfast', like: ['idli', 'dosa', 'poha', 'paratha', 'sandwich', 'coffee', 'tea', 'chai', 'khaman', 'upma', 'omelette', 'juice'] }
    : h >= 11 && h < 16 ? { key: 'lunch', title: 'Right for lunch', like: ['thali', 'dal', 'paneer', 'roti', 'rice', 'pulao', 'biryani', 'chole', 'chhaas', 'curry', 'bowl'] }
    : h >= 16 && h < 19 ? { key: 'snacks', title: 'Evening snacks', like: ['roll', 'burger', 'fries', 'puri', 'pav', 'momo', 'coffee', 'tea', 'sandwich', 'khaman', 'samosa', 'chaat'] }
    : h >= 19 && h < 23 ? { key: 'dinner', title: 'Dinner is near', like: ['biryani', 'paneer', 'chicken', 'pizza', 'noodles', 'dal', 'thali', 'roti', 'dosa', 'burger'] }
    : { key: 'night', title: 'Late night cravings', like: ['ice cream', 'sundae', 'gulab', 'cake', 'pizza', 'burger', 'roll', 'coffee', 'noodles', 'momo'] };
}
