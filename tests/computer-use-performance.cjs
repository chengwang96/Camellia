'use strict';

// Real-runtime performance and resource check. Run with:
//   node --expose-gc tests/computer-use-performance.cjs
// Thresholds are user-visible budgets, not benchmark records.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createComputerUse, __test } = require('../src/engines/computer-use');

const THRESHOLDS = {
  webStartMs: 15000,
  webObserveMs: 5000,
  webActMs: 3000,
  webScreenshotMs: 5000,
  webFinishMs: 5000,
  desktopStartMs: 5000,
  desktopObserveMs: 3000,
  desktopActMs: 3000,
  rssGrowthMb: 250,
  leftovers: 0,
};
const idleMs = 20000;
const dataRoot = process.env.APPDATA ? path.join(process.env.APPDATA, 'camellia') : '';
const chrome = process.env.CAMELLIA_CHROME_DEVTOOLS_MCP
  || (dataRoot ? __test.installedWebExecutable(dataRoot) : '');
const desktopLive = path.join(__dirname, 'computer-use-desktop-live.cjs');

const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end('<!doctype html><title>Performance fixture</title><main style="font:24px sans-serif">'
    + '<h1>Performance fixture</h1><label>Note <input id="note" autocomplete="off"></label>'
    + '<button id="go">Go</button></main>');
});

function rss() {
  if (typeof global.gc === 'function') global.gc();
  return process.memoryUsage().rss;
}

function countProcesses(environment) {
  const output = execFileSync('pwsh.exe', ['-NoProfile', '-Command',
    '@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:CAMELLIA_PERF_ROOT) }).Count'],
  { env: { ...process.env, ...environment }, encoding: 'utf8', windowsHide: true });
  return Number(output.trim()) || 0;
}

function countUpstreams() {
  const output = execFileSync('pwsh.exe', ['-NoProfile', '-Command',
    '@(Get-CimInstance Win32_Process | Where-Object { $_.Name -notin @("pwsh.exe","powershell.exe") -and $_.CommandLine -and ($_.CommandLine.Contains("computer-use-desktop.exe") -or $_.CommandLine.Contains("cua-driver.exe")) }).Count'],
  { encoding: 'utf8', windowsHide: true });
  return Number(output.trim()) || 0;
}

function fieldUid(snapshot) {
  for (const pattern of [
    /uid=([^\s]+)\s+(?:textbox|searchbox|combobox)[^\n]*\bNote\b/i,
    /[^\n]*\b(?:textbox|searchbox|combobox)\b[^\n]*uid=([^\s]+)/i,
  ]) {
    const match = pattern.exec(snapshot || '');
    if (match) return match[1];
  }
  return '';
}

async function webPhase() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-perf-'));
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, chromeDevToolsMcp: chrome } }),
    node: () => process.execPath,
    log: () => {},
  });
  const active = { c: { id: 'performance-web' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const samples = { start: [], observe: [], act: [], screenshot: [], finish: [] };
  const beforeRss = rss();
  try {
    for (let cycle = 0; cycle < 3; cycle++) {
      let at = Date.now();
      const started = await computer.start(active, {
        run_token: 'token', title: 'Performance web ' + cycle,
        goal: 'Measure the background web path',
        target: { kind: 'web', url },
      });
      assert.equal(started.ok, true, started.error);
      samples.start.push(Date.now() - at);
      const uid = fieldUid(started.initial?.snapshot);
      assert.ok(uid, 'the fixture input was not in the initial snapshot');

      at = Date.now();
      await computer.observe(active, { task_id: started.task_id, screenshot: false });
      samples.observe.push(Date.now() - at);

      at = Date.now();
      const filled = await computer.act(active, {
        task_id: started.task_id, action: 'fill', uid, value: 'perf-' + cycle,
      });
      assert.equal(filled.result.ok, true, filled.result.text);
      samples.act.push(Date.now() - at);

      if (cycle === 0) await new Promise(resolve => setTimeout(resolve, idleMs));
      at = Date.now();
      const shot = await computer.act(active, { task_id: started.task_id, action: 'screenshot' });
      assert.equal(shot.images.length, 1);
      samples.screenshot.push(Date.now() - at);

      at = Date.now();
      const finished = await computer.finish(active, {
        task_id: started.task_id, outcome: 'completed', summary: 'performance sample',
      });
      assert.equal(finished.status, 'completed');
      samples.finish.push(Date.now() - at);
    }
  } finally {
    await computer.close();
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  const afterRss = rss();
  const leftovers = countProcesses({ CAMELLIA_PERF_ROOT: root });
  fs.rmSync(root, { recursive: true, force: true });
  return {
    samples,
    max: {
      start: Math.max(...samples.start),
      observe: Math.max(...samples.observe),
      act: Math.max(...samples.act),
      screenshot: Math.max(...samples.screenshot),
      finish: Math.max(...samples.finish),
    },
    leftovers,
    rssGrowthMb: Math.round((afterRss - beforeRss) / 1024 / 1024),
    gcAvailable: typeof global.gc === 'function',
  };
}

function desktopPhase() {
  const baseline = countUpstreams();
  const samples = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    const run = spawnSync(process.execPath, [desktopLive], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', windowsHide: true,
      timeout: 120000, env: process.env,
    });
    assert.equal(run.status, 0, run.error?.message || run.stderr || run.stdout);
    const line = String(run.stdout).split('\n').find(value => value.startsWith('DESKTOP_LIVE_RESULT '));
    assert.ok(line, 'desktop live result was not printed');
    const result = JSON.parse(line.slice('DESKTOP_LIVE_RESULT '.length));
    assert.equal(result.ok, true);
    samples.push({ start: result.startMs, observe: result.observeMs, act: result.actionMs });
  }
  return {
    samples,
    max: {
      start: Math.max(...samples.map(item => item.start)),
      observe: Math.max(...samples.map(item => item.observe)),
      act: Math.max(...samples.map(item => item.act)),
    },
    baseline,
    leftovers: countUpstreams(),
  };
}

async function main() {
  assert.equal(fs.existsSync(chrome), true, 'the pinned Chrome DevTools MCP was not found');
  assert.equal(fs.existsSync(desktopLive), true, 'the desktop live check was not found');
  const web = await webPhase();
  const desktop = desktopPhase();
  const result = { thresholds: THRESHOLDS, web, desktop };
  assert.ok(web.max.start <= THRESHOLDS.webStartMs, result);
  assert.ok(web.max.observe <= THRESHOLDS.webObserveMs, result);
  assert.ok(web.max.act <= THRESHOLDS.webActMs, result);
  assert.ok(web.max.screenshot <= THRESHOLDS.webScreenshotMs, result);
  assert.ok(web.max.finish <= THRESHOLDS.webFinishMs, result);
  assert.ok(web.rssGrowthMb <= THRESHOLDS.rssGrowthMb, result);
  assert.ok(web.leftovers <= THRESHOLDS.leftovers, result);
  assert.ok(desktop.max.start <= THRESHOLDS.desktopStartMs, result);
  assert.ok(desktop.max.observe <= THRESHOLDS.desktopObserveMs, result);
  assert.ok(desktop.max.act <= THRESHOLDS.desktopActMs, result);
  assert.ok(desktop.leftovers <= desktop.baseline, result);
  console.log('PERF_RESULT ' + JSON.stringify(result));
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(() => new Promise(resolve => server.close(resolve)));
