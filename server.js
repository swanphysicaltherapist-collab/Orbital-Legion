// Orbital Legion co-op server
//
// One Node process on one port:
//   GET /            the game page (and its icons, manifest and offline worker)
//   GET /health      JSON: version, rooms, players, missions running
//   WS  /ws (or /)   co-op relay. One player hosts and runs the battle; this server
//                    only passes messages between up to 4 players in a room.
//
// Rooms live in memory. Nothing is written to disk.
// Settings (environment): PORT (default 8080). Optional: MAX_ROOMS (default 50).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8080', 10);
const HOST = '0.0.0.0';
const MAX_PLAYERS = 4;
const MAX_ROOMS = Math.max(1, parseInt(process.env.MAX_ROOMS || '50', 10));
const PROTOCOL = 2;                       // message format; the game's NET_PROTO must match
const GRACE_MS = 30000;                   // how long a dropped player keeps their seat
const PING_MS = 30000;
const MAX_MSG = 192 * 1024;               // biggest message accepted (a busy battle snapshot is ~40 KB)
const RATE = 60, BURST = 180;             // messages per second per connection, with a burst allowance
const JOIN_FAILS_PER_MIN = 12;            // wrong room codes allowed per address per minute
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0 or 1: easy to read out loud
const CODE_LEN = 6;
const MAX_CONN_PER_IP = 8;                // open connections from one player address (when Funnel tells us the address)
const MAX_CONN = 400;                     // open connections in total

// ---- the game files: next to this file (repo root), or one folder up if the server sits in server/ ----
const ROOT = fs.existsSync(path.join(__dirname, 'index.html')) ? __dirname : path.resolve(__dirname, '..');
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/index.html': ['index.html', 'text/html; charset=utf-8', 'no-cache'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8', 'no-cache'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json', 'no-cache'],
  '/icon-192.png': ['icon-192.png', 'image/png', 'public, max-age=86400'],
  '/icon-512.png': ['icon-512.png', 'image/png', 'public, max-age=86400'],
  '/icon-maskable-512.png': ['icon-maskable-512.png', 'image/png', 'public, max-age=86400'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png', 'public, max-age=86400'],
};
// the game build tag (NET_VER) is read from the page itself, so server and page always agree
function readGameVersion() {
  try {
    const m = /const NET_VER='([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'));
    return m ? m[1] : 'unknown';
  } catch { return 'missing'; }
}
const GAME_VERSION = readGameVersion();
const SERVER_VERSION = require('./package.json').version;
const started = Date.now();

const log = (...a) => console.log(new Date().toISOString(), ...a);
const rooms = new Map();                  // code -> room
let nextPid = 1, accepting = true;

// ---------------- helpers ----------------
function makeCode() {
  for (let tries = 0; tries < 20; tries++) {
    const b = crypto.randomBytes(CODE_LEN);
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += CODE_CHARS[b[i] % CODE_CHARS.length];
    if (!rooms.has(c)) return c;
  }
  return null;
}
const token = () => crypto.randomBytes(18).toString('base64url');
const send = (ws, obj) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); };
const str = v => (typeof v === 'string' ? v : '');           // only ever trust real text
const cleanName = v => str(v).replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 16) || 'Legionnaire';
const cleanCode = v => str(v).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
const roster = room => [...room.seats.values()].map(s => ({ pid: s.pid, name: s.name, away: !s.ws }));
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  return (typeof xf === 'string' && xf.split(',')[0].trim().slice(0, 64)) || req.socket.remoteAddress || '?';
}
const conns = new Map();                  // ip -> open connections
const joinFails = new Map();              // ip -> [timestamps]
function tooManyFails(ip) {
  const now = Date.now(), list = (joinFails.get(ip) || []).filter(t => now - t < 60000);
  joinFails.set(ip, list);
  return list.length >= JOIN_FAILS_PER_MIN;
}
function noteFail(ip) { const l = joinFails.get(ip) || []; l.push(Date.now()); joinFails.set(ip, l); }

function broadcast(room, obj, except) { for (const s of room.seats.values()) if (s.ws && s.ws !== except) send(s.ws, obj); }

// remove a seat for good
function dropSeat(room, seat, why) {
  clearTimeout(seat.timer);
  room.seats.delete(seat.pid);
  if (seat.ws) seat.ws.seat = null;
  if (room.host === seat.pid) {             // host gone: the room ends
    for (const s of room.seats.values()) { send(s.ws, { t: 'closed', why: why || 'The host left the game' }); if (s.ws) s.ws.seat = null; clearTimeout(s.timer); }
    rooms.delete(room.code);
    log('room', room.code, 'closed:', why || 'host left');
  } else {
    broadcast(room, { t: 'peer', ev: 'leave', pid: seat.pid, name: seat.name, players: roster(room) });
    log('room', room.code, seat.name, 'left');
  }
}
// connection lost without a goodbye: hold the seat for a while so the player can come back
function seatLost(seat) {
  const room = rooms.get(seat.room);
  if (!room || !room.seats.has(seat.pid)) return;
  seat.ws = null;
  broadcast(room, { t: 'peer', ev: 'away', pid: seat.pid, name: seat.name, players: roster(room) });
  seat.timer = setTimeout(() => dropSeat(room, seat, room.host === seat.pid ? 'The host lost connection' : null), GRACE_MS);
}

// ---------------- HTTP: game files + health ----------------
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  const head = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, head); return res.end(); }
  if (url === '/health') {
    let players = 0, missions = 0;
    for (const r of rooms.values()) { players += r.seats.size; if (r.mission) missions++; }
    res.writeHead(200, { ...head, 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ ok: accepting, version: GAME_VERSION, server: SERVER_VERSION, protocol: PROTOCOL,
      rooms: rooms.size, players, missions, uptime: Math.round((Date.now() - started) / 1000) }));
  }
  const f = FILES[url];
  if (!f) { res.writeHead(404, { ...head, 'content-type': 'text/plain' }); return res.end('Not found'); }
  fs.readFile(path.join(ROOT, f[0]), (err, data) => {
    if (err) { res.writeHead(404, { ...head, 'content-type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { ...head, 'content-type': f[1], 'cache-control': f[2], 'content-length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

// ---------------- WebSocket relay ----------------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG });
server.on('upgrade', (req, sock, headBuf) => {
  const url = (req.url || '/').split('?')[0];
  if (!accepting || (url !== '/ws' && url !== '/')) { sock.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return sock.destroy(); }
  // connection limits. Behind Funnel every player shares one socket address, so the per-player limit only
  // applies when Funnel passes the player's address in X-Forwarded-For.
  const xf = typeof req.headers['x-forwarded-for'] === 'string';
  if (wss.clients.size >= MAX_CONN || (xf && (conns.get(clientIp(req)) || 0) >= MAX_CONN_PER_IP)) { sock.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return sock.destroy(); }
  wss.handleUpgrade(req, sock, headBuf, ws => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  ws.ip = clientIp(req);
  conns.set(ws.ip, (conns.get(ws.ip) || 0) + 1);
  ws.alive = true;
  ws.tokens = BURST; ws.last = Date.now(); ws.strikes = 0;
  ws.seat = null;
  ws.on('pong', () => { ws.alive = true; });
  send(ws, { t: 'hello', ver: GAME_VERSION, proto: PROTOCOL });

  ws.on('message', (raw, isBinary) => { try { onMessage(ws, raw, isBinary); } catch (e) { log('bad message ignored:', e && e.message); } });
  ws.on('close', () => { const n = (conns.get(ws.ip) || 1) - 1; if (n > 0) conns.set(ws.ip, n); else conns.delete(ws.ip); const s = ws.seat; ws.seat = null; if (s && s.ws === ws) seatLost(s); });
  ws.on('error', () => {});
});

function onMessage(ws, raw, isBinary) {
    // rate limit: token bucket per connection
    const now = Date.now();
    ws.tokens = Math.min(BURST, ws.tokens + (now - ws.last) / 1000 * RATE); ws.last = now;
    if (ws.tokens < 1) { if (++ws.strikes > 300) ws.close(1008, 'Too many messages'); return; }
    ws.tokens -= 1;
    if (isBinary) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    ws.alive = true;
    const seat = ws.seat, room = seat && rooms.get(seat.room);

    switch (m.t) {
      case 'to': {                                   // relay
        if (!room || !m.d || typeof m.d !== 'object') return;
        const out = JSON.stringify({ t: 'msg', from: seat.pid, d: m.d });
        if (seat.pid === room.host) {
          const to = m.to === 'all' ? 'all' : Number.isInteger(m.to) ? m.to : null;
          if (to === null) return;
          for (const s of room.seats.values()) if (s !== seat && s.ws && s.ws.readyState === 1 && (to === 'all' || to === s.pid)) s.ws.send(out);
        } else {
          const h = room.seats.get(room.host);
          if (h && h.ws && h.ws.readyState === 1) h.ws.send(out);
        }
        return;
      }
      case 'ping': return send(ws, { t: 'pong' });
      case 'state': {                                // host reports a mission starting or ending
        if (room && seat.pid === room.host) room.mission = !!m.mission;
        return;
      }
      case 'host': {
        if (m.proto !== PROTOCOL || m.ver !== GAME_VERSION) return send(ws, { t: 'err', code: 'version', msg: 'This game is out of date. Refresh the page to get the latest version.' });
        if (seat && rooms.get(seat.room) && rooms.get(seat.room).host === seat.pid) return send(ws, { t: 'hosted', code: seat.room, pid: seat.pid, tok: seat.tok, players: roster(rooms.get(seat.room)) });
        if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'err', msg: 'Server is full. Try again later.' });
        if (seat) leaveNow(ws);
        const code = makeCode();
        if (!code) return send(ws, { t: 'err', msg: 'Could not make a room. Try again.' });
        const s = { pid: nextPid++, name: cleanName(m.name), tok: token(), room: code, ws };
        const r = { code, host: s.pid, seats: new Map([[s.pid, s]]), mission: false };
        rooms.set(code, r); ws.seat = s;
        send(ws, { t: 'hosted', code, pid: s.pid, tok: s.tok, players: roster(r) });
        log('room', code, 'hosted by', s.name);
        return;
      }
      case 'join': {
        if (m.proto !== PROTOCOL || m.ver !== GAME_VERSION) return send(ws, { t: 'err', code: 'version', msg: 'This game is out of date. Refresh the page to get the latest version.' });
        if (tooManyFails(ws.ip)) return send(ws, { t: 'err', msg: 'Too many wrong codes. Wait a minute and try again.' });
        const r = rooms.get(cleanCode(m.code));
        if (!r) { noteFail(ws.ip); return send(ws, { t: 'err', msg: 'No game with that code.' }); }
        if (seat && seat.room === r.code) return send(ws, { t: 'err', msg: 'You are already in that squad.' });
        if (r.seats.size >= MAX_PLAYERS) return send(ws, { t: 'err', msg: 'That squad is full.' });
        if (seat) leaveNow(ws);
        if (rooms.get(r.code) !== r) return send(ws, { t: 'err', msg: 'No game with that code.' });
        const s = { pid: nextPid++, name: cleanName(m.name), tok: token(), room: r.code, ws };
        r.seats.set(s.pid, s); ws.seat = s;
        send(ws, { t: 'joined', code: r.code, pid: s.pid, tok: s.tok, host: r.host, mission: r.mission, players: roster(r) });
        broadcast(r, { t: 'peer', ev: 'join', pid: s.pid, name: s.name, players: roster(r) }, ws);
        log('room', r.code, s.name, 'joined');
        return;
      }
      case 'resume': {                               // come back after a dropped connection
        const r = rooms.get(cleanCode(m.code));
        const s = r && Number.isInteger(m.pid) ? r.seats.get(m.pid) : null;
        const want = s ? Buffer.from(s.tok) : null, got = Buffer.from(str(m.tok).slice(0, 64));
        if (!s || want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
          return send(ws, { t: 'err', code: 'resume', msg: 'Your squad is gone.' });
        }
        if (seat === s) return send(ws, { t: 'resumed', code: r.code, pid: s.pid, host: r.host, mission: r.mission, players: roster(r) });
        if (seat) leaveNow(ws);
        if (rooms.get(r.code) !== r || !r.seats.has(s.pid)) return send(ws, { t: 'err', code: 'resume', msg: 'Your squad is gone.' });
        clearTimeout(s.timer);
        if (s.ws && s.ws !== ws) { s.ws.seat = null; try { s.ws.close(4000, 'Replaced'); } catch {} }
        s.ws = ws; ws.seat = s;
        send(ws, { t: 'resumed', code: r.code, pid: s.pid, host: r.host, mission: r.mission, players: roster(r) });
        broadcast(r, { t: 'peer', ev: 'back', pid: s.pid, name: s.name, players: roster(r) }, ws);
        log('room', r.code, s.name, 'reconnected');
        return;
      }
      case 'leave': return leaveNow(ws);
      default: return;
    }
}
function leaveNow(ws) {
  const s = ws.seat; if (!s) return;
  const r = rooms.get(s.room); ws.seat = null;
  if (r && r.seats.get(s.pid) === s) dropSeat(r, s);
}

// heartbeat: protocol ping every 30 s, plus a small app-level ping phones can see
const beat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    try { ws.ping(); } catch {}
    send(ws, { t: 'ping' });
  }
  const now = Date.now();
  for (const [ip, l] of joinFails) if (!l.some(t => now - t < 60000)) joinFails.delete(ip);
}, PING_MS);

server.listen(PORT, HOST, () => log(`Orbital Legion server ${SERVER_VERSION} (game ${GAME_VERSION}) on http://${HOST}:${PORT}`));

// ---------------- clean shutdown ----------------
let stopping = false;
function shutdown(sig) {
  if (stopping) return; stopping = true; accepting = false;
  log('received', sig, '- shutting down');
  clearInterval(beat);
  for (const ws of wss.clients) { send(ws, { t: 'closed', why: 'The server is restarting for an update. Host a new game in a moment.' }); try { ws.close(1001, 'Server restarting'); } catch {} }
  server.close(() => process.exit(0));
  setTimeout(() => { for (const ws of wss.clients) ws.terminate(); process.exit(0); }, 3000).unref();
}
process.on('uncaughtException', e => log('error (kept running):', e && e.stack || e));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
