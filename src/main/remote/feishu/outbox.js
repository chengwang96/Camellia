'use strict';

const { randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('../../../shared/json-store');

const DEFAULT_LIMIT = 500;
const DEFAULT_MAX_AGE = 7 * 86400_000;
// A message that keeps failing must not retry forever. After this many send
// attempts it is marked `dead`: kept in the outbox for inspection but never
// automatically resent.
const MAX_ATTEMPTS = 5;
const KINDS = new Set(['text', 'media', 'card']);

function cleanId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value) ? value : '';
}

function cleanEntry(value, now, maxAge) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = cleanId(value.id);
  const chatId = cleanId(value.chatId);
  if (!id || !chatId || !KINDS.has(value.kind)) return null;
  const createdAt = Number(value.createdAt);
  if (!Number.isSafeInteger(createdAt) || createdAt < now - maxAge) return null;
  const payload = value.payload && typeof value.payload === 'object' && !Array.isArray(value.payload)
    ? value.payload : null;
  if (!payload) return null;
  return {
    id, chatId, kind: value.kind, payload,
    conversationId: cleanId(value.conversationId) || '',
    state: value.state === 'sending' ? 'pending' : value.state === 'failed' ? 'failed'
      : value.state === 'dead' ? 'dead' : 'pending',
    attempts: Number.isSafeInteger(value.attempts) && value.attempts >= 0 ? value.attempts : 0,
    createdAt,
    updatedAt: Number.isSafeInteger(value.updatedAt) ? value.updatedAt : createdAt,
    lastError: typeof value.lastError === 'string' ? value.lastError.slice(0, 500) : '',
  };
}

// Outbound writes need a durable, bounded queue. The delivered-sequence
// markers only prevent replay; they cannot recover a send that was already
// accepted by the engine and then interrupted by a crash or disconnect.
class FeishuOutbox {
  constructor({ file, limit = DEFAULT_LIMIT, maxAge = DEFAULT_MAX_AGE,
    maxAttempts = MAX_ATTEMPTS, now = Date.now, onError = () => {} } = {}) {
    Object.assign(this, { file, limit, maxAge, maxAttempts, now, onError });
    this.entries = [];
    if (!file) return;
    try {
      const stored = readJson(file, { version: 1, entries: [] });
      if (!stored || stored.version !== 1 || !Array.isArray(stored.entries))
        throw new Error('Invalid Feishu outbox');
      this.entries = stored.entries.map(value => cleanEntry(value, this.now(), maxAge)).filter(Boolean);
      this.prune();
    } catch (error) {
      this.onError(error);
    }
  }

  save() {
    if (!this.file) return;
    writeJson(this.file, { version: 1, entries: this.entries });
  }

  prune() {
    const cutoff = this.now() - this.maxAge;
    this.entries = this.entries.filter(entry => entry.createdAt >= cutoff);
    if (this.entries.length > this.limit) this.entries = this.entries.slice(-this.limit);
  }

  enqueue({ chatId, kind, payload, conversationId = '', id = randomUUID() }) {
    const chat = cleanId(chatId);
    const key = cleanId(id);
    if (!chat || !key || !KINDS.has(kind) || !payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('Invalid Feishu outbox entry');
    // A stable id makes a retry after an interrupted send idempotent. If the
    // caller reuses an id, return the existing entry instead of duplicating it.
    const existing = this.entries.find(entry => entry.id === key);
    if (existing) return existing;
    const now = this.now();
    const entry = { id: key, chatId: chat, kind, payload, conversationId: cleanId(conversationId) || '',
      state: 'pending', attempts: 0, createdAt: now, updatedAt: now, lastError: '' };
    this.entries.push(entry);
    this.prune();
    this.save();
    return entry;
  }

  pending() {
    return this.entries.filter(entry => entry.state === 'pending' || entry.state === 'failed');
  }

  claim(id) {
    const entry = this.entries.find(item => item.id === id);
    if (!entry || (entry.state !== 'pending' && entry.state !== 'failed')) return null;
    entry.state = 'sending';
    entry.attempts += 1;
    entry.updatedAt = this.now();
    this.save();
    return entry;
  }

  complete(id) {
    const index = this.entries.findIndex(item => item.id === id);
    if (index >= 0) {
      this.entries.splice(index, 1);
      this.save();
    }
  }

  fail(id, error) {
    const entry = this.entries.find(item => item.id === id);
    if (!entry) return;
    entry.state = entry.attempts >= this.maxAttempts ? 'dead' : 'failed';
    entry.updatedAt = this.now();
    entry.lastError = String(error?.message || error || 'send failed').slice(0, 500);
    this.save();
    return entry.state;
  }

  view() {
    return this.entries.map(entry => ({ ...entry, payload: { ...entry.payload } }));
  }
}

module.exports = { FeishuOutbox, DEFAULT_LIMIT, DEFAULT_MAX_AGE, MAX_ATTEMPTS };
