// CuBiCA online server (Node 18+). Needs only the "ws" package.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const PORT = process.env.PORT || 3000;
const DB = path.join(__dirname, 'scores.json');
const FFA_MAX = 6, FFA_GOAL = 10, LOBBY_SEC = 60, FILL_SEC = 8;

/* ---------- leaderboard ---------- */
let scores = Object.create(null), dirty = false;
try { Object.assign(scores, JSON.parse(fs.readFileSync(DB, 'utf8'))); } catch (e) {}
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(DB, JSON.stringify(scores), () => {}); } }, 10000);
const num = v => Math.max(0, Math.min(1e7, v | 0));
const xpOf = s => s.kills * 10 + s.wins * 50 + s.hs * 5 + s.plants * 20 + s.defuses * 20;
const cleanName = n => String(n || 'Player').replace(/[<>&"'`]/g, '').slice(0, 24) || 'Player';

function saveScore(p, ip) {
  const id = String((p && p.id) || '').slice(0, 64), key = String((p && p.key) || '').slice(0, 128);
  if (!id || !key) return null;
  const old = scores[id];
  if (old && old.key !== key) return null;          // only the owner may update
  const s = Object.assign({}, old, { key, name: cleanName(p.name), ip });
  for (const f of ['kills', 'hs', 'wins', 'plants', 'defuses']) s[f] = Math.max(num(p[f]), old ? old[f] : 0);
  // invites: the inviter is remembered only when a new player is first seen
  s.inv = Math.max(s.inv | 0, Math.min(10000, num(p.iv)));
  const ref = String(p.ref || '');
  if (!old && ref && ref !== id && scores[ref]) s.ref = ref;
  let refDone = !!ref && (!s.ref || !!s.counted);
  if (s.ref && !s.counted && (s.kills >= 5 || s.wins >= 1)) {
    const boss = scores[s.ref];
    if (boss) {
      boss.ips = boss.ips || [];
      if (ip !== boss.ip && !boss.ips.includes(ip)) { boss.inv = (boss.inv | 0) + 1; boss.ips.push(ip); }
      s.counted = 1; refDone = true;
    }
  }
  scores[id] = s; dirty = true;
  return { ok: true, invites: s.inv, refDone };
}
function board(id, limit) {
  const all = Object.entries(scores).map(([i, s]) => ({ i, name: s.name, xp: xpOf(s) })).sort((a, b) => b.xp - a.xp);
  const row = (r, n) => ({ name: r.name, xp: r.xp, level: 1 + (r.xp / 100 | 0), rank: n + 1, me: r.i === id ? 1 : 0 });
  const k = all.findIndex(r => r.i === id);
  return { ok: true, top: all.slice(0, limit).map(row), me: k >= limit ? row(all[k], k) : null, total: all.length, online: wss.clients.size };
}

/* ---------- http ---------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-cache' });
    res.end(body);
  };
  const json = o => send(200, JSON.stringify(o));
  if (req.method === 'OPTIONS') return send(204, '');
  if (url.pathname === '/health') return json({ ok: true, online: wss.clients.size });
  if (url.pathname === '/api/leaderboard') {
    const limit = Math.max(1, Math.min(200, +url.searchParams.get('limit') || 50));
    return json(board(url.searchParams.get('id'), limit));
  }
  if (url.pathname === '/api/score' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 4000) req.destroy(); });
    req.on('end', () => { let out = null;
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const hash = require('crypto').createHash('sha256').update(ip).digest('hex').slice(0, 16);
      try { out = saveScore(JSON.parse(body), hash); } catch (e) {}
      json(out || { ok: false }); });
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return fs.readFile(path.join(__dirname, 'index.html'), (err, html) =>
      err ? send(200, 'CuBiCA server is running', 'text/plain') : send(200, html, 'text/html'));
  }
  send(404, '{"ok":false}');
});

/* ---------- live matches ---------- */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 32 * 1024 });
let nextPid = 1;
const ffaRooms = new Set(), lobbies = new Set();
const tx = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
const others = (room, ws, o) => room.players.forEach(p => { if (p !== ws) tx(p, o); });
const info = p => ({ i: p.pid, n: p.name, c: p.c, w: p.w });
const byPid = (room, pid) => [...room.players].find(p => p.pid === pid);
const table = room => [...room.players].map(p => ({ i: p.pid, n: p.name, k: p.k, d: p.d })).sort((a, b) => b.k - a.k);

function join(ws, m) {
  leave(ws);
  Object.assign(ws, { pid: nextPid++, name: cleanName(m.name), c: String(m.c || ''), w: String(m.w || ''),
    want: m.team === 'T' ? 'T' : 'CT', k: 0, d: 0, st: null });
  if (m.mode === 'ffa') {
    let room = [...ffaRooms].find(r => r.players.size < FFA_MAX);
    if (!room) ffaRooms.add(room = { mode: 'ffa', map: m.map | 0, players: new Set() });
    tx(ws, { t: 'joined', pid: ws.pid, map: room.map, goal: FFA_GOAL,
      players: [...room.players].map(p => Object.assign(info(p), p.st, { k: p.k })) });
    others(room, ws, Object.assign({ t: 'pj' }, info(ws)));
    room.players.add(ws); ws.room = room;
  } else if (m.mode === 'team') {
    let room = [...lobbies].find(r => r.players.size < 8);
    if (!room) lobbies.add(room = { mode: 'team', map: m.map | 0, players: new Set(), left: LOBBY_SEC });
    room.players.add(ws); ws.room = room;
    tx(ws, { t: 'joined', pid: ws.pid, lobby: { n: room.players.size, left: room.left } });
    others(room, null, { t: 'lb', n: room.players.size, left: room.left });
  }
}

function startTeam(room) {
  lobbies.delete(room); room.live = true;
  const slots = { CT: 0, T: 0 }, humans = [...room.players];
  for (const p of humans) {
    p.team = slots[p.want] < 4 ? p.want : (p.want === 'CT' ? 'T' : 'CT');
    p.slot = slots[p.team]++;
  }
  const bots = [];
  for (const team of ['CT', 'T']) while (slots[team] < 4)
    bots.push({ i: nextPid++, bot: 1, k: bots.length, team, slot: slots[team]++ });
  room.host = humans[0].pid;
  for (const p of humans) tx(p, { t: 'go', map: room.map, team: p.team, pid: p.pid, slot: p.slot, host: room.host,
    roster: humans.filter(q => q !== p).map(q => Object.assign(info(q), { team: q.team, slot: q.slot })).concat(bots) });
}
setInterval(() => lobbies.forEach(room => {
  room.left--;
  if (room.left <= 0) return startTeam(room);
  others(room, null, { t: 'lb', n: room.players.size, left: room.left });
}), 1000);

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null; room.players.delete(ws);
  if (!room.players.size) { ffaRooms.delete(room); lobbies.delete(room); return; }
  if (room.mode === 'team' && !room.live) return others(room, null, { t: 'lb', n: room.players.size, left: room.left });
  others(room, null, { t: 'pl', i: ws.pid });
  if (room.live && room.host === ws.pid) {
    room.host = [...room.players][0].pid;
    others(room, null, { t: 'host', i: room.host });
  }
}

function onMessage(ws, m) {
  if (m.t === 'ping') return tx(ws, { t: 'pong' });
  if (m.t === 'join') return join(ws, m);
  if (m.t === 'q') return leave(ws);
  const room = ws.room;
  if (!room) return;
  const team = room.mode === 'team', isHost = team && room.host === ws.pid;
  switch (m.t) {
    case 'start':                       // client waited 18 s: begin in 8 s
      if (team && !room.live) room.left = Math.min(room.left, FILL_SEC);
      break;
    case 's':
      ws.st = { x: m.x, z: m.z, r: m.r, a: m.a };
      others(room, ws, Object.assign({}, m, { i: ws.pid }));
      break;
    case 'f': others(room, ws, Object.assign({}, m, { i: ws.pid })); break;
    case 'h': {
      const d = Math.max(1, Math.min(200, +m.d || 1)), f = (isHost && m.f) || ws.pid, target = byPid(room, m.to);
      if (target) tx(target, { t: 'h', f, d });
      else if (team) tx(byPid(room, room.host), { t: 'h', to: m.to, f, d });   // a bot was hit
      break;
    }
    case 'd': {                         // "I died, killed by b"
      ws.d++;
      const k = byPid(room, m.b);
      if (k) k.k++;
      others(room, ws, { t: 'k', k: m.b || 0, v: ws.pid, kc: k ? k.k : 0 });
      if (!team && k && k.k >= FFA_GOAL) {
        others(room, null, { t: 'end', w: k.pid, sc: table(room) });
        ffaRooms.delete(room);
        room.players.forEach(p => { p.room = null; });
      }
      break;
    }
    case 'kb': {                        // host: a bot died
      if (!isHost) break;
      const k = byPid(room, m.k);
      if (k) k.k++;
      others(room, ws, { t: 'k', k: m.k, v: m.v, kc: k ? k.k : 0 });
      break;
    }
    case 'rq': if (team) tx(byPid(room, room.host), Object.assign({}, m, { i: ws.pid })); break;
    case 'bs': case 'bf': case 'rd': case 're': case 'bp': case 'bx': case 'tm': case 'me':
      if (isHost) others(room, ws, m);
      break;
  }
}

const countOnline = () => wss.clients.forEach(c => tx(c, { t: 'online', n: wss.clients.size }));
wss.on('connection', ws => {
  ws.alive = true;
  ws.on('message', raw => {
    ws.alive = true;
    try { onMessage(ws, JSON.parse(raw)); } catch (e) { console.error('msg', e.message); }
  });
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => { leave(ws); countOnline(); });
  countOnline();
});
setInterval(() => wss.clients.forEach(ws => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false; ws.ping();
}), 40000);

server.listen(PORT, () => console.log('CuBiCA server on port ' + PORT));
