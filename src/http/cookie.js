/**
 * Logins of the web versions. A browser keeps the token in a cookie that no script can read, so even a script that got into the page cannot carry the login away.
 * The app only holds the word "cookie" and sends it as its Bearer token. Another website cannot send that header here, because there is no CORS, so the cookie alone opens nothing.
 */
const KINDS = ['customer', 'partner', 'rider', 'staff'], name = (kind) => `jp_${kind}`;
const all = (header = '') => Object.fromEntries(header.split(';').map((p) => { const s = p.trim(), i = s.indexOf('='); return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : null; }).filter(Boolean));
const byPath = (url) => (url.startsWith('/api/admin') ? ['staff'] : url.startsWith('/api/partner') ? ['partner'] : url.startsWith('/api/rider') ? ['rider'] : url.startsWith('/api/papers') ? ['partner', 'rider', 'staff'] : ['customer']);
const isHttps = (req) => req.protocol === 'https' || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';
const line = (req, kind, value, seconds) => `${name(kind)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`;

/** The session of a request, whether the token came itself or in a cookie. */
export async function sessionOf(sessions, req) {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]; if (token !== 'cookie') return sessions.read(token);
  const said = req.headers['x-as'], jar = all(req.headers.cookie);
  for (const kind of KINDS.includes(said) ? [said] : byPath(req.url)) { const s = await sessions.read(jar[name(kind)]); if (s?.kind === kind) return s; }
  return null;
}
/** The same for the live line. */
export async function sessionOfSocket(sessions, socket) {
  const { token, as } = socket.handshake.auth ?? {}; if (typeof token !== 'string') return null; if (token !== 'cookie') return sessions.read(token);
  if (!KINDS.includes(as)) return null; const s = await sessions.read(all(socket.handshake.headers.cookie)[name(as)]); return s?.kind === as ? s : null;
}
/** Puts the token of a fresh login into the cookie and takes it out of the answer. */
export function intoCookie(req, reply, kind, seconds, answer) {
  if (req.headers['x-web'] !== '1' || !answer?.token) return answer;
  reply.header('set-cookie', line(req, kind, answer.token, seconds)); return { ...answer, token: 'cookie' };
}
export const dropCookie = (req, reply, kind) => { if (req.headers['x-web'] === '1') reply.header('set-cookie', line(req, kind, '', 0)); };
