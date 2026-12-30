// One Durable Object = one room. It holds the players' WebSockets and runs the game logic.
// Sockets use the hibernation API: Cloudflare may unload this object while nobody types and
// recreate it on the next message, so everything that matters is saved after each action.
import { DurableObject } from 'cloudflare:workers';
import { Game } from '../server/game.js';
import { packRoom, unpackRoom } from '../server/persist.js';

const CHECK_EVERY = 60_000; // look for dead connections
const STALE_AFTER = 150_000; // clients ping every 25s (up to 60s in a background tab)
const KEEP_EMPTY = 24 * 3600_000; // an abandoned room can be rejoined this long
const MAX_MESSAGE = 32 * 1024;

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.game = new Game();
    this.room = null;
    this.saved = new Set(); // ids of commits already in storage
    this.budgets = new WeakMap();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // answered without waking us
    this.load();
  }

  /* ------------------------------------------------------------- storage */

  load() {
    // rooms that were never created must not leave tables behind
    if (!this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='room'").toArray().length) return;
    const row = this.sql.exec('SELECT state FROM room WHERE id = 1').toArray()[0];
    if (!row) return;
    const commits = new Map(this.sql.exec('SELECT id, data FROM commits').toArray().map((c) => [c.id, JSON.parse(c.data)]));
    this.saved = new Set(commits.keys());
    this.room = unpackRoom(row.state, commits);
    this.game.rooms.set(this.room.code, this.room);
    // Players whose socket is gone (e.g. after a deploy) stay "connected" for now: they are
    // reconnecting, and dropping them would let the others skip ahead. alarm() cleans up.
    for (const pl of this.room.players.values()) this.bind(pl);
  }

  save() {
    if (!this.room) return;
    const { state, commits } = packRoom(this.room);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS commits (id TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID');
      for (const [id, c] of commits) if (!this.saved.has(id)) this.sql.exec('INSERT OR IGNORE INTO commits VALUES (?, ?)', id, JSON.stringify(c));
      this.sql.exec('INSERT OR REPLACE INTO room VALUES (1, ?)', state);
    });
    for (const id of commits.keys()) this.saved.add(id);
  }

  async destroy() {
    this.room = null;
    this.saved.clear();
    this.game.rooms.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /* ------------------------------------------------------------- sockets */

  /** the newest open socket of a player (they may have two tabs) */
  socketOf(playerId, except) {
    return this.ctx.getWebSockets()
      .filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN && ws.deserializeAttachment()?.playerId === playerId)
      .sort((a, b) => b.deserializeAttachment().at - a.deserializeAttachment().at)[0];
  }

  bind(pl, except) {
    const ws = this.socketOf(pl.id, except);
    pl.send = ws ? (m) => send(ws, m) : null;
    return !!ws;
  }

  async fetch(req) {
    const params = new URL(req.url).searchParams;
    const create = params.has('create');
    if (create && (this.room || this.ctx.getWebSockets().length)) return new Response('Room code in use', { status: 409 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ code: params.get('code'), create, at: Date.now() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE || !this.withinBudget(ws)) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m.t !== 'string') return;
    try {
      const at = ws.deserializeAttachment();
      if (['create', 'join', 'resume'].includes(m.t)) { if (!at.playerId) await this.enter(ws, at, m); } else this.act(ws, at, m);
      this.save();
    } catch (e) {
      console.error(e);
      send(ws, { t: 'error', message: 'Server error, please retry.' });
    }
  }

  withinBudget(ws) {
    const now = Date.now();
    let b = this.budgets.get(ws);
    if (!b || now - b.since > 5000) this.budgets.set(ws, (b = { since: now, left: 40 }));
    return --b.left >= 0;
  }

  async enter(ws, at, m) {
    let r;
    if (m.t === 'create') r = !at.create || this.room ? { error: 'Could not create the room, please retry.' } : this.game.createRoom(m.name, m.flow, at.code);
    else if (m.t === 'join') r = this.game.joinRoom(at.code, m.name);
    else r = this.game.resume(at.code, m.token);
    if (!r) return send(ws, { t: 'resume-failed' });
    if (r.error) return send(ws, { t: 'error', message: r.error });
    this.room = r.room;
    ws.serializeAttachment({ ...at, playerId: r.player.id, at: Date.now() });
    send(ws, { t: 'joined', code: r.room.code, token: r.player.token, id: r.player.id });
    this.game.connect(r.room, r.player, (msg) => send(ws, msg));
    await this.ctx.storage.setAlarm(Date.now() + CHECK_EVERY);
  }

  act(ws, at, m) {
    const { room, game } = this;
    const player = room?.players.get(at.playerId);
    if (!player) return;
    switch (m.t) {
      case 'flow': return game.setFlow(room, player, m.flow);
      case 'start': { const r = game.start(room, player); if (r.error) send(ws, { t: 'error', message: r.error }); return; }
      case 'cmd': { const r = game.runCommand(room, player, m.line); return send(ws, { t: 'out', id: m.id, line: String(m.line || ''), out: r.out, code: r.code, action: r.action || null }); }
      case 'save': return send(ws, { t: 'saved', ...game.saveFile(room, player, String(m.path), String(m.content ?? '')) });
      case 'del': return game.deleteFile(room, player, String(m.path));
      case 'hint': return game.hint(room, player);
      case 'force': return game.forceRelease(room, player);
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(); } catch { /* already closed */ }
    // Leaving the lobby gives up the seat. A page refresh or a phone switching apps is not
    // leaving (only our Leave button closes with 1000), so there alarm() decides later.
    await this.gone(ws, this.room?.status === 'lobby' && code !== 1000);
  }

  async webSocketError(ws) { await this.gone(ws, this.room?.status === 'lobby'); }

  async gone(ws, wait) {
    const pl = this.room?.players.get(ws.deserializeAttachment()?.playerId);
    if (!pl || this.bind(pl, ws) || wait) return;
    await this.drop(pl);
  }

  async drop(pl) {
    if (!pl.connected) return;
    this.game.disconnect(this.room, pl, pl.send);
    if (!this.game.rooms.size) return this.destroy(); // last one left the lobby
    this.save();
  }

  async alarm() {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const seen = Math.max(ws.deserializeAttachment()?.at || 0, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() || 0);
      if (now - seen > STALE_AFTER) { try { ws.close(4000, 'timeout'); } catch { /* already closed */ } }
    }
    for (const pl of [...(this.room?.players.values() || [])]) {
      if (this.room && !this.bind(pl)) await this.drop(pl);
    }
    if (!this.room) return;
    const anyone = [...this.room.players.values()].some((p) => p.connected);
    if (!anyone && now - this.room.lastActive >= KEEP_EMPTY) return this.destroy();
    await this.ctx.storage.setAlarm(anyone ? now + CHECK_EVERY : Math.max(now + CHECK_EVERY, this.room.lastActive + KEEP_EMPTY));
  }
}

function send(ws, m) {
  try { ws.send(JSON.stringify(m)); } catch { /* closed in the meantime */ }
}
