/* Minigram frontend — vanilla JS single-page app */
'use strict';

(() => {
  const TOKEN_KEY = 'minigram.token';
  const TYPING_TTL_MS = 4500;
  const GROUP_GAP_MS = 7 * 60 * 1000;

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || null,
    me: null,
    users: new Map(),      // id -> user
    chats: new Map(),      // id -> chat payload
    messages: new Map(),   // chatId -> { list: [], hasMore, loaded }
    typing: new Map(),     // chatId -> Map(userId -> expiry ts)
    activeId: null,
    ws: null,
    wsRetry: 0,
  };

  // ---------- tiny DOM helpers ----------

  const $ = (sel) => document.querySelector(sel);

  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const child of children.flat()) {
      if (child == null) continue;
      el.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  // ---------- formatting ----------

  const AVATAR_COLORS = ['#e17076', '#7bc862', '#e5ca77', '#65aadd', '#a695e7', '#ee7aae', '#6ec9cb', '#faa774'];

  function hashCode(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i += 1) hash = (hash * 31 + str.charCodeAt(i)) | 0;
    return Math.abs(hash);
  }

  function initials(name) {
    return name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('');
  }

  function avatarFor(name, key, cls = '', withDot = null) {
    const el = h('span', { class: `avatar ${cls}`.trim(), 'aria-hidden': 'true' });
    el.style.background = AVATAR_COLORS[hashCode(key) % AVATAR_COLORS.length];
    el.textContent = initials(name) || '?';
    if (withDot) el.append(h('i', { class: `presence-dot ${withDot ? 'on' : ''}` }));
    return el;
  }

  const fmtTime = (ts) =>
    new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  function dayKey(ts) {
    return new Date(ts).toDateString();
  }

  function dayLabel(ts) {
    const d = new Date(ts);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (d.toDateString() === today.toDateString()) return 'Today';
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
  }

  function fmtListTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return fmtTime(ts);
    const days = Math.round((now - d) / 86400000);
    if (days < 7) return d.toLocaleDateString([], { weekday: 'short' });
    return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: '2-digit' });
  }

  function fmtLastSeen(ts) {
    if (!ts) return 'last seen recently';
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return `last seen at ${fmtTime(ts)}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `last seen yesterday at ${fmtTime(ts)}`;
    if (now - d < 7 * 86400000) return `last seen ${d.toLocaleDateString([], { weekday: 'long' })}`;
    return `last seen ${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}`;
  }

  // ---------- API ----------

  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && state.me) {
      signOut();
      throw new Error('Signed out');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  // ---------- auth ----------

  function showAuth() {
    $('#app').classList.add('hidden');
    $('#auth-screen').classList.remove('hidden');
    $('#auth-username').focus();
  }

  function showApp() {
    $('#auth-screen').classList.add('hidden');
    $('#app').classList.remove('hidden');
  }

  function signOut() {
    localStorage.removeItem(TOKEN_KEY);
    state.token = null;
    state.me = null;
    if (state.ws) { state.ws.onclose = null; state.ws.close(); }
    state.ws = null;
    state.users.clear(); state.chats.clear(); state.messages.clear();
    state.typing.clear(); state.activeId = null; state.online.clear();
    showAuth();
  }

  async function handleAuthSubmit(e) {
    e.preventDefault();
    const errBox = $('#auth-error');
    errBox.classList.add('hidden');
    const isSignup = $('#tab-signup').classList.contains('active');
    const payload = {
      username: $('#auth-username').value.trim(),
      password: $('#auth-password').value,
    };
    if (isSignup) payload.displayName = $('#auth-display-name').value.trim();
    const btn = $('#auth-submit');
    btn.disabled = true;
    try {
      const data = await api(isSignup ? '/api/signup' : '/api/login', { method: 'POST', body: payload });
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      await enterApp();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  }

  function setAuthMode(signup) {
    $('#tab-login').classList.toggle('active', !signup);
    $('#tab-signup').classList.toggle('active', signup);
    $('#signup-only').classList.toggle('hidden', !signup);
    $('#auth-submit').textContent = signup ? 'Create account' : 'Log in';
    $('#auth-error').classList.add('hidden');
    $('#auth-password').setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
  }

  // ---------- boot / data ----------

  async function enterApp() {
    showApp();
    const [{ me }, { users }, { chats }] = await Promise.all([
      api('/api/me'),
      api('/api/users'),
      api('/api/chats'),
    ]);
    state.me = me;
    state.users.set(me.id, me);
    for (const u of users) state.users.set(u.id, u);
    state.chats.clear();
    for (const c of chats) state.chats.set(c.id, c);
    state.online = new Set(
      [...state.users.values()].filter((u) => u.online).map((u) => u.id)
    );
    connectWS();
    renderAll();
  }

  async function boot() {
    if (!state.token) { showAuth(); return; }
    try {
      await enterApp();
    } catch {
      localStorage.removeItem(TOKEN_KEY);
      state.token = null;
      showAuth();
    }
  }

  // ---------- websocket ----------

  function connectWS() {
    if (state.ws) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(state.token)}`);
    state.ws = ws;

    ws.onopen = () => { state.wsRetry = 0; };

    ws.onmessage = (event) => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      handleWsEvent(data);
    };

    ws.onclose = () => {
      state.ws = null;
      if (!state.me) return;
      const delay = Math.min(500 * 2 ** state.wsRetry, 5000);
      state.wsRetry += 1;
      setTimeout(connectWS, delay);
    };
  }

  function wsSend(obj) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
  }

  async function handleWsEvent(data) {
    switch (data.type) {
      case 'hello': {
        state.online = new Set(data.online);
        if (state.me && !state.online.has(state.me.id)) state.online.add(state.me.id);
        renderAll();
        // Catch up on anything missed while disconnected.
        const { chats } = await api('/api/chats');
        state.chats.clear();
        for (const c of chats) state.chats.set(c.id, c);
        renderSidebar();
        if (state.activeId) renderChatHead();
        break;
      }
      case 'presence': {
        const user = state.users.get(data.userId);
        if (user) {
          user.online = data.online;
          user.lastSeenAt = data.lastSeenAt ?? user.lastSeenAt;
        }
        if (data.online) state.online.add(data.userId);
        else state.online.delete(data.userId);
        renderSidebar();
        if (state.activeId) renderChatHead();
        break;
      }
      case 'message': {
        if (data.chat) upsertChat(data.chat);
        if (data.message) onIncomingMessage(data.message);
        renderSidebar();
        if (data.chat && data.chat.id === state.activeId) {
          renderChatHead();
          renderTypingBar();
        }
        break;
      }
      case 'typing': {
        let map = state.typing.get(data.chatId);
        if (!map) { map = new Map(); state.typing.set(data.chatId, map); }
        if (data.isTyping) map.set(data.userId, Date.now() + TYPING_TTL_MS);
        else map.delete(data.userId);
        if (data.chatId === state.activeId) renderTypingBar();
        break;
      }
      case 'read': {
        const chat = state.chats.get(data.chatId);
        if (!chat) break;
        if (data.userId === state.me.id) {
          chat.myRead = Math.max(chat.myRead || 0, data.messageId);
          chat.unreadCount = 0;
        } else if (chat.type === 'dm') {
          chat.peerRead = Math.max(chat.peerRead || 0, data.messageId);
          if (data.chatId === state.activeId) renderMessages(state.activeId);
        }
        renderSidebar();
        break;
      }
      default:
    }
  }

  function upsertChat(chat) {
    state.chats.set(chat.id, chat);
  }

  function onIncomingMessage(message) {
    const chat = state.chats.get(message.chatId);
    if (!chat) return;
    if (message.id > (chat.lastMessage?.id || 0)) chat.lastMessage = message;

    const store = state.messages.get(message.chatId);
    if (store && store.loaded) {
      if (!store.list.some((m) => m.id === message.id)) {
        store.list.push(message);
        store.list.sort((a, b) => a.id - b.id);
      }
    }

    const isActive = message.chatId === state.activeId && document.hasFocus();
    if (isActive) {
      sendRead(message.chatId, message.id);
      chat.unreadCount = 0;
    }
    if (store && store.loaded && isActive) {
      renderMessages(message.chatId);
      maybeScrollToBottom(message.senderId === state.me.id);
    }
  }

  function sendRead(chatId, messageId) {
    if (!messageId) return;
    wsSend({ type: 'read', chatId, messageId });
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      api(`/api/chats/${chatId}/read`, { method: 'POST', body: { messageId } }).catch(() => {});
    }
  }

  // ---------- sidebar ----------

  function chatTitle(chat) {
    if (chat.type === 'dm') return chat.peer ? chat.peer.displayName : 'Deleted user';
    return chat.name || 'Group';
  }

  function renderSidebar() {
    const list = $('#chat-list');
    const query = $('#search').value.trim().toLowerCase();
    list.textContent = '';

    const chats = [...state.chats.values()]
      .filter((c) => !query || chatTitle(c).toLowerCase().includes(query))
      .sort((a, b) => {
        const aid = a.lastMessage ? a.lastMessage.id : 0;
        const bid = b.lastMessage ? b.lastMessage.id : 0;
        if (aid !== bid) return bid - aid;
        return b.createdAt - a.createdAt;
      });

    if (!chats.length) {
      list.append(h('div', { class: 'empty-chats' },
        query ? 'No chats match your search.' : 'No chats yet — tap the pencil to start one.'));
      updateTitleBadge();
      return;
    }

    for (const chat of chats) {
      const peer = chat.peer;
      const online = peer && state.online.has(peer.id);
      const avatar = avatarFor(chatTitle(chat), chat.type === 'dm' ? peer.username : `g${chat.id}`, 'lg', online);

      let preview = 'No messages yet';
      if (chat.lastMessage) {
        const sender = state.users.get(chat.lastMessage.senderId);
        const prefix = chat.type === 'group' && sender ? `${sender.displayName.split(' ')[0]}: ` : '';
        preview = prefix + chat.lastMessage.text;
      }

      const item = h('button', {
        class: `chat-item ${chat.id === state.activeId ? 'active' : ''}`,
        type: 'button',
        onclick: () => openChat(chat.id),
      },
        avatar,
        h('div', { class: 'chat-item-mid' },
          h('div', { class: 'chat-item-top' },
            h('span', { class: 'chat-item-title', text: chatTitle(chat) }),
            h('span', { class: 'chat-item-time', text: fmtListTime(chat.lastMessage?.createdAt) }),
          ),
          h('div', { class: 'chat-item-bottom' },
            h('span', { class: 'chat-item-last', text: preview }),
            chat.unreadCount
              ? h('span', { class: 'unread-badge', text: String(chat.unreadCount) })
              : null,
          ),
        ),
      );
      list.append(item);
    }
    updateTitleBadge();
  }

  function updateTitleBadge() {
    const total = [...state.chats.values()].reduce((sum, c) => sum + (c.unreadCount || 0), 0);
    document.title = total ? `(${total}) Minigram` : 'Minigram';
  }

  // ---------- chat view ----------

  async function openChat(chatId) {
    state.activeId = chatId;
    const chat = state.chats.get(chatId);
    if (!chat) return;

    $('#empty-state').classList.add('hidden');
    $('#chat-view').classList.remove('hidden');
    $('#app').classList.add('chat-open');

    if (!state.messages.has(chatId)) {
      state.messages.set(chatId, { list: [], hasMore: false, loaded: false });
    }
    renderChatHead();
    renderComposerState();
    renderTypingBar();
    renderMessages(chatId);
    renderSidebar();

    const store = state.messages.get(chatId);
    if (!store.loaded) {
      try {
        const { messages, hasMore } = await api(`/api/chats/${chatId}/messages?limit=50`);
        const known = new Set(store.list.map((m) => m.id));
        for (const m of messages) if (!known.has(m.id)) store.list.push(m);
        store.list.sort((a, b) => a.id - b.id);
        store.hasMore = hasMore || store.hasMore;
        store.loaded = true;
        renderMessages(chatId);
        scrollToBottom(false);
      } catch { /* chat may have vanished; ignore */ }
    } else {
      scrollToBottom(false);
    }

    const last = store.list[store.list.length - 1];
    if (last) {
      sendRead(chatId, last.id);
      chat.unreadCount = 0;
      renderSidebar();
    }
    $('#composer-input').focus();
  }

  function closeChat() {
    state.activeId = null;
    $('#chat-view').classList.add('hidden');
    $('#empty-state').classList.remove('hidden');
    $('#app').classList.remove('chat-open');
    renderSidebar();
  }

  function renderChatHead() {
    const chat = state.chats.get(state.activeId);
    if (!chat) return;
    const headAvatar = $('#chat-avatar');
    const title = chatTitle(chat);

    if (chat.type === 'dm' && chat.peer) {
      const online = state.online.has(chat.peer.id);
      const fresh = avatarFor(title, chat.peer.username, 'lg', online);
      headAvatar.replaceWith(fresh);
      fresh.id = 'chat-avatar';
      $('#chat-subtitle').innerHTML = '';
      $('#chat-subtitle').append(
        online
          ? h('span', { class: 'online', text: 'online' })
          : document.createTextNode(fmtLastSeen(chat.peer.lastSeenAt)),
      );
    } else {
      const fresh = avatarFor(title, `g${chat.id}`, 'lg');
      headAvatar.replaceWith(fresh);
      fresh.id = 'chat-avatar';
      const onlineMembers = (chat.members || []).filter((m) => state.online.has(m.id)).length;
      $('#chat-subtitle').textContent =
        `${chat.memberCount || (chat.members || []).length} member${(chat.memberCount || (chat.members || []).length) === 1 ? '' : 's'}` +
        (onlineMembers > 1 ? `, ${onlineMembers} online` : '');
    }
    $('#chat-title').textContent = title;
    renderMemberStack(chat);
  }

  function renderMemberStack(chat) {
    const wrap = $('#chat-members');
    wrap.textContent = '';
    if (chat.type !== 'group') return;
    for (const m of chat.members.slice(0, 3)) {
      const u = state.users.get(m.id) || m;
      wrap.append(avatarFor(u.displayName, u.username, '', state.online.has(u.id)));
    }
  }

  function msgBelongsToGroup(prev, msg) {
    return prev
      && prev.senderId === msg.senderId
      && dayKey(prev.createdAt) === dayKey(msg.createdAt)
      && msg.createdAt - prev.createdAt < GROUP_GAP_MS;
  }

  function tickSvg(double, read) {
    const path = double
      ? 'M0.4 6.6l2.4 2.4L7.5 3.7M6.9 6.6l2.4 2.4 4.7-5.3'
      : 'M0.8 6.8l2.8 2.8 6-6.8';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 15 11');
    svg.setAttribute('width', '15');
    svg.setAttribute('height', '11');
    svg.setAttribute('aria-label', double ? 'Read' : 'Sent');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', path);
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.6');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
    svg.append(p);
    svg.classList.add('ticks');
    if (read) svg.classList.add('read');
    return svg;
  }

  function renderMessages(chatId) {
    const store = state.messages.get(chatId);
    if (!store) return;
    const chat = state.chats.get(chatId);
    const inner = $('#messages-inner');
    inner.textContent = '';

    let prev = null;
    for (const msg of store.list) {
      if (!prev || dayKey(prev.createdAt) !== dayKey(msg.createdAt)) {
        inner.append(h('div', { class: 'day-divider', text: dayLabel(msg.createdAt) }));
        prev = null;
      }
      const own = msg.senderId === state.me.id;
      const grouped = msgBelongsToGroup(prev, msg);
      const sender = state.users.get(msg.senderId);

      const meta = h('span', { class: 'msg-meta' });
      meta.append(h('span', { text: fmtTime(msg.createdAt) }));
      if (own) {
        const isDm = chat.type === 'dm';
        const read = isDm && (chat.peerRead || 0) >= msg.id;
        meta.append(tickSvg(isDm, read));
      }

      const bubble = h('div', { class: 'bubble' });
      if (!own && chat.type === 'group' && !grouped && sender) {
        bubble.append(h('div', { class: 'msg-author', text: sender.displayName }));
      }
      bubble.append(h('span', { class: 'msg-text', text: msg.text }));
      bubble.append(meta);

      const row = h('div', { class: `msg-row ${own ? 'own' : 'other'}` });
      if (chat.type === 'group') {
        if (grouped) {
          row.append(h('span', { class: 'avatar ghost' }));
        } else {
          row.append(avatarFor(sender ? sender.displayName : '?', sender ? sender.username : 'x'));
        }
      }
      row.append(bubble);
      inner.append(row);
      prev = msg;
    }

    $('#load-earlier').classList.toggle('hidden', !store.hasMore);
    renderTypingBar();
  }

  function scrollToBottom(smooth = true) {
    const box = $('#messages');
    const prevBehavior = box.style.scrollBehavior;
    box.style.scrollBehavior = smooth ? 'smooth' : 'auto';
    box.scrollTop = box.scrollHeight;
    requestAnimationFrame(() => { box.style.scrollBehavior = prevBehavior || ''; });
  }

  function maybeScrollToBottom(isOwn) {
    const box = $('#messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
    if (isOwn || nearBottom) scrollToBottom();
  }

  async function loadEarlier() {
    const chatId = state.activeId;
    const store = state.messages.get(chatId);
    if (!store || !store.list.length) return;
    const firstId = store.list[0].id;
    try {
      const { messages, hasMore } = await api(`/api/chats/${chatId}/messages?before=${firstId}&limit=50`);
      const box = $('#messages');
      const beforeHeight = box.scrollHeight;
      const known = new Set(store.list.map((m) => m.id));
      for (const m of messages) if (!known.has(m.id)) store.list.push(m);
      store.list.sort((a, b) => a.id - b.id);
      store.hasMore = hasMore;
      renderMessages(chatId);
      box.scrollTop = box.scrollHeight - beforeHeight;
    } catch { /* ignore */ }
  }

  // ---------- typing ----------

  function typingNames(chatId) {
    const map = state.typing.get(chatId);
    if (!map) return [];
    const now = Date.now();
    const names = [];
    for (const [userId, expiry] of map) {
      if (expiry < now) map.delete(userId);
      else {
        const u = state.users.get(userId);
        if (u) names.push(u.displayName.split(' ')[0]);
      }
    }
    return names;
  }

  function renderTypingBar() {
    const names = typingNames(state.activeId);
    const bar = $('#typing-bar');
    if (!state.activeId || !names.length) {
      bar.classList.add('hidden');
      return;
    }
    bar.classList.remove('hidden');
    const text = names.length === 1
      ? `${names[0]} is typing…`
      : names.length === 2
        ? `${names[0]} and ${names[1]} are typing…`
        : 'Several people are typing…';
    $('#typing-text').textContent = text;
  }

  setInterval(() => {
    if (state.activeId) renderTypingBar();
  }, 1000);

  let typingActive = false;
  let typingIdleTimer = null;

  function onComposerInput() {
    const input = $('#composer-input');
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
    $('#send').disabled = !input.value.trim();

    if (!state.activeId) return;
    if (!typingActive) {
      typingActive = true;
      wsSend({ type: 'typing', chatId: state.activeId, isTyping: true });
    }
    clearTimeout(typingIdleTimer);
    typingIdleTimer = setTimeout(() => {
      typingActive = false;
      if (state.activeId) wsSend({ type: 'typing', chatId: state.activeId, isTyping: false });
    }, 2200);
  }

  function stopTyping() {
    clearTimeout(typingIdleTimer);
    if (typingActive && state.activeId) {
      typingActive = false;
      wsSend({ type: 'typing', chatId: state.activeId, isTyping: false });
    }
  }

  // ---------- sending ----------

  async function sendMessage() {
    const chatId = state.activeId;
    const input = $('#composer-input');
    const text = input.value.trim();
    if (!chatId || !text) return;
    input.value = '';
    input.style.height = 'auto';
    $('#send').disabled = true;
    stopTyping();

    try {
      const { message } = await api(`/api/chats/${chatId}/messages`, { method: 'POST', body: { text } });
      const store = state.messages.get(chatId);
      if (store && store.loaded && !store.list.some((m) => m.id === message.id)) {
        store.list.push(message);
      }
      renderMessages(chatId);
      scrollToBottom();
    } catch (err) {
      input.value = text; // restore so nothing is lost
      onComposerInput();
      alert(err.message);
    }
  }

  // ---------- new chat modal ----------

  const modal = {
    selected: new Set(),
    users: [],
  };

  async function openModal() {
    modal.selected.clear();
    $('#group-toggle').checked = false;
    $('#group-name-wrap').classList.add('hidden');
    $('#group-name').value = '';
    $('#user-search').value = '';
    $('#modal-backdrop').classList.remove('hidden');
    await refreshModalUsers();
    $('#user-search').focus();
  }

  function closeModal() {
    $('#modal-backdrop').classList.add('hidden');
  }

  async function refreshModalUsers() {
    try {
      const { users } = await api('/api/users');
      modal.users = users;
      renderModalUsers();
    } catch { /* ignore */ }
  }

  function renderModalUsers() {
    const list = $('#user-list');
    const q = $('#user-search').value.trim().toLowerCase();
    list.textContent = '';
    const users = modal.users
      .filter((u) => !q || u.username.includes(q) || u.displayName.toLowerCase().includes(q))
      .sort((a, b) => (state.online.has(b.id) - state.online.has(a.id)) || a.displayName.localeCompare(b.displayName));

    if (!users.length) {
      list.append(h('div', { class: 'empty-chats', text: 'No people found. Invite a friend to sign up!' }));
      return;
    }

    for (const u of users) {
      const selected = modal.selected.has(u.id);
      list.append(h('button', {
        class: `user-row ${selected ? 'selected' : ''}`,
        type: 'button',
        onclick: () => toggleUserSelection(u.id),
      },
        avatarFor(u.displayName, u.username, '', state.online.has(u.id)),
        h('span', { class: 'user-name' },
          h('b', { text: u.displayName }),
          h('span', { text: `@${u.username}` }),
        ),
        h('span', { class: 'check', text: '✓' }),
      ));
    }
    updateModalConfirm();
  }

  function toggleUserSelection(userId) {
    const isGroup = $('#group-toggle').checked;
    if (isGroup) {
      if (modal.selected.has(userId)) modal.selected.delete(userId);
      else modal.selected.add(userId);
    } else {
      const only = modal.selected.size === 1 && modal.selected.has(userId);
      modal.selected.clear();
      if (!only) modal.selected.add(userId);
    }
    renderModalUsers();
  }

  function updateModalConfirm() {
    const isGroup = $('#group-toggle').checked;
    const btn = $('#modal-confirm');
    if (isGroup) {
      btn.textContent = 'Create group';
      btn.disabled = !modal.selected.size || !$('#group-name').value.trim();
    } else {
      btn.textContent = 'Start chat';
      btn.disabled = modal.selected.size !== 1;
    }
  }

  async function confirmModal() {
    const isGroup = $('#group-toggle').checked;
    const btn = $('#modal-confirm');
    btn.disabled = true;
    try {
      let data;
      if (isGroup) {
        data = await api('/api/chats', {
          method: 'POST',
          body: { type: 'group', name: $('#group-name').value.trim(), memberIds: [...modal.selected] },
        });
      } else {
        data = await api('/api/chats', {
          method: 'POST',
          body: { type: 'dm', userId: [...modal.selected][0] },
        });
      }
      upsertChat(data.chat);
      for (const m of data.chat.members) {
        if (!state.users.has(m.id)) state.users.set(m.id, m);
      }
      closeModal();
      renderSidebar();
      await openChat(data.chat.id);
    } catch (err) {
      alert(err.message);
      btn.disabled = false;
    }
  }

  // ---------- wire ----------

  function renderAll() {
    const me = state.me;
    if (me) {
      const av = avatarFor(me.displayName, me.username, '', true);
      const old = $('#me-avatar');
      old.replaceWith(av);
      av.id = 'me-avatar';
      $('#me-name').textContent = me.displayName;
    }
    renderSidebar();
    if (state.activeId) {
      renderChatHead();
      renderMessages(state.activeId);
    }
  }

  function wire() {
    $('#auth-form').addEventListener('submit', handleAuthSubmit);
    $('#tab-login').addEventListener('click', () => setAuthMode(false));
    $('#tab-signup').addEventListener('click', () => setAuthMode(true));

    $('#search').addEventListener('input', renderSidebar);
    $('#new-chat').addEventListener('click', openModal);
    $('#logout').addEventListener('click', () => {
      if (confirm('Log out of Minigram?')) signOut();
    });

    $('#back').addEventListener('click', closeChat);
    $('#load-earlier').addEventListener('click', loadEarlier);

    const input = $('#composer-input');
    input.addEventListener('input', onComposerInput);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    $('#send').addEventListener('click', sendMessage);

    $('#modal-cancel').addEventListener('click', closeModal);
    $('#modal-confirm').addEventListener('click', confirmModal);
    $('#group-toggle').addEventListener('change', () => {
      $('#group-name-wrap').classList.toggle('hidden', !$('#group-toggle').checked);
      updateModalConfirm();
    });
    $('#group-name').addEventListener('input', updateModalConfirm);
    $('#user-search').addEventListener('input', renderModalUsers);
    $('#modal-backdrop').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#modal-backdrop').classList.contains('hidden')) closeModal();
    });

    document.addEventListener('focus', () => {
      if (state.activeId) {
        const store = state.messages.get(state.activeId);
        const last = store && store.list[store.list.length - 1];
        if (last) sendRead(state.activeId, last.id);
      }
    });
  }

  function renderComposerState() {
    const chat = state.chats.get(state.activeId);
    if (!chat) return;
    const own = chat.members.includes(state.me.id);
    $('#composer-state').textContent = own ? 'Message' : 'Reply';
  }

  wire();
  boot();
})();// App state
function api() {}
function render() {}
function sendMessage() {}
function handleWsEvent() {}
