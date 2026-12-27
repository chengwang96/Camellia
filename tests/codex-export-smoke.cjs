'use strict';

// Validate exported history with the installed Codex app-server and CLI.
// The home is temporary; the user's personal ~/.codex is never read or written.

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { CodexClient } = require('../src/engines/codex-client');
const { removeTree } = require('./test-fs.cjs');
const { exportSessions, prepareDesktopSync, applyDesktopSync, listDesktopSessions } = require('../src/main/codex-desktop-import');

function visibleText(thread) {
  const texts = [];
  for (const turn of thread?.turns || []) for (const item of turn.items || []) {
    if (item.type === 'userMessage') texts.push(...(item.content || []).filter(part => part.type === 'text').map(part => part.text));
    if (item.type === 'agentMessage' && typeof item.text === 'string') texts.push(item.text);
  }
  return texts.sort();
}

async function holdFile(file, root) {
  if (process.platform !== 'win32') return async () => {};
  const release = path.join(root, 'release-lock'), released = path.join(root, 'released-lock');
  const script = '$stream = [IO.File]::Open($env:CAMELLIA_LOCK_TEST_FILE, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite); try { [Console]::WriteLine("ready"); while (-not [IO.File]::Exists($env:CAMELLIA_LOCK_TEST_RELEASE)) { [Threading.Thread]::Sleep(5) } } finally { $stream.Dispose() }; [IO.File]::WriteAllText($env:CAMELLIA_LOCK_TEST_RELEASED, "released")';
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, env: { ...process.env, CAMELLIA_LOCK_TEST_FILE: file,
      CAMELLIA_LOCK_TEST_RELEASE: release, CAMELLIA_LOCK_TEST_RELEASED: released }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(proc, 'exit');
  try {
    await new Promise((resolve, reject) => {
      proc.once('error', reject);
      proc.stdout.on('data', data => { if (data.toString().includes('ready')) resolve(); });
      proc.stderr.on('data', data => reject(new Error(data.toString())));
      proc.once('exit', () => reject(new Error('Lock owner exited before opening the rollout')));
    });
  } catch (error) { proc.kill(); throw error; }
  return async () => {
    if (proc.exitCode === null) fs.writeFileSync(release, 'release');
    assert.equal((await exited)[0], 0);
  };
}

async function main() {
  const fixtureRoot = path.join(__dirname, '..', '.tmp');
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(fixtureRoot, 'codex-export-smoke-'));
  let passed = false;
  try {
    const home = path.join(root, 'home'), work = path.join(root, 'work');
    fs.mkdirSync(home); fs.mkdirSync(work);
    const stateFile = path.join(home, 'state_5.sqlite');
    let config = {};
    const shared = new SharedConversations({ dir: path.join(root, 'conversations'),
      loadConfig: () => config, saveConfig: value => { config = { ...config, ...value }; },
      drivers: { codex: { settings: () => ({ connection: 'api', model: 'fixture' }) } } });
    const conversation = shared.create('codex', null, 'Export smoke', work);
    shared.append(conversation, { role: 'user', engine: 'codex', text: 'hello', displayText: 'hello', attachments: [] });
    shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'hi', displayText: 'hi', attachments: [] });
    shared.save(conversation);
    const cli = path.join(__dirname, '..', 'runtimes', 'codex', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', windowsHide: true, shell: false });
    if (version.status !== 0) throw new Error('Codex CLI unavailable: ' + (version.error?.message || version.stderr));
    const params = { cwd: work, model: 'gpt-5.4', modelProvider: 'openai', approvalPolicy: 'never', sandbox: 'read-only' };
    const withServer = async action => {
      const client = new CodexClient({ exe: process.execPath,
        args: [cli, 'app-server', '-c', 'model_provider="openai"', '-c', 'openai_base_url="http://127.0.0.1:1/v1"',
          '-c', 'chatgpt_base_url="http://127.0.0.1:1"'],
        env: { ...process.env, CODEX_HOME: home }, cwd: work,
        log: message => console.error(message), verboseLog: message => console.error(message) });
      try { await client.ready; return await action(client); }
      finally { await client.shutdown(); }
    };
    await withServer(client => client.request('thread/start', params, 15000));
    const first = await exportSessions(shared, stateFile, [conversation.id]);
    const threadId = first.exported[0].threadId;
    const read = (client, method, options = {}) => client.request(method, { threadId, ...options }, 15000);
    await withServer(async client => {
      const resumed = await read(client, 'thread/resume', params);
      assert.deepEqual(visibleText(resumed.thread), ['hello', 'hi']);
    });
    for (const [role, text] of [['user', 'second question'], ['assistant', 'second answer']])
      shared.append(conversation, { role, text, displayText: text, engine: 'codex', attachments: [] });
    shared.save(conversation);
    const second = await exportSessions(shared, stateFile, [conversation.id]);
    assert.equal(second.exported[0].threadId, threadId);
    assert.equal(second.exported[0].messages, 4);
    assert.equal(second.history.updated, true);
    const repeated = await exportSessions(shared, stateFile, [conversation.id]);
    assert.equal(repeated.exported[0].messages, 4);
    await withServer(async client => {
      const full = await read(client, 'thread/read', { includeTurns: true });
      assert.deepEqual(visibleText(full.thread), ['hello', 'hi', 'second answer', 'second question']);
      const paged = await read(client, 'thread/turns/list', { itemsView: 'full' });
      const turns = paged.thread?.turns || paged.data || paged.turns || [];
      assert.deepEqual(visibleText({ turns }), ['hello', 'hi', 'second answer', 'second question']);
      const resumed = await read(client, 'thread/resume', params);
      assert.deepEqual(visibleText(resumed.thread), ['hello', 'hi', 'second answer', 'second question']);
    });
    await withServer(async client => {
      assert.deepEqual(visibleText((await read(client, 'thread/resume', params)).thread),
        ['hello', 'hi', 'second answer', 'second question']);
      shared.append(conversation, { role: 'assistant', text: 'locked overwrite', engine: 'codex', attachments: [] });
      shared.save(conversation);
      fs.appendFileSync(first.exported[0].file, JSON.stringify({ timestamp: new Date().toISOString(), type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex divergent' }] } }) + '\n');
      const release = await holdFile(first.exported[0].file, root);
      try {
        const preview = await prepareDesktopSync(shared, stateFile, conversation.id);
        assert.equal(preview.action, 'conflict');
        const overwritten = await applyDesktopSync(shared, stateFile, conversation.id, preview.token, 'push');
        assert.equal(overwritten.direction, 'overwrite-push');
        const current = listDesktopSessions(stateFile, { threadIds: [threadId] })[0];
        assert.notEqual(current.rolloutPath, first.exported[0].file);
        const expected = ['hello', 'hi', 'locked overwrite', 'second answer', 'second question'];
        const resumed = await read(client, 'thread/resume', params);
        assert.deepEqual(visibleText(resumed.thread), expected);
        const full = await read(client, 'thread/read', { includeTurns: true });
        assert.deepEqual(visibleText(full.thread), expected);
      } finally { await release(); }
    });
    const probe = spawnSync(process.execPath, [cli, 'exec', 'resume', threadId, '--json', 'Reply exactly: OK'],
      { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8', windowsHide: true, shell: false, timeout: 30000, input: '' });
    const output = (probe.stdout || '') + (probe.stderr || '');
    if (/session .*not found|no rollout|could not find/i.test(output)) throw new Error(output);
    if (!/Not logged in/i.test(output) && probe.status === 0)
      throw new Error('The Codex CLI accepted the thread but did not reach its expected auth boundary');
    console.log('PASS: native resume, two-turn readback, locked-rollout overwrite, restart, idempotent append and CLI discovery: ' + first.exported[0].file
      + (output.trim() ? '\n' + output.trim() : ''));
    passed = true;
  } finally {
    if (passed) removeTree(root);
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
