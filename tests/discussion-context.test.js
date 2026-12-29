'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { prepareTextInput } = require('../src/engines/discussions/context');
const { DiscussionSummaryStore } = require('../src/engines/discussions/summary-store');
const { removeTree } = require('./test-fs.cjs');
function fixture() {
  const delivery = { id: 'delivery', participantId: 'a', generation: 1, runtimeId: 'runtime', requestId: 'request', inputThroughSeq: 3, profile: { contextWindow: 32000 } };
  const state = { participants: [{ id: 'a', name: 'Reviewer', session: { generation: 1, coveredThroughSeq: 1, nativeId: 'native', nativeOwnMessageIds: ['own'] } }],
    requests: [{ id: 'request', messageId: 'question' }], deliveries: [], messages: [
      { id: 'old', seq: 1, role: 'user', text: 'Already covered' },
      { id: 'peer', seq: 2, role: 'assistant', speakerId: 'b', speakerName: 'Peer', text: 'Useful evidence' },
      { id: 'question', seq: 3, role: 'user', text: 'Unique current question' },
      { id: 'future', seq: 4, role: 'user', text: 'Must not leak future' },
    ] };
  return { state, delivery };
}
test('text context preserves attribution, emits current request once and excludes future and covered messages', () => {
  const { state, delivery } = fixture(), plan = prepareTextInput(state, delivery);
  assert.match(plan.prompt, /Useful evidence/); assert.match(plan.prompt, /"speaker":"Peer"/);
  assert.ok(!plan.prompt.includes('Already covered')); assert.ok(!plan.prompt.includes('Must not leak future'));
  assert.equal(plan.prompt.split('Unique current question').length, 2); assert.equal(plan.inputThroughSeq, 3);
});
test('a fresh member receives earlier history and budget overflow or missing capacity does not silently truncate', () => {
  const { state, delivery } = fixture(); state.participants[0].session.coveredThroughSeq = 0; state.participants[0].session.nativeId = null;
  assert.match(prepareTextInput(state, delivery).prompt, /Already covered/);
  delivery.profile.contextWindow = 1024; state.messages[1].text = '中文'.repeat(1000);
  assert.throws(() => prepareTextInput(state, delivery), error => error.code === 'DISCUSSION_CONTEXT_FULL');
  delivery.profile.contextWindow = 0;
  assert.throws(() => prepareTextInput(state, delivery), error => error.code === 'DISCUSSION_CONTEXT_UNKNOWN');
  assert.throws(() => prepareTextInput(state, delivery, { aborted: true }), { name: 'AbortError' });
});

test('identity guidance comes only from this delivery snapshot and counts toward context budget', () => {
  const { state, delivery } = fixture();
  state.participants[0].identityPrompt = 'A later edit that must not affect the snapshot';
  state.participants.push({ id: 'b', identityPrompt: 'Private peer identity' });
  delivery.identityPrompt = 'You are a scientist. Explain uncertainty.';
  const prompt = prepareTextInput(state, delivery).prompt;
  assert.match(prompt, /User-defined identity guidance for you: "You are a scientist\. Explain uncertainty\."/);
  assert.ok(!prompt.includes('A later edit')); assert.ok(!prompt.includes('Private peer identity'));
  delivery.identityPrompt = '';
  assert.ok(!prepareTextInput(state, delivery).prompt.includes('User-defined identity guidance for you:'));
  delivery.profile.contextWindow = 2048; delivery.identityPrompt = '证据'.repeat(1000);
  assert.throws(() => prepareTextInput(state, delivery), error => error.code === 'DISCUSSION_CONTEXT_FULL');
});

test('Chinese public history and prior native turns use token estimates instead of UTF-8 byte counts', () => {
  const { state, delivery } = fixture();
  delivery.profile.contextWindow = 32768;
  state.messages[0] = { id: 'old', seq: 1, role: 'assistant', speakerId: 'a', speakerName: 'Reviewer', text: '既往回答'.repeat(250) };
  state.messages[1].text = '临床讨论'.repeat(1500);
  state.deliveries.push({ id: 'prior', runtimeId: delivery.runtimeId, status: 'completed', resultId: 'old',
    inputPlan: { prompt: '既往信息'.repeat(1500) } });
  const plan = prepareTextInput(state, delivery);
  assert.ok(plan.prompt.includes(state.messages[1].text), 'The complete peer reply fits without truncation');
  assert.ok(plan.prompt.includes('Unique current question'));
  state.messages[1].text = '临床讨论'.repeat(10000);
  assert.throws(() => prepareTextInput(state, delivery), error => error.code === 'DISCUSSION_CONTEXT_FULL',
    'Genuinely over-budget history is still rejected');
});

test('only a Google subscription discussion member gets the Antigravity single-message byte cap', () => {
  const { state, delivery } = fixture();
  delivery.profile = { engine: 'antigravity', connection: 'subscription', contextWindow: 250000 };
  state.messages[1].text = '讨论'.repeat(30000);
  assert.throws(() => prepareTextInput(state, delivery), { code: 'DISCUSSION_CONTEXT_FULL', message: /172,800-byte UTF-8 limit/ });
  delivery.profile.connection = 'api';
  assert.ok(prepareTextInput(state, delivery).prompt.includes(state.messages[1].text));
  delivery.profile.engine = 'codex';
  delivery.profile.connection = 'subscription';
  assert.ok(prepareTextInput(state, delivery).prompt.includes(state.messages[1].text));
});

test('last_agent keeps only the latest attributed reply and records the selected context', () => {
  const { state, delivery } = fixture();
  delivery.contextMode = 'last_agent';
  state.messages = [
    { id: 'old', seq: 1, role: 'user', speakerId: null, requestId: 'older', text: 'Already covered' },
    { id: 'older-reply', seq: 2, role: 'assistant', speakerId: 'b', speakerName: 'Peer', requestId: 'older', text: 'Older reply' },
    { id: 'latest-reply', seq: 3, role: 'assistant', speakerId: 'b', speakerName: 'Peer', requestId: 'older', text: 'Latest reply' },
    { id: 'question', seq: 4, role: 'user', speakerId: null, requestId: 'request', text: 'Unique current question' },
    { id: 'future', seq: 5, role: 'user', speakerId: null, requestId: 'future', text: 'Must not leak future' },
  ];
  delivery.inputThroughSeq = 4;
  const plan = prepareTextInput(state, delivery);
  assert.match(plan.prompt, /Latest reply/); assert.ok(!plan.prompt.includes('Older reply'));
  assert.deepEqual(plan.context, { mode: 'last_agent', retainedMessageCount: 1, omittedMessageCount: 1 });
});

test('custom context bounds the recent window and preserves the active request chain', () => {
  const { state, delivery } = fixture();
  delivery.contextMode = 'custom';
  state.messages[0].requestId = 'older'; state.messages[1].requestId = 'request';
  state.messages.splice(1, 0, { id: 'older-assistant', seq: 2, role: 'assistant', speakerId: 'b', speakerName: 'Peer', requestId: 'older', text: 'Unrelated reply' });
  state.messages[2].seq = 3; state.messages[3].seq = 4; state.messages[4].seq = 5; delivery.inputThroughSeq = 4;
  const plan = prepareTextInput(state, delivery, null, {}, { recentMessages: 1 });
  assert.match(plan.prompt, /Useful evidence/); assert.ok(!plan.prompt.includes('Unrelated reply'));
  assert.deepEqual(plan.context, { mode: 'custom', retainedMessageCount: 1, omittedMessageCount: 1 });
});

test('a saved summary replaces covered history with summary plus later verbatim messages', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-summary-context-'));
  t.after(() => removeTree(dir));
  const { state, delivery } = fixture();
  state.id = randomUUID(); state.seq = 5;
  const runtimeId = randomUUID(); delivery.runtimeId = runtimeId;
  const participant = state.participants[0]; participant.session.runtimeId = runtimeId; participant.session.summaryRef = null;
  const store = new DiscussionSummaryStore(dir);
  const saved = store.save(state, participant, { throughSeq: 2, text: 'Earlier decision and unresolved question' });
  participant.session.summaryRef = saved.ref;
  state.messages[1].text = 'Covered evidence';
  state.messages.splice(2, 0, { id: 'tail', seq: 3, role: 'assistant', speakerId: 'b', speakerName: 'Peer', requestId: 'tail', text: 'Verbatim tail' });
  state.messages.find(m => m.id === 'question').seq = 4;
  state.messages.find(m => m.id === 'future').seq = 5;
  delivery.inputThroughSeq = 4;
  const plan = prepareTextInput(state, delivery, null, {}, { summaryStore: new DiscussionSummaryStore(dir) });
  assert.match(plan.prompt, /Earlier decision and unresolved question/);
  assert.match(plan.prompt, /Verbatim tail/); assert.ok(!plan.prompt.includes('Covered evidence'));
  assert.equal(plan.context.summaryThroughSeq, 2);
});

test('a summary covering messages newer than the delivery snapshot is not used', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-summary-boundary-'));
  t.after(() => removeTree(dir));
  const { state, delivery } = fixture();
  state.id = randomUUID(); state.seq = 4;
  const runtimeId = randomUUID(); delivery.runtimeId = runtimeId;
  const participant = state.participants[0]; participant.session.runtimeId = runtimeId; participant.session.summaryRef = null;
  const saved = new DiscussionSummaryStore(dir).save(state, participant, { throughSeq: 4, text: 'Future-only summary' });
  participant.session.summaryRef = saved.ref;
  const plan = prepareTextInput(state, delivery, null, {}, { summaryStore: new DiscussionSummaryStore(dir) });
  assert.ok(!plan.prompt.includes('Future-only summary'));
  assert.ok(plan.prompt.includes('Unique current question'));
  assert.equal(plan.context.summaryThroughSeq, undefined);
});

test('an over-budget serial full view can explicitly fall back to the latest agent', () => {
  const { state, delivery } = fixture();
  state.requests[0].mode = 'serial';
  delivery.profile.contextWindow = 2048;
  state.messages[1].text = '冗长'.repeat(10000);
  state.messages.splice(2, 0, { id: 'short-latest', seq: 3, role: 'assistant', speakerId: 'b', speakerName: 'Peer', requestId: 'request', text: 'Short latest answer' });
  state.messages[3].seq = 4; state.messages[4].seq = 5; delivery.inputThroughSeq = 4;
  const plan = prepareTextInput(state, delivery);
  assert.match(plan.prompt, /Short latest answer/); assert.ok(!plan.prompt.includes('冗长'));
  assert.equal(plan.context.fallback, 'last_agent');
});

test('a quoted member reply stays verbatim when a summary already covers it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-summary-quote-'));
  t.after(() => removeTree(dir));
  const { state, delivery } = fixture();
  state.id = randomUUID(); state.seq = 4;
  const runtimeId = randomUUID(); delivery.runtimeId = runtimeId;
  const participant = state.participants[0]; participant.session.runtimeId = runtimeId; participant.session.summaryRef = null;
  const store = new DiscussionSummaryStore(dir);
  const saved = store.save(state, participant, { throughSeq: 3, text: 'Summary covered' });
  participant.session.summaryRef = saved.ref;
  delivery.contextMode = 'thread'; delivery.replyToMessageId = 'peer';
  const plan = prepareTextInput(state, delivery, null, {}, { summaryStore: store });
  assert.match(plan.prompt, /Useful evidence/);
  assert.match(plan.prompt, /Summary covered/);
  assert.equal(plan.context.mode, 'thread');
});

test('a quoted member reply scopes context to that reply and the current request', () => {
  const { state, delivery } = fixture();
  delivery.contextMode = 'thread';
  delivery.replyToMessageId = 'peer';
  state.messages[1].text = 'Quoted reply';
  const plan = prepareTextInput(state, delivery);
  assert.match(plan.prompt, /Quoted reply/);
  assert.ok(!plan.prompt.includes('Already covered'));
  assert.equal(plan.context.mode, 'thread');
});
