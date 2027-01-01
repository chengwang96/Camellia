'use strict';

// A provider can end a turn normally while reporting that its output budget
// ended the prose. Callers use this before saving a final answer, so a half
// sentence is never presented as completed.

const LENGTH_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens']);

function isOutputTruncation(reason) {
  return LENGTH_REASONS.has(String(reason || '').trim().toLowerCase());
}

module.exports = { LENGTH_REASONS, isOutputTruncation };
