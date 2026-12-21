'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { removeTree } = require('./test-fs.cjs');

function createFixtureServer() {
  return http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html><title>App project fixture</title><main>
      <label>Note <input id="note"></label>
      <button id="increment" data-testid="increment" onclick="document.querySelector('#count').textContent = Number(document.querySelector('#count').textContent) + 1">Increment</button>
      <output id="count">0</output></main>`);
  });
}

async function electronMain() {
  const electron = require('electron');
  const testElectron = require('./hidden-electron-windows.cjs')(electron);
  const { app, BrowserWindow } = testElectron;
  app.disableHardwareAcceleration();
  const root = process.env.CAMELLIA_PROJECT_APP_ROOT;
  assert.ok(root && path.basename(root).startsWith('camellia-project-app-'));
  app.setPath('appData', root);
  app.setPath('userData', path.join(root, 'app'));
  process.env.CAMELLIA_PROJECT_BROWSER_OFFSCREEN = '1';
  const sessionId = 'project-app-fixture';
  const shared = path.join(app.getPath('userData'), 'conversations');
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, sessionId + '.json'), JSON.stringify({
    id: sessionId, origin: 'codex', currentEngine: 'codex', title: 'Project app fixture', cwd: root,
    workspaceId: null, createdAt: Date.now(), updatedAt: Date.now(), seq: 1, segments: {}, handoffs: [],
  }));
  fs.writeFileSync(path.join(shared, sessionId + '.jsonl'), JSON.stringify({ role: 'user', seq: 1, text: 'Open the project preview' }) + '\n');
  const pageUrl = { current: '' };
  let server = null;
  if (process.env.CAMELLIA_PROJECT_FIXTURE_PORT) {
    pageUrl.current = 'http://127.0.0.1:' + process.env.CAMELLIA_PROJECT_FIXTURE_PORT + '/';
  } else {
    server = createFixtureServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    pageUrl.current = 'http://127.0.0.1:' + server.address().port + '/';
  }
  fs.appendFileSync(path.join(shared, sessionId + '.jsonl'), JSON.stringify({
    role: 'assistant', seq: 2, text: 'The local project is running at ' + pageUrl.current,
  }) + '\n');
  const localContents = [];
  app.on('web-contents-created', (_event, contents) => {
    localContents.push(contents);
  });
  require('../src/main/main.js');
  await app.whenReady();
  try {
    let hostWindow;
    const hostDeadline = Date.now() + 60000;
    while (Date.now() < hostDeadline) {
      for (const window of BrowserWindow.getAllWindows()) {
        if (await window.webContents.executeJavaScript('typeof dshDesktop !== "undefined" && typeof dshDesktop.conversationSwitch === "function"').catch(() => false)) {
          hostWindow = window;
          break;
        }
      }
      if (hostWindow) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(hostWindow, 'a Camellia window accepted conversation navigation');
    const navigation = await hostWindow.webContents.executeJavaScript(`window.dshDesktop.conversationSwitch({
      engine:'codex', sessionId:${JSON.stringify(sessionId)}, navigate:true
    })`);
    assert.equal(navigation.ok, true, navigation.error);
    let mainWindow;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      mainWindow = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().includes('chat/workbench.html'));
      if (mainWindow && await mainWindow.webContents.executeJavaScript('typeof uiReady !== "undefined" && uiReady && !loadingSession').catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(mainWindow, 'the real workbench opened');
    const discovered = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('discover', {
      sessionId:${JSON.stringify(sessionId)}
    })`);
    assert.equal(discovered.ok, true, discovered.error);
    const expectedUrl = pageUrl.current;
    assert.ok(discovered.state.discovery.candidates.some(candidate => candidate.url === expectedUrl),
      'the production discovery lists the local fixture');
    const opened = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('open', {
      sessionId:${JSON.stringify(sessionId)}, workspaceId:null, url:${JSON.stringify(pageUrl.current)}
    })`);
    assert.equal(opened.ok, true, opened.error);
    let contents;
    const pageDeadline = Date.now() + 15000;
    while (Date.now() < pageDeadline) {
      contents = localContents.find(item => !item.isDestroyed() && item.getURL() === pageUrl.current);
      if (contents) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(contents, 'the real project WebContentsView loaded the local app');
    await contents.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const check = () => {
        if (document.querySelector('#note') && document.querySelector('#increment')) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('project DOM did not appear'));
        setTimeout(check, 50);
      };
      check();
    })`);
    await contents.executeJavaScript('document.querySelector("#note").value = "shared-state"');
    const annotationMode = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('annotation-mode', {
      sessionId:${JSON.stringify(sessionId)}, pageId:${JSON.stringify(opened.pageId)}, enabled:true, type:'element'
    })`);
    assert.equal(annotationMode.ok, true, annotationMode.error);
    await contents.executeJavaScript(`(() => {
      const rect = document.querySelector('#increment').getBoundingClientRect();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      document.dispatchEvent(new PointerEvent('pointerdown', {clientX:x,clientY:y,button:0,bubbles:true,cancelable:true}));
      document.dispatchEvent(new PointerEvent('pointerup', {clientX:x,clientY:y,button:0,bubbles:true,cancelable:true}));
    })()`);
    await mainWindow.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const check = () => {
        const editor = document.querySelector('#projectAnnotationEditor');
        if (editor && !editor.hidden) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('annotation editor did not open'));
        setTimeout(check, 50);
      };
      check();
    })`);
    await mainWindow.webContents.executeJavaScript(`(() => {
      const editor = document.querySelector('#projectAnnotationEditor');
      editor.querySelector('#projectAnnotationComment').value = 'Fix the application fixture';
      editor.querySelector('#projectAnnotationFontSize').value = '14px';
      editor.requestSubmit();
    })()`);
    let state;
    const annotationDeadline = Date.now() + 15000;
    while (Date.now() < annotationDeadline) {
      state = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('state', {
        sessionId:${JSON.stringify(sessionId)}
      })`);
      if (state.state.annotations[0]?.screenshot) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(state.state.annotations.length, 1, JSON.stringify(state));
    assert.equal(state.state.annotations[0].comment, 'Fix the application fixture');
    assert.equal(state.state.annotations[0].locator.testId, 'increment');
    assert.ok(fs.existsSync(state.state.annotations[0].screenshot));
    await mainWindow.webContents.executeJavaScript('document.querySelector("#projectAnnotationsSend").click()');
    const composer = await mainWindow.webContents.executeJavaScript(`({
      text:document.querySelector('#input').value,
      chips:document.querySelectorAll('.attachment-ref-chip').length
    })`);
    assert.match(composer.text, /Fix the application fixture/);
    assert.ok(composer.chips >= 1);
    const firstFile = path.join(root, 'first.md');
    const secondFile = path.join(root, 'second.md');
    fs.writeFileSync(firstFile, '# First preview\n');
    fs.writeFileSync(secondFile, '# Second preview\n');
    await mainWindow.webContents.executeJavaScript(`window.CamelliaProjectPreview.openFile(${JSON.stringify(firstFile)})`);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelectorAll('.workspace-tab[data-kind=\"file\"]').length"), 1);
    await mainWindow.webContents.executeJavaScript(`window.CamelliaProjectPreview.openFile(${JSON.stringify(secondFile)})`);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelectorAll('.workspace-tab[data-kind=\"file\"]').length"), 2);
    await mainWindow.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll('.workspace-tab[data-kind="file"]')];
      tabs.find(tab => tab.dataset.id === ${JSON.stringify(firstFile)}).querySelector('.workspace-tab-label').click();
    })()`);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelector('#fileViewerTitle').textContent"), 'first.md');
    await mainWindow.webContents.executeJavaScript("document.querySelector('.workspace-tab[data-kind=\"project\"] .workspace-tab-label').click()");
    await mainWindow.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => {
        if (document.querySelector('#fileViewer').hidden) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('file viewer did not hide'));
        setTimeout(check, 25);
      };
      check();
    })`);
    const projectSwitch = await mainWindow.webContents.executeJavaScript(`({
      hidden:document.querySelector('#fileViewer').hidden,
      active:window.CamelliaProjectPreview.__test.getActivePreview()
    })`);
    assert.equal(projectSwitch.hidden, true, JSON.stringify(projectSwitch));
    await mainWindow.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll('.workspace-tab[data-kind="file"]')];
      tabs.find(tab => tab.dataset.id === ${JSON.stringify(firstFile)}).querySelector('.workspace-tab-label').click();
    })()`);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelector('#fileViewer').hidden"), false);
    await mainWindow.webContents.executeJavaScript(`(() => {
      const tabs = [...document.querySelectorAll('.workspace-tab[data-kind="file"]')];
      tabs.find(tab => tab.dataset.id === ${JSON.stringify(secondFile)}).querySelector('.workspace-tab-close').click();
    })()`);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelectorAll('.workspace-tab[data-kind=\"file\"]').length"), 1);
    await mainWindow.webContents.executeJavaScript('window.CamelliaProjectPreview.openNewTab()');
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelector('#projectBrowserHome').hidden"), false);
    await mainWindow.webContents.executeJavaScript(`(() => {
      document.querySelector('#projectHomeBrowser').click();
      document.querySelector('#projectHomeBrowserUrl').value = ${JSON.stringify(pageUrl.current + '?browser=1')};
      document.querySelector('#projectHomeBrowserForm').requestSubmit();
    })()`);
    let browserContents;
    const browserDeadline = Date.now() + 15000;
    while (Date.now() < browserDeadline) {
      browserContents = localContents.find(item => !item.isDestroyed() && item.getURL() === pageUrl.current + '?browser=1');
      if (browserContents) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(browserContents, 'the new-tab action created a real browser WebContentsView');
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelector('#projectBrowserTools').hidden"), true);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelectorAll('.workspace-tab[data-kind=\"browser\"]').length"), 1);
    await mainWindow.webContents.executeJavaScript(`window.CamelliaProjectPreview.selectProjectTab(${JSON.stringify(opened.pageId)})`);
    assert.equal(await mainWindow.webContents.executeJavaScript("document.querySelector('#projectBrowserTools').hidden"), false);
    await mainWindow.webContents.executeJavaScript(`(() => {
      const select = document.querySelector('#projectBrowserViewport');
      select.value = '390x844';
      select.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(await contents.executeJavaScript('innerWidth'), 390);
    assert.equal(await contents.executeJavaScript('document.querySelector("#note").value'), 'shared-state');
    const chartFile = path.join(root, 'agent-chart.svg');
    fs.writeFileSync(chartFile, '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="steelblue"/></svg>');
    await mainWindow.webContents.executeJavaScript(`(() => {
      const image = document.createElement('img');
      image.className = 'chat-inline-image';
      image.dataset.chatFile = ${JSON.stringify(chartFile)};
      image.alt = 'Agent chart';
      image.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="steelblue"/></svg>');
      const host = document.querySelector('#chat .md');
      if (host) host.append(image);
      else {
        const bubble = document.createElement('div'); bubble.className = 'bubble md'; bubble.append(image);
        document.querySelector('#chat').append(bubble);
      }
      image.click();
    })()`);
    let mediaReady = false;
    const mediaDeadline = Date.now() + 10000;
    while (Date.now() < mediaDeadline) {
      mediaReady = await mainWindow.webContents.executeJavaScript("!document.querySelector('#fileViewer').hidden && Boolean(document.querySelector('#fileViewerBody img'))");
      if (mediaReady) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(mediaReady, 'chat image did not open a real file preview');
    const mediaPreview = await mainWindow.webContents.executeJavaScript(`(() => {
      const panel = document.querySelector('#projectBrowserPanel').getBoundingClientRect();
      const app = document.querySelector('.app').getBoundingClientRect();
      return {launcherHidden:document.querySelector('#projectLauncher').hidden,
        fileTabs:document.querySelectorAll('.workspace-tab[data-kind="file"]').length,
        fullHeight:Math.abs(panel.height - app.height) <= 1};
    })()`);
    assert.deepEqual(mediaPreview, { launcherHidden: true, fileTabs: 2, fullHeight: true });
    await mainWindow.webContents.executeJavaScript(`window.CamelliaProjectPreview.selectProjectTab(${JSON.stringify(opened.pageId)})`);
    assert.equal(await contents.executeJavaScript('document.querySelector("#note").value'), 'shared-state');
    console.log('APP_LIVE_RESULT ' + JSON.stringify({
      ok: true, pageOpened: true, annotationCreated: true, screenshot: true,
      composerAttachments: composer.chips, browserTab: true, mediaClick: true, viewport: 390, sharedState: true,
    }));
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    app.quit();
  }
}

if (!process.versions.electron) {
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-project-app-'));
  fs.mkdirSync(path.join(root, 'app'));
  const env = { ...process.env, CAMELLIA_PROJECT_APP_ROOT: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require('electron'), [__filename], { env, stdio: 'inherit', windowsHide: true });
  const timer = setTimeout(() => {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGKILL');
  }, 120000);
  child.once('error', error => {
    clearTimeout(timer);
    console.error(error);
    removeTree(root);
    process.exitCode = 1;
  });
  child.once('exit', code => {
    clearTimeout(timer);
    removeTree(root);
    process.exitCode = code ?? 1;
  });
} else {
  electronMain().catch(error => {
    console.error(error.stack || error.message);
    require('electron').app.exit(1);
  });
}
