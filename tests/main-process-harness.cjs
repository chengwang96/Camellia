'use strict';
const { removeTree } = require('./test-fs.cjs');

// Exercise the real main-process IPC handlers with isolated storage and a local
// fake CLI. No application startup, network calls, or user configuration access.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const mainDir = path.resolve(__dirname, '../src/main');

function createHarness(existingRoot, { respondToInterrupts = false, clearGoogleCredentials = async () => {}, priceFetcher, runtimeLocator, shell } = {}) {
  const root = existingRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspaces-'));
  const userData = path.join(root, 'app');
  const home = path.join(root, 'home');
  const handlers = new Map();
  const processes = [];
  const events = [];
  let storageScanJob, storageCleanup;
  const timers = new Map();
  let timerId = 0;
  const dialogBehavior = {
    open: async () => ({ canceled: true, filePaths: [] }),
    save: async () => ({ canceled: true }),
    message: async () => ({ response: 0 }),
  };
  const electron = {
    shell,
    BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
    session: {
      fromPartition: () => ({ setProxy: async () => {}, resolveProxy: async () => 'PROXY 127.0.0.1:18899' }),
      defaultSession: { setProxy: async () => {} },
    },
    app: { getPath: name => name === 'appData' ? root : userData, getAppPath: () => path.resolve(__dirname, '..'), isPackaged: false,
      getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: false }), setLoginItemSettings() {},
      getName: () => 'camellia-desktop', setName() {}, setAppUserModelId() {}, commandLine: { appendSwitch() {} }, getVersion: () => '0.3.0', requestSingleInstanceLock: () => true, on() {}, exit(code) { this.exitCode = code; }, whenReady: () => ({ then() {} }) },
    nativeTheme: { themeSource: 'system' },
    protocol: { registerSchemesAsPrivileged() {}, handle() {} },
    Menu: { buildFromTemplate: template => template, setApplicationMenu(menu) { this.current = menu; } },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
    dialog: { showOpenDialog: async (...args) => dialogBehavior.open(...args), showSaveDialog: async (...args) => dialogBehavior.save(...args),
      showMessageBox: async (...args) => dialogBehavior.message(...args) },
  };
  const mockProcess = Object.create(process);
  mockProcess.defaultApp = true;
  const processEvents = new EventEmitter();
  mockProcess.on = processEvents.on.bind(processEvents);
  mockProcess.env = { ...process.env, DSH_HOME: path.join(home, '.dsh'), APPDATA: home, LOCALAPPDATA: home, CLAUDE_CONFIG_DIR: '' };
  const mockFs = Object.create(fs);
  mockFs.createWriteStream = () => {
    const stream = new EventEmitter();
    return Object.assign(stream, { write(_data, done) { done?.(); }, end() { stream.closed = true; stream.emit('close'); } });
  };
  function spawn(exe, args, options) {
    const proc = new EventEmitter();
    Object.assign(proc, { exe, args, cwd: options.cwd, stdout: new EventEmitter(), stderr: new EventEmitter(), messages: [], killed: false });
    proc.stdin = Object.assign(new EventEmitter(), { writable: true, write: (line) => {
      const message = JSON.parse(line);
      proc.messages.push(message);
      if (respondToInterrupts && message.type === 'control_request' && message.request?.subtype === 'interrupt') {
        queueMicrotask(() => proc.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'stopped', is_error: true, result: 'Interrupted' }) + '\n'));
      }
    } });
    proc.kill = () => { proc.killed = true; };
    proc.unref = () => { proc.unrefed = true; };
    if (options.detached) queueMicrotask(() => proc.emit('spawn'));
    processes.push(proc);
    return proc;
  }
  const sandbox = {
    require: (name) => {
      if (name === 'electron') return electron;
      if (name === 'node:child_process') return { spawn, spawnSync: () => ({ status: 0, stdout: '' }),
        execFile: (_file, _args, _options, callback) => { queueMicrotask(() => callback(null, '1.2.3\n', '')); } };
      if (name === 'node:os') return { ...os, homedir: () => home };
      if (name === 'node:fs') return mockFs;
      if (name === './runtime-manager.js' && runtimeLocator) {
        const manager = require('../src/main/runtime-manager');
        return { ...manager, createRuntimeManager: options => ({
          ...manager.createRuntimeManager({ ...options, discoverLocal: false }), locate: runtimeLocator, locateAsync: runtimeLocator,
        }) };
      }
      if (name === '../api/subscription-price-catalog' && priceFetcher) {
        const catalog = require('../src/api/subscription-price-catalog');
        return { ...catalog, createPriceRefresh: options => catalog.createPriceRefresh({ ...options, fetcher: priceFetcher }) };
      }
      if (name === './storage-scan-job') {
        const actual = require('../src/main/storage-scan-job');
        return { ...actual, StorageScanJob: class extends actual.StorageScanJob {
          constructor(options) { super(options); storageScanJob = this; }
        } };
      }
      if (name === './storage-cleanup') {
        const actual = require('../src/main/storage-cleanup');
        return { ...actual, StorageCleanup: class extends actual.StorageCleanup {
          constructor(options) { super(options); storageCleanup = this; }
        } };
      }
      if (name === '../engines/antigravity' || name === '../engines/antigravity.js') {
        const antigravity = require('../src/engines/antigravity.js');
        return { ...antigravity, createAntigravity: options => antigravity.createAntigravity({ ...options, clearCredentials: clearGoogleCredentials }) };
      }
      if (name.startsWith('.')) return require(path.resolve(mainDir, name));
      return require(name);
    },
    module: { exports: {} }, __dirname: mainDir,
    process: mockProcess, Buffer, URL, AbortSignal, AbortController, console,
    structuredClone,
    setTimeout: (fn) => { timers.set(++timerId, fn); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'src/main/main.js'), 'utf8');
  vm.runInNewContext(source + '\nmodule.exports = { subscriptionUsage, claudeSessionMeta, resolveClaudeSessionContext, claudeGoalDrive: () => goalDriver.drive(), syncOllamaBaseUrl, retirePendingEngines, resolveClaudeRoute, claudeSpawnSpec, stopRouter: stopOllamaProxyHandle, getSession: () => claudeSessions.legacy, sharedConversations, codexSyncAutomation, log, getLogWriter, claudeSessions, kimiSessions, codex, antigravity, dshChat, migrationServices: () => ({ runtimes: runtimes(), updates: runtimeUpdates(), appUpdates: appUpdates() }), setWindow: (w) => { mainWindow = w; }, setSettingsWindow: (w) => { settingsWindow = w; }, setRemoteDesktop: value => { remoteDesktop = value; } };', sandbox, { filename: 'src/main/main.js' });
  const api = sandbox.module.exports;
  api.storageScanJob = () => storageScanJob;
  api.storageCleanup = () => storageCleanup;
  api.setWindow({ isDestroyed: () => false, setTitle() {}, webContents: {
    getURL: () => require('node:url').pathToFileURL(path.join(__dirname, '..', 'src/renderer/chat/workbench.html')).href,
    send: (channel, data) => events.push({ channel, data }),
  } });
  function call(channel, payload, event = null) {
    const handler = handlers.get('dsh:' + channel);
    if (!handler) throw new Error('Unknown IPC: ' + channel);
    const result = handler(event, payload);
    // IPC replies come from the main-process VM realm. Keep the harness's
    // return values in the test realm so deepStrictEqual compares values, not
    // realm-specific prototypes. Promises are normalized after settlement.
    const normalize = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    return result && typeof result.then === 'function' ? result.then(normalize) : normalize(result);
  }
  function folder(name) { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; }
  function configureApi() {
    const { normalizeConfig, writeConfig } = require('../src/api/api-router-config');
    writeConfig(path.join(home, '.dsh', 'ollama-proxy.json'), normalizeConfig({ providers: [{
      id: 'test', name: 'Local test', baseUrl: 'http://127.0.0.1:19099/v1', protocol: 'openai',
      models: [{ id: 'test-model', upstream: 'test-model' }], keys: [{ id: 'test-key', key: 'isolated-test-key' }],
    }] }));
    call('claude-save-settings', { model: 'test-model' });
  }
  function seedSession(id, cwd, title = 'Existing conversation', mtimeMs = Date.now()) {
    const dir = path.join(home, '.claude', 'projects', cwd.replace(/[^a-z0-9]/gi, '-'));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, id + '.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: title } }) + '\n');
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return file;
  }
  function finishTurn(proc = processes.at(-1)) {
    if (!proc) throw new Error('No CLI process');
    const target = proc.args.includes('--resume') ? proc.args[proc.args.indexOf('--resume') + 1] : null;
    const resumed = target && target.endsWith('.jsonl') ? path.basename(target, '.jsonl') : target;
    if (!proc.sid) proc.sid = proc.args.includes('--fork-session') ? randomUUID() : (resumed || randomUUID());
    const prompt = proc.messages.filter((m) => m.type === 'user').at(-1)?.message.content[0].text || 'Goal';
    seedSession(proc.sid, proc.cwd, prompt);
    for (const ev of [
      { type: 'system', subtype: 'init', session_id: proc.sid },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Test response' }] } },
      { type: 'result', subtype: 'success', session_id: proc.sid, result: 'Test response', usage: { input_tokens: 12, output_tokens: 8 } },
    ]) proc.stdout.emit('data', JSON.stringify(ev) + '\n');
    return proc.sid;
  }
  function cleanup() {
    // Imports can start a real router even when a test never saves routes.
    // Stop it before deleting its profile so it cannot outlive the test.
    const routerStopped = api.stopRouter();
    api.codexSyncAutomation?.stop();
    api.sharedConversations.pauseGoals();
    for (const session of api.claudeSessions.sessions.values()) session.kill();
    timers.clear();
    processEvents.removeAllListeners();
    // The only recursive deletion is the explicitly verified, per-test sandbox.
    const resolved = path.resolve(root);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) || !path.basename(resolved).startsWith('dsh-workspaces-')) throw new Error('Unsafe test cleanup path');
    removeTree(resolved);
    return routerStopped;
  }
  return { root, userData, home, call, folder, configureApi, seedSession, finishTurn, processes, events, api, cleanup, dialogBehavior,
    app: electron.app, menu: () => electron.Menu.current };
}
module.exports = { createHarness };
