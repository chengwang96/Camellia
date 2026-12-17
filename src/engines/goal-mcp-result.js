'use strict';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BASE64 = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_TOOL_RESPONSE_BYTES = MAX_IMAGE_BASE64 + 2 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

// The host socket carries the task result and at most one bounded image. Keep
// base64 out of the textual JSON so a screenshot is not duplicated in the
// model context or the conversation log.
function formatToolResult(result) {
  const images = Array.isArray(result?.images) ? result.images : [];
  let text;
  if (typeof result?.result === 'string') text = result.result;
  else if (typeof result?.text === 'string') text = result.text;
  else {
    const copy = { ...(result && typeof result === 'object' ? result : { value: result }) };
    delete copy.images;
    text = JSON.stringify(copy);
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  const content = [{ type: 'text', text }];
  const isError = result?.ok === false || parsed?.ok === false;
  for (const image of images.slice(0, 1)) {
    const mimeType = String(image?.mimeType || '');
    const data = String(image?.data || '');
    if (!IMAGE_TYPES.has(mimeType) || !data || !/^[A-Za-z0-9+/=\r\n]+$/.test(data)) continue;
    const compact = data.replace(/\s/g, '');
    const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
    const bytes = Math.floor(compact.length * 3 / 4) - padding;
    if (bytes > MAX_IMAGE_BYTES) {
      content.push({ type: 'text', text: 'The screenshot exceeded the inline image limit; use the work-panel preview instead.' });
      continue;
    }
    content.push({ type: 'image', mimeType, data: compact });
  }
  return { content, isError };
}

module.exports = { formatToolResult, MAX_IMAGE_BYTES, MAX_IMAGE_BASE64, MAX_TOOL_RESPONSE_BYTES };
