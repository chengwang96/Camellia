'use strict';

// Only provider counts belong in the meters. The transcript token estimate
// used for compaction has a different meaning and must never be added here.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CamelliaComposerUsage = api;
})(typeof window === 'object' ? window : globalThis, function () {
  const keys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
  const incompleteKeys = {
    input_tokens: '_inputIncomplete',
    cache_read_input_tokens: '_cacheReadIncomplete',
    cache_creation_input_tokens: '_cacheWriteIncomplete',
  };
  const incompleteKeysList = Object.values(incompleteKeys);
  const count = value => Number.isFinite(value) && value >= 0;

  function normalize(raw) {
    if (!raw) return null;
    const values = [raw.input_tokens ?? raw.prompt_tokens ?? raw.inputTokens,
      raw.output_tokens ?? raw.completion_tokens ?? raw.outputTokens,
      raw.cache_read_input_tokens ?? raw.cache_read_tokens ?? raw.cacheReadTokens,
      raw.cache_creation_input_tokens ?? raw.cache_write_tokens ?? raw.cacheWriteTokens];
    const usage = {};
    let present = false;
    for (let i = 0; i < keys.length; i++) if (count(values[i])) {
      usage[keys[i]] = values[i];
      present = true;
    }
    if (!present) return null;
    for (const key of incompleteKeysList) if (raw[key] === true) usage[key] = true;
    return usage;
  }

  // Missing buckets stay unknown. Once known and unknown samples are mixed,
  // retain that fact instead of presenting the known subtotal as complete.
  function sum(left, right) {
    const usage = { ...left };
    const leftPresent = keys.some(key => count(left?.[key]));
    const rightPresent = keys.some(key => count(right?.[key]));
    for (const key of keys) if (count(right?.[key])) usage[key] = (usage[key] || 0) + right[key];
    for (const [key, flag] of Object.entries(incompleteKeys)) {
      if (left?.[flag] || right?.[flag] || leftPresent && rightPresent && count(left?.[key]) !== count(right?.[key])) usage[flag] = true;
    }
    return usage;
  }

  function incomplete(raw) {
    return Object.fromEntries(incompleteKeysList.filter(key => raw?.[key] === true).map(key => [key, true]));
  }

  function isAcpSessionUsage(raw) {
    return count(raw?.totalTokens) && count(raw?.inputTokens) && count(raw?.outputTokens);
  }

  // ACP's optional PromptResponse.usage is cumulative across a native session.
  // Convert it at the engine boundary into Camellia's per-turn canonical bill.
  function acpUsageDelta(raw, previous) {
    if (!isAcpSessionUsage(raw)) return normalize(raw);
    const prior = isAcpSessionUsage(previous) ? previous : null;
    const delta = (current, before) => Math.max(0, current - (before || 0));
    const usage = {
      input_tokens: delta(raw.inputTokens, prior?.inputTokens),
      output_tokens: delta(raw.outputTokens, prior?.outputTokens),
    };
    for (const [key, alias] of [
      ['cache_read_input_tokens', 'cachedReadTokens'],
      ['cache_creation_input_tokens', 'cachedWriteTokens'],
    ]) {
      if (count(raw[alias]) && (!prior || count(prior[alias])))
        usage[key] = delta(raw[alias], prior?.[alias]);
    }
    usage.input_tokens = Math.max(0, usage.input_tokens
      - (usage.cache_read_input_tokens || 0) - (usage.cache_creation_input_tokens || 0));
    return usage;
  }

  function acpUsageSnapshot(raw) {
    if (!isAcpSessionUsage(raw)) return null;
    const snapshot = { totalTokens: raw.totalTokens, inputTokens: raw.inputTokens, outputTokens: raw.outputTokens };
    for (const key of ['cachedReadTokens', 'cachedWriteTokens']) if (count(raw[key])) snapshot[key] = raw[key];
    return snapshot;
  }

  function contextTokens(raw) {
    const usage = normalize(raw);
    return (usage?.input_tokens || 0) + (usage?.cache_read_input_tokens || 0) + (usage?.cache_creation_input_tokens || 0);
  }

  // A multi-call result is a bill, not an occupancy sample. Prefer the last
  // call, including an explicit engine window even if the call has no count.
  function contextSample(row) {
    const aggregate = row.num_turns > 1 || row.turnMetrics?.multipleCalls || row.turnMetrics?.usageScope === 'turn'
      || isAcpSessionUsage(row.usage);
    const raw = row.lastCallUsage || (aggregate ? null : row.usage);
    const used = contextTokens(raw);
    const cap = raw?.context_window;
    if (!used && !(count(cap) && cap > 0)) return null;
    return { input_tokens: used, ...(count(cap) && cap > 0 ? { context_window: cap } : {}) };
  }

  function validSpeed(stats) {
    return count(stats?.decodeTokens) && count(stats?.decodeMs) && stats.decodeMs > 0;
  }

  const statsFields = {
    turns: true, steps: true, llmMs: false, toolMs: false,
    ttftMs: false, ttftSteps: true, decodeMs: false, decodeTokens: false,
  };

  // DSH sessionStats view: counts and wall-time sums, with decode fields kept
  // as a pair. Partial legacy snapshots (decode only) remain valid.
  function normalizeStats(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const stats = {};
    for (const [key, integer] of Object.entries(statsFields)) {
      const value = raw[key];
      if (count(value) && (!integer || Number.isSafeInteger(value))) stats[key] = value;
    }
    const timed = stats.decodeMs !== undefined && stats.decodeMs > 0
      && stats.decodeTokens !== undefined && stats.decodeTokens > 0;
    if (!timed) {
      delete stats.decodeMs;
      delete stats.decodeTokens;
    }
    const meaningful = Object.keys(statsFields).filter(key => stats[key] > 0);
    return meaningful.length ? stats : null;
  }

  function validStats(stats) {
    return Boolean(normalizeStats(stats));
  }

  function mergeStats(left, right) {
    const a = normalizeStats(left), b = normalizeStats(right);
    if (!a) return b ? { ...b } : null;
    if (!b) return { ...a };
    const merged = {};
    for (const key of Object.keys(statsFields)) {
      if (a[key] === undefined && b[key] === undefined) continue;
      merged[key] = (a[key] || 0) + (b[key] || 0);
    }
    return normalizeStats(merged);
  }

  // DSH StatsPills `billedInputTokens`: the three disjoint prompt-side billing buckets.
  function billedInputTokens(usage) {
    if (!usage || typeof usage !== 'object') return 0;
    const first = (...values) => values.find(count) || 0;
    return first(usage.input_tokens, usage.inputTokens)
      + first(usage.cache_read_input_tokens, usage.cache_read_tokens, usage.cacheReadTokens)
      + first(usage.cache_creation_input_tokens, usage.cache_write_tokens, usage.cacheWriteTokens);
  }

  function roundedPercentUnits(cacheReadTokens, denominator, decimalPlaces) {
    const unitsPerPercent = decimalPlaces === 0 ? 1 : 10;
    const scale = unitsPerPercent * 100;
    const doubledScale = scale * 2;
    const denominatorQuotient = Math.floor(denominator / doubledScale);
    const denominatorRemainder = denominator % doubledScale;
    let lower = 0, upper = scale;
    while (lower < upper) {
      const candidate = Math.floor((lower + upper + 1) / 2);
      const factor = candidate * 2 - 1;
      const threshold = factor * denominatorQuotient
        + Math.ceil(factor * denominatorRemainder / doubledScale);
      if (cacheReadTokens >= threshold) lower = candidate;
      else upper = candidate - 1;
    }
    return lower;
  }

  function displayPercentUnits(units, decimalPlaces) {
    if (decimalPlaces === 0) return String(units);
    const whole = Math.floor(units / 10);
    const tenths = units % 10;
    return tenths === 0 ? String(whole) : `${whole}.${tenths}`;
  }

  // Port of DSH's formatCacheHitPercent: a partial hit never rounds to 100%.
  function formatCacheHitPercent(cacheReadTokens, promptTokens, decimalPlaces = 0) {
    if (!(promptTokens > 0)) return null;
    const read = Math.max(0, Number(cacheReadTokens) || 0);
    const missedInputTokens = promptTokens - read;
    if (missedInputTokens <= 0) return '100';
    const roundedUnits = roundedPercentUnits(read, promptTokens, decimalPlaces);
    const fullHitUnits = decimalPlaces === 0 ? 100 : 1_000;
    if (roundedUnits < fullHitUnits) return displayPercentUnits(roundedUnits, decimalPlaces);
    let distinguishingPlaces = 1;
    let scaledDoubleGap = missedInputTokens * 200;
    const denominatorTens = Math.floor(promptTokens / 10);
    while (scaledDoubleGap <= denominatorTens) {
      scaledDoubleGap *= 10;
      distinguishingPlaces += 1;
    }
    const denominatorOnes = promptTokens % 10;
    let roundedLoss = 5;
    for (let loss = 1; loss < 5; loss += 1) {
      const factor = loss * 2 + 1;
      const threshold = factor * denominatorTens + Math.floor(factor * denominatorOnes / 10);
      if (scaledDoubleGap <= threshold) {
        roundedLoss = loss;
        break;
      }
    }
    return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`;
  }

  // DSH formatTokens: 517 / 12.2K / 128K / 1.2M.
  function compactTokens(value) {
    const scaled = candidate => candidate >= 100
      ? String(Math.round(candidate))
      : String(Math.round(candidate * 10) / 10);
    if (value < 1_000) return String(value);
    if (value < 1_000_000) return scaled(value / 1_000) + 'K';
    return scaled(value / 1_000_000) + 'M';
  }

  function exactTokens(value) {
    return Math.round(value).toLocaleString('en-US');
  }

  // Immutable so a history revision can restore its pre-request checkpoint.
  function addReply(previous, row) {
    const next = { ...previous };
    const usage = normalize(row.usage);
    if (usage) {
      if (row.background) {
        next.background = sum(previous?.background, usage);
        next.background.turns = (previous?.background?.turns || 0) + 1;
      } else next.main = sum(previous?.main, usage);
    }
    const speed = row.turnMetrics?.speedStats;
    if (validSpeed(speed)) next.speedStats = {
      decodeMs: (previous?.speedStats?.decodeMs || 0) + speed.decodeMs,
      decodeTokens: (previous?.speedStats?.decodeTokens || 0) + speed.decodeTokens,
    };
    const sample = contextSample(row);
    if (sample) {
      next.context = sample;
      // These identifiers share a fixed-size index header with the counts.
      if (typeof row.engine === 'string' && row.engine.length <= 20) next.contextEngine = row.engine;
      else delete next.contextEngine;
      const model = row.turnMetrics?.model;
      if (typeof model === 'string' && model.length <= 128) next.contextModel = model;
      else delete next.contextModel;
    }
    return next;
  }

  return { keys, normalize, sum, incomplete, isAcpSessionUsage, acpUsageDelta, acpUsageSnapshot,
    contextTokens, contextSample, validSpeed, normalizeStats, validStats, mergeStats,
    billedInputTokens, formatCacheHitPercent, compactTokens, exactTokens, addReply };
});
