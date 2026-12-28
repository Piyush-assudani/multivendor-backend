import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { bad } from '../lib/errors.js';

sharp.concurrency(2);
/** Whether the photo goes on to its edges, like a heap of rice. A pack on white paper or with no background does not. */
async function fillsFrame(small) {
  const { data, info } = await sharp(small).flatten({ background: '#fff' }).resize(24, 24, { fit: 'fill' }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  let paper = 0, edge = 0;
  for (let i = 0; i < 576; i++) if (i < 24 || i >= 552 || i % 24 === 0 || i % 24 === 23) { edge++; if (Math.min(data[i * info.channels], data[i * info.channels + 1] ?? 255, data[i * info.channels + 2] ?? 255) > 225) paper++; }
  return paper < edge * .25;
}

/** Re-encodes an uploaded picture. Nothing from the original file survives except the pixels, so no hidden data or scripts get through. */
export async function saveImage(buf, dir, at = '/uploads') {
  let name = crypto.randomBytes(12).toString('hex');
  try {
    const img = sharp(buf, { limitInputPixels: 50_000_000, failOn: 'error' }).rotate();
    const { format, width, height } = await img.metadata();
    if (!['jpeg', 'png', 'webp', 'heif', 'avif'].includes(format)) throw new Error('format');
    const [big, small] = await Promise.all([width > height * 1.5 ? 1800 : 1200, 360].map((s) => img.clone().resize(s, s, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer()));
    if (await fillsFrame(small)) name += '-full'; // the apps show these without a margin
    await fs.mkdir(dir, { recursive: true });
    await Promise.all([fs.writeFile(path.join(dir, `${name}.webp`), big), fs.writeFile(path.join(dir, `${name}-s.webp`), small)]);
  } catch (e) {
    if (e.code) throw e;
    bad('That file is not a picture we can read. Use a JPG, PNG or WebP photo.');
  }
  return `${at}/${name}.webp`;
}
