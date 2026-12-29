'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiscussionManager } = require('../src/engines/discussions/manager');
const { offloadToolOutput } = require('../src/engines/discussions/tool-artifacts');
const { removeTree } = require('./test-fs.cjs');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-tool-output-'));
  t.after(() => removeTree(dir));
  const manager = new DiscussionManager({ dir });
  const group = manager.create({ cwd: dir });
  const member = manager.addMember(group.id, { engine: 'codex', connection: 'subscription', model: 'test', accountRef: 'account', name: 'Member' });
  const request = manager.enqueue(group.id, { requestId: 'tool', text: 'Run tool', participantIds: [member.id] });
  const delivery = manager.prepare(group.id, request.deliveryIds[0]);
  manager.saveInput(group.id, delivery.id, delivery.generation, { prompt: 'Run tool', inputThroughSeq: delivery.inputThroughSeq });
  manager.start(group.id, delivery.id, delivery.generation, randomUUID());
  return { manager, group, member, delivery };
}

test('small tool output stays inline', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-small-output-'));
  t.after(() => removeTree(dir));
  const saved = offloadToolOutput(dir, randomUUID(), 'read', 'short output');
  assert.deepEqual(saved, { output: 'short output', artifact: null });
});

test('large tool output becomes a verified workspace artifact and survives reload', t => {
  const h = setup(t), text = '工具输出\n'.repeat(5000);
  h.manager.tool(h.group.id, h.delivery.id, h.delivery.generation, { id: 'read-1', name: 'read_file', input: {}, output: text, status: 'completed' });
  let state = h.manager.get(h.group.id), tool = state.deliveries[0].tools[0];
  assert.ok(tool.output.length < text.length);
  assert.match(tool.output, /Preview/);
  assert.equal(fs.readFileSync(tool.artifact.path, 'utf8'), text);
  assert.equal(tool.artifact.bytes, Buffer.byteLength(text));
  h.manager.store.close();
  const reopened = new DiscussionManager({ dir: h.manager.store.dir });
  state = reopened.get(h.group.id);
  assert.deepEqual(state.deliveries[0].tools[0].artifact, tool.artifact);
  assert.equal(state.deliveries[0].tools[0].output, tool.output);
});
