'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { outputTokens, addStep, composerSpeed, composerSpeedText } = require('../src/shared/composer-speed');

test('decode speed excludes prompt, tool and inter-step idle time', () => {
  const stats = { decodeMs: 2_000, decodeTokens: 400 };
  assert.deepEqual(composerSpeed(stats), { tokens: 400, elapsedMs: 2_000, rate: 200 });
  assert.equal(composerSpeed({ decodeMs: 2_500, decodeTokens: 250 }).rate, 100);
  assert.equal(composerSpeedText(composerSpeed(stats)), '200 tok/s');
  assert.equal(composerSpeedText(composerSpeed({ decodeMs: 1_000, decodeTokens: 4.44 })), '4.4 tok/s');
});

test('a session without a completed timed step has no speed reading', () => {
  assert.equal(composerSpeed(null), null);
  assert.equal(composerSpeed({ decodeMs: 0, decodeTokens: 500 }), null);
  assert.equal(composerSpeed({ decodeMs: -10, decodeTokens: 500 }), null);
  assert.equal(composerSpeedText(null), '');
});

test('provider usage accepts both wire spellings and rejects invalid counts', () => {
  assert.equal(outputTokens({ output_tokens: 123 }), 123);
  assert.equal(outputTokens({ completion_tokens: 45 }), 45);
  assert.equal(outputTokens({ output_tokens: 0 }), 0);
  assert.equal(outputTokens({ output_tokens: -1 }), null);
  assert.equal(outputTokens({ output_tokens: '12' }), null);
  assert.equal(outputTokens(null), null);
});

test('only settled timed steps contribute, and each step adds its own decode window', () => {
  let stats = { decodeMs: 0, decodeTokens: 0 };
  stats = addStep(stats, { startedAt: 1_000, firstTokenAt: 2_000, completedAt: 3_000, usage: { output_tokens: 50 } });
  assert.deepEqual(stats, { decodeMs: 1_000, decodeTokens: 50 });
  stats = addStep(stats, { startedAt: 20_000, firstTokenAt: 22_000, completedAt: 26_000, usage: { output_tokens: 100 } });
  assert.deepEqual(stats, { decodeMs: 5_000, decodeTokens: 150 });
  assert.equal(composerSpeedText(composerSpeed(stats)), '30 tok/s');
});

test('unfinished or malformed steps do not move the reading', () => {
  const before = { decodeMs: 1_000, decodeTokens: 20 };
  assert.deepEqual(addStep(before, { startedAt: 1, firstTokenAt: 2 }), before);
  assert.deepEqual(addStep(before, { startedAt: 2, firstTokenAt: 1, completedAt: 3, usage: { output_tokens: 10 } }), before);
  assert.deepEqual(addStep(before, { startedAt: 1, firstTokenAt: 2, completedAt: 3 }), before);
});

test('DSH reports the same compact precision as its Web composer', () => {
  const { formatTokensPerSecond } = require('../src/shared/composer-speed');
  assert.equal(formatTokensPerSecond(9.94), '9.9');
  assert.equal(formatTokensPerSecond(9.96), '10');
  assert.equal(formatTokensPerSecond(42.5), '43');
});
