import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Emitter } from '@socket.io/redis-emitter';

// Rooms: session:<hash>, one per person (customer:<id>, partner:<id>, rider:<id>, staff:<id>), riders (every rider) and office (staff).
export function attachRealtime(httpServer, redis, sessions, config) {
  const pub = redis.client.duplicate(), sub = redis.client.duplicate();
  const io = new Server(httpServer, {
    transports: ['websocket', 'polling'], maxHttpBufferSize: 16_384, pingInterval: 20_000, serveClient: false, adapter: createAdapter(pub, sub, { key: redis.k('io') }),
    cors: { origin: (origin, cb) => cb(null, !origin || allowedOrigin(origin, config)) },
  });
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token, s = typeof token === 'string' ? await sessions.read(token) : null;
      if (!s) return next(new Error('login'));
      socket.data.session = s;
      next();
    } catch { next(new Error('busy')); }
  });
  io.on('connection', (socket) => {
    const s = socket.data.session;
    socket.join([`session:${s.hash}`, `${s.kind}:${s.id}`]);
    if (s.kind === 'staff') socket.join('office');
    if (s.kind === 'rider') socket.join('riders');
  });
  return { io, close: async () => { await new Promise((r) => { io.close(r); }); pub.disconnect(); sub.disconnect(); } };
}

export function allowedOrigin(origin, config) {
  if (config.origins.includes(origin)) return true;
  return !config.production && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

export function makeLive(redis) {
  const e = new Emitter(redis.client, { key: redis.k('io') });
  return {
    to: (kind, id, event, data) => e.to(`${kind}:${id}`).emit(event, data),
    riders: (event, data) => e.to('riders').emit(event, data),
    staff: (event, data) => e.to('office').emit(event, data),
    cut: (room) => e.in(room).disconnectSockets(true),
  };
}
