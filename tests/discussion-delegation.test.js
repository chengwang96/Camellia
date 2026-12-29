'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiscussionManager } = require('../src/engines/discussions/manager');
const { DiscussionScheduler } = require('../src/engines/discussions/scheduler');
const { DiscussionService } = require('../src/engines/discussions/service');
const { prepareTextInput } = require('../src/engines/discussions/context');
const { prepareDelegation, parseDelegation } = require('../src/engines/discussions/delegation');
const { bindingFingerprint } = require('../src/engines/discussions/capabilities');
const { removeTree } = require('./test-fs.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

function setup(t, canDelegate = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-delegation-'));
  t.after(() => removeTree(dir));
  const manager = new DiscussionManager({ dir }), group = manager.create({ cwd: dir });
  const profile = { engine: 'codex', connection: 'subscription', model: 'fixture', accountRef: 'account', contextWindow: 32000 };
  const source = manager.addMember(group.id, { ...profile, name: 'Source', canDelegate });
  const target = manager.addMember(group.id, { ...profile, name: 'Target' });
  const calls = [], errors = [];
  const adapter = {
    runtime: { version: 'fixture', policyVersion: 'fixture' },
    evidence(binding) { return { kind: 'real', reference: 'synthetic-test-only', bindingFingerprint: bindingFingerprint(binding),
      runtimeVersion: 'fixture', policyVersion: 'fixture', mode: 'tool-free',
      checks: Object.fromEntries(['isolatedSession', 'pinnedBinding', 'continuation', 'stopConfirmed', 'shellRestricted',
        'mcpRestricted', 'subagentsRestricted', 'escalationDisabled', 'conversationControlDisabled', 'toolsDisabled'].map(k => [k, true])) }; },
    create(identity) {
      const completion = deferred(), call = { identity, completion,
        execute({ plan, onEvent }) { call.plan = plan; onEvent({ ...identity, type: 'started', nativeId: randomUUID() }); return completion.promise; },
        cancel() {}, async stop() { return { ...identity, stopped: true, released: true }; } };
      calls.push(call); return call;
    },
  };
  const scheduler = new DiscussionScheduler({ manager, adapters: { codex: adapter },
    prepareInput: (state, delivery, signal, capability) => prepareTextInput(state, delivery, signal, capability), onError: error => errors.push(error) });
  return { manager, group, source, target, calls, errors, scheduler };
}

test('an enabled member delegates a self-contained task to another member automatically', async t => {
  const h = setup(t, true);
  h.scheduler.enqueue(h.group.id, { requestId: 'start', text: 'Solve the overall problem', participantIds: [h.source.id] });
  await tick();
  assert.match(h.calls[0].plan.prompt, /Allowed delegation targets/);
  assert.match(h.calls[0].plan.prompt, new RegExp(h.target.id));
  const directive = `<camellia_delegate>${JSON.stringify({ targetId: h.target.id, task: 'Review the evidence and report uncertainties' })}</camellia_delegate>`;
  h.calls[0].completion.resolve({ text: 'I will split this part.\n' + directive }); await tick(); await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].identity.participantId, h.target.id);
  assert.match(h.calls[1].plan.prompt, /Review the evidence and report uncertainties/);
  let state = h.manager.get(h.group.id), delegated = state.messages.find(m => m.delegation);
  assert.equal(delegated.delegation.participantId, h.source.id);
  assert.equal(delegated.delegation.targetParticipantId, h.target.id);
  assert.equal(delegated.delegation.depth, 1);
  const sourceReply = state.messages.find(m => m.deliveryId === h.calls[0].identity.deliveryId && m.role === 'assistant');
  assert.ok(!sourceReply.text.includes('camellia_delegate'));
  h.calls[1].completion.resolve({ text: 'Evidence reviewed' }); await tick(); await tick();
  state = h.manager.get(h.group.id);
  assert.deepEqual(state.deliveries.map(d => [d.status, d.requestKind]), [['completed', undefined], ['completed', undefined], ['running', 'synthesis']]);
  assert.equal(state.messages.find(m => m.text === 'Evidence reviewed')?.text, 'Evidence reviewed');
});

test('a lead can delegate several subtasks at once and receives a synthesis turn', async t => {
  const h = setup(t, true);
  const third = h.manager.addMember(h.group.id, { engine: 'codex', connection: 'subscription', model: 'fixture',
    accountRef: 'account', contextWindow: 32000, name: 'Third' });
  h.scheduler.enqueue(h.group.id, { requestId: 'start', text: 'Split the review', participantIds: [h.source.id] });
  await tick();
  const directive = `<camellia_delegate>${JSON.stringify({ tasks: [
    { targetId: h.target.id, task: 'Check the evidence' },
    { targetId: third.id, task: 'Check the method' },
  ] })}</camellia_delegate>`;
  h.calls[0].completion.resolve({ text: 'Splitting the review.\n' + directive }); await tick(); await tick();
  assert.deepEqual(new Set(h.calls.slice(1).map(call => call.identity.participantId)), new Set([h.target.id, third.id]));
  for (const call of h.calls.slice(1)) call.completion.resolve({ text: 'Subtask complete' });
  await tick(); await tick(); await tick();
  assert.equal(h.calls.length, 4);
  assert.equal(h.calls[3].identity.participantId, h.source.id);
  assert.match(h.calls[3].plan.prompt, /lead synthesis/i);
  h.calls[3].completion.resolve({ text: 'Integrated answer' }); await tick(); await tick();
  const state = h.manager.get(h.group.id);
  const synthesis = state.requests.find(request => request.kind === 'synthesis');
  assert.ok(synthesis);
  assert.ok(synthesis.sourceDeliveryId);
  const source = state.deliveries.find(delivery => delivery.id === synthesis.sourceDeliveryId);
  const sourceRequest = state.requests.find(request => request.id === source.requestId);
  assert.equal(sourceRequest.synthesisRequestId, synthesis.id);
  assert.equal(h.manager.synthesis(h.group.id, source.id).id, synthesis.id);
  const restarted = new DiscussionManager({ dir: h.manager.store.dir });
  const restored = restarted.get(h.group.id);
  assert.equal(restored.requests.filter(request => request.kind === 'synthesis').length, 1);
  assert.equal(restored.requests.find(request => request.id === source.requestId).synthesisRequestId, synthesis.id);
  assert.equal(restarted.synthesis(h.group.id, source.id).id, synthesis.id);
  assert.equal(state.messages.find(m => m.text === 'Integrated answer')?.text, 'Integrated answer');
});

test('an ordinary parallel round can produce a lead roundup', async t => {
  const h = setup(t, true);
  h.manager.setPermission(h.group.id, 'ask');
  h.manager.setLead(h.group.id, h.source.id);
  const requestId = randomUUID();
  h.scheduler.enqueue(h.group.id, { requestId, text: 'Compare approaches', participantIds: [h.source.id, h.target.id] });
  await tick();
  assert.equal(h.calls.length, 2);
  for (const call of h.calls) call.completion.resolve({ text: 'Independent answer' });
  await tick(); await tick();
  assert.equal(h.calls.length, 3);
  assert.match(h.calls[2].plan.prompt, /independent answers/i);
  h.calls[2].completion.resolve({ text: 'Roundup' }); await tick(); await tick();
  assert.equal(h.manager.get(h.group.id).messages.at(-1).text, 'Roundup');
});
test('a roundup is created once even when every member completion is handled', async t => {
  const h = setup(t, true);
  h.manager.setPermission(h.group.id, 'ask');
  h.manager.setLead(h.group.id, h.source.id);
  const requestId = randomUUID();
  const request = h.manager.enqueue(h.group.id, { requestId, text: 'Compare approaches',
    participantIds: [h.source.id, h.target.id] });
  for (const deliveryId of request.deliveryIds) {
    const delivery = h.manager.prepare(h.group.id, deliveryId, 'tool-free');
    h.manager.saveInput(h.group.id, delivery.id, delivery.generation, { prompt: 'x', inputThroughSeq: delivery.inputThroughSeq });
    h.manager.start(h.group.id, delivery.id, delivery.generation, 'native-' + delivery.id);
    h.manager.complete(h.group.id, delivery.id, delivery.generation, 'Independent answer',
      { runtimeId: delivery.runtimeId, deliveryId: delivery.id, generation: delivery.generation, stopped: true, released: true });
  }
  h.scheduler.roundup(h.group.id, request.deliveryIds[0]);
  h.scheduler.roundup(h.group.id, request.deliveryIds[1]);
  const state = h.manager.get(h.group.id);
  assert.equal(state.requests.filter(row => row.kind === 'roundup').length, 1);
  const restarted = new DiscussionManager({ dir: h.manager.store.dir });
  assert.equal(restarted.get(h.group.id).requests.filter(row => row.kind === 'roundup').length, 1);
  assert.equal(restarted.roundup(h.group.id, request.id).id,
    restarted.get(h.group.id).requests.find(row => row.kind === 'roundup').id);
});

test('a cross-discussion runs an independent round, a rebuttal round, then a lead roundup', async t => {
  const h = setup(t, true);
  h.scheduler.enqueue(h.group.id, { requestId: 'debate', text: 'Compare the two designs', participantIds: [h.source.id, h.target.id], mode: 'debate' });
  await tick();
  assert.equal(h.calls.length, 2);
  for (const call of h.calls) call.completion.resolve({ text: 'Independent position' });
  await tick(); await tick(); await tick();
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.slice(2, 4).every(call => /cross-discussion rebuttal/i.test(call.plan.prompt)));
  for (const call of h.calls.slice(2, 4)) call.completion.resolve({ text: 'Revised position' });
  await tick(); await tick(); await tick();
  assert.equal(h.calls.length, 5);
  assert.match(h.calls[4].plan.prompt, /Roundup requirement/i);
  h.calls[4].completion.resolve({ text: 'Final synthesis' }); await tick(); await tick();
  const state = h.manager.get(h.group.id), debate = state.requests.find(request => request.debate);
  assert.equal(debate.debateRound, 1);
  assert.ok(debate.debateRebuttalId);
  assert.equal(state.requests.find(request => request.id === debate.debateRebuttalId).debateRound, 2);
  assert.equal(state.messages.at(-1).text, 'Final synthesis');
});

test('a member without delegation permission cannot invoke another member', async t => {
  const h = setup(t, false);
  h.scheduler.enqueue(h.group.id, { requestId: 'denied', text: 'Try to delegate', participantIds: [h.source.id] });
  await tick();
  const directive = `<camellia_delegate>${JSON.stringify({ targetId: h.target.id, task: 'Unauthorized task' })}</camellia_delegate>`;
  h.calls[0].completion.resolve({ text: directive }); await tick(); await tick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.manager.get(h.group.id).deliveries[0].status, 'failed');
  assert.match(h.errors.map(e => e.message).join('\n'), /not allowed to delegate/);
  assert.equal(h.manager.get(h.group.id).messages.some(m => m.delegation), false);
});

test('delegation rejects self, unknown targets and chains deeper than four', () => {
  const targetId = randomUUID();
  const state = { participants: [{ id: targetId, name: 'Target', removed: false }],
    requests: [{ id: 'request', messageId: 'source' }],
    messages: [{ id: 'source', delegation: { depth: 4 } }] };
  const delivery = { participantId: randomUUID(), requestId: 'request', canDelegate: true };
  const self = JSON.stringify({ targetId: delivery.participantId, task: 'Task' });
  assert.throws(() => prepareDelegation(state, delivery, `<camellia_delegate>${self}</camellia_delegate>`), /itself/);
  const unknown = JSON.stringify({ targetId: randomUUID(), task: 'Task' });
  assert.throws(() => prepareDelegation(state, delivery, `<camellia_delegate>${unknown}</camellia_delegate>`), /not an active member/);
  const valid = JSON.stringify({ targetId, task: 'Task' });
  assert.throws(() => prepareDelegation(state, delivery, `<camellia_delegate>${valid}</camellia_delegate>`), /maximum depth/);
});

test('fenced or inline delegation examples never route a real subtask', t => {
  const h = setup(t, true);
  const directive = `<camellia_delegate>${JSON.stringify({ targetId: h.target.id, task: 'Example only' })}</camellia_delegate>`;
  assert.equal(parseDelegation('Here is the format:\n```xml\n' + directive + '\n```\n').directive, null);
  assert.equal(parseDelegation('Use ' + directive + ' in an example.').directive, null);
  assert.equal(parseDelegation(directive).directive.targetId, h.target.id);
  const fenced = ['```camellia-delegate', JSON.stringify({ targetId: h.target.id, task: 'Example only' }), '```'].join('\n');
  assert.equal(parseDelegation(['````md', fenced, '````', ''].join('\n')).directive, null);
  assert.equal(parseDelegation(['~~~', fenced, '~~~', ''].join('\n')).directive, null);
});

test('member delegation setting persists and can be changed only while idle', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-delegation-setting-'));
  t.after(() => removeTree(dir));
  const binding = { engine: 'codex', connection: 'subscription', model: 'fixture', accountRef: 'account', contextWindow: 32000 };
  const options = { dataDir: dir, platform: 'win32', getCatalog: () => [{ binding, label: 'Fixture' }] };
  const service = new DiscussionService(options);
  const { group } = await service.call('create', { title: 'Delegation setting' });
  const { bindings } = await service.call('catalog');
  const added = await service.call('add-member', { id: group.id, bindingId: bindings[0].id, name: 'Lead', canDelegate: true });
  const memberId = added.group.participants[0].id;
  assert.equal(added.group.participants[0].canDelegate, true);
  const disabled = await service.call('set-delegation', { id: group.id, participantId: memberId, canDelegate: false });
  assert.equal(disabled.group.participants[0].canDelegate, false);
  const restarted = new DiscussionService(options);
  assert.equal((await restarted.call('load', { id: group.id })).group.participants[0].canDelegate, false);
  const enabled = await restarted.call('set-delegation', { id: group.id, participantId: memberId, canDelegate: true });
  assert.equal(enabled.group.participants[0].canDelegate, true);
  await restarted.shutdown();
});
