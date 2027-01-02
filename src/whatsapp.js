import { makeBreaker } from './infra/guard.js';
import { ApiError } from './lib/errors.js';

const guarded = makeBreaker(), wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * Login codes over WhatsApp, straight from Meta's Cloud API.
 * Needs in .env: WHATSAPP_TOKEN, WHATSAPP_PHONE_ID and an approved authentication template (npm run whatsapp-template makes one).
 */
export async function sendLoginCode({ api, version, token, phoneId, template, lang }, phone, code) {
  const once = async () => {
    const r = await fetch(`${api}/${version}/${phoneId}/messages`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to: `91${phone}`, type: 'template',
        // Meta wants the code twice: in the text and behind the "Copy code" button
        template: { name: template, language: { code: lang }, components: [{ type: 'body', parameters: [{ type: 'text', text: code }] }, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }] },
      }),
    }), j = await r.json().catch(() => ({}));
    if (r.ok && j.messages?.[0]?.id) return;
    throw Object.assign(new Error(j.error?.message ?? 'no answer'), { status: r.status, code: j.error?.code });
  };
  // a wrong number or a closed account is not a fault of the service; a busy or broken service is
  const fault = (e) => !e.status || e.status === 429 || e.status >= 500;
  for (let attempt = 0; ; attempt++) {
    try { return await guarded(once, fault); } catch (e) {
      if (e.name === 'TimeoutError') { console.error('WhatsApp: no answer in 8 seconds, the message may still arrive'); return; } // trying again could send, and cost, twice
      if (!e.resting && fault(e) && attempt < 2) { await wait(400 * 2 ** attempt + Math.random() * 200); continue; }
      // never the code, the token or the full number
      console.error(`WhatsApp: a login code to ...${phone.slice(-3)} was not sent (${e.status ?? '-'}, ${e.code ?? '-'}): ${e.message}`);
      throw new ApiError(e.resting ? 503 : 502, e.resting ? 'WhatsApp is not answering right now. Try again in a minute.' : 'We could not send the code on WhatsApp. Check that this number has WhatsApp and try again.');
    }
  }
}
