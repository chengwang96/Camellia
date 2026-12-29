'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiscussionManager } = require('../src/engines/discussions/manager');
const { DiscussionScheduler } = require('../src/engines/discussions/scheduler');
const { DiscussionSummaryService } = require('../src/engines/discussions/summary-service');
const { prepareTextInput } = require('../src/engines/discussions/context');
const { bindingFingerprint } = require('../src/engines/discussions/capabilities');
const { removeTree } = require('./test-fs.cjs');

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }

function setup(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-summary-service-'));
  t.after(() => removeTree(dir));
  const manager = new DiscussionManager({ dir }), group = manager.create({ cwd: dir });
  const participant = manager.addMember(group.id, { engine: 'codex', connection: 'subscription', model: 'fixture',
    accountRef: 'fixture-account', contextWindow: 32000, name: 'Member' });
  const calls = [], events = [], errors = [];
  const adapter = {
    runtime: { version: 'fixture', policyVersion: 'fixture' },
    evidence(binding) { return { kind: 'real', reference: 'synthetic-test-only',
      bindingFingerprint: bindingFingerprint(binding), runtimeVersion: 'fixture', policyVersion: 'fixture', mode: 'tool-free',
      checks: Object.fromEntries(['isolatedSession', 'pinnedBinding', 'continuation', 'stopConfirmed', 'shellRestricted',
        'mcpRestricted', 'subagentsRestricted', 'escalationDisabled', 'conversationControlDisabled', 'toolsDisabled'].map(k => [k, true])) }; },
    create(input) {
      const completion = deferred();
      const call = { input, completion, proof: { runtimeId: input.runtimeId, deliveryId: input.deliveryId,
        generation: input.generation, stopped: true, released: true },
        execute({ plan, onEvent }) {
          call.plan = plan;
          onEvent({ ...input.identity || input, type: 'started', nativeId: randomUUID() });
          return completion.promise;
        },
        cancel() { completion.reject(Object.assign(new Error('Cancelled'), { name: 'AbortError' })); },
        async stop() { call.stopped = true; return call.proof; },
      };
      calls.push(call); return call;
    },
  };
  const summary = new DiscussionSummaryService({ manager, root: dir, adapters: { codex: adapter },
    thresholdRatio: 0.0001, onEvent: event => events.push(event), onError: error => errors.push(error) });
  const scheduler = new DiscussionScheduler({ manager, adapters: { codex: adapter }, summary,
    prepareInput: (state, delivery, signal, capability) => prepareTextInput(state, delivery, signal, capability, { summaryStore: summary.store }),
    onEvent: event => events.push(event), onError: error => errors.push(error) });
  const send = (requestId, text = 'Question') => scheduler.enqueue(group.id, { requestId, text, participantIds: [participant.id] });
  return { manager, group, participant, adapter, calls, events, errors, summary, scheduler, send };
}

test('a completed reply schedules an independent summary and installs a new native generation', async t => {
  const h = setup(t);
  h.send('first'); await tick();
  h.calls[0].completion.resolve({ text: 'Public answer' }); await tick(); await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].input.activityKind, 'summary');
  assert.match(h.calls[1].plan.prompt, /Public answer/);
  h.calls[1].completion.resolve({ text: 'Compact factual summary' }); await tick(); await tick();
  const state = h.manager.get(h.group.id), participant = state.participants[0];
  assert.equal(state.messages.length, 2);
  assert.equal(participant.session.generation, 2);
  assert.equal(participant.retiredSessions[0].reason, 'summary');
  assert.equal(h.summary.store.load(state, participant).text, 'Compact factual summary');
  assert.equal(h.summary.tasks.size, 0);
  assert.ok(h.events.some(e => e.protocolEvent === 'CUSTOM' && e.name === 'discussion.summary' && e.maintenance === true));
  const restoredManager = new DiscussionManager({ dir: h.manager.store.dir });
  const restoredSummary = new DiscussionSummaryService({ manager: restoredManager, root: h.manager.store.dir });
  const restored = restoredManager.get(h.group.id);
  assert.equal(restoredSummary.store.load(restored, restored.participants[0]).text, 'Compact factual summary');
});

test('context overflow runs a managed summary and resumes the same delivery with refreshed identity', async t => {
  const h = setup(t);
  h.participant.contextWindow = 1024;
  h.summary.thresholdRatio = 1;
  h.manager.configureMember(h.group.id, h.participant.id, { contextWindow: 1024 });
  h.send('seed', 'Seed question'); await tick();
  h.calls[0].completion.resolve({ text: 'Seed answer' }); await tick(); await tick();
  h.manager.enqueue(h.group.id, { requestId: 'history', text: '历史'.repeat(600), participantIds: [] });
  const expectedGeneration = h.manager.get(h.group.id).participants[0].session.generation + 1;
  h.send('current', 'Short question'); await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].input.activityKind, 'summary');
  h.calls[1].completion.resolve({ text: 'Short summary' }); await tick(); await tick();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].input.activityKind, undefined);
  assert.equal(h.calls[2].input.generation, expectedGeneration);
  assert.match(h.calls[2].plan.prompt, /Short summary/);
  assert.ok(!h.calls[2].plan.prompt.includes('历史'.repeat(600)));
  h.calls[2].completion.resolve({ text: 'Final answer' }); await tick(); await tick();
  const delivery = h.manager.get(h.group.id).deliveries.find(d => d.requestId === 'current');
  assert.equal(delivery.status, 'completed');
  assert.equal(delivery.generation, expectedGeneration);
});

test('a background installation racing a new delivery retries under the active delivery', async t => {
  const h = setup(t);
  h.participant.contextWindow = 1024;
  h.manager.configureMember(h.group.id, h.participant.id, { contextWindow: 1024 });
  h.send('seed', 'Seed question'); await tick();
  h.calls[0].completion.resolve({ text: 'Seed answer' }); await tick(); await tick();
  assert.equal(h.calls[1].input.activityKind, 'summary');
  h.manager.enqueue(h.group.id, { requestId: 'history', text: '历史'.repeat(600), participantIds: [] });
  h.send('current', 'Short question');
  h.calls[1].completion.resolve({ text: 'Background summary' }); await tick(); await tick();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].input.activityKind, 'summary');
  h.calls[2].completion.resolve({ text: 'Delivery summary' }); await tick(); await tick();
  assert.equal(h.calls.length, 4);
  assert.equal(h.calls[3].input.activityKind, undefined);
  const beforeAnswer = h.manager.get(h.group.id);
  assert.equal(beforeAnswer.participants[0].session.generation, h.calls[3].input.generation, 'native generation before public answer');
  h.calls[3].completion.resolve({ text: 'Final answer' }); await tick(); await tick();
  const delivery = h.manager.get(h.group.id).deliveries.find(d => d.requestId === 'current');
  assert.equal(delivery.status, 'completed');
  assert.equal(h.summary.store.load(h.manager.get(h.group.id), h.manager.get(h.group.id).participants[0]).text, 'Delivery summary');
});

test('stop-all cancels and drains a background summary without installing it', async t => {
  const h = setup(t);
  h.send('first'); await tick();
  h.calls[0].completion.resolve({ text: 'Public answer' }); await tick(); await tick();
  assert.equal(h.calls.length, 2);
  const results = await h.scheduler.stopAll(h.group.id);
  assert.equal(h.calls[1].stopped, true);
  assert.ok(results.some(result => result.status === 'rejected'));
  assert.equal(h.summary.tasks.size, 0);
  const participant = h.manager.get(h.group.id).participants[0];
  assert.equal(participant.session.summaryRef, null);
  assert.equal(h.manager.get(h.group.id).messages.length, 2);
});

test('a later summary contains the previous summary and only the new public delta', async t => {
  const h = setup(t);
  h.send('first', 'Original question'); await tick();
  h.calls[0].completion.resolve({ text: 'First answer' }); await tick(); await tick();
  h.calls[1].completion.resolve({ text: 'First summary' }); await tick(); await tick();
  h.send('second', 'Follow-up question'); await tick();
  h.calls[2].completion.resolve({ text: 'Second answer' }); await tick(); await tick();
  assert.equal(h.calls.length, 4);
  const prompt = h.calls[3].plan.prompt;
  assert.match(prompt, /First summary/);
  assert.match(prompt, /Follow-up question/);
  assert.match(prompt, /Second answer/);
  assert.ok(!prompt.includes('Original question'));
  h.calls[3].completion.resolve({ text: 'Updated summary' }); await tick(); await tick();
  assert.equal(h.manager.get(h.group.id).participants[0].session.generation, 3);
});
