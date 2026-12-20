'use strict';
// Simulates real users connecting over WebSockets and checks the matching and privacy rules.
// Run with: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { createApp, tokens, similarTopics, normalize } = require('./server');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-'));
const topicsFile = path.join(tmp, 'topics.json');
const dataDir = path.join(tmp, 'data');
fs.writeFileSync(
  topicsFile,
  JSON.stringify([{ id: 'dr', title: 'Democrats vs Republicans', sides: ['Democrat', 'Republican'] }])
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let port;
let ipCounter = 0;

// everything written under the temp folder, as one string
function allFilesText() {
  let out = '';
  (function walk(dir) {
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (p !== topicsFile) out += '\n' + fs.readFileSync(p, 'utf8');
    }
  })(tmp);
  return out;
}

class Client {
  constructor(name, ip) {
    this.name = name;
    this.ip = ip || '50.0.0.' + ++ipCounter;
    this.inbox = [];
    this.waiters = [];
    this.cid = 'cid-' + name + '-' + Math.random().toString(36).slice(2);
  }
  async open(opts = {}) {
    // Same shape as behind Render's proxy: the real client first, then the proxy's own hop
    this.ws = new WebSocket('ws://localhost:' + port, { headers: { 'x-forwarded-for': this.ip + ', 10.0.0.1' } });
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.inbox.push(m);
      this.waiters = this.waiters.filter((w) => !w(m));
    });
    this.closed = new Promise((r) => this.ws.on('close', r));
    await new Promise((r) => this.ws.on('open', r));
    if (opts.skipHello) return this;
    this.send({ t: 'hello', cid: this.cid, name: this.name, adult: true });
    await this.next('ready');
    return this;
  }
  send(o) {
    this.ws.send(JSON.stringify(o));
  }
  // resolve with the next message of this type (looks at ones already received, too)
  next(type, ms = 1500) {
    const i = this.inbox.findIndex((m) => m.t === type);
    if (i !== -1) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(this.name + ' never got ' + type)), ms);
      this.waiters.push((m) => {
        if (m.t !== type) return false;
        clearTimeout(timer);
        const j = this.inbox.indexOf(m);
        if (j !== -1) this.inbox.splice(j, 1);
        resolve(m);
        return true;
      });
    });
  }
  async notGet(type, ms = 400) {
    await sleep(ms);
    assert.ok(!this.inbox.some((m) => m.t === type), this.name + ' unexpectedly got ' + type);
  }
  close() {
    this.ws.close();
  }
}

let passed = 0;
async function test(label, fn) {
  try {
    await fn();
    passed++;
    console.log('  ok  ' + label);
  } catch (e) {
    console.log('FAIL  ' + label + '\n      ' + e.message);
    process.exitCode = 1;
  }
}

(async () => {
  const app = createApp({ topicsFile, dataDir, adminKey: 'k', trustProxy: true, ipSecret: 'test-secret' });
  await new Promise((r) => app.server.listen(0, r));
  port = app.server.address().port;
  const open = (n, ip) => new Client(n, ip).open();
  const base = () => 'http://localhost:' + port;
  const post = (p, fields) => fetch(base() + p, { method: 'POST', body: new URLSearchParams(fields), redirect: 'manual' });

  // two people in a chat on trending topic "dr"
  async function pair(nameA, nameB, ipA, ipB) {
    const a = await open(nameA, ipA);
    const b = await open(nameB, ipB);
    a.send({ t: 'find', kind: 'side', topicId: 'dr', side: 0 });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'side', topicId: 'dr', side: 1 });
    await a.next('matched');
    await b.next('matched');
    return [a, b];
  }

  console.log('Topic text matching');
  await test('word order, plurals and filler words are ignored', () => {
    const a = { norm: normalize('Pineapple on pizza'), tokens: tokens('Pineapple on pizza') };
    const b = { norm: normalize('pizza pineapples?!'), tokens: tokens('pizza pineapples?!') };
    assert.ok(similarTopics(a, b));
  });
  await test('"X better than Y" matches "Y vs X"', () => {
    const a = { norm: 'a', tokens: tokens('cats better than dogs') };
    const b = { norm: 'b', tokens: tokens('dogs vs cats') };
    assert.ok(similarTopics(a, b));
  });
  await test('unrelated topics do not match', () => {
    const a = { norm: 'a', tokens: tokens('pineapple on pizza') };
    const b = { norm: 'b', tokens: tokens('should zoos exist') };
    assert.ok(!similarTopics(a, b));
  });

  console.log('18+ confirmation');
  await test('joining without confirming 18+ is refused; confirming works', async () => {
    const c = await new Client('Nope').open({ skipHello: true });
    c.send({ t: 'hello', cid: c.cid, name: 'Nope' });
    const e = await c.next('error');
    assert.strictEqual(e.code, 'adult');
    c.send({ t: 'hello', cid: c.cid, name: 'Nope', adult: 'yes' }); // must be exactly true
    assert.strictEqual((await c.next('error')).code, 'adult');
    c.send({ t: 'hello', cid: c.cid, name: 'Nope', adult: true });
    await c.next('ready');
    c.close();
  });

  console.log('Trending topics (pick a side)');
  await test('opposite sides get matched and see the right labels', async () => {
    const a = await open('Ann');
    const b = await open('Ben');
    a.send({ t: 'find', kind: 'side', topicId: 'dr', side: 0 });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'side', topicId: 'dr', side: 1 });
    const ma = await a.next('matched');
    const mb = await b.next('matched');
    assert.strictEqual(ma.yourSide, 'Democrat');
    assert.strictEqual(ma.theirSide, 'Republican');
    assert.strictEqual(mb.yourSide, 'Republican');
    assert.strictEqual(ma.partner, 'Ben');
    assert.strictEqual(mb.partner, 'Ann');
    a.close();
    b.close();
  });
  await test('same side never matches; first opposite arrival gets the oldest waiter', async () => {
    const c = await open('Cy');
    const d = await open('Di');
    const e = await open('Ed');
    c.send({ t: 'find', kind: 'side', topicId: 'dr', side: 0 });
    await c.next('waiting');
    d.send({ t: 'find', kind: 'side', topicId: 'dr', side: 0 });
    await d.next('waiting');
    await c.notGet('matched');
    e.send({ t: 'find', kind: 'side', topicId: 'dr', side: 1 });
    const me = await e.next('matched');
    assert.strictEqual(me.partner, 'Cy');
    await c.next('matched');
    await d.notGet('matched');
    c.close(); d.close(); e.close();
  });
  await test('unknown topic is rejected', async () => {
    const a = await open('Zed');
    a.send({ t: 'find', kind: 'side', topicId: 'nope', side: 0 });
    await a.next('error');
    a.close();
  });

  console.log('Open chat (typed topics)');
  await test('similar typed topics match, unrelated ones do not', async () => {
    const a = await open('Fay');
    const b = await open('Gus');
    const c = await open('Hal');
    a.send({ t: 'find', kind: 'open', topic: 'Pineapple on pizza' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'Should zoos exist?' });
    await b.next('waiting');
    await a.notGet('matched');
    c.send({ t: 'find', kind: 'open', topic: 'pizza pineapple' });
    await c.next('matched');
    const ma = await a.next('matched');
    assert.strictEqual(ma.partner, 'Hal');
    await b.notGet('matched');
    a.close(); b.close(); c.close();
  });
  await test('trending and open chat queues do not mix', async () => {
    const a = await open('Ivy');
    const b = await open('Jon');
    a.send({ t: 'find', kind: 'open', topic: 'Democrats vs Republicans' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'side', topicId: 'dr', side: 1 });
    await b.next('waiting');
    await a.notGet('matched');
    a.close(); b.close();
  });

  console.log('Chatting, ending, skipping');
  await test('messages reach both people, profanity is masked, then End sends partner back', async () => {
    const [a, b] = await pair('Kim', 'Lee');
    a.send({ t: 'msg', text: 'this is bullshit' });
    const ea = await a.next('msg');
    const eb = await b.next('msg');
    assert.ok(ea.mine && !eb.mine);
    assert.strictEqual(eb.text, 'this is b*******');
    a.send({ t: 'typing' });
    await b.next('typing');
    a.send({ t: 'end' });
    assert.strictEqual((await a.next('ended')).by, 'you');
    assert.strictEqual((await b.next('ended')).by, 'partner');
    b.send({ t: 'msg', text: 'hello?' }); // after the chat ended this goes nowhere
    await a.notGet('msg');
    a.close(); b.close();
  });
  await test('closing the tab ends the chat for the other person', async () => {
    const a = await open('Max');
    const b = await open('Nia');
    a.send({ t: 'find', kind: 'open', topic: 'free will' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'free will' });
    await a.next('matched'); await b.next('matched');
    a.close();
    assert.strictEqual((await b.next('ended')).by, 'partner');
    b.close();
  });
  await test('skip puts you back in the queue and avoids the person you just left', async () => {
    const a = await open('Oli');
    const b = await open('Pat');
    a.send({ t: 'find', kind: 'open', topic: 'free will' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'free will' });
    await a.next('matched'); await b.next('matched');
    a.send({ t: 'skip' });
    assert.ok((await a.next('ended')).requeue);
    await a.next('waiting');
    await b.next('ended');
    b.send({ t: 'find', kind: 'open', topic: 'free will' });
    await b.next('waiting');
    await sleep(300);
    assert.ok(!a.inbox.some((m) => m.t === 'matched'));
    const c = await open('Quin');
    c.send({ t: 'find', kind: 'open', topic: 'free will' });
    assert.strictEqual((await c.next('matched')).partner, 'Oli');
    a.close(); b.close(); c.close();
  });
  await test('cancel removes you from the queue', async () => {
    const a = await open('Rae');
    a.send({ t: 'find', kind: 'open', topic: 'moon landing' });
    await a.next('waiting');
    a.send({ t: 'cancel' });
    await sleep(100);
    const b = await open('Sol');
    b.send({ t: 'find', kind: 'open', topic: 'moon landing' });
    await b.next('waiting');
    await a.notGet('matched');
    a.close(); b.close();
  });

  console.log('Nothing is stored');
  await test('chat text, typed topics and IPs never reach the disk without a report', async () => {
    const [a, b] = await pair('Una', 'Vic', '203.0.113.77', '198.51.100.88');
    a.send({ t: 'msg', text: 'zebra-marker-hello-12345' });
    await b.next('msg');
    b.send({ t: 'msg', text: 'quokka-marker-reply-67890' });
    await a.next('msg');
    a.send({ t: 'end' });
    await a.next('ended'); await b.next('ended');
    const c = await open('Wil');
    c.send({ t: 'find', kind: 'open', topic: 'secret-topic-xylophone' });
    await c.next('waiting');
    await sleep(200);
    const disk = allFilesText();
    for (const needle of ['zebra-marker', 'quokka-marker', 'xylophone', '203.0.113.77', '198.51.100.88', 'Una', 'Vic']) {
      assert.ok(!disk.includes(needle), 'found "' + needle + '" on disk');
    }
    assert.strictEqual(app._state.rooms.size, 0, 'room (and its message log) should be gone');
    a.close(); b.close(); c.close();
  });

  console.log('Admin page (counts only)');
  await test('shows counts and topic totals, and requires the key', async () => {
    assert.strictEqual((await fetch(base() + '/admin')).status, 403);
    assert.strictEqual((await fetch(base() + '/admin?key=wrong')).status, 403);
    const res = await fetch(base() + '/admin?key=k');
    assert.strictEqual(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('Chats started'));
    assert.ok(html.includes('Democrats vs Republicans'));
    assert.ok(html.includes('secret-topic-xylophone')); // grouped typed topics are shown, without any person
    assert.ok(app._state.stats.started >= 5 && app._state.stats.ended >= 5);
    assert.ok(!html.includes('Una') && !html.includes('zebra-marker'), 'no names or chat text for unreported chats');
  });

  console.log('Reports and bans');
  let reportedIp = '192.0.2.55';
  await test('report ends the chat, saves last messages + scrambled IP, blocks a rematch', async () => {
    const [a, b] = await pair('Tom', 'Uma', '192.0.2.10', reportedIp);
    b.send({ t: 'msg', text: 'you are all wrong' });
    await a.next('msg');
    a.send({ t: 'report' });
    assert.ok((await a.next('ended')).notice);
    await b.next('ended');
    const list = app._state.reports();
    const rec = list[list.length - 1];
    assert.strictEqual(rec.reported, 'Uma');
    assert.strictEqual(rec.transcript[0].text, 'you are all wrong');
    assert.ok(/^[0-9a-f]{32}$/.test(rec.ipHash), 'IP is stored as a scrambled code');
    assert.ok(!JSON.stringify(rec).includes(reportedIp), 'raw IP must not be in the record');
    assert.ok(!allFilesText().includes(reportedIp), 'raw IP must not be on disk');
    assert.ok(rec.expires - rec.ts === 7 * 24 * 3600 * 1000);
    // permanently blocked from each other (beyond the 5 minute cooldown)
    a.send({ t: 'find', kind: 'open', topic: 'taxes' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'taxes' });
    await b.next('waiting');
    await a.notGet('matched');
    a.close(); b.close();
  });
  await test('admin page lists the report with its messages; wrong key cannot act on it', async () => {
    const html = await (await fetch(base() + '/admin?key=k')).text();
    assert.ok(html.includes('you are all wrong') && html.includes('Uma'));
    const id = app._state.reports().slice(-1)[0].id;
    assert.strictEqual((await post('/admin/action', { key: 'nope', id, do: 'dismiss' })).status, 403);
    assert.ok(app._state.reports().some((r) => r.id === id));
  });
  await test('Dismiss deletes the report and the saved chat immediately', async () => {
    const id = app._state.reports().slice(-1)[0].id;
    assert.strictEqual((await post('/admin/action', { key: 'k', id, do: 'dismiss' })).status, 303);
    assert.ok(!app._state.reports().some((r) => r.id === id));
    assert.ok(!allFilesText().includes('you are all wrong'), 'saved chat must be gone from disk');
    assert.strictEqual(app._state.bans().length, 0);
  });
  await test('Ban keeps only the scrambled IP, deletes the chat, and turns that visitor away', async () => {
    const [a, b] = await pair('Xan', 'Yui', '192.0.2.11', reportedIp);
    b.send({ t: 'msg', text: 'banworthy-text-777' });
    await a.next('msg');
    a.send({ t: 'report' });
    await a.next('ended'); await b.next('ended');
    const id = app._state.reports().slice(-1)[0].id;
    assert.strictEqual((await post('/admin/action', { key: 'k', id, do: 'ban' })).status, 303);
    await b.closed; // the banned person's open connection is dropped
    assert.strictEqual(app._state.bans().length, 1);
    assert.deepStrictEqual(Object.keys(app._state.bans()[0]).sort(), ['h', 'ts']);
    assert.strictEqual(app._state.reports().length, 0);
    const disk = allFilesText();
    assert.ok(!disk.includes('banworthy-text-777') && !disk.includes(reportedIp) && !disk.includes('Yui'));
    // coming back from the same IP is refused...
    const again = await new Client('Yui2', reportedIp).open({ skipHello: true });
    assert.strictEqual((await again.next('error')).code, 'banned');
    await again.closed;
    // ...while a different IP is fine
    const other = await open('Zoe', '192.0.2.99');
    other.close(); a.close();
  });
  await test('removing a ban lets that visitor back in', async () => {
    const html = await (await fetch(base() + '/admin?key=k')).text();
    const bid = app._state.bans()[0].h.slice(0, 8);
    assert.ok(html.includes(bid));
    await post('/admin/action', { key: 'k', id: bid, do: 'unban' });
    assert.strictEqual(app._state.bans().length, 0);
    const back = await open('Yui3', reportedIp);
    back.close();
  });
  await test('reports that are not reviewed delete themselves after 7 days', async () => {
    const [a, b] = await pair('Ava', 'Bo', '192.0.2.21', '192.0.2.22');
    b.send({ t: 'msg', text: 'old-report-text-555' });
    await a.next('msg');
    a.send({ t: 'report' });
    await a.next('ended'); await b.next('ended');
    assert.ok(app._state.reports().some((r) => r.topic));
    app._state.reports().forEach((r) => (r.expires = Date.now() - 1)); // pretend a week passed
    const html = await (await fetch(base() + '/admin?key=k')).text(); // viewing the page clears expired ones
    assert.ok(!html.includes('old-report-text-555'));
    assert.strictEqual(app._state.reports().length, 0);
    assert.ok(!allFilesText().includes('old-report-text-555'));
    a.close(); b.close();
  });

  console.log('Other safeguards');
  await test('bad names and bad topics are refused; HTML characters are stripped from names', async () => {
    const ws = await new Client('x').open({ skipHello: true });
    ws.send({ t: 'hello', cid: 'abcdefgh1234', name: '<<>>', adult: true });
    await sleep(150);
    assert.ok(ws.inbox.some((m) => m.t === 'error' && m.code === 'name'));
    ws.send({ t: 'hello', cid: 'abcdefgh1234', name: 'fuck', adult: true });
    await sleep(150);
    assert.strictEqual(ws.inbox.filter((m) => m.t === 'error' && m.code === 'name').length, 2);
    ws.send({ t: 'hello', cid: 'abcdefgh1234', name: '<b>Bob</b>', adult: true });
    await sleep(150);
    assert.strictEqual(ws.inbox.find((m) => m.t === 'ready').name, 'bBobb');
    ws.close();
    const a = await open('Vic2');
    a.send({ t: 'find', kind: 'open', topic: 'fuck this' });
    await a.next('error');
    a.close();
  });
  await test('too many messages too fast get throttled', async () => {
    const [a, b] = await pair('Wes', 'Xia');
    for (let i = 0; i < 30; i++) a.send({ t: 'msg', text: 'm' + i });
    await sleep(500);
    assert.strictEqual(b.inbox.filter((m) => m.t === 'msg').length, 20);
    a.close(); b.close();
  });

  console.log('Pages');
  await test('home, legal pages and config are served; other files are not', async () => {
    const get = (p) => fetch(base() + p);
    for (const p of ['/', '/app.js', '/rules.html', '/terms.html', '/privacy.html', '/config.js', '/style.css']) {
      assert.strictEqual((await get(p)).status, 200, p);
    }
    assert.strictEqual((await get('/../server.js')).status, 404);
    assert.strictEqual((await get('/data/reports.json')).status, 404);
    assert.strictEqual((await get('/healthz')).status, 200);
    const home = await (await get('/')).text();
    assert.ok(home.includes('CounterYourPoint') && home.includes('adult-input'));
    assert.ok(!home.includes('>Counterpoint<'));
    const cfg = await (await get('/config.js')).text();
    assert.ok(/@/.test(cfg) && !cfg.includes('REPLACE_ME'), 'contact email must be filled in');
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ', all good'}`);
  app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})();
