'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('../../../shared/json-store');

function textContent(content) {
  if (typeof content !== 'string') return '';
  try {
    const parsed = JSON.parse(content);
    return typeof parsed?.text === 'string' ? parsed.text.trim() : '';
  } catch {
    return '';
  }
}

// Feishu `post` messages have locale keys that each contain paragraph rows.
// Flatten every supported text element in display order and keep image keys as
// media. Only JSON from the platform is interpreted; the resulting text is
// still untrusted model input.
function inlineText(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.tag === 'img') return '';
  if (block.tag === 'a' && typeof block.href === 'string' && typeof block.text === 'string')
    return block.text + ' (' + block.href + ')';
  if (typeof block.text === 'string') return block.text;
  if (Array.isArray(block.content)) return block.content.map(inlineText).join('');
  return '';
}

function postContent(content) {
  const paragraphs = [];
  const media = [];
  const collect = block => {
    if (!block || typeof block !== 'object') return;
    if (block.tag === 'img' && typeof block.image_key === 'string')
      media.push({ kind: 'image', key: block.image_key, name: block.file_name || 'image' });
    if (Array.isArray(block.content)) for (const child of block.content) collect(child);
  };
  for (const body of Object.values(content || {})) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.content)) continue;
    const lines = body.content.map(line => (Array.isArray(line) ? line : [line]).map(inlineText).join('').trim());
    for (const line of body.content) for (const block of (Array.isArray(line) ? line : [line])) collect(block);
    if (lines.some(Boolean) || media.length) return { text: lines.filter(Boolean).join('\n'), media };
  }
  return { text: '', media };
}

function stripMentions(text, mentions = []) {
  let value = String(text || '');
  for (const mention of mentions) {
    if (!mention?.key) continue;
    value = value.split(mention.key).join('');
  }
  return value.trim();
}

function messageEvent(data) {
  const sender = data?.sender || {};
  const message = data?.message || {};
  if (!message.message_id || !message.chat_id || !message.chat_type) return null;
  const openId = sender.sender_id?.open_id || '';
  if (!openId) return null;
  let content = {};
  try { content = JSON.parse(message.content || '{}'); } catch {}
  const media = [];
  let text = '';
  if (message.message_type === 'post') {
    const post = postContent(content);
    text = post.text;
    media.push(...post.media);
  } else text = textContent(message.content);
  if (message.message_type === 'image' && typeof content.image_key === 'string')
    media.push({ kind: 'image', key: content.image_key, name: 'image' });
  if (message.message_type === 'file' && typeof content.file_key === 'string')
    media.push({ kind: 'file', key: content.file_key, name: content.file_name || 'file' });
  if (message.message_type === 'media' && typeof content.file_key === 'string')
    media.push({ kind: 'video', key: content.file_key, name: content.file_name || 'video.mp4' });
  if (message.message_type === 'audio' && typeof content.file_key === 'string')
    media.push({ kind: 'file', key: content.file_key, name: content.file_name || 'audio' });
  return {
    kind: 'message',
    eventId: String(data.event_id || message.message_id),
    messageId: String(message.message_id),
    chatId: String(message.chat_id),
    chatType: String(message.chat_type),
    senderOpenId: String(openId),
    messageType: String(message.message_type || ''),
    text: stripMentions(text, message.mentions),
    media,
    raw: data,
  };
}

function cardEvent(data) {
  let value = data?.action?.value;
  if (!value && typeof data?.action_value === 'string') {
    try { value = JSON.parse(data.action_value); } catch { value = null; }
  }
  if (!value && data?.action_value && typeof data.action_value === 'object') value = data.action_value;
  const menuAction = typeof value?.camelliaMenu === 'string' ? value.camelliaMenu : '';
  const actionId = typeof value?.camelliaAction === 'string' ? value.camelliaAction
    : typeof value?.camelliaApproval === 'string' ? value.camelliaApproval
      : typeof value?.camelliaQuestion === 'string' ? value.camelliaQuestion : '';
  const artifactChoice = typeof value?.camelliaArtifact === 'string' ? value.camelliaArtifact : '';
  const openId = data?.operator?.open_id || data?.operator_id || '';
  const chatId = data?.context?.open_chat_id || data?.open_chat_id || data?.chat_id || '';
  if ((!actionId && !menuAction && !artifactChoice) || !openId || !chatId) return null;
  return { kind: 'card', eventId: 'card:' + (data.event_id || data.token || randomUUID()), actionId,
    menuAction, artifactChoice, requestId: data?.action?.value?.requestId || '',
    messageId: data.context?.open_message_id || data.open_message_id || data.message_id || '', chatId,
    senderOpenId: openId, raw: data };
}

function menuEvent(data) {
  const eventKey = typeof data?.event_key === 'string' ? data.event_key
    : typeof data?.event?.event_key === 'string' ? data.event.event_key : '';
  const openId = data?.operator?.operator_id?.open_id || data?.operator_open_id
    || data?.operator_id || '';
  const chatId = data?.chat_id || data?.context?.open_chat_id || '';
  if (!eventKey || !openId) return null;
  return { kind: 'menu', eventId: 'menu:' + (data.event_id || randomUUID()),
    menuAction: eventKey, chatId, senderOpenId: openId, raw: data };
}

class FeishuEventLedger {
  constructor({ file = null, limit = 4000, now = Date.now, maxAge = 7 * 86400_000, onError = () => {} } = {}) {
    Object.assign(this, { file, limit, now, maxAge, onError });
    this.entries = new Map();
    if (!file) return;
    try {
      const stored = readJson(file, { version: 1, entries: {} });
      if (!stored || stored.version !== 1 || !stored.entries || typeof stored.entries !== 'object' || Array.isArray(stored.entries))
        throw new Error('Invalid Feishu event ledger');
      for (const [key, at] of Object.entries(stored.entries))
        if (/^[a-f0-9]{64}$/.test(key) && Number.isSafeInteger(at) && at >= this.now() - maxAge)
          this.entries.set(key, at);
      this.prune();
    } catch (error) {
      this.onError(error);
    }
  }

  key(value) { return createHash('sha256').update(String(value)).digest('hex'); }

  prune() {
    const cutoff = this.now() - this.maxAge;
    for (const [key, at] of this.entries) if (at < cutoff) this.entries.delete(key);
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
  }

  save() {
    if (!this.file) return;
    writeJson(this.file, { version: 1, entries: Object.fromEntries(this.entries) });
  }

  // Mark before dispatch so a duplicate cannot start a second engine turn.
  claim(key) {
    if (!key) return false;
    this.prune();
    const hashed = this.key(key);
    if (this.entries.has(hashed)) return false;
    this.entries.set(hashed, this.now());
    while (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value);
    try { this.save(); } catch (error) { this.onError(error); }
    return true;
  }
  clear() { this.entries.clear(); try { this.save(); } catch (error) { this.onError(error); } }
}

module.exports = { messageEvent, cardEvent, menuEvent, FeishuEventLedger, textContent, postContent, stripMentions };
