'use strict';
// Simulates real users connecting over WebSockets and checks the matching rules.
// Run with: npm test
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { createApp, tokens, similarTopics, normalize } = require('./server');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-'));
const topicsFile = path.join(tmp, 'topics.json');
fs.writeFileSync(
  topicsFile,
  JSON.stringify([{ id: 'dr', title: 'Democrats vs Republicans', sides: ['Democrat', 'Republican'] }])
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let port;

class Client {
  constructor(name) {
    this.name = name;
    this.inbox = [];
    this.waiters = [];
    this.cid = 'cid-' + name + '-' + Math.random().toString(36).slice(2);
  }
  async open() {
    this.ws = new WebSocket('ws://localhost:' + port);
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.inbox.push(m);
      this.waiters = this.waiters.filter((w) => !w(m));
    });
    await new Promise((r) => this.ws.on('open', r));
    this.send({ t: 'hello', cid: this.cid, name: this.name });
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
  const app = createApp({ topicsFile, dataDir: tmp, adminKey: 'k' });
  await new Promise((r) => app.server.listen(0, r));
  port = app.server.address().port;
  const open = (n) => new Client(n).open();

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
    const a = await open('Kim');
    const b = await open('Lee');
    a.send({ t: 'find', kind: 'side', topicId: 'dr', side: 0 });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'side', topicId: 'dr', side: 1 });
    await a.next('matched'); await b.next('matched');
    a.send({ t: 'msg', text: 'this is bullshit' });
    const ea = await a.next('msg');
    const eb = await b.next('msg');
    assert.ok(ea.mine && !eb.mine);
    assert.strictEqual(eb.text, 'this is b*******');
    a.send({ t: 'typing' });
    await b.next('typing');
    a.send({ t: 'end' });
    const endedA = await a.next('ended');
    const endedB = await b.next('ended');
    assert.strictEqual(endedA.by, 'you');
    assert.strictEqual(endedB.by, 'partner');
    // messages after the chat ended go nowhere
    b.send({ t: 'msg', text: 'hello?' });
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
    const e = await b.next('ended');
    assert.strictEqual(e.by, 'partner');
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
    const ended = await a.next('ended');
    assert.ok(ended.requeue);
    await a.next('waiting');
    await b.next('ended');
    // Pat looks again right away: should NOT land back with Oli
    b.send({ t: 'find', kind: 'open', topic: 'free will' });
    await b.next('waiting');
    await sleep(300);
    assert.ok(!a.inbox.some((m) => m.t === 'matched'));
    // a new person gets matched with the oldest waiter (Oli)
    const c = await open('Quin');
    c.send({ t: 'find', kind: 'open', topic: 'free will' });
    const mc = await c.next('matched');
    assert.strictEqual(mc.partner, 'Oli');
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

  console.log('Moderation');
  await test('report ends the chat, logs it with a transcript, and blocks a rematch', async () => {
    const a = await open('Tom');
    const b = await open('Uma');
    a.send({ t: 'find', kind: 'open', topic: 'taxes' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'taxes' });
    await a.next('matched'); await b.next('matched');
    b.send({ t: 'msg', text: 'you are all wrong' });
    await a.next('msg');
    a.send({ t: 'report' });
    const e = await a.next('ended');
    assert.ok(e.notice);
    await b.next('ended');
    const log = fs.readFileSync(path.join(tmp, 'reports.jsonl'), 'utf8').trim().split('\n');
    const rec = JSON.parse(log[log.length - 1]);
    assert.strictEqual(rec.reported, 'Uma');
    assert.strictEqual(rec.transcript[0].text, 'you are all wrong');
    // permanently blocked (not just the 5 minute cooldown): check via admin page too
    a.send({ t: 'find', kind: 'open', topic: 'taxes' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'taxes' });
    await b.next('waiting');
    await a.notGet('matched');
    a.close(); b.close();
  });
  await test('bad names and bad topics are refused', async () => {
    const ws = new Client('x');
    ws.ws = new WebSocket('ws://localhost:' + port);
    ws.ws.on('message', (d) => ws.inbox.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.ws.on('open', r));
    ws.send({ t: 'hello', cid: 'abcdefgh1234', name: '<<>>' });
    await sleep(150);
    assert.ok(ws.inbox.some((m) => m.t === 'error' && m.code === 'name'));
    ws.send({ t: 'hello', cid: 'abcdefgh1234', name: 'fuck' });
    await sleep(150);
    assert.strictEqual(ws.inbox.filter((m) => m.t === 'error' && m.code === 'name').length, 2);
    // HTML characters are stripped from names rather than passed along
    ws.send({ t: 'hello', cid: 'abcdefgh1234', name: '<b>Bob</b>' });
    await sleep(150);
    const ready = ws.inbox.find((m) => m.t === 'ready');
    assert.strictEqual(ready.name, 'bBobb');
    ws.close();
    const a = await open('Vic');
    a.send({ t: 'find', kind: 'open', topic: 'fuck this' });
    await a.next('error');
    a.close();
  });
  await test('too many messages too fast get throttled', async () => {
    const a = await open('Wes');
    const b = await open('Xia');
    a.send({ t: 'find', kind: 'open', topic: 'spam test' });
    await a.next('waiting');
    b.send({ t: 'find', kind: 'open', topic: 'spam test' });
    await a.next('matched'); await b.next('matched');
    for (let i = 0; i < 30; i++) a.send({ t: 'msg', text: 'm' + i });
    await sleep(500);
    const got = b.inbox.filter((m) => m.t === 'msg').length;
    assert.strictEqual(got, 20);
    a.close(); b.close();
  });

  console.log('Pages');
  await test('home page, admin page (with and without key) behave', async () => {
    const get = (p) => fetch('http://localhost:' + port + p);
    assert.strictEqual((await get('/')).status, 200);
    assert.strictEqual((await get('/app.js')).status, 200);
    assert.strictEqual((await get('/../server.js')).status, 404);
    assert.strictEqual((await get('/admin')).status, 403);
    assert.strictEqual((await get('/admin?key=wrong')).status, 403);
    const ok = await get('/admin?key=k');
    assert.strictEqual(ok.status, 200);
    const html = await ok.text();
    assert.ok(html.includes('Most typed topics'));
    assert.ok(html.includes('Uma')); // from the report above
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ', all good'}`);
  app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})();
