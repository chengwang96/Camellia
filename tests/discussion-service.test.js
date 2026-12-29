'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiscussionService } = require('../src/engines/discussions/service');
const { bindingFingerprint } = require('../src/engines/discussions/capabilities');
const { registerDiscussionIpc } = require('../src/main/discussion-ipc');
const { pathToFileURL } = require('node:url');
const { removeTree } = require('./test-fs.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(t, enabled = true, platform = 'win32') {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-service-'));
  t.after(() => removeTree(dataDir));
  const binding = { engine: 'codex', connection: 'subscription', model: 'test-model', accountRef: 'test-account', thinking: '', contextWindow: 32000 };
  const calls = [];
  const adapter = { runtime: { version: 'test', policyVersion: 'test' },
    evidence: value => ({ kind: 'real', reference: 'synthetic-test-only', bindingFingerprint: bindingFingerprint(value),
      runtimeVersion: 'test', policyVersion: 'test', mode: 'tool-free', checks: Object.fromEntries(['isolatedSession',
        'pinnedBinding', 'continuation', 'stopConfirmed', 'shellRestricted', 'mcpRestricted', 'subagentsRestricted',
        'escalationDisabled', 'conversationControlDisabled', 'toolsDisabled'].map(key => [key, true])) }),
    create(identity) { return {
      async execute({ plan, onEvent }) {
        calls.push({ identity, plan });
        onEvent({ ...identity, type: 'started', nativeId: identity.nativeId || randomUUID() });
        onEvent({ ...identity, type: 'answer', text: 'Test reply' });
        return { text: 'Test reply' };
      },
      async stop() { return { ...identity, stopped: true, released: true }; }, cancel() {},
    }; },
  };
  const options = { dataDir, platform, getCatalog: () => [{ binding, label: 'Test model' }], adapters: enabled ? { codex: adapter } : {} };
  const service = new DiscussionService(options);
  return { service, options, binding, calls };
}
async function createMembers(service, count = 2) {
  const { group } = await service.call('create', { title: 'Research discussion' });
  const { bindings } = await service.call('catalog');
  for (let i = 0; i < count; i++) await service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Member ' + i });
  return (await service.call('load', { id: group.id })).group;
}

test('macOS admits the complete discussion workflow and preserves replies after restart', async t => {
  const h = setup(t, true, 'darwin'), group = await createMembers(h.service);
  await h.service.call('send', { id:group.id, requestId:'mac-first', text:'Mac discussion', participantIds:group.participants.map(p => p.id), mode:'serial' });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 2);
  const restored = new DiscussionService(h.options);
  const record = (await restored.call('load', { id:group.id })).group;
  assert.equal(record.participants.length, 2);
  assert.equal(record.messages.filter(row => row.role === 'assistant').length, 2);
  await restored.call('stop', { id:group.id });
  await restored.shutdown(); await h.service.shutdown();
  const other = setup(t, true, 'linux');
  await assert.rejects(other.service.call('list'), /Windows and macOS/);
});

test('an updating member cannot be started while discussion history stays readable', async t => {
  const h = setup(t);
  const group = await createMembers(h.service, 1);
  h.service.assertAvailable = engine => { if (engine === 'codex') throw new Error('Codex is updating'); };
  await assert.rejects(h.service.call('send', { id: group.id, requestId: 'during-update', text: 'Question',
    participantIds: [group.participants[0].id] }), /updating/);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.service.call('load', { id: group.id })).group.messages.length, 0);
  h.service.assertAvailable = () => {};
  await h.service.call('send', { id: group.id, requestId: 'after-update', text: 'Question',
    participantIds: [group.participants[0].id] });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 1);
});

test('public discussion workflow persists notes, bounds members, and rejects forged bindings and attachments', async t => {
  const { service, calls } = setup(t);
  const group = await createMembers(service, 4), catalog = await service.call('catalog');
  await assert.rejects(service.call('add-member', { id: group.id, bindingId: catalog.bindings[0].id }), /4 members/);
  await service.call('send', { id: group.id, requestId: 'note', text: 'A note', participantIds: [] });
  assert.equal(calls.length, 0);
  await assert.rejects(service.call('send', { id: group.id, text: 'Do not drop this file', attachments: [{}] }), /attachment/);
  const other = (await service.call('create', { title: 'Other' })).group;
  await assert.rejects(service.call('add-member', { id: other.id, bindingId: 'forged' }), /no longer available/);
  assert.equal((await service.call('list')).groups.length, 2);
  assert.equal((await service.call('load', { id: group.id })).group.messages[0].text, 'A note');
});

test('hiding a subscription model removes it from new discussion choices without retiring an existing member', async t => {
  const h = setup(t);
  const group = await createMembers(h.service, 1);
  h.service.hiddenSubscriptionModels = () => ({ codex: ['test-model'] });
  assert.deepEqual((await h.service.call('catalog')).bindings, []);
  await h.service.call('send', { id: group.id, requestId: 'still-works', text: 'Continue', participantIds: [group.participants[0].id] });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 1);
});

test('new discussion messages rise to the top within their pin group across reloads', async t => {
  const h = setup(t);
  const first = (await h.service.call('create', { title: 'First' })).group;
  const second = (await h.service.call('create', { title: 'Second' })).group;
  const third = (await h.service.call('create', { title: 'Third' })).group;
  assert.deepEqual(h.service.list().map(row => row.id), [third.id, second.id, first.id]);
  await h.service.call('send', { id: first.id, requestId: 'first-note', text: 'New note', participantIds: [] });
  assert.deepEqual(h.service.list().map(row => row.id), [first.id, third.id, second.id]);
  await h.service.call('rename', { id: second.id, title: 'Renamed' });
  assert.equal(h.service.list()[0].id, first.id);
  await h.service.call('pin', { id: third.id, pinned: true });
  await h.service.call('send', { id: second.id, requestId: 'second-note', text: 'Later note', participantIds: [] });
  assert.deepEqual(new DiscussionService(h.options).list().map(row => row.id), [third.id, second.id, first.id]);
  await h.service.call('send', { id: first.id, requestId: 'first-note', text: 'New note', participantIds: [] });
  assert.deepEqual(h.service.list().map(row => row.id), [third.id, second.id, first.id]);
});

test('serial discussion sends attributed prior replies, resumes after restart, and keeps native details out of IPC', async t => {
  const h = setup(t), group = await createMembers(h.service);
  await h.service.call('send', { id: group.id, requestId: 'first', text: 'Compare these designs', participantIds: group.participants.map(p => p.id), mode: 'serial' });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].plan.prompt, /Member 0/);
  assert.match(h.calls[1].plan.prompt, /Test reply/);
  const resumed = new DiscussionService(h.options), view = (await resumed.call('load', { id: group.id })).group;
  assert.equal(view.messages.length, 3);
  assert.ok(view.deliveries.every(d => d.status === 'completed'));
  const json = JSON.stringify(view);
  for (const secret of ['runtimeId', 'nativeId', 'inputPlan', 'bindingFingerprint', 'test-account']) assert.ok(!json.includes(secret), secret);
});

test('unverified connections fail visibly without dispatch or implicit retries', async t => {
  const h = setup(t, false), group = await createMembers(h.service, 1);
  const payload = { id: group.id, requestId: 'request', text: 'Hello', participantIds: [group.participants[0].id] };
  await h.service.call('send', payload); await h.service.call('send', payload);
  const view = (await h.service.call('load', { id: group.id })).group;
  assert.equal(view.messages.length, 1); assert.equal(view.deliveries.length, 1);
  assert.equal(view.deliveries[0].status, 'failed'); assert.equal(view.deliveries[0].reason, 'unknown-runtime-policy');
  assert.equal(h.calls.length, 0);
});

test('context preparation failure survives an application restart without calling an engine', async t => {
  const h = setup(t);
  h.binding.contextWindow = 0;
  const group = await createMembers(h.service, 1);
  await h.service.call('send', { id: group.id, requestId: 'unknown-context', text: 'Keep this error.', participantIds: [group.participants[0].id] });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  const restarted = new DiscussionService(h.options);
  const view = (await restarted.call('load', { id: group.id })).group;
  assert.equal(view.deliveries[0].status, 'failed');
  assert.match(view.deliveries[0].reason, /context window/);
  assert.equal(h.calls.length, 0);
});

test('member limit holds across concurrent additions and removal frees a product slot without erasing history', async t => {
  const { service } = setup(t), group = await createMembers(service, 3), bindingId = (await service.call('catalog')).bindings[0].id;
  const results = await Promise.allSettled([1, 2].map(i => service.call('add-member', { id: group.id, bindingId, name: 'Extra ' + i })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  await service.call('remove-member', { id: group.id, participantId: group.participants[0].id });
  const next = await service.call('add-member', { id: group.id, bindingId, name: 'Replacement' });
  assert.equal(next.group.participants.filter(p => !p.removed).length, 4);
  assert.equal(next.group.participants.length, 5);
});

test('discussion IPC rejects another window, iframe, and non-discussion pages before reaching the service', async () => {
  let handler, calls = 0;
  const page = path.resolve('src/renderer/discussions/discussions.html'), frame = { url: pathToFileURL(page).href };
  const sender = { mainFrame: frame }, window = { isDestroyed: () => false, webContents: sender };
  registerDiscussionIpc({ ipcMain: { handle(name, fn) { assert.equal(name, 'dsh:discussion'); handler = fn; } },
    service: { call() { calls++; return { groups: [] }; } }, page, getWindow: () => window });
  assert.equal((await handler({ sender, senderFrame: frame }, { action: 'list' })).ok, true);
  assert.equal((await handler({ sender: {}, senderFrame: frame }, { action: 'list' })).ok, false);
  assert.equal((await handler({ sender, senderFrame: { ...frame } }, { action: 'list' })).ok, false);
  frame.url = 'https://example.com'; assert.equal((await handler({ sender, senderFrame: frame }, { action: 'list' })).ok, false);
  assert.equal(calls, 1);
});

test('unsupported discussion actions cross IPC with an actionable code and leave history untouched', async t => {
  const { service, calls } = setup(t), group = await createMembers(service, 1);
  let handler;
  const page = path.resolve('src/renderer/discussions/discussions.html'), frame = { url: pathToFileURL(page).href };
  const sender = { mainFrame: frame }, window = { isDestroyed: () => false, webContents: sender };
  registerDiscussionIpc({ ipcMain: { handle(_name, fn) { handler = fn; } }, service, page, getWindow: () => window });
  const before = (await service.call('load', { id: group.id })).group;
  const result = await handler({ sender, senderFrame: frame }, { action: 'future-action', payload: { id: group.id, text: 'Private draft' } });
  assert.deepEqual(result, { ok: false, error: 'Unknown discussion action', code: 'DISCUSSION_ACTION_UNSUPPORTED', action: 'future-action' });
  assert.deepEqual((await service.call('load', { id: group.id })).group, before);
  assert.equal(calls.length, 0);
});

test('integrated workbench can operate discussions while foreign pages and subframes remain denied', async () => {
  let handler; const calls = [], navigations = [];
  const page = path.resolve('src/renderer/discussions/discussions.html'), chatPage = path.resolve('src/renderer/chat/workbench.html');
  const frame = { url: pathToFileURL(chatPage).href + '?harness=codex' }, sender = { mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: sender };
  registerDiscussionIpc({ ipcMain: { handle(_name, fn) { handler = fn; } }, page, chatPage, getWindow: () => window,
    service: { call(action) { calls.push(action); return { groups: [{ id: 'group-one' }] }; } },
    navigate: async query => { navigations.push(query); return { ok: true }; } });
  const event = { sender, senderFrame: frame };
  assert.equal((await handler(event, { action: 'list' })).ok, true);
  assert.equal((await handler(event, { action: 'pin', payload: { id: 'group-one', pinned: true } })).ok, true);
  for (const action of ['send', 'create', 'load', 'add-member', 'delete', 'permission-response']) {
    assert.equal((await handler(event, { action })).ok, true);
    assert.equal((await handler({ ...event, senderFrame: { ...frame } }, { action })).ok, false);
  }
  const template = await handler(event, { action: 'template', payload: { path: 'must-not-read-user-files' } });
  assert.equal(template.ok, true); assert.match(template.html, /id="groupView"/);
  assert.equal((await handler({ ...event, sender: { mainFrame: frame } }, { action: 'template' })).ok, false);
  assert.equal((await handler(event, { action: 'open', payload: { id: 'group-one', intent: 'rename' } })).ok, true);
  assert.equal((await handler(event, { action: 'open', payload: { intent: 'create' } })).ok, true);
  assert.equal((await handler(event, { action: 'open', payload: { id: 'missing' } })).ok, false);
  assert.equal((await handler(event, { action: 'open', payload: { intent: 'send' } })).ok, false);
  assert.equal((await handler({ ...event, senderFrame: { ...frame } }, { action: 'open' })).ok, false);
  frame.url = 'https://example.com'; assert.equal((await handler(event, { action: 'list' })).ok, false);
  assert.deepEqual(navigations, [{ group: 'group-one', intent: 'rename' }, { intent: 'create' }]);
  assert.deepEqual(calls, ['list', 'pin', 'send', 'create', 'load', 'add-member', 'delete', 'permission-response', 'list', 'list']);
});

test('group rename, pin and permanent removal survive restart and leave the neighboring history intact', async t => {
  const h = setup(t), first = await createMembers(h.service, 1);
  const second = (await h.service.call('create', { title: 'Neighbor' })).group;
  await h.service.call('send', { id: first.id, requestId: 'note', text: 'Keep until deleted', participantIds: [] });
  await h.service.call('rename', { id: first.id, title: '  Renamed research  ' });
  await h.service.call('pin', { id: second.id, pinned: true });
  const restarted = new DiscussionService(h.options);
  assert.equal((await restarted.call('list')).groups[0].id, second.id);
  assert.equal((await restarted.call('load', { id: first.id })).group.title, 'Renamed research');
  assert.equal((await restarted.call('load', { id: first.id })).group.messages[0].text, 'Keep until deleted');
  await assert.rejects(restarted.call('rename', { id: first.id, title: ' ' }), /title/);
  await assert.rejects(restarted.call('pin', { id: first.id, pinned: 'yes' }), /pinned/);
  const result = await restarted.call('delete', { id: first.id });
  assert.equal(result.deletedId, first.id);
  assert.deepEqual(result.groups.map(s => s.id), [second.id]);
  assert.equal(fs.existsSync(restarted.manager.store.file(first.id)), false);
  assert.equal(new DiscussionService(h.options).list()[0].pinned, true);
  await restarted.call('pin', { id: second.id, pinned: false });
  assert.equal(new DiscussionService(h.options).list()[0].pinned, false);
});

function autoVerification(h, verify) {
  const adapter = h.options.adapters.codex, evidence = adapter.evidence, admitted = new Set(), checks = new Map();
  adapter.evidence = binding => admitted.has(bindingFingerprint(binding)) ? evidence(binding) : null;
  const production = { checks, refresh() {}, canVerify: binding => binding.engine === 'codex',
    reason: () => 'Unsupported test connection', cancel: key => checks.get(key)?.abort(),
    async verify(binding) {
      const key = bindingFingerprint(binding);
      if (checks.has(key)) return checks.get(key).promise;
      const controller = new AbortController();
      const promise = Promise.resolve().then(() => verify(binding, controller.signal)).then(() => admitted.add(key)).finally(() => checks.delete(key));
      checks.set(key, { promise, abort: () => controller.abort() });
      return promise;
    },
    async shutdown() {
      for (const check of checks.values()) check.abort();
      await Promise.allSettled([...checks.values()].map(check => check.promise));
    },
  };
  production.verify = production.verify.bind(production);
  h.service.production = production;
  if (h.service.hub) h.service.hub = null;
}

test('adding members starts one shared background check and sending commits immediately', async t => {
  const h = setup(t); let checks = 0, finish;
  autoVerification(h, () => { checks++; return new Promise(resolve => { finish = resolve; }); });
  const { group } = await h.service.call('create', { title: 'Automatic member checks' });
  const { bindings } = await h.service.call('catalog');
  const added = await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'First' });
  const first = added.group.participants[0];
  assert.equal(added.group.verifying, true); assert.equal(first.verifying, true);
  assert.equal(first.capability.available, false); assert.equal(first.verificationError, null);
  assert.equal(h.service.manager.get(group.id).participants.length, 1);
  assert.deepEqual(added.group.messages, []); assert.equal(h.calls.length, 0);
  await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Second' });
  assert.equal(checks, 1, 'Adding a member starts verification; duplicate members share the same check');
  await h.service.call('send', { id: group.id, requestId: 'send-during-check', text: 'Ready when checked', participantIds: [first.id] });
  for (let i = 0; i < 10 && !checks; i++) await tick();
  const committed = (await h.service.call('load', { id: group.id })).group;
  assert.equal(committed.messages.length, 1);
  assert.equal(committed.deliveries[0].status, 'queued');
  assert.equal(committed.verifying, true); assert.equal(committed.participants[0].verifying, true);
  assert.equal(checks, 1); assert.equal(h.calls.length, 0);
  const manual = h.service.call('verify-member', { id: group.id, participantId: first.id });
  await tick(); assert.equal(checks, 1);
  finish(); await manual;
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  const loaded = (await h.service.call('load', { id: group.id })).group;
  assert.equal(loaded.verifying, false);
  assert.ok(loaded.participants.every(member => member.capability.available && !member.verifying && !member.verificationError));
  assert.equal(h.calls.length, 1); assert.equal(loaded.messages.at(-1).text, 'Test reply');
  await h.service.call('catalog'); await h.service.call('load', { id: group.id });
  await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Already verified' });
  assert.equal(checks, 1, 'verified connections and reopening groups do not trigger more checks');
});

test('verified members reply immediately while another selected member is still being checked', async t => {
  const h = setup(t), secondBinding = { ...h.binding, model: 'test-model-2' };
  h.service.getCatalog = () => [{ binding: h.binding, label: 'First model' }, { binding: secondBinding, label: 'Second model' }];
  let finish, checks = 0;
  autoVerification(h, binding => {
    checks++;
    if (binding.model === h.binding.model) return new Promise(resolve => { finish = resolve; });
  });
  const { group } = await h.service.call('create', { title: 'Mixed readiness' });
  const { bindings } = await h.service.call('catalog');
  const first = (await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Waiting' })).group.participants.at(-1);
  const second = (await h.service.call('add-member', { id: group.id, bindingId: bindings[1].id, name: 'Ready' })).group.participants.at(-1);
  await h.service.call('verify-member', { id: group.id, participantId: second.id });
  assert.equal(checks, 2, 'Each distinct binding is verified once in the background');
  await h.service.call('send', { id: group.id, requestId: 'mixed', text: 'Answer as soon as each connection is ready',
    participantIds: [first.id, second.id], mode: 'parallel' });
  for (let i = 0; i < 20 && h.calls.length < 1; i++) await tick();
  const pending = (await h.service.call('load', { id: group.id })).group;
  assert.equal(pending.messages.filter(message => message.role === 'user').length, 1);
  assert.equal(pending.deliveries.find(d => d.participantId === second.id).status, 'completed');
  assert.equal(pending.deliveries.find(d => d.participantId === first.id).status, 'queued');
  assert.equal(pending.participants.find(p => p.id === first.id).verifying, true);
  assert.equal(h.calls.length, 1);
  finish();
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  const settled = (await h.service.call('load', { id: group.id })).group;
  assert.ok(settled.deliveries.every(d => d.status === 'completed'));
  assert.equal(h.calls.length, 2);
  await h.service.shutdown();
});

test('adding a member verifies once, then later sends skip verification and banners', async t => {
  const h = setup(t); let checks = 0;
  autoVerification(h, async () => { checks++; });
  const group = await createMembers(h.service, 1), memberId = group.participants[0].id;
  assert.equal(checks, 0);
  await h.service.call('send', { id: group.id, requestId: 'initial', text: 'Start the discussion', participantIds: [memberId] });
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  assert.equal(checks, 1); assert.equal(h.calls.length, 1);
  const events = []; let catalogReads = 0;
  const catalog = h.service.getCatalog;
  h.service.getCatalog = () => { catalogReads++; return catalog(); };
  h.service.onEvent = () => events.push(h.service.view(h.service.manager.get(group.id)).verifying);
  for (const requestId of ['second', 'third']) {
    await h.service.call('send', { id: group.id, requestId, text: 'Continue the discussion', participantIds: [memberId] });
    for (let i = 0; i < 20 && h.service.active; i++) await tick();
  }
  assert.equal(h.calls.length, 3);
  assert.equal(checks, 1, 'Only adding the first member verifies the connection');
  assert.equal(catalogReads, 0, 'Unchanged verified bindings dispatch directly');
  assert.ok(events.length > 0);
  assert.ok(events.every(verifying => verifying === false), 'Later sends never claim a verification is running');
  await h.service.shutdown();
});

test('a failed background check keeps the sent message, preserves its error, and does not retry on its own', async t => {
  const h = setup(t); let checks = 0;
  autoVerification(h, async () => { if (++checks === 1) throw new Error('Selected account quota is exhausted.'); });
  const group = await createMembers(h.service, 1), participantId = group.participants[0].id;
  await h.service.call('send', { id: group.id, requestId: 'check-failure', text: 'This must not disappear', participantIds: [participantId] });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  const loaded = (await h.service.call('load', { id: group.id })).group, member = loaded.participants[0];
  assert.equal(loaded.participants.length, 1); assert.equal(loaded.verifying, false);
  assert.equal(member.capability.available, false); assert.equal(member.verificationError, 'Selected account quota is exhausted.');
  assert.equal(loaded.messages.length, 1); assert.equal(loaded.deliveries[0].status, 'failed');
  assert.equal(h.calls.length, 0);
  await h.service.call('catalog'); await h.service.call('load', { id: group.id });
  assert.equal(checks, 1, 'failure never causes a background retry loop');
  const retried = (await h.service.call('verify-member', { id: group.id, participantId: member.id })).group;
  assert.equal(checks, 2); assert.equal(retried.participants[0].capability.available, true);
  assert.equal(retried.participants[0].verificationError, null);
});

test('background member checks can be cancelled, removed and drained on shutdown', async t => {
  for (const action of ['cancel-member-verification', 'remove-member', 'shutdown']) {
    const h = setup(t); let started;
    const ready = new Promise(resolve => { started = resolve; });
    autoVerification(h, (_binding, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Discussion cancelled')), { once: true }); started();
    }));
    const group = await createMembers(h.service, 1), participantId = group.participants[0].id;
    await h.service.call('send', { id: group.id, requestId: 'pending-' + action, text: 'Keep this sent message', participantIds: [participantId] });
    await ready;
    if (action === 'shutdown') await h.service.shutdown();
    else await h.service.call(action, { id: group.id, participantId });
    for (let i = 0; i < 10 && h.service.active; i++) await tick();
    assert.equal(h.service.active, false, action); assert.equal(h.calls.length, 0);
    const loaded = (await h.service.call('load', { id: group.id })).group;
    assert.equal(loaded.verifying, false); assert.equal(loaded.participants[0].verifying, false);
    assert.equal(loaded.messages.length, 1); assert.notEqual(loaded.deliveries[0].status, 'completed');
    assert.equal(loaded.participants[0].removed, action === 'remove-member');
    if (action === 'remove-member') assert.equal(loaded.participants[0].verificationError, null);
  }
});

test('first send verifies once, repairs missing old context metadata, and retry obtains real dispatch readiness', async t => {
  const h = setup(t), group = await createMembers(h.service, 2); let verifications = 0;
  h.service.manager.configureMember(group.id, group.participants[0].id, { contextWindow: 0 });
  autoVerification(h, async binding => { verifications++; assert.equal(binding.contextWindow, h.binding.contextWindow); });
  // Reproduce a failure saved by the older send path before automatic checks.
  h.service.scheduler.enqueue(group.id, { requestId: 'old', text: 'First attempt', participantIds: [group.participants[0].id] });
  const old = h.service.manager.get(group.id).deliveries[0]; assert.equal(old.status, 'failed');
  await h.service.call('retry', { id: group.id, deliveryId: old.id, actionId: 'retry' });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 1);
  await h.service.call('send', { id: group.id, requestId: 'both', text: 'Answer together', participantIds: group.participants.map(p => p.id), mode: 'serial' });
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  assert.equal(verifications, 1); assert.equal(h.calls.length, 3);
  const saved = (await h.service.call('load', { id: group.id })).group;
  assert.equal(saved.participants[0].contextWindow, h.binding.contextWindow);
  assert.equal(saved.messages.at(-1).text, 'Test reply'); assert.equal(saved.verifying, false);
});

test('parallel retry keeps the original question, attachments, completed replies and input snapshot across restart', async t => {
  const h = setup(t), group = await createMembers(h.service, 2), [first, target] = group.participants;
  const imported = h.service.assets.importData(group.id, [{ name: 'context.txt', bytes: Buffer.from('Original attachment'), isImage: false }]);
  const request = h.service.manager.enqueue(group.id, { requestId: 'parallel-failure', text: 'Keep this question once',
    participantIds: [first.id, target.id], mode: 'parallel', attachments: imported });
  const completed = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, completed.id, completed.generation, { prompt: 'Prior input', inputThroughSeq: completed.inputThroughSeq });
  h.service.manager.start(group.id, completed.id, completed.generation, randomUUID());
  h.service.manager.complete(group.id, completed.id, completed.generation, 'Keep this completed reply', { ...completed, deliveryId: completed.id, stopped: true, released: true });
  const failed = h.service.manager.prepare(group.id, request.deliveryIds[1]);
  h.service.manager.fail(group.id, failed.id, failed.generation, 'failed', { ...failed, deliveryId: failed.id, stopped: true, released: true }, 'Native storage mapping changed ownership');
  h.service.manager.enqueue(group.id, { requestId: 'later-note', text: 'FUTURE_CONTEXT_MUST_NOT_ENTER_RETRY', participantIds: [] });
  const before = h.service.manager.get(group.id);
  await h.service.call('retry', { id: group.id, deliveryId: failed.id, actionId: 'parallel-retry' });
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 1);
  const retried = h.service.manager.get(group.id), attempt = retried.deliveries.find(d => d.retryOf === failed.id);
  assert.equal(attempt?.status, 'completed'); assert.equal(attempt.inputThroughSeq, failed.inputThroughSeq);
  assert.deepEqual(retried.messages.slice(0, -1), before.messages);
  assert.deepEqual(retried.deliveries.find(d => d.id === completed.id), before.deliveries.find(d => d.id === completed.id));
  assert.equal(retried.requests.length, before.requests.length);
  assert.deepEqual(h.calls[0].plan.attachments, imported);
  assert.doesNotMatch(h.calls[0].plan.prompt, /FUTURE_CONTEXT_MUST_NOT_ENTER_RETRY|Keep this completed reply/);
  h.service.manager.store.close(); h.service = new DiscussionService(h.options);
  await h.service.call('retry', { id: group.id, deliveryId: failed.id, actionId: 'parallel-retry' });
  assert.equal(h.calls.length, 1, 'Repeating the saved retry action after restart never resends model input');
  await h.service.shutdown();
});

test('sending refreshes legacy working budgets for the same model/account and preserves explicit capacities', async t => {
  for (const original of [32768, 64000]) {
    const h = setup(t); h.binding.contextWindow = original;
    const group = await createMembers(h.service, 1), participantId = group.participants[0].id;
    await h.service.call('send', { id: group.id, requestId: 'before', text: 'Keep our earlier discussion', participantIds: [participantId] });
    for (let i = 0; i < 20 && h.service.active; i++) await tick();
    const previous = h.service.manager.get(group.id);
    h.binding.contextWindow = 128000;
    h.service.getCatalog = () => [{ binding: { ...h.binding, accountRef: 'another-account', contextWindow: 999999 } }, { binding: h.binding }];
    const expected = original === 32768 ? 128000 : original;
    let verifications = 0;
    autoVerification(h, async binding => { verifications++; assert.equal(binding.contextWindow, expected); assert.equal(binding.accountRef, 'test-account'); });
    await h.service.call('load', { id: group.id });
    assert.equal(h.service.manager.get(group.id).participants[0].contextWindow, original, 'Reading history never changes a binding or calls a model');
    assert.equal(verifications, 0);
    await h.service.call('send', { id: group.id, requestId: 'after', text: 'Continue in this group', participantIds: [participantId] });
    for (let i = 0; i < 20 && h.service.active; i++) await tick();
    const saved = h.service.manager.get(group.id);
    assert.equal(saved.participants[0].contextWindow, expected);
    assert.equal(saved.participants[0].accountRef, 'test-account');
    assert.deepEqual(saved.messages.slice(0, previous.messages.length), previous.messages);
    assert.equal(saved.deliveries.at(-1).profile.contextWindow, expected);
    assert.equal(h.calls.length, 2);
    assert.equal(verifications, 1);
    await h.service.shutdown();
  }
});

test('serial context failure can be retried after restart and capacity repair without replaying other members', async t => {
  const h = setup(t); h.binding.contextWindow = 32768;
  const group = await createMembers(h.service, 3), [first, target, last] = group.participants;
  const request = h.service.manager.enqueue(group.id, { requestId: 'old-serial', text: 'Keep this original question',
    participantIds: [first.id, target.id, last.id], mode: 'serial' });
  const completed = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, completed.id, completed.generation, { prompt: 'Synthetic previous input', inputThroughSeq: completed.inputThroughSeq });
  h.service.manager.start(group.id, completed.id, completed.generation, randomUUID());
  h.service.manager.complete(group.id, completed.id, completed.generation, 'Keep this completed reply', { ...completed, deliveryId: completed.id, stopped: true, released: true });
  const failed = h.service.manager.prepare(group.id, request.deliveryIds[1]);
  h.service.manager.fail(group.id, failed.id, failed.generation, 'failed', { ...failed, deliveryId: failed.id, stopped: true, released: true }, 'This member needs a context summary.');
  const before = h.service.manager.get(group.id);
  h.service.manager.store.close();
  h.binding.contextWindow = 272000;
  h.service = new DiscussionService(h.options);
  autoVerification(h, async binding => assert.equal(binding.contextWindow, 272000));
  assert.equal(h.service.manager.get(group.id).deliveries.at(-1).status, 'interrupted');
  assert.equal(h.calls.length, 0, 'Restart does not retry any model input');
  await h.service.call('retry', { id: group.id, deliveryId: failed.id, actionId: 'retry-context-failure' });
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  await h.service.call('retry', { id: group.id, deliveryId: failed.id, actionId: 'retry-context-failure' });
  assert.equal(h.calls.length, 1, 'An explicit retry dispatches just the selected member once');
  assert.equal(h.calls[0].identity.participantId, target.id);
  assert.equal(h.calls[0].identity.profile.contextWindow, 272000);
  const retried = h.service.manager.get(group.id);
  assert.deepEqual(retried.deliveries.find(d => d.id === completed.id), before.deliveries.find(d => d.id === completed.id));
  assert.deepEqual(retried.messages.slice(0, before.messages.length), before.messages);
  assert.equal(retried.deliveries.find(d => d.id === request.deliveryIds[2]).status, 'interrupted');
  assert.equal(retried.messages.filter(m => m.role === 'user').length, 1);
  assert.match(h.calls[0].plan.prompt, /Keep this original question/);
  assert.match(h.calls[0].plan.prompt, /Keep this completed reply/);
  await h.service.call('retry', { id: group.id, deliveryId: request.deliveryIds[2], actionId: 'retry-last-member' });
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].identity.participantId, last.id);
  await h.service.shutdown();
});

test('existing API members migrate from a key to the same provider without losing public history', async t => {
  const h = setup(t);
  const ref = { providerId: 'ollama', route: 'same-route' };
  Object.assign(h.binding, { connection: 'api', accountRef: JSON.stringify({ ...ref, keyId: 'old-key' }) });
  h.service.getCatalog = () => [{ binding: h.binding, accountLabel: 'Ollama Cloud · weekly-2' }];
  const group = await createMembers(h.service, 1), memberId = group.participants[0].id;
  await h.service.call('send', { id: group.id, requestId: 'old', text: 'Remember our discussion', participantIds: [memberId] });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  const old = h.service.manager.get(group.id);
  assert.ok(old.participants[0].session.nativeId);
  h.binding.accountRef = JSON.stringify(ref);
  h.service.getCatalog = () => [{ binding: h.binding, accountLabel: 'Ollama Cloud' }];
  const loaded = (await h.service.call('load', { id: group.id })).group;
  assert.equal(loaded.participants[0].accountLabel, 'Ollama Cloud');
  const migrated = h.service.manager.get(group.id);
  assert.deepEqual(migrated.messages, old.messages);
  assert.equal(migrated.participants[0].accountRef, h.binding.accountRef);
  assert.equal(migrated.participants[0].session.nativeId, null);
  assert.equal(migrated.participants[0].retiredSessions.at(-1).nativeId, old.participants[0].session.nativeId);
  assert.equal(h.calls.length, 1, 'opening an old group does not call a model');
  autoVerification(h, async binding => assert.equal(binding.accountRef, JSON.stringify(ref)));
  await h.service.call('send', { id: group.id, requestId: 'new', text: 'Continue', participantIds: [memberId] });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 2);
  assert.match(h.calls[1].plan.prompt, /Remember our discussion/);
  assert.equal((await h.service.call('load', { id: group.id })).group.messages.at(-1).text, 'Test reply');
});

test('optional member identity survives restart, reaches only its own input and can be changed or cleared', async t => {
  const h = setup(t), { group } = await h.service.call('create', { title: 'Identity prompts' });
  const { bindings } = await h.service.call('catalog');
  await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Scientist', identityPrompt: '  You are a scientist. Evaluate evidence.  ' });
  await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Default member' });
  let state = h.service.manager.get(group.id); const memberId = state.participants[0].id;
  assert.equal(state.participants[0].identityPrompt, 'You are a scientist. Evaluate evidence.');
  assert.equal(state.participants[1].identityPrompt, '');
  await h.service.call('send', { id: group.id, requestId: 'first', text: 'Discuss the plan', participantIds: state.participants.map(p => p.id) });
  for (let i = 0; i < 15 && h.service.active; i++) await tick();
  assert.match(h.calls[0].plan.prompt, /You are a scientist/);
  assert.ok(!h.calls[1].plan.prompt.includes('You are a scientist'));
  const old = h.service.manager.get(group.id);
  const changed = await h.service.call('set-identity', { id: group.id, participantId: memberId, identityPrompt: 'You are a programmer.' });
  state = h.service.manager.get(group.id);
  assert.equal(changed.group.participants[0].identityPrompt, 'You are a programmer.');
  assert.deepEqual(state.messages, old.messages);
  assert.equal(state.participants[0].session.generation, old.participants[0].session.generation + 1);
  assert.equal(state.participants[0].session.nativeId, null);
  const restarted = new DiscussionService(h.options);
  assert.equal((await restarted.call('load', { id: group.id })).group.participants[0].identityPrompt, 'You are a programmer.');
  await restarted.call('send', { id: group.id, requestId: 'edited', text: 'Review the implementation', participantIds: [memberId] });
  for (let i = 0; i < 15 && restarted.active; i++) await tick();
  assert.match(h.calls.at(-1).plan.prompt, /You are a programmer/);
  assert.ok(!h.calls.at(-1).plan.prompt.includes('You are a scientist'));
  assert.match(h.calls.at(-1).plan.prompt, /Discuss the plan/);
  await restarted.call('set-identity', { id: group.id, participantId: memberId, identityPrompt: ' \n ' });
  assert.equal(restarted.manager.get(group.id).participants[0].identityPrompt, '');
  const before = restarted.manager.get(group.id);
  await assert.rejects(restarted.call('set-identity', { id: group.id, participantId: memberId, identityPrompt: 'x'.repeat(4097) }), /4096/);
  await assert.rejects(restarted.call('set-identity', { id: group.id, participantId: memberId, identityPrompt: { text: 'wrong' } }), /4096/);
  assert.deepEqual(restarted.manager.get(group.id), before);
});

test('identity edits cannot change an active or queued member input', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), memberId = group.participants[0].id;
  h.service.manager.setIdentityPrompt(group.id, memberId, 'Scientist');
  const request = h.service.manager.enqueue(group.id, { requestId: 'queued', text: 'Keep this identity', participantIds: [memberId] });
  await assert.rejects(h.service.call('set-identity', { id: group.id, participantId: memberId, identityPrompt: 'Programmer' }), /finish replying/);
  h.service.manager.prepare(group.id, request.deliveryIds[0]);
  await assert.rejects(h.service.call('set-identity', { id: group.id, participantId: memberId, identityPrompt: 'Programmer' }), /finish replying/);
  assert.equal(h.service.manager.get(group.id).deliveries[0].identityPrompt, 'Scientist');
});

test('stop cancels a background first-send check, keeps the committed message and permits deletion after drain', async t => {
  const h = setup(t), group = await createMembers(h.service, 1);
  let started; const ready = new Promise(resolve => { started = resolve; });
  autoVerification(h, (_binding, signal) => new Promise((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(new Error('Discussion cancelled')), { once: true });
  }));
  await h.service.call('send', { id: group.id, requestId: 'cancel', text: 'Keep in history', participantIds: [group.participants[0].id] });
  await ready;
  assert.equal((await h.service.call('load', { id: group.id })).group.verifying, true);
  await assert.rejects(h.service.call('delete', { id: group.id }), /Stop all/);
  await h.service.call('stop', { id: group.id });
  assert.equal(h.calls.length, 0); assert.equal(h.service.manager.get(group.id).messages.length, 1);
  assert.notEqual(h.service.manager.get(group.id).deliveries[0].status, 'completed');
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.service.active, false);
  await h.service.call('delete', { id: group.id }); assert.equal(h.service.list().length, 0);
});

test('stopping one queued reply also cancels its now-unused background check', async t => {
  const h = setup(t), group = await createMembers(h.service, 1);
  let started; const ready = new Promise(resolve => { started = resolve; });
  autoVerification(h, (_binding, signal) => new Promise((_resolve, reject) => {
    started(); signal.addEventListener('abort', () => reject(new Error('Discussion cancelled')), { once: true });
  }));
  await h.service.call('send', { id: group.id, requestId: 'stop-one', text: 'Keep the note, stop the reply', participantIds: [group.participants[0].id] });
  await ready;
  const deliveryId = h.service.manager.get(group.id).deliveries[0].id;
  await h.service.call('stop', { id: group.id, deliveryId });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.service.active, false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.service.manager.get(group.id).messages.length, 1);
  assert.equal(h.service.manager.get(group.id).deliveries[0].status, 'cancelled');
  assert.equal((await h.service.call('load', { id: group.id })).group.verifying, false);
});

test('unsupported saved members are rejected before verification, history changes or any model call', async t => {
  const h = setup(t), group = await createMembers(h.service, 2); let checked = 0;
  h.service.manager.configureMember(group.id, group.participants[1].id, { engine: 'antigravity' });
  autoVerification(h, async () => { checked++; });
  await assert.rejects(h.service.call('send', { id: group.id, requestId: 'unavailable', text: 'Preserve this draft', participantIds: group.participants.map(p => p.id) }), /Unsupported/);
  assert.equal(checked, 0); assert.equal(h.calls.length, 0); assert.equal(h.service.manager.get(group.id).messages.length, 0);
  assert.equal((await h.service.call('load', { id: group.id })).group.participants[1].capability.supported, false);
});

test('cancel member verification while catalog is loading prevents a late check from starting', async t => {
  const h = setup(t), group = await createMembers(h.service, 1); let checked = 0, release;
  autoVerification(h, async () => { checked++; });
  const loadCatalog = h.options.getCatalog;
  h.service.getCatalog = () => new Promise((resolve, reject) => { release = () => resolve(loadCatalog()); });
  const verification = h.service.call('verify-member', { id: group.id, participantId: group.participants[0].id });
  const rejected = assert.rejects(verification, /cancelled/);
  await h.service.call('cancel-member-verification', { id: group.id, participantId: group.participants[0].id });
  release([{ binding: h.binding }]); await rejected;
  assert.equal(checked, 0); assert.equal(h.service.active, false);
});

test('restart during prelaunch preparation can finish Stop all and retry without native recovery', async t => {
  const h = setup(t);
  const { group } = await h.service.call('create', { title: 'Prelaunch restart' });
  const { bindings } = await h.service.call('catalog');
  const added = await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Member' });
  const memberId = added.group.participants[0].id;
  const request = h.service.manager.enqueue(group.id, { requestId: 'prelaunch', text: 'Question',
    participantIds: [memberId], mode: 'serial' });
  const prepared = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  assert.equal(prepared.status, 'preparing');
  h.service.manager.store.close();

  const restarted = new DiscussionService(h.options);
  const interrupted = restarted.manager.get(group.id).deliveries[0];
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(restarted.view(restarted.manager.get(group.id)).deliveries[0].recovery, 'prelaunch');
  assert.equal(restarted.manager.get(group.id).participants[0].retiredSessions.at(-1).recoveryRequired, false);
  await restarted.call('stop', { id: group.id });
  assert.equal((await restarted.call('load', { id: group.id })).group.stopping, false);
  await restarted.call('retry', { id: group.id, deliveryId: interrupted.id, actionId: 'prelaunch-retry' });
  for (let i = 0; i < 20 && restarted.active; i++) await tick();
  assert.equal(h.calls.length, 1);
  assert.equal(restarted.manager.get(group.id).deliveries.find(d => d.retryOf === interrupted.id).status, 'completed');
  await restarted.shutdown();
});

test('interrupted native activity requires its own released proof and settles pending removal and stop after recovery', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'native-interrupt', text: 'Question',
    participantIds: [member.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  assert.equal(restarted.view(restarted.manager.get(group.id)).deliveries[0].recovery, 'native');
  assert.equal(restarted.manager.get(group.id).participants[0].retiredSessions.at(-1).recoveryRequired, true);
  await assert.rejects(restarted.call('retry', { id: group.id, deliveryId: delivery.id, actionId: 'blocked' }), /recovery/);
  const proofs = [];
  restarted.scheduler.production = { async confirmStopped({ identity }) {
    proofs.push(identity.deliveryId);
    return { ...identity, stopped: true, released: true };
  } };
  restarted.manager.beginStopAll(group.id);
  restarted.manager.beginRemoval(group.id, member.id);
  const recovered = await restarted.call('recover-activity', { id: group.id, participantId: member.id });
  assert.equal(recovered.group.stopping, false);
  assert.equal(recovered.group.participants[0].removed, true);
  assert.deepEqual(proofs, [delivery.id]);
  await restarted.shutdown();
});

test('canceling one group shared verification leaves another group waiting on the same check', async t => {
  const h = setup(t);
  let starts = 0, release, resolveOnce;
  const firstStarted = new Promise(resolve => { resolveOnce = resolve; });
  let aborted = 0;
  autoVerification(h, async (_binding, signal) => {
    starts++;
    await new Promise((resolve, reject) => {
      release = resolve;
      signal.addEventListener('abort', () => { aborted++; reject(new Error('Discussion cancelled')); }, { once: true });
      if (starts === 1) resolveOnce();
    });
  });
  const { group: first } = await h.service.call('create', { title: 'First' });
  const { group: second } = await h.service.call('create', { title: 'Second' });
  const { bindings } = await h.service.call('catalog');
  const a = (await h.service.call('add-member', { id: first.id, bindingId: bindings[0].id, name: 'A' })).group.participants[0];
  const b = (await h.service.call('add-member', { id: second.id, bindingId: bindings[0].id, name: 'B' })).group.participants[0];
  const firstCheck = h.service.call('verify-member', { id: first.id, participantId: a.id });
  const firstRejected = assert.rejects(firstCheck, /cancelled/);
  await firstStarted;
  const secondCheck = h.service.call('verify-member', { id: second.id, participantId: b.id });
  await tick();
  assert.equal(starts, 1);
  await h.service.call('cancel-member-verification', { id: first.id, participantId: a.id });
  assert.equal(aborted, 0);
  await firstRejected;
  assert.equal((await h.service.call('load', { id: second.id })).group.participants[0].verifying, true);
  // A shared binding is only canceled after its final subscriber leaves.
  assert.equal((await h.service.call('load', { id: first.id })).group.participants[0].verifying, false);
  release();
  await secondCheck;
  for (let i = 0; i < 20 && h.service.active; i++) await tick();
  assert.equal(starts, 1);
  assert.equal((await h.service.call('load', { id: second.id })).group.participants[0].capability.available, true);
  await h.service.shutdown();
});

test('a delivery stop only fences a retry for that exact attempt', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const first = h.service.manager.enqueue(group.id, { requestId: 'first', text: 'One', participantIds: [member.id] });
  const active = h.service.manager.prepare(group.id, first.deliveryIds[0]);
  h.service.manager.saveInput(group.id, active.id, active.generation, { prompt: 'input', inputThroughSeq: active.inputThroughSeq });
  h.service.manager.start(group.id, active.id, active.generation, randomUUID());
  h.service.manager.fail(group.id, active.id, active.generation, 'failed',
    { runtimeId: active.runtimeId, deliveryId: active.id, generation: active.generation, stopped: true, released: true }, 'fixture failure');
  const retry = h.service.operation(group.id, { participantIds: [member.id], kind: 'retry', deliveryId: active.id });
  const unrelated = h.service.operation(group.id, { participantIds: [member.id], kind: 'send' });
  h.service.abortOperations(group.id, op => op.kind === 'retry' && op.deliveryId === active.id);
  assert.equal(retry.cancelled, true);
  assert.equal(unrelated.cancelled, false);
  unrelated.settle(); retry.settle();
  await h.service.shutdown();
});

test('Stop rejects an in-flight send before it commits a message or starts a check', async t => {
  const h = setup(t);
  autoVerification(h, async () => { throw new Error('must not verify after Stop'); });
  const { group } = await h.service.call('create', { title: 'Stop pending send' });
  const { bindings } = await h.service.call('catalog');
  const member = (await h.service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Member' })).group.participants[0];
  let release;
  h.service.getCatalog = () => new Promise(resolve => { release = resolve; });
  const pending = h.service.call('send', { id: group.id, requestId: 'pending-send', text: 'Do not commit',
    participantIds: [member.id] });
  await tick();
  await h.service.call('stop', { id: group.id });
  release([{ binding: h.binding }]);
  await assert.rejects(pending, /cancelled/);
  assert.equal(h.service.manager.get(group.id).messages.length, 0);
  assert.equal(h.service.manager.get(group.id).deliveries.length, 0);
  assert.equal(h.service.active, false);
  await h.service.shutdown();
  const fresh = setup(t);
  const created = (await fresh.service.call('create', { title: 'After stop' })).group;
  const catalog = (await fresh.service.call('catalog')).bindings;
  const added = (await fresh.service.call('add-member', { id: created.id, bindingId: catalog[0].id, name: 'Member' })).group;
  await fresh.service.call('send', { id: created.id, requestId: 'after-stop', text: 'This is new',
    participantIds: [added.participants[0].id] });
  for (let i = 0; i < 20 && fresh.service.active; i++) await tick();
  assert.equal(fresh.calls.length, 1);
  await fresh.service.shutdown();
});

test('answer events update delivery text without rereading the discussion record', async t => {
  const h = setup(t), group = await createMembers(h.service, 1);
  let reads = 0;
  const get = h.service.manager.get.bind(h.service.manager);
  h.service.manager.get = id => { reads++; return get(id); };
  const events = [];
  h.service.onEvent = event => events.push(event);
  h.service.publish(group.id, { type: 'answer', deliveryId: 'delivery-1', text: 'Incremental text' });
  assert.equal(reads, 0);
  assert.equal(events[0].summary, undefined);
  h.service.publish(group.id, { type: 'phase', phase: 'answer' });
  assert.equal(reads, 1);
  assert.equal(events[1].summary.id, group.id);
  assert.equal(events[1].summary.lastMessageAt, group.lastMessageAt);
  await h.service.shutdown();
});
test('restart recovery, stop lock and same-group reuse settle in one service', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'recover-then-retry', text: 'Question', participantIds: [member.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  const proofs = [];
  restarted.scheduler.production = { async confirmStopped({ identity }) {
    proofs.push(identity.deliveryId); return { ...identity, stopped: true, released: true };
  } };
  await assert.rejects(restarted.call('stop', { id: group.id }), /recovery/);
  const recovered = await restarted.call('recover-activity', { id: group.id, participantId: member.id });
  assert.equal(recovered.group.stopping, false);
  assert.equal(restarted.manager.isStopping(group.id), false);
  assert.deepEqual(proofs, [delivery.id]);
  restarted.manager.beginStopAll(group.id);
  const repeated = await restarted.call('recover-activity', { id: group.id, participantId: member.id });
  assert.equal(repeated.group.stopping, false);
  assert.equal(restarted.manager.isStopping(group.id), false);
  await restarted.call('retry', { id: group.id, deliveryId: delivery.id, actionId: 'retry-after-recovery' });
  for (let i = 0; i < 20 && restarted.active; i++) await tick();
  const retry = restarted.manager.get(group.id).deliveries.find(row => row.retryOf === delivery.id);
  assert.equal(retry.status, 'completed');
  await restarted.shutdown();
});
test('a restart with an unreleased native member blocks another writer in the same group', async t => {
  const h = setup(t), group = await createMembers(h.service, 2), [owner, peer] = group.participants;
  const adapter = h.options.adapters.codex, evidence = adapter.evidence;
  adapter.evidence = binding => {
    const base = evidence(binding);
    return { ...base, mode: 'native-tools', checks: { ...base.checks, permissionsRouted: true, workspaceQueue: true } };
  };
  const request = h.service.manager.enqueue(group.id, { requestId: 'native-owner', text: 'Own work', participantIds: [owner.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0], 'native-tools');
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  await restarted.call('send', { id: group.id, requestId: 'peer-write', text: 'Do not overlap',
    participantIds: [peer.id] });
  for (let i = 0; i < 12 && restarted.active; i++) await tick();
  const state = restarted.manager.get(group.id);
  assert.equal(state.deliveries.at(-1).status, 'queued');
  assert.equal(restarted.view(state).deliveries.at(-1).blockedReason, 'workspace-busy');
  assert.equal(h.calls.length, 0);
  await restarted.shutdown();
});

test('interrupted recovery records remain readable by the released v1 validator', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'v1-read', text: 'Question', participantIds: [member.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  const state = restarted.manager.get(group.id);
  assert.equal(restarted.view(state).deliveries[0].recovery, 'native');
  const schemaFile = path.join(os.tmpdir(), 'camellia-head-schema-' + randomUUID() + '.js');
  fs.writeFileSync(schemaFile, require('node:child_process').execFileSync('git',
    ['show', 'HEAD:src/engines/discussions/schema.js'], { encoding: 'utf8' })
    .replace(/require\('\.\.\/\.\.\/api\/context-capacity'\)/, "require('" + path.join(__dirname, '../src/api/context-capacity.js').replaceAll('\\', '/') + "')")
    .replace(/require\('\.\/capabilities'\)/, "require('" + path.join(__dirname, '../src/engines/discussions/capabilities.js').replaceAll('\\', '/') + "')")
    .replace(/require\('\.\/native-storage'\)/, "require('" + path.join(__dirname, '../src/engines/discussions/native-storage.js').replaceAll('\\', '/') + "')")
    .replace(/require\('\.\/assets'\)/, "require('" + path.join(__dirname, '../src/engines/discussions/assets.js').replaceAll('\\', '/') + "')"));
  t.after(() => fs.rmSync(schemaFile, { force: true }));
  const module = { exports: {} };
  new Function('require', 'module', 'exports', fs.readFileSync(schemaFile, 'utf8'))(require, module, module.exports);
  assert.doesNotThrow(() => module.exports.validateDiscussion(JSON.parse(JSON.stringify(state)), group.id));
  await restarted.shutdown();
});
test('a saved input with no job reservation stays isolated and exposes a specific recovery blocker', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'saved-no-job', text: 'Question', participantIds: [member.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  const visible = restarted.view(restarted.manager.get(group.id)).deliveries[0];
  assert.equal(visible.status, 'interrupted');
  assert.equal(visible.recovery, 'native');
  assert.equal(visible.recoveryRequired, true);
  assert.ok(visible.allowedActions.includes('recover'));
  await assert.rejects(restarted.call('retry', { id: group.id, deliveryId: delivery.id, actionId: 'blind-retry' }), /recovery/);
  assert.equal(h.calls.length, 0);
  await restarted.shutdown();
});
test('production recovery removes managed temporary credentials only after verifying their absence', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { DiscussionProduction } = require('../src/engines/discussions/production');
  const { processJobs } = require('../src/engines/discussions/process-jobs');
  const { WindowsJobJournal } = require('../src/engines/discussions/windows-job-journal');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'production-recovery-'));
  t.after(() => removeTree(dir));
  const journal = new WindowsJobJournal({ dir: path.join(dir, 'discussions', 'windows-jobs') });
  // Credential cleanup does not depend on an OS job supervisor. Keep identity
  // verification and release proofs deterministic on every runner platform.
  const jobs = { ...processJobs('win32'), recover: async ({ identity, journal }) => ({
    ...journal.read(identity), stopped: true, released: true }) };
  const production = Object.assign(Object.create(DiscussionProduction.prototype), {
    root: path.join(dir, 'discussions'), jobs, journal, activities: new Map(),
  });
  const identity = { runtimeId: randomUUID(), deliveryId: randomUUID(), generation: 1 };
  journal.reserve(identity);
  const home = path.join(production.root, 'native', identity.runtimeId);
  fs.mkdirSync(home, { recursive: true });
  const sentinel = path.join(home, 'auth.json');
  fs.writeFileSync(sentinel, 'not-a-credential');
  const proof = await production.confirmStopped({ identity });
  assert.equal(proof.stopped, true);
  assert.equal(proof.released, true);
  assert.equal(fs.existsSync(sentinel), false);
});
test('production recovery rejects mismatched identities and failed temporary-resource cleanup', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { DiscussionProduction } = require('../src/engines/discussions/production');
  const { processJobs } = require('../src/engines/discussions/process-jobs');
  const { WindowsJobJournal } = require('../src/engines/discussions/windows-job-journal');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'production-recovery-reject-'));
  t.after(() => removeTree(dir));
  const journal = new WindowsJobJournal({ dir: path.join(dir, 'discussions', 'windows-jobs') });
  const jobs = { ...processJobs('win32'), recover: async ({ identity, journal }) => ({
    ...journal.read(identity), stopped: true, released: true }) };
  const production = Object.assign(Object.create(DiscussionProduction.prototype), {
    root: path.join(dir, 'discussions'), jobs, journal, activities: new Map(),
  });
  const identity = { runtimeId: randomUUID(), deliveryId: randomUUID(), generation: 1 };
  journal.reserve(identity);
  const home = path.join(production.root, 'native', identity.runtimeId);
  fs.mkdirSync(home, { recursive: true });
  const sentinel = path.join(home, 'auth.json');
  fs.writeFileSync(sentinel, 'not-a-credential');
  await assert.rejects(production.confirmStopped({ identity: { ...identity, generation: 2 } }), /does not match/);
  const originalRm = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (target === sentinel) throw new Error('fixture cleanup refused');
    return originalRm(target, options);
  };
  try {
    await assert.rejects(production.confirmStopped({ identity }), /fixture cleanup refused/);
  } finally {
    fs.rmSync = originalRm;
  }
  assert.equal(fs.existsSync(sentinel), true);
  const proof = await production.confirmStopped({ identity });
  assert.equal(proof.stopped, true);
  assert.equal(proof.released, true);
  assert.equal(fs.existsSync(sentinel), false);
});
test('stop reaches an admission that is still resolving the catalog', async t => {
  const h = setup(t);
  autoVerification(h, async () => {});
  const group = await createMembers(h.service, 1), member = group.participants[0];
  let release;
  h.service.getCatalog = () => new Promise(resolve => { release = resolve; });
  const pending = h.service.call('send', { id: group.id, requestId: 'pending-catalog', text: 'Hold',
    participantIds: [member.id] }).catch(error => error);
  await tick();
  // The visible snapshot remains readable while admission is in flight.
  const visible = (await h.service.call('load', { id: group.id })).group;
  assert.equal(visible.preparing, true);
  // `load` refreshes the catalog and is itself the blocked lookup. Assert the
  // admission operation is registered, then stop it by its public group ID.
  assert.equal(h.service.pendingFor(group.id).length, 1);
  await h.service.call('stop', { id: group.id });
  release();
  assert.match((await pending).message, /cancelled/);
  assert.equal(h.service.manager.get(group.id).messages.length, 0);
  assert.equal(h.service.manager.get(group.id).deliveries.length, 0);
  assert.equal(h.calls.length, 0);
  await h.service.shutdown();
});
test('verification cancellation during a shared check starts no replacement after the last waiter leaves', async t => {
  const { VerificationHub } = require('../src/engines/discussions/verification-hub');
  let starts = 0, finish, cancels = 0;
  const hub = new VerificationHub({ verify: () => { starts++; return new Promise(resolve => { finish = resolve; }); },
    cancel: () => { cancels++; } });
  const first = hub.subscribe({ engine: 'codex' });
  await tick();
  first.cancel();
  const second = hub.subscribe({ engine: 'codex' });
  second.cancel();
  assert.equal(starts, 1);
  finish();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(starts, 1);
  assert.ok(cancels <= 1);
  await hub.shutdown();
});
test('a serial retry with an already committed action ID starts no fresh verification', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'retry-once', text: 'Question', participantIds: [member.id] });
  h.service.manager.rejectQueued(group.id, request.deliveryIds[0], 'offline');
  let verifications = 0;
  autoVerification(h, async () => { verifications++; });
  await h.service.call('retry', { id: group.id, deliveryId: request.deliveryIds[0], actionId: 'same-action' });
  for (let i = 0; i < 12 && h.service.active; i++) await tick();
  const first = verifications;
  await h.service.call('retry', { id: group.id, deliveryId: request.deliveryIds[0], actionId: 'same-action' });
  assert.equal(verifications, first);
  assert.equal(h.calls.length, 1);
  await h.service.shutdown();
});
test('a revoked retry does not start a verification before the final authorization check', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'revoked-retry', text: 'Question', participantIds: [member.id] });
  h.service.manager.rejectQueued(group.id, request.deliveryIds[0], 'offline');
  let verifications = 0, release, allowed = true;
  autoVerification(h, async () => { verifications++; });
  const loadCatalog = h.options.getCatalog;
  h.service.getCatalog = () => new Promise(resolve => { release = () => resolve(loadCatalog()); });
  const pending = h.service.call('retry', { id: group.id, deliveryId: request.deliveryIds[0], actionId: 'revoked' },
    { authorize: () => { if (!allowed) throw new Error('revoked'); } }).catch(error => error);
  await tick();
  allowed = false;
  release();
  assert.match((await pending).message, /revoked/);
  assert.equal(verifications, 0);
  assert.equal(h.calls.length, 0);
  await h.service.shutdown();
});
test('a committed serial skip is idempotent and remains visible after restart', async t => {
  const h = setup(t), group = await createMembers(h.service, 2), [first, second] = group.participants;
  const request = h.service.manager.enqueue(group.id, { requestId: 'skip-once', text: 'Question',
    participantIds: [first.id, second.id], mode: 'serial' });
  h.service.manager.rejectQueued(group.id, request.deliveryIds[0], 'offline');
  await h.service.call('resolve-serial', { id: group.id, deliveryId: request.deliveryIds[0], resolution: 'skip', actionId: 'skip-a' });
  const retried = await h.service.call('resolve-serial', { id: group.id, deliveryId: request.deliveryIds[0],
    resolution: 'skip', actionId: 'skip-a' });
  assert.equal(retried.group.deliveries[0].serialResolution, 'skip');
  await assert.rejects(h.service.call('resolve-serial', { id: group.id, deliveryId: request.deliveryIds[0],
    resolution: 'skip', actionId: 'different' }), /already resolved/);
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  const visible = restarted.view(restarted.manager.get(group.id)).deliveries[0];
  assert.equal(visible.serialResolution, 'skip');
  assert.deepEqual(visible.allowedActions, []);
  await restarted.shutdown();
});
test('a crash after job reservation but before a native ID can recover as an empty launch', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'reserved-only', text: 'Question', participantIds: [member.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  const { WindowsJobJournal } = require('../src/engines/discussions/windows-job-journal');
  const journal = new WindowsJobJournal({ dir: path.join(h.options.dataDir, 'discussions', 'windows-jobs') });
  journal.reserve({ runtimeId: delivery.runtimeId, deliveryId: delivery.id, generation: delivery.generation });
  const proofs = [];
  restarted.scheduler.production = { async confirmStopped({ identity }) {
    proofs.push(identity.deliveryId); return { ...identity, stopped: true, released: true };
  } };
  const recovered = await restarted.call('recover-activity', { id: group.id, participantId: member.id });
  assert.equal(recovered.group.stopping, false);
  assert.deepEqual(proofs, [delivery.id]);
  assert.equal(restarted.manager.get(group.id).participants[0].retiredSessions.at(-1).recoveryRequired, false);
  await restarted.shutdown();
});
test('a restart with an unreleased native member blocks another writer only while recovery is unresolved', async t => {
  const h = setup(t), group = await createMembers(h.service, 2), [owner, peer] = group.participants;
  const adapter = h.options.adapters.codex, evidence = adapter.evidence;
  adapter.evidence = binding => { const base = evidence(binding);
    return { ...base, mode: 'native-tools', checks: { ...base.checks, permissionsRouted: true, workspaceQueue: true } }; };
  const request = h.service.manager.enqueue(group.id, { requestId: 'native-owner', text: 'Own work', participantIds: [owner.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0], 'native-tools');
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.fail(group.id, delivery.id, delivery.generation, 'cancelled',
    { runtimeId: delivery.runtimeId, deliveryId: delivery.id, generation: delivery.generation, stopped: true, released: true });
  const retry = h.service.manager.enqueue(group.id, { requestId: 'peer-write', text: 'Proceed after proof', participantIds: [peer.id] });
  const ready = h.service.manager.prepare(group.id, retry.deliveryIds[0], 'native-tools');
  assert.equal(ready.status, 'preparing');
  h.service.manager.saveInput(group.id, ready.id, ready.generation, { prompt: 'peer input', inputThroughSeq: ready.inputThroughSeq });
  await h.service.shutdown();
});
test('a serial successor that fails verification becomes a retryable failure instead of a permanent wait', async t => {
  const h = setup(t), group = await createMembers(h.service, 2), [first, second] = group.participants;
  const checks = new Map();
  h.service.production = { checks, refresh() {}, canVerify: () => true, reason: () => 'offline', cancel: () => {},
    // The successor's binding cannot be admitted. The predecessor uses the
    // already reviewed test evidence and completes first.
    async verify(binding) { if (binding.accountRef === 'offline') throw new Error('offline'); },
    async shutdown() { await Promise.allSettled([...checks.values()]); } };
  if (h.service.hub) h.service.hub = null;
  const adapter = h.options.adapters.codex, evidence = adapter.evidence;
  adapter.evidence = binding => binding.accountRef === 'offline' ? null : evidence(binding);
  h.service.manager.configureMember(group.id, second.id, { accountRef: 'offline' });
  await h.service.call('send', { id: group.id, requestId: 'serial-verify', text: 'Question',
    participantIds: [first.id, second.id], mode: 'serial' });
  for (let i = 0; i < 30 && h.service.active; i++) await tick();
  const state = h.service.manager.get(group.id), visible = h.service.view(state);
  assert.equal(state.deliveries[0].status, 'completed');
  assert.equal(state.deliveries[1].status, 'failed');
  assert.equal(state.deliveries[1].unavailableReason, 'unverified-connection');
  // `capability()` reports the verifier's specific reason, while the terminal
  // delivery keeps the stable unavailable code. The UI renders the former.
  assert.equal(visible.participants[1].capability.detail, 'offline');
  assert.ok(visible.deliveries[1].allowedActions.includes('retry'));
  assert.ok(visible.deliveries[1].allowedActions.includes('skip'));
  assert.equal(h.service.busy(group.id), false);
  await h.service.shutdown();
});

test('an older client cannot skip a serial member that still needs native recovery', async t => {
  const h = setup(t), group = await createMembers(h.service, 2), [first, second] = group.participants;
  const request = h.service.manager.enqueue(group.id, { requestId: 'skip-guard', text: 'Question',
    participantIds: [first.id, second.id], mode: 'serial' });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'input', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.store.close();
  const restarted = new DiscussionService(h.options);
  await assert.rejects(restarted.call('resolve-serial', { id: group.id, deliveryId: delivery.id,
    resolution: 'skip', actionId: 'old-client-skip' }), /interrupted activity|recovery/);
  const visible = restarted.view(restarted.manager.get(group.id)).deliveries[0];
  assert.deepEqual(visible.allowedActions, ['recover']);
  await restarted.shutdown();
});
test('a committed send with a lost IPC acknowledgement is not submitted twice', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  h.service.onEvent = () => {};
  const original = h.service.call.bind(h.service);
  let failAcknowledgement = true;
  h.service.call = async (action, payload) => {
    const result = await original(action, payload);
    if (action === 'send' && failAcknowledgement) {
      failAcknowledgement = false;
      throw new Error('lost acknowledgement');
    }
    return result;
  };
  const payload = { id: group.id, requestId: 'send-once', text: 'Question', participantIds: [member.id] };
  await assert.rejects(h.service.call('send', payload), /lost acknowledgement/);
  await h.service.call('send', payload);
  for (let i = 0; i < 12 && h.service.active; i++) await tick();
  const state = h.service.manager.get(group.id);
  assert.equal(state.requests.filter(r => r.id === 'send-once').length, 1);
  assert.equal(state.deliveries.length, 1);
  assert.equal(state.messages.filter(message => message.requestId === 'send-once' && message.role === 'user').length, 1);
  assert.equal(h.calls.length, 1);
  await h.service.shutdown();
});
test('reusing a send request ID with different text is rejected before execution', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), member = group.participants[0];
  const first = { id: group.id, requestId: 'same-id', text: 'Original', participantIds: [member.id] };
  await h.service.call('send', first);
  for (let i = 0; i < 12 && h.service.active; i++) await tick();
  const before = h.service.manager.get(group.id);
  assert.equal(h.calls.length, 1);
  await assert.rejects(h.service.call('send', { ...first, text: 'Different' }), /Request ID reused with different input/);
  const after = h.service.manager.get(group.id);
  assert.equal(after.requests.filter(r => r.id === 'same-id').length, 1);
  assert.equal(after.deliveries.length, before.deliveries.length);
  assert.equal(after.messages.filter(message => message.requestId === 'same-id' && message.role === 'user').length, 1);
  assert.equal(h.calls.length, 1);
  await h.service.shutdown();
});


test('custom context policy reaches the model input and public delivery metadata', async t => {
  const h = setup(t), group = await createMembers(h.service, 1);
  await h.service.call('send', { id: group.id, requestId: 'custom-context', text: 'Short question',
    participantIds: [group.participants[0].id], contextMode: 'custom' });
  for (let i = 0; i < 10 && h.service.active; i++) await tick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].plan.context.mode, 'custom');
  const view = (await h.service.call('load', { id: group.id })).group;
  assert.equal(view.deliveries[0].contextMode, 'custom');
  assert.equal(view.deliveries[0].context.mode, 'custom');
});

test('member usage exposes per-member context and token accounting without native state', async t => {
  const h = setup(t), group = await createMembers(h.service, 1);
  const member = group.participants[0];
  const request = h.service.manager.enqueue(group.id, { requestId: 'usage', text: 'Measure', participantIds: [member.id] });
  const delivery = h.service.manager.prepare(group.id, request.deliveryIds[0]);
  h.service.manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'Measure', inputThroughSeq: delivery.inputThroughSeq });
  h.service.manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  h.service.manager.complete(group.id, delivery.id, delivery.generation, 'Measured', { runtimeId: delivery.runtimeId,
    deliveryId: delivery.id, generation: delivery.generation, stopped: true, released: true });
  h.service.manager.recordUsage(group.id, delivery.id, delivery.generation, { input_tokens: 100, output_tokens: 40,
    cache_read_input_tokens: 20, cache_creation_input_tokens: 0, context_window: 1000 }, 2000);
  const view = h.service.view(h.service.manager.get(group.id));
  assert.deepEqual(view.participants[0].usage, { input: 100, cacheRead: 20, cacheWrite: 0, output: 40, durationMs: 2000,
    total: 160, speed: 20, contextUsed: 120, contextWindow: 1000 });
  assert.ok(!JSON.stringify(view.participants[0].usage).includes('native'));
});

test('a group can be saved as a template and recreated with its members and modes', async t => {
  const h = setup(t), group = await createMembers(h.service, 2);
  const first = group.participants[0];
  await h.service.call('set-delegation', { id: group.id, participantId: first.id, canDelegate: true });
  await h.service.call('set-lead', { id: group.id, participantId: first.id });
  const saved = await h.service.call('save-template', { id: group.id, title: 'Review panel', mode: 'debate' });
  assert.equal(saved.templates[0].mode, 'debate');
  assert.equal(saved.templates[0].members.length, 2);
  assert.ok(!JSON.stringify(saved).includes('private-account-reference'));
  const applied = await h.service.call('apply-template', { title: 'Template copy', template: 'Review panel' });
  assert.equal(applied.group.participants.length, 2);
  assert.equal(applied.group.leadParticipantId, applied.group.participants[0].id);
  assert.equal(applied.mode, 'debate');
  const restarted = new DiscussionService(h.options);
  assert.equal((await restarted.call('templates')).templates.length, 1);
  const resumed = await restarted.call('apply-template', { title: 'Restart template', template: 'Review panel' });
  assert.equal(resumed.mode, 'debate');
  assert.equal(resumed.group.participants.length, 2);
  await restarted.shutdown();
});
test('a template that fails while adding members leaves no partial group', async t => {
  const h = setup(t), group = await createMembers(h.service, 1);
  await h.service.call('save-template', { id: group.id, title: 'Broken template' });
  const template = h.service.templates.get('Broken template');
  template.members.push({ name: 'Invalid', engine: 'unknown', connection: 'subscription', model: 'x' });
  const before = (await h.service.call('list')).groups.length;
  await assert.rejects(h.service.call('apply-template', { title: 'Must roll back', template: 'Broken template' }), /member connection|Invalid member/);
  assert.equal((await h.service.call('list')).groups.length, before);
});

test('the artifacts action returns a complete offloaded tool output', async t => {
  const h = setup(t), group = await createMembers(h.service, 1), manager = h.service.manager;
  const request = manager.enqueue(group.id, { requestId: 'artifact', text: 'Read a large file', participantIds: [group.participants[0].id] });
  const delivery = manager.prepare(group.id, request.deliveryIds[0]);
  manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'Read', inputThroughSeq: delivery.inputThroughSeq });
  manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  const output = 'complete tool output\n'.repeat(2000);
  manager.tool(group.id, delivery.id, delivery.generation, { id: 'read', name: 'read_file', input: {}, output, status: 'completed' });
  manager.complete(group.id, delivery.id, delivery.generation, 'Done', { runtimeId: delivery.runtimeId,
    deliveryId: delivery.id, generation: delivery.generation, stopped: true, released: true });
  const result = await h.service.call('artifacts', { id: group.id, deliveryId: delivery.id });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].explicitDelivery, true);
  assert.equal(fs.readFileSync(result.files[0].path, 'utf8'), output);
});
