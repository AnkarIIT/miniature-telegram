// Minigram server: REST API + static frontend + WebSocket hub.
'use strict';

const path = require('path');
const express = require('express');
const db = require('./db');
const auth = require('./auth');
const serialize = require('./serialize');
const realtime = require('./realtime');

const PORT = Number(process.env.PORT || 3000);

db.load();
serialize.setOnlineProvider(realtime.onlineUserIds);

const app = express();
app.use(express.json({ limit: '256kb' }));

// ---- validation helpers ----

const USERNAME_RE = /^[a-z0-9_]{3,20}$/;

function publicMe(user) {
  return { ...serialize.publicUser(user), createdAt: user.createdAt };
}

function fail(res, status, message) {
  res.status(status).json({ error: message });
}

// ---- auth ----

app.post('/api/signup', (req, res) => {
  const { username, displayName, password } = req.body || {};
  const uname = String(username || '').trim().toLowerCase();
  const name = String(displayName || '').trim();

  if (!USERNAME_RE.test(uname)) {
    return fail(res, 400, 'Username must be 3–20 chars: a–z, 0–9, underscore.');
  }
  if (!name || name.length > 32) {
    return fail(res, 400, 'Display name must be 1–32 characters.');
  }
  if (typeof password !== 'string' || password.length < 6) {
    return fail(res, 400, 'Password must be at least 6 characters.');
  }
  if (db.findUserByUsername(uname)) {
    return fail(res, 409, 'That username is taken.');
  }

  const { salt, hash } = auth.hashPassword(password);
  const user = db.createUser({
    username: uname,
    displayName: name,
    passwordHash: hash,
    salt,
  });
  res.status(201).json({ token: auth.issueToken(user.id), me: publicMe(user) });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = db.findUserByUsername(username);
  if (!user || !auth.verifyPassword(String(password || ''), user.salt, user.passwordHash)) {
    return fail(res, 401, 'Wrong username or password.');
  }
  res.json({ token: auth.issueToken(user.id), me: publicMe(user) });
});

app.get('/api/me', auth.requireAuth, (req, res) => {
  res.json({ me: publicMe(req.user) });
});

// ---- users ----

app.get('/api/users', auth.requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const users = db.state.users
    .filter((u) => u.id !== req.user.id)
    .filter((u) => !q || u.username.includes(q) || u.displayName.toLowerCase().includes(q))
    .map(serialize.publicUser);
  res.json({ users });
});

// ---- chats ----

app.get('/api/chats', auth.requireAuth, (req, res) => {
  const chats = db.state.chats
    .filter((chat) => db.isMember(chat, req.user.id))
    .map((chat) => serialize.chatPayload(chat, req.user.id))
    .sort((a, b) => {
      const aid = a.lastMessage ? a.lastMessage.id : 0;
      const bid = b.lastMessage ? b.lastMessage.id : 0;
      if (aid !== bid) return bid - aid;
      return b.createdAt - a.createdAt;
    });
  res.json({ chats });
});

app.post('/api/chats', auth.requireAuth, (req, res) => {
  const { type, name, userId, memberIds } = req.body || {};

  if (type === 'dm') {
    const peerId = Number(userId);
    const peer = db.findUser(peerId);
    if (!peer || peerId === req.user.id) {
      return fail(res, 400, 'Pick someone to chat with.');
    }
    const existing = db.findDm(req.user.id, peerId);
    if (existing) {
      return res.json({ chat: serialize.chatPayload(existing, req.user.id) });
    }
    const chat = db.createChat({
      type: 'dm',
      members: [req.user.id, peerId],
      createdBy: req.user.id,
    });
    // `message: null` pings members with the new chat so their sidebar
    // updates live (the client treats it as a chat-only update).
    realtime.messageNew(chat, null);
    return res.status(201).json({ chat: serialize.chatPayload(chat, req.user.id) });
  }

  if (type === 'group') {
    const gname = String(name || '').trim();
    if (!gname || gname.length > 48) {
      return fail(res, 400, 'Group name must be 1–48 characters.');
    }
    const ids = [...new Set([Number(req.user.id), ...(memberIds || []).map(Number)])]
      .filter((id) => db.findUser(id));
    if (ids.length < 2) {
      return fail(res, 400, 'Add at least one other member.');
    }
    const chat = db.createChat({
      type: 'group',
      name: gname,
      members: ids,
      createdBy: req.user.id,
    });
    realtime.messageNew(chat, null);
    return res.status(201).json({ chat: serialize.chatPayload(chat, req.user.id) });
  }

  fail(res, 400, 'Unknown chat type.');
});

function loadChatOr404(req, res) {
  const chat = db.findChat(Number(req.params.chatId));
  if (!chat || !db.isMember(chat, req.user.id)) {
    fail(res, 404, 'Chat not found.');
    return null;
  }
  return chat;
}

app.get('/api/chats/:chatId/messages', auth.requireAuth, (req, res) => {
  const chat = loadChatOr404(req, res);
  if (!chat) return;
  const before = req.query.before ? Number(req.query.before) : null;
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const messages = db
    .messagesForChat(chat.id, { before, limit })
    .map(serialize.publicMessage);
  res.json({ messages, hasMore: messages.length === limit });
});

app.post('/api/chats/:chatId/messages', auth.requireAuth, (req, res) => {
  const chat = loadChatOr404(req, res);
  if (!chat) return;
  const text = String((req.body || {}).text ?? '').trim();
  if (!text || text.length > 4000) {
    return fail(res, 400, 'Message must be 1–4000 characters.');
  }
  const message = db.createMessage({ chatId: chat.id, senderId: req.user.id, text });
  // Sending implies having read everything up to this point.
  db.markRead(chat.id, req.user.id, message.id);
  realtime.messageNew(chat, message);
  res.status(201).json({ message: serialize.publicMessage(message) });
});

app.post('/api/chats/:chatId/read', auth.requireAuth, (req, res) => {
  const chat = loadChatOr404(req, res);
  if (!chat) return;
  const messageId = Number((req.body || {}).messageId);
  if (!Number.isFinite(messageId)) return fail(res, 400, 'messageId required.');
  db.markRead(chat.id, req.user.id, messageId);
  res.json({ ok: true });
});

// ---- static frontend ----

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
app.use(express.static(PUBLIC_DIR));

app.use((req, res) => {
  if (req.path.startsWith('/api/')) return fail(res, 404, 'Not found.');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[server] error:', err.message);
  fail(res, 500, 'Internal server error.');
});

const server = app.listen(PORT, () => {
  console.log(`Minigram running → http://localhost:${PORT}`);
});

realtime.init(server);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n${signal} received, saving data…`);
    db.flushSync();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}// Main server
const express = require('express');
const app = express();
// Routes
