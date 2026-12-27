'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { patchKimiSteer, patchKimiRuntime, prepareKimiRuntime } = require('../src/engines/kimi-steer');
const { patchKimiToolsInline } = require('../src/engines/kimi-tools-inline');
const { patchKimiHistory, prepareKimiHistory, kimiAcpFingerprint, kimiAcpVerificationFile } = require('../src/engines/kimi-native-history');
const { KimiSession } = require('../src/engines/kimi-session');
const { removeTree } = require('./test-fs.cjs');

const source = `
/*
IAgentPromptChannel = createDecorator("agentPromptService")
async submitSteer(payload)
activeTurnId: this.active?.id
promptHandle(id) {
*/
const server = testServer;
function createAcpAgentApp(getServer) {
  return agent({ name: "kimi-code-acp" });
}
class NativeSession {
  async preparePromptContent(blocks) {}
}
function runNative() {
\tlet closePromise;
\tconst close = async () => {};
}
`;

async function fixture(modern = false, sendMarker = 'this.sendNotification(admitted, true);', promptSnapshot = false) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  let fixtureSource = modern ? source.replace('IAgentPromptChannel = createDecorator("agentPromptService")\nasync submitSteer(payload)\nactiveTurnId: this.active?.id',
    'activeTurnId: loop?.state.turn?.id ?? active?.id\nconst { id, entry: admitted } = this.admit(entry);\n' + sendMarker + '\ncamelliaPromptEnded(event, aborted) {') : source;
  if (promptSnapshot) fixtureSource = fixtureSource.replace('promptHandle(id) {', 'promptSnapshot(id) {');
  const patched = patchKimiSteer(fixtureSource);
  assert.ok(patched);
  const calls = { prepared: [], submitted: [] };
  const driver = { turnId: 7, settled: false };
  const acp = { driver, preparePromptContent: async blocks => {
    calls.prepared.push(blocks);
    return [{ type: 'text', text: blocks[0].text }, { type: 'image', attachment: 'native-image' }];
  } };
  const server = { ensureAuthed: async () => {}, getSession: () => acp };
  const loop = {
    snapshot: () => ({ state: 'running', activeTurnId: 7, activePromptId: 'original-prompt' }),
    submit: (...args) => { calls.submitted.push(args); return { id: 'steer-prompt' }; },
    sendNow: (...args) => { calls.submitted.push(args); return { id: 'steer-prompt' }; },
    promptHandle: () => ({ state: 'pending' }),
    promptSnapshot: () => ({ state: 'pending' }),
  };
  const agent = { accessor: { get: () => loop } };
  const native = { accessor: { get: () => ({ handleOf: () => agent }) } };
  const RequestError = { invalidParams: (_params, text) => new Error(text) };
  const api = await new AsyncFunction('testServer', 'RequestError$1', 'core', 'getLiveSessionById',
    'IAgentLifecycleService', 'IAgentLoopService', 'IAgentPromptChannel', patched
      + '\nrunNative(); return { steer: camelliaSteer };')(
    server, RequestError, { accessor: {} }, () => native, 'lifecycle', 'loop', 'prompt');
  return { api, server, acp, driver, loop, calls };
}

test('Kimi steer bridge converts attachments and accepts only the current ACP and native turn', async () => {
  const { api, server, driver, loop, calls } = await fixture();
  delete server.ensureAuthed;
  const params = { sessionId: 'session', prompt: [
    { type: 'text', text: 'Correction' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
  ] };
  assert.deepEqual(await api.steer(server, params), { turnId: 7, promptId: 'steer-prompt' });
  assert.deepEqual(calls.prepared, [params.prompt]);
  assert.deepEqual(calls.submitted, [[{
    message: { role: 'user', content: [
      { type: 'text', text: 'Correction' }, { type: 'image', attachment: 'native-image' },
    ] },
    meta: { origin: { kind: 'user' }, tracked: true },
  }, { steerIfActive: true }]]);

  driver.turnId = 8;
  await assert.rejects(api.steer(server, params), /active turn changed|not ready/);
  driver.turnId = 7;
  loop.snapshot = () => ({ state: 'running', activeTurnId: 9, activePromptId: 'other-prompt' });
  await assert.rejects(api.steer(server, params), /active turn changed/);
  loop.snapshot = () => ({ state: 'running', activeTurnId: 7, activePromptId: 'original-prompt' });
  loop.promptHandle = () => ({ state: 'failed' });
  await assert.rejects(api.steer(server, params), /did not accept/);
  assert.equal(calls.prepared.length, 4);
});

test('Kimi 2.6 steering uses native immediate input and tracks its continuation before acknowledging', async () => {
  const { api, server, driver, calls } = await fixture(true);
  assert.deepEqual(await api.steer(server, { sessionId: 'session', prompt: [{ type: 'text', text: 'Correction' }] }),
    { turnId: 7, promptId: 'steer-prompt' });
  assert.equal(calls.submitted[0].length, 1);
  assert.deepEqual(calls.submitted[0][0], {
    message: { role: 'user', content: [
      { type: 'text', text: 'Correction' }, { type: 'image', attachment: 'native-image' },
    ] },
    meta: { origin: { kind: 'user' }, tracked: true },
  });
  assert.deepEqual([...driver.camelliaSteers], ['steer-prompt']);
});

test('Kimi 2.10 steering accepts direct native loop delivery', async () => {
  const { api, server, driver } = await fixture(true, 'this.loop.sendNow(admitted);', true);
  assert.deepEqual(await api.steer(server, { sessionId: 'session', prompt: [{ type: 'text', text: 'Correction' }] }),
    { turnId: 7, promptId: 'steer-prompt' });
  assert.deepEqual([...driver.camelliaSteers], ['steer-prompt']);
});

test('Kimi steer bridge refuses an unfinished or cancelled prompt without invoking native steering', async () => {
  const { api, server, driver, acp, calls } = await fixture();
  const params = { sessionId: 'session', prompt: [{ type: 'text', text: 'Correction' }] };
  driver.settled = true;
  await assert.rejects(api.steer(server, params), /not ready|already finished/);
  driver.settled = false;
  acp.preparePromptContent = async () => undefined;
  await assert.rejects(api.steer(server, params), /cancelled/);
  assert.equal(calls.submitted.length, 0);
});

test('KimiSession sends inline images and appends portable history only after native confirmation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-steer-session-'));
  t.after(() => removeTree(root));
  const image = path.join(root, 'reference.png'); fs.writeFileSync(image, 'image-bytes');
  const calls = [], history = [];
  const session = Object.assign(Object.create(KimiSession.prototype), {
    spec: { nativeSteer: true }, running: true, dead: false, cancelled: false,
    sessionId: 'kimi-session', promptCapabilities: { image: true },
    request: async (method, params, timeout) => {
      assert.equal(history.length, 0);
      calls.push({ method, params, timeout });
      return { turnId: 12, promptId: 'accepted-prompt' };
    },
    appendHistory: (...args) => history.push(args),
  });
  const attachments = [{ isImage: true, path: image }];
  assert.deepEqual(await session.steerUserMessage('Use this reference', attachments), { turnId: 12, promptId: 'accepted-prompt' });
  assert.equal(calls[0].method, 'session/camellia_steer');
  assert.equal(calls[0].timeout, 0);
  assert.deepEqual(calls[0].params, { sessionId: 'kimi-session', prompt: [
    { type: 'text', text: 'Use this reference' },
    { type: 'image', mimeType: 'image/png', data: Buffer.from('image-bytes').toString('base64') },
  ] });
  assert.deepEqual(history, [['user', 'Use this reference']]);

  session.request = async () => { throw new Error('Native rejection'); };
  await assert.rejects(session.steerUserMessage('Must not appear', attachments), /Native rejection/);
  assert.equal(history.length, 1);
  session.request = async () => ({ turnId: 13 });
  session.promptCapabilities.image = false;
  await assert.rejects(session.steerUserMessage('No image support', attachments), /did not advertise/);
  session.running = false;
  await assert.rejects(session.steerUserMessage('Too late', []), /already finished/);
  assert.equal(history.length, 1);
});

test('unknown Kimi native layouts do not receive a steer bridge', t => {
  assert.equal(patchKimiSteer(source.replace('async submitSteer(payload)', 'async changedSteer(payload)')), null);
  assert.equal(patchKimiSteer(source.replace('promptHandle(id) {', 'changedPromptState(id) {')), null);
  assert.equal(patchKimiSteer(source + '\n// session/camellia_steer\n'), null);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-unknown-runtime-'));
  t.after(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@moonshot-ai/kimi-code', version: '2.5.0' }));
  const runtime = path.join(root, 'dist', 'main.mjs'); fs.writeFileSync(runtime, source);
  assert.deepEqual(prepareKimiRuntime(runtime), { file: runtime, nativeHistory: false, nativeSteer: false, nativeToolsInline: false });
});

const pinnedRuntime = path.resolve(process.env.CAMELLIA_TEST_KIMI_RUNTIME
  || path.join(__dirname, '../runtimes/kimi/node_modules/@moonshot-ai/kimi-code/dist/main.mjs'));

test('Kimi caller MCP config keeps only camellia_goals inline', () => {
  const source = `function acpMcpServersToConfigRecord(servers) {
\tif (servers === void 0 || servers.length === 0) return void 0;
\tconst out = {};
\tfor (const server of servers) {
\t\tif (!("type" in server)) {
\t\t\tout[server.name] = {
\t\t\t\ttransport: "stdio",
\t\t\t\tcommand: server.command,
\t\t\t\targs: server.args,
\t\t\t\tenv: namedPairsToRecord(server.env),
\t\t\t\tenvironment_id: "local"
\t\t\t};
\t\t\tcontinue;
\t\t}`;
  const patched = patchKimiToolsInline(source);
  assert.ok(patched);
  assert.match(patched, /server\.name === "camellia_goals" \? \{ deferred: false \}/);
  assert.equal(patchKimiToolsInline(patched), patched);
  assert.equal(patchKimiToolsInline(source.replace('\t\t\t\tenvironment_id: "local"', '\t\t\t\tenvironment_id: "remote"')), null);
});

test('inline discovery is independent of the steer adapter contract', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-inline-only-'));
  t.after(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@moonshot-ai/kimi-code', version: '2.10.1' }));
  const native = fs.readFileSync(pinnedRuntime, 'utf8');
  const runtime = path.join(root, 'dist', 'main.mjs');
  fs.writeFileSync(runtime, native.replace('activeTurnId: loop?.state.turn?.id ?? active?.id', 'activeTurnId: changedTurn?.id'));
  const prepared = prepareKimiRuntime(runtime);
  assert.equal(prepared.nativeSteer, false);
  assert.equal(prepared.nativeToolsInline, true);
  assert.match(fs.readFileSync(prepared.file, 'utf8'), /server\.name === "camellia_goals" \? \{ deferred: false \}/);
});

test('a Kimi runtime that cannot inline the Goal server fails instead of silently deferring it', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-inline-missing-'));
  t.after(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@moonshot-ai/kimi-code', version: '2.10.1' }));
  const native = fs.readFileSync(pinnedRuntime, 'utf8');
  const runtime = path.join(root, 'dist', 'main.mjs');
  fs.writeFileSync(runtime, native.replace('function acpMcpServersToConfigRecord(servers) {',
    'function changedAcpMcpServersToConfigRecord(servers) {'));
  assert.deepEqual(patchKimiRuntime(fs.readFileSync(runtime, 'utf8')).nativeToolsInline, false);
  assert.throws(() => prepareKimiRuntime(runtime), /cannot inline the Camellia Goal server/);
});

test('the selected Kimi runtime supports independent and composed steer bridges', { skip: !fs.existsSync(pinnedRuntime) }, () => {
  const native = fs.readFileSync(pinnedRuntime, 'utf8');
  assert.ok(patchKimiSteer(native));
  assert.ok(patchKimiSteer(native.replace('/** The active driver, but only for events of ITS turn. */', '')),
    'Removing a 2.7 comment must not disable an otherwise matching ACP contract');
  if (native.includes('activeTurnId: loop?.state.turn?.id ?? active?.id')) {
    assert.match(patchKimiSteer(native), /camelliaPromptEnded\(event, aborted\)/);
    assert.equal(patchKimiSteer(native.replace(/driveLaunch\((?:promptId, )?launch\) \{/, 'driveLaunch(changed) {')), null,
      'Immediate input requires the ACP continuation adapter even when the history bridge is unavailable');
  }
  const history = patchKimiHistory(native);
  assert.ok(history);
  const combined = patchKimiSteer(history);
  assert.ok(combined.includes('session/camellia_steer'));
  assert.ok(combined.includes('session/camellia_fork_undo'));
});

test('the patched Kimi runtime keeps camellia_goals inline and other caller MCP deferred', { skip: !fs.existsSync(pinnedRuntime) }, async () => {
  const native = fs.readFileSync(pinnedRuntime, 'utf8');
  const patched = patchKimiToolsInline(native);
  assert.ok(patched);
  const start = patched.indexOf('function acpMcpServersToConfigRecord(servers) {');
  const end = patched.indexOf('function namedPairsToRecord', start);
  assert.ok(start >= 0 && end > start);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const convert = await new AsyncFunction('log', 'namedPairsToRecord', patched.slice(start, end)
    + '\nreturn acpMcpServersToConfigRecord;')({ warn() {} }, env => Object.fromEntries(env.map(entry => [entry.name, entry.value])));
  const result = convert([
    { name: 'camellia_goals', command: 'node', args: ['bridge.js'], env: [{ name: 'TOKEN', value: 'current' }] },
    { name: 'user_server', command: 'node', args: ['user.js'], env: [] },
  ]);
  assert.deepEqual(result.camellia_goals, { transport: 'stdio', command: 'node', args: ['bridge.js'],
    env: { TOKEN: 'current' }, environment_id: 'local', deferred: false });
  assert.equal('deferred' in result.user_server, false);
});

test('verified Kimi upgrades load queue, error, history and steer adapters through runtime preparation', { skip: !fs.existsSync(pinnedRuntime) }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-verified-runtime-'));
  t.after(() => removeTree(root));
  const native = fs.readFileSync(pinnedRuntime, 'utf8');
  for (const version of ['2.4.0', '2.4.1', '2.5.1', '2.5.2', '2.6.2', '2.6.3', '2.7.0', '2.8.1', '2.9.0', '2.9.1', '2.10.0']) {
    const directory = path.join(root, version);
    fs.mkdirSync(path.join(directory, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: '@moonshot-ai/kimi-code', version }));
    const runtime = path.join(directory, 'dist/main.mjs');
    fs.writeFileSync(runtime, native);
    const prepared = prepareKimiRuntime(runtime);
    assert.equal(prepared.nativeHistory, true, `Kimi ${version} must retain the history and queued-prompt adapter`);
    assert.equal(prepared.nativeSteer, true, `Kimi ${version} must retain immediate instructions`);
    assert.equal(prepared.nativeBackgroundTasks, true, `Kimi ${version} must expose native background task controls`);
    assert.notEqual(prepared.file, runtime);
    const patched = fs.readFileSync(prepared.file, 'utf8');
    assert.match(patched, /camelliaQueuedPrompt/);
    assert.match(patched, /Kimi turn failed/);
    assert.match(patched, /session\/camellia_steer/);
    assert.match(patched, /session\/camellia_fork_undo/);
    assert.equal(fs.readFileSync(runtime, 'utf8'), native);
  }
});

test('a verification marker enables a new Kimi release only for the checked source', { skip: !fs.existsSync(pinnedRuntime) }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-new-runtime-'));
  t.after(() => removeTree(root));
  const native = fs.readFileSync(pinnedRuntime, 'utf8');
  const metadata = { name: '@moonshot-ai/kimi-code', version: '2.99.0' };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(metadata));
  const runtime = path.join(root, 'dist/main.mjs');
  fs.mkdirSync(path.dirname(runtime));
  fs.writeFileSync(runtime, native);
  assert.equal(prepareKimiRuntime(runtime).file, runtime);
  fs.writeFileSync(kimiAcpVerificationFile(runtime), kimiAcpFingerprint(metadata, native));
  assert.equal(prepareKimiRuntime(runtime).nativeBackgroundTasks, true);
  assert.ok(prepareKimiHistory(runtime));
  fs.appendFileSync(runtime, '\n// updated');
  assert.equal(prepareKimiRuntime(runtime).file, runtime);
  assert.equal(prepareKimiHistory(runtime), null);
});
