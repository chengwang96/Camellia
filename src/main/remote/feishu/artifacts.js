'use strict';

const PAGE_SIZE = 8;
const PREVIEW_LIMIT = 3;

function formatFileSize(bytes) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '')} GB`;
}

function displayName(value, limit = 72) {
  const name = String(value || '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (!name) return 'file';
  return name.length > limit ? name.slice(0, Math.max(1, limit - 1)) + '…' : name;
}

function kindLabel(entry) {
  const kind = String(entry?.kind || '').toLowerCase();
  if (['image', 'video', 'audio'].includes(kind)) return kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频';
  const extension = String(entry?.extension || '').replace(/^\./, '').toUpperCase();
  return extension ? extension.slice(0, 12) : '文件';
}

function page(list, offset = 0, pageSize = PAGE_SIZE) {
  const values = Array.isArray(list) ? list : [];
  const start = Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
  const end = start + pageSize;
  return {
    entries: values.slice(start, end).map((entry, index) => ({ ...entry, number: start + index + 1 })),
    offset: start,
    total: values.length,
    nextOffset: end < values.length ? end : null,
  };
}

function summaryText(entries) {
  const values = Array.isArray(entries) ? entries : [];
  if (!values.length) return '本轮没有可下载的产物。';
  const names = values.slice(0, PREVIEW_LIMIT).map(entry => displayName(entry?.name, 40));
  const more = values.length > names.length ? `、另 ${values.length - names.length} 项` : '';
  return `本轮共 ${values.length} 个产物：${names.join('、')}${more}。`;
}

function listLines(entries) {
  return (Array.isArray(entries) ? entries : []).map(entry => {
    const size = formatFileSize(entry?.size);
    return `${entry.number}. ${displayName(entry?.name)} · ${kindLabel(entry)}${size ? ' · ' + size : ''}`;
  }).join('\n');
}

module.exports = { PAGE_SIZE, PREVIEW_LIMIT, formatFileSize, displayName, kindLabel, page, summaryText, listLines };
