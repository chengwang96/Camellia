'use strict';

// Reply status shared by the desktop Home and conversation list. A failed turn
// is terminal like an unread reply, so it can outlive the engine process that
// produced it. Only this small projection is persisted; transcripts, tool
// output and provider payloads stay in the conversation history.
const STATUS_VERSION = 1;
const ERROR_TEXT_LIMIT = 2000;

function errorText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, ERROR_TEXT_LIMIT);
}

function failedStatus(value, engine = '') {
  const error = errorText(value);
  return { version: STATUS_VERSION, state: 'failed', at: Date.now(), engine, ...(error ? { error } : {}) };
}

function resolveStatus(value) {
  if (!value || value.version !== STATUS_VERSION || !['failed', 'recovered'].includes(value.state)) return null;
  const at = Number.isSafeInteger(value.at) && value.at >= 0 ? value.at : 0;
  const engine = typeof value.engine === 'string' ? value.engine : '';
  const error = errorText(value.error);
  return { version: STATUS_VERSION, state: value.state, at, engine, ...(error ? { error } : {}) };
}

function replyState(value) {
  const status = resolveStatus(value);
  return status?.state === 'failed' ? 'failed' : null;
}

module.exports = { STATUS_VERSION, ERROR_TEXT_LIMIT, failedStatus, resolveStatus, replyState };
