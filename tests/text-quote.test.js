'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

global.window = {};
require('../src/renderer/chat/text-quote.js');
const { composePrompt, composeDisplayText, normalize } = global.window.CamelliaTextQuotes;

test('text quotes preserve multiline content in display and prompt', () => {
  const quotes = normalize([{ id: 'a', text: '  first line\nsecond line  ', seq: 2 }]);
  const quoted = '> first line\n> second line';
  assert.equal(composeDisplayText('Compare this', quotes), quoted + '\n\nCompare this');
  assert.equal(composePrompt('Compare this', quotes), quoted + '\n\nCompare this');
  assert.deepEqual(quotes, [{ id: 'a', text: 'first line\nsecond line', seq: 2 }]);
});

test('multiple text quotes remain separate and quote-only prompts have an instruction', () => {
  const quotes = normalize([{ id: 'a', text: '第一段' }, { id: 'b', text: 'Second reply' }]);
  assert.equal(composeDisplayText('', quotes), '> 第一段\n\n> Second reply');
  assert.equal(composePrompt('', quotes), '> 第一段\n\n> Second reply\n\nPlease respond to the quoted agent reply.');
});

test('text quote normalization rejects empty values and invalid sequences', () => {
  const quotes = normalize([null, '', { text: '   ' }, { id: 'valid', text: 'kept', seq: -2 }]);
  assert.deepEqual(quotes, [{ id: 'valid', text: 'kept' }]);
  assert.equal(composePrompt('plain message', []), 'plain message');
  assert.equal(composeDisplayText('plain message', null), 'plain message');
});
