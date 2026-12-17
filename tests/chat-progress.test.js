'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/chat.js'), 'utf8');
const statusSource = source.slice(source.indexOf("  let statusText = '';"), source.indexOf('  // ---------- context usage ring'));
const handoffSource = source.slice(source.indexOf('  function stopHandoffSessionId()'), source.indexOf('  function updateConversationControls()'));
const metricsSource = source.slice(source.indexOf('  function fmtTokens(n) {'), source.indexOf('  function nearBottom() {'));

function harness() {
  const stopButton = { hidden: true };
  const state = {
    context: { sessionId: 'conversation-a' }, handoffSessions: new Map(), manualCompactions: new Set(),
    running: true, runStartedAt: 0, runTimer: null, historyOpening: false,
    pendingConversationSends: new Map(), pendingQuestion: null,
    composerSpeedStats: { decodeMs: 0, decodeTokens: 0 }, speedStepStartedAt: 0, speedFirstTokenAt: 0,
    speedSessionStats: null, conversationTokenTotal: 0,
    ctxTip: null, ctxRing: { hidden: true, dataset: { tip: '' } },
    statusLine: { textContent: '' }, rows: [],
    window: { CamelliaComposerSpeed: require('../src/shared/composer-speed'), CamelliaI18n: { t: text => text } },
    elements: {},
    $: id => {
      if (id === 'ctxRing') return state.ctxRing;
      if (id === 'composerSpeed' || id === 'composerSpeedText' || id === 'composerTokens' || id === 'composerTokensText') {
        state.elements[id] ||= { hidden: false, textContent: '', setAttribute() {} };
        return state.elements[id];
      }
      return stopButton;
    },
    setRunStatus: text => state.rows.push(text),
    compactions: [],
    renderCompactionStatus(value) { if (value) state.compactions.push(value); },
    discardRestoredPendingSend() {},
    setInterval: callback => { state.tick = callback; return 1; },
    clearInterval() {},
    fmtTokens: () => '0',
  };
  state.startSpeedStep = at => { state.speedStepStartedAt = at; state.speedFirstTokenAt = 0; };
  vm.createContext(state);
  vm.runInContext(statusSource + '\n' + handoffSource + '\n' + metricsSource, state);
  state.fmtDuration = () => '5m';
  return { state, stopButton };
}

test('internal compaction remains visible while send is pending and the timer ticks', () => {
  const { state, stopButton } = harness();
  state.startRunTicker();
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Asking the engine to summarize the conversation…' });
  for (let count = 0; count < 300; count++) state.tick();
  assert.equal(state.statusLine.textContent, 'Asking the engine to summarize the conversation… · Elapsed 5m');
  assert.equal(state.rows.at(-1), 'Asking the engine to summarize the conversation…');
  assert.equal(stopButton.hidden, false);
  state.handleConversationStatus({ sessionId: 'conversation-a', text: '' });
  state.tick();
  assert.equal(state.statusLine.textContent, 'Running… · Elapsed 5m');
  assert.equal(state.rows.at(-1), 'Waiting for the engine to respond…');
  assert.equal(stopButton.hidden, true);
});

test('other conversations cannot replace or clear the visible phase', () => {
  const { state, stopButton } = harness();
  state.startRunTicker();
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Compacting context before continuing the task…' });
  state.handleConversationStatus({ sessionId: 'conversation-b', text: '' });
  state.tick();
  assert.match(state.statusLine.textContent, /^Compacting context/);
  assert.equal(stopButton.hidden, false);
});

test('background pending compaction retains its phase for reentry without changing the current view', () => {
  const { state, stopButton } = harness();
  state.pendingConversationSends.set('conversation-a', {});
  state.context.sessionId = 'conversation-b';
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Asking the engine to summarize the conversation…' });
  assert.equal(state.statusLine.textContent, '');
  assert.equal(stopButton.hidden, true);
  state.context.sessionId = 'conversation-a';
  state.running = false;
  state.handleConversationStatus({ sessionId: 'conversation-a', text: state.pendingConversationSends.get('conversation-a').phase });
  assert.match(state.statusLine.textContent, /^Asking the engine/);
  assert.match(state.rows.at(-1), /^Asking the engine/);
  assert.equal(stopButton.hidden, false);
});

test('stopping survives timer ticks and the next run starts without a stale phase', () => {
  const { state } = harness();
  state.startRunTicker();
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Compacting context before continuing the task…' });
  state.setStatus('Stopping…');
  state.handleConversationStatus({ sessionId: 'conversation-a', text: '' });
  state.tick();
  assert.equal(state.statusLine.textContent, 'Stopping…');
  state.stopRunTicker();
  state.startRunTicker();
  state.tick();
  assert.equal(state.statusLine.textContent, 'Running… · Elapsed 5m');
});

test('late summary progress and cancellation cannot replace a newer compaction', () => {
  const { state } = harness();
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'New attempt', compaction: { state: 'running', startedAt: 2000 } });
  for (const status of ['running', 'cancelled', 'failed', 'completed']) {
    state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Old attempt', compaction: { state: status, startedAt: 1000 } });
    assert.equal(state.statusLine.textContent, 'New attempt');
    assert.equal(state.compactions.length, 1);
  }
});

test('a stopped compaction cannot restart its clock and old failures cannot attach to a new pending send', () => {
  const { state } = harness();
  state.handleConversationStatus({ sessionId: 'conversation-a', text: '', compaction: { state: 'cancelled', startedAt: 1000 } });
  state.setStatus('Stopped');
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Late progress', compaction: { state: 'running', startedAt: 1000 } });
  assert.equal(state.statusLine.textContent, 'Stopped');
  state.pendingConversationSends.set('conversation-a', { at: 2000, phase: 'Preparing' });
  state.handleConversationStatus({ sessionId: 'conversation-a', text: 'Old failure', compaction: { state: 'failed', startedAt: 1000 } });
  assert.equal(state.pendingConversationSends.get('conversation-a').phase, 'Preparing');
  assert.equal(state.compactions.length, 1);
});

test('starting a new session clears a restored session speed reading', () => {
  const { state } = harness();
  state.speedSessionStats = { decodeMs: 900, decodeTokens: 90 };
  state.conversationTokenTotal = 120;
  state.resetComposerMetrics();
  assert.equal(state.speedSessionStats, null);
  assert.equal(state.conversationTokenTotal, 0);
  assert.equal(state.composerSpeedStats.decodeMs, 0);
});

test('a historical conversation keeps both composer meters visible', () => {
  const { state } = harness();
  state.conversationTokenTotal = 48500;
  state.conversationUsageRequests = [];
  vm.runInContext('renderComposerMetrics()', state);
  assert.equal(state.$('composerTokens').hidden, false);
  assert.equal(state.$('composerSpeed').hidden, false);
  assert.equal(state.$('composerSpeedText').textContent, 'Calculating…');
});

test('historical turn speed is rebuilt from stored decode windows', () => {
  const { state } = harness();
  state.speedSessionStats = null;
  const messages = [
    { role: 'assistant', turnMetrics: { speedStats: { decodeMs: 500, decodeTokens: 25 } } },
    { role: 'assistant', turnMetrics: { speedStats: { decodeMs: 1500, decodeTokens: 75 } } },
    { role: 'assistant', turnMetrics: {} },
  ];
  state.composerSpeedStats = messages.reduce((stats, message) => {
    const value = message.turnMetrics?.speedStats;
    if (!value || !Number.isFinite(value.decodeMs) || !Number.isFinite(value.decodeTokens) || !(value.decodeMs > 0)) return stats;
    return { decodeMs: stats.decodeMs + value.decodeMs, decodeTokens: stats.decodeTokens + value.decodeTokens };
  }, { decodeMs: 0, decodeTokens: 0 });
  vm.runInContext('renderComposerMetrics()', state);
  assert.equal(state.$('composerSpeed').hidden, false);
  assert.equal(state.$('composerSpeedText').textContent, '50 tok/s');
});
