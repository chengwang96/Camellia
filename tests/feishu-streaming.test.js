'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { FeishuStreamCard, FeishuNativeStreamCard, streamingCard, MAX_CARD_TEXT } = require('../src/main/remote/feishu/streaming');

function harness({ intervalMs = 0 } = {}) {
  let now = 1000;
  const sent = [], patched = [];
  const stream = new FeishuStreamCard({
    intervalMs,
    now: () => now,
    setTimeoutImpl: (fn, ms) => { const timer = setTimeout(fn, ms); timers.push(timer); return timer; },
    clearTimeoutImpl: clearTimeout,
    sendCard: async (chatId, card) => { sent.push({ chatId, card }); return { data: { message_id: 'om_stream' } }; },
    updateCard: async (messageId, card) => { patched.push({ messageId, card }); },
  });
  const timers = [];
  return { stream, sent, patched, advance: ms => { now += ms; }, timers };
}

test('stream card creates once, throttles growth, and finishes in place', async () => {
  const h = harness();
  await h.stream.start('oc_chat', 'first');
  await new Promise(resolve => setTimeout(resolve, 5));
  h.stream.update('first');
  h.stream.update('first second');
  await new Promise(resolve => setTimeout(resolve, 20));
  await h.stream.finish('first second complete');
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].card.elements[0].text.content, 'first');
  assert.ok(h.patched.length >= 1);
  assert.equal(h.patched.at(-1).messageId, 'om_stream');
  assert.equal(h.patched.at(-1).card.elements[0].text.content, 'first second complete');
  assert.match(h.patched.at(-1).card.elements[1].elements[0].content, /完成|completed/i);
});

test('stream card caps very long text and does not send after close', async () => {
  const h = harness({ intervalMs: 100000 });
  await h.stream.start('oc_chat', 'short');
  h.stream.update('x'.repeat(30_000));
  await h.stream.finish('done');
  h.stream.update('ignored');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.sent.length, 1);
  assert.ok(h.patched.at(-1).card.elements[0].text.content.length <= MAX_CARD_TEXT);
  assert.equal(h.patched.at(-1).card.elements[0].text.content, 'done');
});

test('stream card returns the overflow after the capped card text', async () => {
  const h = harness({ intervalMs: 100000 });
  const text = 'a'.repeat(MAX_CARD_TEXT) + 'CONTINUED';
  await h.stream.start('oc_chat', 'short');
  const overflow = await h.stream.finish(text);
  assert.equal(overflow, 'CONTINUED');
  assert.equal(h.patched.at(-1).card.elements[0].text.content.length, MAX_CARD_TEXT);
  assert.equal(h.patched.at(-1).card.elements[0].text.content, 'a'.repeat(MAX_CARD_TEXT));
});

test('stream card carries the conversation title and the progress line', async () => {
  const h = harness({ intervalMs: 0 });
  await h.stream.start('oc_chat', 'first', { title: '发布前检查', progress: '正在执行 · Bash · 已 12 秒' });
  assert.equal(h.sent[0].card.header.title.content, '发布前检查');
  assert.equal(h.sent[0].card.elements[1].elements[0].content, '正在执行 · Bash · 已 12 秒');
  h.stream.update('first second', { title: '发布前检查', progress: '正在生成回复 · 已 20 秒' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(h.patched.at(-1).card.elements[1].elements[0].content, '正在生成回复 · 已 20 秒');
  await h.stream.finish('first second done', 'completed', { title: '发布前检查', progress: '已完成 · 21 秒' });
  assert.equal(h.patched.at(-1).card.header.title.content, '发布前检查');
  assert.equal(h.patched.at(-1).card.elements[1].elements[0].content, '已完成 · 21 秒');
});

test('progress-only changes still update a card whose answer has not grown', async () => {
  const h = harness({ intervalMs: 0 });
  await h.stream.start('oc_chat', 'same text', { progress: '正在执行 · Read' });
  h.stream.update('same text', { progress: '正在生成回复' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(h.patched.length >= 1);
  assert.equal(h.patched.at(-1).card.elements[1].elements[0].content, '正在生成回复');
});

test('native stream cards create one card entity, send it once, and use increasing sequences', async () => {
  let now = 1000;
  const created = [], sent = [], updates = [], finished = [];
  const stream = new FeishuNativeStreamCard({
    intervalMs: 0,
    now: () => now,
    setTimeoutImpl: (fn, ms) => setTimeout(fn, ms),
    clearTimeoutImpl: clearTimeout,
    createCard: async card => { created.push(card); return 'card_1'; },
    sendCard: async (chatId, cardId) => { sent.push({ chatId, cardId }); return 'om_native'; },
    updateContent: async (...args) => { updates.push(args); },
    finishCard: async (...args) => { finished.push(args); },
  });
  await stream.start('oc_chat', 'first');
  await new Promise(resolve => setTimeout(resolve, 5));
  stream.update('first second');
  await new Promise(resolve => setTimeout(resolve, 20));
  const overflow = await stream.finish('first second complete');
  assert.equal(overflow, '');
  assert.equal(created.length, 1);
  assert.equal(created[0].schema, '2.0');
  assert.equal(created[0].config.streaming_mode, true);
  assert.equal(created[0].body.elements[0].element_id, 'camellia_answer');
  assert.deepEqual(sent, [{ chatId: 'oc_chat', cardId: 'card_1' }]);
  assert.ok(updates.length >= 2);
  assert.deepEqual(updates.map(update => update[3]), [1, 2]);
  assert.deepEqual(finished, [['card_1', 3, 'first second complete']]);
  assert.equal(streamingCard('', 'completed').config.streaming_mode, false);
});

test('native stream falls back to text when the final CardKit update fails', async () => {
  let failure = false;
  const stream = new FeishuNativeStreamCard({
    intervalMs: 0,
    now: () => 1000,
    setTimeoutImpl: (fn, ms) => setTimeout(fn, ms),
    clearTimeoutImpl: clearTimeout,
    createCard: async () => 'card_1',
    sendCard: async () => 'om_native',
    updateContent: async () => { if (failure) throw new Error('CardKit unavailable'); },
    finishCard: async () => {},
  });
  await stream.start('oc_chat', 'first');
  failure = true;
  stream.update('final answer');
  const fallback = await stream.finish('final answer');
  assert.equal(fallback, 'final answer');
  assert.equal(stream.failed, true);
});

test('native stream reports a fallback when card creation is unavailable', async () => {
  let fallbackError = null;
  const stream = new FeishuNativeStreamCard({
    createCard: async () => { throw new Error('permission denied'); },
    sendCard: async () => 'never',
    updateContent: async () => {},
    finishCard: async () => {},
    onFallback: error => { fallbackError = error; },
  });
  assert.equal(await stream.start('oc_chat', 'first'), '');
  assert.equal(stream.failed, true);
  assert.match(fallbackError.message, /permission denied/);
});

test('native stream waits for an in-flight update before finalizing', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const stream = new FeishuNativeStreamCard({
    intervalMs: 0,
    now: () => 1000,
    setTimeoutImpl: (fn, ms) => setTimeout(fn, ms),
    clearTimeoutImpl: clearTimeout,
    createCard: async () => 'card_1',
    sendCard: async () => 'om_native',
    updateContent: async (cardId, elementId, content, sequence) => {
      calls.push({ kind: 'content', content, sequence });
      if (sequence === 1) await gate;
    },
    finishCard: async (cardId, sequence) => { calls.push({ kind: 'finish', sequence }); },
  });
  await stream.start('oc_chat', 'first');
  stream.update('first second');
  for (let index = 0; index < 20 && calls.length === 0; index++) await new Promise(resolve => setTimeout(resolve, 1));
  assert.deepEqual(calls.map(call => call.sequence), [1]);
  const finished = stream.finish('first second done');
  release();
  assert.equal(await finished, '');
  assert.deepEqual(calls.map(call => call.sequence), [1, 2, 3]);
  assert.equal(calls[1].content, 'first second done');
  assert.equal(calls[2].kind, 'finish');
});

test('legacy stream card pauses updates and resumes with the latest text', async () => {
  const h = harness({ intervalMs: 0 });
  await h.stream.start('oc_chat', 'first');
  h.stream.pause();
  h.stream.update('while paused');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.patched.length, 0);
  h.stream.resume();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(h.patched.at(-1).card.elements[0].text.content, 'while paused');
});

test('native stream card pauses updates and resumes with the latest text', async () => {
  const updates = [];
  const stream = new FeishuNativeStreamCard({
    intervalMs: 0, now: () => 1000,
    setTimeoutImpl: (fn, ms) => setTimeout(fn, ms), clearTimeoutImpl: clearTimeout,
    createCard: async () => 'card_1', sendCard: async () => 'om_native',
    updateContent: async (...args) => { updates.push(args); }, finishCard: async () => {},
  });
  await stream.start('oc_chat', 'first');
  stream.pause();
  stream.update('while paused');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.length, 0);
  stream.resume();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.at(-1)[2], 'while paused');
});

test('a live conversation event wakes its watcher without waiting for the polling interval', async () => {
  const { FeishuChannel } = require('../src/main/remote/feishu');
  const channel = Object.create(FeishuChannel.prototype);
  channel.closed = false;
  channel.watchers = new Map();
  const watcher = { timer: setTimeout(() => {}, 60_000), finish: null };
  const conversationId = 'conversation-1';
  channel.watchers.set(conversationId, watcher);
  let woken = 0;
  let timerAtCall = 'unset';
  // The timer slot must be cleared before finish runs, so a watcher can
  // reschedule itself from inside its own tick.
  watcher.finish = async () => { woken++; timerAtCall = watcher.timer; };
  channel.streamUpdate(conversationId);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(woken, 1);
  assert.equal(timerAtCall, null);
  clearTimeout(watcher.timer);
});
