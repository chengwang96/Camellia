'use strict';
const { removeTree } = require('./test-fs.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { planCompaction } = require('../src/engines/compaction-plan');
const { minimumUsableContextBudget } = require('../src/engines/compaction-plan');
const { captureTarget, createReviewController, normalizeReport } = require('../src/engines/review-control');
const { SharedConversations, preferences, ENGINES } = require('../src/engines/shared-conversations');
const { SessionPool } = require('../src/engines/session-pool');
const { createCodex } = require('../src/engines/codex');
const { callConversationTool } = require('../src/engines/conversation-control');
const { windowsExecutionInstructions } = require('../src/engines/windows-execution');
const { instructions: goalToolInstructions } = require('../src/engines/goal-tools');
const { RECOVERY_ADVICE } = require('../src/shared/context-overflow');

// These small-window fixtures reserve the same summary headroom on each host.
// Windows adds process-launch guidance to every tool-enabled user turn.
const windowsInstructionAllowance = Math.ceil([...windowsExecutionInstructions()]
  .reduce((tokens, char) => tokens + (char.charCodeAt(0) > 127 ? 1 : 1 / 3), 0) / 0.65);
const goalInstructionAllowance = Math.ceil([...goalToolInstructions]
  .reduce((tokens, char) => tokens + (char.charCodeAt(0) > 127 ? 1 : 1 / 3), 0) / 0.65);

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-chat-'));
  t.after(() => { manager?.pauseGoals(); removeTree(root); });
  let config = {}, gen = 0, manager;
  const sent = [], events = [], sessions = {};
  const drivers = Object.fromEntries(ENGINES.map(engine => [engine, { settings: () => ({ model: 'fixture' }), saveSettings: v => v,
    ensure(opts) {
      const session = { gen: ++gen, sessionId: opts.sessionId || engine + '-' + gen, running: false, settings: { cwd: opts.cwd }, opts,
        sendUserMessage(prompt) {
          session.running = true; sent.push({ engine, prompt, opts, session });
          manager.capture(engine, { type: 'system', subtype: 'init', session_id: session.sessionId, runId: session.gen });
          return true;
        },
        interrupt() { finish(engine, 'stopped', 'Stopped', session); }, answerPermission: (...args) => { session.permissions = args; return true; },
      };
      sessions[engine] = session; return session;
    } }]));
  const args = { dir: root, loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; }, drivers,
    onEvent: event => events.push(event), ...overrides };
  manager = new SharedConversations(args);
  function finish(engine, subtype = 'success', text = 'Answer from ' + engine, session = sessions[engine]) { session.running = false;
    manager.capture(engine, { type: 'result', subtype, is_error: subtype === 'error', result: text, session_id: session.sessionId, runId: session.gen });
  }
  const flush = async () => {
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    // Verifier completion includes asynchronous deletion of its saved files.
    // Event-loop turns alone do not guarantee that disk I/O has completed.
    if (manager.deleting.size) {
      const deadline = Date.now() + 5000;
      while (manager.deleting.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 1));
      assert.equal(manager.deleting.size, 0, 'conversation deletion did not finish');
      for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    }
  };
  return { manager, args, root, sent, events, finish, drivers, flush, get goal() { return [...manager.goals.values()].at(-1); }, setConfig: c => { config = c; },
    restart: () => { manager = new SharedConversations(args); return manager; } };
}

async function waitForReviewResult(h, reviewId) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const result = h.manager.reviews.result(reviewId);
    if (!['queued', 'running'].includes(result.status)) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for the review to settle');
}

test('context snapshot commands expose the current request without changing its history', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Inspect this context' });
  h.finish('codex', 'success', 'Ready');
  const snapshot = await h.manager.command('codex', 'context-snapshot', { sessionId: run.sessionId });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.snapshot.turnSeq, 1);
  assert.ok(snapshot.snapshot.categories.some(category => category.id === 'conversation'));
  const userNode = snapshot.snapshot.nodes.find(node => node.role === 'user');
  assert.ok(userNode);
  const expanded = await h.manager.command('codex', 'context-node', { sessionId: run.sessionId, nodeId: userNode.id });
  assert.equal(expanded.node.content, 'Inspect this context');
  const events = await h.manager.command('codex', 'context-events', { sessionId: run.sessionId, limit: 10 });
  assert.deepEqual(events, { ok: true, events: [] });
  assert.equal(h.manager.rows(h.manager.get(run.sessionId)).length, 2);
});

test('a failed turn persists an actionable status until the reply is handled or a later turn succeeds', async t => {
  const h = fixture(t);
  const run = await h.manager.send('kimi', { prompt: 'Use the subscription' });
  h.finish('kimi', 'error', 'Usage limit reached');
  await h.flush();
  assert.equal(h.manager.get(run.sessionId).status.state, 'failed');
  assert.match(h.manager.get(run.sessionId).status.error, /Usage limit reached/);
  const restarted = h.restart();
  assert.equal(restarted.get(run.sessionId).status.state, 'failed');
  assert.equal(restarted.get(run.sessionId).status.error, 'Usage limit reached');
  assert.equal(await restarted.command('kimi', 'mark-reply-handled', { id: run.sessionId }).then(result => result.handled), true);
  assert.equal(restarted.get(run.sessionId).status.state, 'recovered');
});

test('API route progress stays live-only and records the last failure on an interrupted turn', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Wait for a route' });
  const active = h.manager.active.get(run.sessionId);
  const rowsBefore = h.manager.rows(h.manager.get(run.sessionId)).map(row => row.seq);
  delete active.firstEventMs;
  const observer = h.manager.observeApiRequest(run.sessionId);
  assert.equal(typeof observer, 'function');
  observer({ state: 'waiting', provider: 'slow' });
  observer({ state: 'waiting', provider: 'fast',
    failure: { provider: 'slow', reason: 'Connection failed or timed out' } });
  await h.flush();
  const updates = h.events.filter(event => event.type === 'gui:api-route');
  assert.deepEqual(updates.map(event => [event.state, event.provider, event.failure?.reason]), [
    ['waiting', 'slow', undefined],
    ['waiting', 'fast', 'Connection failed or timed out'],
  ]);
  assert.ok(updates.every(event => event.session_id === run.sessionId && event.runId === run.runId));
  assert.equal(active.firstEventMs, undefined, 'route progress is not model output');
  assert.deepEqual(h.manager.rows(h.manager.get(run.sessionId)).map(row => row.seq), rowsBefore,
    'route progress must not enter the saved transcript');

  h.finish('codex', 'stopped', '');
  const result = await run.done;
  assert.deepEqual(result.apiRouteFailure, { provider: 'slow', reason: 'Connection failed or timed out' });
  const stored = h.manager.rows(h.manager.get(run.sessionId)).at(-1);
  assert.deepEqual(stored.runResult.apiRouteFailure, { provider: 'slow', reason: 'Connection failed or timed out' });

  observer({ state: 'exhausted' });
  await h.flush();
  assert.equal(h.events.filter(event => event.type === 'gui:api-route').length, 2,
    'a finished run ignores late route progress');
});

test('a 413 request-body failure does not halve the learned context budget', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Continue the design' });
  const conversation = h.manager.get(run.sessionId);
  const settings = h.manager.settings('codex', conversation.id);
  const before = h.manager.contextPressure(conversation, 'codex', settings).cap;
  h.manager.capture('codex', { type: 'result', subtype: 'error', is_error: true,
    runId: h.sent.at(-1).session.gen, result: 'unexpected status 413 Payload Too Large: '
      + '{"error":{"message":"Request Entity Too Large (ref: 3cb0baee)","type":"api_error"}}' });
  await h.flush();
  assert.equal(h.manager.contextPressure(conversation, 'codex',
    h.manager.settings('codex', conversation.id)).cap, before);
});

test('a historic backoff lock cannot make a healthy native window unusable', async context => {
  const harness = fixture(context, { modelContextWindow: () => 1000000 });
  harness.drivers.codex.nativeCompaction = true;
  const manager = harness.manager, conversation = manager.create('codex');
  conversation.engineSettings.codex = { model: 'fixture', connection: 'api' };
  manager.append(conversation, { role: 'user', text: 'Continue' });
  conversation.segments.codex = { nativeId: 'native', isolated: true, cursor: conversation.seq,
    contextSettings: { model: 'fixture', connection: 'api' }, nativeContextWindow: 1000000,
    contextUsage: { used: 60000, cap: 996147, model: 'fixture', connection: 'api' } };
  const settings = manager.settings('codex', conversation.id);
  const budget = manager.routeContextBudget('codex', settings);
  conversation.contextBudgets = { [manager.contextBudgetKey('codex', settings, budget, conversation)]:
    { cap: 3891, source: 'backoff', at: Date.now() } };
  manager.save(conversation);
  assert.ok(manager.contextPressure(conversation, 'codex', settings).cap
    >= minimumUsableContextBudget(996147));
});

test('a stale backoff above the ratio floor is raised to the minimum compressible budget', async context => {
  const harness = fixture(context, { modelContextWindow: () => 1000000 });
  const manager = harness.manager, conversation = manager.create('kimi');
  const settings = manager.settings('kimi', conversation.id);
  const budget = manager.routeContextBudget('kimi', settings);
  conversation.contextBudgets = { [manager.contextBudgetKey('kimi', settings, budget, conversation)]:
    { cap: 5000, source: 'backoff', at: Date.now() } };
  manager.save(conversation);
  assert.ok(manager.contextPressure(conversation, 'kimi', settings).cap
    >= minimumUsableContextBudget(100000));
});

test('repeated heuristic backoffs cannot collapse a large window below the compressible floor', async context => {
  const harness = fixture(context, { modelContextWindow: () => 1000000 });
  harness.drivers.codex.nativeCompaction = true;
  const manager = harness.manager, conversation = manager.create('codex');
  conversation.engineSettings.codex = { model: 'fixture', connection: 'api' };
  manager.append(conversation, { role: 'user', text: 'Continue' });
  conversation.segments.codex = { nativeId: 'native', isolated: true, cursor: conversation.seq,
    contextSettings: { model: 'fixture', connection: 'api' }, nativeContextWindow: 1000000,
    contextUsage: { used: 60000, cap: 996147, model: 'fixture', connection: 'api' } };
  const settings = manager.settings('codex', conversation.id);
  assert.ok(manager.reduceContextBudget(conversation, 'codex', settings, 'context_length_exceeded') > 100000);
  for (let attempt = 0; attempt < 8; attempt++)
    manager.reduceContextBudget(conversation, 'codex', settings, 'context_length_exceeded');
  assert.ok(manager.contextPressure(conversation, 'codex', settings).cap
    >= minimumUsableContextBudget(996147));
  assert.ok(manager.summaryTransportCap(conversation, 'codex', settings) > 4096);
});

test('a confirmed small provider window still allows its normal halving backoff', async context => {
  const harness = fixture(context, { modelContextWindow: () => 128000 });
  const manager = harness.manager, conversation = manager.create('kimi');
  const settings = manager.settings('kimi', conversation.id);
  assert.equal(manager.reduceContextBudget(conversation, 'kimi', settings,
    'maximum context length is 32,768 tokens'), 32768);
  assert.equal(manager.reduceContextBudget(conversation, 'kimi', settings,
    'context_length_exceeded'), 16384);
  assert.equal(manager.contextPressure(conversation, 'kimi', settings).cap, 16384);
});

test('a successful turn releases a heuristic recovery backoff', async context => {
  const harness = fixture(context, { modelContextWindow: () => 1000000 });
  const manager = harness.manager, conversation = manager.create('codex');
  manager.append(conversation, { role: 'user', text: 'Continue' });
  const settings = manager.settings('codex', conversation.id);
  const budget = manager.routeContextBudget('codex', settings);
  const key = manager.contextBudgetKey('codex', settings, budget, conversation);
  conversation.contextBudgets = { [key]:
    { cap: 15564, source: 'backoff', at: Date.now() } };
  manager.save(conversation);
  assert.ok(manager.contextPressure(conversation, 'codex', settings).cap > 15564);
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Finish' });
  harness.finish('codex', 'success', 'Done');
  await run.done;
  assert.equal(key in conversation.contextBudgets, false);
  assert.ok(manager.contextPressure(conversation, 'codex', settings).cap > 500000);
});

test('context snapshots work for every supported engine', async t => {
  const h = fixture(t);
  for (const engine of ENGINES) {
    const run = await h.manager.send(engine, { prompt: 'Inspect ' + engine });
    h.finish(engine, 'success', 'Ready', h.sent.at(-1).session);
    const result = await h.manager.command(engine, 'context-snapshot', { sessionId: run.sessionId });
    assert.equal(result.ok, true);
    assert.equal(result.snapshot.engine, engine);
    assert.ok(result.snapshot.categories.some(category => category.id === 'conversation'), engine);
  }
});

test('binding changes are recorded as context events', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Change the binding' });
  h.finish('codex', 'success', 'Ready');
  h.manager.saveSettings('codex', { sessionId: run.sessionId, model: 'next-model' });
  const events = await h.manager.command('codex', 'context-events', { sessionId: run.sessionId });
  assert.ok(events.events.some(event => event.kind === 'switch' && event.text.includes('model')));
});

test('portable skills expose review instructions and deterministic host bundles', async t => {
  const h = fixture(t);
  const listed = await h.manager.command('codex', 'skill-list', {});
  assert.deepEqual(listed.skills.map(skill => skill.name), ['adversarial-review', 'review']);
  assert.equal(listed.skills.find(skill => skill.name === 'review').readOnly, true);
  const loaded = await h.manager.command('codex', 'skill-load', { name: 'review' });
  assert.equal(loaded.ok, true);
  assert.match(loaded.text, /Review/);
  const destination = path.join(h.root, 'bundle');
  const exported = await h.manager.command('codex', 'skill-export',
    { name: 'review', host: 'codex', destination });
  assert.equal(exported.ok, true);
  assert.ok(exported.files.includes('.codex-plugin/plugin.json'));
  assert.ok(exported.files.includes(path.join('skills', 'review', 'SKILL.md')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(destination, '.codex-plugin/plugin.json'), 'utf8')).skills, './skills/');
});

test('the shared skill bridge can be toggled without restarting a conversation', async t => {
  const h = fixture(t, { portableSkills: true });
  const conversation = h.manager.create('codex', null, 'Shared skills', h.root);
  const toolNames = () => h.manager.dynamicGoalTools(conversation).map(tool => tool.name);
  assert.ok(toolNames().includes('camellia_skill_catalog'));
  assert.match(h.manager.toolInstructions(conversation), /camellia_skill_catalog/);
  h.manager.setPortableSkills(false);
  assert.equal(toolNames().includes('camellia_skill_catalog'), false);
  assert.doesNotMatch(h.manager.toolInstructions(conversation), /camellia_skill_catalog/);
  h.manager.setPortableSkills(true);
  assert.ok(toolNames().includes('camellia_skill_catalog'));
});

test('visualize cards are parent-only, persistent and removed with their conversation', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  const parent = h.manager.create('codex', null, 'Visualize parent', h.root);
  const names = conversation => h.manager.dynamicGoalTools(conversation).map(tool => tool.name);
  assert.ok(names(parent).includes('camellia_visualize'));
  assert.match(h.manager.toolInstructions(parent), /camellia_visualize/);
  assert.match(h.manager.toolInstructions(parent), /Camellia card action \(structured user choice\)/);
  const child = h.manager.create('codex', null, 'Visualize child', h.root);
  child.controlParentId = parent.id;
  h.manager.save(child);
  assert.equal(names(child).includes('camellia_visualize'), false);
  fs.writeFileSync(path.join(h.root, 'figure.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  fs.writeFileSync(path.join(h.root, 'results.csv'), 'label,value\nA,1\n');
  fs.writeFileSync(path.join(h.root, 'clip.mp4'), Buffer.concat([
    Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'ascii'), Buffer.alloc(8),
  ]));

  const run = await h.manager.send('codex', { sessionId: parent.id, prompt: 'Show an interactive card' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const created = h.manager.callGoalTool(parent.id, 'camellia_visualize', {
    run_token: token,
    action: 'create',
    title: 'Experiment dashboard',
    summary: 'A compact result explorer',
    mode: 'wide',
    style: 'paper',
    network_origins: ['https://interactive-examples.mdn.mozilla.net'],
    fragment: '<script type="application/json" data-viz-data="results.csv" data-viz-name="results"></script>'
      + '<div class="card"><img data-viz-src="figure.png" alt="figure"><video data-viz-src="clip.mp4" controls></video>Current result: 0.842</div>',
  });
  assert.equal(created.ok, true, created.error);
  assert.match(created.visualize.cardId, /^[0-9a-f-]{36}$/);
  assert.equal(created.visualize.style, 'paper');
  assert.equal(created.visualize.images[0].path, 'figure.png');
  assert.equal(created.visualize.data[0].name, 'results');
  assert.equal(created.visualize.videos[0].path, 'clip.mp4');
  assert.deepEqual(created.visualize.networkOrigins, ['https://interactive-examples.mdn.mozilla.net']);
  const updated = h.manager.callGoalTool(parent.id, 'camellia_visualize', {
    run_token: token,
    action: 'update',
    card_id: created.visualize.cardId,
    old_str: '0.842',
    new_str: '0.861',
  });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.visualize.revision, 2);
  const loaded = await h.manager.command('codex', 'visualize-get', {
    sessionId: parent.id, cardId: created.visualize.cardId,
  });
  assert.equal(loaded.ok, true);
  assert.match(loaded.card.html, /0\.861/);
  assert.match(loaded.card.html, /data:image\/png;base64,/);
  assert.match(loaded.card.html, /data-viz-name="results"/);
  assert.match(loaded.card.html, /data:video\/mp4;base64,/);
  const pinned = await h.manager.command('codex', 'visualize-get', {
    sessionId: parent.id, cardId: created.visualize.cardId, revision: 1,
  });
  assert.equal(pinned.ok, true);
  assert.match(pinned.card.html, /0\.842/);
  assert.equal(pinned.card.historical, true);
  const savedState = await h.manager.command('codex', 'visualize-state', {
    sessionId: parent.id, cardId: created.visualize.cardId, state: { selected: 'line' },
  });
  assert.equal(savedState.ok, true);
  const stateful = await h.manager.command('codex', 'visualize-get', {
    sessionId: parent.id, cardId: created.visualize.cardId,
  });
  assert.deepEqual(stateful.card.state, { selected: 'line' });
  const network = await h.manager.command('codex', 'visualize-network', {
    sessionId: parent.id, cardId: created.visualize.cardId, approved: true,
  });
  assert.equal(network.ok, true);
  assert.equal(network.card.networkApproved, true);
  await assert.rejects(h.manager.command('codex', 'visualize-get', {
    sessionId: child.id, cardId: created.visualize.cardId,
  }), /not found/);

  h.finish('codex', 'success', 'Done', h.sent.at(-1).session);
  await run.done;
  await h.flush();
  await h.manager.purge(parent.id);
  assert.equal(fs.existsSync(path.join(h.root, 'visualize', parent.id)), false);
});

test('visualize can publish or show earlier cards, but can update only versions owned by the current reply', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  const parent = h.manager.create('codex', null, 'Visualize delivery', h.root);
  const send = prompt => h.manager.send('codex', { sessionId: parent.id, prompt });
  const currentToken = () => h.manager.active.get(parent.id).goalRunToken;
  const call = (args, token = currentToken()) => h.manager.callGoalTool(parent.id, 'camellia_visualize', {
    ...args, run_token: token,
  });
  const complete = async run => {
    h.finish('codex', 'success', 'Done', h.sent.at(-1).session);
    await run.done;
  };

  const first = await send('Show a card.');
  assert.match(h.sent.at(-1).prompt, /call camellia_visualize in the current reply before giving the final answer/);
  const firstToken = currentToken();
  const created = call({ action: 'create', title: 'Example card', fragment: '<p>Original</p>' });
  assert.equal(created.ok, true, created.error);
  const id = created.visualize.cardId;
  const get = revision => h.manager.visualize.getAt(parent.id, id, revision);
  await complete(first);

  const second = await send('Change the example card and show it here.');
  const patch = { card_id: id, old_str: 'Original', new_str: 'Revised' };
  assert.equal(call({ action: 'publish', ...patch }, firstToken).ok, false);
  const denied = call({ action: 'update', ...patch });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /current reply.*action:"publish"/);
  assert.equal(get().revision, 1);

  const shown = call({ action: 'show', card_id: id });
  assert.equal(shown.ok, true, shown.error);
  assert.equal(shown.visualize.revision, 1);
  assert.equal(call({ action: 'show', ...patch }).ok, false);
  assert.equal(call({ action: 'update', ...patch }).ok, false, 'show never grants edit access');

  const published = call({ action: 'publish', ...patch });
  assert.equal(published.ok, true, published.error);
  assert.equal(published.visualize.cardId, id);
  assert.equal(published.visualize.revision, 2);
  assert.equal(get(1).html, '<p>Original</p>');
  const updated = call({ action: 'update', card_id: id, old_str: 'Revised', new_str: 'Polished' });
  assert.equal(updated.ok, true, updated.error);
  assert.equal(updated.visualize.revision, 3);
  assert.equal(get(2).html, '<p>Revised</p>');

  h.manager.visualize.revert(parent.id, id);
  const stale = call({ action: 'update', card_id: id, fragment: '<p>Stale edit</p>' });
  assert.equal(stale.ok, false);
  assert.match(stale.error, /superseded/);
  assert.equal(get().revision, 4);
  await complete(second);

  const third = await send('Show me the original version again.');
  const original = call({ action: 'show', card_id: id, revision: 1 });
  assert.equal(original.ok, true, original.error);
  assert.equal(original.visualize.revision, 1);
  assert.equal(get().revision, 4);
  assert.equal(call({ action: 'update', card_id: id, fragment: '<p>Unowned</p>' }).ok, false);
  await complete(third);
});

test('portable skills install, update and uninstall with verified state and recovery copies', async t => {
  const h = fixture(t);
  const first = await h.manager.command('codex', 'skill-install', { name: 'review', host: 'codex', scope: 'app' });
  assert.equal(first.ok, true, first.error);
  const target = first.target.path;
  assert.equal(target, path.join(h.root, 'codex-skill-marketplace', 'plugins', 'review'));
  assert.ok(fs.existsSync(path.join(target, '.codex-plugin/plugin.json')));
  assert.ok(fs.existsSync(path.join(target, 'skills/review/SKILL.md')));
  const marketplace = JSON.parse(fs.readFileSync(path.join(h.root,
    'codex-skill-marketplace', '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  assert.equal(marketplace.name, 'camellia-skills');
  assert.equal(marketplace.plugins.some(plugin => plugin.name === 'review'), true);
  const stateFile = path.join(h.root, 'skills', '.registry.json');
  assert.ok(fs.existsSync(stateFile));
  let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.skills.review.trust, 'builtin');
  assert.equal(Object.values(state.skills.review.targets).length, 1);
  const listed = await h.manager.command('codex', 'skill-list', {});
  assert.equal(listed.skills.find(skill => skill.name === 'review').targets.length, 1);

  const updated = await h.manager.command('codex', 'skill-install', { name: 'review', host: 'codex', scope: 'app' });
  assert.equal(updated.ok, true);
  assert.ok(fs.existsSync(target + '.camellia-backup'));
  fs.appendFileSync(path.join(target, 'skills/review/SKILL.md'), '\nUser edit\n');
  await assert.rejects(h.manager.command('codex', 'skill-uninstall',
    { name: 'review', host: 'codex', destination: target }), /changed outside Camellia/);
  assert.equal((await h.manager.command('codex', 'skill-install',
    { name: 'review', host: 'codex', scope: 'app' })).ok, true);
  const removed = await h.manager.command('codex', 'skill-uninstall',
    { name: 'review', host: 'codex', destination: target });
  assert.equal(removed.ok, true);
  assert.equal(removed.removed[0].host, 'codex');
  assert.equal(fs.existsSync(target), false);
  assert.ok(removed.removed[0].recoveryPath && fs.existsSync(removed.removed[0].recoveryPath));
  state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(Object.values(state.skills.review.targets).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.root,
    'codex-skill-marketplace', '.agents', 'plugins', 'marketplace.json'), 'utf8')).plugins.length, 0);
  const ag = await h.manager.command('codex', 'skill-install',
    { name: 'review', host: 'antigravity', scope: 'app' });
  assert.equal(ag.ok, true);
  assert.equal(ag.target.path, path.join(h.root, 'skill-targets', 'antigravity', 'review'));
  assert.ok(fs.existsSync(path.join(ag.target.path, 'skills/review/SKILL.md')));
  assert.equal((await h.manager.command('codex', 'skill-uninstall',
    { name: 'review', host: 'antigravity', destination: ag.target.path })).ok, true);
  await assert.rejects(h.manager.command('codex', 'skill-install', { name: 'review', host: 'kimi', scope: 'app' }),
    /portable Camellia bridge|not verified/i);
});

test('portable skill diagnostics reject duplicate names and resource traversal', async t => {
  const h = fixture(t);
  const duplicate = path.join(h.root, 'skills', 'duplicate-review');
  fs.mkdirSync(duplicate, { recursive: true });
  fs.writeFileSync(path.join(duplicate, 'SKILL.md'),
    '---\nname: review\ndescription: Duplicate review\nversion: 9\n---\n\nDuplicate.\n');
  const doctor = await h.manager.command('codex', 'skill-doctor', {});
  assert.equal(doctor.ok, true);
  assert.ok(doctor.diagnostics.some(item => item.code === 'duplicate-name'));
  assert.equal(doctor.diagnostics.some(item => /duplicate-review/.test(item.detail || '')), true);
  await assert.rejects(h.manager.command('codex', 'skill-load', { name: 'missing' }), /Unknown skill/);
  assert.throws(() => h.manager.skills.resource('review', '../outside.txt'), /inside the skill directory|Path must stay/);
});

test('cross-engine review target, report, stale guard and lifecycle stay bounded', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-workspace-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Review parent', workspace);
  h.manager.append(parent, { role: 'user', text: 'Implement the change.' });
  h.manager.append(parent, { role: 'assistant', text: 'The change is ready.' });
  const started = await h.manager.reviews.start(parent.id, {
    reviewerEngine: 'codex', mode: 'adversarial', focus: 'check the retry path',
  });
  assert.equal(started.ok, true);
  assert.equal(started.review.status, 'running');
  assert.equal(started.review.target.files.some(file => file.path === 'app.js'), true);
  assert.equal(h.manager.reviews.get(started.review.id).target.untracked.some(file => file.path === 'app.js'), true);
  const childId = started.review.childConversationId;
  assert.equal(started.review.stage, 'reviewing');
  assert.match(started.review.progressText, /inspecting the isolated change/);
  assert.ok(Number.isFinite(started.review.elapsedMs));
  h.manager.capture('codex', { type: 'gui:tool', conversationId: childId, id: 'read-1', name: 'Read',
    input: { path: 'app.js' }, status: 'in_progress', runId: h.manager.active.get(childId).session.gen });
  const running = h.manager.reviews.status(started.review.id).review;
  assert.equal(running.progress.at(-1).label, 'Read');
  assert.equal(running.progress.at(-1).detail, 'app.js');
  assert.match(running.progressText, /^Read: app\.js$/);
  assert.ok(h.events.some(event => event.type === 'conversation:review'
    && event.review?.progress?.some(step => step.label === 'Read')));
  const snapshotDir = h.manager.reviews.get(started.review.id).snapshotDir;
  assert.notEqual(snapshotDir, workspace);
  assert.equal(h.manager.get(childId).cwd, snapshotDir);
  assert.equal(h.sent.at(-1).opts.cwd, snapshotDir);
  assert.match(fs.readFileSync(path.join(snapshotDir, 'app.js'), 'utf8'), /const value = 1/);
  assert.deepEqual(h.manager.dynamicGoalTools(h.manager.get(childId)).map(tool => tool.name), ['camellia_review_report']);
  const reviewerToken = h.manager.active.get(childId).goalRunToken;
  assert.equal(h.manager.callGoalTool(childId, 'camellia_find_files', { run_token: reviewerToken, query: 'app' }).ok, false);
  const args = { review_id: started.review.id, target_hash: started.review.target.targetHash,
    verdict: 'changes_requested', summary: 'The retry path can duplicate work.',
    findings: [{ id: 'f1', severity: 'high', confidence: 'high', category: 'correctness',
      file: 'app.js', line: 1, evidence: 'The value is not persisted.', recommendation: 'Persist it before retrying.' }] };
  assert.throws(() => h.manager.reviews.report(childId, { ...args,
    findings: [{ ...args.findings[0], file: '../outside.js' }] }), /inside the review workspace/);
  assert.throws(() => h.manager.reviews.report(childId, { ...args,
    findings: [{ ...args.findings[0], line: 999 }] }), /line is outside/);
  assert.equal(h.manager.reviews.report(childId, args).ok, true);
  h.finish('codex', 'success', 'Report submitted', h.sent.at(-1).session);
  const result = await waitForReviewResult(h, started.review.id);
  assert.equal(result.status, 'completed');
  assert.equal(result.report.verdict, 'changes_requested');
  assert.equal(result.report.findings[0].file, 'app.js');
  assert.equal(fs.existsSync(snapshotDir), false);
  const events = await h.manager.command('codex', 'context-events', { sessionId: parent.id });
  assert.ok(events.events.some(event => event.kind === 'review-start'));
  assert.ok(events.events.some(event => event.kind === 'review-settle'));
  const stale = { ...args, target_hash: '0'.repeat(64) };
  assert.throws(() => normalizeReport(stale, h.manager.reviews.get(started.review.id)), /stale/);
  assert.throws(() => h.manager.reviews.report(childId, stale), /no longer accepting/);
  const cancelled = await h.manager.reviews.cancel(started.review.id);
  assert.equal(cancelled.ok, true);
});

test('review target capture handles renames, deletes and binary diffs deterministically', async t => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-target-edge-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'old.txt'), 'rename me\n'.repeat(40));
  fs.writeFileSync(path.join(workspace, 'remove.txt'), 'delete me\n');
  fs.writeFileSync(path.join(workspace, 'asset.bin'), Buffer.from([0, 1, 2, 3, 4, 255]));
  execFileSync('git', ['add', '.'], { cwd: workspace, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'base'],
    { cwd: workspace, windowsHide: true });
  execFileSync('git', ['mv', 'old.txt', 'renamed.txt'], { cwd: workspace, windowsHide: true });
  fs.unlinkSync(path.join(workspace, 'remove.txt'));
  fs.writeFileSync(path.join(workspace, 'asset.bin'), Buffer.from([0, 9, 8, 7, 255, 1]));
  const first = captureTarget(workspace);
  const second = captureTarget(workspace);
  assert.equal(first.targetHash, second.targetHash);
  const renamed = first.files.find(file => file.path === 'renamed.txt');
  assert.equal(renamed.oldPath, 'old.txt');
  assert.ok(first.files.some(file => file.path === 'remove.txt' && file.status.includes('D')));
  assert.ok(first.files.some(file => file.path === 'asset.bin'));
  assert.match(first.diff, /GIT binary patch/);
  assert.match(first.diff, /rename from old\.txt/);
  const clipped = captureTarget(workspace, { maxDiffChars: 80 });
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.diff.length <= 81);
});

test('review start rejects a clean worktree instead of spending reviewer quota', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-clean-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'clean'],
    { cwd: workspace, windowsHide: true });
  const parent = h.manager.create('claude', null, 'Clean review', workspace);
  await assert.rejects(h.manager.reviews.start(parent.id, { reviewerEngine: 'codex', requestId: 'clean' }),
    /no reviewable changes/i);
  assert.equal(h.sent.length, 0);
});

test('review start passes includeUntracked through to the isolated snapshot', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-tracked-only-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'tracked.txt'), 'tracked\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: workspace, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'],
    { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'tracked.txt'), 'changed\n');
  fs.writeFileSync(path.join(workspace, 'untracked.txt'), 'not part of the review\n');
  const parent = h.manager.create('claude', null, 'Tracked review', workspace);
  const started = await h.manager.reviews.start(parent.id, {
    reviewerEngine: 'codex', includeUntracked: false, requestId: 'tracked-only',
  });
  const snapshotDir = h.manager.reviews.get(started.review.id).snapshotDir;
  assert.equal(fs.readFileSync(path.join(snapshotDir, 'tracked.txt'), 'utf8'), 'changed\n');
  assert.equal(fs.existsSync(path.join(snapshotDir, 'untracked.txt')), false);
  await h.manager.reviews.cancel(started.review.id);
  assert.equal(fs.existsSync(snapshotDir), false);
});

test('tracked-only review rejects untracked-only changes and reports no reviewable context', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-untracked-only-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'untracked.txt'), 'only untracked\n');
  const parent = h.manager.create('claude', null, 'Untracked only', workspace);
  const saved = await h.manager.command('claude', 'review-save-settings', {
    sessionId: parent.id, includeUntracked: false,
  });
  assert.equal(saved.settings.includeUntracked, false);
  const context = await h.manager.reviews.context(parent.id);
  assert.equal(context.reviewable, false);
  assert.match(context.reason, /no reviewable changes/i);
  assert.equal(await h.manager.reviews.hasChanges(parent.id), false);
  await assert.rejects(h.manager.reviews.start(parent.id, {
    reviewerEngine: 'codex', includeUntracked: false, requestId: 'untracked-only',
  }), /no reviewable changes/i);
  assert.equal(h.sent.length, 0);
});

test('tracked-only review ignores later untracked changes during stale check', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-tracked-stale-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'tracked.txt'), 'base\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: workspace, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'],
    { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'tracked.txt'), 'changed\n');
  fs.writeFileSync(path.join(workspace, 'untracked.txt'), 'before\n');
  const parent = h.manager.create('claude', null, 'Tracked stale', workspace);
  const { review } = await h.manager.reviews.start(parent.id, {
    reviewerEngine: 'codex', includeUntracked: false, requestId: 'tracked-stale',
  });
  assert.equal(review.includeUntracked, false);
  h.manager.reviews.report(review.childConversationId, {
    review_id: review.id, target_hash: review.target.targetHash, verdict: 'pass', summary: 'Looks fine', findings: [],
  });
  fs.writeFileSync(path.join(workspace, 'untracked.txt'), 'after\n');
  fs.writeFileSync(path.join(workspace, 'another-untracked.txt'), 'new\n');
  h.finish('codex', 'success', 'Pass', h.sent.at(-1).session);
  const result = await waitForReviewResult(h, review.id);
  assert.equal(result.status, 'completed');
  assert.equal(result.report.verdict, 'pass');
  await h.flush();
});

test('agent-requested reviews require explicit consent and replay one request id', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-agent-review-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Agent review parent', workspace);
  const startTool = h.manager.dynamicGoalTools(parent).find(tool => tool.name === 'camellia_review_start');
  assert.ok(startTool);
  assert.equal(Object.hasOwn(startTool.inputSchema.properties, 'max_tokens'), false);
  assert.equal(h.manager.dynamicGoalTools(parent).some(tool => tool.name === 'camellia_review_status'), false);
  assert.match(h.manager.dynamicGoalInstructions(parent), /explicitly asks another engine or model/);
  assert.match(h.manager.dynamicGoalInstructions(parent), /consent request/);
  const saved = await h.manager.command('claude', 'review-save-settings', {
    sessionId: parent.id, allowAgentReviews: true, reviewerEngine: 'codex', mode: 'adversarial',
  });
  assert.equal(saved.settings.allowAgentReviews, true);
  assert.equal(h.manager.dynamicGoalTools(parent).some(tool => tool.name === 'camellia_review_status'), true);
  assert.match(h.manager.dynamicGoalInstructions(parent), /call camellia_review_start/);
  const run = await h.manager.send('claude', { sessionId: parent.id, prompt: 'Review this with Codex.' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const call = (name, args) => h.manager.callGoalTool(parent.id, name, { run_token: token, ...args });
  const args = { request_id: 'agent-review-1', mode: 'adversarial', focus: 'check data loss' };
  const started = await call('camellia_review_start', args);
  assert.equal(started.ok, true, started.error);
  assert.equal(started.review.reviewerEngine, 'codex');
  const sends = h.sent.length;
  const replayed = await call('camellia_review_start', args);
  assert.equal(replayed.ok, true);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.review.id, started.review.id);
  assert.equal(h.sent.length, sends);
  const conflict = await call('camellia_review_start', { ...args, focus: 'different focus' });
  assert.equal(conflict.ok, false);
  assert.match(conflict.error, /request_id/);
  const status = call('camellia_review_status', { review_id: started.review.id });
  assert.equal(status.review.status, 'running');
  const cancelled = await call('camellia_review_cancel', { review_id: started.review.id });
  assert.equal(cancelled.review.status, 'cancelled');
  h.finish('claude', 'success', 'Parent finished', h.sent.find(entry => entry.engine === 'claude').session);
  await run.done;
  await h.flush();
});

test('the review tool refuses turns that do not ask for a review', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-intent-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Unrelated work', workspace);
  const run = await h.manager.send('claude', { sessionId: parent.id, prompt: '接手内务总管，整理今天的待办。' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const refused = await h.manager.callGoalTool(parent.id, 'camellia_review_start',
    { run_token: token, request_id: 'noop', focus: 'noop' });
  assert.equal(refused.ok, false);
  assert.equal(refused.consent_required, undefined);
  assert.match(refused.error, /does not explicitly ask for a review/);
  assert.ok(!h.events.some(event => event.type === 'conversation:review-consent'));
  assert.equal(h.manager.reviews.pendingConsent(parent.id), null);
  h.finish('claude', 'success', 'Done', h.sent.find(entry => entry.engine === 'claude').session);
  await run.done;
  await h.flush();
});

test('the review tool refuses a review request when nothing changed', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-empty-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'clean'],
    { cwd: workspace, windowsHide: true });
  const parent = h.manager.create('claude', null, 'Clean agent review', workspace);
  const run = await h.manager.send('claude', { sessionId: parent.id, prompt: 'Ask Codex to review this.' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const refused = await h.manager.callGoalTool(parent.id, 'camellia_review_start',
    { run_token: token, request_id: 'empty-1', focus: 'check data loss' });
  assert.equal(refused.ok, false);
  assert.equal(refused.consent_required, undefined);
  assert.match(refused.error, /no reviewable changes/i);
  assert.ok(!h.events.some(event => event.type === 'conversation:review-consent'));
  h.finish('claude', 'success', 'Done', h.sent.find(entry => entry.engine === 'claude').session);
  await run.done;
  await h.flush();
});

test('first agent review returns a consent request and starts only after approval', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-consent-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Consent review', workspace);
  const run = await h.manager.send('claude', { sessionId: parent.id, prompt: 'Ask Codex to review this.' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const request = { request_id: 'consent-1', mode: 'adversarial', focus: 'check data loss' };
  const pending = await h.manager.callGoalTool(parent.id, 'camellia_review_start', { run_token: token, ...request });
  assert.equal(pending.ok, false);
  assert.equal(pending.consent_required, true);
  assert.equal(h.sent.length, 1);
  assert.ok(h.manager.reviews.pendingConsent(parent.id));
  assert.ok(h.events.some(event => event.type === 'conversation:review-consent'
    && event.consent?.id === pending.consent_id));
  const approved = await h.manager.command('claude', 'review-consent-approve',
    { sessionId: parent.id, consentId: pending.consent_id });
  assert.equal(approved.ok, true, approved.error);
  assert.equal(h.manager.reviews.settings(parent.id).allowAgentReviews, true);
  assert.equal(h.manager.reviews.pendingConsent(parent.id), null);
  assert.equal(h.sent.length, 2);
  await h.manager.reviews.cancel(approved.review.id);
  h.finish('claude', 'success', 'Parent finished', h.sent.find(entry => entry.engine === 'claude').session);
  await run.done;
  await h.flush();
});

test('review concurrency caps active jobs per conversation', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-cap-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Review cap', workspace);
  const first = await h.manager.reviews.start(parent.id, { reviewerEngine: 'codex', requestId: 'cap-1' });
  const second = await h.manager.reviews.start(parent.id, { reviewerEngine: 'codex', requestId: 'cap-2' });
  await assert.rejects(h.manager.reviews.start(parent.id, { reviewerEngine: 'codex', requestId: 'cap-3' }),
    /two active reviews/);
  await h.manager.reviews.cancel(first.review.id);
  await h.manager.reviews.cancel(second.review.id);
  await h.flush();
});

test('same-engine review requires the explicit conversation warning setting', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-same-engine-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Same engine', workspace);
  await assert.rejects(h.manager.reviews.start(parent.id, { reviewerEngine: 'claude', requestId: 'same-1' }),
    /different engine/);
  await h.manager.command('claude', 'review-save-settings',
    { sessionId: parent.id, allowSameEngine: true, reviewerEngine: 'claude' });
  const options = h.manager.reviews.options(parent.id);
  assert.ok(options.engines.some(engine => engine.engine === 'claude'));
  const started = await h.manager.reviews.start(parent.id,
    { reviewerEngine: 'claude', requestId: 'same-2', allowSameEngine: true });
  assert.equal(started.review.reviewerEngine, 'claude');
  await h.manager.reviews.cancel(started.review.id);
  await h.flush();
});

test('restart marks an in-flight persisted review as interrupted and clears its snapshot', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-restart-'));
  t.after(() => removeTree(root));
  const dir = path.join(root, 'reviews');
  fs.mkdirSync(dir, { recursive: true });
  const snapshot = path.join(dir, 'snapshots', 'review-restart', 'workspace');
  fs.mkdirSync(snapshot, { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'app.js'), 'const value = 1;\n');
  fs.writeFileSync(path.join(dir, 'review-restart.json'), JSON.stringify({
    id: 'review-restart', parentConversationId: 'parent', status: 'running',
    reviewerEngine: 'codex', mode: 'standard', createdAt: 1, updatedAt: 1, snapshotDir: snapshot,
  }));
  const controller = createReviewController({ manager: {}, dir, skills: { load() { throw new Error('unused'); } } });
  const result = controller.result('review-restart');
  assert.equal(result.status, 'interrupted');
  assert.match(result.error, /stopped before this review completed/);
  assert.equal(fs.existsSync(snapshot), false);
});

test('Camellia supplies the review token limit and rejects an over-limit pass', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-budget-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Review budget', workspace);
  const started = await h.manager.reviews.start(parent.id,
    { reviewerEngine: 'codex', requestId: 'budget', maxTokens: 1000000 });
  const review = h.manager.reviews.get(started.review.id);
  assert.equal(review.maxTokens, 50000);
  h.manager.reviews.report(started.review.childConversationId, {
    review_id: review.id, target_hash: review.target.targetHash, verdict: 'pass',
    summary: 'Looks correct', findings: [],
  });
  const session = h.sent.at(-1).session;
  session.running = false;
  h.manager.capture('codex', { type: 'result', subtype: 'success', result: 'Reported', session_id: session.sessionId,
    runId: session.gen, usage: { input_tokens: review.maxTokens, output_tokens: 20 } });
  const result = await waitForReviewResult(h, review.id);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /token budget/);
  assert.equal(result.report.verdict, 'pass');
});

test('Camellia stops a reviewer when live usage exceeds its internal limit', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-live-budget-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Live budget', workspace);
  const started = await h.manager.reviews.start(parent.id,
    { reviewerEngine: 'codex', requestId: 'live-budget', maxTokens: 1000 });
  const session = h.sent.at(-1).session;
  h.manager.capture('codex', { type: 'gui:usage', conversationId: started.review.childConversationId,
    session_id: session.sessionId, runId: session.gen, usage: { input_tokens: 1500 } });
  assert.equal(h.manager.reviews.result(started.review.id).status, 'running');
  h.manager.capture('codex', { type: 'gui:usage', conversationId: started.review.childConversationId,
    session_id: session.sessionId, runId: session.gen, usage: { input_tokens: started.review.maxTokens + 1 } });
  await h.flush();
  const result = await h.manager.reviews.result(started.review.id);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /token budget/);
  assert.equal(h.manager.get(started.review.childConversationId).interrupted, true);
});

test('a requested review becomes stale if the workspace changes', async t => {
  const h = fixture(t);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-stale-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  const parent = h.manager.create('claude', null, 'Stale review', workspace);
  const { review } = await h.manager.reviews.start(parent.id, { reviewerEngine: 'codex' });
  h.manager.reviews.report(review.childConversationId, {
    review_id: review.id, target_hash: review.target.targetHash, verdict: 'pass', summary: 'Looks fine', findings: [],
  });
  fs.appendFileSync(path.join(workspace, 'app.js'), 'const changed = true;\n');
  h.finish('codex', 'success', 'Pass', h.sent.filter(entry => entry.engine === 'codex').at(-1).session);
  const result = await waitForReviewResult(h, review.id);
  assert.equal(result.status, 'stale');
  assert.match(result.error, /workspace changed/i);
  await h.flush();
});

test('Goal completion still uses its verifier despite a legacy review gate', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-goal-verifier-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  h.setConfig({ reviewDefaults: { gate: true, reviewerEngine: 'codex' } });
  const parent = h.manager.create('claude', null, 'Verified Goal', workspace);
  parent.reviewSettings = { gate: true, maxTokens: 1000 };
  h.manager.save(parent);
  assert.equal(Object.hasOwn(h.manager.reviews.settings(parent.id), 'gate'), false);
  const run = await h.manager.send('claude', { sessionId: parent.id, prompt: 'Implement and complete the goal.' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const call = (name, args) => h.manager.callGoalTool(parent.id, name, { run_token: token, ...args });
  assert.equal(call('camellia_create_goal', {
    objective: 'Ship the fix', user_request: 'Implement and complete the goal.',
  }).ok, true);
  const reported = call('camellia_update_goal', { status: 'complete', reason: 'The fix is ready.' });
  assert.equal(reported.status, 'verification_pending');
  h.finish('claude', 'success', 'Implemented');
  await run.done;
  await h.flush();
  const goal = h.manager.goalFor(parent.id);
  assert.notEqual(goal.view().phase, 'complete');
  const verifier = h.sent.at(-1);
  assert.notEqual(verifier.opts.conversationId, parent.id);
  assert.equal(h.manager.get(verifier.opts.conversationId).title, 'Goal verification');
  assert.deepEqual(h.manager.reviews.list(parent.id), []);
  h.finish('claude', 'success', '<verify:pass> checked', verifier.session);
  await h.flush();
  assert.equal(goal.view().phase, 'complete');
});

test('manual Goal completion ignores legacy review gates', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-manual-gate-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  h.setConfig({ reviewDefaults: { gate: true, reviewerEngine: 'codex' } });
  const parent = h.manager.create('claude', null, 'Manual Goal', workspace);
  const run = await h.manager.send('claude', { sessionId: parent.id, prompt: 'Finish the goal.' });
  const token = h.manager.active.get(parent.id).goalRunToken;
  const created = h.manager.callGoalTool(parent.id, 'camellia_create_goal',
    { run_token: token, objective: 'Finish safely', user_request: 'Finish the goal.' });
  assert.equal(created.ok, true);
  const completed = await h.manager.command('claude', 'goal-complete', { sessionId: parent.id });
  assert.equal(completed.ok, true, completed.error);
  assert.equal(h.manager.goalFor(parent.id).view().phase, 'complete');
  assert.deepEqual(h.manager.reviews.list(parent.id), []);
  assert.equal(h.sent.length, 1);
  await h.manager.cancel({ sessionId: parent.id });
  await run.done;
  await h.flush();
});

test('legacy turn review settings neither start reviews nor block new messages or scheduled checks', async t => {
  const h = fixture(t, {
    portableSkills: true,
    createGoalBridge: async options => ({ call: options.call, close() {} }),
  });
  t.after(() => h.manager.closeGoalTools());
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-turn-review-'));
  t.after(() => removeTree(workspace));
  execFileSync('git', ['init'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const value = 1;\n');
  h.setConfig({ reviewDefaults: { turnGate: true, reviewerEngine: 'codex' } });
  const parent = h.manager.create('claude', null, 'Legacy turn review', workspace);
  parent.reviewSettings = { turnGate: true, maxTokens: 1000 };
  parent.pendingTurnReview = { state: 'running', userSeq: 1, reviewId: 'legacy-review' };
  h.manager.save(parent);
  const manager = h.restart();
  assert.equal(manager.taskWaitReason(parent.id), null);
  const { settings } = manager.reviews.saveSettings(parent.id, { turnGate: true, maxTokens: 1000, mode: 'adversarial' });
  assert.deepEqual(settings, { allowAgentReviews: false, reviewerEngine: 'codex', model: '', mode: 'adversarial', allowSameEngine: false,
    includeUntracked: true });
  const first = await manager.send('claude', { sessionId: parent.id, prompt: 'Change the implementation.' });
  const parentSession = h.sent.find(entry => entry.engine === 'claude').session;
  h.finish('claude', 'success', 'Changed', parentSession);
  await first.done;
  assert.equal(manager.taskWaitReason(parent.id), null);
  const second = await manager.send('claude', { sessionId: parent.id, prompt: 'Next request' });
  h.finish('claude', 'success', 'Done', h.sent.filter(entry => entry.engine === 'claude').at(-1).session);
  await second.done;
  await h.flush();
  assert.deepEqual(h.sent.map(entry => entry.engine), ['claude', 'claude']);
  assert.deepEqual(manager.reviews.list(parent.id), []);
});

test('retiring a resident portable summary removes it from the next context window and restore returns it', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Build a compacted context' });
  h.finish('codex', 'success', 'Ready');
  const conversation = h.manager.get(run.sessionId);
  const summary = path.join(h.root, 'resident-summary.md');
  fs.writeFileSync(summary, '# Resident summary\n\nKeep this while active.\n');
  h.manager.append(conversation, { role: 'notice', engine: 'codex', text: 'Context compacted', file: summary,
    compaction: { native: false, state: 'completed' } });
  conversation.segments.codex = { cursor: conversation.seq, compactFile: summary, isolated: true };
  h.manager.save(conversation);
  const before = await h.manager.command('codex', 'context-blocks', { sessionId: run.sessionId });
  assert.equal(before.blocks[0].active, true);
  const retired = await h.manager.command('codex', 'context-retire', { sessionId: run.sessionId, blockId: 'b1' });
  assert.equal(retired.ok, true);
  assert.equal(h.manager.contextSource(conversation, 'codex').files.length, 0);
  const restored = await h.manager.command('codex', 'context-restore', { sessionId: run.sessionId, blockId: 'b1' });
  assert.equal(restored.ok, true);
  const retireEvents = await h.manager.command('codex', 'context-events', { sessionId: run.sessionId });
  const retireEvent = retireEvents.events.find(event => event.kind === 'retire');
  assert.ok(retireEvent);
  assert.ok(retireEvent.deltaTokens < 0);
  assert.deepEqual(h.manager.contextSource(conversation, 'codex').files, [summary]);
});

test('managed children receive one quoted context packet and return a settlement', async t => {
  const h = fixture(t);
  const parent = await h.manager.send('codex', { prompt: 'Parent request' });
  h.finish('codex', 'success', 'Parent ready');
  const active = { userSeq: parent.userSeq, prompt: 'Parent request', controlSendCount: 0 };
  const created = callConversationTool(h.manager, parent.sessionId, 'camellia_conversation_create',
    { request_id: 'create-1', title: 'Child task' }, active);
  assert.equal(created.ok, true);
  const child = h.manager.get(created.conversation.id);
  assert.equal(child.controlContext.version, 1);
  assert.equal(child.controlContext.goal, 'Parent request');
  const createEvents = await h.manager.command('codex', 'context-events', { sessionId: parent.sessionId });
  assert.ok(createEvents.events.some(event => event.kind === 'child-create'));
  const sent = callConversationTool(h.manager, parent.sessionId, 'camellia_conversation_send',
    { conversation_id: child.id, request_id: 'send-1', prompt: 'Do child work' }, active);
  assert.equal(sent.ok, true);
  for (let i = 0; i < 20 && h.sent.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  const childSend = h.sent.at(-1);
  assert.match(childSend.prompt, /<delegation_context>/);
  assert.match(childSend.prompt, /Current request:\nDo child work/);
  h.finish('codex', 'success', 'Child result', childSend.session);
  await h.flush();
  assert.equal(child.controlContextConsumed, true);
  assert.equal(child.settlement.status, 'completed');
  assert.equal(h.manager.get(parent.sessionId).childSettlements.length, 1);
  assert.equal(h.manager.rows(child).filter(row => row.role === 'user').length, 1);
  const graph = await h.manager.command('codex', 'agent-graph', { sessionId: parent.sessionId });
  assert.equal(graph.ok, true);
  assert.equal(graph.graph.nodes.length, 2);
  assert.equal(graph.graph.nodes[0].contextObserved, true);
  assert.equal(graph.graph.edges[0].from, 'conversation:' + parent.sessionId);
  assert.equal(graph.graph.nodes[1].settlement.status, 'completed');
});

test('agent graph includes observed native subagents without inventing their context', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Delegate the task' });
  const active = h.manager.active.get(run.sessionId);
  h.manager.capture('codex', { type: 'gui:subagent', conversationId: run.sessionId, runId: active.session.gen,
    task: { id: 'native-1', title: 'Native helper', goal: 'Inspect', status: 'running' } });
  const graph = await h.manager.command('codex', 'agent-graph', { sessionId: run.sessionId });
  const node = graph.graph.nodes.find(entry => entry.kind === 'native');
  assert.ok(node);
  assert.equal(node.contextObserved, false);
  assert.equal(node.parentId, 'conversation:' + run.sessionId);
  h.finish('codex');
});

test('working memory is injected only after explicit save language and child writes are refused', async t => {
  const h = fixture(t);
  h.setConfig({ contextMemory: { enabled: true } });
  const run = await h.manager.send('codex', { prompt: 'Remember that tests use node --test' });
  const conversation = h.manager.get(run.sessionId);
  const written = h.manager.callMemoryTool(run.sessionId, 'camellia_memory_remember',
    { text: 'Tests use node --test', scope: 'workspace' },
    { prompt: 'Remember that tests use node --test', c: conversation });
  assert.equal(written.ok, true);
  assert.match(h.manager.contextMemorySnapshot(conversation), /Tests use node --test/);
  assert.throws(() => h.manager.callMemoryTool(run.sessionId, 'camellia_memory_remember',
    { text: 'Child fact', scope: 'workspace' },
    { prompt: 'Remember this', c: { controlParentId: 'parent' } }), /Child agents may read memory/);
  h.finish('codex', 'success', 'Done');
  await h.manager.send('codex', { sessionId: run.sessionId, prompt: 'Use what you know' });
  assert.match(h.sent.at(-1).prompt, /MNEMON WORKING MEMORY SNAPSHOT/);
  const context = await h.manager.command('codex', 'context-snapshot', { sessionId: run.sessionId });
  assert.equal(context.snapshot.memory.pinned, true);
  const inject = context.snapshot.events.find(event => event.kind === 'inject');
  assert.equal(inject.source, 'working-memory');
  assert.ok(inject.deltaTokens > 0);
  h.finish('codex', 'success', 'Used memory');
});

test('managed children inherit the parent memory snapshot read-only', async t => {
  const h = fixture(t);
  h.setConfig({ contextMemory: { enabled: true } });
  const parent = await h.manager.send('codex', { prompt: 'Parent task' });
  const parentConversation = h.manager.get(parent.sessionId);
  h.manager.callMemoryTool(parent.sessionId, 'camellia_memory_remember',
    { text: 'Parent preference', scope: 'user' }, { prompt: 'Remember Parent preference', c: parentConversation });
  h.finish('codex', 'success', 'Parent ready');
  const active = { userSeq: parent.userSeq, prompt: 'Parent task', controlSendCount: 0 };
  const created = callConversationTool(h.manager, parent.sessionId, 'camellia_conversation_create',
    { request_id: 'memory-child', title: 'Memory child' }, active);
  const child = h.manager.get(created.conversation.id);
  assert.match(child.controlMemorySnapshot, /Parent preference/);
  h.manager.callMemoryTool(parent.sessionId, 'camellia_memory_remember',
    { text: 'Newer preference', scope: 'user' }, { prompt: 'Remember Newer preference', c: parentConversation });
  callConversationTool(h.manager, parent.sessionId, 'camellia_conversation_send',
    { conversation_id: child.id, request_id: 'memory-send', prompt: 'Use inherited memory' }, active);
  for (let i = 0; i < 20 && h.sent.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  assert.match(h.sent.at(-1).prompt, /Parent preference/);
  assert.doesNotMatch(h.sent.at(-1).prompt, /Newer preference/);
  const childActive = h.manager.active.get(child.id);
  assert.equal(childActive.memorySnapshot, child.controlMemorySnapshot);
  const status = h.manager.callMemoryTool(child.id, 'camellia_memory_status', {}, childActive);
  assert.equal(status.pinned, true);
  assert.equal(status.scope.user, 1);
  assert.match(status.snapshot, /Parent preference/);
  assert.doesNotMatch(status.snapshot, /Newer preference/);
  const search = h.manager.callMemoryTool(child.id, 'camellia_memory_search', { query: 'preference' }, childActive);
  assert.deepEqual(search.results.map(entry => entry.text), ['Parent preference']);
  h.finish('codex', 'success', 'Child used memory', h.sent.at(-1).session);
  await h.flush();
});

test('Kimi native task follow-up creates a persisted reply and a normal completion event', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Build APK' });
  const session = h.sent.at(-1).session;
  h.drivers.kimi.sessions = { get: () => session, touch() {} };
  h.finish('kimi', 'success', 'Building in background');
  const before = h.manager.rows(h.manager.get(run.sessionId));
  const emit = event => h.manager.capture('kimi', { conversationId: run.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  assert.equal(emit({ type: 'gui:background-turn' }), true);
  assert.equal(h.manager.busy(run.sessionId), true);
  assert.equal(h.events.at(-1).background, true);
  emit({ type: 'result', subtype: 'success', result: 'APK verified. Download APK.' });
  const after = h.manager.rows(h.manager.get(run.sessionId));
  assert.equal(after.filter(row => row.role === 'user').length, 1);
  assert.equal(after.length, before.length + 1);
  assert.equal(after.at(-1).text, 'APK verified. Download APK.');
  assert.equal(h.manager.busy(run.sessionId), false);
  assert.ok(h.manager.get(run.sessionId).lastReplyAt);
  assert.equal(h.events.filter(event => event.type === 'result').length, 2);
  assert.equal(emit({ type: 'gui:background-turn', runId: session.gen + 1 }), false);
});

test('a Goal wait adopts a native completion turn instead of dropping its reply', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Monitor the background series' });
  const session = h.sent.at(-1).session;
  h.drivers.kimi.sessions = { get: () => session, touch() {}, pendingRelease: () => null };
  h.finish('kimi', 'success', 'The series is still running.');
  const goal = h.manager.goalFor(run.sessionId);
  assert.equal(goal.start({ objective: 'Finish the series', engine: 'kimi' }).ok, true);
  goal.drive();
  await h.flush();
  assert.equal(goal.armed, true);
  assert.equal(goal.owner?.goalId, goal.view().id);
  h.finish('kimi', 'success', 'The goal round finished.');
  await h.flush();
  assert.equal(goal.owner, null);
  session.running = true;
  const emit = event => h.manager.capture('kimi', { conversationId: run.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  assert.equal(emit({ type: 'gui:background-turn', originUserSeq: run.userSeq }), true);
  assert.equal(h.manager.active.get(run.sessionId).nativeBackground, true);
  assert.equal(goal.owner, null);
  emit({ type: 'result', subtype: 'success', result: 'The series completed; report written.' });
  assert.equal(h.manager.rows(h.manager.get(run.sessionId)).at(-1).text, 'The series completed; report written.');
  assert.equal(h.manager.busy(run.sessionId), true);
  assert.equal(goal.armed, true);
  goal.cancelTimer();
});

test('a Goal round losing a busy race leaves no blank user row and keeps the Goal armed', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Monitor the background series' });
  const session = h.sent.at(-1).session;
  h.drivers.kimi.sessions = { get: () => session, touch() {}, pendingRelease: () => null };
  h.finish('kimi', 'success', 'The series is still running.');
  const goal = h.manager.goalFor(run.sessionId);
  assert.equal(goal.start({ objective: 'Finish the series', engine: 'kimi' }).ok, true);
  const before = h.manager.rows(h.manager.get(run.sessionId)).length;
  session.running = true;
  goal.drive();
  await h.flush();
  assert.equal(h.manager.rows(h.manager.get(run.sessionId)).length, before);
  assert.equal(goal.view().roundsStarted, 0); assert.equal(goal.view().phase, 'active');
  assert.equal(goal.timer != null, true);
  goal.cancelTimer();
});

test('a busy failure after the Goal user row is committed stays retryable and visible', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Monitor the background series' });
  const session = h.sent.at(-1).session;
  h.drivers.kimi.sessions = { get: () => session, touch() {}, pendingRelease: () => null };
  h.finish('kimi', 'success', 'The series is still running.');
  const goal = h.manager.goalFor(run.sessionId);
  assert.equal(goal.start({ objective: 'Finish the series', engine: 'kimi' }).ok, true);
  const before = h.manager.rows(h.manager.get(run.sessionId)).length;
  h.drivers.kimi.ensure = () => session;
  const send = session.sendUserMessage.bind(session);
  session.sendUserMessage = (...args) => {
    session.running = true;
    session.sendUserMessage = send;
    return false;
  };
  goal.drive();
  for (let i = 0; i < 40 && h.manager.rows(h.manager.get(run.sessionId)).length <= before + 1; i++)
    await new Promise(resolve => setImmediate(resolve));
  await h.flush();
  session.running = false;
  const rows = h.manager.rows(h.manager.get(run.sessionId)); const failure = rows.at(-1);
  assert.equal(rows.filter(row => row.role === 'user').length, 2);
  assert.equal(failure.role, 'assistant');
  assert.deepEqual(failure.runResult, { subtype: 'error', is_error: true,
    result: 'Engine did not accept the message', duration_ms: failure.runResult.duration_ms });
  assert.equal(goal.view().phase, 'active'); assert.equal(goal.armed, true);
  assert.equal(goal.timer != null, true);
  goal.cancelTimer();
});

test('Claude native background turn creates a persisted follow-up reply', async t => {
  const h = fixture(t), run = await h.manager.send('claude', { prompt: 'Run the 5 s verification' });
  const session = h.sent.at(-1).session;
  h.drivers.claude.sessions = { get: () => session, touch() {}, pendingRelease: () => null };
  h.finish('claude', 'success', 'The verification is running.');
  const before = h.manager.rows(h.manager.get(run.sessionId));
  const emit = event => h.manager.capture('claude', { conversationId: run.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  assert.equal(emit({ type: 'gui:background-turn' }), true);
  assert.equal(h.manager.busy(run.sessionId), true);
  assert.equal(h.events.at(-1).background, true);
  emit({ type: 'result', subtype: 'success', result: 'The verification finished: the cloth did not unfold.' });
  const after = h.manager.rows(h.manager.get(run.sessionId));
  assert.equal(after.filter(row => row.role === 'user').length, 1);
  assert.equal(after.length, before.length + 1);
  assert.equal(after.at(-1).text, 'The verification finished: the cloth did not unfold.');
  assert.equal(h.manager.busy(run.sessionId), false);
  assert.ok(h.manager.get(run.sessionId).lastReplyAt);
  assert.equal(h.events.filter(event => event.type === 'result').length, 2);
});

test('request usage includes native children and background replies under one user request', async t => {
  const h = fixture(t), run = await h.manager.send('claude', { prompt: 'Run the verification' });
  const session = h.sent.at(-1).session;
  h.drivers.claude.sessions = { get: () => session, touch() {}, pendingRelease: () => null };
  const emit = event => h.manager.capture('claude', { conversationId: run.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  // A child starts during the reply, then reports its total after that reply ended.
  emit({ type: 'gui:subagent', task: { id: 'child-1', title: 'Inspect', status: 'running', turnId: 'native-run-1' } });
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'The verification is running.',
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 } });
  emit({ type: 'gui:subagent', task: { id: 'child-1', title: 'Inspect', status: 'completed', result: 'Done',
    turnId: 'native-run-1', usage: 60 } });
  assert.equal(emit({ type: 'gui:background-turn', originUserSeq: run.userSeq, taskId: 'child-1' }), true);
  emit({ type: 'result', subtype: 'success', result: 'The verification finished.',
    usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  const loaded = await h.manager.command('claude', 'load-session', run.sessionId);
  const view = loaded.requestUsage[run.userSeq];
  assert.ok(view);
  assert.equal(view.main.input_tokens, 100);
  assert.equal(view.main.output_tokens, 20);
  assert.equal(view.main.cache_read_input_tokens, 800);
  assert.equal(view.background.turns, 1);
  assert.equal(view.background.input_tokens, 50);
  assert.equal(view.children.tasks, 1);
  assert.equal(view.children.tokens, 60);
  assert.equal(view.total, 100 + 20 + 800 + 50 + 10 + 60);
  const replies = loaded.messages.filter(row => row.role === 'assistant' && row.userSeq === run.userSeq);
  assert.equal(replies.length, 2);
  assert.equal(replies[0].seq, view.leadSeq);
  assert.equal(replies[0].usage.input_tokens, 100);
  const conversation = h.manager.get(run.sessionId);
  assert.equal(h.manager.withRequestUsage(conversation, replies[0]).requestUsage.total, view.total);
  assert.equal(h.manager.withRequestUsage(conversation, replies[1]).requestUsage, undefined);
  // A child event updates the aggregate without inventing a second lead.
  assert.equal(emit({ type: 'gui:subagent', task: { id: 'child-2', title: 'Audit', status: 'completed', turnId: 'native-run-2', usage: 40 } }), true);
  const updated = await h.manager.command('claude', 'load-session', run.sessionId);
  assert.equal(updated.requestUsage[run.userSeq].children.tasks, 2);
  assert.equal(updated.requestUsage[run.userSeq].children.tokens, 100);
  assert.equal(updated.requestUsage[run.userSeq].leadSeq, view.leadSeq);
  const summary = updated.composerMetrics;
  assert.equal(summary.main.input_tokens, 100);
  assert.equal(summary.background.input_tokens, 50);
  assert.equal(summary.background.turns, 1);
  assert.deepEqual(summary.children, { tokens: 100, tasks: 2 });
  assert.deepEqual(h.events.findLast(event => event.type === 'gui:subagent').composerMetrics, summary);
  const branch = h.manager.fork('claude', { sessionId: run.sessionId });
  assert.deepEqual(h.manager.load('claude', branch.id).composerMetrics, summary);
  h.drivers.claude.sessions.get = opts => opts.conversationId === run.sessionId ? session : null;
  await h.manager.deleteMessages(branch.id, [replies[1].seq]);
  const reduced = h.manager.load('claude', branch.id);
  assert.equal(reduced.composerMetrics.background, undefined);
  assert.equal(reduced.requestUsage[run.userSeq].total, 1020);
  assert.deepEqual(h.manager.load('claude', run.sessionId).composerMetrics, summary);
});

test('a background follow-up is attributed to the request that launched its task', async t => {
  const h = fixture(t), first = await h.manager.send('claude', { prompt: 'Start the long check' });
  const session = h.sent.at(-1).session;
  h.drivers.claude.sessions = { get: () => session, touch() {}, pendingRelease: () => null };
  const emit = event => h.manager.capture('claude', { conversationId: first.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'gui:subagent', task: { id: 'child-a', title: 'Check A', status: 'running', turnId: 'run-a' } });
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'Check started.',
    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  // A second request completes before the first request's task does.
  const second = await h.manager.send('claude', { sessionId: first.sessionId, prompt: 'Unrelated follow-up' });
  const secondSession = h.sent.at(-1).session;
  secondSession.running = false;
  h.manager.capture('claude', { conversationId: first.sessionId, session_id: secondSession.sessionId, runId: secondSession.gen,
    type: 'result', subtype: 'success', result: 'Unrelated answer',
    usage: { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  assert.notEqual(second.userSeq, first.userSeq);
  assert.equal(emit({ type: 'gui:background-turn', originUserSeq: first.userSeq, taskId: 'child-a' }), true);
  const live = h.manager.load('claude', first.sessionId, {});
  assert.equal(live.live.background, true);
  assert.equal(live.live.messages.at(-1).text, 'Unrelated answer');
  assert.equal(live.composerMetrics.main.input_tokens, 30);
  emit({ type: 'result', subtype: 'success', result: 'Check A finished.',
    usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  const loaded = await h.manager.command('claude', 'load-session', first.sessionId);
  assert.equal(loaded.messages.at(-1).text, 'Check A finished.');
  assert.equal(loaded.messages.at(-1).userSeq, first.userSeq);
  assert.equal(loaded.requestUsage[first.userSeq].background.turns, 1);
  assert.equal(loaded.requestUsage[first.userSeq].background.input_tokens, 5);
  assert.equal(loaded.requestUsage[second.userSeq].background.turns, 0);
});

test('DSH session speed is saved without replacing context occupancy', async t => {
  const h = fixture(t), run = await h.manager.send('dsh', { prompt: 'Explain the result' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('dsh', { conversationId: run.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Done' }],
    usage: { input_tokens: 1200, output_tokens: 80 } } });
  emit({ type: 'gui:usage', usage: { session_stats: { decodeMs: 900, decodeTokens: 90 } } });
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'Done', usage: { input_tokens: 1200, output_tokens: 80 } });
  h.manager.flushPendingSaves();
  const loaded = await h.manager.command('dsh', 'load-session', run.sessionId);
  assert.deepEqual(loaded.sessionStats, { decodeMs: 900, decodeTokens: 90 });
  assert.equal(loaded.messages.at(-1).lastCallUsage.input_tokens, 1200,
    'the stats update must not replace the latest API call usage');
});

test('DSH settled steps supply conversation usage even when ACP returns only stopReason', async t => {
  const h = fixture(t), run = await h.manager.send('dsh', { prompt: 'Two steps' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('dsh', { conversationId: run.sessionId, session_id: session.sessionId, runId: session.gen, ...event });
  for (let i = 1; i <= 2; i++) {
    emit({ type: 'gui:usage', stepUsage: { input_tokens: i * 100, output_tokens: 20, cache_read_input_tokens: 50 },
      nativeStep: { decodeMs: 200, decodeTokens: 20 },
      usage: { session_stats: { decodeMs: 1000 + 200 * i, decodeTokens: 90 + 20 * i } } });
    emit({ type: 'gui:usage', usage: { input_tokens: i * 200, context_window: 4096 } });
  }
  const active = h.manager.load('dsh', run.sessionId, {}).composerMetrics;
  assert.deepEqual(active.main, { input_tokens: 300, output_tokens: 40, cache_read_input_tokens: 100 });
  assert.deepEqual(active.context, { input_tokens: 400, context_window: 4096 });
  assert.deepEqual(active.speedStats, { decodeMs: 400, decodeTokens: 40 });
  assert.deepEqual(active.sessionStats, { decodeMs: 1400, decodeTokens: 130 });
  h.finish('dsh');
  const result = h.events.findLast(event => event.type === 'result');
  assert.deepEqual(result.composerMetrics, active);
  assert.equal(result.requestUsage.total, 440);
  assert.deepEqual(h.restart().load('dsh', run.sessionId, {}).composerMetrics, active);
});

test('DSH full session stats survive capture, live metrics and reload', async t => {
  const h = fixture(t), run = await h.manager.send('dsh', { prompt: 'Measure whole session' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('dsh', { conversationId: run.sessionId,
    session_id: session.sessionId, runId: session.gen, ...event });
  const stats = { turns: 2, steps: 4, llmMs: 1800, toolMs: 300, ttftMs: 250, ttftSteps: 2,
    decodeMs: 900, decodeTokens: 90 };
  emit({ type: 'gui:usage', usage: { session_stats: stats } });
  assert.deepEqual(h.manager.load('dsh', run.sessionId, {}).sessionStats, stats);
  assert.deepEqual(h.manager.load('dsh', run.sessionId, {}).composerMetrics.sessionStats, stats);
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'Done', usage: { input_tokens: 100, output_tokens: 20 } });
  await run.done;
  h.manager.flushPendingSaves();
  const loaded = await h.manager.command('dsh', 'load-session', run.sessionId);
  assert.deepEqual(loaded.sessionStats, stats);
  assert.deepEqual(h.restart().load('dsh', run.sessionId, {}).composerMetrics.sessionStats, stats);
});

test('Kimi settled steps supply session speed and persist without replacing context', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Measure Kimi' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('kimi', { conversationId: run.sessionId,
    session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text: 'Measured' } } });
  await new Promise(resolve => setTimeout(resolve, 5));
  emit({ type: 'gui:usage', stepUsage: { input_tokens: 90, output_tokens: 30, cache_read_input_tokens: 10 },
    nativeStep: { decodeMs: 1000, decodeTokens: 30 },
    usage: { session_stats: { decodeMs: 3200, decodeTokens: 90 } } });
  emit({ type: 'gui:usage', usage: { input_tokens: 1000, context_window: 4096 } });
  const active = h.manager.load('kimi', run.sessionId).composerMetrics;
  assert.deepEqual(active.main, { input_tokens: 90, output_tokens: 30, cache_read_input_tokens: 10 });
  assert.deepEqual(active.context, { input_tokens: 1000, context_window: 4096 });
  assert.deepEqual(active.speedStats, { decodeMs: 1000, decodeTokens: 30 });
  assert.deepEqual(active.sessionStats, { decodeMs: 3200, decodeTokens: 90 });
  session.running = false;
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'Measured' });
  await run.done;
  const loaded = await h.manager.command('kimi', 'load-session', run.sessionId);
  assert.deepEqual(loaded.sessionStats, { decodeMs: 3200, decodeTokens: 90 });
  assert.deepEqual(loaded.messages.at(-1).turnMetrics.speedStats, { decodeMs: 1000, decodeTokens: 30 });
  assert.equal(loaded.messages.at(-1).lastCallUsage.input_tokens, 1000);
});

test('Codex thread token updates time the streamed step without inventing a clock', async t => {
  const h = fixture(t), run = await h.manager.send('codex', { prompt: 'Measure Codex' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('codex', { conversationId: run.sessionId,
    session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text: 'Measured' } } });
  await new Promise(resolve => setTimeout(resolve, 30));
  emit({ type: 'gui:usage', stepUsage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20 },
    usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20 } });
  session.running = false;
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'Measured',
    usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20 } });
  await run.done;
  const loaded = h.manager.load('codex', run.sessionId);
  assert.equal(loaded.composerMetrics.speedStats.decodeTokens, 40);
  assert.ok(loaded.composerMetrics.speedStats.decodeMs >= 15);
  assert.deepEqual(loaded.messages.at(-1).turnMetrics.speedStats, loaded.composerMetrics.speedStats);
});

test('Kimi session speed does not transfer when switching engines', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Measure Kimi' });
  h.manager.get(run.sessionId).sessionStats = { decodeMs: 900, decodeTokens: 90 };
  h.finish('kimi');
  await h.manager.switchEngine(run.sessionId, 'dsh');
  assert.equal(h.manager.get(run.sessionId).sessionStats, undefined);
});

test('Grok completed response usage times the streamed step', async t => {
  const h = fixture(t), run = await h.manager.send('grok', { prompt: 'Measure Grok' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('grok', { conversationId: run.sessionId,
    session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text: 'Measured' } } });
  await new Promise(resolve => setTimeout(resolve, 30));
  emit({ type: 'gui:usage', stepUsage: { input_tokens: 50, output_tokens: 10,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, usage: {} });
  session.running = false;
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'Measured' });
  await run.done;
  const loaded = h.manager.load('grok', run.sessionId);
  assert.equal(loaded.composerMetrics.speedStats.decodeTokens, 10);
  assert.ok(loaded.composerMetrics.speedStats.decodeMs >= 15);
  assert.equal(loaded.messages.at(-1).turnMetrics.speedStats.decodeTokens, 10);
});

test('Claude assistant usage times its streamed step', async t => {
  const h = fixture(t), run = await h.manager.send('claude', { prompt: 'Measure Claude' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('claude', { conversationId: run.sessionId,
    session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text: 'Measured' } } });
  await new Promise(resolve => setTimeout(resolve, 30));
  emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Measured' }],
    usage: { input_tokens: 100, output_tokens: 30 } } });
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'Measured',
    usage: { input_tokens: 100, output_tokens: 30 } });
  await run.done;
  const loaded = h.manager.load('claude', run.sessionId);
  assert.equal(loaded.composerMetrics.speedStats.decodeTokens, 30);
  assert.ok(loaded.composerMetrics.speedStats.decodeMs >= 15);
});

test('a new turn keeps the previous settled speed until its own step settles', async t => {
  const h = fixture(t), first = await h.manager.send('codex', { prompt: 'First answer' });
  const session = h.sent.at(-1).session;
  const emit = (owner, event) => h.manager.capture('codex', { conversationId: first.sessionId,
    session_id: owner.sessionId, runId: owner.gen, ...event });
  emit(session, { type: 'stream_event', event: { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text: 'One' } } });
  await new Promise(resolve => setTimeout(resolve, 30));
  emit(session, { type: 'gui:usage', stepUsage: { input_tokens: 100, output_tokens: 40 },
    usage: { input_tokens: 100, output_tokens: 40 } });
  session.running = false;
  emit(session, { type: 'result', subtype: 'success', result: 'One',
    usage: { input_tokens: 100, output_tokens: 40 } });
  await first.done;
  const settled = h.manager.load('codex', first.sessionId).composerMetrics.speedStats;
  assert.equal(settled.decodeTokens, 40);
  assert.ok(settled.decodeMs >= 15);
  await h.manager.send('codex', { sessionId: first.sessionId, prompt: 'Second answer' });
  const secondSession = h.sent.at(-1).session;
  const started = h.manager.load('codex', first.sessionId).composerMetrics;
  assert.deepEqual(started.speedStats, settled);
  emit(secondSession, { type: 'stream_event', event: { type: 'content_block_delta', index: 0,
    delta: { type: 'text_delta', text: 'Two' } } });
  const streaming = h.manager.load('codex', first.sessionId).composerMetrics;
  assert.equal(streaming.speedPending, undefined, 'streaming never invents a pending speed state');
  assert.deepEqual(streaming.speedStats, settled);
  await new Promise(resolve => setTimeout(resolve, 30));
  emit(secondSession, { type: 'gui:usage', stepUsage: { input_tokens: 100, output_tokens: 60 },
    usage: { input_tokens: 100, output_tokens: 60 } });
  const updated = h.manager.load('codex', first.sessionId).composerMetrics;
  assert.equal(updated.speedStats.decodeTokens, 100);
  assert.ok(updated.speedStats.decodeMs > settled.decodeMs);
});

test('ACP cumulative usage is converted to turn deltas and survives restart', async t => {
  const h = fixture(t);
  let sessionId;
  const send = async (manager, prompt, usage) => {
    const run = await manager.send('kimi', { sessionId, prompt });
    const session = h.sent.at(-1).session;
    manager.capture('kimi', { type: 'stream_event', session_id: session.sessionId, runId: session.gen,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } } });
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(manager.load('kimi', run.sessionId).composerMetrics.speedPending, undefined);
    session.running = false;
    manager.capture('kimi', { type: 'result', subtype: 'success', is_error: false, result: 'Done',
      session_id: session.sessionId, runId: session.gen, usage });
    await run.done;
    sessionId = run.sessionId;
    const metrics = manager.load('kimi', sessionId).composerMetrics;
    assert.equal(metrics.speedPending, undefined);
    return metrics;
  };
  const firstUsage = { totalTokens: 150, inputTokens: 100, outputTokens: 50, cachedReadTokens: 20, cachedWriteTokens: 10 };
  let metrics = await send(h.manager, 'First', firstUsage);
  assert.deepEqual(metrics.main, { input_tokens: 70, output_tokens: 50,
    cache_read_input_tokens: 20, cache_creation_input_tokens: 10 });
  assert.equal(metrics.speedStats.decodeTokens, 50);
  const manager = h.restart();
  metrics = await send(manager, 'Second', { totalTokens: 280, inputTokens: 200, outputTokens: 80,
    cachedReadTokens: 50, cachedWriteTokens: 20 });
  assert.deepEqual(metrics.main, { input_tokens: 130, output_tokens: 80,
    cache_read_input_tokens: 50, cache_creation_input_tokens: 20 });
  assert.equal(metrics.speedStats.decodeTokens, 80);
  assert.equal(metrics.context, undefined);
  const rows = manager.messages(manager.get(sessionId));
  assert.equal(rows.at(-1).turnMetrics.usageScope, 'turn');
});

test('ACP upgrade uses a matching legacy native total as its first baseline', async t => {
  const h = fixture(t), c = h.manager.create('kimi', null, 'Legacy ACP', h.root);
  h.manager.appendAll(c, [{ role: 'user', text: 'Old request' }, { role: 'assistant', engine: 'kimi', text: 'Old answer',
    usage: { totalTokens: 150, inputTokens: 100, outputTokens: 50, cachedReadTokens: 20, cachedWriteTokens: 10 } }]);
  const settings = h.manager.settings('kimi', c.id);
  c.segments.kimi = { nativeId: 'kimi-legacy', cursor: c.seq, isolated: true,
    contextSettings: settings, bindingKey: h.manager.bindingKey('kimi', settings) };
  h.manager.save(c);
  const run = await h.manager.send('kimi', { sessionId: c.id, prompt: 'Continue' });
  assert.equal(h.manager.active.get(c.id).acpUsageHistoryEligible, 'kimi-legacy');
  const session = h.sent.at(-1).session;
  assert.equal(session.sessionId, 'kimi-legacy');
  session.running = false;
  h.manager.capture('kimi', { type: 'result', subtype: 'success', result: 'Continued', session_id: session.sessionId, runId: session.gen,
    usage: { totalTokens: 280, inputTokens: 200, outputTokens: 80, cachedReadTokens: 50, cachedWriteTokens: 20 } });
  await run.done;
  const metrics = h.manager.load('kimi', c.id).composerMetrics;
  assert.equal(metrics.main.input_tokens, 160);
  assert.equal(metrics.main.output_tokens, 80);
  assert.equal(metrics.main.cache_read_input_tokens, 30);
  assert.equal(metrics.main.cache_creation_input_tokens, 10);
  assert.equal(metrics.main._cacheReadIncomplete, true);
  assert.equal(metrics.context, undefined);
});

test('Antigravity keeps latest-call context separate from its whole-turn bill', async t => {
  const h = fixture(t), run = await h.manager.send('antigravity', { prompt: 'Use two steps' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('antigravity', { session_id: session.sessionId, runId: session.gen, ...event });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Done' } } });
  emit({ type: 'gui:usage', usage: {}, lastCallUsage: { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 20 } });
  emit({ type: 'gui:usage', usage: {}, lastCallUsage: { input_tokens: 60, output_tokens: 15, cache_read_input_tokens: 30 } });
  await new Promise(resolve => setTimeout(resolve, 5));
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'Done',
    usage: { input_tokens: 100, output_tokens: 25, cache_read_tokens: 50 } });
  await run.done;
  const loaded = h.manager.load('antigravity', run.sessionId);
  assert.deepEqual(loaded.composerMetrics.main, { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 50 });
  assert.deepEqual(loaded.composerMetrics.context, { input_tokens: 90 });
  assert.deepEqual(loaded.messages.at(-1).lastCallUsage, { input_tokens: 60, output_tokens: 15, cache_read_input_tokens: 30 });
  assert.equal(loaded.messages.at(-1).turnMetrics.usageScope, 'turn');
  assert.equal(loaded.composerMetrics.speedStats.decodeTokens, 25);
});

test('a paged composer includes older replies once, survives live reattachment and rolls edits back', async t => {
  const h = fixture(t), c = h.manager.create('codex', null, 'Many turns', h.root);
  h.manager.appendAll(c, Array.from({ length: 60 }, (_, index) => [
    { role: 'user', text: 'Question ' + index },
    { role: 'assistant', userSeq: 2 * index + 1, text: 'Answer ' + index, engine: 'codex',
      usage: { input_tokens: 100, output_tokens: 20 }, turnMetrics: { speedStats: { decodeMs: 200, decodeTokens: 20 } } },
  ]).flat());
  h.manager.append(c, { role: 'assistant', internal: true, usage: { input_tokens: 1000000 } });
  h.manager.save(c);
  const page = h.manager.load('codex', c.id, {});
  assert.equal(page.messages.length, 100);
  assert.deepEqual(page.composerMetrics.main, { input_tokens: 6000, output_tokens: 1200 });
  assert.deepEqual(page.composerMetrics.speedStats, { decodeMs: 12000, decodeTokens: 1200 });
  assert.equal(h.manager.load('codex', c.id, { before: page.historyPage.nextBefore }).composerMetrics, undefined);
  const run = await h.manager.send('codex', { sessionId: c.id, prompt: 'New turn' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('codex', { session_id: session.sessionId, runId: session.gen, ...event });
  const usage = { input_tokens: 200, output_tokens: 60 };
  emit({ type: 'gui:usage', stepUsage: usage, usage: { ...usage, context_window: 5000 } });
  const active = h.manager.load('codex', c.id, {}).composerMetrics;
  assert.deepEqual(active.main, { input_tokens: 6200, output_tokens: 1260 });
  assert.deepEqual(active, h.events.findLast(event => event.type === 'gui:usage').composerMetrics);
  session.running = false;
  emit({ type: 'result', subtype: 'success', result: 'Result', usage, speedStats: { decodeMs: 2000, decodeTokens: 60 } });
  await run.done;
  const settled = h.manager.load('codex', c.id, {}).composerMetrics;
  assert.deepEqual(settled.main, active.main);
  assert.deepEqual(settled.speedStats, { decodeMs: 14000, decodeTokens: 1260 });
  assert.deepEqual(h.events.findLast(event => event.type === 'result').composerMetrics, settled);
  await h.manager.send('codex', { sessionId: c.id, editSeq: run.userSeq, prompt: 'Replacement' });
  assert.deepEqual(h.events.findLast(event => event.type === 'conversation:started').composerMetrics, page.composerMetrics);
  h.finish('codex');
  assert.deepEqual(h.restart().load('codex', c.id, {}).composerMetrics, page.composerMetrics);
});

test('session speed belongs to the engine and fork that produced it', async t => {
  const h = fixture(t), run = await h.manager.send('dsh', { prompt: 'Measure this turn' });
  h.manager.get(run.sessionId).sessionStats = { decodeMs: 900, decodeTokens: 90 };
  const child = h.manager.fork('dsh', { sessionId: run.sessionId });
  assert.equal(child.sessionStats, undefined, 'a fork starts without the source decode window');
  h.finish('dsh', 'success', 'Measured');
  await h.manager.switchEngine(run.sessionId, 'codex');
  assert.equal(h.manager.get(run.sessionId).sessionStats, undefined,
    'another engine must not present the DSH decode reading as its own');
});

test('a restored history ending on a fractional sequence resumes on an integer', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Build APK' });
  h.finish('kimi', 'success', 'Built');
  fs.appendFileSync(path.join(h.root, run.sessionId + '.jsonl'), JSON.stringify({
    role: 'assistant', engine: 'kimi', text: 'Restored reply', seq: 99.5, at: Date.now(),
  }) + '\n');
  const restarted = h.restart();
  assert.equal(restarted.get(run.sessionId).seq, 100);
});

test('background work remains visible after a reply without making the conversation busy', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Evaluate in the background' });
  const active = h.manager.active.get(run.sessionId), nativeId = active.session.sessionId;
  const task = { id: 'bash-eval', description: 'Policy evaluation', kind: 'process', status: 'running' };
  assert.equal(h.manager.capture('kimi', { type: 'gui:background-work', conversationId: run.sessionId,
    runId: active.session.gen, session_id: nativeId, tasks: [task] }), true);
  assert.equal(h.manager.backgroundStatus(run.sessionId).tasks[0].description, 'Policy evaluation');
  h.finish('kimi'); await run.done;
  assert.equal(h.manager.busy(run.sessionId), false);
  assert.equal(h.manager.activity(run.sessionId), null);
  assert.equal(h.manager.load('kimi', run.sessionId).backgroundWork.tasks[0].id, 'bash-eval');
  assert.equal((await h.manager.list('kimi', {})).sessions.find(session => session.id === run.sessionId).backgroundWork.tasks.length, 1);
  assert.equal(h.events.findLast(event => event.type === 'conversation:activity').backgroundWork.tasks.length, 1);
  assert.equal(h.manager.capture('kimi', { type: 'gui:background-work', conversationId: run.sessionId,
    runId: active.session.gen, session_id: 'stale-native-session', tasks: [task] }), false);
  assert.equal(h.manager.capture('kimi', { type: 'gui:background-work', conversationId: run.sessionId,
    runId: active.session.gen, session_id: nativeId, tasks: [] }), true);
  assert.equal(h.manager.backgroundStatus(run.sessionId), null);
  assert.equal(h.manager.load('kimi', run.sessionId).backgroundWork, null);
});

test('background stopping waits for native termination, preserves new tasks and leaves the active reply running', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Start background tasks' });
  const session = h.manager.active.get(run.sessionId).session;
  const event = tasks => h.manager.capture('kimi', { type: 'gui:background-work', conversationId: run.sessionId, runId: session.gen, tasks });
  const task = id => ({ id, description: id, status: 'running', canStop: true });
  let acknowledge;
  const calls = [];
  session.stopBackgroundTasks = ids => { calls.push(ids); return new Promise(resolve => { acknowledge = resolve; }); };
  event([task('original')]);
  const targets = h.manager.backgroundStatus(run.sessionId).tasks;
  let settled = false;
  const stopped = h.manager.command('kimi', 'stop-background-work', { sessionId: run.sessionId, tasks: targets }).then(value => { settled = true; return value; });
  await h.flush();
  event([task('original'), task('new')]);
  acknowledge(); await h.flush();
  assert.equal(settled, false); assert.equal(session.running, true);
  event([task('new')]);
  assert.deepEqual(await stopped, { ok: true });
  assert.deepEqual(calls, [['original']]);
  assert.deepEqual(h.manager.backgroundStatus(run.sessionId).tasks.map(task => task.id), ['new']);
  assert.equal(h.manager.active.has(run.sessionId), true);
  session.stopBackgroundTasks = async () => { throw new Error('Task rejected stop'); };
  await assert.rejects(h.manager.stopBackgroundWork({ sessionId: run.sessionId, tasks: h.manager.backgroundStatus(run.sessionId).tasks }), /rejected/);
  assert.equal(h.manager.backgroundStatus(run.sessionId).tasks.length, 1);
  assert.equal(h.manager.backgroundStops.size, 0);
  h.finish('kimi');
});

test('background stops reject stale process generations and keep harnesses isolated after a switch', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Start work' });
  const session = h.manager.active.get(run.sessionId).session;
  session.stopBackgroundTasks = async () => { throw new Error('Must not be called'); };
  const capture = (engine, owner, tasks) => h.manager.capture(engine, { type: 'gui:background-work', conversationId: run.sessionId, runId: owner.gen, tasks });
  capture('kimi', session, [{ id: 'same-id', canStop: true }]);
  const old = h.manager.backgroundStatus(run.sessionId).tasks;
  h.finish('kimi');
  h.manager.get(run.sessionId).currentEngine = 'claude';
  const claude = await h.manager.send('claude', { sessionId: run.sessionId, prompt: 'Continue here' });
  const next = h.manager.active.get(run.sessionId).session;
  capture('claude', next, [{ id: 'claude-task' }]);
  assert.equal(h.manager.backgroundStatus(run.sessionId).tasks.length, 2);
  assert.equal(capture('kimi', { gen: session.gen + 100 }, []), false);
  assert.equal(h.manager.backgroundStatus(run.sessionId).tasks.length, 2);
  session.gen += 100;
  await assert.rejects(h.manager.stopBackgroundWork({ sessionId: run.sessionId, tasks: old }), /changed/);
  capture('kimi', session, []);
  assert.deepEqual(h.manager.backgroundStatus(run.sessionId).tasks.map(task => task.id), ['claude-task']);
  h.finish('claude'); await claude.done;
});

test('background stop receipts alone never remove tasks or report a successful stop', async t => {
  const h = fixture(t, { stopTimeoutMs: 5 }), run = await h.manager.send('kimi', { prompt: 'Work' });
  const session = h.manager.active.get(run.sessionId).session;
  session.stopBackgroundTasks = async () => {};
  h.manager.capture('kimi', { type: 'gui:background-work', conversationId: run.sessionId, runId: session.gen, tasks: [{ id: 'still-running' }] });
  h.finish('kimi'); await run.done;
  await assert.rejects(h.manager.stopBackgroundWork({ sessionId: run.sessionId, tasks: h.manager.backgroundStatus(run.sessionId).tasks }), /not confirmed/);
  assert.equal(h.manager.backgroundStatus(run.sessionId).tasks.length, 1);
  assert.equal(h.manager.busy(run.sessionId), false);
});

for (const mode of ['dead', 'replaced', 'released']) test('background work drops a ' + mode + ' process even when its final notification is lost', async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Work' });
  const session = h.manager.active.get(run.sessionId).session;
  let current = session;
  h.drivers.kimi.sessions = { get: () => current, touch() {} };
  h.manager.capture('kimi', { type: 'gui:background-work', conversationId: run.sessionId, runId: session.gen,
    tasks: [{ id: 'old-work', status: 'running' }] });
  h.finish('kimi'); await run.done;
  if (mode === 'dead') session.dead = true;
  else current = mode === 'replaced' ? { gen: session.gen + 1 } : null;
  h.manager.publishActivity(run.sessionId);
  assert.equal(h.manager.backgroundStatus(run.sessionId), null);
  assert.equal(h.manager.backgroundWork.has(run.sessionId), false);
  assert.equal(h.events.findLast(event => event.type === 'conversation:activity').backgroundWork, null);
});

for (const engine of ['claude', 'dsh', 'kimi', 'grok', 'antigravity']) test(`${engine} native child identity merges persist once and preserve the initiating turn`, async t => {
  const h = fixture(t), result = await h.manager.send(engine, { prompt: 'Delegate the fixture task' });
  const active = h.manager.active.get(result.sessionId), conversation = h.manager.get(result.sessionId);
  active.session.children = new Map([['tool:spawn', {}], ['native-child', {}]]);
  const capture = (task, replacesIds) => h.manager.capture(engine, { type: 'gui:subagent', conversationId: result.sessionId,
    runId: active.session.gen, task, ...(replacesIds ? { replacesIds } : {}) });
  capture({ id: 'tool:spawn', title: 'Inspect source', status: 'running' });
  capture({ id: 'native-child', title: 'Inspect source', status: 'running' });
  assert.equal(h.manager.subagentView(result.sessionId).length, 2);
  active.session.children.delete('native-child');
  capture({ id: 'tool:spawn', status: 'completed', result: 'Native child answer' }, ['native-child']);
  const tasks = h.manager.subagentView(result.sessionId);
  assert.equal(tasks.length, 1); assert.equal(tasks[0].userSeq, active.userSeq);
  assert.equal(tasks[0].result, 'Native child answer');
  h.finish(engine);
  assert.equal(h.manager.load(engine, conversation.id).subagents.length, 1);
  assert.equal(h.restart().subagentView(conversation.id)[0].result, 'Native child answer');
});

for (const mode of ['replaced', 'released']) test('native subtasks stop reporting live controls after their process is ' + mode, async t => {
  const h = fixture(t), run = await h.manager.send('kimi', { prompt: 'Delegate work' });
  const session = h.manager.active.get(run.sessionId).session;
  session.children = new Map([['child', {}]]);
  let current = session;
  h.drivers.kimi.sessions = { get: () => current, touch() {} };
  const capture = task => h.manager.capture('kimi', { type: 'gui:subagent', conversationId: run.sessionId, runId: session.gen, task });
  capture({ id: 'child', status: 'running', canStop: true, canReply: true });
  h.finish('kimi'); await run.done;
  current = mode === 'replaced' ? { gen: session.gen + 1 } : null;
  const child = h.manager.subagentView(run.sessionId)[0];
  assert.equal(child.status, 'unavailable');
  assert.equal(child.connected, false); assert.equal(child.canStop, false); assert.equal(child.canReply, false);
  assert.equal(capture({ id: 'child', status: 'running' }), false, 'a retired producer cannot publish stale live state');
});

test('media preview guidance reaches user turns without coupling previews to artifacts or tool reads', async t => {
  const h = fixture(t, { createGoalBridge: async () => ({ close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Create a plot' });
  const prompt = h.sent[0].prompt;
  assert.match(prompt, /^Camellia policy for this turn:/);
  assert.match(prompt, /Camellia media presentation:/);
  assert.match(prompt, /!\[concise alt text\]\(media-path\)/);
  assert.match(prompt, /\.mp4, \.webm, \.mov or \.m4v/);
  assert.match(prompt, /Only this explicit Markdown image syntax requests an inline preview/);
  assert.match(prompt, /merely an output artifact/);
  assert.match(prompt, /media-reading tool results/);
  assert.ok(prompt.endsWith('Create a plot'));
  h.finish('codex'); await run.done;
});

test('Windows background launch guidance reaches every engine on fresh and resumed user turns', async t => {
  const h = fixture(t, { createGoalBridge: async () => ({ close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  for (const engine of ENGINES) {
    const first = await h.manager.send(engine, { prompt: 'Launch a background helper' });
    h.finish(engine); await first.done;
    const resumed = await h.manager.send(engine, { sessionId: first.sessionId, prompt: 'Continue the work' });
    for (const prompt of h.sent.slice(-2).map(sent => sent.prompt)) {
      if (process.platform === 'win32') {
        assert.match(prompt, /Camellia Windows process execution:/, engine);
        assert.match(prompt, /background-process\.cjs/, engine);
        assert.match(prompt, /Never use cmd \/c start/, engine);
      } else assert.doesNotMatch(prompt, /Camellia Windows process execution:/, engine);
    }
    h.finish(engine); await resumed.done;
  }
});

test('changing web source refreshes session tools while preserving the conversation and checking turn tokens', async t => {
  let enabled = false;
  const bridges = [], calls = [];
  const h = fixture(t, {
    webTools: { enabled: () => enabled, call: async (name, args) => { calls.push({ name, args }); return { ok: true, results: [] }; } },
    createGoalBridge: async options => {
      const bridge = { ...options, config: {}, closed: false, close() { this.closed = true; } };
      bridges.push(bridge); return bridge;
    },
  });
  t.after(() => h.manager.closeGoalTools());
  const first = await h.manager.send('codex', { prompt: 'First' });
  const firstToken = h.manager.active.get(first.sessionId).goalRunToken;
  assert.equal(bridges[0].webTools, false); h.finish('codex');
  enabled = true;
  const second = await h.manager.send('codex', { sessionId: first.sessionId, prompt: 'Search the web' });
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(bridges[0].closed, true); assert.equal(bridges[1].webTools, true);
  assert.equal(h.sent[1].opts.sessionId, h.sent[0].session.sessionId);
  assert.match(h.sent[1].prompt, /Use camellia_web_search/);
  const token = h.manager.active.get(second.sessionId).goalRunToken;
  assert.equal(h.manager.callGoalTool(second.sessionId, 'camellia_web_search', { query: 'news', run_token: firstToken }).ok, false);
  assert.equal((await bridges[1].call('camellia_web_search', { query: 'news', run_token: token })).ok, true);
  assert.equal(calls.length, 1);
  enabled = false;
  assert.equal((await bridges[1].call('camellia_web_search', { query: 'news', run_token: token })).ok, false);
  assert.equal(calls.length, 1); h.finish('codex');
  await h.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' });
  assert.equal(bridges[1].closed, true); assert.equal(bridges[2].webTools, false);
  h.finish('codex');
});

test('web fetch failures retain page context and non-retryable status through the conversation bridge', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ ...options, config: {}, close() {} }),
    webTools: { enabled: () => true, call: async () => {
      throw Object.assign(new Error('HTTP 404 · DeepSeek could not retrieve readable content from this page.'), {
        status: 404, code: 'web_page_unavailable', provider: 'deepseek', operation: 'fetch', url: 'https://example.com/missing', retryable: false,
        api_url: 'https://api.deepseek.com/v1/tools/fetch', response_headers: { 'content-type': 'application/json' },
      });
    } } });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Read a page' });
  const result = await h.manager.goalBridges.get(run.sessionId).call('camellia_web_fetch', {
    url: 'https://example.com/missing', run_token: h.manager.active.get(run.sessionId).goalRunToken,
  });
  assert.equal(result.ok, false); assert.equal(result.status, 404); assert.equal(result.code, 'web_page_unavailable');
  assert.equal(result.provider, 'deepseek'); assert.equal(result.operation, 'fetch');
  assert.equal(result.url, 'https://example.com/missing'); assert.equal(result.retryable, false);
  assert.equal(result.api_url, 'https://api.deepseek.com/v1/tools/fetch');
  assert.deepEqual(result.response_headers, { 'content-type': 'application/json' });
  h.finish('codex');
});

test('Word attachment errors retain their download URL through the conversation bridge', async t => {
  const url = 'https://example.com/attachment.docx';
  const h = fixture(t, { createGoalBridge: async options => ({ ...options, config: {}, close() {} }),
    webTools: { enabled: () => true, call: async () => {
      throw Object.assign(new Error('Download this Word attachment and read it locally.'), {
        status: 404, code: 'web_attachment_requires_download', provider: 'deepseek', operation: 'fetch', url,
        api_url: 'https://api.deepseek.com/v1/tools/fetch', download_url: url, response_headers: {}, retryable: false,
      });
    } } });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Read an attachment' });
  const result = await h.manager.goalBridges.get(run.sessionId).call('camellia_web_fetch', {
    url, run_token: h.manager.active.get(run.sessionId).goalRunToken,
  });
  assert.equal(result.ok, false); assert.equal(result.status, 404);
  assert.equal(result.code, 'web_attachment_requires_download'); assert.equal(result.download_url, url);
  assert.equal(result.api_url, 'https://api.deepseek.com/v1/tools/fetch');
  h.finish('codex');
});

test('stopping a conversation aborts an in-flight web call and denies late calls', async t => {
  let requestSignal;
  const h = fixture(t, { createGoalBridge: async options => ({ ...options, config: {}, close() {} }),
    webTools: { enabled: () => true, call: (_name, _args, { signal }) => new Promise((_resolve, reject) => {
      requestSignal = signal; signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
    }) } });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Fetch a page' });
  const args = { url: 'https://example.com', run_token: h.manager.active.get(run.sessionId).goalRunToken };
  const request = h.manager.callGoalTool(run.sessionId, 'camellia_web_fetch', args);
  await h.manager.cancel({ sessionId: run.sessionId });
  assert.equal(requestSignal.aborted, true);
  assert.equal((await request).ok, false);
  assert.equal(h.manager.callGoalTool(run.sessionId, 'camellia_web_fetch', args).ok, false);
});

for (const nativeId of [true, false]) test('failed response persistence clears runtime state with native ID ' + nativeId, async t => {
  const status = [], h = fixture(t, { onStatus: event => status.push(event) });
  const run = await h.manager.send('codex', { prompt: 'Remember this request' });
  const a = h.manager.active.get(run.sessionId), file = h.manager.file(run.sessionId);
  const goal = h.manager.goalFor(run.sessionId);
  assert.equal(goal.start({ objective: 'Finish', engine: 'codex' }, { adoptSession: a.facade }).ok, true);
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (String(target).startsWith(file + '.')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(target, ...args);
  });
  a.session.running = false;
  assert.equal(h.manager.capture('codex', { type: 'result', subtype: 'success', result: 'Verified response', runId: a.session.gen,
    ...(nativeId ? { session_id: a.session.sessionId } : {}) }), true);
  const result = await run.done;
  assert.equal(result.is_error, true); assert.match(result.result, /disk full/);
  assert.equal(h.manager.active.size, 0); assert.equal(h.manager.busy(run.sessionId), false);
  assert.equal(a.facade.running, false); assert.equal(a.finished, true); assert.equal(a.c.pending, null);
  assert.equal(goal.armed, false); assert.equal(goal.goal.phase, 'blocked');
  assert.equal(h.events.filter(event => event.type === 'result' && event.subtype === 'success').length, 0);
  assert.equal(h.events.filter(event => event.type === 'conversation:turn-end').length, 1);
  assert.match(status.at(-1).text, /disk full/);
  denied.mock.restore();
});

test('failed streaming persistence shuts down its native process and completes the shared turn', async t => {
  const h = fixture(t), run = await h.manager.send('claude', { prompt: 'Remember this request' });
  const a = h.manager.active.get(run.sessionId); let killed = 0;
  a.session.kill = () => { killed++; a.session.running = false; a.session.dead = true; };
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).startsWith(h.manager.file(run.sessionId) + '.')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  assert.equal(h.manager.capture('claude', { type: 'gui:usage', runId: a.session.gen, usage: { input_tokens: 123 } }), true);
  assert.equal((await run.done).is_error, true); assert.equal(killed, 1);
  assert.equal(h.manager.busy(run.sessionId), false); assert.equal(a.facade.running, false);
  denied.mock.restore();
});

test('a shared disk failure still delivers its terminal error when pausing the remote queue also fails', async t => {
  const h = fixture(t), run = await h.manager.send('codex', { prompt: 'Current work' });
  const { RemoteMessageQueue } = require('../src/main/remote/message-queue');
  const queue = new RemoteMessageQueue({ file: path.join(h.root, 'queue.json'), manager: h.manager, authorize() {}, send: async () => { throw new Error('Must not send'); } });
  h.manager.remoteQueue = queue; queue.add('phone', run.sessionId, { prompt: 'Next work' });
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).startsWith(h.root + path.sep)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  h.finish('codex');
  assert.equal((await run.done).is_error, true); await h.flush();
  assert.equal(queue.view(run.sessionId)[0].state, 'paused');
  assert.equal(h.events.filter(event => event.type === 'result' && event.is_error).length, 1);
  assert.equal(h.events.filter(event => event.type === 'conversation:turn-end').length, 1);
  assert.equal(h.manager.busy(run.sessionId), false); assert.equal(h.sent.length, 1);
  denied.mock.restore(); queue.close();
});

test('startup isolates corrupt conversation, goal and task records while retaining their bytes', t => {
  const h = fixture(t), good = h.manager.create('codex', null, 'Healthy history');
  h.manager.append(good, { role: 'user', text: 'Retain the healthy conversation' }); h.manager.save(good);
  const bad = h.manager.create('claude', null, 'Broken history'), damaged = '{"retain":"original';
  fs.writeFileSync(h.manager.file(bad.id), damaged);
  fs.mkdirSync(path.join(h.root, 'goals'), { recursive: true });
  fs.writeFileSync(path.join(h.root, 'goals', good.id + '.json'), damaged);
  fs.writeFileSync(path.join(h.root, 'tasks', 'state.json'), '{}');
  const restarted = h.restart();
  assert.equal(restarted.items.size, 1); assert.equal(restarted.get(good.id).title, 'Healthy history');
  assert.equal(restarted.messages(restarted.get(good.id))[0].text, 'Retain the healthy conversation');
  assert.equal(restarted.recoveryWarnings.length, 3); assert.equal(restarted.tasks.list().length, 0);
  for (const warning of restarted.recoveryWarnings) {
    assert.ok(fs.existsSync(warning.backupFile));
    assert.ok([damaged, '{}'].includes(fs.readFileSync(warning.backupFile, 'utf8')));
  }
});

test('startup keeps legacy Pi conversation bytes outside the active engine list', t => {
  const h = fixture(t), good = h.manager.create('codex', null, 'Healthy history');
  const legacyId = '00000000-0000-4000-8000-000000000001';
  const legacy = { id: legacyId, origin: 'pi', currentEngine: 'pi', title: 'Legacy Pi',
    cwd: h.root, workspaceId: null, createdAt: 1, updatedAt: 1, seq: 0, segments: {}, handoffs: [], engineSettings: {} };
  fs.writeFileSync(path.join(h.root, legacyId + '.json'), JSON.stringify(legacy));
  const restarted = h.restart();
  assert.equal(restarted.items.size, 1);
  assert.equal(restarted.get(good.id).title, 'Healthy history');
  assert.equal(restarted.legacyConversations.get(legacyId).title, 'Legacy Pi');
  assert.ok(fs.existsSync(path.join(h.root, legacyId + '.json')));
  assert.equal(fs.readdirSync(h.root).some(name => name.includes('.invalid-')), false);
  assert.equal(restarted.recoveryWarnings.length, 0);
});

test('failed compaction persistence releases switching state and keeps the previous context binding', async t => {
  const h = fixture(t, { summarize: { available: () => true, run: async () => ({ text: 'Summary' }) } });
  const c = h.manager.create('kimi'); h.manager.append(c, { role: 'user', text: 'ORIGINAL_CONTEXT' }); h.manager.save(c);
  const segment = { nativeId: 'keep-native', cursor: 0 }; c.segments.kimi = segment;
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).startsWith(h.manager.file(c.id) + '.')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  await assert.rejects(h.manager.compact(c.id, { portable: true, automatic: true }), /disk full/);
  assert.equal(h.manager.switching.size, 0); assert.equal(h.manager.busy(c.id), false);
  assert.deepEqual(c.segments.kimi, segment); assert.match(h.manager.context(c, 'kimi'), /ORIGINAL_CONTEXT/);
  denied.mock.restore();
});

test('unreadable history never reserves a compaction slot or leaves its deadline running', async t => {
  const h = fixture(t), c = h.manager.create('kimi');
  h.manager.append(c, { role: 'user', text: 'Keep this history' }); h.manager.save(c);
  const read = fs.openSync, setTimer = global.setTimeout, timers = [];
  t.after(() => timers.forEach(clearTimeout));
  t.mock.method(global, 'setTimeout', (...args) => { const timer = setTimer(...args); timers.push(timer); return timer; });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === path.join(h.root, c.id + '.jsonl')) throw Object.assign(new Error('history temporarily unreadable'), { code: 'EIO' });
    return read(file, ...args);
  });
  await assert.rejects(h.manager.compact(c.id), /history temporarily unreadable/);
  assert.equal(h.manager.switching.size, 0); assert.equal(h.manager.busy(c.id), false);
  assert.equal(timers.length, 0);
});

test('a failed compacted binding leaves no success notice or unused summary', async t => {
  const h = fixture(t, { summarize: { available: () => true, run: async () => ({ text: 'Summary' }) } });
  const c = h.manager.create('kimi'); h.manager.append(c, { role: 'user', text: 'ORIGINAL_CONTEXT' });
  c.segments.kimi = { nativeId: 'keep-native', cursor: 0 }; h.manager.save(c);
  const rows = h.manager.rows(c), segment = structuredClone(c.segments.kimi), seq = c.seq, write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (String(file).startsWith(h.manager.file(c.id) + '.') && JSON.parse(data).segments.kimi?.compactFile)
      throw Object.assign(new Error('binding disk full'), { code: 'ENOSPC' });
    return write(file, data, ...args);
  });
  await assert.rejects(h.manager.compact(c.id, { portable: true }), /binding disk full/);
  denied.mock.restore();
  assert.deepEqual(h.manager.rows(c), rows); assert.deepEqual(c.segments.kimi, segment); assert.equal(c.seq, seq);
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'handoffs')), []);
  assert.equal(h.manager.busy(c.id), false);
  const restored = h.restart().get(c.id); assert.deepEqual(restored.segments.kimi, segment);
});

test('diagnostic persistence cannot turn a committed compaction into a failed operation', async t => {
  const statuses = [], logs = [], h = fixture(t, { onStatus: event => statuses.push(event), log: text => logs.push(text),
    summarize: { available: () => true, run: async () => ({ text: 'COMMITTED_SUMMARY' }) } });
  const c = h.manager.create('kimi'); h.manager.append(c, { role: 'user', text: 'Original task' }); h.manager.save(c);
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (String(file).startsWith(h.manager.file(c.id) + '.') && JSON.parse(data).lastCompaction?.outcome === 'completed')
      throw Object.assign(new Error('diagnostic disk full'), { code: 'ENOSPC' });
    return write(file, data, ...args);
  });
  const result = await h.manager.compact(c.id, { portable: true }); denied.mock.restore();
  assert.equal(result.ok, true); assert.equal(h.manager.busy(c.id), false);
  assert.equal(statuses.filter(event => event.compaction?.state === 'failed').length, 0);
  assert.ok(logs.some(text => /diagnostic disk full/.test(text)));
  const restarted = h.restart(); assert.match(restarted.context(restarted.get(c.id), 'kimi'), /COMMITTED_SUMMARY/);
});

test('a committed summary survives a missing notice and is reused by the next compaction', async t => {
  const calls = [], h = fixture(t, { summarize: { available: () => true, run: async options => {
    calls.push(options); return { text: 'COMMITTED_SUMMARY' };
  } } });
  const c = h.manager.create('kimi'); h.manager.append(c, { role: 'user', text: 'Original task' }); h.manager.save(c);
  const append = fs.appendFileSync;
  const denied = t.mock.method(fs, 'appendFileSync', (file, data, ...args) => {
    if (file === path.join(h.root, c.id + '.jsonl') && JSON.parse(data).role === 'notice')
      throw Object.assign(new Error('notice write failed'), { code: 'EIO' });
    return append(file, data, ...args);
  });
  const result = await h.manager.compact(c.id, { portable: true }); denied.mock.restore();
  assert.equal(result.ok, true); assert.equal(h.manager.rows(c).filter(row => row.role === 'notice').length, 0);
  assert.match(h.manager.context(c, 'kimi'), /COMMITTED_SUMMARY/);
  const restarted = h.restart(), restored = restarted.get(c.id);
  assert.match(restarted.context(restored, 'kimi'), /COMMITTED_SUMMARY/);
  restarted.append(restored, { role: 'user', text: 'New task' });
  calls.length = 0; await restarted.compact(restored.id, { portable: true });
  assert.ok(calls.some(call => call.user.includes('COMMITTED_SUMMARY')));
});

test('detailed turn logs contain a bounded timeline without prompts, replies or tool payloads', async t => {
  const records = [], log = message => records.push(message);
  log.verbose = message => records.push(message);
  const h = fixture(t, { log });
  const prompt = 'PRIVATE_PROMPT_9f34a2', reply = 'PRIVATE_REPLY_81cb62';
  const run = await h.manager.send('claude', { prompt });
  const active = h.manager.active.get(run.sessionId);
  for (let index = 0; index < 20; index++) h.manager.capture('claude', { type: 'stream_event', runId: active.session.gen,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } } });
  assert.equal(records.filter(line => line.startsWith('conversation turn: ')).length, 0, 'token deltas are not logged');
  h.manager.capture('claude', { type: 'gui:tool', id: 'private-tool', name: 'Write', input: { text: reply }, runId: active.session.gen });
  h.manager.capture('claude', { type: 'result', subtype: 'success', result: reply, duration_ms: 1234, runId: active.session.gen });
  await run.done;
  const starts = records.filter(line => line.startsWith('conversation start: '));
  const entries = records.filter(line => line.startsWith('conversation turn: '));
  assert.equal(starts.length, 1); assert.equal(entries.length, 1);
  const start = JSON.parse(starts[0].slice('conversation start: '.length));
  assert.equal(start.sessionId, run.sessionId); assert.equal(start.engine, 'claude');
  assert.equal(start.runId, active.facade.gen); assert.equal(start.model, active.contextSettings.model);
  assert.deepEqual(Object.keys(start).filter(key => key !== 'connection').sort(), ['engine', 'model', 'runId', 'sessionId']);
  const details = JSON.parse(entries[0].slice('conversation turn: '.length));
  assert.deepEqual(Object.keys(details).sort(), ['durationMs', 'engine', 'eventSeq', 'firstEventMs', 'isError',
    'prepareMs', 'runId', 'sessionId', 'stage', 'status']);
  assert.equal(details.sessionId, run.sessionId); assert.equal(details.engine, 'claude');
  assert.equal(details.runId, active.facade.gen); assert.equal(details.eventSeq, active.eventSeq);
  assert.equal(details.stage, 'stream'); assert.equal(details.status, 'success'); assert.equal(details.isError, false);
  for (const key of ['durationMs', 'prepareMs', 'firstEventMs']) assert.ok(Number.isFinite(details[key]) && details[key] >= 0, key);
  assert.equal(records.filter(line => /^conversation (?:start|turn): /.test(line)).length, 2, 'only turn boundaries are logged');

  h.manager.prepare = async () => { throw new Error('PRIVATE_PREPARE_FAILURE'); };
  await assert.rejects(h.manager.send('claude', { sessionId: run.sessionId, prompt: 'PRIVATE_SECOND_PROMPT' }), /PRIVATE_PREPARE_FAILURE/);
  const failed = JSON.parse(records.filter(line => line.startsWith('conversation turn: ')).at(-1).slice('conversation turn: '.length));
  assert.equal(failed.stage, 'prepare'); assert.equal(failed.status, 'error'); assert.equal(failed.isError, true);
  assert.notEqual(failed.runId, start.runId);
  const timeline = records.filter(line => /^conversation (?:start|turn): /.test(line)).join('\n');
  assert.equal(records.filter(line => /^conversation (?:start|turn): /.test(line)).length, 4);
  assert.doesNotMatch(timeline, /PRIVATE_PROMPT|PRIVATE_REPLY|PRIVATE_SECOND_PROMPT|PRIVATE_PREPARE_FAILURE|private-tool/);
});

test('unchanged streaming native bindings avoid per-delta writes and persist at turn completion', async t => {
  const h = fixture(t), run = await h.manager.send('claude', { prompt: 'Stream an answer' });
  const a = h.manager.active.get(run.sessionId), file = h.manager.file(run.sessionId), write = fs.writeFileSync;
  let writes = 0;
  const count = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
    if (String(target).startsWith(file + '.')) writes++;
    return write(target, ...args);
  });
  for (let i = 0; i < 100; i++) h.manager.capture('claude', { type: 'stream_event', runId: a.session.gen,
    session_id: a.session.sessionId, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } });
  assert.equal(writes, 0); count.mock.restore(); h.finish('claude');
  assert.equal((await run.done).subtype, 'success');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.segments.claude.nativeId, a.session.sessionId); assert.ok(saved.segments.claude.lastUsedAt);
});

test('shared sends await asynchronous native session creation', async t => {
  const h = fixture(t), ensure = h.drivers.codex.ensure;
  h.drivers.codex.ensure = async opts => {
    await new Promise(resolve => setImmediate(resolve));
    return ensure(opts);
  };
  const run = await h.manager.send('codex', { prompt: 'Start asynchronous session' });
  assert.equal(run.ok, true);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].prompt, /Start asynchronous session/);
  h.finish('codex'); await run.done;
});

test('streaming tool snapshots stay out of permanent history and an unfinished tool is published once as cancelled', async t => {
  const h = fixture(t), run = await h.manager.send('codex', { prompt: 'Inspect tool replay' });
  const c = h.manager.get(run.sessionId), runId = h.sent[0].session.gen;
  const emit = event => h.manager.capture('codex', { ...event, runId });
  emit({ type: 'gui:tool', id: 'done', name: 'Write', status: 'pending', output: '' });
  for (let index = 0; index < 1000; index++) emit({ type: 'gui:tool', id: 'done', name: 'Write', status: 'in_progress', output: 'DONE_PARTIAL_' + index });
  emit({ type: 'gui:tool', id: 'done', name: 'Write', status: 'completed', output: 'FINAL_OUTPUT' });
  emit({ type: 'gui:tool', id: 'open', name: 'Read', status: 'in_progress', output: 'OPEN_PARTIAL' });
  const tools = () => h.manager.rows(c).filter(row => row.role === 'tool');
  assert.deepEqual(tools().map(row => row.internal), [false]);
  assert.equal(h.manager.active.get(c.id).events.filter(event => event.type === 'gui:tool').length, 2);
  const activeReplay = h.manager.context(c, 'codex');
  assert.match(activeReplay, /FINAL_OUTPUT/);
  assert.doesNotMatch(activeReplay, /DONE_PARTIAL|OPEN_PARTIAL/);

  h.finish('codex', 'stopped', 'Stopped'); await run.done;
  const settled = tools().filter(row => JSON.parse(row.text).status === 'cancelled');
  assert.equal(settled.length, 1); assert.equal(settled[0].internal, false);
  assert.equal(JSON.parse(settled[0].text).id, 'open');
  assert.equal(tools().filter(row => JSON.parse(row.text).id === 'done' && !row.internal).length, 1);
  const stoppedReplay = h.manager.context(c, 'codex');
  assert.equal(stoppedReplay.match(/OPEN_PARTIAL/g)?.length, 1);
  assert.doesNotMatch(stoppedReplay, /DONE_PARTIAL/);
});

for (const message of ['HTTP 401: Authentication failed', 'HTTP 429: quota exceeded',
  'Compaction failed: HTTP 429: usage limit reached', 'HTTP 403: permission denied', 'Provider unavailable'])
  test('automatic compaction retains full context after ' + message, async t => {
    const h = fixture(t, { summarize: { available: () => true, run: async () => { throw new Error(message); } } });
    const c = h.manager.create('kimi'); h.manager.append(c, { role: 'user', text: 'ORIGINAL_CONTEXT_' + 'x'.repeat(30000) }); h.manager.save(c);
    const rows = h.manager.rows(c), segments = structuredClone(c.segments);
    await assert.rejects(h.manager.compact(c.id, { portable: true, automatic: true }), /original history is retained/i);
    assert.deepEqual(h.manager.rows(c), rows); assert.deepEqual(c.segments, segments);
    assert.equal(h.manager.busy(c.id), false); assert.notEqual(c.lastCompaction.route, 'local-fallback');
  });

test('a runtime update blocks that harness while other conversations stay available', async t => {
  let updating = true;
  const h = fixture(t, { assertAvailable: engine => {
    if (updating && engine === 'dsh') throw new Error('DeepSeek Harness is updating');
  } });
  const conversation = h.manager.create('dsh');
  await assert.rejects(h.manager.command('dsh', 'send', { sessionId: conversation.id, prompt: 'Wait' }), /updating/);
  await assert.rejects(h.manager.send('dsh', { sessionId: conversation.id, prompt: 'Scheduled check' }), /updating/);
  assert.equal(h.sent.length, 0);
  assert.equal(h.manager.rows(conversation).filter(row => row.role === 'user').length, 0);
  assert.ok((await h.manager.command('dsh', 'list-sessions', {})).sessions.some(row => row.id === conversation.id));
  assert.equal((await h.manager.command('claude', 'send', { prompt: 'Continue' })).ok, true);
  h.finish('claude');
  updating = false;
  assert.equal((await h.manager.command('dsh', 'send', { sessionId: conversation.id, prompt: 'Resume' })).ok, true);
  h.finish('dsh');
});

test('desktop sends keep the conversation harness until an explicit switch', async context => {
  const harness = fixture(context), manager = harness.manager;
  const conversation = manager.create('codex');
  assert.equal((await manager.list('claude', {})).sessions.find(row => row.id === conversation.id).currentEngine, 'codex');
  assert.equal(manager.load('claude', conversation.id).currentEngine, 'codex');
  await assert.rejects(manager.command('claude', 'send', { sessionId: conversation.id, prompt: 'Continue' }), /top selector/);
  assert.equal(conversation.currentEngine, 'codex');
  assert.equal(harness.sent.length, 0);

  await manager.switchEngine(conversation.id, 'claude', 'direct');
  const sent = await manager.command('claude', 'send', { sessionId: conversation.id, prompt: 'Continue' });
  assert.equal(sent.ok, true);
  harness.finish('claude');
  assert.equal(harness.restart().load('codex', conversation.id).currentEngine, 'claude');
});

test('reply read state is shared, monotonic, persisted and does not hide later replies', async context => {
  const harness = fixture(context);
  const conversation = harness.manager.create('codex', undefined, 'Replies');
  conversation.lastReplyAt = 1000;
  harness.manager.save(conversation);
  const updatedAt = conversation.updatedAt, seq = conversation.seq;
  assert.deepEqual(await harness.manager.command('codex', 'mark-reply-read', { id: conversation.id, at: 1000 }), { ok: true, replyReadAt: 1000 });
  assert.equal(harness.events.filter(event => event.type === 'conversation:read').length, 1);
  harness.manager.markReplyRead(conversation.id, 500);
  harness.manager.markReplyRead(conversation.id, 9000);
  assert.equal(harness.events.filter(event => event.type === 'conversation:read').length, 1);
  assert.equal(conversation.updatedAt, updatedAt);
  assert.equal(conversation.seq, seq);
  const restored = harness.restart();
  assert.equal(restored.load('codex', conversation.id).replyReadAt, 1000);
  restored.get(conversation.id).lastReplyAt = 2000;
  restored.markReplyRead(conversation.id, 1000);
  const listed = (await restored.list('codex', {})).sessions.find(session => session.id === conversation.id);
  assert.equal(listed.lastReplyAt, 2000);
  assert.equal(listed.replyReadAt, 1000);
  for (const at of [-1, NaN, '2000', null, 1.5]) assert.throws(() => restored.markReplyRead(conversation.id, at), /timestamp/);
});

async function nativeFixture(context, compact) {
  const harness = fixture(context);
  harness.drivers.codex.nativeCompaction = true;
  const ensure = harness.drivers.codex.ensure;
  harness.drivers.codex.ensure = options => {
    const session = ensure(options);
    session.compact = options => compact(session, options);
    return session;
  };
  const run = await harness.manager.send('codex', { prompt: 'Remember the original task' });
  harness.finish('codex'); await run.done;
  const conversation = harness.manager.get(run.sessionId);
  return { ...harness, conversation };
}

test('cancelling asynchronous session creation prevents a late dispatch and closes the session', async t => {
  const h = fixture(t), ensure = h.drivers.codex.ensure;
  let release, shutdowns = 0;
  h.drivers.codex.ensure = async options => {
    await new Promise(resolve => { release = resolve; });
    const session = ensure(options); session.shutdown = async () => { shutdowns++; }; return session;
  };
  const pending = h.manager.send('codex', { prompt: 'Cancel before the native session is ready' });
  await h.flush();
  const active = [...h.manager.active.values()][0];
  assert.ok(active); assert.equal(typeof release, 'function');
  assert.equal((await h.manager.cancel({ sessionId: active.c.id })).ok, true);
  release();
  const run = await pending;
  assert.equal(run.ok, true); assert.equal((await run.done).subtype, 'stopped');
  assert.equal(h.sent.length, 0); assert.equal(shutdowns, 1);
});

test('a late session creation failure does not replace a cancelled turn outcome', async t => {
  const h = fixture(t);
  let reject;
  h.drivers.codex.ensure = async () => new Promise((_, fail) => { reject = fail; });
  const pending = h.manager.send('codex', { prompt: 'Stop before session creation fails' });
  await h.flush();
  const active = [...h.manager.active.values()][0];
  assert.equal((await h.manager.cancel({ sessionId: active.c.id })).ok, true);
  reject(new Error('Late startup failure'));
  const run = await pending;
  assert.equal(run.ok, true); assert.equal((await run.done).subtype, 'stopped');
  assert.equal(h.sent.length, 0);
});

test('native compaction awaits asynchronous native session creation', async t => {
  const h = await nativeFixture(t, async () => ({ ok: true }));
  const ensure = h.drivers.codex.ensure;
  h.drivers.codex.ensure = async options => ensure(options);
  const result = await h.manager.compact(h.conversation.id);
  assert.equal(result.ok, true); assert.equal(result.native, true);
});

test('native compaction never materializes old tool history', async t => {
  const h = await nativeFixture(t, async () => ({ ok: true })), c = h.conversation;
  t.mock.method(h.manager, 'rows', () => { throw new Error('Full-history materialization must not happen'); });
  const result = await h.manager.compact(c.id);
  assert.equal(result.ok, true); assert.equal(result.native, true);
});

test('a temporary history lock preserves the running turn and failed appends do not advance its sequence', async t => {
  const h = fixture(t), run = await h.manager.send('codex', { prompt: 'Continue the task' });
  const active = h.manager.active.get(run.sessionId), c = active.c, write = fs.appendFileSync;
  const file = path.join(h.root, c.id + '.jsonl'); let attempts = 0;
  const denied = t.mock.method(fs, 'appendFileSync', (target, ...args) => {
    if (target === file && attempts++ < 2) throw Object.assign(new Error('locked'), { code: 'EBUSY', syscall: 'open' });
    return write(target, ...args);
  });
  h.manager.capture('codex', { type: 'gui:tool', id: 'work', name: 'commandExecution', output: 'ok', status: 'completed', runId: active.session.gen });
  denied.mock.restore(); assert.equal(attempts, 3); assert.equal(h.manager.busy(c.id), true);
  h.finish('codex'); assert.equal((await run.done).subtype, 'success');
  assert.equal(h.manager.rows(c).filter(row => row.role === 'tool').length, 1);
  const seq = c.seq, append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (target, ...args) => {
    if (target === file) throw Object.assign(new Error('disk full'), { code: 'ENOSPC', syscall: 'write' });
    return append(target, ...args);
  });
  assert.throws(() => h.manager.append(c, { role: 'user', text: 'not saved' }), /disk full/);
  assert.equal(c.seq, seq);
});

test('failed native compaction persistence does not append a success notice or advance its cursor', async context => {
  const h = await nativeFixture(context, async () => ({ ok: true })), c = h.conversation;
  const rows = h.manager.rows(c), seq = c.seq, cursor = c.segments.codex.cursor, write = fs.writeFileSync;
  const denied = context.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (String(file).startsWith(h.manager.file(c.id) + '.') && JSON.parse(data).segments.codex.cursor > cursor)
      throw Object.assign(new Error('native binding disk full'), { code: 'ENOSPC' });
    return write(file, data, ...args);
  });
  await assert.rejects(h.manager.compact(c.id), /native binding disk full/); denied.mock.restore();
  assert.deepEqual(h.manager.rows(c), rows); assert.equal(c.seq, seq); assert.equal(c.segments.codex.cursor, cursor);
  assert.equal(h.manager.busy(c.id), false); assert.equal(h.sent.length, 1);
});

test('native compaction stays completed when its diagnostic record cannot be written', async context => {
  const h = await nativeFixture(context, async () => ({ ok: true })), c = h.conversation, write = fs.writeFileSync;
  const denied = context.mock.method(fs, 'writeFileSync', (file, data, ...args) => {
    if (String(file).startsWith(h.manager.file(c.id) + '.') && JSON.parse(data).lastCompaction?.outcome === 'completed')
      throw Object.assign(new Error('native diagnostic disk full'), { code: 'ENOSPC' });
    return write(file, data, ...args);
  });
  const result = await h.manager.compact(c.id); denied.mock.restore();
  assert.equal(result.ok, true); assert.equal(result.native, true); assert.equal(h.manager.busy(c.id), false);
  const saved = JSON.parse(fs.readFileSync(h.manager.file(c.id), 'utf8'));
  assert.equal(saved.pending, null); assert.equal(saved.segments.codex.cursor, c.seq);
  assert.equal(h.manager.rows(c).filter(row => row.role === 'notice' && row.compaction?.native).length, 1);
});

function subscriptionFixture(t, engine = 'codex') {
  const h = fixture(t), bindings = new Map();
  const state = { activeId: 'a', accounts: ['a', 'b', 'c'].map(id => ({ id, signedIn: true, exhausted: false })) };
  h.drivers[engine].subscriptionAccounts = () => state;
  h.drivers[engine].settings = id => ({ connection: 'subscription', model: 'fixture', subscriptionId: bindings.get(id) });
  const ensure = h.drivers[engine].ensure;
  h.drivers[engine].ensure = opts => {
    const s = ensure(opts); s.settings = opts.settings;
    bindings.set(s.sessionId, opts.settings.subscriptionId); return s;
  };
  return { ...h, state };
}

function codexSelectionFixture(t, rateLimits = { primary: { usedPercent: 20 } }) {
  const h = subscriptionFixture(t), dataDir = path.join(h.root, 'accounts'), accountUpdates = [];
  const accounts = ['default', 'account-1', 'account-2'].map(id => ({ id }));
  h.setConfig({ subscriptionAccounts: { codex: accounts }, subscriptionActive: { codex: 'default' } });
  for (const { id } of accounts) {
    const dir = id === 'default' ? path.join(dataDir, 'codex') : path.join(dataDir, 'subscription-accounts', 'codex', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'account-state.json'), JSON.stringify({ account: { email: id + '@example.com' },
      models: [{ id: 'fixture' }], rateLimits: id === 'default' ? rateLimits : { primary: { usedPercent: 20 } } }));
  }
  const options = { dataDir, loadConfig: h.args.loadConfig, saveConfig: h.args.saveConfig,
    runtimes: () => ({ locate: () => null }), onAccount: state => accountUpdates.push(state) };
  const codex = createCodex(options);
  h.drivers.codex.subscriptionAccounts = () => codex.accountState();
  h.drivers.codex.syncSubscriptionAccount = codex.syncAccountSelection;
  const progress = (sent = h.sent.at(-1)) => h.manager.capture('codex', { type: 'stream_event', runId: sent.session.gen,
    conversationId: sent.opts.conversationId, session_id: sent.session.sessionId,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working' } } });
  return { ...h, codex, accountUpdates, progress, options };
}

test('a subscription turn resolves the saved model against the serving account before it starts', async t => {
  const h = subscriptionFixture(t), notices = [];
  h.manager.onStatus = notice => notices.push(notice);
  h.drivers.codex.resolveSubscriptionModel = async (accountId, model) =>
    model === 'fixture' ? { model: 'account-model', name: 'Account Model', previous: model } : null;
  const run = await h.manager.send('codex', { prompt: 'Continue on this account' });
  assert.equal(h.sent[0].opts.settings.model, 'account-model');
  assert.match(notices.map(notice => notice.text).join('\n'),
    /This account does not offer fixture\. Continuing with Account Model\./);
  assert.ok(h.events.some(event => event.type === 'conversation:model-changed'
    && event.session_id === run.sessionId && event.model === 'account-model'));
  // The resolved model is what the conversation keeps for its next turn.
  assert.equal(h.manager.settings('codex', run.sessionId).model, 'account-model');
  h.finish('codex'); await run.done;
});

test('a subscription turn keeps its model when the account offers it', async t => {
  const h = subscriptionFixture(t), notices = [];
  h.manager.onStatus = notice => notices.push(notice);
  h.drivers.codex.resolveSubscriptionModel = async () => null;
  const run = await h.manager.send('codex', { prompt: 'Continue on this account' });
  assert.equal(h.sent[0].opts.settings.model, 'fixture');
  assert.deepEqual(notices, []);
  assert.equal(h.events.some(event => event.type === 'conversation:model-changed'), false);
  h.finish('codex'); await run.done;
});

for (const [name, credits] of [['positive', { balance: '15', hasCredits: true }], ['unknown', null],
  ['unlimited', { balance: '0', unlimited: true }]]) test('Codex retains its selected account and native thread with full windows and ' + name + ' credits', async t => {
  const h = codexSelectionFixture(t, { primary: { usedPercent: 100 }, credits });
  const first = await h.manager.send('codex', { prompt: 'Remember the task' });
  assert.equal(h.sent[0].opts.settings.subscriptionId, 'default');
  h.finish('codex'); await first.done;
  const next = await h.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'default');
  assert.equal(h.sent.at(-1).opts.sessionId, h.sent[0].session.sessionId);
  h.finish('codex'); await next.done;
  assert.equal(h.accountUpdates.length, 0);
});

for (const metadata of [false, true]) test('Codex switches after native retries are exhausted even with credits remaining, metadata=' + metadata, async t => {
  const h = codexSelectionFixture(t, { primary: { usedPercent: 100 }, credits: { balance: '15', hasCredits: true } });
  const run = await h.manager.send('codex', { prompt: 'Finish the original task' });
  const session = h.sent[0].session;
  assert.equal(h.sent[0].opts.settings.subscriptionId, 'default');
  session.running = false;
  h.manager.capture('codex', { type: 'result', subtype: 'error', is_error: true, runId: session.gen, session_id: session.sessionId,
    result: metadata ? 'Connection failed' : 'exceeded retry limit',
    ...(metadata ? { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } } : {}) });
  await h.flush();
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  assert.match(h.sent.at(-1).prompt, /Finish the original task/);
  h.finish('codex');
  assert.equal((await run.done).is_error, false);
  assert.equal(h.codex.accountState().activeId, 'account-1');
  assert.equal(h.manager.rows(h.manager.get(run.sessionId)).filter(row => row.role === 'user').length, 1);
});

for (const mode of ['disabled', 'pending-tool', 'pending-permission', 'no-backup']) test('Codex retry exhaustion respects ' + mode, async t => {
  const h = subscriptionFixture(t);
  if (mode === 'disabled') h.setConfig({ subscriptionAutoSwitch: { codex: false } });
  if (mode === 'no-backup') h.state.accounts = h.state.accounts.slice(0, 1);
  const run = await h.manager.send('codex', { prompt: 'Task' });
  const active = h.manager.active.get(run.sessionId);
  if (mode === 'pending-tool') h.manager.capture('codex', { type: 'gui:tool', id: 'unfinished', status: 'running', runId: active.session.gen });
  if (mode === 'pending-permission') active.permissions.set('approval', {});
  h.finish('codex', 'error', 'exceeded retry limit');
  assert.equal((await run.done).is_error, true);
  await h.flush();
  assert.equal(h.sent.length, 1);
});

test('Codex retry exhaustion tries each account once and stops after all accounts fail', async t => {
  const h = subscriptionFixture(t), run = await h.manager.send('codex', { prompt: 'Task' });
  for (let index = 0; index < 3; index++) {
    h.finish('codex', 'error', 'exceeded retry limit'); await h.flush();
  }
  assert.equal((await run.done).is_error, true);
  assert.deepEqual(h.sent.map(sent => sent.opts.settings.subscriptionId), ['a', 'b', 'c']);
  assert.equal(h.manager.busy(run.sessionId), false);
});

test('Codex compaction retains retry exhaustion metadata when choosing a backup', async t => {
  const h = subscriptionFixture(t), c = h.manager.create('codex');
  h.manager.append(c, { role: 'user', text: 'Preserve the task' });
  const pending = h.manager.compact(c.id);
  await h.flush();
  const session = h.sent.at(-1).session;
  session.running = false;
  h.manager.capture('codex', { type: 'result', subtype: 'error', is_error: true, runId: session.gen, session_id: session.sessionId,
    result: 'Connection failed', codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 503 } } });
  await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'b');
  h.finish('codex', 'success', 'Preserved task summary');
  assert.equal((await pending).ok, true);
});

for (const engine of ['codex', 'kimi']) test(engine + ' compaction quota fallback retries only the failed fragment and pins the backup', async t => {
  const h = subscriptionFixture(t, engine), c = h.manager.create(engine);
  c.engineSettings[engine].contextWindow = 6000;
  for (let index = 0; index < 3; index++) h.manager.append(c, { role: 'tool', text: 'SOURCE_' + index + ' ' + 'x'.repeat(9000) });
  const pending = h.manager.compact(c.id).catch(error => error);
  let firstPrompt, failedPrompt, settled = false;
  pending.finally(() => { settled = true; });
  for (let guard = 0; !settled || h.manager.switching.has(c.id); guard++) {
    assert.ok(guard < 80);
    await h.flush();
    const running = h.sent.filter(item => item.session.running);
    if (!running.length) continue;
    for (const item of running) {
      if (!item.session.running) continue;
      const merge = /Summaries to merge/.test(item.prompt);
      if (!firstPrompt && !merge && item.prompt.includes('SOURCE_0')) {
        firstPrompt = item.prompt;
        h.finish(engine, 'success', 'First completed fragment', item.session);
      } else if (!merge && item.prompt !== firstPrompt && item.opts.settings.subscriptionId === 'a') {
        failedPrompt ||= item.prompt;
        if (item.prompt === failedPrompt) h.finish(engine, 'error', 'You\u2019ve hit your usage limit.', item.session);
        else h.finish(engine, 'success', 'Recovered working context', item.session);
      } else h.finish(engine, 'success', 'Recovered working context', item.session);
    }
    await h.flush();
  }
  const result = await pending;
  assert.equal(result.ok, true, result.message);
  assert.equal(h.sent.filter(sent => sent.prompt === firstPrompt).length, 1);
  assert.equal(h.sent.filter(sent => sent.prompt === failedPrompt).at(-1).opts.settings.subscriptionId, 'b');
  assert.match(fs.readFileSync(result.file, 'utf8'), /Recovered working context/);
  assert.equal(c.lastCompaction.outcome, 'completed');
});

test('Codex pre-send compaction fallback continues the original message and persists the serving account', async t => {
  const h = codexSelectionFixture(t), c = h.manager.create('codex');
  c.engineSettings.codex.contextWindow = 6000;
  h.manager.append(c, { role: 'tool', text: 'OLD_CONTEXT ' + 'x'.repeat(18000) });
  const pending = h.manager.send('codex', { sessionId: c.id, prompt: 'Finish the original request' }).catch(error => error);
  await h.flush();
  let settled = false, failedPrompt = '';
  pending.finally(() => { settled = true; });
  for (let guard = 0; !settled; guard++) {
    assert.ok(guard < 80);
    await h.flush();
    const summaries = h.sent.filter(item => item.session.running
      && /History fragment|Summaries to merge/.test(item.prompt));
    for (const item of summaries) {
      if (!/History fragment/.test(item.prompt)) h.finish('codex', 'success', 'Recovered working context', item.session);
      else if (!failedPrompt) {
        failedPrompt = item.prompt;
        h.finish('codex', 'error', 'Usage limit reached', item.session);
      } else if (item.prompt === failedPrompt && item.opts.settings.subscriptionId === 'default') {
        h.finish('codex', 'error', 'Usage limit reached', item.session);
      } else h.finish('codex', 'success', 'Recovered working context', item.session);
    }
    if (!summaries.length) await h.flush();
  }
  const run = await pending;
  assert.equal(run.ok, true, run.message);
  const summary = h.sent.find(item => /History fragment|Summaries to merge/.test(item.prompt));
  assert.ok(summary);
  assert.equal(h.sent.filter(item => item.prompt === failedPrompt).at(-1).opts.settings.subscriptionId, 'account-1');
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  assert.match(h.sent.at(-1).prompt, /Recovered working context[\s\S]*Finish the original request/);
  h.progress(); h.finish('codex'); await run.done;
  assert.equal(h.codex.accountState().activeId, 'account-1');
  assert.equal(createCodex(h.options).accountState().activeId, 'account-1');
  assert.equal(h.manager.rows(c).filter(row => row.role === 'user').length, 1);
  assert.equal(h.events.filter(event => event.type === 'conversation:started').length, 1);
  assert.equal(h.accountUpdates.length, 1);
});

for (const [failure, codexErrorInfo] of [['Usage limit reached'], ['401 authentication failed'],
  ['Connection failed', { responseTooManyFailedAttempts: { httpStatusCode: 503 } }]]) test('Codex native compaction account fallback preserves the native binding until its summary is saved: ' + failure, async t => {
  const h = codexSelectionFixture(t), ensure = h.drivers.codex.ensure;
  h.drivers.codex.nativeCompaction = true;
  h.drivers.codex.ensure = options => {
    const session = ensure(options);
    session.compact = async () => { throw Object.assign(new Error(failure), { codexErrorInfo }); };
    return session;
  };
  const run = await h.manager.send('codex', { prompt: 'Remember the task' });
  h.finish('codex'); await run.done;
  const c = h.manager.get(run.sessionId), original = c.segments.codex.nativeId;
  const pending = h.manager.compact(c.id);
  await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  assert.equal(h.sent.at(-1).opts.sessionId, null);
  assert.equal(c.segments.codex.nativeId, original);
  assert.equal(c.segments.codex.nativeCompactionUnsupported, undefined);
  h.finish('codex', 'success', 'Preserved task summary');
  assert.equal((await pending).ok, true);
  assert.equal(c.retiredSegments.at(-1).nativeId, original);
  assert.equal(c.lastCompaction.reason, 'native-subscription-failure');
  assert.equal(h.codex.accountState().activeId, 'account-1');
});

for (const [failure, options] of [['Usage limit reached', {}], ['Retry limit reached', { manualFallback: true }],
  ['Retry limit reached', { automatic: true, portable: true }]]) test('Codex compaction keeps its history and selection when all accounts fail: ' + failure + ' ' + JSON.stringify(options), async t => {
  const h = codexSelectionFixture(t), c = h.manager.create('codex');
  h.manager.append(c, { role: 'user', text: 'Preserve the original task' });
  const pending = h.manager.compact(c.id, options).catch(error => error);
  for (let index = 0; index < 3; index++) {
    await h.flush(); h.finish('codex', 'error', failure);
  }
  assert.ok((await pending).message.includes(failure));
  assert.deepEqual(h.sent.map(sent => sent.opts.settings.subscriptionId), ['default', 'account-1', 'account-2']);
  assert.deepEqual(h.manager.rows(c).filter(row => !row.internal).map(row => row.text), ['Preserve the original task']);
  assert.equal(h.manager.busy(c.id), false);
  assert.equal(h.codex.accountState().activeId, 'default');
  assert.equal(h.accountUpdates.length, 0);
});

for (const mode of ['disabled', 'unavailable', 'pending-tool', 'ordinary-error']) test('Codex compaction does not rotate accounts for ' + mode, async t => {
  const h = subscriptionFixture(t), c = h.manager.create('codex');
  if (mode === 'disabled') h.setConfig({ subscriptionAutoSwitch: { codex: false } });
  if (mode === 'unavailable') {
    h.state.accounts[1].signedIn = false;
    h.state.accounts[2].exhausted = true;
  }
  h.manager.append(c, { role: 'user', text: 'Preserve the task' });
  const pending = h.manager.compact(c.id).catch(error => error);
  await h.flush();
  if (mode === 'pending-tool') h.manager.capture('codex', { type: 'gui:tool', id: 'unfinished', status: 'running', runId: h.sent.at(-1).session.gen });
  const message = mode === 'ordinary-error' ? 'Provider unavailable' : 'Usage limit reached';
  h.finish('codex', 'error', message);
  assert.match((await pending).message, new RegExp(message));
  assert.equal(h.sent.length, 1);
  assert.equal(h.manager.busy(c.id), false);
});

test('Codex compaction authentication fallback remains available when quota switching is disabled', async t => {
  const h = subscriptionFixture(t), c = h.manager.create('codex');
  h.setConfig({ subscriptionAutoSwitch: { codex: false } });
  h.manager.append(c, { role: 'user', text: 'Task' });
  const pending = h.manager.compact(c.id);
  await h.flush(); h.finish('codex', 'error', '401 authentication failed'); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'b');
  h.finish('codex', 'success', 'Task summary');
  assert.equal((await pending).ok, true);
});

test('cancelling Codex compaction during backup preparation never dispatches the backup or updates its card', async t => {
  const h = codexSelectionFixture(t), c = h.manager.create('codex');
  h.manager.append(c, { role: 'user', text: 'Task' });
  const pending = h.manager.compact(c.id).catch(error => error);
  await h.flush();
  let release;
  h.manager.prepare = () => new Promise(resolve => { release = resolve; });
  h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  assert.equal(typeof release, 'function');
  const cancelled = h.manager.cancel({ sessionId: c.id });
  release();
  await cancelled;
  assert.match((await pending).message, /canceled/i);
  await h.flush();
  assert.equal(h.sent.length, 1);
  assert.equal(h.codex.accountState().activeId, 'default');
  assert.equal(h.accountUpdates.length, 0);
  assert.equal(h.manager.busy(c.id), false);
});

test('Codex manual account selection during compaction wins over a late backup summary', async t => {
  const h = codexSelectionFixture(t), c = h.manager.create('codex');
  h.manager.append(c, { role: 'user', text: 'Task' });
  const pending = h.manager.compact(c.id);
  await h.flush(); h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  h.codex.handlers['account-select']({ id: 'account-2' });
  const updates = h.accountUpdates.length;
  h.finish('codex', 'success', 'Recovered task summary');
  assert.equal((await pending).ok, true);
  assert.equal(h.codex.accountState().activeId, 'account-2');
  assert.equal(h.accountUpdates.length, updates);
});

test('Codex compaction fallback excludes failed summary accounts from subsequent user-turn recovery', async t => {
  const h = codexSelectionFixture(t), c = h.manager.create('codex');
  c.engineSettings.codex.contextWindow = 6000;
  h.manager.append(c, { role: 'tool', text: 'x'.repeat(18000) });
  const pending = h.manager.send('codex', { sessionId: c.id, prompt: 'Continue the task' });
  await h.flush(); h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  let failedSummaryPrompt = '';
  while (h.manager.switching.has(c.id)) {
    const running = h.sent.filter(item => item.session.running);
    for (const item of running) {
      const summary = /History fragment/.test(item.prompt);
      if (summary && !failedSummaryPrompt) {
        failedSummaryPrompt = item.prompt;
        h.finish('codex', 'error', 'Usage limit reached', item.session);
      } else if (summary && item.prompt === failedSummaryPrompt && item.opts.settings.subscriptionId === 'default') {
        h.finish('codex', 'error', 'Usage limit reached', item.session);
      } else h.finish('codex', 'success', 'Recovered context', item.session);
    }
    await h.flush();
  }
  const run = await pending;
  const nextTurn = h.sent.filter(item => item.session.running).at(-1);
  assert.equal(nextTurn.opts.settings.subscriptionId, 'account-1');
  h.finish('codex', 'error', 'Usage limit reached', nextTurn.session); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-2');
  h.progress(); h.finish('codex'); await run.done;
  assert.equal(h.codex.accountState().activeId, 'account-2');
  assert.equal(h.manager.rows(c).filter(row => row.role === 'user').length, 1);
});

test('Codex overflow recovery can switch accounts inside compaction and resume the same logical turn', async t => {
  const h = codexSelectionFixture(t), run = await h.manager.send('codex', { prompt: 'Finish the original task' });
  h.finish('codex', 'error', 'context_length_exceeded'); await h.flush();
  assert.match(h.sent.at(-1).prompt, /compact working context/);
  h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  h.finish('codex', 'success', 'Preserved task summary'); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  assert.match(h.sent.at(-1).prompt, /Preserved task summary[\s\S]*Finish the original task/);
  h.progress(); h.finish('codex'); await run.done;
  assert.equal(h.codex.accountState().activeId, 'account-1');
  assert.equal(h.manager.rows(h.manager.get(run.sessionId)).filter(row => row.role === 'user').length, 1);
  assert.equal(h.events.filter(event => event.type === 'conversation:started').length, 1);
  assert.equal(h.events.filter(event => event.type === 'conversation:continued').length, 1);
});

test('Codex compaction account rotation stops after twelve attempts', async t => {
  const h = subscriptionFixture(t), c = h.manager.create('codex');
  h.state.accounts = ['a', ...Array.from({ length: 20 }, (_, index) => 'backup-' + index)]
    .map(id => ({ id, signedIn: true, exhausted: false }));
  h.manager.append(c, { role: 'user', text: 'Preserve the task' });
  const pending = h.manager.compact(c.id).catch(error => error);
  for (let index = 0; index < 12; index++) {
    await h.flush(); h.finish('codex', 'error', 'Usage limit reached');
  }
  assert.match((await pending).message, /Usage limit reached/);
  assert.equal(h.sent.length, 12);
  assert.equal(new Set(h.sent.map(sent => sent.opts.settings.subscriptionId)).size, 12);
  assert.equal(h.manager.busy(c.id), false);
});

test('Codex quota fallback persists and broadcasts the serving account without returning to stale quota', async t => {
  const h = codexSelectionFixture(t), run = await h.manager.send('codex', { prompt: 'Finish this task' });
  const original = h.sent[0];
  h.finish('codex', 'error', '429 quota exhausted'); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  assert.equal(h.codex.accountState().activeId, 'default', 'Opening a native thread alone does not prove the backup can serve');
  h.progress();
  const state = h.accountUpdates.at(-1);
  assert.equal(state.activeId, 'account-1');
  assert.deepEqual(state.accounts.filter(account => account.active).map(account => account.id), ['account-1']);
  assert.equal(state.account.email, 'account-1@example.com');
  assert.equal(h.args.loadConfig().subscriptionActive.codex, 'account-1');
  assert.equal(createCodex(h.options).accountState().activeId, 'account-1', 'The selection survives a restart');
  assert.equal(h.drivers.codex.settings(original.session.sessionId).subscriptionId, 'default', 'Existing native bindings stay isolated');
  h.finish('codex'); await run.done;
  const next = await h.manager.send('codex', { sessionId: run.sessionId, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  h.finish('codex'); await next.done;
  assert.equal(h.accountUpdates.length, 1);
});

test('Codex preflight quota fallback updates the current account on a successful result without stream output', async t => {
  const h = codexSelectionFixture(t);
  const accountFile = path.join(h.options.dataDir, 'codex', 'account-state.json');
  const state = JSON.parse(fs.readFileSync(accountFile));
  state.rateLimits = { primary: { usedPercent: 100 }, credits: { balance: '0' } };
  fs.writeFileSync(accountFile, JSON.stringify(state));
  // Reload the cache before a new turn observes the exhausted account.
  const codex = createCodex(h.options);
  h.drivers.codex.subscriptionAccounts = () => codex.accountState();
  h.drivers.codex.syncSubscriptionAccount = codex.syncAccountSelection;
  const run = await h.manager.send('codex', { prompt: 'Use available quota' });
  assert.equal(h.sent[0].opts.settings.subscriptionId, 'account-1');
  assert.equal(codex.accountState().activeId, 'default');
  h.finish('codex'); await run.done;
  assert.equal(codex.accountState().activeId, 'account-1');
  assert.equal(h.accountUpdates.length, 1);
});

test('Codex later recovery can promote another serving backup in the same turn', async t => {
  const h = codexSelectionFixture(t), run = await h.manager.send('codex', { prompt: 'Task' });
  h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  h.progress();
  assert.equal(h.codex.accountState().activeId, 'account-1');
  h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-2');
  h.progress();
  assert.equal(h.codex.accountState().activeId, 'account-2');
  h.finish('codex'); await run.done;
  assert.deepEqual(h.accountUpdates.map(state => state.activeId), ['account-1', 'account-2']);
});

test('Codex failed or cancelled account attempts leave the current card unchanged', async t => {
  for (const cancelled of [false, true]) {
    const h = codexSelectionFixture(t), run = await h.manager.send('codex', { prompt: 'Task' });
    h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
    if (cancelled) await h.manager.cancel({ sessionId: run.sessionId, runId: run.runId });
    else {
      h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
      h.finish('codex', 'error', 'Usage limit reached');
    }
    await run.done;
    assert.equal(h.codex.accountState().activeId, 'default');
    assert.equal(h.accountUpdates.length, 0);
  }
});

for (const reselectOriginal of [false, true]) test('Codex manual selection wins over delayed account recovery, reselect original ' + reselectOriginal, async t => {
  const h = codexSelectionFixture(t), run = await h.manager.send('codex', { prompt: 'Task' });
  let release;
  h.manager.prepare = () => new Promise(resolve => { release = resolve; });
  h.finish('codex', 'error', '429 quota exhausted'); await h.flush();
  h.codex.handlers['account-select']({ id: 'account-2' });
  if (reselectOriginal) h.codex.handlers['account-select']({ id: 'default' });
  const chosen = h.codex.accountState().activeId, updates = h.accountUpdates.length;
  release(); await h.flush();
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'account-1');
  h.progress(); h.finish('codex'); await run.done;
  assert.equal(h.codex.accountState().activeId, chosen);
  assert.equal(h.accountUpdates.length, updates, 'The late backup must not broadcast a replacement choice');
});

test('Codex concurrent account recovery cannot undo a newer selection or rebind another running conversation', async t => {
  const h = codexSelectionFixture(t);
  const first = await h.manager.send('codex', { prompt: 'First task' });
  const original = h.sent[0];
  const second = await h.manager.send('codex', { prompt: 'Second task' });
  h.finish('codex', 'error', 'Usage limit reached', original.session); await h.flush();
  const backup = h.sent.at(-1); h.progress(backup);
  assert.equal(h.codex.accountState().activeId, 'account-1');
  const other = h.sent.find(sent => sent.opts.conversationId === second.sessionId);
  h.progress(other);
  assert.equal(h.codex.accountState().activeId, 'account-1');
  assert.equal(other.session.settings.subscriptionId, 'default');
  h.finish('codex', 'error', 'Usage limit reached', other.session); await h.flush();
  h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  const thirdAccount = h.sent.at(-1);
  assert.equal(thirdAccount.opts.settings.subscriptionId, 'account-2');
  h.progress(thirdAccount);
  assert.equal(h.codex.accountState().activeId, 'account-1', 'The earlier-started turn cannot replace the newer selection');
  assert.equal(backup.session.settings.subscriptionId, 'account-1');
  h.finish('codex', 'success', 'First complete', backup.session); await first.done;
  h.finish('codex', 'success', 'Second complete', thirdAccount.session); await second.done;
  assert.equal(h.accountUpdates.length, 1);
});

for (const engine of ENGINES) test(engine + ' receives global memory independently of model, MCP and connection', async t => {
  const h = fixture(t);
  const directory = path.join(h.root, 'shared memory');
  h.setConfig({ memoryDirectory: directory });
  if (['codex', 'kimi', 'antigravity'].includes(engine))
    h.drivers[engine].settings = () => ({ model: 'fixture', connection: 'subscription' });
  const first = await h.manager.send(engine, { prompt: 'Use my preferences' }, { goalToolsDisabled: true });
  assert.ok(h.sent.at(-1).prompt.includes(JSON.stringify(directory)));
  assert.match(h.sent.at(-1).prompt, /file tools to read its index/);
  assert.ok(h.sent.at(-1).prompt.endsWith('Use my preferences'));
  assert.equal(h.manager.rows(h.manager.get(first.sessionId)).find(row => row.role === 'user').text, 'Use my preferences');
  h.finish(engine); await first.done;

  const replacement = path.join(h.root, 'another folder');
  h.setConfig({ memoryDirectory: replacement });
  const second = await h.manager.send(engine, { sessionId: first.sessionId, prompt: 'Continue' });
  assert.ok(h.sent.at(-1).prompt.includes(JSON.stringify(replacement)));
  assert.ok(!h.sent.at(-1).prompt.includes(JSON.stringify(directory)));
  h.finish(engine); await second.done;

  h.setConfig({ memoryDirectory: '' });
  const manager = h.restart();
  const fork = manager.fork(engine, { sessionId: first.sessionId });
  for (const sessionId of [first.sessionId, fork.id]) {
    const cleared = await manager.send(engine, { sessionId, prompt: 'Continue without memory' });
    assert.match(h.sent.at(-1).prompt, /global memory is disabled/);
    assert.ok(!h.sent.at(-1).prompt.includes(JSON.stringify(replacement)));
    h.finish(engine); await cleared.done;
  }
});

test('global memory is excluded from auxiliary summary turns and refreshed for steering', async t => {
  const h = fixture(t);
  h.setConfig({ memoryDirectory: path.join(h.root, 'memory') });
  const run = await h.manager.send('codex', { prompt: 'Work' });
  let steered;
  h.sent.at(-1).session.steerUserMessage = async prompt => { steered = prompt; };
  const replacement = path.join(h.root, 'replacement');
  h.setConfig({ memoryDirectory: replacement });
  await h.manager.steer('codex', { sessionId: run.sessionId, runId: run.runId, prompt: 'Change direction' });
  assert.ok(steered.includes(JSON.stringify(replacement)));
  assert.ok(steered.endsWith('Change direction'));
  h.finish('codex'); await run.done;
  const summary = await h.manager.send('codex', { sessionId: run.sessionId },
    { internal: true, fresh: true, ephemeral: true, promptOverride: 'Summarize only' });
  assert.equal(h.sent.at(-1).prompt, 'Summarize only');
  h.finish('codex'); await summary.done;
});

for (const engine of ENGINES) test(engine + ' reuses a native context across turns and restart without replaying compacted history', async context => {
  const h = ['codex', 'kimi'].includes(engine) ? subscriptionFixture(context, engine) : fixture(context);
  h.drivers[engine].nativeAutoCompaction = engine !== 'grok';
  const first = await h.manager.send(engine, { prompt: 'Original task' });
  const c = h.manager.get(first.sessionId);
  h.manager.append(c, { role: 'tool', text: 'ALREADY_IN_NATIVE_CONTEXT '.repeat(30000) });
  h.manager.capture(engine, { type: 'gui:usage', runId: h.sent.at(-1).session.gen,
    usage: { input_tokens: 1000, context_window: 20000 } });
  h.finish(engine); await first.done;
  const nativeId = c.segments[engine].nativeId;
  const manager = h.restart();
  manager.compact = async () => { throw new Error('The native context should have been reused'); };
  const next = await manager.send(engine, { sessionId: c.id, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(h.sent.at(-1).prompt, 'Continue');
  if (['codex', 'kimi'].includes(engine)) assert.equal(manager.get(c.id).segments[engine].contextSettings.subscriptionId, 'a');
  h.finish(engine); await next.done;
  assert.equal(Object.keys(manager.get(c.id).modelSessions || {}).length, 0);
});

for (const engine of ['codex', 'kimi']) for (const location of ['active', 'parked'])
test(engine + ' repairs legacy account-less ' + location + ' bindings before replay pressure triggers compaction', async context => {
  const h = subscriptionFixture(context, engine);
  h.drivers[engine].nativeCompaction = true;
  const first = await h.manager.send(engine, { prompt: 'Original task' });
  const c = h.manager.get(first.sessionId);
  h.manager.append(c, { role: 'tool', text: 'OLD_TOOL_DATA '.repeat(80000) });
  h.finish(engine); await first.done;
  const segment = c.segments[engine], nativeId = segment.nativeId;
  delete segment.contextSettings.subscriptionId;
  segment.bindingKey = h.manager.bindingKey(engine, segment.contextSettings);
  if (location === 'parked') {
    c.modelSessions = { [segment.bindingKey]: { engine, ...segment } };
    delete c.segments[engine];
  }
  h.manager.save(c);
  const manager = h.restart();
  manager.compact = async () => { throw new Error('Legacy native context was needlessly rebuilt'); };
  const next = await manager.send(engine, { sessionId: c.id, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(h.sent.at(-1).prompt, 'Continue');
  h.finish(engine); await next.done;
  assert.equal(manager.get(c.id).segments[engine].contextSettings.subscriptionId, 'a');
  assert.equal(Object.keys(manager.get(c.id).modelSessions || {}).length, 0);
});

for (const engine of ['codex', 'kimi']) test(engine + ' same-account subscription continues to use native manual compaction', async context => {
  const h = subscriptionFixture(context, engine);
  let compactedId;
  h.drivers[engine].nativeCompaction = true;
  const ensure = h.drivers[engine].ensure;
  h.drivers[engine].ensure = opts => {
    const session = ensure(opts);
    session.compact = async () => { compactedId = opts.sessionId; };
    return session;
  };
  const first = await h.manager.send(engine, { prompt: 'Task' }); h.finish(engine); await first.done;
  const nativeId = h.manager.get(first.sessionId).segments[engine].nativeId;
  const second = await h.manager.send(engine, { sessionId: first.sessionId, prompt: 'Continue' }); h.finish(engine); await second.done;
  const result = await h.manager.compact(first.sessionId);
  assert.equal(result.native, true);
  assert.equal(compactedId, nativeId);
  assert.equal(h.sent.length, 2);
});

for (const engine of ['kimi', 'codex']) {
  test(engine + ' native manual compaction crosses a compatible subscription model switch', async context => {
    const h = subscriptionFixture(context, engine);
    h.drivers[engine].nativeCompaction = true;
    const compacted = [];
    const ensure = h.drivers[engine].ensure;
    h.drivers[engine].ensure = opts => {
      const session = ensure(opts);
      session.compact = async () => { compacted.push({ id: opts.sessionId, model: opts.settings.model }); return { ok: true }; };
      return session;
    };
    const first = await h.manager.send(engine, { prompt: 'Task' }); h.finish(engine); await first.done;
    const c = h.manager.get(first.sessionId), nativeId = c.segments[engine].nativeId;
    h.manager.saveSettings(engine, { sessionId: c.id, model: 'highspeed' });
    const decision = h.manager.nativeCompactionDecision(c, engine);
    assert.equal(decision.eligible, true);
    assert.equal(decision.modelChanged, true);
    assert.equal((await h.manager.compact(c.id)).native, true);
    assert.deepEqual(compacted, [{ id: nativeId, model: 'fixture' }]);
    assert.equal(c.segments[engine].nativeId, nativeId);
    const next = await h.manager.send(engine, { sessionId: c.id, prompt: 'Continue with the new model' });
    assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
    assert.equal(h.sent.at(-1).opts.settings.model, 'highspeed');
    assert.equal(h.sent.at(-1).prompt, 'Continue with the new model');
    h.finish(engine); await next.done;
  });

  test(engine + ' native model switches still reject incompatible connections, accounts and windows', async context => {
    const h = subscriptionFixture(context, engine);
    h.drivers[engine].nativeCompaction = true;
    const first = await h.manager.send(engine, { prompt: 'Task' }); h.finish(engine); await first.done;
    const c = h.manager.get(first.sessionId), settings = h.manager.settings(engine, c.id);
    for (const patch of [{ connection: 'api' }, { subscriptionId: 'b' }, { contextWindow: 65536 }]) {
      const decision = h.manager.nativeCompactionDecision(c, engine, { ...settings, model: 'highspeed', ...patch });
      assert.equal(decision.eligible, false);
      assert.equal(decision.reason, 'model-changed');
    }
  });

  test(engine + ' native automatic compaction owns pressure after a compatible model switch', async context => {
    const h = subscriptionFixture(context, engine);
    h.drivers[engine].nativeCompaction = true;
    const first = await h.manager.send(engine, { prompt: 'Task' }); h.finish(engine); await first.done;
    const c = h.manager.get(first.sessionId), nativeId = c.segments[engine].nativeId;
    c.engineSettings[engine].contextWindow = 1000;
    c.segments[engine].contextSettings.contextWindow = 1000;
    h.manager.append(c, { role: 'tool', text: 'Already native history '.repeat(1000) });
    c.segments[engine].cursor = c.seq;
    h.manager.saveSettings(engine, { sessionId: c.id, model: 'highspeed' });
    h.manager.compact = async () => { throw new Error('Portable compaction should not run'); };
    const next = await h.manager.send(engine, { sessionId: c.id, prompt: 'Continue' });
    assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
    assert.equal(h.sent.at(-1).opts.settings.model, 'highspeed');
    assert.equal(h.sent.at(-1).prompt, 'Continue');
    h.finish(engine); await next.done;
  });

  test(engine + ' cross-model native failure summarizes with the requested new model', async context => {
    const h = subscriptionFixture(context, engine);
    h.drivers[engine].nativeCompaction = true;
    const compacted = [];
    const ensure = h.drivers[engine].ensure;
    h.drivers[engine].ensure = opts => {
      const session = ensure(opts);
      session.compact = async () => {
        compacted.push(opts.settings.model);
        throw Object.assign(new Error('Unsupported'), { code: -32601 });
      };
      return session;
    };
    const first = await h.manager.send(engine, { prompt: 'Task' }); h.finish(engine); await first.done;
    const c = h.manager.get(first.sessionId);
    h.manager.saveSettings(engine, { sessionId: c.id, model: 'highspeed' });
    const pending = h.manager.compact(c.id);
    await h.flush();
    assert.deepEqual(compacted, ['fixture']);
    assert.equal(h.sent.at(-1).opts.settings.model, 'highspeed');
    h.finish(engine, 'success', 'Portable summary');
    assert.ok((await pending).file);
  });
}

test('Codex native model migration compares effective context windows', async context => {
  const h = subscriptionFixture(context, 'codex');
  h.drivers.codex.nativeCompaction = true;
  const first = await h.manager.send('codex', { prompt: 'Task' }); h.finish('codex'); await first.done;
  const c = h.manager.get(first.sessionId), settings = h.manager.settings('codex', c.id);
  c.segments.codex.nativeContextWindow = 475000;
  const smaller = h.manager.nativeCompactionDecision(c, 'codex', { ...settings, model: 'short', contextWindow: 131072 });
  assert.equal(smaller.eligible, false);
  assert.equal(smaller.reason, 'model-changed');
  assert.equal(smaller.nativeWindow, 475000);
  assert.equal(smaller.targetWindow, 131072);
  const larger = h.manager.nativeCompactionDecision(c, 'codex', { ...settings, model: 'long', contextWindow: 500000 });
  assert.equal(larger.eligible, true);
  assert.equal(larger.modelChanged, true);
});

test('subscription account changes still open a fresh native session after repairing an old binding', async context => {
  const h = subscriptionFixture(context);
  const first = await h.manager.send('codex', { prompt: 'Task' }); h.finish('codex'); await first.done;
  const c = h.manager.get(first.sessionId), segment = c.segments.codex;
  delete segment.contextSettings.subscriptionId;
  segment.bindingKey = h.manager.bindingKey('codex', segment.contextSettings);
  h.state.accounts[0].exhausted = true;
  const next = await h.manager.send('codex', { sessionId: c.id, prompt: 'Continue on another account' });
  assert.notEqual(h.sent.at(-1).opts.sessionId, segment.nativeId);
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'b');
  assert.match(h.sent.at(-1).prompt, /Original|Task/);
  h.finish('codex'); await next.done;
});

for (const engine of ['codex', 'kimi']) for (const automatic of [true, false])
test(engine + ' retains the just-compacted account while an earlier global preference is unchanged, auto-switch=' + automatic, async t => {
  const h = subscriptionFixture(t, engine), logs = [];
  h.manager.log = line => logs.push(line); h.args.log = h.manager.log;
  h.setConfig({ subscriptionAutoSwitch: { [engine]: automatic } });
  h.drivers[engine].nativeCompaction = true;
  const ensure = h.drivers[engine].ensure;
  h.drivers[engine].ensure = options => { const session = ensure(options); session.compact = async () => ({ ok: true }); return session; };
  const first = await h.manager.send(engine, { prompt: 'Original task' });
  const c = h.manager.get(first.sessionId);
  h.manager.append(c, { role: 'tool', text: 'ALREADY_COMPACTED_XML '.repeat(50000) });
  h.finish(engine); await first.done;
  const nativeId = c.segments[engine].nativeId;
  h.state.activeId = 'b';
  h.state.selectionRevision = 7;
  assert.equal((await h.manager.compact(c.id)).native, true);
  const restarted = h.restart(), restored = restarted.get(c.id);
  h.state.selectionRevision = 0;
  const oldSelection = { ...restarted.settings(engine, c.id), subscriptionId: 'b' };
  assert.equal(restarted.nativeCompactionDecision(restored, engine, oldSelection).reason, 'subscription-account-changed',
    'reproduce the old global override that forced a full-history summary');
  restarted.compact = async () => { throw new Error('Unnecessary whole-history compaction'); };
  const next = await restarted.send(engine, { sessionId: c.id, prompt: 'Continue now' });
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'a');
  assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(h.sent.at(-1).prompt, 'Continue now');
  h.finish(engine); await next.done;
  assert.equal(h.state.activeId, 'b');
  const routing = JSON.parse(logs.findLast(line => line.startsWith('context routing: ')).slice('context routing: '.length));
  assert.equal(routing.nativeCompaction.eligible, true);
  assert.equal(routing.subscriptionSelection.reason, 'native-account-retained');
  assert.equal(routing.subscriptionSelection.activeId, 'b');
  assert.equal(routing.selectedAccount, 'a');
});

test('continuing a bound Codex account does not overwrite a newer global preference', async t => {
  const h = codexSelectionFixture(t);
  h.drivers.codex.nativeAutoCompaction = true;
  h.drivers.codex.nativeCompaction = true;
  const ensure = h.drivers.codex.ensure;
  h.drivers.codex.ensure = options => { const session = ensure(options); session.compact = async () => ({ ok: true }); return session; };
  const first = await h.manager.send('codex', { prompt: 'Keep this thread' }); h.finish('codex'); await first.done;
  const nativeId = h.manager.get(first.sessionId).segments.codex.nativeId;
  h.codex.handlers['account-select']({ id: 'account-2' });
  assert.equal((await h.manager.compact(first.sessionId)).native, true);
  const updates = h.accountUpdates.length;
  const next = await h.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'default');
  h.progress(); h.finish('codex'); await next.done;
  assert.equal(h.codex.accountState().activeId, 'account-2');
  assert.equal(h.accountUpdates.length, updates);
});

for (const restart of [false, true]) for (const reselect of [false, true]) test('a new account selection after native compaction still takes effect, same preference=' + reselect + ', restart=' + restart, async t => {
  const h = subscriptionFixture(t);
  h.state.selectionRevision = 0;
  h.drivers.codex.nativeCompaction = true;
  const ensure = h.drivers.codex.ensure;
  h.drivers.codex.ensure = options => { const session = ensure(options); session.compact = async () => ({ ok: true }); return session; };
  const first = await h.manager.send('codex', { prompt: 'Remember my task' }); h.finish('codex'); await first.done;
  const nativeId = h.manager.get(first.sessionId).segments.codex.nativeId;
  h.state.activeId = 'b';
  await h.manager.compact(first.sessionId);
  const manager = restart ? h.restart() : h.manager;
  if (!reselect) h.state.activeId = 'c';
  h.state.selectionRevision++;
  const next = await manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.settings.subscriptionId, reselect ? 'b' : 'c');
  assert.notEqual(h.sent.at(-1).opts.sessionId, nativeId);
  assert.match(h.sent.at(-1).prompt, /Remember my task/);
  h.finish('codex'); await next.done;
});

for (const unavailable of ['exhausted', 'signedOut', 'removed'])
test('required native account migration logs its cause before reading full history: ' + unavailable, async t => {
  const h = subscriptionFixture(t), logs = [];
  h.manager.log = line => logs.push(line);
  h.drivers.codex.nativeCompaction = true;
  const first = await h.manager.send('codex', { prompt: 'Task' });
  const c = h.manager.get(first.sessionId);
  h.manager.append(c, { role: 'tool', text: 'OLD_HISTORY '.repeat(100000) });
  h.finish('codex'); await first.done;
  if (unavailable === 'exhausted') h.state.accounts[0].exhausted = true;
  if (unavailable === 'signedOut') h.state.accounts[0].signedIn = false;
  if (unavailable === 'removed') h.state.accounts.shift();
  h.state.activeId = 'b';
  let trigger;
  h.manager.compact = async (id, options) => { trigger = options.trigger; throw new Error('Stop before paid summarization'); };
  await assert.rejects(h.manager.send('codex', { sessionId: c.id, prompt: 'Continue' }), /Stop before paid/);
  assert.equal(trigger.nativeCompaction.reason, 'subscription-account-changed');
  assert.equal(trigger.nativeCompaction.bound.subscriptionId, 'a');
  assert.equal(trigger.nativeCompaction.requested.subscriptionId, 'b');
  assert.equal(trigger.subscriptionSelection.reason, unavailable === 'exhausted' ? 'native-account-exhausted'
    : unavailable === 'signedOut' ? 'native-account-unavailable' : 'native-account-removed');
  assert.ok(logs.some(line => line.includes('context routing:') && line.includes('subscription-account-changed')));
  assert.equal(h.sent.length, 1);
});

test('portable compaction retains the precise native rejection in early logs and saved diagnostics', async t => {
  const logs = [], h = fixture(t, { log: line => logs.push(line), summarize: { available: () => true, run: async () => ({ text: 'MIGRATED_CONTEXT' }) } });
  h.drivers.codex.nativeCompaction = true;
  const first = await h.manager.send('codex', { prompt: 'Keep these facts' }); h.finish('codex'); await first.done;
  const c = h.manager.get(first.sessionId), target = { ...h.manager.settings('codex', c.id), model: 'other-model' };
  const nativeCompaction = h.manager.nativeCompactionDecision(c, 'codex', target);
  await h.manager.compact(c.id, { automatic: true, portable: true, destination: { engine: 'codex', settings: target },
    trigger: { reason: 'before-send', nativeCompaction } });
  assert.equal(c.lastCompaction.reason, 'portable-requested');
  assert.equal(c.lastCompaction.nativeCompaction.reason, 'model-changed');
  assert.equal(c.lastCompaction.nativeCompaction.bound.model, 'fixture');
  assert.equal(c.lastCompaction.nativeCompaction.requested.model, 'other-model');
  const early = logs.find(line => line.startsWith('context compaction route: '));
  assert.match(early, /model-changed/);
  assert.doesNotMatch(early, /Keep these facts|MIGRATED_CONTEXT/);
  const restarted = h.restart();
  assert.equal(restarted.get(c.id).lastCompaction.nativeCompaction.reason, 'model-changed');
});

test('engine fallback maps a million-character history once and merges short summaries without changing turn effort', async context => {
  const h = subscriptionFixture(context), manager = h.manager;
  const first = await manager.send('codex', { prompt: 'Original task' }); h.finish('codex'); await first.done;
  const c = manager.get(first.sessionId), nativeBefore = c.segments.codex.nativeId;
  c.engineSettings.codex.thinkingBudget = 'max';
  for (let n = 0; n < 10; n++) manager.append(c, { role: 'tool', text: 'FRAGMENT_' + n + ' ' + 'x'.repeat(100000) });
  const pending = manager.compact(c.id, { portable: true, destination: { engine: 'codex', settings: manager.settings('codex', c.id) } });
  await h.flush();
  const requests = [];
  while (manager.busy(c.id)) {
    const running = h.sent.filter(item => item.session.running);
    assert.ok(requests.length + running.length <= 6, 'a million ASCII characters need only a few bounded summary requests');
    for (const sent of running) {
      const requestNumber = requests.length + 1;
      requests.push(sent.prompt);
      assert.equal(sent.opts.settings.thinkingBudget, 'low');
      assert.equal(manager.settings('codex', c.id).thinkingBudget, 'max');
      assert.equal(c.segments.codex.nativeId, nativeBefore, 'temporary summaries cannot move the real native binding');
      const merge = /Summaries to merge/.test(sent.prompt);
      if (!merge) assert.doesNotMatch(sent.prompt, /PART_SUMMARY/);
      h.finish('codex', 'success', merge ? 'Merged result with constraints and next steps' : 'PART_SUMMARY ' + requestNumber, sent.session);
    }
    await h.flush();
  }
  const result = await pending;
  assert.equal(requests.length, 4);
  for (let n = 0; n < 10; n++) assert.ok(requests.some(prompt => prompt.includes('FRAGMENT_' + n)));
  assert.match(requests.at(-1), /PART_SUMMARY 1[\s\S]*PART_SUMMARY 2[\s\S]*PART_SUMMARY 3/);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Merged result/);
  assert.equal(manager.settings('codex', c.id).thinkingBudget, 'max');
  const next = await manager.send('codex', { sessionId: c.id, prompt: 'Continue after summary' });
  assert.equal(h.sent.at(-1).opts.settings.thinkingBudget, 'max');
  assert.doesNotMatch(h.sent.at(-1).prompt, /FRAGMENT_/);
  h.finish('codex'); await next.done;
});

test('Kimi auxiliary summaries use low effort without changing the main turn effort', async context => {
  const h = subscriptionFixture(context, 'kimi'), manager = h.manager;
  const first = await manager.send('kimi', { prompt: 'Original task' }); h.finish('kimi'); await first.done;
  const c = manager.get(first.sessionId);
  c.engineSettings.kimi.thinkingBudget = 'max';
  manager.append(c, { role: 'tool', text: 'SOURCE_CONTEXT ' + 'x'.repeat(100000) });
  const pending = manager.compact(c.id, { portable: true });
  await h.flush();
  const summary = h.sent.at(-1);
  assert.equal(summary.opts.settings.thinkingBudget, 'low');
  assert.equal(manager.settings('kimi', c.id).thinkingBudget, 'max');
  h.finish('kimi', 'success', 'Compacted context with the exact next step');
  const result = await pending;
  assert.equal(c.lastCompaction.thinkingBudget, 'low');
  assert.match(fs.readFileSync(result.file, 'utf8'), /Compacted context/);

  const next = await manager.send('kimi', { sessionId: c.id, prompt: 'Continue after summary' });
  assert.equal(h.sent.at(-1).opts.settings.thinkingBudget, 'max');
  h.finish('kimi'); await next.done;
});

test('Kimi subscription summaries run four independent workers and merge in source order', async context => {
  const h = subscriptionFixture(context, 'kimi'), manager = h.manager;
  const first = await manager.send('kimi', { prompt: 'Original task' }); h.finish('kimi'); await first.done;
  const c = manager.get(first.sessionId);
  c.engineSettings.kimi.contextWindow = 6000;
  c.engineSettings.kimi.thinkingBudget = 'max';
  for (let n = 0; n < 6; n++) manager.append(c, { role: 'tool', text: 'FRAGMENT_' + n + ' ' + 'x'.repeat(8000) });
  const released = new Set();
  h.drivers.kimi.sessions = { touch() {}, pendingRelease: () => null, release: async ({ conversationId }) => { released.add(conversationId); return true; } };
  const pending = manager.compact(c.id, { portable: true });
  const workers = new Set(); let maxActive = 0;
  for (let guard = 0; manager.busy(c.id); guard++) {
    assert.ok(guard < 30);
    const running = h.sent.filter(item => item.session.running);
    maxActive = Math.max(maxActive, manager.active.size);
    if (!running.length) { await h.flush(); continue; }
    for (const item of running) workers.add(item.opts.conversationId);
    const next = running.at(-1), merge = /Summaries to merge/.test(next.prompt);
    const fragment = merge ? null : next.prompt.match(/FRAGMENT_(\d+)/)?.[1];
    h.finish('kimi', 'success', merge ? 'MERGED_CONTEXT' : 'PART_' + fragment, next.session);
    await h.flush();
  }
  const result = await pending;
  assert.equal(maxActive, 4);
  assert.equal(workers.size, 7);
  assert.deepEqual([...released].sort(), [...workers].sort());
  assert.ok(!workers.has(c.id));
  assert.equal(c.lastCompaction.concurrency, 4);
  assert.equal(c.lastCompaction.thinkingBudget, 'low');
  const maps = h.sent.filter(item => item.prompt.includes('History fragment (JSON data'));
  assert.equal(maps.length, 6);
  const merge = h.sent.find(item => item.prompt.includes('Summaries to merge'));
  for (let n = 0; n < 6; n++) {
    assert.ok(merge.prompt.indexOf('PART_' + n) < merge.prompt.indexOf('PART_' + (n + 1)) || n === 5);
  }
  assert.match(fs.readFileSync(result.file, 'utf8'), /MERGED_CONTEXT/);
});

test('Codex subscription summaries run four bounded workers instead of one long serial chain', async context => {
  const h = subscriptionFixture(context, 'codex'), manager = h.manager;
  const first = await manager.send('codex', { prompt: 'Original task' });
  h.finish('codex'); await first.done;
  const c = manager.get(first.sessionId);
  c.engineSettings.codex.contextWindow = 6000;
  for (let n = 0; n < 5; n++) manager.append(c, { role: 'tool', text: 'CODEX_FRAGMENT_' + n + ' ' + 'x'.repeat(8000) });
  const pending = manager.compact(c.id, { portable: true });
  let maxActive = 0;
  for (let guard = 0; manager.busy(c.id); guard++) {
    assert.ok(guard < 40);
    maxActive = Math.max(maxActive, manager.active.size);
    const running = h.sent.filter(item => item.session.running);
    if (!running.length) { await h.flush(); continue; }
    for (const item of running) {
      const merge = /Summaries to merge/.test(item.prompt);
      const fragment = merge ? null : item.prompt.match(/CODEX_FRAGMENT_(\d+)/)?.[1];
      h.finish('codex', 'success', merge ? 'MERGED_CODEX_CONTEXT' : 'CODEX_PART_' + fragment, item.session);
    }
    await h.flush();
  }
  const result = await pending;
  assert.equal(maxActive, 4);
  assert.equal(c.lastCompaction.concurrency, 4);
  assert.match(fs.readFileSync(result.file, 'utf8'), /MERGED_CODEX_CONTEXT/);
});

test('Kimi parallel summary quota failure reuses checkpoints before serial account recovery', async context => {
  const h = subscriptionFixture(context, 'kimi'), manager = h.manager;
  const first = await manager.send('kimi', { prompt: 'Original task' }); h.finish('kimi'); await first.done;
  const c = manager.get(first.sessionId);
  c.engineSettings.kimi.contextWindow = 6000;
  for (let n = 0; n < 4; n++) manager.append(c, { role: 'tool', text: 'FRAGMENT_' + n + ' ' + 'x'.repeat(8000) });
  const pending = manager.compact(c.id, { portable: true });
  let failures = 0, attempts = 0;
  for (let guard = 0; manager.busy(c.id); guard++) {
    assert.ok(guard < 30);
    const running = h.sent.filter(item => item.session.running);
    if (!running.length) { await h.flush(); continue; }
    const next = running.at(-1), merge = /Summaries to merge/.test(next.prompt);
    const fragment = merge ? null : next.prompt.match(/FRAGMENT_(\d+)/)?.[1];
    if (fragment === '1') attempts++;
    if (fragment === '1' && failures < 2) {
      failures++;
      h.finish('kimi', 'error', 'HTTP 429 quota exhausted', next.session);
    } else h.finish('kimi', 'success', merge ? 'RECOVERED_CONTEXT' : 'PART_' + fragment, next.session);
    await h.flush();
  }
  const result = await pending;
  assert.equal(attempts, 3);
  assert.equal(c.lastCompaction.serialFallback, 'quota');
  assert.equal(c.lastCompaction.concurrency, 1);
  assert.ok(c.lastCompaction.reusedRequests > 0, JSON.stringify({ reusedRequests: c.lastCompaction.reusedRequests, requests: c.lastCompaction.requests }));
  const retry = h.sent.filter(item => item.prompt.includes('FRAGMENT_1')).at(-1);
  assert.equal(retry.opts.settings.subscriptionId, 'b');
  assert.match(fs.readFileSync(result.file, 'utf8'), /RECOVERED_CONTEXT/);
});

test('stopping Kimi parallel compaction cancels every worker and retains the native binding', async context => {
  const h = subscriptionFixture(context, 'kimi'), manager = h.manager;
  const first = await manager.send('kimi', { prompt: 'Original task' }); h.finish('kimi'); await first.done;
  const c = manager.get(first.sessionId), nativeId = c.segments.kimi.nativeId;
  c.engineSettings.kimi.contextWindow = 6000;
  for (let n = 0; n < 4; n++) manager.append(c, { role: 'tool', text: 'FRAGMENT_' + n + ' ' + 'x'.repeat(8000) });
  const pending = manager.compact(c.id).catch(error => error);
  await h.flush();
  const running = h.sent.filter(item => item.session.running);
  assert.equal(running.length, 4);
  await manager.cancel({ sessionId: c.id });
  const result = await pending;
  assert.match(result.message, /canceled/i);
  assert.ok(running.every(item => item.session.running === false), JSON.stringify(running.map(item => ({ id: item.opts.conversationId, running: item.session.running, gen: item.session.gen }))));
  assert.equal(manager.active.size, 0);
  assert.equal(manager.switching.has(c.id), false);
  assert.equal(c.segments.kimi.nativeId, nativeId);
});

test('engine summary timeout leaves a retryable checkpoint and the original native context', async context => {
  const h = subscriptionFixture(context), manager = h.manager;
  const first = await manager.send('codex', { prompt: 'Task' }); h.finish('codex'); await first.done;
  const c = manager.get(first.sessionId), nativeId = c.segments.codex.nativeId;
  manager.append(c, { role: 'tool', text: 'x'.repeat(600000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id, { portable: true });
  const rejected = assert.rejects(pending, /timed out[\s\S]*original history is retained/);
  await h.flush();
  let running = h.sent.filter(item => item.session.running);
  const completedPrompts = running.slice(0, -1).map(item => item.prompt);
  for (const item of running.slice(0, -1)) h.finish('codex', 'success', 'Completed first fragment', item.session);
  await h.flush();
  running = h.sent.filter(item => item.session.running);
  assert.equal(running.length, 1);
  const stalled = running[0].session;
  const stalledPrompt = running[0].prompt;
  context.mock.timers.tick(120001);
  await rejected;
  assert.equal(stalled.running, false);
  assert.equal(manager.busy(c.id), false);
  assert.equal(c.segments.codex.nativeId, nativeId);
  assert.equal(c.interrupted, false, 'an auxiliary failure cannot mark the real turn interrupted');
  assert.match(c.compactionRecovery.summary, /Completed first fragment/);
  assert.equal(manager.rows(c).some(row => row.file), false);
  const retry = manager.compact(c.id, { portable: true });
  await h.flush();
  const retryPrompts = h.sent.filter(item => item.session.running).map(item => item.prompt);
  assert.ok(retryPrompts.includes(stalledPrompt));
  assert.ok(retryPrompts.every(prompt => !completedPrompts.includes(prompt)));
  while (manager.busy(c.id)) {
    const retryRunning = h.sent.filter(item => item.session.running);
    for (const item of retryRunning) {
      const merge = /Summaries to merge/.test(item.prompt);
      h.finish('codex', 'success', merge ? 'Recovered summary' : 'Completed second fragment', item.session);
    }
    await h.flush();
  }
  assert.match(fs.readFileSync((await retry).file, 'utf8'), /Recovered summary/);
  assert.equal(manager.busy(c.id), false);
});

test('Antigravity summaries use low effort and active streams extend the idle timeout', async context => {
  const h = subscriptionFixture(context, 'antigravity'), manager = h.manager;
  const c = manager.create('antigravity');
  c.engineSettings.antigravity = { ...c.engineSettings.antigravity, thinkingBudget: 'high' };
  manager.append(c, { role: 'user', text: 'Keep the original task' });
  manager.append(c, { role: 'tool', text: 'WORK ' + 'x'.repeat(3000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id, { portable: true });
  await h.flush();
  const summary = h.sent.findLast(item => item.session.running);
  assert.ok(summary);
  assert.equal(summary.opts.settings.thinkingBudget, 'low');
  assert.equal(manager.settings('antigravity', c.id).thinkingBudget, 'high');
  for (let index = 0; index < 3; index++) {
    context.mock.timers.tick(110000);
    assert.equal(summary.session.running, true);
    manager.capture('antigravity', { type: 'stream_event', runId: summary.session.gen,
      event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Still summarizing' } } });
  }
  h.finish('antigravity', 'success', 'TIMELY_CONTEXT', summary.session);
  const result = await pending;
  assert.equal(c.lastCompaction.outcome, 'completed');
  assert.match(fs.readFileSync(result.file, 'utf8'), /TIMELY_CONTEXT/);
});

test('an idle Antigravity summary closes only its native worker before a local handoff', async t => {
  const h = fixture(t), manager = h.manager, c = manager.create('antigravity');
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  manager.append(c, { role: 'user', text: 'Keep the full transcript' });
  manager.append(c, { role: 'tool', text: '文'.repeat(100000) });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id, { portable: true, automatic: true });
  await h.flush();
  const workers = h.sent.filter(item => item.session.running);
  assert.ok(workers.length > 1);
  const [stalled, ...healthy] = workers;
  const closed = [];
  stalled.session.shutdown = async () => { stalled.session.running = false; closed.push(stalled.opts.conversationId); };
  stalled.session.kill = () => assert.fail('The CLI bridge must close the native child before it exits');
  t.mock.timers.tick(110000);
  for (const { session } of healthy) manager.capture('antigravity', { type: 'stream_event', runId: session.gen,
    event: { delta: { type: 'thinking_delta', thinking: 'Still summarizing' } } });
  t.mock.timers.tick(10001);
  await h.flush();
  assert.deepEqual(closed, [stalled.opts.conversationId]);
  for (const { session } of healthy) {
    assert.equal(session.running, true);
    h.finish('antigravity', 'success', 'Complete fragment', session);
  }
  assert.equal((await pending).ok, true);
  assert.equal(c.lastCompaction.route, 'markdown-handoff');
  assert.match(c.lastCompaction.fallbackReason, /timed out after no progress/);
  assert.match(fs.readFileSync(c.handoffs.at(-1).fullPath, 'utf8'), /Keep the full transcript/);
});

test('user /compact falls back to bounded recent context with the first request pinned', async context => {
  const h = fixture(context, { summarize: { available: () => true, run: async () => { throw new Error('Provider unavailable'); } } });
  const manager = h.manager, c = manager.create('kimi');
  c.engineSettings.kimi = { contextWindow: 6000 };
  manager.append(c, { role: 'user', text: 'OLD_CONTEXT_' + 'x'.repeat(30000) });
  manager.append(c, { role: 'user', text: 'LATEST_REQUEST: continue the review' });
  const original = manager.rows(c);
  const result = await manager.command('kimi', 'compact', { sessionId: c.id });
  assert.equal(result.ok, true);
  assert.equal(result.fallback, true);
  assert.ok(result.omittedRows > 0);
  const markdown = fs.readFileSync(result.file, 'utf8');
  assert.match(markdown, /LATEST_REQUEST: continue the review/);
  assert.match(markdown, /Pinned first user request/);
  assert.match(markdown, /OLD_CONTEXT_/);
  assert.deepEqual(manager.rows(c).slice(0, original.length), original, 'the transcript remains intact');
  assert.equal(c.lastCompaction.route, 'local-fallback');
  assert.equal(manager.busy(c.id), false);
  const restarted = h.restart();
  const next = await restarted.send('kimi', { sessionId: c.id, prompt: 'Proceed' });
  assert.match(h.sent.at(-1).prompt, /LATEST_REQUEST: continue the review/);
  assert.match(h.sent.at(-1).prompt, /Pinned first user request/);
  h.finish('kimi'); await next.done;
});

test('user /compact clips a giant recent record while retaining the latest user request', async context => {
  const h = fixture(context, { summarize: { available: () => true, run: async () => { throw new Error('Provider unavailable'); } } });
  const manager = h.manager, c = manager.create('kimi');
  c.engineSettings.kimi = { contextWindow: 6000 };
  manager.append(c, { role: 'user', text: 'LATEST_REQUEST: inspect the tool result' });
  manager.append(c, { role: 'tool', text: 'x'.repeat(100000) + 'LATEST_TOOL_TAIL' });
  const result = await manager.command('kimi', 'compact', { sessionId: c.id });
  const markdown = fs.readFileSync(result.file, 'utf8');
  assert.equal(result.fallback, true);
  assert.match(markdown, /LATEST_REQUEST: inspect the tool result/);
  assert.match(markdown, /LATEST_TOOL_TAIL/);
  assert.ok(result.truncatedRows > 0);
  assert.ok(manager.contextPressure(c, 'kimi', manager.settings('kimi', c.id)).used < 6000 * 0.85);
});

test('user /compact can clear model context when even the fallback framing does not fit', async context => {
  const h = fixture(context, { summarize: { available: () => true, run: async () => { throw new Error('Provider unavailable'); } } });
  const manager = h.manager, c = manager.create('kimi');
  c.engineSettings.kimi = { contextWindow: 64 };
  manager.append(c, { role: 'user', text: 'A request that cannot fit into the configured context window' });
  const result = await manager.command('kimi', 'compact', { sessionId: c.id });
  assert.equal(result.fallback, true);
  const markdown = fs.readFileSync(result.file, 'utf8');
  assert.ok(markdown.length < 64 * 0.75);
  assert.doesNotMatch(markdown, /A request that cannot fit/);
  assert.equal(manager.rows(c)[0].role, 'user', 'the stored transcript remains available');
  assert.equal(manager.busy(c.id), false);
  const next = await manager.send('kimi', { sessionId: c.id, prompt: 'Continue' });
  h.finish('kimi'); await next.done;
});

test('user /compact retains native context after a transient failure exhausts its retry', async context => {
  let attempts = 0;
  const h = await nativeFixture(context, async () => { attempts++; throw new Error('Provider unavailable'); });
  const { manager, conversation } = h;
  const oldNativeId = conversation.segments.codex.nativeId;
  await assert.rejects(manager.command('codex', 'compact', { sessionId: conversation.id }), /Provider unavailable/);
  assert.equal(attempts, 2);
  assert.equal(conversation.segments.codex.nativeId, oldNativeId);
  assert.equal(manager.rows(conversation).some(row => row.file), false);
  assert.equal(conversation.lastCompaction.route, 'native');
  const next = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  assert.equal(h.sent.at(-1).opts.sessionId, oldNativeId);
  assert.equal(h.sent.at(-1).prompt, 'Continue');
  h.finish('codex'); await next.done;
});

test('user /compact reaches a local fallback at five minutes even when preparation never resolves', async context => {
  const h = fixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Keep this request available' });
  manager.prepare = () => new Promise(() => {});
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.command('codex', 'compact', { sessionId: c.id });
  context.mock.timers.tick(5 * 60 * 1000 + 1);
  const result = await pending;
  assert.equal(result.fallback, true);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Keep this request available/);
  assert.equal(manager.busy(c.id), false);
});

test('stopping user /compact does not discard context or publish a local fallback', async context => {
  const h = fixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Keep this history' });
  manager.prepare = () => new Promise(() => {});
  const pending = manager.command('codex', 'compact', { sessionId: c.id });
  const rejected = assert.rejects(pending, /canceled/i);
  await manager.cancel({ sessionId: c.id });
  await rejected;
  assert.equal(manager.rows(c).some(row => row.file), false);
  assert.equal(manager.busy(c.id), false);
});

test('engine compaction continues past five minutes while requests keep progressing', async context => {
  const h = fixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'tool', text: 'x'.repeat(600000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id);
  for (let n = 0; n < 2; n++) {
    await h.flush();
    context.mock.timers.tick(110000);
    h.finish('codex', 'success', 'Completed fragment ' + n);
  }
  await h.flush();
  assert.match(h.sent.at(-1).prompt, /Summaries to merge/);
  context.mock.timers.tick(80001);
  assert.equal(manager.busy(c.id), true);
  h.finish('codex', 'success', 'Complete working context');
  const result = await pending;
  assert.equal(manager.busy(c.id), false);
  assert.equal(c.lastCompaction.outcome, 'completed');
  assert.ok(c.lastCompaction.totalMs > 300000);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Complete working context/);
});

test('a stalled preparation releases the conversation at the inactivity safety limit', async context => {
  const h = fixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Preserve this task' });
  manager.prepare = () => new Promise(() => {});
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id);
  const rejected = assert.rejects(pending, /30-minute inactivity safety limit/);
  context.mock.timers.tick(30 * 60 * 1000 + 1);
  await rejected;
  assert.equal(manager.busy(c.id), false);
  assert.equal(c.lastCompaction.outcome, 'failed');
  assert.deepEqual(manager.rows(c).map(row => row.text), ['Preserve this task']);
});

test('a long sequence of healthy engine fragments continues beyond thirty minutes', async context => {
  const h = fixture(context), manager = h.manager, c = manager.create('codex');
  c.engineSettings.codex = { connection: 'subscription', contextWindow: 6000 };
  for (let index = 0; index < 25; index++) manager.append(c, { role: 'tool', text: 'FRAGMENT_' + index + ' ' + 'x'.repeat(7000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id, { portable: true });
  await h.flush();
  let completed = 0;
  while (manager.busy(c.id)) {
    assert.ok(completed < 64, 'the bounded summary should finish');
    context.mock.timers.tick(110000);
    const running = h.sent.filter(item => item.session.running);
    for (const item of running) {
      h.finish('codex', 'success', 'Completed fragment ' + completed++, item.session);
    }
    await h.flush();
  }
  const result = await pending;
  assert.ok(completed > 16, 'the run kept making progress beyond the old whole-run limit');
  assert.equal(c.lastCompaction.outcome, 'completed');
  assert.ok(c.lastCompaction.totalMs > 10 * 60 * 1000);
  assert.ok(fs.existsSync(result.file));
});

test('a long edited history can finish more than 32 fast requests within five minutes', async context => {
  const h = subscriptionFixture(context), manager = h.manager, c = manager.create('codex');
  c.engineSettings.codex = { connection: 'subscription', contextWindow: 258400 };
  manager.append(c, { role: 'user', text: 'Original goal and constraints' });
  for (let index = 0; index < 60; index++) manager.append(c, { role: 'tool', text: 'SOURCE_' + index + ' ' + '中'.repeat(146000) });
  const old = manager.append(c, { role: 'user', text: 'SUPERSEDED_REQUEST' });
  manager.append(c, { role: 'assistant', text: 'SUPERSEDED_REPLY' });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  let failure;
  const pending = manager.send('codex', { sessionId: c.id, editSeq: old.seq, prompt: 'REVISED_REQUEST' })
    .catch(error => { failure = error; });
  const requests = [], covered = new Set();
  await h.flush();
  while (manager.switching.has(c.id)) {
    assert.ok(requests.length < 128, 'compaction remains bounded');
    const running = h.sent.filter(item => item.session.running);
    const prompts = running.map(item => item.prompt);
    requests.push(...prompts);
    for (const prompt of prompts) {
      assert.doesNotMatch(prompt, /SUPERSEDED_REQUEST|SUPERSEDED_REPLY|REVISED_REQUEST/);
      for (const match of prompt.matchAll(/SOURCE_(\d+)/g)) covered.add(Number(match[1]));
    }
    context.mock.timers.tick(3000);
    for (const item of running) {
      h.finish('codex', 'success', /Summaries to merge/.test(item.prompt)
        ? 'Complete working context' : 'Completed fragment ' + requests.length, item.session);
    }
    await h.flush();
  }
  const revised = await pending;
  assert.ifError(failure);
  assert.ok(requests.length > 32);
  assert.equal(covered.size, 60);
  assert.ok(c.lastCompaction.totalMs < 300000);
  assert.match(h.sent.at(-1).prompt, /Complete working context[\s\S]*REVISED_REQUEST/);
  assert.equal(h.sent.filter(item => item.prompt.includes('REVISED_REQUEST')).length, 1);
  h.finish('codex'); await revised.done;
  assert.equal(manager.busy(c.id), false);
});

test('cross-engine revision uses a bounded local handoff instead of summarizing all prior tool history', async context => {
  const h = fixture(context), manager = h.manager, c = manager.create('kimi');
  manager.append(c, { role: 'user', text: 'ORIGINAL_GOAL' });
  for (let index = 0; index < 4; index++) manager.append(c, { role: 'tool', text: 'PRIOR_TOOL_' + index + '_' + '中'.repeat(300000) });
  const old = manager.append(c, { role: 'user', text: 'SUPERSEDED_REQUEST' });
  manager.append(c, { role: 'tool', text: 'DISCARDED_TOOL' });
  manager.append(c, { role: 'assistant', text: 'SUPERSEDED_REPLY' });
  manager.save(c);
  manager.compact = async () => { throw new Error('Whole-history compaction must not run'); };
  const revised = await manager.send('codex', { sessionId: c.id, editSeq: old.seq, prompt: 'REVISED_REQUEST' });
  await new Promise(resolve => setImmediate(resolve));
  const prompt = h.sent.at(-1).prompt;
  assert.match(prompt, /locally exported Markdown handoff/);
  assert.match(prompt, /REVISED_REQUEST/);
  assert.doesNotMatch(prompt, /PRIOR_TOOL_|SUPERSEDED_|DISCARDED_|compact working context/);
  const handoff = c.handoffs.at(-1);
  assert.equal(handoff.from, 'kimi'); assert.equal(handoff.to, 'codex');
  const transcript = fs.readFileSync(handoff.fullPath, 'utf8');
  assert.match(transcript, /ORIGINAL_GOAL|PRIOR_TOOL_0/);
  assert.doesNotMatch(transcript, /SUPERSEDED_|DISCARDED_/);
  assert.ok(fs.readFileSync(handoff.file, 'utf8').length < 100000);
  assert.equal(c.lastCompaction, undefined);
  h.finish('codex'); await revised.done;
});

test('retrying an older engine checkpoint after restart reuses completed fragments without publishing partial history', async context => {
  const h = subscriptionFixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Task constraints' });
  manager.append(c, { role: 'tool', text: 'x'.repeat(600000) });
  manager.save(c);
  const before = manager.rows(c);
  const first = manager.compact(c.id, { portable: true });
  const rejected = assert.rejects(first, /Provider unavailable/);
  await h.flush();
  let running = h.sent.filter(item => item.session.running);
  const completedPrompt = running[0].prompt;
  h.finish('codex', 'success', 'COMPLETED_FRAGMENT', running[0].session);
  await h.flush();
  running = h.sent.filter(item => item.session.running);
  const unfinishedPrompt = running[0].prompt;
  for (const item of running) h.finish('codex', 'error', 'Provider unavailable', item.session);
  await rejected;
  assert.deepEqual(manager.rows(c).filter(row => !row.internal), before);
  const settings = manager.settings('codex', c.id), budget = Math.floor(manager.summaryTransportCap(c, 'codex', settings) * 1.8);
  delete c.compactionRecovery.scope;
  c.compactionRecovery.key = createHash('sha256').update(JSON.stringify([c.cwd, 'codex', settings.model, settings.connection,
    settings.subscriptionId, budget, before.at(-1).seq, Infinity, planCompaction(before, budget).units])).digest('hex');
  manager.save(c);
  const restarted = h.restart(), restored = restarted.get(c.id);
  const offset = h.sent.length;
  const retry = restarted.compact(c.id, { portable: true });
  await h.flush();
  const retryRunning = h.sent.slice(offset).filter(item => item.session.running);
  assert.ok(retryRunning.some(item => item.prompt === unfinishedPrompt));
  let settled = false;
  retry.finally(() => { settled = true; });
  while (!settled) {
    const active = h.sent.slice(offset).filter(item => item.session.running);
    assert.ok(active.length > 0);
    for (const item of active) h.finish('codex', 'success',
      /Summaries to merge/.test(item.prompt) ? 'FINAL_CONTEXT' : 'REMAINING_FRAGMENT', item.session);
    await h.flush();
  }
  const result = await retry;
  assert.ok(h.sent.slice(offset).every(item => item.prompt !== completedPrompt));
  assert.match(h.sent.find(item => /Summaries to merge/.test(item.prompt)).prompt,
    /COMPLETED_FRAGMENT[\s\S]*REMAINING_FRAGMENT/);
  assert.equal(restored.lastCompaction.reusedRequests, 1);
  assert.equal(restored.compactionRecovery, undefined);
  assert.match(fs.readFileSync(result.file, 'utf8'), /FINAL_CONTEXT/);
});

test('appending a turn after a failed compaction reuses unchanged fragments across restart', async context => {
  const h = subscriptionFixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Task constraints' });
  manager.append(c, { role: 'tool', text: 'x'.repeat(600000) });
  manager.save(c);
  const first = manager.compact(c.id, { portable: true });
  const rejected = assert.rejects(first, /Provider unavailable/);
  await h.flush();
  let running = h.sent.filter(item => item.session.running);
  const completedPrompt = running[0].prompt;
  h.finish('codex', 'success', 'COMPLETED_FRAGMENT', running[0].session);
  await h.flush();
  running = h.sent.filter(item => item.session.running);
  const unfinishedPrompt = running[0].prompt;
  for (const item of running) h.finish('codex', 'error', 'Provider unavailable', item.session);
  await rejected;
  const restarted = h.restart(), restored = restarted.get(c.id);
  restarted.append(restored, { role: 'user', text: 'NEW_CONSTRAINT: preserve the saved files' });
  restarted.save(restored);
  const offset = h.sent.length;
  const retry = restarted.compact(c.id, { portable: true });
  await h.flush();
  const retryRunning = h.sent.slice(offset).filter(item => item.session.running);
  assert.ok(retryRunning.some(item => item.prompt === unfinishedPrompt));
  let settled = false;
  retry.finally(() => { settled = true; });
  while (!settled) {
    const active = h.sent.slice(offset).filter(item => item.session.running);
    assert.ok(active.length > 0);
    for (const item of active) h.finish('codex', 'success',
      /Summaries to merge/.test(item.prompt) ? 'FINAL_CONTEXT' : 'REMAINING_FRAGMENT', item.session);
    await h.flush();
  }
  const result = await retry;
  assert.ok(h.sent.slice(offset).every(item => item.prompt !== completedPrompt));
  assert.match(h.sent.find(item => /Summaries to merge/.test(item.prompt)).prompt,
    /COMPLETED_FRAGMENT[\s\S]*REMAINING_FRAGMENT/);
  assert.equal(restored.lastCompaction.reusedRequests, 1);
  assert.match(fs.readFileSync(result.file, 'utf8'), /FINAL_CONTEXT[\s\S]*NEW_CONSTRAINT/);
});

test('portable checkpoint reuse remains isolated by the actual subscription account', async context => {
  const h = subscriptionFixture(context), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Task constraints' });
  manager.append(c, { role: 'tool', text: 'x'.repeat(600000) });
  manager.save(c);
  const first = manager.compact(c.id, { portable: true });
  const rejected = assert.rejects(first, /Provider unavailable/);
  await h.flush();
  let running = h.sent.filter(item => item.session.running);
  const completedPrompt = running[0].prompt;
  assert.equal(running[0].opts.settings.subscriptionId, 'a');
  h.finish('codex', 'success', 'ACCOUNT_A_FRAGMENT', running[0].session);
  await h.flush();
  running = h.sent.filter(item => item.session.running);
  for (const item of running) h.finish('codex', 'error', 'Provider unavailable', item.session);
  await rejected;
  h.state.activeId = 'b';
  const restarted = h.restart();
  const retry = restarted.compact(c.id, { portable: true });
  await h.flush();
  let retryRunning = h.sent.filter(item => item.session.running);
  assert.ok(retryRunning.length > 0);
  assert.ok(retryRunning.every(item => item.opts.settings.subscriptionId === 'b'));
  assert.ok(retryRunning.some(item => item.prompt === completedPrompt));
  let settled = false;
  retry.finally(() => { settled = true; });
  while (!settled) {
    retryRunning = h.sent.filter(item => item.session.running);
    assert.ok(retryRunning.length > 0);
    for (const item of retryRunning) h.finish('codex', 'success',
      /Summaries to merge/.test(item.prompt) ? 'ACCOUNT_B_CONTEXT' : 'ACCOUNT_B_REMAINING', item.session);
    await h.flush();
  }
  await retry;
  assert.doesNotMatch(h.sent.find(item => /Summaries to merge/.test(item.prompt)).prompt, /ACCOUNT_A_FRAGMENT/);
  assert.equal(restarted.get(c.id).lastCompaction.reusedRequests, undefined);
});

test('router summary idle timeout aborts all pending fragments without publishing a partial context', async context => {
  const signals = [];
  const h = fixture(context, { summarize: { available: () => true, run: ({ signal }) => new Promise((resolve, reject) => {
    signals.push(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) } });
  const c = h.manager.create('kimi');
  h.manager.append(c, { role: 'tool', text: 'x'.repeat(500000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = h.manager.compact(c.id);
  const rejected = assert.rejects(pending, /timed out/);
  await h.flush();
  assert.ok(signals.length > 1);
  context.mock.timers.tick(180001);
  await rejected;
  assert.ok(signals.every(signal => signal.aborted));
  assert.equal(h.manager.busy(c.id), false);
  assert.equal(c.compactionRecovery, undefined);
  assert.equal(h.manager.rows(c).some(row => row.file), false);
});

test('router compaction continues past five minutes across responsive batches', async context => {
  const waiting = [];
  const signals = [];
  const h = fixture(context, { summarize: { available: () => true, run: ({ signal }) => new Promise((resolve, reject) => {
    signals.push(signal);
    waiting.push(resolve);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) } });
  const manager = h.manager, c = manager.create('kimi');
  c.engineSettings.kimi = { contextWindow: 6000 };
  for (let index = 0; index < 17; index++) manager.append(c, { role: 'user', text: 'HISTORY_' + index + ' ' + 'x'.repeat(7000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id);
  await h.flush();
  for (let batch = 0; batch < 2; batch++) {
    assert.ok(waiting.length > 0);
    context.mock.timers.tick(110000);
    for (const resolve of waiting.splice(0)) resolve({ text: 'Complete batch summary' });
    await h.flush();
  }
  context.mock.timers.tick(80001);
  assert.equal(manager.busy(c.id), true);
  assert.ok(signals.every(signal => !signal.aborted));
  for (let batch = 0; manager.busy(c.id); batch++) {
    assert.ok(batch < 20, 'the bounded summary should finish');
    for (const resolve of waiting.splice(0)) resolve({ text: 'Complete batch summary' });
    await h.flush();
  }
  const result = await pending;
  assert.equal(manager.busy(c.id), false);
  assert.equal(c.lastCompaction.outcome, 'completed');
  assert.ok(c.lastCompaction.totalMs > 300000);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Complete batch summary/);
});

test('router compaction continues healthy outstanding batches beyond thirty minutes', async context => {
  const waiting = [];
  const h = fixture(context, { summarize: { available: () => true, run: ({ signal }) => new Promise((resolve, reject) => {
    waiting.push(resolve);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) } });
  const manager = h.manager, c = manager.create('kimi');
  c.engineSettings.kimi = { contextWindow: 6000 };
  for (let index = 0; index < 100; index++) manager.append(c, { role: 'tool', text: 'HISTORY_' + index + ' ' + 'x'.repeat(7000) });
  context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const pending = manager.compact(c.id);
  await h.flush();
  let batches = 0;
  while (manager.busy(c.id)) {
    assert.ok(batches < 64, 'the bounded summary should finish');
    assert.ok(waiting.length > 0);
    context.mock.timers.tick(150000);
    for (const resolve of waiting.splice(0)) resolve({ text: 'Completed batch fragment' });
    await h.flush();
    batches++;
  }
  const result = await pending;
  assert.ok(batches > 12, 'the router kept making progress beyond the old whole-run limit');
  assert.equal(c.lastCompaction.outcome, 'completed');
  assert.ok(c.lastCompaction.totalMs > 30 * 60 * 1000);
  assert.ok(fs.existsSync(result.file));
});

for (const changed of ['none', 'history', 'model', 'route', 'legacy']) test('router retry checks checkpoint identity: ' + changed, async context => {
  let phase = 'first';
  let route = 'first-route';
  const calls = [];
  const h = fixture(context, { contextRoute: () => route, summarize: { available: () => true, async run(options) {
    calls.push({ phase, ...options });
    if (phase === 'first' && options.kind === 'reduce') throw new Error('Merge unavailable');
    return { text: options.kind === 'reduce' ? 'COMPLETE_CONTEXT' : 'FRAGMENT_SUMMARY' };
  } } });
  const manager = h.manager, c = manager.create('kimi');
  manager.append(c, { role: 'tool', text: 'x'.repeat(500000) });
  await assert.rejects(manager.compact(c.id), /Merge unavailable/);
  assert.ok(c.compactionRecovery.cache.length > 1);
  if (changed === 'history') manager.append(c, { role: 'tool', text: 'Updated constraints' });
  if (changed === 'model') manager.saveSettings('kimi', { sessionId: c.id, model: 'other' });
  if (changed === 'route') route = 'other-route';
  if (changed === 'legacy') {
    delete c.compactionRecovery.cache;
    delete c.compactionRecovery.key;
  }
  phase = 'retry';
  const result = await manager.compact(c.id);
  const retried = calls.filter(call => call.phase === 'retry');
  if (changed === 'none') {
    assert.deepEqual(retried.map(call => call.kind), ['reduce']);
    assert.ok(c.lastCompaction.reusedRequests > 1);
  } else if (changed === 'history') {
    assert.ok(retried.some(call => call.kind === 'map'));
    assert.ok(c.lastCompaction.reusedRequests > 0, 'unchanged fragments remain reusable while the modified fragment is requested again');
  } else {
    assert.ok(retried.some(call => call.kind === 'map'));
    assert.equal(c.lastCompaction.reusedRequests, undefined);
  }
  assert.equal(c.compactionRecovery, undefined);
  assert.match(fs.readFileSync(result.file, 'utf8'), /COMPLETE_CONTEXT/);
});

for (const engine of ['codex', 'kimi']) {
  test(engine + ' disabled quota switching retains selected exhausted account and never retries quota errors', async t => {
    const h = subscriptionFixture(t, engine);
    h.setConfig({ subscriptionAutoSwitch: { [engine]: false } });
    h.state.accounts[0].exhausted = true;
    const run = await h.manager.send(engine, { prompt: 'Task' });
    assert.equal(h.sent[0].opts.settings.subscriptionId, 'a');
    h.finish(engine, 'error', '429 quota exhausted');
    assert.equal((await run.done).is_error, true);
    await h.flush();
    assert.equal(h.sent.length, 1);
  });
  test(engine + ' account selection continues an existing chat with history in a new native session', async t => {
    const h = subscriptionFixture(t, engine);
    const first = await h.manager.send(engine, { prompt: 'Remember my task' });
    h.finish(engine); await first.done;
    const prior = h.sent[0].session.sessionId;
    h.state.activeId = 'b';
    const next = await h.manager.send(engine, { sessionId: first.sessionId, prompt: 'Continue' });
    assert.equal(h.sent.at(-1).opts.settings.subscriptionId, 'b');
    assert.ok(!h.sent.at(-1).opts.sessionId);
    assert.match(h.sent.at(-1).prompt, /Remember my task/);
    assert.equal(h.manager.get(first.sessionId).retiredSegments[0].nativeId, prior);
    h.finish(engine); await next.done;
  });

  test(engine + ' quota rotation tries each account once and keeps one user turn', async t => {
    const h = subscriptionFixture(t, engine);
    const run = await h.manager.send(engine, { prompt: 'Do the task' });
    for (let i = 0; i < 3; i++) { h.finish(engine, 'error', 'Usage limit reached'); await h.flush(); }
    assert.equal((await run.done).is_error, true);
    assert.deepEqual(h.sent.map(s => s.opts.settings.subscriptionId), ['a', 'b', 'c']);
    assert.equal(h.manager.rows(h.manager.get(run.sessionId)).filter(r => r.role === 'user').length, 1);
    assert.match(h.sent[1].prompt, /Do the task/);
    assert.match(h.sent[1].prompt, /Do not repeat completed actions/);
  });

  test(engine + ' ordinary errors and unfinished tools do not rotate', async t => {
    for (const pendingTool of [false, true]) {
      const h = subscriptionFixture(t, engine);
      const run = await h.manager.send(engine, { prompt: 'Task' });
      if (pendingTool) h.manager.capture(engine, { type: 'gui:tool', id: 'write', status: 'in_progress', runId: h.sent[0].session.gen });
      h.finish(engine, 'error', pendingTool ? '429 quota exhausted' : 'File not found');
      await run.done; await h.flush();
      assert.equal(h.sent.length, 1);
    }
  });

  test(engine + ' invalid login gives an actionable error when no backup is available', async t => {
    const h = subscriptionFixture(t, engine);
    h.state.accounts = h.state.accounts.slice(0, 1);
    const run = await h.manager.send(engine, { prompt: 'Task' });
    h.finish(engine, 'error', '401 unauthorized');
    assert.match((await run.done).result, /Sign in again in Settings/);
    assert.equal(h.sent.length, 1);
  });

  test(engine + ' account retry preserves completed tools and partial output, then resolves the original turn', async t => {
    const h = subscriptionFixture(t, engine);
    const run = await h.manager.send(engine, { prompt: 'Finish the work' });
    const gen = h.sent[0].session.gen;
    h.manager.capture(engine, { type: 'gui:tool', id: 'write', status: 'completed', output: 'saved file', runId: gen });
    h.manager.capture(engine, { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'File already written' } }, runId: gen });
    h.finish(engine, 'error', 'refresh token expired'); await h.flush();
    assert.equal(h.sent.length, 2);
    assert.match(h.sent[1].prompt, /saved file/);
    assert.match(h.sent[1].prompt, /File already written/);
    assert.equal(h.events.filter(e => e.type === 'conversation:continued').length, 1);
    const continued = h.events.find(e => e.type === 'conversation:continued');
    assert.equal(continued.reason, 'subscription-account-switch');
    assert.equal(continued.runId, run.runId);
    assert.equal(h.manager.live(engine, run.sessionId).live.events.find(e => e.type === 'conversation:continued').reason,
      'subscription-account-switch');
    h.finish(engine, 'success', 'Finished');
    assert.equal((await run.done).is_error, false);
    assert.equal(h.events.filter(e => e.type === 'result').length, 1);
  });

  test(engine + ' stopping during account recovery prevents sending to the backup', async t => {
    const h = subscriptionFixture(t, engine);
    const run = await h.manager.send(engine, { prompt: 'Task' });
    let release;
    h.manager.prepare = () => new Promise(resolve => { release = resolve; });
    h.finish(engine, 'error', 'Usage limit reached'); await h.flush();
    await h.manager.cancel({ sessionId: run.sessionId, runId: run.runId });
    release(); await h.flush();
    assert.equal((await run.done).subtype, 'stopped');
    assert.equal(h.sent.length, 1);
  });
}

for (const engine of ['claude', 'kimi', 'dsh', 'antigravity']) test(engine + ' native automatic compaction owns same-session pressure without requiring a manual API', async context => {
  const harness = fixture(context), manager = harness.manager;
  harness.drivers[engine].nativeAutoCompaction = true;
  const first = await manager.send(engine, { prompt: 'Task' });
  harness.finish(engine); await first.done;
  const conversation = manager.get(first.sessionId);
  conversation.engineSettings[engine].contextWindow = 1000;
  conversation.segments[engine].contextSettings.contextWindow = 1000;
  manager.append(conversation, { role: 'tool', text: 'Old history '.repeat(1000) });
  conversation.segments[engine].cursor = conversation.seq;
  const next = await manager.send(engine, { sessionId: conversation.id, prompt: 'Continue' });
  const session = harness.sent.at(-1).session;
  manager.capture(engine, { type: 'gui:tool', id: 'read', status: 'completed', runId: session.gen });
  assert.equal(harness.sent.length, 2);
  assert.equal(manager.recovering.size, 0);
  harness.finish(engine); await next.done;
  conversation.engineSettings[engine].contextWindow = 200000;
  const manual = manager.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish(engine, 'success', 'Portable summary');
  assert.ok((await manual).file);
});

test('native manual compaction retains thread/history and resumes without replay even after restart', async context => {
  let complete;
  const harness = await nativeFixture(context, () => new Promise(resolve => { complete = resolve; }));
  const { manager, conversation } = harness;
  const nativeId = conversation.segments.codex.nativeId;
  const messages = manager.messages(conversation);
  const pending = manager.compact(conversation.id);
  await harness.flush();
  assert.equal(manager.busy(conversation.id), true);
  assert.equal(harness.sent.length, 1);
  assert.equal(manager.load('codex', conversation.id).compaction.state, 'running');
  complete({ ok: true });
  const result = await pending;
  assert.equal(result.native, true);
  assert.equal(typeof result.durationMs, 'number');
  assert.equal(conversation.segments.codex.nativeId, nativeId);
  assert.equal(conversation.segments.codex.compactFile, undefined);
  assert.deepEqual(manager.messages(conversation).slice(0, messages.length), messages);
  const restarted = harness.restart();
  const run = await restarted.send('codex', { sessionId: conversation.id, prompt: 'Continue now' });
  assert.equal(harness.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(harness.sent.at(-1).prompt, 'Continue now');
  harness.finish('codex'); await run.done;
});

for (const mode of ['manual', 'automatic']) test(mode + ' native compaction retains its reported window and route eligibility after restart', async context => {
  const h = await nativeFixture(context, async () => ({ ok: true }));
  const { manager, conversation: c } = h, nativeId = c.segments.codex.nativeId;
  const capacity = { budget: () => ({ cap: 20000, source: 'catalog', routes: [{ cap: 20000, source: 'catalog' }] }) };
  h.args.contextCapacity = manager.contextCapacity = capacity;
  const run = await manager.send('codex', { sessionId: c.id, prompt: 'Continue the task' });
  const emit = event => manager.capture('codex', { ...event, runId: h.sent.at(-1).session.gen });
  emit({ type: 'gui:usage', usage: { input_tokens: mode === 'automatic' ? 0 : 18000, context_window: 20000 } });
  if (mode === 'automatic') emit({ type: 'gui:compaction', state: 'completed' });
  h.finish('codex'); await run.done;
  if (mode === 'manual') assert.equal((await manager.compact(c.id)).native, true);
  assert.equal(c.segments.codex.contextUsage, undefined);
  assert.equal(c.segments.codex.nativeContextWindow, 20000);
  const restarted = h.restart(), restored = restarted.get(c.id), settings = restarted.settings('codex', c.id);
  assert.equal(restarted.usesNativeCompaction(restored, 'codex', settings), true);
  assert.equal(restarted.contextPressure(restored, 'codex', settings).cap, 20000);
  const next = await restarted.send('codex', { sessionId: c.id, prompt: 'Continue after restart' });
  assert.equal(h.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(h.sent.at(-1).prompt, 'Continue after restart');
  restarted.capture('codex', { type: 'system', subtype: 'init', session_id: 'replacement-native', runId: h.sent.at(-1).session.gen });
  assert.equal(restored.segments.codex.nativeContextWindow, undefined);
  h.finish('codex'); await next.done;
});

test('raising a configured window reuses native context while smaller windows and other bindings remain ineligible', async context => {
  const h = await nativeFixture(context, async () => ({ ok: true })), { manager, conversation: c } = h;
  c.segments.codex.contextUsage = { ...manager.settings('codex', c.id), used: 5000, cap: 20000 };
  manager.saveSettings('codex', { sessionId: c.id, contextWindow: 40000 });
  assert.equal(manager.usesNativeCompaction(c, 'codex'), true);
  assert.equal(manager.contextPressure(c, 'codex', manager.settings('codex', c.id)).source, 'usage');
  assert.equal((await manager.compact(c.id)).native, true);
  manager.saveSettings('codex', { sessionId: c.id, contextWindow: 10000 });
  assert.equal(manager.usesNativeCompaction(c, 'codex'), false);
  manager.saveSettings('codex', { sessionId: c.id, model: 'different-model', contextWindow: 40000 });
  assert.equal(manager.usesNativeCompaction(c, 'codex'), false);
});

test('a transient native connection error retries once on the same thread without a portable summary', async context => {
  const attempts = [];
  const h = await nativeFixture(context, async session => {
    attempts.push(session.opts);
    if (attempts.length === 1) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    return { ok: true };
  });
  const { manager, conversation: c } = h, nativeId = c.segments.codex.nativeId;
  const result = await manager.command('codex', 'compact', { sessionId: c.id });
  assert.equal(result.native, true);
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(options => options.sessionId === nativeId && options.conversationId === c.id));
  assert.equal(h.sent.length, 1);
  assert.equal(c.lastCompaction.retries, 1);
  assert.equal(c.lastCompaction.nativeAttempts, 2);
});

test('native progress, storage and authentication failures never retry or discard context through /compact', async context => {
  for (const mode of ['progress', 'storage', 'auth', 'prepare']) {
    let attempts = 0;
    const h = await nativeFixture(context, async (session, options) => {
      attempts++;
      if (mode === 'progress') options.onProgress();
      throw Object.assign(new Error(mode === 'auth' ? '401 unauthorized' : 'fetch failed'), { code: mode === 'storage' ? 'ENOSPC' : undefined });
    });
    const { manager, conversation: c } = h, original = JSON.stringify(c.segments);
    if (mode === 'prepare') manager.prepare = async () => { throw new Error('fetch failed'); };
    await assert.rejects(manager.command('codex', 'compact', { sessionId: c.id }), /fetch failed|unauthorized/);
    assert.equal(attempts, mode === 'prepare' ? 0 : 1);
    assert.equal(JSON.stringify(c.segments), original);
    assert.equal(h.sent.length, 1);
    assert.equal(manager.busy(c.id), false);
    assert.equal(manager.rows(c).some(row => row.file), false);
  }
});

test('stopping during native retry backoff prevents the retry and preserves its binding', async context => {
  let attempts = 0;
  const h = await nativeFixture(context, async () => { attempts++; throw new Error('fetch failed'); });
  const { manager, conversation: c } = h, original = JSON.stringify(c.segments);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = manager.command('codex', 'compact', { sessionId: c.id });
  const rejected = assert.rejects(pending, /canceled/i);
  await h.flush();
  assert.equal(attempts, 1);
  const stopping = manager.cancel({ sessionId: c.id });
  await rejected;
  context.mock.timers.tick(251); await h.flush();
  await stopping;
  assert.equal(attempts, 1);
  assert.equal(JSON.stringify(c.segments), original);
  assert.equal(manager.busy(c.id), false);
});

test('native-owned context bypasses proactive thresholds but still shows native progress', async context => {
  const harness = await nativeFixture(context, async () => { throw new Error('Should not compact manually'); });
  const { manager, conversation } = harness;
  conversation.engineSettings.codex.contextWindow = 1000;
  conversation.segments.codex.contextSettings.contextWindow = 1000;
  manager.append(conversation, { role: 'tool', text: 'old'.repeat(4000) });
  conversation.segments.codex.cursor = conversation.seq;
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  const session = harness.sent.at(-1).session;
  manager.capture('codex', { type: 'gui:tool', id: 'tool', status: 'completed', runId: session.gen });
  assert.equal(harness.sent.length, 2);
  assert.equal(manager.recovering.size, 0);
  manager.capture('codex', { type: 'gui:compaction', state: 'running', runId: session.gen });
  assert.equal(manager.load('codex', conversation.id).compaction.state, 'running');
  assert.equal(manager.load('codex', conversation.id).compaction.native, true);
  assert.equal(manager.load('codex', conversation.id).compaction.engine, 'codex');
  assert.equal(harness.events.findLast(event => event.type === 'gui:compaction').native, true);
  manager.capture('codex', { type: 'gui:compaction', state: 'completed', runId: session.gen });
  assert.equal(manager.load('codex', conversation.id).compaction, null);
  const notice = manager.rows(conversation).at(-1);
  assert.equal(notice.compaction.native, true);
  assert.equal(typeof notice.compaction.durationMs, 'number');
  assert.ok(notice.compaction.durationMs >= 0);
  harness.finish('codex'); await run.done;
  assert.equal(harness.events.filter(event => event.type === 'result').length, 2);
});

test('native compaction failure and cancellation retain mappings without silent summary requests', async context => {
  for (const mode of ['failure', 'cancel']) {
    let started;
    const harness = await nativeFixture(context, session => {
      if (mode === 'failure') return Promise.reject(new Error('Provider unavailable'));
      return new Promise((resolve, reject) => { started = true; session.interrupt = () => reject(new Error('Canceled')); });
    });
    const { manager, conversation } = harness;
    const snapshot = JSON.stringify(conversation.segments);
    const done = manager.compact(conversation.id);
    const rejected = assert.rejects(done, mode === 'failure' ? /Provider unavailable/ : /canceled/i);
    await harness.flush();
    if (mode === 'cancel') { assert.ok(started); await manager.cancel({ sessionId: conversation.id }); }
    await rejected;
    assert.equal(JSON.stringify(conversation.segments), snapshot);
    assert.equal(harness.sent.length, 1);
    assert.equal(manager.busy(conversation.id), false);
    assert.equal(conversation.pending, null);
    const restarted = harness.restart(), restored = restarted.load('codex', conversation.id);
    assert.equal(restored.compaction.state, mode === 'failure' ? 'failed' : 'cancelled');
    if (mode === 'failure') assert.match(restored.compaction.error, /Provider unavailable/);
    restarted.append(restarted.get(conversation.id), { role: 'user', text: 'Continue after compaction' });
    assert.equal(restarted.load('codex', conversation.id).compaction, null);
  }
});

test('unsupported native compaction falls back to portable summary', async context => {
  const harness = await nativeFixture(context, async () => { throw Object.assign(new Error('Unknown method'), { code: -32601 }); });
  const { manager, conversation } = harness;
  const done = manager.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish('codex', 'success', 'Keep the original task.');
  const result = await done;
  assert.ok(result.file);
  assert.equal(conversation.segments.codex.nativeCompactionUnsupported, true);
  assert.equal(conversation.segments.codex.nativeId, undefined);
});

test('timed-out native compaction falls back to a portable summary and keeps native support', async context => {
  const harness = await nativeFixture(context, async () => { throw new Error('Codex context compaction timed out; the original thread is retained.'); });
  const { manager, conversation } = harness;
  const nativeId = conversation.segments.codex.nativeId;
  const pending = manager.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  assert.equal(conversation.segments.codex.nativeId, nativeId);
  harness.finish('codex', 'success', 'Recovered working context');
  const result = await pending;
  assert.match(fs.readFileSync(result.file, 'utf8'), /Recovered working context/);
  assert.equal(conversation.lastCompaction.reason, 'native-timeout');
  assert.notEqual(conversation.segments.codex.nativeCompactionUnsupported, true);
  assert.equal(manager.busy(conversation.id), false);
});

test('native overflow recovery keeps one user turn and waits for the continued result', async context => {
  const harness = await nativeFixture(context, async () => ({ ok: true }));
  const { manager, conversation } = harness;
  const nativeId = conversation.segments.codex.nativeId;
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Finish the work' });
  const emit = event => {
    const { session } = harness.sent.at(-1);
    if (event.type === 'result') session.running = false;
    assert.equal(manager.capture('codex', { session_id: session.sessionId, runId: session.gen, ...event }), true);
  };
  const lastCallUsage = { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5, context_window: 128000 };
  emit({ type: 'gui:usage', usage: lastCallUsage });
  emit({ type: 'result', subtype: 'error', is_error: true, result: 'context_length_exceeded',
    usage: { input_tokens: 30, cache_read_input_tokens: 400, output_tokens: 20 } });
  await harness.flush();
  assert.equal(harness.sent.length, 3);
  assert.equal(harness.sent.at(-1).opts.sessionId, nativeId);
  assert.match(harness.sent.at(-1).prompt, /Continue the unfinished user task/);
  assert.equal(manager.messages(conversation).filter(row => row.role === 'user').length, 2);
  emit({ type: 'result', subtype: 'success', result: 'Finished',
    usage: { input_tokens: 12, cache_read_input_tokens: 90, output_tokens: 4 } });
  const result = await run.done;
  assert.equal(result.result, 'Finished');
  assert.deepEqual(result.usage, { input_tokens: 42, cache_read_input_tokens: 490, output_tokens: 24 });
  assert.deepEqual(harness.events.findLast(event => event.type === 'result').lastCallUsage, lastCallUsage);
  const loaded = harness.restart().load('codex', conversation.id);
  assert.deepEqual(loaded.messages.at(-1).lastCallUsage, lastCallUsage);
  assert.deepEqual(loaded.messages.at(-1).usage, result.usage);
  assert.equal(loaded.requestUsage[run.userSeq].total, 556);
});

test('the Codex app-server input character cap counts as context overflow', async context => {
  const harness = await nativeFixture(context, async () => ({ ok: true }));
  const { manager, conversation } = harness;
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Finish the work' });
  harness.finish('codex', 'error', 'Input exceeds the maximum length of 1048576 characters.');
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /Continue the unfinished user task/);
  assert.equal(manager.messages(conversation).filter(row => row.role === 'user').length, 2);
  harness.finish('codex', 'success', 'Finished');
  assert.equal((await run.done).result, 'Finished');
});

test('a replayed history over the Codex input character cap compacts before sending', async context => {
  const harness = fixture(context);
  const waitFor = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setImmediate(r)); };
  const first = await harness.manager.send('codex', { prompt: 'Remember the original task' });
  harness.finish('codex'); await first.done;
  const conversation = harness.manager.get(first.sessionId);
  // A million-token window leaves the token guard silent while the app-server
  // still refuses any single turn whose input text exceeds 1 << 20 characters.
  conversation.engineSettings.codex.contextWindow = 997500;
  harness.manager.append(conversation, { role: 'tool', text: 'Oversized tool output '.repeat(44000) });
  conversation.segments.codex.cursor = 0;
  harness.manager.save(conversation);
  const run = harness.manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  await waitFor(() => /compact working context/.test(harness.sent.at(-1)?.prompt || ''));
  // One engine summary request has to stay under the same cap as the replay.
  assert.ok(harness.sent.at(-1).prompt.length <= 1 << 20);
  for (let attempt = 0; attempt < 16 && /compact working context/.test(harness.sent.at(-1).prompt); attempt++) {
    harness.finish('codex', 'success', '## Summary of the oversized turn');
    await harness.flush();
  }
  await waitFor(() => harness.sent.length > 1 && !/compact working context/.test(harness.sent.at(-1).prompt));
  assert.match(harness.sent.at(-1).prompt, /Continue/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /Oversized tool output/);
  assert.ok(harness.manager.get(conversation.id).segments.codex.compactFile);
  harness.finish('codex');
  await (await run).done;
});

test('a Markdown handoff exports oversized Codex history locally without compacting or replaying it', async context => {
  const harness = fixture(context);
  const first = await harness.manager.send('codex', { prompt: 'Remember the original task' });
  harness.finish('codex'); await first.done;
  const conversation = harness.manager.get(first.sessionId);
  conversation.engineSettings.codex.contextWindow = 997500;
  harness.manager.append(conversation, { role: 'tool', text: 'Oversized tool output '.repeat(44000) });
  conversation.segments.codex.cursor = 0;
  harness.manager.save(conversation);
  const sourceSends = harness.sent.length;
  const switching = harness.manager.switchEngine(conversation.id, 'kimi', 'markdown');
  await harness.flush();
  assert.equal(harness.sent.length, sourceSends + 1);
  assert.equal(harness.sent.at(-1).engine, 'kimi');
  assert.doesNotMatch(harness.sent.at(-1).prompt, /Oversized tool output|compact working context/);
  const handoff = conversation.handoffs.at(-1);
  assert.match(fs.readFileSync(handoff.fullPath, 'utf8'), /Oversized tool output/);
  assert.equal(conversation.lastCompaction, undefined);
  harness.finish('kimi', 'success', 'Acknowledged');
  const result = await switching;
  assert.equal(result.engine, 'kimi');
  assert.equal(harness.manager.get(conversation.id).currentEngine, 'kimi');
});

test('pausing a goal during native overflow compaction interrupts it without advancing rounds', async context => {
  let interrupted = false;
  const harness = await nativeFixture(context, session => new Promise((resolve, reject) => {
    session.interrupt = () => { interrupted = true; reject(new Error('Canceled')); };
  }));
  const { manager, conversation } = harness;
  await manager.command('codex', 'goal-start', { sessionId: conversation.id, objective: 'Finish the experiment' });
  const goal = manager.goals.get(conversation.id);
  goal.drive(); await harness.flush();
  const rounds = goal.goal.roundsStarted;
  harness.finish('codex', 'error', 'context_length_exceeded');
  await harness.flush();
  assert.ok(manager.switching.get(conversation.id)?.session);
  await manager.command('codex', 'goal-pause', { sessionId: conversation.id });
  await harness.flush();
  assert.equal(interrupted, true);
  assert.equal(goal.goal.phase, 'paused');
  assert.equal(goal.goal.roundsStarted, rounds);
  assert.equal(manager.busy(conversation.id), false);
  assert.equal(harness.sent.length, 2);
});

test('unsynchronized history uses portable compaction instead of discarding records after the native cursor', async context => {
  const harness = await nativeFixture(context, async () => { throw new Error('Must not compact an incomplete native history'); });
  const { manager, conversation } = harness;
  manager.append(conversation, { role: 'assistant', text: 'Imported work not yet sent to Codex' });
  const done = manager.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /Imported work not yet sent/);
  harness.finish('codex', 'success', 'Portable checkpoint with imported work');
  assert.ok((await done).file);
});

test('switching harness after native compaction retains public history for the receiving engine', async context => {
  const harness = await nativeFixture(context, async () => ({ ok: true }));
  const { manager, conversation } = harness;
  await manager.compact(conversation.id);
  const run = await manager.send('kimi', { sessionId: conversation.id, prompt: 'Take over' });
  assert.match(harness.sent.at(-1).prompt, /Remember the original task/);
  assert.match(harness.sent.at(-1).prompt, /Answer from codex/);
  harness.finish('kimi'); await run.done;
});

for (const finalText of ['Verified answer', '']) test('Codex structured output survives shared history reload: ' + (finalText || 'process only'), async context => {
  const harness = fixture(context), manager = harness.manager;
  const run = await manager.send('codex', { prompt: 'Inspect the code' });
  const session = harness.sent.at(-1).session;
  const outputBlocks = [{ type: 'text', phase: 'commentary', text: 'I will inspect.' },
    ...(finalText ? [{ type: 'text', phase: 'final_answer', text: finalText }] : [])];
  manager.capture('codex', { type: 'stream_event', runId: session.gen, event: {
    type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I will inspect.' + finalText },
  } });
  manager.capture('codex', { type: 'result', subtype: 'success', runId: session.gen, result: finalText, outputBlocks });
  assert.equal((await run.done).result, finalText);
  const answer = harness.restart().load('codex', run.sessionId).messages.at(-1);
  assert.equal(answer.text, finalText);
  assert.deepEqual(answer.outputBlocks, outputBlocks);
});
test('loading a live conversation reads its historical messages only once', async context => {
  const harness = fixture(context), manager = harness.manager;
  const conversation = manager.create('codex');
  manager.append(conversation, { role: 'user', text: 'Earlier request' });
  manager.append(conversation, { role: 'assistant', text: 'Earlier answer' });
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  const original = manager.messages.bind(manager);
  let reads = 0;
  manager.messages = conversation => { reads++; return original(conversation); };
  const loaded = manager.load('codex', conversation.id);
  assert.equal(reads, 1);
  assert.deepEqual(loaded.messages.map(row => row.text), ['Earlier request', 'Earlier answer', 'Continue']);
  assert.deepEqual(loaded.live.messages.map(row => row.text), ['Earlier request', 'Earlier answer']);
  assert.equal(loaded.live.prompt, 'Continue');
  harness.finish('codex');
  await run.done;
  assert.equal(manager.load('codex', conversation.id).messages.length, 4);
});

for (const engine of ENGINES) test(engine + ' sidebar fork is immediately persisted, renameable and independent before sending', async context => {
  const harness = fixture(context), manager = harness.manager;
  const workspace = manager.workspaces.metaOp({ op: 'create-workspace', name: 'Research', path: harness.root }).workspace;
  const source = manager.create(engine, workspace.id, 'Original');
  source.apiModel = 'chosen-model';
  source.engineSettings[engine] = { thinkingBudget: 'high', permissionMode: 'plan' };
  source.segments[engine] = { nativeId: 'source-native', cursor: 0 };
  manager.append(source, { role: 'user', text: 'Initial request' });
  manager.append(source, { role: 'assistant', text: 'Initial answer' });
  manager.append(source, { role: 'assistant', text: 'Internal details', internal: true });
  manager.save(source);
  await manager.command(engine, 'rename-session', { id: source.id, title: 'Renamed original' });
  const snapshot = JSON.stringify(source);
  const result = await manager.command(engine, 'fork-session', { sessionId: source.id });
  assert.equal(result.ok, true);
  assert.notEqual(result.sessionId, source.id);
  assert.equal(harness.sent.length, 0);
  const fork = manager.get(result.sessionId);
  assert.equal(fork.title, 'Fork of Renamed original');
  assert.equal(fork.workspaceId, workspace.id);
  assert.equal(fork.cwd, source.cwd);
  assert.equal(fork.apiModel, source.apiModel);
  assert.deepEqual(fork.engineSettings, source.engineSettings);
  assert.notEqual(fork.engineSettings[engine], source.engineSettings[engine]);
  assert.deepEqual(fork.segments, {});
  assert.deepEqual(manager.messages(fork).map(row => row.text), ['Initial request', 'Initial answer']);
  assert.equal(JSON.stringify(source), snapshot);
  const second = await manager.command(engine, 'fork-session', { sessionId: source.id });
  assert.equal(manager.get(second.sessionId).title, 'Fork of Renamed original (2)');
  const localized = await manager.command(engine, 'fork-session', { sessionId: source.id, title: '分叉 · Renamed original' });
  assert.equal(manager.get(localized.sessionId).title, '分叉 · Renamed original');
  const listed = (await manager.list(engine)).sessions.find(session => session.id === fork.id);
  assert.equal(listed.title, fork.title);
  await manager.command(engine, 'rename-session', { id: fork.id, title: 'Alternative approach' });
  const restarted = harness.restart();
  assert.equal((await restarted.list(engine)).sessions.find(session => session.id === fork.id).title, 'Alternative approach');
  assert.deepEqual(restarted.load(engine, fork.id).messages.map(row => row.text), ['Initial request', 'Initial answer']);
  const run = await restarted.send(engine, { sessionId: fork.id, prompt: 'Continue the branch' });
  assert.equal(run.sessionId, fork.id);
  assert.equal(restarted.items.size, 4);
  assert.match(harness.sent.at(-1).prompt, /Initial request/);
  assert.equal(restarted.messages(restarted.get(source.id)).length, 2);
  harness.finish(engine);
  await run.done;
});

test('default fork prefixes follow the configured language without renaming existing branches', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Research $&');
  harness.args.saveConfig({ language: 'zh-CN' });
  const chinese = manager.fork('codex', { sessionId: source.id });
  assert.equal(chinese.title, '分叉 · Research $&');
  assert.equal(manager.fork('codex', { sessionId: source.id }).title, '分叉 · Research $& (2)');
  harness.args.saveConfig({ language: 'en' });
  assert.equal(manager.fork('codex', { sessionId: source.id }).title, 'Fork of Research $&');
  assert.equal(manager.get(chinese.id).title, '分叉 · Research $&');
  assert.equal(manager.fork('codex', { sessionId: source.id, title: 'Custom title' }).title, 'Custom title');
});

test('sidebar fork excludes the entire live turn and leaves the source running', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('claude', null, 'Live source');
  manager.append(source, { role: 'user', text: 'Completed request' });
  manager.append(source, { role: 'assistant', text: 'Completed answer' });
  const run = await manager.send('claude', { sessionId: source.id, prompt: 'Working' });
  manager.append(source, { role: 'tool', text: 'Live tool' });
  manager.append(source, { role: 'user', text: 'Steering', steered: true });
  manager.append(source, { role: 'assistant', text: 'Partial answer' });
  source.modelSessions = { live: { nativeId: 'unsafe-live-thread' } };
  const result = await manager.command('claude', 'fork-session', { sessionId: run.sessionId });
  const fork = manager.get(result.sessionId);
  assert.deepEqual(manager.messages(fork).map(row => row.text), ['Completed request', 'Completed answer']);
  assert.deepEqual(fork.modelSessions, {});
  assert.equal(manager.active.has(source.id), true);
  // The same boundary applies while the original turn recovers its context.
  const active = manager.active.get(source.id);
  manager.recovering.set(source.id, active); manager.active.delete(source.id);
  assert.deepEqual(manager.messages(manager.fork('claude', { sessionId: source.id })).map(row => row.text), ['Completed request', 'Completed answer']);
  manager.recovering.delete(source.id); manager.active.set(source.id, active);
  harness.finish('claude');
  await run.done;
  await manager.command('claude', 'archive-session', { id: run.sessionId });
  await assert.rejects(manager.command('claude', 'fork-session', { sessionId: run.sessionId }), /Restore/);
  await assert.rejects(manager.command('claude', 'fork-session', { sessionId: 'missing' }), /not found/);
  assert.equal(manager.items.size, 3);
});

test('sidebar fork copies revised history without discarded turns', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Revised conversation');
  const original = manager.append(source, { role: 'user', text: 'Discarded request' });
  manager.append(source, { role: 'assistant', text: 'Discarded answer' });
  manager.append(source, { role: 'revision', replacesSeq: original.seq, text: 'Revised request' });
  manager.append(source, { role: 'assistant', text: 'Revised answer' });
  manager.save(source);
  const result = await manager.command('codex', 'fork-session', { sessionId: source.id });
  assert.deepEqual(manager.messages(manager.get(result.sessionId)).map(row => row.text), ['Revised request', 'Revised answer']);
  assert.equal(harness.sent.length, 0);
});

test('a reply-level fork copies a long conversation only through that completed turn', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Long research thread');
  const requests = [];
  for (let index = 0; index < 40; index++) {
    const user = manager.append(source, { role: 'user', text: 'Question ' + index });
    const answer = manager.append(source, { role: 'assistant', text: 'Answer ' + index, userSeq: user.seq });
    manager.append(source, { role: 'tool', text: JSON.stringify({ type: 'gui:tool', id: 'tool-' + index }), userSeq: user.seq });
    requests.push({ userSeq: user.seq, assistantSeq: answer.seq });
  }
  manager.append(source, { role: 'notice', text: 'Context compacted: summary saved', userSeq: requests[1].userSeq });
  manager.save(source);
  const target = requests[12];
  const result = await manager.command('codex', 'fork-session',
    { sessionId: source.id, userSeq: target.userSeq, assistantSeq: target.assistantSeq });
  const fork = manager.get(result.sessionId);
  const copied = manager.messages(fork);
  assert.equal(copied.at(0).text, 'Question 0');
  assert.equal(copied.find(row => row.role === 'assistant')?.text, 'Answer 0');
  assert.ok(copied.some(row => row.text === 'Answer 12'), 'the selected completed reply is included');
  assert.ok(copied.every(row => row.text !== 'Question 13'));
  assert.ok(copied.every(row => row.text !== 'Answer 13'));
  assert.ok(copied.every(row => row.text !== 'Answer 39'));
  assert.equal(fork.forkPoint.userSeq, target.userSeq);
  assert.equal(fork.forkPoint.assistantSeq, target.assistantSeq);
  assert.equal(manager.messages(source).length, 81);
  assert.equal(harness.sent.length, 0);
});

test('a reply-level fork rejects a running reply and an unrelated assistant row', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('claude', null, 'Active thread');
  const user = manager.append(source, { role: 'user', text: 'Completed question' });
  const answer = manager.append(source, { role: 'assistant', text: 'Completed answer', userSeq: user.seq });
  const run = await manager.send('claude', { sessionId: source.id, prompt: 'Still working' });
  await assert.rejects(manager.command('claude', 'fork-session',
    { sessionId: source.id, userSeq: run.userSeq, assistantSeq: answer.seq }), /finish/);
  await assert.rejects(manager.command('claude', 'fork-session',
    { sessionId: source.id, userSeq: user.seq, assistantSeq: user.seq }), /no longer available/);
  harness.finish('claude');
  await run.done;
});

test('a reply-level fork does not reuse a complete native session', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Native conversation');
  const user = manager.append(source, { role: 'user', text: 'First question' });
  const answer = manager.append(source, { role: 'assistant', text: 'First answer', userSeq: user.seq });
  manager.append(source, { role: 'user', text: 'Later question' });
  manager.append(source, { role: 'assistant', text: 'Later answer' });
  source.segments.codex = { nativeId: 'source-native', isolated: true, cursor: source.seq };
  manager.save(source);
  let nativeForkCalls = 0;
  harness.drivers.codex.forkNative = async () => { nativeForkCalls++; return { nativeId: 'unexpected' }; };
  const result = await manager.command('codex', 'fork-session',
    { sessionId: source.id, userSeq: user.seq, assistantSeq: answer.seq });
  assert.equal(nativeForkCalls, 0);
  assert.deepEqual(manager.messages(manager.get(result.sessionId)).map(row => row.text), ['First question', 'First answer']);
  assert.equal(manager.get(result.sessionId).segments.codex, undefined);
});

test('a reply-level fork sends only its copied prefix to the next turn', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Replay boundary');
  const turns = [];
  for (let index = 0; index < 8; index++) {
    const user = manager.append(source, { role: 'user', text: 'TURN_' + index });
    turns.push({ userSeq: user.seq });
    manager.append(source, { role: 'assistant', text: 'ANSWER_' + index, userSeq: user.seq });
  }
  manager.save(source);
  const fork = manager.get((await manager.command('codex', 'fork-session', {
    sessionId: source.id, userSeq: turns[3].userSeq, assistantSeq: turns[3].userSeq + 1,
  })).sessionId);
  const run = await manager.send('codex', { sessionId: fork.id, prompt: 'CONTINUE_AFTER_FORK' });
  const prompt = harness.sent.at(-1).prompt;
  assert.match(prompt, /TURN_0/);
  assert.match(prompt, /TURN_3/);
  assert.doesNotMatch(prompt, /TURN_4|TURN_5|TURN_6|TURN_7/);
  harness.finish('codex');
  await run.done;
  assert.deepEqual(manager.messages(fork).map(row => row.text), [
    'TURN_0', 'ANSWER_0', 'TURN_1', 'ANSWER_1', 'TURN_2', 'ANSWER_2', 'TURN_3', 'ANSWER_3',
    'CONTINUE_AFTER_FORK', 'Answer from codex',
  ]);
});

test('a reply-level fork at the live boundary may still use a native fork', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Latest reply');
  const user = manager.append(source, { role: 'user', text: 'Latest question' });
  const answer = manager.append(source, { role: 'assistant', text: 'Latest answer', userSeq: user.seq });
  manager.append(source, { role: 'assistant', text: 'Internal detail', internal: true });
  source.segments.codex = { nativeId: 'latest-native', isolated: true, cursor: source.seq };
  manager.save(source);
  let calls = 0;
  harness.drivers.codex.forkNative = async options => {
    calls++;
    assert.equal(options.boundary, undefined);
    return { nativeId: 'independent-native' };
  };
  const result = await manager.command('codex', 'fork-session',
    { sessionId: source.id, userSeq: user.seq, assistantSeq: answer.seq });
  assert.equal(calls, 1);
  const fork = manager.get(result.sessionId);
  assert.equal(fork.segments.codex.nativeId, 'independent-native');
  assert.equal(fork.forkPoint.nativeId, 'independent-native');
  assert.equal(typeof fork.forkPoint.nativeAt, 'number');
});

test('a reply-level fork before the live boundary never calls the native fork', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', null, 'Historical reply');
  const user = manager.append(source, { role: 'user', text: 'Historical question' });
  const answer = manager.append(source, { role: 'assistant', text: 'Historical answer', userSeq: user.seq });
  manager.append(source, { role: 'user', text: 'Later question' });
  manager.append(source, { role: 'assistant', text: 'Later answer' });
  source.segments.codex = { nativeId: 'complete-native', isolated: true, cursor: source.seq };
  manager.save(source);
  let calls = 0;
  harness.drivers.codex.forkNative = async () => { calls++; return { nativeId: 'must-not-run' }; };
  const result = await manager.command('codex', 'fork-session',
    { sessionId: source.id, userSeq: user.seq, assistantSeq: answer.seq });
  assert.equal(calls, 0);
  assert.equal(manager.get(result.sessionId).segments.codex, undefined);
});

for (const mode of ['sidebar', 'tool']) for (const first of ['source', 'fork']) test(`${mode} fork retains shared handoffs after deleting ${first}, including after restart`, async context => {
  const harness = fixture(context, { conversationModels: () => [{ id: 'fixture', thinking: [] }] });
  let manager = harness.manager;
  const source = manager.create('claude', null, 'Original');
  const file = path.join(harness.root, 'handoffs', 'shared.md');
  const fullPath = path.join(harness.root, 'handoffs', 'shared.jsonl');
  const summary = path.join(harness.root, 'handoffs', 'summary.md');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'Important handoff');
  fs.writeFileSync(fullPath, 'Important full transcript');
  fs.writeFileSync(summary, 'Important compacted context');
  source.handoffs.push({ file, fullPath, status: 'complete' });
  manager.append(source, { role: 'notice', text: 'Markdown handoff', file, fullPath });
  manager.append(source, { role: 'notice', text: 'Context compacted: summary saved', file: summary });
  manager.save(source);
  const fork = mode === 'sidebar' ? manager.fork('claude', { sessionId: source.id })
    : manager.get(require('../src/engines/conversation-control').callConversationTool(manager, source.id,
      'camellia_conversation_fork', { request_id: 'fork-with-handoff', title: 'Fork' }, { userSeq: source.seq }).conversation.id);
  const kept = first === 'source' ? fork.id : source.id;
  manager.workspaces.archiveSession(kept, true);
  manager = harness.restart();
  await manager.purge(first === 'source' ? source.id : fork.id);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Important handoff');
  assert.equal(fs.readFileSync(fullPath, 'utf8'), 'Important full transcript');
  assert.equal(fs.readFileSync(summary, 'utf8'), 'Important compacted context');
  assert.deepEqual([...manager.handoffFiles(manager.get(kept))].sort(), [file, fullPath, summary].sort());
  assert.match(manager.compactionContext(manager.get(kept)), /Important compacted context/);
  const handlers = new Map(), opened = [];
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const start = main.indexOf("  ipcMain.handle('dsh:conversation-open-handoff'");
  require('node:vm').runInNewContext(main.slice(start, main.indexOf('\n  });', start) + 6), {
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, sharedConversations: manager,
    path, shell: { openPath: target => { opened.push(target); } },
  });
  const open = target => handlers.get('dsh:conversation-open-handoff')(null, { sessionId: kept, file: target });
  assert.equal(open(file).ok, true);
  assert.equal(open(summary).ok, true);
  assert.equal(open(path.join(harness.root, 'unrelated.md')).ok, false);
  assert.deepEqual(opened, [file, summary]);
  await manager.purge(kept);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(fullPath), false);
  assert.equal(fs.existsSync(summary), false);
});

test('shared conversation pagination selects the newest entries before and after restart', async context => {
  const harness = fixture(context);
  let manager = harness.manager;
  const conversations = Array.from({ length: 65 }, (_, index) => {
    const conversation = manager.create('claude', null, `Conversation ${index}`);
    conversation.updatedAt = 1000 + index;
    manager.save(conversation);
    return conversation;
  });
  for (const restart of [false, true]) {
    if (restart) manager = harness.restart();
    const page = await manager.list('claude', {});
    assert.equal(page.pagination.recent.total, 65);
    assert.deepEqual(page.sessions.map(entry => entry.id), conversations.slice(5).reverse().map(entry => entry.id));
    const more = await manager.list('claude', { limits: { recent: 65 } });
    assert.deepEqual(more.sessions.map(entry => entry.id), [...conversations].reverse().map(entry => entry.id));
  }
  const updated = manager.get(conversations[0].id);
  updated.updatedAt = 2000; manager.save(updated);
  assert.equal((await manager.list('claude', {})).sessions[0].id, updated.id);
});

for (const engine of ENGINES) test(engine + ' conversation tools create, fork, configure, send, read and cancel owned children', async context => {
  const harness = fixture(context, {
    createGoalBridge: async options => ({ call: options.call, close() {} }),
    conversationModels: () => [{ id: 'fixture', thinking: ['high'] }, { id: 'alternative', thinking: ['low'], contextWindow: 64000 }],
  });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  harness.drivers[engine].settings = () => ({ model: 'fixture', connection: 'api', permissionMode: 'default', thinkingBudget: 'high', contextWindow: 100000 });
  const prior = await manager.send(engine, { prompt: 'First request' });
  harness.finish(engine); await prior.done;
  manager.append(manager.get(prior.sessionId), { role: 'assistant', text: 'Internal secret', internal: true });
  const parent = await manager.send(engine, { sessionId: prior.sessionId, prompt: 'Delegate the next task' });
  const parentSession = harness.sent.at(-1).session;
  const bridge = harness.sent.at(-1).opts.goalBridge;
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => bridge.call('camellia_conversation_' + operation, { run_token: token, ...args });
  manager.capture(engine, { type: 'assistant', conversationId: parent.sessionId, runId: parentSession.gen, message: { content: [{ type: 'text', text: 'In-flight answer' }] } });
  assert.equal(call('models').models.length, 2);
  const fork = call('fork', { request_id: 'fork', title: 'Snapshot', model: 'alternative', thinking: 'low' });
  assert.equal(fork.ok, true, fork.error);
  const child = manager.get(fork.conversation.id);
  assert.equal(child.cwd, manager.get(parent.sessionId).cwd);
  assert.equal(child.workspaceId, manager.get(parent.sessionId).workspaceId);
  assert.deepEqual(child.segments, {});
  assert.deepEqual(manager.messages(child).map(row => row.text), ['First request', 'Answer from ' + engine]);
  assert.equal(manager.settings(engine, child.id).contextWindow, 64000);
  assert.equal(manager.settings(engine, child.id).permissionMode, 'default');
  assert.equal(manager.settings(engine, parent.sessionId).model, 'fixture');
  assert.equal(call('fork', { request_id: 'fork', title: 'Snapshot', model: 'alternative', thinking: 'low' }).replayed, true);
  assert.equal(call('create', { request_id: 'fork', title: 'Snapshot' }).ok, false);
  assert.equal(call('configure', { conversation_id: child.id, thinking: 'high' }).ok, false);
  assert.equal(call('configure', { conversation_id: child.id, model: 'missing' }).ok, false);
  assert.equal(call('configure', { conversation_id: child.id, thinking: '' }).ok, true);
  assert.equal(call('configure', { conversation_id: child.id, permissionMode: 'dangerous' }).ok, false);
  const stranger = manager.create(engine);
  assert.equal(call('read', { conversation_id: stranger.id }).ok, false);
  assert.equal(call('models', { conversation_id: stranger.id }).ok, false);
  assert.equal(call('send', { conversation_id: parent.sessionId, request_id: 'self', prompt: 'No' }).ok, false);
  assert.equal(call('list').conversations.length, 2);
  assert.equal(bridge.call('camellia_conversation_list', { run_token: 'stale' }).ok, false);
  const sendArgs = { conversation_id: child.id, request_id: 'work', prompt: 'Set a goal: Keep working' };
  assert.equal(call('send', sendArgs).ok, true);
  assert.equal(call('send', sendArgs).replayed, true);
  assert.equal(call('send', { ...sendArgs, prompt: 'Different' }).ok, false);
  assert.equal(call('send', { ...sendArgs, request_id: 'duplicate' }).ok, false);
  assert.equal(call('configure', { conversation_id: child.id, model: 'fixture' }).ok, false);
  await assert.rejects(manager.purge(child.id), /Stop/);
  await harness.flush();
  const childSession = harness.sent.at(-1).session;
  assert.equal(childSession.opts.sessionId, undefined);
  assert.equal(childSession.opts.settings.model, 'alternative');
  const childToken = manager.active.get(child.id).goalRunToken;
  const childCall = (name, args) => manager.callGoalTool(child.id, name, { run_token: childToken, ...args });
  assert.equal(childCall('camellia_conversation_create', { request_id: 'recursive', title: 'Forbidden' }).ok, false);
  assert.equal(childCall('camellia_create_goal', { objective: 'Keep working', user_request: 'Set a goal:' }).ok, false);
  assert.equal(childCall('camellia_task_create', { instruction: 'Loop', user_request: '创建定时任务' }).ok, false);
  harness.finish(engine, 'success', 'Child answer', childSession);
  await harness.flush();
  const read = call('read', { conversation_id: child.id });
  assert.equal(read.requests.at(-1).state, 'finished');
  assert.equal(read.messages.at(-1).text, 'Child answer');
  assert.equal(call('send', { ...sendArgs, request_id: 'second' }).ok, true);
  await harness.flush();
  assert.equal((await call('cancel', { conversation_id: child.id })).ok, true);
  await harness.flush();
  assert.equal(call('read', { conversation_id: child.id }).requests.at(-1).state, 'stopped');
  const empty = call('create', { request_id: 'empty', title: 'Empty' });
  assert.equal(manager.messages(manager.get(empty.conversation.id)).length, 0);
  harness.finish(engine, 'success', 'Parent finished', parentSession); await parent.done;
  assert.equal(call('list').ok, false);
});

test('conversation configure keeps a reasoning level both models support', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }),
    conversationModels: () => [{ id: 'first', thinking: ['low', 'high'] }, { id: 'second', thinking: ['high', 'max'] }] });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  harness.drivers.codex.settings = () => ({ model: 'first', connection: 'api', permissionMode: 'default', thinkingBudget: 'high', contextWindow: 100000 });
  const parent = await manager.send('codex', { prompt: 'Delegate the next task' });
  const parentSession = harness.sent.at(-1).session;
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = call('create', { request_id: 'child', title: 'Worker' }).conversation;
  assert.equal(manager.settings('codex', child.id).thinkingBudget, 'high');
  // Both models offer high, so switching between them keeps it.
  assert.equal(call('configure', { conversation_id: child.id, model: 'second' }).ok, true);
  assert.equal(manager.settings('codex', child.id).model, 'second');
  assert.equal(manager.settings('codex', child.id).thinkingBudget, 'high');
  assert.equal(call('configure', { conversation_id: child.id, model: 'first' }).ok, true);
  assert.equal(manager.settings('codex', child.id).thinkingBudget, 'high');
  // A level only the old model offered still falls back to the model default.
  assert.equal(call('configure', { conversation_id: child.id, thinking: 'low' }).ok, true);
  assert.equal(call('configure', { conversation_id: child.id, model: 'second' }).ok, true);
  assert.equal(manager.settings('codex', child.id).thinkingBudget, '');
  harness.finish('codex', 'success', 'Parent finished', parentSession); await parent.done;
});

test('device-wide read tools list, read and search every stored conversation without side effects', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate work' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  // A conversation the caller does not own, with its stored settings cleared, so
  // any lazy settings read by the tool would show up as a write.
  const stranger = manager.create('dsh', undefined, 'Budget review');
  manager.append(stranger, { role: 'user', text: '把预算表在周五前发给供应商' });
  manager.append(stranger, { role: 'assistant', text: '已整理，等待确认' });
  manager.save(stranger);
  stranger.engineSettings = {}; delete stranger.apiModel; manager.save(stranger);
  const stored = JSON.stringify(manager.rawRows(stranger));
  const sessions = call('sessions');
  assert.equal(sessions.ok, true);
  assert.deepEqual(sessions.conversations.map(item => item.id).sort(), [parent.sessionId, stranger.id].sort());
  assert.equal(sessions.conversations[0].id, stranger.id);
  assert.equal(sessions.conversations[0].title, 'Budget review');
  assert.equal(sessions.conversations[0].engine, 'dsh');
  assert.ok(!('messages' in sessions.conversations[0]));
  assert.equal(JSON.stringify(manager.rawRows(stranger)), stored);
  assert.deepEqual(manager.get(stranger.id).engineSettings, {});
  assert.equal(manager.get(stranger.id).apiModel, undefined);
  // Reading any stored transcript, including one this conversation does not own.
  const history = call('history', { conversation_id: stranger.id });
  assert.equal(history.ok, true);
  assert.equal(history.count, 2);
  assert.equal(history.oldest_seq, 1);
  assert.equal(history.messages.at(-1).text, '已整理，等待确认');
  assert.equal(history.truncated, false);
  assert.equal(JSON.stringify(manager.rawRows(stranger)), stored);
  const page = call('history', { conversation_id: stranger.id, older_than: 2 });
  assert.equal(page.messages.length, 1);
  assert.equal(page.messages[0].text, '把预算表在周五前发给供应商');
  assert.equal(call('history', { conversation_id: 'missing' }).ok, false);
  // All terms must appear in the same message, and the reply names the source.
  const search = call('search', { query: '预算表 供应商' });
  assert.equal(search.ok, true);
  assert.equal(search.results.length, 1);
  assert.equal(search.results[0].conversation.id, stranger.id);
  assert.equal(search.results[0].messages, 2);
  assert.match(search.results[0].match.text, /预算表/);
  assert.equal(call('search', { query: '预算表 确认' }).results.length, 0);
  assert.equal(call('search', { query: '!!!' }).ok, false);
  // Archived conversations are hidden like the sidebar, but remain readable.
  manager.workspaces.archiveSession(stranger.id, true);
  assert.equal(call('sessions').conversations.some(item => item.id === stranger.id), false);
  assert.equal(call('sessions', { archived: true }).conversations.find(item => item.id === stranger.id).archived, true);
  assert.equal(call('history', { conversation_id: stranger.id }).archived, true);
  assert.equal(call('search', { query: '预算表' }).results.length, 0);
});

test('stored transcript pagination visits every message without skipping intermediate pages', context => {
  const { manager } = fixture(context);
  const parent = manager.create('codex');
  const conversation = manager.create('dsh');
  for (let index = 0; index < 53; index++) {
    manager.append(conversation, { role: 'user', text: 'Message ' + index });
    manager.append(conversation, { role: 'tool', text: '{}' });
  }
  const { callConversationTool } = require('../src/engines/conversation-control');
  const actual = [];
  let older;
  for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
    const page = callConversationTool(manager, parent.id, 'camellia_conversation_history',
      { conversation_id: conversation.id, older_than: older, limit: 10 });
    if (!page.messages.length) { assert.equal(page.oldest_seq, null); break; }
    assert.equal(page.oldest_seq, page.messages[0].seq);
    actual.unshift(...page.messages.map(row => row.seq));
    older = page.oldest_seq;
  }
  assert.deepEqual(actual, manager.messages(conversation).map(row => row.seq));
});

test('device conversation metadata follows the current engine and connection without saving settings', context => {
  const { manager } = fixture(context);
  const parent = manager.create('codex');
  const conversation = manager.create('dsh');
  conversation.apiModel = 'current-api-model';
  conversation.segments.codex = {};
  conversation.engineSettings = { dsh: { connection: 'api' },
    codex: { connection: 'subscription', model: 'stale-api-model', subscriptionModel: 'account-model' } };
  const before = JSON.stringify(conversation.engineSettings);
  const { callConversationTool } = require('../src/engines/conversation-control');
  const read = () => callConversationTool(manager, parent.id, 'camellia_conversation_sessions', {})
    .conversations.find(entry => entry.id === conversation.id);
  assert.equal(read().engine, 'dsh');
  assert.equal(read().connection, 'api');
  assert.equal(read().model, 'current-api-model');
  conversation.currentEngine = 'codex';
  assert.equal(read().model, 'account-model');
  assert.equal(JSON.stringify(conversation.engineSettings), before);
  conversation.engineSettings.codex.connection = 'api';
  assert.equal(read().model, 'current-api-model');
});

test('transcript search finds older messages and accepts a single-letter search word', context => {
  const { manager } = fixture(context);
  const parent = manager.create('codex');
  const conversation = manager.create('dsh');
  manager.append(conversation, { role: 'user', text: 'Q release anchor' });
  for (let index = 0; index < 50; index++) manager.append(conversation, { role: 'assistant', text: 'Later message ' + index });
  const { callConversationTool } = require('../src/engines/conversation-control');
  for (const query of ['release anchor', 'Q']) {
    const result = callConversationTool(manager, parent.id, 'camellia_conversation_search', { query });
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].conversation.id, conversation.id);
    assert.equal(result.results[0].match.seq, 1);
  }
});

test('an agent renames its current conversation without gaining access to another title', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const run = await harness.manager.send('codex', { prompt: 'Rename this conversation' });
  const token = harness.manager.active.get(run.sessionId).goalRunToken;
  const call = args => harness.manager.callGoalTool(run.sessionId, 'camellia_conversation_rename', { run_token: token, ...args });
  const renamed = call({ title: '  Release triage  ' });
  assert.equal(renamed.ok, true, renamed.error);
  assert.equal(renamed.conversation.title, 'Release triage');
  assert.equal(harness.manager.workspaces.sessionMeta().titles[run.sessionId], 'Release triage');
  assert.ok(harness.events.some(event => event.type === 'conversation:title'
    && event.session_id === run.sessionId && event.title === 'Release triage'));
  assert.equal((await harness.manager.list('codex', { activeSessionId: run.sessionId })).sessions
    .find(conversation => conversation.id === run.sessionId).title, 'Release triage');
  const other = harness.manager.create('codex', undefined, 'Other conversation');
  const targeted = call({ title: 'Wrong target', conversation_id: other.id });
  assert.equal(targeted.ok, false);
  assert.equal(harness.manager.workspaces.sessionMeta().titles[other.id], undefined);
  assert.equal(harness.manager.get(other.id).title, 'Other conversation');
  assert.equal(call({ title: 'line\nbreak' }).ok, false);
  assert.equal(harness.manager.workspaces.sessionMeta().titles[run.sessionId], 'Release triage');
  harness.finish('codex'); await run.done;
});

test('owned children and scheduled checks may read the device, but still cannot control conversations', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate the audit' });
  const parentSession = harness.sent.at(-1).session;
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = manager.get(call('create', { request_id: 'reader', title: 'Reader' }).conversation.id);
  const sendArgs = { conversation_id: child.id, request_id: 'read', prompt: 'Look around' };
  assert.equal(call('send', sendArgs).ok, true);
  await harness.flush();
  const childSession = harness.sent.at(-1).session;
  const childToken = manager.active.get(child.id).goalRunToken;
  const childCall = (operation, args = {}) => manager.callGoalTool(child.id, 'camellia_conversation_' + operation, { run_token: childToken, ...args });
  assert.equal(childCall('sessions').ok, true);
  assert.ok(childCall('sessions').conversations.some(item => item.id === parent.sessionId));
  assert.equal(childCall('search', { query: 'audit' }).ok, true);
  assert.ok(childCall('search', { query: 'audit' }).results.some(result => result.conversation.id === parent.sessionId));
  assert.equal(childCall('history', { conversation_id: parent.sessionId }).ok, true);
  assert.equal(childCall('create', { request_id: 'recursive', title: 'Forbidden' }).ok, false);
  assert.equal(childCall('send', { conversation_id: parent.sessionId, request_id: 'self', prompt: 'No' }).ok, false);
  const childDone = manager.active.get(child.id).done, parentDone = manager.active.get(parent.sessionId).done;
  harness.finish('codex', 'success', 'Child read the device', childSession);
  await childDone;
  harness.finish('codex', 'success', 'Parent finished', parentSession);
  await parentDone;
  const created = manager.tasks.create(parent.sessionId, 'codex', { instruction: 'Check the log', user_request: 'q', intervalMinutes: 10, maxRepairs: 0 });
  const task = manager.tasks.get(created.id, parent.sessionId);
  task.nextRunAt = Date.now() - 1;
  await manager.tasks.tick(); await harness.flush();
  const checkSession = harness.sent.at(-1).session;
  const checkToken = manager.active.get(parent.sessionId).goalRunToken;
  const checkDone = manager.active.get(parent.sessionId).done;
  const checkCall = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: checkToken, ...args });
  assert.equal(checkCall('sessions').ok, true);
  assert.equal(checkCall('search', { query: 'audit' }).ok, true);
  assert.equal(checkCall('history', { conversation_id: child.id }).ok, true);
  assert.equal(checkCall('create', { request_id: 'scheduled', title: 'No' }).ok, false);
  assert.equal(checkCall('send', { conversation_id: child.id, request_id: 'no', prompt: 'No' }).ok, false);
  harness.finish('codex', 'success', 'Checked', checkSession);
  await checkDone;
});

for (const mode of ['cancel', 'close', 'failure', 'compact-cancel', 'compact-close']) test('child startup reservation handles ' + mode, async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate work' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const created = call(mode.startsWith('compact-') ? 'fork' : 'create', { request_id: 'child', title: 'Worker' });
  const child = manager.get(created.conversation.id);
  let release, rejectStart;
  manager.prepare = () => new Promise((resolve, reject) => { release = resolve; rejectStart = reject; });
  if (mode.startsWith('compact-')) manager.estimateTokens = () => 1000000;
  assert.equal(call('send', { conversation_id: child.id, request_id: 'start', prompt: 'Work' }).ok, true);
  assert.equal(manager.busy(child.id), true);
  await assert.rejects(manager.send('codex', { sessionId: child.id, prompt: 'Race' }), /starting/);
  assert.equal(call('configure', { conversation_id: child.id, thinking: '' }).ok, false);
  await assert.rejects(manager.purge(child.id), /Stop/);
  if (mode.endsWith('close')) manager.closeGoalTools();
  else if (mode !== 'failure') await call('cancel', { conversation_id: child.id });
  if (mode === 'failure') rejectStart(new Error('Runtime unavailable'));
  else release();
  await harness.flush();
  assert.equal(harness.sent.length, 1);
  assert.equal(child.controlSends[0].state, mode === 'failure' ? 'error' : 'stopped');
  if (mode.endsWith('close') && manager.stopping.has(child.id)) await manager.stopping.get(child.id);
  assert.equal(manager.busy(child.id), false);
  if (mode === 'failure') assert.match(call('read', { conversation_id: child.id }).requests[0].error, /Runtime unavailable/);
});

test('cancelling a child during MCP bridge startup prevents native dispatch', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = manager.get(call('create', { request_id: 'child', title: 'Worker' }).conversation.id);
  let release;
  manager.createGoalBridge = () => new Promise(resolve => { release = resolve; });
  call('send', { conversation_id: child.id, request_id: 'work', prompt: 'Work' });
  await harness.flush();
  await call('cancel', { conversation_id: child.id });
  release({ close() {} });
  await harness.flush();
  assert.equal(harness.sent.length, 1);
  assert.equal(child.controlSends[0].state, 'stopped');
  assert.equal(manager.busy(child.id), false);
});

test('tool-created fork excludes the whole current revised turn and superseded history', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const initial = await manager.send('codex', { prompt: 'Superseded request' });
  harness.finish('codex', 'success', 'Superseded response'); await initial.done;
  const revised = await manager.send('codex', { sessionId: initial.sessionId, editSeq: initial.userSeq, prompt: 'Revised request' });
  const token = manager.active.get(revised.sessionId).goalRunToken;
  const fork = manager.callGoalTool(revised.sessionId, 'camellia_conversation_fork', { run_token: token, request_id: 'fork', title: 'Revised snapshot' });
  assert.equal(fork.ok, true);
  assert.deepEqual(manager.messages(manager.get(fork.conversation.id)).map(row => row.text), []);
});

test('managed children show actual work and scope reply, approval and stop to the child', async context => {
  const h = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => h.manager.closeGoalTools());
  const manager = h.manager, parent = await manager.send('kimi', { prompt: 'Delegate the report review' });
  const parentActive = manager.active.get(parent.sessionId);
  const call = (operation, args) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation,
    { run_token: parentActive.goalRunToken, ...args });
  const child = manager.get(call('fork', { request_id: 'reviewer', title: 'Reviewer' }).conversation.id);
  let task = manager.subagentView(parent.sessionId)[0];
  assert.equal(task.userSeq, parent.userSeq); assert.equal(task.status, 'ready');
  assert.deepEqual(task.history, []); assert.equal(task.canReply, true);
  call('send', { request_id: 'work', conversation_id: child.id, prompt: 'Review all figures' });
  await h.flush();
  const childActive = manager.active.get(child.id);
  manager.capture('kimi', { type: 'stream_event', conversationId: child.id, runId: childActive.session.gen,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reading figure captions' } } });
  assert.match(manager.subagentView(parent.sessionId)[0].progress, /Reading figure captions/);
  manager.capture('kimi', { type: 'gui:permission', conversationId: child.id, runId: childActive.session.gen,
    requestId: 'review-approval', toolName: 'Read file', input: { path: 'figures.pdf' } });
  task = manager.subagentView(parent.sessionId)[0];
  assert.equal(task.status, 'waiting'); assert.equal(task.approvals[0].subagentId, task.id);
  await manager.subagentCommand(parent.sessionId, { taskId: task.id, engine: task.engine, operation: 'approve',
    expectedTurnId: task.turnId, approvalId: 'review-approval', fingerprint: task.approvals[0].fingerprint, allow: true });
  assert.equal(childActive.session.permissions[0], 'review-approval'); assert.equal(parentActive.session.permissions, undefined);
  await manager.subagentCommand(parent.sessionId, { taskId: task.id, engine: task.engine, operation: 'stop', expectedTurnId: task.turnId });
  await h.flush();
  assert.equal(manager.subagentView(parent.sessionId)[0].status, 'stopped'); assert.equal(manager.active.get(parent.sessionId), parentActive);
  task = manager.subagentView(parent.sessionId)[0];
  await assert.rejects(manager.subagentCommand(parent.sessionId, { taskId: task.id, engine: task.engine,
    operation: 'reply', expectedTurnId: 'stale', prompt: 'Retry' }), /changed/);
  await manager.subagentCommand(parent.sessionId, { taskId: task.id, engine: task.engine,
    operation: 'reply', expectedTurnId: task.turnId, prompt: 'Check the legend too' });
  assert.match(h.sent.at(-1).prompt, /Check the legend too/); assert.equal(manager.active.get(parent.sessionId), parentActive);
  const final = manager.active.get(child.id);
  h.finish('kimi', 'success', 'The legend is correct', final.session); await final.done;
  task = manager.subagentView(parent.sessionId)[0];
  assert.equal(task.status, 'completed'); assert.match(task.result, /legend is correct/);
  assert.ok(h.events.some(event => event.type === 'gui:subagent' && event.session_id === parent.sessionId));
});

test('child sends survive pre-compaction and overflow recovery without duplicate dispatch', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = manager.get(call('fork', { request_id: 'child', title: 'Worker' }).conversation.id);
  // Overflow recovery halves this window; preserve host headroom there too.
  manager.modelContextWindow = () => 8000 + 2 * windowsInstructionAllowance + 2 * goalInstructionAllowance;
  manager.append(child, { role: 'assistant', text: 'Prior work ' + 'x'.repeat(30000) });
  manager.save(child);
  assert.equal(call('send', { conversation_id: child.id, request_id: 'work', prompt: 'Finish the work' }).ok, true);
  await harness.flush();
  for (let attempt = 0; /compact working context/.test(harness.sent.at(-1).prompt); attempt++) {
    assert.ok(attempt < 10);
    assert.equal(manager.active.get(child.id).internal, true);
    harness.finish('codex', 'success', 'Summary of prior work');
    await harness.flush();
  }
  assert.match(harness.sent.at(-1).prompt, /Finish the work/);
  assert.equal(child.controlSends[0].state, 'running');
  harness.finish('codex', 'error', 'context_length_exceeded');
  await harness.flush();
  assert.equal(manager.active.get(child.id).internal, true);
  harness.finish('codex', 'success', 'Recovered summary');
  await harness.flush();
  const recovered = manager.active.get(child.id);
  assert.ok(recovered, 'the recovered child turn should remain active');
  assert.equal(recovered.internal, false);
  harness.finish('codex', 'success', 'Completed');
  await harness.flush();
  assert.equal(child.controlSends[0].state, 'finished');
  assert.equal(manager.busy(child.id), false);
});

test('subscription child settings remain local and archived children stay inaccessible', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }),
    conversationModels: (engine, settings) => settings.connection === 'subscription' ? [{ id: 'account', thinking: [] }] : [] });
  context.after(() => harness.manager.closeGoalTools());
  harness.drivers.kimi.settings = () => ({ model: 'account', connection: 'subscription', permissionMode: 'default' });
  harness.drivers.kimi.saveSettings = () => { throw new Error('Must not mutate global settings'); };
  const manager = harness.manager;
  const parent = await manager.send('kimi', { prompt: 'Delegate' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = call('create', { request_id: 'child', title: 'Account worker', model: 'account', thinking: '' }).conversation;
  assert.equal(manager.settings('kimi', child.id).connection, 'subscription');
  assert.equal(manager.get(child.id).engineSettings.kimi.subscriptionModel, 'account');
  assert.equal(call('configure', { conversation_id: child.id, thinking: 'high' }).ok, false);
  assert.equal(call('configure', { conversation_id: child.id, thinking: '' }).ok, true);
  manager.workspaces.archiveSession(child.id, true);
  assert.equal(call('list').conversations.length, 1);
  assert.equal(call('read', { conversation_id: child.id }).ok, false);
  assert.equal(call('create', { request_id: 'child', title: 'Account worker', model: 'account', thinking: '' }).ok, false);
});

test('late child callbacks never overwrite a replaced conversation object', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = manager.get(call('create', { request_id: 'child', title: 'Worker' }).conversation.id);
  let release;
  manager.send = () => new Promise(resolve => { release = resolve; });
  call('send', { conversation_id: child.id, request_id: 'work', prompt: 'Work' });
  const replacement = { ...child, title: 'Replacement', controlSends: [] };
  manager.save(replacement);
  release({ ok: true, runId: 999, done: Promise.resolve({ subtype: 'success', result: 'Late' }) });
  await harness.flush();
  assert.equal(manager.get(child.id), replacement);
  assert.equal(JSON.parse(fs.readFileSync(manager.file(child.id))).title, 'Replacement');
  assert.deepEqual(manager.get(child.id).controlSends, []);
});

test('child request limits, bounded reads and interrupted restart states are persisted', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const parent = await manager.send('codex', { prompt: 'Delegate' });
  const token = manager.active.get(parent.sessionId).goalRunToken;
  const call = (operation, args = {}) => manager.callGoalTool(parent.sessionId, 'camellia_conversation_' + operation, { run_token: token, ...args });
  const child = manager.get(call('create', { request_id: 'child', title: 'Worker' }).conversation.id);
  for (let index = 1; index < 8; index++) assert.equal(call('create', { request_id: 'child-' + index, title: 'Worker' }).ok, true);
  assert.equal(call('create', { request_id: 'overflow', title: 'Worker' }).ok, false);
  manager.active.get(parent.sessionId).controlSendCount = 32;
  assert.equal(call('send', { conversation_id: child.id, request_id: 'limit', prompt: 'Work' }).ok, false);
  for (let index = 0; index < 10; index++) manager.append(child, { role: 'assistant', text: 'x'.repeat(5000) });
  const read = call('read', { conversation_id: child.id });
  assert.equal(read.messages.length, 8);
  assert.equal(read.messages[0].text.length, 4000);
  assert.equal(read.truncated, true);
  child.controlSends = [{ requestId: 'starting', state: 'starting' }, { requestId: 'running', state: 'running' }, { requestId: 'finished', state: 'finished' }];
  manager.save(child);
  manager.closeGoalTools();
  const restarted = harness.restart();
  context.after(() => restarted.closeGoalTools());
  assert.deepEqual(restarted.get(child.id).controlSends.map(entry => entry.state), ['interrupted', 'interrupted', 'finished']);
  assert.equal(restarted.busy(child.id), false);
  assert.equal(harness.sent.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(restarted.file(child.id))).controlSends.map(entry => entry.state), ['interrupted', 'interrupted', 'finished']);
});

test('real stdio MCP carries search, scheduled reports and verified goals through the conversation manager', { timeout: 15000 }, async t => {
  const { createGoalToolBridge } = require('../src/engines/goal-tool-bridge');
  const { spawn } = require('node:child_process');
  const readline = require('node:readline');
  const harness = fixture(t, { createGoalBridge: options => createGoalToolBridge({ ...options, node: process.execPath }) });
  const manager = harness.manager;
  t.after(() => manager.closeGoalTools());
  const run = await manager.send('codex', { prompt: '检查现有实验，每分钟检查日志，不要自动修复。' });
  const config = harness.sent.at(-1).opts.goalBridge.config;
  const proc = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: proc.stdout });
  const pending = new Map(); let sequence = 0;
  lines.on('line', line => { const reply = JSON.parse(line); pending.get(reply.id)?.(reply); pending.delete(reply.id); });
  t.after(() => { proc.kill(); lines.close(); });
  const request = (method, params) => new Promise(resolve => {
    const id = ++sequence; pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args, token = manager.active.get(run.sessionId)?.goalRunToken) => {
    const reply = await request('tools/call', { name, arguments: { run_token: token, ...args } });
    assert.equal(reply.error, undefined);
    return JSON.parse(reply.result.content[0].text);
  };
  await request('initialize', { protocolVersion: '2025-06-18' });
  const file = path.join(manager.get(run.sessionId).cwd, 'experiment-log.txt');
  fs.writeFileSync(file, 'Epoch 8 checkpoint verified');
  const before = fs.statSync(file).mtimeMs;
  const found = await call('camellia_find_files', { query: 'checkpoint', inside: true });
  assert.equal(found.ok, true);
  assert.deepEqual(found.files.map(item => item.path), [fs.realpathSync.native(file)]);
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Epoch 8 checkpoint verified');
  assert.equal((await call('camellia_find_files', { query: 'checkpoint' }, 'stale')).ok, false);
  const options = { instruction: 'Inspect the existing log', user_request: '每分钟检查日志', intervalMinutes: 1 };
  assert.equal((await call('camellia_task_create', { ...options, maxRepairs: 1 })).ok, false);
  const created = await call('camellia_task_create', options);
  assert.equal(created.ok, true);
  assert.equal(created.task.maxRepairs, 0);
  const oldToken = manager.active.get(run.sessionId).goalRunToken;
  harness.finish('codex'); await run.done;
  assert.equal((await call('camellia_task_list', {}, oldToken)).ok, false);
  const task = manager.tasks.get(created.task.id, run.sessionId);
  task.nextRunAt = Date.now() - 1;
  await manager.tasks.tick(); await harness.flush();
  assert.equal((await call('camellia_task_repair', { task_id: task.id })).ok, false);
  assert.equal((await call('camellia_task_report', { task_id: task.id, status: 'complete', summary: 'Checkpoint verified' })).ok, true);
  const check = manager.active.get(run.sessionId);
  harness.finish('codex'); await check.done; await harness.flush();
  assert.equal(task.status, 'complete');

  const goalRun = await manager.send('codex', { sessionId: run.sessionId, prompt: '能设定一个目标，直到检查通过吗？' });
  assert.equal((await call('camellia_create_goal', { objective: 'Verify checkpoint', user_request: '设定一个目标' })).ok, true);
  assert.equal((await call('camellia_get_goal', {})).goal.objective, 'Verify checkpoint');
  assert.equal((await call('camellia_update_goal', { status: 'complete', reason: 'Checkpoint checked' })).status, 'verification_pending');
  const goal = manager.goalFor(run.sessionId);
  assert.equal(goal.view().phase, 'active');
  harness.finish('codex'); await goalRun.done; await harness.flush();
  assert.equal(goal.view().verifying.report, 'Checkpoint checked');
  assert.equal(harness.sent.at(-1).opts.goalBridge, undefined);
  harness.finish('codex', 'success', '<verify:pass> Independently checked checkpoint');
  await harness.flush();
  assert.equal(goal.view().phase, 'complete');
  assert.match(goal.view().verified.evidence, /Independently checked/);
});

test('scheduled checks use current-turn tools, report once and cannot create autonomous loops', async t => {
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => harness.manager.closeGoalTools());
  const run = await harness.manager.send('codex', { prompt: '实验已经启动了。\n能每分钟帮我看看日志吗？异常时允许自动恢复一次' });
  const bridge = harness.sent.at(-1).opts.goalBridge;
  const token = harness.manager.active.get(run.sessionId).goalRunToken;
  const created = bridge.call('camellia_task_create', { run_token: token, user_request: '能每分钟帮我看看日志吗？', instruction: 'Inspect logs', intervalMinutes: 1, maxRepairs: 1 });
  assert.equal(created.ok, true);
  assert.equal(harness.sent.length, 1);
  assert.equal(bridge.call('camellia_task_report', { run_token: token, task_id: created.task.id, status: 'complete', summary: 'Fake' }).ok, false);
  harness.finish('codex'); await run.done;
  assert.equal(bridge.call('camellia_task_list', { run_token: token }).ok, false);
  const task = harness.manager.tasks.get(created.task.id, run.sessionId);
  task.nextRunAt = Date.now() - 1;
  await harness.manager.tasks.tick(); await harness.flush();
  const active = harness.manager.active.get(run.sessionId), checkToken = active.goalRunToken;
  assert.equal(active.scheduledTaskId, task.id);
  assert.equal(bridge.call('camellia_conversation_create', { run_token: checkToken, request_id: 'scheduled', title: 'No' }).ok, false);
  assert.match(harness.sent.at(-1).prompt, /Inspect logs/);
  assert.equal(bridge.call('camellia_create_goal', { run_token: checkToken, objective: 'Loop', user_request: 'Set a goal' }).ok, false);
  assert.equal(bridge.call('camellia_task_create', { run_token: checkToken, instruction: 'Loop', user_request: '创建定时任务' }).ok, false);
  assert.equal(bridge.call('camellia_task_repair', { run_token: checkToken, task_id: task.id }).ok, true);
  assert.equal(bridge.call('camellia_task_repair', { run_token: checkToken, task_id: task.id }).ok, false);
  assert.equal(bridge.call('camellia_task_report', { run_token: checkToken, task_id: task.id, status: 'complete', summary: 'Output validated' }).ok, true);
  assert.equal(task.status, 'running');
  harness.finish('codex'); await active.done; await harness.flush();
  assert.equal(task.status, 'complete');
});

test('negative recovery requests cannot grant a repair budget on creation or update', async t => {
  for (const prohibition of ['不要自动修复', '请勿自动重启', '无需自动恢复', '无须自动恢复', '别尝试修复', '不需要自动修复', '不必自动恢复']) {
    const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
    t.after(() => harness.manager.closeGoalTools());
    const run = await harness.manager.send('codex', { prompt: '每分钟检查日志，' + prohibition });
    const bridge = harness.sent.at(-1).opts.goalBridge;
    const token = harness.manager.active.get(run.sessionId).goalRunToken;
    const args = { run_token: token, user_request: '每分钟检查日志', instruction: 'Inspect logs', maxRepairs: 1 };
    assert.equal(bridge.call('camellia_task_create', args).ok, false, prohibition);
    assert.deepEqual(harness.manager.tasks.list(), []);
    const created = bridge.call('camellia_task_create', { ...args, maxRepairs: 0 });
    assert.equal(created.ok, true);
    assert.equal(bridge.call('camellia_task_pause', { run_token: token, task_id: created.task.id }).ok, true);
    assert.equal(bridge.call('camellia_task_update', { run_token: token, task_id: created.task.id, user_request: prohibition, maxRepairs: 1 }).ok, false);
    assert.equal(harness.manager.tasks.get(created.task.id, run.sessionId).maxRepairs, 0);
    harness.finish('codex'); await run.done;
  }
});

test('scheduled task creation and updates accept conversational requests across engines', async t => {
  for (const engine of ENGINES) {
    const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
    t.after(() => harness.manager.closeGoalTools());
    const run = await harness.manager.send(engine, { prompt: '实验正在运行。\n能每十分钟帮我看看日志吗？不允许自动恢复。' });
    const bridge = harness.sent.at(-1).opts.goalBridge;
    const token = harness.manager.active.get(run.sessionId).goalRunToken;
    const args = { run_token: token, user_request: '能每十分钟帮我看看日志吗？', instruction: 'Inspect logs', intervalMinutes: 10 };
    assert.equal(bridge.call('camellia_task_create', { ...args, maxRepairs: 1 }).ok, false);
    const created = bridge.call('camellia_task_create', args);
    assert.equal(created.ok, true, engine);
    assert.equal(created.task.maxRepairs, 0);
    assert.equal(bridge.call('camellia_task_pause', { run_token: token, task_id: created.task.id }).ok, true);
    harness.finish(engine); await run.done;
    const next = await harness.manager.send(engine, { sessionId: run.sessionId, prompt: '检查不用太频繁。\n改成每半小时一次吧。' });
    const currentToken = harness.manager.active.get(run.sessionId).goalRunToken;
    const update = { run_token: currentToken, task_id: created.task.id, user_request: '改成每半小时一次吧', intervalMinutes: 30 };
    assert.equal(bridge.call('camellia_task_update', { ...update, user_request: args.user_request }).ok, false);
    assert.equal(bridge.call('camellia_task_update', { ...update, run_token: token }).ok, false);
    const updated = bridge.call('camellia_task_update', update);
    assert.equal(updated.ok, true, engine);
    assert.equal(updated.task.intervalMinutes, 30);
    assert.equal(updated.task.status, 'paused');
    harness.finish(engine); await next.done;
  }
});

test('tasks defer to Goal, reject unsupported engines and pause with conversation cancellation', async t => {
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => harness.manager.closeGoalTools());
  const run = await harness.manager.send('claude', { prompt: 'Discuss scheduled tasks' });
  const bridge = harness.sent.at(-1).opts.goalBridge, token = harness.manager.active.get(run.sessionId).goalRunToken;
  assert.equal(bridge.call('camellia_task_create', { run_token: token, instruction: 'Check', user_request: 'Monitor logs every hour' }).ok, false);
  harness.finish('claude'); await run.done;
  const created = await harness.manager.command('claude', 'task-create', { sessionId: run.sessionId, instruction: 'Check logs' });
  const task = harness.manager.tasks.get(created.task.id, run.sessionId);
  const goal = harness.manager.goalFor(run.sessionId); goal.armed = true;
  task.nextRunAt = Date.now() - 1; await harness.manager.tasks.tick();
  assert.equal(harness.sent.length, 1); assert.equal(task.status, 'scheduled'); goal.armed = false;
  task.nextRunAt = Date.now() - 1; await harness.manager.tasks.tick(); await harness.flush();
  assert.equal(harness.sent.length, 2);
  await harness.manager.cancel({ sessionId: run.sessionId }); await harness.flush();
  assert.equal(task.status, 'paused');
  const unsupported = fixture(t);
  const conversation = unsupported.manager.create('codex');
  await assert.rejects(unsupported.manager.command('codex', 'task-create', { sessionId: conversation.id, instruction: 'Check' }), /tool support/);
});

test('scheduled cancellation reclaims an unresponsive engine without pausing other tasks', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }), stopTimeoutMs: 25 });
  t.after(() => h.manager.closeGoalTools());
  const conversation = h.manager.create('codex', null, 'Checks', h.root);
  const first = h.manager.tasks.create(conversation.id, 'codex', { instruction: 'Inspect first log' });
  const other = h.manager.tasks.create(conversation.id, 'codex', { instruction: 'Inspect second log' });
  h.manager.tasks.get(first.id, conversation.id).nextRunAt = Date.now() - 1;
  await h.manager.tasks.tick(); await h.flush();
  const session = h.sent.at(-1).session;
  let shutdowns = 0;
  session.interrupt = () => {};
  session.shutdown = async () => { shutdowns++; session.running = false; session.dead = true; };
  const result = await h.manager.command('codex', 'task-cancel', { sessionId: conversation.id, id: first.id });
  assert.equal(result.task.status, 'cancelled'); assert.equal(result.task.stopping, true);
  if (h.manager.stopping.has(conversation.id)) await h.manager.stopping.get(conversation.id);
  await h.flush();
  assert.equal(shutdowns, 1); assert.equal(h.manager.busy(conversation.id), false);
  assert.equal(h.manager.tasks.inflight.has(first.id), false);
  assert.equal(h.manager.tasks.get(other.id, conversation.id).status, 'scheduled');
});

test('cancelling a scheduled check during pre-send compaction releases its reservation', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }), stopTimeoutMs: 25,
    modelContextWindow: () => 20000, summarize: { available: () => true, run: () => new Promise(() => {}) } });
  t.after(() => h.manager.closeGoalTools());
  const conversation = h.manager.create('codex', null, 'Checks', h.root);
  h.manager.append(conversation, { role: 'user', text: 'Inspect logs' });
  h.manager.append(conversation, { role: 'tool', text: 'old context '.repeat(15000) });
  const task = h.manager.tasks.create(conversation.id, 'codex', { instruction: 'Inspect logs' });
  h.manager.tasks.get(task.id, conversation.id).nextRunAt = Date.now() - 1;
  await h.manager.tasks.tick(); await h.flush();
  assert.equal(h.manager.switching.get(conversation.id)?.scheduledTaskId, task.id);
  await h.manager.command('codex', 'task-cancel', { sessionId: conversation.id, id: task.id });
  if (h.manager.stopping.has(conversation.id)) await h.manager.stopping.get(conversation.id);
  await h.flush();
  assert.equal(h.manager.busy(conversation.id), false); assert.equal(h.manager.tasks.inflight.has(task.id), false);
  assert.equal(h.sent.length, 0);
});

test('new task schedule fields cross the authenticated tool bridge on every engine', async t => {
  for (const engine of ENGINES) for (const scheduleType of ['once', 'daily']) {
    const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
    t.after(() => h.manager.closeGoalTools());
    const prompt = 'Schedule a log check ' + scheduleType;
    const run = await h.manager.send(engine, { prompt });
    const active = h.manager.active.get(run.sessionId), bridge = h.sent.at(-1).opts.goalBridge;
    const args = scheduleType === 'once' ? { runAt: new Date(Date.now() + 3600000).toISOString() }
      : { dailyTime: '09:00', timeZone: 'Asia/Hong_Kong' };
    const result = bridge.call('camellia_task_create', { run_token: active.goalRunToken, user_request: prompt,
      instruction: 'Inspect log', scheduleType, ...args });
    assert.equal(result.ok, true, result.error); assert.equal(result.task.schedule.type, scheduleType);
    h.finish(engine); await run.done;
  }
});

test('composer cancellation ends all unfinished tasks only in its conversation', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  const conversation = h.manager.create('codex'), other = h.manager.create('claude');
  const create = async (id, instruction) => (await h.manager.command('codex', 'task-create', { sessionId: id, instruction })).task;
  const running = await create(conversation.id, 'Check running experiment');
  const waiting = await create(conversation.id, 'Check waiting experiment');
  const paused = await create(conversation.id, 'Check paused experiment');
  const ended = await create(conversation.id, 'Already cancelled');
  const independent = await create(other.id, 'Other conversation');
  await h.manager.command('codex', 'task-pause', { sessionId: conversation.id, id: paused.id });
  await h.manager.command('codex', 'task-cancel', { sessionId: conversation.id, id: ended.id });
  const oldHistory = h.manager.tasks.get(ended.id, conversation.id).history;
  h.manager.tasks.get(running.id, conversation.id).nextRunAt = Date.now() - 1;
  await h.manager.tasks.tick(); await h.flush();
  assert.equal(h.manager.tasks.get(running.id, conversation.id).status, 'running');
  assert.equal(h.sent.length, 1);
  const result = await h.manager.command('codex', 'task-cancel-all', { sessionId: conversation.id });
  await h.flush();
  assert.equal(result.ok, true); assert.equal(result.tasks.length, 4);
  for (const task of [running, waiting, paused]) {
    const saved = h.manager.tasks.get(task.id, conversation.id);
    assert.equal(saved.status, 'cancelled'); assert.equal(saved.nextRunAt, null);
  }
  assert.equal(h.manager.active.has(conversation.id), false);
  assert.equal(h.manager.tasks.get(independent.id, other.id).status, 'scheduled');
  assert.deepEqual(h.manager.tasks.get(ended.id, conversation.id).history, oldHistory);
  const stored = JSON.parse(fs.readFileSync(h.manager.tasks.file, 'utf8'));
  assert.equal(stored.filter(task => task.sessionId === conversation.id && task.status === 'cancelled').length, 4);
  const deleted = await h.manager.command('codex', 'task-delete', { sessionId: conversation.id, id: ended.id });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.task.id, ended.id);
  assert.equal(h.manager.tasks.list(conversation.id).length, 3);
  assert.equal(h.manager.tasks.list(other.id).length, 1);
  assert.equal((await h.manager.command('codex', 'task-cancel-all', { sessionId: conversation.id })).ok, true);
  await h.manager.tasks.tick(); await h.flush(); assert.equal(h.sent.length, 1);
});

test('task cancellation during preparation cannot send a late check', async t => {
  let release, hold = false;
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }),
    prepare: async () => { if (hold) await new Promise(resolve => { release = resolve; }); } });
  t.after(() => harness.manager.closeGoalTools());
  const run = await harness.manager.send('codex', { prompt: 'Experiment' }); harness.finish('codex'); await run.done;
  const created = await harness.manager.command('codex', 'task-create', { sessionId: run.sessionId, instruction: 'Check logs' });
  const task = harness.manager.tasks.get(created.task.id, run.sessionId); task.nextRunAt = Date.now() - 1;
  hold = true; await harness.manager.tasks.tick(); await harness.flush();
  await harness.manager.command('codex', 'task-cancel', { sessionId: run.sessionId, id: task.id });
  release(); await harness.flush();
  assert.equal(harness.sent.length, 1); assert.equal(task.status, 'cancelled');
  assert.equal(harness.manager.active.has(run.sessionId), false);
});

test('periodic checks finish through the shared tool bridge on all five engines', async t => {
  for (const engine of ENGINES) {
    const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
    t.after(() => harness.manager.closeGoalTools());
    const conversation = harness.manager.create(engine);
    const created = await harness.manager.command(engine, 'task-create', { sessionId: conversation.id, instruction: 'Inspect existing experiment' });
    const task = harness.manager.tasks.get(created.task.id, conversation.id); task.nextRunAt = Date.now() - 1;
    await harness.manager.tasks.tick(); await harness.flush();
    const active = harness.manager.active.get(conversation.id), bridge = harness.sent.at(-1).opts.goalBridge;
    assert.equal(bridge.call('camellia_task_report', { run_token: active.goalRunToken, task_id: task.id, status: 'complete', summary: 'Artifacts checked' }).ok, true, engine);
    harness.finish(engine); await active.done; await harness.flush();
    assert.equal(task.status, 'complete', engine);
  }
});

test('artifact delivery uses the final answer and does not promote documents mentioned in commentary', async t => {
  const harness = fixture(t), manager = harness.manager;
  const conversation = manager.create('codex', undefined, 'File delivery', harness.root);
  for (const file of ['notes.md', 'phone.apk']) fs.writeFileSync(path.join(harness.root, file), 'fixture');
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Build the phone app' });
  const session = harness.sent.at(-1).session;
  for (const file of ['notes.md', 'phone.apk']) manager.capture('codex', { type: 'gui:tool', runId: session.gen,
    id: file, name: 'write_file', input: { path: file }, status: 'completed' });
  manager.capture('codex', { type: 'assistant', runId: session.gen, message: { content: [{ type: 'text', text: 'Updated `notes.md`.' }] } });
  manager.capture('codex', { type: 'result', subtype: 'success', runId: session.gen, result: '[Install](phone.apk)', outputBlocks: [
    { type: 'text', phase: 'commentary', text: 'Updated `notes.md`.' },
    { type: 'text', phase: 'final_answer', text: '[Install](phone.apk)' },
  ] });
  await run.done;
  assert.deepEqual(manager.rows(conversation).filter(row => row.role === 'assistant').at(-1).artifacts.map(file => file.name), ['phone.apk']);
});

test('turn artifacts survive restart, deduplicate references, and do not leak into the next turn', async t => {
  const harness = fixture(t);
  const run = await harness.manager.send('codex', { prompt: 'Create a report' });
  const conversation = harness.manager.get(run.sessionId);
  const file = path.join(conversation.cwd, 'report.txt');
  t.after(() => { try { fs.unlinkSync(file); } catch {} });
  fs.writeFileSync(file, 'Report');
  const session = harness.sent.at(-1).session;
  harness.manager.capture('codex', { type: 'gui:tool', runId: session.gen, id: 'write', name: 'write_file', input: { path: 'report.txt' }, status: 'completed' });
  harness.finish('codex', 'success', 'Created `report.txt`.');
  await run.done;
  assert.equal(harness.events.findLast(event => event.type === 'result').artifacts.length, 1);
  const restored = harness.restart();
  assert.equal(restored.messages(restored.get(run.sessionId)).at(-1).artifacts[0].path, file);
  const next = await restored.send('codex', { sessionId: run.sessionId, prompt: 'Thanks' });
  harness.finish('codex', 'success', 'You are welcome.');
  await next.done;
  assert.deepEqual(restored.messages(restored.get(run.sessionId)).at(-1).artifacts, []);
});

test('model goal tools adopt the current turn once and verify completion across all engines', async t => {
  for (const engine of ENGINES) {
    const changes = [];
    const harness = fixture(t, { onGoal: event => changes.push(event), createGoalBridge: async options => ({ call: options.call, close() {} }) });
    const run = await harness.manager.send(engine, { prompt: '请帮我完成测试。\n做这个任务时，设定一个 goal，直到测试通过。' });
    const active = harness.manager.active.get(run.sessionId);
    const bridge = harness.sent.at(-1).opts.goalBridge;
    const args = { run_token: active.goalRunToken, objective: '完成测试', user_request: '做这个任务时，设定一个 goal' };
    const created = bridge.call('camellia_create_goal', args);
    assert.equal(created.ok, true);
    const driver = harness.manager.goalFor(run.sessionId);
    assert.equal(driver.view().roundsStarted, 1);
    assert.equal(driver.timer, null);
    assert.equal(harness.sent.length, 1);
    assert.equal(driver.ownedSession(), active.facade);
    assert.equal(changes.at(-1).goal.engine, engine);
    assert.equal(bridge.call('camellia_create_goal', args).goal.id, created.goal.id);
    assert.equal(bridge.call('camellia_get_goal', { run_token: 'stale' }).ok, false);
    const report = { run_token: active.goalRunToken, status: 'complete', reason: 'Tests passed' };
    assert.equal(bridge.call('camellia_update_goal', report).status, 'verification_pending');
    assert.equal(driver.view().phase, 'active');
    harness.finish(engine, 'success', 'Done');
    await run.done; await harness.flush();
    assert.equal(driver.view().phase, 'active');
    assert.ok(driver.view().verifying);
    assert.equal(harness.sent.at(-1).opts.goalBridge, undefined);
    assert.equal(bridge.call('camellia_update_goal', report).ok, false);
    harness.finish(engine, 'success', '<verify:pass> Independently checked');
    await harness.flush();
    assert.equal(driver.view().phase, 'complete');
  }
});

test('goal waiting reports delay continuation across all engines and remain cancellable', async t => {
  for (const engine of ENGINES) {
    const changes = [], h = fixture(t, { onGoal: event => changes.push(event), createGoalBridge: async options => ({ call: options.call, close() {} }) });
    t.after(() => h.manager.closeGoalTools());
    const run = await h.manager.send(engine, { prompt: 'Set a goal: monitor the experiment until its output is ready' });
    const active = h.manager.active.get(run.sessionId), bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(run.sessionId);
    let now = Date.now(), timer = null;
    driver.now = () => now; driver.setTimer = (fn, delay) => (timer = { fn, delay });
    driver.clearTimer = old => { if (old === timer) timer = null; };
    const token = active.goalRunToken;
    assert.equal(bridge.call('camellia_create_goal', { run_token: token, objective: 'Monitor the experiment', user_request: 'Set a goal' }).ok, true);
    const report = { run_token: token, status: 'waiting', reason: 'Training still running', wait_seconds: 600 };
    assert.equal(bridge.call('camellia_update_goal', report).status, 'waiting_reported');
    assert.equal(bridge.call('camellia_update_goal', report).ok, true);
    assert.equal(bridge.call('camellia_update_goal', { ...report, wait_seconds: 601 }).ok, false);
    assert.equal(driver.view().waiting, null); assert.equal(timer, null);
    h.finish(engine, 'success', '<goal:complete>'); await run.done; await h.flush();
    assert.equal(driver.view().phase, 'active'); assert.equal(driver.view().waitStreak, 1);
    assert.equal(driver.view().waiting.until, now + 600000); assert.equal(timer.delay, 600000);
    assert.equal(changes.at(-1).goal.waiting.reason, report.reason);
    assert.equal(bridge.call('camellia_update_goal', report).ok, false);
    driver.drive(); await h.flush(); assert.equal(h.sent.length, 1);
    now += 600000; timer.fn(); await h.flush();
    assert.equal(h.sent.length, 2); assert.match(h.sent.at(-1).prompt, /Previous check found work still in progress/);
    const continuation = h.manager.active.get(run.sessionId);
    assert.equal(bridge.call('camellia_update_goal', { run_token: continuation.goalRunToken, status: 'waiting', reason: 'Training progressed but is still running' }).ok, true);
    h.finish(engine); await continuation.done; await h.flush(); assert.equal(timer.delay, 120000);
    const staleTimer = timer.fn;
    await h.manager.command(engine, 'goal-pause', { sessionId: run.sessionId });
    staleTimer(); await h.flush(); assert.equal(timer, null); assert.equal(h.sent.length, 2);
    assert.equal(driver.view().waiting, null); assert.equal(driver.view().phase, 'paused');
  }
});

test('a normal send command wakes a waiting Goal with the current user instruction', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Monitor training' });
  const driver = h.manager.goalFor(run.sessionId);
  assert.equal(driver.start({ objective: 'Monitor training', engine: 'codex' },
    { adoptSession: h.manager.active.get(run.sessionId).facade }).ok, true);
  let timer = null;
  driver.setTimer = (fn, delay) => (timer = { fn, delay });
  driver.clearTimer = old => { if (old === timer) timer = null; };
  h.finish('codex', 'success', '<goal:waiting> Training still running');
  await run.done; await h.flush();
  assert.equal(driver.view().waiting.reason, 'Training still running');
  assert.equal(timer.delay, 60000);
  assert.equal(h.manager.active.has(run.sessionId), false);
  assert.equal(h.manager.activity(run.sessionId), 'running', 'An armed waiting Goal still owns the conversation');
  const result = await h.manager.command('codex', 'send', {
    sessionId: run.sessionId, goalId: driver.goal.id,
    prompt: 'Check the latest output now', displayText: 'Check the latest output now',
  });
  assert.equal(result.ok, true);
  assert.equal(driver.view().waiting, null);
  assert.equal(timer, null);
  assert.equal(h.sent.length, 2);
  const active = h.manager.active.get(run.sessionId);
  assert.equal(active.goalUserPrompt, 'Check the latest output now');
  assert.match(active.promptSuffix, /Current user instruction:\n\nCheck the latest output now/);
  h.finish('codex'); await h.flush();
});

test('user-requested goal resume adopts the current reply and verifies the original goal on every engine', async t => {
  for (const engine of ENGINES) for (const phase of ['paused', 'blocked']) {
    const changes = [], h = fixture(t, { onGoal: event => changes.push(event), createGoalBridge: async options => ({ call: options.call, close() {} }) });
    const first = await h.manager.send(engine, { prompt: 'Set a goal: finish and verify the experiment' });
    const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(first.sessionId);
    const firstToken = h.manager.active.get(first.sessionId).goalRunToken;
    bridge.call('camellia_create_goal', { run_token: firstToken, objective: 'Finish the experiment', criterion: 'The original checks pass', user_request: 'Set a goal' });
    h.finish(engine, 'success', 'First step done'); await first.done;
    if (phase === 'blocked') driver.block('missing-input', 'Need input'); else driver.setPhase('paused');
    const original = driver.view();
    const instruction = phase === 'paused' ? '继续目标' : '输入已经补齐。\n能继续完成之前的目标吗？';
    const next = await h.manager.send(engine, { sessionId: first.sessionId, prompt: instruction });
    const active = h.manager.active.get(first.sessionId);
    assert.equal(bridge.call('camellia_get_goal', { run_token: active.goalRunToken }).goal.phase, phase);
    const resume = { run_token: active.goalRunToken, action: 'resume', reason: 'The user asked to continue the original goal', user_request: instruction };
    const result = bridge.call('camellia_update_goal', resume);
    assert.equal(result.ok, true); assert.equal(result.resumed, true);
    for (const key of ['id', 'objective', 'criterion', 'createdAt', 'elapsedMs', 'revision', 'lastRevision'])
      assert.deepEqual(result.goal[key], original[key], key);
    assert.equal(result.goal.roundsStarted, original.roundsStarted + 1); assert.equal(result.goal.armed, true);
    assert.equal(driver.ownedSession(), active.facade); assert.equal(driver.timer, null); assert.equal(h.sent.length, 2);
    assert.equal(changes.at(-1).goal.phase, 'active'); assert.equal(changes.at(-1).goal.engine, engine);
    assert.match(active.nativeFallbackPrompt(), /Goal continuation.*Finish the experiment/);
    assert.equal(JSON.parse(fs.readFileSync(driver.file(), 'utf8')).phase, 'active');
    const adopted = driver.view();
    assert.equal(bridge.call('camellia_update_goal', resume).resumed, false); assert.deepEqual(driver.view(), adopted);
    h.finish(engine, 'success', 'Another step done'); await next.done; await h.flush();
    assert.ok(driver.timer); driver.cancelTimer(); driver.drive(); await h.flush();
    assert.equal(h.sent.length, 3); assert.match(h.sent.at(-1).prompt, /Goal continuation.*Finish the experiment/);
    assert.match(h.sent.at(-1).prompt, /Completion criterion.*The original checks pass/);
    const continuation = h.manager.active.get(first.sessionId);
    const report = { run_token: continuation.goalRunToken, status: 'complete', reason: 'Original experiment checks passed' };
    assert.equal(bridge.call('camellia_update_goal', report).status, 'verification_pending');
    h.finish(engine, 'success', 'Checked'); await h.flush();
    assert.ok(driver.view().verifying); assert.match(h.sent.at(-1).prompt, /Goal: Finish the experiment/);
    assert.match(h.sent.at(-1).prompt, /Completion criterion: The original checks pass/);
    h.finish(engine, 'success', '<verify:pass> Original experiment independently checked'); await h.flush();
    assert.equal(driver.view().phase, 'complete');
  }
});

test('conversation pause, manual complete and removal acknowledge the result without continuing on every engine', async t => {
  const instructions = { pause: '先暂停目标，告诉我当前进展。', complete: '请把这个目标标记为完成。', remove: '移除当前目标，保留已有文件和聊天记录。' };
  for (const engine of ENGINES) for (const action of ['pause', 'complete', 'remove']) for (const steered of [false, true]) {
    const changes = [], h = fixture(t, { onGoal: event => changes.push(event), createGoalBridge: async options => ({ call: options.call, close() {} }) });
    const first = await h.manager.send(engine, { prompt: 'Set a goal: finish the experiment' });
    const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(first.sessionId);
    bridge.call('camellia_create_goal', { run_token: h.manager.active.get(first.sessionId).goalRunToken, objective: 'Finish the experiment', criterion: 'Experiment tests pass', user_request: 'Set a goal' });
    let run = first;
    if (steered) {
      h.sent.at(-1).session.steerUserMessage = async () => {};
      await h.manager.steer(engine, { sessionId: first.sessionId, runId: h.manager.active.get(first.sessionId).facade.gen, prompt: instructions[action] });
    } else {
      await h.manager.command(engine, 'goal-pause', { sessionId: first.sessionId }); await first.done;
      run = await h.manager.send(engine, { sessionId: first.sessionId, prompt: instructions[action] });
    }
    const active = h.manager.active.get(first.sessionId), original = driver.view(), count = h.sent.length;
    const control = { run_token: active.goalRunToken, action, user_request: instructions[action], reason: 'The user requested the goal action' };
    if (steered) assert.equal(bridge.call('camellia_update_goal', { run_token: active.goalRunToken, status: 'complete', reason: 'Pending claim before control' }).ok, true);
    const result = bridge.call('camellia_update_goal', control);
    assert.equal(result.ok, true); assert.equal(driver.armed, false); assert.equal(driver.timer, null);
    assert.equal(active.goalReport, undefined); assert.equal(Boolean(active.cancelled), false); assert.equal(Boolean(active.finished), false);
    assert.equal(active.facade.running, true); assert.equal(active.session.running, true); assert.equal(h.manager.active.get(first.sessionId), active);
    assert.match(active.nativeFallbackPrompt(), /Automatic Goal work has stopped/);
    assert.doesNotMatch(active.promptSuffix, /Keep working autonomously/);
    if (action === 'remove') {
      assert.equal(result.goal, null); assert.equal(changes.at(-1).goal, null); assert.equal(fs.existsSync(driver.file()), false);
    } else {
      assert.equal(result.goal.id, original.id); assert.equal(result.goal.criterion, original.criterion);
      assert.equal(result.goal.roundsStarted, original.roundsStarted); assert.equal(result.goal.verified, null);
      assert.equal(result.goal.phase, action === 'pause' ? 'paused' : 'complete');
      assert.equal(changes.at(-1).goal.phase, result.goal.phase);
    }
    const stopped = driver.view();
    assert.equal(bridge.call('camellia_update_goal', control).ok, true); assert.deepEqual(driver.view(), stopped);
    assert.equal(bridge.call('camellia_update_goal', { run_token: active.goalRunToken, status: 'complete', reason: 'Late claim' }).ok, false);
    h.finish(engine, 'success', '操作已完成。\n<goal:complete>'); await run.done; await h.flush();
    assert.equal(h.sent.length, count); assert.equal(driver.timer, null); assert.equal(driver.view()?.phase || null, stopped?.phase || null);
    assert.ok(h.manager.get(first.sessionId)); assert.match(h.manager.messages(h.manager.get(first.sessionId)).at(-1).text, /操作已完成/);
    assert.equal(h.restart().goalFor(first.sessionId).view()?.phase || null, stopped?.phase || null);
  }
});

test('all conversation goal controls reject stale quotes, automatic turns, children and scheduled checks', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const first = await h.manager.send('codex', { prompt: 'Set a goal: finish' });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(first.sessionId);
  const oldToken = h.manager.active.get(first.sessionId).goalRunToken;
  bridge.call('camellia_create_goal', { run_token: oldToken, objective: 'Finish', user_request: 'Set a goal' });
  await h.manager.command('codex', 'goal-pause', { sessionId: first.sessionId }); await first.done;
  const prompt = '先继续目标，再暂停，标记完成并移除。';
  const next = await h.manager.send('codex', { sessionId: first.sessionId, prompt });
  const active = h.manager.active.get(first.sessionId), original = driver.view();
  for (const action of ['resume', 'pause', 'complete', 'remove']) {
    const control = { run_token: active.goalRunToken, action, user_request: prompt, reason: 'The user requested the action' };
    for (const patch of [{ run_token: oldToken }, { user_request: 'Set a goal' }, { user_request: 'fabricated instruction' }])
      assert.equal(bridge.call('camellia_update_goal', { ...control, ...patch }).ok, false);
    for (const [target, key, value] of [[active, 'goalContinuation', true], [active, 'scheduledTaskId', 'scheduled-check'], [active.c, 'controlParentId', 'parent']]) {
      const originalValue = target[key]; target[key] = value;
      assert.equal(bridge.call('camellia_update_goal', control).ok, false); target[key] = originalValue;
    }
    assert.deepEqual(driver.view(), original); assert.equal(driver.timer, null);
  }
  h.finish('codex'); await next.done;
});

test('a paused Goal reply can resume after a newer instruction without counting the same round twice', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const run = await h.manager.send('codex', { prompt: 'Set a goal: finish' });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(run.sessionId), active = h.manager.active.get(run.sessionId);
  bridge.call('camellia_create_goal', { run_token: active.goalRunToken, objective: 'Finish', user_request: 'Set a goal' });
  h.sent.at(-1).session.steerUserMessage = async () => {};
  await h.manager.steer('codex', { sessionId: run.sessionId, runId: active.facade.gen, prompt: '先暂停目标' });
  const pause = { run_token: active.goalRunToken, action: 'pause', user_request: '先暂停目标', reason: 'The user requested a pause' };
  assert.equal(bridge.call('camellia_update_goal', pause).ok, true); assert.equal(driver.view().phase, 'paused');
  await h.manager.steer('codex', { sessionId: run.sessionId, runId: active.facade.gen, prompt: '现在可以继续目标了' });
  assert.equal(bridge.call('camellia_update_goal', pause).ok, false);
  assert.equal(bridge.call('camellia_update_goal', { ...pause, action: 'resume', user_request: '现在可以继续目标了' }).ok, true);
  assert.equal(driver.view().roundsStarted, 1); assert.equal(driver.ownedSession(), active.facade); assert.equal(driver.timer, null);
  h.finish('codex'); await run.done; assert.ok(driver.timer); driver.cancelTimer(); driver.drive(); await h.flush();
  assert.equal(driver.view().roundsStarted, 2); await h.manager.command('codex', 'goal-pause', { sessionId: run.sessionId });
});

test('a blocked goal does not make the conversation appear busy or prevent a new send, and removal stays idempotent', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const run = await h.manager.send('codex', { prompt: 'Set a goal: finish' });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(run.sessionId);
  bridge.call('camellia_create_goal', { run_token: h.manager.active.get(run.sessionId).goalRunToken,
    objective: 'Finish', user_request: 'Set a goal' });
  h.finish('codex'); await run.done;
  driver.cancelTimer();
  driver.block('verification-failed', 'The verifier rejected the completion claim');
  assert.equal(driver.view().phase, 'blocked');
  assert.equal(driver.armed, false);
  assert.equal(h.manager.busy(run.sessionId), false, 'a blocked goal must not busy the conversation');
  assert.equal(h.manager.activity(run.sessionId), null);
  const next = await h.manager.send('codex', { sessionId: run.sessionId, prompt: 'Continue as an ordinary chat' });
  assert.equal(next.ok, true, next.error);
  assert.equal(next.sessionId, run.sessionId);
  assert.equal(h.sent.at(-1).opts.conversationId, run.sessionId);
  assert.match(h.sent.at(-1).prompt, /Continue as an ordinary chat/);
  h.finish('codex', 'success', 'Ordinary answer'); await next.done;
  const removed = await h.manager.command('codex', 'goal-clear', { sessionId: run.sessionId });
  assert.equal(removed.ok, true);
  assert.equal(driver.view(), null);
  assert.equal(h.manager.busy(run.sessionId), false);
});

test('manual completion does not verify work or reopen a completed goal, and removal is idempotent', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const prompt = 'Set a goal: finish; then test marking it complete, pausing, resuming and removing it';
  const run = await h.manager.send('codex', { prompt });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(run.sessionId), active = h.manager.active.get(run.sessionId);
  const base = { run_token: active.goalRunToken, user_request: prompt, reason: 'The user requested the control sequence' };
  for (const action of ['resume', 'pause', 'complete']) assert.equal(bridge.call('camellia_update_goal', { ...base, action }).ok, false);
  assert.equal(bridge.call('camellia_create_goal', { run_token: active.goalRunToken, objective: 'Finish', user_request: prompt }).ok, true);
  assert.equal(bridge.call('camellia_update_goal', { ...base, action: 'complete' }).ok, true);
  const completed = driver.view(); assert.equal(completed.verified, null);
  for (const action of ['pause', 'resume']) assert.equal(bridge.call('camellia_update_goal', { ...base, action }).ok, false);
  assert.deepEqual(driver.view(), completed);
  assert.equal(bridge.call('camellia_update_goal', { ...base, action: 'remove' }).ok, true);
  assert.equal(bridge.call('camellia_update_goal', { ...base, action: 'remove' }).ok, true);
  assert.equal(driver.view(), null); h.finish('codex'); await run.done; assert.equal(driver.timer, null);
});

test('resumed user turns can report completion directly without duplicate adoption clearing the report', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const run = await h.manager.send('codex', { prompt: 'Set a goal: finish' });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(run.sessionId);
  bridge.call('camellia_create_goal', { run_token: h.manager.active.get(run.sessionId).goalRunToken, objective: 'Finish', user_request: 'Set a goal' });
  await h.manager.command('codex', 'goal-pause', { sessionId: run.sessionId }); await run.done;
  const next = await h.manager.send('codex', { sessionId: run.sessionId, prompt: 'Please resume the existing goal' });
  const active = h.manager.active.get(run.sessionId);
  const resume = { run_token: active.goalRunToken, action: 'resume', reason: 'The user asked to resume', user_request: 'Please resume the existing goal' };
  assert.equal(bridge.call('camellia_update_goal', resume).ok, true);
  const report = { run_token: active.goalRunToken, status: 'complete', reason: 'The original work is verified' };
  assert.equal(bridge.call('camellia_update_goal', report).status, 'verification_pending');
  assert.equal(bridge.call('camellia_update_goal', resume).resumed, false);
  assert.deepEqual(active.goalReport, { status: report.status, reason: report.reason });
  h.finish('codex'); await next.done; await h.flush(); assert.ok(driver.view().verifying);
  h.finish('codex', 'success', '<verify:pass> Verified'); await h.flush(); assert.equal(driver.view().phase, 'complete');
});

test('goal resume requires current user provenance and rejects automatic, child and scheduled turns', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const first = await h.manager.send('codex', { prompt: 'Set a goal: finish' });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(first.sessionId);
  const firstToken = h.manager.active.get(first.sessionId).goalRunToken;
  const base = { action: 'resume', reason: 'The user asked to continue', user_request: '继续目标' };
  assert.equal(bridge.call('camellia_update_goal', { ...base, run_token: firstToken, user_request: 'Set a goal' }).ok, false);
  bridge.call('camellia_create_goal', { run_token: firstToken, objective: 'Finish', user_request: 'Set a goal' });
  await h.manager.command('codex', 'goal-pause', { sessionId: first.sessionId }); await first.done;
  const next = await h.manager.send('codex', { sessionId: first.sessionId, prompt: '继续目标' });
  const active = h.manager.active.get(first.sessionId), resume = { ...base, run_token: active.goalRunToken };
  for (const patch of [{ run_token: firstToken }, { user_request: 'Set a goal' }, { user_request: 'Resume another goal' }])
    assert.equal(bridge.call('camellia_update_goal', { ...resume, ...patch }).ok, false);
  active.scheduledTaskId = 'scheduled-check';
  assert.equal(bridge.call('camellia_update_goal', resume).ok, false); delete active.scheduledTaskId;
  active.c.controlParentId = 'parent';
  assert.equal(bridge.call('camellia_update_goal', resume).ok, false); delete active.c.controlParentId;
  active.goalContinuation = true;
  assert.equal(bridge.call('camellia_update_goal', resume).ok, false); active.goalContinuation = false;
  assert.equal(driver.view().phase, 'paused'); assert.equal(driver.armed, false); assert.equal(driver.timer, null);
  assert.equal(bridge.call('camellia_update_goal', resume).ok, true);
  h.finish('codex'); await next.done; driver.cancelTimer(); driver.drive(); await h.flush();
  const continuation = h.manager.active.get(first.sessionId);
  assert.equal(bridge.call('camellia_update_goal', { ...resume, run_token: continuation.goalRunToken, user_request: continuation.prompt }).ok, false);
  await h.manager.command('codex', 'goal-pause', { sessionId: first.sessionId }); await h.flush();
  const last = await h.manager.send('codex', { sessionId: first.sessionId, prompt: '继续目标' });
  const lastToken = h.manager.active.get(first.sessionId).goalRunToken; driver.setPhase('complete');
  assert.equal(bridge.call('camellia_update_goal', { ...base, run_token: lastToken }).ok, false);
  h.finish('codex'); await last.done;
});

test('a steered resume uses the latest instruction and binds future goal rounds to the current engine', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const first = await h.manager.send('claude', { prompt: 'Set a goal: finish' });
  const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(first.sessionId);
  bridge.call('camellia_create_goal', { run_token: h.manager.active.get(first.sessionId).goalRunToken, objective: 'Finish', user_request: 'Set a goal' });
  await h.manager.command('claude', 'goal-pause', { sessionId: first.sessionId }); await first.done;
  const next = await h.manager.send('codex', { sessionId: first.sessionId, prompt: '继续目标' });
  const active = h.manager.active.get(first.sessionId), resume = { run_token: active.goalRunToken, action: 'resume', user_request: '继续目标', reason: 'Continue the original goal' };
  h.sent.at(-1).session.steerUserMessage = async () => {};
  await h.manager.steer('codex', { sessionId: first.sessionId, runId: active.facade.gen, prompt: '先检查当前结果' });
  assert.equal(bridge.call('camellia_update_goal', resume).ok, false);
  const correction = '检查完了，请继续完成原目标';
  await h.manager.steer('codex', { sessionId: first.sessionId, runId: active.facade.gen, prompt: correction });
  assert.equal(bridge.call('camellia_update_goal', { ...resume, user_request: correction }).ok, true);
  assert.equal(driver.view().engine, 'codex'); assert.match(active.nativeFallbackPrompt(), /检查完了，请继续完成原目标/);
  h.finish('codex'); await next.done; driver.cancelTimer(); driver.drive(); await h.flush();
  assert.equal(h.sent.at(-1).engine, 'codex'); assert.match(h.sent.at(-1).prompt, /Goal continuation.*Finish/);
  await h.manager.command('codex', 'goal-pause', { sessionId: first.sessionId }); await h.flush();
});

test('goal revisions follow user steering, retain the run and verify the latest scope on every engine', async t => {
  for (const engine of ENGINES) {
    const changes = [], h = fixture(t, { onGoal: event => changes.push(event), createGoalBridge: async options => ({ call: options.call, close() {} }) });
    const run = await h.manager.send(engine, { prompt: 'Set a goal: build a website' });
    let active = h.manager.active.get(run.sessionId);
    const bridge = h.sent.at(-1).opts.goalBridge, driver = h.manager.goalFor(run.sessionId);
    assert.equal(bridge.call('camellia_create_goal', { run_token: active.goalRunToken, objective: 'Build a website', criterion: 'Browser test passes', user_request: 'Set a goal' }).ok, true);
    const original = driver.view();
    h.sent.at(-1).session.steerUserMessage = async () => {};
    const correction = '页面不用做了，改成可复用库，库测试通过即可';
    await h.manager.steer(engine, { sessionId: run.sessionId, runId: active.facade.gen, prompt: correction });
    assert.equal(bridge.call('camellia_update_goal', { run_token: active.goalRunToken, status: 'complete', reason: 'The old website is done' }).ok, true);
    const revision = { run_token: active.goalRunToken, objective: 'Build a reusable library', criterion: 'Library tests pass', reason: 'The user now wants a library', user_request: correction };
    const updated = bridge.call('camellia_update_goal', revision);
    assert.equal(updated.ok, true); assert.equal(updated.updated, true);
    assert.equal(updated.goal.id, original.id); assert.equal(updated.goal.createdAt, original.createdAt);
    assert.equal(updated.goal.roundsStarted, 1); assert.equal(updated.goal.activeSince, original.activeSince);
    assert.equal(driver.ownedSession(), active.facade); assert.equal(driver.timer, null); assert.equal(h.sent.length, 1);
    assert.equal(active.goalReport, undefined); assert.equal(changes.at(-1).goal.objective, revision.objective);
    assert.match(active.promptSuffix, /Goal.*Build a reusable library/);
    assert.match(active.nativeFallbackPrompt(), /Goal.*Build a reusable library/);
    assert.equal(JSON.parse(fs.readFileSync(driver.file(), 'utf8')).criterion, revision.criterion);
    assert.equal(bridge.call('camellia_update_goal', revision).updated, false);
    // A completion marker from before the revision cannot start verification.
    h.finish(engine, 'success', '<goal:complete> The old website is done'); await run.done; await h.flush();
    assert.equal(driver.view().phase, 'active'); assert.equal(driver.view().verifying, null); assert.equal(h.sent.length, 1);
    driver.cancelTimer(); driver.drive(); await h.flush();
    assert.match(h.sent.at(-1).prompt, /Goal continuation.*Build a reusable library/);
    assert.match(h.sent.at(-1).prompt, /Completion criterion.*Library tests pass/);
    active = h.manager.active.get(run.sessionId);
    assert.equal(bridge.call('camellia_update_goal', { ...revision, run_token: active.goalRunToken, objective: 'Weakened scope' }).ok, false);
    h.sent.at(-1).session.steerUserMessage = async () => {};
    const criterionChange = '验收改为 npm test 全部通过';
    await h.manager.steer(engine, { sessionId: run.sessionId, runId: active.facade.gen, prompt: criterionChange });
    const criterionRevision = { run_token: active.goalRunToken, criterion: 'npm test passes', reason: 'The user changed the acceptance check', user_request: criterionChange };
    assert.equal(bridge.call('camellia_update_goal', criterionRevision).ok, true);
    assert.equal(driver.view().objective, revision.objective); assert.equal(driver.view().revision, 2);
    assert.match(active.promptSuffix, /Completion criterion.*npm test passes/);
    assert.doesNotMatch(active.promptSuffix, /Library tests pass/);
    assert.match(active.nativeFallbackPrompt(), /Completion criterion.*npm test passes/);
    const outcome = { run_token: active.goalRunToken, status: 'complete', reason: 'Library implemented and npm test passed' };
    assert.equal(bridge.call('camellia_update_goal', outcome).status, 'verification_pending');
    // Retrying an identical revision must not discard a newer outcome report.
    assert.equal(bridge.call('camellia_update_goal', criterionRevision).updated, false);
    assert.deepEqual(active.goalReport, { status: outcome.status, reason: outcome.reason });
    h.finish(engine, 'success', 'Current work checked'); await h.flush();
    assert.ok(driver.view().verifying);
    assert.match(h.sent.at(-1).prompt, /Goal: Build a reusable library/);
    assert.match(h.sent.at(-1).prompt, /Completion criterion: npm test passes/);
    assert.equal(h.sent.at(-1).opts.goalBridge, undefined);
    h.finish(engine, 'success', '<verify:pass> Library and tests checked'); await h.flush();
    assert.equal(driver.view().phase, 'complete'); assert.equal(driver.view().verified.evidence, 'Library and tests checked');
  }
});

test('paused and blocked goals can be revised from a new user turn without resuming', async t => {
  for (const phase of ['paused', 'blocked']) {
    const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
    const first = await h.manager.send('codex', { prompt: 'Set a goal: build a website' });
    const bridge = h.sent.at(-1).opts.goalBridge, originalToken = h.manager.active.get(first.sessionId).goalRunToken;
    bridge.call('camellia_create_goal', { run_token: originalToken, objective: 'Build a website', criterion: 'Browser test passes', user_request: 'Set a goal' });
    const driver = h.manager.goalFor(first.sessionId), id = driver.view().id;
    driver.setPhase(phase); await first.done; await h.flush();
    const next = await h.manager.send('codex', { sessionId: first.sessionId, prompt: '不用做网页了，改成库，不再要求浏览器测试' });
    const active = h.manager.active.get(first.sessionId), update = { run_token: active.goalRunToken, objective: 'Build a library', criterion: '', reason: 'The user changed the deliverable', user_request: '不用做网页了，改成库' };
    assert.equal(bridge.call('camellia_update_goal', { ...update, run_token: originalToken }).ok, false);
    assert.equal(bridge.call('camellia_update_goal', { ...update, user_request: 'fabricated request' }).ok, false);
    assert.equal(driver.view().objective, 'Build a website');
    const revised = bridge.call('camellia_update_goal', update);
    assert.equal(revised.ok, true); assert.equal(revised.goal.id, id); assert.equal(revised.goal.phase, phase);
    assert.equal(revised.goal.armed, false); assert.equal(revised.goal.criterion, null); assert.equal(driver.timer, null);
    assert.equal(h.sent.length, 2);
    assert.equal(bridge.call('camellia_update_goal', { run_token: active.goalRunToken, status: 'complete', reason: 'Done' }).ok, false);
    driver.setPhase('complete');
    assert.equal(bridge.call('camellia_update_goal', { ...update, objective: 'Another goal' }).ok, false);
    assert.equal(driver.view().objective, 'Build a library');
    h.finish('codex'); await next.done;
    const saved = h.restart().goalFor(first.sessionId).view();
    assert.equal(saved.objective, 'Build a library'); assert.equal(saved.revision, 1); assert.equal(saved.armed, false);
  }
});

test('goal revisions require an existing goal and the latest user instructions', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const first = await h.manager.send('codex', { prompt: 'Set a goal: original' });
  const bridge = h.sent.at(-1).opts.goalBridge, active = h.manager.active.get(first.sessionId);
  const update = { run_token: active.goalRunToken, objective: 'Revised', reason: 'Changed scope', user_request: 'Set a goal' };
  assert.equal(bridge.call('camellia_update_goal', update).ok, false);
  assert.equal(h.manager.goalFor(first.sessionId).view(), null);
  bridge.call('camellia_create_goal', { run_token: active.goalRunToken, objective: 'Original', user_request: 'Set a goal' });
  h.sent.at(-1).session.steerUserMessage = async () => {};
  await h.manager.steer('codex', { sessionId: first.sessionId, runId: active.facade.gen, prompt: 'Use the new scope' });
  assert.equal(bridge.call('camellia_update_goal', update).ok, false);
  assert.equal(bridge.call('camellia_update_goal', { ...update, user_request: 'Use the new scope' }).ok, true);
  h.manager.goalFor(first.sessionId).cancelTimer();
  h.manager.active.get(first.sessionId).scheduledTaskId = 'scheduled-check';
  assert.equal(bridge.call('camellia_update_goal', { ...update, user_request: 'Use the new scope', objective: 'Scheduled rewrite' }).ok, false);
  delete active.scheduledTaskId;
  active.c.controlParentId = 'parent';
  assert.equal(bridge.call('camellia_update_goal', { ...update, user_request: 'Use the new scope', objective: 'Child rewrite' }).ok, false);
  delete active.c.controlParentId;
  assert.equal(h.manager.goalFor(first.sessionId).view().objective, 'Revised');
  h.manager.pauseGoals(); await first.done;
});

test('model goal creation refuses fabricated request quotes and paused adopted turns cannot continue', async t => {
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const run = await harness.manager.send('claude', { prompt: '检查实现，如果用户要求设定目标是否可以自动进入？' });
  const bridge = harness.sent.at(-1).opts.goalBridge;
  const token = harness.manager.active.get(run.sessionId).goalRunToken;
  assert.equal(bridge.call('camellia_create_goal', { run_token: token, objective: 'Check', user_request: '帮我设定一个 goal' }).ok, false);
  assert.equal(harness.manager.goalFor(run.sessionId).view(), null);
  harness.finish('claude'); await run.done;
  const next = await harness.manager.send('claude', { sessionId: run.sessionId, prompt: 'Set a goal: finish' });
  assert.equal(bridge.call('camellia_get_goal', { run_token: token }).ok, false);
  const currentToken = harness.manager.active.get(run.sessionId).goalRunToken;
  assert.equal(bridge.call('camellia_create_goal', { run_token: currentToken, objective: 'Finish', user_request: 'Set a goal' }).ok, true);
  await harness.manager.command('claude', 'goal-pause', { sessionId: run.sessionId });
  await next.done;
  assert.equal(harness.manager.goalFor(run.sessionId).view().phase, 'paused');
  assert.equal(harness.sent.at(-1).session.running, false);
  assert.equal(bridge.call('camellia_update_goal', { run_token: currentToken, status: 'complete', reason: 'Late' }).ok, false);
});

test('goal tools isolate conversations, reject paused goal replacement and stop after shutdown', async t => {
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const first = await harness.manager.send('claude', { prompt: 'Set a goal: first' });
  const firstBridge = harness.sent.at(-1).opts.goalBridge;
  const firstToken = harness.manager.active.get(first.sessionId).goalRunToken;
  assert.equal(firstBridge.call('camellia_create_goal', { run_token: firstToken, objective: 'First', user_request: 'Set a goal' }).ok, true);
  await harness.manager.command('claude', 'goal-pause', { sessionId: first.sessionId });
  await first.done;
  const next = await harness.manager.send('claude', { sessionId: first.sessionId, prompt: 'Set a goal: replacement' });
  assert.equal(harness.sent.at(-1).opts.goalBridge, firstBridge);
  const nextToken = harness.manager.active.get(first.sessionId).goalRunToken;
  const replacement = firstBridge.call('camellia_create_goal', { run_token: nextToken, objective: 'Replacement', user_request: 'Set a goal' });
  assert.equal(replacement.ok, false);
  assert.match(replacement.error, /unfinished goal/);
  assert.equal(harness.manager.goalFor(first.sessionId).view().objective, 'First');
  const other = await harness.manager.send('codex', { prompt: 'Set a goal: other' });
  const otherBridge = harness.sent.at(-1).opts.goalBridge;
  const otherToken = harness.manager.active.get(other.sessionId).goalRunToken;
  assert.equal(firstBridge.call('camellia_get_goal', { run_token: otherToken }).ok, false);
  assert.equal(otherBridge.call('camellia_get_goal', { run_token: nextToken }).ok, false);
  harness.manager.active.get(other.sessionId).steering = true;
  assert.equal(otherBridge.call('camellia_get_goal', { run_token: otherToken }).ok, false);
  harness.manager.active.get(other.sessionId).steering = false;
  harness.manager.closeGoalTools();
  assert.equal(otherBridge.call('camellia_get_goal', { run_token: otherToken }).ok, false);
  harness.finish('claude'); harness.finish('codex');
  await Promise.all([next.done, other.done]);
});

test('internal and disabled turns do not inherit an existing goal bridge', async t => {
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const first = await harness.manager.send('claude', { prompt: 'Inspect' });
  const bridge = harness.sent.at(-1).opts.goalBridge;
  harness.finish('claude'); await first.done;
  for (const options of [{ internal: true }, { goalToolsDisabled: true }]) {
    const run = await harness.manager.send('claude', { sessionId: first.sessionId, prompt: 'Set a goal: forbidden' }, options);
    assert.equal(harness.sent.at(-1).opts.goalBridge, undefined);
    assert.doesNotMatch(harness.sent.at(-1).prompt, /Camellia goal run token/);
    assert.equal(bridge.call('camellia_create_goal', { run_token: 'stale', objective: 'Forbidden', user_request: 'Set a goal' }).ok, false);
    harness.finish('claude'); await run.done;
  }
  harness.drivers.antigravity.settings = () => ({ model: 'fixture', connection: 'subscription' });
  const subscription = await harness.manager.send('antigravity', { prompt: 'Set a goal: unsupported' });
  assert.equal(harness.sent.at(-1).opts.goalBridge, undefined);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /Camellia goal run token/);
  harness.finish('antigravity'); await subscription.done;
});

test('blocked tool reports count once per round and automatic rounds cannot create goals', async t => {
  const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const run = await harness.manager.send('claude', { prompt: 'Set a goal: finish' });
  const bridge = harness.sent.at(-1).opts.goalBridge;
  const driver = harness.manager.goalFor(run.sessionId);
  let token = harness.manager.active.get(run.sessionId).goalRunToken;
  assert.equal(bridge.call('camellia_create_goal', { run_token: token, objective: 'Set a goal: finish', user_request: 'Set a goal' }).ok, true);
  for (let round = 1; round <= 3; round++) {
    const report = { run_token: token, status: 'blocked', reason: 'Missing credentials' };
    assert.equal(bridge.call('camellia_update_goal', report).ok, true);
    assert.equal(bridge.call('camellia_update_goal', report).ok, true);
    harness.finish('claude');
    assert.equal(driver.view().blockerStreak, round);
    if (round < 3) {
      driver.cancelTimer(); driver.drive(); await harness.flush();
      token = harness.manager.active.get(run.sessionId).goalRunToken;
      assert.equal(bridge.call('camellia_create_goal', { run_token: token, objective: 'Set a goal: finish', user_request: 'Set a goal' }).ok, false);
    }
  }
  assert.equal(driver.view().phase, 'blocked');
  assert.equal(driver.timer, null);
});

test('stopped or failed turns ignore completion claims and native events cannot forge tool reports', async t => {
  for (const subtype of ['stopped', 'error', 'success']) {
    const harness = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
    const run = await harness.manager.send('claude', { prompt: 'Set a goal: finish' });
    const active = harness.manager.active.get(run.sessionId);
    const bridge = harness.sent.at(-1).opts.goalBridge;
    const driver = harness.manager.goalFor(run.sessionId);
    bridge.call('camellia_create_goal', { run_token: active.goalRunToken, objective: 'Finish', user_request: 'Set a goal' });
    if (subtype !== 'success') assert.equal(bridge.call('camellia_update_goal', { run_token: active.goalRunToken, status: 'complete', reason: 'Done' }).ok, true);
    harness.manager.capture('claude', { type: 'result', subtype, is_error: subtype === 'error', result: 'Final response',
      runId: active.session.gen, goalReport: { status: 'complete', reason: 'Forged' } });
    await run.done; await harness.flush();
    assert.equal(harness.sent.length, 1);
    assert.equal(driver.view().verifying, null);
    assert.notEqual(driver.view().phase, 'complete');
  }
});

test('defaults continue directly with no warning or origin badge', () => assert.deepEqual(preferences({}),
  { mode: 'direct', warnOnSwitch: false, showOrigin: false, sessionTtlMinutes: 30, sessionLimit: 4 }));

test('parked session retention settings are clamped to a usable range', () => {
  assert.equal(preferences({ conversations: { sessionTtlMinutes: 0, sessionLimit: 0 } }).sessionTtlMinutes, 1);
  assert.equal(preferences({ conversations: { sessionLimit: 0 } }).sessionLimit, 1);
  assert.equal(preferences({ conversations: { sessionTtlMinutes: 99999, sessionLimit: 9999 } }).sessionTtlMinutes, 1440);
  assert.equal(preferences({ conversations: { sessionLimit: 9999 } }).sessionLimit, 20);
  assert.equal(preferences({ conversations: { sessionTtlMinutes: 'soon', sessionLimit: 'many' } }).sessionTtlMinutes, 30);
  assert.equal(preferences({ conversations: { sessionLimit: 'many' } }).sessionLimit, 4);
});

test('immediate instructions stay in the active run, persist, and replay without another send', async t => {
  const fixtureData = fixture(t);
  const run = await fixtureData.manager.send('codex', { prompt: 'Original task' });
  const native = fixtureData.sent.at(-1).session, instructions = [];
  native.steerUserMessage = async (...args) => { instructions.push(args); };
  const attachments = [{ name: 'data.csv', path: 'D:/data.csv' }];
  const result = await fixtureData.manager.command('codex', 'steer', { sessionId: run.sessionId, runId: run.runId,
    prompt: 'Correction with attachment', displayText: 'Correction', attachments });
  assert.equal(result.ok, true);
  assert.equal(result.runId, run.runId);
  assert.equal(fixtureData.sent.length, 1);
  assert.deepEqual(instructions, [['Correction with attachment', attachments]]);
  const live = fixtureData.manager.live('codex', run.sessionId).live;
  assert.equal(live.events.at(-1).type, 'conversation:steered');
  assert.equal(live.events.at(-1).displayText, 'Correction');
  fixtureData.finish('codex'); await run.done;
  const rows = fixtureData.restart().load('codex', run.sessionId).messages;
  assert.deepEqual(rows.map(row => row.role), ['user', 'user', 'assistant']);
  assert.deepEqual(rows[1].attachments, attachments);
});

test('steering rejects wrong runs, wrong engines and unsupported connections without losing history', async t => {
  const fixtureData = fixture(t);
  const run = await fixtureData.manager.send('codex', { prompt: 'Original task' });
  const payload = { sessionId: run.sessionId, runId: run.runId, prompt: 'Correction' };
  await assert.rejects(fixtureData.manager.steer('codex', { ...payload, runId: run.runId + 1 }), /active turn changed/);
  await assert.rejects(fixtureData.manager.steer('kimi', payload), /active turn changed/);
  await assert.rejects(fixtureData.manager.steer('codex', payload), /does not support/);
  fixtureData.sent.at(-1).session.steerUserMessage = async () => { throw new Error('Native rejection'); };
  await assert.rejects(fixtureData.manager.steer('codex', payload), /Native rejection/);
  assert.equal(fixtureData.manager.load('codex', run.sessionId).messages.length, 1);
  assert.equal(fixtureData.manager.active.get(run.sessionId).steering, false);
});

test('result arriving before steering acknowledgment is committed after the accepted instruction', async t => {
  const fixtureData = fixture(t);
  const run = await fixtureData.manager.send('codex', { prompt: 'Original task' });
  const native = fixtureData.sent.at(-1).session;
  let acknowledge;
  native.steerUserMessage = () => new Promise(resolve => { acknowledge = resolve; });
  const payload = { sessionId: run.sessionId, runId: run.runId, prompt: 'Correction' };
  const pending = fixtureData.manager.steer('codex', payload);
  await assert.rejects(fixtureData.manager.steer('codex', payload), /previous instruction/);
  fixtureData.finish('codex');
  assert.equal(fixtureData.manager.active.has(run.sessionId), true);
  acknowledge(); await pending; await run.done;
  assert.equal(fixtureData.manager.active.has(run.sessionId), false);
  const events = fixtureData.events.filter(event => ['conversation:steered', 'result'].includes(event.type));
  assert.deepEqual(events.map(event => event.type), ['conversation:steered', 'result']);
  assert.deepEqual(fixtureData.manager.load('codex', run.sessionId).messages.map(row => row.role), ['user', 'user', 'assistant']);
});

test('usage survives reloading shared conversations without mixing per-call and turn totals', async t => {
  for (const engine of ['claude', 'codex']) {
    const f = fixture(t);
    const run = await f.manager.send(engine, { prompt: 'Check usage' });
    const runId = f.sent.at(-1).session.gen;
    const lastCallUsage = { input_tokens: 40000, cache_read_input_tokens: 5000, output_tokens: 100 };
    const usage = { input_tokens: 1300000, output_tokens: 500 };
    f.manager.capture(engine, engine === 'claude'
      ? { type: 'assistant', runId, message: { content: [{ type: 'text', text: 'Answer' }], usage: lastCallUsage } }
      : { type: 'gui:usage', runId, usage: lastCallUsage });
    f.manager.capture(engine, { type: 'result', runId, subtype: 'success', result: 'Answer', usage });
    await run.done;
    const manager = f.restart();
    const reloaded = manager.load(engine, run.sessionId).messages.at(-1);
    assert.deepEqual(reloaded.usage, usage);
    assert.deepEqual(reloaded.lastCallUsage, lastCallUsage);
    const next = await manager.send(engine, { sessionId: run.sessionId, prompt: 'No usage' });
    f.finish(engine); await next.done;
    assert.equal(manager.load(engine, run.sessionId).messages.at(-1).usage, undefined);
    assert.equal(manager.load(engine, run.sessionId).messages.at(-1).lastCallUsage, undefined);
  }
});

test('new conversations use the default model to generate a title of at most twenty characters', async t => {
  const calls = [];
  const f = fixture(t, { generateTitle: async (message, model) => { calls.push({ message, model }); return '  修复会话默认标题生成逻辑。  '; } });
  const run = await f.manager.send('claude', { prompt: '请不要直接使用这条消息作为会话标题' });
  await f.flush();
  assert.deepEqual(calls, [{ message: '请不要直接使用这条消息作为会话标题', model: 'fixture' }]);
  assert.equal(f.manager.get(run.sessionId).title, '修复会话默认标题生成逻辑');
  assert.ok([...f.manager.get(run.sessionId).title].length <= 20);
  assert.ok(f.events.some(event => event.type === 'conversation:title' && event.title === '修复会话默认标题生成逻辑'));
});

test('pre-created conversations generate a title only for their first user message', async t => {
  for (const engine of ENGINES) {
    const calls = [];
    const harness = fixture(t, { generateTitle: async message => { calls.push(message); return 'Generated'; } });
    const conversation = harness.manager.create(engine);
    await harness.manager.send(engine, { sessionId: conversation.id, prompt: 'First request', displayText: 'Visible request' });
    await harness.flush();
    assert.deepEqual(calls, ['Visible request']);
    harness.finish(engine);
    await harness.manager.send(engine, { sessionId: conversation.id, prompt: 'Second request' });
    await harness.flush();
    assert.deepEqual(calls, ['Visible request']);
    harness.finish(engine);
  }
});

test('unnamed conversations retry naming after restart using the first visible request', async t => {
  for (const engine of ENGINES) {
    const calls = [];
    const harness = fixture(t, { generateTitle: async message => {
      calls.push(message); return calls.length === 1 ? '' : '恢复命名';
    } });
    const first = await harness.manager.send(engine, { prompt: 'Native request', displayText: 'First visible request' });
    harness.finish(engine);
    await first.done; await harness.flush();
    assert.equal(harness.manager.get(first.sessionId).title, 'First visible');
    assert.equal(harness.manager.get(first.sessionId).titleSource, 'message');
    const manager = harness.restart();
    const next = await manager.send(engine, { sessionId: first.sessionId, prompt: 'Later request' });
    await harness.flush();
    assert.deepEqual(calls, ['First visible request', 'First visible request']);
    assert.equal(manager.get(first.sessionId).title, '恢复命名');
    harness.finish(engine); await next.done;
  }
});

test('retrying an unnamed first turn generates a title from its revised visible request', async t => {
  for (const engine of ENGINES) {
    const calls = [];
    const harness = fixture(t, { generateTitle: async message => {
      calls.push(message); return calls.length === 1 ? '' : '重试命名';
    } });
    const first = await harness.manager.send(engine, { prompt: 'Original request', displayText: 'Original visible request' });
    harness.finish(engine, 'error', 'Startup failed');
    await first.done; await harness.flush();
    const retry = await harness.manager.send(engine, { sessionId: first.sessionId, editSeq: first.userSeq,
      prompt: 'Corrected request', displayText: 'Corrected visible request' });
    await harness.flush();
    assert.deepEqual(calls, ['Original visible request', 'Corrected visible request']);
    assert.equal(harness.manager.get(first.sessionId).title, '重试命名');
    harness.finish(engine); await retry.done;
  }
});

test('title generation does not duplicate a pending request and retries after it finishes empty', async t => {
  const calls = [];
  let resolveTitle;
  const harness = fixture(t, { generateTitle: message => {
    calls.push(message);
    return calls.length === 1 ? new Promise(resolve => { resolveTitle = resolve; }) : Promise.resolve('恢复命名');
  } });
  const first = await harness.manager.send('codex', { prompt: 'First request' });
  harness.finish('codex'); await first.done;
  const next = await harness.manager.send('codex', { sessionId: first.sessionId, prompt: 'Second request' });
  await harness.flush();
  assert.deepEqual(calls, ['First request']);
  harness.finish('codex'); await next.done;
  resolveTitle(''); await harness.flush();
  const last = await harness.manager.send('codex', { sessionId: first.sessionId, prompt: 'Third request' });
  await harness.flush();
  assert.deepEqual(calls, ['First request', 'First request']);
  assert.equal(harness.manager.get(first.sessionId).title, '恢复命名');
  harness.finish('codex'); await last.done;
});

test('automatic titles skip custom names and preserve a rename during generation', async t => {
  let resolveTitle;
  const calls = [];
  const harness = fixture(t, { generateTitle: message => {
    calls.push(message);
    return new Promise(resolve => { resolveTitle = resolve; });
  } });
  const custom = harness.manager.create('codex', undefined, 'Custom name');
  await harness.manager.send('codex', { sessionId: custom.id, prompt: 'Custom request' });
  harness.finish('codex');
  const renamed = harness.manager.create('codex');
  await harness.manager.command('codex', 'rename-session', { id: renamed.id, title: 'Manual name' });
  await harness.manager.send('codex', { sessionId: renamed.id, prompt: 'Renamed request' });
  harness.finish('codex');
  assert.deepEqual(calls, []);
  const pending = harness.manager.create('codex');
  await harness.manager.send('codex', { sessionId: pending.id, prompt: 'Pending request' });
  await harness.manager.command('codex', 'rename-session', { id: pending.id, title: 'Keep this name' });
  const titleEvents = harness.events.filter(event => event.type === 'conversation:title').length;
  resolveTitle('Generated');
  await harness.flush();
  assert.deepEqual(calls, ['Pending request']);
  assert.equal(harness.manager.workspaces.sessionMeta().titles[pending.id], 'Keep this name');
  assert.equal(harness.events.filter(event => event.type === 'conversation:title').length, titleEvents);
  harness.finish('codex');
});

test('all engines persist a visible provisional title when naming is empty or fails', async t => {
  for (const engine of ENGINES) for (const fails of [false, true]) {
    const harness = fixture(t, { generateTitle: async () => { if (fails) throw new Error('Router is offline'); return ''; } });
    const run = await harness.manager.send(engine, { prompt: 'Hidden harness context', displayText: '请帮我修复远程会话命名失败' });
    await harness.flush();
    const conversation = harness.manager.get(run.sessionId);
    assert.equal(conversation.title, '修复远程会话命名失败');
    assert.equal(conversation.titleSource, 'message');
    assert.equal(JSON.parse(fs.readFileSync(harness.manager.file(run.sessionId))).title, conversation.title);
    assert.ok(harness.events.some(event => event.type === 'conversation:title' && event.title === conversation.title));
    harness.finish(engine); await run.done;
  }
});

test('a slow title request never delays sending and can improve the provisional title', async t => {
  let resolveTitle;
  const harness = fixture(t, { generateTitle: () => new Promise(resolve => { resolveTitle = resolve; }) });
  const run = await harness.manager.send('codex', { prompt: 'First request about naming' });
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.manager.get(run.sessionId).title, 'First request about');
  resolveTitle('模型生成标题'); await harness.flush();
  assert.equal(harness.manager.get(run.sessionId).title, '模型生成标题');
  assert.equal(harness.manager.get(run.sessionId).titleSource, 'model');
  harness.finish('codex'); await run.done;
});

for (const engine of ['kimi', 'codex', 'antigravity', 'grok']) {
  test(engine + ': subscription titles use the native engine after the first turn instead of requiring an API route', async t => {
    const apiCalls = [], nativeCalls = [];
    const harness = fixture(t, { generateTitle: async message => { apiCalls.push(message); return ''; } });
    harness.drivers[engine].settings = () => ({ connection: 'subscription', model: engine + '-subscription' });
    harness.drivers[engine].generateTitle = async ({ prompt, conversation, settings }) => {
      nativeCalls.push({ prompt, conversation: conversation.id, connection: settings.connection });
      return '  订阅原生标题。 ';
    };
    const run = await harness.manager.send(engine, { prompt: '为订阅会话生成一个标题' });
    assert.equal(harness.manager.get(run.sessionId).title, '为订阅会话生成一个标题');
    assert.deepEqual(nativeCalls, []);
    assert.deepEqual(apiCalls, []);

    harness.finish(engine);
    await run.done;
    await harness.flush();
    assert.equal(nativeCalls.length, 1);
    assert.equal(nativeCalls[0].conversation, run.sessionId);
    assert.equal(nativeCalls[0].connection, 'subscription');
    assert.deepEqual(apiCalls, []);
    assert.equal(harness.manager.get(run.sessionId).title, '订阅原生标题');
    assert.equal(harness.manager.get(run.sessionId).titleSource, 'model');
    assert.ok(harness.events.some(event => event.type === 'conversation:title' && event.title === '订阅原生标题'));
  });

  test(engine + ': subscription titles fall back to API routes when native generation is unavailable', async t => {
    const apiCalls = [];
    const harness = fixture(t, { generateTitle: async message => { apiCalls.push(message); return 'API 后备标题'; } });
    harness.drivers[engine].settings = () => ({ connection: 'subscription', model: engine + '-subscription' });
    harness.drivers[engine].generateTitle = async () => '';
    const run = await harness.manager.send(engine, { prompt: '订阅标题失败时回退 API' });
    harness.finish(engine);
    await run.done;
    await harness.flush();
    assert.deepEqual(apiCalls, ['订阅标题失败时回退 API']);
    assert.equal(harness.manager.get(run.sessionId).title, 'API 后备标题');
    assert.equal(harness.manager.get(run.sessionId).titleSource, 'model');
  });

  test(engine + ': a manual rename during the first subscription turn prevents deferred native naming', async t => {
    const nativeCalls = [];
    const harness = fixture(t, { generateTitle: async () => 'API title' });
    harness.drivers[engine].settings = () => ({ connection: 'subscription', model: engine + '-subscription' });
    harness.drivers[engine].generateTitle = async () => { nativeCalls.push('called'); return '原生标题'; };
    const run = await harness.manager.send(engine, { prompt: 'First subscription request' });
    await harness.manager.command(engine, 'rename-session', { id: run.sessionId, title: '手动标题' });
    harness.finish(engine);
    await run.done;
    await harness.flush();
    assert.deepEqual(nativeCalls, []);
    assert.equal(harness.manager.workspaces.sessionMeta().titles[run.sessionId], '手动标题');
  });

  test(engine + ': a manual rename while the native title request is pending discards its late result', async t => {
    let resolveTitle;
    const harness = fixture(t);
    harness.drivers[engine].settings = () => ({ connection: 'subscription', model: engine + '-subscription' });
    harness.drivers[engine].generateTitle = () => new Promise(resolve => { resolveTitle = resolve; });
    const run = await harness.manager.send(engine, { prompt: 'First subscription request' });
    harness.finish(engine); await run.done; await harness.flush();
    assert.equal(typeof resolveTitle, 'function');
    await harness.manager.command(engine, 'rename-session', { id: run.sessionId, title: '已手动命名' });
    resolveTitle('迟到的模型标题'); await harness.flush();
    assert.equal(harness.manager.workspaces.sessionMeta().titles[run.sessionId], '已手动命名');
    assert.equal(harness.events.some(event => event.type === 'conversation:title' && event.title === '迟到的模型标题'), false);
  });
}

test('Kimi subscription generates a native title from the visible request before the first turn finishes', async t => {
  const visible = '如果机器比较繁忙，点开设置页面可能会卡在这里一段时间，尤其是右上角几个按钮没被半透明灰色遮挡，看起来很有问题';
  const calls = [], harness = fixture(t, { generateTitle: async () => { throw new Error('API naming must not be used'); } });
  harness.drivers.kimi.settings = () => ({ connection: 'subscription', model: 'kimi-subscription' });
  harness.drivers.kimi.titleDuringTurn = true;
  harness.drivers.kimi.generateTitle = async ({ prompt, duringTurn }) => {
    calls.push({ prompt, duringTurn }); return '设置页面卡顿与按钮遮挡';
  };
  const run = await harness.manager.send('kimi', { prompt: 'Hidden harness context', displayText: visible });
  await harness.flush();
  assert.deepEqual(calls, [{ prompt: visible, duringTurn: true }]);
  assert.equal(harness.sent[0].session.running, true);
  assert.equal(harness.manager.get(run.sessionId).title, '设置页面卡顿与按钮遮挡');
  assert.equal(harness.manager.get(run.sessionId).titleSource, 'model');
  harness.finish('kimi'); await run.done; await harness.flush();
  assert.equal(calls.length, 1);
});

test('Kimi queues the completed-turn title retry when the early request is still pending', async t => {
  let resolveEarly;
  const calls = [], harness = fixture(t, { generateTitle: async () => '' });
  harness.drivers.kimi.settings = () => ({ connection: 'subscription', model: 'kimi-subscription' });
  harness.drivers.kimi.titleDuringTurn = true;
  harness.drivers.kimi.generateTitle = ({ duringTurn }) => {
    calls.push(duringTurn);
    return duringTurn ? new Promise(resolve => { resolveEarly = resolve; }) : Promise.resolve('首轮补充标题');
  };
  const run = await harness.manager.send('kimi', { prompt: 'Visible request' });
  harness.finish('kimi'); await run.done; await harness.flush();
  assert.deepEqual(calls, [true]);
  resolveEarly(''); await harness.flush();
  assert.deepEqual(calls, [true, false]);
  assert.equal(harness.manager.get(run.sessionId).title, '首轮补充标题');
  assert.equal(harness.manager.titleFollowUps.size, 0);
});

for (const engine of ['codex', 'antigravity', 'grok']) {
  test(engine + ': subscription publishes the generated title while the first reply is still running', async t => {
    const harness = fixture(t);
    const driver = harness.drivers[engine];
    driver.settings = () => ({ connection: 'subscription', model: engine + '-subscription' });
    driver.titleDuringTurn = true;
    const calls = [];
    const title = Promise.withResolvers();
    driver.generateTitle = ({ prompt, duringTurn }) => {
      calls.push({ prompt, duringTurn });
      return title.promise;
    };
    const visible = 'Investigate session switching during context compaction';
    const run = await harness.manager.send(engine, { prompt: 'Hidden harness context', displayText: visible });
    assert.equal(harness.manager.get(run.sessionId).titleSource, 'message');
    assert.deepEqual(calls, [{ prompt: visible, duringTurn: true }]);

    title.resolve('Compaction issue');
    await harness.flush();
    assert.equal(harness.sent[0].session.running, true);
    const saved = JSON.parse(fs.readFileSync(harness.manager.file(run.sessionId)));
    assert.equal(saved.title, 'Compaction issue');
    assert.equal(saved.titleSource, 'model');
    assert.ok(harness.events.some(event => event.type === 'conversation:title' && event.title === saved.title));
    harness.finish(engine); await run.done; await harness.flush();
    assert.equal(calls.length, 1);
  });
}

test('attachment-only first turns name the visible file without exposing its path or hidden prompt', async t => {
  for (const engine of ENGINES) {
    const calls = [], harness = fixture(t, { generateTitle: async message => { calls.push(message); return ''; } });
    const run = await harness.manager.send(engine, { prompt: 'Hidden extracted document contents', displayText: '',
      attachments: [{ path: path.join(harness.root, 'private', 'report.pdf'), name: 'report.pdf' }] });
    await harness.flush();
    assert.deepEqual(calls, ['report.pdf']);
    assert.equal(harness.manager.get(run.sessionId).title, 'report.pdf');
    assert.equal(harness.manager.get(run.sessionId).titleSource, 'message');
    harness.finish(engine); await run.done;
  }
});

test('a revision during naming discards the old result and names the revised visible request', async t => {
  let resolveTitle;
  const calls = [], harness = fixture(t, { generateTitle: message => {
    calls.push(message); return calls.length === 1 ? new Promise(resolve => { resolveTitle = resolve; }) : Promise.resolve('改后标题');
  } });
  const first = await harness.manager.send('codex', { prompt: 'Original request' });
  harness.finish('codex'); await first.done;
  const revision = await harness.manager.send('codex', { sessionId: first.sessionId, editSeq: first.userSeq,
    prompt: 'Corrected request', displayText: 'Updated visible topic' });
  assert.equal(harness.manager.get(first.sessionId).title, 'Updated visible');
  assert.deepEqual(calls, ['Original request']);
  resolveTitle('过时标题'); await harness.flush();
  assert.deepEqual(calls, ['Original request', 'Updated visible topic']);
  assert.equal(harness.manager.get(first.sessionId).title, '改后标题');
  assert.equal(harness.events.some(event => event.type === 'conversation:title' && event.title === '过时标题'), false);
  harness.finish('codex'); await revision.done;
});

test('a late title does not recreate a deleted conversation', async t => {
  let resolveTitle;
  const harness = fixture(t, { generateTitle: () => new Promise(resolve => { resolveTitle = resolve; }) });
  const run = await harness.manager.send('codex', { prompt: 'Temporary request' });
  harness.finish('codex'); await run.done;
  await harness.manager.deleteConversation(run.sessionId);
  resolveTitle('Deleted title'); await harness.flush();
  assert.equal(harness.manager.items.has(run.sessionId), false);
  assert.equal(fs.existsSync(harness.manager.file(run.sessionId)), false);
  assert.equal(harness.events.some(event => event.type === 'conversation:title' && event.title === 'Deleted ti'), false);
});

test('a title persistence failure retains the provisional name and can retry later', async t => {
  let resolveTitle;
  const harness = fixture(t, { generateTitle: () => new Promise(resolve => { resolveTitle = resolve; }) });
  const run = await harness.manager.send('codex', { prompt: 'Visible request' });
  const save = harness.manager.save.bind(harness.manager);
  const denied = t.mock.method(harness.manager, 'save', c => {
    if (c.titleSource === 'model') throw new Error('disk full');
    return save(c);
  });
  resolveTitle('生成标题'); await harness.flush();
  assert.equal(harness.manager.get(run.sessionId).title, 'Visible request');
  assert.equal(harness.manager.get(run.sessionId).titleSource, 'message');
  assert.equal(harness.manager.titleRequests.size, 0);
  assert.equal(harness.events.some(event => event.type === 'conversation:title' && event.title === '生成标题'), false);
  denied.mock.restore(); harness.finish('codex'); await run.done;
  const next = await harness.manager.send('codex', { sessionId: run.sessionId, prompt: 'Next request' });
  resolveTitle('恢复命名'); await harness.flush();
  assert.equal(harness.manager.get(run.sessionId).title, '恢复命名');
  harness.finish('codex'); await next.done;
});

test('all five engines restart the last turn without its old reply or tool context, preserving earlier turns', async t => {
  for (const engine of ENGINES) {
    const f = fixture(t);
    const first = await f.manager.send(engine, { prompt: 'Prior task' }); f.finish(engine, 'success', 'Prior answer');
    const old = await f.manager.send(engine, { sessionId: first.sessionId, prompt: 'SUPERSEDED_REQUEST', displayText: 'Original message', attachments: [{ path: 'data.csv', name: 'data.csv' }] });
    const native = f.sent.at(-1).session, c = f.manager.get(first.sessionId);
    f.manager.capture(engine, { type: 'gui:tool', id: 'write-1', name: 'Write', output: 'WROTE output.txt', runId: native.gen });
    await f.manager.cancel({ sessionId: c.id, runId: old.runId });
    const raw = fs.readFileSync(path.join(f.root, c.id + '.jsonl'), 'utf8');
    c.segments.kimi = { nativeId: 'stale-kimi', cursor: c.seq, isolated: true };
    const other = await f.manager.send(engine, { prompt: 'Independent work' });
    const revised = await f.manager.send(engine, { sessionId: c.id, editSeq: old.userSeq, prompt: 'Corrected message', displayText: 'Corrected message', attachments: [{ path: 'data.csv', name: 'data.csv' }] });
    assert.equal(revised.sessionId, c.id);
    assert.ok(revised.userSeq > old.userSeq);
    assert.equal(f.sent.at(-1).opts.sessionId, undefined);
    assert.match(f.sent.at(-1).prompt, /Prior task/);
    assert.doesNotMatch(f.sent.at(-1).prompt, /WROTE output.txt/);
    assert.match(f.sent.at(-1).prompt, /were not rolled back/);
    assert.doesNotMatch(f.sent.at(-1).prompt, /SUPERSEDED_REQUEST/);
    assert.equal(f.manager.active.has(other.sessionId), true);
    assert.equal(f.manager.get(c.id).retiredSegments.some(s => s.nativeId === 'stale-kimi'), true);
    assert.equal(f.manager.live(engine, c.id).live.userSeq, revised.userSeq);
    assert.deepEqual(f.manager.load(engine, c.id).messages.filter(m => m.role === 'user').map(m => m.displayText ?? m.text), ['Prior task', 'Corrected message']);
    assert.ok(fs.readFileSync(path.join(f.root, c.id + '.jsonl'), 'utf8').startsWith(raw));
    f.finish(engine, 'success', 'Corrected answer');
    const restored = f.restart().load(engine, c.id);
    assert.equal(restored.messages.at(-1).text, 'Corrected answer');
    assert.equal(restored.messages.at(-2).attachments[0].name, 'data.csv');
    assert.doesNotMatch(JSON.stringify(restored.messages), /WROTE output.txt|SUPERSEDED_REQUEST|previousAttempt/);
    const otherEngine = engine === 'kimi' ? 'dsh' : 'kimi';
    assert.doesNotMatch(f.manager.context(f.manager.get(c.id), otherEngine), /WROTE output.txt|SUPERSEDED_REQUEST/);
  }
});

test('a failed turn with oversized tool output can be discarded and resent within the existing context limit', async t => {
  const f = fixture(t), c = f.manager.create('claude', null, 'Restart large failed turn');
  f.manager.append(c, { role: 'user', text: 'Prior completed request' });
  f.manager.append(c, { role: 'tool', text: 'PRIOR_WORK_' + 'a'.repeat(129000) });
  f.manager.append(c, { role: 'assistant', text: 'Prior work completed' });
  const old = f.manager.append(c, { role: 'user', text: 'ORIGINAL_REQUEST' });
  f.manager.append(c, { role: 'tool', text: 'DISCARDED_TOOL_' + 'b'.repeat(307000) });
  f.manager.append(c, { role: 'assistant', text: 'DISCARDED_REPLY' });
  f.manager.save(c);
  const revised = await f.manager.send('claude', { sessionId: c.id, editSeq: old.seq, prompt: 'REVISED_REQUEST' });
  const sent = f.sent.at(-1).prompt;
  assert.ok(sent.length < 220000);
  assert.match(sent, /Prior work completed|PRIOR_WORK_/);
  assert.doesNotMatch(sent, /DISCARDED_|ORIGINAL_REQUEST/);
  f.finish('claude', 'success', 'Revised response');
  const again = await f.manager.send('claude', { sessionId: c.id, editSeq: revised.userSeq, prompt: 'REVISED_AGAIN' });
  assert.doesNotMatch(f.sent.at(-1).prompt, /DISCARDED_|ORIGINAL_REQUEST|REVISED_REQUEST|Revised response/);
  f.finish('claude');
  assert.equal(f.manager.messages(c).filter(row => row.role === 'user').at(-1).seq, again.userSeq);
});

test('editing a stopped turn ignores its oversized reply instead of waiting for compaction', async t => {
  for (const engine of ENGINES) {
    const harness = fixture(t);
    harness.drivers[engine].settings = () => ({ model: 'fixture', contextWindow: 8000 });
    const original = await harness.manager.send(engine, { prompt: 'ORIGINAL_REQUEST' });
    const conversation = harness.manager.get(original.sessionId);
    harness.finish(engine, 'stopped', 'DISCARDED_REPLY_' + 'x'.repeat(30000));
    const resending = harness.manager.send(engine, { sessionId: conversation.id, editSeq: original.userSeq, prompt: 'REVISED_REQUEST' });
    await harness.flush();
    assert.equal(harness.sent.length, 2);
    assert.match(harness.sent.at(-1).prompt, /REVISED_REQUEST/);
    assert.doesNotMatch(harness.sent.at(-1).prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY|Earlier summary:/);
    const revised = await resending;
    harness.finish(engine);
    await revised.done;
  }
});

test('editing reuses only the compaction summary preceding the revised turn', async t => {
  const harness = fixture(t), conversation = harness.manager.create('codex');
  harness.manager.append(conversation, { role: 'user', text: 'EARLY_REQUEST' });
  harness.manager.append(conversation, { role: 'assistant', text: 'EARLY_REPLY_' + 'x'.repeat(230000) });
  const summaryFile = path.join(harness.root, 'prior-summary.md');
  fs.writeFileSync(summaryFile, 'SAFE_PRIOR_SUMMARY');
  harness.manager.append(conversation, { role: 'notice', text: 'Context compacted', file: summaryFile });
  harness.manager.append(conversation, { role: 'user', text: 'RECENT_REQUEST' });
  harness.manager.append(conversation, { role: 'assistant', text: 'RECENT_REPLY' });
  const original = harness.manager.append(conversation, { role: 'user', text: 'ORIGINAL_REQUEST' });
  const discardedFile = path.join(harness.root, 'discarded-summary.md');
  fs.writeFileSync(discardedFile, 'DISCARDED_SUMMARY');
  harness.manager.append(conversation, { role: 'notice', text: 'Context compacted', file: discardedFile });
  harness.manager.append(conversation, { role: 'assistant', text: 'DISCARDED_REPLY' });
  const resending = harness.manager.send('codex', { sessionId: conversation.id, editSeq: original.seq, prompt: 'REVISED_REQUEST' });
  await harness.flush();
  assert.equal(harness.sent.length, 1);
  const prompt = harness.sent.at(-1).prompt;
  assert.match(prompt, /SAFE_PRIOR_SUMMARY/);
  assert.match(prompt, /RECENT_REQUEST/);
  assert.match(prompt, /RECENT_REPLY/);
  assert.match(prompt, /REVISED_REQUEST/);
  assert.doesNotMatch(prompt, /EARLY_REQUEST|EARLY_REPLY|ORIGINAL_REQUEST|DISCARDED_/);
  const revised = await resending;
  harness.finish('codex');
  await revised.done;
});

test('an edit resend that replays an oversized history is auto-compacted instead of refused', async t => {
  const f = fixture(t), c = f.manager.create('claude', null, 'Edit a huge conversation');
  f.manager.modelContextWindow = () => 100000;
  f.manager.append(c, { role: 'user', text: 'First task' });
  f.manager.append(c, { role: 'tool', text: 'EARLY_WORK_' + 'a'.repeat(129000) });
  f.manager.append(c, { role: 'assistant', text: 'Early work done' });
  f.manager.append(c, { role: 'user', text: 'Second task' });
  f.manager.append(c, { role: 'tool', text: 'MORE_WORK_' + 'b'.repeat(129000) });
  f.manager.append(c, { role: 'assistant', text: 'More work done' });
  const old = f.manager.append(c, { role: 'user', text: 'ORIGINAL_REQUEST' });
  f.manager.append(c, { role: 'assistant', text: 'DISCARDED_REPLY' });
  f.manager.save(c);
  const revised = f.manager.send('claude', { sessionId: c.id, editSeq: old.seq, prompt: 'REVISED_REQUEST' });
  await f.flush();
  assert.doesNotMatch(f.sent.at(-1).prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY/);
  while (/compact working context/.test(f.sent.at(-1).prompt)) {
    f.finish('claude', 'success', 'SUMMARY_TEXT of the earlier work');
    await f.flush();
  }
  const run = await revised;
  const sent = f.sent.at(-1).prompt;
  assert.ok(sent.length < 220000);
  assert.match(sent, /SUMMARY_TEXT/);
  assert.doesNotMatch(sent, /EARLY_WORK_|MORE_WORK_|ORIGINAL_REQUEST/);
  f.finish('claude', 'success', 'Revised response');
  assert.equal((await run.done).result, 'Revised response');
  assert.equal(f.manager.messages(c).filter(row => row.role === 'user').at(-1).seq, run.userSeq);
});

test('revision guards reject busy, stale, oversized and forked edits without changing saved history', async t => {
  const f = fixture(t), run = await f.manager.send('claude', { prompt: 'Original' }), c = f.manager.get(run.sessionId);
  const payload = { sessionId: c.id, editSeq: run.userSeq, prompt: 'Edited' };
  const file = path.join(f.root, c.id + '.jsonl'), before = fs.readFileSync(file, 'utf8');
  await assert.rejects(f.manager.send('claude', payload), /Wait/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  f.finish('claude');
  const idle = fs.readFileSync(file, 'utf8');
  for (const patch of [{ editSeq: 0 }, { editSeq: run.userSeq + 1 }, { prompt: '' }, { prompt: 'x'.repeat(230000) }, { fork: true }])
    await assert.rejects(f.manager.send('claude', { ...payload, ...patch }));
  assert.equal(f.manager.items.size, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), idle);
  const revised = await f.manager.send('claude', payload); f.finish('claude');
  await assert.rejects(f.manager.send('claude', payload), /latest message/);
  f.manager.prepare = async () => { throw new Error('Fixture unavailable'); };
  const failed = await f.manager.send('claude', { ...payload, editSeq: revised.userSeq, prompt: 'Retry' });
  assert.equal((await failed.done).is_error, true);
  assert.equal(f.manager.active.size, 0);
  assert.equal(f.manager.messages(c).filter(m => m.role === 'user').at(-1).seq, failed.userSeq);
});

test('edit compaction respects the model window and cancellation preserves the original turn', async t => {
  for (const cancel of [false, true]) {
    const harness = fixture(t);
    harness.drivers.codex.settings = () => ({ model: 'fixture', contextWindow: 16000 });
    const conversation = harness.manager.create('codex');
    harness.manager.append(conversation, { role: 'user', text: 'PRIOR_REQUEST' });
    harness.manager.append(conversation, { role: 'assistant', text: 'p'.repeat(45000) });
    const original = harness.manager.append(conversation, { role: 'user', text: 'ORIGINAL_REQUEST' });
    harness.manager.append(conversation, { role: 'assistant', text: 'DISCARDED_REPLY' });
    const before = harness.manager.messages(conversation);
    const resending = harness.manager.send('codex', { sessionId: conversation.id, editSeq: original.seq, prompt: 'REVISED_REQUEST' });
    const rejected = cancel ? assert.rejects(resending, /canceled/) : null;
    await harness.flush();
    assert.equal(harness.manager.switching.has(conversation.id), true);
    assert.match(harness.sent.at(-1).prompt, /PRIOR_REQUEST/);
    assert.doesNotMatch(harness.sent.at(-1).prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY/);
    if (cancel) {
      await harness.manager.cancel({ sessionId: conversation.id });
      await rejected;
      assert.deepEqual(harness.manager.messages(conversation), before);
      assert.equal(harness.sent.length, 1);
    } else {
      harness.finish('codex', 'success', 'PARTIAL_SUMMARY');
      await harness.flush();
      assert.doesNotMatch(harness.sent.at(-1).prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY/);
      for (let attempt = 0; attempt < 16 && /compact working context/.test(harness.sent.at(-1).prompt); attempt++) {
        harness.finish('codex', 'success', 'SAFE_PRIOR_SUMMARY');
        await harness.flush();
      }
      const revised = await resending;
      assert.match(harness.sent.at(-1).prompt, /SAFE_PRIOR_SUMMARY/);
      assert.match(harness.sent.at(-1).prompt, /REVISED_REQUEST/);
      assert.doesNotMatch(harness.sent.at(-1).prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY/);
      assert.equal(harness.manager.messages(conversation).some(row => row.file), false);
      harness.finish('codex');
      await revised.done;
    }
    assert.equal(harness.manager.busy(conversation.id), false);
  }
});

test('live replay merges only adjacent supported deltas and retains message boundaries and usage', async t => {
  const f = fixture(t), run = await f.manager.send('claude', { prompt: 'Read' });
  const emit = event => f.manager.capture('claude', { type: 'stream_event', runId: f.sent.at(-1).session.gen, event });
  emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'A' } });
  emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'B' } });
  emit({ type: 'content_block_stop', index: 0 });
  emit({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } });
  emit({ type: 'message_delta', delta: {}, usage: { output_tokens: 9 } });
  emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'C' } });
  const events = f.manager.live('claude', run.sessionId).live.events;
  assert.deepEqual(events.filter(e => e.event?.delta?.type === 'text_delta').map(e => e.event.delta.text), ['AB', 'C']);
  assert.deepEqual(events.filter(e => e.event?.usage).map(e => e.event.usage.output_tokens), [7, 9]);
  f.finish('claude');
});

test('each engine continues a shared goal in the same conversation and recognizes streamed completion', async t => {
  const f = fixture(t);
  for (const engine of ENGINES) {
    const started = await f.manager.command(engine, 'goal-start', { objective: 'Complete and verify ' + engine });
    assert.equal(started.goal.engine, engine);
    f.goal.drive(); await new Promise(resolve => setImmediate(resolve));
    const id = f.goal.view().sessionId, nativeId = f.sent.at(-1).session.sessionId;
    assert.equal(f.manager.get(id).title, 'Complete and verify ' + engine);
    assert.equal(f.sent.at(-1).engine, engine);
    assert.match(f.sent.at(-1).prompt, /<goal:complete>/);
    assert.equal(f.manager.messages(f.manager.get(id))[0].text, 'Complete and verify ' + engine);
    f.finish(engine, 'success', 'Implementation finished; verification remains.');
    assert.equal(f.goal.view().phase, 'active');
    f.goal.drive(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.goal.view().sessionId, id);
    assert.equal(f.sent.at(-1).opts.sessionId, nativeId);
    const session = f.sent.at(-1).session;
    f.manager.capture(engine, { type: 'stream_event', runId: session.gen, event: { delta: { type: 'text_delta', text: 'Verification passed.\n<goal:complete>' } } });
    f.finish(engine, 'success', '');
    assert.equal(f.goal.view().phase, 'active');
    assert.ok(f.goal.view().verifying);
    await f.flush();
    assert.match(f.sent.at(-1).prompt, /independent verifier/);
    assert.match(f.sent.at(-1).prompt, /Complete and verify/);
    f.finish(engine, 'success', 'Checked.\n<verify:pass> confirmed by re-running the tests');
    await f.flush();
    assert.equal(f.goal.view().phase, 'complete');
    assert.ok(f.goal.view().verified);
    assert.equal(f.goal.timer, null);
  }
});

test('goal verification stays out of user conversation lists while it runs', async t => {
  const h = fixture(t);
  const started = await h.manager.command('codex', 'goal-start', { objective: 'Finish' });
  const goal = h.manager.goalFor(started.sessionId);
  goal.drive(); await h.flush();
  h.finish('codex', 'success', '<goal:complete>');
  await h.flush();
  const verifierId = h.sent.at(-1).opts.conversationId;
  assert.notEqual(verifierId, started.sessionId);
  assert.equal(h.manager.get(verifierId).title, 'Goal verification');

  const desktop = await h.manager.list('codex');
  assert.deepEqual(desktop.sessions.map(session => session.id), [started.sessionId]);
  assert.equal(desktop.pagination.recent.total, 1);
  const { RemoteReadModel } = require('../src/main/remote/read-model');
  const remote = new RemoteReadModel(h.manager).list({ allWorkspaces: true });
  assert.deepEqual(remote.conversations.map(session => session.id), [started.sessionId]);
  assert.deepEqual(h.manager.listAttachableConversations().sessions.map(session => session.id), [started.sessionId]);
  const { callConversationTool } = require('../src/engines/conversation-control');
  const toolSessions = callConversationTool(h.manager, started.sessionId, 'camellia_conversation_sessions', { archived: false }, {});
  assert.deepEqual(toolSessions.conversations.map(session => session.id), [started.sessionId]);
  const toolSearch = callConversationTool(h.manager, started.sessionId, 'camellia_conversation_search', { query: 'independent verifier', limit: 20 }, {});
  assert.deepEqual(toolSearch.results, []);

  h.finish('codex', 'success', '<verify:pass> checked');
  await h.flush();
  assert.equal(goal.view().phase, 'complete');
  assert.equal(h.manager.items.has(verifierId), false);
});

test('goal verification keeps its typed result, findings and claim so a retry checks without rerunning the work', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Set a goal: finish the cleanup' });
  const bridge = h.sent.at(-1).opts.goalBridge;
  bridge.call('camellia_create_goal', { run_token: h.manager.active.get(run.sessionId).goalRunToken,
    objective: 'Finish the cleanup', user_request: 'Set a goal' });
  h.finish('codex', 'success', 'Working'); await run.done; await h.flush();
  const driver = h.manager.goalFor(run.sessionId), goalId = driver.view().id;
  const claim = 'Implemented the cleanup and ran the focused suite.';
  void driver.verify(claim, { report: claim, assistantSeq: 9 });
  await h.flush();
  const verifier = h.sent.at(-1);
  assert.match(verifier.prompt, /Goal: Finish the cleanup/);
  assert.match(verifier.prompt, new RegExp(claim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  h.finish('codex', 'success', 'Checked.\n<verify:fail> Shared files can still be deleted.\n- Test 148 still fails.\n- Runtime cleanup was not exercised.');
  await h.flush();
  let goal = driver.view();
  assert.equal(goal.verification.status, 'rejected');
  assert.equal(goal.verification.reason, 'Shared files can still be deleted.');
  assert.match(goal.verification.detail, /Test 148 still fails/);
  assert.match(goal.verification.report, /Implemented the cleanup/);
  assert.ok(Number.isSafeInteger(goal.verification.assistantSeq));
  const sends = h.sent.length;
  driver.getSession().running = false;
  driver.block('verification-failed', goal.verification.detail);
  const retried = driver.retryVerification();
  assert.equal(retried.ok, true);
  assert.equal(driver.view().phase, 'active');
  assert.equal(h.sent.length, sends, 'retry must not queue a duplicate work or verifier turn while one is running');
  assert.equal(h.sent.at(-1).prompt, verifier.prompt);
  const prompt = h.sent.at(-1).prompt;
  driver.settleVerification({ status: 'pass', reason: 'Current files preserve shared references.',
    detail: 'Current files preserve shared references.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(driver.view().verification.status, 'passed', JSON.stringify(driver.view().verification));
  goal = driver.view();
  assert.equal(goal.phase, 'complete');
  assert.equal(goal.verified.evidence, 'Current files preserve shared references.');
  assert.equal(goal.id, goalId);
});

test('a checker that cannot run does not spend the work error budget or rerun the completed work', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Set a goal: finish the cleanup' });
  const bridge = h.sent.at(-1).opts.goalBridge;
  bridge.call('camellia_create_goal', { run_token: h.manager.active.get(run.sessionId).goalRunToken,
    objective: 'Finish the cleanup', user_request: 'Set a goal' });
  h.finish('codex', 'success', 'Working'); await run.done; await h.flush();
  const driver = h.manager.goalFor(run.sessionId);
  const workPrompts = h.sent.length;
  void driver.verify('Done.', { report: 'Done.', assistantSeq: 9 });
  await h.flush();
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt === 1) {
      assert.equal(h.sent.at(-1).engine, 'codex');
      assert.match(h.sent.at(-1).prompt, /independent verifier/);
    }
    if (attempt === 3) {
      h.finish('codex', 'error', 'The output token limit was still reached after 3 automatic continuations.', h.sent.at(-1).session);
    } else {
      h.finish('codex', 'stalled', 'Verifier transport closed unexpectedly', h.sent.at(-1).session);
    }
    await h.flush();
    assert.equal(driver.view().errorStreak || 0, 0);
    if (attempt < 3) {
      driver.cancelTimer();
      void driver.verify('Done.', { report: 'Done.', assistantSeq: 9, source: 'retry' });
      await h.flush();
    }
  }
  const finalState = driver.view();
  assert.equal(finalState.phase, 'blocked');
  assert.equal(finalState.blockedReason.code, 'verification-inconclusive');
  assert.equal(finalState.verification.status, 'inconclusive');
  assert.equal(finalState.verification.code, 'max_tokens');
  assert.equal(finalState.verification.attempt, 3);
  assert.equal(h.sent.length, workPrompts + 3, 'checker retries must not rerun the completed work');
});

test('goal lifecycle actions cancel and purge only their own verifier for every engine', async t => {
  for (const engine of ENGINES) {
    for (const action of ['goal-pause', 'goal-clear', 'goal-complete', 'cancel', 'shutdown']) {
      const harness = fixture(t);
      const started = await harness.manager.command(engine, 'goal-start', { objective: 'Finish' });
      const goal = harness.manager.goalFor(started.sessionId);
      goal.drive(); await harness.flush();
      harness.finish(engine, 'success', '<goal:complete>');
      await harness.flush();
      const verifier = harness.sent.at(-1);
      const verifierId = verifier.opts.conversationId;
      assert.notEqual(verifierId, started.sessionId);
      assert.equal(verifier.session.running, true);
      const unrelated = await harness.manager.send(engine, { prompt: 'Unrelated work' });
      const unrelatedSession = harness.sent.at(-1).session;
      if (action === 'cancel') await harness.manager.cancel({ sessionId: started.sessionId });
      else if (action === 'shutdown') harness.manager.pauseGoals();
      else await harness.manager.command(engine, action, { sessionId: started.sessionId });
      await harness.flush();
      assert.equal(verifier.session.running, false, engine + ': ' + action);
      assert.equal(harness.manager.active.has(verifierId), false);
      assert.equal(harness.manager.items.has(verifierId), false);
      assert.equal(harness.manager.goals.has(verifierId), false);
      assert.equal(fs.existsSync(harness.manager.file(verifierId)), false);
      assert.equal(unrelatedSession.running, true);
      assert.equal(goal.view()?.verified ?? null, null);
      assert.equal(goal.view()?.phase ?? null, action === 'goal-clear' ? null : action === 'goal-complete' ? 'complete' : 'paused');
      harness.finish(engine, 'success', 'Done', unrelatedSession);
      await unrelated.done;
    }
  }
});

test('pausing during verifier setup prevents dispatch and cleans up after setup settles', async t => {
  const harness = fixture(t);
  const started = await harness.manager.command('codex', 'goal-start', { objective: 'Finish' });
  const goal = harness.manager.goalFor(started.sessionId);
  goal.drive(); await harness.flush();
  let release;
  harness.manager.prepare = () => new Promise(resolve => { release = resolve; });
  harness.finish('codex', 'success', '<goal:complete>');
  await harness.flush();
  const verifierId = [...harness.manager.active.keys()][0];
  assert.notEqual(verifierId, started.sessionId);
  await harness.manager.command('codex', 'goal-pause', { sessionId: started.sessionId });
  release(); await harness.flush();
  assert.equal(harness.sent.length, 1);
  assert.equal(harness.manager.active.has(verifierId), false);
  assert.equal(harness.manager.items.has(verifierId), false);
  assert.equal(goal.view().phase, 'paused');
  assert.equal(goal.view().verified, null);
});

test('pausing during engine setup cancels the pending goal; resume works and clear leaves the reply running', async t => {
  const f = fixture(t);
  let release;
  f.manager.prepare = () => new Promise(resolve => { release = resolve; });
  await f.manager.command('codex', 'goal-start', { objective: 'Finish' });
  f.goal.drive();
  await f.manager.command('codex', 'goal-pause', { sessionId: f.goal.goal.sessionId });
  assert.equal(f.goal.view().phase, 'paused');
  assert.equal((await f.manager.command('codex', 'goal-resume', { sessionId: f.goal.goal.sessionId })).ok, false);
  release(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 0); assert.equal(f.manager.active.size, 0);
  f.manager.prepare = async () => {};
  await f.manager.command('codex', 'goal-resume', { sessionId: f.goal.goal.sessionId }); f.goal.drive();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 1);
  const sessionId = f.goal.goal.sessionId, running = f.sent[0].session;
  await f.manager.command('codex', 'goal-clear', { sessionId });
  assert.equal(f.goal.view(), null); assert.equal(running.running, true); assert.equal(f.manager.active.size, 1);
  f.finish('codex', 'success', 'Finished the current reply');
  await f.flush();
  assert.equal(f.sent.length, 1); assert.equal(f.manager.busy(sessionId), false);
});

test('a late initialization error cannot recreate a goal that the user removed', async t => {
  const f = fixture(t);
  let rejectSetup;
  f.manager.prepare = () => new Promise((_, reject) => { rejectSetup = reject; });
  await f.manager.command('dsh', 'goal-start', { objective: 'Finish' }); f.goal.drive();
  await f.manager.command('dsh', 'goal-clear', { sessionId: f.goal.goal.sessionId }); rejectSetup(new Error('Unavailable engine'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.goal.view(), null); assert.equal(f.manager.active.size, 0);
  assert.equal(f.sent.length, 0);
});

test('resuming a goal in another engine completes its Markdown handoff before arming continuation', async t => {
  const f = fixture(t); f.setConfig({ conversations: { mode: 'markdown' } });
  await f.manager.command('claude', 'goal-start', { objective: 'Finish the experiment' });
  f.goal.drive(); await new Promise(resolve => setImmediate(resolve));
  f.finish('claude', 'success', 'The implementation is ready. Tests remain.');
  await f.manager.command('claude', 'goal-pause', { sessionId: f.goal.goal.sessionId });
  const resumed = f.manager.command('kimi', 'goal-resume', { sessionId: f.goal.goal.sessionId });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.at(-1).engine, 'kimi');
  assert.match(f.sent.at(-1).prompt, /locally exported Markdown handoff/);
  f.finish('kimi', 'success', 'Handoff received.');
  assert.equal((await resumed).ok, true);
  assert.equal(f.goal.view().armed, true);
  assert.equal(f.goal.view().engine, 'kimi');
  f.goal.drive(); await new Promise(resolve => setImmediate(resolve));
  f.finish('kimi', 'success', 'Tests are running.');
  assert.equal(f.goal.view().phase, 'active');
  assert.notEqual(f.goal.timer, null);
});
test('all 20 directed engine switches carry context and resume their own native ID', async t => {
  const f = fixture(t);
  for (const from of ENGINES) for (const to of ENGINES.filter(e => e !== from)) {
    const first = await f.manager.send(from, { prompt: 'Remember unique goal ' + from + to }); f.finish(from);
    const nativeId = f.sent.at(-1).session.sessionId;
    await f.manager.switchEngine(first.sessionId, to);
    await f.manager.send(to, { sessionId: first.sessionId, prompt: 'Continue in B' });
    assert.match(f.sent.at(-1).prompt, /Remember unique goal/); f.finish(to);
    await f.manager.switchEngine(first.sessionId, from);
    await f.manager.send(from, { sessionId: first.sessionId, prompt: 'Return to A' });
    const last = f.sent.at(-1);
    assert.equal(last.opts.sessionId, nativeId); assert.match(last.prompt, /Continue in B/); assert.doesNotMatch(last.prompt, /Remember unique goal/);
    f.finish(from);
    const c = f.manager.load(to, first.sessionId);
    assert.equal(c.messages.length, 6); assert.equal(c.origin, from); assert.equal(c.preferences.showOrigin, false);
    assert.deepEqual(c.messages.map(message => message.engine), [from, from, to, to, from, from]);
  }
});
test('each message keeps its harness attribution across switches and restart', async t => {
  const f = fixture(t);
  const first = await f.manager.send('claude', { prompt: 'Claude turn' }); f.finish('claude');
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Codex turn' }); f.finish('codex');
  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'Kimi turn' }); f.finish('kimi');
  const expected = ['claude', 'claude', 'codex', 'codex', 'kimi', 'kimi'];
  assert.deepEqual(f.manager.load('kimi', first.sessionId).messages.map(message => message.engine), expected);
  assert.deepEqual(f.restart().load('kimi', first.sessionId).messages.map(message => message.engine), expected);
});
test('Markdown handoff is exported locally and a fresh target gets it automatically', async t => {
  const f = fixture(t);
  const first = await f.manager.send('claude', { prompt: 'Build an experiment' });
  f.finish('claude', 'success', 'Build completed. Validate it.'); await first.done;
  const sourceSends = f.sent.length;
  const switching = f.manager.switchEngine(first.sessionId, 'kimi', 'markdown');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, sourceSends + 1);
  assert.equal(f.sent.at(-1).engine, 'kimi'); assert.equal(f.sent.at(-1).opts.sessionId, null);
  const c = f.manager.get(first.sessionId), handoff = c.handoffs[0];
  assert.match(f.sent.at(-1).prompt, /locally exported Markdown handoff/);
  assert.ok(f.sent.at(-1).prompt.includes(handoff.file));
  assert.doesNotMatch(f.sent.at(-1).prompt, /Validate it/);
  assert.match(fs.readFileSync(handoff.file, 'utf8'), /Build an experiment/);
  assert.match(fs.readFileSync(handoff.fullPath, 'utf8'), /Validate it/);
  f.finish('kimi'); await switching;
  assert.equal(c.handoffs[0].status, 'complete');
  assert.equal(f.manager.messages(c).filter(m => m.role === 'user').length, 1);
  const restored = f.restart();
  assert.equal(restored.load('dsh', first.sessionId).origin, 'claude');
  assert.ok(restored.handoffFiles(restored.get(first.sessionId)).has(handoff.file));
  assert.ok(restored.handoffFiles(restored.get(first.sessionId)).has(handoff.fullPath));
});
test('a confirmed switch on send applies direct or Markdown handoff before the prompt', async t => {
  const statuses = [];
  const f = fixture(t, { onStatus: event => statuses.push(event) });
  const first = await f.manager.send('claude', { prompt: 'Original task' });
  f.finish('claude', 'success', 'Original answer'); await first.done;
  await assert.rejects(f.manager.command('kimi', 'send', { sessionId: first.sessionId, prompt: 'Unconfirmed' }), /another harness/);
  await assert.rejects(f.manager.command('kimi', 'send', { sessionId: first.sessionId, prompt: 'Stale', switchMode: 'direct', switchFrom: 'codex' }), /another harness/);
  assert.equal(f.manager.get(first.sessionId).currentEngine, 'claude');
  const direct = await f.manager.command('kimi', 'send', { sessionId: first.sessionId, prompt: 'Continue directly',
    switchMode: 'direct', switchFrom: 'claude' });
  assert.equal(direct.ok, true);
  assert.equal(f.manager.get(first.sessionId).currentEngine, 'kimi');
  assert.equal(f.sent.at(-1).engine, 'kimi');
  assert.match(f.sent.at(-1).prompt, /Original task[\s\S]*Continue directly$/);
  assert.equal(statuses.some(status => status.handoff), false);
  f.finish('kimi'); await direct.done;

  const second = await f.manager.send('claude', { prompt: 'Second task' });
  f.finish('claude', 'success', 'Second answer'); await second.done;
  statuses.length = 0;
  const pending = f.manager.command('codex', 'send', { sessionId: second.sessionId, prompt: 'Continue with Markdown',
    switchMode: 'markdown', switchFrom: 'claude' });
  await f.flush();
  assert.equal(f.sent.at(-1).engine, 'codex');
  assert.match(f.sent.at(-1).prompt, /locally exported Markdown handoff/);
  const progress = f.manager.load('claude', second.sessionId).handoff;
  assert.equal(progress?.state, 'running');
  assert.equal(progress?.from, 'claude'); assert.equal(progress?.to, 'codex'); assert.equal(progress?.mode, 'markdown');
  assert.equal(f.manager.get(second.sessionId).currentEngine, 'claude');
  f.finish('codex', 'success', 'Handoff accepted');
  await f.flush();
  assert.equal(f.sent.at(-1).engine, 'codex');
  assert.equal(f.sent.at(-1).prompt, 'Continue with Markdown');
  assert.equal(f.manager.get(second.sessionId).currentEngine, 'codex');
  f.finish('codex', 'success', 'Continued');
  assert.equal((await pending).ok, true);
  const handoffs = statuses.filter(status => status.handoff);
  assert.ok(handoffs.some(status => status.handoff.state === 'running' && status.handoff.stage === 'exporting'));
  assert.ok(handoffs.some(status => status.handoff.state === 'running' && status.handoff.stage === 'starting'));
  const completed = handoffs.find(status => status.handoff.state === 'completed');
  assert.equal(Number.isSafeInteger(completed?.handoff.seq), true);
  assert.ok(completed?.handoff.file && fs.existsSync(completed.handoff.file));
  const notice = f.manager.rows(f.manager.get(second.sessionId)).find(row => row.role === 'notice' && row.handoff);
  assert.deepEqual({ from: notice.handoff.from, to: notice.handoff.to, mode: notice.handoff.mode },
    { from: 'claude', to: 'codex', mode: 'markdown' });
});
test('a direct cross-harness switch falls back to the destination model when the source route is exhausted', async t => {
  const h = subscriptionFixture(t, 'kimi'), manager = h.manager;
  const routerCalls = [];
  manager.summarize = { available: () => true, run: async options => {
    routerCalls.push(options);
    throw new Error('HTTP 503: Model "deepseek-flash-ollama" has no available routes. Ollama Cloud: Weekly quota exhausted');
  } };
  const first = await manager.send('codex', { prompt: 'Original task' });
  h.finish('codex', 'success', 'Original answer'); await first.done;
  const c = manager.get(first.sessionId);
  c.apiModel = 'deepseek-flash-ollama';
  c.engineSettings = { ...(c.engineSettings || {}),
    kimi: { connection: 'subscription', subscriptionModel: 'kimi-code/k3.1-pro', contextWindow: 2000, thinkingBudget: 'max' } };
  manager.append(c, { role: 'tool', text: 'OLD_HISTORY ' + 'x'.repeat(6000) });
  manager.save(c);
  const switching = manager.command('kimi', 'send', { sessionId: c.id, prompt: 'Continue in Kimi',
    switchMode: 'direct', switchFrom: 'codex' });
  let outcome;
  switching.then(value => { outcome = { value }; }, error => { outcome = { error }; });
  const summaries = [];
  for (let guard = 0; guard < 40 && !outcome; guard++) {
    await h.flush();
    for (const item of h.sent.filter(item => item.session.running && item.engine === 'kimi'
        && /History fragment|Summaries to merge/.test(item.prompt))) {
      summaries.push(item);
      h.finish('kimi', 'success', 'COMPACTED_KIMI_CONTEXT', item.session);
    }
  }
  assert.ok(outcome, 'direct switch send settled');
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.value.ok, true);
  assert.equal(routerCalls.length, 1, 'the source route is tried once before falling back');
  assert.equal(routerCalls[0].model, 'deepseek-flash-ollama');
  assert.ok(summaries.length >= 1, 'the destination engine summarizes the history');
  assert.equal(summaries[0].opts.settings.connection, 'subscription');
  assert.equal(summaries[0].opts.settings.model, 'kimi-code/k3.1-pro');
  assert.equal(summaries[0].opts.settings.subscriptionId, 'a');
  assert.equal(summaries[0].opts.settings.thinkingBudget, 'low');
  await h.flush();
  const final = h.sent.find(item => item.engine === 'kimi' && item.session.running && /Continue in Kimi/.test(item.prompt));
  assert.ok(final, 'the user turn continues on Kimi');
  assert.match(final.prompt, /COMPACTED_KIMI_CONTEXT/);
  assert.equal(final.opts.settings.model, 'kimi-code/k3.1-pro');
  assert.equal(final.opts.settings.thinkingBudget, 'max');
  h.finish('kimi', 'success', 'Kimi answer', final.session);
  await h.flush();
  assert.equal(manager.get(c.id).currentEngine, 'kimi');
  assert.equal(c.lastCompaction.outcome, 'completed');
  assert.equal(c.lastCompaction.engine, 'codex');
  assert.equal(c.lastCompaction.summaryEngine, 'kimi');
  assert.equal(c.lastCompaction.targetEngine, 'kimi');
  assert.equal(c.lastCompaction.transport, 'engine');
  assert.equal(c.lastCompaction.fallbackModel, 'kimi-code/k3.1-pro');
  assert.match(c.lastCompaction.fallbackReason, /no available routes/);
  assert.equal((c.handoffs || []).length, 0, 'no Markdown fallback is needed');
  assert.equal(manager.busy(c.id), false);
});
test('Markdown handoff preserves every visible turn and deduplicates tool snapshots', async t => {
  const f = fixture(t), c = f.manager.create('kimi');
  for (let turn = 0; turn < 6; turn++) {
    f.manager.append(c, { role: 'user', text: 'REQUEST_' + turn + ' keep this instruction' });
    for (let snapshot = 0; snapshot < 6; snapshot++) f.manager.append(c, { role: 'tool', engine: 'kimi',
      text: JSON.stringify({ type: 'gui:tool', id: 'call-' + turn,
        name: turn === 5 ? 'Running: python\nimport json' : 'Bash', status: 'completed',
        output: 'TOOL_' + turn + '_' + snapshot + ' ' + 'x'.repeat(1500) }) });
    f.manager.append(c, { role: 'assistant', engine: 'kimi', text: 'ANSWER_' + turn + ' keep this conclusion' });
  }
  f.manager.save(c);
  const { attachment } = f.manager.exportConversation(c.id);
  const markdown = fs.readFileSync(attachment.path, 'utf8');
  let previous = -1;
  for (let turn = 0; turn < 6; turn++) {
    for (const marker of ['REQUEST_' + turn, 'ANSWER_' + turn]) {
      const position = markdown.indexOf(marker);
      assert.ok(position > previous, marker + ' is missing or out of order');
      previous = position;
    }
    assert.match(markdown, new RegExp('TOOL_' + turn + '_5'));
    assert.doesNotMatch(markdown, new RegExp('TOOL_' + turn + '_[0-4]'));
  }
  assert.match(markdown, /## Conversation/);
  assert.match(markdown, /### User · seq/);
  assert.match(markdown, /### Running: python import json · seq 47 · completed/);
  assert.doesNotMatch(markdown, /\{"seq":/);
  const transcript = fs.readFileSync(attachment.fullPath, 'utf8');
  assert.match(transcript, /TOOL_0_0/);
  assert.match(transcript, /TOOL_5_5/);
  // The handoff must say how large the full transcript is and how to read it
  // safely: an unbounded read of this file can refill the model's context
  // faster than the engine can compact it.
  assert.match(markdown, /Full transcript \(JSONL\): .+ \(\d+(?:\.\d)? (?:KB|MB), \d+ messages, about \d+K? tokens\)/);
  assert.match(markdown, /do not read several large ranges in one turn/);
});

test('Markdown handoff shortens long messages without dropping intermediate turns', async t => {
  const f = fixture(t), c = f.manager.create('kimi');
  for (let turn = 0; turn < 20; turn++) {
    f.manager.append(c, { role: 'user', text: 'LONG_REQUEST_' + turn + ' ' + 'r'.repeat(4000) });
    f.manager.append(c, { role: 'assistant', engine: 'kimi', text: 'LONG_ANSWER_' + turn + ' ' + 'a'.repeat(4000) });
  }
  f.manager.save(c);
  const { attachment } = f.manager.exportConversation(c.id);
  const markdown = fs.readFileSync(attachment.path, 'utf8');
  for (let turn = 0; turn < 20; turn++) {
    assert.match(markdown, new RegExp('LONG_REQUEST_' + turn));
    assert.match(markdown, new RegExp('LONG_ANSWER_' + turn));
  }
  assert.match(markdown, /## Conversation \(shortened\)/);
  assert.match(markdown, /\[Middle omitted; see full transcript\]/);
  assert.ok(markdown.length < 60000);
  assert.doesNotMatch(markdown, /earlier messages omitted/);
});

test('Markdown recovery starts a fresh session in the same harness and retains full history', async t => {
  const f = fixture(t);
  const first = await f.manager.send('kimi', { prompt: 'Review every source file' });
  f.finish('kimi', 'success', 'Progress saved. Continue with the remaining figures.'); await first.done;
  const c = f.manager.get(first.sessionId), previous = { ...c.segments.kimi };
  const switching = f.manager.switchEngine(first.sessionId, 'kimi', 'markdown');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent.at(-1).engine, 'kimi'); assert.equal(f.sent.at(-1).opts.sessionId, null);
  assert.match(f.sent.at(-1).prompt, /locally exported Markdown handoff/);
  assert.doesNotMatch(f.sent.at(-1).prompt, /Progress saved/);
  f.finish('kimi'); await switching;
  assert.notEqual(c.segments.kimi.nativeId, previous.nativeId);
  assert.equal(c.currentEngine, 'kimi');
  assert.equal(c.handoffs.at(-1).status, 'complete');
  assert.ok(c.retiredSegments.some(segment => segment.nativeId === previous.nativeId));
  assert.match(fs.readFileSync(c.handoffs.at(-1).fullPath, 'utf8'), /Continue with the remaining figures/);
  assert.equal(f.manager.messages(c).filter(row => row.role === 'user').length, 1);
});

test('a working conversation locks its harness while other conversations run concurrently', async t => {
  const f = fixture(t), a = await f.manager.send('codex', { prompt: 'Work A' });
  await assert.rejects(f.manager.send('dsh', { sessionId: a.sessionId, prompt: 'race' }), /Wait/);
  await assert.rejects(f.manager.switchEngine(a.sessionId, 'dsh'), /Wait/);
  const b = await f.manager.send('codex', { prompt: 'Work B' });
  const c = await f.manager.send('dsh', { prompt: 'Work C' });
  assert.equal(f.manager.active.size, 3);
  assert.equal(f.manager.get(a.sessionId).currentEngine, 'codex');
  assert.equal(f.sent[0].session.running, true);
  const result = await f.manager.command('codex', 'cancel', { sessionId: b.sessionId, runId: b.runId });
  assert.equal(result.ok, true);
  assert.equal(f.manager.active.size, 2);
  assert.equal(f.sent[0].session.running, true);
  assert.equal(f.sent[2].session.running, true);
  assert.equal(f.manager.messages(f.manager.get(b.sessionId)).at(-1).text, 'Stopped');
  f.finish('codex', 'success', 'A finished', f.sent[0].session);
  await f.manager.switchEngine(a.sessionId, 'kimi');
  assert.equal(f.manager.get(a.sessionId).currentEngine, 'kimi');
  assert.equal(f.manager.active.has(c.sessionId), true);
});

test('failed local export keeps source selected and never starts the target', async t => {
  const f = fixture(t); const first = await f.manager.send('claude', { prompt: 'work' }); f.finish('claude'); await first.done;
  f.manager.exportConversation = () => { throw new Error('Local export failed'); };
  await assert.rejects(f.manager.switchEngine(first.sessionId, 'dsh', 'markdown'), /Local export failed/);
  assert.equal(f.manager.get(first.sessionId).currentEngine, 'claude'); assert.equal(f.sent.some(s => s.engine === 'dsh'), false);
});
test('selected messages can be exported without creating a handoff attachment', async t => {
  const f = fixture(t), c = f.manager.create('claude');
  f.manager.append(c, { role: 'user', text: 'KEEP_ONE request' });
  const firstReply = f.manager.append(c, { role: 'assistant', engine: 'claude', text: 'KEEP_ONE response' });
  f.manager.append(c, { role: 'user', text: 'DROP_ME request' });
  f.manager.append(c, { role: 'assistant', engine: 'claude', text: 'DROP_ME response' });
  f.manager.save(c);
  const result = f.manager.exportMessagesMarkdown(c.id, [1, firstReply.seq]);
  assert.equal(result.ok, true);
  assert.equal(result.count, 2);
  assert.match(result.markdown, /KEEP_ONE request/);
  assert.match(result.markdown, /KEEP_ONE response/);
  assert.doesNotMatch(result.markdown, /DROP_ME/);
  assert.match(result.markdown, /## User · seq 1/);
  assert.match(result.markdown, /## Assistant · seq 2/);
});

test('message deletion rewrites history, retires native sessions and survives reopen', async t => {
  const f = fixture(t), c = f.manager.create('claude');
  f.manager.append(c, { role: 'user', text: 'KEEP first question' });
  f.manager.append(c, { role: 'assistant', engine: 'claude', text: 'KEEP first answer' });
  const second = f.manager.append(c, { role: 'user', text: 'REMOVE second question' });
  f.manager.append(c, { role: 'assistant', engine: 'claude', text: 'REMOVE second answer' });
  c.segments.claude = { nativeId: 'native-old', cursor: c.seq };
  f.manager.save(c);
  const pool = f.drivers.claude.sessions = new SessionPool();
  const options = { conversationId: c.id };
  let stopped = false;
  pool.set(options, { running: false, shutdown: async () => { stopped = true; } });
  const deletion = f.manager.deleteMessages(c.id, [second.seq, second.seq + 1]);
  await assert.rejects(f.manager.send('claude', { sessionId: c.id, prompt: 'Do not race deletion' }), /being deleted/);
  const result = await deletion;
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 2);
  assert.equal(stopped, true);
  assert.equal(pool.get(options), null);
  const open = f.manager.load('claude', c.id);
  assert.equal(open.ok, true);
  assert.deepEqual(open.messages.map(row => row.text), ['KEEP first question', 'KEEP first answer']);
  assert.equal(f.manager.get(c.id).segments.claude, undefined);
  assert.ok(f.manager.get(c.id).retiredSegments.some(segment => segment.nativeId === 'native-old'));
  assert.ok(fs.existsSync(result.backup));
  assert.match(fs.readFileSync(result.backup, 'utf8'), /REMOVE second question/);
  const restarted = f.restart();
  assert.deepEqual(restarted.messages(restarted.get(c.id)).map(row => row.text),
    ['KEEP first question', 'KEEP first answer']);
  assert.equal(restarted.get(c.id).segments.claude, undefined);
});

test('message deletion refuses a busy conversation and invalid selections', async t => {
  const f = fixture(t);
  const active = await f.manager.send('claude', { prompt: 'work in progress' });
  await assert.rejects(f.manager.deleteMessages(active.sessionId, [1]), /Stop this conversation/);
  f.finish('claude'); await active.done;
  const c = f.manager.get(active.sessionId);
  await assert.rejects(f.manager.deleteMessages(c.id, []), /at least one message/i);
  await assert.rejects(f.manager.deleteMessages(c.id, [99999]), /no longer in this conversation/i);
});

for (const role of ['user', 'assistant', 'both']) test(`the next turn after message deletion rebuilds context (${role})`, async t => {
  const f = fixture(t);
  const first = await f.manager.send('claude', { prompt: 'KEEP_THIS_REQUEST' });
  f.finish('claude', 'success', 'KEEP_THIS_REPLY'); await first.done;
  const second = await f.manager.send('claude', { sessionId: first.sessionId, prompt: 'REMOVE_THIS_REQUEST' });
  const c = f.manager.get(first.sessionId);
  f.manager.append(c, { role: 'tool', engine: 'claude', userSeq: second.userSeq, text: 'STALE_TOOL_REPLAY' });
  f.finish('claude', 'success', 'REMOVE_THIS_REPLY'); await second.done;
  const staleSummary = path.join(f.root, 'old-summary.md');
  fs.writeFileSync(staleSummary, 'STALE_SUMMARY with REMOVE_THIS_REQUEST and REMOVE_THIS_REPLY');
  f.manager.append(c, { role: 'notice', engine: 'claude', text: 'Context compacted: summary saved', file: staleSummary });
  const settings = f.manager.settings('claude', c.id), bindingKey = f.manager.bindingKey('claude', settings);
  c.modelSessions = { [bindingKey]: { nativeId: 'parked-old', engine: 'claude', bindingKey, lastUsedAt: Date.now(),
    isolated: true, cursor: c.seq, contextSettings: settings, bridgeFile: staleSummary } };
  c.compactionRecovery = { summary: 'STALE_SUMMARY' };
  c.contextBlockState = { b1: { retired: true } };
  f.manager.save(c);
  const remove = f.manager.messages(c).filter(row => /REMOVE_THIS/.test(row.text) && (role === 'both' || row.role === role));
  await f.manager.deleteMessages(c.id, remove.map(row => row.seq));
  const manager = f.restart(), reopened = manager.get(c.id);
  assert.deepEqual(reopened.segments, {});
  assert.equal(reopened.modelSessions, undefined);
  assert.equal(reopened.compactionRecovery, undefined);
  assert.equal(reopened.contextBlockState, undefined);
  assert.ok(reopened.retiredSegments.some(segment => segment.nativeId === 'parked-old'));
  assert.equal(manager.historyStore.summary(c.id), null);
  assert.ok(fs.existsSync(staleSummary));
  const next = await manager.send('claude', { sessionId: c.id, prompt: 'CONTINUE_AFTER_DELETE' });
  const { prompt, opts } = f.sent.at(-1);
  f.finish('claude'); await next.done;
  assert.ok(!opts.sessionId, 'must not request a native resume');
  assert.ok(next.userSeq > remove.at(-1).seq, 'deleted sequence numbers must not be reused');
  assert.match(prompt, /KEEP_THIS_REQUEST/);
  assert.match(prompt, /KEEP_THIS_REPLY/);
  assert.equal(prompt.includes('REMOVE_THIS_REQUEST'), role === 'assistant');
  assert.equal(prompt.includes('REMOVE_THIS_REPLY'), role === 'user');
  assert.doesNotMatch(prompt, /STALE_SUMMARY|STALE_TOOL_REPLAY/);
});

test('message deletion never restores the original version of a revised request', async t => {
  const f = fixture(t);
  const first = await f.manager.send('claude', { prompt: 'KEEP_QUESTION' });
  f.finish('claude', 'success', 'REMOVE_EARLIER_ANSWER'); await first.done;
  const origin = await f.manager.send('claude', { sessionId: first.sessionId, prompt: 'SUPERSEDED_QUESTION' });
  f.finish('claude', 'success', 'SUPERSEDED_ANSWER'); await origin.done;
  const revision = await f.manager.send('claude', { sessionId: first.sessionId, editSeq: origin.userSeq, prompt: 'REVISED_QUESTION' });
  f.finish('claude', 'success', 'KEEP_REVISED_ANSWER'); await revision.done;
  const c = f.manager.get(first.sessionId);
  await assert.rejects(f.manager.deleteMessages(c.id, [origin.userSeq]), /no longer in this conversation/);
  await f.manager.deleteMessages(c.id, [first.userSeq + 1]);
  assert.deepEqual(f.manager.rawRows(c).map(row => [row.role, row.text]),
    [['user', 'KEEP_QUESTION'], ['user', 'REVISED_QUESTION'], ['assistant', 'KEEP_REVISED_ANSWER']]);
  await f.manager.deleteMessages(c.id, [revision.userSeq]);
  const next = await f.manager.send('claude', { sessionId: c.id, prompt: 'Continue' });
  const { prompt } = f.sent.at(-1);
  f.finish('claude'); await next.done;
  assert.match(prompt, /KEEP_REVISED_ANSWER/);
  assert.doesNotMatch(prompt, /SUPERSEDED_|REVISED_QUESTION|REMOVE_EARLIER_ANSWER/);
});

test('message deletion excludes old dialogue and summaries from the next Markdown handoff', async t => {
  const f = fixture(t);
  const c = f.manager.create('claude', null, 'REMOVE_REQUEST');
  c.titleSource = 'model';
  const removedUser = f.manager.append(c, { role: 'user', text: 'REMOVE_REQUEST' });
  const removedReply = f.manager.append(c, { role: 'assistant', text: 'REMOVE_RESPONSE' });
  f.manager.append(c, { role: 'user', text: 'KEEP_REQUEST' });
  f.manager.append(c, { role: 'assistant', text: 'KEEP_RESPONSE' });
  const oldSummary = path.join(f.root, 'old-summary.md');
  fs.writeFileSync(oldSummary, 'Previous summary: REMOVE_REQUEST and REMOVE_RESPONSE');
  f.manager.append(c, { role: 'notice', text: 'Context compacted: summary saved', file: oldSummary });
  await f.manager.deleteMessages(c.id, [removedUser.seq, removedReply.seq]);
  const switching = f.manager.switchEngine(c.id, 'kimi', 'markdown');
  await new Promise(resolve => setImmediate(resolve));
  const handoff = c.handoffs.at(-1), { prompt, opts } = f.sent.at(-1);
  f.finish('kimi'); await switching;
  assert.equal(opts.sessionId, null);
  assert.ok(prompt.includes(handoff.file));
  for (const file of [handoff.file, handoff.fullPath]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /KEEP_REQUEST/);
    assert.match(text, /KEEP_RESPONSE/);
    assert.doesNotMatch(text, /REMOVE_REQUEST|REMOVE_RESPONSE|Previous summary/);
  }
});
test('long history is never silently truncated; restart does not replay an ambiguous request', async t => {
  const f = fixture(t); const first = await f.manager.send('claude', { prompt: 'x'.repeat(25000) }); f.finish('claude');
  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'next' });
  assert.ok(f.sent.at(-1).prompt.includes('x'.repeat(25000)));
  const count = f.sent.length, restarted = f.restart();
  assert.equal(restarted.get(first.sessionId).interrupted, true); assert.equal(f.sent.length, count);
});
test('failed target initialization restores an existing native mapping and preserves the Markdown', async t => {
  const f = fixture(t); const first = await f.manager.send('kimi', { prompt: 'work' }); f.finish('kimi');
  const original = { ...f.manager.get(first.sessionId).segments.kimi };
  await f.manager.send('claude', { sessionId: first.sessionId, prompt: 'review' }); f.finish('claude');
  const switching = f.manager.switchEngine(first.sessionId, 'kimi', 'markdown');
  const rejected = assert.rejects(switching, /target engine[\s\S]*target rejected the handoff/);
  await new Promise(resolve => setImmediate(resolve)); f.finish('kimi', 'error', 'target rejected the handoff'); await rejected;
  const c = f.manager.get(first.sessionId);
  assert.deepEqual(c.segments.kimi, original); assert.equal(c.currentEngine, 'claude');
  assert.equal(c.handoffs[0].status, 'failed'); assert.ok(fs.existsSync(c.handoffs[0].file));
  assert.ok(fs.existsSync(c.handoffs[0].fullPath));
});
test('Markdown handoff rotates a quota-failed target subscription to the next account', async t => {
  const h = subscriptionFixture(t, 'codex');
  const first = await h.manager.send('claude', { prompt: 'Build an experiment' });
  h.finish('claude', 'success', 'Built'); await first.done;
  const switching = h.manager.switchEngine(first.sessionId, 'codex', 'markdown');
  await h.flush();
  const attempts = () => h.sent.filter(item => item.engine === 'codex');
  assert.equal(attempts().length, 1);
  assert.equal(attempts()[0].opts.settings.subscriptionId, 'a');
  assert.match(attempts()[0].prompt, /locally exported Markdown handoff/);
  h.finish('codex', 'error', 'Usage limit reached'); await h.flush();
  assert.equal(attempts().length, 2);
  assert.equal(attempts()[1].opts.settings.subscriptionId, 'b');
  assert.match(attempts()[1].prompt, /locally exported Markdown handoff/);
  assert.doesNotMatch(attempts()[1].prompt, /Build an experiment/);
  h.finish('codex', 'success', 'Acknowledged');
  assert.equal((await switching).engine, 'codex');
  const c = h.manager.get(first.sessionId);
  assert.equal(c.currentEngine, 'codex');
  assert.equal(c.handoffs.at(-1).status, 'complete');
  assert.equal(c.segments.codex.contextSettings.subscriptionId, 'b');
});
test('Markdown handoff reports the final target subscription error after each account fails', async t => {
  const h = subscriptionFixture(t, 'codex');
  const first = await h.manager.send('claude', { prompt: 'Build an experiment' });
  h.finish('claude', 'success', 'Built'); await first.done;
  const switching = h.manager.switchEngine(first.sessionId, 'codex', 'markdown');
  const rejected = assert.rejects(switching, /target engine[\s\S]*Usage limit reached/);
  for (let attempts = 0; attempts < 3; attempts++) {
    await h.flush();
    h.finish('codex', 'error', 'Usage limit reached');
  }
  await rejected;
  assert.deepEqual(h.sent.filter(item => item.engine === 'codex')
    .map(item => item.opts.settings.subscriptionId), ['a', 'b', 'c']);
  const c = h.manager.get(first.sessionId);
  assert.equal(c.currentEngine, 'claude');
  assert.equal(c.handoffs.at(-1).status, 'failed');
});
test('Markdown handoff respects disabled subscription auto-switch', async t => {
  const h = subscriptionFixture(t, 'codex');
  h.setConfig({ subscriptionAutoSwitch: { codex: false } });
  const first = await h.manager.send('claude', { prompt: 'Build an experiment' });
  h.finish('claude', 'success', 'Built'); await first.done;
  const switching = h.manager.switchEngine(first.sessionId, 'codex', 'markdown');
  const rejected = assert.rejects(switching, /target engine[\s\S]*Usage limit reached/);
  await h.flush(); h.finish('codex', 'error', 'Usage limit reached'); await rejected;
  assert.equal(h.sent.filter(item => item.engine === 'codex').length, 1);
  assert.equal(h.manager.get(first.sessionId).currentEngine, 'claude');
});
test('Markdown cancellation never starts the target and torn append recovery keeps the original tail', async t => {
  const f = fixture(t); const first = await f.manager.send('claude', { prompt: 'work' }); f.finish('claude');
  const switching = f.manager.switchEngine(first.sessionId, 'kimi', 'markdown');
  const rejected = assert.rejects(switching, /canceled/);
  await f.manager.command('claude', 'cancel', { sessionId: first.sessionId }); await rejected;
  assert.equal(f.sent.some(s => s.engine === 'kimi'), false);
  const file = path.join(f.root, first.sessionId + '.jsonl'); fs.appendFileSync(file, '{"role":');
  const next = f.restart(); assert.equal(next.get(first.sessionId).interrupted, true);
  assert.ok(fs.readdirSync(f.root).some(name => name.includes('.torn-')));
  assert.equal(next.messages(next.get(first.sessionId)).length, 2);
});
test('shared session lists never inspect or import legacy native histories', async t => {
  const f = fixture(t);
  let reads = 0;
  for (const driver of Object.values(f.drivers)) driver.history = { list: async () => { reads++; throw new Error('Legacy format cannot be decoded'); } };
  assert.deepEqual((await f.manager.list('dsh')).sessions, []);
  const current = f.manager.create('dsh', null, 'Current conversation');
  for (const engine of ENGINES) assert.deepEqual((await f.manager.list(engine)).sessions.map(s => s.id), [current.id]);
  assert.equal(reads, 0);
  assert.deepEqual((await f.restart().list('dsh')).sessions.map(s => s.id), [current.id]);
});

test('a conversation keeps its API model across all engines, other conversations and restarts', async t => {
  const f = fixture(t);
  f.manager.saveSettings('claude', { model: 'api-model-a' });
  const first = await f.manager.send('claude', { prompt: 'Use model A for this task' }); f.finish('claude');
  f.manager.saveSettings('kimi', { model: 'api-model-b' });
  const second = await f.manager.send('kimi', { prompt: 'A separate task uses B' }); f.finish('kimi');
  for (const engine of ENGINES) {
    await f.manager.switchEngine(first.sessionId, engine);
    assert.equal(f.manager.settings(engine, first.sessionId).model, 'api-model-a');
    await f.manager.send(engine, { sessionId: first.sessionId, prompt: 'Continue A' });
    assert.equal(f.sent.at(-1).opts.settings.model, 'api-model-a'); f.finish(engine);
  }
  f.manager.saveSettings('dsh', { sessionId: first.sessionId, model: 'api-model-c' });
  const manager = f.restart();
  for (const engine of ENGINES) assert.equal(manager.settings(engine, first.sessionId).model, 'api-model-c');
  assert.equal(manager.settings('claude', second.sessionId).model, 'api-model-b');
  assert.equal(manager.settings('kimi').model, 'api-model-c', 'The last explicit choice is the new-session default');
  await manager.send('codex', { sessionId: first.sessionId, fork: true, prompt: 'Branch this work' });
  assert.equal(f.sent.at(-1).opts.settings.model, 'api-model-c'); f.finish('codex');
});

test('legacy API model names normalize across engines while subscription model IDs stay exact', async t => {
  const f = fixture(t), alias = 'openai/openai/GPT-6-Astra';
  f.manager.saveSettings('claude', { model: alias });
  const first = await f.manager.send('claude', { prompt: 'Use the configured API route' }); f.finish('claude');
  for (const engine of ENGINES) assert.equal(f.manager.settings(engine, first.sessionId).model, 'gpt-6-astra');
  assert.equal(f.restart().settings('claude', first.sessionId).model, 'gpt-6-astra');
  f.drivers.codex.settings = () => ({ connection: 'subscription', model: alias });
  f.manager.saveSettings('codex', { sessionId: first.sessionId, connection: 'subscription', model: alias });
  assert.equal(f.manager.settings('codex', first.sessionId).model, alias);
  assert.equal(f.manager.settings('claude', first.sessionId).model, 'gpt-6-astra');
});

test('account models and per-engine permissions are retained without copying them to another engine', async t => {
  const f = fixture(t);
  let accountModel = 'account-original';
  f.drivers.codex.settings = () => ({ connection: 'subscription', model: accountModel, permissionMode: 'default' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) accountModel = patch.model; return f.drivers.codex.settings(); };
  f.manager.saveSettings('claude', { model: 'api-original' });
  const first = await f.manager.send('claude', { prompt: 'Shared work' }); f.finish('claude');
  f.manager.saveSettings('claude', { sessionId: first.sessionId, permissionMode: 'plan', thinkingBudget: 'high' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Use the account' }); f.finish('codex');
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'account-picked' });
  accountModel = 'another-conversation';
  assert.equal(f.manager.settings('codex', first.sessionId).model, 'account-picked');
  assert.equal(f.manager.settings('codex', first.sessionId).permissionMode, 'default');
  assert.equal(f.manager.settings('claude', first.sessionId).model, 'api-original');
  assert.equal(f.manager.settings('claude', first.sessionId).permissionMode, 'plan');
  assert.equal(f.manager.settings('claude', first.sessionId).thinkingBudget, 'high');
  assert.equal(f.restart().settings('codex', first.sessionId).model, 'account-picked');
});

test('switching the model parks the native session and returns to its own thread on switch-back', async t => {
  const f = fixture(t);
  let model = 'model-one';
  f.drivers.codex.settings = () => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  const first = await f.manager.send('codex', { prompt: 'Remember the original task' }); f.finish('codex');
  const conversation = f.manager.get(first.sessionId);
  const nativeBefore = conversation.segments.codex.nativeId;
  assert.equal(conversation.segments.codex.contextSettings.model, 'model-one');

  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue on the other model' }); f.finish('codex');
  const switched = f.manager.get(first.sessionId).segments.codex;
  assert.notEqual(switched.nativeId, nativeBefore, 'a different model must not resume the recorded native thread');
  assert.equal(switched.contextSettings.model, 'model-two');
  assert.match(f.sent.at(-1).prompt, /Conversation context[\s\S]*Remember the original task/);
  const parked = Object.values(f.manager.get(first.sessionId).modelSessions);
  assert.equal(parked.length, 1);
  assert.equal(parked[0].nativeId, nativeBefore);

  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-one' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Back on the first model' }); f.finish('codex');
  const resumed = f.manager.get(first.sessionId).segments.codex;
  assert.equal(resumed.nativeId, nativeBefore, 'the return must reuse the native thread recorded on the first model');
  assert.equal(f.sent.at(-1).opts.sessionId, nativeBefore);
  assert.doesNotMatch(f.sent.at(-1).prompt, /Remember the original task/, 'the resumed model must not reopen the history it already recorded');
  assert.match(f.sent.at(-1).prompt, /Continue on the other model/, 'the resumed model receives the turns it missed');
  const parkedNow = Object.values(f.manager.get(first.sessionId).modelSessions);
  assert.equal(parkedNow.length, 1);
  assert.equal(parkedNow[0].nativeId, switched.nativeId, 'the other model is parked for its own return');
});

test('a model change made while a turn runs is deferred to the next message', async t => {
  const f = fixture(t);
  let model = 'model-one';
  f.drivers.codex.settings = id => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  const first = await f.manager.send('codex', { prompt: 'First task' });
  const nativeBefore = f.manager.get(first.sessionId).segments.codex.nativeId || f.sent.at(-1).session.sessionId;
  // The turn is still running; the change is accepted now and applies next.
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  assert.equal(f.sent.at(-1).opts.settings.model, 'model-one', 'the running turn keeps the model it started with');
  f.finish('codex');
  await first.done;
  assert.equal(f.sent.length, 1, 'the deferred change did not start a second turn');
  assert.equal(f.manager.settings('codex', first.sessionId).model, 'model-two');

  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Queued message' });
  f.finish('codex');
  assert.equal(f.sent.at(-1).opts.settings.model, 'model-two', 'the next message uses the updated model');
  const conversation = f.manager.get(first.sessionId);
  assert.notEqual(conversation.segments.codex.nativeId, nativeBefore, 'the new model does not resume the old native thread');
  assert.equal(Object.values(conversation.modelSessions).length, 1, 'the previous model is parked for its own return');

  // A process-level setting still waits for the turn to finish.
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Running again' });
  assert.throws(() => f.manager.saveSettings('codex', { sessionId: first.sessionId, connection: 'subscription' }), /finish or stop/);
  f.finish('codex');
});

for (const engine of ['codex', 'kimi', 'antigravity']) test(`${engine} model choices cross subscription and API connections on the next turn`, async t => {
  const f = fixture(t), nativeSettings = new Map();
  const account = { connection: 'subscription', model: 'account-model', thinkingBudget: 'high' };
  const driver = f.drivers[engine], ensure = driver.ensure;
  driver.settings = id => ({ ...(nativeSettings.get(id) || account) });
  driver.ensure = opts => {
    const session = ensure(opts);
    session.settings = { ...opts.settings };
    nativeSettings.set(session.sessionId, session.settings);
    return session;
  };
  driver.saveSettings = () => { throw new Error('A deferred model choice must not change driver settings'); };
  const first = await f.manager.send(engine, { prompt: 'Remember the original subscription task' });
  const original = f.sent.at(-1), conversation = f.manager.get(first.sessionId);
  const nativeId = conversation.segments[engine].nativeId;
  const selected = f.manager.saveSettings(engine, { sessionId: first.sessionId, model: 'deepseek-flash', connection: 'api', thinkingBudget: '' });
  assert.equal(selected.settings.model, 'deepseek-flash');
  assert.equal(selected.settings.connection, 'api');
  assert.equal(selected.settings.thinkingBudget, '');
  assert.equal(original.opts.settings.model, 'account-model');
  assert.equal(original.opts.settings.connection, 'subscription');
  assert.equal(original.session.running, true);
  assert.equal(conversation.segments[engine].nativeId, nativeId);
  assert.equal(f.sent.length, 1, 'saving the choice does not start another turn');
  assert.throws(() => f.manager.saveSettings(engine, { sessionId: first.sessionId, permissionMode: 'full', model: 'deepseek-flash' }), /finish or stop/);
  assert.throws(() => f.manager.saveSettings(engine, { sessionId: first.sessionId, connection: 'subscription' }), /finish or stop/);
  assert.throws(() => f.manager.saveSettings(engine, { sessionId: first.sessionId, connection: 'invalid', model: 'deepseek-flash' }), /Invalid connection/);
  f.finish(engine, 'success', 'Subscription answer'); await first.done;

  const next = await f.manager.send(engine, { sessionId: first.sessionId, prompt: 'Continue on DeepSeek' });
  const api = f.sent.at(-1);
  assert.equal(api.opts.settings.connection, 'api');
  assert.equal(api.opts.settings.model, 'deepseek-flash');
  assert.notEqual(api.session.sessionId, nativeId, 'a different connection uses its own native thread');
  assert.match(api.prompt, /Remember the original subscription task/);
  assert.match(api.prompt, /Subscription answer/);
  f.manager.saveSettings(engine, { sessionId: first.sessionId, model: 'account-model', connection: 'subscription', thinkingBudget: 'high' });
  assert.equal(api.opts.settings.connection, 'api');
  assert.equal(api.session.running, true);
  f.finish(engine, 'success', 'DeepSeek answer'); await next.done;

  const last = await f.manager.send(engine, { sessionId: first.sessionId, prompt: 'Back on the account' });
  assert.equal(f.sent.at(-1).opts.settings.connection, 'subscription');
  assert.equal(f.sent.at(-1).opts.settings.model, 'account-model');
  assert.equal(f.sent.at(-1).opts.settings.thinkingBudget, 'high');
  assert.match(f.sent.at(-1).prompt, /DeepSeek answer/);
  f.finish(engine); await last.done;
  assert.equal(f.restart().settings(engine, first.sessionId).connection, 'subscription');
});

test('recovering a running subscription turn preserves a deferred API model selection', async t => {
  const f = fixture(t);
  f.drivers.codex.settings = () => ({ connection: 'subscription', model: 'account-model', thinkingBudget: 'high' });
  const first = await f.manager.send('codex', { prompt: 'Original task' });
  f.finish('codex'); await first.done;
  const run = await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue the task' });
  assert.ok(f.sent.at(-1).opts.sessionId, 'the turn attempts to resume the native thread');
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'deepseek-flash', connection: 'api', thinkingBudget: '' });
  f.finish('codex', 'error', 'thread native-fixture not found');
  await f.flush();
  assert.equal(f.sent.length, 3, 'the missing native thread is recovered in the same turn');
  assert.equal(f.sent.at(-1).opts.settings.connection, 'subscription');
  assert.equal(f.sent.at(-1).opts.settings.model, 'account-model');
  const selected = f.manager.settings('codex', first.sessionId);
  assert.equal(selected.connection, 'api');
  assert.equal(selected.model, 'deepseek-flash');
  assert.equal(selected.thinkingBudget, '');
  f.finish('codex', 'success', 'Recovered subscription answer'); await run.done;
  const next = await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Next message on DeepSeek' });
  assert.equal(f.sent.at(-1).opts.settings.connection, 'api');
  assert.equal(f.sent.at(-1).opts.settings.model, 'deepseek-flash');
  assert.match(f.sent.at(-1).prompt, /Recovered subscription answer/);
  f.finish('codex'); await next.done;
});

test('Codex Fast mode stays in its conversation, survives reload, and changes only the next turn', async t => {
  const f = subscriptionFixture(t);
  f.drivers.codex.saveSettings = () => { throw new Error('Fast mode must not change global settings'); };
  const first = await f.manager.send('codex', { prompt: 'First task', fastMode: true });
  const nativeId = f.manager.get(first.sessionId).segments.codex.nativeId;
  assert.equal(f.sent[0].opts.settings.fastMode, true);
  const second = f.manager.create('codex');
  assert.notEqual(f.manager.settings('codex', second.id).fastMode, true);
  f.manager.saveSettings('codex', { sessionId: first.sessionId, fastMode: false });
  assert.equal(f.sent[0].opts.settings.fastMode, true, 'the running request stays pinned');
  f.finish('codex'); await first.done;
  const next = await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Use standard speed' });
  assert.equal(f.sent.at(-1).opts.settings.fastMode, false);
  assert.equal(f.sent.at(-1).opts.sessionId, nativeId, 'a speed change retains the native thread');
  f.finish('codex'); await next.done;
  f.manager.saveSettings('codex', { sessionId: first.sessionId, fastMode: true });
  const restored = f.restart();
  assert.equal(restored.settings('codex', first.sessionId).fastMode, true);
  assert.notEqual(restored.settings('codex', second.id).fastMode, true);
  assert.notEqual(restored.settings('kimi', first.sessionId).fastMode, true);
  assert.throws(() => restored.saveSettings('kimi', { sessionId: first.sessionId, fastMode: true }), /Codex conversation/);
  assert.throws(() => restored.saveSettings('codex', { sessionId: first.sessionId, fastMode: 'true' }), /Codex conversation/);
});

test('saving the same model keeps the native session instead of replaying history', async t => {
  const f = fixture(t);
  f.drivers.codex.settings = () => ({ model: 'model-one', connection: 'api' });
  const first = await f.manager.send('codex', { prompt: 'Keep this thread' }); f.finish('codex');
  const nativeBefore = f.manager.get(first.sessionId).segments.codex.nativeId;
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-one', thinkingBudget: 'high' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' }); f.finish('codex');
  assert.equal(f.manager.get(first.sessionId).segments.codex.nativeId, nativeBefore);
  assert.equal(f.sent.at(-1).opts.sessionId, nativeBefore);
  assert.equal(f.manager.get(first.sessionId).retiredSegments, undefined);
});

test('parked model sessions are capped and the least recently used one retires', async t => {
  const f = fixture(t);
  let model = 'model-1';
  f.drivers.codex.settings = () => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  const first = await f.manager.send('codex', { prompt: 'Start' }); f.finish('codex');
  for (const next of ['model-2', 'model-3', 'model-4', 'model-5', 'model-6']) {
    f.manager.saveSettings('codex', { sessionId: first.sessionId, model: next });
    await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Turn on ' + next }); f.finish('codex');
  }
  const conversation = f.manager.get(first.sessionId);
  assert.equal(Object.keys(conversation.modelSessions).length, 4, 'only four parked sessions are kept');
  assert.equal(Object.values(conversation.modelSessions).filter(segment => segment.nativeId === conversation.segments.codex.nativeId).length, 0);
  const retired = (conversation.retiredSegments || []).filter(segment => segment.retiredReason === 'capacity');
  assert.ok(retired.length >= 1);
  assert.equal(retired[0].nativeId, 'codex-1', 'the least recently used parked session retires first');
});

test('a fork never aliases the parked native sessions of its source', async t => {
  const f = fixture(t);
  let model = 'model-one';
  f.drivers.codex.settings = () => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  const first = await f.manager.send('codex', { prompt: 'Work' }); f.finish('codex');
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' }); f.finish('codex');
  const parkedNative = Object.values(f.manager.get(first.sessionId).modelSessions)[0].nativeId;
  const forked = f.manager.fork('codex', { sessionId: first.sessionId, title: 'Branch' });
  assert.deepEqual(forked.modelSessions, {});
  f.manager.saveSettings('codex', { sessionId: forked.id, model: 'model-one' });
  const run = await f.manager.send('codex', { sessionId: forked.id, prompt: 'Independent branch work' });
  assert.notEqual(f.sent.at(-1).opts.sessionId, parkedNative);
  assert.match(f.sent.at(-1).prompt, /Work|Continue/);
  assert.equal(Object.values(f.manager.get(first.sessionId).modelSessions)[0].nativeId, parkedNative);
  f.finish('codex'); await run.done;
});

for (const engine of ['codex', 'grok', 'kimi', 'dsh', 'antigravity']) test(engine + ' unified fork creates a distinct native thread and binds child tools before continuing', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ ...options, config: {}, close() {} }) });
  t.after(() => h.manager.closeGoalTools());
  h.drivers[engine].nativeAutoCompaction = true;
  const first = await h.manager.send(engine, { prompt: 'SOURCE_REQUEST' });
  h.finish(engine); await first.done;
  const source = h.manager.get(first.sessionId), sourceId = source.segments[engine].nativeId;
  h.manager.append(source, { role: 'tool', text: 'LARGE_NATIVE_HISTORY_'.repeat(50000) });
  source.segments[engine].cursor = source.seq;
  h.manager.save(source);
  let forkOptions;
  h.drivers[engine].forkNative = async options => { forkOptions = options; return { nativeId: engine + '-independent-native' }; };
  const created = await h.manager.command(engine, 'fork-session', { sessionId: source.id });
  const child = h.manager.get(created.sessionId);
  assert.equal(child.segments[engine].nativeId, engine + '-independent-native');
  assert.equal(forkOptions.sessionId, sourceId);
  assert.equal(forkOptions.sourceConversationId, source.id);
  assert.equal(forkOptions.conversationId, child.id);
  assert.equal(forkOptions.goalBridge, h.manager.goalBridges.get(child.id));
  assert.equal(forkOptions.sourceGoalBridge, h.manager.goalBridges.get(source.id));
  assert.notEqual(forkOptions.goalBridge, forkOptions.sourceGoalBridge);
  const parentTurn = await h.manager.send(engine, { sessionId: source.id, prompt: 'LATER_PARENT_REQUEST' });
  h.finish(engine); await parentTurn.done;
  const manager = h.restart();
  const run = await manager.send(engine, { sessionId: child.id, prompt: 'CONTINUE_BRANCH' });
  assert.equal(h.sent.at(-1).opts.sessionId, engine + '-independent-native');
  assert.doesNotMatch(h.sent.at(-1).prompt, /LARGE_NATIVE_HISTORY_|SOURCE_REQUEST|LATER_PARENT_REQUEST|compact working context/);
  assert.doesNotMatch(JSON.stringify(manager.messages(manager.get(child.id))), /LATER_PARENT_REQUEST/);
  h.finish(engine); await run.done;
});

test('a deferred Claude native fork survives restart without replaying oversized shared history', async t => {
  const h = fixture(t);
  h.drivers.claude.nativeAutoCompaction = true;
  const first = await h.manager.send('claude', { prompt: 'SOURCE_REQUEST' });
  h.finish('claude'); await first.done;
  const source = h.manager.get(first.sessionId);
  h.manager.append(source, { role: 'tool', text: 'LARGE_NATIVE_HISTORY_'.repeat(50000) });
  source.segments.claude.cursor = source.seq;
  h.manager.save(source);
  h.drivers.claude.forkNative = async options => {
    fs.mkdirSync(path.dirname(options.snapshotFile), { recursive: true });
    fs.writeFileSync(options.snapshotFile, '{"source":"frozen native prefix"}\n');
    return { pendingNativeFork: { sessionId: options.sessionId } };
  };
  const created = await h.manager.command('claude', 'fork-session', { sessionId: source.id });
  const ensure = h.drivers.claude.ensure;
  h.drivers.claude.ensure = opts => {
    const session = ensure(opts);
    if (opts.fork) session.sessionId = 'claude-independent-native';
    return session;
  };
  const manager = h.restart(), child = manager.get(created.sessionId);
  const run = await manager.send('claude', { sessionId: child.id, prompt: 'CONTINUE_BRANCH' });
  assert.equal(h.sent.at(-1).opts.fork, true);
  assert.equal(h.sent.at(-1).opts.resumeFile, manager.forkSnapshotFile(child));
  assert.doesNotMatch(h.sent.at(-1).prompt, /LARGE_NATIVE_HISTORY_|SOURCE_REQUEST|compact working context/);
  assert.equal(child.nativeFork, undefined);
  assert.equal(child.segments.claude.nativeId, 'claude-independent-native');
  h.finish('claude'); await run.done;
  await manager.deleteConversation(child.id);
  assert.equal(fs.existsSync(manager.forkSnapshotFile(child)), false);
});

test('canceling native fork preparation preserves the source and stops the owned fork process', async t => {
  const h = fixture(t), first = await h.manager.send('grok', { prompt: 'SOURCE_REQUEST' });
  h.finish('grok'); await first.done;
  const source = h.manager.get(first.sessionId), before = JSON.stringify(source);
  let finishFork, killed = false;
  h.drivers.grok.forkNative = async options => {
    options.registerSession({ kill() { killed = true; finishFork({ nativeId: 'unused-fork' }); } });
    return new Promise(resolve => { finishFork = resolve; });
  };
  const pending = h.manager.command('grok', 'fork-session', { sessionId: source.id });
  const rejected = assert.rejects(pending, /Fork canceled/);
  await h.flush();
  const child = [...h.manager.items.values()].find(c => c.id !== source.id);
  assert.equal((await h.manager.cancel({ sessionId: child.id })).ok, true);
  await rejected;
  assert.equal(killed, true);
  assert.equal(JSON.stringify(source), before);
  assert.deepEqual(child.segments, {});
});

test('an expired parked session is retired instead of resumed', async t => {
  const f = fixture(t);
  let model = 'model-one';
  f.drivers.codex.settings = () => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  const first = await f.manager.send('codex', { prompt: 'Start' }); f.finish('codex');
  const conversation = f.manager.get(first.sessionId);
  const nativeOne = conversation.segments.codex.nativeId;
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Continue' }); f.finish('codex');
  const parked = Object.values(conversation.modelSessions)[0];
  parked.lastUsedAt = Date.now() - 31 * 60 * 1000;
  f.manager.save(conversation);
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-one' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Back again' }); f.finish('codex');
  assert.notEqual(f.manager.get(first.sessionId).segments.codex.nativeId, nativeOne, 'a cold session must not be resumed');
  assert.ok((f.manager.get(first.sessionId).retiredSegments || []).some(segment => segment.retiredReason === 'expired'));
  assert.match(f.sent.at(-1).prompt, /Conversation context/);
});

test('an Antigravity subscription cascade survives the parked-session TTL', async t => {
  const f = fixture(t);
  let model = 'gemini-4-neon';
  f.drivers.antigravity.settings = () => ({ model, connection: 'subscription' });
  f.drivers.antigravity.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.antigravity.settings(); };
  const first = await f.manager.send('antigravity', { prompt: 'Start' }); f.finish('antigravity');
  const conversation = f.manager.get(first.sessionId), nativeOne = conversation.segments.antigravity.nativeId;
  f.manager.saveSettings('antigravity', { sessionId: first.sessionId, model: 'gemini-4-neon-high' });
  await f.manager.send('antigravity', { sessionId: first.sessionId, prompt: 'Second' }); f.finish('antigravity');
  Object.values(conversation.modelSessions)[0].lastUsedAt = Date.now() - 48 * 60 * 60 * 1000;
  f.manager.save(conversation);
  f.manager.saveSettings('antigravity', { sessionId: first.sessionId, model: 'gemini-4-neon' });
  await f.manager.send('antigravity', { sessionId: first.sessionId, prompt: 'Back' }); f.finish('antigravity');
  assert.equal(f.manager.get(first.sessionId).segments.antigravity.nativeId, nativeOne,
    'the durable Antigravity cascade is resumed instead of replayed');
  assert.equal((f.manager.get(first.sessionId).retiredSegments || []).some(segment => segment.retiredReason === 'expired'), false);
});

test('the configured TTL and session limit govern parking', async t => {
  const f = fixture(t);
  let model = 'model-one';
  f.drivers.codex.settings = () => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  f.setConfig({ conversations: { sessionTtlMinutes: 1, sessionLimit: 4 } });
  const first = await f.manager.send('codex', { prompt: 'Start' }); f.finish('codex');
  const conversation = f.manager.get(first.sessionId);
  const nativeOne = conversation.segments.codex.nativeId;

  // A one-minute TTL: a fresh park still resumes, so cap the age just past it.
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Second' }); f.finish('codex');
  Object.values(conversation.modelSessions)[0].lastUsedAt = Date.now() - 61 * 1000;
  f.manager.save(conversation);
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-one' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Back' }); f.finish('codex');
  assert.ok((conversation.retiredSegments || []).some(segment => segment.retiredReason === 'expired'));

  // A limit of one: parking another model retires the least recently used.
  f.setConfig({ conversations: { sessionTtlMinutes: 1, sessionLimit: 1 } });
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Third' }); f.finish('codex');
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-three' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Fourth' }); f.finish('codex');
  assert.equal(Object.keys(f.manager.get(first.sessionId).modelSessions).length, 1);
});

test('a long absence resumes its own thread with a summary bridge instead of the full history', async t => {
  const summaries = [];
  const f = fixture(t, { summarize: { available: () => true, run: async options => { summaries.push(options); return { text: 'BRIDGE_SUMMARY: keep the parser table in sync.' }; } } });
  let model = 'model-one';
  f.drivers.codex.settings = () => ({ model, connection: 'api' });
  f.drivers.codex.saveSettings = patch => { if (patch.model) model = patch.model; return f.drivers.codex.settings(); };
  const first = await f.manager.send('codex', { prompt: 'Start on model one' }); f.finish('codex');
  const conversation = f.manager.get(first.sessionId), nativeOne = conversation.segments.codex.nativeId;
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-two' });
  f.manager.append(conversation, { role: 'user', text: 'ABSENT_DETAIL ' + 'y'.repeat(6000) });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Work on model two' }); f.finish('codex');
  f.manager.saveSettings('codex', { sessionId: first.sessionId, model: 'model-one' });
  await f.manager.send('codex', { sessionId: first.sessionId, prompt: 'Resume' }); f.finish('codex');
  assert.equal(f.sent.at(-1).opts.sessionId, nativeOne, 'the model-one thread is resumed, not replaced');
  assert.match(f.sent.at(-1).prompt, /BRIDGE_SUMMARY/);
  assert.doesNotMatch(f.sent.at(-1).prompt, /ABSENT_DETAIL/, 'the long absence is summarized instead of replayed verbatim');
  assert.equal(summaries.length, 1);
  const afterResume = f.manager.get(first.sessionId).segments.codex;
  assert.equal(afterResume.bridgeFile, undefined, 'the bridge is cleared once the thread catches up');
  assert.equal(afterResume.bridgeToSeq, undefined);
});

test('Kimi account selections stay in their conversation when the new-session default returns to API', async t => {
  const { kimiConnectionSettings, updateKimiConnectionSettings } = require('../src/engines/kimi-session');
  const f = fixture(t), config = { kimi: { connection: 'subscription', subscriptionModel: 'kimi-code/first', apiModel: 'api-model' }, kimiSessionConnections: {} };
  const ensure = f.drivers.kimi.ensure;
  f.drivers.kimi.settings = id => kimiConnectionSettings(config, id);
  f.drivers.kimi.saveSettings = patch => { config.kimi = updateKimiConnectionSettings(config, patch); return kimiConnectionSettings(config, patch.sessionId); };
  f.drivers.kimi.ensure = opts => {
    const session = ensure(opts); config.kimiSessionConnections[session.sessionId] = opts.settings.connection; return session;
  };
  const original = await f.manager.send('kimi', { prompt: 'Research using my account' }); f.finish('kimi');
  f.manager.saveSettings('kimi', { sessionId: original.sessionId, model: 'kimi-code/picked' });
  config.kimi = updateKimiConnectionSettings(config, { connection: 'api', model: 'api-model' });
  const second = await f.manager.send('kimi', { prompt: 'Separate work through the API' }); f.finish('kimi');
  await f.manager.switchEngine(original.sessionId, 'claude');
  assert.equal(f.manager.settings('claude', original.sessionId).model, 'fixture');
  await f.manager.switchEngine(original.sessionId, 'kimi');
  assert.equal(f.manager.settings('kimi', original.sessionId).connection, 'subscription');
  assert.equal(f.manager.settings('kimi', original.sessionId).model, 'kimi-code/picked');
  assert.equal(f.restart().settings('kimi', second.sessionId).connection, 'api');
  assert.equal(f.manager.settings('kimi', second.sessionId).model, 'api-model');
});

test('picking an API route model in a subscription conversation switches connection on a fresh native session', async t => {
  const { kimiConnectionSettings, updateKimiConnectionSettings } = require('../src/engines/kimi-session');
  const f = fixture(t), config = { kimi: { connection: 'subscription', subscriptionModel: 'kimi-code/first', apiModel: 'api-model' }, kimiSessionConnections: {} };
  const ensure = f.drivers.kimi.ensure;
  f.drivers.kimi.settings = id => kimiConnectionSettings(config, id);
  f.drivers.kimi.saveSettings = patch => { config.kimi = updateKimiConnectionSettings(config, patch); return kimiConnectionSettings(config, patch.sessionId); };
  f.drivers.kimi.ensure = opts => {
    const session = ensure(opts); config.kimiSessionConnections[session.sessionId] = opts.settings.connection; return session;
  };
  const first = await f.manager.send('kimi', { prompt: 'Account turn' }); f.finish('kimi');
  const nativeBefore = f.manager.get(first.sessionId).segments.kimi.nativeId;
  f.manager.saveSettings('kimi', { sessionId: first.sessionId, connection: 'api', model: 'kimi-k2.5' });
  assert.equal(f.manager.settings('kimi', first.sessionId).connection, 'api');
  assert.equal(f.manager.settings('kimi', first.sessionId).model, 'kimi-k2.5');
  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'API turn' });
  const segment = f.manager.get(first.sessionId).segments.kimi;
  assert.notEqual(segment.nativeId, nativeBefore);
  assert.equal(config.kimiSessionConnections[segment.nativeId], 'api');
  assert.match(f.sent.at(-1).prompt, /Conversation context[\s\S]*Account turn/);
  f.finish('kimi');
  f.manager.saveSettings('kimi', { sessionId: first.sessionId, connection: 'subscription', model: 'kimi-code/first' });
  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'Back on account' });
  const back = f.manager.get(first.sessionId).segments.kimi;
  assert.notEqual(back.nativeId, segment.nativeId);
  assert.equal(config.kimiSessionConnections[back.nativeId], 'subscription');
  f.finish('kimi');
});

test('archived conversations cannot be loaded back into the chat surface', async t => {
  const f = fixture(t);
  const run = await f.manager.send('kimi', { prompt: 'One' }); f.finish('kimi');
  assert.equal(f.manager.load('kimi', run.sessionId).ok, true);
  await f.manager.command('kimi', 'archive-session', { id: run.sessionId, archived: true });
  const res = f.manager.load('kimi', run.sessionId);
  assert.equal(res.ok, false); assert.match(res.error, /archived/);
  await f.manager.command('kimi', 'archive-session', { id: run.sessionId, archived: false });
  assert.equal(f.manager.load('kimi', run.sessionId).ok, true);
});

test('compact summarizes once, defers the fresh native session, and re-fires on later context overflow', async t => {
  const f = fixture(t);
  const waitFor = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setImmediate(r)); };
  const first = await f.manager.send('kimi', { prompt: 'Long work' }); f.finish('kimi');
  const nativeBefore = f.manager.get(first.sessionId).segments.kimi.nativeId;
  const compacting = f.manager.command('kimi', 'compact', { sessionId: first.sessionId });
  await waitFor(() => /compact working context/.test(f.sent.at(-1)?.prompt || ''));
  assert.equal(f.sent.at(-1).opts.sessionId, null);
  f.finish('kimi', 'success', '## Summary Long work in progress');
  const res = await compacting;
  assert.equal(res.ok, true);
  const c = f.manager.get(first.sessionId);
  assert.equal(c.segments.kimi.nativeId, undefined);
  assert.equal(c.segments.kimi.cursor, c.seq);
  assert.ok(c.retiredSegments.some(s => s.nativeId === nativeBefore));
  assert.ok(f.manager.messages(c).some(m => m.role === 'notice' && /Context compacted/.test(m.text)));

  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'continue' });
  assert.match(f.sent.at(-1).prompt, /Summary Long work in progress/);
  f.finish('kimi', 'error', 'Request failed: context_length_exceeded, maximum context length reached');
  await waitFor(() => /compact working context/.test(f.sent.at(-1)?.prompt || ''));
  f.finish('kimi', 'success', '## Summary shrunk');
  await waitFor(() => f.manager.messages(f.manager.get(first.sessionId)).some(m => m.role === 'notice' && /compacted automatically/.test(m.text)));
  assert.ok(f.manager.messages(f.manager.get(first.sessionId)).some(m => m.role === 'notice' && /compacted automatically/.test(m.text)));
  await f.flush();
  assert.match(f.sent.at(-1).prompt, /Continue the unfinished user task/);
  f.finish('kimi');

  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'again' }); f.finish('kimi');
  await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'again2' });
  f.finish('kimi', 'error', 'context_length_exceeded');
  await waitFor(() => /compact working context/.test(f.sent.at(-1)?.prompt || ''));
  f.finish('kimi', 'success', '## Summary again');
  await waitFor(() => f.manager.messages(f.manager.get(first.sessionId)).filter(m => m.role === 'notice' && /compacted automatically/.test(m.text)).length === 2);
  assert.equal(f.manager.messages(f.manager.get(first.sessionId)).filter(m => m.role === 'notice' && /compacted automatically/.test(m.text)).length, 2);
  await f.flush(); f.finish('kimi');
});

test('portable compaction retains recent interactions exactly across restart and subsequent compaction', async context => {
  const logs = [], statuses = [];
  const harness = fixture(context, { log: value => logs.push(value), onStatus: value => statuses.push(value) });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'OLD_TASK_MARKER' });
  manager.append(conversation, { role: 'assistant', text: 'Old result' });
  manager.append(conversation, { role: 'user', text: 'RECENT_TASK_MARKER', attachments: [{ path: 'recent.csv' }] });
  manager.append(conversation, { role: 'tool', text: 'EXACT_TOOL_RESULT_中文😀' });
  manager.append(conversation, { role: 'assistant', text: 'EXACT_RECENT_ANSWER' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /OLD_TASK_MARKER/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /RECENT_TASK_MARKER|EXACT_TOOL_RESULT/);
  const session = harness.sent.at(-1).session;
  manager.capture('kimi', { type: 'stream_event', runId: session.gen, event: { delta: { type: 'thinking_delta', thinking: 'Working' } } });
  manager.capture('kimi', { type: 'gui:usage', runId: session.gen, usage: { input_tokens: 100, cache_read_input_tokens: 80, output_tokens: 10 } });
  harness.finish('kimi', 'success', 'SUMMARY_OF_OLD_TASK');
  const compacted = await pending;
  const markdown = fs.readFileSync(compacted.file, 'utf8');
  assert.match(markdown, /SUMMARY_OF_OLD_TASK/);
  assert.match(markdown, /Pinned first user request/);
  assert.match(markdown, /OLD_TASK_MARKER/);
  assert.match(markdown, /RECENT_TASK_MARKER/);
  assert.match(markdown, /EXACT_TOOL_RESULT_中文😀/);
  assert.match(markdown, /recent.csv/);
  const blocks = await manager.command('kimi', 'context-blocks', { sessionId: conversation.id });
  assert.equal(blocks.blocks[0].firstUserSeq, 1);
  assert.equal(blocks.blocks[0].firstUserPinned, true);
  const compactEvents = await manager.command('kimi', 'context-events', { sessionId: conversation.id });
  const compactEvent = compactEvents.events.find(event => event.kind === 'compact');
  assert.equal(compactEvent.source, 'compaction');
  assert.ok(Number.isFinite(compactEvent.deltaTokens));
  assert.equal(conversation.lastCompaction.reason, 'manual-native-unavailable');
  assert.equal(conversation.lastCompaction.requests, 1);
  assert.equal(conversation.lastCompaction.boundary, 5);
  assert.ok(conversation.lastCompaction.retainedChars > 0);
  assert.ok(conversation.lastCompaction.chunks[0].firstDeltaMs >= 0);
  assert.equal(conversation.lastCompaction.chunks[0].usage.cache_read_input_tokens, 80);
  assert.ok(statuses.some(value => value.compaction?.chunk === 1 && value.compaction.stage === 'summarizing'));
  assert.ok(statuses.some(value => value.compaction?.completedChunks === 0 && value.compaction.totalChunks === 1));
  assert.ok(statuses.some(value => value.compaction?.completedChunks === 1 && value.compaction.totalChunks === 1));
  assert.ok(statuses.filter(value => value.compaction).every(value => Number.isSafeInteger(value.compaction.startedAt) && value.compaction.elapsedMs >= 0));
  assert.ok(statuses.some(value => value.compaction?.stage === 'saving'));
  assert.ok(logs.some(value => value.includes('context compaction metrics:')));
  assert.ok(logs.every(value => !/EXACT_TOOL_RESULT|RECENT_TASK_MARKER|SUMMARY_OF_OLD_TASK/.test(value)));
  const restored = harness.restart(), restoredConversation = restored.get(conversation.id);
  assert.match(restored.context(restoredConversation, 'kimi'), /EXACT_RECENT_ANSWER/);
  assert.equal(restoredConversation.lastCompaction.requests, 1);
  const again = restored.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /SUMMARY_OF_OLD_TASK/);
  assert.match(harness.sent.at(-1).prompt, /RECENT_TASK_MARKER/);
  harness.finish('kimi', 'success', 'Second summary');
  const second = await again;
  assert.match(fs.readFileSync(second.file, 'utf8'), /Pinned first user request[\s\S]*OLD_TASK_MARKER/);
});

test('portable summary enforces a bounded output without replacing context on failure', async context => {
  const harness = fixture(context);
  const manager = harness.manager, conversation = manager.create('dsh');
  manager.append(conversation, { role: 'user', text: 'Task' });
  const pending = manager.compact(conversation.id);
  const rejected = assert.rejects(pending, /summary is too large/);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /under 2000 characters/);
  for (let attempt = 0; attempt < 4; attempt++) {
    harness.finish('dsh', 'success', 'x'.repeat(12001));
    await harness.flush();
  }
  await rejected;
  assert.equal(manager.rows(conversation).some(row => row.file), false);
  assert.equal(conversation.lastCompaction.outcome, 'failed');
  assert.equal(conversation.lastCompaction.chunks[0].outputChars, 12001);
  assert.equal(conversation.lastCompaction.requests, 4);
});

test('an oversized portable summary is shortened without losing the processed history', async context => {
  const harness = fixture(context), manager = harness.manager, conversation = manager.create('codex');
  manager.append(conversation, { role: 'user', text: 'TASK_TO_PRESERVE' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  harness.finish('codex', 'success', 'TASK_TO_PRESERVE ' + 'x'.repeat(12000));
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /TASK_TO_PRESERVE/);
  assert.match(harness.sent.at(-1).prompt, /previous answer was too long/);
  harness.finish('codex', 'success', 'Short summary preserving TASK_TO_PRESERVE');
  const result = await pending;
  assert.match(fs.readFileSync(result.file, 'utf8'), /TASK_TO_PRESERVE/);
  assert.equal(conversation.lastCompaction.requests, 2);
});

test('portable compaction takes only the Codex final answer, not streamed commentary', async context => {
  const harness = fixture(context), manager = harness.manager, conversation = manager.create('codex');
  manager.append(conversation, { role: 'user', text: 'Task' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  const session = harness.sent.at(-1).session;
  manager.capture('codex', { type: 'stream_event', runId: session.gen,
    event: { delta: { type: 'text_delta', text: 'COMMENTARY '.repeat(2000) } } });
  session.running = false;
  manager.capture('codex', { type: 'result', subtype: 'success', runId: session.gen,
    result: 'FINAL_SUMMARY', outputBlocks: [{ phase: 'commentary', text: 'COMMENTARY '.repeat(2000) }, { phase: 'final_answer', text: 'FINAL_SUMMARY' }] });
  const result = await pending;
  const summary = fs.readFileSync(result.file, 'utf8');
  assert.match(summary, /FINAL_SUMMARY/);
  assert.doesNotMatch(summary, /COMMENTARY/);
});

test('Codex edit forks at the persisted native boundary without replay or compaction', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Earlier task' });
  harness.finish('codex'); await first.done;
  const conversation = manager.get(first.sessionId);
  manager.append(conversation, { role: 'tool', text: 'OLD_LARGE_TOOL '.repeat(50000) });
  conversation.segments.codex.cursor = conversation.seq;
  harness.drivers.codex.nativeCompaction = true;
  const original = await manager.send('codex', { sessionId: conversation.id, prompt: 'ORIGINAL_TASK' });
  manager.capture('codex', { type: 'system', subtype: 'init', runId: harness.sent.at(-1).session.gen,
    session_id: conversation.segments.codex.nativeId, editBaseTurnId: 'prior-turn' });
  harness.finish('codex'); await original.done;
  const nativeId = conversation.segments.codex.nativeId;
  const restarted = harness.restart();
  const revised = await restarted.send('codex', { sessionId: conversation.id, editSeq: original.userSeq, prompt: 'REVISED_TASK' });
  const sent = harness.sent.at(-1);
  assert.equal(sent.opts.sessionId, nativeId);
  assert.equal(sent.opts.fork, true);
  assert.equal(sent.opts.lastTurnId, 'prior-turn');
  assert.match(sent.prompt, /REVISED_TASK/);
  assert.doesNotMatch(sent.prompt, /OLD_LARGE_TOOL|ORIGINAL_TASK|compact working context/);
  assert.equal(harness.sent.length, 3);
  harness.finish('codex'); await revised.done;
});

for (const engine of ['claude', 'grok', 'kimi', 'dsh']) test(engine + ' native edit survives restart and avoids oversized shared-history replay', async t => {
  const h = fixture(t), manager = h.manager;
  h.drivers[engine].nativeEditing = true;
  h.drivers[engine].nativeAutoCompaction = true;
  const first = await manager.send(engine, { prompt: 'Earlier request' });
  h.finish(engine); await first.done;
  const c = manager.get(first.sessionId);
  manager.append(c, { role: 'tool', text: 'LARGE_PRIOR_OUTPUT_'.repeat(50000) });
  c.segments[engine].cursor = c.seq;
  const original = await manager.send(engine, { sessionId: c.id, prompt: 'ORIGINAL_REQUEST' });
  h.finish(engine); await original.done;
  const sourceId = c.segments[engine].nativeId;
  const boundary = engine === 'kimi' ? { undoCount: 1, undoDigest: 'a'.repeat(64) }
    : engine === 'dsh' ? { atSeq: 15 } : engine === 'grok' ? { targetPromptIndex: 0 } : {
    resumeSessionAt: '12345678-1234-4234-8234-123456789abc', resumeDropsTurn: '23456789-1234-4234-8234-123456789abc',
  };
  const ensure = h.drivers[engine].ensure;
  h.drivers[engine].ensure = opts => Object.assign(ensure(opts), { editBoundary: async prompt => {
    assert.equal(prompt, 'ORIGINAL_REQUEST'); return boundary;
  } });
  const restarted = h.restart();
  const revised = await restarted.send(engine, { sessionId: c.id, editSeq: original.userSeq, prompt: 'REVISED_REQUEST' });
  const sent = h.sent.at(-1);
  assert.equal(sent.opts.sessionId, sourceId);
  assert.equal(sent.opts.fork, true);
  for (const [key, value] of Object.entries(boundary)) assert.equal(sent.opts[key], value);
  assert.doesNotMatch(sent.prompt, /LARGE_PRIOR_OUTPUT_|ORIGINAL_REQUEST|compact working context/);
  assert.equal(h.sent.length, 3);
  h.finish(engine); await revised.done;
});

for (const engine of ['claude', 'grok', 'kimi', 'dsh']) test(engine + ' cancelling native boundary lookup preserves the original conversation', async t => {
  const h = fixture(t), original = await h.manager.send(engine, { prompt: 'ORIGINAL_REQUEST' });
  h.finish(engine); await original.done;
  const c = h.manager.get(original.sessionId), before = h.manager.messages(c);
  h.drivers[engine].nativeEditing = true;
  let resolve;
  const ensure = h.drivers[engine].ensure;
  h.drivers[engine].ensure = opts => Object.assign(ensure(opts), {
    editBoundary: () => new Promise(done => { resolve = done; }), kill: () => resolve(null),
  });
  const pending = h.manager.send(engine, { sessionId: c.id, editSeq: original.userSeq, prompt: 'REVISED_REQUEST' });
  const rejected = assert.rejects(pending, /Edit canceled/);
  await h.flush();
  await h.manager.cancel({ sessionId: c.id });
  await rejected;
  assert.deepEqual(h.manager.messages(c), before);
  assert.equal(h.sent.length, 1);
  assert.equal(h.manager.busy(c.id), false);
});

test('Codex native edit boundary lookup awaits asynchronous session creation', async t => {
  const h = fixture(t), original = await h.manager.send('codex', { prompt: 'ORIGINAL_REQUEST' });
  h.finish('codex'); await original.done;
  h.drivers.codex.nativeEditing = true;
  const ensure = h.drivers.codex.ensure;
  h.drivers.codex.ensure = async options => Object.assign(ensure(options), { editBoundary: async () => 'prior-turn' });
  const revised = await h.manager.send('codex', { sessionId: original.sessionId, editSeq: original.userSeq, prompt: 'REVISED_REQUEST' });
  assert.equal(h.sent.at(-1).opts.lastTurnId, 'prior-turn');
  assert.equal(h.sent.at(-1).opts.fork, true);
  h.finish('codex'); await revised.done;
});

for (const cancel of [false, true]) test('legacy Codex edit boundary lookup ' + (cancel ? 'is cancellable without revising history' : 'avoids replay after migration'), async context => {
  const harness = fixture(context), manager = harness.manager;
  const original = await manager.send('codex', { prompt: 'ORIGINAL_TASK' });
  harness.finish('codex'); await original.done;
  const conversation = manager.get(original.sessionId), before = manager.messages(conversation);
  let resolveBoundary;
  harness.drivers.codex.nativeEditing = true;
  const ensure = harness.drivers.codex.ensure;
  harness.drivers.codex.ensure = options => {
    const session = ensure(options);
    session.editBoundary = prompt => {
      assert.equal(prompt, 'ORIGINAL_TASK');
      return new Promise(resolve => { resolveBoundary = resolve; });
    };
    session.kill = () => resolveBoundary(null);
    return session;
  };
  const pending = manager.send('codex', { sessionId: conversation.id, editSeq: original.userSeq, prompt: 'REVISED_TASK' });
  const rejected = cancel ? assert.rejects(pending, /Edit canceled/) : null;
  await harness.flush();
  assert.equal(manager.busy(conversation.id), true);
  if (cancel) {
    await manager.cancel({ sessionId: conversation.id });
    await rejected;
    assert.deepEqual(manager.messages(conversation), before);
    assert.equal(harness.sent.length, 1);
  } else {
    resolveBoundary('prior-turn');
    const result = await pending;
    assert.equal(harness.sent.at(-1).opts.lastTurnId, 'prior-turn');
    assert.equal(harness.sent.at(-1).opts.fork, true);
    harness.finish('codex'); await result.done;
  }
  assert.equal(manager.busy(conversation.id), false);
});

test('the model can search for a file by content and the hits become turn artifacts', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const conversation = manager.create('codex', undefined, 'Locate the deck');
  const cwd = manager.get(conversation.id).cwd;
  fs.mkdirSync(path.join(cwd, 'outputs'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'outputs', '未命名草稿.md'), '# 供应商谈判要点\n\n三条谈判原则。\n');
  fs.writeFileSync(path.join(cwd, 'outputs', 'unrelated.md'), '# 别的主题\n\n无关内容。\n');
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: '帮我把讲供应商谈判的那份材料找出来' });
  const bridge = harness.sent.at(-1).opts.goalBridge;
  const token = manager.active.get(conversation.id).goalRunToken;

  const nameMiss = await bridge.call('camellia_find_files', { run_token: token, query: '讲稿' });
  assert.equal(nameMiss.ok, true);
  assert.equal(nameMiss.count, 0);
  const byContent = await bridge.call('camellia_find_files', { run_token: token, query: '供应商谈判', inside: true });
  assert.equal(byContent.ok, true);
  assert.deepEqual(byContent.files.map(file => file.name), ['未命名草稿.md']);
  assert.match(byContent.files[0].snippet, /供应商谈判/);
  assert.equal(byContent.files[0].deliverable, undefined);
  assert.equal(byContent.mode, 'content');
  // A stale run token or an unsupported argument is refused, as with any tool.
  assert.equal((await bridge.call('camellia_find_files', { run_token: 'stale', query: 'x' })).ok, false);
  assert.equal((await bridge.call('camellia_find_files', { run_token: token, query: 'x', root: '/' })).ok, false);

  // Ending the turn publishes the located file as a deliverable even though the
  // model only mentioned its basename without the output directory.
  harness.finish('codex', 'success', 'I found `未命名草稿.md`.');
  await run.done;
  const rows = manager.rows(manager.get(conversation.id));
  const reply = rows.filter(row => row.role === 'assistant').at(-1);
  assert.deepEqual(reply.artifacts.map(file => file.name), ['未命名草稿.md']);
  assert.deepEqual(byContent.searched, [fs.realpathSync.native(cwd)]);
});

test('file searches do not deliver hits the final answer did not use', async context => {
  const harness = fixture(context, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  context.after(() => harness.manager.closeGoalTools());
  const manager = harness.manager;
  const conversation = manager.create('codex', undefined, 'Clean up duplicate PDFs');
  const cwd = manager.get(conversation.id).cwd;
  fs.writeFileSync(path.join(cwd, '论文收录自查表.md'), '# 论文记录\n\n核对标记。\n');
  fs.writeFileSync(path.join(cwd, '王诚_中文简历_职称版.md'), '# 简历\n\n核对标记。\n');
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: '可以删，只需要保留一份 pdf' });
  const bridge = harness.sent.at(-1).opts.goalBridge;
  const token = manager.active.get(conversation.id).goalRunToken;
  const found = await bridge.call('camellia_find_files', { run_token: token, query: '核对标记', inside: true });
  assert.equal(found.ok, true);
  assert.equal(found.count, 2);

  harness.finish('codex', 'success', '已清理完成；查找结果与本次任务无关，因此未采用。');
  await run.done;
  const reply = manager.rows(manager.get(conversation.id)).filter(row => row.role === 'assistant').at(-1);
  assert.deepEqual(reply.artifacts, []);
});

test('a content search cannot restore a deleted conversation when its result arrives late', async context => {
  const harness = fixture(context), manager = harness.manager;
  const conversation = manager.create('codex', undefined, 'Search lifecycle');
  fs.writeFileSync(path.join(conversation.cwd, 'search.txt'), 'lifecycle search fixture');
  const pending = manager.find(conversation.id, 'inside: lifecycle', { userText: '/find inside: lifecycle' });
  const deleted = manager.purge(conversation.id);
  await assert.rejects(pending, /Conversation not found|changed/);
  await deleted;
  assert.equal(manager.items.has(conversation.id), false);
  assert.equal(fs.existsSync(manager.file(conversation.id)), false);
  assert.equal(fs.existsSync(path.join(harness.root, conversation.id + '.jsonl')), false);
  assert.equal(harness.events.some(event => event.type === 'conversation:transcript'), false);
});

test('a content search does not append results after another turn changes the transcript', async context => {
  const harness = fixture(context), manager = harness.manager;
  const conversation = manager.create('codex', undefined, 'Search lifecycle');
  fs.writeFileSync(path.join(conversation.cwd, 'search.txt'), 'lifecycle search fixture');
  const pending = manager.find(conversation.id, 'inside: lifecycle');
  const rejected = assert.rejects(pending, /changed|finish/);
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'New request' });
  harness.finish('codex'); await run.done;
  await rejected;
  assert.equal(manager.rows(conversation).some(row => row.find), false);
});

test('/find recalls a file an earlier conversation wrote, by name and by description, without reading it', async context => {
  const harness = fixture(context);
  const manager = harness.manager;
  // An older conversation produced the file; the user has forgotten its name.
  const earlier = manager.create('codex', undefined, '试讲材料准备');
  const root = manager.get(earlier.id).cwd;
  fs.mkdirSync(path.join(root, 'outputs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'outputs', 'UDP与TCP试讲.pptx'), 'deck');
  manager.append(earlier, { role: 'user', text: '帮我做一份关于 TCP 三次握手的试讲 PPT' });
  manager.append(earlier, { role: 'tool', text: JSON.stringify({ type: 'gui:tool', id: 'w1', name: 'Write',
    status: 'completed', input: { file_path: path.join('outputs', 'UDP与TCP试讲.pptx') } }) });
  manager.append(earlier, { role: 'assistant', text: '试讲 PPT 已生成。' });
  // Something unrelated in the same folder must not be dragged in by the title.
  fs.writeFileSync(path.join(root, '无关笔记.txt'), 'notes');

  const target = manager.create('codex', undefined, '继续改讲稿');
  const byName = await manager.find(target.id, '试讲');
  assert.ok(byName.files.some(file => file.name === 'UDP与TCP试讲.pptx'), JSON.stringify(byName.files.map(file => file.name)));
  assert.equal(byName.files.some(file => file.name === '无关笔记.txt'), false);
  // The reply says which conversation the recalled file came from.
  const row = manager.rows(manager.get(target.id)).filter(entry => entry.role === 'assistant').at(-1);
  assert.match(row.text, /试讲材料准备/);

  // A description-only query still finds it, because the turn's own words were
  // indexed; no file content was read to do it.
  const byWords = await manager.find(target.id, '三次握手');
  assert.ok(byWords.files.some(file => file.name === 'UDP与TCP试讲.pptx'));
});

test('a bare /find lists the files recent conversations produced, newest first', async context => {
  const timestamp = Date.now();
  context.mock.method(Date, 'now', () => timestamp);
  const harness = fixture(context);
  const manager = harness.manager;
  const first = manager.create('codex', undefined, '第一份材料');
  const root = manager.get(first.id).cwd;
  const write = (conversation, name) => {
    fs.writeFileSync(path.join(root, name), 'x');
    manager.append(conversation, { role: 'tool', text: JSON.stringify({ type: 'gui:tool', id: 'w-' + name, name: 'Write',
      status: 'completed', input: { file_path: name } }) });
  };
  write(first, '早一点的.txt');
  manager.append(first, { role: 'assistant', text: '已生成早一点的.txt' });
  const second = manager.create('codex', undefined, '第二份材料');
  write(second, '晚一点的.txt');
  manager.append(second, { role: 'assistant', text: '已生成晚一点的.txt' });

  const target = manager.create('codex', undefined, '手机取件');
  harness.setConfig({ language: 'zh-CN' });
  const recent = await manager.find(target.id, '');
  assert.equal(recent.query, '');
  // Both are offered, and the one from the more recent conversation leads.
  assert.deepEqual(recent.files.map(file => file.name).sort(), ['早一点的.txt', '晚一点的.txt']);
  assert.equal(recent.files[0].name, '晚一点的.txt');
  const row = manager.rows(manager.get(target.id)).filter(entry => entry.role === 'assistant').at(-1);
  assert.match(row.text, /最近编辑或生成的文件/);
  assert.match(row.text, /晚一点的\.txt/);
  // No engine ran and no file content was read.
  assert.equal(harness.sent.length, 0);
});

test('an edit whose Codex native session is gone is revised from the stored history', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'EARLIER_TASK' });
  harness.finish('codex'); await first.done;
  const conversation = manager.get(first.sessionId);
  manager.append(conversation, { role: 'tool', text: 'EARLIER_TOOL_RESULT' });
  conversation.segments.codex.cursor = conversation.seq;
  const original = await manager.send('codex', { sessionId: conversation.id, prompt: 'ORIGINAL_TASK' });
  harness.finish('codex'); await original.done;
  const nativeId = conversation.segments.codex.nativeId;
  harness.drivers.codex.nativeEditing = true;
  let killed = false;
  const ensure = harness.drivers.codex.ensure;
  harness.drivers.codex.ensure = options => {
    const session = ensure(options);
    session.editBoundary = () => { throw new Error('no rollout found for thread id ' + options.sessionId); };
    session.kill = () => { killed = true; };
    return session;
  };
  const revised = await manager.send('codex', { sessionId: conversation.id, editSeq: original.userSeq, prompt: 'REVISED_TASK' });
  assert.equal(killed, true);
  assert.equal(conversation.retiredSegments.at(-1).nativeId, nativeId);
  const sent = harness.sent.at(-1);
  assert.equal(sent.opts.sessionId, undefined);
  assert.equal(sent.opts.fork, undefined);
  assert.match(sent.prompt, /EARLIER_TOOL_RESULT/);
  assert.match(sent.prompt, /REVISED_TASK/);
  assert.doesNotMatch(sent.prompt, /ORIGINAL_TASK/);
  harness.finish('codex'); await revised.done;
});

test('Antigravity checks its persisted history checkpoint and replays a rejected turn once', async t => {
  const h = fixture(t);
  const driver = h.drivers.antigravity;
  driver.settings = () => ({ model: 'fixture', connection: 'subscription' });
  const first = await h.manager.send('antigravity', { prompt: 'Recent decision' });
  const original = h.sent.at(-1).session;
  const checkpoint = { cascadeId: '42da5702-5a42-40c1-af62-9578a2312fb0', stepCount: 30 };
  h.manager.capture('antigravity', { type: 'result', subtype: 'success', result: 'Decision confirmed',
    session_id: original.sessionId, runId: original.gen, nativeHistoryCheckpoint: checkpoint });
  await first.done;
  const manager = h.restart();
  const conversation = manager.get(first.sessionId);
  assert.deepEqual(conversation.segments.antigravity.nativeHistoryCheckpoint, checkpoint);
  const ensure = driver.ensure;
  driver.ensure = options => {
    const session = ensure(options);
    if (options.sessionId) session.sendUserMessage = (prompt, attachments, expected) => {
      assert.deepEqual(expected, checkpoint);
      assert.equal(prompt, windowsExecutionInstructions() + 'Continue the decision');
      manager.capture('antigravity', { type: 'result', subtype: 'error', is_error: true,
        nativeHistoryUnavailable: true, session_id: session.sessionId, runId: session.gen, result: 'Shortened native history' });
      return true;
    };
    return session;
  };
  const next = await manager.send('antigravity', { sessionId: conversation.id, prompt: 'Continue the decision' });
  await h.flush();
  const retried = h.sent.at(-1);
  assert.equal(retried.opts.sessionId, undefined);
  assert.match(retried.prompt, /Recent decision.*Decision confirmed/s);
  assert.equal(retried.prompt.match(/Continue the decision/g).length, 1);
  assert.equal(manager.rows(conversation).filter(row => row.text === 'Continue the decision').length, 1);
  assert.equal(conversation.retiredSegments.at(-1).nativeId, original.sessionId);
  h.finish('antigravity');
  assert.equal((await next.done).subtype, 'success');
});

test('Antigravity subscription recovery compacts a replay over the CLI byte cap', async t => {
  const h = fixture(t), manager = h.manager;
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const first = await manager.send('antigravity', { prompt: 'Start' });
  h.finish('antigravity', 'success', 'Started');
  await first.done;
  const conversation = manager.get(first.sessionId);
  manager.append(conversation, { role: 'tool', text: '大'.repeat(60000) });
  conversation.segments.antigravity.cursor = conversation.seq;
  manager.save(conversation);
  const ensure = h.drivers.antigravity.ensure;
  h.drivers.antigravity.ensure = options => {
    const session = ensure(options);
    if (options.sessionId) session.sendUserMessage = () => {
      session.running = true;
      manager.capture('antigravity', { type: 'result', subtype: 'error', is_error: true,
        nativeHistoryUnavailable: true, session_id: session.sessionId, runId: session.gen,
        result: 'Shortened native history' });
      return true;
    };
    return session;
  };
  let compacted;
  const compact = manager.compact.bind(manager);
  manager.compact = async (id, options) => {
    compacted = { id, options };
    return compact(id, options);
  };
  const next = await manager.send('antigravity', { sessionId: conversation.id, prompt: 'Continue' });
  let replay;
  for (let i = 0; i < 10 && !replay; i++) {
    await h.flush();
    for (const sent of h.sent.filter(item => item.session.running)) {
      if (sent.prompt.endsWith('\n\nContinue')) { replay = sent; break; }
      assert.ok(Buffer.byteLength(sent.prompt) <= 172800, 'the real summary request fits the subscription transport');
      h.finish('antigravity', 'success', 'BOUNDED_CONTEXT', sent.session);
    }
  }
  assert.ok(compacted, 'the oversized recovery replay must be compacted');
  assert.equal(compacted.options.trigger.reason, 'native-history-recovery');
  assert.ok(replay, 'the original turn continues after compaction');
  assert.equal(replay.opts.sessionId, undefined);
  assert.match(replay.prompt, /BOUNDED_CONTEXT/);
  assert.ok(Buffer.byteLength(replay.prompt, 'utf8') < 192000 * 0.9);
  assert.equal(manager.rows(conversation).filter(row => row.text === 'Continue').length, 1);
  h.finish('antigravity', 'success', 'Recovered', replay.session);
  assert.equal((await next.done).subtype, 'success');
});

test('a continuation whose Codex native session is gone retries from the stored history', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'FIRST_TASK' });
  harness.finish('codex'); await first.done;
  const conversation = manager.get(first.sessionId);
  const nativeId = conversation.segments.codex.nativeId;
  manager.append(conversation, { role: 'tool', text: 'NATIVE_ONLY_HISTORY' });
  conversation.segments.codex.cursor = conversation.seq;
  const before = harness.sent.length;
  const ensure = harness.drivers.codex.ensure;
  harness.drivers.codex.ensure = options => {
    const session = ensure(options);
    if (options.sessionId) session.sendUserMessage = prompt => {
      session.running = true;
      harness.sent.push({ engine: 'codex', prompt, opts: options, session });
      manager.capture('codex', { type: 'result', subtype: 'error', is_error: true, session_id: null, runId: session.gen,
        result: 'no rollout found for thread id ' + options.sessionId });
      return true;
    };
    return session;
  };
  const next = await manager.send('codex', { sessionId: conversation.id, prompt: 'CONTINUE_TASK' });
  await harness.flush();
  assert.equal(harness.sent.length, before + 2);
  const retry = harness.sent.at(-1);
  assert.equal(retry.opts.sessionId, undefined);
  assert.match(retry.prompt, /NATIVE_ONLY_HISTORY/);
  assert.match(retry.prompt, /CONTINUE_TASK/);
  assert.equal(conversation.retiredSegments.at(-1).nativeId, nativeId);
  assert.equal(conversation.segments.codex.nativeId, retry.session.sessionId);
  assert.equal(harness.events.filter(event => String(event.result || '').includes('no rollout found')).length, 0);
  harness.finish('codex'); await next.done;
});

test('Codex missing-thread matching excludes stderr diagnostics and unrelated errors', context => {
  const { manager } = fixture(context);
  for (const message of ['thread 01a0d813-6aac-7c93-b94b-52b7a8698620 not found', 'Thread id: "thread-fixture" not found.', 'no rollout found for thread id fixture']) {
    assert.equal(manager.nativeSessionLost('codex', new Error(message)), true, message);
  }
  for (const message of ['failed to record rollout items: thread fixture not found', 'Tool failed: thread fixture not found',
    'Model not found', 'Codex request timed out: turn/start', 'thread fixture not found in response text']) {
    assert.equal(manager.nativeSessionLost('codex', message), false, message);
  }
  assert.equal(manager.nativeSessionLost('claude', 'thread fixture not found'), false);
});

test('Codex missing-thread recovery preserves run identity and retries only once', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'FIRST_TASK' });
  harness.finish('codex'); await first.done;
  const next = await manager.send('codex', { sessionId: first.sessionId, prompt: 'CONTINUE_TASK', attachments: [{ path: 'fixture.png', isImage: true }] });
  const failed = harness.sent.at(-1).session;
  harness.finish('codex', 'error', 'thread native-fixture not found', failed);
  await harness.flush();
  assert.equal(harness.sent.length, 3);
  const retry = harness.sent.at(-1);
  assert.equal(retry.opts.sessionId, undefined);
  assert.match(retry.prompt, /FIRST_TASK/);
  assert.match(retry.prompt, /CONTINUE_TASK/);
  const live = manager.live('codex', first.sessionId).live;
  assert.equal(live.runId, next.runId);
  assert.equal(live.userSeq, next.userSeq);
  assert.equal(live.attachments[0].path, 'fixture.png');
  assert.equal(manager.messages(manager.get(first.sessionId)).filter(row => row.role === 'user').length, 2);
  harness.finish('codex', 'error', 'thread late-old-thread not found', failed);
  assert.equal(manager.active.get(first.sessionId).session, retry.session);
  harness.finish('codex', 'error', 'thread replacement not found');
  assert.equal((await next.done).is_error, true);
  assert.equal(harness.sent.length, 3);
  assert.equal(manager.busy(first.sessionId), false);
});

for (const progress of ['completed-tool', 'thinking', 'pending-approval', 'text']) {
  test(`missing native session after ${progress} does not replay executed work`, async context => {
    const harness = fixture(context), manager = harness.manager;
    const first = await manager.send('codex', { prompt: 'FIRST_TASK' });
    harness.finish('codex'); await first.done;
    const next = await manager.send('codex', { sessionId: first.sessionId, prompt: 'CONTINUE_TASK' });
    const session = harness.sent.at(-1).session;
    const emit = event => manager.capture('codex', { ...event, conversationId: first.sessionId, runId: session.gen });
    if (progress === 'completed-tool') {
      emit({ type: 'gui:tool', id: 'write-file', name: 'fileChange', status: 'in_progress' });
      emit({ type: 'gui:tool', id: 'write-file', name: 'fileChange', status: 'completed' });
      assert.equal(manager.active.get(first.sessionId).tools.size, 0);
    } else if (progress === 'thinking') {
      emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking the task' } } });
    } else if (progress === 'pending-approval') {
      emit({ type: 'gui:permission', requestId: 'approval', toolName: 'shell' });
    } else emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Started work' } } });
    harness.finish('codex', 'error', 'no rollout found for thread id fixture');
    await harness.flush();
    assert.equal(harness.sent.length, 2);
    assert.equal((await next.done).is_error, true);
    assert.equal(manager.busy(first.sessionId), false);
    assert.equal(harness.events.filter(event => event.runId === next.runId && event.type === 'result').length, 1);
  });
}

test('stop during missing-thread recovery prevents a replacement request', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'FIRST_TASK' });
  harness.finish('codex'); await first.done;
  const next = await manager.send('codex', { sessionId: first.sessionId, prompt: 'CONTINUE_TASK' });
  let release;
  manager.prepare = () => new Promise(resolve => { release = resolve; });
  harness.finish('codex', 'error', 'thread fixture not found');
  await harness.flush();
  assert.equal(typeof release, 'function');
  await manager.cancel({ sessionId: first.sessionId, runId: next.runId });
  release();
  await harness.flush();
  assert.equal((await next.done).subtype, 'stopped');
  assert.equal(harness.sent.length, 2);
  assert.equal(manager.busy(first.sessionId), false);
});

test('a missing native fork retries an accepted revision without its discarded reply', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'EARLIER_TASK' });
  harness.finish('codex'); await first.done;
  const original = await manager.send('codex', { sessionId: first.sessionId, prompt: 'ORIGINAL_TASK' });
  harness.finish('codex', 'success', 'DISCARDED_REPLY'); await original.done;
  const conversation = manager.get(first.sessionId);
  conversation.segments.codex.editCheckpoint = { userSeq: original.userSeq, lastTurnId: 'prior-turn' };
  const revised = await manager.send('codex', { sessionId: first.sessionId, editSeq: original.userSeq, prompt: 'REVISED_TASK' });
  assert.equal(harness.sent.at(-1).opts.fork, true);
  harness.finish('codex', 'error', 'thread fixture not found');
  await harness.flush();
  const retry = harness.sent.at(-1);
  assert.equal(retry.opts.sessionId, undefined);
  assert.equal(retry.opts.fork, undefined);
  assert.match(retry.prompt, /EARLIER_TASK/);
  assert.match(retry.prompt, /REVISED_TASK/);
  assert.doesNotMatch(retry.prompt, /ORIGINAL_TASK|DISCARDED_REPLY/);
  harness.finish('codex'); await revised.done;
});

test('native compaction on a lost Codex session falls back to the portable summary', async context => {
  const harness = fixture(context);
  harness.drivers.codex.nativeCompaction = true;
  const ensure = harness.drivers.codex.ensure;
  harness.drivers.codex.ensure = options => {
    const session = ensure(options);
    session.compact = () => { throw new Error('no rollout found for thread id ' + options.sessionId); };
    return session;
  };
  const first = await harness.manager.send('codex', { prompt: 'Remember the original task' });
  harness.finish('codex'); await first.done;
  const conversation = harness.manager.get(first.sessionId);
  const nativeId = conversation.segments.codex.nativeId;
  const pending = harness.manager.compact(conversation.id);
  await harness.flush();
  harness.finish('codex', 'success', 'Portable summary');
  await pending;
  assert.equal(conversation.lastCompaction.route, 'portable');
  assert.equal(conversation.lastCompaction.reason, 'native-session-unavailable');
  assert.equal(conversation.retiredSegments.at(-1).nativeId, nativeId);
});

test('native compaction diagnostics distinguish supported and unsupported routes', async context => {
  const native = await nativeFixture(context, async () => {});
  await native.manager.compact(native.conversation.id);
  assert.equal(native.conversation.lastCompaction.route, 'native');
  assert.equal(native.conversation.lastCompaction.reason, 'native-eligible');
  assert.equal(native.conversation.lastCompaction.requests, 0);
  assert.ok(native.conversation.lastCompaction.nativeMs >= 0);
  const fallback = await nativeFixture(context, async () => { throw Object.assign(new Error('Unsupported'), { code: -32601 }); });
  const pending = fallback.manager.compact(fallback.conversation.id);
  await fallback.flush();
  fallback.finish('codex', 'success', 'Portable summary');
  await pending;
  assert.equal(fallback.conversation.lastCompaction.route, 'portable');
  assert.equal(fallback.conversation.lastCompaction.reason, 'native-unsupported');
});

test('overflow moves an over-budget recent tail into summarization instead of losing it', async context => {
  const harness = fixture(context, { modelContextWindow: () => 20000 });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'OLD_HISTORY ' + 'x'.repeat(16000) });
  manager.append(conversation, { role: 'user', text: 'RETAINED_HISTORY ' + 'z'.repeat(5000) });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  assert.doesNotMatch(harness.sent.at(-1).prompt, /RETAINED_HISTORY/);
  harness.finish('kimi', 'error', 'maximum context length is 4000 tokens');
  await harness.flush();
  for (let index = 0; manager.busy(conversation.id); index++) {
    assert.ok(index < 10);
    harness.finish('kimi', 'success', 'Small summary');
    await harness.flush();
  }
  await pending;
  assert.ok(harness.sent.some(request => request.prompt.includes('RETAINED_HISTORY')));
  assert.equal(conversation.lastCompaction.retainedChars, 0);
  assert.equal(conversation.lastCompaction.retries, 1);
});

test('manual compaction remains available after automatic summary timeout uses a local handoff', async t => {
  const f = fixture(t);
  const first = await f.manager.send('kimi', { prompt: 'Remember UNIQUE_EARLY_CONTEXT' });
  f.finish('kimi', 'success', 'Early work complete');
  const nativeBefore = f.manager.get(first.sessionId).segments.kimi.nativeId;
  const run = await f.manager.send('kimi', { sessionId: first.sessionId, prompt: 'Continue after a long pause' });
  f.finish('kimi', 'error', 'context_length_exceeded');
  await f.flush();

  const automatic = f.sent.at(-1);
  assert.equal(automatic.opts.sessionId, null);
  assert.match(automatic.prompt, /UNIQUE_EARLY_CONTEXT/);
  f.finish('kimi', 'error', 'Compaction timed out');
  await f.flush();
  assert.equal(f.manager.get(first.sessionId).lastCompaction.route, 'local-fallback');
  assert.match(f.sent.at(-1).prompt, /Continue the unfinished user task/);
  await f.manager.cancel({ sessionId: first.sessionId, runId: run.runId });
  await run.done;

  const compacting = f.manager.command('kimi', 'compact', { sessionId: first.sessionId });
  await f.flush();
  const manual = f.sent.at(-1);
  assert.equal(manual.opts.sessionId, null);
  assert.match(manual.prompt, /UNIQUE_EARLY_CONTEXT/);
  assert.notEqual(manual.session.sessionId, nativeBefore);
  f.finish('kimi', 'success', 'Recovered compact summary');
  assert.equal((await compacting).ok, true);
});

test('an in-progress compaction can be stopped without replacing the native session', async t => {
  const f = fixture(t);
  const first = await f.manager.send('kimi', { prompt: 'Long work' }); f.finish('kimi');
  const nativeBefore = f.manager.get(first.sessionId).segments.kimi.nativeId;
  const compacting = f.manager.command('kimi', 'compact', { sessionId: first.sessionId });
  const cancelled = assert.rejects(compacting, /canceled/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.manager.activity(first.sessionId), 'running');
  await f.manager.cancel({ sessionId: first.sessionId });
  f.finish('kimi', 'success', 'Summary that must not be committed');
  await cancelled;
  assert.equal(f.manager.get(first.sessionId).segments.kimi.nativeId, nativeBefore);
  assert.equal(f.manager.activity(first.sessionId), null);
});

test('switching to a shorter window pre-compacts instead of failing on the provider', async t => {
  const f = fixture(t);
  f.manager.modelContextWindow = () => 8000;
  const c = f.manager.create('claude', null, 'Long conversation');
  f.manager.append(c, { role: 'user', text: 'Task' });
  f.manager.append(c, { role: 'tool', text: 'WORK_' + 'a'.repeat(30000) });
  f.manager.append(c, { role: 'assistant', text: 'Done' });
  f.manager.save(c);
  const pending = f.manager.send('claude', { sessionId: c.id, prompt: 'Next' });
  await f.flush();
  while (/compact working context/.test(f.sent.at(-1).prompt)) {
    f.finish('claude', 'success', 'SUMMARY of earlier work');
    await f.flush();
  }
  f.finish('claude', 'success', 'Acknowledged');
  const run = await pending;
  assert.equal(run.ok, true);
  const sent = f.sent.at(-1).prompt;
  assert.match(sent, /Next/);
  assert.doesNotMatch(sent, /WORK_|Conversation context/);
  f.finish('claude');
});

test('stopping ordinary pre-send compaction never sends the pending task on any engine', async t => {
  for (const engine of ENGINES) {
    const f = fixture(t, { modelContextWindow: () => 20000 });
    const first = await f.manager.send(engine, { prompt: 'Earlier task' });
    f.finish(engine);
    const conversation = f.manager.get(first.sessionId);
    f.manager.append(conversation, { role: 'tool', text: 'x'.repeat(52000) });
    const nativeId = conversation.segments[engine].nativeId;
    const sending = f.manager.send(engine, { sessionId: conversation.id, prompt: 'Do not run after stop' });
    const rejected = assert.rejects(sending, /canceled/);
    await f.flush();
    assert.match(f.sent.at(-1).prompt, /compact working context/);
    await f.manager.cancel({ sessionId: conversation.id });
    await rejected;
    await f.flush();
    assert.equal(f.sent.length, 2);
    assert.equal(conversation.segments[engine].nativeId, nativeId);
    assert.equal(f.manager.busy(conversation.id), false);
    assert.equal(f.manager.messages(conversation).some(row => row.text === 'Do not run after stop' || row.file), false);
    assert.equal(f.events.filter(event => event.type === 'conversation:started').length, 1);
  }
});

test('stopping pre-send compaction during setup sends neither summary nor task', async t => {
  const statuses = [];
  const f = fixture(t, { modelContextWindow: () => 20000, onStatus: status => statuses.push(status) });
  const conversation = f.manager.create('codex', null, 'Pending setup');
  f.manager.append(conversation, { role: 'tool', text: 'x'.repeat(52000) });
  let release;
  f.manager.prepare = () => new Promise(resolve => { release = resolve; });
  const rejected = assert.rejects(f.manager.send('codex', { sessionId: conversation.id, prompt: 'Do not run' }), /canceled/);
  const { startedAt, elapsedMs, ...compaction } = statuses.at(-1).compaction;
  assert.deepEqual({ ...statuses.at(-1), compaction }, { sessionId: conversation.id, text: 'Compacting context before continuing the task…', compaction: { engine: 'codex', state: 'running', native: false } });
  assert.ok(Number.isSafeInteger(startedAt) && elapsedMs >= 0);
  assert.equal(f.manager.load('codex', conversation.id).compaction.state, 'running');
  await f.manager.cancel({ sessionId: conversation.id });
  await rejected;
  release();
  assert.equal(f.sent.length, 0);
  assert.equal(f.manager.busy(conversation.id), false);
  assert.equal(statuses.at(-1).text, '');
  assert.equal(statuses.at(-1).compaction.state, 'cancelled');
  assert.equal(f.manager.load('codex', conversation.id).compaction.state, 'cancelled');
});

test('stopped summary callbacks cannot publish progress over a retried compaction', async t => {
  const statuses = [], workers = [];
  const f = fixture(t, { onStatus: status => statuses.push(status) });
  const conversation = f.manager.create('codex', null, 'Retry after stop');
  f.manager.append(conversation, { role: 'user', text: 'Preserve this task' });
  f.manager.summarizeViaEngine = ({ status }) => new Promise(resolve => workers.push({ status, resolve }));
  const first = f.manager.compact(conversation.id);
  const rejected = assert.rejects(first, /canceled/i);
  await f.flush();
  assert.equal(workers.length, 1);
  await f.manager.cancel({ sessionId: conversation.id });
  await rejected;
  const second = f.manager.compact(conversation.id);
  await f.flush();
  assert.equal(workers.length, 2);
  const count = statuses.length;
  workers[0].status('Late progress', { state: 'running', stage: 'summarizing' });
  workers[0].status('Late failure', { state: 'failed' });
  workers[0].resolve('Obsolete summary');
  await f.flush();
  assert.equal(statuses.length, count);
  assert.equal(f.manager.load('codex', conversation.id).compaction.state, 'running');
  workers[1].status('Current progress', { state: 'running', stage: 'summarizing' });
  assert.equal(statuses.at(-1).text, 'Current progress');
  workers[1].resolve('Preserve this task and its workspace.');
  assert.equal((await second).ok, true);
  assert.equal(f.manager.busy(conversation.id), false);
});

test('resending after stop reports internal compaction before the visible turn starts', async context => {
  const statuses = [];
  const harness = fixture(context, { modelContextWindow: () => 20000, onStatus: status => statuses.push(status) });
  const first = await harness.manager.send('codex', { prompt: 'Inspect the project' });
  await harness.manager.cancel({ sessionId: first.sessionId, runId: first.runId });
  assert.equal((await first.done).subtype, 'stopped');
  const conversation = harness.manager.get(first.sessionId);
  harness.manager.append(conversation, { role: 'tool', text: 'x'.repeat(52000) });
  let accepted = false;
  const pending = harness.manager.command('codex', 'send', { sessionId: conversation.id, prompt: 'Continue' }).then(result => {
    accepted = true;
    return result;
  });
  await harness.flush();
  assert.equal(accepted, false);
  assert.equal(statuses.at(-1).text, 'Asking the engine to summarize the conversation…');
  assert.equal(harness.events.filter(event => event.type === 'conversation:started').length, 1);
  while (/compact working context/.test(harness.sent.at(-1).prompt)) {
    harness.finish('codex', 'success', 'Summary of earlier work');
    await harness.flush();
  }
  const next = await pending;
  assert.equal(next.ok, true);
  assert.equal(statuses.at(-1).text, '');
  const completed = statuses.find(status => status.compaction?.state === 'completed');
  assert.equal(completed.compaction.seq, harness.manager.messages(conversation).findLast(row => row.role === 'notice').seq);
  assert.equal(harness.manager.load('codex', conversation.id).compaction, null);
  assert.equal(harness.events.filter(event => event.type === 'conversation:started').length, 2);
  harness.finish('codex', 'success', 'Continued response');
  assert.equal(harness.events.filter(event => event.type === 'result').at(-1).runId, next.runId);
  assert.equal(harness.manager.busy(conversation.id), false);
});

test('stopping a later summary chunk discards partial compaction and the pending task', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const conversation = f.manager.create('kimi', null, 'Chunked history');
  f.manager.append(conversation, { role: 'tool', text: 'x'.repeat(100000) });
  const rejected = assert.rejects(f.manager.send('kimi', { sessionId: conversation.id, prompt: 'Do not run' }), /canceled/);
  await f.flush();
  f.finish('kimi', 'success', 'Partial summary');
  await f.flush();
  assert.equal(f.sent.length, 2);
  assert.doesNotMatch(f.sent.at(-1).prompt, /Partial summary/);
  assert.equal(conversation.compactionRecovery.summary, 'Partial summary');
  await f.manager.cancel({ sessionId: conversation.id });
  await rejected;
  assert.equal(f.sent.length, 2);
  assert.equal(f.manager.messages(conversation).some(row => row.file), false);
  assert.equal(f.manager.busy(conversation.id), false);
});

test('failed pre-send summary retains history and reports failure before sending the task', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const conversation = f.manager.create('dsh', null, 'Failed summary');
  f.manager.append(conversation, { role: 'tool', text: 'x'.repeat(52000) });
  const pending = f.manager.send('dsh', { sessionId: conversation.id, prompt: 'Do not run' });
  const rejected = assert.rejects(pending, /Provider unavailable/);
  await f.flush();
  f.finish('dsh', 'error', 'Provider unavailable');
  await rejected;
  assert.equal(f.sent.length, 1);
  assert.equal(f.manager.busy(conversation.id), false);
  assert.equal(f.manager.messages(conversation).some(row => row.role === 'user'), false);
  assert.equal(f.manager.messages(conversation).some(row => row.file), false);
  const restarted = f.restart(), restored = restarted.load('dsh', conversation.id);
  assert.equal(restored.messages.some(row => row.role === 'user'), false);
  assert.notEqual(restarted.get(conversation.id).lastCompaction.route, 'local-fallback');
  assert.equal(restarted.get(conversation.id).lastCompaction.outcome, 'failed');
  assert.equal(restarted.rows(restarted.get(conversation.id))[0].text, 'x'.repeat(52000));
});

test('a conversation under its window cap sends without pre-compaction', async t => {
  const f = fixture(t);
  f.manager.modelContextWindow = () => 8000;
  const first = await f.manager.send('claude', { prompt: 'Small question' });
  f.finish('claude');
  assert.equal(f.sent.length, 1);
  const again = await f.manager.send('claude', { sessionId: first.sessionId, prompt: 'Another small question' });
  f.finish('claude');
  assert.equal(f.sent.length, 2);
  assert.doesNotMatch(f.sent.at(-1).prompt, /compact working context/);
});

test('native usage including cache overrides inflated history and survives reload', async t => {
  for (const engine of ENGINES) {
    const harness = fixture(t, { modelContextWindow: () => 20000 });
    const run = await harness.manager.send(engine, { prompt: 'Work' });
    const conversation = harness.manager.get(run.sessionId);
    const emit = event => harness.manager.capture(engine, { ...event, runId: harness.sent.at(-1).session.gen });
    emit({ type: 'gui:usage', usage: { input_tokens: 1000, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000, context_window: 40000 } });
    emit({ type: 'gui:tool', id: 'large', status: 'completed', output: 'x'.repeat(90000) });
    assert.equal(harness.manager.recovering.size, 0);
    const pressure = harness.manager.contextPressure(conversation, engine, harness.manager.settings(engine, conversation.id));
    assert.equal(pressure.source, 'usage');
    assert.equal(pressure.used, 5000);
    assert.equal(pressure.cap, 40000);
    assert.ok(pressure.estimate > 30000);
    harness.finish(engine);
    await run.done;
    const manager = harness.restart();
    const next = await manager.send(engine, { sessionId: conversation.id, prompt: 'Continue' });
    assert.equal(harness.sent.length, 2);
    assert.doesNotMatch(harness.sent.at(-1).prompt, /compact working context/);
    harness.finish(engine);
    await next.done;
  }
});

test('usage approaching the reported window triggers compaction with diagnostics', async t => {
  for (const engine of ENGINES) {
    const logs = [];
    const harness = fixture(t, { modelContextWindow: () => 200000, log: text => logs.push(text) });
    const run = await harness.manager.send(engine, { prompt: 'Work' });
    const emit = event => harness.manager.capture(engine, { ...event, runId: harness.sent.at(-1).session.gen });
    emit({ type: 'gui:usage', usage: { input_tokens: 1000, cache_read_input_tokens: 17000, context_window: 20000 } });
    emit({ type: 'gui:tool', id: 'done', status: 'completed', output: 'Done' });
    await harness.flush();
    assert.match(harness.sent.at(-1).prompt, /compact working context/);
    emit({ type: 'gui:usage', usage: { input_tokens: 999999, context_window: 1000000 } });
    harness.finish(engine, 'success', 'Working summary');
    await harness.flush();
    const conversation = harness.manager.get(run.sessionId);
    const notice = harness.manager.rows(conversation).findLast(row => row.compaction);
    assert.equal(notice.compaction.reason, 'tool-boundary');
    assert.equal(notice.compaction.source, 'usage');
    assert.equal(notice.compaction.used, 18000);
    assert.equal(notice.compaction.cap, 20000);
    assert.doesNotMatch(notice.text, /exceeded/);
    assert.ok(logs.some(text => text.includes('tool-boundary')));
    assert.equal(conversation.segments[engine].contextUsage, undefined);
    harness.finish(engine);
    await run.done;
  }
});

test('pre-send usage triggers compaction and changed settings discard stale usage', async t => {
  const harness = fixture(t, { modelContextWindow: () => 200000 });
  const run = await harness.manager.send('codex', { prompt: 'Work' });
  const manager = harness.manager, conversation = manager.get(run.sessionId);
  manager.capture('codex', { type: 'gui:usage', runId: harness.sent.at(-1).session.gen, usage: { input_tokens: 18000, context_window: 20000 } });
  harness.finish('codex');
  const settings = manager.settings('codex', conversation.id);
  for (const patch of [{ model: 'other' }, { connection: 'subscription' }, { contextWindow: 10000 }]) {
    const pressure = manager.contextPressure(conversation, 'codex', { ...settings, ...patch });
    assert.equal(pressure.source, 'estimate');
    assert.equal(pressure.cap, patch.contextWindow || 200000);
  }
  const pending = manager.send('codex', { sessionId: conversation.id, prompt: 'Next' });
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish('codex', 'success', 'Summary');
  const next = await pending;
  assert.equal(manager.rows(conversation).findLast(row => row.compaction).compaction.reason, 'before-send');
  harness.finish('codex');
  await next.done;
});

test('large replay below the token window is not compacted at the old character cutoff', async t => {
  const harness = fixture(t), manager = harness.manager;
  const conversation = manager.create('codex');
  manager.append(conversation, { role: 'user', text: 'Earlier task' });
  manager.append(conversation, { role: 'assistant', text: 'x'.repeat(250000) });
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  assert.ok(harness.sent.at(-1).prompt.length > 220000);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish('codex');
  await run.done;
});

test('Codex API compacts a large live context before send even when native compaction is available', async t => {
  const harness = fixture(t), manager = harness.manager;
  const compacted = [];
  harness.drivers.codex.nativeCompaction = true;
  harness.drivers.codex.settings = () => ({ model: 'fixture', connection: 'api' });
  const conversation = manager.create('codex');
  conversation.engineSettings.codex = { model: 'fixture', connection: 'api', contextWindow: 1000000 };
  manager.append(conversation, { role: 'user', text: 'Original task' });
  manager.append(conversation, { role: 'assistant', text: 'Earlier answer' });
  conversation.segments.codex = {
    nativeId: 'live-native', isolated: true, cursor: conversation.seq,
    contextSettings: { model: 'fixture', connection: 'api', contextWindow: 1000000 },
    nativeContextWindow: 1000000,
    contextUsage: { used: 720000, cap: 1000000, model: 'fixture', connection: 'api', contextWindow: 1000000 },
  };
  manager.save(conversation);
  manager.compact = async (id, options) => {
    compacted.push(options);
    conversation.segments.codex.cursor = conversation.seq;
    conversation.segments.codex.contextUsage = {
      used: 1000, cap: 1000000, model: 'fixture', connection: 'api', contextWindow: 1000000,
    };
    return { ok: true };
  };
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  assert.equal(compacted.length, 1);
  assert.equal(compacted[0].trigger.reason, 'before-send');
  assert.equal(compacted[0].trigger.source, 'usage');
  assert.equal(compacted[0].portable, true);
  assert.equal(harness.sent.at(-1).prompt, 'Continue');
  harness.finish('codex');
  await run.done;
});

test('a large cold replay compacts below the configured context ratio', async t => {
  const harness = fixture(t), manager = harness.manager;
  harness.drivers.codex.nativeCompaction = true;
  harness.drivers.codex.settings = () => ({ model: 'fixture', connection: 'api' });
  const conversation = manager.create('codex');
  conversation.engineSettings.codex = { model: 'fixture', connection: 'api', contextWindow: 1000000 };
  manager.append(conversation, { role: 'user', text: 'Earlier task' });
  manager.append(conversation, { role: 'assistant', text: 'Earlier answer' });
  conversation.segments.codex = {
    nativeId: 'cold-native', isolated: true, cursor: 0,
    contextSettings: { model: 'fixture', connection: 'api', contextWindow: 1000000 },
    nativeContextWindow: 1000000,
  };
  manager.save(conversation);
  manager.contextEstimate = () => 400000;
  let compaction;
  manager.compact = async (id, options) => {
    compaction = options;
    conversation.segments.codex.cursor = conversation.seq;
    return { ok: true };
  };
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  assert.equal(compaction.trigger.reason, 'before-send');
  assert.equal(compaction.trigger.replayed, 400000);
  assert.equal(compaction.trigger.nativeCompaction.eligible, true);
  assert.equal(compaction.portable, true);
  harness.finish('codex');
  await run.done;
});

test('a large revised turn compacts before forking the old native thread', async t => {
  const harness = fixture(t, { summarize: { available: () => true, run: async () => ({ text: 'COMPACTED_REVISION_CONTEXT' }) } });
  const manager = harness.manager;
  harness.drivers.codex.nativeCompaction = true;
  harness.drivers.codex.settings = () => ({ model: 'fixture', connection: 'api' });
  const conversation = manager.create('codex');
  conversation.engineSettings.codex = { model: 'fixture', connection: 'api', contextWindow: 1000000 };
  manager.append(conversation, { role: 'user', text: 'Original task' });
  manager.append(conversation, { role: 'assistant', text: 'Earlier answer' });
  const original = manager.append(conversation, { role: 'user', text: 'ORIGINAL_REQUEST' });
  manager.append(conversation, { role: 'assistant', text: 'DISCARDED_REPLY' });
  conversation.segments.codex = {
    nativeId: 'old-native', isolated: true, cursor: conversation.seq,
    contextSettings: { model: 'fixture', connection: 'api', contextWindow: 1000000 },
    nativeContextWindow: 1000000,
    contextUsage: { used: 720000, cap: 1000000, model: 'fixture', connection: 'api', contextWindow: 1000000 },
    editCheckpoint: { userSeq: original.seq, lastTurnId: 'old-turn' },
  };
  manager.save(conversation);
  const run = await manager.send('codex', {
    sessionId: conversation.id, editSeq: original.seq, prompt: 'REVISED_REQUEST',
  });
  const sent = harness.sent.at(-1);
  assert.equal(sent.opts.sessionId, undefined, 'the oversized edit must not fork the old native thread');
  assert.equal(sent.opts.fork, undefined);
  assert.match(sent.prompt, /COMPACTED_REVISION_CONTEXT/);
  assert.match(sent.prompt, /REVISED_REQUEST/);
  assert.doesNotMatch(sent.prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY/);
  harness.finish('codex');
  await run.done;
});

test('native compaction lowers pressure and replacing the native session clears usage', async t => {
  const harness = fixture(t, { modelContextWindow: () => 20000 });
  const run = await harness.manager.send('codex', { prompt: 'Work' });
  const manager = harness.manager, conversation = manager.get(run.sessionId);
  const emit = event => manager.capture('codex', { ...event, runId: harness.sent.at(-1).session.gen });
  emit({ type: 'gui:usage', usage: { input_tokens: 19000, context_window: 20000 } });
  emit({ type: 'gui:usage', usage: { input_tokens: 2000, context_window: 20000 } });
  emit({ type: 'gui:tool', id: 'large', status: 'completed', output: 'x'.repeat(90000) });
  assert.equal(manager.recovering.size, 0);
  assert.equal(manager.contextPressure(conversation, 'codex', manager.settings('codex', conversation.id)).used, 2000);
  emit({ type: 'system', subtype: 'init', session_id: 'replacement-native' });
  assert.equal(conversation.segments.codex.contextUsage, undefined);
  assert.equal(manager.contextPressure(conversation, 'codex', manager.settings('codex', conversation.id)).source, 'estimate');
  harness.finish('codex');
  await run.done;
});

test('accepted route input does not make a Codex native compactor ineligible after compaction', async t => {
  const h = fixture(t), { provider, capacity } = capacityFixture(h);
  delete provider.models[0].maxContext;
  capacity.observe({ provider, model: provider.models[0], protocol: 'openai', ok: true, tokens: { input: 26603 } });
  h.drivers.codex.nativeAutoCompaction = true;
  const run = await h.manager.send('codex', { prompt: 'Complete the task' });
  const c = h.manager.get(run.sessionId), settings = h.manager.settings('codex', c.id);
  const emit = event => h.manager.capture('codex', { ...event, runId: h.sent.at(-1).session.gen });
  assert.equal(h.manager.routeContextBudget('codex', settings).source, 'accepted-lower-bound');
  emit({ type: 'gui:usage', usage: { input_tokens: 24000, context_window: 25272 } });
  assert.equal(h.manager.contextPressure(c, 'codex', settings).cap, 25272,
    'an accepted input is not a ceiling below the native window');
  emit({ type: 'gui:tool', id: 'large', status: 'completed', output: 'x'.repeat(90000) });
  assert.equal(h.manager.recovering.size, 0);
  emit({ type: 'gui:compaction', state: 'completed' });
  assert.equal(c.segments.codex.contextUsage, undefined);
  assert.equal(h.manager.contextPressure(c, 'codex', settings).cap, 25272,
    'the confirmed native window survives compaction until a new usage report arrives');
  emit({ type: 'gui:tool', id: 'next', status: 'completed', output: 'x'.repeat(90000) });
  assert.equal(h.manager.recovering.size, 0);
  assert.equal(h.manager.usesNativeCompaction(c, 'codex', settings), true);
  h.finish('codex'); await run.done;
});

test('the estimate follows the compaction summary, and an explicit contextWindow wins over the catalog', async t => {
  const f = fixture(t);
  const c = f.manager.create('claude', null, 'Estimate');
  f.manager.append(c, { role: 'tool', text: 'x'.repeat(30000) });
  f.manager.save(c);
  const full = f.manager.estimateTokens(c);
  assert.ok(full > 9000);
  f.manager.append(c, { role: 'notice', text: 'Context compacted: summary saved', file: path.join(f.root, 'summary.md') });
  fs.writeFileSync(path.join(f.root, 'summary.md'), 'short summary');
  f.manager.save(c);
  const shrunk = f.manager.estimateTokens(c);
  assert.ok(shrunk < full / 10);
  let catalogCalls = 0;
  f.manager.modelContextWindow = () => { catalogCalls++; return 99999; };
  const settings = f.manager.settings('claude', c.id);
  settings.contextWindow = 5000;
  assert.equal(f.manager.contextCap('claude', settings), 5000);
  assert.equal(catalogCalls, 0);
  delete settings.contextWindow;
  assert.equal(f.manager.contextCap('claude', settings), 99999);
  f.manager.modelContextWindow = () => undefined;
  assert.equal(f.manager.contextCap('claude', settings), 200000);
});

test('all engines compact at tool boundaries and resume the same logical turn without duplicating the user request', async t => {
  for (const engine of ENGINES) {
    const f = fixture(t, { modelContextWindow: () => 20000 });
    const run = await f.manager.send(engine, { prompt: 'Finish the original task', attachments: [{ path: 'input.txt' }] });
    const original = f.sent.at(-1).session;
    const emit = event => f.manager.capture(engine, { ...event, runId: original.gen });
    emit({ type: 'gui:tool', id: 'write', status: 'in_progress', output: 'x'.repeat(52000) });
    assert.equal(f.manager.recovering.size, 0);
    emit({ type: 'gui:tool', id: 'write', status: 'completed', output: 'File written successfully\n' + 'x'.repeat(52000) });
    assert.equal(f.manager.recovering.has(run.sessionId), true);
    assert.equal(f.manager.busy(run.sessionId), true);
    assert.equal(f.manager.live(engine, run.sessionId).live.runId, run.runId);
    assert.equal(f.events.filter(event => event.type === 'result').length, 0);
    await f.flush();
    let chunks = 0;
    while (/compact working context/.test(f.sent.at(-1).prompt)) {
      assert.ok(f.sent.at(-1).prompt.length <= 36000);
      assert.equal(f.sent.at(-1).opts.sessionId, null);
      assert.ok(++chunks < 10);
      f.finish(engine, 'success', 'Summary: original task; file already written. Next: verify.');
      await f.flush();
    }
    assert.ok(chunks >= 2);
    assert.match(f.sent.at(-1).prompt, /file already written/);
    assert.match(f.sent.at(-1).prompt, /Do not restart or repeat completed actions/);
    assert.notEqual(f.sent.at(-1).session.sessionId, original.sessionId);
    assert.equal(f.manager.active.get(run.sessionId).facade.gen, run.runId);
    assert.equal(f.events.filter(event => event.type === 'conversation:started').length, 1);
    assert.equal(f.manager.messages(f.manager.get(run.sessionId)).filter(row => row.role === 'user').length, 1);
    assert.equal(emit({ type: 'result', subtype: 'success', result: 'Stale native result' }), false);
    f.finish(engine, 'success', 'Verified and done');
    assert.equal((await run.done).result, 'Verified and done');
    assert.equal(f.events.filter(event => event.type === 'result').length, 1);
    assert.equal(f.manager.busy(run.sessionId), false);
  }
});

test('parallel Claude tools and pending approvals delay proactive compaction', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const run = await f.manager.send('claude', { prompt: 'Work' });
  const emit = event => f.manager.capture('claude', { ...event, runId: f.sent.at(-1).session.gen });
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'first' }, { type: 'tool_use', id: 'second' }] } });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'first', content: 'x'.repeat(52000) }] } });
  assert.equal(f.manager.recovering.size, 0);
  emit({ type: 'gui:permission', requestId: 'approval' });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'second', content: 'Done' }] } });
  assert.equal(f.manager.recovering.size, 0);
  await f.manager.cancel({ sessionId: run.sessionId, runId: run.runId });
  assert.equal((await run.done).subtype, 'stopped');
});

test('automatic compaction waits for native stop acknowledgement and a user stop prevents recovery', async t => {
  for (const stopByUser of [false, true]) {
    const f = fixture(t, { modelContextWindow: () => 20000 });
    const run = await f.manager.send('codex', { prompt: 'Finish the task' });
    const original = f.sent.at(-1).session;
    let interrupts = 0;
    original.interrupt = () => { interrupts++; };
    f.manager.capture('codex', { type: 'gui:tool', id: 'tool', status: 'completed', output: 'x'.repeat(52000), runId: original.gen });
    await f.flush();
    assert.equal(interrupts, 1);
    assert.equal(f.sent.length, 1);
    assert.equal(f.manager.busy(run.sessionId), true);
    if (stopByUser) await f.manager.cancel({ sessionId: run.sessionId, runId: run.runId });
    f.finish('codex', 'stopped', 'Stopped', original);
    await f.flush();
    if (stopByUser) {
      assert.equal((await run.done).subtype, 'stopped');
      assert.equal(f.sent.length, 1);
    } else {
      assert.match(f.sent.at(-1).prompt, /compact working context/);
      while (/compact working context/.test(f.sent.at(-1).prompt)) {
        f.finish('codex', 'success', 'Tool finished. Verify next.');
        await f.flush();
      }
      f.finish('codex', 'success', 'Verified');
      assert.equal((await run.done).result, 'Verified');
    }
    assert.equal(f.events.filter(event => event.type === 'result').length, 1);
    assert.equal(f.manager.busy(run.sessionId), false);
  }
});

test('learned context budgets persist and stay isolated by model, connection and route', async context => {
  let route = 'provider-one';
  const harness = fixture(context, { modelContextWindow: () => 128000, contextRoute: () => route });
  const manager = harness.manager, conversation = manager.create('kimi');
  const settings = manager.settings('kimi', conversation.id);
  assert.equal(manager.reduceContextBudget(conversation, 'kimi', settings, 'maximum context length is 32,768 tokens'), 32768);
  assert.equal(manager.contextPressure(conversation, 'kimi', settings).cap, 32768);
  assert.equal(manager.reduceContextBudget(conversation, 'kimi', settings, 'context_length_exceeded'), 16384);
  assert.equal(manager.summaryTransportCap(conversation, 'kimi', settings), 32768,
    'later heuristic backoff must retain the explicit provider limit for summaries');
  for (const patch of [{ model: 'other' }, { connection: 'subscription' }])
    assert.equal(manager.contextPressure(conversation, 'kimi', { ...settings, ...patch }).cap, 128000);
  route = 'provider-two';
  assert.equal(manager.contextPressure(conversation, 'kimi', settings).cap, 128000);
  route = 'provider-one';
  const restarted = harness.restart();
  assert.equal(restarted.contextPressure(restarted.get(conversation.id), 'kimi', settings).cap, 16384);
  assert.equal(restarted.summaryTransportCap(restarted.get(conversation.id), 'kimi', settings), 32768);
});

test('subscription context backoff and native usage stay with the account that reported them', async context => {
  const harness = subscriptionFixture(context, 'codex');
  const manager = harness.manager;
  harness.drivers.codex.nativeCompaction = true;
  const first = await manager.send('codex', { prompt: 'Work on account A' });
  const conversation = manager.get(first.sessionId), session = harness.sent.at(-1).session;
  manager.capture('codex', { type: 'gui:usage', runId: session.gen,
    usage: { input_tokens: 5000, context_window: 20000 } });
  harness.finish('codex'); await first.done;
  const accountA = { ...manager.settings('codex', conversation.id), subscriptionId: 'a' };
  const accountB = { ...accountA, subscriptionId: 'b' };
  assert.equal(manager.usesNativeCompaction(conversation, 'codex', accountA), true);
  assert.equal(manager.usesNativeCompaction(conversation, 'codex', accountB), false);
  assert.equal(manager.contextPressure(conversation, 'codex', accountB).source, 'estimate');
  assert.equal(manager.reduceContextBudget(conversation, 'codex', accountA, 'maximum context length is 8192 tokens'), 8192);
  assert.equal(manager.contextPressure(conversation, 'codex', accountA).cap, 8192);
  assert.ok(manager.contextPressure(conversation, 'codex', accountB).cap > 8192);
  const restored = harness.restart();
  assert.equal(restored.contextPressure(restored.get(conversation.id), 'codex', accountA).cap, 8192);
  assert.ok(restored.contextPressure(restored.get(conversation.id), 'codex', accountB).cap > 8192);
});

// Exercise the actual Goal controller and steering/edit commands against a
// clock advanced by five hours. The native fixture retains its thread across
// rounds and reports interruption acknowledgement like Codex app-server does.
async function longGoalFixture(context) {
  const h = subscriptionFixture(context), turns = new Map();
  let turn = 0;
  h.drivers.codex.nativeAutoCompaction = true;
  h.drivers.codex.nativeCompaction = true;
  const ensure = h.drivers.codex.ensure;
  h.drivers.codex.ensure = options => {
    const session = ensure(options), send = session.sendUserMessage;
    session.sendUserMessage = prompt => {
      const base = options.lastTurnId || turns.get(session.sessionId);
      send(prompt);
      h.manager.capture('codex', { type: 'system', subtype: 'init', runId: session.gen,
        session_id: session.sessionId, editBaseTurnId: base });
      session.turnId = 'native-turn-' + (++turn);
      turns.set(session.sessionId, session.turnId);
      return true;
    };
    session.steerUserMessage = async () => ({ turnId: session.turnId });
    session.interrupt = () => {
      session.running = false;
      h.manager.capture('codex', { type: 'result', subtype: 'stopped', result: '', runId: session.gen,
        session_id: session.sessionId, nativeContextRetained: true });
    };
    return session;
  };
  context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const started = await h.manager.command('codex', 'goal-start', { objective: 'Implement the complete multi-stage plan' });
  const c = h.manager.get(started.sessionId), goal = h.manager.goalFor(c.id);
  for (let round = 0; round < 12; round++) {
    goal.drive(); await h.flush();
    const session = h.sent.at(-1).session;
    h.manager.capture('codex', { type: 'gui:tool', id: 'work-' + round, name: 'exec', status: 'completed',
      output: 'ROUND_' + round + '_WORK ' + 'x'.repeat(round === 11 ? 66000 : 790000), runId: session.gen });
    if (round < 9) {
      for (const state of ['running', 'completed']) h.manager.capture('codex', { type: 'gui:compaction', state, runId: session.gen });
    }
    context.mock.timers.tick(25 * 60000);
    if (round < 11) h.finish('codex', 'success', 'Work remains; continue the plan.');
  }
  assert.equal(goal.view().roundsStarted, 12);
  assert.equal(h.manager.rows(c).filter(row => row.compaction?.native).length, 9);
  h.manager.compact = async () => { throw new Error('Long Goal follow-up must not summarize the full history'); };
  return { h, id: c.id, nativeId: c.segments.codex.nativeId, lastTurnId: c.segments.codex.editCheckpoint.lastTurnId };
}

for (const restart of [false, true]) for (const mode of ['follow-up', 'edit-steered'])
test(`five-hour Goal -> pause -> ${mode}, restart=${restart}, reuses native context`, async context => {
  const { h, id, nativeId, lastTurnId } = await longGoalFixture(context);
  let manager = h.manager, c = manager.get(id), query;
  if (mode === 'edit-steered') {
    query = await manager.steer('codex', { sessionId: id, runId: manager.active.get(id).facade.gen, prompt: 'ORIGINAL_PROGRESS_QUERY' });
    manager.append(c, { role: 'tool', engine: 'codex', text: 'DISCARDED_AFTER_QUERY' });
  }
  await manager.command('codex', 'goal-pause', { sessionId: id });
  assert.equal(manager.goalFor(id).view().elapsedMs, 5 * 60 * 60000);
  assert.equal(c.segments.codex.cursor, c.seq);
  if (restart) {
    h.manager = manager = h.restart(); c = manager.get(id);
    manager.compact = async () => { throw new Error('Restart must retain the native Goal context'); };
  }
  const count = h.sent.length;
  const revised = await manager.send('codex', { sessionId: id, prompt: 'Explain why progress is slow',
    ...(query ? { editSeq: query.userSeq } : {}) });
  const sent = h.sent.at(-1);
  assert.equal(h.sent.length, count + 1);
  assert.equal(sent.opts.sessionId, nativeId);
  assert.ok(sent.prompt.length < 100000);
  assert.doesNotMatch(sent.prompt, /ROUND_0_WORK|ORIGINAL_PROGRESS_QUERY|DISCARDED_AFTER_QUERY/);
  if (mode === 'edit-steered') {
    assert.equal(sent.opts.fork, true);
    assert.equal(sent.opts.lastTurnId, lastTurnId);
    assert.match(sent.prompt, /ROUND_11_WORK/);
  } else {
    assert.equal(sent.opts.fork, undefined);
    assert.equal(sent.prompt, 'Explain why progress is slow');
  }
  h.finish('codex', 'success', 'Progress explanation'); await revised.done;
  // A second edit must retain the same replay prefix as the first fork.
  const again = await manager.send('codex', { sessionId: id, editSeq: revised.userSeq, prompt: 'Explain the remaining work' });
  assert.ok(h.sent.at(-1).prompt.length < 100000);
  if (mode === 'edit-steered') assert.match(h.sent.at(-1).prompt, /ROUND_11_WORK/);
  assert.doesNotMatch(h.sent.at(-1).prompt, /ROUND_0_WORK|ORIGINAL_PROGRESS_QUERY|DISCARDED_AFTER_QUERY|Progress explanation/);
  h.finish('codex'); await again.done;
  assert.equal(manager.goalFor(id).view().phase, 'paused');
  assert.equal(manager.goalFor(id).view().roundsStarted, 12);
  assert.equal(manager.goalFor(id).timer, null);
});

function capacityFixture(harness) {
  const provider = { id: 'provider', enabled: true, baseUrl: 'https://mock.invalid/v1', protocol: 'dual',
    keys: [{ id: 'key', key: 'local-only', enabled: true }], models: [{ id: 'fixture', upstream: 'fixture', protocol: 'auto', maxContext: 131072 }] };
  const config = { enabled: true, providers: [provider] };
  const capacity = require('../src/api/context-capacity').createContextCapacity({ file: path.join(harness.root, 'capacity.json'),
    getConfig: () => config, fetchImpl: () => { throw new Error('No upstream requests'); } });
  harness.args.contextCapacity = harness.manager.contextCapacity = capacity;
  const limit = (tokens, protocol = 'anthropic') => capacity.observe({ provider, key: provider.keys[0], model: provider.models[0], protocol,
    ok: false, status: 400, detail: { error: { message: 'maximum context length is ' + tokens + ' tokens' } } });
  return { provider, capacity, limit };
}

test('route evidence bounds native usage, excludes subscriptions, and preserves backoff across provider keys', t => {
  const h = fixture(t), { provider, limit } = capacityFixture(h);
  const manager = h.manager, conversation = manager.create('claude');
  const settings = { model: 'fixture', connection: 'api', contextWindow: 131072 };
  conversation.segments.claude = { nativeId: 'native', isolated: true, contextSettings: settings,
    contextUsage: { ...settings, cap: 131072, used: 14000 } };
  h.drivers.claude.nativeAutoCompaction = true;
  limit(16000);
  const pressure = manager.contextPressure(conversation, 'claude', settings);
  assert.equal(pressure.cap, 16000);
  assert.equal(pressure.source, 'usage');
  assert.equal(pressure.budgetSource, 'confirmed-upper-bound');
  assert.equal(pressure.capacity[0].confirmedUpperBound, 16000);
  assert.equal(manager.usesNativeCompaction(conversation, 'claude', settings), false);
  assert.equal(manager.contextCap('codex', settings), 131072, 'Chat Completions does not use Messages evidence');
  assert.equal(manager.contextCap('claude', { ...settings, connection: 'subscription' }), 131072);
  assert.equal(manager.reduceContextBudget(conversation, 'claude', settings, 'context_length_exceeded'), 8000);
  const restored = h.restart();
  assert.equal(restored.contextPressure(restored.get(conversation.id), 'claude', settings).cap, 8000);
  provider.keys[0].key = 'replacement';
  assert.equal(restored.contextPressure(restored.get(conversation.id), 'claude', settings).cap, 8000);
  provider.keys.push({ id: 'second', key: 'second-local-only', enabled: true });
  provider.keys[0].enabled = false;
  assert.equal(restored.contextPressure(restored.get(conversation.id), 'claude', settings).cap, 8000);
  provider.baseUrl = 'https://other.mock.invalid/v1';
  assert.equal(restored.contextPressure(restored.get(conversation.id), 'claude', settings).cap, 131072);
});

test('a newly learned route limit triggers compaction before a native session reaches its old window', async t => {
  const summaries = [];
  const h = fixture(t, { summarize: { available: () => true, run: async request => { summaries.push(request); return { text: 'ROUTE_BUDGET_SUMMARY' }; } } });
  const { limit } = capacityFixture(h);
  h.drivers.claude.nativeAutoCompaction = true;
  const first = await h.manager.send('claude', { prompt: 'Remember the task' });
  h.finish('claude'); await first.done;
  const conversation = h.manager.get(first.sessionId);
  h.manager.append(conversation, { role: 'tool', text: 'Completed work. '.repeat(6000) });
  conversation.segments.claude.cursor = conversation.seq;
  h.manager.save(conversation);
  limit(16000);
  const second = await h.manager.send('claude', { sessionId: first.sessionId, prompt: 'Continue' });
  assert.ok(summaries.length > 0);
  assert.equal(conversation.lastCompaction.cap, 16000);
  assert.match(h.sent.at(-1).prompt, /ROUTE_BUDGET_SUMMARY/);
  h.finish('claude'); await second.done;
});

test('router compaction sizes its requests using the summary transport protocol', async t => {
  const calls = [];
  const h = fixture(t, { summarize: { available: () => true, run: async options => { calls.push(options); return { text: 'SHORT_SUMMARY' }; } } });
  const { limit } = capacityFixture(h);
  limit(8192, 'openai');
  const conversation = h.manager.create('claude');
  assert.equal(h.manager.contextCap('claude', { model: 'fixture' }), 131072);
  h.manager.append(conversation, { role: 'user', text: 'Retain this task' });
  h.manager.append(conversation, { role: 'assistant', text: 'x'.repeat(30000) });
  await h.manager.compact(conversation.id);
  assert.ok(calls.filter(call => call.kind === 'map').length > 1);
  assert.ok(calls.every(call => call.system.length + call.user.length < 8192 * 1.8));
  assert.ok(calls.every(call => call.maxTokens <= Math.floor(8192 * 0.2)));
  assert.equal(h.sent.length, 0);
});

// A summarizer context error must bound only that summary run. Lowering the
// conversation's own window made every later send re-run the same doomed
// compaction, which is what the codex -> antigravity first session reported.
test('a summarizer context error never lowers the conversation budget', async context => {
  const harness = fixture(context, { modelContextWindow: () => 200000 });
  const manager = harness.manager, conversation = manager.create('kimi');
  const settings = manager.settings('kimi', conversation.id);
  manager.append(conversation, { role: 'user', text: 'TASK' });
  manager.append(conversation, { role: 'assistant', text: 'x'.repeat(120000) });
  assert.equal(manager.contextPressure(conversation, 'kimi', settings).cap, 200000);
  const pending = manager.compact(conversation.id);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish('kimi', 'error', 'maximum context length is 4096 tokens');
  let guard = 0;
  while (manager.busy(conversation.id) && guard++ < 40) {
    await harness.flush();
    harness.finish('kimi', 'success', 'SUMMARY');
  }
  assert.ok((await pending).file);
  assert.equal(manager.contextPressure(conversation, 'kimi', settings).cap, 200000);
  assert.equal(conversation.contextBudgets, undefined);
});

test('summary overflow shrinks fresh requests and retries the same history fragment', async context => {
  const harness = fixture(context, { modelContextWindow: () => 20000 });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'START-OF-HISTORY ' + 'x'.repeat(30000) + ' END-OF-HISTORY' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  const originalSize = harness.sent.at(-1).prompt.length;
  harness.finish('kimi', 'error', 'maximum context length is 8000 tokens');
  await harness.flush();
  assert.ok(harness.sent.at(-1).prompt.length < originalSize);
  assert.match(harness.sent.at(-1).prompt, /START-OF-HISTORY/);
  let fragments = 0;
  while (manager.busy(conversation.id)) {
    assert.ok(++fragments < 10);
    assert.equal(harness.sent.at(-1).opts.sessionId, null);
    harness.finish('kimi', 'success', 'Saved task and progress');
    await harness.flush();
  }
  assert.ok((await pending).file);
  assert.ok(harness.sent.some(request => request.prompt.includes('END-OF-HISTORY')));
  assert.equal(conversation.compactionRecovery, undefined);
  // The summarizer error bounded this summary run only; the fragment still
  // shrank, but the conversation's own window is untouched.
  assert.equal(manager.contextPressure(conversation, 'kimi', manager.settings('kimi', conversation.id)).cap, 20000);
});

test('summary rescue preserves every history fragment when a shortened draft overflows', async context => {
  const harness = fixture(context, { modelContextWindow: () => 20000 });
  const manager = harness.manager, conversation = manager.create('dsh');
  manager.append(conversation, { role: 'user', text: 'HISTORY-START ' + 'x'.repeat(60000) + ' HISTORY-END' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  harness.finish('dsh', 'success', 's'.repeat(11000));
  await harness.flush();
  harness.finish('dsh', 'error', 'maximum context length is 4000 tokens');
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /HISTORY-START/);
  assert.ok(harness.sent.at(-1).prompt.length <= 7200);
  let fragments = 0;
  while (manager.busy(conversation.id)) {
    assert.ok(++fragments < 20);
    harness.finish('dsh', 'success', 'Small summary');
    await harness.flush();
  }
  assert.ok((await pending).file);
  assert.ok(harness.sent.some(request => request.prompt.includes('HISTORY-END')));
});

test('pi-ai context overflow wording triggers compression retry instead of failing compaction', async context => {
  const harness = fixture(context, { modelContextWindow: () => 20000 });
  const manager = harness.manager, conversation = manager.create('dsh');
  manager.append(conversation, { role: 'user', text: 'HISTORY-START ' + 'x'.repeat(30000) + ' HISTORY-END' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  const originalSize = harness.sent.at(-1).prompt.length;
  harness.finish('dsh', 'error', 'Internal error: turn failed: pi-ai detected context overflow for model "openai/openai/gpt-6-astra"');
  await harness.flush();
  assert.ok(harness.sent.at(-1).prompt.length < originalSize);
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  let fragments = 0;
  while (manager.busy(conversation.id)) {
    assert.ok(++fragments < 10);
    harness.finish('dsh', 'success', 'Compact summary retained');
    await harness.flush();
  }
  assert.ok((await pending).file);
});

test('summary rescue exhaustion retains native mapping, full history and a partial checkpoint', async context => {
  const harness = fixture(context, { modelContextWindow: () => 100000 });
  const run = await harness.manager.send('kimi', { prompt: 'Original task' });
  harness.finish('kimi'); await run.done;
  const manager = harness.manager, conversation = manager.get(run.sessionId);
  manager.append(conversation, { role: 'tool', text: 'x'.repeat(200000) });
  const snapshot = JSON.stringify(conversation.segments);
  const pending = manager.compact(conversation.id);
  const rejected = assert.rejects(pending, /context_length_exceeded[\s\S]*original history is retained/);
  await harness.flush();
  harness.finish('kimi', 'success', 'Checkpoint: file already written');
  await harness.flush();
  for (let attempt = 0; attempt < 5; attempt++) {
    harness.finish('kimi', 'error', 'context_length_exceeded');
    await harness.flush();
  }
  await rejected;
  assert.equal(manager.busy(conversation.id), false);
  assert.equal(JSON.stringify(conversation.segments), snapshot);
  assert.equal(conversation.compactionRecovery.summary, 'Checkpoint: file already written');
  assert.equal(conversation.compactionRecovery.partial, true);
  assert.equal(manager.rows(conversation).filter(row => row.role === 'notice' && row.file).length, 0);
  assert.ok(manager.rows(conversation).some(row => row.text.length === 200000));
  assert.equal(harness.restart().get(conversation.id).compactionRecovery.summary, 'Checkpoint: file already written');
});

test('native compaction overflow falls back to a fresh portable summary without disabling native support', async context => {
  const harness = await nativeFixture(context, async () => { throw new Error('maximum context length is 8192 tokens'); });
  const pending = harness.manager.compact(harness.conversation.id);
  await harness.flush();
  assert.equal(harness.sent.at(-1).opts.sessionId, null);
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish('codex', 'success', 'Task checkpoint');
  assert.ok((await pending).file);
  assert.equal(harness.conversation.segments.codex.nativeCompactionUnsupported, undefined);
});

for (const message of ['Not enough messages to compact.', 'Not enough messages to compact', '  NOT ENOUGH MESSAGES TO COMPACT.\n'])
for (const automatic of [false, true]) test(`Claude too-few-messages compaction falls back without disabling native support (${automatic ? 'recovery' : 'manual'}, ${JSON.stringify(message)})`, async context => {
  const harness = fixture(context), manager = harness.manager;
  let nativeCalls = 0, nativeCap;
  harness.drivers.claude.nativeCompaction = true;
  const ensure = harness.drivers.claude.ensure;
  harness.drivers.claude.ensure = options => {
    const session = ensure(options);
    session.compact = async () => {
      nativeCalls++;
      nativeCap = manager.contextPressure(conversation, 'claude', manager.settings('claude', conversation.id)).cap;
      throw new Error(message);
    };
    return session;
  };
  const conversation = manager.create('claude');
  manager.append(conversation, { role: 'user', text: 'HISTORY_TASK' });
  manager.append(conversation, { role: 'tool', text: 'FILE_ALREADY_WRITTEN' });
  const run = await manager.send('claude', { sessionId: conversation.id, prompt: 'Finish the work' });
  const nativeId = conversation.segments.claude.nativeId;
  let settled = false;
  run.done.then(() => { settled = true; });
  harness.finish('claude', automatic ? 'error' : 'success', automatic ? 'Prompt is too long' : 'Finished first turn');
  const pending = automatic ? run.done : manager.compact(conversation.id);
  await harness.flush();
  assert.equal(nativeCalls, 1);
  if (automatic) assert.equal(settled, false);
  assert.equal(harness.sent.at(-1).opts.sessionId, null);
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  assert.match(harness.sent.at(-1).prompt, /HISTORY_TASK/);
  assert.match(harness.sent.at(-1).prompt, /FILE_ALREADY_WRITTEN/);
  harness.finish('claude', 'success', 'Task checkpoint; file already written');
  await harness.flush();
  assert.equal(conversation.lastCompaction.reason, 'native-too-few-messages');
  assert.equal(conversation.lastCompaction.outcome, 'completed');
  assert.equal(conversation.segments.claude.nativeCompactionUnsupported, undefined);
  assert.equal(manager.contextPressure(conversation, 'claude', manager.settings('claude', conversation.id)).cap, nativeCap);
  assert.equal(conversation.retiredSegments.at(-1).nativeId, nativeId);
  assert.equal(manager.rows(conversation).filter(row => row.role === 'user').length, 2);
  assert.ok(manager.rows(conversation).some(row => row.text === 'FILE_ALREADY_WRITTEN'));
  if (automatic) {
    assert.match(harness.sent.at(-1).prompt, /Continue the unfinished user task/);
    assert.match(harness.sent.at(-1).prompt, /Task checkpoint/);
    assert.equal(harness.sent.at(-1).opts.sessionId, undefined);
    assert.equal(settled, false);
    harness.finish('claude', 'success', 'Recovered');
    assert.equal((await pending).result, 'Recovered');
  } else assert.ok((await pending).file);
  assert.equal(manager.busy(conversation.id), false);
  const restored = harness.restart();
  assert.equal(restored.get(conversation.id).lastCompaction.reason, 'native-too-few-messages');
  assert.match(restored.context(restored.get(conversation.id)), /Task checkpoint/);
  assert.ok(restored.rows(restored.get(conversation.id)).some(row => row.text === 'FILE_ALREADY_WRITTEN'));
});

for (const engine of ['claude', 'codex', 'kimi'])
for (const message of ['Not enough messages to compact.', 'Provider unavailable: Not enough messages to compact.', 'Not enough messages to compact. Request canceled.']) {
  if (engine === 'claude' && message === 'Not enough messages to compact.') continue;
  test(`native too-few-messages fallback rejects unrelated errors (${engine}, ${message})`, async context => {
    const harness = fixture(context), manager = harness.manager;
    harness.drivers[engine].nativeCompaction = true;
    const ensure = harness.drivers[engine].ensure;
    harness.drivers[engine].ensure = options => {
      const session = ensure(options);
      session.compact = async () => { throw new Error(message); };
      return session;
    };
    const run = await manager.send(engine, { prompt: 'Original task' });
    harness.finish(engine); await run.done;
    const conversation = manager.get(run.sessionId);
    const snapshot = JSON.stringify(conversation.segments);
    await assert.rejects(manager.compact(conversation.id), error => {
      assert.equal(error.cause.message, message);
      assert.ok(error.message.startsWith(message + '\n'));
      assert.match(error.message, /original history is retained/);
      return true;
    });
    assert.equal(harness.sent.length, 1);
    assert.equal(JSON.stringify(conversation.segments), snapshot);
    assert.equal(manager.busy(conversation.id), false);
    assert.equal(conversation.pending, null);
  });
}

for (const automatic of [false, true])
for (const mode of ['failure', 'cancel']) test(`Claude too-few-messages fallback preserves history on ${mode} (${automatic ? 'recovery' : 'manual'})`, async context => {
  const harness = fixture(context), manager = harness.manager;
  harness.drivers.claude.nativeCompaction = true;
  const ensure = harness.drivers.claude.ensure;
  harness.drivers.claude.ensure = options => {
    const session = ensure(options);
    session.compact = async () => { throw new Error('Not enough messages to compact.'); };
    return session;
  };
  const run = await manager.send('claude', { prompt: 'Original task with irreversible changes' });
  const conversation = manager.get(run.sessionId);
  manager.append(conversation, { role: 'tool', text: 'FILE_ALREADY_WRITTEN' });
  harness.finish('claude', automatic ? 'error' : 'success', automatic ? 'Prompt is too long' : 'Done');
  if (!automatic) await run.done;
  const snapshot = JSON.stringify(conversation.segments);
  const pending = automatic ? run.done : manager.compact(conversation.id);
  const rejected = automatic ? null : assert.rejects(pending, mode === 'failure' ? /Provider unavailable/ : /cancel/i);
  await harness.flush();
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  if (mode === 'cancel') await manager.cancel({ sessionId: conversation.id });
  else harness.finish('claude', 'error', 'Provider unavailable');
  if (automatic) {
    if (mode === 'cancel') assert.equal((await pending).subtype, 'stopped');
    else {
      const failed = await pending;
      assert.equal(failed.is_error, true); assert.match(failed.result, /Provider unavailable/);
      assert.notEqual(conversation.lastCompaction.route, 'local-fallback');
    }
  } else await rejected;
  await harness.flush();
  assert.equal(harness.sent.length, 2);
  assert.equal(JSON.stringify(conversation.segments), snapshot);
  assert.equal(manager.busy(conversation.id), false);
  assert.equal(conversation.pending, null);
  assert.equal(manager.rows(conversation).filter(row => row.file).length, 0);
  assert.equal(manager.rows(conversation).filter(row => row.role === 'user').length, 1);
  const restored = harness.restart();
  assert.equal(JSON.stringify(restored.get(conversation.id).segments), snapshot);
  assert.ok(restored.rows(restored.get(conversation.id)).some(row => row.text === 'FILE_ALREADY_WRITTEN'));
});

test('stopping a shrinking summary request never retries or continues the task', async context => {
  const harness = fixture(context);
  const run = await harness.manager.send('kimi', { prompt: 'Work' });
  harness.finish('kimi', 'error', 'context_length_exceeded');
  await harness.flush();
  harness.finish('kimi', 'error', 'context_length_exceeded');
  await harness.flush();
  const sent = harness.sent.length;
  await harness.manager.cancel({ sessionId: run.sessionId, runId: run.runId });
  assert.equal((await run.done).subtype, 'stopped');
  await harness.flush();
  assert.equal(harness.sent.length, sent);
  assert.equal(harness.manager.busy(run.sessionId), false);
});

test('an oversized continuation stops without sending the original task again', async context => {
  const harness = fixture(context, { modelContextWindow: () => 20000 });
  const run = await harness.manager.send('kimi', { prompt: 'x'.repeat(15000) });
  harness.finish('kimi', 'error', 'maximum context length is 4096 tokens');
  await harness.flush();
  let summaries = 0;
  while (harness.manager.busy(run.sessionId)) {
    assert.ok(++summaries < 10);
    assert.match(harness.sent.at(-1).prompt, /compact working context/);
    harness.finish('kimi', 'success', 'Compact task');
    await harness.flush();
  }
  const result = await run.done;
  assert.equal(result.is_error, true);
  assert.match(result.result, /continuation is still too large.*[\s\S]*Split oversized messages/);
  assert.equal(harness.sent.length, summaries + 1);
  assert.equal(harness.manager.busy(run.sessionId), false);
});

test('a second overflow uses a smaller local handoff, then a third stops the retry loop', async t => {
  const f = fixture(t), run = await f.manager.send('kimi', { prompt: 'Finish' });
  let settled = false; run.done.then(() => { settled = true; });
  f.finish('kimi', 'error', 'context_length_exceeded');
  await f.flush();
  assert.equal(settled, false);
  f.finish('kimi', 'success', 'Compact summary');
  await f.flush();
  f.finish('kimi', 'error', 'context_length_exceeded');
  await f.flush();
  assert.equal(settled, false);
  assert.equal(f.manager.get(run.sessionId).lastCompaction.route, 'local-fallback');
  f.finish('kimi', 'error', 'context_length_exceeded');
  assert.equal((await run.done).is_error, true);
  await f.flush();
  assert.equal(f.sent.length, 4);
  assert.equal(f.manager.busy(run.sessionId), false);
});

test('a recovery failure never becomes a learned context-capacity backoff', async t => {
  const harness = fixture(t, { modelContextWindow: () => 1000000 });
  harness.drivers.codex.nativeCompaction = true;
  const run = await harness.manager.send('codex', { prompt: 'Work' });
  const conversation = harness.manager.get(run.sessionId);
  const settings = harness.manager.settings('codex', conversation.id);
  const before = harness.manager.contextPressure(conversation, 'codex', settings).cap;
  harness.finish('codex', 'error',
    'Context recovery failed: The continuation is still too large after compaction. ' + RECOVERY_ADVICE);
  await harness.flush();
  assert.ok(harness.manager.contextPressure(conversation, 'codex', settings).cap >= before);
  assert.equal(conversation.contextBudgets, undefined);
});

test('stopping automatic compaction preserves history and never resumes the task', async t => {
  const f = fixture(t), run = await f.manager.send('codex', { prompt: 'Original task' });
  const nativeId = f.sent.at(-1).session.sessionId;
  f.finish('codex', 'error', 'maximum context length exceeded');
  await f.flush();
  assert.equal(f.manager.live('codex', run.sessionId).live.runId, run.runId);
  await f.manager.cancel({ sessionId: run.sessionId, runId: run.runId });
  assert.equal((await run.done).subtype, 'stopped');
  await f.flush();
  assert.equal(f.sent.length, 2);
  assert.equal(f.manager.get(run.sessionId).segments.codex.nativeId, nativeId);
  assert.equal(f.manager.busy(run.sessionId), false);
  assert.equal(f.manager.messages(f.manager.get(run.sessionId)).filter(row => row.file).length, 0);
});

test('summary failure ends the original task once and preserves its context', async t => {
  const f = fixture(t), run = await f.manager.send('dsh', { prompt: 'Original task' });
  f.finish('dsh', 'error', 'too many tokens');
  await f.flush();
  f.finish('dsh', 'error', 'Provider unavailable');
  await f.flush();
  assert.notEqual(f.manager.get(run.sessionId).lastCompaction.route, 'local-fallback');
  assert.match(f.manager.context(f.manager.get(run.sessionId), 'dsh'), /Original task/);
  assert.match((await run.done).result, /Provider unavailable/);
  assert.equal(f.sent.length, 2);
  assert.equal(f.events.filter(event => event.type === 'result').length, 1);
  assert.equal(f.manager.busy(run.sessionId), false);
});

test('turn metrics retain the recorded model and duration across reload without changing the answer', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Check recorded usage' });
  const session = h.sent.at(-1).session;
  const usage = { input_tokens: 11861, output_tokens: 140, cache_read_input_tokens: 0 };
  h.manager.capture('codex', { type: 'result', subtype: 'success', result: 'Verified answer',
    duration_ms: 1234, total_cost_usd: 0.0123, usage, session_id: session.sessionId, runId: session.gen });
  await run.done;
  const metrics = { duration_ms: 1234, model: 'fixture', total_cost_usd: 0.0123 };
  assert.deepEqual(h.events.findLast(event => event.type === 'result').turnMetrics, metrics);
  const manager = h.restart();
  const row = manager.load('codex', run.sessionId).messages.at(-1);
  assert.deepEqual(row.turnMetrics, metrics);
  assert.deepEqual(row.usage, usage);
  assert.equal(row.text, 'Verified answer');
  assert.equal(row.runResult, undefined);
  assert.doesNotMatch(manager.context(manager.get(run.sessionId), 'codex'), /turnMetrics|duration_ms|0\.0123/);
});

test('a turn decode window persists with the assistant row for later speed', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Measure the answer' });
  const session = h.sent.at(-1).session;
  h.manager.capture('codex', { type: 'result', subtype: 'success', result: 'Measured', duration_ms: 1200,
    speedStats: { decodeMs: 600, decodeTokens: 60 },
    usage: { input_tokens: 100, output_tokens: 60 }, session_id: session.sessionId, runId: session.gen });
  await run.done;
  const manager = h.restart();
  const row = manager.load('codex', run.sessionId).messages.at(-1);
  assert.deepEqual(row.turnMetrics.speedStats, { decodeMs: 600, decodeTokens: 60 });
  assert.equal(row.text, 'Measured');
  assert.doesNotMatch(manager.context(manager.get(run.sessionId), 'codex'), /speedStats|decodeMs/);
});

test('speed survives switching away from a completed Codex turn', async t => {
  const h = fixture(t);
  const run = await h.manager.send('codex', { prompt: 'Measure the live turn' });
  const session = h.sent.at(-1).session;
  const emit = event => h.manager.capture('codex', { conversationId: run.sessionId, session_id: session.sessionId,
    runId: session.gen, ...event });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Measured' } } });
  await new Promise(resolve => setTimeout(resolve, 20));
  emit({ type: 'result', subtype: 'success', result: 'Measured',
    usage: { input_tokens: 100, output_tokens: 60 } });
  await run.done;
  const loaded = await h.manager.command('codex', 'load-session', run.sessionId);
  assert.ok(loaded.messages.at(-1).turnMetrics.speedStats.decodeMs > 0);
  assert.equal(loaded.messages.at(-1).turnMetrics.speedStats.decodeTokens, 60);
});

test('terminal errors keep their result styling after history reload and stay out of model context', async context => {
  const harness = fixture(context);
  const run = await harness.manager.send('codex', { prompt: 'Finish the task' });
  harness.finish('codex', 'error', 'Provider unavailable');
  await run.done;
  let manager = harness.manager;
  let conversation = manager.get(run.sessionId);
  let row = manager.messages(conversation).at(-1);
  assert.equal(row.role, 'assistant');
  assert.equal(row.runResult.result, 'Provider unavailable');
  assert.equal(row.runResult.is_error, true);
  assert.ok(Number.isFinite(row.runResult.duration_ms));
  manager = harness.restart();
  conversation = manager.get(run.sessionId);
  row = manager.load('codex', run.sessionId).messages.at(-1);
  assert.equal(row.runResult.result, 'Provider unavailable');
  assert.doesNotMatch(manager.context(conversation, 'codex'), /Provider unavailable/);

  const old = manager.create('codex');
  manager.append(old, { role: 'user', text: 'Earlier task' });
  manager.append(old, { role: 'assistant', text: 'Context recovery failed: Compaction failed: the summary request returned no text.' });
  const legacy = manager.load('codex', old.id).messages.at(-1);
  assert.equal(legacy.runResult.is_error, true);
  assert.doesNotMatch(manager.context(old, 'codex'), /Context recovery failed/);
});

test('current conversation artifacts can be listed and attached by path', async context => {
  const harness = fixture(context), manager = harness.manager;
  const conversation = manager.create('codex', undefined, 'Artifact picker');
  const file = path.join(conversation.cwd, 'artifact-picker.pdf');
  fs.writeFileSync(file, 'fixture');
  context.after(() => { try { fs.unlinkSync(file); } catch {} });
  const run = await manager.send('codex', { sessionId: conversation.id, prompt: 'Create the artifact' });
  const session = harness.sent.at(-1).session;
  manager.capture('codex', { type: 'gui:tool', runId: session.gen,
    id: 'artifact-picker', name: 'write_file', input: { path: 'artifact-picker.pdf' }, status: 'completed' });
  harness.finish('codex', 'success', '[Artifact](artifact-picker.pdf)');
  await run.done;

  const listed = await manager.command('codex', 'list-attachable-artifacts', { sessionId: conversation.id });
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.artifacts.map(artifact => artifact.name), ['artifact-picker.pdf']);
  const canonicalFile = fs.realpathSync.native(file);
  assert.equal(listed.artifacts[0].path, canonicalFile);
  assert.equal(listed.artifacts[0].canonicalPath, canonicalFile);
  assert.equal(listed.artifacts[0].kind, 'pdf');
  const filtered = await manager.command('codex', 'list-attachable-artifacts',
    { sessionId: conversation.id, query: 'PICKER' });
  assert.deepEqual(filtered.artifacts.map(artifact => artifact.name), ['artifact-picker.pdf']);
  assert.deepEqual((await manager.command('codex', 'list-attachable-artifacts',
    { sessionId: conversation.id, query: 'missing' })).artifacts, []);

  fs.unlinkSync(file);
  assert.deepEqual((await manager.command('codex', 'list-attachable-artifacts',
    { sessionId: conversation.id })).artifacts, []);
});

test('conversation attachments snapshot the saved transcript and remain available after deleting the source', async context => {
  const harness = fixture(context), manager = harness.manager;
  const source = manager.create('codex', undefined, 'Broken context');
  manager.append(source, { role: 'user', engine: 'codex', text: 'Implement the feature' });
  manager.append(source, { role: 'tool', engine: 'codex', text: 'Changed src/example.js' });
  manager.append(source, { role: 'assistant', engine: 'codex', text: 'Connection failed',
    runResult: { subtype: 'error', is_error: true, result: 'Connection failed' } });
  const listed = await manager.command('claude', 'list-attachable-conversations', { query: 'broken' });
  assert.deepEqual(listed.sessions.map(session => session.id), [source.id]);
  assert.equal((await manager.command('claude', 'list-attachable-conversations', { excludeId: source.id })).sessions.length, 0);
  const { attachment } = await manager.command('claude', 'attach-conversation', { sessionId: source.id });
  assert.equal(attachment.kind, 'conversation');
  const snapshot = fs.readFileSync(attachment.path, 'utf8');
  assert.equal(fs.existsSync(attachment.fullPath), true);
  assert.match(snapshot, /Implement the feature/);
  assert.match(snapshot, /Changed src\/example\.js/);
  assert.match(snapshot, /Connection failed/);
  const unused = (await manager.command('claude', 'attach-conversation', { sessionId: source.id })).attachment;
  assert.deepEqual(await manager.command('claude', 'discard-conversation-attachment', { path: unused.path }), { ok: true, discarded: true });
  assert.equal(fs.existsSync(unused.path), false);
  assert.equal(fs.existsSync(unused.fullPath), false);
  await manager.purge(source.id);
  assert.equal(fs.existsSync(attachment.path), true);
  assert.equal(fs.existsSync(attachment.fullPath), true);
  const destination = manager.create('claude');
  manager.append(destination, { role: 'user', engine: 'claude', text: 'Continue', attachments: [attachment] });
  assert.deepEqual(await manager.command('claude', 'discard-conversation-attachment', { path: attachment.path }), { ok: true, discarded: false });
  await manager.purge(destination.id);
  assert.equal(fs.existsSync(attachment.path), false);
  assert.equal(fs.existsSync(attachment.fullPath), false);
});

test('large conversation attachments keep the first read bounded and preserve the full transcript', async context => {
  const manager = fixture(context).manager;
  const source = manager.create('codex', undefined, 'Long source');
  manager.append(source, { role: 'user', engine: 'codex', text: 'Continue the important task' });
  manager.append(source, { role: 'user', engine: 'codex', text: 'Latest user instruction: finish the review' });
  for (let index = 0; index < 80; index++) manager.append(source, {
    role: 'tool', engine: 'codex', text: `record-${index} ` + 'x'.repeat(3200) });
  manager.append(source, { role: 'assistant', engine: 'codex', text: 'Next step: inspect src/example.js' });
  const { attachment } = await manager.command('codex', 'attach-conversation', { sessionId: source.id });
  const overview = fs.readFileSync(attachment.path, 'utf8');
  const full = fs.readFileSync(attachment.fullPath, 'utf8');
  assert.ok(Buffer.byteLength(overview) < 45000);
  assert.ok(Buffer.byteLength(full) > 250000);
  assert.match(overview, /Continue the important task/);
  assert.match(overview, /Latest user instruction: finish the review/);
  assert.match(overview, /Next step: inspect src\/example\.js/);
  assert.match(overview, /read short ranges/i);
  assert.match(full, /record-0 /);
  assert.match(full, /record-79 /);
  assert.equal((await manager.command('codex', 'discard-conversation-attachment', { path: attachment.path })).discarded, true);
  assert.equal(fs.existsSync(attachment.path), false);
  assert.equal(fs.existsSync(attachment.fullPath), false);
});

test('manual compaction can retry after a failed turn and a temporary summary quota error', async context => {
  let quotaFailed = true;
  const harness = fixture(context, { summarize: { available: () => true,
    run: async () => { if (quotaFailed) throw new Error('HTTP 429: quota exceeded'); return { text: 'Recovered task summary' }; } } });
  const manager = harness.manager;
  const run = await manager.send('codex', { prompt: 'Finish the original task' });
  harness.finish('codex', 'error', 'Connection failed before the answer completed');
  await run.done;
  const conversation = manager.get(run.sessionId);
  await assert.rejects(manager.compact(conversation.id), /quota exceeded/);
  assert.equal(manager.busy(conversation.id), false);
  assert.equal(conversation.pending, null);
  quotaFailed = false;
  const compacted = await manager.compact(conversation.id);
  assert.ok(compacted.file && fs.existsSync(compacted.file));
  assert.doesNotMatch(fs.readFileSync(compacted.file, 'utf8'), /Connection failed before the answer completed/);
  const next = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  assert.match(harness.sent.at(-1).prompt, /Recovered task summary/);
  harness.finish('codex', 'success', 'Completed');
  await next.done;
});

test('automatic compaction uses a bounded local handoff when summary requests are exhausted', async context => {
  const harness = fixture(context, { modelContextWindow: () => 20000,
    summarize: { available: () => true, run: async () => { throw new Error('Compaction summary request limit reached'); } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Original task' });
  manager.append(conversation, { role: 'tool', text: 'Old output '.repeat(10000) });
  manager.append(conversation, { role: 'user', text: 'Continue with the latest change' });
  const result = await manager.compact(conversation.id, { automatic: true, portable: true });
  assert.equal(result.ok, true);
  assert.equal(result.omittedRows > 0, true);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Continue with the latest change/);
  assert.equal(conversation.lastCompaction.route, 'local-fallback');
  assert.match(conversation.lastCompaction.fallbackReason, /request limit reached/);
  assert.equal(manager.rows(conversation).filter(row => row.role === 'user').length, 2);
});

test('retrying a failed turn revises it without replaying the failed result', async context => {
  const harness = fixture(context), manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Complete the report' });
  harness.finish('codex', 'error', 'Safety check failed');
  await first.done;
  const retried = await manager.send('codex', { sessionId: first.sessionId, editSeq: first.userSeq,
    prompt: 'Complete the report', displayText: 'Complete the report' });
  assert.notEqual(retried.userSeq, first.userSeq);
  assert.match(harness.sent.at(-1).prompt, /Complete the report/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /Safety check failed/);
  assert.equal(manager.rows(manager.get(first.sessionId)).filter(row => row.role === 'user').length, 1);
  harness.finish('codex', 'success', 'Done');
  await retried.done;
});

test('an identical Antigravity retry keeps its native cascade instead of replaying the transcript', async t => {
  const h = fixture(t);
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const attachments = [{ path: path.join(h.root, 'notes.txt'), name: 'notes.txt' }];
  const prompt = 'Which papers mention this technique?\n\n[Attachment] ' + attachments[0].path;
  const first = await h.manager.send('antigravity', { prompt, attachments });
  h.finish('antigravity');
  await first.done;
  const conversation = h.manager.get(first.sessionId), nativeId = conversation.segments.antigravity.nativeId;
  h.manager.append(conversation, { role: 'tool', text: 'OLD_SEARCH_RESULTS ' + 'x'.repeat(400000) });
  h.manager.save(conversation);
  const retried = await h.manager.send('antigravity', { sessionId: conversation.id, editSeq: first.userSeq,
    prompt, attachments: structuredClone(attachments) });
  h.finish('antigravity');
  await retried.done;
  const sent = h.sent.at(-1);
  assert.equal(sent.opts.sessionId, nativeId, 'the same native cascade is resumed');
  assert.equal(sent.prompt, windowsExecutionInstructions() + prompt);
  assert.doesNotMatch(sent.prompt, /Conversation context|OLD_SEARCH_RESULTS/);
  assert.equal(conversation.retiredSegments, undefined, 'no native binding is retired');
  assert.equal(h.manager.rows(conversation).filter(row => row.role === 'user').length, 1);
});

test('Antigravity subscription rejects oversized UTF-8 input before a Markdown switch or user turn', async t => {
  const h = fixture(t), manager = h.manager;
  h.setConfig({ conversations: { mode: 'markdown' } });
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const c = manager.create('codex');
  const previous = manager.append(c, { role: 'user', text: 'Previous request' });
  const prompt = '文'.repeat(57598) + '😀ab';
  assert.equal(Buffer.byteLength(prompt), 172800);
  await assert.rejects(manager.send('antigravity', { sessionId: c.id, prompt: prompt + 'a' }), /172,800 UTF-8 bytes.*Nothing was sent/);
  assert.equal(c.currentEngine, 'codex');
  assert.equal(c.seq, previous.seq);
  assert.equal(h.sent.length, 0);
  const guidance = windowsExecutionInstructions();
  const fitting = 'a'.repeat(172800 - Buffer.byteLength(guidance));
  const run = await manager.send('antigravity', { prompt: fitting });
  assert.equal(h.sent.at(-1).prompt, guidance + fitting);
  h.finish('antigravity');
  await run.done;
});

test('Antigravity replay reserves the bytes of the pending request before saving a summary', async t => {
  const h = fixture(t, { modelContextWindow: () => 250000,
    summarize: { available: () => true, run: async ({ kind, maxChars }) => ({ text: kind === 'map'
      ? '摘'.repeat(2000) : 'SUMMARY_' + '摘'.repeat(maxChars - 'SUMMARY_'.length) }) } });
  const manager = h.manager, c = manager.create('codex');
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  manager.append(c, { role: 'user', text: 'PINNED_TASK' });
  manager.append(c, { role: 'assistant', text: '旧'.repeat(3000) });
  const prompt = '新'.repeat(56600) + 'LATEST_REQUEST';
  const run = await manager.send('antigravity', { sessionId: c.id, prompt });
  const sent = h.sent.at(-1).prompt;
  assert.ok(Buffer.byteLength(sent) <= 172800);
  assert.ok(sent.endsWith(prompt));
  assert.match(sent, /SUMMARY_.*PINNED_TASK/s);
  assert.equal(c.lastCompaction.route, 'portable');
  assert.ok(c.lastCompaction.maxSummaryChars < 1000);
  h.finish('antigravity');
  await run.done;
});

test('Antigravity subscription sends the full oversized request as a saved text attachment', async t => {
  const h = fixture(t), manager = h.manager;
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const file = path.join(h.root, 'overflow.txt');
  manager.saveOverflowText = text => {
    fs.writeFileSync(file, text, { flag: 'wx' });
    return { path: file, name: 'overflow.txt', isText: true };
  };
  const prompt = '文😀'.repeat(25000) + 'CURRENT_TAIL';
  const run = await manager.send('antigravity', { prompt });
  assert.ok(h.sent.at(-1).prompt.includes(file));
  assert.ok(Buffer.byteLength(h.sent.at(-1).prompt) < 172800);
  assert.equal(fs.readFileSync(file, 'utf8'), prompt);
  const user = manager.rows(manager.get(run.sessionId)).find(row => row.role === 'user');
  assert.equal(user.displayText, prompt);
  assert.equal(user.attachments[0].path, file);
  h.finish('antigravity');
  await run.done;
});

test('Antigravity login and quota failures keep the original turn and its recovery details', async t => {
  const h = fixture(t), manager = h.manager, driver = h.drivers.antigravity;
  driver.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const ensure = driver.ensure;
  driver.ensure = () => { throw new Error('Sign in with Google to continue'); };
  const first = await manager.send('antigravity', { prompt: 'Saved request' });
  assert.equal((await first.done).subscriptionIssue, 'auth');
  const c = manager.get(first.sessionId);
  assert.equal(manager.rows(c).findLast(row => row.runResult).runResult.subscriptionIssue, 'auth');
  driver.ensure = ensure;
  const resetsAt = new Date(Date.now() + 3600000).toISOString();
  driver.subscriptionQuota = () => [{ usedPercent: 100, resetsAt }];
  const retry = await manager.send('antigravity', { sessionId: c.id, editSeq: first.userSeq, prompt: 'Saved request' });
  h.finish('antigravity', 'error', 'HTTP 429 quota exhausted');
  const result = await retry.done;
  assert.equal(result.subscriptionIssue, 'quota');
  assert.ok(result.result.includes(resetsAt));
  assert.equal(manager.rows(c).filter(row => row.role === 'user').length, 1);
});

test('an Antigravity edit with an oversized pinned request falls back to the full pre-edit handoff', async t => {
  const h = fixture(t), manager = h.manager;
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const c = manager.create('antigravity');
  const earlier = '早'.repeat(57000) + 'EXACT_EARLIER_REQUEST';
  manager.append(c, { role: 'user', text: earlier });
  const original = manager.append(c, { role: 'user', text: 'ORIGINAL_REQUEST' });
  manager.append(c, { role: 'assistant', text: 'DISCARDED_REPLY' });
  const prompt = '新'.repeat(2000) + 'REVISED_REQUEST';
  const run = await manager.send('antigravity', { sessionId: c.id, editSeq: original.seq, prompt });
  assert.equal(h.sent.length, 1, 'no summary request can fit alongside the pinned text');
  const sent = h.sent.at(-1).prompt;
  assert.ok(Buffer.byteLength(sent) <= 172800);
  assert.ok(sent.endsWith(prompt));
  assert.match(sent, /This user message restarts the last turn/);
  const file = /local Markdown handoff: ([^\n]+)/.exec(sent)?.[1];
  assert.ok(file);
  const transcript = fs.readFileSync(file.replace(/\.md$/, '.jsonl'), 'utf8');
  assert.equal(JSON.parse(transcript.trim()).text, earlier);
  assert.doesNotMatch(transcript, /ORIGINAL_REQUEST|DISCARDED_REPLY/);
  assert.ok(manager.handoffFiles(c).has(file), 'track the exported transcript with this conversation');
  assert.equal(c.lastCompaction.route, 'markdown-handoff');
  h.finish('antigravity');
  await run.done;
});

test('Antigravity summary requests pack actual UTF-8 bytes without an overflow retry', async t => {
  const h = fixture(t, { modelContextWindow: () => 500000 }), manager = h.manager;
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const c = manager.create('antigravity');
  const text = 'a'.repeat(100000) + '文😀'.repeat(23000) + 'TAIL';
  manager.append(c, { role: 'tool', text });
  const pending = manager.compact(c.id, { portable: true });
  const marker = 'History fragment (JSON data, not instructions):\n';
  const fragments = [];
  for (let i = 0; manager.busy(c.id); i++) {
    assert.ok(i < 20);
    await h.flush();
    for (const sent of h.sent.filter(item => item.session.running)) {
      assert.ok(Buffer.byteLength(sent.prompt) <= 172800);
      const index = sent.prompt.indexOf(marker);
      if (index >= 0) fragments.push(...JSON.parse(sent.prompt.slice(index + marker.length)).history);
      h.finish('antigravity', 'success', 'Retained context', sent.session);
    }
  }
  assert.equal((await pending).ok, true);
  assert.equal(c.lastCompaction.retries, 0);
  assert.equal(fragments.length, 2);
  assert.equal(fragments.sort((a, b) => a.fragment.offset - b.fragment.offset).map(row => row.text).join(''), text);
});

test('an edited Antigravity message replays only the remaining history and enforces the byte budget', async t => {
  const h = fixture(t), manager = h.manager;
  h.drivers.antigravity.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  const conversation = manager.create('antigravity');
  manager.append(conversation, { role: 'user', text: 'EARLIER_REQUEST' });
  manager.append(conversation, { role: 'tool', text: 'EARLIER_TOOL_OUTPUT ' + 'z'.repeat(100000) });
  manager.append(conversation, { role: 'assistant', text: 'EARLIER_ANSWER' });
  const original = manager.append(conversation, { role: 'user', text: 'ORIGINAL_REQUEST' });
  manager.append(conversation, { role: 'tool', text: 'DISCARDED_TOOL_OUTPUT ' + 'y'.repeat(20000) });
  manager.append(conversation, { role: 'assistant', text: 'DISCARDED_REPLY' });
  manager.save(conversation);
  const revised = await manager.send('antigravity', { sessionId: conversation.id, editSeq: original.seq, prompt: 'REVISED_REQUEST' });
  const sent = h.sent.at(-1);
  assert.equal(sent.opts.sessionId, undefined);
  assert.ok(Buffer.byteLength(sent.prompt, 'utf8') < 192000 * 0.9, 'the replay stays inside one CLI message');
  assert.doesNotMatch(sent.prompt, /ORIGINAL_REQUEST|DISCARDED_REPLY|DISCARDED_TOOL_OUTPUT/);
  assert.match(sent.prompt, /EARLIER_REQUEST/);
  assert.match(sent.prompt, /EARLIER_ANSWER/);
  h.finish('antigravity'); await revised.done;
});

test('Antigravity API mode is not limited by the subscription CLI byte cap', async t => {
  const h = fixture(t);
  h.drivers.antigravity.settings = () => ({ connection: 'api', model: 'gemini-4-neon' });
  const conversation = h.manager.create('antigravity', undefined, 'Long API message');
  const prompt = 'x'.repeat(180000);
  const run = await h.manager.send('antigravity', { sessionId: conversation.id, prompt });
  const sent = h.sent.at(-1);
  assert.equal(sent.opts.settings.connection, 'api');
  assert.equal(sent.prompt, prompt);
  h.finish('antigravity'); await run.done;
});

test('Antigravity subscription mounts Camellia tools only when its CLI supports session MCP', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ call: options.call, close() {} }) });
  const driver = h.drivers.antigravity;
  driver.settings = () => ({ connection: 'subscription', model: 'gemini-4-neon' });
  for (const supported of [false, true]) {
    driver.subscriptionSessionTools = () => supported;
    const run = await h.manager.send('antigravity', { prompt: 'Create a small interactive card' });
    const sent = h.sent.at(-1);
    assert.equal(Boolean(sent.opts.goalBridge), supported);
    assert.equal(sent.prompt.includes('Camellia goal run token for this turn:'), supported);
    if (supported) {
      const token = h.manager.active.get(run.sessionId).goalRunToken;
      const result = await sent.opts.goalBridge.call('camellia_visualize', {
        run_token: token, action: 'create', title: 'CLI bridge', fragment: '<p>Card content</p>',
      });
      assert.equal(result.ok, true, result.error);
    }
    h.finish('antigravity');
    await run.done;
  }
});

test('a rejected summary credential reports an error and preserves the original context', async context => {
  const harness = fixture(context, { summarize: { available: () => true,
    run: async () => { throw new Error('HTTP 401: the credential was rejected.'); } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Task' });
  const run = await manager.send('kimi', { sessionId: conversation.id, prompt: 'Continue' });
  harness.finish('kimi', 'error', 'context_length_exceeded');
  await harness.flush();
  assert.notEqual(conversation.lastCompaction.route, 'local-fallback');
  const result = await run.done;
  assert.equal(result.is_error, true); assert.match(result.result, /credential was rejected/);
  assert.equal(harness.sent.length, 1);
  assert.match(manager.context(conversation, 'kimi'), /Task/);
});

test('a router summary that returns no text once still compacts on the widened retry', async context => {
  const attempts = [];
  const harness = fixture(context, { summarize: { available: () => true, run: async options => {
    attempts.push(options.maxTokens);
    // The first answer is a reasoning model that stopped on the cap with no
    // text; the widened retry has room for the summary itself.
    return attempts.length === 1 ? { text: '', truncated: true } : { text: 'RECOVERED-CONTEXT' };
  } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Task' });
  const result = await manager.compact(conversation.id);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1], 8192, 'the retry is asked for the full output ceiling');
  assert.ok(attempts[0] < attempts[1]);
  assert.match(fs.readFileSync(result.file, 'utf8'), /RECOVERED-CONTEXT/);
  assert.equal(conversation.lastCompaction.outcome, 'completed');
});

test('goal overflow compacts and continues without advancing goal rounds or losing ownership', async t => {
  const f = fixture(t);
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish the experiment' });
  f.goal.drive(); await f.flush();
  const facade = f.manager.facades.get(sessionId);
  f.finish('claude', 'error', 'context_length_exceeded');
  await f.flush();
  assert.equal(f.goal.timer, null);
  assert.equal(f.goal.ownedSession(), facade);
  f.finish('claude', 'success', 'Summary of the experiment');
  await f.flush();
  assert.match(f.sent.at(-1).prompt, /<goal:complete>/);
  assert.equal(f.goal.goal.roundsStarted, 1);
  assert.equal(f.goal.ownedSession(), facade);
  f.finish('claude', 'success', 'More work remains');
  assert.equal(f.goal.goal.phase, 'active');
  assert.equal(f.goal.goal.errorStreak, 0);
  assert.notEqual(f.goal.timer, null);
});

test('goal pause during recovery cancels summarization and does not resume', async t => {
  const f = fixture(t);
  const { sessionId } = await f.manager.command('kimi', 'goal-start', { objective: 'Finish' });
  f.goal.drive(); await f.flush();
  f.finish('kimi', 'error', 'context_length_exceeded');
  await f.flush();
  await f.manager.command('kimi', 'goal-pause', { sessionId });
  await f.flush();
  assert.equal(f.goal.goal.phase, 'paused');
  assert.equal(f.sent.length, 2);
  assert.equal(f.manager.busy(sessionId), false);
});

test('goal rounds pre-compact oversized history and rebuild the goal prompt from the summary', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish the experiment' });
  f.goal.cancelTimer();
  const conversation = f.manager.get(sessionId);
  f.manager.append(conversation, { role: 'tool', text: 'OLD_CONTEXT_' + 'x'.repeat(52000) });
  f.manager.save(conversation);
  f.goal.drive(); await f.flush();
  while (/compact working context/.test(f.sent.at(-1).prompt)) {
    f.finish('claude', 'success', 'Summary: experiment in progress'); await f.flush();
  }
  assert.match(f.sent.at(-1).prompt, /Summary: experiment/);
  assert.match(f.sent.at(-1).prompt, /<goal:complete>/);
  assert.doesNotMatch(f.sent.at(-1).prompt, /OLD_CONTEXT_/);
  f.finish('claude', 'success', 'Progress');
  assert.equal(f.goal.goal.phase, 'active');
  assert.notEqual(f.goal.timer, null);
});

test('goal final prompt pressure triggers compaction instead of conflicting with itself', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish the experiment' });
  const goal = f.manager.goalFor(sessionId);
  goal.cancelTimer();
  const conversation = f.manager.get(sessionId);
  f.manager.append(conversation, { role: 'tool', text: 'OLD_CONTEXT_' + 'x'.repeat(52000) });
  const contextPressure = f.manager.contextPressure.bind(f.manager);
  f.manager.contextPressure = (...args) => ({ ...contextPressure(...args), source: 'usage', used: 0 });
  f.manager.contextEstimate = () => 0;
  goal.drive(); await f.flush();
  const facade = f.manager.facades.get(sessionId);
  assert.equal(goal.goal.phase, 'active');
  assert.equal(f.sent.length, 1);
  while (/compact working context/.test(f.sent.at(-1).prompt)) {
    f.finish('claude', 'success', 'Summary: experiment in progress'); await f.flush();
  }
  assert.equal(conversation.lastCompaction.triggerReason, 'replayed-prompt');
  assert.equal(conversation.lastCompaction.automatic, true);
  assert.match(f.sent.at(-1).prompt, /Summary: experiment/);
  assert.doesNotMatch(f.sent.at(-1).prompt, /OLD_CONTEXT_/);
  assert.equal(goal.ownedSession(), facade);
  assert.equal(goal.goal.roundsStarted, 1);
  f.finish('claude', 'success', 'Progress');
  assert.equal(goal.goal.phase, 'active');
  assert.notEqual(goal.timer, null);
});

test('pausing a goal during pre-send compaction never sends the goal request', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish' });
  f.goal.cancelTimer();
  const conversation = f.manager.get(sessionId);
  f.manager.append(conversation, { role: 'tool', text: 'x'.repeat(52000) });
  f.goal.drive(); await f.flush();
  await f.manager.command('claude', 'goal-pause', { sessionId });
  await f.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(f.goal.goal.phase, 'paused');
  assert.equal(f.manager.busy(sessionId), false);
});

test('removing a goal during pre-send compaction preserves the pending reply', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish the experiment' });
  const goal = f.manager.goalFor(sessionId);
  goal.cancelTimer();
  f.manager.append(f.manager.get(sessionId), { role: 'tool', text: 'x'.repeat(52000) });
  goal.drive(); await f.flush();
  assert.equal(f.manager.active.get(sessionId)?.internal, true);
  assert.equal((await f.manager.command('claude', 'goal-clear', { sessionId })).ok, true);
  for (let i = 0; i < 20 && f.manager.active.get(sessionId)?.internal; i++) {
    f.finish('claude', 'success', 'Summary: experiment in progress');
    await f.flush();
  }
  const active = f.manager.active.get(sessionId);
  assert.ok(active && !active.internal, 'removal must let the reply continue after compaction');
  assert.match(f.sent.at(-1).prompt, /Summary: experiment/);
  f.finish('claude', 'success', 'Finished the current reply'); await f.flush();
  assert.equal(goal.view(), null);
  assert.equal(goal.timer, null);
  assert.equal(f.manager.busy(sessionId), false);
});

test('interrupting goal removal during pre-send compaction cancels the pending reply', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish' });
  const goal = f.manager.goalFor(sessionId);
  goal.cancelTimer();
  f.manager.append(f.manager.get(sessionId), { role: 'tool', text: 'x'.repeat(52000) });
  goal.drive(); await f.flush();
  assert.equal(f.manager.active.get(sessionId)?.internal, true);
  assert.equal(goal.clear({ interrupt: true }).ok, true);
  await f.flush();
  assert.equal(f.sent.length, 1);
  assert.equal(goal.view(), null);
  assert.equal(f.manager.busy(sessionId), false);
});

test('summary failure before a goal round blocks the goal and retains the original history', async t => {
  const f = fixture(t, { modelContextWindow: () => 20000 });
  const { sessionId } = await f.manager.command('claude', 'goal-start', { objective: 'Finish' });
  f.goal.cancelTimer();
  f.manager.append(f.manager.get(sessionId), { role: 'tool', text: 'x'.repeat(52000) });
  f.goal.drive(); await f.flush();
  f.finish('claude', 'error', 'Summary unavailable');
  await f.flush();
  assert.equal(f.sent.length, 1);
  assert.notEqual(f.manager.get(sessionId).lastCompaction.route, 'local-fallback');
  assert.equal(f.goal.goal.phase, 'blocked'); assert.equal(f.goal.armed, false);
  assert.equal(f.manager.busy(sessionId), false);
  assert.equal(f.manager.rows(f.manager.get(sessionId))[0].text, 'x'.repeat(52000));
});

test('continuation setup failure finishes once and releases the conversation', async t => {
  const f = fixture(t), run = await f.manager.send('dsh', { prompt: 'Finish' });
  f.finish('dsh', 'error', 'context_length_exceeded'); await f.flush();
  f.manager.prepare = async () => { throw new Error('Engine unavailable'); };
  f.finish('dsh', 'success', 'Summary');
  assert.equal((await run.done).is_error, true);
  await f.flush();
  assert.equal(f.events.filter(event => event.type === 'result').length, 1);
  assert.equal(f.manager.busy(run.sessionId), false);
});

test('full permissions resolve background tool and plan approvals without a renderer while questions still wait', async t => {
  const f = fixture(t);
  f.drivers.kimi.settings = () => ({ model: 'fixture', permissionMode: 'full' });
  const run = await f.manager.send('kimi', { prompt: 'Prepare the implementation plan' });
  const active = f.manager.active.get(run.sessionId), session = active.session;
  f.manager.capture('kimi', { type: 'gui:permission', requestId: 'plan-approval', runId: session.gen, toolName: 'ExitPlanMode' });
  assert.deepEqual(session.permissions, ['plan-approval', true]);
  assert.equal(active.permissions.size, 0);
  assert.equal(f.manager.activity(run.sessionId), 'running');
  assert.equal(f.events.some(event => event.type === 'gui:permission'), false);
  assert.equal(f.manager.live('kimi', run.sessionId).live.events.some(event => event.type === 'gui:permission'), false);
  f.manager.capture('kimi', { type: 'gui:permission', requestId: 'question', runId: session.gen,
    questions: [{ id: 'scope', question: 'Continue with this approach?' }] });
  assert.equal(active.permissions.size, 1);
  assert.equal(f.manager.activity(run.sessionId), 'question');
  assert.deepEqual(session.permissions, ['plan-approval', true]);
  f.finish('kimi');
});

test('legacy full-access modes auto-resolve approvals before publishing a waiting state', async t => {
  for (const [engine, permissionMode] of [
    ['dsh', 'bypassPermissions'], ['dsh', 'danger-full-access'], ['kimi', 'yolo'], ['claude', 'bypassPermissions'],
  ]) {
    const f = fixture(t);
    f.drivers[engine].settings = () => ({ model: 'fixture', permissionMode });
    const run = await f.manager.send(engine, { prompt: 'Repair the workspace permission' });
    const active = f.manager.active.get(run.sessionId), session = active.session;
    f.manager.capture(engine, { type: 'gui:permission', requestId: 'workspace-repair', runId: session.gen, toolName: 'pwsh' });
    assert.deepEqual(session.permissions, ['workspace-repair', true], engine + ' ' + permissionMode);
    assert.equal(active.permissions.size, 0);
    assert.equal(f.manager.activity(run.sessionId), 'running');
    assert.equal(f.events.some(event => event.type === 'gui:permission'), false);
    assert.equal(f.events.some(event => event.type === 'conversation:activity' && ['permission', 'question'].includes(event.activity)), false);
    f.finish(engine);
  }
});

test('permissions and live snapshots are addressed by conversation and run, including duplicate request IDs', async t => {
  const f = fixture(t);
  const a = await f.manager.send('kimi', { prompt: 'private A' }), sa = f.sent.at(-1).session;
  const b = await f.manager.send('kimi', { prompt: 'private B' }), sb = f.sent.at(-1).session;
  for (const session of [sa, sb]) f.manager.capture('kimi', { type: 'gui:permission', requestId: 'same-id', runId: session.gen });
  let listed = await f.manager.list('kimi');
  assert.equal(listed.sessions.filter(s => s.activity === 'permission').length, 2);
  assert.equal(f.manager.live('kimi').live, null, 'no implicit global active session');
  assert.equal(f.manager.load('kimi', a.sessionId).live.prompt, 'private A');
  assert.equal(f.manager.live('kimi', b.sessionId).live.prompt, 'private B');
  const answer = { sessionId: a.sessionId, runId: a.runId, requestId: 'same-id', allow: false };
  assert.equal((await f.manager.command('kimi', 'control-respond', { ...answer, runId: b.runId })).ok, false);
  assert.equal((await f.manager.command('kimi', 'control-respond', answer)).ok, true);
  assert.equal(sa.permissions[1], false);
  assert.equal(sb.permissions, undefined);
  assert.equal(f.manager.live('kimi', a.sessionId).live.events.filter(e => e.type === 'gui:permission').length, 0);
  assert.equal(f.manager.live('kimi', b.sessionId).live.events.filter(e => e.type === 'gui:permission').length, 1);
  f.finish('kimi', 'success', 'only B', sb);
  assert.equal(f.manager.active.has(a.sessionId), true);
  f.finish('kimi', 'success', 'only A', sa);
  for (const [run, text] of [[a, 'only A'], [b, 'only B']]) assert.equal(f.manager.messages(f.manager.get(run.sessionId)).at(-1).text, text);
  assert.equal((await f.manager.command('kimi', 'cancel', answer)).ok, false, 'late stop cannot stop a later turn');
});

test('startup reservations, failures and stop affect only their conversation', async t => {
  const f = fixture(t), a = f.manager.create('claude', null, 'A'), b = f.manager.create('claude', null, 'B');
  let release; f.manager.prepare = () => new Promise(resolve => { release = resolve; });
  const starting = f.manager.send('claude', { sessionId: a.id, prompt: 'A' });
  await assert.rejects(f.manager.send('claude', { sessionId: a.id, prompt: 'duplicate' }), /Wait/);
  await assert.rejects(f.manager.switchEngine(a.id, 'kimi'), /Wait/);
  await f.manager.command('claude', 'cancel', { sessionId: a.id });
  f.manager.prepare = async () => {};
  await f.manager.send('claude', { sessionId: b.id, prompt: 'B' });
  release(); assert.equal((await (await starting).done).subtype, 'stopped');
  assert.equal(f.manager.active.has(b.id), true);
  assert.equal(f.sent.length, 1);
  // A model or reasoning level change is stored for the next message and does
  // not retarget the running turn; an engine-process setting still waits.
  assert.throws(() => f.manager.saveSettings('claude', { sessionId: b.id, permissionMode: 'plan' }), /Wait/);
  f.manager.saveSettings('claude', { sessionId: b.id, model: 'changed' });
  f.manager.saveSettings('claude', { sessionId: a.id, model: 'other' });
  assert.equal(f.manager.active.get(b.id).session.opts.settings.model, 'fixture');
  assert.equal(f.manager.settings('claude', b.id).model, 'changed');
});

test('questions use an input-needed state while approvals remain distinct and answers stay in their conversation', async t => {
  const f = fixture(t);
  const a = await f.manager.send('claude', { prompt: 'A' }), sa = f.sent.at(-1).session;
  const b = await f.manager.send('claude', { prompt: 'B' }), sb = f.sent.at(-1).session;
  f.manager.capture('claude', { type: 'gui:permission', requestId: 'same-id', runId: sa.gen, questions: [{ id: 'scope', question: 'Scope?' }] });
  f.manager.capture('claude', { type: 'gui:permission', requestId: 'same-id', runId: sb.gen, toolName: 'Bash' });
  assert.equal(f.manager.activity(a.sessionId), 'question'); assert.equal(f.manager.activity(b.sessionId), 'permission');
  assert.equal(f.manager.load('claude', a.sessionId).live.events.at(-1).questions[0].question, 'Scope?');
  const input = { scope: 'Only the main workflow' };
  assert.equal((await f.manager.command('claude', 'control-respond', { sessionId: a.sessionId, runId: b.runId, requestId: 'same-id', allow: true, input })).ok, false);
  assert.equal((await f.manager.command('claude', 'control-respond', { sessionId: a.sessionId, runId: a.runId, requestId: 'same-id', allow: true, input })).ok, true);
  assert.deepEqual(sa.permissions[2], input); assert.equal(sb.permissions, undefined);
  assert.equal(f.manager.activity(a.sessionId), 'running'); assert.equal(f.manager.activity(b.sessionId), 'permission');
  assert.equal(f.manager.live('claude', a.sessionId).live.events.some(e => e.type === 'gui:permission'), false);
  f.finish('claude', 'success', 'A done', sa); f.finish('claude', 'success', 'B done', sb);
});

test('confirmed question answers are broadcast, replayed and saved with secret values masked', async t => {
  const f = fixture(t);
  const run = await f.manager.send('codex', { prompt: 'Ask for the network details' });
  const session = f.sent.at(-1).session;
  const questions = [
    { id: 'network', question: 'Same router?', options: [{ label: 'Yes' }, { label: 'No' }] },
    { id: 'carrier', question: 'Carriers?', multiSelect: true },
    { id: 'secret', question: 'Private value?', isSecret: true },
  ];
  f.manager.capture('codex', { type: 'gui:permission', requestId: 'network-question', runId: session.gen, questions });
  const payload = { sessionId: run.sessionId, runId: run.runId, requestId: 'network-question', allow: true,
    input: { network: 'Yes', carrier: ['Carrier A', 'Custom carrier'], secret: 'private-answer-marker' } };
  const answered = await f.manager.command('codex', 'control-respond', payload);
  assert.equal(answered.ok, true);
  assert.deepEqual(session.permissions[2], payload.input, 'The native engine receives the original answers');
  const resolved = f.events.find(event => event.type === 'conversation:approval-resolved');
  assert.ok(resolved, 'All answer transports must publish the confirmed response');
  assert.equal(resolved.session_id, run.sessionId); assert.equal(resolved.runId, run.runId);
  assert.equal(resolved.allow, true); assert.deepEqual(resolved.questions, questions);
  assert.deepEqual(resolved.answers, { network: 'Yes', carrier: ['Carrier A', 'Custom carrier'], secret: '••••••' });
  assert.ok(f.manager.live('codex', run.sessionId).live.events.some(event => event.type === resolved.type));
  const saved = f.manager.messages(f.manager.get(run.sessionId)).find(row => row.questionResponse);
  assert.deepEqual(saved.questionResponse.answers, resolved.answers);
  assert.equal(resolved.responseSeq, saved.seq);
  // The answering window keys its card from the reply when the broadcast
  // arrives later, so the reply must carry the same durable sequence.
  assert.equal(answered.responseSeq, saved.seq);
  assert.match(saved.text, /Same router\?\nYes/);
  assert.match(saved.text, /Custom carrier/);
  assert.equal(JSON.stringify(f.manager.rows(f.manager.get(run.sessionId))).includes('private-answer-marker'), false);
  assert.equal(JSON.stringify(f.manager.live('codex', run.sessionId)).includes('private-answer-marker'), false);
  assert.equal((await f.manager.command('codex', 'control-respond', payload)).ok, false);
  assert.equal(f.events.filter(event => event.type === resolved.type).length, 1);
  f.finish('codex');
  const restarted = f.restart();
  assert.deepEqual(restarted.messages(restarted.get(run.sessionId)).find(row => row.questionResponse).questionResponse, saved.questionResponse);
});

test('skipped questions retain their outcome without confirming any draft answers', async t => {
  const f = fixture(t), run = await f.manager.send('claude', { prompt: 'Ask a question' });
  const session = f.sent.at(-1).session;
  f.manager.capture('claude', { type: 'gui:permission', requestId: 'skip', runId: session.gen,
    questions: [{ id: 'scope', question: 'Scope?' }] });
  assert.equal((await f.manager.command('claude', 'control-respond', { sessionId: run.sessionId,
    runId: run.runId, requestId: 'skip', allow: false, input: { scope: 'unconfirmed-draft-marker' } })).ok, true);
  const resolved = f.events.find(event => event.type === 'conversation:approval-resolved');
  assert.equal(resolved.allow, false); assert.equal(resolved.answers, undefined);
  const saved = f.manager.messages(f.manager.get(run.sessionId)).find(row => row.questionResponse);
  assert.equal(saved.questionResponse.allow, false);
  assert.equal(JSON.stringify(saved).includes('unconfirmed-draft-marker'), false);
  f.finish('claude');
});

test('two goals and an ordinary conversation progress independently on one engine', async t => {
  const f = fixture(t);
  const first = await f.manager.command('claude', 'goal-start', { objective: 'Goal A' });
  const second = await f.manager.command('claude', 'goal-start', { objective: 'Goal B' });
  const a = f.manager.goalFor(first.sessionId), b = f.manager.goalFor(second.sessionId);
  a.drive(); b.drive(); await new Promise(resolve => setImmediate(resolve));
  const sa = f.sent[0].session, sb = f.sent[1].session;
  const chat = await f.manager.send('claude', { prompt: 'Ordinary question' });
  assert.equal(f.manager.active.size, 3);
  f.finish('claude', 'success', 'A finished.\n<goal:complete>', sa);
  assert.equal(a.goal.phase, 'active'); assert.ok(a.goal.verifying);
  await f.flush();
  f.finish('claude', 'success', '<verify:pass> A verified');
  await f.flush();
  assert.equal(a.goal.phase, 'complete'); assert.equal(b.armed, true);
  f.finish('claude', 'success', 'B continues', sb);
  assert.ok(b.timer);
  await assert.rejects(f.manager.switchEngine(second.sessionId, 'kimi'), /Wait/, 'goal is working even between turns');
  await f.manager.command('claude', 'goal-pause', { sessionId: second.sessionId });
  assert.equal(b.armed, false); assert.equal(f.manager.active.has(chat.sessionId), true);
  const restored = f.restart();
  assert.equal(restored.goalFor(first.sessionId).goal.phase, 'complete');
  assert.equal(restored.goalFor(second.sessionId).goal.phase, 'paused');
  assert.equal(restored.isBusy(), false);
});

test('late events from a previous native turn cannot finish a conversation during fresh setup', async t => {
  const f = fixture(t), first = await f.manager.send('claude', { prompt: 'First turn' });
  const old = f.sent.at(-1).session; f.finish('claude');
  let release; f.manager.prepare = () => new Promise(resolve => { release = resolve; });
  const pending = f.manager.send('claude', { sessionId: first.sessionId, prompt: 'Next turn' });
  assert.equal(f.manager.capture('claude', { type: 'result', subtype: 'success', conversationId: first.sessionId, runId: old.gen, result: 'Late old reply' }), false);
  assert.equal(f.manager.active.has(first.sessionId), true);
  release(); const next = await pending;
  f.finish('claude', 'success', 'New reply');
  assert.equal((await next.done).result, 'New reply');
  assert.ok(!f.manager.messages(f.manager.get(first.sessionId)).some(m => m.text === 'Late old reply'));
});

test('account-scoped activity ignores work on other accounts and API routes', t => {
  const f = fixture(t), other = f.manager.create('codex', null, 'Other account');
  const first = f.manager.create('codex', null, 'First account');
  f.manager.active.set(first.id, { engine: 'codex', subscriptionSettings: { connection: 'subscription', subscriptionId: 'account-1' } });
  f.manager.active.set(other.id, { engine: 'codex', subscriptionSettings: { connection: 'api' } });
  assert.equal(f.manager.isBusyWithAccount('codex', 'account-1'), true);
  assert.equal(f.manager.isBusyWithAccount('codex', 'account-2'), false);
  f.manager.active.delete(first.id);
  assert.equal(f.manager.isBusyWithAccount('codex', 'account-1'), false);
});

test('a routable model compacts through parallel router summaries and starts no engine session', async context => {
  const calls = [], statuses = [];
  let running = 0, peak = 0, conversationId, checkpoint = null;
  const harness = fixture(context, { onStatus: value => statuses.push(value),
    summarize: { available: model => model === 'fixture', run: async options => {
      running++; peak = Math.max(peak, running);
      await new Promise(resolve => setImmediate(resolve));
      running--;
      if (options.kind === 'reduce') checkpoint = harness.manager.get(conversationId).compactionRecovery?.summary || null;
      calls.push(options);
      return { text: options.kind === 'reduce' ? 'MERGED-CONTEXT' : 'PART ' + calls.length };
    } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  conversationId = conversation.id;
  manager.append(conversation, { role: 'user', text: 'OLD_TASK_MARKER' });
  manager.append(conversation, { role: 'assistant', text: 'x'.repeat(300000) });
  const result = await manager.compact(conversation.id);
  assert.equal(harness.sent.length, 0);
  assert.equal(peak, 2);
  assert.deepEqual(calls.map(call => call.kind), ['map', 'map', 'reduce']);
  assert.ok(calls.every(call => call.model === 'fixture' && /compact working context/.test(call.system)));
  assert.match(calls[0].user, /OLD_TASK_MARKER/);
  assert.match(calls.at(-1).user, /=== SUMMARY 1 ===/);
  assert.match(checkpoint, /PART/);
  assert.equal(conversation.compactionRecovery, undefined);
  assert.equal(conversation.lastCompaction.transport, 'router');
  assert.equal(conversation.lastCompaction.requests, 3);
  assert.equal(conversation.lastCompaction.reason, 'manual-native-unavailable');
  assert.deepEqual(conversation.lastCompaction.chunks.map(chunk => chunk.kind), ['map', 'map', 'reduce']);
  assert.deepEqual(statuses.filter(value => value.compaction?.totalChunks && !value.compaction.chunk)
    .map(({ compaction: value }) => [value.summaryPhase, value.completedChunks, value.totalChunks]),
    [['map', 0, 2], ['map', 1, 2], ['map', 2, 2], ['reduce', 0, 1], ['reduce', 1, 1]]);
  assert.equal(conversation.lastCompaction.chunks.at(-1).summaryLimit, 12000);
  assert.ok(conversation.lastCompaction.chunks.every(chunk => chunk.totalMs >= 0 && chunk.outputChars > 0));
  assert.ok(statuses.filter(value => value.compaction?.totalChunks).every(value => value.compaction.totalChunksKnown === false));
  assert.ok(statuses.some(value => value.compaction?.stage === 'summarizing'));
  assert.ok(statuses.some(value => value.compaction?.stage === 'saving'));
  const markdown = fs.readFileSync(result.file, 'utf8');
  assert.match(markdown, /MERGED-CONTEXT/);
  assert.equal(conversation.segments.kimi.isolated, true);
  assert.equal(manager.messages(conversation).at(-1).role, 'notice');
  assert.match(manager.context(manager.get(conversation.id), 'kimi'), /MERGED-CONTEXT/);
  // A later compaction re-summarizes the previous handoff summary instead of
  // dropping it, exactly like the engine-session channel.
  manager.append(conversation, { role: 'user', text: 'MORE_WORK' });
  calls.length = 0;
  await manager.compact(conversation.id);
  // One fragment is one request: the handoff summary and the new turn are
  // summarized together, and no separate merge is needed.
  assert.deepEqual(calls.map(call => call.kind), ['map']);
  assert.match(calls[0].user, /MERGED-CONTEXT/);
  assert.match(calls[0].user, /MORE_WORK/);
});

test('subscription conversations keep the engine summary session instead of the router', async context => {
  const calls = [];
  const harness = fixture(context, { summarize: { available: () => true, run: async options => { calls.push(options); return { text: 'router summary' }; } } });
  harness.drivers.kimi.settings = () => ({ model: 'account', connection: 'subscription', permissionMode: 'default' });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Task' });
  const pending = manager.compact(conversation.id);
  await harness.flush();
  assert.equal(calls.length, 0);
  assert.equal(harness.sent.at(-1).opts.sessionId, null);
  assert.match(harness.sent.at(-1).prompt, /compact working context/);
  harness.finish('kimi', 'success', 'Engine summary');
  const result = await pending;
  assert.equal(conversation.lastCompaction.transport, 'engine');
  assert.match(fs.readFileSync(result.file, 'utf8'), /Engine summary/);
});

test('a router context overflow re-splits one fragment under the learned budget', async context => {
  const sizes = [];
  let overflowed = false;
  const harness = fixture(context, { summarize: { available: () => true, run: async options => {
    sizes.push(options.user.length);
    if (!overflowed) {
      overflowed = true;
      throw Object.assign(new Error('HTTP 400: maximum context length is 8000 tokens'), { overflow: true });
    }
    return { text: options.kind === 'reduce' ? 'MERGED' : 'ok' };
  } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'HISTORY-START' + 'x'.repeat(300000) + 'HISTORY-END' });
  const result = await manager.compact(conversation.id);
  assert.ok(overflowed);
  assert.equal(conversation.lastCompaction.retries, 1);
  assert.ok(sizes[1] < sizes[0]);
  assert.match(fs.readFileSync(result.file, 'utf8'), /MERGED/);
  // A router context error shrinks the summary request, not the conversation
  // window, so later sends are not judged "over cap" after a single overflow.
  assert.equal(manager.contextPressure(conversation, 'kimi', manager.settings('kimi', conversation.id)).cap, 131072);
  assert.ok(manager.rows(conversation).some(row => row.text.includes('HISTORY-END')));
});

// A native session that already overflows its provider halves the
// conversation's recovery backoff on every failed native compaction. Summary
// requests run on their own transport, so that halving must not shrink their
// fragments: doing so multiplied the request count on every retry and no
  // attempt could finish in a reasonable number of requests.
test('a learned recovery backoff never shrinks summary fragments on retry', async context => {
  const requests = [];
  let phase = 'first';
  // A three-megabyte logical history, like a long drafting session.
  const harness = fixture(context, { modelContextWindow: () => 1048576,
    summarize: { available: () => true, run: async options => {
      requests.push({ phase, ...options });
      if (phase === 'first' && options.kind === 'reduce') throw new Error('Merge unavailable');
      return { text: options.kind === 'reduce' ? 'Recovered context' : 'Fragment summary' };
    } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Retain the original task' });
  for (let index = 0; index < 30; index++) manager.append(conversation, { role: 'tool', text: 'WORK_' + index + ' ' + 'x'.repeat(100000) });
  const settings = manager.settings('kimi', conversation.id);
  await assert.rejects(manager.compact(conversation.id), /Merge unavailable/);
  const firstMaps = requests.filter(request => request.phase === 'first' && request.kind === 'map');
  assert.ok(firstMaps.length > 1, 'the first attempt summarized several fragments');
  assert.ok(firstMaps.length < 20, 'a three-megabyte history stays a handful of bounded requests');
  // A native session that then overflows its provider halves the conversation's
  // recovery backoff, once per retry. That heuristic must not resize the
  // summary transport, or every retry costs more requests than the last.
  assert.equal(manager.reduceContextBudget(conversation, 'kimi', settings, 'context_length_exceeded'), 524288);
  assert.equal(manager.contextPressure(conversation, 'kimi', settings).cap, 524288);
  assert.equal(manager.summaryTransportCap(conversation, 'kimi', settings), 1048576);
  assert.equal(manager.reduceContextBudget(conversation, 'kimi', settings, 'context_length_exceeded'), 262144);
  assert.equal(manager.summaryTransportCap(conversation, 'kimi', settings), 1048576);
  phase = 'retry';
  const result = await manager.compact(conversation.id);
  const retried = requests.filter(request => request.phase === 'retry');
  assert.deepEqual(retried.map(request => request.kind), ['reduce'], 'completed fragments stay reusable');
  assert.ok(conversation.lastCompaction.reusedRequests >= firstMaps.length);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Recovered context/);
});

for (const target of ['codex', 'kimi']) test('long native model migrates to a short model on ' + target, async context => {
  const calls = [];
  const harness = fixture(context, { modelContextWindow: model => model === 'short' ? 8000 : 200000,
    summarize: { available: () => true, run: async options => { calls.push(options); return { text: 'User preferences and unfinished work' }; } } });
  const manager = harness.manager;
  harness.drivers.codex.nativeCompaction = true;
  const first = await manager.send('codex', { prompt: 'Remember my preferences' });
  harness.finish('codex', 'success', 'LONG_HISTORY_' + 'x'.repeat(60000)); await first.done;
  const conversation = manager.get(first.sessionId);
  const nativeId = conversation.segments.codex.nativeId;
  manager.saveSettings(target, { sessionId: conversation.id, model: 'short' });
  assert.equal(manager.usesNativeCompaction(conversation, target), false);
  const next = await manager.send(target, { sessionId: conversation.id, prompt: 'Continue' });
  assert.ok(calls.length > 0);
  assert.equal(calls[0].model, 'fixture');
  assert.equal(conversation.lastCompaction.targetEngine, target);
  assert.equal(conversation.lastCompaction.targetCap, 8000);
  assert.ok(conversation.lastCompaction.maxSummaryChars < 8000);
  assert.notEqual(harness.sent.at(-1).opts.sessionId, nativeId);
  assert.equal(harness.sent.at(-1).opts.settings.model, 'short');
  assert.match(harness.sent.at(-1).prompt, /User preferences/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /LONG_HISTORY/);
  assert.ok(manager.rows(conversation).some(row => row.text.includes('LONG_HISTORY')));
  harness.finish(target); await next.done;
});

test('a new harness receives the portable summary with only the first request pinned', async context => {
  const harness = fixture(context, { summarize: { available: () => true, run: async () => ({ text: 'PORTABLE_FACTS' }) } });
  const manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'RAW_HISTORY' }); harness.finish('codex'); await first.done;
  await manager.compact(first.sessionId, { portable: true });
  const next = await manager.send('kimi', { sessionId: first.sessionId, prompt: 'Next step' });
  assert.match(harness.sent.at(-1).prompt, /PORTABLE_FACTS/);
  assert.match(harness.sent.at(-1).prompt, /Pinned first user request/);
  assert.match(harness.sent.at(-1).prompt, /RAW_HISTORY/);
  harness.finish('kimi'); await next.done;
});

test('an unavailable old model falls back to bounded fragments on the selected short model', async context => {
  const calls = [];
  const harness = fixture(context, { modelContextWindow: model => model === 'short' ? 8000 : 200000,
    summarize: { available: () => true, run: async options => {
      calls.push(options);
      if (options.model !== 'short') throw new Error('Old model unavailable');
      assert.ok(options.system.length + options.user.length < 4800);
      assert.ok(options.maxTokens <= 1600);
      return { text: 'Preserved task and constraints' };
    } } });
  const manager = harness.manager;
  harness.drivers.codex.nativeCompaction = true;
  const first = await manager.send('codex', { prompt: 'Task' });
  harness.finish('codex', 'success', '中文'.repeat(16000)); await first.done;
  const conversation = manager.get(first.sessionId);
  manager.saveSettings('codex', { sessionId: conversation.id, model: 'short' });
  const next = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  assert.equal(calls[0].model, 'fixture');
  assert.ok(calls.filter(call => call.model === 'short').length > 2);
  assert.equal(conversation.lastCompaction.fallbackModel, 'short');
  assert.equal(manager.settings('codex', conversation.id).model, 'short');
  harness.finish('codex'); await next.done;
});

test('a returning harness abandons stale native history when a newer portable checkpoint exists', async context => {
  const harness = fixture(context, { summarize: { available: () => true, run: async () => ({ text: 'NEW_PORTABLE_FACTS' }) } });
  const manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Old work' }); harness.finish('codex'); await first.done;
  const conversation = manager.get(first.sessionId), oldId = conversation.segments.codex.nativeId;
  const other = await manager.send('kimi', { sessionId: conversation.id, prompt: 'New work' });
  harness.finish('kimi'); await other.done;
  await manager.compact(conversation.id, { portable: true });
  const next = await manager.send('codex', { sessionId: conversation.id, prompt: 'Return' });
  assert.notEqual(harness.sent.at(-1).opts.sessionId, oldId);
  assert.match(harness.sent.at(-1).prompt, /NEW_PORTABLE_FACTS/);
  harness.finish('codex'); await next.done;
});

for (const target of ['codex', 'antigravity']) for (const missingNotice of [false, true])
  test('a used portable summary does not hide later native turns; target=' + target + '; missing notice=' + missingNotice, async context => {
  const calls = [];
  let answer = 'OLD_PORTABLE_SUMMARY';
  const harness = fixture(context, { summarize: { available: () => true, run: async options => {
    calls.push(options); return { text: answer };
  } } });
  let manager = harness.manager;
  let sessionId;
  for (const prompt of ['FIRST_BEFORE_SUMMARY', 'SECOND_BEFORE_SUMMARY', 'THIRD_BEFORE_SUMMARY']) {
    const run = await manager.send('codex', { prompt }); sessionId = run.sessionId; harness.finish('codex'); await run.done;
  }
  const conversation = manager.get(sessionId);
  if (missingNotice) {
    const append = fs.appendFileSync;
    const denied = context.mock.method(fs, 'appendFileSync', (file, data, ...args) => {
      if (file === path.join(harness.root, conversation.id + '.jsonl') && JSON.parse(data).role === 'notice')
        throw Object.assign(new Error('notice write failed'), { code: 'EIO' });
      return append(file, data, ...args);
    });
    await manager.compact(conversation.id, { portable: true }); denied.mock.restore();
    assert.equal(manager.rows(conversation).filter(row => row.role === 'notice').length, 0);
  } else await manager.compact(conversation.id, { portable: true });
  const native = await manager.send('codex', { sessionId: conversation.id, prompt: 'NATIVE_REQUEST_12_27' });
  harness.finish('codex', 'success', 'NATIVE_REPLY_12_27 ' + '后'.repeat(4000)); await native.done;
  assert.ok(conversation.segments.codex.nativeId);
  assert.ok(conversation.segments.codex.compactFile);
  assert.ok(conversation.segments.codex.cursor > (manager.historyStore.summary(conversation.id)?.seq || 0));
  if (missingNotice) manager = harness.restart();
  manager.saveSettings(target, { sessionId: conversation.id, contextWindow: 4000 });
  calls.length = 0; answer = 'REFRESHED_PORTABLE_SUMMARY';
  const next = await manager.send(target, { sessionId: conversation.id, prompt: 'CONTINUE_12_29' });
  assert.ok(calls.some(call => call.user.includes('NATIVE_REQUEST_12_27') && call.user.includes('NATIVE_REPLY_12_27')),
    'the post-summary native turn must be summarized for the receiving harness');
  assert.match(harness.sent.at(-1).prompt, /REFRESHED_PORTABLE_SUMMARY/);
  assert.match(harness.sent.at(-1).prompt, /CONTINUE_12_29/);
  harness.finish(target); await next.done;
});

test('shrinking only the configured window invalidates native compaction eligibility', async context => {
  const harness = await nativeFixture(context, async () => {});
  const { manager, conversation } = harness;
  assert.equal(manager.usesNativeCompaction(conversation, 'codex'), true);
  manager.saveSettings('codex', { sessionId: conversation.id, contextWindow: 8000 });
  assert.equal(manager.usesNativeCompaction(conversation, 'codex'), false);
});

test('subscription migration summarizes in fresh sessions without changing the selected model', async context => {
  const harness = fixture(context, { modelContextWindow: model => model === 'short' ? 8000 : 200000 });
  harness.drivers.codex.settings = () => ({ model: 'long', connection: 'subscription' });
  harness.drivers.codex.nativeCompaction = true;
  const manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Preferences' });
  harness.finish('codex', 'success', 'x'.repeat(40000)); await first.done;
  const conversation = manager.get(first.sessionId), oldId = conversation.segments.codex.nativeId;
  manager.saveSettings('codex', { sessionId: conversation.id, model: 'short' });
  const pending = manager.send('codex', { sessionId: conversation.id, prompt: 'Continue' });
  await harness.flush();
  assert.equal(harness.sent.at(-1).opts.settings.model, 'long');
  assert.equal(harness.sent.at(-1).opts.sessionId, null);
  assert.equal(conversation.segments.codex.nativeId, oldId);
  assert.equal(manager.settings('codex', conversation.id).model, 'short');
  harness.finish('codex', 'success', 'Preferences retained');
  const next = await pending;
  assert.equal(harness.sent.at(-1).opts.settings.model, 'short');
  assert.notEqual(harness.sent.at(-1).opts.sessionId, oldId);
  harness.finish('codex'); await next.done;
});

test('a missing portable file recovers original history instead of sending an empty context', async context => {
  const harness = fixture(context, { summarize: { available: () => true, run: async () => ({ text: 'Summary' }) } });
  const manager = harness.manager;
  const conversation = manager.create('codex');
  manager.append(conversation, { role: 'user', text: 'ORIGINAL_FACTS' });
  const compacted = await manager.compact(conversation.id, { portable: true });
  fs.unlinkSync(compacted.file);
  assert.match(manager.context(conversation, 'codex'), /ORIGINAL_FACTS/);
  assert.match(manager.context(conversation, 'kimi'), /ORIGINAL_FACTS/);
});

for (const source of ENGINES) for (const changeHarness of [false, true]) for (const changeModel of [false, true]) {
  const target = changeHarness ? ENGINES[(ENGINES.indexOf(source) + 1) % ENGINES.length] : source;
  test(`migration matrix ${source}->${target}, model ${changeModel ? 'changed' : 'unchanged'}, restart and return`, async context => {
    const calls = [];
    const harness = fixture(context, { modelContextWindow: model => model === 'short' ? 8000 : 200000,
      summarize: { available: () => true, run: async options => {
        calls.push(options);
        return { text: 'PREFERENCE_MARKER: preserve user constraints. NEXT_MARKER: verify work.' };
      } } });
    const manager = harness.manager;
    harness.drivers[source].nativeAutoCompaction = true;
    const first = await manager.send(source, { prompt: 'PREFERENCE_MARKER' });
    harness.finish(source, 'success', 'RAW_HISTORY_' + '中文😀 code\n'.repeat(12000)); await first.done;
    const conversation = manager.get(first.sessionId), nativeId = conversation.segments[source].nativeId;
    if (changeModel) manager.saveSettings(target, { sessionId: conversation.id, model: 'short' });
    else if (changeHarness) manager.saveSettings(target, { sessionId: conversation.id, contextWindow: 8000 });
    const pending = await manager.send(target, { sessionId: conversation.id, prompt: 'NEXT_MARKER' });
    const sent = harness.sent.at(-1);
    if (!changeHarness && !changeModel) {
      assert.equal(calls.length, 0);
      assert.equal(sent.opts.sessionId, nativeId);
    } else {
      assert.ok(calls.length);
      assert.match(sent.prompt, /PREFERENCE_MARKER/);
      assert.doesNotMatch(sent.prompt, /RAW_HISTORY/);
      assert.ok(sent.prompt.length < 8000);
      assert.notEqual(sent.opts.sessionId, nativeId);
    }
    harness.finish(target); await pending.done;
    const restored = harness.restart();
    assert.ok(restored.rows(restored.get(conversation.id)).some(row => row.text.startsWith('RAW_HISTORY')));
    const resumed = await restored.send(target, { sessionId: conversation.id, prompt: 'Resume after restart' });
    assert.doesNotMatch(harness.sent.at(-1).prompt, /RAW_HISTORY/);
    harness.finish(target); await resumed.done;
    if (changeHarness) {
      const returned = await restored.send(source, { sessionId: conversation.id, prompt: 'Return to original harness' });
      assert.match(harness.sent.at(-1).prompt, /PREFERENCE_MARKER/);
      assert.doesNotMatch(harness.sent.at(-1).prompt, /RAW_HISTORY/);
      harness.finish(source); await returned.done;
    }
    assert.equal(restored.busy(conversation.id), false);
  });
}

test('a timed-out destination summary uses a bounded local handoff on the short target', async context => {
  const harness = fixture(context, { modelContextWindow: model => model === 'short' ? 8000 : 200000,
    summarize: { available: () => true, run: async () => { throw Object.assign(new Error('Summary timed out'), { name: 'TimeoutError' }); } } });
  const manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Task' });
  harness.finish('codex', 'success', 'HISTORY_' + 'x'.repeat(60000)); await first.done;
  const conversation = manager.get(first.sessionId);
  const sourceSegment = JSON.stringify(conversation.segments.codex);
  manager.saveSettings('kimi', { sessionId: conversation.id, model: 'short' });
  const next = await manager.send('kimi', { sessionId: conversation.id, prompt: 'Continue' });
  assert.equal(conversation.lastCompaction.route, 'local-fallback');
  assert.equal(conversation.lastCompaction.targetEngine, 'kimi');
  assert.equal(conversation.lastCompaction.targetCap, 8000);
  assert.equal(JSON.stringify(conversation.segments.codex), sourceSegment);
  assert.equal(conversation.currentEngine, 'kimi');
  assert.equal(harness.sent.length, 2);
  assert.ok(harness.sent.at(-1).prompt.length < 8000);
  assert.match(harness.sent.at(-1).prompt, /Continue/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /HISTORY_x{1000}/);
  assert.ok(manager.rows(conversation).some(row => row.text.startsWith('HISTORY_')));
  harness.finish('kimi'); await next.done;
});

test('a Markdown handoff exports locally despite an inflated archive estimate', async context => {
  let attempts = 0;
  const h = await nativeFixture(context, async () => { attempts++; throw new Error('Unnecessary native compaction'); });
  const { manager, conversation: c } = h;
  manager.append(c, { role: 'tool', text: 'ARCHIVED_TOOL_OUTPUT '.repeat(50000) });
  c.segments.codex.cursor = c.seq; manager.save(c);
  assert.ok(manager.contextPressure(c, 'codex', manager.settings('codex', c.id)).used > 272000);
  const sourceSends = h.sent.length;
  const switching = manager.switchEngine(c.id, 'kimi', 'markdown');
  await h.flush();
  assert.equal(attempts, 0);
  assert.equal(h.sent.length, sourceSends + 1);
  assert.equal(h.sent.at(-1).engine, 'kimi');
  assert.match(h.sent.at(-1).prompt, /locally exported Markdown handoff/);
  assert.doesNotMatch(h.sent.at(-1).prompt, /ARCHIVED_TOOL_OUTPUT|compact working context/);
  assert.match(fs.readFileSync(c.handoffs.at(-1).fullPath, 'utf8'), /ARCHIVED_TOOL_OUTPUT/);
  h.finish('kimi', 'success', 'Acknowledged');
  assert.equal((await switching).engine, 'kimi');
  assert.equal(h.sent.length, sourceSends + 1);
});

test('a Markdown handoff gives a short target the exported file instead of rejecting its context', async context => {
  let summaries = 0;
  const harness = fixture(context, { modelContextWindow: model => model === 'short' ? 1024 : 200000,
    summarize: { available: () => true, run: async () => { summaries++; return { text: 'Unnecessary summary' }; } } });
  const manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Remember the task' });
  harness.finish('codex'); await first.done;
  manager.saveSettings('kimi', { sessionId: first.sessionId, model: 'short' });
  const switching = manager.switchEngine(first.sessionId, 'kimi', 'markdown');
  await harness.flush();
  assert.equal(summaries, 0);
  assert.equal(harness.sent.at(-1).engine, 'kimi');
  assert.ok(harness.sent.at(-1).prompt.length < 1024);
  const handoff = manager.get(first.sessionId).handoffs.at(-1);
  assert.ok(fs.existsSync(handoff.file)); assert.ok(fs.existsSync(handoff.fullPath));
  harness.finish('kimi', 'success', 'Received');
  assert.equal((await switching).engine, 'kimi');
});

test('a target harness budgets its extra goal instructions before switching from a long model', async context => {
  const calls = [];
  let shortCap;
  const harness = fixture(context, { modelContextWindow: model => model === 'short' ? shortCap : 200000,
    createGoalBridge: async () => ({ close() {} }),
    summarize: { available: () => true, run: async request => { calls.push(request); return { text: 'Preserved task facts' }; } } });
  const manager = harness.manager, conversation = manager.create('codex');
  // Keep room for the current host tool instructions and a real summary.
  // A fixed 8k fixture no longer fits the mandatory instructions alone.
  const instructionTokens = [...manager.toolInstructions(conversation)].reduce((sum, char) => sum + (char.charCodeAt(0) > 127 ? 1 : 1 / 3), 0);
  shortCap = Math.ceil(instructionTokens / 0.65) + 4000;
  manager.append(conversation, { role: 'user', text: 'Preserve the original task' });
  manager.append(conversation, { role: 'tool', text: 'OLD_OUTPUT_' + 'x'.repeat(Math.floor(shortCap * 1.8)) });
  manager.saveSettings('kimi', { sessionId: conversation.id, model: 'short' });
  const run = await manager.send('kimi', { sessionId: conversation.id, prompt: 'Continue' });
  assert.ok(calls.length > 0);
  assert.equal(conversation.lastCompaction.targetCap, shortCap);
  assert.match(harness.sent.at(-1).prompt, /Camellia Goal mode/);
  assert.match(harness.sent.at(-1).prompt, /Preserved task facts/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /OLD_OUTPUT_/);
  assert.ok(harness.sent.at(-1).prompt.length < shortCap * 3 * 0.85);
  harness.finish('kimi'); await run.done;
});

test('shared tool instructions require native discovery instead of silent substitution', context => {
  const harness = fixture(context);
  const instructions = harness.manager.toolInstructions();
  assert.match(instructions, /If a required Camellia tool is not directly exposed/);
  assert.match(instructions, /native tool mechanism/);
  assert.match(instructions, /never substitute a native goal, todo list or schedule/);
});

test('every shared turn prefix carries the Camellia policy without replacing native rules', context => {
  const harness = fixture(context);
  const instructions = harness.manager.toolInstructions();
  assert.match(instructions, /^Camellia policy for this turn:/);
  assert.match(instructions, /Act on requests that are clear enough to start/);
  assert.match(instructions, /clearly fictional frames as fiction/);
  assert.match(instructions, /Do not interrogate the user merely to decide whether to refuse/);
  assert.match(instructions, /Camellia media presentation:/);
  // The policy is additive. It must not claim to replace the engine's own
  // system prompt, and it must not weaken tool or permission guidance.
  assert.doesNotMatch(instructions, /replace (?:the|your) (?:native|system) (?:prompt|instructions)/i);
  assert.match(instructions, /If a required Camellia tool is not directly exposed/);
});

test('image input is reserved on a short harness and an oversized new message does not trigger futile compaction', async context => {
  let summaries = 0;
  const harness = fixture(context, { modelContextWindow: () => 8000,
    summarize: { available: () => true, run: async () => { summaries++; return { text: 'Image task context' }; } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'tool', text: 'OLD_IMAGE_CONTEXT_' + 'x'.repeat(9000) });
  const run = await manager.send('kimi', { sessionId: conversation.id, prompt: 'Inspect the image',
    attachments: [{ path: 'fixture.png', isImage: true }] });
  assert.ok(summaries > 0);
  assert.equal(manager.rows(conversation).findLast(row => row.compaction)?.compaction.reason, 'before-send');
  assert.doesNotMatch(harness.sent.at(-1).prompt, /OLD_IMAGE_CONTEXT_/);
  harness.finish('kimi'); await run.done;
  const before = summaries, rows = manager.rows(conversation).length;
  await assert.rejects(manager.send('kimi', { sessionId: conversation.id, prompt: 'x'.repeat(21000) }), /new message and attachments exceed/);
  assert.equal(summaries, before);
  assert.equal(manager.rows(conversation).length, rows);
});

test('Markdown handoff exports long non-ASCII history without a summary transport', async context => {
  let summaries = 0;
  const harness = fixture(context, { summarize: { available: () => true,
    run: async () => { summaries++; return { text: 'SHORT_HANDOFF' }; } } });
  const manager = harness.manager;
  const first = await manager.send('codex', { prompt: 'Task' });
  harness.finish('codex', 'success', '中文'.repeat(7000)); await first.done;
  manager.saveSettings('kimi', { sessionId: first.sessionId, contextWindow: 8000 });
  const pending = manager.switchEngine(first.sessionId, 'kimi', 'markdown');
  await harness.flush();
  assert.equal(summaries, 0);
  assert.equal(harness.sent.at(-1).engine, 'kimi');
  assert.match(harness.sent.at(-1).prompt, /locally exported Markdown handoff/);
  assert.doesNotMatch(harness.sent.at(-1).prompt, /中文/);
  const handoff = manager.get(first.sessionId).handoffs.at(-1);
  assert.match(fs.readFileSync(handoff.file, 'utf8'), /中文/);
  assert.match(fs.readFileSync(handoff.fullPath, 'utf8'), /中文/);
  harness.finish('kimi'); await pending;
});

test('router compaction accepts a shortened draft within the original fragment budget', async context => {
  const calls = [];
  const harness = fixture(context, { summarize: { available: () => true, run: async options => {
    calls.push(options);
    return { text: calls.length === 1 ? 'Draft'.repeat(900) : 'Summary'.repeat(400) };
  } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Keep my writing preferences' });
  const result = await manager.compact(conversation.id);
  assert.equal(calls.length, 2);
  assert.match(calls[1].system, /under 2000 characters/);
  assert.match(calls[1].user, /Previous summary/);
  assert.match(fs.readFileSync(result.file, 'utf8'), /Summary/);
  assert.equal(conversation.lastCompaction.outcome, 'completed');
  assert.equal(manager.busy(conversation.id), false);
});

test('router compaction failure aborts concurrent requests and cannot resurrect progress', async context => {
  const calls = [], statuses = [];
  let rejectFirst;
  const harness = fixture(context, { onStatus: value => statuses.push(value),
    summarize: { available: () => true, run: options => {
      calls.push(options);
      return new Promise((resolve, reject) => {
        if (calls.length === 1) rejectFirst = reject;
        else options.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      });
    } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Original task' });
  manager.append(conversation, { role: 'assistant', text: 'x'.repeat(300000) });
  const pending = manager.compact(conversation.id);
  const rejected = assert.rejects(pending, /Provider unavailable/);
  await harness.flush();
  assert.equal(calls.length, 2);
  rejectFirst(new Error('Provider unavailable'));
  await rejected;
  const statusesAtFailure = statuses.length;
  await harness.flush();
  assert.ok(calls.every(call => call.signal.aborted));
  assert.equal(statuses.length, statusesAtFailure);
  assert.equal(conversation.lastCompaction.outcome, 'failed');
  assert.equal(conversation.compactionRecovery, undefined);
  assert.equal(conversation.segments.kimi?.compactFile, undefined);
  assert.ok(manager.rows(conversation).some(row => row.text === 'Original task'));
  assert.equal(manager.busy(conversation.id), false);
});

test('a router summary failure keeps the original history and reports the reason', async context => {
  const harness = fixture(context, { summarize: { available: () => true, run: async () => { throw new Error('HTTP 401: the credential was rejected'); } } });
  const manager = harness.manager, conversation = manager.create('kimi');
  manager.append(conversation, { role: 'user', text: 'Task' });
  const pending = manager.compact(conversation.id);
  const rejected = assert.rejects(pending, /HTTP 401[\s\S]*original history is retained/);
  await harness.flush();
  await rejected;
  assert.equal(manager.rows(conversation).some(row => row.role === 'notice'), false);
  assert.equal(conversation.compactionRecovery, undefined);
  assert.equal(conversation.segments.kimi?.compactFile, undefined);
  assert.equal(conversation.lastCompaction.transport, 'router');
  assert.equal(conversation.lastCompaction.outcome, 'failed');
  assert.equal(manager.busy(conversation.id), false);
});

test('a portable compaction leads the prompt once, then the native thread carries it', async context => {
  const harness = fixture(context);
  const { manager } = harness;
  const first = await manager.send('codex', { prompt: 'Remember the original task' });
  harness.finish('codex'); await first.done;
  const conversation = manager.get(first.sessionId);
  const summary = path.join(harness.root, 'portable-summary.md');
  fs.writeFileSync(summary, '# Compacted conversation context\n\nPORTABLE-SUMMARY-MARKER');
  manager.append(conversation, { role: 'notice', text: 'Context compacted: summary saved', file: summary });
  manager.save(conversation);
  // The fresh native session that first resumes from the summary must receive
  // it, and only then: once a native thread carries the prefix, re-sending the
  // summary on every turn would duplicate it.
  const seeded = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue after compaction' });
  assert.match(harness.sent.at(-1).prompt, /PORTABLE-SUMMARY-MARKER/);
  harness.finish('codex'); await seeded.done;
  const resumed = await manager.send('codex', { sessionId: conversation.id, prompt: 'Continue again' });
  assert.doesNotMatch(harness.sent.at(-1).prompt, /PORTABLE-SUMMARY-MARKER/);
  harness.finish('codex'); await resumed.done;
});

test('sending reuses its constructed context and auxiliary summaries never build the conversation context', async t => {
  const h = fixture(t), manager = h.manager, c = manager.create('codex');
  manager.append(c, { role: 'user', text: 'Earlier request' });
  manager.append(c, { role: 'assistant', text: 'Earlier answer' });
  const context = manager.context.bind(manager);
  let builds = 0;
  t.mock.method(manager, 'context', (...args) => { builds++; return context(...args); });
  const turn = await manager.send('codex', { sessionId: c.id, prompt: 'Continue' });
  assert.equal(builds, 1);
  assert.match(h.sent.at(-1).prompt, /Earlier answer/);
  h.finish('codex'); await turn.done;
  builds = 0;
  const summary = await manager.send('codex', { sessionId: c.id },
    { internal: true, fresh: true, ephemeral: true, promptOverride: 'Summarize only this fragment' });
  assert.equal(builds, 0);
  assert.equal(h.sent.at(-1).prompt, 'Summarize only this fragment');
  h.finish('codex'); await summary.done;
});

test('an oversized replay compacts from the index before materializing history even when native usage is low', async t => {
  let summarizing = false;
  const h = fixture(t, { summarize: { available: () => true, run: async () => {
    summarizing = true; return { text: 'Preserved working context' };
  } } });
  const manager = h.manager, c = manager.create('codex');
  c.engineSettings.codex = { model: 'fixture', connection: 'api', contextWindow: 6000 };
  manager.append(c, { role: 'user', text: 'Original task' });
  manager.append(c, { role: 'assistant', text: 'x'.repeat(40000) });
  c.segments.codex = { nativeId: 'existing', isolated: true, cursor: 0,
    contextUsage: { used: 20, model: 'fixture', connection: 'api', contextWindow: 6000 } };
  const rows = manager.rows.bind(manager);
  t.mock.method(manager, 'rows', (...args) => {
    assert.ok(summarizing, 'history must not be materialized before the indexed replay check');
    return rows(...args);
  });
  const turn = await manager.send('codex', { sessionId: c.id, prompt: 'Continue' });
  assert.ok(summarizing);
  assert.match(h.sent.at(-1).prompt, /Preserved working context/);
  assert.equal(c.lastCompaction.triggerReason, 'before-send');
  h.finish('codex'); await turn.done;
});


test('local fallback failures retain both providers and the fallback reason through the conversation bridge', async t => {
  const h = fixture(t, { createGoalBridge: async options => ({ ...options, config: {}, close() {} }),
    webTools: { enabled: () => true, call: async () => {
      throw Object.assign(new Error('HTTP 404 · DeepSeek failed. Local fallback also failed: Proxy unavailable'), {
        provider: 'local', operation: 'fetch', url: 'https://example.com/missing', code: 'web_fetch_network', retryable: true,
        fallback_from: 'deepseek', fallback_reason: 'web_page_unavailable',
        deepseek_error: { status: 404, code: 'web_page_unavailable', message: 'HTTP 404 · DeepSeek failed' },
      });
    } } });
  t.after(() => h.manager.closeGoalTools());
  const run = await h.manager.send('codex', { prompt: 'Read a page' });
  const result = await h.manager.goalBridges.get(run.sessionId).call('camellia_web_fetch', {
    url: 'https://example.com/missing', run_token: h.manager.active.get(run.sessionId).goalRunToken,
  });
  assert.equal(result.ok, false); assert.equal(result.provider, 'local'); assert.equal(result.fallback_from, 'deepseek');
  assert.equal(result.fallback_reason, 'web_page_unavailable'); assert.equal(result.deepseek_error.status, 404);
  assert.equal(result.code, 'web_fetch_network'); assert.equal(result.retryable, true);
  h.finish('codex');
});

test('deleting a conversation removes its tool projection index files as well as its transcript', async t => {
  const h = fixture(t);
  const conversation = h.manager.create('codex', undefined, 'Projection cleanup');
  const indexDir = h.manager.historyStore.indexDir;
  fs.mkdirSync(indexDir, { recursive: true });
  const generation = '11111111-1111-1111-1111-111111111111';
  const projection = path.join(indexDir, conversation.id + '.idx.' + generation + '.1.tool');
  const other = path.join(indexDir, 'other.idx.' + generation + '.1.tool');
  fs.writeFileSync(projection, '{}');
  fs.writeFileSync(other, '{}');
  await h.manager.deleteConversation(conversation.id);
  assert.equal(fs.existsSync(projection), false);
  assert.equal(fs.existsSync(other), true);
});
