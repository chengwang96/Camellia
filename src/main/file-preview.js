'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isUtf8 } = require('node:buffer');
const { createHash, randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');

const MAX_TEXT_BYTES = 100 * 1024 * 1024;
// The editor and rich renderers need a complete document. Larger previews
// are read-only and cross the desktop bridge in bounded pieces.
const MAX_EDIT_BYTES = 20 * 1024 * 1024;
const TEXT_CHUNK_BYTES = 512 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.aac', '.flac', '.opus']);
// Installable application artifacts. They cannot be previewed inline, but they
// are the deliverable of a build turn, so they must not be discarded as noise.
const PACKAGE_EXTENSIONS = new Set(['.apk', '.aab', '.ipa', '.exe', '.msi', '.dmg', '.pkg', '.deb', '.rpm', '.appimage']);
// The pre-2007 `.doc`, `.xls` and `.ppt` files are OLE2 compound binaries rather
// than ZIP archives, so each has a dedicated reader: a BIFF decoder for
// workbooks, a FIB/piece-table decoder for Word, and a record-tree decoder for
// PowerPoint. `.doc`/`.ppt` keep their `document` kind so artifact ordering and
// the remote list stay unchanged; the preview handler routes them by extension.
const LEGACY_DOCUMENT_EXTENSIONS = new Set(['.doc', '.ppt']);
const BIFF_SPREADSHEET_EXTENSIONS = new Set(['.xls']);
const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.css', '.scss',
  '.html', '.htm', '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log', '.csv', '.tsv', '.sql',
  '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.bash', '.zsh',
  '.ps1', '.bat', '.cmd', '.dockerfile', '.gitignore', '.env', '.tex', '.rst', '.vue', '.svelte',
]);

function previewKind(filePath) {
  const name = path.basename(filePath).toLowerCase();
  const extension = path.extname(name);
  if (extension === '.pdf') return 'pdf';
  if (extension === '.docx') return 'word';
  if (extension === '.pptx') return 'presentation';
  if (extension === '.xlsx') return 'spreadsheet';
  if (BIFF_SPREADSHEET_EXTENSIONS.has(extension)) return 'spreadsheet';
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  if (PACKAGE_EXTENSIONS.has(extension)) return 'package';
  if (LEGACY_DOCUMENT_EXTENSIONS.has(extension)) return 'document';
  if (TEXT_EXTENSIONS.has(extension) || ['dockerfile', 'makefile', 'license', 'readme'].includes(name)) return 'text';
  return 'unsupported';
}

function readPreviewText(filePath, limit = MAX_TEXT_BYTES) {
  const handle = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(handle);
    if (!stat.isFile()) throw new Error('The selected path is not a file.');
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, limit) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(handle, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
    return { stat, bytes: buffer.subarray(0, Math.min(length, limit)), truncated: stat.size > limit || length > limit };
  } finally { fs.closeSync(handle); }
}

async function readPreviewTextAsync(filePath, issueTextSource) {
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('The selected path is not a file.');
    if (issueTextSource && stat.size > MAX_EDIT_BYTES) {
      const length = Math.min(stat.size, MAX_TEXT_BYTES);
      const token = issueTextSource({ filePath, stat, length });
      return { stat, source: { token, length }, truncated: stat.size > length };
    }
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, MAX_TEXT_BYTES) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    return { stat, bytes: buffer.subarray(0, Math.min(length, MAX_TEXT_BYTES)), truncated: stat.size > MAX_TEXT_BYTES || length > MAX_TEXT_BYTES };
  } finally { await handle.close(); }
}

async function readPreviewTextChunk(source, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= source.length) throw new Error('Invalid preview offset.');
  const handle = await fs.promises.open(source.filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const check = async () => {
      const stat = await handle.stat();
      if (!stat.isFile() || ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].some(key => stat[key] !== source.stat[key])) {
        throw new Error('The file changed on disk. Reopen the preview.');
      }
    };
    await check();
    const bytes = Buffer.allocUnsafeSlow(Math.min(TEXT_CHUNK_BYTES, source.length - offset));
    let read = 0;
    while (read < bytes.length) {
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, offset + read);
      if (!bytesRead) throw new Error('The file changed on disk. Reopen the preview.');
      read += bytesRead;
    }
    await check();
    return bytes;
  } finally { await handle.close(); }
}

function textRevision(stat, bytes) {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${createHash('sha256').update(bytes).digest('hex')}`;
}

function editableTarget(filePath, { stat, bytes, truncated }) {
  if (truncated || stat.size > MAX_EDIT_BYTES || stat.size !== bytes.length || !isUtf8(bytes) || bytes.includes(0)) return null;
  try {
    const target = fs.realpathSync.native(filePath);
    fs.accessSync(target, fs.constants.W_OK);
    return { path: filePath, target, revision: textRevision(stat, bytes) };
  } catch { return null; }
}

function readUnchangedText(edit) {
  let current;
  try {
    if (fs.realpathSync.native(edit.path) === edit.target) current = readPreviewText(edit.target, MAX_EDIT_BYTES);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
  }
  if (!current || current.truncated || current.stat.size !== current.bytes.length || textRevision(current.stat, current.bytes) !== edit.revision) {
    throw new Error('The file changed on disk. Copy your edits and reopen the file before saving.');
  }
  return current;
}

function savePreviewText(edit, text) {
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0')) throw new Error('Enter valid UTF-8 text without null characters.');
  if (text.length > MAX_EDIT_BYTES) throw new Error('The edited file exceeds 20 MB.');
  const current = readUnchangedText(edit);
  const source = current.bytes.toString('utf8');
  const lineEnding = edit.lineEnding || source.match(/\r\n?|\n/)?.[0] || '\n';
  const savedText = (source.startsWith('\uFEFF') ? '\uFEFF' : '') + text.replace(/\r\n?|\n/g, lineEnding);
  const size = Buffer.byteLength(savedText);
  if (size > MAX_EDIT_BYTES) throw new Error('The edited file exceeds 20 MB.');
  const file = { text: savedText, size, modifiedAt: current.stat.mtimeMs };
  if (savedText === source) return { edit, file };

  fs.accessSync(edit.target, fs.constants.W_OK);
  const bytes = Buffer.from(savedText);
  const temporary = path.join(path.dirname(edit.target), `.camellia-preview-${randomUUID()}.tmp`);
  const handle = fs.openSync(temporary, 'wx', 0o600);
  let replaced = false;
  try {
    let stat;
    try {
      fs.writeFileSync(handle, bytes);
      if (process.platform !== 'win32') fs.fchmodSync(handle, current.stat.mode & 0o777);
      fs.fsyncSync(handle);
      stat = fs.fstatSync(handle);
    } finally { fs.closeSync(handle); }
    const updated = { ...edit, lineEnding, revision: textRevision(stat, bytes) };
    readUnchangedText(edit);
    fs.renameSync(temporary, edit.target);
    replaced = true;
    return { edit: updated, file: { ...file, modifiedAt: stat.mtimeMs } };
  } finally {
    if (!replaced) try { fs.unlinkSync(temporary); } catch {}
  }
}

function previewMetadata(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('A file path is required.');
  const resolvedPath = path.resolve(filePath);
  const stat = fs.statSync(resolvedPath);
  if (stat.isDirectory()) {
    return { path: resolvedPath, name: path.basename(resolvedPath) || resolvedPath, kind: 'directory' };
  }
  if (!stat.isFile()) throw new Error('The selected path is not a file.');
  const kind = previewKind(resolvedPath);
  const preview = {
    path: resolvedPath,
    name: path.basename(resolvedPath),
    extension: path.extname(resolvedPath).slice(1).toUpperCase(),
    size: stat.size,
    modifiedAt: stat.mtimeMs,
    kind,
    url: pathToFileURL(resolvedPath).href,
  };
  return preview;
}

function describePreview(filePath, issueEditToken, textContent = null) {
  const preview = previewMetadata(filePath);
  if (preview.kind === 'text') {
    const resolvedPath = preview.path;
    const content = textContent || readPreviewText(resolvedPath);
    preview.size = content.stat.size;
    preview.modifiedAt = content.stat.mtimeMs;
    preview.truncated = content.truncated;
    if (content.source) {
      preview.textSource = content.source;
      return preview;
    }
    preview.text = content.bytes.toString('utf8');
    const edit = issueEditToken && editableTarget(resolvedPath, content);
    const editToken = edit && issueEditToken(edit);
    if (editToken) preview.editToken = editToken;
  }
  return preview;
}

async function describePreviewAsync(filePath, issueEditToken, issueTextSource) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('A file path is required.');
  if (previewKind(path.resolve(filePath)) !== 'text') return describePreview(filePath, issueEditToken);
  const content = await readPreviewTextAsync(path.resolve(filePath), issueTextSource);
  return describePreview(filePath, issueEditToken, content);
}

module.exports = { MAX_TEXT_BYTES, MAX_EDIT_BYTES, previewMetadata, describePreview, describePreviewAsync, readPreviewTextChunk,
  savePreviewText, previewKind, LEGACY_DOCUMENT_EXTENSIONS, BIFF_SPREADSHEET_EXTENSIONS };
