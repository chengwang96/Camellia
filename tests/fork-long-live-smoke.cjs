'use strict';

// Real Ollama DeepSeek Flash long-history fork check.
//
// This test uses the user's configured `deepseek-flash-ollama` route through a
// private copy of the API router. Conversations and engine state live in a
// temporary directory, so the test never appears in Camellia's sidebar and
// never alters the source conversation. Run it explicitly:
//
//   node tests/fork-long-live-smoke.cjs
//   FORK_LIVE_TURNS=8 node tests/fork-long-live-smoke.cjs
//
// The model is asked for short, uniquely numbered replies. A fork is taken at
// the middle completed turn. The child then continues with a question whose
// expected answer is derivable only from the turns it retained. That proves
// the cut through real model traffic, not just through stored JSON.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { createCodex } = require('../src/engines/codex');
const { isolatedEnvironment } = require('../src/engines/isolated-environment');
const { startApiRouter } = require('../src/api/api-router');
const { normalizeConfig, writeConfig } = require('../src/api/api-router-config');
const { removeTree } = require('./test-fs.cjs');

const MODEL = 'deepseek-flash-ollama';
const UPSTREAM = 'deepseek-v4.1-flash:1017';
const TURNS = Math.max(4, Number(process.env.FORK_LIVE_TURNS) || 6);
const TIMEOUT_MS = Math.max(120_000, Number(process.env.FORK_LIVE_TIMEOUT_MS) || 300_000);

function sourceConfig() {
  // Camellia stores the router configuration in DSH_HOME. Accept either the
  // explicit path or the standard location so this test follows the user's
  // real credentials.
  const candidates = [process.env.CAMELLIA_ROUTER_CONFIG,
    path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'ollama-proxy.json')].filter(Boolean);
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  throw new Error('No ollama-proxy.json found; set CAMELLIA_ROUTER_CONFIG');
}

async function waitForRun(manager, run, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      void manager.cancel({ sessionId: run.sessionId });
      reject(new Error(label + ' timed out after ' + TIMEOUT_MS + 'ms'));
    }, TIMEOUT_MS);
  });
  try {
    const result = await Promise.race([run.done, timeout]);
    assert.equal(result.is_error, false, label + ': ' + JSON.stringify(result));
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-fork-live-'));
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  const logs = [];
  const routerFile = path.join(root, 'ollama-proxy.json');
  let router, codex, manager;
  try {
    // Keep only the requested paid route in the temporary router copy. This
    // prevents a typo or failover from silently spending a different account.
    const original = JSON.parse(fs.readFileSync(sourceConfig(), 'utf8'));
    const provider = (original.providers || []).find(candidate =>
      (candidate.models || []).some(model => model.id === MODEL));
    if (!provider) throw new Error('The configured model ' + MODEL + ' is not present in the router config');
    const key = (provider.keys || []).find(candidate => candidate.enabled !== false);
    if (!key) throw new Error('The configured ' + MODEL + ' route has no enabled key');
    const config = normalizeConfig({
      version: 2, enabled: true, port: 19088, providers: [{
        id: 'fork-live', type: provider.type || 'ollama', name: 'Fork live verification',
        protocol: provider.protocol || 'dual', baseUrl: provider.baseUrl,
        ...(provider.anthropicBaseUrl ? { anthropicBaseUrl: provider.anthropicBaseUrl } : {}),
        enabled: true, keys: [{ id: 'fork-live-key', key: key.key, enabled: true }],
        models: [{ id: MODEL, upstream: (provider.models.find(model => model.id === MODEL)?.upstream) || UPSTREAM }],
      }],
    });
    writeConfig(routerFile, config);
    router = startApiRouter({ configPath: routerFile, log: text => logs.push('[router] ' + text) });
    await router.ready;
    const settings = {
      connection: 'api', apiModel: MODEL, permissionMode: 'full',
      cwd, contextWindow: 131072, thinkingBudget: 'off',
    };
    let current = {
      codex: settings,
      codexSessionConnections: {},
      sharedMeta: { archived: {}, titles: {}, workspaces: [], sessionWorkspace: {}, sessionCwd: {} },
    };
    const runtimes = {
      locate: engine => {
        if (engine !== 'codex') return null;
        const base = process.env.APPDATA && path.join(process.env.APPDATA, 'camellia', 'runtimes', 'codex');
        if (!base || !fs.existsSync(base)) return null;
        return {
          file: path.join(base, 'node_modules', '@openai', 'codex-win32-x64', 'vendor',
            'x86_64-pc-windows-msvc', 'bin', 'codex.exe'),
          dir: base,
          version: '0.0.0',
        };
      },
    };
    const environment = () => isolatedEnvironment(path.join(root, 'home'), process.execPath);
    codex = createCodex({
      dataDir: root, loadConfig: () => current, saveConfig: patch => { current = { ...current, ...patch }; },
      getRoute: () => ({ baseUrl: router.url, authToken: 'fork-live' }),
      getModels: () => [MODEL], getContextWindow: () => 131072,
      runtimes: () => runtimes, environment, onEvent: event => manager?.capture('codex', event),
      onGoal() {}, onAccount() {}, log: text => logs.push('[codex] ' + text), openExternal() {},
    });
    manager = new SharedConversations({
      dir: path.join(root, 'conversations'), loadConfig: () => current,
      saveConfig: patch => { current = { ...current, ...patch }; },
      drivers: { codex: { ...codex, ensure: codex.ensureSession, nativeEditing: true, nativeCompaction: true } },
      log: text => logs.push('[shared] ' + text), modelContextWindow: () => 131072,
    });
    const history = [];
    let run = await manager.send('codex', {
      prompt: 'Reply with exactly FORK_LIVE_001 and nothing else.',
    });
    let sessionId = run.sessionId;
    await waitForRun(manager, run, 'first live turn');
    history.push('FORK_LIVE_001');
    for (let index = 2; index <= TURNS; index++) {
      const marker = 'FORK_LIVE_' + String(index).padStart(3, '0');
      run = await manager.send('codex', { sessionId,
        prompt: 'Reply with exactly ' + marker + ' followed by the previous marker you were shown, separated by a space, and nothing else. Do not explain.' });
      await waitForRun(manager, run, marker);
      history.push(marker);
    }
    const rows = manager.rows(manager.get(sessionId));
    const turns = rows.filter(row => row.role === 'user' && !row.internal)
      .map(request => ({
        userSeq: request.seq,
        assistantSeq: rows.find(row => row.role === 'assistant' && row.userSeq === request.seq)?.seq,
      })).filter(turn => Number.isSafeInteger(turn.assistantSeq));
    assert.equal(turns.length, TURNS);
    const middle = turns[Math.floor(TURNS / 2)];
    const forkResult = await manager.command('codex', 'fork-session', {
      sessionId, title: 'Fork live ' + middle.userSeq, ...middle,
    });
    const fork = manager.get(forkResult.sessionId);
    const copied = manager.messages(fork);
    assert.equal(copied.filter(row => row.role === 'user' && !row.internal).length, Math.floor(TURNS / 2) + 1);
    assert.equal(copied.find(row => row.role === 'assistant')?.userSeq, turns[0].userSeq);
    assert.ok(copied.some(row => row.role === 'assistant' && row.userSeq === middle.userSeq));
    assert.ok(!copied.some(row => row.role === 'assistant' && row.userSeq > middle.userSeq));
    assert.ok(!copied.some(row => String(row.text || '').includes(history[Math.floor(TURNS / 2) + 1])));
    const expected = history[Math.floor(TURNS / 2)];
    run = await manager.send('codex', { sessionId: fork.id,
      prompt: 'Without tools, answer only the most recent FORK_LIVE marker visible in this conversation.' });
    const result = await waitForRun(manager, run, 'fork child turn');
    assert.match(String(result.result || ''), new RegExp(expected));
    const childAfter = manager.messages(fork)
      .filter(row => row.role === 'assistant' && String(row.text || '').includes(expected));
    assert.ok(childAfter.length, 'the child must answer from its retained prefix');
    console.log(JSON.stringify({
      ok: true, model: MODEL, turns: TURNS, forkAt: middle.userSeq,
      sourceMessages: manager.messages(manager.get(sessionId)).length,
      childMessages: manager.messages(fork).length,
      childAnswer: String(result.result || '').trim().slice(0, 400),
    }, null, 2));
  } finally {
    try { await codex?.shutdown(); } catch (error) { logs.push('[shutdown] ' + error.message); }
    try { await manager?.closeGoalTools(); } catch (error) { logs.push('[goals] ' + error.message); }
    await router?.stop();
    if (logs.length) console.error(logs.slice(-20).join('\n'));
    removeTree(root);
  }
}

main().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
