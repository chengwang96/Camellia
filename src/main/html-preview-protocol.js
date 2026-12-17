'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL, fileURLToPath } = require('node:url');

const SCHEME = 'camellia-preview';
const MAX_RESOURCE_BYTES = 32 * 1024 * 1024;
const RESOURCE_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
  ['.ico', 'image/x-icon'],
  ['.bmp', 'image/bmp'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.mov', 'video/quicktime'],
  ['.m4v', 'video/x-m4v'],
  ['.ogv', 'video/ogg'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.ogg', 'audio/ogg'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.flac', 'audio/flac'],
  ['.opus', 'audio/opus'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.pdf', 'application/pdf'],
]);

function resourceType(filePath) {
  return RESOURCE_TYPES.get(path.extname(filePath).toLowerCase()) || null;
}

// The custom protocol keeps an opaque sandboxed preview frame from inheriting
// Chromium's file-URL cross-origin blocks. Each preview gets an unguessable
// token for its folder tree, so a page can load its own stylesheet and assets
// but another page cannot read arbitrary files or gain a network origin.
function filePathForURL(value, scopes) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== SCHEME + ':' || url.username || url.password || url.port) return null;
  const root = scopes.get(url.hostname);
  if (!root) return null;
  let requested;
  try { requested = decodeURIComponent(url.pathname); } catch { return null; }
  requested = requested.replace(/^\/+/, '/');
  if (process.platform === 'win32') requested = requested.replace(/^\/([a-z]:)/i, '$1').replace(/\//g, '\\');
  if (!path.isAbsolute(requested)) return null;
  let resolved;
  try {
    resolved = fs.realpathSync.native(requested);
  } catch { return null; }
  const relative = path.relative(root, resolved);
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) return null;
  return resourceType(resolved) ? { path: resolved, root } : null;
}

function readResource(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size > MAX_RESOURCE_BYTES) throw new Error('Preview resource is unavailable.');
  const data = fs.readFileSync(filePath);
  return { type: resourceType(filePath), data };
}

function commonDirectory(left, right) {
  let current = left;
  while (true) {
    const relative = path.relative(current, right);
    if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

// A static page often keeps its resources one or two levels above its HTML.
// Resolve only resource references (not navigation links) and expose their
// common ancestor, so the site's shared CSS/asset folder remains readable
// without granting the whole filesystem.
function documentRoot(filePath, text) {
  const source = pathToFileURL(path.resolve(filePath));
  let base = source;
  const baseMatch = /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(text || '');
  if (baseMatch) {
    try { base = new URL((baseMatch[1] ?? baseMatch[2] ?? baseMatch[3] ?? '').replace(/&amp;/g, '&'), source); } catch {}
  }
  let root = path.dirname(path.resolve(filePath));
  const tagPattern = /<(?:link|script|img|source|video|audio|track|iframe|object|embed)\b[^>]*>/gi;
  for (const tag of (text || '').match(tagPattern) || []) {
    const match = /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!match) continue;
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value || value.startsWith('#') || /^(?:data|blob|javascript|mailto|https?):/i.test(value) || value.startsWith('//')) continue;
    try {
      const referenced = new URL(value.replace(/&amp;/g, '&'), base);
      if (referenced.protocol !== 'file:') continue;
      root = commonDirectory(root, path.resolve(fileURLToPath(referenced)));
    } catch {}
  }
  return root;
}

function createHtmlPreviewScopes() {
  const scopes = new Map();
  const tokens = new Map();
  return {
    allowRoot(value) {
      try {
        const root = fs.realpathSync.native(path.resolve(value));
        if (tokens.has(root)) return tokens.get(root);
        const token = randomUUID();
        scopes.set(token, root);
        tokens.set(root, token);
        return token;
      } catch { return ''; }
    },
    find(value) {
      return filePathForURL(value, scopes);
    },
  };
}

function registerHtmlPreviewProtocol(electronProtocol, scopes = createHtmlPreviewScopes()) {
  electronProtocol.handle(SCHEME, request => {
    const match = scopes.find(request.url);
    if (!match) return new Response('Not found', { status: 404 });
    try {
      const resource = readResource(match.path);
      return new Response(new Uint8Array(resource.data), {
        headers: { 'content-type': resource.type, 'access-control-allow-origin': '*' },
      });
    } catch { return new Response('Not found', { status: 404 }); }
  });
  return scopes;
}

const PRIVILEGES = Object.freeze({ standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true });

// Must run before app readiness, so it stays separate from the handler wiring.
function privilegedSchemes() {
  return [{ scheme: SCHEME, privileges: { ...PRIVILEGES } }];
}

module.exports = { SCHEME, createHtmlPreviewScopes, documentRoot, privilegedSchemes, registerHtmlPreviewProtocol, filePathForURL };
