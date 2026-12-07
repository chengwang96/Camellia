'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { contextOverflow, contextOverflowText, contextError, contextTokenLimit, contextRecoveryText } = require('../src/shared/context-overflow');

test('context recovery includes failed summaries without mistaking rate limits for overflow', () => {
  for (const text of ['Compaction summary request limit reached', 'Context recovery failed',
    'The conversation is still too large after automatic compaction.', 'The compacted context does not fit the target model.',
    'maximum context length is 8192 tokens']) assert.equal(contextRecoveryText(text), true, text);
  for (const text of ['Engine unavailable', 'Connection failed', 'Too many requests',
    'Request too large on tokens per min (TPM)']) assert.equal(contextRecoveryText(text), false, text);
});

test('Claude autocompact thrashing offers recovery without becoming an overflow signal', () => {
  const text = 'Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. '
    + 'A file being read or a tool output is likely too large for the context window. Try reading in smaller chunks, or use /clear to start fresh.';
  assert.equal(contextRecoveryText(text), true);
  // Automatic compaction already failed here; a provider-overflow positive
  // would start another summary the engine just refused to perform.
  assert.equal(contextOverflowText(text), false);
  assert.equal(contextOverflow({ is_error: true, result: text }), false);
});

test('HTTP request-body limits never reduce the model token window', () => {
  // Codex surfaces a local router 413 as `unexpected status 413 Payload Too
  // Large`. A large base64 image in an earlier tool result can trigger it while
  // the native thread still has plenty of token context. Halving the context
  // budget on every retry eventually makes even a short continuation fail.
  for (const text of [
    'unexpected status 413 Payload Too Large: {"error":{"message":"Request Entity Too Large (ref: 3cb0baee)","type":"api_error"}}',
    'HTTP 413: Request Entity Too Large',
    'Request exceeded the size limit',
    'The request body is too large',
  ]) {
    assert.equal(contextOverflowText(text), false, text);
    assert.equal(contextOverflow({ is_error: true, result: text }), false, text);
    assert.equal(contextTokenLimit(text), null, text);
  }
});

test('recovery-only failures never count as provider context overflow', () => {
  for (const text of [
    'The continuation is still too large after compaction. The original history is retained.',
    'Context recovery failed: The continuation is still too large after compaction.',
  ]) {
    assert.equal(contextOverflowText(text), false, text);
    assert.equal(contextOverflow({ is_error: true, result: text }), false, text);
  }
});

test('cancelled summaries do not offer context recovery', () => {
  for (const text of ['Compaction canceled', 'Compaction cancelled',
    'Compaction canceled; the original conversation is retained.',
    'Failed to start: Compaction canceled', 'Could not resend: Compaction canceled',
    'Request canceled before sending', 'Canceled', 'Cancelled']) {
    assert.equal(contextRecoveryText(text), false, text);
  }
  for (const text of ['Could not cancel compaction: connection lost',
    'Compaction failed after request was canceled', 'Compaction summary request limit reached']) {
    assert.equal(contextRecoveryText(text), true, text);
  }
});

// Real provider wordings that mean "this request is over a context limit".
const overflow = [
  'maximum context length is 8192 tokens',
  "This model's maximum context length is 16385 tokens. However, your messages resulted in 20000 tokens.",
  'Request failed: context_length_exceeded, maximum context length reached',
  'Invalid request: context length exceeds the window',
  'Internal error: turn failed: pi-ai detected context overflow',
  'The input token count (250000) exceeds the maximum number of tokens allowed (1048576).',
  'Input token count exceeds the maximum number of tokens.',
  'Your request exceeded the maximum input length.',
  'This model supports at most 1048576 input tokens.',
  'Input is too long.',
  'prompt is too long: 300000 tokens > 200000 maximum',
  'The request is invalid: prompt token count of 200000 exceeds the limit of 128000',
  'Input is longer than the model context length.',
  'range of input length should be [1, 1048576]',
  'Request payload size exceeds the limit: 1048576 bytes',
  'Input exceeds the maximum length of 1048576 characters.',
  'too many tokens',
  'The request is too large for the model',
];

// Similar-looking messages that are not context errors: billing/rate limits, a
// declared window, an output budget, or ordinary usage reporting. A false
// positive here would spend a summary request the provider never asked for.
const unrelated = [
  'Request too large for model gpt-4o in organization org-x on tokens per min (TPM): Limit 10000, Used 20000',
  'Maximum tokens per request: 4096',
  'max_tokens is the output budget for this turn',
  'context window: 200000 tokens',
  'The assistant used 12345 tokens in this reply.',
  'Token usage: 5000 input, 800 output',
  'Please increase your rate limit quota.',
  'Compaction summary request limit reached',
  'Connection failed or timed out',
];

test('context overflow recognizes provider wordings', () => {
  for (const message of overflow) {
    assert.ok(contextOverflowText(message), message);
    assert.equal(contextOverflow({ is_error: true, result: message }), true, message);
  }
});

test('context overflow ignores unrelated provider errors', () => {
  for (const message of unrelated) {
    assert.ok(!contextOverflowText(message), message);
    assert.equal(contextOverflow({ is_error: true, result: message }), false, message);
  }
});

test('context overflow requires an error result', () => {
  assert.equal(contextOverflow({ result: 'maximum context length is 8192 tokens' }), false);
  assert.equal(contextOverflow({ is_error: false, result: 'maximum context length is 8192 tokens' }), false);
  assert.equal(contextOverflow({ is_error: true, result: '' }), false);
});

test('capacity errors use the shared recognizer while requiring structured 400/422 evidence', () => {
  for (const message of overflow.filter(message => !/bytes/.test(message))) {
    assert.equal(contextError(400, { error: { type: 'invalid_request_error', message } })?.kind, 'context', message);
  }
  for (const code of ['context_length_exceeded', 'context_window_exceeded', 'input_too_long', 'prompt_too_long'])
    assert.equal(contextError(422, { error: { code } })?.kind, 'context');
  for (const message of [...unrelated, 'Request payload size exceeds the limit: 1048576 bytes',
    'Request too large on tokens per min (TPM). Maximum context length is 1000000 tokens.']) {
    assert.equal(contextError(400, { error: { message } }), null, message);
  }
  for (const status of [200, 401, 403, 413, 429, 500, 502])
    assert.equal(contextError(status, { error: { code: 'context_length_exceeded' } }), null);
  assert.equal(contextError(400, 'Input is too long.'), null);
});

test('numeric evidence separates input limits from context windows and rejects output or character counts', () => {
  assert.deepEqual(contextTokenLimit('maximum context length is 32,768 tokens'), { tokens: 32768, scope: 'context' });
  for (const message of [
    'The input token count (120000) exceeds the maximum number of tokens allowed (100000).',
    'prompt is too long: 120000 tokens > 100000 maximum',
    'The request is invalid: prompt token count of 120000 exceeds the limit of 100000',
    'This model supports at most 100000 input tokens.',
    'Input exceeds the maximum input length of 100000 tokens.',
  ]) assert.deepEqual(contextTokenLimit(message), { tokens: 100000, scope: 'input' }, message);
  for (const message of ['Input is too long.', 'Maximum tokens per request: 4096',
    'Input exceeds the maximum length of 1048576 characters.', 'Input exceeds maximum input length of 1048576 characters.',
    'Request payload size exceeds the limit: 1048576 bytes']) assert.equal(contextTokenLimit(message), null, message);
  assert.deepEqual(contextError(400, { error: { message: 'prompt is too long: 120000 tokens > 100000 maximum' } }),
    { kind: 'context', declared: null, inputLimit: 100000 });
});
