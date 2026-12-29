import fs from 'node:fs';
import path from 'node:path';
import { serverRoot } from '../config.js';

/** The pictures that come with the server. A new one counts after the next start. */
const have = new Set(fs.readdirSync(path.join(serverRoot, 'photos')).filter((f) => f.endsWith('.webp') && !f.endsWith('-s.webp')).map((f) => f.slice(0, -5)));
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The picture somebody made for exactly this, until then one made out of a 3D icon (demo/scenes.json). '' when neither shows this food: no picture is better than a wrong one. */
export const art = (name, scene = '') => (have.has(name) ? `/photos/${name}.webp` : scene && have.has(scene) ? `/photos/${scene}.webp` : '');
/** A thali may borrow the other plate until it has its own picture. */
const near = { thali: 'c-rajasthani' };
export const cuisineArt = (names) => Object.fromEntries(names.map((n) => [n, art(`c-${slug(n)}`, near[slug(n)])]).filter(([, p]) => p));
/** 3D pictures for the pages of the app: scooter, bag, offer and so on. */
export const extras = Object.fromEntries([...have].filter((f) => f.startsWith('x-')).map((f) => [f.slice(2), `/photos/${f}.webp`]));
