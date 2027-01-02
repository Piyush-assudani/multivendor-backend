import { bad } from './errors.js';

const MAX_ID = Number.MAX_SAFE_INTEGER;
/** Input checks. Every message is written for the person who fills in the form. */
export const check = {
  text(v, field, { max = 120, min = 0 } = {}) {
    const s = typeof v === 'string' ? v.replace(/\0/g, '').normalize('NFC').trim() : v == null ? '' : bad(`${field} must be text`);
    if (s.length < min) bad(min === 1 ? `Enter ${field}` : `${field} is too short`);
    if (s.length > max) bad(`${field} can be at most ${max} characters`);
    return s;
  },
  int(v, field, { min = 0, max = 1_000_000 } = {}) {
    if (!Number.isInteger(v)) bad(`${field} must be a whole number`);
    if (v < min || v > max) bad(`${field} must be between ${min} and ${max}`);
    return v;
  },
  id: (v, field = 'Item') => check.int(v, field, { min: 1, max: MAX_ID }),
  /** A number from the address bar, or the fallback when it is missing or odd. */
  num: (v, fallback, { min = 0, max = MAX_ID } = {}) => (/^\d{1,15}$/.test(v ?? '') ? Math.min(max, Math.max(min, Number(v))) : fallback),
  ids(v, field, max = 500) {
    if (!Array.isArray(v) || v.length > max) bad(`Choose at most ${max} for ${field}`);
    return [...new Set(v.map((x) => check.id(x, field)))];
  },
  one: (v, allowed, message) => (allowed.includes(v) ? v : bad(message)),
  color: (v) => (/^#[0-9A-F]{6}$/i.test(v ?? '') ? v : bad('Pick a valid colour')),
  image: (v) => (v === '' || v == null ? '' : typeof v === 'string' && v.length <= 300 && (/^\/(uploads|photos)\/[\w-]+\.webp$/.test(v) || /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/[\w/.-]+\.webp$/.test(v)) ? v : bad('Upload the picture again')),
  paper: (v) => (v === '' || v == null ? '' : typeof v === 'string' && /^\/papers\/[\w-]+\.webp$/.test(v) ? v : bad('Upload the photo of the paper again')),
  email: (v) => { const s = check.text(v, 'an email', { min: 1, max: 120 }).toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : bad('Enter a valid email'); },
  password: (v) => { if (typeof v !== 'string' || v.length < 10) bad('Use at least 10 characters for the password'); if (v.length > 200) bad('That password is too long'); return v; },
  code: (v, field) => { const s = check.text(v, field, { max: 40 }).replace(/\s/g, ''); return s === '' ? null : /^[\w./-]+$/.test(s) ? s : bad(`${field} can only have letters, numbers and dashes`); },
};
export const like = (s) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;
