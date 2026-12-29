// npm run photos -- <folder>
// Takes 01.png, 2.jpg ... (the numbers of demo/photos.json) and makes the pictures of the app out of them: right size, WebP, white cut away from the 3D icons.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { makeScenes } from './scenes.js';

const root = path.resolve(import.meta.dirname, '..'), list = JSON.parse(fs.readFileSync(path.join(root, 'demo/photos.json'), 'utf8')), from = process.argv[2], to = process.argv[3] ?? path.join(root, 'photos');
if (!from || !fs.existsSync(from)) { console.error('Say where the pictures are: npm run photos -- ~/Downloads/photos'); process.exit(1); }

/** Makes the white around a thing see-through. It walks in from the edges, so white inside the thing, like cream, stays. */
async function cutOut(img) {
  const { data, info: { width: w, height: h } } = await img.resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const seen = new Uint8Array(w * h), todo = [], light = (p) => Math.min(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]), flat = (p) => Math.max(data[p * 4], data[p * 4 + 1], data[p * 4 + 2]) - light(p) < 14;
  // a shadow gets darker little by little, the edge of a thing all at once
  const look = (p, from) => { if (seen[p] || !flat(p)) return; const l = light(p); if (l > 238 || (l > 105 && from !== undefined && Math.abs(l - light(from)) <= 5)) { seen[p] = 1; todo.push(p); } };
  for (let x = 0; x < w; x++) { look(x); look((h - 1) * w + x); } for (let y = 0; y < h; y++) { look(y * w); look(y * w + w - 1); }
  while (todo.length) { const p = todo.pop(), x = p % w; if (x) look(p - 1, p); if (x < w - 1) look(p + 1, p); if (p >= w) look(p - w, p); if (p < w * (h - 1)) look(p + w, p); }
  // a light grey pixel is a soft shadow: it becomes a little black instead of a grey spot
  for (let p = 0; p < w * h; p++) if (seen[p]) { const a = Math.min(255, Math.max(0, 250 - light(p)) * 1.25); data[p * 4] = data[p * 4 + 1] = data[p * 4 + 2] = 0; data[p * 4 + 3] = Math.min(data[p * 4 + 3], a); }
  return sharp(await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer()).trim({ threshold: 1 });
}

const find = (f) => { const m = /^0*(\d+)\.(png|jpe?g|webp|avif)$/i.exec(f); return m ? list.find((p) => p.n === Number(m[1])) : list.find((p) => p.file === f.replace(/\.\w+$/, '')); };
// a Mac lifts things out of a photo cleanly; everywhere else, or when that fails, cutOut does it
const lifted = fs.mkdtempSync(path.join(os.tmpdir(), 'lift-')), toCut = fs.readdirSync(from).filter((f) => find(f)?.cut || find(f)?.table).map((f) => path.join(from, f));
if (process.platform === 'darwin' && process.env.LIFT !== 'off' && toCut.length) spawnSync('swift', [path.join(import.meta.dirname, 'cut.swift'), lifted, ...toCut], { timeout: 120_000 });
const lift = (f) => { const p = path.join(lifted, f.replace(/\.\w+$/, '.png')); return fs.existsSync(p) ? p : null; };

let done = 0; const bad = [], icons = {}, cuts = {}, plates = [];
for (const f of fs.readdirSync(from).sort()) {
  const x = find(f); if (!x) continue;
  try {
    const src = sharp(path.join(from, f)).rotate(), { hasAlpha, width } = await src.metadata(); if (width < 600) throw new Error(`only ${width} pixels wide, 1000 or more is better`);
    // a dish on white goes on a coloured table, a real photo of a dish stays as it is
    if (x.table) { const c = await src.clone().flatten({ background: '#fff' }).resize(40, 40, { fit: 'fill' }).removeAlpha().raw().toBuffer(); if ([0, 39, 1560, 1599].every((i) => Math.min(c[i * 3], c[i * 3 + 1], c[i * 3 + 2]) > 235)) { icons[x.n] = path.join(from, f); cuts[x.n] = lift(f); plates.push({ as: x.file, from: [x.n], tone: x.table }); done++; continue; } }
    const clear = hasAlpha && !(await src.clone().stats()).isOpaque, img = x.cut && !clear ? (lift(f) ? sharp(lift(f)).trim({ threshold: 1 }) : await cutOut(src)) : src, buf = await img.png().toBuffer();
    const size = (s) => (x.cut ? sharp(buf).resize(s, s, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }) : x.group === 'Restaurant covers' ? sharp(buf).resize(s, Math.round(s * .5625), { fit: 'cover' }) : sharp(buf).resize(s, s, { fit: 'cover' }));
    await size(x.cut ? 512 : 1200).webp({ quality: 80 }).toFile(path.join(to, `${x.file}.webp`)); await size(x.cut ? 256 : 400).webp({ quality: 80 }).toFile(path.join(to, `${x.file}-s.webp`)); done++;
    if (x.cut) { icons[x.n] = path.join(from, f); cuts[x.n] = lift(f); } // only pictures that could be read
  } catch (e) { bad.push(`${f}: ${e.message}`); }
}
const scenes = await makeScenes(icons, cuts, JSON.parse(fs.readFileSync(path.join(root, 'demo/scenes.json'), 'utf8')).scenes, to);
await makeScenes(icons, cuts, plates, to);
fs.rmSync(lifted, { recursive: true, force: true });
const left = list.filter((x) => !fs.existsSync(path.join(to, `${x.file}.webp`)));
console.log(`${done} pictures are in, and ${scenes} dish pictures were made out of the icons.${bad.length ? `\nNot used:\n${bad.join('\n')}` : ''}\n${left.length ? `Still missing: ${left.map((x) => x.n).join(', ')}` : 'All of them are there.'}\nRestart the server with DEMO_DATA=add and the demo restaurants use them.`);
