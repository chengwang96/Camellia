'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { translate, normalizeLanguage } = require('../src/shared/i18n');
const { createHarness } = require('./main-process-harness.cjs');

test('UI translations preserve values and fall back to English for unknown copy', () => {
  assert.equal(normalizeLanguage(undefined), 'en');
  assert.equal(normalizeLanguage('fr'), 'en');
  assert.equal(translate('  Settings\n', 'zh-CN'), '  设置\n');
  assert.equal(translate('Download & open Codex', 'zh-CN'), '下载并进入 Codex');
  assert.equal(translate('Providers: 2 · Keys: 3', 'zh-CN'), '供应商：2 · Key：3');
  assert.equal(translate('API access', 'zh-CN'), 'API 接入');
  assert.equal(translate('Manage keys', 'zh-CN'), '管理 Key');
  assert.equal(translate('Priority', 'zh-CN'), '优先级');
  assert.equal(translate('All {0} keys available', 'zh-CN'), '全部 {0} 个 Key 可用');
  assert.equal(translate('{0} of {1} keys available', 'zh-CN'), '{1} 个 Key 中 {0} 个可用');
  assert.equal(translate('gpt-5.4', 'zh-CN'), 'gpt-5.4');
  assert.equal(translate('constructor', 'zh-CN'), 'constructor');
  assert.equal(translate('Mobile access', 'zh-CN'), '手机访问');
  assert.equal(translate('Pair your phone to access this computer', 'zh-CN'), '配对手机，远程访问这台电脑');
  assert.equal(translate('Ready', 'en'), 'Ready');
  assert.equal(translate('  设置\n', 'en'), '  Settings\n');
  assert.equal(translate('已自动检测：v3.13.9', 'en'), 'Detected automatically: v3.13.9');
  assert.equal(translate('已自动检测：v3.13.9', 'zh-CN'), '已自动检测：v3.13.9');
  assert.equal(translate('未收录的中文', 'en'), '未收录的中文');
});

test('command, navigation and preview copy is localized in both languages', () => {
  const copy = {
    'Find files on this computer and download them': '查找此电脑上的文件并下载',
    'Context usage': '上下文用量',
    'Conversations': '会话',
    'Worksheet': '工作表',
    'Present': '演示',
    'Presentation menu': '放映菜单',
    'Previous slide': '上一页',
    'Next slide': '下一页',
    'End slide show': '结束放映',
    'Expand': '展开',
    'Copy snapshot': '复制快照',
    'Export HTML': '导出 HTML',
    'Reset state': '重置状态',
  };
  for (const [source, translated] of Object.entries(copy)) {
    assert.equal(translate(source, 'zh-CN'), translated);
    assert.equal(translate(source, 'en'), source);
  }
});

test('language preference persists, broadcasts, and preserves other settings', () => {
  const first = createHarness();
  try {
    assert.equal(first.call('workbench-settings').language, 'en');
    assert.equal(first.call('workbench-save-settings', { language: 'zh-CN', theme: 'dark', autoRefreshBalances: false }).ok, true);
    assert.ok(first.events.some(event => event.channel === 'dsh:language-changed' && event.data === 'zh-CN'));
    const reopened = createHarness(first.root);
    assert.equal(reopened.call('workbench-settings').language, 'zh-CN');
    assert.equal(reopened.call('workbench-settings').theme, 'dark');
    assert.equal(reopened.call('workbench-settings').autoRefreshBalances, false);
    // Older callers that do not send a language must retain the saved choice.
    assert.equal(reopened.call('workbench-save-settings', { theme: 'light' }).ok, true);
    assert.equal(reopened.call('workbench-settings').language, 'zh-CN');
    assert.equal(reopened.call('workbench-save-settings', { language: 'en' }).ok, true);
    assert.equal(reopened.call('workbench-settings').language, 'en');
  } finally { first.cleanup(); }
});
