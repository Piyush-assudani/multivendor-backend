import { Server } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Emitter } from '@socket.io/redis-emitter';

// Rooms: session:<hash>, one per person (customer:<id>, partner:<id>, rider:<id>, staff:<id>), all:<kind> and office (staff).
export function attachRealtime(httpServer, redis, sessions) {
  const pub = redis.client.duplicate(), sub = redis.client.duplicate();
  const io = new Server(httpServer, {
    transports: ['websocket'], maxHttpBufferSize: 16_384, pingInterval: 20_000, serveClient: false, adapter: createAdapter(pub, sub, { key: redis.k('io') }),
    allowRequest: (req, cb) => { const o = req.headers.origin; cb(null, !o || new URL(o).host === req.headers.host); }, // other websites cannot open the line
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
    socket.join(`all:${s.kind}`);
    if (s.kind === 'staff') socket.join('office');
  });
  return { io, close: async () => { await new Promise((r) => { io.close(r); }); pub.disconnect(); sub.disconnect(); } };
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
