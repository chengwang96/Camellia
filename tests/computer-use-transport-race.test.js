'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeTree } = require('./test-fs.cjs');
const { McpProcess } = require('../src/engines/computer-use-mcp');
const { createComputerUse } = require('../src/engines/computer-use');

// A real MCP child process proves the stop path terminates the transport and
// cannot leave a delayed click to land after cancellation.
function fakeWebBrowser() {
  return { port: 9333, async saveSessionCookies() { return 0; }, async close() {} };
}

function slowServer(root, { slowNewPage = false, failInitialize = false, incompleteTools = false } = {}) {
  const script = path.join(root, 'slow-mcp.cjs');
  fs.writeFileSync(script, String.raw`
'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const root = ${JSON.stringify(root)};
const slowNewPage = ${slowNewPage};
const failInitialize = ${failInitialize};
const incompleteTools = ${incompleteTools};
const started = name => { try { fs.writeFileSync(require('node:path').join(root, name + '-started'), '1'); } catch {} };
const late = () => { try { fs.appendFileSync(require('node:path').join(root, 'late-input'), 'late'); } catch {} };
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const state = { pid: 42, window_id: 7, snapshot_id: 's1',
  elements: [{ element_index: 0, role: 'Edit', label: 'Field', element_token: 's1:2', actions: ['click'] }] };
readline.createInterface({ input: process.stdin }).on('line', line => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request.id === undefined) return;
  const reply = result => send({ jsonrpc: '2.0', id: request.id, result });
  if (request.method === 'initialize') {
    started('initialize');
    if (failInitialize) return send({ jsonrpc: '2.0', id: request.id,
      error: { code: -32000, message: 'initialize failed' } });
    return reply({ protocolVersion: '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'slow-fixture', version: '1.16.0' } });
  }
  if (request.method === 'notifications/cancelled') return;
  if (request.method === 'tools/list') {
    started('tools-list');
    if (incompleteTools) return reply({ tools: [{ name: 'unrelated' }] });
    return reply({ tools: [
      { name: 'get_window_state' }, { name: 'list_windows' }, { name: 'click' },
      { name: 'set_value' }, { name: 'type_text' }, { name: 'invoke_menu' }, { name: 'press_key' },
      { name: 'new_page' }, { name: 'select_page' }, { name: 'list_pages' }, { name: 'take_snapshot' }, { name: 'take_screenshot' },
      { name: 'fill' }] });
  }
  const name = request.params?.name;
  if (name === 'list_windows') return reply({ content: [{ type: 'text', text: 'window' }],
    structuredContent: { windows: [{ pid: 42, window_id: 7 }] } });
  if (name === 'get_window_state') return reply({ content: [{ type: 'text', text: 'tree' }],
    structuredContent: state });
  if (name === 'click') {
    started('click');
    setTimeout(() => { late(); reply({ content: [{ type: 'text', text: 'clicked' }],
      structuredContent: { effect: 'confirmed' } }); }, 2500);
    return;
  }
  if (name === 'new_page') {
    started('new-page');
    if (slowNewPage) return setTimeout(() => reply({ content: [{ type: 'text', text: 'opened' }] }), 2500);
    return reply({ content: [{ type: 'text', text: 'opened' }] });
  }
  reply({ content: [{ type: 'text', text: name + ' ok' }] });
});
`);
  return script;
}

test('a real MCP transport cannot deliver input after stop', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-race-'));
  t.after(() => removeTree(root));
  const server = slowServer(root);
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: process.execPath } }),
    createMcpProcess: options => new McpProcess({
      ...options, file: process.execPath, args: [server, ...(options.args || []).slice(1)],
    }),
  });
  t.after(() => computer.close());
  const active = { c: { id: 'race' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const started = await computer.start(active, { run_token: 'token',
    target: { kind: 'desktop', pid: 42 }, goal: 'Click once' });
  assert.equal(started.ok, true);
  const acting = computer.act(active, { task_id: started.task_id, action: 'click', element_token: 's1:2' });
  const rejected = assert.rejects(acting, /stopped during the action/);
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(path.join(root, 'click-started')) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(path.join(root, 'click-started')), true, 'the click reached the upstream');
  const stopped = await computer.stop('race', started.task_id);
  assert.equal(stopped.status, 'cancelled');
  await rejected;
  // Give the upstream delay more than enough time to write if it survived.
  await new Promise(resolve => setTimeout(resolve, 2800));
  assert.equal(fs.existsSync(path.join(root, 'late-input')), false, 'no late input after stop');
});

test('MCP stderr stays out of ordinary logs and follows detailed logging', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-log-'));
  t.after(() => removeTree(root));
  const server = path.join(root, 'quiet-mcp.cjs');
  fs.writeFileSync(server, String.raw`
const readline = require('node:readline');
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
process.stderr.write('module trace\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  send({ jsonrpc: '2.0', id: request.id, result: { protocolVersion: '2025-06-18', capabilities: {},
    serverInfo: { name: 'quiet', version: '1.16.0' } } });
});
`);
  const ordinary = [], verbose = [];
  const client = new McpProcess({ file: process.execPath, args: [server], label: 'Chrome DevTools MCP',
    log: message => ordinary.push(message), verboseLog: message => verbose.push(message) });
  t.after(() => client.close());
  await client.start();
  const deadline = Date.now() + 2000;
  while (!verbose.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(ordinary, []);
  assert.deepEqual(verbose, ['Chrome DevTools MCP: module trace']);
});

test('stop during startup cannot return a running task or a post-stop action', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-start-race-'));
  t.after(() => removeTree(root));
  const server = slowServer(root, { slowNewPage: true });
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, chromeDevToolsMcp: process.execPath } }),
    node: () => process.execPath,
    createWebBrowser: () => fakeWebBrowser(),
    createMcpProcess: options => new McpProcess({
      ...options, file: process.execPath, args: [server],
    }),
  });
  t.after(() => computer.close());
  const active = { c: { id: 'startup-race' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const starting = computer.start(active, { run_token: 'token',
    target: { kind: 'web', url: 'https://example.com/' }, goal: 'Open once' });
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(path.join(root, 'new-page-started')) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(path.join(root, 'new-page-started')), true, 'startup reached the upstream');
  const started = await computer.view('startup-race');
  assert.equal(started.kind, 'web');
  const stopped = await computer.stop('startup-race', started.task_id);
  assert.equal(stopped.status, 'cancelled');
  const result = await starting;
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(computer.view('startup-race'), null);
  await assert.rejects(() => computer.act(active, { task_id: started.task_id, action: 'click', uid: 'submit1' }),
    /not running/);
});

test('application close waits for a starting task and closes its upstream', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-close-race-'));
  t.after(() => removeTree(root));
  const server = slowServer(root, { slowNewPage: true });
  const clients = [];
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, chromeDevToolsMcp: process.execPath } }),
    node: () => process.execPath,
    createWebBrowser: () => fakeWebBrowser(),
    createMcpProcess: options => {
      const client = new McpProcess({ ...options, file: process.execPath, args: [server] });
      clients.push(client);
      return client;
    },
  });
  const active = { c: { id: 'close-race' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const starting = computer.start(active, { run_token: 'token',
    target: { kind: 'web', url: 'https://example.com/' }, goal: 'Open once' });
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(path.join(root, 'new-page-started')) && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(path.join(root, 'new-page-started')), true);
  const closing = computer.close();
  const result = await starting;
  await closing;
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(computer.view('close-race'), null);
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, true);
  assert.ok(clients[0].child.exitCode !== null || clients[0].child.signalCode !== null, 'the upstream process exited');
  await assert.rejects(() => computer.start(active, { run_token: 'token',
    target: { kind: 'web', url: 'https://example.com/' }, goal: 'Open again' }), /shutting down/);
});

test('initialization failure in a real MCP child closes the process before returning', { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-init-process-'));
  t.after(() => removeTree(root));
  const server = slowServer(root, { failInitialize: true });
  const clients = [];
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: process.execPath } }),
    createMcpProcess: options => {
      const client = new McpProcess({ ...options, file: process.execPath, args: [server] });
      clients.push(client);
      return client;
    },
  });
  const active = { c: { id: 'init-process' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const result = await computer.start(active, { run_token: 'token',
    target: { kind: 'desktop', pid: 42, window_id: 7 }, goal: 'Inspect once' });
  assert.equal(result.ok, false);
  assert.equal(result.task.status, 'failed');
  assert.match(result.error, /initialize failed/);
  assert.equal(fs.existsSync(path.join(root, 'initialize-started')), true);
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, true);
  assert.ok(clients[0].child.exitCode !== null || clients[0].child.signalCode !== null, 'the failed child process exited');
  await computer.close();
});

test('post-initialization failure in a real MCP child also closes the process', { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-post-init-process-'));
  t.after(() => removeTree(root));
  const server = slowServer(root, { incompleteTools: true });
  const clients = [];
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: process.execPath } }),
    createMcpProcess: options => {
      const client = new McpProcess({ ...options, file: process.execPath, args: [server] });
      clients.push(client);
      return client;
    },
  });
  const active = { c: { id: 'post-init-process' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const result = await computer.start(active, { run_token: 'token',
    target: { kind: 'desktop', pid: 42, window_id: 7 }, goal: 'Inspect once' });
  assert.equal(result.ok, false);
  assert.equal(result.task.status, 'failed');
  assert.match(result.error, /does not expose get_window_state/);
  assert.equal(fs.existsSync(path.join(root, 'tools-list-started')), true);
  assert.equal(clients.length, 1);
  assert.equal(clients[0].closed, true);
  assert.ok(clients[0].child.exitCode !== null || clients[0].child.signalCode !== null, 'the failed child process exited');
  await computer.close();
});
