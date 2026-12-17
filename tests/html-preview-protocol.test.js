'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { documentRoot, filePathForURL } = require('../src/main/html-preview-protocol');

const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-preview-')));
const root = path.join(temporary, 'site');
const sibling = path.join(temporary, 'other');
fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
fs.mkdirSync(sibling);
fs.writeFileSync(path.join(root, 'index.html'), '<!doctype html><h1>Page</h1>');
fs.writeFileSync(path.join(root, 'style.css'), 'h1 { color: red; }');
fs.writeFileSync(path.join(root, 'assets', 'plot.webp'), Buffer.from([82, 73, 70, 70]));
fs.writeFileSync(path.join(root, 'assets', 'preview.pdf'), Buffer.from('%PDF-1.7'));
fs.writeFileSync(path.join(sibling, 'secret.txt'), 'secret');
test.after(() => fs.rmSync(temporary, { recursive: true, force: true }));

function previewURL(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  return 'camellia-preview://token' + (normalized.startsWith('/') ? '' : '/') + encodeURI(normalized);
}

test('preview protocol resolves allowed stylesheets and nested assets', () => {
  const scopes = new Map([['token', root]]);
  assert.equal(filePathForURL(previewURL(path.join(root, 'style.css')), scopes).path, path.join(root, 'style.css'));
  assert.equal(filePathForURL(previewURL(path.join(root, 'assets', 'plot.webp')), scopes).path, path.join(root, 'assets', 'plot.webp'));
  assert.equal(filePathForURL(previewURL(path.join(root, 'assets', 'preview.pdf')), scopes).path, path.join(root, 'assets', 'preview.pdf'));
});

test('preview protocol rejects siblings, traversal, unsupported files and untrusted schemes', () => {
  const scopes = new Map([['token', root]]);
  assert.equal(filePathForURL(previewURL(path.join(root, '..', 'other', 'secret.txt')), scopes), null);
  assert.equal(filePathForURL(previewURL(path.join(root, '..', 'other', 'secret.css')), scopes), null);
  assert.equal(filePathForURL(previewURL(path.join(root, 'script.exe')), scopes), null);
  assert.equal(filePathForURL('https://example.com/style.css', scopes), null);
  assert.equal(filePathForURL(previewURL(path.join(root, 'style.css')), new Map()), null);
});

test('preview protocol does not follow a symlink outside its root', { skip: process.platform === 'win32' }, () => {
  const link = path.join(root, 'escape.css');
  fs.symlinkSync(path.join(sibling, 'secret.txt'), link);
  assert.equal(filePathForURL(previewURL(link), new Map([['token', root]])), null);
});

test('shared stylesheet parents widen the preview scope to the common static-site root', () => {
  const html = '<link rel="stylesheet" href="../assets/vp.css"><img src="../assets/hero.webp">';
  assert.equal(documentRoot(path.join(root, 'index.html'), html), path.dirname(root));
  assert.equal(documentRoot(path.join(root, 'index.html'), '<link href="style.css">'), root);
  assert.equal(documentRoot(path.join(root, 'index.html'), '<a href="../../outside.html">x</a>'), root);
});
