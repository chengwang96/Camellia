'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { removeTree } = require('./test-fs.cjs');
const { patchKimiHistory } = require('../src/engines/kimi-native-history');
const { patchKimiRuntime } = require('../src/engines/kimi-steer');
const { KimiSession } = require('../src/engines/kimi-session');
const {
  camelliaKimiStepStats, camelliaKimiWireStats, patchKimiComposerStats,
} = require('../src/engines/kimi-composer-stats');

const runtime = path.resolve(process.env.CAMELLIA_TEST_KIMI_RUNTIME
  || path.join(__dirname, '../runtimes/kimi/node_modules/@moonshot-ai/kimi-code/dist/main.mjs'));
const source = fs.existsSync(runtime) ? fs.readFileSync(runtime, 'utf8') : null;

test('Kimi step stats keep provider usage and prefer the native stream window', () => {
  assert.deepEqual(camelliaKimiStepStats({
    usage: { inputOther: 100, output: 50, inputCacheRead: 20, inputCacheCreation: 3 },
    llmStreamDurationMs: 2000, llmServerDecodeMs: 1900,
  }), {
    usage: { outputTokens: 50, inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 3 },
    step: { decodeMs: 2000, decodeTokens: 50 },
  });
  assert.deepEqual(camelliaKimiStepStats({
    usage: { inputOther: 10, output: 4 }, llmServerDecodeMs: 800,
  }).step, { decodeMs: 800, decodeTokens: 4 });
  assert.deepEqual(camelliaKimiStepStats({ usage: { inputOther: 10, output: 4 } }).step,
    { decodeMs: 0, decodeTokens: 4 });
  assert.equal(camelliaKimiStepStats({ usage: { inputOther: 10 } }), null);
  assert.equal(camelliaKimiStepStats({ usage: { output: '50' } }), null);
  assert.deepEqual(camelliaKimiStepStats({ usage: { output: 50 }, llmStreamDurationMs: -1 }).step,
    { decodeMs: 0, decodeTokens: 50 });
});

test('Kimi wire stats sum settled main-agent steps and ignore interrupted records', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-kimi-stats-'));
  t.after(() => removeTree(home));
  const sessionId = 'session_fixture-stats';
  const file = path.join(home, 'sessions', 'wd_fixture', sessionId, 'agents', 'main', 'wire.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { type: 'metadata', protocol_version: '1.5', created_at: 1 },
    { type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.end', usage: { output: 10 }, llmStreamDurationMs: 400 } },
    { type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.end', usage: { output: 30, inputOther: 50, inputCacheRead: 5 }, llmStreamDurationMs: 1600 } },
    { type: 'context.append_loop_event', agentId: 'main', event: { type: 'step.end', usage: { inputOther: 50 }, llmStreamDurationMs: 1000 } },
    { type: 'usage.record', usage: { output: 999 } },
    '{broken',
    '',
  ].map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'));
  assert.deepEqual(await camelliaKimiWireStats(home, sessionId), { decodeMs: 2000, decodeTokens: 40 });
  assert.deepEqual(await camelliaKimiWireStats(home, 'session_missing'), { decodeMs: 0, decodeTokens: 0 });
  assert.deepEqual(await camelliaKimiWireStats(home, '../escape'), { decodeMs: 0, decodeTokens: 0 });
  const legacy = path.join(home, 'sessions', 'session_legacy', 'wire.jsonl');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, JSON.stringify({ type: 'context.append_loop_event',
    event: { type: 'step.end', usage: { output: 12 }, llmStreamDurationMs: 600 } }) + '\n');
  assert.deepEqual(await camelliaKimiWireStats(home, 'session_legacy'), { decodeMs: 600, decodeTokens: 12 });
});

test('Kimi runtime exposes cumulative step stats over ACP and restores them for KimiSession', { skip: !source }, async () => {
  const prepared = patchKimiRuntime(source);
  assert.equal(prepared.nativeComposerStats, true);
  const patched = patchKimiHistory(source);
  assert.equal(patchKimiComposerStats(patched), patched, 'the patch is idempotent');
  assert.match(patched, /session\/camellia_stats/);
  assert.match(patched, /camelliaRecordStep\(event\)/);

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-kimi-runtime-stats-'));
  try {
    const file = path.join(home, 'sessions', 'wd_fixture', 'session_runtime', 'agents', 'main', 'wire.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type: 'context.append_loop_event',
      event: { type: 'step.end', usage: { output: 25 }, llmStreamDurationMs: 1000 } }) + '\n');
    const start = patched.indexOf('AcpSession = class {') + 'AcpSession = '.length;
    const end = patched.indexOf('\n\t};\n}));', start) + '\n\t};'.length;
    assert.ok(start > 'AcpSession = '.length && end > start);
    const NativeSession = vm.runInNewContext('(' + patched.slice(start, end).trim().replace(/;$/, '') + ')', {
      globalThis: { crypto: require('node:crypto') }, DEFAULT_MODE_ID: 'manual',
      looseObject: () => ({}), literal: () => ({}), string: () => ({}),
      AcpInteractionBridge: class {}, LiveToolOutput: class { append() {} end() {} },
      log: { warn() {} }, isAuthError: error => error?.code === 'provider.auth',
      isAgentStartedOrigin: origin => ['task', 'cron_job', 'cron_missed', 'system_trigger'].includes(origin?.kind),
      RequestError$1: {
        internalError: (data, message) => Object.assign(new Error(message), { code: -32603, data }),
        authRequired: (_, message) => Object.assign(new Error(message), { code: -32000 }),
        invalidRequest: (_, message) => new Error(message),
      },
      answerForTurnEnd: () => ({ stopReason: 'end_turn' }),
      mapPromptLaunchError: error => error,
      onCoreLoopEvent: (bus, type, handler) => bus.subscribe(type, handler),
      turnEndReasonToStopReason: () => 'end_turn',
      assistantDeltaToSessionUpdate: (sessionId, event) => ({ sessionId, update: { content: { text: event.delta } } }),
      camelliaKimiStepStats, camelliaKimiWireStats,
      process: { env: { KIMI_CODE_HOME: home } },
    });
    const updates = [], listeners = new Map();
    const events = { on(type, callback) {
      const list = listeners.get(type) || [];
      list.push(callback);
      listeners.set(type, list);
      return { dispose() {} };
    } };
    const agent = { events, getModel: async () => 'fixture', getThinking: async () => 'off',
      prompt: async () => ({}), cancel: async () => {} };
    const session = { agent: () => agent, events: { on: () => ({ dispose() {} }) }, skills: { list: async () => [] } };
    const native = new NativeSession({ sessionUpdate: async row => updates.push(row) },
      { session: () => session }, 'session_runtime', { onTerminalCreated: () => () => {} }, undefined, undefined,
      () => ({ subscribe: () => ({ dispose() {} }) }));
    native.emitUsageUpdate = () => {};
    await native.init();
    assert.deepEqual({ ...native.camelliaStats }, { decodeMs: 1000, decodeTokens: 25 });
    native.camelliaRecordStep({
      usage: { inputOther: 80, output: 15, inputCacheRead: 200, inputCacheCreation: 0 },
      llmStreamDurationMs: 500, llmServerDecodeMs: 495,
    });
    const update = updates.find(row => row.update?.sessionUpdate === 'usage_update' && row.update?._meta?.camelliaUsage);
    assert.ok(update);
    assert.deepEqual(JSON.parse(JSON.stringify(update.update._meta)), {
      camelliaStats: { decodeMs: 1500, decodeTokens: 40 },
      camelliaUsage: { outputTokens: 15, inputTokens: 80, cacheReadTokens: 200, cacheWriteTokens: 0 },
      camelliaStep: { decodeMs: 500, decodeTokens: 15 },
    });
    const emitted = [];
    const client = Object.assign(Object.create(KimiSession.prototype), {
      name: 'Kimi', spec: { nativeComposerStats: true }, sessionId: 'session_runtime',
      ready: Promise.resolve(), log() {}, emit: event => emitted.push(event),
      request: async (method, params) => {
        assert.equal(method, 'session/camellia_stats');
        assert.equal(params.sessionId, 'session_runtime');
        return update.update._meta.camelliaStats;
      },
    });
    await client.restoreComposerStats();
    assert.deepEqual(emitted, [{ type: 'gui:usage',
      usage: { session_stats: { decodeMs: 1500, decodeTokens: 40 } } }]);
  } finally {
    removeTree(home);
  }
});
