'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { translate } = require('../src/shared/i18n');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/chat.js'), 'utf8');
const forkSource = source.slice(source.indexOf('  async function forkSession(s)'), source.indexOf('  async function openHistorySession(id'));
const forkReplySource = source.slice(source.indexOf('  async function forkFromReply(message'),
  source.indexOf('  function updateConversationLocation()'));

function fixture(overrides = {}) {
  const calls = [];
  const state = {
    sharedChat: true, pendingForkId: null, loadingSession: false,
    context: { sessionId: 'source', workspaceId: 'workspace' },
    input: { disabled: false, focus() { calls.push('focus'); } },
    window: { CamelliaI18n: { ready: Promise.resolve(), t: text => translate(text, 'zh-CN') } },
    conversationBusy: () => false,
    canChangeContext: () => true,
    updateConversationControls() {}, updateSendEnabled() {}, updateMessageForks() {},
    sidebar: {
      workspaces: [{ id: 'workspace', collapsed: true }],
      updateLabel() {}, async load() { calls.push('list'); },
    },
    chatApi: {
      async forkSession(payload) {
        calls.push(['fork', payload.sessionId, payload.title, payload.userSeq, payload.assistantSeq]);
        return { ok: true, sessionId: 'fork' };
      },
      async metaOp(payload) { calls.push(['expand', payload.workspaceId]); return { ok: true }; },
    },
    async openHistorySession(id) {
      assert.equal(state.loadingSession, false);
      calls.push(['open', id]);
      state.context.sessionId = id;
      return true;
    },
    setStatus(text) { state.status = text; },
    ...overrides,
  };
  vm.createContext(state);
  vm.runInContext(forkSource, state);
  return { state, calls };
}

test('fork click creates, lists and opens a named branch without waiting for a message', async () => {
  const { state, calls } = fixture();
  await state.forkSession({ id: 'source', title: 'Research' });
  assert.deepEqual(calls.map(call => Array.isArray(call) ? call.slice(0, 3) : call),
    [['fork', 'source', '分叉 · Research'], ['expand', 'workspace'], 'list', ['open', 'fork'], 'focus']);
  assert.equal(state.context.sessionId, 'fork');
  assert.equal(state.pendingForkId, null);
  assert.equal(state.loadingSession, false);
  assert.equal(state.input.disabled, false);
  assert.match(state.status, /Rename/);
});

test('failed fork keeps the original session and unlocks the composer', async () => {
  for (const forkSession of [async () => ({ ok: false, error: 'Fork failed' }), async () => { throw new Error('Fork failed'); }]) {
    const { state, calls } = fixture({ chatApi: { forkSession } });
    await state.forkSession({ id: 'source', title: 'Research' });
    assert.deepEqual(calls, []);
    assert.equal(state.context.sessionId, 'source');
    assert.equal(state.pendingForkId, null);
    assert.equal(state.loadingSession, false);
    assert.equal(state.input.disabled, false);
    assert.match(state.status, /Fork failed/);
  }
});

test('fork prefixes use the loaded language and follow subsequent language changes', async () => {
  let language = 'en', loadLanguage;
  const ready = new Promise(resolve => { loadLanguage = () => { language = 'zh-CN'; resolve(); }; });
  const { state, calls } = fixture({ window: { CamelliaI18n: { ready, t: text => translate(text, language) } } });
  const pending = state.forkSession({ id: 'source', title: 'Research $&' });
  await Promise.resolve();
  assert.equal(calls.some(call => call[0] === 'fork'), false);
  loadLanguage();
  await pending;
  assert.deepEqual(calls.find(call => call[0] === 'fork').slice(0, 3), ['fork', 'source', '分叉 · Research $&']);
  calls.length = 0;
  language = 'en';
  await state.forkSession({ id: 'source', title: 'Research $&' });
  assert.deepEqual(calls.find(call => call[0] === 'fork').slice(0, 3), ['fork', 'source', 'Fork of Research $&']);
});

test('a running source can be forked without opening or stopping it first', async () => {
  const { state, calls } = fixture({ conversationBusy: () => true });
  await state.forkSession({ id: 'source', title: 'Research' });
  assert.equal(calls.some(call => call[0] === 'fork'), true);
  assert.deepEqual(calls.filter(call => call[0] === 'open'), [['open', 'fork']]);
});
test('fork waits for a pending context operation without changing the current conversation', async () => {
  const { state, calls } = fixture({ canChangeContext: () => false });
  await state.forkSession({ id: 'source', title: 'Research' });
  assert.deepEqual(calls, []); assert.equal(state.context.sessionId, 'source');
});

test('a completed reply forks at its own turn boundary', async () => {
  const calls = [];
  const state = {
    pendingForkId: null, loadingSession: false, pendingConversationSends: new Map(),
    forkingFromReply: false,
    context: { sessionId: 'source', workspaceId: 'workspace' },
    input: { disabled: false, focus() {} },
    window: { CamelliaI18n: { ready: Promise.resolve(), t: text => translate(text, 'zh-CN') } },
    running: false, sending: false, switchingEngine: false, historyOpening: false, loadingSession: false,
    $: () => ({ textContent: 'Research', dataset: {} }),
    conversationBusy: () => false, contextBusy: () => false, canChangeContext: () => true,
    updateConversationControls() {}, updateSendEnabled() {}, updateMessageForks() {},
    sidebar: { workspaces: [{ id: 'workspace', collapsed: true }], sessions: [{ id: 'source', title: 'Research' }],
      updateLabel() {}, async load() { calls.push('list'); } },
    chatApi: { async forkSession(payload) {
      calls.push(['fork', payload.sessionId, payload.title, payload.userSeq, payload.assistantSeq]);
      return { ok: true, sessionId: 'fork' };
    }, async metaOp() { calls.push('expand'); return { ok: true }; } },
    async openHistorySession(id) { calls.push(['open', id]); state.context.sessionId = id; return true; },
    setStatus(text) { state.status = text; },
  };
  vm.createContext(state);
  vm.runInContext(forkReplySource, state);
  const turn = { messageData: { userSeq: 4, assistantSeq: 7 }, querySelector: () => null };
  await state.forkFromReply(turn);
  assert.deepEqual(calls.find(call => call[0] === 'fork'), ['fork', 'source', '分叉 · Research', 4, 7]);
  assert.equal(state.context.sessionId, 'fork');
});

test('a reply still streaming cannot fork until it finishes', async () => {
  const calls = [];
  const state = {
    pendingForkId: null, loadingSession: false,
    forkingFromReply: false,
    context: { sessionId: 'source', workspaceId: 'workspace' },
    input: { disabled: false, focus() {} },
    window: { CamelliaI18n: { ready: Promise.resolve(), t: text => translate(text, 'zh-CN') } },
    running: false, sending: false, switchingEngine: false, historyOpening: false,
    $: () => ({ textContent: 'Research', dataset: {} }),
    conversationBusy: () => false, contextBusy: () => false, canChangeContext: () => true,
    updateConversationControls() {}, updateSendEnabled() {},
    sidebar: { workspaces: [], sessions: [], updateLabel() {}, async load() {} },
    chatApi: { async forkSession() { calls.push('fork'); return { ok: true, sessionId: 'fork' }; } },
    async openHistorySession() { calls.push('open'); return true; },
    setStatus(text) { state.status = text; },
  };
  vm.createContext(state);
  vm.runInContext(forkReplySource, state);
  const turn = { messageData: { userSeq: 4, assistantSeq: 7, current: true }, querySelector: () => null };
  await state.forkFromReply(turn);
  assert.deepEqual(calls, []);
  assert.match(state.status, /Wait for this reply/);
});

test('double-clicking a fork control sends only one fork request', async () => {
  let release;
  let forks = 0;
  const state = {
    pendingForkId: null, loadingSession: false, forkingFromReply: false,
    context: { sessionId: 'source', workspaceId: 'workspace' },
    input: { disabled: false, focus() {} },
    window: { CamelliaI18n: { ready: Promise.resolve(), t: text => translate(text, 'zh-CN') } },
    running: false, sending: false, switchingEngine: false, historyOpening: false,
    $: () => ({ textContent: 'Research', dataset: {} }),
    conversationBusy: () => false, contextBusy: () => false, canChangeContext: () => true,
    updateConversationControls() {}, updateSendEnabled() {}, updateMessageForks() {},
    sidebar: { workspaces: [], sessions: [{ id: 'source', title: 'Research' }], updateLabel() {}, async load() {} },
    chatApi: { async forkSession() {
      forks++;
      await new Promise(resolve => { release = resolve; });
      return { ok: true, sessionId: 'fork' };
    } },
    async openHistorySession() { return true; },
    setStatus(text) { state.status = text; },
  };
  vm.createContext(state);
  vm.runInContext(forkReplySource, state);
  const turn = { messageData: { userSeq: 4, assistantSeq: 7 }, querySelector: () => null };
  const first = state.forkFromReply(turn);
  const second = state.forkFromReply(turn);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forks, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(forks, 1);
});

test('opening a forked child preserves the fork confirmation message', async () => {
  let openOptions;
  const calls = [];
  const state = {
    pendingForkId: null, loadingSession: false, forkingFromReply: false,
    context: { sessionId: 'source', workspaceId: 'workspace' },
    input: { disabled: false, focus() {} },
    window: { CamelliaI18n: { ready: Promise.resolve(), t: text => translate(text, 'zh-CN') } },
    running: false, sending: false, switchingEngine: false, historyOpening: false,
    $: () => ({ textContent: 'Research', dataset: {} }),
    conversationBusy: () => false, contextBusy: () => false, canChangeContext: () => true,
    updateConversationControls() {}, updateSendEnabled() {}, updateMessageForks() {},
    sidebar: { workspaces: [], sessions: [{ id: 'source', title: 'Research' }], updateLabel() {}, async load() {} },
    chatApi: { async forkSession(payload) { calls.push(['fork', payload.userSeq, payload.assistantSeq]); return { ok: true, sessionId: 'fork' }; } },
    async openHistorySession(id, options) {
      calls.push(['open', id]); openOptions = options; state.context.sessionId = id; return true;
    },
    setStatus(text) { state.status = text; },
  };
  vm.createContext(state);
  vm.runInContext(forkReplySource, state);
  const turn = { messageData: { userSeq: 4, assistantSeq: 7 }, querySelector: () => null };
  await state.forkFromReply(turn);
  assert.equal(openOptions?.keepStatus, true);
  assert.deepEqual(calls, [['fork', 4, 7], ['open', 'fork']]);
  assert.match(state.status, /Session forked/);
});
