'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { translate } = require('../src/shared/i18n');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/chat.js'), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('  function apiFailureLabel(failure) {');
const end = source.indexOf('  function runResultChip(', start);
if (start < 0 || end < 0) throw new Error('Could not locate API route status helpers');
const helpers = source.slice(start, end);

function fixture(language) {
  const state = { window: { CamelliaI18n: { t: text => translate(text, language) } } };
  vm.createContext(state);
  vm.runInContext(helpers + '\nthis.routeText = apiRouteProgressText;', state);
  return state;
}

test('API route progress names the provider and keeps the previous failure visible', () => {
  const state = fixture('en');
  assert.equal(state.routeText({ state: 'waiting', provider: 'Ollama' }), 'Waiting for a response from Ollama…');
  assert.equal(state.routeText({ state: 'waiting', provider: 'Ollama',
    failure: { provider: 'OpenCode Go', reason: 'Connection failed or timed out' } }),
  'OpenCode Go · Connection failed or timed out · Trying another route through Ollama…');
  assert.equal(state.routeText({ state: 'exhausted',
    failure: { provider: 'Ollama', reason: 'Connection failed or timed out' } }),
  'Ollama · Connection failed or timed out · No available API route. Waiting for the engine to handle the error…');
  assert.equal(state.routeText({ state: 'interrupted' }),
    'The provider response was interrupted. Waiting for the engine…');
  assert.equal(state.routeText({ state: 'clear' }), '');
});

test('API route progress translates both the failure and the provider placeholder', () => {
  const state = fixture('zh-CN');
  assert.equal(state.routeText({ state: 'waiting', provider: 'Ollama' }), '正在等待 Ollama 响应…');
  assert.equal(state.routeText({ state: 'waiting', provider: 'Ollama',
    failure: { provider: 'OpenCode Go', reason: 'Connection failed or timed out' } }),
  'OpenCode Go · 连接失败或超时 · 正在尝试 Ollama 的其他线路…');
  assert.equal(state.routeText({ state: 'exhausted',
    failure: { provider: 'Ollama', reason: 'Connection failed or timed out' } }),
  'Ollama · 连接失败或超时 · 当前没有可用的 API 线路，正在等待引擎处理错误…');
});
