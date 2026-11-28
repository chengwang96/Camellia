'use strict';

const MAX_TEXT = 12_000;
const MAX_CHUNK = 20_000;

// Keep fenced code and tables intact when possible. Splitting a table at an
// arbitrary line makes the second half render as paragraphs in Feishu.
function splitBlocks(source, limit = MAX_TEXT) {
  const text = String(source || '').trim();
  if (!text) return [];
  if (text.length <= limit) return [text];
  const lines = text.split('\n'), chunks = [];
  let current = '', fence = null;
  const flush = () => {
    if (current.trim()) chunks.push(current.trimEnd());
    current = '';
  };
  for (const line of lines) {
    const marker = /^\s*(```|~~~)/.exec(line);
    if (marker) fence = fence === marker[1] ? null : fence ? fence : marker[1];
    if (current.length + line.length + 1 > limit && current.trim()) flush();
    current += line + '\n';
  }
  flush();
  return chunks;
}

// A single line can exceed the per-message limit on its own (for example a
// minified JSON or a long URL-free code line). Split that line without losing
// characters, preferring a nearby whitespace boundary, and keep the result
// below the hard Feishu content cap.
function splitText(source, limit = MAX_TEXT) {
  const blocks = splitBlocks(source, Math.min(limit, MAX_CHUNK));
  const chunks = [];
  for (const block of blocks) {
    let rest = block;
    while (rest.length > limit) {
      let cut = rest.lastIndexOf('\n', limit);
      if (cut <= 0) cut = rest.lastIndexOf(' ', limit);
      if (cut <= 0) cut = limit;
      chunks.push(rest.slice(0, cut).trimEnd());
      rest = rest.slice(cut).replace(/^\s+/, '');
    }
    if (rest.trim()) chunks.push(rest.trim());
  }
  return chunks;
}

function messageContent(text) {
  const value = String(text || '').trim();
  return JSON.stringify({ text: value.slice(0, MAX_CHUNK) });
}

// Feishu post content can carry Markdown, including fenced code and GFM
// tables. Returning one language block keeps the API shape valid even when the
// source is short; the caller falls back to plain text if the client rejects it.
function richContent(text) {
  return JSON.stringify({ zh_cn: { content: [[{ tag: 'md', text: String(text || '').slice(0, MAX_CHUNK) }]] } });
}

function safeError(error) {
  const value = String(error?.message || error || 'Feishu request failed');
  return value
    .replace(/cli_[A-Za-z0-9_-]{8,}/g, 'cli_***')
    .replace(/[A-Za-z0-9_-]{24,}/g, '***')
    .slice(0, 1000);
}

module.exports = { MAX_TEXT, MAX_CHUNK, splitBlocks, splitText, messageContent, richContent, safeError };
