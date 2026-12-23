// Smoke test: starts the server on a free port and checks the page, /health,
// hosting, joining, relaying, reconnecting, limits and a clean SIGTERM shutdown.
// Run with: npm test   (exits 0 when everything passes)
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const WebSocket = require('ws');

const PORT = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${PORT}`;
let failed = 0;
const ok = (c, what) => { console.log((c ? 'ok   ' : 'FAIL ') + what); if (!c) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const get = p => new Promise((res, rej) => http.get(base + p, r => { let b = ''; r.on('data', d => b += d); r.on('end', () => res({ status: r.statusCode, body: b, type: r.headers['content-type'] })); }).on('error', rej));

function client(headers) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: headers || {} });
  const box = [];
  ws.on('message', d => box.push(JSON.parse(d)));
  ws.next = async (t, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const i = box.findIndex(m => m.t === t); if (i >= 0) return box.splice(i, 1)[0]; await sleep(15); } return null; };
  ws.out = o => ws.send(JSON.stringify(o));
  ws.opened = new Promise(r => { ws.on('open', () => r(true)); ws.on('error', () => r(false)); });
  return ws;
}

(async () => {
  const fsx = require('fs');
  const srvFile = [path.join(__dirname, 'server.js'), path.join(__dirname, '..', 'server.js')].find(f => fsx.existsSync(f));
  const srv = spawn(process.execPath, [srvFile], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let outText = ''; srv.stdout.on('data', d => outText += d); srv.stderr.on('data', d => outText += d);
  for (let i = 0; i < 50 && !outText.includes('on http://'); i++) await sleep(100);
  ok(outText.includes('on http://0.0.0.0:' + PORT), 'server listens on 0.0.0.0 and the PORT setting');

  const page = await get('/');
  ok(page.status === 200 && page.type.startsWith('text/html') && page.body.includes('NET_VER'), 'serves the game page');
  ok((await get('/manifest.webmanifest')).status === 200, 'serves the app manifest');
  ok((await get('/server.js')).status === 404 && (await get('/package.json')).status === 404 && (await get('/smoke.js')).status === 404, 'does not serve server files');
  const h = JSON.parse((await get('/health')).body);
  ok(h.ok === true && typeof h.version === 'string' && h.version !== 'missing' && h.missions === 0, '/health reports version ' + h.version + ' and 0 missions');

  const A = client(); await A.opened;
  const hello = await A.next('hello');
  ok(hello && hello.ver === h.version && hello.proto === 2, 'sends the version when a player connects');
  A.out({ t: 'host', name: 'Host<b>', proto: 2, ver: 'old-build' });
  ok((await A.next('err') || {}).code === 'version', 'refuses a game build that does not match');
  A.out({ t: 'host', name: 'Host<b>', proto: 2, ver: h.version });
  const hosted = await A.next('hosted');
  ok(hosted && /^[A-HJ-NP-Z2-9]{6}$/.test(hosted.code) && hosted.tok, 'hosts a room with a 6-character code: ' + (hosted && hosted.code));
  ok(hosted.players[0].name === 'Hostb', 'cleans player names');

  const B = client(); await B.opened; await B.next('hello');
  B.out({ t: 'join', code: 'ZZZZZZ', name: 'Guest', proto: 2, ver: h.version });
  ok(!!(await B.next('err')), 'rejects a wrong room code');
  B.out({ t: 'join', code: hosted.code.toLowerCase(), name: 'Guest', proto: 2, ver: h.version });
  const joined = await B.next('joined');
  ok(joined && joined.players.length === 2, 'second player joins');
  ok(!!(await A.next('peer')), 'host hears about the new player');

  A.out({ t: 'to', to: 'all', d: { k: 'snap', n: 1 } });
  ok(((await B.next('msg')) || {}).d?.n === 1, 'relays host -> players');
  B.out({ t: 'to', to: 'host', d: { k: 'inp', x: 2 } });
  ok(((await A.next('msg')) || {}).d?.x === 2, 'relays player -> host');

  A.out({ t: 'state', mission: true }); await sleep(100);
  ok(JSON.parse((await get('/health')).body).missions === 1, '/health counts a running mission');
  A.out({ t: 'state', mission: false }); await sleep(100);
  ok(JSON.parse((await get('/health')).body).missions === 0, '/health sees the mission end');

  // phone drops for a moment, then comes back with its token
  B.terminate(); await sleep(200);
  ok(((await A.next('peer')) || {}).ev === 'away', 'host is told a player dropped');
  const B2 = client(); await B2.opened; await B2.next('hello');
  B2.out({ t: 'resume', code: hosted.code, pid: joined.pid, tok: 'wrong-token-wrong-token' });
  ok(((await B2.next('err')) || {}).code === 'resume', 'refuses a rejoin with the wrong token');
  B2.out({ t: 'resume', code: hosted.code, pid: joined.pid, tok: joined.tok });
  ok(!!(await B2.next('resumed')), 'player rejoins the same squad after a drop');
  ok(((await A.next('peer')) || {}).ev === 'back', 'host is told the player is back');
  A.out({ t: 'to', to: 'all', d: { k: 'snap', n: 2 } });
  ok(((await B2.next('msg')) || {}).d?.n === 2, 'relay works again after the rejoin');

  // hostile or broken messages must never take the server down
  const E = client(); await E.opened; await E.next('hello');
  E.send('{"t":"join","code":{"toString":1},"name":{"valueOf":1},"proto":2,"ver":"x"}');
  E.send('{"t":"resume","code":["A"],"pid":{"valueOf":1},"tok":{"toString":1}}');
  E.out({ t: 'resume', code: hosted.code, pid: hosted.pid, tok: 'é'.repeat(hosted.tok.length) });
  E.send('{"t":"to","to":{"x":1},"d":"text"}'); E.send('not json'); E.send('{"t":["host"]}');
  await sleep(300);
  ok(((await get('/health')).status === 200), 'survives non-text fields, odd-character tokens and junk');
  // no ghost seats in your own room
  A.out({ t: 'resume', code: hosted.code, pid: hosted.pid, tok: hosted.tok });
  ok(!!(await A.next('resumed')), 'host re-sending its own rejoin keeps its seat');
  A.out({ t: 'join', code: hosted.code, name: 'Host', proto: 2, ver: h.version });
  ok(!!(await A.next('err')), 'joining your own room is refused, not doubled');
  const hh = JSON.parse((await get('/health')).body);
  ok(hh.rooms === 1 && hh.players === 2, 'room is intact afterwards (' + hh.rooms + ' room, ' + hh.players + ' players)');
  // one address can't open unlimited connections
  const many = []; for (let i = 0; i < 12; i++) { const w = client({ 'x-forwarded-for': '203.0.113.9' }); many.push(w); }
  const opened = (await Promise.all(many.map(w => w.opened))).filter(Boolean).length;
  ok(opened <= 8, 'limits connections from one address (' + opened + ' of 12 allowed)');
  many.forEach(w => { try { w.terminate(); } catch {} });

  // limits
  const big = 'x'.repeat(300 * 1024);
  const C = client(); await C.opened;
  const closed = new Promise(r => C.on('close', code => r(code)));
  C.send(JSON.stringify({ t: 'to', to: 'host', d: { big } }));
  ok((await Promise.race([closed, sleep(2000).then(() => 'open')])) === 1009, 'closes connections that send oversized messages');
  const D = client(); await D.opened; await D.next('hello');
  for (let i = 0; i < 400; i++) D.out({ t: 'ping' });
  await sleep(300);
  let pongs = 0; while (await D.next('pong', 50)) pongs++;
  ok(pongs < 260, 'rate-limits a flood of messages (' + pongs + ' of 400 answered)');

  // clean shutdown
  const exit = new Promise(r => srv.on('exit', code => r(code)));
  srv.kill('SIGTERM');
  const why = await B2.next('closed');
  const code = await Promise.race([exit, sleep(5000).then(() => 'timeout')]);
  ok(why && code === 0, 'shuts down cleanly on SIGTERM and tells players');

  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
