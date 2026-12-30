import { bad } from '../lib/errors.js';
import { extras } from './art.js';
import { WEIGHTS } from './find.js';

/** Everything the apps say and show that is not data: the office changes it in the panel and all phones have it at once, without a new version in the stores. */
export const HOME = ['quick', 'banners', 'offers', 'coupons', 'cuisines', 'again', 'moment', 'budget', 'forYou', 'explore', 'popular', 'recent'];
export const FILTERS = ['offers', 'rating', 'fast', 'cheap', 'veg', 'favorites'];
const GO = ['none', 'restaurant', 'cuisine', 'filter', 'search', 'invite', 'help'];
const defaults = {
  notice: { customer: '', partner: '', rider: '' },
  hints: ['biryani', 'masala dosa', 'pizza', 'pav bhaji', 'momos'],
  home: [['quick', ''], ['banners', ''], ['offers', ''], ['cuisines', 'What do you feel like eating?'], ['coupons', ''], ['again', 'Order again'], ['moment', ''], ['budget', 'Small price, full plate'], ['forYou', 'Picked for you'], ['explore', 'Explore'], ['popular', 'Popular around you'], ['recent', 'You looked at']].map(([type, title]) => ({ type, on: type !== 'explore', title })),
  // searches that are ready to tap; words for the same food; how much each reason counts in the list; which reminders write themselves
  quickSearches: ['Biryani under ₹300', 'Veg in 30 min', 'Sweets under ₹150', 'Best pizza', 'Snacks under ₹100'], synonyms: ['chai = tea', 'golgappa = pani puri'], ranking: WEIGHTS, auto: { rate: true, first: true, comeback: true, cart: true, meals: false },
  banners: [],
  explore: [{ label: 'Offers', art: 'offer', filter: 'offers' }, { label: 'Top rated', art: 'star', filter: 'rating' }, { label: 'Under 30 min', art: 'fast', filter: 'fast' }, { label: 'Pocket friendly', art: 'cheap', filter: 'cheap' }],
  tips: [10, 20, 30, 50], ways: ['Leave at the door', 'Do not ring', 'Call when you are here', 'No cutlery'],
  reviewGood: ['Tasty', 'Hot and fresh', 'Well packed', 'Good portion'], reviewBad: ['Cold', 'Too salty', 'Small portion', 'Bad packing'],
  quickCustomer: ['Where are you?', 'Please leave it at the door', 'Please call me when you are here', 'I am coming down'],
  quickRider: [{ en: 'I am at the restaurant', hi: 'मैं रेस्टोरेंट पर हूं' }, { en: 'I am on the way', hi: 'मैं रास्ते में हूं' }, { en: 'I am at your gate', hi: 'मैं आपके गेट पर हूं' }, { en: 'Please pick up the phone', hi: 'कृपया फ़ोन उठाएं' }],
  rejectReasons: ['The kitchen is too busy', 'We are closing now', 'There is a problem in the kitchen'],
  problemsBefore: [{ en: 'My vehicle broke down', hi: 'गाड़ी ख़राब हो गई' }, { en: 'The restaurant is closed', hi: 'रेस्टोरेंट बंद है' }, { en: 'The food takes too long', hi: 'खाने में बहुत देर है' }, { en: 'I cannot go there', hi: 'मैं नहीं जा सकता' }],
  problemsGoing: [{ en: 'The customer does not answer', hi: 'ग्राहक फ़ोन नहीं उठा रहे' }, { en: 'The address is wrong', hi: 'पता गलत है' }, { en: 'The customer does not want it', hi: 'ग्राहक खाना नहीं ले रहे' }, { en: 'My vehicle broke down', hi: 'गाड़ी ख़राब हो गई' }, { en: 'I had an accident', hi: 'दुर्घटना हुई' }, { en: 'The food spilled', hi: 'खाना गिर गया' }],
  // {max} {accept} {pay} are filled in from the settings
  faqCustomer: [
    { q: 'Can I cancel my order?', a: 'Yes, for free, until the restaurant accepts it. After that they are already cooking. If the food gets very late you can cancel again.' }, { q: 'Something was wrong with my food', a: 'Open the order, then "Report a problem". You can add a photo. We answer in the app, and money we give back goes to your wallet.' },
    { q: 'What is the 4-digit code for?', a: 'It shows that the food is in your hands. Give it to the rider only when you have the bag.' }, { q: 'How do I pay?', a: '{pay}' }, { q: 'How far do you deliver?', a: 'Up to {max} km from the restaurant. The delivery fee goes up with the distance.' }, { q: 'Nobody answered my order', a: 'If a restaurant does not answer in {accept} minutes, the order is cancelled by itself and you pay nothing.' }],
  faqPartner: [{ q: 'When do I get my money?', a: 'Under Money you see what is owed to you. We send it to your UPI ID and it shows up there with a reference.' }, { q: 'What happens if I do not answer an order?', a: 'After {accept} minutes it is cancelled. After three in a row your restaurant is closed for now, and you open it again yourself.' }, { q: 'A dish is sold out', a: 'Switch it off under Menu. You can say when it comes back.' }, { q: 'I have too many orders', a: 'On the Orders page tap "Open" and choose "We are busy". Customers then see a longer time.' }],
  faqRider: [{ q: 'When do I get my money?', a: 'Under Earnings you see every order, your bonus and the cash you hold. We settle it to your UPI ID.', qHi: 'पैसा कब मिलता है?', aHi: 'कमाई में हर ऑर्डर, बोनस और आपके पास का नकद दिखता है। हम आपकी UPI ID पर भेजते हैं।' }, { q: 'The customer has no code', a: 'It is in their app, on the page of the order. Do not hand over the food without it.', qHi: 'ग्राहक के पास कोड नहीं है', aHi: 'कोड उनके ऐप में ऑर्डर के पेज पर है। कोड के बिना खाना न दें।' }, { q: 'I hold too much cash', a: 'Hand it in at the office. Then you get cash orders again.', qHi: 'मेरे पास ज़्यादा नकद है', aHi: 'ऑफ़िस में जमा करें। फिर नकद ऑर्डर मिलने लगेंगे।' }],
  pages: { privacy: '', terms: '', refunds: '' },
  invite: { on: false, friend: 50, you: 50, min: 149 },
  goals: [],
  features: { chat: true, suggest: true, later: true, tips: true, slips: true },
};

// ------- what the office may write -------
const T = (max, min = 0) => (v, at) => { if (typeof v !== 'string') bad(`${at}: write a text`); const s = v.replace(/[\u0000-\u0009\u000b-\u001f]/g, '').trim(); if (s.length < min) bad(`${at} is empty`); if (s.length > max) bad(`${at} is too long, at most ${max} letters`); return s; };
const B = (v) => v === true;
const N = (min, max) => (v, at) => (Number.isInteger(v) && v >= min && v <= max ? v : bad(`${at}: a number from ${min} to ${max}`));
const O = (list) => (v, at) => (list.includes(v) ? v : bad(`${at}: choose one of the list`));
const L = (one, max, min = 0) => (v, at) => { if (!Array.isArray(v) || v.length > max) bad(`${at}: at most ${max}`); if (v.length < min) bad(`${at}: at least ${min}`); return v.map((x, i) => one(x, `${at} ${i + 1}`)); };
const M = (shape) => (v, at) => { if (!v || typeof v !== 'object' || Array.isArray(v)) bad(`${at} is not right`); return Object.fromEntries(Object.entries(shape).map(([k, f]) => [k, f(v[k], `${at}, ${k}`)])); };
const say = M({ en: T(80, 1), hi: T(80) }), ask = M({ q: T(120, 1), a: T(600, 1) }), opt = (max) => (v, at) => T(max)(v ?? '', at);
const picture = (v, at) => { const s = T(300)(v ?? '', at); return s === '' || /^\/(uploads|photos)\/[\w-]+\.webp$/.test(s) || /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/[\w/.-]+\.webp$/.test(s) ? s : bad(`${at}: upload the picture again`); };
const shape = {
  notice: M({ customer: T(160), partner: T(160), rider: T(160) }), hints: L(T(24, 1), 12, 1), home: L(M({ type: O(HOME), on: B, title: T(50) }), HOME.length),
  banners: L(M({ on: B, title: T(50, 1), text: T(90), button: T(20), image: picture, to: O(GO), value: opt(60) }), 10), explore: L(M({ label: T(18, 1), art: opt(20), filter: O(FILTERS) }), 8),
  quickSearches: L(T(30, 2), 10), synonyms: L((v, at) => { const s = T(80, 3)(v, at); return /^[^=]+=[^=]+$/.test(s) ? s : bad(`${at}: write it like chai = tea`); }, 60), ranking: M(Object.fromEntries(Object.keys(WEIGHTS).map((k) => [k, N(0, 10)]))), auto: M({ rate: B, first: B, comeback: B, cart: B, meals: B }),
  tips: L(N(5, 500), 6), ways: L(T(40, 1), 8), reviewGood: L(T(30, 1), 8), reviewBad: L(T(30, 1), 8), quickCustomer: L(T(80, 1), 8), quickRider: L(say, 8), rejectReasons: L(T(60, 1), 8, 1), problemsBefore: L(say, 10, 1), problemsGoing: L(say, 10, 1),
  faqCustomer: L(ask, 30), faqPartner: L(ask, 30), faqRider: L(M({ q: T(120, 1), a: T(600, 1), qHi: opt(120), aHi: opt(600) }), 30), pages: M({ privacy: T(20000), terms: T(20000), refunds: T(20000) }),
  invite: M({ on: B, friend: N(0, 500), you: N(0, 500), min: N(0, 5000) }), goals: L(M({ orders: N(1, 60), bonus: N(1, 2000) }), 6), features: M({ chat: B, suggest: B, later: B, tips: B, slips: B }),
};

const FOR = {
  customer: ['hints', 'quickSearches', 'auto', 'home', 'explore', 'tips', 'ways', 'reviewGood', 'reviewBad', 'quickCustomer', 'faqCustomer', 'features'],
  partner: ['rejectReasons', 'faqPartner', 'quickRider', 'problemsBefore', 'problemsGoing', 'faqRider', 'goals', 'features'],
};

/** Parts that came with a newer version take their usual place in what the office saved before. */
const grown = (saved) => { if (!saved) return defaults.home; const out = [...saved]; for (const [i, h] of defaults.home.entries()) if (!out.some((x) => x.type === h.type)) { const before = defaults.home.slice(0, i).reverse().find((p) => out.some((x) => x.type === p.type)); out.splice(before ? out.findIndex((x) => x.type === before.type) + 1 : 0, 0, h); } return out; };

export function makeContent({ db, redis, settings, live }) {
  const all = () => redis.cached('content', 30, async () => { const v = (await db.get("SELECT value FROM settings WHERE key = 'content'"))?.value ?? {}; return { ...defaults, ...v, features: { ...defaults.features, ...v.features }, ranking: { ...defaults.ranking, ...v.ranking }, auto: { ...defaults.auto, ...v.auto }, home: grown(v.home) }; });
  async function forApp(app) {
    const c = await all(), s = await settings(), fill = (l) => l.map((x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v.replaceAll('{max}', s.maxKm).replaceAll('{accept}', s.acceptMinutes).replaceAll('{pay}', s.payments.includes('upi_on_delivery') ? 'When the food arrives: cash, or UPI to the QR code the rider shows you.' : 'Cash, when the food arrives.')])));
    const out = Object.fromEntries(FOR[app].map((k) => [k, k.startsWith('faq') ? fill(c[k]) : c[k]]));
    return app === 'customer' ? { ...out, notice: c.notice.customer, banners: c.banners.filter((b) => b.on), invite: c.invite.on, art: extras } : { ...out, notice: c.notice.partner, noticeRider: c.notice.rider };
  }
  async function save(body) {
    const next = { ...(await all()) }; let n = 0;
    for (const k of Object.keys(shape)) if (body[k] !== undefined) { next[k] = shape[k](body[k], TITLES[k]); n++; }
    if (!n) bad('Nothing to save'); if (new Set(next.home.map((h) => h.type)).size !== next.home.length) bad('Each part of the home page can be there only once');
    if (new Set(next.goals.map((g) => g.orders)).size !== next.goals.length) bad('Two goals have the same number of orders'); next.goals.sort((a, b) => a.orders - b.orders);
    for (const b of next.banners) if (b.to === 'restaurant' && !(/^\d{1,12}$/.test(b.value) && await db.get('SELECT 1 FROM restaurants WHERE id = $1', Number(b.value)))) bad(`${b.title}: choose the restaurant`); else if (b.to === 'filter' && !FILTERS.includes(b.value)) bad(`${b.title}: choose the filter`);
    await db.run("INSERT INTO settings (key, value) VALUES ('content', $1) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()", next); await redis.forget('content');
    for (const kind of ['customer', 'partner', 'rider']) live.all(kind, 'content', {}); // open apps change while people look at them
    return next;
  }
  return { all, forApp, save, defaults };
}
const TITLES = { quickSearches: 'Ready search', synonyms: 'Words for the same food', ranking: 'Ranking', auto: 'Reminders', notice: 'Notice', hints: 'Search words', home: 'Home page', banners: 'Banner', explore: 'Explore', tips: 'Tip', ways: 'Delivery wish', reviewGood: 'Praise', reviewBad: 'Criticism', quickCustomer: 'Quick message', quickRider: 'Quick message of riders', rejectReasons: 'Reason', problemsBefore: 'Problem', problemsGoing: 'Problem on the way', faqCustomer: 'Question', faqPartner: 'Question of restaurants', faqRider: 'Question of riders', pages: 'Page', invite: 'Invite', goals: 'Goal', features: 'Features' };
