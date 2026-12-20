(() => {
  const $ = (s) => document.querySelector(s);
  const views = { name: $('#view-name'), topics: $('#view-topics'), wait: $('#view-wait'), chat: $('#view-chat') };

  // Per-tab anonymous id (used by the server for "don't match me with this person again")
  let cid = sessionStorage.getItem('cp_cid');
  if (!cid) {
    cid = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()).replace(/-/g, '');
    sessionStorage.setItem('cp_cid', cid);
  }

  let ws = null;
  let name = '';
  let adult = false; // set when the person ticks the 18+ box; only kept in memory
  let current = 'name';
  let topics = [];
  let lastSearch = null;
  let retry = 0;
  let wantConnected = false;
  let reconnectTimer = null;
  let typingTimer = null;
  let lastTypingSent = 0;
  let partnerName = '';
  let chatOpen = false; // true while a chat is live (input enabled)
  let wipeToken = 0; // lets a pending "wipe" be cancelled if a new chat starts

  function show(v) {
    current = v;
    for (const k in views) views[k].hidden = k !== v;
    $('#top-right').hidden = v === 'name';
    $('#foot').hidden = v === 'chat';
    if (v === 'chat') setTimeout(() => $('#chat-input').focus(), 0);
  }

  function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), 3500);
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  // ---------- connection ----------
  function connect() {
    wantConnected = true;
    clearTimeout(reconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}`);
    const mine = ws;
    ws.onopen = () => {
      $('#banner').hidden = true;
      retry = 0;
      send({ t: 'hello', cid, name, adult });
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch (_) { return; }
      handle(m);
    };
    ws.onclose = () => {
      if (mine !== ws) return;
      if (!wantConnected) return;
      $('#banner').hidden = false;
      reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** retry++, 8000));
    };
  }

  // ---------- incoming ----------
  function handle(m) {
    switch (m.t) {
      case 'ready': {
        const wasLive = current === 'chat' || current === 'wait';
        name = m.name;
        topics = m.topics;
        setOnline(m.online);
        if (current === 'name' || wasLive) {
          if (wasLive) {
            wipeChat();
            toast('Connection dropped, so your chat ended.');
          }
          show('topics');
        }
        renderTrending();
        break;
      }
      case 'topics':
        topics = m.topics;
        setOnline(m.online);
        if (current === 'topics') renderTrending();
        break;
      case 'waiting':
        $('#wait-text').textContent = m.text;
        show('wait');
        break;
      case 'matched':
        startChatUI(m);
        break;
      case 'msg':
        addMsg(m.text, m.mine ? 'mine' : 'theirs');
        if (!m.mine) hideTyping();
        break;
      case 'typing':
        showTyping();
        break;
      case 'ended':
        onEnded(m);
        break;
      case 'error':
        if (m.code === 'name' || m.code === 'adult' || m.code === 'banned') {
          wantConnected = false;
          if (ws) ws.close();
          wipeChat();
          $('#banner').hidden = true;
          $('#name-err').textContent = m.message;
          show('name');
        } else {
          toast(m.message);
          if (current === 'wait') show('topics');
        }
        break;
    }
  }

  function setOnline(n) {
    $('#online').textContent = `${n} online`;
  }

  // ---------- topics ----------
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  let lastTrendingStr = '';
  function renderTrending() {
    const str = JSON.stringify(topics);
    if (str === lastTrendingStr && $('#trending-list').children.length) return;
    lastTrendingStr = str;
    const list = $('#trending-list');
    list.textContent = '';
    if (!topics.length) {
      list.appendChild(el('p', 'hint', 'No trending topics yet. Try the Open chat tab.'));
      return;
    }
    for (const t of topics) {
      const card = el('div', 'card');
      card.appendChild(el('h3', null, t.title));
      const waiting = t.waiting[0] + t.waiting[1];
      card.appendChild(
        el('div', 'live', waiting || t.chatting ? `${t.chatting} debating · ${waiting} waiting` : 'Nobody here yet. Be the first.')
      );
      const row = el('div', 'sides');
      t.sides.forEach((label, i) => {
        const b = el('button', 'side side' + i);
        b.appendChild(el('span', 'small', "I'm arguing"));
        b.appendChild(el('span', 'lbl', label));
        const n = t.waiting[1 - i];
        b.appendChild(el('span', 'cnt', n ? `${n} waiting for you` : ''));
        b.addEventListener('click', () => startSearch({ kind: 'side', topicId: t.id, side: i }));
        row.appendChild(b);
      });
      card.appendChild(row);
      list.appendChild(card);
    }
  }

  function startSearch(search) {
    lastSearch = search;
    send({ t: 'find', ...search });
  }

  document.querySelectorAll('.tab').forEach((b) =>
    b.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
      $('#tab-trending').hidden = b.dataset.tab !== 'trending';
      $('#tab-open').hidden = b.dataset.tab !== 'open';
      if (b.dataset.tab === 'open') $('#open-input').focus();
    })
  );

  $('#open-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const topic = $('#open-input').value.trim();
    if (topic.length < 2) return;
    startSearch({ kind: 'open', topic });
  });

  $('#btn-cancel').addEventListener('click', () => {
    send({ t: 'cancel' });
    show('topics');
    renderTrending();
  });

  // ---------- name ----------
  const saved = localStorage.getItem('cp_name');
  if (saved) $('#name-input').value = saved;
  $('#name-input').focus();

  $('#name-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#name-input').value.trim();
    if (v.length < 2) {
      $('#name-err').textContent = 'Name needs at least 2 characters.';
      return;
    }
    if (!$('#adult-input').checked) {
      $('#name-err').textContent = 'Please confirm that you are 18 or older.';
      return;
    }
    $('#name-err').textContent = '';
    name = v;
    adult = true;
    localStorage.setItem('cp_name', v);
    if (ws && ws.readyState === 1) send({ t: 'hello', cid, name, adult });
    else connect();
  });

  $('#btn-rename').addEventListener('click', () => {
    if (current === 'topics') {
      $('#name-input').value = name;
      $('#adult-input').checked = false;
      show('name');
      $('#name-input').focus();
    }
  });

  // ---------- chat ----------
  function addMsg(text, who) {
    const box = $('#messages');
    box.appendChild(el('div', 'msg ' + who, text));
    box.scrollTop = box.scrollHeight;
  }
  function addSys(text) {
    const box = $('#messages');
    box.appendChild(el('div', 'sys', text));
    box.scrollTop = box.scrollHeight;
  }
  function showTyping() {
    const t = $('#typing');
    t.textContent = `${partnerName} is typing…`;
    t.hidden = false;
    clearTimeout(typingTimer);
    typingTimer = setTimeout(hideTyping, 3000);
  }
  function hideTyping() {
    clearTimeout(typingTimer);
    $('#typing').hidden = true;
  }

  // Remove every message from the page, right now.
  function wipeChat() {
    wipeToken++;
    const box = $('#messages');
    box.textContent = '';
    box.classList.remove('blurred');
    $('#chat-input').value = '';
    hideTyping();
  }

  function startChatUI(m) {
    wipeChat();
    partnerName = m.partner;
    chatOpen = true;
    $('#chat-title').textContent = m.topic;
    const meta = $('#chat-meta');
    meta.textContent = '';
    if (m.kind === 'side') {
      const you = el('span');
      you.appendChild(el('span', 'dot side' + m.yourSideIdx));
      you.appendChild(document.createTextNode(`You: ${m.yourSide}`));
      const them = el('span');
      them.appendChild(el('span', 'dot side' + (1 - m.yourSideIdx)));
      them.appendChild(document.createTextNode(`${m.partner}: ${m.theirSide}`));
      meta.appendChild(you);
      meta.appendChild(them);
    } else {
      meta.textContent = `Chatting with ${m.partner}`;
    }
    addSys(
      m.kind === 'side'
        ? `You're matched with ${m.partner}. You argue "${m.yourSide}", they argue "${m.theirSide}". Be sharp, be fair.`
        : `You're matched with ${m.partner}. Say hello and pick a side.`
    );
    $('#chat-form').hidden = false;
    $('#ended-bar').hidden = true;
    $('#btn-skip').hidden = false;
    $('#btn-end').hidden = false;
    $('#btn-report').hidden = false;
    show('chat');
  }

  function onEnded(m) {
    chatOpen = false;
    hideTyping();
    if (m.by === 'you') {
      // you left: the conversation is cleared from the page immediately
      wipeChat();
      if (m.notice) toast(m.notice);
      if (!m.requeue) {
        show('topics');
        renderTrending();
      }
      // if requeue, the server follows with 'waiting' or 'matched'
      return;
    }
    // the other person left: blur the chat at once, then clear it a moment later
    const token = ++wipeToken;
    $('#chat-form').hidden = true;
    $('#btn-skip').hidden = true;
    $('#btn-end').hidden = true;
    $('#btn-report').hidden = true;
    $('#messages').classList.add('blurred');
    setTimeout(() => {
      if (token !== wipeToken) return; // a new chat started in the meantime
      wipeChat();
      addSys(`${m.partner || partnerName} ended the chat. The conversation has been deleted.`);
      $('#ended-bar').hidden = false;
      $('#btn-again').hidden = !lastSearch;
    }, 1200);
  }

  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('#chat-input').value.trim();
    if (!text || !chatOpen) return;
    send({ t: 'msg', text });
    $('#chat-input').value = '';
  });
  $('#chat-input').addEventListener('input', () => {
    const now = Date.now();
    if (chatOpen && now - lastTypingSent > 2000) {
      lastTypingSent = now;
      send({ t: 'typing' });
    }
  });
  $('#btn-skip').addEventListener('click', () => send({ t: 'skip' }));
  $('#btn-end').addEventListener('click', () => send({ t: 'end' }));
  $('#btn-report').addEventListener('click', () => {
    if (confirm('Report this person and end the chat? You will not be matched with them again.')) send({ t: 'report' });
  });
  $('#btn-back').addEventListener('click', () => {
    wipeChat();
    show('topics');
    renderTrending();
  });
  $('#btn-again').addEventListener('click', () => {
    if (lastSearch) startSearch(lastSearch);
  });
})();
