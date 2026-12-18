'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CamelliaContextOverflow = factory();
})(typeof window === 'object' ? window : globalThis, function () {

// Recognizing a provider context error has to tolerate the many wordings
// suppliers use. Two classes of message matter: the model's declared window
// ("maximum context length is N tokens") and the per-request input cap
// ("the input token count (...) exceeds the maximum number of tokens
// allowed", Anthropic's "Input is too long.", and Codex's "exceeds the
// maximum length of N characters"). Anything else, such as rate limits or an
// output-budget error like "maximum tokens per request", must not match: a
// false positive triggers a summary the provider never asked for.
const CONTEXT_OVERFLOW_SOURCES = [
  'context[_ ]?(?:length|window)[^ ]*.{0,20}(?:exceed|too|limit)',
  'context overflow',
  '(?:input|prompt)_too_long',
  'maximum context',
  'exceeds? the (?:maximum|model) context',
  'prompt is too long',
  'input is too long',
  'input length[^.]{0,20}(?:exceed|limit|too|should)',
  'input (?:length|size)[^.]{0,60}\\d{3,}',
  'input token count[^.]{0,60}(?:exceed|over|larger|greater|limit)',
  'token count[^.]{0,60}(?:exceed|over|larger|greater|limit)',
  '(?:exceed|over|larger than|greater than)[^.]{0,40}(?:maximum|model|allowed|permitted)[^.]{0,40}tokens?',
  'tokens?[^.]{0,40}(?:exceed|over|larger than|greater than)[^.]{0,40}(?:maximum|limit|allowed|permitted)',
  '(?:maximum|max) (?:number of )?tokens?[^.]{0,20}(?:allowed|supported|permitted)',
  'support(?:s|ed)? (?:at most|up to) [\\d,]+ (?:input )?tokens',
  'exceed\\w*[^.]{0,30}maximum (?:input|prompt) (?:length|tokens?)',
  '(?:input|prompt)[^.]{0,30}(?:longer|larger|greater) than[^.]{0,30}(?:context|limit|window)',
  'exceeds the maximum length of [\\d,]+ characters',
  'payload size exceeds',
  'too many tokens',
  'request.{0,10}too (?:large|long)',
];
const CONTEXT_OVERFLOW = new RegExp(CONTEXT_OVERFLOW_SOURCES.join('|'), 'i');
const RECOVERY_FAILURE = /^Context recovery failed:|^The continuation is still too large after compaction\./i;

// "Request too large ... on tokens per min (TPM)" is an OpenAI rate limit, not
// a context error. Rate limits, quota and concurrency messages never trigger a
// compaction even though they mention size or limits.
const RATE_LIMIT = /tokens? per (?:min|minute|hour|day)|(?:TPM|RPM|RPD)\b|rate[ _-]?limit|too many requests|quota|concurren/i;

// An HTTP request-body limit is a transport limit, not evidence of the model's
// token window. Codex reports the router's 413 as "Payload Too Large", and a
// large base64 image can hit that while the native thread still has plenty of
// context left. Treating it as an overflow halves the learned budget on every
// retry until even a short continuation cannot fit.
const REQUEST_BODY_LIMIT = /payload (?:too|is too) large|request entity too large|request (?:body|entity)[^.]{0,40}(?:too large|exceed\w*|limit)|exceeded the size limit/i;

const textOf = value => typeof value?.result === 'string' ? value.result : String(value?.result ?? value ?? '');
// A provider error that names the limit is a budget signal; a bare rate limit or
// an unrelated failure is not. Both consumers share this predicate, so a
// message either is a context error everywhere or nowhere.
const contextOverflowText = value => {
  const text = String(value ?? '');
  // A recovery that failed because the compacted prompt still did not fit is
  // not provider evidence of a smaller model window. Treating it as overflow
  // halves the learned budget repeatedly until a healthy 1M-token route looks
  // like a few-thousand-token model.
  return CONTEXT_OVERFLOW.test(text) && !RATE_LIMIT.test(text) && !REQUEST_BODY_LIMIT.test(text)
    && !RECOVERY_FAILURE.test(text.trim());
};
const contextOverflow = event => Boolean(event?.is_error) && contextOverflowText(textOf(event));

// Extract only an explicitly named token limit, never the rejected input count,
// an output allowance, or a byte/character limit. Input and total-context limits
// remain distinct even though either can constrain an input budget.
function contextTokenLimit(value) {
  const text = String(value ?? '');
  if (!contextOverflowText(text)) return null;
  const context = /(?:maximum context (?:length|window)|context (?:length|window) limit)(?:\s+(?:is|of))?[\s:=]*(\d[\d,]*)\s*tokens?\b/i.exec(text);
  const input = /(?:maximum|max) input tokens(?:\s+(?:is|of))?[\s:=]*(\d[\d,]*)/i.exec(text)
    || /(?:maximum|max) input length(?:\s+(?:is|of))?[\s:=]*(\d[\d,]*)\s*tokens?\b/i.exec(text)
    || /input token count[^\n]{0,160}?(?:maximum (?:number of )?tokens (?:allowed|supported)|limit)(?:\s+(?:is|of))?[\s:=(]*(\d[\d,]*)/i.exec(text)
    || /(?:prompt|input) (?:is too long|token count)[^\n]{0,80}?(?:>|exceeds the limit of)\s*(\d[\d,]*)/i.exec(text)
    || /supports? (?:at most|up to)\s*(\d[\d,]*)\s+input tokens\b/i.exec(text);
  const match = context || input;
  const tokens = Number(match?.[1]?.replaceAll(',', ''));
  return Number.isSafeInteger(tokens) && tokens > 0 ? { tokens, scope: context ? 'context' : 'input' } : null;
}

function contextError(status, detail) {
  if (![400, 422].includes(status)) return null;
  let error;
  try { const body = typeof detail === 'string' ? JSON.parse(detail) : detail; error = body?.error || body; } catch { return null; }
  const message = String(error?.message || '');
  const code = String(error?.code || error?.type || '');
  // HTTP/body limits cannot establish a model capacity, even if a gateway uses
  // status 400. Rate-limit wording takes precedence over an incidental limit.
  if (RATE_LIMIT.test(code + ' ' + message) || REQUEST_BODY_LIMIT.test(code + ' ' + message)
      || /\b(?:bytes?|payload|request body)\b/i.test(message)) return null;
  if (!contextOverflowText(code + ' ' + message)) return null;
  const limit = contextTokenLimit(message);
  return { kind: 'context', declared: limit?.scope === 'context' ? limit.tokens : null,
    ...(limit?.scope === 'input' ? { inputLimit: limit.tokens } : {}) };
}

// Claude Code stops automatic compaction after the context refills within a few
// turns of each of several consecutive compacts. The provider never rejected a
// request, and automatic compaction is exactly what already failed, so this is
// a recovery choice (manual compaction or a Markdown handoff), not an overflow
// signal that should start another summary automatically.
const AUTOCOMPACT_THRASHING = /autocompact is thrashing|context refilled to the (?:context )?limit within \d+ turns?/i;

// Match cancellation outcomes, not arbitrary failures that happen to mention
// cancellation (for example, "Could not cancel compaction: connection lost").
const requestCancelledText = value => /^(?:(?:Failed to start|Could not resend):\s*)?(?:(?:(?:Compaction|Request) cancel(?:l)?ed(?: before sending|; the original conversation is retained\.)?|Handoff cancel(?:l)?ed(?:\. The Markdown file and original conversation are retained\.)?)|cancel(?:l)?ed)[.!]?$/i.test(String(value ?? '').trim());

// Recovery choices also apply when summarization itself failed, even though
// that failure must never be treated as a provider context-overflow signal.
const contextRecoveryText = value => !requestCancelledText(value) && (contextOverflowText(value) || AUTOCOMPACT_THRASHING.test(String(value ?? ''))
  || /\bcompaction\b|\bcontext recovery\b|\bconversation (?:is |was )?(?:still )?too large\b|\bcompacted context\b/i.test(String(value ?? '')));

// Engines append this paragraph for clients that have no recovery controls.
// The workbench shows the same choices beside the error, so it strips the
// paragraph from visible text instead of repeating the instructions.
const RECOVERY_ADVICE = 'The original history is retained. Try manual compaction, switch to a larger-context model, or continue in a new conversation. Split oversized messages or attachments. Files and external actions have not been rolled back.';
const recoverySummary = value => {
  const text = String(value ?? '');
  const index = text.indexOf(RECOVERY_ADVICE);
  return (index < 0 ? text : text.slice(0, index)).trim();
};

return { CONTEXT_OVERFLOW_SOURCES, RATE_LIMIT, REQUEST_BODY_LIMIT, contextOverflow, contextOverflowText, contextTokenLimit, contextError,
  requestCancelledText, contextRecoveryText, RECOVERY_ADVICE, recoverySummary };
});
