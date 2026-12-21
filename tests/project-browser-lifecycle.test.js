'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createComputerUse } = require('../src/engines/computer-use');
const { removeTree } = require('./test-fs.cjs');

test('stopping project-preview startup closes the session created by the deferred start', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-project-start-stop-'));
  let resolveStart;
  let closed = false;
  const session = {
    pageId: 1,
    async close() { closed = true; },
    async currentUrl() { return 'http://localhost:3000/'; },
    async observe() { throw new Error('observe must not run after stop'); },
  };
  const projectBrowser = {
    startAgent: () => new Promise(resolve => { resolveStart = resolve; }),
    annotations: { resolve() {} },
  };
  const computer = createComputerUse({
    dataDir: directory, projectBrowser,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
  });
  const active = { c: { id: 'project-start-stop', workspaceId: 'workspace' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  try {
    const starting = computer.start(active, {
      run_token: 'token', goal: 'Stop during project startup',
      target: { kind: 'web', surface: 'project', url: 'http://localhost:3000/' },
    });
    const taskId = computer.view(active.c.id).task_id;
    const stopping = computer.stop(active.c.id, taskId);
    resolveStart(session);
    const started = await starting;
    assert.equal(started.ok, false);
    assert.equal(started.stopped, true);
    const stopped = await stopping;
    assert.equal(stopped.status, 'cancelled');
    assert.equal(closed, true);
  } finally {
    await computer.close();
    removeTree(directory);
  }
});
