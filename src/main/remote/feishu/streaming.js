'use strict';

// One rolling card per Feishu turn. The card is created immediately, updated
// only when the visible text grows, and never more than once per interval.
// Feishu's card update endpoint accepts full card JSON and rejects concurrent
// writes, so updates are serialized and skipped while a write is in flight.
const DEFAULT_INTERVAL = 1100;
const MAX_CARD_TEXT = 18_000;
const STREAM_ELEMENT_ID = 'camellia_answer';

function streamingCard(text, state = 'running') {
  const body = String(text || '').trim() || '正在准备…';
  const trimmed = body.length > MAX_CARD_TEXT ? body.slice(0, MAX_CARD_TEXT) : body;
  return {
    schema: '2.0',
    config: {
      streaming_mode: state === 'running',
      update_multi: true,
      summary: { content: trimmed.slice(0, 80) },
      ...(state === 'running' ? { streaming_config: {
        print_frequency_ms: { default: 70 },
        print_step: { default: 1 },
        print_strategy: 'fast',
      } } : {}),
    },
    body: {
      elements: [
        { tag: 'markdown', element_id: STREAM_ELEMENT_ID, content: trimmed },
        { tag: 'markdown', content: state === 'running' ? '正在处理…' : state === 'error' ? '处理失败' : '已完成' },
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
    this.lastSentAt = 0;
    this.timer = null;
    this.writing = false;
    this.inflight = null;
    this.dirty = false;
    this.closed = false;
    this.paused = false;
  }

  cardFor(text, state = 'running') {
    const status = state === 'running' ? '正在处理' : state;
    const body = String(text || '').trim() || '正在准备…';
    const trimmed = body.length > MAX_CARD_TEXT ? body.slice(0, MAX_CARD_TEXT) : body;
    return {
      config: { wide_screen_mode: true },
      header: { template: state === 'running' ? 'blue' : state === 'error' ? 'red' : 'green',
        title: { tag: 'plain_text', content: 'Camellia' } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: trimmed } },
        { tag: 'note', elements: [{ tag: 'plain_text', content: status }] },
      ],
    };
  }

  async start(chatId, text = '') {
    this.card = this.cardFor(text);
    const result = await this.sendCard(chatId, this.card);
    this.messageId = result?.data?.message_id || result?.message_id || '';
    this.lastText = String(text || '');
    this.lastSentAt = this.now();
    return this.messageId;
  }

  update(text) {
    if (this.closed) return;
    const value = String(text || '');
    if (this.paused) {
      if (value !== this.lastText) { this.lastText = value; this.dirty = true; }
      return;
    }
    if (value === this.lastText) return;
    this.lastText = value;
    this.dirty = true;
    this.schedule();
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
    this.card = this.cardFor(this.lastText);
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

  async finish(text, state = 'completed') {
    if (this.closed) return null;
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    // A turn that ends without new text keeps whatever the live card already
    // shows; do not replace it with the placeholder.
    const value = String(text || '').trim() || this.lastText;
    const overflow = value.length > MAX_CARD_TEXT ? value.slice(MAX_CARD_TEXT) : '';
    if (this.messageId) {
      this.lastText = value;
      this.card = this.cardFor(value, state);
      try { await this.updateCard(this.messageId, this.card); } catch {}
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
    this.lastSentAt = 0;
    this.sequence = 0;
    this.timer = null;
    this.writing = false;
    this.dirty = false;
    this.closed = false;
    this.failed = false;
    this.paused = false;
  }

  async start(chatId, text = '') {
    try {
      const cardId = await this.createCard(streamingCard(text));
      if (!cardId) throw new Error('CardKit returned no card_id');
      this.cardId = cardId;
      this.messageId = await this.sendCard(chatId, cardId);
      this.lastText = String(text || '');
      this.lastSentAt = this.now();
      return this.messageId;
    } catch (error) {
      this.failed = true;
      this.onFallback(error);
      return '';
    }
  }

  update(text) {
    if (this.closed || this.failed) return;
    const value = String(text || '');
    if (this.paused) {
      if (value !== this.lastText) { this.lastText = value; this.dirty = true; }
      return;
    }
    if (value === this.lastText) return;
    this.lastText = value;
    this.dirty = true;
    this.schedule();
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
    const value = this.lastText.trim() || '正在准备…';
    return value.length > this.maxText ? value.slice(0, this.maxText) : value;
  }

  async finish(text, state = 'completed') {
    if (this.closed) return null;
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    const value = String(text || '').trim() || this.lastText;
    const overflow = value.length > this.maxText ? value.slice(this.maxText) : '';
    if (!this.cardId || this.failed) return overflow || (this.failed ? value : '');
    try {
      // A throttled update may still be in flight. Feishu requires sequence
      // order, so wait before sending the terminal content and settings.
      if (this.inflight) await this.inflight;
      await this.updateContent(this.cardId, STREAM_ELEMENT_ID, value.slice(0, this.maxText), ++this.sequence);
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
