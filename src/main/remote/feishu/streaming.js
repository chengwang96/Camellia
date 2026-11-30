'use strict';

// One rolling card per Feishu turn. The card is created immediately, updated
// only when the visible text or the progress line changes, and never more than
// once per interval. Feishu's card update endpoint accepts full card JSON and
// rejects concurrent writes, so updates are serialized and skipped while a
// write is in flight.
const { CARD_BODY_CHARS, cardTitle, splitForCard } = require('./progress');

const DEFAULT_INTERVAL = 1100;
const MAX_CARD_TEXT = CARD_BODY_CHARS;
const STREAM_ELEMENT_ID = 'camellia_answer';

function templateFor(state) {
  return state === 'running' ? 'blue' : state === 'error' ? 'red'
    : state === 'stopped' ? 'grey' : 'green';
}

function statusLabel(state) {
  return state === 'running' ? '正在处理…' : state === 'error' ? '处理失败'
    : state === 'stopped' ? '已停止' : '已完成';
}

function metaKey(meta) {
  return `${meta?.title || ''}\u0000${meta?.progress || ''}`;
}

// The status line is folded into the answer element because CardKit can only
// push content to a streaming element; a second live element would need a
// full-card patch, which conflicts with an in-flight stream.
function composeBody(text, state, meta = {}) {
  const full = String(text || '').trim();
  const note = String(meta.progress || '').trim().replace(/\*/g, '');
  const limit = Math.max(200, Number.isSafeInteger(meta.limit) ? meta.limit : MAX_CARD_TEXT);
  const room = note ? Math.max(200, limit - note.length - 8) : limit;
  const { head, rest } = splitForCard(full, room);
  const body = head || (state === 'running' ? '正在准备…' : '');
  const tail = note ? `\n\n---\n*${note}*` : '';
  return { text: body + tail, rest };
}

function streamingCard(text, state = 'running', meta = {}) {
  const { text: body } = composeBody(text, state, meta);
  const summary = String(meta.summary || text || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  return {
    schema: '2.0',
    config: {
      streaming_mode: state === 'running',
      update_multi: true,
      summary: { content: summary || 'Camellia' },
      ...(state === 'running' ? { streaming_config: {
        print_frequency_ms: { default: 70 },
        print_step: { default: 1 },
        print_strategy: 'fast',
      } } : {}),
    },
    header: {
      template: templateFor(state),
      title: { tag: 'plain_text', content: cardTitle(meta.title) },
    },
    body: {
      elements: [
        { tag: 'markdown', element_id: STREAM_ELEMENT_ID, content: body },
      ],
    },
  };
}

class FeishuStreamCard {
  constructor({ sendCard, updateCard, intervalMs = DEFAULT_INTERVAL, now = Date.now,
    setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout }) {
    Object.assign(this, { sendCard, updateCard, intervalMs, now,
      setTimeoutImpl, clearTimeoutImpl });
    this.card = null;
    this.messageId = '';
    this.lastText = '';
    this.lastMetaKey = '';
    this.lastSentAt = 0;
    this.timer = null;
    this.writing = false;
    this.inflight = null;
    this.dirty = false;
    this.closed = false;
    this.paused = false;
    this.rest = '';
  }

  cardFor(text, state = 'running', meta = {}) {
    const value = String(text || '').trim() || '正在准备…';
    const { head, rest } = splitForCard(value, meta.limit || MAX_CARD_TEXT);
    this.rest = rest;
    return {
      config: { wide_screen_mode: true },
      header: { template: templateFor(state), title: { tag: 'plain_text', content: cardTitle(meta.title) } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: head } },
        { tag: 'note', elements: [{ tag: 'plain_text', content: String(meta.progress || '').trim() || statusLabel(state) }] },
      ],
    };
  }

  async start(chatId, text = '', meta = {}) {
    this.card = this.cardFor(text, 'running', meta);
    const result = await this.sendCard(chatId, this.card);
    this.messageId = result?.data?.message_id || result?.message_id || '';
    this.lastText = String(text || '');
    this.lastMetaKey = metaKey(meta);
    this.lastSentAt = this.now();
    return this.messageId;
  }

  update(text, meta = {}) {
    if (this.closed) return;
    const value = String(text || '');
    const key = metaKey(meta);
    if (value === this.lastText && key === this.lastMetaKey) return;
    this.lastText = value;
    this.lastMetaKey = key;
    this.meta = meta;
    this.dirty = true;
    if (!this.paused) this.schedule();
  }

  schedule() {
    if (!this.messageId || this.closed || this.timer) return;
    const wait = Math.max(0, this.intervalMs - (this.now() - this.lastSentAt));
    this.timer = this.setTimeoutImpl(() => {
      this.timer = null;
      void this.flush();
    }, wait);
    this.timer?.unref?.();
  }

  async flush() {
    if (!this.messageId || this.closed || this.paused || this.writing || !this.dirty) return;
    this.dirty = false;
    this.writing = true;
    this.card = this.cardFor(this.lastText, 'running', this.meta || {});
    const snapshot = this.card;
    try { await this.updateCard(this.messageId, snapshot); }
    catch (error) {
      // A final answer is still delivered separately if updates are unavailable.
      this.dirty = false;
    } finally {
      this.writing = false;
      this.lastSentAt = this.now();
    }
    if (this.dirty) this.schedule();
  }

  async finish(text, state = 'completed', meta = {}) {
    if (this.closed) return null;
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    // A turn that ends without new text keeps whatever the live card already
    // shows; do not replace it with the placeholder.
    const value = String(text || '').trim() || this.lastText;
    if (this.messageId) {
      this.lastText = value;
      this.card = this.cardFor(value, state, meta);
      try { await this.updateCard(this.messageId, this.card); } catch {}
    }
    return this.rest;
  }

  pause() {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this.dirty && !this.closed) this.schedule();
  }
}

// Native CardKit streaming. Unlike FeishuStreamCard, this sends a card entity
// once and then updates a single markdown element. Feishu renders the appended
// text as it arrives instead of replacing the whole card every second.
class FeishuNativeStreamCard {
  constructor({ createCard, sendCard, updateContent, finishCard, intervalMs = DEFAULT_INTERVAL,
    now = Date.now, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
    maxText = MAX_CARD_TEXT, onFallback = () => {} }) {
    Object.assign(this, { createCard, sendCard, updateContent, finishCard, intervalMs, now,
      setTimeoutImpl, clearTimeoutImpl, maxText, onFallback });
    this.cardId = '';
    this.messageId = '';
    this.lastText = '';
    this.lastMetaKey = '';
    this.lastSentAt = 0;
    this.sequence = 0;
    this.timer = null;
    this.writing = false;
    this.dirty = false;
    this.closed = false;
    this.failed = false;
    this.paused = false;
    this.meta = {};
  }

  async start(chatId, text = '', meta = {}) {
    try {
      this.meta = meta;
      const cardId = await this.createCard(streamingCard(text, 'running', { ...meta, summary: String(text || '').slice(0, 80) }));
      if (!cardId) throw new Error('CardKit returned no card_id');
      this.cardId = cardId;
      this.messageId = await this.sendCard(chatId, cardId);
      this.lastText = String(text || '');
      this.lastMetaKey = metaKey(meta);
      this.lastSentAt = this.now();
      return this.messageId;
    } catch (error) {
      this.failed = true;
      this.onFallback(error);
      return '';
    }
  }

  update(text, meta = {}) {
    if (this.closed || this.failed) return;
    const value = String(text || '');
    const key = metaKey(meta);
    if (value === this.lastText && key === this.lastMetaKey) return;
    this.lastText = value;
    this.lastMetaKey = key;
    this.meta = meta;
    this.dirty = true;
    if (!this.paused) this.schedule();
  }

  schedule() {
    if (!this.cardId || this.closed || this.timer) return;
    const wait = Math.max(0, this.intervalMs - (this.now() - this.lastSentAt));
    this.timer = this.setTimeoutImpl(() => {
      this.timer = null;
      void this.flush();
    }, wait);
    this.timer?.unref?.();
  }

  async flush() {
    if (!this.cardId || this.closed || this.paused || this.writing || !this.dirty) return;
    this.dirty = false;
    this.writing = true;
    const value = this.closedText();
    try {
      this.inflight = this.updateContent(this.cardId, STREAM_ELEMENT_ID, value, ++this.sequence);
      await this.inflight;
    } catch (error) {
      // A failed CardKit update must not leave the user with a placeholder
      // card. Stop further writes and let the channel deliver the answer as
      // text instead.
      this.failed = true;
      this.onFallback(error);
    } finally {
      this.writing = false;
      this.inflight = null;
      this.lastSentAt = this.now();
    }
    if (this.dirty && !this.failed) this.schedule();
  }

  closedText() {
    return composeBody(this.lastText, 'running', { ...this.meta, limit: this.maxText }).text;
  }

  async finish(text, state = 'completed', meta = {}) {
    if (this.closed) return null;
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    const value = String(text || '').trim() || this.lastText;
    const composed = composeBody(value, state, { ...meta, limit: this.maxText });
    const overflow = composed.rest;
    if (!this.cardId || this.failed) return overflow || (this.failed ? value : '');
    try {
      // A throttled update may still be in flight. Feishu requires sequence
      // order, so wait before sending the terminal content and settings.
      if (this.inflight) await this.inflight;
      await this.updateContent(this.cardId, STREAM_ELEMENT_ID, composed.text, ++this.sequence);
      await this.finishCard(this.cardId, ++this.sequence, value.slice(0, 80));
    } catch (error) {
      this.failed = true;
      this.onFallback(error);
      return value;
    }
    return overflow;
  }

  pause() {
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = null;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this.dirty && !this.closed && !this.failed) this.schedule();
  }
}

module.exports = { FeishuStreamCard, FeishuNativeStreamCard, streamingCard, MAX_CARD_TEXT, STREAM_ELEMENT_ID };
