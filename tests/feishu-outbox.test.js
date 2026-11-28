'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FeishuOutbox } = require('../src/main/remote/feishu/outbox');
const { removeTree } = require('./test-fs.cjs');

function temp(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-feishu-outbox-'));
  context.after(() => removeTree(root));
  return root;
}

test('Feishu outbox persists pending entries and survives restart', context => {
  const root = temp(context);
  const file = path.join(root, 'outbox.json');
  const outbox = new FeishuOutbox({ file });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1',
    payload: { text: 'final answer' }, conversationId: 'conversation-1' });
  const restarted = new FeishuOutbox({ file });
  assert.equal(restarted.pending().length, 1);
  assert.equal(restarted.pending()[0].payload.text, 'final answer');
  assert.equal(restarted.pending()[0].conversationId, 'conversation-1');
});

test('Feishu outbox reuses a stable id instead of duplicating a retry', context => {
  const root = temp(context);
  const outbox = new FeishuOutbox({ file: path.join(root, 'outbox.json') });
  const first = outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'one' } });
  const retry = outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'two' } });
  assert.equal(first, retry);
  assert.equal(outbox.view().length, 1);
  assert.equal(outbox.view()[0].payload.text, 'one');
});

test('Feishu outbox recovers a send interrupted in the sending state', context => {
  const root = temp(context);
  const file = path.join(root, 'outbox.json');
  const outbox = new FeishuOutbox({ file });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'one' } });
  outbox.claim('send-1');
  const restarted = new FeishuOutbox({ file });
  assert.equal(restarted.pending().length, 1);
  assert.equal(restarted.pending()[0].state, 'pending');
  assert.equal(restarted.pending()[0].attempts, 1);
});

test('Feishu outbox removes completed entries and retains failures for retry', context => {
  const root = temp(context);
  const outbox = new FeishuOutbox({ file: path.join(root, 'outbox.json') });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'one' } });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-2', payload: { text: 'two' } });
  outbox.claim('send-1');
  outbox.complete('send-1');
  outbox.claim('send-2');
  outbox.fail('send-2', new Error('rate limited'));
  assert.equal(outbox.view().length, 1);
  assert.equal(outbox.pending()[0].lastError, 'rate limited');
});

test('Feishu outbox bounds entries and rejects invalid data', context => {
  const root = temp(context);
  const file = path.join(root, 'outbox.json');
  const outbox = new FeishuOutbox({ file, limit: 2 });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'one' } });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-2', payload: { text: 'two' } });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-3', payload: { text: 'three' } });
  assert.equal(outbox.view().length, 2);
  assert.deepEqual(outbox.view().map(entry => entry.id), ['send-2', 'send-3']);
  assert.throws(() => outbox.enqueue({ chatId: 'bad chat', kind: 'text', payload: { text: 'x' } }), /Invalid/);
  assert.throws(() => outbox.enqueue({ chatId: 'oc_12345678', kind: 'unknown', payload: {} }), /Invalid/);
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [] }));
  const reloaded = new FeishuOutbox({ file });
  assert.equal(reloaded.view().length, 0);
});

test('Feishu outbox marks an entry dead after the retry limit and stops retrying', context => {
  const root = temp(context);
  const outbox = new FeishuOutbox({ file: path.join(root, 'outbox.json') });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'one' } });
  for (let i = 0; i < 4; i += 1) {
    outbox.claim('send-1');
    outbox.fail('send-1', new Error('rate limited'));
    assert.equal(outbox.pending().length, 1);
    assert.equal(outbox.view()[0].state, 'failed');
  }
  outbox.claim('send-1');
  outbox.fail('send-1', new Error('rate limited'));
  assert.equal(outbox.view()[0].state, 'dead');
  assert.equal(outbox.view()[0].attempts, 5);
  assert.equal(outbox.pending().length, 0);
  assert.equal(outbox.claim('send-1'), null);
});

test('Feishu outbox persists dead entries across restart and keeps them out of pending', context => {
  const root = temp(context);
  const file = path.join(root, 'outbox.json');
  const outbox = new FeishuOutbox({ file, maxAttempts: 2 });
  outbox.enqueue({ chatId: 'oc_12345678', kind: 'text', id: 'send-1', payload: { text: 'one' } });
  outbox.claim('send-1'); outbox.fail('send-1', new Error('first'));
  outbox.claim('send-1'); outbox.fail('send-1', new Error('second'));
  const restarted = new FeishuOutbox({ file });
  assert.equal(restarted.view().length, 1);
  assert.equal(restarted.view()[0].state, 'dead');
  assert.equal(restarted.pending().length, 0);
});
