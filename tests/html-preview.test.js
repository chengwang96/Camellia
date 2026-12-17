'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sourceDocument } = require('../src/renderer/chat/html-preview');

test('HTML preview permits inline interactions without app or remote script access', () => {
  const html = sourceDocument({ url: 'file:///C:/reports/page.html', text: '<button onclick="this.textContent=42">Run</button>' });
  assert.match(html, /script-src &#39;unsafe-inline&#39;/);
  assert.match(html, /connect-src &#39;none&#39;/);
  assert.match(html, /worker-src &#39;none&#39;/);
  assert.match(html, /form-action &#39;none&#39;/);
  assert.doesNotMatch(html, /https:|unsafe-eval|allow-same-origin/);
  assert.match(html, /<base href="camellia-preview:\/\/local\/C:\/reports\/page.html">/);
  assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<button'));
});

test('static mode disallows scripts and untrusted remote bases are not inserted', () => {
  assert.match(sourceDocument({ text: '<script>alert(1)</script>' }, false), /script-src &#39;none&#39;/);
  for (const url of ['https://example.com', 'file://server/share', 'javascript:alert(1)', 'invalid']) assert.doesNotMatch(sourceDocument({ url }), /<base /);
});

test('relative preview resources use the bounded local protocol and keep network access closed', () => {
  const html = sourceDocument({
    url: 'file:///C:/Users/example/Desktop/site/index.html',
    text: '<link rel="stylesheet" href="style.css"><script src="page.js"></script><img src="../assets/hero.webp">',
  });
  assert.match(html, /style-src &#39;unsafe-inline&#39; camellia-preview:/);
  assert.match(html, /img-src data: blob: camellia-preview:/);
  assert.match(html, /connect-src &#39;none&#39;/);
  assert.match(html, /script-src &#39;unsafe-inline&#39; camellia-preview:/);
  assert.doesNotMatch(html, /style-src[^;]*https:/);
  assert.match(html, /<base href="camellia-preview:\/\/local\/C:\/Users\/example\/Desktop\/site\/index.html">/);
});

test('a page base directory is preserved instead of being replaced by the file URL', () => {
  const html = sourceDocument({
    url: 'file:///C:/Users/example/Desktop/project/index.html',
    text: '<!doctype html><html><head><base href="site/app/"></head><body><img src="../assets/hero.webp"></body></html>',
  });
  assert.match(html, /<base href="camellia-preview:\/\/local\/C:\/Users\/example\/Desktop\/project\/site\/app\/">/);
  assert.equal((html.match(/<base\b/gi) || []).length, 1);
  assert.ok(html.indexOf('<base') > html.indexOf('Content-Security-Policy'));
});

test('a remote page base falls back to the local page instead of allowing network access', () => {
  const html = sourceDocument({
    url: 'file:///C:/Users/example/Desktop/project/page.html',
    text: '<base href="https://example.com/assets/">',
  });
  assert.match(html, /<base href="camellia-preview:\/\/local\/C:\/Users\/example\/Desktop\/project\/page.html">/);
  assert.doesNotMatch(html, /<base href="https?:/);
});

test('POSIX file URLs keep the local preview base without a doubled slash', () => {
  const html = sourceDocument({
    url: 'file:///Users/example/project/index.html',
    text: '<link rel="stylesheet" href="style.css">',
  });
  assert.match(html, /<base href="camellia-preview:\/\/local\/Users\/example\/project\/index\.html">/);
});
