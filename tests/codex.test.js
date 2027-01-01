'use strict';
const { removeTree } = require('./test-fs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter, once } = require('node:events');
const TOML = require('smol-toml');
const { CodexSession, CONTINUATION_INSTRUCTIONS } = require('../src/engines/codex-session');
const { CodexClient, codexSpawnSpec, ACTION_INSTRUCTIONS, QUESTION_INSTRUCTIONS, COMPLETION_INSTRUCTIONS } = require('../src/engines/codex-client');
const { apiContextWindow } = require('../src/engines/codex-models');
const { ClaudeHistory } = require('../src/engines/claude-history');
const { createCodex } = require('../src/engines/codex');
const { createEngineSettings } = require('../src/engines/engine-settings');
const { toolModelId } = require('../src/shared/codex-tool-model');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-codex-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith('camellia-codex-test-')); removeTree(root); });
  return root;
}
function transport() {
  const proc = new EventEmitter(); Object.assign(proc, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null });
  const messages = [], requests = new EventEmitter(); let buffer = '';
  const send = message => proc.stdout.write(JSON.stringify(message) + '\n');
  proc.stdin.on('data', data => {
    buffer += data;
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const message = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1); messages.push(message); requests.emit('message', message);
      if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'fixture' } });
      if (message.method === 'thread/start') send({ id: message.id, result: { thread: { id: 'thread-fixture' } } });
      if (message.method === 'turn/start') send({ id: message.id, result: { turn: { id: 'turn-fixture' } } });
      if (message.method === 'turn/interrupt') {
        send({ id: message.id, result: {} }); send({ method: 'turn/completed', params: { threadId: 'thread-fixture', turn: { id: 'turn-fixture', status: 'interrupted' } } });
      }
    }
  });
  const exit = () => { proc.exitCode = 0; proc.stdout.end(); proc.stderr.end(); proc.emit('close', 0); };
  proc.kill = exit; proc.stdin.on('finish', exit);
  return { proc, send, messages, requests };
}

test('Codex resume preserves Unicode separators inside a fragmented JSON response', async t => {
  const wire = transport(), logs = [], notifications = [];
  const client = new CodexClient({ spawnProcess: () => wire.proc, log: text => logs.push(text),
    onNotification: (method, params) => notifications.push({ method, params }) });
  t.after(() => client.shutdown());
  await client.ready;
  const preview = 'Earlier history: ' + '中文\u2028🧪\u2029'.repeat(50000);
  const thread = { id: 'saved-thread', preview, turns: [{ id: 'saved-turn' }] };
  const pending = client.request('thread/resume', { threadId: thread.id }, 1000);
  const id = wire.messages.at(-1).id;
  const bytes = Buffer.from(JSON.stringify({ id, result: { thread } }) + '\r\n'
    + JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: '继续\u2028执行\u2029' } }) + '\n');
  for (let offset = 0; offset < bytes.length; offset += 4093) wire.proc.stdout.write(bytes.subarray(offset, offset + 4093));
  assert.deepEqual(await pending, { thread });
  assert.deepEqual(notifications, [{ method: 'item/agentMessage/delta', params: { delta: '继续\u2028执行\u2029' } }]);
  assert.deepEqual(logs, []);
  assert.equal(client.pending.size, 0);
});

for (const [permissionMode, approvalPolicy, sandbox] of [
  ['ask', 'untrusted', 'workspace-write'], ['auto', 'on-request', 'workspace-write'],
  ['full', 'never', 'danger-full-access'], ['default', 'never', 'read-only'],
]) test(`Codex ${permissionMode} mode does not silently inherit a conflicting native approval policy`, async context => {
  const root = temporary(context), wire = transport();
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'fixture', connection: 'api', permissionMode },
    opts: {}, spec: { permissions: { approvalPolicy: 'never', sandbox: 'read-only' } }, spawn: () => wire.proc,
    log() {}, history: new ClaudeHistory(path.join(root, 'history')), onEvent() {}, onSessionId() {}, onResult() {} });
  context.after(() => session.shutdown());
  session.start(); session.sendUserMessage('Test'); await session.ready;
  const thread = wire.messages.find(message => message.method === 'thread/start');
  assert.equal(thread.params.approvalPolicy, approvalPolicy);
  assert.equal(thread.params.sandbox, sandbox);
});

async function outputFixture(context) {
  const root = temporary(context), wire = transport(), events = [];
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'fixture', connection: 'api' }, opts: {}, spec: {},
    spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')),
    onEvent: event => events.push(event), onSessionId() {}, onResult() {} });
  session.start(); session.sendUserMessage('Check the code'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  context.after(() => session.shutdown());
  const notify = (method, params) => wire.send({ method, params: { threadId: session.sessionId, ...params } });
  const message = (id, text, phase, streamed = true) => {
    notify('item/started', { item: { type: 'agentMessage', id, ...(phase ? { phase } : {}) } });
    if (streamed) notify('item/agentMessage/delta', { itemId: id, delta: text });
    notify('item/completed', { item: { type: 'agentMessage', id, text, ...(phase ? { phase } : {}) } });
  };
  return { session, events, notify, message, wire };
}

test('large Codex file changes retain one diff on disk and bounded events in live replay', async t => {
  const { session, events, notify } = await outputFixture(t);
  const diff = 'DIFF_START\n' + '<xml>data</xml>\n'.repeat(100000) + '\nDIFF_END';
  notify('item/completed', { item: { type: 'fileChange', id: 'large-edit', status: 'completed', changes: [{ path: '/work/slide.xml', kind: { type: 'update' }, diff }] } });
  const event = events.find(row => row.type === 'gui:tool' && row.id === 'large-edit');
  assert.equal(event.input.changes[0].path, '/work/slide.xml');
  assert.equal(event.input.changes[0].diff, undefined);
  assert.ok(JSON.stringify(event).length < 128 * 1024);
  const full = JSON.parse(fs.readFileSync(event.fullOutput.path));
  assert.equal(full.output, '/work/slide.xml\n' + diff);
  assert.equal(full.input.changes[0].diff, undefined);
  assert.ok(JSON.stringify(session.replayEvents).length < 128 * 1024);
});

test('large in-progress tool snapshots stay bounded without creating permanent output records', async t => {
  const { session, events, notify } = await outputFixture(t);
  const diff = 'PARTIAL_START\n' + '<xml>data</xml>\n'.repeat(100000) + '\nPARTIAL_END';
  notify('item/started', { item: { type: 'fileChange', id: 'large-running', status: 'in_progress', changes: [{ path: '/work/slide.xml', kind: { type: 'update' }, diff }] } });
  const event = events.find(row => row.type === 'gui:tool' && row.id === 'large-running');
  assert.ok(JSON.stringify(event).length < 128 * 1024);
  assert.equal(event.fullOutput, undefined);
  assert.equal(session.replayEvents.filter(row => row.type === 'gui:tool').length, 1);
  assert.equal(fs.existsSync(path.join(session.history.root, 'tool-output')), false);
  assert.ok(event.output.includes('PARTIAL_START'));
});

test('a complete tool record storage failure ends its turn and shuts down the native producer', async t => {
  const { session, events, notify } = await outputFixture(t), write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).includes('tool-output')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  notify('item/completed', { item: { type: 'fileChange', id: 'failed-record', status: 'completed', changes: [{ path: '/work/file', diff: 'x'.repeat(200000) }] } });
  assert.equal(session.running, false); assert.equal(session.dead, true);
  assert.equal(events.filter(row => row.type === 'result').length, 1);
  assert.equal(events.at(-1).is_error, true); assert.match(events.at(-1).result, /disk full/);
  assert.equal(events.some(row => row.id === 'failed-record'), false);
});
test('Codex child tool completion does not imply child completion; child controls preserve the parent', async t => {
  const { session, events, notify } = await outputFixture(t);
  notify('item/completed', { item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', status: 'completed',
    receiverThreadIds: ['child'], prompt: 'Inspect the regression', agentsStates: { child: { status: 'running', message: null } } } });
  assert.equal(session.children.get('child').status, 'running');
  assert.equal(events.filter(event => event.type === 'gui:subagent').at(-1).task.goal, 'Inspect the regression');
  session.childUpdate('child', { turnId: 'child-turn', canReply: true, canStop: true });
  const requests = []; session.client.request = async (method, params) => { requests.push({ method, params }); return {}; };
  await session.controlChild('child', { operation: 'reply', prompt: 'Check cache invalidation', expectedTurnId: 'child-turn' });
  assert.equal(requests[0].method, 'turn/steer'); assert.equal(requests[0].params.threadId, 'child');
  session.childUpdate('child', { canStop: true });
  await session.controlChild('child', { operation: 'stop', expectedTurnId: 'child-turn' });
  assert.equal(requests[1].method, 'turn/interrupt'); assert.equal(requests[1].params.threadId, 'child');
  assert.equal(session.running, true);
  await assert.rejects(session.controlChild('other-thread', { operation: 'stop' }), /no longer connected/);
  await assert.rejects(session.controlChild('child', { operation: 'stop', expectedTurnId: 'old-turn' }), /changed/);
});
test('Codex child questions and approvals are routed to their original request', async t => {
  const { session, events } = await outputFixture(t);
  session.childUpdate('child', { status: 'running' });
  session.requestApproval({ id: 917, method: 'item/tool/requestUserInput', params: { threadId: 'child', questions: [{ id: 'format', question: 'Choose a format' }] } });
  assert.equal(events.filter(event => event.type === 'gui:permission').length, 0);
  const task = events.filter(event => event.type === 'gui:subagent').at(-1).task;
  assert.equal(task.status, 'waiting'); assert.equal(task.approvals[0].subagentId, 'child');
  assert.equal(session.answerPermission('917', true, { format: 'CSV' }), true);
  assert.equal(session.children.get('child').approvals.length, 0);
});

test('Codex reads a completed child final answer and artifacts after the parent finishes', async t => {
  const { session, notify } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', canStop: true, turnId: 'child-turn' });
  session.requestApproval({ id: 918, method: 'item/tool/requestUserInput', params: { threadId: 'child', questions: [{ id: 'format', question: 'Choose a format' }] } });
  session.finish({ subtype: 'success' });
  assert.equal(session.permissions.has('918'), true, 'finishing the parent keeps child requests actionable');
  session.answerPermission('918', true, { format: 'CSV' });
  notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
  assert.equal(session.children.get('child').canStop, false);
  clearTimeout(session.childTimer);
  const requests = [];
  session.client.request = async (method, params) => {
    requests.push({ method, params });
    return { thread: { id: 'child', canAcceptDirectInput: true, turns: [{ id: 'child-turn', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: 'Report saved to checks.md' },
      { type: 'fileChange', changes: [{ path: 'checks.md' }] },
    ] }] } };
  };
  await session.pollChildren();
  const child = session.children.get('child');
  assert.equal(child.result, 'Report saved to checks.md');
  assert.deepEqual(child.artifacts, [{ path: 'checks.md' }]);
  assert.equal(child.history.length, 2);
  assert.equal(child.canStop, false); assert.equal(child.canReply, true);
  await session.controlChild('child', { operation: 'reply', prompt: 'Explain the report', expectedTurnId: 'child-turn' });
  assert.equal(requests.at(-1).method, 'turn/start'); assert.equal(requests.at(-1).params.threadId, 'child');
  assert.equal(session.running, false);
});

test('Codex recognizes the bundled app-server subAgent source and V2 completion event', async t => {
  const { session, notify } = await outputFixture(t);
  notify('thread/started', { thread: { id: 'child-v2', name: 'Inspect parser', source: { subAgent: { thread_spawn: { parent_thread_id: session.sessionId, depth: 1 } } } } });
  assert.equal(session.children.get('child-v2').status, 'starting');
  notify('item/completed', { item: { type: 'subAgentActivity', id: 'child-end', agentThreadId: 'child-v2', agentPath: 'Inspect parser', kind: 'completed' } });
  assert.equal(session.children.get('child-v2').status, 'completed');
  assert.equal(session.children.get('child-v2').canStop, false);
  assert.equal(session.childReads.has('child-v2'), true, 'completion still schedules the final thread read');
});

test('Codex child terminal events clear pending approvals before the final status read', async t => {
  const { session, notify } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'child-turn', canStop: true });
  session.requestApproval({ id: 919, method: 'item/tool/requestUserInput', params: { threadId: 'child', questions: [] } });
  notify('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
  const child = session.children.get('child');
  assert.deepEqual(child.approvals, []);
  assert.equal(session.permissions.has('919'), false);
  assert.equal(session.answerPermission('919', true), false, 'an old approval cannot revive completed work');
  session.requestApproval({ id: 920, method: 'item/tool/requestUserInput', params: { threadId: 'child', questions: [] } });
  assert.equal(session.permissions.has('920'), false, 'a late request from the ended child must be rejected');
  clearTimeout(session.childTimer);
  session.client.request = async () => ({ thread: { turns: [{ id: 'child-turn', status: 'completed', items: [] }] } });
  await session.pollChildren();
  assert.equal(session.children.get('child').status, 'completed');
});

test('Codex ignores a previous child turn completion and stale persisted running state', async t => {
  const { session, notify } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'old' });
  notify('turn/started', { threadId: 'child', turn: { id: 'new' } });
  notify('turn/completed', { threadId: 'child', turn: { id: 'old', status: 'completed' } });
  assert.equal(session.children.get('child').status, 'running');
  notify('turn/completed', { threadId: 'child', turn: { id: 'new', status: 'completed' } });
  clearTimeout(session.childTimer);
  session.client.request = async () => ({ thread: { turns: [{ id: 'new', status: 'inProgress', items: [] }] } });
  await session.pollChildren();
  assert.equal(session.children.get('child').status, 'completed', 'an older read cannot override native completion');
  assert.equal(session.children.get('child').canStop, false);
});

test('Codex ignores retired turn starts and disk snapshots after a child starts a new turn', async t => {
  const { session, notify } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'old' });
  notify('turn/started', { threadId: 'child', turn: { id: 'new' } });
  clearTimeout(session.childTimer);
  session.client.request = async () => ({ thread: { turns: [{ id: 'old', status: 'completed', items: [] }] } });
  await session.pollChildren();
  assert.equal(session.children.get('child').status, 'running');
  assert.equal(session.children.get('child').turnId, 'new');
  notify('turn/started', { threadId: 'child', turn: { id: 'old' } });
  assert.equal(session.children.get('child').turnId, 'new');
});

test('Codex ignores text deltas belonging to an earlier child turn', async t => {
  const { session, notify } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'old' });
  notify('turn/started', { threadId: 'child', turn: { id: 'new' } });
  notify('item/agentMessage/delta', { threadId: 'child', turnId: 'new', delta: 'Current answer' });
  notify('item/agentMessage/delta', { threadId: 'child', turnId: 'old', delta: 'Stale text' });
  assert.equal(session.children.get('child').progress, 'Current answer');
});

for (const type of ['notLoaded', 'systemError']) test('Codex ' + type + ' snapshots cannot leave a stale turn running', async t => {
  const { session } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'child-turn', canStop: true });
  clearTimeout(session.childTimer);
  session.client.request = async () => ({ thread: { status: { type }, turns: [{ id: 'child-turn', status: 'inProgress', items: [] }] } });
  await session.pollChildren();
  assert.equal(session.children.get('child').status, 'unavailable');
  assert.equal(session.children.get('child').canStop, false);
});

test('Codex failed child status reads become unavailable and can recover without running a model', async t => {
  const { session } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'child-turn', canStop: true });
  clearTimeout(session.childTimer);
  session.client.request = async () => { throw new Error('Thread read unavailable'); };
  await session.pollChildren();
  assert.equal(session.children.get('child').status, 'unavailable');
  assert.equal(session.children.get('child').canStop, false);
  assert.equal(session.childReads.has('child'), true);
  clearTimeout(session.childTimer);
  session.client.request = async method => {
    assert.equal(method, 'thread/read');
    return { thread: { turns: [{ id: 'child-turn', status: 'completed', items: [
      { type: 'agentMessage', phase: 'final_answer', text: 'Verified final result' },
    ] }] } };
  };
  await session.pollChildren();
  assert.equal(session.children.get('child').status, 'completed');
  assert.equal(session.children.get('child').result, 'Verified final result');
});

test('Codex polling cannot revive a child after its native client closes', async t => {
  const { session } = await outputFixture(t);
  session.childUpdate('child', { status: 'running', turnId: 'child-turn', canStop: true });
  clearTimeout(session.childTimer);
  let rejectRead;
  session.client.request = () => new Promise((_, reject) => { rejectRead = reject; });
  const read = session.pollChildren();
  session.dead = true;
  session.childUpdate('child', { status: 'unavailable', canStop: false });
  rejectRead(new Error('Native process closed'));
  await read;
  assert.equal(session.children.get('child').status, 'unavailable');
  assert.equal(session.childTimer, null);
});

test('Codex subscription Fast mode reaches threads and turns, and disabling it clears the tier', async t => {
  const root = temporary(t), wire = transport();
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'fixture', connection: 'subscription', serviceTier: 'priority' },
    opts: {}, spec: {}, spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')),
    onEvent() {}, onSessionId() {}, onResult() {} });
  t.after(() => session.shutdown());
  session.start(); session.sendUserMessage('First'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.find(m => m.method === 'thread/start').params.serviceTier, 'priority');
  assert.equal(wire.messages.find(m => m.method === 'turn/start').params.serviceTier, 'priority');
  wire.send({ method: 'turn/completed', params: { threadId: session.sessionId, turn: { id: session.turnId, status: 'completed' } } });
  session.settings.serviceTier = null;
  session.sendUserMessage('Standard speed');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.filter(m => m.method === 'turn/start').at(-1).params.serviceTier, null);
});

test('Codex API requests do not inherit the subscription speed setting', async t => {
  const root = temporary(t), wire = transport();
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'fixture', connection: 'api', serviceTier: 'priority', fastMode: true },
    opts: {}, spec: {}, spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')),
    onEvent() {}, onSessionId() {}, onResult() {} });
  t.after(() => session.shutdown());
  session.start(); session.sendUserMessage('API'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  for (const message of wire.messages.filter(m => ['thread/start', 'turn/start'].includes(m.method)))
    assert.equal(Object.hasOwn(message.params, 'serviceTier'), false);
});

test('Codex sends the API tool profile model at both native request boundaries', async t => {
  const root = temporary(t), wire = transport(), runtimeModel = toolModelId('gpt-6-sol');
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'gpt-6-sol', connection: 'api' },
    opts: {}, spec: { model: runtimeModel }, spawn: () => wire.proc, log() {},
    history: new ClaudeHistory(path.join(root, 'history')), onEvent() {}, onSessionId() {}, onResult() {} });
  t.after(() => session.shutdown());
  session.start(); session.sendUserMessage('Read a file'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.find(message => message.method === 'thread/start').params.model, runtimeModel);
  assert.equal(wire.messages.find(message => message.method === 'turn/start').params.model, runtimeModel);
});

test('Codex refreshes old account caches once and preserves model speed capabilities', async t => {
  const root = temporary(t), home = path.join(root, 'codex'); let config = {}, modelReads = 0;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'account-state.json'), JSON.stringify({ account: { type: 'chatgpt' }, models: [{ id: 'fixture' }] }));
  const tiers = [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }];
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    runtimes: () => ({ locate: () => ({ file: path.join(root, 'fixture.exe') }) }),
    createAccountClient: () => ({ ready: Promise.resolve(), shutdown: async () => {}, request: async method => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') { modelReads++; return { data: [
        { model: 'fixture', serviceTiers: tiers, defaultServiceTier: null },
        { model: 'gpt-6-astra', serviceTiers: [] },
      ], nextCursor: null }; }
      return {};
    } }) });
  t.after(() => engine.shutdown());
  const first = await engine.handlers['account-state']();
  assert.deepEqual(first.models[0].serviceTiers, tiers);
  assert.equal(first.models[0].defaultServiceTier, null);
  // The app-server list omits context and modality metadata. The bundled
  // catalog fills only those gaps; provider fields still win.
  assert.equal(first.models[0].name, 'fixture');
  assert.equal(first.models[1].contextWindow, 272000);
  assert.deepEqual(first.models[1].inputModalities, ['text', 'image']);
  await engine.handlers['account-state']();
  assert.equal(modelReads, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'account-state.json'))).models[0].serviceTiers, tiers);
});

test('Codex resolves Fast mode only from the selected subscription model, with standard speed by default', async t => {
  const root = temporary(t), home = path.join(root, 'codex');
  let config = { codex: { connection: 'subscription', subscriptionModel: 'fast', apiModel: 'fast' } };
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'account-state.json'), JSON.stringify({ account: { type: 'chatgpt' }, models: [
    { id: 'fast', serviceTiers: [{ id: 'priority' }] }, { id: 'standard', serviceTiers: [] },
    { id: 'ultrafast-only', serviceTiers: [{ id: 'ultrafast' }] },
  ] }));
  t.mock.method(CodexSession.prototype, 'start', () => {});
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    runtimes: () => ({ locate: () => ({ file: path.join(root, 'fixture.exe') }) }),
    getModels: () => ['fast'], getRoute: () => ({ baseUrl: 'http://127.0.0.1:1' }) });
  t.after(() => engine.shutdown());
  assert.equal(engine.settings().fastMode, false);
  assert.equal((await engine.ensureSession({ cwd: root })).settings.serviceTier, null);
  for (const [connection, model, fastMode, tier] of [
    ['subscription', 'fast', true, 'priority'], ['subscription', 'fast', false, null],
    ['subscription', 'standard', true, null], ['subscription', 'ultrafast-only', true, null], ['api', 'fast', true, null],
  ]) {
    const session = await engine.ensureSession({ cwd: root, settings: { connection, model, fastMode } });
    assert.equal(session.settings.serviceTier, tier, connection + '/' + model + '/' + fastMode);
  }
  engine.saveSettings({ sessionId: 'legacy-a', fastMode: true });
  assert.equal(engine.settings('legacy-a').fastMode, true);
  assert.equal(engine.settings('legacy-b').fastMode, false);
  assert.equal(engine.settings().fastMode, false);
});

test('Codex does not start a subscription turn with a model the serving account does not list', async t => {
  const root = temporary(t), home = path.join(root, 'codex'), logs = [];
  const config = { codex: { connection: 'subscription', subscriptionModel: 'gpt-6.2-sol', apiModel: 'gpt-6.2-sol' } };
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'account-state.json'), JSON.stringify({ account: { type: 'chatgpt' }, models: [
    { id: 'gpt-6-luna', isDefault: true, supportedReasoningEfforts: [], serviceTiers: [] },
    { id: 'gpt-5.6-luna', supportedReasoningEfforts: [], serviceTiers: [] },
  ] }));
  t.mock.method(CodexSession.prototype, 'start', () => {});
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    runtimes: () => ({ locate: () => ({ file: path.join(root, 'fixture.exe') }) }), getModels: () => [], log: text => logs.push(text) });
  t.after(() => engine.shutdown());
  // Another account's model must fall back to this account's default.
  assert.equal((await engine.ensureSession({ cwd: root })).settings.model, 'gpt-6-luna');
  assert.match(logs.join('\n'), /gpt-6\.2-sol is not offered by account/);
  // A model the account does list is left untouched, including when it is not the default.
  assert.equal((await engine.ensureSession({ cwd: root, settings: { connection: 'subscription', model: 'gpt-5.6-luna' } })).settings.model, 'gpt-5.6-luna');
});

test('Codex resolves a saved subscription model against a refreshed catalog before falling back', async t => {
  const root = temporary(t), home = path.join(root, 'codex');
  let config = { codex: { connection: 'subscription', subscriptionModel: 'gpt-6.2-sol' } }, listed = ['gpt-6-luna', 'gpt-6.2-sol'], modelReads = 0;
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'account-state.json'), JSON.stringify({ account: { type: 'chatgpt' }, models: [
    { id: 'gpt-6-luna', isDefault: true, supportedReasoningEfforts: [], serviceTiers: [] },
  ] }));
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    runtimes: () => ({ locate: () => ({ file: path.join(root, 'fixture.exe') }) }),
    createAccountClient: () => ({ ready: Promise.resolve(), shutdown: async () => {}, request: async method => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } };
      if (method === 'model/list') { modelReads++; return { data: listed.map((model, index) => ({ model, isDefault: index === 0,
        supportedReasoningEfforts: [], serviceTiers: [] })), nextCursor: null }; }
      if (method === 'account/rateLimits/read') return {};
      return {};
    } }) });
  t.after(() => engine.shutdown());
  // The cached catalog predates the entitlement; a refresh keeps the saved model.
  assert.equal(await engine.resolveSubscriptionModel(undefined, 'gpt-6.2-sol'), null);
  assert.equal(modelReads, 1);
  // A model the catalog omits resolves to the account default. The catalog was
  // just verified, so this costs no second refresh.
  listed = ['gpt-6-luna'];
  assert.deepEqual(await engine.resolveSubscriptionModel(undefined, 'gpt-6.2-astra'), { model: 'gpt-6-luna', name: 'gpt-6-luna', previous: 'gpt-6.2-astra' });
  assert.equal(modelReads, 1);
  // A model the account lists needs no change.
  assert.equal(await engine.resolveSubscriptionModel(undefined, 'gpt-6-luna'), null);
});

test('Codex terminal missing-thread failure reaches the shared recovery layer', async context => {
  const { session, events, notify } = await outputFixture(context);
  const message = 'thread native-fixture not found';
  notify('turn/completed', { turn: { id: session.turnId, status: 'failed', error: { message } } });
  const result = events.at(-1);
  assert.equal(result.type, 'result');
  assert.equal(result.subtype, 'error');
  assert.equal(result.is_error, true);
  assert.equal(result.result, message);
  assert.equal(session.running, false);
});

test('Codex waits for native retries to finish and forwards the terminal retry reason', async context => {
  const { session, events, notify } = await outputFixture(context);
  const codexErrorInfo = { responseTooManyFailedAttempts: { httpStatusCode: 503 } };
  notify('error', { willRetry: true, error: { message: 'Reconnecting... 1/5' } });
  assert.equal(session.running, true);
  assert.equal(events.some(event => event.type === 'result'), false);
  notify('turn/completed', { turn: { status: 'failed', error: { message: 'Connection failed', codexErrorInfo } } });
  assert.equal(session.running, false);
  assert.equal(events.at(-1).is_error, true);
  assert.deepEqual(events.at(-1).codexErrorInfo, codexErrorInfo);
});

test('Codex native compaction preserves the terminal retry metadata', async context => {
  const { session, notify } = await outputFixture(context);
  notify('turn/completed', { turn: { status: 'completed' } });
  const pending = session.compact();
  const codexErrorInfo = { responseTooManyFailedAttempts: { httpStatusCode: 503 } };
  notify('turn/completed', { turn: { status: 'failed', error: { message: 'Connection failed', codexErrorInfo } } });
  await assert.rejects(pending, error => {
    assert.equal(error.message, 'Connection failed');
    assert.deepEqual(error.codexErrorInfo, codexErrorInfo);
    return true;
  });
});

test('Codex stderr persistence diagnostics alone do not terminate or replay an active turn', async context => {
  const { session, events, notify } = await outputFixture(context);
  session.client.proc.stderr.write('ERROR codex_core::session: failed to record rollout items: thread native-fixture not found\n');
  assert.equal(session.running, true);
  assert.equal(events.some(event => event.type === 'result'), false);
  notify('turn/completed', { turn: { id: session.turnId, status: 'completed' } });
  assert.equal(events.at(-1).subtype, 'success');
});

test('Codex stderr routes routine diagnostics to detailed logging and keeps ERROR visible', async t => {
  const wire = transport(), ordinary = [], verbose = [];
  const log = message => ordinary.push(message);
  log.verbose = message => verbose.push(message);
  const client = new CodexClient({ spawnProcess: () => wire.proc, log,
    verboseLog: message => verbose.push(message),
    onNotification: () => {} });
  t.after(() => client.shutdown());
  await client.ready;
  wire.proc.stderr.emit('data', 'routine module trace\n');
  wire.proc.stderr.emit('data', 'ERROR codex_core::session: failed to record rollout items\n');

  assert.deepEqual(verbose, ['Codex: routine module trace']);
  assert.deepEqual(ordinary, ['Codex: ERROR codex_core::session: failed to record rollout items']);
});

test('Codex separates commentary from final output in streaming, results and native history', async context => {
  const { session, events, notify, message } = await outputFixture(context);
  message('progress', 'Checking the code.', 'commentary');
  message('answer', 'The fix is ready.', 'final_answer', false);
  notify('turn/completed', { turn: { status: 'completed' } });
  const result = events.at(-1);
  assert.equal(result.result, 'The fix is ready.');
  assert.deepEqual(result.outputBlocks, [
    { type: 'text', text: 'Checking the code.', phase: 'commentary' },
    { type: 'text', text: 'The fix is ready.', phase: 'final_answer' },
  ]);
  assert.equal(events.find(event => event.event?.type === 'content_block_start').event.content_block.phase, 'commentary');
  const history = await session.history.transcript(session.sessionId);
  assert.equal(history.messages.at(-1).text, result.result);
  assert.deepEqual(history.messages.at(-1).outputBlocks, result.outputBlocks);
});

test('Codex without phase folds earlier messages and exposes only the successful terminal message', async context => {
  const { session, events, notify, message } = await outputFixture(context);
  message('first', 'I will inspect the code.');
  message('second', 'Still checking.');
  notify('item/started', { item: { type: 'commandExecution', id: 'tool', command: 'inspect' } });
  notify('item/completed', { item: { type: 'commandExecution', id: 'tool', command: 'inspect', status: 'completed' } });
  message('last', 'Confirmed the issue.');
  const live = await session.liveState();
  assert.equal(live.events.filter(event => event.event?.content_block?.phase === 'commentary').length, 3);
  notify('turn/completed', { turn: { status: 'completed' } });
  assert.equal(events.at(-1).result, 'Confirmed the issue.');
  assert.deepEqual(events.at(-1).outputBlocks.map(block => block.phase), ['commentary', 'commentary', 'final_answer']);
  assert.ok(events.some(event => event.type === 'gui:message-phase' && event.phase === 'final_answer'));
});

test('Codex promotes the terminal agent message when a successful turn omits final_answer', async context => {
  const { events, notify, message } = await outputFixture(context);
  message('progress', 'The requested change is complete.', 'commentary');
  notify('turn/completed', { turn: { status: 'completed' } });
  const result = events.at(-1);
  assert.equal(result.result, 'The requested change is complete.');
  assert.deepEqual(result.outputBlocks, [
    { type: 'text', text: 'The requested change is complete.', phase: 'final_answer' },
  ]);
  assert.ok(events.some(event => event.type === 'gui:message-phase' && event.phase === 'final_answer'));
});

test('Codex resumes a turn that stopped after announcing the next step', async context => {
  const { session, events, notify, message, wire } = await outputFixture(context);
  const firstTurn = session.turnId;
  const firstUsage = { inputTokens: 100, cachedInputTokens: 80, outputTokens: 10 };
  notify('thread/tokenUsage/updated', { turnId: firstTurn, tokenUsage: { last: firstUsage, total: firstUsage } });
  message('progress', '我先扫描 C 盘的大文件，再判断哪些可以迁移。', 'commentary');
  notify('turn/completed', { turn: { status: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  const starts = wire.messages.filter(row => row.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.match(starts[1].params.input[0].text, /Continue the same task/);
  assert.equal(events.some(event => event.type === 'result'), false);
  notify('turn/started', { turn: { id: 'continued-turn' } });
  notify('turn/completed', { turn: { id: firstTurn, status: 'completed' } });
  assert.equal(events.some(event => event.type === 'result'), false);
  const last = { inputTokens: 120, cachedInputTokens: 100, outputTokens: 15 };
  const total = { inputTokens: 220, cachedInputTokens: 180, outputTokens: 25 };
  notify('thread/tokenUsage/updated', { turnId: 'continued-turn', tokenUsage: { last, total } });
  message('answer', '扫描完成：C 盘共有 12 个大文件。', 'final_answer', false);
  notify('turn/completed', { turn: { id: 'continued-turn', status: 'completed' } });
  const result = events.at(-1);
  assert.equal(result.subtype, 'success');
  assert.equal(result.result, '扫描完成：C 盘共有 12 个大文件。');
  assert.deepEqual(result.outputBlocks.map(block => block.phase), ['commentary', 'final_answer']);
  assert.deepEqual(result.usage, { input_tokens: 40, cache_read_input_tokens: 180, output_tokens: 25 });
});

test('Codex resumes an announcement when the provider omits message phases', async context => {
  const { events, notify, message, wire } = await outputFixture(context);
  message('progress', 'I will check the disk usage before moving anything.');
  notify('turn/completed', { turn: { status: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.filter(row => row.method === 'turn/start').length, 2);
  notify('turn/started', { turn: { id: 'continued-turn' } });
  message('answer', 'The C drive has 12 large files using 8 GB.', 'final_answer', false);
  notify('turn/completed', { turn: { id: 'continued-turn', status: 'completed' } });
  assert.equal(events.at(-1).subtype, 'success');
  assert.equal(events.at(-1).result, 'The C drive has 12 large files using 8 GB.');
});

test('Codex bounds announcement continuations and reports an incomplete turn', async context => {
  const { events, notify, message, wire } = await outputFixture(context);
  message('first', '我先检查日志。', 'commentary');
  notify('turn/completed', { turn: { status: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  notify('turn/started', { turn: { id: 'continued-1' } });
  message('second', '我先看看配置。', 'commentary');
  notify('turn/completed', { turn: { id: 'continued-1', status: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  notify('turn/started', { turn: { id: 'continued-2' } });
  message('third', '我先确认一下。', 'commentary');
  notify('turn/completed', { turn: { id: 'continued-2', status: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.filter(row => row.method === 'turn/start').length, 3);
  const result = events.at(-1);
  assert.equal(result.subtype, 'incomplete');
  assert.equal(result.is_error, true);
  assert.match(result.result, /stopped after announcing/);
  assert.equal(result.outputBlocks.at(-1).phase, 'final_answer');
});

test('Codex continues a final answer that stopped at the output limit instead of promoting half a sentence', async context => {
  const { session, events, notify, message, wire } = await outputFixture(context);
  const firstTurn = session.turnId;
  message('partial', '先做会议通知截图 → 识', 'final_answer');
  notify('turn/completed', { turn: { status: 'completed', incomplete: true } });
  await new Promise(resolve => setImmediate(resolve));
  const starts = wire.messages.filter(row => row.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.match(starts[1].params.input[0].text, /Continue exactly where/);
  notify('turn/started', { turn: { id: 'continued-answer' } });
  notify('turn/completed', { turn: { id: firstTurn, status: 'completed' } });
  assert.equal(events.some(event => event.type === 'result'), false);
  message('rest', '别时间和字段，再写进事项卡。', 'final_answer', false);
  notify('turn/completed', { turn: { id: 'continued-answer', status: 'completed' } });
  const result = events.at(-1);
  assert.equal(result.subtype, 'success');
  assert.equal(result.result, '先做会议通知截图 → 识别时间和字段，再写进事项卡。');
  assert.equal(result.outputBlocks.filter(block => block.phase === 'final_answer').length, 2);
});

test('Codex treats a tiny final reply with a large output count as a possible truncation', async context => {
  const { session, events, notify, message, wire } = await outputFixture(context);
  const turn = session.turnId;
  const usage = { last: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 4515 },
    total: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 4515 } };
  notify('thread/tokenUsage/updated', { turnId: turn, tokenUsage: usage });
  message('partial', '先做会议通知截图 → 识', 'final_answer');
  notify('turn/completed', { turn: { status: 'completed' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.filter(row => row.method === 'turn/start').length, 2);
  notify('turn/started', { turn: { id: 'continued-small' } });
  notify('turn/completed', { turn: { id: turn, status: 'completed' } });
  message('rest', '别时间和字段，再写进事项卡。', 'final_answer', false);
  notify('turn/completed', { turn: { id: 'continued-small', status: 'completed' } });
  assert.equal(events.at(-1).result, '先做会议通知截图 → 识别时间和字段，再写进事项卡。');
});

test('Codex keeps a normal short answer successful when the output count is small', async context => {
  const { session, events, notify, message, wire } = await outputFixture(context);
  const usage = { last: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 8 },
    total: { inputTokens: 100, cachedInputTokens: 80, outputTokens: 8 } };
  notify('thread/tokenUsage/updated', { turnId: session.turnId, tokenUsage: usage });
  message('answer', '好的。', 'final_answer');
  notify('turn/completed', { turn: { status: 'completed' } });
  assert.equal(events.at(-1).subtype, 'success');
  assert.equal(events.at(-1).result, '好的。');
  assert.equal(wire.messages.filter(row => row.method === 'turn/start').length, 1);
});

for (const ending of ['interrupted', 'failed', 'tool', 'plan']) test('Codex does not promote process-only output on ' + ending, async context => {
  const { session, events, notify, message } = await outputFixture(context);
  message('progress', 'I will check.');
  if (ending === 'tool') notify('item/started', { item: { type: 'commandExecution', id: 'tool', command: 'inspect' } });
  if (ending === 'plan') notify('item/completed', { item: { type: 'plan', id: 'plan', text: 'Inspect then verify.' } });
  notify('turn/completed', { turn: { status: ['interrupted', 'failed'].includes(ending) ? ending : 'completed' } });
  const result = events.at(-1);
  assert.ok(result.outputBlocks.every(block => block.phase === 'commentary'));
  const history = await session.history.transcript(session.sessionId);
  assert.equal(history.messages.at(-1).text, '');
  assert.deepEqual(history.messages.at(-1).outputBlocks, result.outputBlocks);
});

test('Codex uses phase supplied only at item completion and does not duplicate streamed text', async context => {
  const { events, notify, message } = await outputFixture(context);
  message('progress', 'Checking.', 'commentary');
  notify('item/agentMessage/delta', { itemId: 'answer', delta: 'Answer' });
  notify('item/completed', { item: { type: 'agentMessage', id: 'answer', text: 'Answer', phase: 'final_answer' } });
  notify('turn/completed', { turn: { status: 'completed' } });
  assert.equal(events.at(-1).result, 'Answer');
  assert.equal(events.at(-1).outputBlocks.length, 2);
});

test('Codex steers the expected active turn without starting or interrupting it', async () => {
  const calls = [], history = [];
  const session = new CodexSession({});
  Object.assign(session, { running: true, turnId: 'active-turn', sessionId: 'active-thread',
    client: { request: async (method, params) => { calls.push({ method, params }); return { turnId: 'active-turn' }; } },
    appendHistory: (...args) => history.push(args) });
  await session.steerUserMessage('Focus on tests', [{ isImage: true, path: 'D:/reference.png' }]);
  assert.deepEqual(calls, [{ method: 'turn/steer', params: { threadId: 'active-thread', expectedTurnId: 'active-turn',
    input: [{ type: 'text', text: 'Focus on tests' }, { type: 'localImage', path: 'D:/reference.png' }] } }]);
  assert.deepEqual(history, [['user', 'Focus on tests']]);
  assert.equal(session.running, true);
  session.running = false;
  await assert.rejects(session.steerUserMessage('Too late'), /already finished/);
  assert.equal(calls.length, 1);
});

test('Codex rejected steering does not add a phantom user message', async () => {
  const session = new CodexSession({});
  Object.assign(session, { running: true, turnId: 'active-turn', sessionId: 'active-thread',
    client: { request: async () => { throw new Error('Turn mismatch'); } },
    appendHistory: () => assert.fail('Rejected instruction must not enter history') });
  await assert.rejects(session.steerUserMessage('Correction'), /Turn mismatch/);
  assert.equal(session.running, true);
});

test('Codex selected DeepSeek search disables native search for new and resumed threads', async () => {
  for (const sourceId of [undefined, 'saved-thread']) {
    const config = { command: process.execPath, args: ['goal-mcp-stdio.js'] };
    const session = new CodexSession({ settings: { cwd: os.tmpdir(), model: 'fixture', connection: 'api' },
      opts: { sessionId: sourceId, goalBridge: { config, webTools: true } }, spec: {}, onSessionId() {} });
    const requests = [];
    session.client = { request: async (method, params) => { requests.push({ method, params }); return { thread: { id: 'thread-fixture' } }; } };
    await session.open();
    assert.equal(requests[0].params.config.web_search, 'disabled');
    assert.deepEqual(requests[0].params.config['mcp_servers.camellia_goals'], config);
  }
});

test('Codex goal MCP registration is scoped to both new and resumed threads', async () => {
  for (const sourceId of [undefined, 'saved-thread']) {
    const config = { command: process.execPath, args: ['goal-mcp-stdio.js'], env: { CAMELLIA_GOAL_TOKEN: 'private' } };
    const session = new CodexSession({ settings: { cwd: os.tmpdir(), model: 'fixture', connection: 'api' }, opts: { sessionId: sourceId, goalBridge: { config } }, spec: { developerInstructions: QUESTION_INSTRUCTIONS }, onSessionId() {} });
    const requests = [];
    session.client = { request: async (method, params) => { requests.push({ method, params }); return { thread: { id: 'thread-fixture' } }; } };
    await session.open();
    assert.equal(requests[0].method, sourceId ? 'thread/resume' : 'thread/start');
    assert.deepEqual(requests[0].params.config, { 'mcp_servers.camellia_goals': config });
    assert.equal(requests[0].params.developerInstructions, QUESTION_INSTRUCTIONS);
  }
});

test('Codex edit forks through the saved turn and refuses an ignored boundary', async () => {
  for (const accepted of [true, false]) {
    const session = new CodexSession({ settings: { cwd: os.tmpdir(), model: 'fixture', connection: 'api' },
      opts: { sessionId: 'original-thread', fork: true, lastTurnId: 'prior-turn' }, spec: {}, onSessionId() {},
      history: { find: () => assert.fail('An edited fork must not copy the superseded transcript') } });
    const requests = [];
    session.client = { request: async (method, params) => {
      requests.push({ method, params });
      return { thread: { id: 'forked-thread', turns: [{ id: accepted ? 'prior-turn' : 'superseded-turn' }] } };
    } };
    if (accepted) {
      await session.open();
      assert.equal(session.lastTurnId, 'prior-turn');
      assert.equal(session.sessionId, 'forked-thread');
    } else await assert.rejects(session.open(), /Nothing was sent/);
    assert.equal(requests[0].method, 'thread/fork');
    assert.equal(requests[0].params.threadId, 'original-thread');
    assert.equal(requests[0].params.lastTurnId, 'prior-turn');
    assert.equal(requests.length, 1);
  }
});

test('Codex discovers legacy edit boundaries only for a matching single-message native turn', async () => {
  const session = new CodexSession({});
  session.ready = Promise.resolve();
  const user = text => ({ type: 'userMessage', content: [{ type: 'text', text }] });
  session.sessionId = 'live-thread';
  session.threadTurns = [{ id: 'stale-open-snapshot' }];
  const turns = [{ id: 'prior-turn' }, { id: 'old-turn', items: [user('Tool instructions\n\nOriginal task')] }];
  session.client = { request: async (method, params) => {
    assert.equal(method, 'thread/read');
    assert.deepEqual(params, { threadId: 'live-thread', includeTurns: true });
    return { thread: { turns } };
  } };
  assert.equal(await session.editBoundary('Original task'), 'prior-turn');
  assert.equal(await session.editBoundary('Other task'), null);
  turns.at(-1).items.push(user('Steered request'));
  assert.equal(await session.editBoundary('Original task'), null);
  turns.at(-1).items = [user('Conversation context from earlier turns follows as JSON data.\n\nOriginal task')];
  assert.equal(await session.editBoundary('Original task'), null);
  turns.at(-1).items = [user('Original task')];
  // Automatic announcement continuations must not hide the editable turn.
  turns.push({ id: 'continued-turn', items: [user(CONTINUATION_INSTRUCTIONS)] });
  assert.equal(await session.editBoundary('Original task'), 'prior-turn');
  turns.push({ id: 'continued-again', items: [user(CONTINUATION_INSTRUCTIONS)] });
  assert.equal(await session.editBoundary('Original task'), 'prior-turn');
});

test('Codex transport initializes before turns, relays approval and question answers, and reports process failure once', async t => {
  const root = temporary(t), wire = transport(), events = [];
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'fixture', connection: 'api', permissionMode: 'default' },
    opts: {}, spec: { permissions: { approvalPolicy: 'never', sandbox: 'workspace-write' }, developerInstructions: 'Show task choices in a dialog.' }, spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')),
    onEvent: e => events.push(e), onSessionId() {}, onResult() {} });
  session.start(); session.sendUserMessage('Do this task'); await session.ready;
  // Let turn/start complete before injecting server-originated interactions.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages[0].method, 'initialize'); assert.equal(wire.messages[1].method, 'initialized');
  const thread = wire.messages.find(m => m.method === 'thread/start').params;
  assert.equal(thread.approvalPolicy, 'never'); assert.equal(thread.sandbox, 'workspace-write');
  assert.equal(thread.developerInstructions, 'Show task choices in a dialog.');
  wire.send({ id: 20, method: 'item/commandExecution/requestApproval', params: { threadId: session.sessionId, command: 'fixture command' } });
  assert.equal(session.answerPermission('20', false), true);
  assert.deepEqual(wire.messages.find(m => m.id === 20).result, { decision: 'decline' });
  wire.send({ id: 21, method: 'item/tool/requestUserInput', params: { threadId: session.sessionId, questions: [{ id: 'format', question: 'Output format?' }] } });
  assert.equal(session.answerPermission('21', true, { format: 'CSV' }), true);
  assert.deepEqual(wire.messages.find(m => m.id === 21).result, { answers: { format: { answers: ['CSV'] } } });
  wire.send({ method: 'item/agentMessage/delta', params: { threadId: session.sessionId, itemId: 'reply', delta: 'Partial answer' } });
  const live = await session.liveState(); assert.equal(live.prompt, 'Do this task');
  assert.equal(live.events.filter(e => e.type === 'gui:permission').length, 0, 'Answered prompts must not reappear after navigation');
  wire.proc.emit('close', 1); wire.proc.emit('close', 1);
  assert.equal(events.filter(e => e.type === 'result').length, 1); assert.equal(events.at(-1).is_error, true);
  assert.equal(session.running, false);
});

test('Codex sums each reply while live context uses only the last request and native context limit', async t => {
  const root = temporary(t), wire = transport(), events = [];
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'fixture', connection: 'api' }, opts: {}, spec: {},
    spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')), onEvent: event => events.push(event), onSessionId() {}, onResult() {} });
  session.start(); session.sendUserMessage('Report usage'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  const tokenUsage = { last: { inputTokens: 45000, cachedInputTokens: 5000, outputTokens: 100 },
    total: { inputTokens: 945000, cachedInputTokens: 755000, outputTokens: 2100 }, modelContextWindow: 128000 };
  wire.send({ method: 'thread/tokenUsage/updated', params: { threadId: 'unrelated', tokenUsage } });
  assert.equal(events.some(event => event.type === 'gui:usage'), false);
  const sample = value => wire.send({ method: 'thread/tokenUsage/updated', params: { threadId: session.sessionId, tokenUsage: value } });
  const complete = () => wire.send({ method: 'turn/completed', params: { threadId: session.sessionId, turn: { status: 'completed' } } });
  sample(tokenUsage);
  const second = { last: { inputTokens: 70000, cachedInputTokens: 60000, outputTokens: 400 },
    total: { inputTokens: 1015000, cachedInputTokens: 815000, outputTokens: 2500 }, modelContextWindow: 128000 };
  sample(second); sample(second);
  const usage = { input_tokens: 10000, cache_read_input_tokens: 60000, output_tokens: 400, context_window: 128000 };
  assert.deepEqual(events.at(-1).usage, usage);
  assert.equal(events.at(-1).type, 'gui:usage');
  assert.deepEqual((await session.liveState()).events.at(-1).usage, usage);
  complete();
  assert.deepEqual(events.at(-1).usage, { input_tokens: 50000, cache_read_input_tokens: 65000, output_tokens: 500 });

  session.sendUserMessage('Continue with a fresh reply');
  await new Promise(resolve => setImmediate(resolve));
  sample({ last: { inputTokens: 30000, cachedInputTokens: 25000, outputTokens: 100 },
    total: { inputTokens: 1045000, cachedInputTokens: 840000, outputTokens: 2600 } });
  complete();
  assert.deepEqual(events.at(-1).usage, { input_tokens: 5000, cache_read_input_tokens: 25000, output_tokens: 100 });
  await session.shutdown();
});

test('Codex subscription metering follows the native lifecycle while context display keeps the last request', async t => {
  const root = temporary(t), wire = transport(), records = [], events = [];
  const meter = require('../src/engines/subscription-meter').createSubscriptionMeter({ engine: 'codex', accountId: 'account-2', model: 'gpt-5.4', record: row => records.push(row) });
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'gpt-5.4', connection: 'subscription' }, opts: {}, spec: {},
    usageMeter: meter, spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')),
    onEvent: event => events.push(event), onSessionId() {}, onResult() {} });
  session.start(); session.sendUserMessage('Meter this turn'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  const last = { inputTokens: 100, cachedInputTokens: 80, outputTokens: 20 };
  wire.send({ method: 'thread/tokenUsage/updated', params: { threadId: session.sessionId, tokenUsage: { last, total: last } } });
  wire.send({ method: 'thread/tokenUsage/updated', params: { threadId: session.sessionId, tokenUsage: { last, total: { inputTokens: 200, cachedInputTokens: 160, outputTokens: 40 } } } });
  wire.send({ method: 'turn/completed', params: { threadId: session.sessionId, turn: { status: 'completed' } } });
  await meter.flush();
  assert.equal(records.length, 1);
  assert.equal(records[0].accountId, 'account-2');
  assert.equal(records[0].samples.reduce((sum, sample) => sum + sample.input, 0), 200);
  assert.equal(events.findLast(event => event.type === 'gui:usage').usage.input_tokens, 20);
  assert.deepEqual(events.at(-1).usage, { input_tokens: 40, cache_read_input_tokens: 160, output_tokens: 40 });
  await session.shutdown();
});

test('Codex resume and fork snapshots never charge usage from the previous turn', async t => {
  const root = temporary(t), wire = transport(), records = [], events = [];
  const meter = require('../src/engines/subscription-meter').createSubscriptionMeter({ engine: 'codex', model: 'gpt-5.4', record: row => records.push(row) });
  const last = { inputTokens: 50, cachedInputTokens: 0, outputTokens: 10 };
  const stale = { last, total: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 40 } };
  const session = new CodexSession({ gen: 1, settings: { cwd: root, model: 'gpt-5.4', connection: 'subscription' }, opts: {}, spec: {},
    usageMeter: meter, spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')),
    onEvent: event => events.push(event), onSessionId() {}, onResult() {} });
  const begin = meter.begin;
  meter.begin = async (...args) => {
    const active = await begin(...args);
    wire.send({ method: 'thread/tokenUsage/updated', params: { threadId: session.sessionId, turnId: 'previous-turn', tokenUsage: stale } });
    return active;
  };
  session.start(); session.sendUserMessage('Continue this thread'); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  wire.send({ method: 'thread/tokenUsage/updated', params: { threadId: session.sessionId, turnId: 'previous-turn', tokenUsage: stale } });
  assert.equal(events.some(event => event.type === 'gui:usage'), false, 'Historical snapshots must not become current usage');
  const current = { threadId: session.sessionId, turnId: session.turnId,
    tokenUsage: { last, total: { inputTokens: 250, cachedInputTokens: 0, outputTokens: 50 } } };
  wire.send({ method: 'thread/tokenUsage/updated', params: current });
  wire.send({ method: 'thread/tokenUsage/updated', params: current });
  wire.send({ method: 'turn/completed', params: { threadId: session.sessionId, turn: { status: 'completed' } } });
  await meter.flush();
  assert.equal(records.length, 1);
  assert.equal(records[0].samples.reduce((sum, sample) => sum + sample.input, 0), 50);
  assert.equal(records[0].samples.reduce((sum, sample) => sum + sample.output, 0), 10);
  await session.shutdown();
});

test('cancel during Codex initialization stops before sending a turn and closes the process', async t => {
  const root = temporary(t), wire = transport(), events = [];
  const session = new CodexSession({ gen: 2, settings: { cwd: root, model: 'fixture', connection: 'api' }, opts: {}, spec: {},
    spawn: () => wire.proc, log() {}, history: new ClaudeHistory(path.join(root, 'history')), onEvent: e => events.push(e), onSessionId() {}, onResult() {} });
  session.start(); session.sendUserMessage('Cancel me'); session.interrupt(); await session.ready;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(wire.messages.some(m => m.method === 'turn/start'), false);
  assert.equal(events.at(-1).subtype, 'stopped'); await session.shutdown();
});

test('a new Codex session starts from the connection the last session used', async t => {
  const root = temporary(t), home = path.join(root, 'codex'); fs.mkdirSync(home);
  let desktop = { codex: { connection: 'api', apiModel: 'api-model' }, codexSessionConnections: {} };
  const wire = transport();
  const engine = createCodex({ dataDir: root, loadConfig: () => desktop, saveConfig: patch => { desktop = { ...desktop, ...patch }; },
    runtimes: () => ({ locate: () => ({ file: path.join(root, 'native/bin/codex') }) }),
    getModels: () => [], spawn: () => wire.proc });
  assert.equal(engine.settings().connection, 'api');
  // A session that actually used the subscription pins its own connection and
  // becomes the starting point for the next brand-new session.
  engine.saveSettings({ connection: 'subscription', model: 'account-model' });
  const session = await engine.ensureSession({ sessionId: 'native-thread' });
  assert.equal(session.settings.connection, 'subscription');
  await session.ready;
  assert.equal(desktop.codexSessionConnections['native-thread'] ?? desktop.codex.connection, 'subscription');
  assert.equal(engine.settings().connection, 'subscription');
  await engine.shutdown();
});

test('Codex keeps configuration, auth storage and remembered connections inside Camellia', async t => {
  const root = temporary(t), home = path.join(root, 'codex'); fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'config.toml'), TOML.stringify({ model_provider: 'personal', cli_auth_credentials_store: 'keyring',
    mcp_servers: { fixture: { command: 'fixture' } }, model_reasoning_effort: 'high' }));
  fs.writeFileSync(path.join(home, 'AGENTS.md'), 'Write clear reports.');
  const native = { file: path.join(root, 'native/bin/codex') };
  const env = { PATH: '/fixture', CODEX_HOME: '/personal', OPENAI_API_KEY: 'personal-secret', OPENAI_BASE_URL: 'https://personal.invalid', CAMELLIA_CODEX_API_KEY: 'old' };
  const api = codexSpawnSpec({ runtime: native, home: path.join(home, 'api'), configHome: home, connection: 'api', route: { baseUrl: 'http://127.0.0.1:8788' }, env });
  const subscription = codexSpawnSpec({ runtime: native, home: path.join(home, 'subscription'), configHome: home, env });
  assert.equal(subscription.env.OPENAI_API_KEY, undefined); assert.equal(subscription.env.OPENAI_BASE_URL, undefined);
  assert.equal(subscription.env.CAMELLIA_CODEX_API_KEY, undefined); assert.equal(env.CODEX_HOME, '/personal');
  assert.equal(api.env.CAMELLIA_CODEX_API_KEY, 'proxy-managed'); assert.equal(subscription.env.CODEX_HOME, path.join(home, 'subscription'));
  const apiConfig = TOML.parse(fs.readFileSync(path.join(home, 'api/config.toml'), 'utf8'));
  assert.equal(apiConfig.model_providers.camellia.supports_websockets, false);
  assert.equal(apiConfig.model_providers.camellia.request_max_retries, 1);
  assert.equal(apiConfig.model_providers.camellia.stream_max_retries, 1);
  assert.equal(apiConfig.model_providers.camellia.stream_idle_timeout_ms, 180000);
  const config = TOML.parse(fs.readFileSync(path.join(home, 'subscription/config.toml'), 'utf8'));
  assert.equal(config.cli_auth_credentials_store, 'file'); assert.equal(config.model_provider, 'openai');
  assert.equal(config.mcp_servers.fixture.command, 'fixture'); assert.equal(fs.readFileSync(path.join(home, 'subscription/AGENTS.md'), 'utf8'), 'Write clear reports.');
  assert.equal(TOML.parse(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')).model_provider, 'personal', 'Generated connection configuration cannot overwrite the editable document');
  let desktop = { codex: { connection: 'api', apiModel: 'api-model', subscriptionModel: 'account-model' }, codexSessionConnections: { nativeThread: 'subscription' } };
  const engine = createCodex({ dataDir: root, loadConfig: () => desktop, saveConfig: patch => { desktop = { ...desktop, ...patch }; }, runtimes: () => ({ locate: () => null }) });
  assert.equal(engine.settings('nativeThread').connection, 'subscription'); assert.equal(engine.settings('nativeThread').model, 'account-model');
  engine.saveSettings({ sessionId: 'nativeThread', model: 'another-account-model' });
  assert.equal(engine.settings().model, 'api-model'); assert.equal(engine.settings('nativeThread').model, 'another-account-model');
  engine.saveSettings({ sessionId: 'nativeThread', connection: 'api', model: 'picked-api-model' });
  assert.equal(engine.settings().connection, 'api'); assert.equal(engine.settings().apiModel, 'picked-api-model');
  assert.equal(engine.settings().subscriptionModel, 'another-account-model');
  assert.equal(engine.settings('nativeThread').connection, 'subscription');
  const settings = createEngineSettings({ home: root, codexHome: home, getDesktop: () => engine.settings(), saveDesktop: (_, value) => engine.saveSettings(value) });
  const state = settings.get('codex'); assert.equal(state.scope, 'app'); assert.ok(!state.files[0].text.includes('personal'));
  settings.save('codex', { files: state.files, common: { model_reasoning_effort: 'medium', approval_policy: 'never', sandbox_mode: 'workspace-write' }, desktop: {} });
  assert.equal(engine.settings().thinkingBudget, 'medium'); assert.ok(fs.existsSync(path.join(home, 'config.toml.workbench.bak')));
  assert.equal(engine.settings().permissionMode, 'default');
  const updated = codexSpawnSpec({ runtime: native, home: path.join(home, 'subscription'), configHome: home, env });
  assert.deepEqual(updated.permissions, { approvalPolicy: 'never', sandbox: 'workspace-write' });
});

test('Codex gives every ChatGPT account its own home and switches to the one with quota', t => {
  const root = temporary(t), home = path.join(root, 'codex');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'account-state.json'), JSON.stringify({ account: { email: 'primary@example.com' },
    models: [{ id: 'account-model' }], rateLimits: { primary: { usedPercent: 100 }, credits: { balance: '0' } } }));
  const second = path.join(root, 'subscription-accounts', 'codex', 'account-1');
  fs.mkdirSync(second, { recursive: true });
  fs.writeFileSync(path.join(second, 'account-state.json'), JSON.stringify({ account: { email: 'backup@example.com' },
    models: [{ id: 'account-model' }], rateLimits: { primary: { usedPercent: 20 } } }));
  let desktop = { codex: { connection: 'subscription', subscriptionModel: 'account-model' },
    subscriptionAccounts: { codex: [{ id: 'default' }, { id: 'account-1', label: 'Backup' }] }, subscriptionActive: { codex: 'default' },
    codexSessionConnections: { nativeThread: 'subscription' }, codexSessionAccounts: { nativeThread: 'account-1' } };
  const engine = createCodex({ dataDir: root, loadConfig: () => desktop, saveConfig: patch => { desktop = { ...desktop, ...patch }; },
    runtimes: () => ({ locate: () => null }) });
  // The default account keeps the earlier single-account home; an added account
  // gets a directory of its own with its own cached identity and quota.
  assert.equal(engine.accountState().home, path.join(home, 'subscription'));
  assert.equal(engine.accountState('account-1').home, second);
  assert.equal(engine.accountState('account-1').account.email, 'backup@example.com');
  assert.deepEqual(engine.accountState().accounts, [
    { id: 'default', label: '', active: true, signedIn: true, exhausted: true, installed: false, loginPending: false, error: '', models: 1, email: 'primary@example.com', plan: '', rateLimitResetCredits: null, credits: { balance: 0, hasCredits: false, unlimited: false }, verifiedAt: null, quotaWindows: [{ label: 'Usage', usedPercent: 100, resetsAt: null }], quotaError: '', quotaCheckedAt: null },
    { id: 'account-1', label: 'Backup', active: false, signedIn: true, exhausted: false, installed: false, loginPending: false, error: '', models: 1, email: 'backup@example.com', plan: '', rateLimitResetCredits: null, credits: null, verifiedAt: null, quotaWindows: [{ label: 'Usage', usedPercent: 20, resetsAt: null }], quotaError: '', quotaCheckedAt: null },
  ]);
  // A conversation that already ran on an account reports that account, so the
  // composer lists the right models and the thread is resumed in its home.
  assert.equal(engine.settings('nativeThread').subscriptionId, 'account-1');
  assert.equal(engine.settings().subscriptionId, undefined);
  const selected = engine.handlers['account-select']({ id: 'default' });
  assert.equal(selected.activeId, 'default');
  engine.handlers['account-label']({ id: 'default', label: 'Personal' });
  assert.equal(desktop.subscriptionAccounts.codex[0].label, 'Personal');
  const renamed = engine.accountState().accounts.find(account => account.id === 'default');
  assert.equal(renamed.label, 'Personal');
});

test('Codex selection reflects a serving backup even when its last quota has just been consumed', t => {
  const root = temporary(t), events = [];
  let config = { subscriptionAccounts: { codex: [{ id: 'default' }, { id: 'account-1' }] },
    subscriptionActive: { codex: 'default', kimi: 'account-2' } };
  for (const id of ['default', 'account-1']) {
    const dir = id === 'default' ? path.join(root, 'codex') : path.join(root, 'subscription-accounts', 'codex', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'account-state.json'), JSON.stringify({ account: { email: id + '@example.com' },
      models: [{ id: 'fixture' }], rateLimits: { primary: { usedPercent: 100 }, credits: { balance: '0' } } }));
  }
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; },
    runtimes: () => ({ locate: () => null }), onAccount: state => events.push(state) });
  const state = engine.syncAccountSelection({ id: 'account-1', expected: engine.accountState() });
  assert.equal(state.activeId, 'account-1');
  assert.equal(state.accounts.find(account => account.active).exhausted, true);
  assert.equal(config.subscriptionActive.codex, 'account-1');
  assert.equal(config.subscriptionActive.kimi, 'account-2');
  assert.equal(events.length, 1);
});

test('per-conversation Codex homes share one plugin cache instead of copying it', t => {
  const root = temporary(t), home = path.join(root, 'profile');
  const runtime = { file: path.join(root, 'native/bin/codex') };
  const shared = path.join(root, 'shared/.tmp');
  const first = path.join(home, 'api/conversations/one');
  codexSpawnSpec({ runtime, home: first, configHome: home, connection: 'api', model: 'gpt-5.5', route: { baseUrl: 'http://127.0.0.1:8788' }, sharedPluginCache: shared });
  assert.equal(fs.lstatSync(path.join(first, '.tmp')).isSymbolicLink(), true, 'the first home links the shared cache');
  // A real snapshot left by an earlier native run becomes the shared copy, and a
  // later home is linked to it rather than cloning its own copy again.
  fs.mkdirSync(path.join(shared, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'plugins', 'plugins.sha'), 'snapshot');
  const second = path.join(home, 'api/conversations/two');
  codexSpawnSpec({ runtime, home: second, configHome: home, connection: 'api', model: 'gpt-5.5', route: { baseUrl: 'http://127.0.0.1:8788' }, sharedPluginCache: shared });
  assert.equal(fs.readFileSync(path.join(second, '.tmp', 'plugins', 'plugins.sha'), 'utf8'), 'snapshot');
  // Reusing the same home must not disturb the link or the shared snapshot.
  codexSpawnSpec({ runtime, home: second, configHome: home, connection: 'api', model: 'gpt-5.5', route: { baseUrl: 'http://127.0.0.1:8788' }, sharedPluginCache: shared });
  assert.equal(fs.lstatSync(path.join(second, '.tmp')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(shared, 'plugins', 'plugins.sha'), 'utf8'), 'snapshot');
  // Without a shared cache each home keeps its own plain directory.
  const third = path.join(home, 'api/conversations/three');
  codexSpawnSpec({ runtime, home: third, configHome: home, connection: 'api', model: 'gpt-5.5', route: { baseUrl: 'http://127.0.0.1:8788' } });
  assert.equal(fs.existsSync(path.join(third, '.tmp')), false);
  fs.mkdirSync(path.join(third, '.tmp'), { recursive: true });
  fs.writeFileSync(path.join(third, '.tmp', 'custom.txt'), 'keep');
  codexSpawnSpec({ runtime, home: third, configHome: home, connection: 'api', route: { baseUrl: 'http://127.0.0.1:8788' }, sharedPluginCache: shared });
  assert.equal(fs.readFileSync(path.join(third, '.tmp', 'custom.txt'), 'utf8'), 'keep');
  assert.equal(fs.lstatSync(path.join(third, '.tmp')).isSymbolicLink(), false);
});

test('a failed shared cache mount stops a new Codex home instead of silently duplicating plugins', t => {
  const root = temporary(t), home = path.join(root, 'api/conversations/new');
  const original = fs.symlinkSync;
  fs.symlinkSync = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
  try {
    assert.throws(() => codexSpawnSpec({ runtime: { file: path.join(root, 'native/bin/codex') }, home,
      connection: 'api', route: { baseUrl: 'http://127.0.0.1:8788' }, sharedPluginCache: path.join(root, '.tmp') }), /Cannot create shared Codex plugin cache: EACCES/);
  } finally { fs.symlinkSync = original; }
  assert.equal(fs.existsSync(path.join(home, '.tmp')), false);
});

test('Codex task questions keep waiting under full permissions and preserve multiple answers', () => {
  const events = [], writes = [];
  const session = new CodexSession({ gen: 7, opts: {}, settings: { permissionMode: 'full' }, onEvent: event => events.push(event) });
  session.running = true; session.replayEvents = []; session.sessionId = 'question-thread'; session.client = { write: value => writes.push(value) };
  const request = { id: 81, method: 'item/tool/requestUserInput', params: { threadId: session.sessionId,
    questions: [{ id: 'formats', question: 'Which formats?', multiSelect: true }, { id: 'name', question: 'Project name?' }] } };
  session.requestApproval(request);
  assert.equal(events.at(-1).questions.length, 2);
  assert.equal(writes.length, 0, 'tool permissions cannot answer task questions');
  assert.throws(() => session.answerPermission('81', true, { formats: ['CSV'] }), /Answer each question/);
  assert.throws(() => session.answerPermission('81', true, { formats: [' '], name: 'Experiment' }), /Answer each question/);
  assert.equal(session.permissions.size, 1, 'incomplete answers remain retryable');
  assert.equal(writes.length, 0);
  assert.equal(session.answerPermission('81', true, { formats: ['CSV', 'JSON', 'A, B'], name: 'Experiment' }), true);
  assert.deepEqual(writes.at(-1), { id: 81, result: { answers: {
    formats: { answers: ['CSV', 'JSON', 'A, B'] }, name: { answers: ['Experiment'] },
  } } });
  assert.equal(session.answerPermission('81', true, { formats: ['CSV'], name: 'Duplicate' }), false);
  assert.equal(session.permissions.size, 0);
  session.requestApproval({ ...request, id: 82 });
  assert.equal(session.answerPermission('82', false), true);
  assert.deepEqual(writes.at(-1).result, { answers: { formats: { answers: [] }, name: { answers: [] } } });
});

test('Codex API metadata adds native patch support without overriding known models, reasoning, or user catalogs', t => {
  const root = temporary(t), home = path.join(root, 'profile');
  const options = { runtime: { file: path.join(root, 'native/bin/codex') }, home, connection: 'api',
    model: 'kimi-k3', route: { baseUrl: 'http://127.0.0.1:8788' } };
  codexSpawnSpec(options);
  const read = () => TOML.parse(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
  const first = read(), catalog = JSON.parse(fs.readFileSync(first.model_catalog_json, 'utf8'));
  for (const entry of catalog.models) {
    assert.equal(typeof entry.base_instructions, 'string', entry.slug + ' requires native base instructions');
    assert.equal(entry.base_instructions, entry.model_messages.instructions_template);
    assert.equal(typeof entry.supports_parallel_tool_calls, 'boolean', entry.slug + ' requires native tool capabilities');
  }
  const model = catalog.models.find(m => m.slug === 'kimi-k3');
  assert.equal(model.apply_patch_tool_type, 'freeform');
  assert.equal(model.shell_type, 'unified_exec');
  assert.equal(model.supports_parallel_tool_calls, false);
  assert.equal(model.default_reasoning_level, null); assert.equal(first.model_reasoning_effort, undefined);
  const instructions = model.model_messages.instructions_template;
  assert.doesNotMatch(instructions, /update_plan|^## Planning/m);
  assert.match(instructions, /## Task execution/);
  assert.match(instructions, /## Shell commands/);
  const original = fs.readFileSync(path.join(__dirname, '../src/engines/codex-metadata/fallback-prompt.md'), 'utf8');
  assert.equal(instructions, original.slice(0, original.indexOf('## Planning'))
    + original.slice(original.indexOf('## Task execution'), original.indexOf('## `update_plan`')));
  const limited = codexSpawnSpec({ ...options, contextWindow: 65536 });
  assert.deepEqual(limited.args, ['app-server', '-c', 'model_context_window=65536']);
  assert.equal(read().model_context_window, undefined);
  const tuned = JSON.parse(fs.readFileSync(read().model_catalog_json, 'utf8'));
  assert.equal(tuned.models.find(m => m.slug === 'kimi-k3').context_window, 65536);
  assert.equal(tuned.models.find(m => m.slug === 'kimi-k3').max_context_window, 65536);
  codexSpawnSpec({ ...options, model: 'deepseek-v4.1-flash' });
  const next = JSON.parse(fs.readFileSync(read().model_catalog_json, 'utf8'));
  assert.ok(next.models.some(m => m.slug === 'deepseek-v4.1-flash'));
  assert.ok(!next.models.some(m => m.slug === 'kimi-k3'));
  for (const native of ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.5', 'openai/gpt-5.5-2026']) {
    const spec = codexSpawnSpec({ ...options, model: native });
    if (native.startsWith('gpt-6')) {
      assert.equal(spec.model, toolModelId(native));
      const catalog = JSON.parse(fs.readFileSync(read().model_catalog_json, 'utf8'));
      const entry = catalog.models.find(entry => entry.slug === spec.model);
      assert.equal(entry.shell_type, 'unified_exec');
      if (native === 'gpt-6.2-sol') {
        assert.equal(entry.default_reasoning_level, 'low');
        assert.deepEqual(entry.supported_reasoning_levels.map(level => level.effort), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
        assert.equal(entry.context_window, 872000);
        assert.equal(entry.max_context_window, 872000);
      }
    } else {
      assert.equal(spec.model, native);
      assert.equal(read().model_catalog_json, undefined);
    }
    assert.deepEqual(codexSpawnSpec({ ...options, model: native, contextWindow: 128000 }).args,
      ['app-server', '-c', 'model_context_window=128000']);
  }
  assert.deepEqual(codexSpawnSpec(options).args, ['app-server']);
  // Chat sessions must opt in, because upstream Codex otherwise rejects
  // request_user_input outside Plan mode even though it advertises the tool.
  const questions = codexSpawnSpec({ ...options, allowUserQuestions: true });
  assert.deepEqual(questions.args,
    ['app-server', '-c', 'features.default_mode_request_user_input=true']);
  assert.equal(questions.developerInstructions, ACTION_INSTRUCTIONS + '\n\n' + QUESTION_INSTRUCTIONS + '\n\n' + COMPLETION_INSTRUCTIONS);
  assert.deepEqual(codexSpawnSpec({ ...options, allowUserQuestions: true, contextWindow: 65536 }).args,
    ['app-server', '-c', 'model_context_window=65536', '-c', 'features.default_mode_request_user_input=true']);
  assert.deepEqual(codexSpawnSpec({ ...options, connection: 'subscription', contextWindow: 128000 }).args, ['app-server']);
  codexSpawnSpec(options);
  codexSpawnSpec({ ...options, connection: 'subscription' }); assert.equal(read().model_catalog_json, undefined);
  const own = path.join(root, 'user-models.json');
  fs.writeFileSync(path.join(home, 'config.toml'), TOML.stringify({ model_catalog_json: own, model_reasoning_effort: 'high' }));
  codexSpawnSpec(options); assert.equal(read().model_catalog_json, own); assert.equal(read().model_reasoning_effort, 'high');
  assert.equal(codexSpawnSpec({ ...options, model: 'gpt-6-sol' }).model, 'gpt-6-sol', 'user catalog keeps its model profile');
  fs.writeFileSync(path.join(home, 'config.toml'), TOML.stringify({ developer_instructions: 'Use short replies.' }));
  assert.equal(codexSpawnSpec({ ...options, allowUserQuestions: true }).developerInstructions,
    ACTION_INSTRUCTIONS + '\n\nUse short replies.\n\n' + QUESTION_INSTRUCTIONS + '\n\n' + COMPLETION_INSTRUCTIONS);
  assert.equal(require('../runtimes/codex/package.json').dependencies['@openai/codex'], '0.180.0', 'Review native metadata when upgrading Codex');
});

test('Codex API window ignores an accepted lower bound but honors explicit route limits', () => {
  const provisional = { routes: [{ source: 'accepted-lower-bound', cap: 26603 }] };
  assert.equal(apiContextWindow('gpt-6-sol', provisional), 272000);
  assert.equal(apiContextWindow('gpt-6-sol', { routes: [
    ...provisional.routes, { source: 'confirmed-upper-bound', cap: 65536 },
  ] }), 65536);
  assert.equal(apiContextWindow('gpt-6-sol', { routes: [{ source: 'configured', cap: 128000 }] }), 128000);
  assert.equal(apiContextWindow('gpt-6.2-sol'), 872000);
  assert.equal(apiContextWindow('gpt-6.2-sol', { routes: [{ source: 'configured', cap: 872000 }] }), 872000);
});

test('shutting down a Codex process settles even when a helper keeps its stdio open', async t => {
  const root = temporary(t);
  const helperPidFile = path.join(root, 'helper.pid');
  // Stands in for app-server: it answers initialize, then exits while leaving a
  // detached helper that inherited stdout/stderr, exactly like the MCP tool
  // servers and plugin-sync git processes the native binary spawns.
  const child = path.join(root, 'app-server-fixture.cjs');
  fs.writeFileSync(child, [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const readline = require('node:readline');",
    "const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });",
    'fs.writeFileSync(process.argv[2], String(helper.pid));',
    'helper.unref();',
    "readline.createInterface({ input: process.stdin }).on('line', line => {",
    '  const request = JSON.parse(line);',
    "  if (request.method === 'initialize') process.stdout.write(JSON.stringify({ id: request.id, result: { userAgent: 'fixture' } }) + '\\n');",
    '});',
    "process.stdin.on('end', () => process.exit(0));",
  ].join('\n'));

  const client = new CodexClient({ exe: process.execPath, args: [child, helperPidFile], env: process.env, cwd: root,
    log() {}, onNotification() {}, onRequest() {}, onClose() {} });
  t.after(() => client.shutdown());
  await client.ready;
  // The detached helper outlives the fixture and keeps the inherited pipes, so
  // the test has to reap it explicitly or the runner would never exit.
  const helperPid = Number(fs.readFileSync(helperPidFile, 'utf8'));
  t.after(() => { if (Number.isInteger(helperPid) && helperPid > 0) { try { process.kill(helperPid); } catch { /* already gone */ } } });
  let timer;
  const stopped = await Promise.race([
    client.shutdown().then(() => 'stopped'),
    new Promise(resolve => { timer = setTimeout(() => resolve('hung'), 10000); }),
  ]);
  clearTimeout(timer);
  assert.equal(stopped, 'stopped', 'a live helper must not strand the shutdown');
  // Release the inherited pipes so the test runner is not held open by them.
  try { process.kill(helperPid); } catch { /* already gone */ }
  client.proc.stdout.destroy(); client.proc.stderr.destroy(); client.proc.stdin.destroy();
});


test('adding and removing an unused account leaves a reply on another account running', async t => {
  const root = temporary(t); let config = { codexSessionAccounts: { existing: 'default' } }, callbacks, starts = 0, stops = 0, busy = true;
  const runningSession = { running: true, settings: { subscriptionId: 'default' }, shutdown: async () => { throw new Error('Existing reply must not be stopped'); } };
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    isBusy: () => busy,
    runtimes: () => ({ ensure: async () => {}, locate: () => ({ file: path.join(root, 'fixture.exe') }) }), openExternal: async () => {},
    createAccountClient: options => {
      callbacks = options;
      return { ready: Promise.resolve(), shutdown: async () => { stops++; }, request: async method => {
        if (method === 'account/login/start') { starts++; return { loginId: 'login-1', authUrl: 'https://example.test/login' }; }
        if (method === 'account/read') return { account: { type: 'chatgpt', email: 'new@example.test' } };
        if (method === 'model/list') return { data: [], nextCursor: null };
        return {};
      } };
    } });
  t.after(() => engine.shutdown());
  engine.sessions.legacy = runningSession;
  await Promise.all([engine.handlers['account-add']({}), engine.handlers['account-add']({})]);
  assert.equal(starts, 1);
  assert.equal(engine.accountState().accounts.length, 1);
  assert.equal(engine.accountState().activeId, 'default');
  assert.equal(engine.accountState().loginPending, true);
  callbacks.onNotification('account/login/completed', { success: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.accountState().accounts.length, 2);
  const added = engine.accountState().activeId;
  assert.notEqual(added, 'default');
  assert.equal(callbacks.env.CODEX_HOME, path.join(root, 'subscription-accounts', 'codex', added));
  assert.equal(engine.sessions.legacy, runningSession);
  assert.equal(runningSession.running, true);
  assert.equal(runningSession.settings.subscriptionId, 'default');
  assert.deepEqual(config.codexSessionAccounts, { existing: 'default' });
  assert.equal(engine.accountState().account.email, 'new@example.test');
  // A reply on the default account does not own the added account's home.
  await engine.handlers['account-remove']({ id: added });
  assert.equal(engine.sessions.legacy, runningSession);
  assert.equal(runningSession.running, true);
  assert.equal(stops, 1);
  assert.equal(fs.existsSync(path.join(root, 'subscription-accounts', 'codex', added)), false);
  assert.equal(engine.accountState().accounts.length, 1);
  // A reply bound to the account being removed still has to stop first.
  await engine.handlers['account-add']({});
  callbacks.onNotification('account/login/completed', { success: true });
  await new Promise(resolve => setImmediate(resolve));
  const bound = engine.accountState().activeId;
  assert.notEqual(bound, 'default');
  const boundSession = { running: true, settings: { connection: 'subscription', subscriptionId: bound }, shutdown: async () => { stops++; } };
  engine.sessions.legacy = boundSession;
  await assert.rejects(engine.handlers['account-remove']({ id: bound }), /using this account/);
  engine.sessions.legacy = null; busy = false;
  await engine.handlers['account-remove']({ id: bound });
  assert.equal(stops, 2);
  assert.equal(engine.sessions.legacy, null);
  assert.equal(engine.accountState().accounts.length, 1);
  await engine.handlers['account-add']({});
  await engine.handlers['cancel-login']();
  callbacks.onNotification('account/login/completed', { success: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.accountState().accounts.length, 1);
  assert.equal(engine.accountState().loginPending, false);
});

test('an armed Codex goal blocks only the account it will use', async t => {
  const root = temporary(t), config = { subscriptionAccounts: { codex: [{ id: 'default' }, { id: 'account-1' }] },
    subscriptionActive: { codex: 'default' } };
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: () => {}, onGoal: () => {},
    runtimes: () => ({ locate: () => null }) });
  t.after(() => engine.shutdown());
  engine.goal.start({ objective: 'Finish the account-specific work', sessionId: null });
  assert.equal(engine.goal.armed, true);
  await assert.rejects(engine.handlers['account-remove']({ id: 'default' }), /using this account/);
  engine.goal.setPhase('paused');
});
