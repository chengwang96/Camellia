'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyError, retryDelay, missingScope } = require('../src/main/remote/feishu/connection');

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

test('a missing CardKit scope is recognised from every error shape', () => {
  const body = { code: 99991672, msg: 'Access denied.',
    error: { permission_violations: [{ subject: 'cardkit:card:write' }] } };
  assert.equal(missingScope({ response: { data: body } }, 'cardkit:card:write'), 'cardkit:card:write');
  assert.equal(missingScope({ response: { data: JSON.stringify(body) } }, 'cardkit:card:write'), 'cardkit:card:write');
  assert.equal(missingScope({ response: { data: Buffer.from(JSON.stringify(body)) } }, 'cardkit:card:write'), 'cardkit:card:write');
  assert.equal(missingScope({ code: 99991672,
    message: 'One of the following scopes is required: [cardkit:card:write]' }, 'cardkit:card:write'), 'cardkit:card:write');
  // A different missing scope must not be reported as the CardKit one.
  assert.equal(missingScope({ response: { data: body } }, 'im:message'), '');
  // Ordinary 400s are not permission problems.
  assert.equal(missingScope({ response: { data: { code: 400, msg: 'bad request' } } }, 'cardkit:card:write'), '');
  assert.equal(missingScope(new Error('Request failed with status code 400'), 'cardkit:card:write'), '');
});
