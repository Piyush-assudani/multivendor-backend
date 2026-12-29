/** The public pages the law and the two stores ask for. Names and addresses come from the settings, so nothing here is made up. */
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const page = (app, title, parts) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}, ${esc(app)}</title><style>body{font:16px/1.65 system-ui,sans-serif;color:#1D1418;max-width:720px;margin:0 auto;padding:32px 20px 60px}h1{color:#6B1238;font-size:28px;line-height:1.2}h2{font-size:18px;margin:28px 0 6px}p,li{margin:6px 0;overflow-wrap:anywhere}nav a{margin-right:16px}a{color:#6B1238}</style></head><body><nav><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/refunds">Cancelling and refunds</a><a href="/delete-account">Delete account</a></nav><h1>${esc(title)}</h1>${parts.map(([h, ...ps]) => `${h ? `<h2>${esc(h)}</h2>` : ''}${ps.map((p) => (Array.isArray(p) ? `<ul>${p.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : `<p>${esc(p)}</p>`)).join('')}`).join('')}</body></html>`;

/** What the office wrote itself: a line with # is a heading, one with - belongs to a list. */
function own(text) {
  const parts = [['']]; for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) { const last = parts.at(-1); if (line.startsWith('#')) parts.push([line.replace(/^#+\s*/, '')]); else if (line.startsWith('- ')) Array.isArray(last.at(-1)) ? last.at(-1).push(line.slice(2)) : last.push([line.slice(2)]); else last.push(line); }
  return parts.filter((p) => p.length > 1 || p[0]);
}
export const legalPage = (name, s, texts) => { const t = legalText(name, s, texts); return page(s.appName, t.title, t.parts); };
export function legalText(name, s, texts = {}) {
  const page = (app, title, parts) => ({ title, parts: texts[name] ? own(texts[name]) : parts });
  const c = s.company, who = c.name || s.appName, reach = [c.name && `${c.name}, ${c.address}`, c.gstin && `GSTIN ${c.gstin}`, c.fssai && `FSSAI licence ${c.fssai}`, c.officer && `Grievance officer: ${c.officer}`, c.email && `Email: ${c.email}`, s.supportPhone && `Phone: ${s.supportPhone}`].filter(Boolean), contact = ['Who to ask', reach.length ? reach : 'Contact details are being added.', 'We confirm a complaint within 48 hours and settle it within one month.'];
  const all = {
    privacy: () => page(s.appName, 'Privacy policy', [
      ['', `${who} runs ${s.appName}. This page says what we know about you, why, and what you can do about it.`],
      ['What we keep', ['Your mobile number and name, to log you in and to reach you about an order', 'Your addresses and their place on the map, to bring the food', 'Your orders, bills, reviews and complaints with their photos', 'Messages you write in the app to a rider or to our office', 'For restaurants and riders: licence numbers and photos, vehicle number and UPI ID, to check and to pay them', 'For riders: the place of the phone while they are online or carry an order, also with the screen off. It stops when they go offline', 'Error reports of the app, without your name or number']],
      ['Who sees it', ['The restaurant sees your first name, area and order, not your number or street', 'The rider sees your address and number only while bringing your order', 'WhatsApp (Meta) gets your number to deliver the login code', 'OpenStreetMap gets the part of the map you look at'], 'We do not sell your data and show no advertising.'],
      ['How long', 'We keep your data while you have an account. When you delete it, your name, number, addresses, messages and photos go at once. Bills stay as long as tax law asks, without your name, number or street.'],
      ['Your rights', 'You can see and correct your data in the app, take back a permission in the settings of your phone, and delete your account in the app. You can complain to our grievance officer and to the Data Protection Board of India.'],
      ['Children', 'The app is for people from 18 years of age.'], contact]),
    terms: () => page(s.appName, 'Terms of use', [
      ['', `${s.appName} connects you with restaurants and riders. The food is cooked and sold by the restaurant named on your order; ${who} takes the order, the delivery and the payment.`],
      ['Prices', 'You see the full bill before you order: food, packing, delivery, platform fee, GST and tip. It does not change after you order.'], ['Your side', ['Give the right address and number, and be there to take the food', 'Give the 4-digit code only when you have the food', 'After two orders that nobody took at the door, cash on delivery is switched off']],
      ['Food', 'Restaurants show their FSSAI licence number. Ask the restaurant about allergies before you order.'], ['Restaurants and riders', 'They join after a check of their papers. Commission, fees and payouts are shown in their app. We can pause an account with a reason, and they can ask us to look again.'], contact]),
    refunds: () => page(s.appName, 'Cancelling and refunds', [
      ['Cancelling', ['Free until the restaurant accepts', 'After that the kitchen is cooking, so it cannot be cancelled', `If the food is more than 30 minutes late and nobody has picked it up, you can cancel for free`, `If the restaurant does not answer in ${s.acceptMinutes} minutes, the order is cancelled by itself`]],
      ['Something was wrong', 'Open the order within two days of the delivery and tap "Report a problem". Add a photo if you can. We answer in the app.'], ['Where the money goes', 'Refunds go to your wallet in the app and are used on your next order.'], contact]),
    'delete-account': () => page(s.appName, 'Delete your account', [['In the app', ['Open Account', 'Tap "Delete my account"', 'Confirm']], ['What happens', 'Your name, number, addresses, messages and photos are deleted at once. Bills stay as long as tax law asks, without your name, number or street. Money in the wallet is lost, so use it first. Orders that are on the way have to be finished first, and open payouts of restaurants and riders have to be settled first.'], ['Without the app', 'Write to us from the number of your account and we delete it for you.'], contact]),
  };
  return Object.hasOwn(all, name) ? all[name]() : null;
}
