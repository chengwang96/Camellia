'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { outputTokens, addStep, composerSpeed, composerSpeedText } = require('../src/shared/composer-speed');
const { ComposerRun } = require('../src/engines/composer-run');
const { contextSample, acpUsageDelta, acpUsageSnapshot, normalizeStats, mergeStats,
  formatCacheHitPercent, compactTokens, exactTokens } = require('../src/shared/composer-usage');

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
  assert.equal(composerSpeed({ decodeMs: 1_000, decodeTokens: 0 }), null);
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

const delta = (text = 'a') => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });

test('the run clock ignores empty and signature chunks, long tools and unconfirmed steps', () => {
  const run = new ComposerRun();
  run.capture(delta(''), 10);
  run.capture({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'signature_delta', signature: 'x' } } }, 50);
  run.capture(delta(' '), 500);
  run.capture({ type: 'gui:tool', status: 'in_progress' }, 700);
  run.capture({ type: 'gui:tool', status: 'completed' }, 50000);
  run.capture({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'read' } } }, 60000);
  run.capture({ type: 'assistant', message: {} }, 60300);
  run.capture({ type: 'result', usage: { completion_tokens: 50 } }, 90000);
  assert.deepEqual(run.speedStats, { decodeMs: 500, decodeTokens: 50 });
  for (const subtype of ['stopped', 'error']) {
    const aborted = new ComposerRun();
    aborted.capture(delta(), 100);
    aborted.capture({ type: 'result', subtype, is_error: subtype === 'error', usage: { output_tokens: 1 } }, 300);
    assert.equal(aborted.speedStats, null);
  }
});

test('a cumulative result adds only output not covered by per-call measurements', () => {
  const run = new ComposerRun();
  run.capture(delta(), 800);
  run.capture({ type: 'assistant', message: { usage: { output_tokens: 20 } } }, 1000);
  run.capture(delta(), 4000);
  run.capture({ type: 'gui:usage', stepUsage: { output_tokens: 30 } }, 4300);
  run.capture({ type: 'gui:usage', usage: { output_tokens: 30 } }, 4400);
  assert.deepEqual(run.speedStats, { decodeMs: 500, decodeTokens: 50 });
  run.capture(delta(), 5000);
  run.capture({ type: 'result', usage: { output_tokens: 60 } }, 5200);
  assert.deepEqual(run.speedStats, { decodeMs: 700, decodeTokens: 60 });
});

test('a valid native result wins, while a missing timestamp cannot manufacture throughput', () => {
  const run = new ComposerRun();
  run.capture({ type: 'assistant', message: { usage: { output_tokens: 400 } } }, 100);
  run.capture(delta(), 200);
  run.capture({ type: 'assistant', message: { usage: { output_tokens: 50 } } }, 200);
  assert.equal(run.speedStats, null);
  run.capture(delta(), 300);
  run.capture({ type: 'result', usage: { output_tokens: 500 }, speedStats: { decodeMs: 1000, decodeTokens: 500 } }, 380);
  assert.deepEqual(run.speedStats, { decodeMs: 1000, decodeTokens: 500 });
  assert.equal(composerSpeed({ decodeMs: 1000, decodeTokens: -1 }), null);
});

test('the context sample is never a multi-call bill or a session speed update', () => {
  assert.equal(contextSample({ usage: { input_tokens: 150000 }, num_turns: 2 }), null);
  assert.equal(contextSample({ usage: { session_stats: { decodeMs: 1200, decodeTokens: 150 } } }), null);
  assert.deepEqual(contextSample({ usage: { input_tokens: 150000 }, lastCallUsage: {
    prompt_tokens: 100, cache_read_input_tokens: 200, output_tokens: 400, context_window: 5000 } }),
  { input_tokens: 300, context_window: 5000 });
});

test('ACP cumulative session usage becomes one bounded delta per visible turn', () => {
  const first = { totalTokens: 150, inputTokens: 100, outputTokens: 50, cachedReadTokens: 20, cachedWriteTokens: 10 };
  const second = { totalTokens: 280, inputTokens: 200, outputTokens: 80, cachedReadTokens: 50, cachedWriteTokens: 20 };
  assert.deepEqual(acpUsageDelta(first, null), {
    input_tokens: 70, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 10 });
  assert.deepEqual(acpUsageDelta(second, first), {
    input_tokens: 60, output_tokens: 30, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 });
  assert.deepEqual(acpUsageSnapshot(second), second);
  assert.equal(contextSample({ usage: second, turnMetrics: { usageScope: 'turn' } }), null);
});

test('ACP cache deltas remain unknown when the prior baseline omitted them', () => {
  const previous = { totalTokens: 150, inputTokens: 100, outputTokens: 50 };
  const current = { totalTokens: 280, inputTokens: 200, outputTokens: 80, cachedReadTokens: 50 };
  assert.deepEqual(acpUsageDelta(current, previous), { input_tokens: 100, output_tokens: 30 });
});

test('DSH session stats normalize and merge counts, timings and decode windows', () => {
  const full = { turns: 2, steps: 5, llmMs: 1200, toolMs: 300, ttftMs: 200, ttftSteps: 2,
    decodeMs: 800, decodeTokens: 400 };
  assert.deepEqual(normalizeStats(full), full);
  assert.deepEqual(normalizeStats({ decodeMs: 900, decodeTokens: 90 }),
    { decodeMs: 900, decodeTokens: 90 });
  assert.equal(normalizeStats({ decodeMs: 900 }), null);
  assert.deepEqual(normalizeStats({ turns: 1, decodeMs: 900, decodeTokens: 0 }), { turns: 1 });
  assert.equal(normalizeStats({ decodeMs: 0, decodeTokens: 0, steps: 0 }), null);
  assert.deepEqual(normalizeStats({ turns: 1, steps: 1 }), { turns: 1, steps: 1 });
  assert.deepEqual(mergeStats({ turns: 1, steps: 2, llmMs: 300, decodeMs: 200, decodeTokens: 20 },
    { turns: 1, steps: 1, llmMs: 100, toolMs: 50, decodeMs: 100, decodeTokens: 10 }),
  { turns: 2, steps: 3, llmMs: 400, toolMs: 50, decodeMs: 300, decodeTokens: 30 });
});

test('composer token formatting and honest cache-hit rounding match DSH', () => {
  assert.equal(compactTokens(517), '517');
  assert.equal(compactTokens(1000), '1K');
  assert.equal(compactTokens(1250), '1.3K');
  assert.equal(compactTokens(48500), '48.5K');
  assert.equal(compactTokens(128000), '128K');
  assert.equal(compactTokens(1240000), '1.2M');
  assert.equal(exactTokens(4450), '4,450');
  assert.equal(formatCacheHitPercent(0, 0), null);
  assert.equal(formatCacheHitPercent(0, 100), '0');
  assert.equal(formatCacheHitPercent(50, 100), '50');
  assert.equal(formatCacheHitPercent(2, 3), '67');
  assert.equal(formatCacheHitPercent(2, 3, 1), '66.7');
  assert.equal(formatCacheHitPercent(999, 1000, 0), '99.9');
  assert.equal(formatCacheHitPercent(199, 200, 0), '99.5');
  assert.equal(formatCacheHitPercent(1, 1000000, 0), '0');
  assert.match(formatCacheHitPercent(999999, 1000000, 0), /^99\.9+$/);
  assert.notEqual(formatCacheHitPercent(999999, 1000000, 0), '100');
  assert.equal(formatCacheHitPercent(1000000, 1000000, 0), '100');
});
