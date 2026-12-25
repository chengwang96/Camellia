'use strict';
const { removeTree } = require('./test-fs.cjs');
// Real Electron main + preload + renderer, isolated storage, hidden windows.
// Verifies the Archived settings page: archived conversations from native
// engine histories and shared conversations are listed, restored and deleted.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');

async function main() {
  if (!process.versions.electron) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-archived-qa-'));
    try {
      const env = { ...process.env, ARCHIVED_QA_ROOT: root, DSH_HOME: path.join(root, 'dsh'), USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home') };
      delete env.ELECTRON_RUN_AS_NODE;
      const proc = spawn(require('electron'), [__filename], { env, windowsHide: true, stdio: 'pipe' });
      let stdout = '', stderr = '';
      proc.stdout.on('data', chunk => { stdout += chunk; });
      proc.stderr.on('data', chunk => { stderr += chunk; });
      const timeout = setTimeout(() => proc.kill(), 120000);
      const code = await new Promise((resolve, reject) => { proc.once('close', resolve); proc.once('error', reject); });
      clearTimeout(timeout);
      assert.equal(code, 0, stderr + '\n' + stdout);
      assert.match(stdout, /PASS: archived settings/);
      console.log(stdout.trim());
    } finally {
      assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      removeTree(root);
    }
    return;
  }

  const electron = require('./hidden-electron-windows.cjs')(require('electron'));
  const { app, BrowserWindow } = electron;
  const Module = require('node:module'), loadModule = Module._load;
  Module._load = function (id, ...args) {
    if (id === 'electron') return electron;
    return loadModule.call(this, id, ...args);
  };
  const root = process.env.ARCHIVED_QA_ROOT;
  const home = path.join(root, 'home');
  const userData = path.join(root, 'app');
  app.setPath('appData', root);
  app.setPath('userData', userData);
  app.disableHardwareAcceleration();
  const errors = [];
  app.on('web-contents-created', (_event, wc) => {
    wc.on('preload-error', (_event2, _file, error) => errors.push(error.message));
    wc.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  });

  // Seed one archived legacy Claude session and one archived shared conversation.
  const legacyId = 'legacy-archived-1';
  const projectDir = path.join(home, '.claude', 'projects', 'qa-project');
  fs.mkdirSync(projectDir, { recursive: true });
  const legacyFile = path.join(projectDir, legacyId + '.jsonl');
  fs.writeFileSync(legacyFile, JSON.stringify({ type: 'user', cwd: root, message: { role: 'user', content: 'Legacy archived chat' } }) + '\n');
  const sharedId = 'shared-archived-1';
  const conversationsDir = path.join(userData, 'conversations');
  fs.mkdirSync(conversationsDir, { recursive: true });
  const sharedJson = path.join(conversationsDir, sharedId + '.json');
  const sharedLog = path.join(conversationsDir, sharedId + '.jsonl');
  fs.writeFileSync(sharedJson, JSON.stringify({ id: sharedId, origin: 'kimi', currentEngine: 'kimi', title: 'Shared archived chat',
    cwd: root, workspaceId: null, createdAt: Date.now(), updatedAt: Date.now(), seq: 1, segments: {}, handoffs: [], engineSettings: {} }));
  fs.writeFileSync(sharedLog, JSON.stringify({ role: 'user', engine: 'kimi', text: 'hello', seq: 1, at: Date.now() }) + '\n');
  // Keep large shared histories loaded but unarchived until the bulk-delete
  // check, so startup indexing is outside the measured input-response window.
  const bulkIds = Array.from({ length: 22 }, (_, index) => 'bulk-archived-' + index);
  const bulkText = 'large saved message '.repeat(800);
  const bulkLog = Array.from({ length: 1200 }, (_, index) =>
    JSON.stringify({ role: index % 2 ? 'assistant' : 'user', text: bulkText, seq: index + 1 }) + '\n').join('');
  for (const [index, id] of bulkIds.entries()) {
    fs.writeFileSync(path.join(conversationsDir, id + '.json'), JSON.stringify({ id, origin: 'codex', currentEngine: 'codex',
      title: 'Bulk archived chat ' + index, cwd: root, workspaceId: null, createdAt: Date.now(), updatedAt: Date.now(),
      seq: index < 8 ? 1200 : 1, segments: {}, handoffs: [], engineSettings: {} }));
    fs.writeFileSync(path.join(conversationsDir, id + '.jsonl'), index < 8 ? bulkLog : '{"role":"user","text":"small chat","seq":1}\n');
  }
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'desktop-config.json'), JSON.stringify({
    firstRunComplete: true, mode: 'claude', dshHome: process.env.DSH_HOME, port: 0,
    claudeMeta: { archived: { [legacyId]: Date.now() } },
    sharedMeta: { archived: { [sharedId]: Date.now() } },
  }));

  require('../src/main/main');
  await app.whenReady();
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function wait(check, label) {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(150); }
    throw new Error('Timed out: ' + label + '\n' + errors.join('\n'));
  }
  const homeWindow = await wait(async () => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.webContents.isLoading() && await window.webContents.executeJavaScript("!!document.querySelector('#enterDsh')")) return window;
  }, 'home window');
  await homeWindow.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({ page: 'archived' })");
  const settings = await wait(async () => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.webContents.isLoading() && await window.webContents.executeJavaScript("!!document.querySelector('#archivedPage')")) return window;
  }, 'settings window');
  const run = js => settings.webContents.executeJavaScript(js);

  await wait(() => run("document.querySelectorAll('#archivedList .archived-row').length"), 'two archived rows');
  const rows = await run("[...document.querySelectorAll('#archivedList .archived-row')].map(r => r.querySelector('h2').textContent + '|' + r.querySelector('.hint').textContent)");
  assert.equal(rows.length, 2);
  assert.ok(rows.some(r => r.startsWith('Legacy archived chat|Claude Code')), JSON.stringify(rows));
  assert.ok(rows.some(r => r.startsWith('Shared archived chat|Kimi Code')), JSON.stringify(rows));
  assert.equal(await run(`(() => { const row = document.querySelector('#archivedList .archived-row'), actions = row.querySelector('.archived-actions');
    return row.getBoundingClientRect().right - actions.getBoundingClientRect().right < 40; })()`), true, 'action buttons stay at the right edge of the row');

  // Restore the legacy session: row disappears, transcript file kept.
  await run(`document.querySelector('[data-restore="claude:${legacyId}"]').click()`);
  await wait(async () => (await run("document.querySelectorAll('#archivedList .archived-row').length")) === 1, 'restore removes the row');
  assert.equal(fs.existsSync(legacyFile), true);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(userData, 'desktop-config.json'), 'utf8')).claudeMeta?.archived?.[legacyId]);

  // Delete the shared conversation through the confirmation dialog.
  await run(`document.querySelector('[data-delete="shared:${sharedId}"]').click()`);
  await wait(() => run("document.querySelector('#deleteArchivedDialog').open"), 'delete dialog opens');
  assert.equal(await run("document.querySelector('#deleteArchivedTitle').textContent"), 'Shared archived chat');
  await run("document.querySelector('#confirmDeleteArchived').click()");
  await wait(() => run("!!document.querySelector('#archivedList .archived-empty')"), 'empty state after delete');
  assert.equal(fs.existsSync(sharedJson), false);
  assert.equal(fs.existsSync(sharedLog), false);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(userData, 'desktop-config.json'), 'utf8')).sharedMeta?.archived?.[sharedId]);

  // A remote archive saves metadata and notifies the already-open settings page.
  // Keep the same window to verify that the event refreshes its list in place.
  assert.equal(await run("document.querySelector('#deleteAllArchived').disabled"), true, 'delete-all disabled when empty');
  const configFile = path.join(userData, 'desktop-config.json');
  const savedConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  savedConfig.claudeMeta.archived[legacyId] = Date.now();
  for (const id of bulkIds) savedConfig.sharedMeta.archived[id] = Date.now();
  fs.writeFileSync(configFile, JSON.stringify(savedConfig));
  settings.webContents.send('dsh:archived-changed', { source: 'claude', id: legacyId, action: 'archive' });
  await wait(async () => (await run("document.querySelectorAll('#archivedList .archived-row').length")) === 23, 're-archived rows appear');
  assert.equal(await run("document.querySelector('#deleteAllArchived').disabled"), false, 'delete-all enabled with rows');
  await run("document.querySelector('#deleteAllArchived').click()");
  await wait(() => run("document.querySelector('#deleteAllArchivedDialog').open"), 'delete-all dialog opens');
  assert.equal(await run("document.querySelector('#deleteAllArchivedCount').textContent"), 'All 23 archived conversations will be deleted.');
  let previousBeat = performance.now(), maxBeatGap = 0, beats = 0;
  const heartbeat = setInterval(() => {
    const now = performance.now(); maxBeatGap = Math.max(maxBeatGap, now - previousBeat); previousBeat = now; beats++;
  }, 5);
  const deletingState = await run(`(() => {
    document.querySelector('#confirmDeleteAllArchived').click();
    return {
      visible: !document.querySelector('#archivedDeleteActivity').hidden,
      disabled: document.querySelector('#deleteAllArchived').disabled,
      busy: document.querySelector('#archivedList').getAttribute('aria-busy'),
      progress: document.querySelector('#archivedDeleteStatus').textContent,
    };
  })()`);
  assert.deepEqual(deletingState, { visible: true, disabled: true, busy: 'true', progress: 'Deleting archived conversations: 0 of 23' });
  await wait(() => run("!!document.querySelector('#archivedList .archived-empty')"), 'empty state after delete-all');
  clearInterval(heartbeat);
  assert.ok(beats > 0, 'the main process must handle input during deletion');
  assert.ok(maxBeatGap < 100, 'bulk deletion stalled the main process for ' + maxBeatGap.toFixed(1) + ' ms');
  console.log('Bulk delete: 23 conversations, largest main-process heartbeat gap ' + maxBeatGap.toFixed(1) + ' ms');
  assert.equal(fs.existsSync(legacyFile), false);
  for (const id of bulkIds) for (const extension of ['.json', '.jsonl']) assert.equal(fs.existsSync(path.join(conversationsDir, id + extension)), false);
  assert.ok(!JSON.parse(fs.readFileSync(path.join(userData, 'desktop-config.json'), 'utf8')).claudeMeta?.archived?.[legacyId]);

  const attachmentDir = path.join(userData, 'clipboard-attachments');
  fs.mkdirSync(attachmentDir, { recursive: true });
  const orphanAttachment = path.join(attachmentDir, 'pasted-text-123-11111111-1111-4111-8111-111111111111.txt');
  const draftAttachment = path.join(attachmentDir, 'pasted-text-123-22222222-2222-4222-8222-222222222222.txt');
  const recentAttachment = path.join(attachmentDir, 'pasted-text-123-33333333-3333-4333-8333-333333333333.txt');
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  for (const file of [orphanAttachment, draftAttachment, recentAttachment]) {
    fs.writeFileSync(file, 'attachment data');
    if (file !== recentAttachment) fs.utimesSync(file, old, old);
  }
  await run(`localStorage.setItem('camellia-chat-draft:new:standalone', JSON.stringify({ attachments: [{path: ${JSON.stringify(draftAttachment)}}] }))`);
  await run("document.querySelector('[data-view=archived]').click()");
  assert.equal(await run("document.querySelector('#archivedPage').hidden"), false);
  assert.equal(await run("document.querySelector('#dataPage').hidden"), true);
  await run("document.querySelector('[data-view=data]').click()");
  assert.equal(await run("document.querySelector('#dataPage').hidden"), false);
  assert.equal(await run("document.querySelector('#archivedPage').hidden"), true);
  assert.equal(await run("document.querySelector('#pageTitle').textContent"), 'Data & backups');
  assert.equal(await run("document.querySelector('#storageStatus').textContent"), 'No scan yet.');
  assert.equal(await run("document.querySelector('#cleanStorage').disabled"), true);
  await run("document.querySelector('#scanStorage').click()");
  await wait(() => run("!document.querySelector('#scanStorage').disabled"), 'manual storage scan');
  assert.equal(await run("document.querySelectorAll('#storageFiles .storage-file').length"), 1);
  assert.ok(fs.existsSync(orphanAttachment));
  await run("document.querySelector('#cleanStorage').click()");
  assert.equal(await run("document.querySelector('#cleanStorageDialog').open"), true);
  await run("document.querySelector('#cleanStorageDialog').close()");
  assert.ok(fs.existsSync(orphanAttachment));
  await run("document.querySelector('#cleanStorage').click(); document.querySelector('#confirmCleanStorage').click()");
  await wait(() => run("!document.querySelector('#scanStorage').disabled"), 'manual storage cleanup');
  assert.match(await run("document.querySelector('#storageStatus').textContent"), /Removed 1 files/);
  assert.equal(fs.existsSync(orphanAttachment), false);
  assert.ok(fs.existsSync(draftAttachment)); assert.ok(fs.existsSync(recentAttachment));
  await run("window.CamelliaI18n.setLanguage('zh-CN')");
  assert.equal(await run("document.querySelector('#scanStorage').textContent"), '扫描可清理文件');
  await homeWindow.loadFile(path.join(__dirname, '../src/renderer/chat/workbench.html'), { query: { harness: 'claude' } });
  await wait(() => homeWindow.webContents.executeJavaScript('uiReady'), 'chat initialized');
  const queuedAttachment = path.join(attachmentDir, 'pasted-text-123-44444444-4444-4444-8444-444444444444.txt');
  fs.writeFileSync(queuedAttachment, 'queued attachment'); fs.utimesSync(queuedAttachment, old, old);
  await homeWindow.webContents.executeJavaScript(`messageQueue.push({ text: 'queued', attachments: [{ path: ${JSON.stringify(queuedAttachment)} }] })`);
  await run("document.querySelector('#scanStorage').click()");
  await wait(() => run("!document.querySelector('#scanStorage').disabled"), 'scan with live chat queue');
  assert.equal(await run("document.querySelector('#storageStatus').textContent"), '未发现可安全清理的文件。');
  assert.ok(fs.existsSync(queuedAttachment));
  await homeWindow.webContents.executeJavaScript('sending = true');
  const busyOrphan = path.join(conversationsDir, 'busy-orphan.jsonl');
  fs.writeFileSync(busyOrphan, '{}\n'); fs.utimesSync(busyOrphan, old, old);
  fs.writeFileSync(orphanAttachment, 'unused shared attachment'); fs.utimesSync(orphanAttachment, old, old);
  const busyScan = await run('window.dshDesktop.storageScan()');
  assert.equal(busyScan.ok, true);
  assert.equal(busyScan.active, true);
  assert.deepEqual(busyScan.candidates.map(entry => entry.path), [path.relative(userData, busyOrphan)]);
  const busyClean = await run(`window.dshDesktop.storageClean(${JSON.stringify(busyScan.token)})`);
  assert.equal(busyClean.ok, true);
  assert.equal(busyClean.files, 1);
  assert.equal(fs.existsSync(busyOrphan), false);
  for (const file of [queuedAttachment, draftAttachment, orphanAttachment]) assert.ok(fs.existsSync(file));
  await homeWindow.webContents.executeJavaScript('sending = false');
  const idleScan = await run('window.dshDesktop.storageScan()');
  assert.equal(idleScan.ok, true);
  assert.equal(idleScan.active, false);
  assert.deepEqual(idleScan.candidates.map(entry => entry.path), [path.relative(userData, orphanAttachment)]);
  await wait(() => run("!document.querySelector('#scanStorage').disabled && !!document.querySelector('#storageFiles .storage-file')"), 'idle IPC preview loaded in settings');
  await homeWindow.webContents.executeJavaScript('sending = true');
  await run("document.querySelector('#scanStorage').click()");
  await wait(() => run("!document.querySelector('#scanStorage').disabled"), 'scan during sending');
  assert.match(await run("document.querySelector('#storageSummary').textContent"), /对话正在运行/);
  await homeWindow.webContents.executeJavaScript('sending = true');
  const detachedJob = await run('window.dshDesktop.storageScanStart()');
  assert.equal(detachedJob.ok, true);
  assert.equal(detachedJob.result.state, 'running');
  await run("window.dshDesktop.closeSettingsWindow()");
  await wait(() => settings.isDestroyed(), 'settings closes during scan');
  await homeWindow.webContents.executeJavaScript('sending = false');
  // Closing Settings must not cancel the application-owned scan.
  const resumed = await homeWindow.webContents.executeJavaScript(`(async () => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const status = await window.dshDesktop.storageScanStatus();
      if (status.ok && status.result.state === 'complete') {
        const result = await window.dshDesktop.storageScanResult();
        return { ok: result.ok, candidates: result.candidates.map(entry => entry.path), active: result.active };
      }
      if (status.ok && ['cancelled', 'error', 'stopped'].includes(status.result.state)) return status;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return { ok: false, timeout: true };
  })()`);
  assert.equal(resumed.ok, true);
  assert.equal(resumed.active, true);
  assert.equal(resumed.candidates.length, 0);
  await homeWindow.webContents.executeJavaScript('sending = false');

  await homeWindow.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({ page: 'mobile' })");
  const settings2 = await wait(async () => {
    for (const window of BrowserWindow.getAllWindows()) if (!window.webContents.isLoading() && await window.webContents.executeJavaScript("!!document.querySelector('#mobilePage')")) return window;
  }, 'reopened settings window');
  const runSettings2 = js => settings2.webContents.executeJavaScript(js);
  await wait(() => runSettings2("!document.querySelector('#mobile-toggle').disabled"), 'embedded mobile access state');
  await runSettings2("window.CamelliaI18n.setLanguage('zh-CN')");
  await wait(() => runSettings2("document.querySelector('#mobile-status').textContent === '已关闭'"), 'Chinese mobile state');
  const mobileState = await runSettings2("window.dshDesktop.remoteControl('state')");
  assert.equal(mobileState.ok, true);
  assert.equal(mobileState.result.running, false);
  assert.equal(mobileState.result.address, null);
  assert.equal(await runSettings2("document.querySelector('#mobile-status').textContent"), '已关闭');
  assert.equal(await runSettings2("document.querySelector('#mobile-error').textContent"), '');
  assert.equal(await runSettings2("document.querySelector('#mobile-toggle').textContent"), '开启手机访问');
  assert.equal(await runSettings2("document.querySelector('#mobile-invite').disabled"), true);
  assert.equal(await runSettings2("document.querySelectorAll('#mobilePage input[type=checkbox]:not([role=switch])').length"), 0);
  assert.equal(await runSettings2("document.querySelector('#mobile-relayUse').getAttribute('role')"), 'switch');
  assert.equal(await runSettings2("document.querySelector('#mobile-openPanel').hidden"), true);
  assert.equal(BrowserWindow.getAllWindows().some(window => window.webContents.getURL().endsWith('/remote/remote.html')), false);

  assert.deepEqual(errors, []);
  console.log('PASS: archived settings and manual space cleanup; saved drafts, recent files and confirmation protected');
  app.exit(0);
}
main().catch(error => {
  console.error(error);
  if (process.versions.electron) require('electron').app.exit(1);
  else process.exitCode = 1;
});
