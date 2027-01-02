import crypto from 'node:crypto';
import { makeBreaker } from './guard.js';
import { ApiError } from '../lib/errors.js';

/** Parses CLOUDINARY_URL or individual CLOUDINARY_* env vars. */
export function parseCloudinaryConfig(e = process.env) {
  let cloudName = (e.CLOUDINARY_CLOUD_NAME || '').trim();
  let apiKey = (e.CLOUDINARY_API_KEY || '').trim();
  let apiSecret = (e.CLOUDINARY_API_SECRET || '').trim();
  if (e.CLOUDINARY_URL) {
    try {
      const u = new URL(e.CLOUDINARY_URL.trim());
      if (u.protocol === 'cloudinary:') {
        cloudName ||= u.hostname;
        apiKey ||= decodeURIComponent(u.username);
        apiSecret ||= decodeURIComponent(u.password);
      }
    } catch { /* ignore malformed url */ }
  }
  if (!(cloudName && apiKey && apiSecret) || !/^[a-zA-Z0-9_-]{1,64}$/.test(cloudName)) return null;
  const folder = (e.CLOUDINARY_FOLDER || 'multivendor').replace(/^\/+|\/+$/g, '');
  if (!/^[a-zA-Z0-9_/-]{1,80}$/.test(folder) || folder.includes('..')) return null;
  return { cloudName, apiKey, apiSecret, folder };
}

function sign(params, apiSecret) {
  const base = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(`${base}${apiSecret}`).digest('hex');
}

/** Uploads WebP buffers directly to Cloudinary using Node 22 built-in fetch + FormData. */
export function makeCloudinary(cfg) {
  if (!cfg) return { enabled: false, config: null, async uploadWebp() { return null; }, async destroy() { return false; } };
  const { cloudName, apiKey, apiSecret, folder } = cfg;
  const endpoint = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;
  const breaker = makeBreaker({ failures: 5, restMs: 60_000 });

  async function uploadWebp(buf, name, subFolder = 'uploads') {
    const targetFolder = `${folder}/${subFolder}`.replace(/\/+/g, '/');
    const timestamp = Math.floor(Date.now() / 1000);
    const params = { folder: targetFolder, overwrite: 'true', public_id: name, timestamp: String(timestamp) };
    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'image/webp' }), `${name}.webp`);
    form.append('api_key', apiKey);
    form.append('timestamp', String(timestamp));
    form.append('folder', targetFolder);
    form.append('public_id', name);
    form.append('overwrite', 'true');
    form.append('signature', sign(params, apiSecret));

    try {
      const data = await breaker(async () => {
        const res = await fetch(endpoint, { method: 'POST', redirect: 'error', body: form, signal: AbortSignal.timeout(15_000) });
        if (!res.ok) {
          const txt = await res.text().catch(() => '');
          throw Object.assign(new Error(`Cloudinary upload failed (${res.status}): ${txt.slice(0, 200)}`), { status: res.status });
        }
        return res.json();
      }, (e) => !e.status || e.status >= 500 || e.status === 429);
      // Stable URL without version segment so replacing .webp with -s.webp resolves the thumbnail seamlessly
      const stableUrl = `https://res.cloudinary.com/${cloudName}/image/upload/${targetFolder}/${name}.webp`;
      return { publicId: data.public_id, url: stableUrl, secureUrl: data.secure_url, bytes: data.bytes, width: data.width, height: data.height };
    } catch (e) {
      if (e.resting || !e.status || e.status >= 500 || e.status === 429) {
        throw new ApiError(503, 'Image upload service is temporarily busy. Try again in a minute.', { retryAfter: 10 });
      }
      throw e;
    }
  }

  async function destroy(publicId) {
    const timestamp = Math.floor(Date.now() / 1000);
    const params = { public_id: publicId, timestamp: String(timestamp) };
    const form = new FormData();
    form.append('public_id', publicId);
    form.append('api_key', apiKey);
    form.append('timestamp', String(timestamp));
    form.append('signature', sign(params, apiSecret));
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`, { method: 'POST', redirect: 'error', body: form, signal: AbortSignal.timeout(10_000) });
    return res.ok;
  }

  return { enabled: true, config: { cloudName, folder }, uploadWebp, destroy };
}
