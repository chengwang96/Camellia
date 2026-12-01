'use strict';

// Presentation helpers for the Feishu live card. Everything here is a pure
// function of a read-model projection so it can be tested without a tenant.
// The card is the only place a Feishu user can see what the desktop is doing,
// so the text must stay short, specific and in the same language as the rest
// of the channel.

// Feishu documents roughly 30 KB per card. 6000 characters stays under that
// even for CJK content (3 bytes per character) and leaves room for the status
// line. Anything longer is delivered as a Markdown file instead of being
// truncated into a second, duplicated message.
const CARD_BODY_CHARS = 6000;
const IDLE_AFTER_MS = 20_000;

function formatDuration(value) {
  const ms = Number.isFinite(value) && value >= 0 ? value : 0;
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`;
}

function formatTokens(value) {
  const count = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  if (!count) return '';
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function formatCost(value) {
  const amount = Number.isFinite(value) ? value : 0;
  if (amount <= 0) return '';
  return amount < 0.01 ? `$${amount.toFixed(4)}` : `$${amount.toFixed(2)}`;
}

// MCP tools arrive as `mcp__server__tool`; the server prefix adds noise and
// hides the actual action, so keep only the last segment.
function shortToolName(value) {
  const name = String(value || '').trim().replace(/^mcp__[^_]+(?:_[^_]+)*?__/, '');
  return name.length > 28 ? name.slice(0, 27) + '…' : name;
}

function latestStep(process) {
  const entries = Array.isArray(process) ? process : [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry && (entry.type === 'tool' || entry.type === 'plan')) return entry;
  }
  return null;
}

// One line under the answer. It answers "is anything happening, and what?".
function progressLine({ process, startedAt, now = Date.now(), hasText = false } = {}) {
  const elapsed = Number.isFinite(startedAt) && startedAt > 0
    ? Math.max(0, now - startedAt) : 0;
  const suffix = elapsed ? ` · 已 ${formatDuration(elapsed)}` : '';
  const step = latestStep(process);
  if (step?.type === 'plan') return '正在按计划执行' + suffix;
  if (step?.type === 'tool') {
    const name = shortToolName(step.title) || '工具';
    // A failed step is not a failed turn: the model usually retries. Do not
    // make a running card look terminal while work continues.
    if (step.status === 'failed') return `上一步失败，正在继续${suffix}`;
    if (step.status === 'in_progress' || !step.status) return `正在执行 · ${name}${suffix}`;
    return (hasText ? '正在生成回复' : `等待模型 · ${name} 已完成`) + suffix;
  }
  if (hasText) return '正在生成回复' + suffix;
  return (elapsed >= IDLE_AFTER_MS ? '等待模型' : '正在思考') + suffix;
}

function turnState(details) {
  const state = details?.state;
  return state === 'error' ? 'error' : state === 'stopped' ? 'stopped' : 'complete';
}

function detailTokens(details) {
  const request = details?.requestUsage;
  if (Number.isFinite(request?.total) && request.total > 0) return request.total;
  const usage = details?.usage;
  if (!usage || typeof usage !== 'object') return 0;
  return ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
    .reduce((sum, key) => sum + (Number.isFinite(usage[key]) && usage[key] > 0 ? usage[key] : 0), 0);
}

// The closing line of a turn: cost of waiting, not a dashboard. Keep it to a
// single line so it never competes with the answer.
function turnSummary({ details, context, artifactCount = 0, state: explicitState } = {}) {
  const parts = [];
  const state = explicitState === 'completed' ? 'complete' : explicitState || turnState(details);
  parts.push(state === 'error' ? '出错' : state === 'stopped' ? '已停止' : '已完成');
  if (Number.isFinite(details?.duration_ms) && details.duration_ms >= 0)
    parts.push(formatDuration(details.duration_ms));
  const tokens = detailTokens(details);
  if (tokens) parts.push(`${formatTokens(tokens)} tokens`);
  const cost = formatCost(details?.total_cost_usd);
  if (cost) parts.push(cost);
  if (Number.isFinite(context?.cap) && context.cap > 0 && Number.isFinite(context?.used) && context.used >= 0) {
    const percent = Math.min(999, Math.round((context.used / context.cap) * 100));
    parts.push(`上下文 ${percent}%`);
  }
  if (artifactCount > 0) parts.push(`${artifactCount} 个产物`);
  return parts.join(' · ');
}

// The Feishu chat is a single column shared by every conversation this bot
// touches, so the card must say which conversation it belongs to.
function cardTitle(value, limit = 24) {
  const title = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  if (!title) return 'Camellia';
  return title.length > limit ? title.slice(0, limit - 1) + '…' : title;
}

function splitForCard(text, limit = CARD_BODY_CHARS) {
  const full = String(text || '').trim();
  if (full.length <= limit) return { head: full, rest: '' };
  let cut = full.lastIndexOf('\n', limit);
  if (cut < Math.floor(limit * 0.5)) cut = limit;
  return { head: full.slice(0, cut).trimEnd(), rest: full.slice(cut).trim() };
}

// A stable, readable attachment name. The sequence keeps two answers with the
// same title from overwriting each other.
function fullTextName(title, seq) {
  const base = String(title || '')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'camellia-answer';
  return `${base}-${Number.isSafeInteger(seq) && seq > 0 ? seq : 'latest'}.md`;
}

module.exports = {
  CARD_BODY_CHARS,
  IDLE_AFTER_MS,
  cardTitle,
  detailTokens,
  formatCost,
  formatDuration,
  formatTokens,
  fullTextName,
  progressLine,
  shortToolName,
  splitForCard,
  turnState,
  turnSummary,
};
