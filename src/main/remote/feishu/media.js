'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_TOTAL = 32 * 1024 * 1024;
const MAX_COUNT = 10;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tif', '.tiff']);
const SAFE_NAME = /^[^\\/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]{1,180}$/;

function imageSignature(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (bytes.length >= 2 && bytes[0] === 66 && bytes[1] === 77) return 'image/bmp';
  if (bytes.length >= 4 && (bytes[0] === 73 && bytes[1] === 73 || bytes[0] === 77 && bytes[1] === 77)) return 'image/tiff';
  return '';
}

function safeName(value, fallback) {
  const name = path.basename(String(value || '')).replace(/\r?\n/g, ' ').trim();
  if (!name) return fallback;
  if (!SAFE_NAME.test(name) || name === '.' || name === '..') throw new Error('附件名称无效或过长');
  return name;
}

function extensionFor(name, fallback = '.bin') {
  const extension = path.extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,12}$/.test(extension) ? extension : fallback;
}

function classify({ name, bytes }) {
  const type = imageSignature(bytes);
  const extension = extensionFor(name, type ? (type === 'image/png' ? '.png' : type === 'image/gif' ? '.gif'
    : type === 'image/webp' ? '.webp' : type === 'image/bmp' ? '.bmp' : type === 'image/tiff' ? '.tiff' : '.jpg') : '.bin');
  return { isImage: Boolean(type), mimeType: type || 'application/octet-stream', extension };
}

function validate({ name, bytes }, total = 0) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('附件为空');
  const safe = safeName(name, 'attachment');
  const kind = classify({ name: safe, bytes });
  if (kind.isImage && bytes.length > MAX_IMAGE) throw new Error('图片超过 10 MB');
  if (!kind.isImage && bytes.length > MAX_FILE) throw new Error('文件超过 20 MB');
  if (total + bytes.length > MAX_TOTAL) throw new Error('附件总计超过 32 MB');
  return { name: safe.replace(/\.[^.]+$/, '') + kind.extension, bytes, ...kind, size: bytes.length };
}

class FeishuMediaStore {
  constructor({ directory }) {
    this.directory = directory;
  }

  async saveMany({ chatId, messageId, entries }) {
    if (!Array.isArray(entries) || !entries.length || entries.length > MAX_COUNT) throw new Error('附件数量无效');
    let total = 0;
    const decoded = entries.map(entry => {
      const value = validate(entry, total);
      total += value.bytes.length;
      return value;
    });
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const written = [];
    try {
      for (const [index, entry] of decoded.entries()) {
        const base = createHash('sha256').update(`${chatId}:${messageId}:${index}`).digest('hex');
        const file = path.join(this.directory, base + entry.extension);
        await fs.promises.writeFile(file, entry.bytes, { flag: 'wx', mode: 0o600 });
        written.push({ path: file, name: entry.name, isImage: entry.isImage, mimeType: entry.mimeType, size: entry.size });
      }
      return written;
    } catch (error) {
      for (const file of written) await fs.promises.rm(file.path, { force: true });
      throw error;
    }
  }
}

// Feishu resources can be up to 100 MB. Read the stream incrementally and
// refuse as soon as this channel's tighter budget is exceeded; never buffer an
// arbitrarily large attachment before validating it.
async function readLimited(stream, maximum, overMessage = '附件超过 20 MB') {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > maximum) throw new Error(overMessage);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}

// The shared remote attachment layer accepts 4 MiB images and 10 MiB files,
// while Feishu itself can deliver up to 100 MiB. Keep a separate, larger read
// ceiling so a legal batch can use its full 32 MiB budget; validate() applies
// the stricter per-kind limit before anything is handed to the engine.
const MAX_RESOURCE = 32 * 1024 * 1024;

async function errorBody(data) {
  if (!data) return '';
  if (typeof data === 'string') return data.slice(0, 64 * 1024);
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (typeof data[Symbol.asyncIterator] !== 'function') return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of data) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 64 * 1024) break;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function describeResourceError(error) {
  if (error?.response?.status !== 400 && error?.response?.status !== 403) return error;
  const text = await errorBody(error.response.data);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (parsed?.code === 99991672) {
    const scopes = [...new Set((parsed.error?.permission_violations || [])
      .map(item => item?.subject).filter(Boolean))];
    const required = scopes.length ? scopes.join(' / ') : 'im:message 或 im:message:readonly';
    return Object.assign(new Error('飞书缺少读取消息资源的权限（' + required + '）。'
      + '请在飞书开发者后台 → 权限管理申请 im:message 或 im:message:readonly，再发布新版本。'),
    { cause: error, code: 99991672 });
  }
  const message = parsed?.msg || parsed?.error?.message;
  if (message) return Object.assign(new Error(String(message).slice(0, 600)), { cause: error });
  return error;
}

async function messageResourceStream(client, item, messageId) {
  const type = item.kind === 'image' ? 'image' : 'file';
  try {
    return await client.im.messageResource.get({ params: { type },
      path: { message_id: messageId, file_key: item.key } });
  } catch (error) {
    throw await describeResourceError(error);
  }
}

async function downloadMany({ client, store, media, chatId, messageId,
  maxResource = MAX_RESOURCE, maxTotal = MAX_TOTAL }) {
  if (!client) throw new Error('Feishu is not connected');
  if (!Array.isArray(media) || !media.length || media.length > MAX_COUNT) throw new Error('附件数量无效');
  if (!store) throw new Error('Feishu media store is unavailable');
  const entries = [];
  let total = 0;
  for (const item of media) {
    const response = await messageResourceStream(client, item, messageId);
    const kindLimit = maxResource;
    const remaining = maxTotal - total;
    if (remaining <= 0) throw new Error('附件总计超过 32 MB');
    const maximum = Math.min(kindLimit, remaining);
    const overMessage = remaining < kindLimit ? '附件总计超过 32 MB' : undefined;
    const bytes = await readLimited(response.getReadableStream(), maximum, overMessage);
    total += bytes.length;
    entries.push({ name: item.name, bytes });
  }
  return store.saveMany({ chatId, messageId, entries });
}

// Inbound images may use PNG, WebP, GIF, BMP or TIFF, while the shared remote
// attachment path deliberately accepts a narrower, validated set. Convert an
// image with Electron's decoder when the caller provides one; unsupported or
// broken images stay as files instead of being handed to an image pipeline
// that would reject them.
function imageForAttachment(file, { nativeImage = null, quality = 92 } = {}) {
  if (!file?.isImage) return file;
  if (file.mimeType === 'image/jpeg' || /\.(?:jpe?g)$/i.test(file.path || '')) return { ...file, isImage: true };
  if (!nativeImage) throw new Error('Image conversion is unavailable');
  const image = nativeImage.createFromPath(file.path);
  if (!image || image.isEmpty()) throw new Error('图片无法解码');
  return { ...file, isImage: true, converted: image.toJPEG(quality) };
}

// Only a file explicitly referenced in the final answer and recorded as this
// turn's artifact is eligible. The channel never scans prose for arbitrary
// absolute paths or uploads a file just because a command printed its name.
function outgoing(artifacts, text) {
  // Only inline image syntax requests a Feishu preview. Ordinary file links
  // remain links in the answer and can be fetched through the artifact list,
  // so a long result does not upload every referenced file automatically.
  const links = [...String(text || '').matchAll(/!\[[^\]\n]*\]\(<?([^)\n]+?)>?\)/g)]
    .map(match => match[1].replace(/\s+"[^"]*"$/, '').replace(/#L\d+(?:C\d+)?$/, '').replace(/:\d+(?::\d+)?$/, ''));
  const referenced = new Set(links.map(value => {
    try { return decodeURIComponent(value).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').toLowerCase(); }
    catch { return value.replace(/\\/g, '/').toLowerCase(); }
  }));
  const files = [];
  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    const source = artifact?.path;
    if (typeof source !== 'string' || !path.isAbsolute(source)) continue;
    const name = path.basename(source);
    const aliases = [source, artifact.canonicalPath].filter(Boolean)
      .flatMap(value => [value, name]).map(value => String(value).replace(/\\/g, '/').toLowerCase());
    if (!aliases.some(alias => referenced.has(alias) || [...referenced].some(ref => alias.endsWith('/' + ref)))) continue;
    files.push(source);
  }
  return [...new Set(files)].slice(0, MAX_COUNT);
}

// An artifact list is a discovery surface, not a second source of file paths.
// Expose only metadata already available to the remote artifact reader.
function artifactIndex(files) {
  return (Array.isArray(files) ? files : []).filter(file => file && typeof file.id === 'string'
    && typeof file.name === 'string').map(file => ({ id: file.id, name: file.name,
    kind: file.kind, extension: file.extension, size: file.size, seq: file.seq }));
}

module.exports = { FeishuMediaStore, imageSignature, classify, validate, safeName, imageForAttachment, outgoing,
  artifactIndex, readLimited, downloadMany, messageResourceStream, MAX_IMAGE, MAX_FILE, MAX_TOTAL, MAX_COUNT, MAX_RESOURCE };
