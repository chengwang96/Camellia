'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { attachContentsDiagnostics, conciseUrl } = require('../src/main/window-diagnostics');

class FakeContents extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.destroyed = false;
  }
  getURL() { return this.url; }
  isDestroyed() { return this.destroyed; }
}

test('diagnostic URLs omit credentials, queries and fragments but retain identity', () => {
  assert.equal(conciseUrl('file:///D:/Code/Camellia/src/renderer/chat/workbench.html?harness=codex#turn-4'),
    '/D:/Code/Camellia/src/renderer/chat/workbench.html');
  assert.equal(conciseUrl('https://user:secret@example.com/a/b?token=secret#fragment'), 'https://example.com/a/b');
  assert.equal(conciseUrl('https://example.com:8443/a'), 'https://example.com:8443/a');
  assert.equal(conciseUrl('data:text/html,secret'), 'data:');
  assert.equal(conciseUrl('not a URL'), '');
});

test('window lifecycle diagnostics name the surface without logging its title or query', () => {
  const contents = new FakeContents('file:///D:/Code/Camellia/src/renderer/home/home.html');
  const records = [];
  attachContentsDiagnostics(contents, { label: 'main', log: message => records.push(message) });

  contents.emit('did-start-navigation', { url: 'file:///D:/Code/Camellia/src/renderer/chat/workbench.html?harness=codex', isSameDocument: false, isMainFrame: true });
  contents.url = 'file:///D:/Code/Camellia/src/renderer/chat/workbench.html?harness=codex';
  contents.emit('did-finish-load');
  contents.emit('unresponsive');
  contents.emit('responsive');
  contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://example.com/failed?private=1', true);
  contents.emit('preload-error', {}, 'C:\\app\\preload.js', new Error('preload fixture'));
  contents.emit('console-message', { level: 'error', message: 'boom\r\nnext', lineNumber: 12, sourceId: 'app.js' });
  contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 7 });
  contents.emit('destroyed');

  assert.deepEqual(records, [
    'window navigation start label=main url=/D:/Code/Camellia/src/renderer/chat/workbench.html',
    'window loaded label=main url=/D:/Code/Camellia/src/renderer/chat/workbench.html',
    'window unresponsive label=main url=/D:/Code/Camellia/src/renderer/chat/workbench.html',
    'window responsive label=main url=/D:/Code/Camellia/src/renderer/chat/workbench.html',
    'window load failed: code=-105 description=ERR_NAME_NOT_RESOLVED label=main url=https://example.com/failed',
    'preload failed: path=C:\\app\\preload.js error=preload fixture label=main url=https://example.com/failed',
    'window console error app.js:12 boom next url=https://example.com/failed label=main',
    'window renderer gone: reason=crashed exitCode=7 label=main url=https://example.com/failed',
    'window destroyed label=main url=/D:/Code/Camellia/src/renderer/chat/workbench.html',
  ]);
  assert.doesNotMatch(records.join('\n'), /harness=codex|private=1|secret/);
});

test('removing the diagnostic listeners stops further records', () => {
  const contents = new FakeContents('file:///tmp/one.html');
  const records = [];
  const detach = attachContentsDiagnostics(contents, { label: 'settings', log: message => records.push(message) });
  contents.emit('unresponsive');
  detach();
  contents.emit('responsive');
  assert.deepEqual(records, ['window unresponsive label=settings url=/tmp/one.html']);
});
