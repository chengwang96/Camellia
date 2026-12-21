'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { removeTree } = require('./test-fs.cjs');

const ENGINES = ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-routing-'));
  t.after(() => removeTree(root));
  const sent = [];
  const drivers = Object.fromEntries(ENGINES.map(engine => [engine, {
    settings: () => ({ model: 'fixture' }), saveSettings: value => value,
    ensure(opts) {
      const session = { gen: sent.length + 1, sessionId: engine + '-routing', running: false,
        settings: { cwd: opts.cwd }, opts,
        sendUserMessage(prompt) { session.running = true; sent.push({ engine, prompt, opts, session }); return true; },
        interrupt() {} };
      return session;
    },
  }]));
  const manager = new SharedConversations({ dir: root, loadConfig: () => ({}), saveConfig() {}, drivers, onEvent() {},
    createGoalBridge: async () => ({ call: async name => ({ ok: true, tool: name }), close() {} }) });
  t.after(() => manager.closeGoalTools());
  return { manager, sent };
}

test('ordinary goal and schedule requests inject the Camellia defaults on every engine', async t => {
  const { manager, sent } = fixture(t);
  for (const engine of ENGINES) {
    const run = await manager.send(engine, { prompt: '设定目标，开始开发' });
    const prompt = sent.at(-1).prompt;
    assert.ok(manager.goalBridges.get(run.sessionId), engine + ': no goal bridge');
    assert.match(prompt, /camellia_create_goal/, engine);
    assert.match(prompt, /Camellia Goal mode provides durable/, engine);
    assert.match(prompt, /Native goal tools remain available/, engine);
    assert.match(prompt, /never substitute a native goal, todo list or schedule/, engine);
    assert.match(prompt, /camellia_task_create/, engine);
    assert.match(prompt, /camellia_task_create.*default|default.*camellia_task_create|use Camellia scheduled tasks by default/i, engine);
    manager.active.get(run.sessionId).session.running = false;
    manager.capture(engine, { type: 'result', subtype: 'success', result: 'ok', session_id: sent.at(-1).session.sessionId,
      runId: sent.at(-1).session.gen });
    await run.done;
  }
});

test('an explicit native request keeps the native choice without a forced Camellia tool call', async t => {
  const { manager, sent } = fixture(t);
  const run = await manager.send('claude', { prompt: '使用 Claude 原生 Goal，不要创建 Camellia Goal' });
  assert.match(sent.at(-1).prompt, /Native goal tools remain available/);
  assert.match(sent.at(-1).prompt, /explicitly requests that engine's native implementation/);
  assert.equal(manager.active.get(run.sessionId).createdGoal, undefined);
  manager.active.get(run.sessionId).session.running = false;
  manager.capture('claude', { type: 'result', subtype: 'success', result: 'used native', session_id: sent.at(-1).session.sessionId,
    runId: sent.at(-1).session.gen });
  await run.done;
});
