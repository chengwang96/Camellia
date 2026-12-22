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
  const stopPageUrl = process.env.CAMELLIA_PROJECT_STOP_FIXTURE_PORT
    ? 'http://127.0.0.1:' + process.env.CAMELLIA_PROJECT_STOP_FIXTURE_PORT + '/' : '';
  let server = null;
  if (process.env.CAMELLIA_PROJECT_FIXTURE_PORT) {
    pageUrl.current = 'http://127.0.0.1:' + process.env.CAMELLIA_PROJECT_FIXTURE_PORT + '/';
  } else {
    server = createFixtureServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    pageUrl.current = 'http://127.0.0.1:' + server.address().port + '/';
  }
  fs.appendFileSync(path.join(shared, sessionId + '.jsonl'), JSON.stringify({
    role: 'assistant', seq: 2, text: 'The local project is running at ' + pageUrl.current
      + (stopPageUrl ? ' and the temporary stop fixture is at ' + stopPageUrl : ''),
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
    let projectStopped = false;
    let projectRestarted = false;
    if (stopPageUrl) {
      const stopCandidate = discovered.state.discovery.candidates.find(candidate => candidate.url === stopPageUrl);
      assert.ok(stopCandidate, 'the production discovery lists the independent stop fixture');
      const readState = () => mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('state', {
        sessionId:${JSON.stringify(sessionId)}
      })`);
      const reachable = () => new Promise(resolve => {
        const request = http.get(stopPageUrl, { timeout: 500 }, response => { response.resume(); resolve(true); });
        request.on('timeout', () => request.destroy());
        request.on('error', () => resolve(false));
      });
      await mainWindow.webContents.executeJavaScript('window.CamelliaProjectPreview.showLauncher()');
      const buttonDisabled = await mainWindow.webContents.executeJavaScript(`(() => {
        const item = document.querySelector('#projectLauncherList [data-project-url=${JSON.stringify(stopPageUrl)}]');
        const button = item?.querySelector('.project-discovery-stop');
        if (!button) throw new Error('the running project stop button did not render');
        button.click();
        return button.disabled;
      })()`);
      assert.equal(buttonDisabled, true);
      let remembered = null;
      const stopDeadline = Date.now() + 15000;
      while (Date.now() < stopDeadline) {
        const current = await readState();
        remembered = current.state.discovery.candidates.find(candidate => candidate.remembered
          && candidate.url === stopPageUrl && candidate.runtimeState === 'stopped') || null;
        if (remembered && !await reachable()) { projectStopped = true; break; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(projectStopped, true, 'the real stop button closed the project and retained a stopped card');
      assert.equal(remembered.restartFile, undefined);
      assert.equal(remembered.restartArgs, undefined);
      await mainWindow.webContents.executeJavaScript('window.CamelliaProjectPreview.refresh()');
      const startDisabled = await mainWindow.webContents.executeJavaScript(`(() => {
        const item = document.querySelector('#projectLauncherList [data-project-url=${JSON.stringify(stopPageUrl)}]');
        const button = item?.querySelector('.project-discovery-start');
        if (!button) throw new Error('the stopped project start button did not render');
        button.click();
        return button.disabled;
      })()`);
      assert.equal(startDisabled, true);
      let restartedCandidate = null;
      let restartState = null;
      try {
        const restartDeadline = Date.now() + 15000;
        while (Date.now() < restartDeadline) {
          const current = await readState();
          restartState = current;
          restartedCandidate = current.state.discovery.candidates.find(candidate => candidate.url === stopPageUrl
            && candidate.runtimeState === 'running') || null;
          if (restartedCandidate && await reachable()) { projectRestarted = true; break; }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        assert.equal(projectRestarted, true, 'the retained project card restarted the real listener: '
          + JSON.stringify(restartState?.state.discovery || {}));
      } finally {
        const current = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('discover', {
          sessionId:${JSON.stringify(sessionId)}
        })`);
        const active = current.state.discovery.candidates.find(candidate => candidate.url === stopPageUrl
          && candidate.runtimeState === 'running');
        if (active) {
          const cleanup = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('stop-project', {
            sessionId:${JSON.stringify(sessionId)}, candidateId:${JSON.stringify(active.id)}
          })`);
          assert.equal(cleanup.ok, true, cleanup.error);
        }
      }
      await mainWindow.webContents.executeJavaScript('window.CamelliaProjectPreview.hideLauncher()');
    }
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
    await contents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true, cancelable:true}))");
    let annotationCancelled = false;
    const cancelDeadline = Date.now() + 5000;
    while (Date.now() < cancelDeadline) {
      annotationCancelled = await mainWindow.webContents.executeJavaScript("!document.querySelector('#projectBrowserPanel').hidden && !document.querySelector('#projectBrowserAnnotateElement').classList.contains('is-active')");
      if (annotationCancelled) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(annotationCancelled, true, 'Escape exits native annotation without closing the workspace');
    const restartAnnotation = await mainWindow.webContents.executeJavaScript(`window.dshDesktop.projectBrowserCommand('annotation-mode', {
      sessionId:${JSON.stringify(sessionId)}, pageId:${JSON.stringify(opened.pageId)}, enabled:true, type:'element'
    })`);
    assert.equal(restartAnnotation.ok, true, restartAnnotation.error);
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
      document.querySelector('#projectBrowserViewport').click();
      document.querySelector('.action-menu [data-viewport="390x844"]').click();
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
      projectStopped, projectRestarted,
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
  let stopChild = null;
  const cleanStopFixture = () => {
    if (stopChild && stopChild.exitCode === null && stopChild.signalCode === null) stopChild.kill();
  };
  (async () => {
    const server = createFixtureServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const reservation = require('node:net').createServer();
    await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const stopPort = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const stopScript = path.join(root, 'stop-fixture.cjs');
    fs.writeFileSync(stopScript, `
      const http = require('node:http');
      const server = http.createServer((_request, response) => {
        response.writeHead(200, {'content-type':'text/html'});
        response.end('<!doctype html><title>Stop fixture</title><p>Stop me</p>');
      });
      server.listen(Number(process.argv[2]), '127.0.0.1', () => console.log(server.address().port));
    `);
    stopChild = spawn(process.execPath, [stopScript, String(stopPort)], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const reportedStopPort = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('stop fixture did not report its port')), 10000);
      stopChild.stdout.setEncoding('utf8');
      stopChild.stdout.on('data', chunk => {
        output += chunk;
        const port = Number(output.trim());
        if (Number.isInteger(port) && port > 0) { clearTimeout(timer); resolve(port); }
      });
      stopChild.once('error', error => { clearTimeout(timer); reject(error); });
      stopChild.once('exit', code => { clearTimeout(timer); reject(new Error('stop fixture exited early: ' + code)); });
    });
    assert.equal(reportedStopPort, stopPort);
    const env = { ...process.env, CAMELLIA_PROJECT_APP_ROOT: root,
      CAMELLIA_PROJECT_FIXTURE_PORT: String(server.address().port),
      CAMELLIA_PROJECT_STOP_FIXTURE_PORT: String(stopPort) };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require('electron'), [__filename], { env, stdio: 'inherit', windowsHide: true });
    const timer = setTimeout(() => {
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, 120000);
    let finished = false;
    const finish = (code, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cleanStopFixture();
      if (error) console.error(error);
      server.close(() => { removeTree(root); process.exitCode = code; });
    };
    child.once('error', error => finish(1, error));
    child.once('exit', code => finish(code ?? 1));
  })().catch(error => {
    console.error(error.stack || error.message);
    cleanStopFixture();
    removeTree(root);
    process.exitCode = 1;
  });
} else {
  electronMain().catch(error => {
    console.error(error.stack || error.message);
    require('electron').app.exit(1);
  });
}
