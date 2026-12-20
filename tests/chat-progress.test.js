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
    running: true, sending: false, runStartedAt: 0, runTimer: null, historyOpening: false,
    pendingConversationSends: new Map(), pendingQuestion: null,
    composerMetrics: {}, usageRequests: new Map(), updateCtxRing() {}, hideContextTip() {},
    ctxTip: null, ctxRing: { hidden: true, dataset: { tip: '' } },
    statusLine: { textContent: '' }, rows: [],
    window: { CamelliaComposerSpeed: require('../src/shared/composer-speed'), CamelliaI18n: { t: text => text },
      CamelliaComposerUsage: require('../src/shared/composer-usage'),
      CamelliaTurnDetails: { ...require('../src/renderer/chat/turn-details'),
        composerActivity(_, config) { state.activityConfig = config; state.activityRenders++; },
        composerUsage(_, config) { state.usageConfig = config; state.renders++; } } },
    activityConfig: null, usageConfig: null, activityRenders: 0,
    renders: 0,
    elements: {},
    $: id => {
      if (id === 'ctxRing') return state.ctxRing;
      if (id === 'composerMetrics' || id === 'composerSpeed' || id === 'composerSpeedText' || id === 'composerTokens' || id === 'composerTokensText') {
        state.elements[id] ||= {
          hidden: false, textContent: '', attrs: {},
          classList: { empty: false, toggle(name, force) { if (name === 'is-empty') this.empty = force; } },
          setAttribute(name, value) { this.attrs[name] = String(value); },
          getAttribute(name) { return this.attrs[name] ?? null; },
          removeAttribute(name) { delete this.attrs[name]; },
        };
        return state.elements[id];
      }
      return stopButton;
    },
    setRunStatus: text => state.rows.push(text),
    compactions: [],
    renderCompactionStatus(value) { if (value) state.compactions.push(value); },
    renderHandoffStatus() {}, pendingSwitchFor: () => null, adoptCommittedEngine() { return false; },
    discardRestoredPendingSend() {},
    setInterval: callback => { state.tick = callback; return 1; },
    clearInterval() {},
    fmtTokens: () => '0',
  };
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

test('starting a new session clears restored composer readings', () => {
  const { state } = harness();
  state.setComposerMetrics({ sessionStats: { decodeMs: 900, decodeTokens: 90 },
    speedStats: { decodeMs: 1000, decodeTokens: 2 }, main: { input_tokens: 120 } });
  state.startRunTicker();
  for (let i = 0; i < 30; i++) state.tick();
  assert.equal(state.$('composerSpeedText').textContent, '100 tok/s');
  assert.equal(state.usageConfig.titleValue, '120 tok');
  assert.equal(state.usageConfig.rows.find(row => row.label === 'Uncached input').value, '120 tok');
  assert.equal(state.renders, 1, 'the run status timer does not rebuild the usage panel');
  state.resetComposerMetrics();
  state.running = false;
  state.renderComposerMetrics();
  assert.equal(state.$('composerSpeedText').textContent, '');
  assert.equal(state.$('composerSpeed').hidden, true);
  assert.equal(state.$('composerTokensText').textContent, '');
  assert.equal(state.$('composerTokens').hidden, true);
  assert.equal(state.usageConfig, null);
  assert.equal(state.activityConfig, null);
  assert.equal(state.$('composerMetrics').hidden, true);
});

test('starting a new turn keeps the previous settled speed until the new step settles', () => {
  const { state } = harness();
  state.running = false;
  state.setComposerMetrics({ main: { input_tokens: 120 }, speedStats: { decodeMs: 1000, decodeTokens: 50 } });
  assert.equal(state.$('composerSpeedText').textContent, '50 tok/s');
  state.running = true;
  state.startRunTicker();
  assert.equal(state.$('composerSpeedText').textContent, '50 tok/s');
  state.setComposerMetrics({ main: { input_tokens: 120 }, speedStats: { decodeMs: 1000, decodeTokens: 50 } });
  assert.equal(state.$('composerSpeedText').textContent, '50 tok/s');
  state.setComposerMetrics({ sessionStats: { decodeMs: 2000, decodeTokens: 160 } });
  assert.equal(state.$('composerSpeedText').textContent, '80 tok/s');
});

test('a running turn without a speed sample shows Generating in the dock', () => {
  const { state } = harness();
  state.setComposerMetrics({ main: { input_tokens: 120 } });
  state.running = true;
  state.startRunTicker();
  state.renderComposerMetrics();
  assert.equal(state.$('composerSpeed').hidden, false);
  assert.equal(state.$('composerSpeedText').textContent, 'Generating…');
  assert.equal(state.$('composerSpeed').getAttribute('aria-label'), 'Generating…');
  assert.equal(state.$('composerSpeed').getAttribute('data-pending'), 'true');
  state.setComposerMetrics({ main: { input_tokens: 120 }, speedStats: { decodeMs: 1000, decodeTokens: 50 } });
  assert.equal(state.$('composerSpeedText').textContent, '50 tok/s');
  assert.equal(state.$('composerSpeed').getAttribute('data-pending'), null);
});

test('absent readings keep every composer metric hidden without placeholders', () => {
  const { state } = harness();
  state.running = false;
  state.context.sessionId = null;
  state.setComposerMetrics({});
  assert.equal(state.$('composerMetrics').hidden, true);
  assert.equal(state.$('composerMetrics').classList.empty, true);
  assert.equal(state.$('composerSpeed').hidden, true);
  assert.equal(state.$('composerTokens').hidden, true);
  state.context.sessionId = 'draft-session';
  state.context.draftOnly = true;
  state.running = false;
  state.setComposerMetrics({});
  assert.equal(state.$('composerMetrics').hidden, true);
  state.running = true;
  state.setComposerMetrics({});
  assert.equal(state.$('composerSpeedText').textContent, 'Generating…');
  assert.equal(state.$('composerMetrics').hidden, false);
  state.running = false;
  state.context.draftOnly = false;
  state.setComposerMetrics({});
  assert.equal(state.$('composerMetrics').hidden, true);
});

test('settled conversations omit absent metrics instead of showing placeholders', () => {
  const { state } = harness();
  state.running = false;
  state.restoreComposerMetrics([{ role: 'assistant', text: 'Legacy answer' }]);
  assert.equal(state.$('composerSpeedText').textContent, '');
  assert.equal(state.$('composerSpeed').hidden, true);
  assert.equal(state.$('composerTokensText').textContent, '');
  assert.equal(state.$('composerTokens').hidden, true);
  assert.equal(state.$('composerMetrics').hidden, true);
});

test('speed stays hidden until a settled window exists while usage appears when billed', () => {
  const { state } = harness();
  state.running = false;
  state.setComposerMetrics({ main: { input_tokens: 100, output_tokens: 20 } });
  assert.equal(state.$('composerSpeedText').textContent, '');
  assert.equal(state.$('composerSpeed').hidden, true);
  assert.equal(state.$('composerTokens').hidden, false);
  assert.equal(state.$('composerTokensText').textContent, '120 tok · Cache hit 0%');
  state.setComposerMetrics({ speedStats: { decodeMs: 1000, decodeTokens: 20 } });
  assert.equal(state.$('composerSpeedText').textContent, '20 tok/s');
});

test('a historical conversation shows token usage and hides unreported speed', () => {
  const { state } = harness();
  state.running = false;
  state.setComposerMetrics({ main: { input_tokens: 48500 } });
  assert.equal(state.$('composerTokensText').textContent, '48.5K tok · Cache hit 0%');
  assert.equal(state.$('composerTokens').hidden, false);
  assert.equal(state.$('composerSpeed').hidden, true);
  assert.equal(state.$('composerSpeedText').textContent, '');
  assert.equal(state.$('composerMetrics').hidden, false);
});

test('historical turn speed is rebuilt from stored decode windows', () => {
  const { state } = harness();
  const messages = [
    { role: 'assistant', turnMetrics: { speedStats: { decodeMs: 500, decodeTokens: 25 } } },
    { role: 'assistant', turnMetrics: { speedStats: { decodeMs: 1500, decodeTokens: 75 } } },
    { role: 'assistant', turnMetrics: {} },
  ];
  state.restoreComposerMetrics(messages);
  assert.equal(state.$('composerSpeed').hidden, false);
  assert.equal(state.$('composerSpeedText').textContent, '50 tok/s');
  assert.equal(state.$('composerTokens').hidden, true);
  state.startRunTicker();
  state.recordComposerResult({ turnMetrics: { speedStats: { decodeMs: 500, decodeTokens: 100 } } });
  assert.equal(state.$('composerSpeedText').textContent, '80 tok/s');
});

test('DSH session stats render counts, timings and speed with DSH dialogs', () => {
  const { state } = harness();
  state.setComposerMetrics({
    sessionStats: { turns: 2, steps: 5, llmMs: 12300, toolMs: 4200, ttftMs: 1800, ttftSteps: 2,
      decodeMs: 4000, decodeTokens: 200 },
    main: { input_tokens: 1000, cache_read_input_tokens: 3000, cache_creation_input_tokens: 250, output_tokens: 200 },
  });
  assert.equal(state.$('composerSpeedText').textContent, '2 turns 5 steps · 50 tok/s');
  assert.equal(state.$('composerTokensText').textContent, '4.5K tok · Cache hit 71%');
  assert.deepEqual(Array.from(state.activityConfig.rows, row => row.label), [
    'Turns and steps', 'Decode time', 'Output tokens',
    'LLM time', 'Tool time', 'Avg time to first token (TTFT)', 'Tokens per second (TPS)',
  ]);
  assert.deepEqual(Array.from(state.activityConfig.rows, row => row.value), [
    '2 turns 5 steps', '4s', '200 tok', '12.3s', '4.2s', '0.9s', '50 tok/s',
  ]);
  assert.equal(state.activityConfig.titleValue, '50 tok/s');
  assert.equal(state.activityConfig.note,
    'TPS measures provider output tokens from the first token to each settled message. It excludes input, tool time and subagents.');
  assert.equal(state.usageConfig.title, 'Token usage');
  assert.equal(state.usageConfig.titleValue, '4,450 tok');
  assert.deepEqual(Array.from(state.usageConfig.rows, row => row.label), [
    'Cache hit', 'Uncached input', 'Cache read', 'Cache write', 'Output',
  ]);
  assert.deepEqual(Array.from(state.usageConfig.rows, row => row.value), [
    '71%', '1,000 tok', '3,000 tok', '250 tok', '200 tok',
  ]);
});

test('a step-only session shows counts without inventing speed', () => {
  const { state } = harness();
  state.setComposerMetrics({ sessionStats: { turns: 1, steps: 1 } });
  assert.equal(state.$('composerSpeed').hidden, false);
  assert.equal(state.$('composerSpeedText').textContent, '1 turns 1 steps');
  assert.equal(state.$('composerSpeed').getAttribute?.('aria-disabled'), 'true');
  assert.equal(state.activityConfig, null);
});

test('a decode-only session keeps counts out of the dialog and still explains TPS', () => {
  const { state } = harness();
  state.setComposerMetrics({ speedStats: { decodeMs: 1000, decodeTokens: 20 } });
  assert.equal(state.$('composerSpeedText').textContent, '20 tok/s');
  assert.deepEqual(Array.from(state.activityConfig.rows, row => row.label), [
    'Decode time', 'Output tokens', 'Tokens per second (TPS)',
  ]);
  assert.deepEqual(Array.from(state.activityConfig.rows, row => row.value), [
    '1s', '20 tok', '20 tok/s',
  ]);
});

test('a session with only model timing opens one dialog row', () => {
  const { state } = harness();
  state.setComposerMetrics({ sessionStats: { turns: 1, steps: 1, llmMs: 8000 } });
  assert.equal(state.$('composerSpeedText').textContent, '1 turns 1 steps');
  assert.equal(state.$('composerSpeed').getAttribute('aria-disabled'), 'false');
  assert.equal(state.activityConfig.titleValue, '1 turns 1 steps');
  assert.deepEqual(Array.from(state.activityConfig.rows, row => row.label), ['LLM time']);
  assert.equal(state.activityConfig.rows[0].value.endsWith('s'), true);
});
