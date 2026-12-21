'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { removeTree } = require('./test-fs.cjs');
const { createGoalToolBridge } = require('../src/engines/goal-tool-bridge');
const { kimiSpawnSpec } = require('../src/engines/kimi-session');
const { prepareKimiRuntime } = require('../src/engines/kimi-steer');
const { frame } = require('../src/api/api-protocol');
const TOML = require('smol-toml');

const runtime = path.resolve(__dirname, '../runtimes/kimi/node_modules/@moonshot-ai/kimi-code/dist/main.mjs');

test('Kimi caller keeps camellia_goals inline and calls it', { skip: !fs.existsSync(runtime), timeout: 90000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-kimi-tools-'));
  t.after(() => removeTree(root));
  const calls = [];
  let lastPrompt = '';
  const bridge = await createGoalToolBridge({ node: process.execPath, call: async (name, args) => {
    calls.push({ name, args });
    return name === 'camellia_get_goal' ? { ok: true, goal: null } : { ok: true };
  } });
  t.after(() => bridge.close());
  const otherBridge = await createGoalToolBridge({ node: process.execPath, call: async () => ({ ok: true }) });
  t.after(() => otherBridge.close());
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (require('./model-metadata-fixture.cjs')(req, res)) return;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const lastUser = (body.messages || []).filter(message => message.role === 'user').at(-1);
    lastPrompt = JSON.stringify(lastUser?.content || '');
    requests.push(body);
    const names = (body.tools || []).map(tool => tool.function?.name).filter(Boolean);
    const hasGoal = names.includes('mcp__camellia_goals__camellia_get_goal');
    const goalResult = (body.messages || []).some(message => message.role === 'tool'
      && JSON.stringify(message.content).includes('"goal":null'));
    let call;
    if (!goalResult && hasGoal) call = { name: 'mcp__camellia_goals__camellia_get_goal',
      arguments: JSON.stringify({ run_token: 'kimi-tool-audit' }) };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ id: 'fixture', choices: [{ index: 0, delta: call
      ? { tool_calls: [{ index: 0, id: 'goal-read', type: 'function', function: { name: call.name, arguments: call.arguments } }] }
      : { content: 'TOOL_AUDIT_COMPLETE' } }] }));
    res.write(frame({ id: 'fixture', choices: [{ index: 0, delta: {},
      finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
    res.end(frame('[DONE]'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const spec = kimiSpawnSpec({ home: path.join(root, 'home'), runtime,
    model: 'kimi-k2.5', route: { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', authToken: 'loopback-only' },
    preparedRuntime: prepareKimiRuntime(runtime), mcp: JSON.stringify({ mcpServers: {
      camellia_goals: bridge.config, user_server: otherBridge.config,
    } }) });
  const proc = spawn(process.execPath, spec.args, { cwd: root, env: spec.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { try { proc.kill(); } catch {} });
  let output = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => { output += chunk; });
  const send = message => proc.stdin.write(JSON.stringify(message) + '\n');
  const responses = new Map(), waiters = new Map();
  proc.stdout.on('data', chunk => {
    for (const line of chunk.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id === undefined || message.method) continue;
      responses.set(message.id, message);
      waiters.get(message.id)?.();
      waiters.delete(message.id);
    }
  });
  const response = async (id, description) => {
    const wait = new Promise(resolve => waiters.set(id, resolve));
    await Promise.race([wait, new Promise((_, reject) => setTimeout(() => reject(new Error(
      'Kimi did not answer ' + description + '; output=' + output.slice(-900))), 30000))]);
    const message = responses.get(id);
    if (message.error) throw new Error(description + ' failed: ' + JSON.stringify(message.error));
    return message.result;
  };
  const waitFor = async (predicate, description, timeout = 30000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('Timed out waiting for ' + description + '; output=' + output.slice(-900));
  };
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'audit' } } });
  await response(1, 'initialize');
  send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: root, mcpServers: [{ name: 'camellia_goals',
    command: bridge.config.command, args: bridge.config.args, env: Object.entries(bridge.config.env).map(([name, value]) => ({ name, value })) },
    { name: 'user_server', command: otherBridge.config.command, args: otherBridge.config.args,
      env: Object.entries(otherBridge.config.env).map(([name, value]) => ({ name, value })) }] } });
  const sessionId = (await response(2, 'session/new')).sessionId;
  assert.ok(sessionId, 'Kimi did not create a session: ' + output.slice(-800));
  send({ jsonrpc: '2.0', id: 4, method: 'session/set_mode', params: { sessionId, modeId: 'yolo' } });
  await response(4, 'session/set_mode');
  send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text:
    'Read the current Camellia goal with the host tool. Do not use a native Kimi goal.' }] } });
  await waitFor(() => calls.some(call => call.name === 'camellia_get_goal'), 'the first Goal call');
  assert.ok(calls.some(call => call.name === 'camellia_get_goal'),
    'The Goal bridge was not called; requests=' + JSON.stringify(requests.map(body => ({
      tools: (body.tools || []).map(tool => tool.function?.name).filter(name => /camellia|Todo/i.test(name || '')),
      tail: (body.messages || []).slice(-3).map(message => [message.role, JSON.stringify(message.content).slice(0, 160)]),
    }))));
  await response(3, 'the first prompt');
  assert.equal(calls.find(call => call.name === 'camellia_get_goal').args.run_token, 'kimi-tool-audit');
  assert.ok(requests.some(body => (body.tools || []).some(tool => tool.function?.name === 'mcp__camellia_goals__camellia_get_goal')),
    'The model request did not declare the inline Goal tool');
  assert.ok(requests.some(body => (body.tools || []).some(tool => tool.function?.name === 'TodoList')),
    'Kimi native TodoList must remain declared');
  assert.ok(requests.some(body => (body.tools || []).some(tool => String(tool.function?.name).startsWith('mcp__user_server__'))),
    'The user MCP server was dropped instead of retaining its native behavior');

  const config = TOML.parse(fs.readFileSync(path.join(root, 'home', 'config.toml'), 'utf8'));
  assert.equal(config.models['kimi-k2.5'].capabilities.includes('dynamically_loaded_tools'), false,
    'The API fixture has no dynamic capability, so it must stay inline');

  calls.length = 0;
  output = '';
  send({ jsonrpc: '2.0', id: 5, method: 'session/resume', params: { sessionId, cwd: root, mcpServers: [{ name: 'camellia_goals',
    command: bridge.config.command, args: bridge.config.args, env: Object.entries(bridge.config.env).map(([name, value]) => ({ name, value })) }] } });
  await response(5, 'session/resume');
  send({ jsonrpc: '2.0', id: 6, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text:
    'Read the current Camellia goal again.' }] } });
  await waitFor(() => calls.some(call => call.name === 'camellia_get_goal'), 'the resumed Goal call');
  assert.ok(calls.some(call => call.name === 'camellia_get_goal'), 'The resumed session lost the Goal bridge');
  await response(6, 'the resumed prompt');

  calls.length = 0;
  output = '';
  send({ jsonrpc: '2.0', id: 7, method: 'session/fork', params: { sessionId, cwd: root, mcpServers: [] } });
  const forkId = (await response(7, 'session/fork')).sessionId;
  assert.ok(forkId && forkId !== sessionId, 'Kimi did not create a native fork; output=' + output.slice(-900));
  send({ jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { sessionId: forkId, prompt: [{ type: 'text', text:
    'Read the current Camellia goal from this forked conversation.' }] } });
  calls.length = 0;
  await waitFor(() => calls.some(call => call.name === 'camellia_get_goal'), 'the forked Goal call');
  assert.ok(calls.some(call => /forked conversation/.test(lastPrompt)), 'The fork prompt did not reach Kimi');
  await response(8, 'the forked prompt');
});
