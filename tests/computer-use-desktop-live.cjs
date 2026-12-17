'use strict';

// Live Windows check for the Cua Driver desktop route. It builds a small
// WinForms fixture, keeps it foreground, and measures the physical pointer,
// foreground window and clipboard immediately around one background action.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createComputerUse, __test } = require('../src/engines/computer-use');

const appRoot = process.env.APPDATA ? path.join(process.env.APPDATA, 'camellia') : '';
const driver = process.env.CAMELLIA_CUA_DRIVER
  || (appRoot ? __test.managedCuaExecutable(appRoot) : '')
  || '';
const csc = process.env.CAMELLIA_CSC
  || 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const source = path.join(__dirname, 'fixtures', 'computer-use-desktop.cs');

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function compile(root) {
  assert.equal(fs.existsSync(csc), true, 'csc.exe was not found at ' + csc);
  const executable = path.join(root, 'computer-use-desktop.exe');
  execFileSync(csc, ['/nologo', '/target:exe', '/out:' + executable,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', source], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return executable;
}

function probe(executable, args) {
  return execFileSync(executable, args, { encoding: 'utf8', windowsHide: true }).trim();
}

async function launchFixture(root, executable) {
  const output = path.join(root, 'fixture-hwnd.txt');
  const child = spawn(executable, ['fixture', output], {
    cwd: root, windowsHide: true, stdio: 'ignore',
  });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (fs.existsSync(output)) {
      const text = fs.readFileSync(output, 'utf8').trim();
      if (/^\d+$/.test(text)) return { child, hwnd: text };
    }
    await sleep(50);
  }
  child.kill();
  throw new Error('The WinForms fixture did not publish its window');
}

async function stableSetup(executable, hwnd) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = probe(executable, ['snapshot']);
    await sleep(500);
    const compare = probe(executable, ['compare', before]);
    if (compare === 'foreground=True,cursor=True,clipboard=True') return before;
  }
  throw new Error('The desktop was not idle enough to isolate the product action');
}

function editToken(snapshot) {
  const match = /\[(\d+)\][^\n]*\bEdit\b[^\n]*token=(s[0-9a-f]+:\d+)/i.exec(snapshot || '');
  return match ? match[2] : '';
}

async function main() {
  assert.equal(fs.existsSync(source), true, 'desktop fixture source is missing');
  if (!driver || !fs.existsSync(driver))
    throw new Error('Cua Driver 0.73.7 was not found; set CAMELLIA_CUA_DRIVER');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-desktop-live-'));
  const executable = compile(root);
  const { child, hwnd } = await launchFixture(root, executable);
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: driver } }),
    log: message => console.log('CUA', message),
  });
  const active = { c: { id: 'desktop-live' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const result = { driver, hwnd };
  try {
    const before = await stableSetup(executable, hwnd);
    const state = probe(executable, ['state', hwnd]).split('|');
    assert.equal(state[2], 'False', 'the fixture window is restored');
    result.fixtureForeground = state[3] === 'True';
    result.foregroundAnchor = before.split('|').slice(0, 2).join('|');

    let startedAt = Date.now();
    const started = await computer.start(active, {
      run_token: 'token', title: 'Desktop background invariance',
      goal: 'Set a WinForms value without changing foreground, pointer or clipboard',
      target: { kind: 'desktop', pid: Number(state[1]) },
    });
    assert.equal(started.ok, true, started.error);
    result.startMs = Date.now() - startedAt;
    result.windowId = started.task.window_id || started.initial?.window_id;

    startedAt = Date.now();
    const observed = await computer.observe(active, {
      task_id: started.task_id, screenshot: false,
    });
    result.observeMs = Date.now() - startedAt;
    const token = editToken(observed.observation.text);
    if (!token) throw new Error('No Edit token in the desktop tree:\n' + observed.observation.text);

    let updated = null;
    let immediate = '';
    let delayed = '';
    let actionAttempts = 0;
    let lastValue = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      actionAttempts = attempt + 1;
      const actionBefore = await stableSetup(executable, hwnd);
      lastValue = 'background UIA ' + Date.now() + ' ' + attempt;
      startedAt = Date.now();
      updated = await computer.act(active, {
        task_id: started.task_id, action: 'set_value', element_token: token,
        value: lastValue,
      });
      result.actionMs = Date.now() - startedAt;
      immediate = probe(executable, ['compare', actionBefore]);
      await sleep(350);
      delayed = probe(executable, ['compare', actionBefore]);
      if (immediate === 'foreground=True,cursor=True,clipboard=True'
        && delayed === 'foreground=True,cursor=True,clipboard=True') break;
      await sleep(700);
    }
    assert.equal(updated.result.ok, true, updated.result.text);
    result.actionEffect = updated.result.structured?.effect || null;
    result.actionText = String(updated.result.text || '').slice(0, 300);
    result.foregroundCursorClipboard = { immediate, delayed };
    result.actionAttempts = actionAttempts;
    assert.equal(immediate, 'foreground=True,cursor=True,clipboard=True',
      'the action changed foreground, pointer or clipboard: ' + immediate);
    assert.equal(delayed, 'foreground=True,cursor=True,clipboard=True',
      'a delayed change followed the action: ' + delayed);

    const after = await computer.observe(active, { task_id: started.task_id, screenshot: false });
    result.readback = String(after.observation.text).includes(lastValue);
    assert.equal(result.readback, true,
      'the new value is absent from a fresh tree: ' + after.observation.text.slice(0, 400));

    const typeSecret = 'audit-desktop-secret-' + Date.now();
    const typeBefore = await stableSetup(executable, hwnd);
    const typeToken = editToken(after.observation.text);
    if (!typeToken) throw new Error('No fresh Edit token after set_value:\n'
      + after.observation.text.slice(0, 2000));
    const typed = await computer.act(active, {
      task_id: started.task_id, action: 'type', element_token: typeToken, text: typeSecret,
    });
    assert.equal(typed.result.ok, true, typed.result.text);
    const typeImmediate = probe(executable, ['compare', typeBefore]);
    await sleep(350);
    const typeDelayed = probe(executable, ['compare', typeBefore]);
    assert.equal(typeImmediate, 'foreground=True,cursor=True,clipboard=True',
      'desktop typing changed foreground, pointer or clipboard: ' + typeImmediate);
    assert.equal(typeDelayed, 'foreground=True,cursor=True,clipboard=True',
      'a delayed change followed desktop typing: ' + typeDelayed);
    result.typeInvariance = { immediate: typeImmediate, delayed: typeDelayed };

    probe(executable, ['minimize', hwnd]);
    await sleep(500);
    const minimized = probe(executable, ['state', hwnd]).split('|');
    assert.equal(minimized[2], 'True', 'the fixture is minimized');
    await assert.rejects(() => computer.observe(active, {
      task_id: started.task_id, screenshot: false,
    }), /minimized/i);
    await assert.rejects(() => computer.act(active, {
      task_id: started.task_id, action: 'set_value', element_token: token,
      value: 'must not land while minimized',
    }), /minimized/i);
    result.minimizedRefusal = true;

    probe(executable, ['restore', hwnd]);
    await sleep(300);
    const restored = probe(executable, ['state', hwnd]).split('|');
    assert.equal(restored[2], 'False', 'the fixture is restored');
    const restoredTree = await computer.observe(active, { task_id: started.task_id, screenshot: false });
    assert.equal(String(restoredTree.observation.text).includes('must not land while minimized'), false,
      'the refused minimized action never reached the window');

    const finished = await computer.finish(active, {
      task_id: started.task_id, outcome: 'completed', summary: 'Desktop invariance verified',
    });
    assert.equal(finished.status, 'completed');
    const auditRaw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
    assert.equal(auditRaw.includes(typeSecret), false, 'the persistent audit leaked typed text');
    assert.equal(auditRaw.includes(lastValue), false, 'the persistent audit leaked a set value');
    const auditRows = auditRaw.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(auditRows.every(row => !Object.hasOwn(row, 'error')), true);
    assert.equal(auditRows.some(row => row.action === 'type' && row.result === 'ok'), true);
    result.auditPrivacy = { typedValueLeaked: false, setValueLeaked: false, rows: auditRows.length };
    result.ok = true;
    console.log('DESKTOP_LIVE_RESULT ' + JSON.stringify(result));
  } finally {
    await computer.close();
    try { child.kill(); } catch { /* The fixture may already have exited. */ }
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
