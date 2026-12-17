'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHarness } = require('./main-process-harness.cjs');

test('desktop home overview IPC uses the live shared conversation index', async context => {
  const h = createHarness();
  context.after(() => h.cleanup());
  const first = h.api.sharedConversations.create('claude', null, 'First', h.folder('First'));
  first.titleSource = 'manual';
  h.api.sharedConversations.save(first);
  first.updatedAt = 10;
  const running = h.api.sharedConversations.create('codex', null, 'Running', h.folder('Running'));
  running.titleSource = 'manual';
  h.api.sharedConversations.save(running);
  running.updatedAt = 5;
  h.api.sharedConversations.activity = id => id === 'missing' ? null : id === running.id ? 'running' : null;
  const archived = h.api.sharedConversations.create('kimi', null, 'Archived', h.folder('Archived'));
  archived.titleSource = 'manual';
  h.api.sharedConversations.save(archived);
  await h.call('conversation-command', { engine: 'kimi', action: 'archive-session',
    payload: { id: archived.id } });
  h.api.sharedConversations.items.delete(running.id);

  const view = await h.call('home-overview');
  assert.equal(view.ok, true);
  // IPC values cross the VM context in the harness, so compare primitives or
  // plain JSON rather than realm-bound Array prototypes.
  assert.equal(view.active.length, 0);
  assert.ok(view.recent.some(row => row.id === first.id));
  assert.ok(!view.recent.some(row => row.id === archived.id));
  assert.equal(view.recent[0].title, 'First');
  assert.equal(view.recent[0].engine, 'claude');
});
