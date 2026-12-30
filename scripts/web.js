// npm run web: puts the finished web versions of the three apps into server/web, from where the real server shows them.
// Build them first, in customer, partner and admin: flutter build web --release --wasm --no-web-resources-cdn [--base-href /partner/ or /admin/]
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..'); let total = 0; const engines = new Set();
const shared = path.join(root, 'web/canvaskit');
for (const app of ['customer', 'partner', 'admin']) {
  const from = path.join(root, '..', app, 'build/web'), to = path.join(root, 'web', app), base = app === 'customer' ? '/' : `/${app}/`;
  if (!fs.existsSync(path.join(from, 'index.html'))) { console.error(`${app}: not built yet`); process.exitCode = 1; continue; }
  if (!fs.readFileSync(path.join(from, 'index.html'), 'utf8').includes(`<base href="${base}">`)) { console.error(`${app}: built with the wrong --base-href, it has to be ${base}`); process.exitCode = 1; continue; }
  engines.add(fs.readFileSync(path.join(from, 'flutter_bootstrap.js'), 'utf8').match(/"engineRevision":"(\w+)"/)?.[1]); if (engines.size > 1) { console.error(`${app}: built with another version of Flutter. Build all three again.`); process.exitCode = 1; break; }
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true, filter: (f) => !/\.symbols$|\.last_build_id$|\.DS_Store$|wimp\.|[/\\]\S* \d+\.\w+$/.test(f) }); // no debugging files, no copies that iCloud makes
  // the drawing engine is the same in all three, so it is kept once
  const engine = path.join(to, 'canvaskit'); fs.rmSync(shared, { recursive: true, force: true }); fs.renameSync(engine, shared);
  const size = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0), n = size(to); total += n; console.log(`${app.padEnd(9)} ${(n / 1048576).toFixed(1)} MB`);
}
total += fs.readdirSync(shared, { recursive: true }).reduce((n, f) => n + (fs.statSync(path.join(shared, f)).isFile() ? fs.statSync(path.join(shared, f)).size : 0), 0);
console.log(`Together  ${(total / 1048576).toFixed(1)} MB. A visitor loads only a small part of it.`);
