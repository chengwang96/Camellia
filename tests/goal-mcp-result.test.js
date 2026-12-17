'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatToolResult, MAX_IMAGE_BYTES, MAX_IMAGE_BASE64, MAX_TOOL_RESPONSE_BYTES } = require('../src/engines/goal-mcp-result');

test('tool results stay textual unless a bounded image was explicitly returned', () => {
  const formatted = formatToolResult({ text: JSON.stringify({ ok: true, task_id: 't', files: ['a'] }) });
  assert.equal(formatted.content.length, 1);
  assert.equal(formatted.content[0].type, 'text');
  assert.equal(JSON.parse(formatted.content[0].text).task_id, 't');
  assert.equal(formatted.isError, false);
});

test('a computer-use screenshot becomes one MCP image block and is not duplicated in text', () => {
  const formatted = formatToolResult({
    ok: true,
    task_id: 't',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
  });
  assert.equal(formatted.content.length, 2);
  assert.equal(formatted.content[1].type, 'image');
  assert.equal(formatted.content[1].mimeType, 'image/png');
  assert.equal(formatted.content[1].data, 'iVBORw0KGgo=');
  assert.equal(JSON.parse(formatted.content[0].text).images, undefined);
});

test('oversized or unsupported images are replaced by a text note', () => {
  const oversized = formatToolResult({ ok: true, images: [
    { mimeType: 'image/png', data: 'a'.repeat(Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 8) }] });
  assert.equal(oversized.content.some(block => block.type === 'image'), false);
  assert.match(oversized.content.at(-1).text, /inline image limit/);
  const unsupported = formatToolResult({ ok: true, images: [
    { mimeType: 'image/svg+xml', data: 'PHN2Zz4=' }] });
  assert.equal(unsupported.content.length, 1);
});

test('high-resolution screenshots up to the 5 MiB inline limit are preserved', () => {
  assert.equal(MAX_IMAGE_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_IMAGE_BASE64, Math.ceil(MAX_IMAGE_BYTES / 3) * 4);
  assert.ok(MAX_TOOL_RESPONSE_BYTES >= MAX_IMAGE_BASE64 + 2 * 1024 * 1024);
  const noise = formatToolResult({ result: JSON.stringify({ ok: true }), images: [
    { mimeType: 'image/jpeg', data: Buffer.alloc(Math.round(2.8 * 1024 * 1024), 0x5a).toString('base64') }] });
  assert.equal(noise.content.at(-1).type, 'image');
  assert.equal(noise.content.at(-1).mimeType, 'image/jpeg');
  const exact = formatToolResult({ result: JSON.stringify({ ok: true }), images: [
    { mimeType: 'image/png', data: Buffer.alloc(MAX_IMAGE_BYTES, 0x61).toString('base64') }] });
  assert.equal(exact.content.at(-1).type, 'image');
  const over = formatToolResult({ result: JSON.stringify({ ok: true }), images: [
    { mimeType: 'image/png', data: Buffer.alloc(MAX_IMAGE_BYTES + 1, 0x61).toString('base64') }] });
  assert.equal(over.content.some(block => block.type === 'image'), false);
  assert.match(over.content.at(-1).text, /inline image limit/);
});

test('a socket envelope keeps the text payload and one image channel', () => {
  const formatted = formatToolResult({
    result: JSON.stringify({ ok: true, task_id: 't' }),
    images: [{ mimeType: 'image/jpeg', data: 'AA==' }],
  });
  assert.equal(formatted.content.length, 2);
  assert.equal(JSON.parse(formatted.content[0].text).task_id, 't');
  assert.equal(formatted.content[1].mimeType, 'image/jpeg');
});
