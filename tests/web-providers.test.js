'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  PROVIDERS, activeSessionId, canonicalSessionUrl, navigationAllowed,
  normalizeProfile, normalizeSessions, providerFor,
} = require('../src/shared/web-providers.js');
const { extractionScript, sessionActionScript } = require('../src/shared/web-layout-runtime.js');

test('web providers use separate persistent sessions and official entry pages', () => {
  assert.equal(providerFor('deepseek').startUrl, 'https://chat.deepseek.com/');
  assert.equal(providerFor('kimi').startUrl, 'https://www.kimi.com/');
  assert.equal(providerFor('doubao').startUrl, 'https://www.doubao.com/chat/');
  assert.notEqual(PROVIDERS.deepseek.partition, PROVIDERS.kimi.partition);
  assert.match(PROVIDERS.deepseek.partition, /^persist:/);
  assert.match(PROVIDERS.kimi.partition, /^persist:/);
  assert.match(PROVIDERS.doubao.partition, /^persist:/);
  assert.equal(new Set([PROVIDERS.deepseek.partition, PROVIDERS.kimi.partition, PROVIDERS.doubao.partition]).size, 3);
  for (const provider of [PROVIDERS.deepseek, PROVIDERS.kimi, PROVIDERS.doubao]) {
    assert.ok(provider.layout.readySelectors.length > 0);
    assert.ok(provider.history.anchorSelector.length > 0);
  }
  assert.equal(PROVIDERS.deepseek.webRTCIPHandlingPolicy, undefined);
  assert.equal(PROVIDERS.kimi.webRTCIPHandlingPolicy, 'disable_non_proxied_udp');
  assert.equal(providerFor('unknown'), null);
});

test('navigation stays on each provider and its authentication domains', () => {
  assert.equal(navigationAllowed(PROVIDERS.deepseek, 'https://chat.deepseek.com/a/chat/s/abc'), true);
  assert.equal(navigationAllowed(PROVIDERS.deepseek, 'https://account.deepseek.com/sign-in'), true);
  assert.equal(navigationAllowed(PROVIDERS.deepseek, 'https://www.kimi.com/chat/abc'), false);
  assert.equal(navigationAllowed(PROVIDERS.kimi, 'https://www.kimi.com/chat/abc'), true);
  assert.equal(navigationAllowed(PROVIDERS.kimi, 'https://auth.kimi.com/login'), true);
  assert.equal(navigationAllowed(PROVIDERS.kimi, 'https://accounts.google.com/o/oauth2/auth'), true);
  assert.equal(navigationAllowed(PROVIDERS.kimi, 'http://www.kimi.com/chat/abc'), false);
  assert.equal(navigationAllowed(PROVIDERS.kimi, 'https://kimi.com.evil.example/chat/abc'), false);
  assert.equal(navigationAllowed(PROVIDERS.kimi, 'javascript:alert(1)'), false);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://www.doubao.com/chat/38441154953364226'), true);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://accounts.doubao.com/passport/login'), true);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://www.douyin.com/qr/login'), true);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://open.weixin.qq.com/connect/qrconnect'), true);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://graph.qq.com/oauth2.0/authorize'), true);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://mail.qq.com/'), false);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://appleid.apple.com/auth/authorize'), true);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://www.kimi.com/chat/abc'), false);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'https://doubao.com.evil.example/chat/1'), false);
  assert.equal(navigationAllowed(PROVIDERS.doubao, 'http://www.doubao.com/chat/1'), false);
});

test('web history URLs are canonicalized and deduplicated without query strings', () => {
  const provider = PROVIDERS.deepseek;
  const url = canonicalSessionUrl(provider, 'https://chat.deepseek.com/a/chat/s/abc?token=private#fragment');
  assert.equal(url, 'https://chat.deepseek.com/a/chat/s/abc');
  assert.equal(activeSessionId(provider, url), 'abc');
  const sessions = normalizeSessions(provider, [
    { url: 'https://chat.deepseek.com/a/chat/s/abc?first=1', title: ' First ' },
    { url: 'https://chat.deepseek.com/a/chat/s/abc?second=2', title: 'Duplicate' },
    { url: 'https://example.com/a/chat/s/other', title: 'Not DeepSeek' },
    { url: 'https://chat.deepseek.com/a/chat/s/with space', title: 'Second' },
  ]);
  assert.deepEqual(sessions, [
    { id: 'abc', title: 'First', url: 'https://chat.deepseek.com/a/chat/s/abc' },
    { id: 'with%20space', title: 'Second', url: 'https://chat.deepseek.com/a/chat/s/with%20space' },
  ]);
});

test('Doubao history ignores workspace routes and keeps numeric or local conversations', () => {
  const provider = PROVIDERS.doubao;
  assert.equal(activeSessionId(provider, 'https://www.doubao.com/chat/38441154953364226'), '38441154953364226');
  assert.equal(activeSessionId(provider, 'https://www.doubao.com/chat/local_63841111744812'), 'local_63841111744812');
  assert.equal(activeSessionId(provider, 'https://www.doubao.com/chat/new'), null);
  assert.equal(activeSessionId(provider, 'https://www.doubao.com/chat/workspace'), null);
  const sessions = normalizeSessions(provider, [
    { url: 'https://www.doubao.com/chat/38441154953364226?from=sidebar', title: 'First' },
    { url: 'https://www.doubao.com/chat/38441154953364226', title: 'Duplicate' },
    { url: 'https://www.doubao.com/chat/workspace', title: 'Projects' },
    { url: 'https://www.doubao.com/chat/local_63841111744812', title: 'Local' },
  ]);
  assert.deepEqual(sessions, [
    { id: '38441154953364226', title: 'First', url: 'https://www.doubao.com/chat/38441154953364226' },
    { id: 'local_63841111744812', title: 'Local', url: 'https://www.doubao.com/chat/local_63841111744812' },
  ]);
});

test('Doubao rows without an href resolve the official chat URL from their id', () => {
  const extraction = extractionScript(PROVIDERS.doubao);
  assert.match(extraction, /data-conversation-id/);
  assert.match(extraction, /urlTemplate/);
  const action = sessionActionScript(PROVIDERS.doubao, { sessionId: '38441154953364226', action: 'rename' });
  assert.match(action, /cfg\.idAttribute/);
  assert.match(action, /cfg\.urlTemplate/);
});

test('Doubao hides its outer navigation column before the nav marker mounts', () => {
  const css = PROVIDERS.doubao.layout.css;
  assert.match(css, /html\[data-camellia-web-hide-site-sidebar\][\s\S]*#chat-route-main > div:first-child/);
  const boot = fs.readFileSync(path.join(__dirname, '../src/main/web-view-preload.js'), 'utf8');
  assert.match(boot, /#chat-route-main > div:first-child/);
  assert.match(boot, /html:not\(\[data-camellia-web-site-sidebar-visible\]\)[\s\S]*#chat-route-main > div:first-child/);
});

test('web layout profiles reject executable or network-loading CSS', () => {
  const provider = PROVIDERS.kimi;
  assert.ok(normalizeProfile(provider, {
    historyAnchorSelector: 'a.history', titleSelector: '.title', css: '[data-hidden]{display:none}',
  }));
  assert.equal(normalizeProfile(provider, {
    historyAnchorSelector: 'a.history', css: 'body{background:url(https://tracker.example/p)}',
  }), null);
  assert.equal(normalizeProfile(provider, {
    historyAnchorSelector: 'a.history', css: '@import "https://tracker.example/style.css"',
  }), null);
  assert.equal(normalizeProfile(provider, {
    historyAnchorSelector: '', css: '',
  }), null);
});

test('the mobile remote gateway does not expose the desktop Web surface', () => {
  for (const file of ['preload.js', 'desktop.js', 'commands.js']) {
    const source = fs.readFileSync(path.join(__dirname, '../src/main/remote', file), 'utf8');
    assert.doesNotMatch(source, /web[-_ ]?surface|webSurface/i, file);
  }
});
