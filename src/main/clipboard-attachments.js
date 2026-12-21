'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_TEXT_CHARS = 4 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
  ['image/bmp', '.bmp'],
  ['image/svg+xml', '.svg'],
]);
const FILE_EXTENSIONS = new Map([
  ['application/pdf', '.pdf'],
  ['application/zip', '.zip'],
  ['application/json', '.json'],
  ['application/msword', '.doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.docx'],
  ['application/vnd.ms-powerpoint', '.ppt'],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', '.pptx'],
  ['application/vnd.ms-excel', '.xls'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xlsx'],
  ['video/mp4', '.mp4'],
  ['video/webm', '.webm'],
  ['video/quicktime', '.mov'],
  ['video/x-m4v', '.m4v'],
  ['text/plain', '.txt'],
  ['text/markdown', '.md'],
  ['text/csv', '.csv'],
  ['text/javascript', '.js'],
  ['text/x-python', '.py'],
]);

function attachmentDirectory(userData) {
  const directory = path.join(userData, 'clipboard-attachments');
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function saveClipboardImage(userData, payload) {
  const mimeType = String(payload?.type || '').toLowerCase();
  const extension = IMAGE_EXTENSIONS.get(mimeType);
  if (!extension) throw new Error('Unsupported clipboard image type');

  const bytes = Buffer.from(payload?.bytes || []);
  if (!bytes.length) throw new Error('Clipboard image is empty');
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Clipboard image is larger than 25 MB');

  const file = path.join(attachmentDirectory(userData), `pasted-image-${Date.now()}-${randomUUID()}${extension}`);
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return { path: file, name: path.basename(file), isImage: true };
}

function safeClipboardFileName(name, type) {
  const original = path.basename(String(name || '').replace(/\\/g, '/')).trim();
  let extension = path.extname(original).toLowerCase();
  if (!/^\.[a-z0-9]{1,12}$/i.test(extension)) extension = FILE_EXTENSIONS.get(String(type || '').toLowerCase()) || '.bin';
  const base = path.basename(original, path.extname(original))
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/[.\s]+$/g, '')
    .slice(0, 80) || 'pasted-file';
  return { base, extension, name: base + extension };
}

// Clipboard files can arrive without a filesystem path when another app
// supplies their bytes directly. Persist those files so every downstream
// attachment path stays consistent with the native file picker.
function saveClipboardFile(userData, payload) {
  const bytes = Buffer.from(payload?.bytes || []);
  if (!bytes.length) throw new Error('Clipboard file is empty');
  if (bytes.length > MAX_FILE_BYTES) throw new Error('Clipboard file is larger than 256 MB');
  const { base, extension, name } = safeClipboardFileName(payload?.name, payload?.type);
  const file = path.join(attachmentDirectory(userData), `pasted-${base}-${Date.now()}-${randomUUID()}${extension}`);
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  const mimeType = String(payload?.type || '').toLowerCase();
  return {
    path: file,
    name,
    isImage: mimeType.startsWith('image/'),
    isVideo: mimeType.startsWith('video/'),
    isText: mimeType.startsWith('text/'),
  };
}

// Long pasted text becomes a readable .txt attachment instead of a very large
// prompt, which engines truncate or reject.
function savePastedText(userData, payload) {
  const text = payload?.text;
  if (typeof text !== 'string') throw new Error('Pasted text is missing');
  if (!text.trim()) throw new Error('Pasted text is empty');
  if (text.length > MAX_TEXT_CHARS) throw new Error('Pasted text is larger than 4 million characters');

  const file = path.join(attachmentDirectory(userData), `pasted-text-${Date.now()}-${randomUUID()}.txt`);
  fs.writeFileSync(file, text, { flag: 'wx', encoding: 'utf8' });
  return { path: file, name: path.basename(file), isImage: false, isText: true, characters: text.length };
}

module.exports = { IMAGE_EXTENSIONS, MAX_IMAGE_BYTES, MAX_FILE_BYTES, MAX_TEXT_CHARS,
  saveClipboardImage, saveClipboardFile, savePastedText };
