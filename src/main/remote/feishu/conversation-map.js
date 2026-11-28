'use strict';

const { readJson, writeJson } = require('../../../shared/json-store');

class FeishuConversationMap {
  constructor({ file }) {
    this.file = file;
    const stored = readJson(file, { version: 1, chats: {} });
    if (!stored || stored.version !== 1 || !stored.chats || typeof stored.chats !== 'object' || Array.isArray(stored.chats))
      throw new Error('Invalid Feishu conversation map');
    this.chats = stored.chats;
    this.delivered = stored.delivered && typeof stored.delivered === 'object' && !Array.isArray(stored.delivered)
      ? stored.delivered : {};
    this.pendingChats = stored.pendingChats && typeof stored.pendingChats === 'object' && !Array.isArray(stored.pendingChats)
      ? stored.pendingChats : {};
    this.pendingSeqs = stored.pendingSeq && typeof stored.pendingSeq === 'object' && !Array.isArray(stored.pendingSeq)
      ? stored.pendingSeq : {};
  }

  get(chatId) {
    return typeof this.chats[chatId] === 'string' ? this.chats[chatId] : null;
  }

  chatFor(conversationId) {
    return Object.keys(this.chats).find(chatId => this.chats[chatId] === conversationId) || null;
  }

  set(chatId, conversationId) {
    if (typeof chatId !== 'string' || typeof conversationId !== 'string') throw new Error('Invalid Feishu conversation mapping');
    this.chats[chatId] = conversationId;
    this.save();
  }

  delete(chatId) {
    if (!(chatId in this.chats)) return;
    delete this.chats[chatId];
    delete this.delivered[chatId];
    delete this.pendingChats[chatId];
    delete this.pendingSeqs[chatId];
    this.save();
  }

  save() {
    writeJson(this.file, { version: 1, chats: this.chats, delivered: this.delivered,
      pendingChats: this.pendingChats, pendingSeq: this.pendingSeqs });
  }

  deliveredSeq(chatId) {
    const value = Number(this.delivered[chatId]);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  markDelivered(chatId, seq) {
    if (!Number.isSafeInteger(seq) || seq < 0) return;
    this.delivered[chatId] = seq;
    this.save();
  }

  view() {
    return { ...this.chats };
  }

  // A chat may switch conversations while an earlier turn is still running.
  // Recovery needs to resume the conversation it actually belongs to, not
  // whichever conversation happens to be current when Camellia restarts.
  pending() {
    return { ...(this.pendingChats || {}) };
  }

  pendingFor(chatId) {
    return typeof this.pendingChats?.[chatId] === 'string' ? this.pendingChats[chatId] : null;
  }

  setPending(chatId, conversationId, afterSeq) {
    if (typeof chatId !== 'string' || typeof conversationId !== 'string' || !Number.isSafeInteger(afterSeq))
      throw new Error('Invalid Feishu pending map');
    this.pendingChats = this.pendingChats || {};
    this.pendingChats[chatId] = conversationId;
    this.pendingSeqs = this.pendingSeqs || {};
    this.pendingSeqs[chatId] = afterSeq;
    this.save();
  }

  clearPending(chatId) {
    if (!this.pendingChats || !(chatId in this.pendingChats)) return;
    delete this.pendingChats[chatId];
    delete this.pendingSeqs?.[chatId];
    this.save();
  }

  pendingSeq(chatId) {
    const value = Number(this.pendingSeqs?.[chatId]);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
}

module.exports = { FeishuConversationMap };
