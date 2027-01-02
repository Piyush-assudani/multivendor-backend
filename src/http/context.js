import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { saveImage } from '../infra/images.js';
import { check } from '../lib/check.js';
import { ApiError, bad, missing } from '../lib/errors.js';

/** What every route file gets: `on` to add a route with its access rule, and the few helpers they share. */
export function makeContext(app, s, uploads) {
  const { config, db, redis, audit, orders, roles } = s;

  /** access: 'open', 'customer', 'partner', 'rider', 'office' (any office login) or the name of one permission from the table permissions. */
  const on = (method, url, access, fn) => app.route({ method, url, handler: async (req, reply) => {
    const x = req.session;
    if (['customer', 'partner', 'rider'].includes(access)) { if (x?.kind !== access) throw new ApiError(401, 'Log in to continue'); } else if (access !== 'open') {
      if (x?.kind !== 'staff') throw new ApiError(401, 'Log in again');
      if (x.mustChange && !['/api/admin/password', '/api/admin/me', '/api/admin/logout'].includes(req.url)) throw new ApiError(403, 'Choose your own password first');
      if (access !== 'office' && !(await roles.may(x.role, access))) throw new ApiError(403, 'Your login cannot do this');
    }
    const id = req.params?.id === undefined ? undefined : /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : missing(); // only after the login, so a stranger learns nothing
    const body = req.body ?? {};
    if (typeof body !== 'object' || Array.isArray(body)) bad('The request was not valid');
    const hasPoison = (o, d = 0) => {
      if (!o || typeof o !== 'object' || d > 8) return false;
      for (const k of Object.keys(o)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') return true;
        if (hasPoison(o[k], d + 1)) return true;
      }
      return false;
    };
    if (hasPoison(body)) bad('The request was not valid');
    const note = (action, entity, entityId, summary, change) => audit({ actor: x.name, action, entity, entityId, summary, change, ip: req.ip });
    return (await fn({ req, reply, body, id, q: req.query, x, ip: req.ip, note })) ?? { ok: true };
  } });

  const picture = async (req, dir, at) => { const f = await req.file(); if (!f) bad('Choose a picture'); return { path: await saveImage(await f.toBuffer(), dir, at, { cloudinary: s.cloudinary, record: (d) => db.base.collection('media_assets').insertOne({ ...d, createdAt: new Date() }) }) }; };
  const upload = async ({ req, x }) => { await redis.limit(`upload:${x.kind}:${x.id}`, 100, 3600_000, 'Too many pictures. Try again in an hour.'); return picture(req, uploads); };
  // Licences are private: kept apart from the other pictures, shown only to the office and to whoever sent them.
  const papers = path.join(config.dataDir, 'papers'); fs.mkdirSync(papers, { recursive: true, mode: 0o700 });
  const ownPaper = async ({ req, x }) => { await redis.limit(`paper:${x.kind}:${x.id}`, 10, 86400_000, 'Too many photos today. Try again tomorrow.'); const r = await picture(req, papers, '/papers'); await redis.client.set(redis.k(`paper:${r.path}`), `${x.kind}:${x.id}`, 'EX', 86400); return r; };

  const removePaper = async (at) => { if (at) for (const f of [at, at.replace('.webp', '-s.webp')]) await fs.promises.rm(path.join(papers, path.basename(f)), { force: true }); };

  /** A page that opens in a new tab cannot send the login header, so it gets a ticket that works once, for one minute. */
  const ticket = async (what) => { const t = crypto.randomBytes(24).toString('base64url'); await redis.client.set(redis.k(`ticket:${t}`), JSON.stringify(what), 'EX', 60); return { url: `/api/open/${t}` }; };
  const own = async (col, x, id) => { if (!(await db.exists('orders', { id, [col]: x.id }))) missing('This order was not found'); };
  const stepped = (fn) => async (c) => { await fn(c); return orders.read(c.id, c.x.kind); };
  const why = (b) => check.text(b.reason, 'a reason', { min: 3, max: 200 });
  const notices = (kind, table) => async ({ x }) => {
    const p = await db.one(table, { id: x.id }), mine = kind === 'customer';
    const rows = (await db.list('notices', { kind, at: { $gt: Date.now() - 60 * 86_400_000 }, $or: [{ person_id: x.id }, { person_id: null, at: { $gt: p.created_at } }], ...(mine && !p.wants_offers ? { topic: { $ne: 'offer' } } : {}) }, { sort: { id: -1 }, limit: 60 })).map((n) => ({ id: n.id, title: n.title, text: n.text, orderId: n.order_id, topic: n.topic, go: n.go, value: n.value, image: n.image, at: n.at, ...(mine ? { seen: n.at <= p.notices_seen_at } : {}) }));
    if (mine) await db.set('users', { id: x.id }, { notices_seen_at: Date.now() });
    return { notices: rows };
  };
  return { ...s, app, on, upload, papers, ownPaper, removePaper, ticket, own, stepped, why, notices };
}
