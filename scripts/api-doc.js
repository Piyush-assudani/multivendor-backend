// Writes docs/API.md from the route files, so the list is never out of date: npm --prefix server run api-doc
import fs from 'node:fs';
const dir = new URL('../src/routes/', import.meta.url), who = { open: 'everybody', customer: 'customer', partner: 'restaurant', rider: 'rider', office: 'any office login' };
let out = `# API\n\nMade by \`npm --prefix server run api-doc\`. Do not change it by hand.\n\n- Address: \`/api/v1/...\` (the same as \`/api/...\`). JSON in, JSON out. Times are milliseconds since 1970, money is whole rupees.\n- Login: header \`Authorization: Bearer <token>\`. Apps also send \`X-App: customer/4.0.0\`.\n- Mistakes: \`{ "error": "a sentence for the person" }\` with 400 (wrong input), 401 (log in), 403 (not allowed), 404, 409 (changed meanwhile), 426 (update the app), 429 and 503 (wait \`retryAfter\` seconds).\n- An order carries a \`key\` made by the app. The same key never makes a second order.\n- Live: Socket.IO at \`/socket.io\`, websocket only, \`auth: { token }\`.\n`;
for (const f of ['public', 'customer', 'partner', 'rider', 'office']) {
  out += `\n## ${f[0].toUpperCase()}${f.slice(1)}\n\n| | Address | Who |\n|---|---|---|\n`;
  const s = fs.readFileSync(new URL(`${f}.js`, dir), 'utf8');
  for (const m of s.matchAll(/\bon\('(\w+)', [`']([^`']+)[`'], ([^,]+),/g)) { const a = m[3].replace(/'/g, '').replace(/^name$/, 'restaurants / riders'); out += `| ${m[1]} | \`${m[2].replace('${name}', '{restaurants,riders}')}\` | ${who[a] ?? `office with "${a}"`} |\n`; }
}
fs.mkdirSync(new URL('../../docs/', import.meta.url), { recursive: true }); fs.writeFileSync(new URL('../../docs/API.md', import.meta.url), out);
