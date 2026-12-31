// WebSocket hub: auth, presence, typing relay, read receipts, new-message fanout.
'use strict';

const { WebSocketServer } = require('ws');
const db = require('./db');
const { verifyToken } = require('./auth');
const serialize = require('./serialize');

const clients = new Map(); // userId -> Set<WebSocket>

function onlineUserIds() {
  return [...clients.keys()];
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

function sendToUser(userId, obj) {
  const set = clients.get(userId);
  if (!set) return;
  for (const ws of set) send(ws, obj);
}

function sendToUsers(userIds, obj) {
  for (const id of userIds) sendToUser(id, obj);
}

function broadcastPresence(userId, online, lastSeenAt) {
  const payload = { type: 'presence', userId, online, lastSeenAt };
  // Everybody who is online may care (sidebar shows presence for all users).
  for (const id of clients.keys()) {
    if (id !== userId) sendToUser(id, payload);
  }
}

function handleConnection(ws, req) {
  const url = new URL(req.url, 'http://localhost');
  const userId = verifyToken(url.searchParams.get('token'));
  const user = userId && db.findUser(userId);
  if (!user) {
    ws.close(4001, 'unauthorized');
    return;
  }

  let firstConnection = false;
  if (!clients.has(userId)) {
    clients.set(userId, new Set());
    firstConnection = true;
  }
  clients.get(userId).add(ws);
  db.touchLastSeen(userId);

  send(ws, {
    type: 'hello',
    online: onlineUserIds(),
    serverTime: Date.now(),
  });
  if (firstConnection) {
    broadcastPresence(userId, true, user.lastSeenAt);
  }

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(String(raw));
    } catch {
      return;
    }
    handleClientMessage(user, data);
  });

  ws.on('close', () => {
    const set = clients.get(userId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      clients.delete(userId);
      const lastSeenAt = Date.now();
      db.touchLastSeen(userId, lastSeenAt);
      broadcastPresence(userId, false, lastSeenAt);
    }
  });
}

function handleClientMessage(user, data) {
  if (!data || typeof data !== 'object') return;

  if (data.type === 'typing') {
    const chat = db.findChat(Number(data.chatId));
    if (!chat || !db.isMember(chat, user.id)) return;
    const isTyping = Boolean(data.isTyping);
    sendToUsers(
      chat.members.filter((id) => id !== user.id),
      { type: 'typing', chatId: chat.id, userId: user.id, isTyping }
    );
    return;
  }

  if (data.type === 'read') {
    const chat = db.findChat(Number(data.chatId));
    const messageId = Number(data.messageId);
    if (!chat || !db.isMember(chat, user.id) || !Number.isFinite(messageId)) return;
    const changed = db.markRead(chat.id, user.id, messageId);
    if (changed) {
      sendToUsers(chat.members, {
        type: 'read',
        chatId: chat.id,
        userId: user.id,
        messageId,
      });
    }
  }
}

// A new message was persisted (or `message` is null for a chat-created
// ping): fan it out to every member with a per-viewer chat snapshot.
function messageNew(chat, message) {
  const payload = message ? serialize.publicMessage(message) : null;
  for (const memberId of chat.members) {
    sendToUser(memberId, {
      type: 'message',
      chat: serialize.chatPayload(chat, memberId),
      message: payload,
    });
  }
}

function init(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', handleConnection);

  const interval = setInterval(() => {
    for (const set of clients.values()) {
      for (const ws of set) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, 30000);
  wss.on('close', () => clearInterval(interval));

  return wss;
}

module.exports = { init, messageNew, onlineUserIds };// Connection handling
function handleConnection() {}
// Presence
// Messaging
module.exports = { handleConnection };
