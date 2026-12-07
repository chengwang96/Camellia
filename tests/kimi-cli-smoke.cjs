'use strict';
const { removeTree } = require('./test-fs.cjs');

// Real, pinned Kimi CLI -> workbench adapter -> same-model router failover.
// Every model request goes to a loopback fixture; no paid APIs or global config.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { KimiSession, kimiSpawnSpec } = require('../src/engines/kimi-session');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { ClaudeHistory } = require('../src/engines/claude-history');
const { startApiRouter } = require('../src/api/api-router');
const { normalizeConfig, writeConfig } = require('../src/api/api-router-config');
const { frame } = require('../src/api/api-protocol');

async function run() {
  const runtime = path.resolve(process.argv[2] || path.join(__dirname, '../runtimes/kimi/node_modules/@moonshot-ai/kimi-code/dist/main.mjs'));
  assert.ok(fs.existsSync(runtime), 'Run npm run setup:kimi first');
  const runtimeVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(runtime), '..', 'package.json'), 'utf8')).version;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-kimi-smoke-'));
  let inputRoot = root;
  if (process.platform === 'win32') {
    // GitHub's Windows runner supplies an 8.3 TEMP path. Exercise that path
    // spelling locally too, on volumes where short names are enabled.
    const probe = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:CAMELLIA_TEST_PATH).ShortPath'],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, CAMELLIA_TEST_PATH: root } });
    assert.equal(probe.status, 0, probe.stderr);
    inputRoot = probe.stdout.trim();
    assert.equal(fs.realpathSync.native(inputRoot), fs.realpathSync.native(root));
  }
  const home = path.join(inputRoot, 'runtime-home');
  const cwd = path.join(inputRoot, 'Project With Spaces');
  fs.mkdirSync(cwd);
  const marker = path.join(cwd, 'marker.txt');
  const written = path.join(cwd, 'written.txt');
  const denied = path.join(cwd, 'denied.txt');
  fs.writeFileSync(marker, 'kimi-read-marker-7391');
  const image = path.join(cwd, 'pixel.png');
  fs.writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=', 'base64'));
  const requests = [], events = [], logs = [];
  const providerErrors = [
    { prompt: 'SMOKE quota', status: 429, code: 'insufficient_quota', message: "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends." },
    { prompt: 'SMOKE invalid model', status: 404, code: 'model_not_found', message: 'The selected model does not exist.' },
    { prompt: 'SMOKE auth error', status: 401, code: 'invalid_api_key', message: 'The API key is invalid.' },
  ];
  let slowRequest, backgroundStarted, finishBackground, backgroundParentReplied = false;
  let steerStarted, finishSteerRequest;
  const server = http.createServer(async (req, res) => {
    if (require('./model-metadata-fixture.cjs')(req, res)) return;
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ body, key: req.headers.authorization });
    if (req.headers.authorization === 'Bearer exhausted') {
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end('{"error":"quota exhausted"}'); return;
    }
    const lastUser = body.messages.findLastIndex(m => m.role === 'user' && JSON.stringify(m.content).includes('SMOKE '));
    const prompt = JSON.stringify(body.messages[lastUser].content);
    const failure = providerErrors.find(error => prompt.includes(error.prompt));
    if (failure) {
      res.writeHead(failure.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: failure.message, code: failure.code, type: failure.code } }));
      return;
    }
    if (prompt.includes('SMOKE wait')) { slowRequest?.(); return; }
    const transcript = JSON.stringify(body.messages);
    if (transcript.includes('SMOKE steer start') && !transcript.includes('SMOKE steer correction')) {
      steerStarted?.();
      await new Promise(resolve => { finishSteerRequest = resolve; });
    }
    const hasTool = body.messages.slice(lastUser).some(m => m.role === 'tool');
    const handoffWait = prompt.includes('SMOKE background handoff') && hasTool && !backgroundParentReplied;
    if (handoffWait) backgroundParentReplied = true;
    if (prompt.includes('SMOKE background') && hasTool && !handoffWait) {
      if (backgroundParentReplied) {
        backgroundStarted?.();
        await new Promise(resolve => { finishBackground = resolve; });
      } else backgroundParentReplied = true;
    }
    let tool;
    if (handoffWait) {
      const taskId = transcript.match(/task_id(?:\\?"|[^a-z])*([a-z]+-[a-z0-9]+)/i)?.[1];
      assert.ok(taskId, 'The background tool result must expose its task id');
      tool = { name: 'WaitFor', arguments: JSON.stringify({ task_id: taskId, timeout: 90 }) };
      setTimeout(() => fs.writeFileSync(path.join(cwd, 'release-bg.txt'), 'release'), 100);
    }
    if (!hasTool) {
      if (prompt.includes('SMOKE read') || prompt.includes('SMOKE steer start')) tool = { name: 'Read', arguments: JSON.stringify({ path: marker }) };
      if (prompt.includes('SMOKE write')) tool = { name: 'Write', arguments: JSON.stringify({ path: written, content: 'kimi-wrote-7391' }) };
      if (prompt.includes('SMOKE deny')) tool = { name: 'Write', arguments: JSON.stringify({ path: denied, content: 'must not write' }) };
      if (prompt.includes('SMOKE shell')) tool = { name: 'Bash', arguments: JSON.stringify({ command: 'pwd', description: 'Report this test workspace' }) };
      if (prompt.includes('SMOKE background')) tool = { name: 'Bash', arguments: JSON.stringify({
        command: 'while [ ! -f release-bg.txt ]; do sleep 0.1; done; echo KIMI_BACKGROUND_DONE',
        description: 'Wait for the loopback background fixture', run_in_background: true,
      }) };
    }
    const delta = tool ? { tool_calls: [{ index: 0, id: 'tool-' + requests.length, type: 'function', function: tool }] } : { content: 'Kimi smoke reply ' + requests.length };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const chunk of [
      { id: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Check the local fixture.' } }] },
      { id: 'fixture', choices: [{ index: 0, delta }] },
      { id: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } }, '[DONE]',
    ]) res.write(frame(chunk));
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const portProbe = http.createServer();
  await new Promise(resolve => portProbe.listen(0, '127.0.0.1', resolve));
  const port = portProbe.address().port;
  await new Promise(resolve => portProbe.close(resolve));
  const configPath = path.join(root, 'routes.json');
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  writeConfig(configPath, normalizeConfig({ port, providers: [
    { id: 'first', name: 'Exhausted fixture', baseUrl: url, protocol: 'openai', models: [{ id: 'kimi-k2.5', upstream: 'kimi-k2.5' }], keys: [{ id: 'bad', key: 'exhausted' }] },
    { id: 'next', name: 'Working fixture', baseUrl: url, protocol: 'openai', models: [{ id: 'kimi-k2.5', upstream: 'moonshotai/kimi-k2.5' }], keys: [{ id: 'good', key: 'local-working' }] },
    { id: 'unrelated', name: 'Other model', baseUrl: url, protocol: 'openai', models: [{ id: 'other-model', upstream: 'other-model' }], keys: [{ id: 'other', key: 'never-use' }] },
  ] }));
  const router = startApiRouter({ configPath });
  await router.ready;
  const history = new ClaudeHistory(path.join(root, 'display-history'));
  const metering = require('../src/api/subscription-usage').createSubscriptionUsage({ file: path.join(root, 'subscription-usage.json') });
  const meteredTurns = [];
  let session, shared, sharedConversationId, gen = 0, done, permissionCount = 0, allow = true;
  async function create(opts = {}, route = { baseUrl: router.url, authToken: 'proxy-managed' }) {
    await session?.shutdown();
    const settings = { cwd, model: 'kimi-k2.5', permissionMode: 'default' };
    const spec = kimiSpawnSpec({ home, runtime, model: settings.model, contextWindow: 32768,
      route,
      env: { ...process.env, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost' } });
    session = new KimiSession({ gen: ++gen, settings, opts, exe: process.execPath, spec, spawn, history,
      // Exercise native-journal metering against the loopback fixture, with no subscription calls.
      usageMeter: require('../src/engines/subscription-meter').createSubscriptionMeter({ engine: 'kimi', home: spec.env.KIMI_CODE_HOME,
        version: runtimeVersion, model: settings.model, record: row => { meteredTurns.push(row); return metering.record(row); }, log: msg => logs.push(msg) }),
      log: msg => logs.push(msg), onSessionId() {}, onResult: event => done?.(event),
      onEvent: event => {
        events.push(event);
        shared?.capture('kimi', { ...event, conversationId: sharedConversationId });
        if (event.type === 'gui:permission') {
          permissionCount++;
          assert.ok(event.options.length);
          session.answerPermission(event.requestId, allow);
        }
      },
    });
    session.start();
    if (process.platform === 'win32') {
      assert.equal(spec.env.KIMI_CODE_HOME, fs.realpathSync.native(home));
      assert.equal(session.cwd, fs.realpathSync.native(cwd));
    }
  }
  function turn(prompt, attachments) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const wire = fs.readdirSync(home, { recursive: true }).filter(file => file.endsWith('wire.jsonl')).flatMap(file => {
          try { return fs.readFileSync(path.join(home, file), 'utf8').trim().split('\n').slice(-40).map(line => {
            const row = JSON.parse(line); return { type: row.type, agentId: row.agentId, turnId: row.turnId, promptId: row.promptId, id: row.id };
          }); } catch { return []; }
        });
        session.kill(); reject(new Error('Kimi smoke timed out during ' + prompt + '\n' + logs.join('\n')
          + '\nRequests: ' + requests.length + '\nEvents: ' + JSON.stringify(events.slice(-8)) + '\nWire: ' + JSON.stringify(wire)));
      }, 30000);
      done = result => { clearTimeout(timer); resolve(result); };
      assert.equal(session.sendUserMessage(prompt, attachments), true);
    });
  }
  try {
    await create();
    let result = await turn('SMOKE read marker.txt');
    assert.equal(result.subtype, 'success', JSON.stringify(result) + logs.join('\n'));
    assert.equal(requests[0].key, 'Bearer exhausted');
    assert.equal(requests[1].key, 'Bearer local-working');
    assert.ok(requests.slice(1).every(r => r.body.model === 'moonshotai/kimi-k2.5'));
    assert.ok(requests.some(r => r.body.messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('kimi-read-marker-7391'))), JSON.stringify({ tools: events.filter(e => e.type === 'gui:tool'), requests: requests.map(r => r.body.messages.filter(m => m.role !== 'system').slice(-3)) }));
    assert.ok(events.some(e => e.type === 'gui:tool' && e.status === 'completed'));
    assert.ok(events.some(e => e.type === 'stream_event' && e.event.delta?.type === 'thinking_delta'));
    const sourceId = session.sessionId;
    assert.equal((await turn('SMOKE write written.txt')).subtype, 'success');
    assert.equal(fs.readFileSync(written, 'utf8'), 'kimi-wrote-7391');
    assert.ok(permissionCount > 0, 'A write in manual mode must ask the workbench');
    allow = false;
    assert.equal((await turn('SMOKE deny denied.txt')).subtype, 'success');
    assert.equal(fs.existsSync(denied), false);
    allow = true;
    assert.equal((await turn('SMOKE shell cwd')).subtype, 'success');
    assert.ok(events.some(e => e.type === 'gui:tool' && e.output?.includes('Project With Spaces')), 'Bash must work without optional node-pty');
    const steeringStarted = new Promise(resolve => { steerStarted = resolve; });
    const steeredTurn = turn('SMOKE steer start');
    await steeringStarted;
    const requestCount = requests.length;
    const accepted = await session.steerUserMessage('SMOKE steer correction', [{ path: image, isImage: true }]);
    assert.ok(Number.isSafeInteger(accepted.turnId));
    finishSteerRequest();
    const steerResult = await steeredTurn;
    assert.equal(steerResult.subtype, 'success', JSON.stringify(steerResult) + logs.join('\n'));
    assert.equal(requests.length, requestCount + 1, 'The correction must join the active response instead of starting an unrelated request');
    const steeredRequest = JSON.stringify(requests.at(-1).body.messages);
    assert.match(steeredRequest, /SMOKE steer start/);
    assert.match(steeredRequest, /SMOKE steer correction/);
    assert.match(steeredRequest, /data:image\/png;base64/);
    const steeredHistory = await history.transcript(session.sessionId);
    assert.equal(steeredHistory.messages.filter(message => message.role === 'user' && message.text.includes('SMOKE steer correction')).length, 1);
    const reached = new Promise(resolve => { slowRequest = resolve; });
    const pending = turn('SMOKE wait');
    await reached;
    session.interrupt();
    assert.equal((await pending).subtype, 'stopped');
    await create({ sessionId: sourceId });
    assert.equal((await turn('SMOKE resume native history')).subtype, 'success');
    assert.equal(session.sessionId, sourceId);
    assert.match(JSON.stringify(requests.at(-1).body.messages), /SMOKE read/);
    await create({ sessionId: sourceId, fork: true });
    assert.equal((await turn('SMOKE fork native history')).subtype, 'success');
    assert.notEqual(session.sessionId, sourceId);
    assert.ok(JSON.stringify(requests.at(-1).body.messages).includes('SMOKE resume'), JSON.stringify(requests.at(-1).body.messages.filter(m => m.role === 'user' && m.content.includes('SMOKE'))));
    assert.ok((await history.transcript(session.sessionId)).messages.length >= 10);
    assert.equal((await history.list()).length, 2);
    assert.equal((await turn('SMOKE image attachment', [{ path: image, isImage: true }])).subtype, 'success');
    assert.match(JSON.stringify(requests.at(-1).body.messages), /data:image\/png;base64/);
    // Task completion must become a visible, persisted reply without a user status check.
    {
      fs.rmSync(path.join(cwd, 'release-bg.txt'), { force: true });
      backgroundParentReplied = false;
      const backgroundReached = new Promise(resolve => { backgroundStarted = resolve; });
      const sharedEvents = [];
      shared = new SharedConversations({ dir: path.join(root, 'shared-history'), loadConfig: () => ({}), saveConfig() {},
        onEvent: event => sharedEvents.push(event), drivers: { kimi: {
          settings: () => ({ cwd, model: 'kimi-k2.5' }), saveConfig() {}, saveSettings: value => value,
          sessions: { get: () => session, touch() {}, pendingRelease: () => null }, ensure: () => session,
        } } });
      const handoffIndex = events.length;
      const foreground = await shared.send('kimi', { prompt: 'SMOKE background handoff' });
      sharedConversationId = foreground.sessionId;
      let reachedTimer;
      try {
        await Promise.race([backgroundReached, new Promise((_, reject) => {
          reachedTimer = setTimeout(() => reject(new Error('Kimi background follow-up did not start')), 15000);
        })]);
      } finally { clearTimeout(reachedTimer); }
      assert.ok(events.some(event => event.type === 'gui:background-work'
        && event.tasks.some(task => task.description === 'Wait for the loopback background fixture')));
      const updateIndex = events.length;
      assert.equal(session.running, true, 'The native follow-up remains inside the visible run');
      assert.equal(shared.busy(sharedConversationId), true);
      assert.equal(events.slice(handoffIndex).some(event => event.type === 'gui:background-turn'), false);
      assert.equal(session.sendUserMessage('Do not overwrite background verification'), false);
      let resultTimer;
      const completed = Promise.race([foreground.done, new Promise((_, reject) => {
        resultTimer = setTimeout(() => reject(new Error('Background reply did not finish')), 15000);
      })]).finally(() => clearTimeout(resultTimer));
      finishBackground(); finishBackground = undefined;
      const backgroundResult = await completed;
      assert.equal(backgroundResult.subtype, 'success');
      assert.match(backgroundResult.result, /Kimi smoke reply/);
      assert.ok(events.slice(updateIndex).some(event => event.event?.delta?.type === 'text_delta'));
      const rows = shared.rows(shared.get(sharedConversationId));
      assert.equal(rows.at(-1).text, backgroundResult.result);
      assert.equal(rows.filter(row => row.role === 'assistant').length, 1);
      assert.equal(sharedEvents.some(event => event.type === 'conversation:started' && event.background), false);
      shared.pauseGoals(); shared = undefined; sharedConversationId = undefined;
      assert.equal((await turn('SMOKE after background reply')).subtype, 'success');
    }
    assert.equal(requests.some(r => r.key === 'Bearer never-use'), false);
    const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    assert.ok(!config.includes('local-working') && !config.includes('exhausted'));
    assert.match(config, /proxy-managed/);
    // The final result is emitted before the meter starts its bounded journal
    // wait. Wait until that turn has closed and its pending scan has settled.
    const usageDeadline = Date.now() + 10000;
    while ((!session.usageMeter.idle || session.running) && Date.now() < usageDeadline)
      await new Promise(resolve => setTimeout(resolve, 25));
    await session.usageMeter.flush();
    const usage = metering.state().accounts[0]?.usage;
    const routerUsage = router.getState().usage;
    if (usage.inputTokens !== Object.values(routerUsage).reduce((sum, value) => sum + value.inputTokens, 0)) {
      console.error(JSON.stringify(fs.readdirSync(home, { recursive: true }).filter(file => file.endsWith('wire.jsonl')).map(file => ({ file,
        tail: fs.readFileSync(path.join(home, file), 'utf8').trim().split('\n').slice(-14).map(line => { const row = JSON.parse(line); return { type: row.type, agentId: row.agentId, turnId: row.turnId }; }) }))));
    }
    assert.ok(usage?.inputTokens > 0, 'The actual CLI journals must contain usage');
    assert.equal(usage.inputTokens, Object.values(routerUsage).reduce((sum, value) => sum + value.inputTokens, 0), 'Journal usage must equal the provider counts across resume/fork/cancel: ' + JSON.stringify({ turns: meteredTurns.map(row => ({ sessionId: row.sessionId, samples: row.samples, incomplete: row.incomplete })), logs }));
    assert.equal(usage.outputTokens, Object.values(routerUsage).reduce((sum, value) => sum + value.outputTokens, 0));
    // Bypass router failover to exercise terminal provider failures through
    // the real CLI, JSON-RPC transport and the result shown by the workbench.
    for (const failure of providerErrors) {
      await create({}, { baseUrl: url.slice(0, -3), authToken: 'local-working' });
      const result = await turn(failure.prompt);
      assert.equal(result.subtype, 'error', JSON.stringify(result));
      assert.equal(result.is_error, true);
      assert.ok(result.result.includes(failure.message), result.result);
      assert.doesNotMatch(result.result, /no reply or tool activity|background work/);
      assert.equal(events.findLast(event => event.type === 'result').result, result.result);
    }
    await create();
    assert.equal((await turn('SMOKE after provider error')).subtype, 'success');
    // Stop a real native background shell after the visible reply. This uses
    // the engine's task API, without stopping/restarting the session or asking
    // a model to issue a kill command.
    await create();
    fs.rmSync(path.join(cwd, 'release-bg.txt'), { force: true });
    backgroundParentReplied = false;
    assert.equal((await turn('SMOKE background')).subtype, 'success');
    const ids = [...session.backgroundTasks.keys()];
    assert.equal(ids.length, 1);
    assert.equal(session.spec.nativeBackgroundTasks, true);
    const backgroundStopIndex = events.length;
    await session.stopBackgroundTasks(ids);
    const stopDeadline = Date.now() + 10000;
    while (session.backgroundTasks.size && Date.now() < stopDeadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(session.backgroundTasks.size, 0, 'Native termination must clear the background status');
    assert.ok(events.slice(backgroundStopIndex).some(event => event.type === 'gui:background-work' && event.tasks.length === 0));
    assert.equal(session.dead, false);
    // The task notification may already have started a native follow-up. Let
    // it finish, then prove the same session still answers a new user turn.
    const followupDeadline = Date.now() + 5000;
    while (!finishBackground && Date.now() < followupDeadline) await new Promise(resolve => setTimeout(resolve, 20));
    finishBackground?.(); finishBackground = undefined;
    const settledDeadline = Date.now() + 10000;
    while (session.running && Date.now() < settledDeadline) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(session.running, false);
    backgroundParentReplied = false;
    assert.equal((await turn('SMOKE after background stop')).subtype, 'success');
    console.log(`PASS: real Kimi Code ${runtimeVersion} ACP, same-model quota failover, streamed thought/text, Read/Write/Bash, approve/deny, cancel, native resume/fork, unsolicited background follow-up and usage, native background shell stop and continued conversation, terminal quota/model/auth errors and recovery, isolated history and config. Local endpoints only.`);
  } finally {
    fs.writeFileSync(path.join(cwd, 'release-bg.txt'), 'release');
    finishBackground?.();
    await session?.shutdown();
    await router.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('workbench-kimi-smoke-'));
    removeTree(root);
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
