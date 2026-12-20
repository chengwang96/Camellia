'use strict';

// DSH reports whole-session decode throughput: provider output tokens over
// first-token -> settled-message time, accumulated per completed assistant
// step. Prompt time, tool time, and idle gaps after a settled step are excluded.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CamelliaComposerSpeed = api;
})(typeof window === 'object' ? window : globalThis, function () {
  function outputTokens(usage) {
    const value = usage?.output_tokens ?? usage?.completion_tokens ?? usage?.outputTokens;
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  }

  function hasToken(event) {
    if (event?.type === 'content_block_start') {
      const block = event.content_block;
      return block?.type === 'tool_use' ? Boolean(block.name) : Boolean(block?.text || block?.thinking);
    }
    if (event?.type !== 'content_block_delta') return false;
    const delta = event.delta;
    const key = { text_delta: 'text', thinking_delta: 'thinking', input_json_delta: 'partial_json' }[delta?.type];
    return Boolean(key && typeof delta[key] === 'string' && delta[key].length > 0);
  }

  function addStep(stats, step) {
    const tokens = outputTokens(step?.usage);
    const start = Number(step?.startedAt);
    const first = Number(step?.firstTokenAt);
    const completed = Number(step?.completedAt);
    if (tokens === null || !Number.isFinite(start) || !Number.isFinite(first) || !Number.isFinite(completed)
        || first < start || completed <= first) return stats || { decodeMs: 0, decodeTokens: 0 };
    const current = stats || { decodeMs: 0, decodeTokens: 0 };
    return {
      decodeMs: current.decodeMs + (completed - first),
      decodeTokens: current.decodeTokens + tokens,
    };
  }

  function composerSpeed(stats) {
    if (!Number.isFinite(stats?.decodeMs) || stats.decodeMs <= 0
        || !Number.isFinite(stats.decodeTokens) || stats.decodeTokens <= 0) return null;
    const tokens = stats.decodeTokens;
    return {
      tokens,
      elapsedMs: stats.decodeMs,
      rate: tokens / (stats.decodeMs / 1000),
    };
  }

  function composerSpeedText(speed) {
    if (!speed) return '';
    return formatTokensPerSecond(speed.rate) + ' tok/s';
  }

// DSH's message-chrome formatter: whole tokens from ten up, one decimal below.
// The branch is on the raw rate, so 9.96 still rounds to the displayed "10".
  function formatTokensPerSecond(rate) {
    const clamped = Math.max(0, Number(rate) || 0);
    return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
  }

  return { outputTokens, hasToken, addStep, composerSpeed, composerSpeedText, formatTokensPerSecond };
});
