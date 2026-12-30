import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { loadConfig } from '../src/config.js';
import { start } from './helpers.js';

let f, meta, seen = [], answer = [200, { messages: [{ id: 'wamid.1' }] }];
before(async () => {
  meta = http.createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d; }).on('end', () => { seen.push({ url: q.url, auth: q.headers.authorization, body: JSON.parse(b) }); r.writeHead(answer[0], { 'content-type': 'application/json' }).end(JSON.stringify(answer[1])); }); });
  await new Promise((r) => { meta.listen(0, '127.0.0.1', r); });
  f = await start('jhatpat_food_test_whatsapp', { otpMode: 'whatsapp', whatsapp: { api: `http://127.0.0.1:${meta.address().port}`, version: 'v27.0', token: 'test-token', phoneId: '555', template: 'login_code', lang: 'en_US' } });
});
after(async () => { await f.stop(); meta.close(); });
const phone = '9811112222', ask = () => f.call('POST', '/auth/otp', null, { phone });

test('the code goes to WhatsApp, never to the app, and logs in', async () => {
  const r = await ask(); assert.equal(r.code, 200); assert.equal(r.by, 'whatsapp'); assert.ok(!('devCode' in r));
  const { url, auth, body } = seen.at(-1); assert.equal(url, '/v27.0/555/messages'); assert.equal(auth, 'Bearer test-token'); assert.equal(body.to, `91${phone}`);
  const [text, button] = body.template.components.map((c) => c.parameters[0].text); assert.match(text, /^\d{6}$/); assert.equal(button, text);
  assert.ok(!JSON.stringify(r).includes(text));
  assert.ok((await f.call('POST', '/auth/verify', null, { phone, code: text })).token);
});
test('when Meta says no, the person is told and the code is dead', async () => {
  answer = [400, { error: { code: 131026, message: 'Message undeliverable' } }];
  const r = await ask(); assert.equal(r.code, 502); assert.match(r.error, /WhatsApp/);
  const code = seen.at(-1).body.template.components[0].parameters[0].text; assert.equal((await f.call('POST', '/auth/verify', null, { phone, code })).code, 400);
});
test('the server does not start half set up', () => {
  const was = process.env.OTP_MODE; process.env.OTP_MODE = 'whatsapp';
  process.env.OTP_API_URL = ''; process.env.OTP_API_KEY = ''; // whatever this computer's .env says
  try { assert.throws(() => loadConfig(), /WHATSAPP_TOKEN/); } finally { process.env.OTP_MODE = was; }
});

test('the key of the panel is all it takes: codes are real then, whatever OTP_MODE says', () => {
  const old = { ...process.env }; Object.assign(process.env, { OTP_MODE: 'dev', OTP_API_URL: 'https://panel.example.com', OTP_API_KEY: 'test', NODE_ENV: 'production' });
  try { const c = loadConfig({ mongoUrl: 'mongodb://127.0.0.1/' }); assert.equal(c.otpMode, 'whatsapp'); assert.equal(c.otpPanel.url, 'https://panel.example.com'); } finally { for (const k of Object.keys(process.env)) if (!(k in old)) delete process.env[k]; Object.assign(process.env, old); }
});
