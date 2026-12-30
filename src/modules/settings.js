import { check } from '../lib/check.js';
import { bad } from '../lib/errors.js';
import { extras } from './art.js';

/** Settings of the whole platform. A setting added in a later version starts with the value from here. Money is in rupees. */
export const defaultSettings = {
  appName: 'Jhatpat', open: true, closedMessage: 'We are closed right now. Please come back a little later.', supportPhone: '', upiId: '',
  maxKm: 8, deliveryBase: 25, deliveryBaseKm: 3, deliveryPerKm: 8, freeDeliveryAbove: 0, surgeFee: 0, surgeMinutes: 0, surgeReason: '', surgeUntil: null, platformFee: 6, foodGst: 5, feeGst: 18,
  commissionBps: 1800, commissionGst: 18, riderBase: 25, riderPerKm: 7, riderCashLimit: 2000, acceptMinutes: 6, payments: ['cash'], areas: [], minVersion: { customer: '1.0.0', partner: '1.0.0' }, storeLinks: { customer: '', partner: '' },
  // printed on the legal pages; the law asks for a real name, address and complaint officer
  company: { name: '', address: '', gstin: '', fssai: '', officer: '', email: '' },
};
/** What the apps may know. Commission and rider pay stay in the office. */
export const surgeActive = (s) => (s.surgeFee > 0 || s.surgeMinutes > 0) && (!s.surgeUntil || s.surgeUntil > Date.now());
export const publicSettings = ({ appName, open, closedMessage, supportPhone, maxKm, payments, areas, acceptMinutes, storeLinks, company, surgeFee = 0, surgeMinutes = 0, surgeReason = '', surgeUntil = null }, otp) => {
  const surgeOn = surgeActive({ surgeFee, surgeMinutes, surgeUntil });
  return { appName, open, closedMessage, supportPhone, maxKm, payments, areas, acceptMinutes, otp, storeLinks, art: extras, ready: areas.length > 0, seller: company.name, surge: surgeOn ? { fee: surgeFee, minutes: surgeMinutes, reason: surgeReason || 'High demand', until: surgeUntil } : null };
};

export const coord = (v, what, most) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= most ? v : bad(`${what} is not right`));
export const spot = (b) => ({ lat: coord(b.lat, 'The place on the map', 90), lng: coord(b.lng, 'The place on the map', 180) });
export const upi = (v) => { const s = check.text(v, 'UPI ID', { max: 80 }); return s === '' || /^[\w.-]{2,}@[a-zA-Z][a-zA-Z0-9]+$/.test(s) ? s : bad('That UPI ID does not look right'); };

export function readSettings(b) {
  const n = (k, name, max, min = 0) => check.int(b[k], name, { min, max });
  const payments = ['cash', 'upi_on_delivery'].filter((p) => Array.isArray(b.payments) && b.payments.includes(p)), upiId = upi(b.upiId);
  if (!payments.length) bad('Keep at least one way to pay');
  if (payments.includes('upi_on_delivery') && !upiId) bad('Add your UPI ID first, or switch UPI on delivery off');
  if (!Array.isArray(b.areas) || b.areas.length > 200) bad('At most 200 areas');
  const areas = b.areas.map((a) => ({ name: check.text(a?.name, 'the name of the area', { min: 1, max: 60 }), ...spot(a) }));
  return {
    appName: check.text(b.appName, 'a name', { min: 1, max: 30 }), open: b.open !== false, closedMessage: check.text(b.closedMessage, 'Closed message', { max: 120 }), supportPhone: check.text(b.supportPhone, 'Support phone', { max: 15 }), upiId,
    maxKm: n('maxKm', 'Delivery distance', 30, 1), deliveryBase: n('deliveryBase', 'Delivery fee', 500), deliveryBaseKm: n('deliveryBaseKm', 'Kilometres in the fee', 30), deliveryPerKm: n('deliveryPerKm', 'Fee per km', 100), freeDeliveryAbove: n('freeDeliveryAbove', 'Free delivery limit', 100000),
    surgeFee: b.surgeFee == null ? 0 : n('surgeFee', 'Surge fee', 200), surgeMinutes: b.surgeMinutes == null ? 0 : n('surgeMinutes', 'Surge extra minutes', 45), surgeReason: check.text(b.surgeReason ?? '', 'Surge reason', { max: 60 }), surgeUntil: b.surgeUntil == null ? null : check.int(b.surgeUntil, 'Surge end time', { max: 1e14 }),
    platformFee: n('platformFee', 'Platform fee', 200), foodGst: n('foodGst', 'GST on food', 28), feeGst: n('feeGst', 'GST on fees', 28), commissionBps: n('commissionBps', 'Commission', 5000), commissionGst: n('commissionGst', 'GST on commission', 28),
    riderBase: n('riderBase', 'Rider pay', 500), riderPerKm: n('riderPerKm', 'Rider pay per km', 100), riderCashLimit: n('riderCashLimit', 'Cash limit', 100000), acceptMinutes: n('acceptMinutes', 'Time to accept', 30, 2), payments, areas,
    minVersion: Object.fromEntries(['customer', 'partner'].map((k) => [k, /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(b.minVersion?.[k] ?? '') ? b.minVersion[k] : bad('A version looks like 1.4.0')])),
    storeLinks: Object.fromEntries(['customer', 'partner'].map((k) => { const v = check.text(b.storeLinks?.[k], 'Store link', { max: 200 }); return [k, v === '' || /^https:\/\/(play\.google\.com|apps\.apple\.com)\//.test(v) ? v : bad('The link has to be from Google Play or the App Store')]; })),
    company: { name: check.text(b.company?.name, 'Company name', { max: 80 }), address: check.text(b.company?.address, 'Company address', { max: 200 }), gstin: check.text(b.company?.gstin, 'GSTIN', { max: 15 }).toUpperCase(), fssai: check.text(b.company?.fssai, 'FSSAI licence', { max: 14 }), officer: check.text(b.company?.officer, 'Grievance officer', { max: 80 }), email: b.company?.email ? check.email(b.company.email) : '' },
  };
}
