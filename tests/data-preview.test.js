'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { indexTable, supports, searchJson } = require('../src/renderer/chat/data-preview');
const { chunks, createLineIndex } = require('../src/renderer/chat/preview-source');

test('CSV and TSV preserve quoting, multiline fields, BOM and empty cells', async () => {
  const csv = await indexTable({ text: '\uFEFFname,value,extra\r\n"A,B","line 1\nline 2",\r\n"a""b",42,end\r\n' });
  assert.deepEqual([0, 1, 2].map(csv.row), [['name', 'value', 'extra'], ['A,B', 'line 1\nline 2', ''], ['a"b', '42', 'end']]);
  assert.equal(csv.warning, false);
  assert.deepEqual([...await csv.search('a"b', 1)], [2]);
  assert.deepEqual([...await csv.search('42,end', 1)], []);
  const tsv = await indexTable({ name: 'rows.tsv', text: 'name\tvalue\nA\t42' });
  assert.deepEqual([tsv.row(0), tsv.row(1)], [['name', 'value'], ['A', '42']]);
  assert.equal(supports({ extension: '.JSON' }), true);
  assert.equal(supports({ name: 'report.csv' }), true);
  assert.equal(supports({ extension: 'JSONL' }), false);
});

test('a million data rows are accessible without materializing a million arrays', async () => {
  const rows = await indexTable({ text: 'value\n' + 'a\n'.repeat(999999) + 'Last\nexcluded\n' });
  assert.equal(rows.count, 1000001);
  assert.deepEqual(rows.row(1000000), ['Last']);
  assert.deepEqual([...await rows.search('last', 1)], [1000000]);
  assert.deepEqual([...await rows.search('last', 0)], []);
  assert.deepEqual(rows.row(1000001), []);
  assert.equal(rows.truncated, true);
  const columns = await indexTable({ text: Array(201).fill('a').join(',') });
  assert.equal(columns.row(0).length, 200);
  assert.equal(columns.truncated, true);
  assert.ok((await indexTable({ text: 'name,value\n"unclosed' })).warning);
});

test('table indexing preserves CRLF across boundaries, skips empty records and cancels searches', async () => {
  const field = 'x'.repeat(65536);
  const csv = await indexTable({ text: 'k,v\r\n\r\n ,  \r\n"a","' + field + '\r\n""尾"""\r\nb,2\r\n' });
  assert.equal(csv.count, 3);
  assert.deepEqual(csv.row(1), ['a', field + '\r\n"尾"']);
  assert.deepEqual(csv.row(2), ['b', '2']);
  assert.equal(csv.warning, false);
  const signal = AbortSignal.abort();
  await assert.rejects(csv.search('b', 1, signal), { name: 'AbortError' });
  await assert.rejects(indexTable({ text: 'a,b' }, signal), { name: 'AbortError' });
});

test('virtual text handles tiny chunks, split CRLF, long lines and source line positions', () => {
  const index = createLineIndex();
  const line = 'x'.repeat(2047) + '😀' + 'a'.repeat(6000);
  const text = 'A\r\nB\n\r' + line + '\r\n尾\n';
  for (let i = 0; i < text.length; i += 7) index.append(text.slice(i, i + 7), i + 7 >= text.length);
  const rows = index.rows(0, index.count);
  assert.deepEqual(rows.slice(0, 3), ['A', 'B', '']);
  assert.ok(rows.every(row => row.isWellFormed() && row.length <= 2048));
  assert.equal(rows.slice(3, -2).join(''), line);
  assert.deepEqual(rows.slice(-2), ['尾', '']);
  assert.equal(index.rowForLine(4), 3);
  assert.equal(index.rowForLine(5), rows.length - 2);
  assert.deepEqual(index.rows(1, 4), rows.slice(1, 4));
});

test('IPC byte chunks decode UTF-8 incrementally and stop immediately on cancellation', async t => {
  const bytes = Buffer.from('头😀\r\n尾');
  const abort = new AbortController();
  global.window = { dshDesktop: { previewTextChunk: (token, offset) => bytes.subarray(offset, offset + 2) } };
  t.after(() => { delete global.window; });
  const file = { textSource: { token: 'test', length: bytes.length } };
  let value = '';
  for await (const chunk of chunks(file, abort.signal)) value += chunk.text;
  assert.equal(value, bytes.toString());
  const stream = chunks(file, abort.signal);
  await stream.next();
  abort.abort();
  await assert.rejects(stream.next(), { name: 'AbortError' });
});

test('JSON search finds nested keys and values without unsafe property traversal', () => {
  const data = JSON.parse('{"__proto__":{"label":"Needle"},"other":[1,false,null]}');
  assert.equal(searchJson(data, 'needle').matches[0].path, '$["__proto__"]["label"]');
  assert.equal(searchJson(data, 'false').matches[0].value, false);
  assert.equal(searchJson(data, 'other').matches.length, 1);
  assert.equal(searchJson(data, 'absent').matches.length, 0);
  assert.equal(searchJson(Array(201).fill('match'), 'match').matches.length, 100);
  assert.equal(searchJson(Array(201).fill('match'), 'match').limited, true);
  let deep = 'value';
  for (let depth = 0; depth < 55; depth++) deep = { child: deep };
  assert.equal(searchJson(deep, 'absent').limited, true);
});
