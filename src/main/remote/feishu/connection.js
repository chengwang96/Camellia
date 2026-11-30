'use strict';

const RATE_LIMIT = /rate.?limit|too many requests|frequency|429|99991400/i;
const QUOTA = /quota|balance|insufficient|额度|余额|配额/i;
const AUTH = /invalid app|app.?secret|unauthorized|forbidden|401|403|凭证|密钥|鉴权/i;

function classifyError(error) {
  const message = String(error?.message || error || 'Feishu connection failed');
  if (RATE_LIMIT.test(message)) return { kind: 'rate-limit', retryable: true,
    message: '飞书请求过于频繁，正在等待后重试。' };
  if (QUOTA.test(message)) return { kind: 'quota', retryable: false,
    message: '飞书应用额度或余额不足，请在飞书开放平台检查。' };
  if (AUTH.test(message)) return { kind: 'auth', retryable: false,
    message: '飞书应用凭证无效或权限不足，请重新保存凭证并检查应用权限。' };
  return { kind: 'network', retryable: true, message: '飞书连接中断，正在重试。' };
}

function retryDelay(attempt, { base = 1000, max = 30_000 } = {}) {
  const value = Math.max(0, Number(attempt) || 0);
  return Math.min(max, base * Math.pow(2, Math.min(value, 8)));
}

// Feishu answers a missing application scope with 99991672 and, depending on
// the endpoint, a structured violation list, a JSON string body, or only the
// message text. Extract the scope name from any of those shapes so the channel
// can degrade deliberately instead of logging an opaque 400.
function scopeErrorBody(error) {
  let body = error?.response?.data ?? error?.response ?? error?.body ?? null;
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return null; }
  }
  return body && typeof body === 'object' ? body : null;
}

function missingScope(error, scope = '') {
  const body = scopeErrorBody(error);
  const code = body?.code ?? error?.code;
  const message = String(error?.message || '');
  if (Number(code) !== 99991672 && !/99991672/.test(message)) return '';
  const list = body?.error?.permission_violations || body?.permission_violations || [];
  const subjects = (Array.isArray(list) ? list : [])
    .map(item => item?.subject).filter(value => typeof value === 'string');
  if (!scope) return subjects[0] || '';
  if (subjects.length) return subjects.includes(scope) ? scope : '';
  return message.includes(scope) ? scope : '';
}

module.exports = { classifyError, retryDelay, missingScope };
