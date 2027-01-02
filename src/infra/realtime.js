import { sessionOfSocket } from '../http/cookie.js';
import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Emitter } from '@socket.io/redis-emitter';

// Rooms: session:<hash>, one per person (customer:<id>, partner:<id>, rider:<id>, staff:<id>), all:<kind> and office (staff).
export function attachRealtime(httpServer, redis, sessions) {
  const pub = redis.client.duplicate(), sub = redis.client.duplicate();
  pub.on('error', (e) => console.error('Redis IO pub:', e.message));
  sub.on('error', (e) => console.error('Redis IO sub:', e.message));
  const io = new Server(httpServer, {
    transports: ['websocket'], maxHttpBufferSize: 16_384, pingInterval: 20_000, serveClient: false, adapter: createAdapter(pub, sub, { key: redis.k('io') }),
    allowRequest: (req, cb) => {
      const o = req.headers.origin;
      if (!o) return cb(null, true);
      try {
        const u = new URL(o);
        return cb(null, (u.protocol === 'https:' || u.protocol === 'http:') && u.host === req.headers.host);
      } catch { return cb(null, false); }
    }, // other websites cannot open the line; malformed origins are rejected safely
  });
  io.use(async (socket, next) => {
    try {
      const s = await sessionOfSocket(sessions, socket);
      if (!s) return next(new Error('login'));
      if (s.kind === 'staff' && s.mustChange) return next(new Error('password'));
      socket.data.session = s;
      next();
    } catch { next(new Error('busy')); }
  });
  io.on('connection', (socket) => {
    const s = socket.data.session;
    socket.join([`session:${s.hash}`, `${s.kind}:${s.id}`]);
    socket.join(`all:${s.kind}`);
    if (s.kind === 'staff') socket.join('office');
  });
  return { io, close: async () => { await new Promise((r) => { io.close(r); }); await Promise.all([pub.quit().catch(() => {}), sub.quit().catch(() => {})]); } };
}

export function makeLive(redis) {
  const e = new Emitter(redis.client, { key: redis.k('io') });
  return {
    to: (kind, id, event, data) => e.to(`${kind}:${id}`).emit(event, data),
    all: (kind, event, data) => e.to(`all:${kind}`).emit(event, data),
    staff: (event, data) => e.to('office').emit(event, data),
    cut: (room) => e.in(room).disconnectSockets(true),
  };
}
