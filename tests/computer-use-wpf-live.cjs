'use strict';

// Live WPF UIA path. This is a second native control class beside the
// WinForms fixture, so the desktop evidence is not tied to one provider.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createComputerUse, __test } = require('../src/engines/computer-use');

const appRoot = process.env.APPDATA ? path.join(process.env.APPDATA, 'camellia') : '';
const driver = process.env.CAMELLIA_CUA_DRIVER
  || (appRoot ? __test.managedCuaExecutable(appRoot) : '');
const csc = process.env.CAMELLIA_CSC || 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const wpfRefs = {
  framework: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\PresentationFramework.dll',
  core: 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\WPF\\PresentationCore.dll',
  base: 'C:\\Windows\\Microsoft.NET\\assembly\\GAC_MSIL\\WindowsBase\\v4.0_4.0.0.0__31bf3856ad364e35\\WindowsBase.dll',
  xaml: 'C:\\Windows\\Microsoft.NET\\assembly\\GAC_MSIL\\System.Xaml\\v4.0_4.0.0.0__b77a5c561934e089\\System.Xaml.dll',
};

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function compile(root) {
  assert.equal(fs.existsSync(csc), true, 'csc.exe was not found');
  for (const ref of Object.values(wpfRefs)) assert.equal(fs.existsSync(ref), true, 'missing WPF reference ' + ref);
  const wpf = path.join(root, 'wpf-fixture.exe');
  const probe = path.join(root, 'desktop-probe.exe');
  execFileSync(csc, ['/nologo', '/target:exe', '/out:' + wpf,
    '/r:' + wpfRefs.framework, '/r:' + wpfRefs.core, '/r:' + wpfRefs.base, '/r:' + wpfRefs.xaml,
    path.join(__dirname, 'fixtures', 'computer-use-wpf.cs')],
  { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync(csc, ['/nologo', '/target:exe', '/out:' + probe,
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
    path.join(__dirname, 'fixtures', 'computer-use-desktop.cs')],
  { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return { wpf, probe };
}

function probe(executable, args) {
  return execFileSync(executable, args, { encoding: 'utf8', windowsHide: true }).trim();
}

async function launch(root, executable) {
  const output = path.join(root, 'wpf-hwnd.txt');
  const child = spawn(executable, [output], { cwd: root, windowsHide: true, stdio: 'ignore' });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (fs.existsSync(output)) {
      const text = fs.readFileSync(output, 'utf8').trim();
      if (/^\d+$/.test(text)) return { child, hwnd: text };
    }
    await sleep(50);
  }
  child.kill();
  throw new Error('The WPF fixture did not publish its window');
}

async function stableSetup(probeExe) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = probe(probeExe, ['snapshot']);
    await sleep(500);
    if (probe(probeExe, ['compare', before]) === 'foreground=True,cursor=True,clipboard=True')
      return before;
  }
  throw new Error('The desktop was not idle enough to isolate the WPF action');
}

function editToken(snapshot) {
  const match = /\[(\d+)\][^\n]*\b(?:Edit|Document)\b[^\n]*token=(s[0-9a-f]+:\d+)/i.exec(snapshot || '');
  return match ? match[2] : '';
}

async function main() {
  if (!driver || !fs.existsSync(driver))
    throw new Error('Cua Driver 0.73.7 was not found; set CAMELLIA_CUA_DRIVER');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-wpf-live-'));
  const built = compile(root);
  const { child, hwnd } = await launch(root, built.wpf);
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: driver } }),
    log: () => {},
  });
  const active = { c: { id: 'wpf-live' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const result = { driver, hwnd };
  try {
    const before = await stableSetup(built.probe);
    const state = probe(built.probe, ['state', hwnd]).split('|');
    result.fixtureForeground = state[3] === 'True';
    result.foregroundAnchor = before.split('|').slice(0, 2).join('|');
    const started = await computer.start(active, {
      run_token: 'token', title: 'WPF UIA probe',
      goal: 'Set a WPF TextBox value through the background UIA path',
      target: { kind: 'desktop', pid: Number(state[1]) },
    });
    assert.equal(started.ok, true, started.error);
    const observed = await computer.observe(active, { task_id: started.task_id, screenshot: false });
    const token = editToken(observed.observation.text);
    if (!token) {
      result.ok = false;
      result.blocked = 'The WPF TextBox did not expose an Edit or Document element token';
      result.snapshot = observed.observation.text.slice(0, 3000);
      console.log('WPF_LIVE_RESULT ' + JSON.stringify(result));
      return;
    }
    let set = null, immediate = '', delayed = '', value = '';
    let actionAttempts = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      actionAttempts = attempt + 1;
      const actionBefore = await stableSetup(built.probe);
      value = 'wpf-value-' + Date.now() + '-' + attempt;
      set = await computer.act(active, {
        task_id: started.task_id, action: 'set_value', element_token: token, value,
      });
      immediate = probe(built.probe, ['compare', actionBefore]);
      await sleep(350);
      delayed = probe(built.probe, ['compare', actionBefore]);
      if (set.result.ok && immediate === 'foreground=True,cursor=True,clipboard=True'
        && delayed === 'foreground=True,cursor=True,clipboard=True') break;
      await sleep(700);
    }
    const after = await computer.observe(active, { task_id: started.task_id, screenshot: false });
    result.actionOk = set.result.ok;
    result.actionEffect = set.result.structured?.effect || null;
    result.actionAttempts = actionAttempts;
    result.foregroundCursorClipboard = { immediate, delayed };
    result.readback = String(after.observation.text).includes(value);
    result.ok = set.result.ok && result.readback
      && immediate === 'foreground=True,cursor=True,clipboard=True'
      && delayed === 'foreground=True,cursor=True,clipboard=True';
    const auditRaw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
    result.auditLeak = auditRaw.includes(value);
    assert.equal(result.auditLeak, false, 'the WPF set value leaked into the audit');
    const finished = await computer.finish(active, {
      task_id: started.task_id, outcome: result.ok ? 'completed' : 'failed',
      summary: result.ok ? 'WPF background value verified' : 'WPF action did not satisfy the contract',
    });
    result.finishStatus = finished.status;
    console.log('WPF_LIVE_RESULT ' + JSON.stringify(result));
    if (!result.ok) process.exitCode = 2;
  } finally {
    await computer.close();
    try { child.kill(); } catch { /* already exited */ }
    await sleep(100);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
