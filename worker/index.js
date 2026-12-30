// Entry point. Static files in public/ are served by Cloudflare before this code runs;
// what arrives here is the WebSocket, which is handed to the Durable Object of its room.
import { newRoomCode } from '../server/game.js';
export { Room } from './room.js';

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/healthz') return new Response('ok');
    if (url.pathname !== '/ws') return new Response('Not found', { status: 404 });
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });

    const open = (code, create) => {
      const to = new URL(`https://room/?code=${code}${create ? '&create=1' : ''}`);
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(new Request(to, req));
    };
    if (url.searchParams.has('create')) {
      for (let i = 0; i < 8; i++) {
        const res = await open(newRoomCode(), true);
        if (res.status !== 409) return res; // 409: that code is in use, try another
      }
      return new Response('No free room code, please retry', { status: 503 });
    }
    const code = (url.searchParams.get('room') || '').toUpperCase();
    if (!/^[A-Z]{4}$/.test(code)) return new Response('Bad room code', { status: 400 });
    return open(code, false);
  },
};
