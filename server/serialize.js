// Shapes sent to the client, shared by REST and WebSocket paths.
'use strict';

const db = require('./db');

// Injected at startup to avoid a require cycle with realtime.js.
let onlineProvider = () => [];

function setOnlineProvider(fn) {
  onlineProvider = fn;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    online: onlineProvider().includes(user.id),
    lastSeenAt: user.lastSeenAt,
  };
}

function publicMessage(message) {
  return {
    id: message.id,
    chatId: message.chatId,
    senderId: message.senderId,
    text: message.text,
    createdAt: message.createdAt,
  };
}

// Full chat view for one viewer: members, peer (for DMs), last message,
// unread count and read pointers used for receipts.
function chatPayload(chat, viewerId) {
  const members = chat.members
    .map((id) => db.findUser(id))
    .filter(Boolean)
    .map(publicUser);

  const payload = {
    id: chat.id,
    type: chat.type,
    name: chat.name,
    members,
    createdBy: chat.createdBy,
    createdAt: chat.createdAt,
    lastMessage: null,
    unreadCount: db.unreadCount(chat.id, viewerId),
    myRead: db.getRead(chat.id, viewerId),
  };

  if (chat.type === 'dm') {
    payload.peer = members.find((m) => m.id !== viewerId) || null;
    const peer = chat.members.find((id) => id !== viewerId);
    if (peer) payload.peerRead = db.getRead(chat.id, peer);
  } else {
    payload.memberCount = chat.members.length;
  }

  const last = db.lastMessageForChat(chat.id);
  if (last) payload.lastMessage = publicMessage(last);
  return payload;
}

module.exports = { publicUser, publicMessage, chatPayload, setOnlineProvider };// User serialization
function publicUser() {}
function publicMessage() {}
module.exports = { publicUser, publicMessage };
