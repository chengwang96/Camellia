'use strict';
const { removeTree } = require('./test-fs.cjs');
// Real Electron main + preload + renderer, with isolated storage and hidden
// windows. No model requests, installed user credentials, or live CLI sessions.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');

async function main() {
  if (process.versions.electron) {
    const electron = require('electron');
    // Keep test windows hidden even when production code calls show()/focus().
    // Inputs below go directly to isolated webContents, never to the desktop.
    const testElectron = require('./hidden-electron-windows.cjs')(electron);
    const Module = require('node:module'), loadModule = Module._load;
    const antigravityModule = require('../src/engines/antigravity');
    const googleCredentialClears = [];
    const antigravityTest = { ...antigravityModule, createAntigravity: options => antigravityModule.createAntigravity({ ...options,
      clearCredentials: async spec => {
        assert.ok(path.resolve(spec.cliSettingsFile).startsWith(path.resolve(process.env.DSH_ELECTRON_SMOKE_ROOT) + path.sep));
        googleCredentialClears.push(spec.cliSettingsFile);
      } }) };
    const kimiAccountModule = require('../src/engines/kimi-account');
    const kimiLoginProcesses = [], kimiRpcCalls = [];
    let kimiAccountHome;
    // Exercise real IPC and account state transitions with a fake official
    // process. No browser authorization or subscription requests in this test.
    const kimiAccountTest = { createKimiAccount(options) {
      kimiAccountHome = options.home;
      return kimiAccountModule.createKimiAccount({ ...options,
        spawnProcess(_exe, args, spec) {
          assert.equal(args[1], 'login'); assert.equal(spec.windowsHide, true);
          const { EventEmitter } = require('node:events'), { PassThrough } = require('node:stream');
          const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
            kill() { queueMicrotask(() => this.emit('close', null)); } });
          kimiLoginProcesses.push(proc);
          setTimeout(() => proc.stderr.write('Opening browser for Kimi device login: https://auth.kimi.com/device\nenter code: TEST-123\nCode expires in 600s.\n'), 10);
          return proc;
        },
        createClient: () => ({ start() {}, async shutdown() {}, async request(method) {
          kimiRpcCalls.push(method);
          if (method === 'session/new') return { sessionId: 'account-probe', configOptions: [] };
          if (method === 'logout') fs.writeFileSync(path.join(options.home, 'config.toml'), '');
          return {};
        } }),
      });
    } };
    Module._load = function (id, ...args) {
      if (id === 'electron') return testElectron;
      if (id === '../engines/kimi-account.js') return kimiAccountTest;
      if (id === '../engines/antigravity' || id === '../engines/antigravity.js') return antigravityTest;
      return loadModule.call(this, id, ...args);
    };
    const { app, BrowserWindow, Menu, ipcMain } = testElectron;
    const startedAt = Date.now();
    const root = process.env.DSH_ELECTRON_SMOKE_ROOT;
    assert.ok(root && path.basename(root).startsWith('dsh-electron-smoke-'));
    // Chromium buffers stdout when it is a pipe, so a SIGKILLed child loses
    // every console.log and reaches CI as an empty step. Mirror the output to
    // a file with synchronous writes: those survive the kill, which is what
    // makes a hang diagnosable.
    const diagFile = path.join(root, 'electron-diag.log');
    const diag = message => {
      try { fs.appendFileSync(diagFile, message + '\n'); } catch { /* diagnostics must never fail the run */ }
      console.log(message);
    };
    const firstRun = !JSON.parse(fs.readFileSync(path.join(root, 'app', 'desktop-config.json'))).firstRunComplete;
    diag('DIAG child boot: firstRun=' + firstRun + ' pid=' + process.pid);
    // A blocked main loop stops this heartbeat too, which distinguishes a JS
    // deadlock from a window that simply never appears.
    const heartbeat = setInterval(() => diag('DIAG heartbeat t=' + (Date.now() - startedAt) + 'ms'), 2000);
    heartbeat.unref?.();
    // The macOS startup wedges before the first window exists. Log the entry
    // and exit of each native startup call so one run names the culprit
    // instead of leaving a silent gap. Test-only wrappers; production code is
    // untouched.
    // Wrap the startup IPC surfaces the renderer waits on, so a silent gap
    // between "app ready" and the first window names the call that stalled.
    const realHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = (channel, listener) => realHandle(channel, async (...args) => {
      diag('DIAG ipc: ' + channel);
      if (channel === 'dsh:show-native-settings') diag('DIAG native placement: ' + JSON.stringify(args[1]));
      try { const result = await listener(...args); diag('DIAG ipc done: ' + channel); return result; }
      catch (error) { diag('DIAG ipc error: ' + channel + ' :: ' + error.message); throw error; }
    });
    const profileMode = process.env.CAMELLIA_SMOKE_PROFILE || 'legacy';
    const userData = path.join(root, firstRun ? 'app' : profileMode === 'legacy' ? 'dsh-desktop' : 'camellia');
    app.setPath('appData', root);
    if (firstRun) {
      app.setPath('userData', userData);
    } else {
      // Simulate Electron's new package name while existing data is in the old directory.
      const initialProfile = profileMode === 'migrate' ? path.join(root, 'dsh-desktop') : userData;
      fs.cpSync(path.join(root, 'app'), initialProfile, { recursive: true });
      if (profileMode === 'migrate') {
        require('../src/main/data-directory').requestDirectoryMigration({ appData: root, dataDir: initialProfile });
      }
      const renamedDefault = path.join(root, 'camellia-desktop');
      fs.mkdirSync(renamedDefault);
      app.setName('camellia-desktop');
      app.setPath('userData', renamedDefault);
      app.setPath('sessionData', renamedDefault);
    }
    // This UI check does not execute the SDK; provide a ready runtime marker so
    // it stays offline even on machines where the Python download was deferred.
    const sdkDir = path.join(userData, 'runtimes/antigravity');
    const sdkConfig = require('../runtimes/antigravity/runtime.json');
    const sdkPython = path.join(sdkDir, 'python', sdkConfig.platforms[process.platform + '-' + process.arch].python);
    fs.mkdirSync(path.dirname(sdkPython), { recursive: true });
    fs.writeFileSync(sdkPython, 'UI fixture only');
    fs.mkdirSync(path.join(sdkDir, 'packages/google/antigravity'), { recursive: true });
    fs.writeFileSync(path.join(sdkDir, 'packages/google/antigravity/__init__.py'), '');
    fs.writeFileSync(path.join(sdkDir, 'runtime.json'), JSON.stringify(sdkConfig));
    fs.writeFileSync(path.join(sdkDir, 'installed.json'), JSON.stringify({ sdk: sdkConfig.sdk, python: sdkConfig.python }));
    app.disableHardwareAcceleration();
    const sharedDir = path.join(userData, 'conversations'); fs.mkdirSync(sharedDir, { recursive: true });
    for (const [id, model] of [['switch-fixture-a', 'shared-api-a'], ['switch-fixture-b', 'shared-api-b']]) {
      fs.writeFileSync(path.join(sharedDir, id + '.json'), JSON.stringify({ id, origin: 'claude', currentEngine: 'claude',
        title: 'Remember ' + model, cwd: root, workspaceId: null, createdAt: Date.now(), updatedAt: Date.now(), seq: 1,
        segments: {}, handoffs: [], apiModel: model }));
      fs.writeFileSync(path.join(sharedDir, id + '.jsonl'), JSON.stringify({ role: 'user', seq: 1, text: 'Remember this shared conversation' }) + '\n');
    }
    const contextSummary = path.join(userData, 'context-fixture-summary.md');
    fs.writeFileSync(contextSummary, '# Compacted context\n\nThe first request is pinned.\n');
    fs.writeFileSync(path.join(sharedDir, 'context-fixture.json'), JSON.stringify({
      id: 'context-fixture', origin: 'claude', currentEngine: 'claude', title: 'Context fixture', cwd: root,
      workspaceId: null, createdAt: Date.now(), updatedAt: Date.now(), seq: 2,
      segments: { claude: { cursor: 2, isolated: true, compactFile: contextSummary } }, handoffs: [], apiModel: 'shared-api-a',
    }));
    fs.writeFileSync(path.join(sharedDir, 'context-fixture.jsonl'),
      JSON.stringify({ role: 'user', seq: 1, text: 'Inspect this context' }) + '\n'
      + JSON.stringify({ role: 'notice', engine: 'claude', seq: 2, text: 'Context compacted', file: contextSummary,
        compaction: { native: false, state: 'completed' } }) + '\n');
    const errors = [];
    app.on('browser-window-created', (_event, window) => {
      diag('DIAG window created: ' + window.getTitle() + ' id=' + window.id);
      window.webContents.on('preload-error', (_event, _path, error) => errors.push(error.message));
      window.webContents.on('console-message', (event) => { if (event.level === 'error') errors.push(event.message); });
    });
    require('../src/main/main.js');
    diag('DIAG main.js loaded');
    await app.whenReady();
    diag('DIAG app ready');
    // Trace the shutdown path so a hang shows which stage was reached.
    for (const event of ['before-quit', 'will-quit', 'quit']) app.on(event, () => diag('DIAG app event: ' + event));
    assert.equal(app.getName(), 'Camellia');
    assert.equal(app.getPath('userData'), userData, 'Startup selects the correct new, legacy, migrated or explicit profile');
    if (!firstRun) assert.equal(app.getPath('sessionData'), userData, 'Browser cookies and caches stay with existing data');
    const closingWindows = new Set();
    const closeWindow = window => new Promise(resolve => {
      closingWindows.add(window.id);
      window.once('closed', resolve);
      diag('DIAG closing window: ' + window.getTitle());
      window.close();
    });
    const waitWindow = async match => {
      // CI runners can be slow to render the first page; keep the budget generous
      // and report live window state so a timeout is diagnosable.
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || closingWindows.has(window.id)) continue;
          const contents = window.webContents;
          if (!contents.getURL() || contents.isLoading()) continue;
          let timer;
          try {
            const matched = await Promise.race([
              contents.executeJavaScript(`(async () => Boolean(await (${match})))()`),
              new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
            ]);
            if (matched && !window.isDestroyed() && !closingWindows.has(window.id)) return window;
          } catch (error) {
            if (!window.isDestroyed() && !contents.isDestroyed() && !contents.isLoading()) throw error;
          } finally { clearTimeout(timer); }
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const states = BrowserWindow.getAllWindows().map(w => `${w.getTitle()} loading=${w.webContents.isLoading()} url=${w.webContents.getURL()}`).join('; ');
      diag('DIAG waitWindow timed out: ' + match + ' | windows: ' + (states || '(none)'));
      throw new Error('Electron window did not finish loading: ' + match + ' | windows: ' + (states || '(none)'));
    };
    const home = await waitWindow("document.querySelector('#enterDsh')");
    diag('DIAG home window ready');
    assert.equal(await home.webContents.executeJavaScript('document.documentElement.lang'), 'en');
    assert.equal(home.getTitle(), 'Camellia');
    assert.deepEqual(await home.webContents.executeJavaScript("[...document.querySelectorAll('.home-tools .config-title')].map(el => el.textContent)"), ['Agent discussions (beta)', 'Mobile access', 'Settings']);
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('.home-brand').textContent"), 'Camellia');
    assert.deepEqual(await home.webContents.executeJavaScript("[...document.querySelectorAll('.engine-button')].map(el => el.dataset.mode)"), ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']);
    const applicationMenu = electron.Menu.getApplicationMenu().items[0].submenu.items;
    const mobileMenu = applicationMenu.find(item => item.label === 'Mobile access…');
    assert.ok(mobileMenu);
    const restartMenu = applicationMenu.find(item => item.label === 'Restart Camellia');
    assert.ok(restartMenu, 'Application menu must expose a restart action');
    assert.ok(applicationMenu.indexOf(applicationMenu.find(item => item.label === 'Open logs folder')) < applicationMenu.indexOf(restartMenu));
    assert.ok(applicationMenu.indexOf(restartMenu) < applicationMenu.indexOf(applicationMenu.find(item => item.label === 'Quit')));
    process.argv.push('--background');
    const relaunch = app.relaunch, quit = app.quit;
    let restartCalls = [];
    app.relaunch = options => restartCalls.push({ relaunch: options });
    app.quit = () => restartCalls.push('quit');
    try {
      restartMenu.click();
      for (let attempt = 0; attempt < 150 && restartCalls.length < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(restartCalls.length, 2);
      assert.equal(restartCalls[1], 'quit');
      assert.ok(restartCalls[0].relaunch?.args, 'Menu restart must pass explicit launch arguments so a hidden start becomes visible');
      assert.ok(!restartCalls[0].relaunch.args.includes('--background'), 'Menu restart must not inherit the background launcher flag');
      assert.ok(restartCalls[0].relaunch.args.includes(__filename), 'Menu restart must retain the application entry argument');
    } finally {
      process.argv.pop();
      app.relaunch = relaunch; app.quit = quit;
    }
    diag('PASS application menu: restart action saves the session then relaunches and quits');
    await home.webContents.executeJavaScript("document.querySelector('#openMobileAccess').click()");
    const mobile = await waitWindow("document.querySelector('#toggle') && !document.querySelector('#toggle').disabled");
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'general'})");
    const pairingSettings = await waitWindow("document.querySelector('#generalPage') && window.mobileAccessUI && typeof window.mobileAccessUI.setVisible === 'function'");
    assert.equal(await pairingSettings.webContents.executeJavaScript("document.querySelector('#generalPage').hidden"), false);
    await pairingSettings.webContents.executeJavaScript("setView('mobile')");
    assert.equal(await pairingSettings.webContents.executeJavaScript("document.querySelector('#mobilePage').hidden"), false);
    assert.equal(await pairingSettings.webContents.executeJavaScript("document.querySelector('#generalPage').hidden"), true);
    assert.equal(await pairingSettings.webContents.executeJavaScript("document.querySelector('#mobile-invite').disabled"), true);
    assert.equal((await pairingSettings.webContents.executeJavaScript('window.dshDesktop.openMobileAccess()')).ok, true);
    mobileMenu.click();
    assert.equal(BrowserWindow.getAllWindows().filter(window => window.webContents.getURL().includes('/remote/remote.html')).length, 1);
    const mobileState = await mobile.webContents.executeJavaScript("window.camelliaRemote.control('state')");
    assert.equal(mobileState.ok, true);
    assert.equal(mobileState.result.running, false);
    assert.equal(mobileState.result.address, null);
    assert.equal(await mobile.webContents.executeJavaScript("typeof window.dshDesktop"), 'undefined');
    assert.equal(await mobile.webContents.executeJavaScript("document.querySelector('#invite').disabled"), true);
    assert.equal(await mobile.webContents.executeJavaScript("document.querySelector('#error').textContent"), '');
    const unsupportedRemote = await mobile.webContents.executeJavaScript("window.camelliaRemote.control('send', { prompt: 'Never execute' })");
    assert.equal(unsupportedRemote.ok, false);
    await Promise.all([mobile, pairingSettings].map(closeWindow));
    diag('PASS mobile access: real sandboxed preload, local IPC, disabled startup and read-only controls');
    const marker = path.join(root, 'backend-starts.txt');
    assert.equal(fs.existsSync(marker), false, 'The home panel must not start DSH');
    await home.webContents.executeJavaScript("document.querySelector('#openConfig').click()");
    const initialSettings = await waitWindow("document.querySelector('#providersPage')");
    assert.equal(initialSettings.getTitle(), "Settings — Camellia");
    assert.equal(await initialSettings.webContents.executeJavaScript("document.querySelector('#dshBin') === null && document.querySelector('#nodeExe') === null"), true);
    await initialSettings.webContents.executeJavaScript("document.querySelector('[data-view=general]').click(); window.dshDesktop.workbenchSaveSettings({ theme: 'system', autoRefreshBalances: false })");
    await initialSettings.webContents.executeJavaScript("document.querySelector('#port').value = '8789'; document.querySelector('#port').dispatchEvent(new Event('input', { bubbles: true }))");
    await closeWindow(initialSettings);
    assert.equal(initialSettings.isDestroyed(), true, 'Unsaved settings must not trap the Electron window open');
    assert.equal(fs.existsSync(marker), false, 'Saving configuration at home must not enter DSH');
    assert.ok(await home.webContents.executeJavaScript("document.querySelector('#enterDsh') !== null"));

    await home.webContents.executeJavaScript("document.querySelector('#enterDsh').click()");
    await waitWindow("document.body.dataset.harness === 'dsh'");
    assert.equal(fs.existsSync(marker), false, 'The shared DSH chat is lazy and does not start the native web backend');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#backToDsh')"), null);
    const removedMode = await home.webContents.executeJavaScript("window.dshDesktop.switchMode('dsh-native')");
    assert.equal(removedMode.ok, false, 'The removed native chat route cannot be opened through IPC');
    assert.equal(await home.webContents.executeJavaScript('document.body.dataset.harness'), 'dsh');
    assert.equal(fs.existsSync(marker), false);
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'engines',engine:'dsh'})");
    const startupSettings = await waitWindow("document.querySelector('#dshNative') && !document.querySelector('#dshNative').hidden && !document.querySelector('#engineContent').hidden && !!document.querySelector('#runtimeCards .runtime-card')");
    startupSettings.webContents.setBackgroundThrottling(false);
    await startupSettings.webContents.executeJavaScript("document.querySelector('#dshSettingsSurface').scrollIntoView({block:'start'})");

    for (let i = 0; i < 150 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(fs.existsSync(marker), true, 'DSH settings still start their native backend');
    assert.equal(fs.existsSync(path.join(root, 'browser-opened')), false, 'DSH settings must not open an external browser, even when CLI help is unavailable');
    // Navigate away during startup; its eventual response cannot replace home.
    await home.webContents.executeJavaScript("void window.dshDesktop.switchMode('home')");
    await waitWindow("document.querySelector('#enterDsh')");
    fs.writeFileSync(path.join(root, 'backend-ready'), 'ready');
    let ready = false;
    for (let i = 0; i < 150 && !ready; i++) {
      ready = await home.webContents.executeJavaScript('window.dshDesktop.getState().then(s => Boolean(s.backendUrl))');
      if (!ready) await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(ready, true);
    assert.ok(await home.webContents.executeJavaScript("document.querySelector('#enterDsh') !== null"));
    await closeWindow(startupSettings);
    assert.equal(home.getTitle(), 'Camellia');
    assert.deepEqual(await home.webContents.executeJavaScript("[...document.querySelectorAll('.home-tools .config-title')].map(el => el.textContent)"), ['Agent discussions (beta)', 'Mobile access', 'Settings']);
    await home.webContents.executeJavaScript("document.querySelector('#enterClaude').click()");
    const claude = await waitWindow("document.querySelector('#engineSwitch')");
    assert.equal(await claude.webContents.executeJavaScript("getComputedStyle(document.querySelector('#selPermission')).appearance"), 'base-select');
    assert.equal(await claude.webContents.executeJavaScript("CSS.supports('color', 'light-dark(white, black)')"), true);
    const picker = await claude.webContents.executeJavaScript(`(() => {
      const select = document.querySelector('#selPermission');
      select.showPicker();
      return { open: select.matches(':open'), optionHeight: select.options[0].getBoundingClientRect().height };
    })()`, true);
    assert.equal(picker.open, true);
    assert.ok(picker.optionHeight >= 40);
    claude.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    assert.equal(await claude.webContents.executeJavaScript("document.querySelector('#engineSwitch').value"), "claude");
    assert.equal(await claude.webContents.executeJavaScript("typeof window.dshDesktop.onApiRouterState(() => {})"), 'function');
    const folder = path.join(root, 'workspace'); fs.mkdirSync(folder, { recursive: true });
    const workspace = await claude.webContents.executeJavaScript(`chatApi.metaOp(${JSON.stringify({ op: 'create-workspace', name: 'Electron 工作区', path: folder })})`);
    assert.equal(workspace.ok, true);
    await claude.webContents.executeJavaScript('sidebar.load()');
    assert.match(await claude.webContents.executeJavaScript("document.querySelector('#sessionList').textContent"), /Electron 工作区/);
    await claude.webContents.executeJavaScript('window.dshDesktop.openSettingsWindow()');
    const settings = await waitWindow("document.querySelector('#providersPage')");
    assert.equal(await settings.webContents.executeJavaScript("document.querySelector('#dshHome') === null"), true);
    await claude.webContents.executeJavaScript('window.dshDesktop.openApiSettingsWindow()');
    const router = await waitWindow("document.querySelector('#addProvider')");
    assert.equal(router.id, settings.id, 'API and general settings share one window');
    const state = await router.webContents.executeJavaScript('window.dshDesktop.apiRouterGetState()');
    assert.equal(state.ok, true); assert.equal(state.providers.length, 0);
    await claude.webContents.executeJavaScript("document.querySelector('#backToHome').click()");
    await waitWindow("document.querySelector('#enterClaude')");
    await home.webContents.executeJavaScript("document.querySelector('#enterClaude').click()");
    await waitWindow("document.querySelector('#engineSwitch')");
    await home.webContents.executeJavaScript('sidebar.load()');
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#sessionList').textContent"), /Electron 工作区/);
    await home.webContents.executeJavaScript("document.querySelector('#backToHome').click()");
    await waitWindow("document.querySelector('#enterKimi')");
    assert.ok(Menu.getApplicationMenu().items.find(item => item.label === "Engine").submenu.items.some(item => item.label === "Switch to Kimi Code"));
    assert.ok(Menu.getApplicationMenu().items.find(item => item.label === "Engine").submenu.items.some(item => item.label === "Switch to Grok Build"));
    await home.webContents.executeJavaScript("document.querySelector('#enterKimi').click()");
    await waitWindow("document.body.dataset.harness === 'kimi'");
    assert.equal(await home.webContents.executeJavaScript('document.title'), 'Kimi Code — Camellia');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('.logo-text').textContent"), 'Kimi Code');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#input').placeholder"), 'Message Kimi Code');
    await home.webContents.executeJavaScript('sidebar.load()');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#sessionList').textContent.includes('Electron 工作区')"), true);
    const kimiFolder = path.join(root, 'kimi-workspace'); fs.mkdirSync(kimiFolder, { recursive: true });
    const kimiWs = await home.webContents.executeJavaScript(`chatApi.metaOp(${JSON.stringify({ op: 'create-workspace', name: 'Kimi 工程', path: kimiFolder })})`);
    assert.equal(kimiWs.ok, true);
    await home.webContents.executeJavaScript('sidebar.load()');
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#sessionList').textContent"), /Kimi 工程/);
    assert.equal(await home.webContents.executeJavaScript('typeof chatApi.onEvent(() => {})'), 'function');
    assert.equal((await home.webContents.executeJavaScript('chatApi.getSettings()')).contextWindow, 131072);
    await home.webContents.executeJavaScript("document.querySelector('#settingsBtn').click()");
    const generalSettings = await waitWindow("document.querySelector('#generalPage') && !document.querySelector('#generalPage').hidden");
    assert.equal(await generalSettings.webContents.executeJavaScript("document.querySelector('[data-view=general]').getAttribute('aria-current')"), 'page');
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'subscriptions',engine:'kimi'})");
    const engineSettings = await waitWindow("document.querySelector('#subscriptionsPage') && !document.querySelector('#subscriptionsPage').hidden && document.querySelector('#kimiAccountPanel') && !document.querySelector('#kimiSignIn').disabled");
    assert.equal(engineSettings, generalSettings);
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelector('[data-view=subscriptions]').getAttribute('aria-current')"), 'page');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#settingsPanel') === null"), true);
    const globalState = await engineSettings.webContents.executeJavaScript("window.dshDesktop.engineSettingsGet({engine:'kimi'})");
    assert.equal(globalState.ok, true);
    assert.ok(globalState.files.every(file => file.path.startsWith(path.join(root, 'home'))), JSON.stringify({ root, files: globalState.files.map(file => file.path) }));

    await engineSettings.webContents.executeJavaScript("window.dshDesktop.subscriptionPreferencesSave({engine:'kimi', preferences:{connection:'subscription'}})");
    await waitWindow("document.querySelector('#kimiAccountPanel') && !document.querySelector('#kimiSignIn').disabled");
    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiSignIn').click()");
    await waitWindow("document.querySelector('#kimiUserCode')?.textContent === 'TEST-123'");
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiCancelLogin').hidden"), false);
    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiCancelLogin').click()");
    await waitWindow("document.querySelector('#kimiUserCode')?.textContent === '' && !document.querySelector('#kimiSignIn').disabled");
    assert.equal((await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState()')).loginPending, false);
    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiSignIn').click()");
    await waitWindow("document.querySelector('#kimiUserCode')?.textContent === 'TEST-123'");
    fs.writeFileSync(path.join(kimiAccountHome, 'config.toml'), require('smol-toml').stringify({ default_model: 'kimi-code/subscription-fixture',
      providers: { 'managed:kimi-code': { type: 'kimi', base_url: 'https://api.kimi.com/coding', api_key: '', oauth: { storage: 'file', key: 'oauth/kimi-code' } } },
      models: { 'kimi-code/subscription-fixture': { provider: 'managed:kimi-code', model: 'subscription-fixture', display_name: 'Kimi account fixture', max_context_size: 262144 } },
    }));
    kimiLoginProcesses.at(-1).emit('close', 0);
    await waitWindow("document.querySelector('#kimiAccountStatus')?.textContent.includes('Signed in')");
    assert.deepEqual(kimiRpcCalls, ['initialize', 'authenticate', 'session/new', 'session/set_config_option', 'session/delete']);
    await home.webContents.executeJavaScript('loadSettings()');
    assert.equal(await home.webContents.executeJavaScript('currentModel'), 'kimi-code/subscription-fixture');
    assert.equal(await home.webContents.executeJavaScript('currentConnection'), 'subscription');
    assert.equal(await home.webContents.executeJavaScript("MODELS.some(model => model.id === 'kimi-code/subscription-fixture')"), true);

    // Several accounts of the same provider stay signed in side by side: adding
    // one creates its own home, and removing it cleans that directory up.
    const firstKimiHome = kimiAccountHome;
    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiAddAccount').click()");
    await waitWindow("document.querySelector('#kimiUserCode')?.textContent === 'TEST-123'");
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelectorAll('#kimiAccountList .subscription-card').length"), 1);
    assert.equal(await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState().then(state => state.activeId)'), 'default');
    const secondKimiHome = kimiAccountHome;
    assert.notEqual(secondKimiHome, firstKimiHome);
    fs.writeFileSync(path.join(secondKimiHome, 'config.toml'), require('smol-toml').stringify({ default_model: 'kimi-code/subscription-fixture',
      providers: { 'managed:kimi-code': { type: 'kimi', base_url: 'https://api.kimi.com/coding', api_key: '', oauth: { storage: 'file', key: 'oauth/kimi-code' } } },
      models: { 'kimi-code/subscription-fixture': { provider: 'managed:kimi-code', model: 'subscription-fixture', display_name: 'Kimi account fixture', max_context_size: 262144 } },
    }));
    kimiLoginProcesses.at(-1).emit('close', 0);
    await waitWindow("document.querySelectorAll('#kimiAccountList .subscription-card').length === 2 && document.querySelector('#kimiAccountStatus')?.textContent.includes('Signed in')");
    const twoAccounts = await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState()');
    assert.equal(twoAccounts.accounts.length, 2);
    assert.equal(twoAccounts.accounts.filter(account => account.signedIn).length, 2);
    assert.notEqual(twoAccounts.activeId, 'default');
    assert.equal(await engineSettings.webContents.executeJavaScript(`document.querySelector('#kimiAccountList [data-card-id="${twoAccounts.activeId}"]').classList.contains('active')`), true);
    // Selecting the first account keeps both signs-in and only moves the choice.
    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiAccountList [data-card-id=default] [data-card-action=switch]').click()");
    await waitWindow("document.querySelector('#kimiAccountList [data-card-id=default]').classList.contains('active')");
    assert.equal(await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState().then(state => state.activeId)'), 'default');
    await engineSettings.webContents.executeJavaScript(`window.confirm = () => { throw new Error('Unexpected native account confirmation'); }; document.querySelector('#kimiAccountList [data-card-id="${twoAccounts.activeId}"] [data-card-action=remove]').click()`);
    await waitWindow("document.querySelector('#subscriptionAccountDialog').open");
    assert.match(await engineSettings.webContents.executeJavaScript("document.querySelector('#subscriptionAccountDescription').textContent"), /Remove this account/);
    await engineSettings.webContents.executeJavaScript("document.querySelector('#subscriptionAccountDialog [autofocus]').click()");
    await waitWindow("!document.querySelector('#subscriptionAccountDialog').open");
    assert.equal(await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState().then(state => state.accounts.length)'), 2);
    assert.equal(fs.existsSync(secondKimiHome), true);
    await engineSettings.webContents.executeJavaScript(`document.querySelector('#kimiAccountList [data-card-id="${twoAccounts.activeId}"] [data-card-action=remove]').click()`);
    await waitWindow("document.querySelector('#subscriptionAccountDialog').open");
    await engineSettings.webContents.executeJavaScript("document.querySelector('#confirmSubscriptionAccount').click()");
    await waitWindow("document.querySelectorAll('#kimiAccountList .subscription-card').length === 1");
    await waitWindow("window.dshDesktop.kimiAccountState().then(state => state.accounts.length === 1)");
    assert.equal(fs.existsSync(secondKimiHome), false);
    assert.equal(await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState().then(state => state.accounts.length)'), 1);

    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiAccountPanel').scrollIntoView({block:'start'})");
    assert.equal(await engineSettings.webContents.executeJavaScript('document.documentElement.scrollWidth <= innerWidth'), true);
    await engineSettings.webContents.executeJavaScript("document.querySelector('#kimiSignOut').click()");
    await waitWindow("document.querySelector('#kimiSignOut')?.hidden && !document.querySelector('#kimiSignIn').disabled");
    assert.equal((await engineSettings.webContents.executeJavaScript('window.dshDesktop.kimiAccountState()')).account, null);
    assert.deepEqual(kimiRpcCalls.slice(-2), ['initialize', 'logout']);
    await engineSettings.webContents.executeJavaScript("window.dshDesktop.subscriptionPreferencesSave({engine:'kimi', preferences:{connection:'api'}})");
    // Connection changes save on their own now; confirm the persisted
    // preference, because the status line reports a rejected save as text only.
    const saveDeadline = Date.now() + 30000;
    for (;;) {
      const persisted = await engineSettings.webContents.executeJavaScript("window.dshDesktop.subscriptionPreferencesGet({engine:'kimi'})");
      if (persisted.ok && persisted.preferences.connection === 'api') break;
      if (Date.now() >= saveDeadline) {
        const reported = await engineSettings.webContents.executeJavaScript("document.querySelector('#status').textContent");
        assert.fail('Kimi connection preference did not persist as api: ' + JSON.stringify(persisted) + ' | status: ' + reported);
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    await home.webContents.executeJavaScript('loadSettings()');
    const connectionDeadline = Date.now() + 30000;
    for (;;) {
      const connection = await home.webContents.executeJavaScript('currentConnection');
      if (connection === 'api') break;
      if (Date.now() >= connectionDeadline) {
        assert.fail('Main window did not apply the saved api connection: ' + connection);
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    diag('PASS Kimi subscription: real IPC, save, device code, cancel, account models, logout and API return; mocked OAuth only');

    const originalSettingsSize = engineSettings.getSize();
    // CI desktops can be shorter than the runtime controls above this panel.
    // Exercise that layout and scroll the lazy native surface into view before
    // expecting its backend document to load.
    engineSettings.setSize(1160, 620);
    // Hidden Electron windows need layout frames enabled after resizing too.
    engineSettings.webContents.setBackgroundThrottling(false);
    await engineSettings.webContents.executeJavaScript("document.querySelector('[data-view=engines]').click(); document.querySelector('[data-engine=dsh]').click()");
    await waitWindow("document.querySelector('#dshNative') && !document.querySelector('#dshNative').hidden && !document.querySelector('#engineContent').hidden && !!document.querySelector('#runtimeCards .runtime-card')");
    await engineSettings.webContents.executeJavaScript("document.querySelector('#dshSettingsSurface').scrollIntoView({block:'start'})");
    let dshSettingsReady = false;
    for (let i = 0; i < 150; i++) {
      for (const child of engineSettings.contentView.children) {
        if (child.webContents && !child.webContents.isDestroyed() && !child.webContents.isLoading()) {
          if (await child.webContents.executeJavaScript("Boolean(document.querySelector('#fakeDsh')?.textContent.trim())")) {
            const bounds = child.getBounds(), viewport = engineSettings.getContentBounds();
            assert.ok(bounds.width > 0 && bounds.height > 0 && bounds.y < viewport.height);
            dshSettingsReady = true;
          }
        }
      }
      if (dshSettingsReady) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!dshSettingsReady) {
      diag('DIAG native views: ' + JSON.stringify(engineSettings.contentView.children.map(child => ({
        id: child.webContents?.id, loading: child.webContents?.isLoading(), bounds: child.getBounds(), visible: child.getVisible()
      }))));
      diag('DIAG native panel: ' + JSON.stringify(await engineSettings.webContents.executeJavaScript(`({
        contentHidden: document.querySelector('#engineContent').hidden,
        surface: document.querySelector('#dshSettingsSurface').getBoundingClientRect().toJSON(),
        viewport: document.querySelector('.scroll-content').getBoundingClientRect().toJSON(),
        loading: document.querySelector('#nativeLoading').textContent
      })`)));
    }
    assert.ok(dshSettingsReady, 'Embedded DSH settings must render controls, not a blank child view');
    engineSettings.setSize(...originalSettingsSize);
    assert.equal(fs.readFileSync(marker, 'utf8').trim().split('\n').length, 1, 'Reopening DSH settings reuses its running backend');

    await home.webContents.executeJavaScript("document.querySelector('#backToHome').click()");
    await waitWindow("document.querySelector('#enterAntigravity')");
    assert.equal(await home.webContents.executeJavaScript("[...document.querySelectorAll('.engine-mark img')].every(img => img.complete && img.naturalWidth > 0)"), true);
    await home.webContents.executeJavaScript("document.querySelector('#enterAntigravity').click()");
    await waitWindow("document.body.dataset.harness === 'antigravity'");
    assert.equal(await home.webContents.executeJavaScript('document.title'), 'Antigravity — Camellia');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#input').placeholder"), 'Message Antigravity');
    await home.webContents.executeJavaScript('sidebar.load()');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#sessionList').textContent.includes('Kimi 工程')"), true);
    const sdkFolder = path.join(root, 'sdk-workspace'); fs.mkdirSync(sdkFolder, { recursive: true });
    const sdkWorkspace = await home.webContents.executeJavaScript(`chatApi.metaOp(${JSON.stringify({ op: 'create-workspace', name: 'Antigravity project', path: sdkFolder })})`);
    assert.equal(sdkWorkspace.ok, true);
    await home.webContents.executeJavaScript('sidebar.load()');
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#sessionList').textContent"), /Antigravity project/);
    assert.equal(await home.webContents.executeJavaScript('typeof chatApi.onEvent(() => {})'), 'function');
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'subscriptions',engine:'antigravity'})");
    await waitWindow("document.querySelector('#subscriptionsPage') && !document.querySelector('#subscriptionsPage').hidden");
    assert.equal(await engineSettings.webContents.executeJavaScript('typeof window.dshDesktop.antigravitySignOut'), 'function');
    await engineSettings.webContents.executeJavaScript("document.querySelector('#googleAccountList [data-card-action=logout], #googleAccountActions:not([hidden]) #googleSignOut').click()");
    await waitWindow("document.querySelector('#subscriptionAccountDialog').open");
    assert.match(await engineSettings.webContents.executeJavaScript("document.querySelector('#subscriptionAccountDescription').textContent"), /shared with the official CLI/);
    await engineSettings.webContents.executeJavaScript("document.querySelector('#subscriptionAccountDialog [autofocus]').click()");
    assert.equal(googleCredentialClears.length, 0);
    await engineSettings.webContents.executeJavaScript("document.querySelector('#googleAccountList [data-card-action=logout], #googleAccountActions:not([hidden]) #googleSignOut').click()");
    await waitWindow("document.querySelector('#subscriptionAccountDialog').open");
    await engineSettings.webContents.executeJavaScript("document.querySelector('#confirmSubscriptionAccount').click()");
    await waitWindow("document.querySelector('#status')?.textContent === 'Signed out of Google.'");
    assert.equal(googleCredentialClears.length, 1);
    const signedOutGoogle = await engineSettings.webContents.executeJavaScript('window.dshDesktop.antigravityAccountState()');
    assert.equal(signedOutGoogle.signedOut, true);
    assert.deepEqual(signedOutGoogle.models, []);
    assert.equal(signedOutGoogle.usage.latest, null);
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelectorAll('#googleAccountList .subscription-card').length"), 0);
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelector('#googleSignOut').hidden"), true);
    diag('PASS Antigravity sign-out: real sandboxed preload and IPC, no runtime/auth prerequisite, canceled confirmation and isolated credential cleanup');
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'engines',engine:'antigravity'})");
    await waitWindow("document.querySelector('[data-field=instructions]')");
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelector('[data-engine=antigravity]').getAttribute('aria-selected')"), 'true');
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelector('#engineScopeTitle').textContent"), 'Antigravity in Camellia');
    const sdkSettings = await engineSettings.webContents.executeJavaScript("window.dshDesktop.engineSettingsGet({engine:'antigravity'})");
    assert.ok(sdkSettings.files.every(file => file.path.startsWith(userData)));
    assert.equal((await engineSettings.webContents.executeJavaScript('window.dshDesktop.runtimeState()')).engines.length, 6);

    await home.webContents.executeJavaScript("window.dshDesktop.switchMode('codex')");
    await waitWindow("document.body.dataset.harness === 'codex'");
    assert.equal(await home.webContents.executeJavaScript('document.title'), 'Codex CLI — Camellia');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#input').placeholder"), 'Message Codex CLI');
    assert.equal((await home.webContents.executeJavaScript('chatApi.getSettings()')).connection, 'subscription');
    assert.equal((await home.webContents.executeJavaScript('window.dshDesktop.codexAccountState()')).account, null);
    const webSurface = await home.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-surface-option="web"]').click();
      for (let attempt = 0; attempt < 160; attempt++) {
        const state = await window.dshDesktop.webSurfaceState();
        if (state.visible) return {
          state,
          options: [...document.querySelectorAll('#engineSwitch option')].map(option => [option.value, option.textContent]),
          webMode: document.body.classList.contains('web-mode'),
          agentListHidden: document.querySelector('#sessionList').hidden,
          webListHidden: document.querySelector('#webSessionList').hidden,
        };
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return null;
    })()`);
    assert.ok(webSurface, 'The Web surface did not become visible');
    assert.equal(webSurface.state.provider, 'deepseek');
    assert.deepEqual(webSurface.options.map(option => option[0]),
      ['deepseek', 'kimi', 'doubao', 'qwen', 'yuanbao']);
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#engineSwitch').hidden"), true);
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#webProviderButton').hidden"), false);
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#webProviderLabel').textContent"), 'DeepSeek Web');
    assert.equal(webSurface.webMode, true);
    assert.equal(webSurface.agentListHidden, true);
    assert.equal(webSurface.webListHidden, false);
    await home.webContents.executeJavaScript(`(async () => {
      document.querySelector('[data-surface-option="agent"]').click();
      for (let attempt = 0; attempt < 160; attempt++) {
        const state = await window.dshDesktop.webSurfaceState();
        if (!state.visible) return true;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      return false;
    })()`).then(visible => assert.equal(visible, true));
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#engineSwitch').value"), 'codex');
    assert.equal(await home.webContents.executeJavaScript("document.body.classList.contains('web-mode')"), false);
    diag('PASS web surface: real Electron Agent/Web switch and independent provider menu');
    const codexFolder = path.join(root, 'codex-workspace'); fs.mkdirSync(codexFolder, { recursive: true });
    const codexWs = await home.webContents.executeJavaScript(`chatApi.metaOp(${JSON.stringify({ op: 'create-workspace', name: 'Codex project', path: codexFolder })})`);
    assert.equal(codexWs.ok, true); await home.webContents.executeJavaScript('sidebar.load()');
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#sessionList').textContent"), /Codex project/);
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'subscriptions',engine:'codex'})");
    await waitWindow("document.querySelector('#subscriptionsPage') && !document.querySelector('#subscriptionsPage').hidden");
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'engines',engine:'codex'})");
    await waitWindow("document.querySelector('#engineScopeTitle')?.textContent === 'Codex in Camellia'");
    const codexSettings = await engineSettings.webContents.executeJavaScript("window.dshDesktop.engineSettingsGet({engine:'codex'})");
    assert.equal(codexSettings.scope, 'app'); assert.ok(codexSettings.files.every(file => file.path.startsWith(userData)));
    assert.equal(await engineSettings.webContents.executeJavaScript("document.querySelector('#engineScopeTitle').textContent"), 'Codex in Camellia');
    assert.deepEqual(await engineSettings.webContents.executeJavaScript("[...document.querySelectorAll('.engine-tabs [data-engine]')].map(el => el.dataset.engine)"), ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']);

    const layouts = [];
    for (const engine of ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok']) {
      await home.webContents.executeJavaScript(`window.dshDesktop.switchMode('${engine}')`);
      await waitWindow(`document.body.dataset.harness === '${engine}'`);
      assert.equal(await home.webContents.executeJavaScript("document.querySelector('#backToDsh')"), null);
      await home.webContents.executeJavaScript('loadSettings()');
      const empty = await home.webContents.executeJavaScript("document.querySelector('#inputCard').getBoundingClientRect().toJSON()");
      await home.webContents.executeJavaScript("clearEmpty(); renderHistoryMessages([{role:'user',text:'Shared research task'},{role:'assistant',text:'The same conversation is available in all five engines.'}])");
      const active = await home.webContents.executeJavaScript("document.querySelector('#inputCard').getBoundingClientRect().toJSON()");
      layouts.push({ engine, empty, active });
    }
    for (const layout of layouts) for (const state of ['empty', 'active']) for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(layout[state][key] - layouts[0][state][key]) < 1, `${layout.engine} ${state} ${key} differs: ${JSON.stringify(layouts)}`);
    const preferences = await home.webContents.executeJavaScript('window.dshDesktop.workbenchSettings()');
    assert.deepEqual(preferences.conversations, { mode: 'direct', warnOnSwitch: false, showOrigin: false, sessionTtlMinutes: 30, sessionLimit: 4 });
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('#handoffBtn')"), null);
    diag('PASS composer alignment: five engines, start pages and active conversations');
    await home.webContents.executeJavaScript('window.dshDesktop.conversationCommand({engine:"codex",action:"save-settings",payload:{connection:"api"}})');
    await home.webContents.executeJavaScript('openHistorySession("switch-fixture-a")');
    await waitWindow("document.body.dataset.harness === 'claude' && typeof uiReady !== 'undefined' && uiReady && !loadingSession && context.sessionId === 'switch-fixture-a'");
    await home.webContents.executeJavaScript(`input.value='Keep this unsent draft'; input.dispatchEvent(new Event('input')); addAttachments([${JSON.stringify(path.join(root, 'notes.md'))}]);`);
    let switchPageLoads = 0;
    const recordSwitchLoad = () => { switchPageLoads++; };
    home.webContents.on('dom-ready', recordSwitchLoad);
    Menu.getApplicationMenu().items.find(item => item.label === 'Engine').submenu.items.find(item => item.label === 'Switch to DSH').click();
    await waitWindow("document.body.dataset.harness === 'dsh' && typeof uiReady !== 'undefined' && uiReady && !loadingSession && !switchingEngine && currentModel === 'shared-api-a'");
    assert.equal(switchPageLoads, 0, 'The native engine menu must not reload the chat document');
    assert.equal(await home.webContents.executeJavaScript('context.sessionId'), 'switch-fixture-a');
    assert.equal(await home.webContents.executeJavaScript('currentModel'), 'shared-api-a');
    assert.equal(await home.webContents.executeJavaScript('input.value'), 'Keep this unsent draft[Attachment #1]');
    assert.equal(await home.webContents.executeJavaScript('attachments[0].name'), 'notes.md');
    assert.equal(await home.webContents.executeJavaScript("document.querySelector('.logo-icon img').naturalWidth > 0"), true);
    await home.webContents.executeJavaScript('window.dshDesktop.switchMode("home")'); await waitWindow("document.querySelector('#enterCodex')");
    await waitWindow("document.querySelector('#recentSessions .session-card[data-session-id=switch-fixture-a]')");
    await home.webContents.executeJavaScript("document.querySelector('#recentSessions .session-card[data-session-id=switch-fixture-a]').click()");
    await waitWindow("document.body.dataset.harness === 'dsh' && typeof uiReady !== 'undefined' && uiReady && !loadingSession && context.sessionId === 'switch-fixture-a' && currentModel === 'shared-api-a'");
    assert.equal((await home.webContents.executeJavaScript('chatApi.loadSession("switch-fixture-a")')).currentEngine, 'claude');
    assert.equal(await home.webContents.executeJavaScript('pendingSwitchFor()?.engine'), 'dsh');
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#chat .switch-hint')?.textContent || ''"), /Next message continues with DeepSeek Harness/);
    assert.equal(await home.webContents.executeJavaScript('currentModel'), 'shared-api-a');
    assert.equal(await home.webContents.executeJavaScript('input.value'), 'Keep this unsent draft[Attachment #1]');
    switchPageLoads = 0;
    await home.webContents.executeJavaScript('openHistorySession("switch-fixture-b")');
    await waitWindow("document.body.dataset.harness === 'claude' && typeof uiReady !== 'undefined' && uiReady && !loadingSession && context.sessionId === 'switch-fixture-b' && currentModel === 'shared-api-b'");
    assert.equal(await home.webContents.executeJavaScript('currentModel'), 'shared-api-b');
    assert.equal(await home.webContents.executeJavaScript('input.value'), '');
    await home.webContents.executeJavaScript('openHistorySession("switch-fixture-a")');
    await waitWindow("document.body.dataset.harness === 'dsh' && typeof uiReady !== 'undefined' && uiReady && !loadingSession && context.sessionId === 'switch-fixture-a' && currentModel === 'shared-api-a'");
    assert.equal(await home.webContents.executeJavaScript('currentModel'), 'shared-api-a');
    assert.equal(switchPageLoads, 0, 'Opening conversations with different saved engines must not reload the chat document');
    assert.equal(new URL(home.webContents.getURL()).searchParams.get('harness'), 'dsh');
    assert.equal(new URL(home.webContents.getURL()).searchParams.get('conversation'), 'switch-fixture-a');
    home.webContents.off('dom-ready', recordSwitchLoad);
    home.webContents.reload();
    await waitWindow("document.body.dataset.harness === 'dsh' && typeof uiReady !== 'undefined' && uiReady && !loadingSession && context.sessionId === 'switch-fixture-a'");
    assert.equal(await home.webContents.executeJavaScript('input.value'), 'Keep this unsent draft[Attachment #1]');
    await home.webContents.executeJavaScript(`newSession(${JSON.stringify(codexWs.workspace.id)})`);
    await home.webContents.executeJavaScript("input.value='A workspace draft'; input.dispatchEvent(new Event('input'))");
    Menu.getApplicationMenu().items.find(item => item.label === 'Engine').submenu.items.find(item => item.label === 'Switch to Kimi Code').click();
    await waitWindow("document.body.dataset.harness === 'kimi' && typeof uiReady !== 'undefined' && uiReady");
    assert.equal(await home.webContents.executeJavaScript('context.workspaceId'), codexWs.workspace.id);
    assert.equal(await home.webContents.executeJavaScript('input.value'), 'A workspace draft');
    diag('PASS shared state: native Engine menu, home return, model per conversation, draft/attachments, workspace and reload');
    const zoomMenu = Menu.getApplicationMenu().items.find(item => item.label === 'View').submenu;
    const initialZoom = home.webContents.getZoomLevel();
    // CommandOrControl binds to Command on macOS; the fixture must use the
    // platform's primary modifier instead of always sending Control.
    const primaryModifier = process.platform === 'darwin' ? 'meta' : 'control';
    home.webContents.sendInputEvent({ type: 'keyDown', keyCode: '+', modifiers: [primaryModifier, 'shift'] });
    home.webContents.sendInputEvent({ type: 'keyUp', keyCode: '+', modifiers: [primaryModifier, 'shift'] });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(Math.abs(home.webContents.getZoomLevel() - initialZoom - 0.5) < 0.00001, 'Primary + changes zoom once');
    assert.equal(JSON.parse(fs.readFileSync(path.join(userData, 'desktop-config.json'))).zoomLevel, initialZoom + 0.5);
    assert.ok(Math.abs(engineSettings.webContents.getZoomLevel() - home.webContents.getZoomLevel()) < 0.00001);
    await home.webContents.executeJavaScript("window.dshDesktop.switchMode('home')"); await waitWindow("document.querySelector('#enterDsh')");
    assert.ok(Math.abs(home.webContents.getZoomLevel() - initialZoom - 0.5) < 0.00001);
    await home.webContents.executeJavaScript("window.dshDesktop.switchMode('dsh')"); await waitWindow("document.body.dataset.harness === 'dsh'");
    assert.ok(Math.abs(home.webContents.getZoomLevel() - initialZoom - 0.5) < 0.00001, 'Shared DSH chat keeps the same zoom');
    zoomMenu.items.find(item => item.label === 'Zoom out').click();
    assert.ok(Math.abs(home.webContents.getZoomLevel() - initialZoom) < 0.00001);
    zoomMenu.items.find(item => item.label === 'Actual size').click();
    assert.equal(home.webContents.getZoomLevel(), 0);
    await home.webContents.executeJavaScript('openHistorySession("context-fixture")');
    await waitWindow("typeof uiReady !== 'undefined' && uiReady && !loadingSession && context.sessionId === 'context-fixture'");
    await home.webContents.executeJavaScript("document.querySelector('#contextToggle').click()");
    await waitWindow("document.querySelector('#contextPanel') && !document.querySelector('#contextPanel').hidden && document.querySelector('#contextPanelBody')?.textContent.includes('Recoverable blocks')");
    assert.equal(await home.webContents.executeJavaScript("document.querySelectorAll('.ctx-block-actions button').length"), 2);
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#contextPanelBody')?.textContent || ''"), /First user pinned/);
    const contextBlocks = () => home.webContents.executeJavaScript("window.dshDesktop.conversationCommand({engine:'claude',action:'context-blocks',payload:{sessionId:'context-fixture'}})");
    assert.equal((await contextBlocks()).blocks[0].active, true);
    await home.webContents.executeJavaScript("document.querySelector('.ctx-block-actions button').click()");
    await waitWindow("document.querySelector('#contextPanelBody')?.textContent.includes('Retired')");
    assert.equal((await contextBlocks()).blocks[0].retired, true);
    await home.webContents.executeJavaScript("document.querySelector('.ctx-block-actions button').click()");
    await waitWindow("!document.querySelector('#contextPanelBody')?.textContent.includes('Retired')");
    assert.equal((await contextBlocks()).blocks[0].retired, false);
    await home.webContents.executeJavaScript("[...document.querySelectorAll('.ctx-block-actions button')].find(button => button.textContent === 'Rewrite').click()");
    await waitWindow("document.querySelector('.ctx-block-rewrite textarea')");
    await home.webContents.executeJavaScript("document.querySelector('.ctx-block-rewrite textarea').value='Rewritten summary'; document.querySelector('.ctx-block-rewrite').requestSubmit()");
    await waitWindow("document.querySelector('#contextPanelBody')?.textContent.includes('Rewritten summary')");
    assert.equal((await contextBlocks()).blocks[0].summaryPreview.includes('Rewritten summary'), true);
    await home.webContents.executeJavaScript("document.querySelector('#contextPanelClose').click()");
    diag('PASS context panel: real Electron toggle, retire, restore and rewrite actions');
    diag('PASS saved zoom: Ctrl +, menus, settings window, home, shared DSH and reset');
    assert.ok(BrowserWindow.getAllWindows().every(window => !window.isVisible()), 'Smoke tests must not display or focus windows');
    assert.deepEqual(errors, []);
    diag('PASS: real Electron home, configuration, DSH startup/navigation, Claude/Codex/Kimi/Antigravity shared UI, isolated workspaces and API settings; firstRun=' + firstRun);
    // If a late quit handler keeps the process alive, say why instead of
    // letting the parent's watchdog kill an Electron that produced no output.
    const quitWatchdog = setTimeout(() => {
      const windows = BrowserWindow.getAllWindows().map(window => `${window.getTitle()} destroyed=${window.isDestroyed()}`);
      diag('DIAG quit watchdog: app.quit() did not exit within 20s; windows=' + (windows.join('; ') || '(none)'));
      diag('DIAG quit watchdog: calling app.exit(1)');
      app.exit(1);
    }, 20000);
    quitWatchdog.unref();
    app.quit();
    return;
  }
  const { spawn } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-electron-smoke-'));
  fs.mkdirSync(path.join(root, 'app'));
  const backendBin = path.join(root, 'fake-dsh.cjs');
  fs.writeFileSync(backendBin, `
    const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
    if (process.argv.includes('--version')) { console.log('test-dsh'); }
    else if (process.argv.includes('--help')) {
      if (process.env.DSH_SMOKE_HELP_UNAVAILABLE === '1') process.exit(1);
      console.log('--no-open');
    }
    else {
      if (!process.argv.includes('--no-open')) fs.writeFileSync(path.join(__dirname, 'browser-opened'), 'opened');
      const server = http.createServer((_req, res) => {
        const ready = fs.existsSync(path.join(__dirname, 'backend-ready'));
        res.writeHead(ready ? 200 : 503, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>Test DSH</title><h1 id="fakeDsh">Local DSH test</h1>');
      });
      server.listen(Number(process.argv[process.argv.indexOf('--port') + 1]), '127.0.0.1', () => {
        fs.appendFileSync(path.join(__dirname, 'backend-starts.txt'), process.pid + '\\n');
      });
    }
  `);
  try {
    const env = { ...process.env, DSH_ELECTRON_SMOKE_ROOT: root, DSH_HOME: path.join(root, 'dsh'), USERPROFILE: path.join(root, 'home'), HOME: path.join(root, 'home'), KIMI_CODE_HOME: path.join(root, 'home', '.kimi-code') };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const [mode, firstRunComplete] of [['claude', true], ['dsh', false]]) {
      for (const file of ['backend-starts.txt', 'backend-ready', 'browser-opened']) fs.rmSync(path.join(root, file), { force: true });
      fs.rmSync(path.join(root, 'electron-diag.log'), { force: true });
      fs.writeFileSync(path.join(root, 'app', 'desktop-config.json'), JSON.stringify({ mode, firstRunComplete, dshHome: path.join(root, 'dsh'), port: 0, nodeExe: process.execPath, dshBin: backendBin }));
      env.DSH_SMOKE_HELP_UNAVAILABLE = firstRunComplete ? '0' : '1';
      const proc = spawn(require('electron'), [__filename], { env, windowsHide: true, stdio: 'pipe' });
      let stdout = '', stderr = '';
      // Stream the child through as it runs. Electron buffers nothing until it
      // exits, so a hang used to reach CI as an empty step with no clue.
      proc.stdout.on('data', chunk => { stdout += chunk; process.stdout.write(chunk); });
      proc.stderr.on('data', chunk => { stderr += chunk; process.stderr.write(chunk); });
      let timedOut = false;
      // A wedged Electron ignores SIGTERM, and on Windows a plain kill leaves
      // its helper processes behind; stop the whole tree either way so the run
      // reports a cause instead of hitting the job's 45-minute ceiling.
      const timeout = setTimeout(() => {
        timedOut = true;
        console.log(`DIAG parent watchdog: Electron did not exit after 120s (mode=${mode}); killing it`);
        if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else proc.kill('SIGKILL');
      }, 120000);
      const code = await new Promise((resolve, reject) => { proc.once('close', resolve); proc.once('error', reject); });
      clearTimeout(timeout);
      if (timedOut || code !== 0 || !/PASS: real Electron/.test(stdout)) {
        // A killed child cannot flush its pipe, so the file it wrote
        // synchronously is the only record of how far it got.
        let trace;
        try { trace = fs.readFileSync(path.join(root, 'electron-diag.log'), 'utf8'); }
        catch (error) { trace = '(no diagnostic file: ' + error.message + ')'; }
        assert.fail(`Electron smoke failed (mode=${mode}, firstRunComplete=${firstRunComplete}, timedOut=${timedOut}, code=${code})\n`
          + `--- child diagnostics ---\n${trace}\n--- child stderr ---\n${stderr}\n--- child stdout ---\n${stdout}`);
      }
      console.log(stdout.trim());
    }
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('dsh-electron-smoke-'));
    removeTree(root);
  }
}
main().catch(error => {
  console.error(error);
  if (process.versions.electron) require('electron').app.exit(1);
  else process.exitCode = 1;
});
