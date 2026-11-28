'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FeishuActionStore } = require('../src/main/remote/feishu/action-store');
const { removeTree } = require('./test-fs.cjs');

function temp(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-feishu-actions-'));
  context.after(() => removeTree(root));
  return root;
}

function action(overrides = {}) {
  return { conversationId: 'conversation-1', chatId: 'oc_12345678', runId: 3,
    fingerprint: 'f'.repeat(64), group: 'conversation-1:req-1', approvalId: 'req-1',
    allow: true, toolName: 'shell', ...overrides };
}

test('Feishu actions are opaque, one-shot and survive a restart', context => {
  const root = temp(context);
  const file = path.join(root, 'actions.json');
  const store = new FeishuActionStore({ file });
  const { token } = store.create(action());
  assert.match(token, /^[a-f0-9-]{36}$/);
  assert.equal(store.consume(token).approvalId, 'req-1');
  assert.equal(store.consume(token), null);
  const second = store.create(action({ approvalId: 'req-2' }));
  const restarted = new FeishuActionStore({ file });
  assert.equal(restarted.get(second.token).approvalId, 'req-2');
});

test('Feishu actions expire and are pruned', context => {
  let now = 1_000_000;
  const store = new FeishuActionStore({ file: path.join(temp(context), 'actions.json'),
    now: () => now, ttl: 1000 });
  const { token } = store.create(action());
  now += 1001;
  assert.equal(store.get(token), null);
  assert.equal(store.view().length, 0);
});

test('Feishu actions remove both choices of one approval', context => {
  const store = new FeishuActionStore({ file: path.join(temp(context), 'actions.json') });
  const allow = store.create(action({ allow: true }));
  const deny = store.create(action({ allow: false }));
  store.removeGroup('conversation-1:req-1');
  assert.equal(store.get(allow.token), null);
  assert.equal(store.get(deny.token), null);
});

test('Feishu action store rejects invalid records and bounds its size', context => {
  const root = temp(context);
  const file = path.join(root, 'actions.json');
  const store = new FeishuActionStore({ file, limit: 2 });
  const tokens = [store.create(action({ approvalId: 'a' })).token,
    store.create(action({ approvalId: 'b' })).token, store.create(action({ approvalId: 'c' })).token];
  assert.equal(store.view().length, 2);
  assert.equal(store.get(tokens[0]), null);
  assert.throws(() => store.create({}), /Invalid/);
});
