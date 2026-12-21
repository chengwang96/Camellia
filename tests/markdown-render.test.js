'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createMarkdownRenderer } = require('../src/main/markdown-render');

test('cancelling an offloaded Markdown preview resolves as a cancellation, not an error', async () => {
  const children = [];
  const renderer = createMarkdownRenderer({
    fork: () => {
      const child = new EventEmitter();
      child.postMessage = () => {};
      child.kill = () => {};
      children.push(child);
      return child;
    },
  });
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  const pending = renderer.render(sender, { requestId: 'switch-file', source: '# First file' });
  assert.equal(renderer.cancel(sender, 'switch-file').ok, true);
  assert.deepEqual(await pending, { ok: false, cancelled: true });
  assert.equal(children.length, 1);
});
