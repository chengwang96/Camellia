'use strict';

const { createHash, randomBytes, timingSafeEqual } = require('node:crypto');
const { readJson, writeJson } = require('../../../shared/json-store');

const HASH = /^[a-f0-9]{64}$/;
const OPEN_ID = /^ou_[A-Za-z0-9_-]{8,120}$/;
const CHAT_ID = /^oc_[A-Za-z0-9_-]{8,160}$/;
const digest = value => createHash('sha256').update(String(value)).digest('hex');

function matches(value, expected) {
  if (typeof value !== 'string' || !HASH.test(expected)) return false;
  return timingSafeEqual(Buffer.from(digest(value), 'hex'), Buffer.from(expected, 'hex'));
}

function cleanOpenId(value) {
  if (typeof value !== 'string' || !OPEN_ID.test(value)) throw new Error('Invalid Feishu user');
  return value;
}

function cleanChatId(value) {
  if (typeof value !== 'string' || !CHAT_ID.test(value)) throw new Error('Invalid Feishu chat');
  return value;
}

class FeishuBindings {
  constructor({ file, now = Date.now }) {
    Object.assign(this, { file, now });
    const stored = readJson(file, { version: 1, users: [] });
    if (!stored || ![1, 2].includes(stored.version) || !Array.isArray(stored.users)) throw new Error('Invalid Feishu binding store');
    // Older builds stored group allowlists. Feishu is direct-chat only now;
    // drop those fields on load so they cannot grant access unexpectedly.
    this.users = stored.users.map(({ groups, ...user }) => user);
    this.bindCode = null;
  }

  save() {
    writeJson(this.file, { version: 2, users: this.users });
  }

  generateCode() {
    const code = String(randomBytes(4).readUInt32BE(0) % 1_000_000).padStart(6, '0');
    this.bindCode = { digest: digest(code), expiresAt: this.now() + 5 * 60_000 };
    return { code, expiresAt: this.bindCode.expiresAt };
  }

  pruneCode() {
    if (this.bindCode && this.bindCode.expiresAt <= this.now()) this.bindCode = null;
  }

  bind({ code, openId, chatId, name = '' } = {}) {
    this.pruneCode();
    if (!this.bindCode || !matches(code, this.bindCode.digest)) throw new Error('Invalid or expired bind code');
    const user = cleanOpenId(openId);
    const chat = cleanChatId(chatId);
    const label = typeof name === 'string' ? name.trim().slice(0, 80) : '';
    const entry = { openId: user, chatId: chat, ...(label ? { name: label } : {}), boundAt: this.now() };
    this.users = this.users.filter(item => item.openId !== user);
    this.users.push(entry);
    this.bindCode = null;
    this.save();
    return { ...entry };
  }

  get(openId) {
    return this.users.find(user => user.openId === openId) || null;
  }

  permitted({ openId, chatId }) {
    const user = this.get(openId);
    return Boolean(user && user.chatId === chatId);
  }

  unbind(openId) {
    this.users = this.users.filter(user => user.openId !== openId);
    this.save();
  }

  view() {
    this.pruneCode();
    return { users: this.users.map(user => ({ ...user })), bindCode: this.bindCode ? { expiresAt: this.bindCode.expiresAt } : null };
  }
}

module.exports = { FeishuBindings, OPEN_ID, CHAT_ID };
