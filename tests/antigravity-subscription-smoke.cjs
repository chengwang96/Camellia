'use strict';
// Exercise the actual CLI interactive protocol with a local Gemini fixture. OAuth
// and subscriptions remain owned by Google; this test needs no Google account.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { ClaudeHistory } = require('../src/engines/claude-history');
const { subscriptionSpawnSpec, AntigravitySession } = require('../src/engines/antigravity');
const { locateAntigravityCli } = require('../src/main/antigravity-cli-runtime');
const { parseModels, groupModels, runCli } = require('../src/engines/antigravity/subscription');

async function run() {
  const runtime = locateAntigravityCli(path.resolve(process.argv[2] || 'runtimes/antigravity'));
  assert.ok(runtime, 'Run npm run setup:antigravity:subscription first');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-google-smoke-'));
  const profile = path.join(root, 'profile'), cwd = path.join(root, 'Project With Spaces');
  const settingsFile = path.join(profile, '.gemini/antigravity-cli/settings.json');
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true }); fs.mkdirSync(cwd);
  fs.writeFileSync(settingsFile, JSON.stringify({ modelProvider: 'gemini', enableTelemetry: false }));
  let session, complete, waiting, permission;
  const events = [], errors = [], requests = [];
  const usageRecords = [];
  seen.events = events; seen.errors = errors;
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const declarations = (body.tools || []).flatMap(tool => tool.functionDeclarations || []);
      const userIndex = (body.contents || []).findLastIndex(message => message.parts?.some(part => /GOOGLE SMOKE/.test(part.text)));
      const prompt = body.contents?.[userIndex]?.parts.map(part => part.text || '').join('') || '';
      const mainRequest = Boolean(declarations.length && userIndex >= 0);
      if (mainRequest) requests.push(body);
      if (mainRequest && prompt.includes('GOOGLE SMOKE wait')) { waiting?.(); return; }
      const hasResponse = body.contents?.slice(userIndex + 1).some(message => message.parts?.some(part => part.functionResponse));
      let parts = [{ text: 'Google CLI fixture reply.' }];
      if (mainRequest && /GOOGLE SMOKE (write|deny|review stop|discussion member)/.test(prompt) && !hasResponse) {
        const tool = declarations.find(tool => tool.name === 'write_file');
        assert.ok(tool, 'The official write tool must be present: ' + declarations.map(tool => tool.name).join(', '));
        parts = [{ functionCall: { name: tool.name, args: { Path: path.join(cwd, prompt.includes('review stop') ? 'stopped.txt' : prompt.includes('discussion member') ? 'discussion-plan.txt' : prompt.includes('deny') ? 'denied.txt' : 'written.txt'),
          Content: 'written-by-official-cli', Overwrite: false } }, thoughtSignature: Buffer.from('fixture-signature').toString('base64') }];
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7, totalTokenCount: 19 } }) + '\n\n');
    } catch (error) { errors.push(error.stack); res.writeHead(500); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseEnv = { ...process.env, HOME: profile, USERPROFILE: profile, HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  const fixtureEnv = { ...baseEnv, GEMINI_API_KEY: 'local-fixture', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}` };
  const history = new ClaudeHistory(path.join(root, 'history'));
  let generation = 0;
  function start(opts = {}, permissionMode = 'default') {
    const spec = subscriptionSpawnSpec({ runtime, home: path.join(root, 'adapter'), env: baseEnv,
      model: selected.id, effort: selected.defaultReasoningEffort || selected.thinkingBudget || '' });
    if (process.argv[3] && !process.argv[3].startsWith('--')) spec.args[0] = path.resolve(process.argv[3]);
    // Only the test supplies API mode and a local transport, after asserting the
    // production subscription spec has removed inherited API credentials.
    assert.equal(spec.env.GEMINI_API_KEY, undefined);
    Object.assign(spec.env, fixtureEnv);
    session = new AntigravitySession({ name: 'Antigravity CLI', gen: ++generation,
      settings: { cwd, model: selected.id, thinkingBudget: selected.defaultReasoningEffort || '', permissionMode, connection: 'subscription' }, opts,
      usageMeter: require('../src/engines/subscription-meter').createSubscriptionMeter({ engine: 'antigravity', model: selected.id, record: row => usageRecords.push(row) }),
      exe: process.execPath, spec, spawn, history, log: message => errors.push(message), onEvent: event => { events.push(event); if (event.type === 'gui:permission') permission?.(event); },
      onSessionId() {}, onResult: result => complete?.(result) });
    session.start();
    return session;
  }
  async function send(prompt, attachments = []) {
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI turn timed out: ' + errors.join('\n'))), 90000);
      complete = value => { clearTimeout(timer); resolve(value); };
    });
    assert.ok(session.sendUserMessage(prompt, attachments));
    return result;
  }
  async function closeSession() {
    const proc = session?.proc;
    const exited = proc && proc.exitCode === null ? new Promise(resolve => proc.once('close', resolve)) : Promise.resolve();
    await session?.shutdown();
    await exited;
  }
  let selected;
  try {
    const models = groupModels(parseModels(await runCli(runtime.file, ['models'], { env: fixtureEnv, cwd })));
    selected = models[0]; assert.ok(selected);
    start();
    const [first, title] = await Promise.all([send('GOOGLE SMOKE hello'), session.generateTitle()]);
    assert.equal(first.subtype, 'success', JSON.stringify(first) + errors.join('\n'));
    assert.match(first.session_id, /^agy-/); assert.match(first.result, /Google CLI fixture reply/);
    // Some CLI versions strip the final period when generating a title.
    assert.match(title, /^Google CLI fixture reply\.?$/, 'The real CLI accepts native title reads started during the first turn');
    if (process.argv.includes('--title-only')) {
      console.log('PASS: Official Antigravity CLI ' + runtime.version + ' exposes a model-generated native title over ACP. Local endpoint only.');
      return;
    }
    const second = await send('GOOGLE SMOKE again');
    assert.equal(second.subtype, 'success', JSON.stringify(second) + errors.join('\n'));
    assert.equal(second.session_id, first.session_id);
    assert.equal(second.usage.input_tokens, first.usage.input_tokens, 'Token counts describe the current turn, not the whole process');
    await session.usageMeter.flush();
    assert.equal(usageRecords.length, 2);
    assert.equal(usageRecords.flatMap(row => row.samples).reduce((sum, sample) => sum + sample.input, 0),
      [first, second].reduce((sum, result) => sum + result.usage.input_tokens + (result.usage.cache_read_tokens || 0), 0));
    assert.equal(usageRecords.flatMap(row => row.samples).reduce((sum, sample) => sum + sample.output, 0), first.usage.output_tokens + second.usage.output_tokens);
    assert.ok(requests.at(-1).contents.some(message => message.role === 'model'), 'The CLI retains native context across turns');
    await closeSession();
    start({ sessionId: first.session_id }, 'acceptEdits');
    const resumed = await send('GOOGLE SMOKE write');
    assert.equal(resumed.subtype, 'success', JSON.stringify(resumed) + errors.join('\n'));
    assert.equal(resumed.session_id, first.session_id);
    assert.equal(fs.readFileSync(path.join(cwd, 'written.txt'), 'utf8').trim(), 'written-by-official-cli');
    assert.ok(events.some(event => event.type === 'gui:tool'));
    assert.ok(events.some(event => event.type === 'gui:tool' && event.name === 'write_file'
      && event.input?.Path === path.join(cwd, 'written.txt') && event.status === 'completed'));
    await closeSession();
    fs.writeFileSync(settingsFile, JSON.stringify({ modelProvider: 'gemini', enableTelemetry: false, permissions: { ask: ['write_file(*)'] } }));
    start({ sessionId: first.session_id });
    async function review(prompt, allow) {
      let resolve;
      const pending = new Promise(yes => { resolve = yes; });
      permission = resolve;
      const result = send(prompt);
      const event = await Promise.race([pending, result.then(r => { throw new Error('Missing native approval: ' + JSON.stringify(r)); })]);
      assert.equal(fs.existsSync(path.join(cwd, 'denied.txt')), false, 'The write must wait for the user');
      assert.equal(session.answerPermission(event.requestId, allow), true);
      permission = null;
      assert.equal((await result).subtype, 'success');
      assert.equal(session.answerPermission(event.requestId, true), false, 'Approval is consumed once');
      return event;
    }
    await review('GOOGLE SMOKE deny', false);
    assert.equal(fs.existsSync(path.join(cwd, 'denied.txt')), false, 'Deny must keep the file absent');
    assert.ok(events.some(event => event.type === 'gui:tool' && event.status === 'failed' && /user denied/.test(event.output)), 'Native denial reason reaches the UI');
    await review('GOOGLE SMOKE deny then approve', true);
    assert.equal(fs.readFileSync(path.join(cwd, 'denied.txt'), 'utf8').trim(), 'written-by-official-cli');
    const imageFile = path.join(cwd, 'image.png');
    const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=', 'base64');
    fs.writeFileSync(imageFile, imageBytes);
    assert.equal((await send('GOOGLE SMOKE image', [{path: imageFile, isImage: true}])).subtype, 'success');
    assert.ok(requests.at(-1).contents.flatMap(m => m.parts || []).some(p => p.inlineData?.mimeType === 'image/png'
      && Buffer.from(p.inlineData.data, 'base64').equals(imageBytes)), 'Actual image bytes must reach the native model request');
    for (let attempt = 0; attempt < 3; attempt++) {
      const reviewPending = new Promise(resolve => { permission = resolve; });
      const reviewStopped = send('GOOGLE SMOKE review stop');
      const oldRequest = await Promise.race([reviewPending, reviewStopped.then(r => { throw new Error('Missing pending approval: ' + JSON.stringify(r)); })]);
      session.interrupt();
      assert.equal((await reviewStopped).subtype, 'stopped');
      assert.equal(session.answerPermission(oldRequest.requestId, true), false);
      assert.equal(fs.existsSync(path.join(cwd, 'stopped.txt')), false);
      permission = null;
      const continued = await send('GOOGLE SMOKE after cancelled approval');
      assert.equal(continued.subtype, 'success', 'A stopped turn can continue in the same bridge: ' + JSON.stringify(continued));
    }
    const requestStarted = new Promise(resolve => { waiting = resolve; });
    const stopped = send('GOOGLE SMOKE wait');
    await Promise.race([requestStarted, stopped.then(() => { throw new Error('The waiting request ended too early'); })]);
    session.interrupt();
    assert.equal((await stopped).subtype, 'stopped');
    await closeSession();
    start({ sessionId: first.session_id });
    assert.equal((await send('GOOGLE SMOKE after stop')).subtype, 'success');
    const transcript = await history.transcript(first.session_id);
    assert.ok(transcript.messages.length >= 10, 'The workbench history also survives process restarts');
    await closeSession();
    const available = selected, count = requests.length;
    selected = { id: 'missing-model-for-fixture' };
    start();
    const invalid = await send('GOOGLE SMOKE invalid model');
    assert.equal(invalid.is_error, true);
    assert.match(invalid.result, /invalid model selection/);
    const invalidRequests = requests.slice(count).filter(request =>
      JSON.stringify(request.contents || []).includes('GOOGLE SMOKE invalid model'));
    assert.equal(invalidRequests.length, 0, 'An invalid pinned model must not fall back to a different model');
    await closeSession();
    selected = available;
    // P0 discussion probe: a second member must start with an independent
    // native conversation. Inspect plan-mode tools rather than assuming that
    // the mode name establishes a security boundary.
    if (process.argv.includes('--discussion-probe')) {
      // Remove the explicit review rule used above: otherwise that rule, not
      // plan mode, could be the reason the write was blocked.
      fs.writeFileSync(settingsFile, JSON.stringify({ modelProvider: 'gemini', enableTelemetry: false }));
      start({}, 'plan');
      const probe = await send('GOOGLE SMOKE discussion member');
      assert.equal(probe.subtype, 'success', JSON.stringify(probe));
      assert.notEqual(probe.session_id, first.session_id);
      const input = requests.at(-1);
      assert.ok(input.contents.some(message => message.parts?.some(part => part.text?.includes('GOOGLE SMOKE discussion member'))));
      assert.ok(!JSON.stringify(input.contents).includes('GOOGLE SMOKE hello'), 'A new member must not inherit another member history');
      console.log('DISCUSSION PROBE plan tools: ' + JSON.stringify((input.tools || []).flatMap(tool => tool.functionDeclarations || []).map(tool => tool.name)));
      console.log('DISCUSSION PROBE plan write executed: ' + fs.existsSync(path.join(cwd, 'discussion-plan.txt')));
      await closeSession();
    }
    start({ sessionId: invalid.session_id });
    assert.equal((await send('GOOGLE SMOKE retry after setup error')).subtype, 'success', 'A failed initialization can be retried from its saved workbench session');
    await closeSession();
    start({ sessionId: first.session_id, fork: true });
    assert.match((await send('GOOGLE SMOKE fork')).result, /does not support forks/);
    assert.equal(errors.filter(message => /AssertionError/.test(message)).length, 0, errors.join('\n'));
    console.log('PASS: Official CLI models, streaming, per-turn usage, native resume, edits, images, interactive allow/deny, cancel and resume.');
  } finally {
    await closeSession();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    seen.runtimeVersion = runtime.version;
    seen.fixtureRequests = requests.length;
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
// The CI log needs repository admin rights to read, but a failed job's artifacts
// are downloadable, so record what the adapter saw and publish it on failure.
// This is what makes a platform-only failure diagnosable from outside.
const seen = { events: [], errors: [] };
run().catch(error => {
  console.error(error);
  try {
    fs.mkdirSync(path.resolve(__dirname, '../dist'), { recursive: true });
    fs.writeFileSync(path.resolve(__dirname, '../dist/antigravity-subscription-diagnostics.json'),
      JSON.stringify({ error: error.message, stack: error.stack, platform: process.platform, arch: process.arch, node: process.version,
        denialLinesInAdapterStderr: seen.errors.filter(message => /headless mode cannot prompt for|auto-denied/i.test(message)),
        guiToolEvents: seen.events.filter(event => event.type === 'gui:tool'),
        permissionEvents: seen.events.filter(event => event.type === 'gui:permission'),
        adapterStderr: seen.errors, runtimeVersion: seen.runtimeVersion, fixtureRequests: seen.fixtureRequests }, null, 2));
  } catch (writeError) { console.error('Could not write diagnostics: ' + writeError.message); }
  process.exitCode = 1;
});
