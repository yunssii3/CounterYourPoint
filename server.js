'use strict';
/*
 * Counterpoint server
 * - Serves the web page from /public
 * - Runs the live chat over WebSockets (queueing, matching, relaying messages)
 * - Has a small admin page at /admin?key=YOUR_KEY
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

// Words ignored when comparing typed topics ("is X better than Y" ~ "Y vs X")
const STOPWORDS = new Set(
  ('a an the is are was were be been am of to and or vs versus v should would could do does did ' +
    'about in on for it its this that with at as by from not no yes better best than').split(' ')
);

const AVOID_MS = 5 * 60 * 1000; // don't re-match people who just ended a chat with each other
const MAX_MSG_LEN = 500;

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- topic text matching -------------------------------------------------
function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function tokens(text) {
  const out = new Set();
  for (let w of normalize(text).split(' ')) {
    if (!w || STOPWORDS.has(w)) continue;
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}
function similarTopics(a, b) {
  // a, b: { norm, tokens }
  if (a.norm && a.norm === b.norm) return true;
  if (!a.tokens.size || !b.tokens.size) return false;
  let shared = 0;
  for (const t of a.tokens) if (b.tokens.has(t)) shared++;
  if (!shared) return false;
  return shared / Math.min(a.tokens.size, b.tokens.size) >= 0.75;
}

function createApp(opts = {}) {
  const topicsFile = opts.topicsFile || path.join(__dirname, 'topics.json');
  const dataDir = opts.dataDir || path.join(__dirname, 'data');
  const adminKey = opts.adminKey || process.env.ADMIN_KEY || crypto.randomBytes(6).toString('hex');
  const reportsFile = path.join(dataDir, 'reports.jsonl');
  const typedFile = path.join(dataDir, 'typed-topics.jsonl');
  fs.mkdirSync(dataDir, { recursive: true });

  // ---- profanity filter ----
  let badRe = null;
  let badReTest = null;
  try {
    const words = fs
      .readFileSync(opts.badwordsFile || path.join(__dirname, 'badwords.txt'), 'utf8')
      .split(/\r?\n/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => s && !s.startsWith('#'));
    if (words.length) {
      const src = '\\b(' + words.map(escapeRe).join('|') + ')\\b';
      badRe = new RegExp(src, 'gi');
      badReTest = new RegExp(src, 'i');
    }
  } catch (e) {
    console.warn('No badwords.txt found, profanity filter is off.');
  }
  const mask = (text) => (badRe ? text.replace(badRe, (m) => m[0] + '*'.repeat(m.length - 1)) : text);
  const hasBad = (text) => (badReTest ? badReTest.test(text) : false);

  // ---- topics (edit topics.json any time; changes are picked up automatically) ----
  let topicsCache = { mtime: -1, list: [] };
  function getTopics() {
    try {
      const st = fs.statSync(topicsFile);
      if (st.mtimeMs !== topicsCache.mtime) {
        const raw = JSON.parse(fs.readFileSync(topicsFile, 'utf8'));
        const list = raw
          .filter((t) => t && t.id && t.title && Array.isArray(t.sides) && t.sides.length === 2)
          .map((t) => ({ id: String(t.id), title: String(t.title), sides: [String(t.sides[0]), String(t.sides[1])] }));
        topicsCache = { mtime: st.mtimeMs, list };
      }
    } catch (e) {
      console.error('Problem reading topics.json:', e.message);
    }
    return topicsCache.list;
  }

  // ---- state ----
  const users = new Set(); // everyone connected
  const queue = []; // waiting entries, oldest first
  const rooms = new Map();
  const blocks = new Map(); // cid -> Set of cids that must never be matched together
  let nextRoomId = 1;
  let nextUserId = 1;

  const send = (u, obj) => {
    if (u.ws.readyState === 1) u.ws.send(JSON.stringify(obj));
  };

  function cleanName(s) {
    const n = String(s || '')
      .replace(/[^\p{L}\p{N} _-]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 20);
    if (n.length < 2 || hasBad(n)) return null;
    return n;
  }

  function isBlocked(a, b) {
    return (blocks.get(a.cid) && blocks.get(a.cid).has(b.cid)) || (blocks.get(b.cid) && blocks.get(b.cid).has(a.cid));
  }
  function addBlock(a, b) {
    if (!blocks.has(a.cid)) blocks.set(a.cid, new Set());
    if (!blocks.has(b.cid)) blocks.set(b.cid, new Set());
    blocks.get(a.cid).add(b.cid);
    blocks.get(b.cid).add(a.cid);
  }
  function recentlyMet(a, b) {
    const t = a.avoid.get(b.cid);
    return t && Date.now() - t < AVOID_MS;
  }

  // ---- topic snapshot for the topic page ----
  function topicsSnapshot() {
    const list = getTopics().map((t) => {
      const waiting = [0, 0];
      for (const e of queue) if (e.kind === 'side' && e.topicId === t.id) waiting[e.side]++;
      let chatting = 0;
      for (const r of rooms.values()) if (r.topicId === t.id) chatting++;
      return { id: t.id, title: t.title, sides: t.sides, waiting, chatting, activity: waiting[0] + waiting[1] + chatting * 2 };
    });
    // Most plugged-in first; ties keep the order in topics.json (sort is stable)
    list.sort((a, b) => b.activity - a.activity);
    return list.map(({ activity, ...rest }) => rest);
  }
  let lastSnapshotStr = '';
  function currentTopicsMessage() {
    return { t: 'topics', topics: topicsSnapshot(), online: onlineCount() };
  }
  function onlineCount() {
    let n = 0;
    for (const u of users) if (u.state !== 'new') n++;
    return n;
  }
  let closed = false;
  function broadcastTopics(force) {
    if (closed) return;
    const msg = currentTopicsMessage();
    const str = JSON.stringify(msg);
    if (!force && str === lastSnapshotStr) return;
    lastSnapshotStr = str;
    for (const u of users) if (u.state === 'idle' || u.state === 'waiting') send(u, msg);
  }

  // ---- matching ----
  function compatible(a, b) {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'side') return a.topicId === b.topicId && a.side !== b.side;
    return similarTopics(a, b);
  }

  function removeFromQueue(u) {
    const i = queue.findIndex((e) => e.user === u);
    if (i !== -1) queue.splice(i, 1);
  }

  function enqueue(u, search) {
    removeFromQueue(u);
    let entry;
    if (search && search.kind === 'side') {
      const topic = getTopics().find((t) => t.id === search.topicId);
      const side = search.side === 0 || search.side === 1 ? search.side : null;
      if (!topic || side === null) return send(u, { t: 'error', message: 'That topic is not available right now.' });
      entry = { user: u, kind: 'side', topicId: topic.id, side, title: topic.title, sides: topic.sides };
    } else if (search && search.kind === 'open') {
      const text = String(search.topic || '').replace(/\s+/g, ' ').trim();
      if (text.length < 2 || text.length > 80) return send(u, { t: 'error', message: 'Topic should be 2 to 80 characters.' });
      if (hasBad(text)) return send(u, { t: 'error', message: 'Please keep the topic clean.' });
      entry = { user: u, kind: 'open', topic: text, norm: normalize(text), tokens: tokens(text) };
      try {
        fs.appendFileSync(typedFile, JSON.stringify({ ts: Date.now(), topic: text, norm: entry.norm, tokens: [...entry.tokens].sort() }) + '\n');
      } catch (e) {}
    } else {
      return send(u, { t: 'error', message: 'Bad search.' });
    }
    entry.since = Date.now();
    u.lastSearch = search.kind === 'side' ? { kind: 'side', topicId: entry.topicId, side: entry.side } : { kind: 'open', topic: entry.topic };

    for (let i = 0; i < queue.length; i++) {
      const other = queue[i];
      if (other.user === u) continue;
      if (!compatible(entry, other)) continue;
      if (isBlocked(u, other.user) || recentlyMet(u, other.user)) continue;
      queue.splice(i, 1);
      startRoom(other, entry);
      broadcastTopics();
      return;
    }

    u.state = 'waiting';
    queue.push(entry);
    send(u, {
      t: 'waiting',
      text:
        entry.kind === 'side'
          ? `Looking for someone arguing "${entry.sides[1 - entry.side]}"…`
          : `Looking for someone to debate "${entry.topic}"…`,
    });
    broadcastTopics();
  }

  function startRoom(older, newer) {
    const a = older.user;
    const b = newer.user;
    const room = {
      id: nextRoomId++,
      users: [a, b],
      kind: older.kind,
      topicId: older.kind === 'side' ? older.topicId : null,
      title: older.kind === 'side' ? older.title : older.topic,
      log: [],
    };
    rooms.set(room.id, room);
    for (const [me, entry, other] of [[a, older, b], [b, newer, a]]) {
      me.room = room;
      me.state = 'chatting';
      const payload = { t: 'matched', kind: room.kind, topic: room.title, partner: other.name };
      if (room.kind === 'side') {
        payload.yourSide = entry.sides[entry.side];
        payload.theirSide = entry.sides[1 - entry.side];
        payload.yourSideIdx = entry.side;
      }
      send(me, payload);
    }
  }

  function endChat(u, why, notice) {
    const room = u.room;
    if (!room) return;
    const other = room.users.find((x) => x !== u);
    rooms.delete(room.id);
    for (const x of room.users) {
      x.room = null;
      x.state = 'idle';
    }
    if (other) {
      const now = Date.now();
      u.avoid.set(other.cid, now);
      other.avoid.set(u.cid, now);
    }
    if (why !== 'disconnect') send(u, { t: 'ended', by: 'you', requeue: why === 'skip', notice: notice || null });
    if (other) send(other, { t: 'ended', by: 'partner', partner: u.name });
    broadcastTopics();
  }

  // ---- incoming messages ----
  function handle(u, m) {
    if (!m || typeof m.t !== 'string') return;

    if (m.t === 'hello') {
      if (u.state === 'waiting' || u.state === 'chatting') return;
      const name = cleanName(m.name);
      const cid = typeof m.cid === 'string' && m.cid.length >= 8 && m.cid.length <= 64 ? m.cid : null;
      if (!name || !cid) return send(u, { t: 'error', code: 'name', message: 'Pick a screen name, 2 to 20 letters or numbers (no bad words).' });
      u.name = name;
      u.cid = cid;
      u.state = 'idle';
      send(u, { ...currentTopicsMessage(), t: 'ready', name });
      broadcastTopics(true);
      return;
    }
    if (u.state === 'new') return;

    switch (m.t) {
      case 'find':
        if (u.state !== 'idle') return;
        enqueue(u, m);
        break;
      case 'cancel':
        if (u.state === 'waiting') {
          removeFromQueue(u);
          u.state = 'idle';
          broadcastTopics();
        }
        break;
      case 'msg': {
        if (u.state !== 'chatting') return;
        const text = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_MSG_LEN);
        if (!text) return;
        const now = Date.now();
        u.msgTimes = u.msgTimes.filter((t) => now - t < 10000);
        if (u.msgTimes.length >= 20) return send(u, { t: 'error', message: 'Slow down a little.' });
        u.msgTimes.push(now);
        const other = u.room.users.find((x) => x !== u);
        const clean = mask(text);
        u.room.log.push({ from: u.name, text: clean, ts: now });
        if (u.room.log.length > 40) u.room.log.shift();
        send(u, { t: 'msg', mine: true, text: clean, ts: now });
        send(other, { t: 'msg', mine: false, text: clean, ts: now });
        break;
      }
      case 'typing':
        if (u.state === 'chatting') send(u.room.users.find((x) => x !== u), { t: 'typing' });
        break;
      case 'end':
        endChat(u, 'end');
        break;
      case 'skip': {
        const search = u.lastSearch;
        endChat(u, 'skip');
        if (search) enqueue(u, search);
        break;
      }
      case 'report': {
        if (u.state !== 'chatting') return;
        const room = u.room;
        const other = room.users.find((x) => x !== u);
        const record = {
          ts: Date.now(),
          reporter: u.name,
          reported: other.name,
          reportedCid: other.cid,
          topic: room.title,
          transcript: room.log.slice(-30),
        };
        try {
          fs.appendFileSync(reportsFile, JSON.stringify(record) + '\n');
        } catch (e) {}
        addBlock(u, other);
        endChat(u, 'report', "Reported. You won't be matched with that person again.");
        break;
      }
    }
  }

  // ---- http (static files + admin) ----
  function adminPage() {
    const typed = [];
    try {
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      const groups = new Map();
      for (const line of fs.readFileSync(typedFile, 'utf8').split('\n')) {
        if (!line) continue;
        const r = JSON.parse(line);
        if (r.ts < cutoff) continue;
        const key = (r.tokens || []).join(' ') || r.norm;
        const g = groups.get(key) || { count: 0, example: r.topic };
        g.count++;
        groups.set(key, g);
      }
      typed.push(...[...groups.values()].sort((a, b) => b.count - a.count).slice(0, 25));
    } catch (e) {}
    const reports = [];
    try {
      const lines = fs.readFileSync(reportsFile, 'utf8').split('\n').filter(Boolean);
      for (const l of lines.slice(-30).reverse()) reports.push(JSON.parse(l));
    } catch (e) {}
    const snap = topicsSnapshot();
    const row = (cells) => '<tr>' + cells.map((c) => '<td>' + c + '</td>').join('') + '</tr>';
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin</title>
<style>body{font:15px system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#222}
h2{margin-top:32px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}
.t{white-space:pre-wrap;font-size:13px;color:#444}</style>
<h1>Counterpoint admin</h1>
<p>Online: <b>${onlineCount()}</b> · Waiting: <b>${queue.length}</b> · Active chats: <b>${rooms.size}</b></p>
<p>To change the trending topics, edit <code>topics.json</code>. Changes show up automatically, no restart needed.</p>
<h2>Most typed topics (last 7 days)</h2>
<table><tr><th>Times typed</th><th>Example</th></tr>${typed.map((g) => row([g.count, escapeHtml(g.example)])).join('') || row(['', 'Nothing yet'])}</table>
<h2>Trending right now</h2>
<table><tr><th>Topic</th><th>Waiting (side 1 / side 2)</th><th>Chats</th></tr>${snap
      .map((t) => row([escapeHtml(t.title), `${t.waiting[0]} (${escapeHtml(t.sides[0])}) / ${t.waiting[1]} (${escapeHtml(t.sides[1])})`, t.chatting]))
      .join('')}</table>
<h2>Reports (latest 30)</h2>
<table><tr><th>When</th><th>Reported</th><th>By</th><th>Topic</th><th>Last messages</th></tr>${
      reports
        .map((r) =>
          row([
            escapeHtml(new Date(r.ts).toLocaleString()),
            escapeHtml(r.reported),
            escapeHtml(r.reporter),
            escapeHtml(r.topic),
            '<div class="t">' + escapeHtml(r.transcript.map((x) => x.from + ': ' + x.text).join('\n')) + '</div>',
          ])
        )
        .join('') || row(['', '', '', '', 'No reports'])
    }</table>`;
  }

  const server = http.createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (e) {
      res.writeHead(400);
      return res.end();
    }
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }
    if (url.pathname === '/admin') {
      const given = Buffer.from(url.searchParams.get('key') || '');
      const real = Buffer.from(adminKey);
      if (given.length !== real.length || !crypto.timingSafeEqual(given, real)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(adminPage());
    }
    let p;
    try {
      p = decodeURIComponent(url.pathname);
    } catch (e) {
      res.writeHead(400);
      return res.end();
    }
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(PUBLIC_DIR, p));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) {
      res.writeHead(403);
      return res.end();
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  });

  // ---- websockets ----
  const wss = new WebSocketServer({ server, maxPayload: 4096 });
  wss.on('connection', (ws) => {
    const u = {
      id: nextUserId++,
      ws,
      cid: null,
      name: null,
      state: 'new', // new -> idle -> waiting -> chatting
      room: null,
      avoid: new Map(),
      msgTimes: [],
      lastSearch: null,
      alive: true,
    };
    users.add(u);
    ws.on('pong', () => (u.alive = true));
    ws.on('message', (data) => {
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch (e) {
        return;
      }
      try {
        handle(u, m);
      } catch (e) {
        console.error('handler error:', e);
      }
    });
    ws.on('close', () => {
      removeFromQueue(u);
      endChat(u, 'disconnect');
      users.delete(u);
      broadcastTopics(true);
    });
    ws.on('error', () => {});
  });

  const timers = [
    setInterval(() => broadcastTopics(), 3000),
    setInterval(() => {
      for (const u of users) {
        if (!u.alive) {
          u.ws.terminate();
          continue;
        }
        u.alive = false;
        try {
          u.ws.ping();
        } catch (e) {}
      }
      const cutoff = Date.now() - AVOID_MS;
      for (const u of users) for (const [k, t] of u.avoid) if (t < cutoff) u.avoid.delete(k);
    }, 30000),
  ];

  function close() {
    closed = true;
    timers.forEach(clearInterval);
    for (const u of users) u.ws.terminate();
    wss.close();
    server.close();
  }

  return { server, wss, adminKey, close, _state: { queue, rooms, users } };
}

module.exports = { createApp, normalize, tokens, similarTopics };

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp();
  app.server.listen(port, () => {
    console.log('');
    console.log('  Counterpoint is running.');
    console.log(`  App:    http://localhost:${port}`);
    console.log(`  Admin:  http://localhost:${port}/admin?key=${app.adminKey}`);
    console.log('');
    if (!process.env.ADMIN_KEY) console.log('  (The admin key changes every restart. Set ADMIN_KEY to keep it fixed.)\n');
  });
}
