'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

if (!process.versions.electron) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = require('node:child_process').spawn(require('electron'), [__filename], {
    env, stdio: 'inherit', windowsHide: true,
  });
  child.once('error', error => {
    console.error(error);
    process.exitCode = 1;
  });
  child.once('exit', code => {
    process.exitCode = code ?? 1;
  });
} else {
  const electron = require('electron');
  const testElectron = require('./hidden-electron-windows.cjs')(electron);
  const { app, BrowserWindow, WebContentsView, session, shell, ipcMain } = testElectron;
  app.disableHardwareAcceleration();
  const { createProjectBrowser } = require('../src/main/project-browser');
  const { createComputerUse } = require('../src/engines/computer-use');
  const { removeTree } = require('./test-fs.cjs');

  const page = `<!doctype html><title>Project browser fixture</title>
    <main><h1>Shared project fixture</h1>
      <label>Note <input id="note" autocomplete="off"></label>
      <label>Password <input id="password" type="password" autocomplete="off"></label>
      <label>Upload <input id="upload" type="file"></label>
      <button id="increment" data-testid="increment" onclick="document.querySelector('#count').textContent = Number(document.querySelector('#count').textContent) + 1">Increment</button>
      <output id="count">0</output>
      <a id="other" href="/other">Other local origin</a>
    </main>`;

  const first = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(request.url === '/other' ? '<!doctype html><title>Other fixture</title><h1>Other local origin</h1>' : page);
  });
  const second = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end('<!doctype html><title>Second origin</title><h1>Second local origin</h1>');
  });

  function listen(server) {
    return new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  }

  function close(server) {
    return new Promise(resolve => server.close(resolve));
  }

  function uid(observation, selector) {
    const index = (observation.elements || []).findIndex(row => row.cssPath?.includes(selector));
    if (index < 0) return '';
    return String(observation.snapshot || '').split('\n')[index]?.match(/^uid=(\S+)/)?.[1] || '';
  }

  async function waitConfirmation(computer, sessionId, kind, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const task = computer.view(sessionId);
      if (task?.confirmation?.kind === kind) return task;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Timed out waiting for ' + kind + ' confirmation');
  }

  app.whenReady().then(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-project-live-'));
    const window = new BrowserWindow({
      show: false, width: 1440, height: 900,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    let manager;
    let computer;
    try {
      await Promise.all([listen(first), listen(second)]);
      const firstUrl = 'http://127.0.0.1:' + first.address().port + '/';
      const secondUrl = 'http://127.0.0.1:' + second.address().port + '/';
      manager = createProjectBrowser({
        app, WebContentsView, session, shell, ipcMain,
        getWindow: () => window,
        dataDir: root, offscreen: true,
      });
      computer = createComputerUse({
        dataDir: root, projectBrowser: manager,
        loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
      });
      const active = { c: { id: 'live-project', workspaceId: 'live-workspace' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
      await manager.command('open', { sessionId: active.c.id, workspaceId: active.c.workspaceId, url: firstUrl });
      await manager.command('bounds', {
        sessionId: active.c.id, bounds: { x: 0, y: 0, width: 1200, height: 800 },
      });
      const started = await computer.start(active, {
        run_token: 'token', goal: 'Verify the real shared project browser',
        target: { kind: 'web', surface: 'project', url: firstUrl },
      });
      assert.equal(started.ok, true, started.error);
      const observed = await computer.observe(active, { task_id: started.task_id, screenshot: false });
      const noteUid = uid(observed.observation, '#note');
      let incrementUid = uid(observed.observation, '#increment');
      const passwordUid = uid(observed.observation, '#password');
      assert.ok(noteUid, observed.observation.snapshot);
      assert.ok(incrementUid, observed.observation.snapshot);
      assert.ok(passwordUid, observed.observation.snapshot);
      const secret = 'project-live-' + Date.now();
      await computer.act(active, { task_id: started.task_id, action: 'fill', uid: noteUid, value: secret });
      await computer.act(active, { task_id: started.task_id, action: 'fill', uid: passwordUid, value: 'never-expose-this-value' });
      const afterFill = await computer.observe(active, { task_id: started.task_id, screenshot: false });
      assert.equal(afterFill.observation.elements.find(row => row.cssPath?.includes('#note'))?.value, secret);
      assert.equal(JSON.stringify(afterFill.observation).includes('never-expose-this-value'), false);
      incrementUid = uid(afterFill.observation, '#increment');
      await computer.act(active, { task_id: started.task_id, action: 'click', uid: incrementUid });
      const tab = manager.__tabs.get(started.initial.pageId);
      const clickState = await tab.driver.evaluate(`
        const button = document.querySelector('#increment');
        const rect = button.getBoundingClientRect();
        return { count: document.querySelector('#count').textContent,
          hit: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.outerHTML,
          width: innerWidth, height: innerHeight };
      `);
      assert.equal(clickState.count, '1', JSON.stringify(clickState));
      const screenshot = await computer.act(active, { task_id: started.task_id, action: 'screenshot' });
      assert.ok(Buffer.from(screenshot.images[0].data, 'base64').length > 1000);

      const uploadObserved = await computer.observe(active, { task_id: started.task_id, screenshot: false });
      const uploadUid = uid(uploadObserved.observation, '#upload');
      assert.ok(uploadUid, uploadObserved.observation.snapshot);
      const source = path.join(root, 'upload.txt');
      fs.writeFileSync(source, 'approved upload');
      const uploading = computer.act(active, {
        task_id: started.task_id, action: 'upload', uid: uploadUid, file_paths: [source],
      });
      const confirmation = await waitConfirmation(computer, active.c.id, 'upload');
      await computer.confirm(active.c.id, started.task_id, confirmation.confirmation.id, true);
      const uploaded = await uploading;
      assert.equal(uploaded.result.ok, true, uploaded.result.text);
      assert.equal(await tab.driver.evaluate('return document.querySelector("#upload").files[0]?.name || ""'), 'upload.txt');

      const rect = await tab.driver.evaluate(`
        const rect = document.querySelector('#increment').getBoundingClientRect();
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      `);
      const element = await manager.command('annotation-create', {
        sessionId: active.c.id, pageId: tab.pageId, type: 'element', url: firstUrl,
        comment: 'Verify this element annotation', rect,
        locator: { testId: 'increment', role: 'button', name: 'Increment', cssPath: '#increment', text: 'Increment', tag: 'button' },
        viewport: { width: 1440, height: 900, dpr: 1, scrollX: 0, scrollY: 0 },
        style: { before: {}, after: {} },
      });
      const region = await manager.command('annotation-create', {
        sessionId: active.c.id, pageId: tab.pageId, type: 'region', url: firstUrl,
        comment: 'Verify this region annotation', rect: { x: 0, y: 0, width: 120, height: 100 },
        locator: {}, viewport: { width: 1440, height: 900, dpr: 1, scrollX: 0, scrollY: 0 },
        style: { before: {}, after: {} },
      });
      assert.ok(fs.existsSync(element.annotation.screenshot));
      assert.ok(fs.existsSync(region.annotation.screenshot));
      const sent = await manager.command('annotations-send', {
        sessionId: active.c.id, annotationIds: [element.annotation.id, region.annotation.id],
      });
      assert.equal(sent.attachments.length, 2);
      const finished = await computer.finish(active, {
        task_id: started.task_id, outcome: 'completed', summary: 'Shared tab verified',
        annotation_results: [
          { id: element.annotation.id, status: 'resolved', note: 'Element verified' },
          { id: region.annotation.id, status: 'resolved', note: 'Region verified' },
        ],
      });
      assert.equal(finished.status, 'completed');
      assert.equal(manager.annotations.list(active.c.id).every(row => row.status === 'resolved'), true);
      assert.equal(await tab.driver.evaluate('return document.querySelector("#note").value'), secret);

      const resized = await manager.command('viewport', {
        sessionId: active.c.id, pageId: tab.pageId, viewport: { width: 390, height: 844 },
      });
      assert.equal(resized.ok, true, resized.error);
      assert.equal((await tab.driver.documentInfo()).width, 390);
      assert.equal((await tab.driver.documentInfo()).height, 844);

      const nextActive = { ...active, facade: { gen: 2 } };
      const next = await computer.start(nextActive, {
        run_token: 'token', goal: 'Verify takeover and cross-origin approval',
        target: { kind: 'web', surface: 'project', page_id: tab.pageId },
      });
      assert.equal(next.ok, true, next.error);
      const navigating = computer.act(nextActive, {
        task_id: next.task_id, action: 'navigate', url: secondUrl,
      });
      const origin = await waitConfirmation(computer, active.c.id, 'origin');
      await computer.confirm(active.c.id, next.task_id, origin.confirmation.id, true);
      await navigating;
      const stopped = await computer.takeOver(active.c.id, next.task_id);
      assert.equal(stopped.takenOver, true);
      await assert.rejects(computer.act(nextActive, { task_id: next.task_id, action: 'click', uid: incrementUid }));
      assert.equal(manager.__tabs.has(tab.pageId), true);

      console.log('LIVE_RESULT ' + JSON.stringify({
        ok: true,
        sharedValuePreserved: true,
        passwordMasked: true,
        uploadApproved: true,
        annotations: manager.annotations.list(active.c.id).map(row => row.status),
        viewport: await tab.driver.documentInfo(),
        takeoverPreservedTab: true,
        originApproved: true,
      }));
    } finally {
      if (computer) await computer.close();
      if (manager) await manager.dispose();
      window.destroy();
      await Promise.all([close(first), close(second)]);
      removeTree(root);
      app.quit();
    }
  }).catch(error => {
    console.error(error.stack || error.message);
    app.exit(1);
  });
}
