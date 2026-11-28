'use strict';

const { randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('../../../shared/json-store');

const MAX_ACTIONS = 500;
const DEFAULT_TTL = 30 * 60_000;

function valid(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.chatId === 'string'
    && (value.kind === 'picker'
      ? typeof value.picker === 'string' && typeof value.value === 'string'
        && typeof value.senderOpenId === 'string'
      : typeof value.conversationId === 'string'
        && Number.isSafeInteger(value.runId) && typeof value.fingerprint === 'string');
}

// Approval buttons must survive a short restart so a stale card can be
// answered explicitly as expired instead of silently disappearing. Actions
// are opaque and one-shot; only the minimum routing metadata is persisted.
class FeishuActionStore {
  constructor({ file, now = Date.now, ttl = DEFAULT_TTL, limit = MAX_ACTIONS, onError = () => {} }) {
    Object.assign(this, { file, now, ttl, limit, onError });
    this.actions = new Map();
    if (!file) return;
    try {
      const stored = readJson(file, { version: 1, actions: {} });
      if (!stored || stored.version !== 1 || !stored.actions || typeof stored.actions !== 'object'
        || Array.isArray(stored.actions)) throw new Error('Invalid Feishu action store');
      for (const [token, action] of Object.entries(stored.actions)) {
        if (!/^[A-Za-z0-9_-]{20,80}$/.test(token) || !valid(action)) continue;
        if (!Number.isSafeInteger(action.expiresAt) || action.expiresAt <= this.now()) continue;
        this.actions.set(token, action);
      }
      this.prune();
    } catch (error) {
      this.onError(error);
    }
  }

  save() {
    if (!this.file) return;
    writeJson(this.file, { version: 1, actions: Object.fromEntries(this.actions) });
  }

  prune() {
    const now = this.now();
    for (const [token, action] of this.actions) {
      if (!Number.isSafeInteger(action.expiresAt) || action.expiresAt <= now) this.actions.delete(token);
    }
    while (this.actions.size > this.limit) this.actions.delete(this.actions.keys().next().value);
  }

  create(value) {
    if (!valid(value)) throw new Error('Invalid Feishu action');
    this.prune();
    const token = randomUUID();
    const action = { ...value, expiresAt: this.now() + this.ttl };
    this.actions.set(token, action);
    while (this.actions.size > this.limit) this.actions.delete(this.actions.keys().next().value);
    this.save();
    return { token, action };
  }

  get(token) {
    this.prune();
    return this.actions.get(token) || null;
  }

  consume(token) {
    const action = this.get(token);
    if (!action) return null;
    this.actions.delete(token);
    this.save();
    return action;
  }

  removeGroup(group) {
    let changed = false;
    for (const [token, action] of this.actions) {
      if (action.group === group) { this.actions.delete(token); changed = true; }
    }
    if (changed) this.save();
  }

  view() {
    return [...this.actions.values()];
  }
}

module.exports = { FeishuActionStore, MAX_ACTIONS, DEFAULT_TTL };
