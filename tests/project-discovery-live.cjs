'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { discoverLocalProjects } = require('../src/main/project-discovery');

async function main() {
  const cwd = path.resolve(__dirname, '../examples/project-preview-demo');
  const port = 4199;
  const child = spawn(process.execPath, [path.join(cwd, 'server.js')], {
    cwd, env: { ...process.env, PORT: String(port) }, stdio: 'ignore', windowsHide: true,
  });
  try {
    const url = `http://127.0.0.1:${port}/api/state`;
    const deadline = Date.now() + 10000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(url);
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, 'the local demo became ready');
    const candidates = await discoverLocalProjects({
      context: {
        cwd, workspacePath: cwd, platform: process.platform,
        urls: [`http://127.0.0.1:${port}/`],
      },
    });
    const candidate = candidates.find(row => row.port === port);
    assert.ok(candidate, 'the running demo is discovered from its real listener and process');
    assert.equal(candidate.title, '界面校准台 · Camellia Preview Lab');
    assert.equal(candidate.relation, 'conversation');
    assert.equal(candidate.pid, child.pid);
    console.log('DISCOVERY_LIVE_RESULT ' + JSON.stringify({ ok: true, candidate }));
  } finally {
    child.kill();
    await new Promise(resolve => child.once('exit', resolve));
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
