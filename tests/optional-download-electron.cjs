'use strict';
const { removeTree } = require('./test-fs.cjs');
// Run packaged sources with a fresh profile. Download attempts are intercepted;
// real downloads are exercised separately by runtime-install-smoke.cjs.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');

async function main() {
  if (process.versions.electron) {
    const electron = require('./hidden-electron-windows.cjs')(require('electron'));
    const { app, BrowserWindow, dialog, session } = electron;
    const fromPartition = session.fromPartition.bind(session);
    session.fromPartition = (name, ...args) => name === 'camellia-system-proxy-detector'
      ? { setProxy: async () => {}, resolveProxy: async () => 'PROXY 127.0.0.1:18899' } : fromPartition(name, ...args);
    const resources = process.env.CAMELLIA_OPTIONAL_RESOURCES;
    const profile = process.env.CAMELLIA_OPTIONAL_PROFILE;
    app.setPath('appData', path.dirname(profile));
    app.setPath('userData', profile); app.setPath('sessionData', profile);
    app.disableHardwareAcceleration();
    Object.defineProperty(app, 'isPackaged', { value: true });
    const runtimeProcess = Object.create(process);
    Object.defineProperty(runtimeProcess, 'resourcesPath', { value: resources });
    Object.defineProperty(runtimeProcess, 'defaultApp', { value: false });
    const errors = [], downloads = [], prompts = [], replies = [];
    dialog.showMessageBox = async (_window, options) => {
      prompts.push(options);
      assert.ok(replies.length, 'Every download must ask which connection to use');
      return { response: replies.shift() };
    };
    app.on('browser-window-created', (_event, window) => {
      window.webContents.on('preload-error', (_event, _file, error) => errors.push(error.message));
    });
    childProcess.spawn = (exe, args, options) => { downloads.push({ exe, args, env: options.env }); throw new Error('Offline download fixture'); };
    const entry = path.join(resources, 'app.asar/src/main/main.js');
    const runtimeModule = require(path.join(resources, 'app.asar/src/main/runtime-manager.js'));
    const createRuntimeManager = runtimeModule.createRuntimeManager;
    runtimeModule.createRuntimeManager = options => createRuntimeManager({ ...options, discoverLocal: false });
    const packagedRequire = require('node:module').createRequire(entry);
    require('node:vm').runInNewContext(fs.readFileSync(entry, 'utf8'), {
      require: id => id === 'electron' ? electron : packagedRequire(id), module: { exports: {} },
      __dirname: path.dirname(entry), __filename: entry, process: runtimeProcess,
      Buffer, URL, console, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
      structuredClone,
    }, { filename: entry });
    await app.whenReady();
    async function wait(check) {
      for (let i = 0; i < 2400; i++) { const result = await check(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 25)); }
      throw new Error('Optional-download UI did not become ready');
    }
    // Runtime installs build in a staging directory beside the finished one, so
    // the bundled installer must hand npm the physical staging prefix (npm 11
    // rejects a symlinked prefix) and nothing appears under runtimes/ until a
    // download completes.
    const stagedPrefix = (entry, engine) => {
      const index = entry.args.indexOf('--prefix');
      assert.notEqual(index, -1, 'the bundled installer must receive an npm prefix');
      const prefix = entry.args[index + 1];
      assert.equal(path.dirname(prefix), fs.realpathSync.native(path.join(profile, 'runtimes')));
      assert.match(path.basename(prefix), new RegExp('^\\.' + engine + '\\.staging-[0-9a-f-]{36}$'));
      return prefix;
    };
    const installedEngines = () => {
      const directory = path.join(profile, 'runtimes');
      return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
    };
    const windowFor = selector => wait(async () => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.webContents.isLoading() || window.webContents.isWaitingForResponse()) continue;
        // A navigation can start between the loading check and the script
        // call; executeJavaScript then waits for the next document and can
        // outlive this whole test. Bound the probe to the current document.
        const found = await Promise.race([
          window.webContents.executeJavaScript(`Boolean(document.querySelector(${JSON.stringify(selector)}))`),
          new Promise(resolve => setTimeout(() => resolve(false), 1000)),
        ]);
        if (found) return window;
      }
    });
    const home = await windowFor('#enterDsh');
    await wait(() => home.webContents.executeJavaScript("document.querySelectorAll('[data-runtime-state=missing]').length === 6"));
    assert.equal(downloads.length, 0, 'Home must not download any engine');
    assert.equal(prompts.length, 0, 'Startup must not prompt for a download');
    assert.match(await home.webContents.executeJavaScript("document.querySelector('#enterKimi').getAttribute('aria-label')"), /Download & open/);
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'engines',engine:'dsh'})");
    const settings = await windowFor('#retryNative');
    await wait(() => settings.webContents.executeJavaScript("!document.querySelector('#retryNative').hidden && document.querySelector('#retryNative').textContent === 'Manage downloads'"));
    assert.equal(downloads.length, 0, 'Browsing DSH settings must not download DSH');
    await settings.webContents.executeJavaScript("document.querySelector('#retryNative').click()");
    await wait(() => settings.webContents.executeJavaScript("document.querySelectorAll('#runtimeCards > .runtime-card > .runtime-header [data-install]:not(:disabled)').length === 6 && document.querySelectorAll('#runtimeCards .runtime-subscription [data-install=antigravity]:not(:disabled)').length === 1"));
    assert.equal(downloads.length, 0, 'Listing available downloads is read-only');
    await home.webContents.executeJavaScript("window.dshDesktop.openSettingsWindow({page:'network',focus:'networkMode'})");
    await wait(() => settings.webContents.executeJavaScript("!document.querySelector('#networkPage').hidden"));
    await settings.webContents.executeJavaScript(`
      document.querySelector('#networkMode').value = 'system';
      document.querySelector('#networkMode').dispatchEvent(new Event('change', {bubbles: true}));
    `);
    // The status also states that the change reached the running engines, so a
    // prefix match keeps this assertion stable while still proving the save.
    await wait(() => settings.webContents.executeJavaScript("document.querySelector('#status').textContent.startsWith('Network connection saved')"));
    const saved = JSON.parse(fs.readFileSync(path.join(profile, 'desktop-config.json')));
    assert.deepEqual(saved.downloadProxy, { mode: 'proxy', url: 'http://127.0.0.1:18899/' });
    // Downloads follow the general preference without a second connection prompt.
    await home.webContents.executeJavaScript("document.querySelector('#enterKimi').click()");
    await wait(() => settings.webContents.executeJavaScript("document.querySelector('[data-install=kimi]')?.textContent === 'Retry download'"));
    assert.equal(downloads.length, 1);
    assert.equal(prompts.length, 0);
    assert.equal(downloads[0].env.HTTPS_PROXY, saved.downloadProxy.url);
    assert.equal(downloads[0].env.npm_config_https_proxy, saved.downloadProxy.url);
    assert.equal(downloads[0].exe, path.join(resources, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node'));
    stagedPrefix(downloads[0], 'kimi');
    assert.deepEqual(installedEngines(), [], 'a failed download installs nothing and leaves no staging or backup directory');
    const rows = await settings.webContents.executeJavaScript('window.dshDesktop.runtimeState()');
    assert.ok(rows.engines.filter(row => row.id !== 'kimi').every(row => row.status === 'missing'));
    await settings.webContents.executeJavaScript("window.dshDesktop.networkSaveSettings({mode:'direct'})");
    await settings.webContents.executeJavaScript("document.querySelector('[data-install=kimi]').click()");
    await wait(async () => downloads.length === 2 && await settings.webContents.executeJavaScript("!document.querySelector('[data-install=kimi]').disabled"));
    assert.equal(downloads[1].env.HTTPS_PROXY, '');
    assert.equal(downloads[1].env.NO_PROXY, '*');
    assert.equal(downloads[1].env.npm_config_noproxy, '*');
    await settings.webContents.executeJavaScript("window.dshDesktop.networkSaveSettings({mode:'system'})");
    await home.webContents.executeJavaScript("document.querySelector('#enterCodex').click()");
    await wait(async () => downloads.length === 3 && await home.webContents.executeJavaScript("!document.querySelector('#enterCodex').disabled"));
    stagedPrefix(downloads[2], 'codex');
    assert.equal(downloads[2].env.HTTPS_PROXY, saved.downloadProxy.url);
    assert.deepEqual(installedEngines(), [], 'a failed download installs nothing and leaves no staging or backup directory');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profile, 'desktop-config.json'))).downloadProxy, saved.downloadProxy);
    assert.deepEqual(replies, []);
    assert.deepEqual(errors, []);
    console.log('PASS: packaged downloads use the general network preference, pass it to bundled installers, and retry without downloading other engines');
    app.quit(); return;
  }
  const resources = path.resolve(process.argv[2] || (process.platform === 'darwin' ? 'dist/mac-arm64/Camellia.app/Contents/Resources' : 'dist/win-unpacked/resources'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-optional-ui-'));
  const profile = path.join(root, 'app'), home = path.join(root, 'home');
  fs.mkdirSync(profile); fs.mkdirSync(home);
  fs.writeFileSync(path.join(profile, 'desktop-config.json'), JSON.stringify({ autoRefreshBalances: false }));
  const env = { ...process.env, CAMELLIA_OPTIONAL_RESOURCES: resources, CAMELLIA_OPTIONAL_PROFILE: profile,
    HOME: home, USERPROFILE: home, DSH_HOME: path.join(home, '.dsh'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = childProcess.spawn(require('electron'), [__filename], { env, windowsHide: true, stdio: 'inherit' });
  const timer = setTimeout(() => proc.kill(), 150000);
  const code = await new Promise(resolve => proc.once('exit', resolve)); clearTimeout(timer);
  try { assert.equal(code, 0); }
  finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('camellia-optional-ui-'));
    removeTree(root);
  }
}
main().catch(error => { console.error(error); if (process.versions.electron) require('electron').app.exit(1); else process.exitCode = 1; });
