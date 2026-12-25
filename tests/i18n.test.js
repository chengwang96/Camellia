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
  assert.equal(translate('Total balance', 'zh-CN'), '总余额');
  assert.equal(translate('All {0} keys available', 'zh-CN'), '全部 {0} 个 Key 可用');
  assert.equal(translate('{0} of {1} keys available', 'zh-CN'), '{1} 个 Key 中 {0} 个可用');
  assert.equal(translate('{0} successful · Input {1} / Output {2} tokens · Failed {3}', 'zh-CN'), '成功 {0} 次 · 输入 {1} / 输出 {2} Token · 失败 {3} 次');
  assert.equal(translate('Last validated {0}', 'zh-CN'), '上次验证：{0}');
  assert.equal(translate('Cooldown until {0}', 'zh-CN'), '冷却至 {0}');
  assert.equal(translate('Permission mode saved. Applies to the next message.', 'zh-CN'), '权限模式已保存，从下一条消息起生效。');
  assert.equal(translate('Backed up', 'zh-CN'), '已备份');
  assert.equal(translate('{0} days', 'zh-CN'), '{0} 天');
  assert.equal(translate('{0} min', 'zh-CN'), '{0} 分钟');
  assert.equal(translate('Resets {0}', 'zh-CN'), '重置时间：{0}');
  assert.equal(translate('Validating {0}…', 'zh-CN'), '正在验证 {0}…');
  assert.equal(translate('Validation succeeded for {0}. Select other models to validate them separately.', 'zh-CN'),
    '已成功验证 {0}。其他模型请分别验证。');
  assert.equal(translate('HTTP 400 · The provider cannot complete this query right now', 'zh-CN'),
    'HTTP 400 · 供应商暂时无法完成此请求');
  assert.equal(translate('HTTP 400 · 供应商暂时无法完成此请求', 'en'),
    'HTTP 400 · The provider cannot complete this query right now');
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

test('dynamic labels round-trip without changing names, numbers, or diagnostics', () => {
  const cases = [
    ['sk-…0000 · Leave blank to keep', 'sk-…0000 · 留空保留'],
    ['Enable key 3', '启用第 3 个密钥'],
    ['Context window 2', '第 2 个模型的上下文窗口'],
    ['Claude Code reasoning level', 'Claude Code 推理等级'],
    ['Router port 8788 failed to start (EADDRINUSE)', '路由服务无法在端口 8788 上启动（EADDRINUSE）'],
    ['Paragraph 42, read-only', '第 42 段，只读'],
    ['Selected 1 message', '已选 1 条消息'],
    ['Selected 12 messages', '已选 12 条消息'],
    ['Play video · sample.mp4', '播放视频 · sample.mp4'],
  ];
  for (const [en, zh] of cases) {
    assert.equal(translate(en, 'zh-CN'), zh);
    assert.equal(translate(zh, 'en'), en);
  }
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
    'Queued tasks': '队列任务',
    '{0} queued task': '{0} 个队列任务',
    '{0} queued tasks': '{0} 个队列任务',
    'Collapse queue': '收起队列',
    'Expand queue': '展开队列',
  };
  for (const [source, translated] of Object.entries(copy)) {
    assert.equal(translate(source, 'zh-CN'), translated);
    assert.equal(translate(source, 'en'), source);
  }
});

test('space scan controls and progress phases are localized', () => {
  const copy = {
    'Cancel scan': '取消扫描',
    'Collecting reference files…': '正在收集引用文件…',
    'Checking conversation history…': '正在检查会话历史…',
    'Checking engine sessions…': '正在检查引擎会话…',
    'Checking cleanup candidates…': '正在检查可清理项目…',
    'Verifying references…': '正在核对引用…',
    'References changed; retrying…': '引用文件有变化，正在重试…',
    'Cancelling the scan…': '正在取消扫描…',
    'Scan cancelled. Files were not changed.': '扫描已取消，未更改任何文件。',
    'The space scan failed.': '空间扫描失败。',
    '{0} files checked': '已检查 {0} 个文件',
    '{0} of {1} files checked': '已检查 {0} / {1} 个文件',
    'Estimating time remaining…': '正在估算剩余时间…',
    'About {0} left': '预计剩余 {0}',
    'Finishing up…': '即将完成…',
    'Cleaning files…': '正在清理文件…',
    '{0} of {1} items processed': '已处理 {0} / {1} 项',
    '{0} items processed': '已处理 {0} 项',
    'Checking the scan for changes…': '正在核对扫描期间的变动…',
    'Removed {0} files ({1}). Skipped {2} candidates; {3} errors.': '已删除 {0} 个文件（{1}），跳过 {2} 项，发生 {3} 个错误。',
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
