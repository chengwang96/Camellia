'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { removeTree } = require('./test-fs.cjs');
const { createComputerUse } = require('../src/engines/computer-use');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { RemoteReadModel } = require('../src/main/remote/read-model');
const { RemoteGateway } = require('../src/main/remote/gateway');
const { RemoteCommands } = require('../src/main/remote/commands');
const { RemoteAccess } = require('../src/main/remote/access');

function toolResult(structured = {}) {
  return { isError: false, content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
}

function computerFixture(root, events) {
  const clients = [];
  const browser = {
    port: 9300,
    async start() { return this; },
    async close() {},
    async saveSessionCookies() {},
  };
  const computer = createComputerUse({
    app: {},
    dataDir: path.join(root, 'data'),
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: true,
      chromeDevToolsMcp: path.join(root, 'fake-chrome-devtools-mcp') } }),
    log: () => {},
    onEvent: event => events.push(event),
    findChrome: () => 'C:\\Chrome\\chrome.exe',
    createMcpProcess: () => {
      const client = {
        async start() { return this; },
        async close() {},
        async listTools() {
          return { tools: ['new_page', 'select_page', 'list_pages', 'take_snapshot', 'take_screenshot',
            'click', 'fill', 'type_text', 'press_key'].map(name => ({ name })) };
        },
        async callTool(name, args) {
          if (name === 'new_page') return toolResult({});
          if (name === 'list_pages') return { ...toolResult({ pages: [{ pageId: 1, title: 'Fixture', url: args.url || 'https://example.com' }] }),
            content: [{ type: 'text', text: '1: Fixture (https://example.com)' }] };
          if (name === 'take_snapshot') return { ...toolResult({}), content: [{ type: 'text', text: 'button [Submit]' }] };
          if (name === 'take_screenshot') {
            fs.writeFileSync(args.filePath, Buffer.from('iVBORw0KGgo=', 'base64'));
            return { ...toolResult({}), content: [{ type: 'text', text: 'saved' }] };
          }
          return toolResult({});
        },
      };
      clients.push(client);
      return client;
    },
    createWebBrowser: () => browser,
  });
  return { computer, clients };
}

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-computer-use-'));
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  const events = [];
  let clock = 1000;
  const { computer } = computerFixture(root, events);
  const config = { sharedMeta: { workspaces: [{ id: 'workspace', name: 'Workspace', path: root }] },
    computerUse: { enabled: true, requireApproval: true } };
  const manager = new SharedConversations({
    dir: path.join(root, 'conversations'),
    loadConfig: () => config,
    saveConfig: patch => Object.assign(config, patch),
    computerUse: computer,
    drivers: Object.fromEntries(['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'].map(engine => [
      engine, { settings: () => ({ model: 'test' }), ensure() { throw new Error('not used'); } },
    ])),
    onEvent: event => events.push(event),
  });
  const access = new RemoteAccess({ file: path.join(root, 'devices.json'), now: () => clock });
  const reader = new RemoteReadModel(manager);
  const commands = new RemoteCommands({ file: path.join(root, 'commands.json'), access, reader, computerUse: computer });
  const gateway = new RemoteGateway({ access, reader, commands, computerUse: computer, validateHost: host => host === '127.0.0.1' });
  const conversation = manager.create('codex', 'workspace', 'Computer use');
  manager.append(conversation, { role: 'user', text: 'Do the task' });
  manager.append(conversation, { role: 'assistant', text: 'Working' });
  const invitation = access.invite(['workspace']);
  const request = access.request({ code: invitation.code, name: 'Android' });
  access.approve(request.id);
  const claimed = access.claim(request.id, request.claim);
  const device = structuredClone(access.authenticate(claimed.token));
  const active = { c: conversation, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token',
    assistant: [], text: '', permissions: new Map(), events: [], eventSeq: 0, startedAt: Date.now(), cancelled: false,
    finished: false };
  manager.active.set(conversation.id, active);
  context.after(async () => {
    await gateway.stop();
    manager.closeGoalTools();
    removeTree(root);
  });
  return { root, events, computer, manager, reader, commands, gateway, conversation, device, access, active };
}

async function waitFor(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out');
}

test('remote projection hides internals and exposes a stable approval card', async context => {
  const f = fixture(context);
  const started = f.computer.start(f.active, {
    run_token: 'token', target: { kind: 'web', url: 'https://example.com/app' },
    title: 'Example', goal: 'Submit the form',
  });
  await waitFor(() => f.computer.view(f.conversation.id)?.status === 'awaiting_approval');
  const snapshot = f.reader.snapshot(f.device, f.conversation.id);
  assert.equal(snapshot.computerUse.taskId, f.computer.view(f.conversation.id).task_id);
  assert.equal(snapshot.computerUse.status, 'awaiting_approval');
  assert.equal(snapshot.computerUse.actionable, true);
  assert.equal(snapshot.computerUse.target.url, 'https://example.com/app');
  assert.equal(snapshot.computerUse.preview, undefined);
  assert.equal(typeof snapshot.computerUse.fingerprint, 'string');
  assert.notEqual(snapshot.computerUse.fingerprint,
    require('../src/main/remote/computer-use').projectTask({ ...f.computer.view(f.conversation.id),
      task_id: 'different-task' }, 'control').fingerprint);
  assert.equal(snapshot.live.approvals.length, 0);
  await f.computer.deny(f.conversation.id, snapshot.computerUse.taskId);
  await started;
});

test('a control device can approve, confirm a new origin and stop a task', async context => {
  const f = fixture(context);
  const started = f.computer.start(f.active, {
    run_token: 'token', target: { kind: 'web', url: 'https://example.com/app' },
    title: 'Example', goal: 'Submit the form',
  });
  await waitFor(() => f.computer.view(f.conversation.id)?.status === 'awaiting_approval');
  let card = f.reader.snapshot(f.device, f.conversation.id).computerUse;
  const approved = await f.commands.execute(f.device, f.conversation.id, {
    requestId: '11111111-1111-4111-8111-111111111111', action: 'computer-use', instanceId: f.gateway.instanceId,
    taskId: card.taskId, fingerprint: card.fingerprint, operation: 'approve', runId: 1,
  }, f.gateway.instanceId);
  assert.equal(approved.ok, true);
  const startResult = await started;
  assert.equal(startResult.ok, true, startResult.error || '');
  await waitFor(() => f.computer.view(f.conversation.id)?.status === 'running');

  const pending = f.computer.act(f.active, { task_id: card.taskId, action: 'navigate', url: 'https://other.test/page' });
  await waitFor(() => f.computer.view(f.conversation.id)?.confirmation);
  card = f.reader.snapshot(f.device, f.conversation.id).computerUse;
  assert.equal(card.confirmation.kind, 'origin');
  const confirmed = await f.commands.execute(f.device, f.conversation.id, {
    requestId: '22222222-2222-4222-8222-222222222222', action: 'computer-use', instanceId: f.gateway.instanceId,
    taskId: card.taskId, fingerprint: card.fingerprint, operation: 'confirm', runId: 1,
    confirmationId: card.confirmation.id, allow: true,
  }, f.gateway.instanceId);
  assert.equal(confirmed.ok, true);
  await pending;
  await waitFor(() => f.reader.snapshot(f.device, f.conversation.id).computerUse?.confirmation == null);
  card = f.reader.snapshot(f.device, f.conversation.id).computerUse;
  const stopped = await f.commands.execute(f.device, f.conversation.id, {
    requestId: '33333333-3333-4333-8333-333333333333', action: 'computer-use', instanceId: f.gateway.instanceId,
    taskId: card.taskId, fingerprint: card.fingerprint, operation: 'stop', runId: 1,
  }, f.gateway.instanceId);
  assert.equal(stopped.ok, true, stopped.error || '');
  assert.equal(stopped.status, 'cancelled');
});

test('a stale fingerprint and a read-only device cannot decide', async context => {
  const f = fixture(context);
  f.computer.start(f.active, {
    run_token: 'token', target: { kind: 'web', url: 'https://example.com/app' },
    title: 'Example', goal: 'Submit',
  });
  await waitFor(() => f.computer.view(f.conversation.id)?.status === 'awaiting_approval');
  const card = f.reader.snapshot(f.device, f.conversation.id).computerUse;
  const readSnapshot = f.reader.snapshot({ ...f.device, permission: 'read' }, f.conversation.id);
  assert.equal(readSnapshot.computerUse?.actionable, undefined);
  assert.equal(readSnapshot.computerUse?.confirmation, undefined);
  const actual = f.access.devices.find(device => device.id === f.device.id);
  const originalPermission = actual.permission;
  actual.permission = 'read';
  try {
    await assert.rejects(() => f.commands.execute(f.device, f.conversation.id, {
      requestId: '44444444-4444-4444-8444-444444444444', action: 'computer-use', instanceId: f.gateway.instanceId,
      taskId: card.taskId, fingerprint: card.fingerprint, operation: 'approve', runId: 1,
    }, f.gateway.instanceId), /Control permission/);
  } finally {
    actual.permission = originalPermission;
  }
  await assert.rejects(() => f.commands.perform(f.device.id, f.conversation.id, {
    requestId: '55555555-5555-4555-8555-555555555555', action: 'computer-use', instanceId: f.gateway.instanceId,
    taskId: card.taskId, fingerprint: 'stale', operation: 'approve', runId: 1,
  }), /changed/);
  await f.computer.deny(f.conversation.id, card.taskId);
});

test('task revisions mark the conversation stream dirty without changing the read model', async context => {
  const f = fixture(context);
  const stream = { id: f.conversation.id, dirty: false };
  f.gateway.streams.add({ ...stream, kind: 'conversations', device: f.device, incremental: false, lastSnapshot: null });
  const entry = f.gateway.streams.values().next().value;
  f.gateway.publish({ type: 'conversation:computer-use', session_id: f.conversation.id });
  assert.equal(entry.dirty, true);
  f.gateway.streams.clear();
  assert.equal(f.reader.snapshot(f.device, f.conversation.id).computerUse, undefined);
});

test('a finished turn cannot approve its retained computer-use task', async context => {
  const f = fixture(context);
  const started = f.computer.start(f.active, {
    run_token: 'token', target: { kind: 'web', url: 'https://example.com/app' },
    title: 'Example', goal: 'Submit',
  });
  await waitFor(() => f.computer.view(f.conversation.id)?.status === 'awaiting_approval');
  const card = f.reader.snapshot(f.device, f.conversation.id).computerUse;
  assert.equal(card.runId, 1, 'the task must carry the run it belongs to');
  f.manager.active.delete(f.conversation.id);
  const rejected = await f.commands.execute(f.device, f.conversation.id, {
    requestId: '66666666-6666-4666-8666-666666666666', action: 'computer-use', instanceId: f.gateway.instanceId,
    taskId: card.taskId, fingerprint: card.fingerprint, operation: 'approve', runId: 1,
  }, f.gateway.instanceId);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error || '', /no longer active/);
  await f.computer.deny(f.conversation.id, card.taskId);
  await started;
});

test('an archived snapshot does not advertise a live computer-use decision', async context => {
  const f = fixture(context);
  f.computer.start(f.active, {
    run_token: 'token', target: { kind: 'web', url: 'https://example.com/app' },
    title: 'Example', goal: 'Submit',
  });
  await waitFor(() => f.reader.snapshot(f.device, f.conversation.id).computerUse?.status === 'awaiting_approval');
  f.manager.workspaces.archiveSession(f.conversation.id, true);
  const snapshot = f.reader.snapshot(f.device, f.conversation.id);
  assert.equal(snapshot.permission, 'read');
  assert.equal(snapshot.archived !== undefined, true);
  assert.equal(snapshot.computerUse, undefined);
  await f.computer.deny(f.conversation.id, f.computer.view(f.conversation.id).task_id);
});
