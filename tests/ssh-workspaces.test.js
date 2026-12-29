'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeTree } = require('./test-fs.cjs');
const { randomUUID } = require('node:crypto');
const { normalizeSshWorkspace, sshQuote, probeSsh, listRemoteDirectories, sshCommandArgs } =
  require('../src/engines/ssh-workspaces');
const { remoteCodexSpec } = require('../src/engines/ssh-codex');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { createCodex } = require('../src/engines/codex');
const { CodexSession } = require('../src/engines/codex-session');

test('SSH workspace validation keeps the Linux target absolute and canonical', () => {
  assert.deepEqual(normalizeSshWorkspace({ host: 'lab@gpu-a', port: 2222, remotePath: '/data/project/' }), {
    kind: 'ssh', host: 'lab@gpu-a', port: 2222, remotePath: '/data/project',
  });
  assert.throws(() => normalizeSshWorkspace({ host: '--help', remotePath: '/data' }), /SSH host/);
  assert.throws(() => normalizeSshWorkspace({ host: 'gpu-a', port: 0, remotePath: '/data' }), /port/);
  assert.throws(() => normalizeSshWorkspace({ host: 'gpu-a', remotePath: 'data/project' }), /absolute Linux directory/);
  assert.throws(() => normalizeSshWorkspace({ host: 'gpu-a', remotePath: '/data/../secret' }), /parent segments/);
});

test('SSH arguments preserve the user config and never prompt on hidden stdio', () => {
  const args = sshCommandArgs({ host: 'lab@gpu-a', port: 2222, remotePath: '/data/project' }, ['true']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.ok(args.includes('ConnectTimeout=15'));
  assert.deepEqual(args.slice(-2), ['lab@gpu-a', 'true']);
  assert.equal(sshQuote("a'b"), "'a'\\''b'");
});

test('remote Codex launch spec uses the Linux cwd and managed config', () => {
  const workspace = normalizeSshWorkspace({ host: 'gpu-a', remotePath: '/data/project' });
  const spec = remoteCodexSpec({ workspace, remoteExe: '.camellia/codex/runtime/codex',
    home: '.camellia/codex', route: { baseUrl: 'http://127.0.0.1:8788', authToken: 'secret' },
    model: 'model-a', contextWindow: 128000, cwd: '/data/project', developerInstructions: 'Be concise.' });
  assert.equal(spec.remoteCwd, '/data/project');
  assert.equal(spec.cwd, os.tmpdir());
  assert.ok(spec.args.includes('gpu-a'));
  assert.match(spec.args.at(-1), /cd -- '\/data\/project'/);
  assert.ok(spec.args.includes('-R'));
  assert.ok(spec.args.some(value => value.startsWith('127.0.0.1:18788:')));
  assert.match(spec.args.at(-1), /CODEX_HOME/);
  assert.match(spec.args.at(-1), /app-server/);
  assert.match(spec.args.at(-1), /CAMELLIA_CODEX_API_KEY/);
});

test('SSH workspaces are persisted separately from local folders', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-meta-'));
  let config = {};
  try {
    const { createSessionWorkspaces } = require('../src/engines/session-workspaces');
    const history = { list: async () => [], find: () => null, head: () => ({ cwd: '' }) };
    const workspaces = createSessionWorkspaces({ history, loadConfig: () => config,
      saveConfig: patch => { config = { ...config, ...patch }; }, metaKey: 'meta', settingsKey: 'settings',
      standaloneCwd: () => root, getSession: () => null });
    const created = workspaces.metaOp({ op: 'create-workspace', kind: 'ssh', name: 'GPU',
      host: 'lab@gpu-a', port: 2222, remotePath: '/data/project' });
    assert.equal(created.ok, true);
    assert.equal(created.workspace.kind, 'ssh');
    assert.equal(created.workspace.path, '/data/project');
    const listed = await workspaces.listSessions();
    assert.equal(listed.workspaces[0].missing, false);
    assert.equal(listed.workspaces[0].remotePath, '/data/project');
    assert.equal(workspaces.metaOp({ op: 'create-workspace', kind: 'ssh', name: 'Duplicate',
      host: 'lab@gpu-a', port: 2222, remotePath: '/data/project' }).ok, false);
  } finally { removeTree(root); }
});

test('shared conversations pass SSH workspace metadata without leaking shared workspace ids into the Codex registry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-shared-'));
  let manager, config = {}, last;
  t.after(() => { manager?.pauseGoals(); removeTree(root); });
  const calls = [];
  const driver = { settings: () => ({ model: 'fixture' }), saveSettings: value => value,
    ensure(opts) {
      calls.push(opts);
      const session = { gen: calls.length, sessionId: 'native-' + calls.length, running: false, settings: { cwd: opts.cwd }, opts,
        sendUserMessage() { session.running = true; return true; }, interrupt() {} };
      last = session;
      return session;
    } };
  manager = new SharedConversations({ dir: root, loadConfig: () => config,
    saveConfig: patch => { config = { ...config, ...patch }; }, drivers: { codex: driver }, onEvent: () => {} });
  const finish = async run => {
    last.running = false;
    manager.capture('codex', { type: 'result', subtype: 'success', result: 'ok', session_id: last.sessionId, runId: last.gen });
    await run.done;
  };

  const local = manager.workspaces.metaOp({ op: 'create-workspace', name: 'Local', path: root }).workspace;
  const localChat = manager.create('codex', local.id, 'Local chat');
  await finish(await manager.send('codex', { sessionId: localChat.id, prompt: 'Hello locally' }));
  assert.equal(calls[0].workspaceId, null);
  assert.equal('sshWorkspace' in calls[0], false);

  const ssh = manager.workspaces.metaOp({ op: 'create-workspace', kind: 'ssh', name: 'GPU',
    host: 'lab@gpu-a', port: 2222, remotePath: '/data/project' }).workspace;
  const remoteChat = manager.create('codex', ssh.id, 'Remote chat');
  assert.equal(remoteChat.cwd, '/data/project');
  await finish(await manager.send('codex', { sessionId: remoteChat.id, prompt: 'Hello remotely' }));
  assert.equal(calls[1].workspaceId, null);
  assert.equal(calls[1].cwd, '/data/project');
  assert.deepEqual(calls[1].sshWorkspace, ssh);
});

test('Codex resolves an SSH workspace descriptor without the legacy codexMeta registry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-codex-'));
  t.after(() => removeTree(root));
  t.mock.method(CodexSession.prototype, 'start', () => {});
  const config = { codex: { connection: 'api', apiModel: 'gpt-5.6-luna' } };
  const engine = createCodex({ dataDir: root, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    runtimes: () => ({ locate: () => null }), getModels: () => ['gpt-5.6-luna'],
    getRoute: () => ({ baseUrl: 'http://127.0.0.1:8788', authToken: 'test-token' }) });
  t.after(() => engine.shutdown());
  const workspace = { id: 'ws-ssh-test', name: 'GPU', kind: 'ssh', host: 'lab@gpu-a', port: 2222,
    remotePath: '/data/project', path: '/data/project', createdAt: 1 };
  assert.equal(engine.workspaces.sessionMeta().workspaces.length, 0);
  const session = await engine.ensureSession({ conversationId: randomUUID(), workspaceId: null, sshWorkspace: workspace,
    cwd: '/data/project', settings: { connection: 'api', model: 'gpt-5.6-luna' } });
  assert.equal(session.settings.cwd, '/data/project');
  assert.equal(session.opts.workspaceId, 'ws-ssh-test');
  assert.equal(session.spec.remoteCwd, '/data/project');
  assert.equal(session.spec.ssh.workspace.host, 'lab@gpu-a');
  await assert.rejects(engine.ensureSession({ conversationId: randomUUID(), workspaceId: null, sshWorkspace: workspace,
    cwd: '/data/project', settings: { connection: 'subscription', model: 'gpt-5.6-luna' } }),
  /SSH workspaces currently support Codex API conversations only/);
});

test('probe and directory listing use a fake OpenSSH process with strict framing', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-workspace-'));
  const executable = path.join(root, 'ssh');
  fs.writeFileSync(executable, [
    '#!/bin/sh',
    'case "$*" in',
    '  *camellia-ssh-v1*) printf "camellia-ssh-v1\\nhome=/home/lab\\nos=Linux\\narch=x86_64\\npath=/data/project\\n" ;;',
    '  *"@@camellia"*) printf "@@camellia-list@@\\none\\ntwo\\n" ;;',
    '  *) exit 2 ;;',
    'esac',
  ].join('\n'));
  fs.chmodSync(executable, 0o755);
  try {
    const workspace = normalizeSshWorkspace({ host: 'gpu-a', remotePath: '/data/project' });
    const probe = await probeSsh(executable, workspace);
    assert.equal(probe.os, 'Linux');
    assert.equal(probe.arch, 'x86_64');
    const listing = await listRemoteDirectories(executable, workspace, '/data');
    assert.deepEqual(listing.directories, [{ name: 'one', path: '/data/one' }, { name: 'two', path: '/data/two' }]);
  } finally { removeTree(root); }
});
