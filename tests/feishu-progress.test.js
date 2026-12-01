'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CARD_BODY_CHARS, cardTitle, formatCost, formatDuration, formatTokens,
  fullTextName, progressLine, shortToolName, splitForCard, turnSummary,
} = require('../src/main/remote/feishu/progress');

test('progress line names the running tool and keeps a clock', () => {
  const line = progressLine({
    process: [{ type: 'tool', title: 'mcp__filesystem__read_file', status: 'in_progress' }],
    startedAt: 1000, now: 42_000,
  });
  assert.equal(line, '正在执行 · read_file · 已 41 秒');
});

test('progress line distinguishes finished tools, failures and plans', () => {
  assert.equal(progressLine({
    process: [{ type: 'tool', title: 'Bash', status: 'completed' }],
    startedAt: 1000, now: 21_000, hasText: true,
  }), '正在生成回复 · 已 20 秒');
  assert.equal(progressLine({
    process: [{ type: 'tool', title: 'Bash', status: 'failed' }],
    startedAt: 1000, now: 21_000,
  }), '上一步失败，正在继续 · 已 20 秒');
  assert.equal(progressLine({
    process: [{ type: 'plan', text: '1. 检查' }], startedAt: 1000, now: 21_000,
  }), '正在按计划执行 · 已 20 秒');
});

test('progress line reports waiting instead of pretending to work', () => {
  assert.equal(progressLine({ startedAt: 1000, now: 6000 }), '正在思考 · 已 5 秒');
  assert.equal(progressLine({ startedAt: 1000, now: 31_000 }), '等待模型 · 已 30 秒');
  assert.equal(progressLine({ startedAt: 1000, now: 31_000, hasText: true }), '正在生成回复 · 已 30 秒');
});

test('tool names drop the MCP server prefix and stay bounded', () => {
  assert.equal(shortToolName('mcp__github__create_issue'), 'create_issue');
  assert.equal(shortToolName('mcp__notion__search'), 'search');
  assert.equal(shortToolName(''), '');
  assert.equal(shortToolName('x'.repeat(60)).length, 28);
});

test('duration and token formatting stay compact', () => {
  assert.equal(formatDuration(500), '500ms');
  assert.equal(formatDuration(42_000), '42 秒');
  assert.equal(formatDuration(192_000), '3 分 12 秒');
  assert.equal(formatDuration(3_600_000), '1 小时');
  assert.equal(formatTokens(820), '820');
  assert.equal(formatTokens(9200), '9.2k');
  assert.equal(formatTokens(1_240_000), '1.2M');
  assert.equal(formatCost(0), '');
  assert.equal(formatCost(0.0002), '$0.0002');
  assert.equal(formatCost(0.043), '$0.04');
});

test('turn summary puts state, time, usage, context and artifacts on one line', () => {
  const line = turnSummary({
    details: { state: 'complete', duration_ms: 28_400, total_cost_usd: 0.04,
      usage: { input_tokens: 8000, output_tokens: 1200 } },
    context: { used: 34_000, cap: 100_000 },
    artifactCount: 3,
  });
  assert.equal(line, '已完成 · 28 秒 · 9.2k tokens · $0.04 · 上下文 34% · 3 个产物');
});

test('a stopped or failed turn is never labelled complete', () => {
  assert.match(turnSummary({ state: 'stopped' }), /^已停止/);
  assert.match(turnSummary({ state: 'error' }), /^出错/);
  assert.equal(turnSummary({}), '已完成');
  assert.match(turnSummary({ details: { state: 'stopped', duration_ms: 1000 } }), /已停止 · 1 秒/);
});

test('card body splits at a block boundary and reports the remainder', () => {
  const text = 'a'.repeat(40) + '\n' + 'b'.repeat(40);
  const split = splitForCard(text, 45);
  assert.equal(split.head, 'a'.repeat(40));
  assert.equal(split.rest, 'b'.repeat(40));

  const plain = splitForCard('x'.repeat(100), 50);
  assert.equal(plain.head.length, 50);
  assert.equal(plain.head + plain.rest, 'x'.repeat(100));

  const short = splitForCard('short answer');
  assert.equal(short.rest, '');
  assert.ok(CARD_BODY_CHARS >= 4000);
});

test('full-text attachment names are safe and unique per turn', () => {
  assert.equal(fullTextName('发布/前:检查?', 7), '发布-前-检查-7.md');
  assert.equal(fullTextName('', 3), 'camellia-answer-3.md');
  assert.equal(fullTextName('a'.repeat(80), 1).length <= 40 + '-1.md'.length, true);
});

test('card titles identify the conversation without overflowing the header', () => {
  assert.equal(cardTitle('  发布前检查\n'), '发布前检查');
  assert.equal(cardTitle(''), 'Camellia');
  assert.equal(cardTitle('x'.repeat(40)).length, 24);
});
