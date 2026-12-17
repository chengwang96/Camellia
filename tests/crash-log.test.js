'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { removeTree } = require('./test-fs.cjs');
const { RotatingLog } = require('../src/main/rotating-log');
const { writeFatalStartup } = require('../src/main/fatal-startup');
const { installCrashDialogSuppressor } = require('../src/main/crash-dialog-suppressor');
const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
const start = main.indexOf('function describe(');
const handlers = main.slice(start, main.indexOf('installCrashHandlers();', start) + 'installCrashHandlers();'.length);

test('a startup failure is written synchronously and never opens a native error box', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-fatal-startup-'));
  context.after(() => removeTree(directory));
  const app = { getPath: () => directory };
  const file = writeFatalStartup(app, 'Error: Cannot find module ./src/main/html-preview-protocol',
    { timestamp: new Date('2026-12-16T09:20:00.000Z') });
  assert.equal(file, path.join(directory, 'logs', 'fatal-startup.log'));
  writeFatalStartup(app, 'second failure', { timestamp: new Date('2026-12-16T09:21:00.000Z') });
  const log = fs.readFileSync(file, 'utf8');
  assert.match(log, /2026-12-16T09:20:00\.000Z.*html-preview-protocol/);
  assert.match(log, /09:21:00\.000Z.*second failure/);
});

test('an early startup crash exits instead of reaching Electron\'s native error box', () => {
  const runtime = new EventEmitter();
  const exits = [];
  runtime.stderr = { write() {} };
  installCrashDialogSuppressor({ runtime, exit: code => exits.push(code) });
  runtime.emit('uncaughtException', new Error('Cannot find module ./src/main/html-preview-protocol'));
  assert.deepEqual(exits, [1]);
  assert.equal(runtime.exitCode, 1);
  runtime.on('uncaughtException', () => {});
  runtime.emit('uncaughtException', new Error('handled by the application'));
  assert.deepEqual(exits, [1]);
});

test('a second uncaught exception during crash shutdown does not reopen the exit path', context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-crash-loop-'));
  context.after(() => removeTree(root));
  const writer = new RotatingLog({ directory: path.join(root, 'logs') });
  const app = new EventEmitter(), runtime = new EventEmitter();
  const exits = [];
  app.exit = code => {
    exits.push(code);
    runtime.emit('uncaughtException', new Error('failure while exiting'));
  };
  vm.runInNewContext(handlers, { app, process: runtime, Error, getLogWriter: () => writer, log() {} });
  runtime.emit('uncaughtException', new Error('first failure'));
  assert.deepEqual(exits, [1]);
});

test('startup requires the guard, the silent fatal file and no native error boxes', () => {
  const entry = fs.readFileSync(path.join(__dirname, '../src/main/entry.js'), 'utf8');
  assert.match(entry, /^'use strict';\s*\n\s*require\('\.\/crash-dialog-suppressor'\)\.installCrashDialogSuppressor\(\);/);
  assert.doesNotMatch(entry, /showErrorBox/);
  assert.doesNotMatch(main.slice(0, main.indexOf('function describe(')), /showErrorBox/);
});

test('the early guard yields to the fatal-log handler and stays for shutdown failures', () => {
  const runtime = new EventEmitter();
  const exits = [];
  runtime.stderr = { write() {} };
  installCrashDialogSuppressor({ runtime, exit: code => exits.push(code) });
  const fatalExits = [];
  runtime.on('uncaughtException', () => fatalExits.push('fatal'));
  runtime.emit('uncaughtException', new Error('application failure'));
  assert.deepEqual(fatalExits, ['fatal']);
  assert.deepEqual(exits, []);
  runtime.removeAllListeners('uncaughtException');
  installCrashDialogSuppressor({ runtime, exit: code => exits.push(code) });
  runtime.emit('uncaughtException', new Error('shutdown failure'));
  assert.deepEqual(exits, [1]);
});

test('an uncaught exception is on disk before Electron exits', context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-crash-log-'));
  context.after(() => removeTree(root));
  const file = path.join(root, 'logs', 'dsh-desktop-fatal.log');
  const writer = new RotatingLog({ directory: path.dirname(file) });
  const app = new EventEmitter(), runtime = new EventEmitter();
  let exitCode;
  app.exit = code => {
    exitCode = code;
    assert.match(fs.readFileSync(file, 'utf8'), /FATAL uncaughtException:.*fixture failure/s);
  };
  vm.runInNewContext(handlers, { app, process: runtime, Error, getLogWriter: () => writer, log() {} });
  runtime.emit('uncaughtException', new Error('fixture failure'));
  assert.equal(runtime.exitCode, 1);
  assert.equal(exitCode, 1);
});

test('crash reporting survives unreadable error objects and an unwritable log', () => {
  const app = new EventEmitter(), runtime = new EventEmitter();
  const exits = [];
  app.exit = code => exits.push(code);
  const denied = () => { throw new Error('Permission denied'); };
  runtime.stderr = { write: denied };
  vm.runInNewContext(handlers, { app, process: runtime, Error, getLogWriter: denied, log() {} });
  const reason = { toJSON: denied, toString: denied };
  assert.doesNotThrow(() => runtime.emit('uncaughtException', reason));
  assert.deepEqual(exits, [1]);
});
