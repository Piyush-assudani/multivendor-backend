// Asks Meta for the login code template. Run once: npm run whatsapp-template. Needs WHATSAPP_TOKEN and WHATSAPP_BUSINESS_ID in .env.
import { loadConfig } from '../src/config.js';

const { whatsapp: w } = loadConfig(), id = process.env.WHATSAPP_BUSINESS_ID;
if (!w.token || !id) { console.error('Add WHATSAPP_TOKEN and WHATSAPP_BUSINESS_ID to server/.env first.'); process.exit(1); }
const r = await fetch(`${w.api}/${w.version}/${id}/message_templates`, {
  method: 'POST', headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ name: w.template, language: w.lang, category: 'authentication', message_send_ttl_seconds: 300, components: [{ type: 'body', add_security_recommendation: true }, { type: 'footer', code_expiration_minutes: 5 }, { type: 'buttons', buttons: [{ type: 'otp', otp_type: 'copy_code', text: 'Copy code' }] }] }),
});
const j = await r.json();
if (!r.ok) { console.error('Meta said no:', j.error?.message ?? r.status); process.exit(1); }
console.log(`Template ${w.template}: ${j.status}. Once Meta approves it, set OTP_MODE=whatsapp in server/.env.`);
