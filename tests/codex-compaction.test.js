'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CodexSession } = require('../src/engines/codex-session');
const { CodexClient } = require('../src/engines/codex-client');

function fixture(context) {
  const calls = [], events = [];
  const session = new CodexSession({ gen: 1, opts: {}, settings: {}, log() {}, onEvent: event => events.push(event), onResult() {} });
  session.sessionId = 'native-thread'; session.ready = Promise.resolve();
  session.client = { async request(method, params) { calls.push({ method, params }); return {}; }, async shutdown() {} };
  context.after(() => session.shutdown());
  const notify = (method, params) => session.notify(method, { threadId: session.sessionId, ...params });
  return { session, calls, events, notify };
}

test('native compact uses the existing thread and waits beyond RPC acknowledgement and item completion', async context => {
  const { session, calls, events, notify } = fixture(context);
  const progress = [];
  let settled = false;
  const done = session.compact({ onProgress: event => progress.push(event) }).then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [{ method: 'thread/compact/start', params: { threadId: 'native-thread' } }]);
  assert.equal(settled, false);
  notify('turn/started', { turn: { id: 'compact-turn' } });
  notify('item/started', { item: { id: 'compact-item', type: 'contextCompaction' } });
  notify('item/completed', { item: { id: 'compact-item', type: 'contextCompaction' } });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(progress.length, 2);
  session.notify('turn/completed', { threadId: 'unrelated', turn: { status: 'completed' } });
  assert.equal(session.running, true);
  notify('turn/completed', { turn: { id: 'compact-turn', status: 'completed' } });
  assert.deepEqual(await done, { ok: true });
  assert.equal(session.running, false);
  assert.equal(session.sessionId, 'native-thread');
  assert.deepEqual(events, []);
});

test('Codex excludes manual compaction and duplicate reset snapshots from a stopped reply', async context => {
  const { session, events, notify } = fixture(context);
  const usage = (turnId, last, total) => notify('thread/tokenUsage/updated', { turnId, tokenUsage: { last, total } });
  const tokens = (inputTokens, cachedInputTokens, outputTokens) => ({ inputTokens, cachedInputTokens, outputTokens });
  session.run = () => {};
  assert.equal(session.sendUserMessage('Start the conversation'), true);
  notify('turn/started', { turn: { id: 'previous-turn' } });
  const previous = tokens(600, 600, 10);
  usage('previous-turn', previous, previous);
  notify('turn/completed', { turn: { id: 'previous-turn', status: 'completed' } });
  events.length = 0;

  const compaction = session.compact();
  await new Promise(resolve => setImmediate(resolve));
  notify('turn/started', { turn: { id: 'compact-turn' } });
  usage('compact-turn', tokens(400, 300, 40), tokens(1000, 900, 50));
  notify('turn/completed', { turn: { id: 'compact-turn', status: 'completed' } });
  await compaction;
  assert.deepEqual(events, []);

  assert.equal(session.sendUserMessage('Continue the conversation'), true);
  notify('turn/started', { turn: { id: 'new-turn' } });
  const first = tokens(50, 20, 5);
  usage('new-turn', first, tokens(1050, 920, 55));
  usage('new-turn', first, tokens(50, 20, 5));
  usage('new-turn', tokens(70, 45, 9), tokens(120, 65, 14));
  notify('turn/completed', { turn: { id: 'new-turn', status: 'interrupted' } });
  assert.equal(events.at(-1).subtype, 'stopped');
  assert.deepEqual(events.at(-1).usage, { input_tokens: 55, cache_read_input_tokens: 65, output_tokens: 14 });
});

for (const early of [false, true]) test('native compaction cancellation works ' + (early ? 'before' : 'after') + ' turn start', async context => {
  const { session, calls, notify } = fixture(context);
  const done = session.compact();
  const rejected = assert.rejects(done, /cancel/i);
  await new Promise(resolve => setImmediate(resolve));
  if (early) session.interrupt();
  notify('turn/started', { turn: { id: 'compact-turn' } });
  if (!early) session.interrupt();
  assert.ok(calls.some(call => call.method === 'turn/interrupt' && call.params.turnId === 'compact-turn'));
  notify('turn/completed', { turn: { id: 'compact-turn', status: 'interrupted' } });
  await rejected;
  assert.equal(session.running, false);
});

test('native compaction fails on terminal error and process exit, and has a bounded timeout', async context => {
  for (const mode of ['error', 'exit', 'timeout']) {
    const { session, notify } = fixture(context);
    const done = session.compact({ timeoutMs: mode === 'timeout' ? 15 : 1000 });
    const rejected = assert.rejects(done, mode === 'error' ? /provider failed/ : mode === 'exit' ? /process stopped/ : /timed out/);
    if (mode === 'error') notify('turn/completed', { turn: { status: 'failed', error: { message: 'provider failed' } } });
    if (mode === 'exit') await session.kill();
    await rejected;
    assert.equal(session.running, false);
  }
});

test('unsupported native API preserves the RPC code without terminating the usable session', async context => {
  const { session } = fixture(context);
  session.client.request = async () => { throw Object.assign(new Error('Unknown method'), { code: -32601 }); };
  await assert.rejects(session.compact(), { code: -32601 });
  assert.equal(session.dead, false);
  const client = Object.create(CodexClient.prototype);
  const done = new Promise((resolve, reject) => { client.pending = new Map([[1, { resolve, reject }]]); });
  client.receive({ id: 1, error: { code: -32601, message: 'Unknown method' } });
  await assert.rejects(done, { code: -32601 });
});

test('automatic native compaction is a progress event, not an executable tool', context => {
  const { session, events, notify } = fixture(context);
  session.running = true; session.replayEvents = []; session.startedAt = Date.now();
  notify('item/started', { item: { id: 'auto', type: 'contextCompaction' } });
  notify('item/completed', { item: { id: 'auto', type: 'contextCompaction' } });
  assert.deepEqual(events.map(event => [event.type, event.state]), [['gui:compaction', 'running'], ['gui:compaction', 'completed']]);
  assert.equal(session.running, true);
});
