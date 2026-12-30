/** Everything about days is meant in India time, wherever the server stands. Moments are kept as milliseconds. */
export const MIN = 60_000, HOUR = 3600_000, DAY = 86_400_000, IST = 330 * MIN, TZ = '+05:30';
export const dayStart = (ms = Date.now()) => Math.floor((ms + IST) / DAY) * DAY - IST;
/** "2026-12-30" */
export const dayName = (ms = Date.now()) => new Date(ms + IST).toISOString().slice(0, 10);
export const dayAt = (name) => Date.parse(`${name}T00:00:00Z`) - IST;
export const lastDays = (n) => Array.from({ length: n }, (_, i) => dayName(Date.now() - (n - 1 - i) * DAY));
/** The same inside a MongoDB pipeline. */
export const $day = (field, format = '%Y-%m-%d') => ({ $dateToString: { date: { $toDate: field }, format, timezone: TZ } });
export const $hour = (field) => ({ $hour: { date: { $toDate: field }, timezone: TZ } });

/** Whether a kitchen is open at a moment. off_days: 0 is Sunday. A kitchen that works past midnight belongs to the day it opened on. */
export function openAt(r, at = Date.now()) {
  if (r.status !== 'live' || !r.open || (r.paused_until && r.paused_until >= at)) return false;
  const t = new Date(at + IST), m = t.getUTCHours() * 60 + t.getUTCMinutes(), d = t.getUTCDay(), off = (x) => r.off_days.includes(x);
  return r.opens <= r.closes ? m >= r.opens && m < r.closes && !off(d) : (m >= r.opens && !off(d)) || (m < r.closes && !off((d + 6) % 7));
}
export const rushOf = (r) => (r.rush_until > Date.now() ? r.rush_minutes : 0);
/** Straight line times 1.3, which is close to the way by road inside a town. */
export function metres(aLat, aLng, bLat, bLng) {
  const rad = Math.PI / 180, h = Math.sin(((bLat - aLat) * rad) / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return Math.round(1.3 * 12742000 * Math.asin(Math.sqrt(Math.min(1, h))));
}
/** A square around a place, for the index. */
export const box = (lat, lng, d = 0.3) => ({ lat: { $gte: lat - d, $lte: lat + d }, lng: { $gte: lng - d, $lte: lng + d } });
