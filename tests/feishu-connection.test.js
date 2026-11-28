'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyError, retryDelay } = require('../src/main/remote/feishu/connection');

test('Feishu connection errors become actionable categories', () => {
  assert.equal(classifyError(new Error('429 Too Many Requests')).kind, 'rate-limit');
  assert.match(classifyError(new Error('quota exceeded')).message, /额度|余额/);
  assert.equal(classifyError(new Error('403 Forbidden')).retryable, false);
  assert.equal(classifyError(new Error('ECONNRESET')).kind, 'network');
  assert.equal(classifyError(new Error('ECONNRESET')).retryable, true);
});

test('Feishu reconnect backoff grows and stays bounded', () => {
  assert.equal(retryDelay(0), 1000);
  assert.equal(retryDelay(1), 2000);
  assert.equal(retryDelay(4), 16000);
  assert.equal(retryDelay(10), 30000);
  assert.equal(retryDelay(2, { base: 500, max: 3000 }), 2000);
});
