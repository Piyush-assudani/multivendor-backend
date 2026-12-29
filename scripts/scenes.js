// Part of npm run photos: puts the 3D icons on a coloured table, wide for restaurants (sw-) and square for dishes (s-).
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const mix = (hex, to, a) => '#' + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - a) + to * a).toString(16).padStart(2, '0')).join('');
/** The table with light from above left. */
const table = (w, h, t) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${mix(t, 255, .5)}"/><stop offset=".55" stop-color="${t}"/><stop offset="1" stop-color="${mix(t, 60, .16)}"/></linearGradient><radialGradient id="b" cx=".5" cy=".46" r=".5"><stop offset="0" stop-color="#fff" stop-opacity=".62"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#a)"/><rect width="100%" height="100%" fill="url(#b)"/></svg>`);

/** The thing with its own soft shadow on pure white, cut close. White times a colour is the colour, so nothing of the white is left. */
async function thing(file, cut) {
  const flat = await sharp(file).rotate().flatten({ background: '#fff' }).linear(1.045, 0).removeAlpha().png().toBuffer();
  const it = await sharp(flat).trim({ background: '#ffffff', threshold: 6 }).png().toBuffer({ resolveWithObject: true }), { width, height, trimOffsetLeft, trimOffsetTop } = it.info;
  return { ...it, top: cut && await sharp(cut).extract({ left: -trimOffsetLeft, top: -trimOffsetTop, width, height }).png().toBuffer() };
}

export async function makeScenes(files, cuts, scenes, to) {
  let n = 0; const things = {};
  for (const s of scenes) {
    if (!s.from.every((x) => files[x])) continue;
    const parts = await Promise.all(s.from.map((x) => (things[x] ??= thing(files[x], cuts[x]))));
    for (const [kind, w, h] of s.as ? [['s', 1000, 1000]] : parts.length > 1 ? [['sw', 1200, 675]] : [['sw', 1200, 675], ['s', 1000, 1000]]) {
      const two = parts.length > 1, room = (kind === 's' ? .8 : .86) * h, wide = (w * .88) / parts.length;
      const placed = await Promise.all(parts.map(async (p, i) => {
        const k = Math.min(wide / p.info.width, (room * (two && i ? .86 : 1)) / p.info.height), pw = Math.round(p.info.width * k), ph = Math.round(p.info.height * k);
        const mid = two ? w * [.36, .68][i] : w / 2, left = Math.round(mid - pw / 2), top = Math.round(two ? h * .93 - ph : (h - ph) / 2);
        const at = { left: Math.max(0, left), top: Math.max(0, top) }, size = (b) => sharp(b).resize(pw, ph).png().toBuffer();
        // first the shadow, then the thing itself, so that two of them can stand in front of each other
        return [{ input: await size(p.data), ...at, blend: 'multiply' }, ...(p.top ? [{ input: await size(p.top), ...at }] : [])];
      }));
      const buf = await sharp(table(w, h, s.tone)).composite(placed.flat()).removeAlpha().png().toBuffer();
      await sharp(buf).webp({ quality: 82 }).toFile(path.join(to, `${s.as ?? `${kind}-${s.name}`}.webp`));
      await sharp(buf).resize(kind === 'sw' ? 640 : 400).webp({ quality: 80 }).toFile(path.join(to, `${s.as ?? `${kind}-${s.name}`}-s.webp`));
    }
    n++;
  }
  return n;
}
