'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const refs = require('../src/renderer/shared/attachment-references');

test('history preserves sparse numbers and fills gaps without stealing a saved number', () => {
  const files = [{}, { attachmentNumber: 4 }, { attachmentNumber: 1 }, { attachmentNumber: 4 }];
  assert.deepEqual(refs.numbered(files).map(item => item.number), [2, 4, 1, 3]);
  assert.equal(files[0].attachmentNumber, undefined);
});

test('known references tokenize together and unknown numbers remain literal', () => {
  const file = { path: 'D:/a.png', name: 'a.png', attachmentNumber: 2 };
  assert.deepEqual(refs.tokenize('See [Attachment #2]【附件 2】. Unknown [Attachment #9].', [file]), [
    { type: 'text', text: 'See ' },
    { type: 'reference', number: 2, file, text: '[Attachment #2]' },
    { type: 'reference', number: 2, file, text: '【附件 2】' },
    { type: 'text', text: '. Unknown [Attachment #9].' },
  ]);
  assert.deepEqual(refs.tokenize('【附件 1】', []), [{ type: 'text', text: '【附件 1】' }]);
});

test('deleting or reordering files rebases all mentions by id in one pass', () => {
  const files = ['first', 'second', 'third'].map((attachmentId, i) => ({
    name: 'screenshot.png', attachmentId, attachmentNumber: i + 1,
  }));
  const body = '#3 [Attachment #3][Attachment #2][附件 #1]【附件 3】[Attachment #99]';
  assert.equal(refs.rebase(body, files, [files[0], { ...files[2] }]),
    '#3 [Attachment #2][Attachment #1][Attachment #2][Attachment #99]');
  assert.equal(refs.rebase(body, files, files.slice().reverse()),
    '#3 [Attachment #1][Attachment #2][Attachment #3][Attachment #1][Attachment #99]');
  assert.equal(refs.rebase(body, files, []), '#3 [Attachment #99]');
});

test('restoring an old draft with gaps compresses numbers without changing the sent copy', () => {
  const old = [{ attachmentNumber: 2 }, { attachmentNumber: 3 }, { attachmentNumber: 4 }];
  assert.equal(refs.rebase('【附件 4】[Attachment #2]', old, old), '[Attachment #3][Attachment #1]');
  assert.deepEqual(old.map(file => file.attachmentNumber), [2, 3, 4]);
});
