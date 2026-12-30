// Entry point: serves the page (three small files bundled as text) and hands each WebSocket
// to the Durable Object of its room.
import { createHash } from 'node:crypto';
import { newRoomCode } from '../server/game.js';
import html from '../public/index.html';
import css from '../public/style.css';
import js from '../public/app.js';
export { Room } from './room.js';

const file = (body, type) => ({ body, type: `${type}; charset=utf-8`, etag: `"${createHash('sha1').update(body).digest('hex')}"` });
const FILES = { '/': file(html, 'text/html'), '/style.css': file(css, 'text/css'), '/app.js': file(js, 'text/javascript') };
FILES['/index.html'] = FILES['/'];

function serve(req, f) {
  const headers = { 'Content-Type': f.type, 'Cache-Control': 'no-cache', ETag: f.etag, 'X-Content-Type-Options': 'nosniff' };
  // Cloudflare turns the tag into a weak one (W/"...") when it compresses the response
  if (req.headers.get('If-None-Match')?.replace(/^W\//, '') === f.etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === 'HEAD' ? null : f.body, { headers });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    // Cloudflare sets this header at its edge, so local development over http is unaffected
    if (req.headers.get('CF-Visitor')?.includes('"http"')) { url.protocol = 'https:'; return Response.redirect(url.href, 301); }
    if (url.pathname === '/healthz') return new Response('ok');
    if (Object.hasOwn(FILES, url.pathname)) return serve(req, FILES[url.pathname]);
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
