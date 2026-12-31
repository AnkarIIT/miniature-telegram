// Tiny JSON-file persistence layer. Good enough for a miniature app:
// the whole dataset lives in memory and is flushed to disk (atomically,
// debounced) after every mutation.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');

function emptyState() {
  return { secret: null, seq: 0, users: [], chats: [], messages: [], reads: {} };
}

let state = emptyState();
let saveTimer = null;

function load() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      state = { ...emptyState(), ...raw };
    }
  } catch (err) {
    console.error('[db] could not read data file, starting fresh:', err.message);
    state = emptyState();
  }
  if (!state.secret) state.secret = crypto.randomBytes(32).toString('hex');
}

function flush() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, DATA_FILE);
  } catch (err) {
    console.error('[db] save failed:', err.message);
  }
}

function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush();
  }, 150);
}

function nextId() {
  state.seq += 1;
  save();
  return state.seq;
}

// ---- Users ----

function findUserByUsername(username) {
  const u = String(username || '').trim().toLowerCase();
  return state.users.find((user) => user.username === u) || null;
}

function findUser(id) {
  return state.users.find((user) => user.id === id) || null;
}

function createUser({ username, displayName, passwordHash, salt }) {
  const now = Date.now();
  const user = {
    id: nextId(),
    username,
    displayName,
    passwordHash,
    salt,
    createdAt: now,
    lastSeenAt: now,
  };
  state.users.push(user);
  save();
  return user;
}

// ---- Chats ----

function findChat(id) {
  return state.chats.find((chat) => chat.id === id) || null;
}

function chatKeyForDm(a, b) {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function findDm(userA, userB) {
  const key = chatKeyForDm(userA, userB);
  return state.chats.find((chat) => chat.type === 'dm' && chat.dmKey === key) || null;
}

function createChat({ type, name, members, createdBy }) {
  const chat = {
    id: nextId(),
    type, // 'dm' | 'group'
    name: name || null,
    dmKey: type === 'dm' ? chatKeyForDm(members[0], members[1]) : null,
    members,
    createdBy,
    createdAt: Date.now(),
  };
  state.chats.push(chat);
  save();
  return chat;
}

function isMember(chat, userId) {
  return chat.members.includes(userId);
}

// ---- Messages ----

function createMessage({ chatId, senderId, text }) {
  const message = {
    id: nextId(),
    chatId,
    senderId,
    text,
    createdAt: Date.now(),
  };
  state.messages.push(message);
  save();
  return message;
}

// Messages of a chat in ascending id order, optionally older than `before`.
function messagesForChat(chatId, { before = null, limit = 50 } = {}) {
  let list = state.messages.filter((m) => m.chatId === chatId);
  if (before) list = list.filter((m) => m.id < before);
  list = list.slice(-limit); // keep the newest `limit`
  return list; // ascending id order
}

function lastMessageForChat(chatId) {
  let last = null;
  for (const m of state.messages) {
    if (m.chatId === chatId && (!last || m.id > last.id)) last = m;
  }
  return last;
}

// ---- Read state (per chat, per user) ----

function getReadMap(chatId) {
  if (!state.reads[chatId]) state.reads[chatId] = {};
  return state.reads[chatId];
}

function markRead(chatId, userId, messageId) {
  const map = getReadMap(chatId);
  const prev = map[userId] || 0;
  if (messageId > prev) {
    map[userId] = messageId;
    save();
    return true;
  }
  return false;
}

function getRead(chatId, userId) {
  return (state.reads[chatId] && state.reads[chatId][userId]) || 0;
}

function unreadCount(chatId, userId) {
  const since = getRead(chatId, userId);
  let count = 0;
  for (const m of state.messages) {
    if (m.chatId === chatId && m.id > since && m.senderId !== userId) count += 1;
  }
  return count;
}

// ---- Misc ----

function touchLastSeen(userId, when = Date.now()) {
  const user = findUser(userId);
  if (user) {
    user.lastSeenAt = when;
    save();
  }
}

function flushSync() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  flush();
}

module.exports = {
  load,
  flushSync,
  nextId,
  findUser,
  findUserByUsername,
  createUser,
  findChat,
  findDm,
  createChat,
  isMember,
  createMessage,
  messagesForChat,
  lastMessageForChat,
  markRead,
  getRead,
  unreadCount,
  touchLastSeen,
  get state() {
    return state;
  },
};// Users
function findUserByUsername() {}
// Chats
function findChat() {}
// Messages
function createMessage() {}
// Read state
function markRead() {}
// Misc
function flushSync() {}
module.exports = { state };
