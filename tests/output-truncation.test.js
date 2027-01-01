'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isOutputTruncation } = require('../src/shared/output-truncation');

test('length, max_tokens and max_output_tokens are output truncation', () => {
  for (const reason of ['length', 'max_tokens', 'max_output_tokens', 'MAX_TOKENS', ' length '])
    assert.equal(isOutputTruncation(reason), true, reason);
});

test('ordinary and empty stop reasons are not output truncation', () => {
  for (const reason of ['stop', 'end_turn', 'tool_calls', 'tool_use', 'refusal', '', null, undefined])
    assert.equal(isOutputTruncation(reason), false, String(reason));
});

test('mobile tool loops use the same length vocabulary', () => {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.join(__dirname, '..');
  const android = fs.readFileSync(path.join(root, 'android/app/src/main/java/app/camellia/mobile/LocalToolLoop.java'), 'utf8');
  const ios = fs.readFileSync(path.join(root, 'ios/CamelliaCore/LocalChat/LocalToolLoop.swift'), 'utf8');
  assert.match(android, /max_tokens.*length|length.*max_tokens/s);
  assert.match(android, /未完整结束/);
  assert.match(ios, /max_tokens.*length.*max_output_tokens/s);
  assert.match(ios, /incompleteAnswer/);
});
