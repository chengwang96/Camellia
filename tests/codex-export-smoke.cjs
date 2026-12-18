'use strict';

// Validate the exported rollout/index shape with the installed Codex CLI.
// The home is temporary; the user's personal ~/.codex is never read or written.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { exportSessions } = require('../src/main/codex-desktop-import');

async function main() {
  const fixtureRoot = path.join(__dirname, '..', '.tmp');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(fixtureRoot, 'codex-export-smoke-'));
  let passed = false;
  try {
  const home = path.join(root, 'home'), work = path.join(root, 'work');
  fs.mkdirSync(home); fs.mkdirSync(work);
  const stateFile = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(stateFile);
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, source TEXT NOT NULL, model_provider TEXT NOT NULL, cwd TEXT NOT NULL,
    title TEXT NOT NULL, sandbox_policy TEXT NOT NULL, approval_mode TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
    first_user_message TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '', project_id TEXT,
    created_at_ms INTEGER, updated_at_ms INTEGER)`);
  db.close();
  let config = {};
  const shared = new SharedConversations({ dir: path.join(root, 'conversations'),
    loadConfig: () => config, saveConfig: value => { config = { ...config, ...value }; },
    drivers: { codex: { settings: () => ({ connection: 'api', model: 'fixture' }) } } });
  const conversation = shared.create('codex', null, 'Export smoke', work);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'hello', displayText: 'hello', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'hi', displayText: 'hi', attachments: [] });
  shared.save(conversation);
    const result = await exportSessions(shared, stateFile, [conversation.id]);
    const cli = path.join(__dirname, '..', 'runtimes', 'codex', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true, shell: false });
    if (version.status !== 0) throw new Error('Codex CLI unavailable: ' + (version.error?.message || version.stderr));
    const probe = spawnSync(process.execPath, [cli, 'exec', 'resume', result.exported[0].threadId, '--json', 'Reply exactly: OK'],
      { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8', windowsHide: true, shell: false, timeout: 30000, input: '' });
    const output = (probe.stdout || '') + (probe.stderr || '');
    if (/session .*not found|no rollout|could not find/i.test(output)) throw new Error(output);
    if (!/Not logged in/i.test(output) && probe.status === 0) throw new Error('The Codex CLI accepted the thread but did not reach its expected auth boundary');
    console.log('PASS: ' + result.exported[0].file + (output.trim() ? '\n' + output.trim() : ''));
    passed = true;
  } finally {
    // Keep the temp home after a failure so the rollout can be inspected.
    if (passed) {
      for (let attempt = 0; attempt < 5; attempt++) {
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 }); break; }
        catch (error) { if (attempt === 4) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); }
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
