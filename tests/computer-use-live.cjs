'use strict';

// Live acceptance checks against the pinned Chrome DevTools MCP. Run with:
//   node tests/computer-use-live.cjs
// Set CAMELLIA_COMPUTER_USE_IDLE_MS to change the second-tab idle interval.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createComputerUse, __test } = require('../src/engines/computer-use');

const dataRoot = process.env.APPDATA
  ? path.join(process.env.APPDATA, 'camellia')
  : '';
const chrome = process.env.CAMELLIA_CHROME_DEVTOOLS_MCP
  || (dataRoot ? __test.installedWebExecutable(dataRoot) : '')
  || path.resolve(__dirname, '..', 'node_modules', '.bin',
    process.platform === 'win32' ? 'chrome-devtools-mcp.cmd' : 'chrome-devtools-mcp');
const idleMs = Math.max(0, Number(process.env.CAMELLIA_COMPUTER_USE_IDLE_MS || 20000));

const server = http.createServer((request, response) => {
  const second = request.url?.startsWith('/second');
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  response.end(second
    ? '<!doctype html><title>Second tab fixture</title><main style="font:24px sans-serif">'
      + '<h1>Second tab marker</h1><p id="second">This page is visually distinct.</p>'
      + '<label>Note <input id="note" autocomplete="off"></label>'
      + '<button id="second-button">Second tab button</button></main>'
    : '<!doctype html><title>First tab fixture</title><main style="font:24px sans-serif">'
      + '<h1>First tab marker</h1><a id="second-tab" href="/second" target="_blank">Open second tab</a>'
      + '<p id="first">The first tab stays selected unless requested.</p></main>');
});

function hash(data) {
  return crypto.createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex');
}

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-live-' + label + '-'));
}

function config(requireApproval = false) {
  return () => ({ computerUse: { enabled: true, requireApproval, chromeDevToolsMcp: chrome } });
}

async function waitForStatus(computer, sessionId, status, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (computer.view(sessionId)?.status === status) return computer.view(sessionId);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for ' + sessionId + ' to reach ' + status
    + '; current=' + (computer.view(sessionId)?.status || 'none'));
}

async function pollPages(computer, active, taskId, wantedUrl, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await computer.observe(active, { task_id: taskId, screenshot: false });
    if ((last.observation.pages || []).some(page => page.url === wantedUrl)) return last;
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  throw new Error('The second tab never appeared: ' + JSON.stringify(last?.observation?.pages || []));
}

function linkUid(snapshot) {
  const patterns = [
    /uid=([^\s]+)[^\n]*Open second tab/i,
    /[^\n]*Open second tab[^\n]*uid=([^\s]+)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(snapshot || '');
    if (match) return match[1];
  }
  return '';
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

async function multiTabAndApproval() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const firstUrl = 'http://127.0.0.1:' + server.address().port + '/';
  const secondUrl = firstUrl + 'second';
  const root = tempRoot('tabs');
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: config(false),
    node: () => process.execPath,
    log: message => console.log('MCP', message),
  });
  const active = { c: { id: 'live-multitab' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const timings = {};
  try {
    let startedAt = Date.now();
    const started = await computer.start(active, {
      run_token: 'token', title: 'Live two-tab screenshot',
      goal: 'Open a second tab, inspect it after idling, and screenshot it',
      target: { kind: 'web', url: firstUrl },
    });
    assert.equal(started.ok, true, started.error);
    timings.startMs = Date.now() - startedAt;
    timings.initialPage = started.initial?.pages?.length || 0;

    startedAt = Date.now();
    const firstObserved = await computer.observe(active, {
      task_id: started.task_id, screenshot: false, query: 'Open second tab',
    });
    timings.firstObserveMs = Date.now() - startedAt;
    const uid = linkUid(firstObserved.observation.snapshot);
    if (!uid) throw new Error('No link uid in the first snapshot:\n' + firstObserved.observation.snapshot);

    const clicked = await computer.act(active, {
      task_id: started.task_id, action: 'click', uid,
    });
    assert.equal(clicked.result.ok, true, clicked.result.text);
    const twoTabs = await pollPages(computer, active, started.task_id, secondUrl);
    assert.ok(twoTabs.observation.pages.length >= 2);
    const second = twoTabs.observation.pages.find(page => page.url === secondUrl);
    assert.ok(second, 'the new tab URL is listed');
    assert.equal(twoTabs.observation.pages.filter(page => page.url === secondUrl).length, 1);

    const secondObserved = await computer.observe(active, {
      task_id: started.task_id, page_id: second.pageId, screenshot: false,
    });
    assert.equal(secondObserved.observation.pageId, second.pageId);
    assert.match(secondObserved.observation.snapshot, /Second tab marker/);
    assert.match(secondObserved.observation.snapshot, /Second tab button/);

    // Headless Chrome can stop producing compositor frames for an idle tab.
    // The engine must select the requested tab again before capturing it.
    await new Promise(resolve => setTimeout(resolve, idleMs));
    startedAt = Date.now();
    const secondShot = await computer.act(active, {
      task_id: started.task_id, page_id: second.pageId, action: 'screenshot',
    });
    timings.secondScreenshotMs = Date.now() - startedAt;
    assert.equal(secondShot.result.ok, true, secondShot.result.text);
    assert.equal(secondShot.images.length, 1);
    assert.ok(secondShot.images[0].data.length > 5000, 'the screenshot is not a placeholder');
    const secondHash = hash(secondShot.images[0].data);

    const firstPageId = firstObserved.observation.pageId;
    const firstObservedAgain = await computer.observe(active, {
      task_id: started.task_id, page_id: firstPageId, screenshot: false,
    });
    assert.match(firstObservedAgain.observation.snapshot, /First tab marker/);
    const firstShot = await computer.act(active, {
      task_id: started.task_id, page_id: firstPageId, action: 'screenshot',
    });
    assert.equal(firstShot.images.length, 1);
    const firstHash = hash(firstShot.images[0].data);
    assert.notEqual(firstHash, secondHash, 'screenshots identify distinct tabs');

    const secondAgain = await computer.observe(active, {
      task_id: started.task_id, page_id: second.pageId, screenshot: false,
    });
    const noteUid = fieldUid(secondAgain.observation.snapshot);
    if (!noteUid) throw new Error('No Note field uid in the second tab:\n'
      + secondAgain.observation.snapshot);
    const auditSecret = 'audit-web-secret-' + crypto.randomBytes(6).toString('hex');
    const filled = await computer.act(active, {
      task_id: started.task_id, action: 'fill', uid: noteUid, value: auditSecret,
    });
    assert.equal(filled.result.ok, true, filled.result.text);
    const typed = await computer.act(active, {
      task_id: started.task_id, action: 'type', text: auditSecret + '-typed',
    });
    assert.equal(typed.result.ok, true, typed.result.text);

    const finished = await computer.finish(active, {
      task_id: started.task_id, outcome: 'completed', summary: 'Two-tab screenshot verified',
    });
    assert.equal(finished.status, 'completed');
    const auditRaw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
    assert.equal(auditRaw.includes(auditSecret), false, 'the persistent audit leaked typed text');
    const auditRows = auditRaw.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(auditRows.every(row => !Object.hasOwn(row, 'error')), true);
    assert.equal(auditRows.some(row => row.action === 'type' && row.result === 'ok'), true);
    assert.equal(auditRows.some(row => row.action === 'fill' && row.result === 'ok'), true);
    return {
      ok: true, url: firstUrl, timings, tabs: twoTabs.observation.pages,
      secondScreenshot: { bytes: Buffer.from(secondShot.images[0].data, 'base64').length, hash: secondHash },
      firstScreenshot: { bytes: Buffer.from(firstShot.images[0].data, 'base64').length, hash: firstHash },
      auditPrivacy: { typedValueLeaked: false, rows: auditRows.length },
    };
  } finally {
    await computer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function crossConversationApproval(url) {
  const root = tempRoot('approval');
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: config(true),
    node: () => process.execPath,
    approvalTimeoutMs: 90000,
  });
  const a = { c: { id: 'live-approval-a' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const b = { c: { id: 'live-approval-b' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const args = session => ({
    run_token: 'token', title: 'Live approval ' + session,
    goal: 'Verify approval scope with a real browser process',
    target: { kind: 'web', url },
  });
  try {
    const startA = computer.start(a, args('a'));
    await waitForStatus(computer, 'live-approval-a', 'awaiting_approval');
    await computer.approve('live-approval-a', computer.view('live-approval-a').task_id, 'session');
    const startedA = await startA;
    assert.equal(startedA.ok, true, startedA.error);
    assert.equal(computer.history('live-approval-a', 20).find(entry => entry.action === 'approval').result,
      'approved_session');

    await computer.stop('live-approval-a', startedA.task_id);
    const startB = computer.start(b, args('b'));
    const waitingB = await waitForStatus(computer, 'live-approval-b', 'awaiting_approval');
    assert.equal(waitingB.status, 'awaiting_approval', 'another conversation must not inherit session approval');
    await computer.approve('live-approval-b', waitingB.task_id, 'once');
    const startedB = await startB;
    assert.equal(startedB.ok, true, startedB.error);

    await computer.stop('live-approval-b', startedB.task_id);
    return { ok: true, secondConversationPrompted: true,
      approvals: computer.history('live-approval-a', 20).filter(entry => entry.action === 'approval') };
  } finally {
    await computer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  if (!chrome || !fs.existsSync(chrome)) throw new Error('chrome-devtools-mcp was not found at ' + chrome);
  const result = { chrome, idleMs };
  try {
    result.multiTab = await multiTabAndApproval();
    result.approval = await crossConversationApproval(result.multiTab.url);
    console.log('LIVE_RESULT ' + JSON.stringify(result));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
