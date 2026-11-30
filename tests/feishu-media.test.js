'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { FeishuMediaStore, validate, imageSignature, outgoing, artifactIndex, readLimited, downloadMany } = require('../src/main/remote/feishu/media');
const { messageEvent } = require('../src/main/remote/feishu/events');
const { removeTree } = require('./test-fs.cjs');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 255, 217]);

test('Feishu media detection recognizes PNG and JPEG by bytes', () => {
  assert.equal(imageSignature(png), 'image/png');
  assert.equal(imageSignature(jpeg), 'image/jpeg');
  assert.equal(validate({ name: 'shot', bytes: png }).isImage, true);
  assert.equal(validate({ name: 'notes.txt', bytes: Buffer.from('hello') }).isImage, false);
});

test('Feishu media rejects invalid counts, names and oversized media', () => {
  assert.throws(() => validate({ name: 'empty', bytes: Buffer.alloc(0) }), /为空/);
  assert.throws(() => validate({ name: 'x'.repeat(200), bytes: png }), /附件|Invalid|name/i);
});

test('Feishu inbound reads stop as soon as a resource exceeds its budget', async () => {
  const stream = Readable.from([Buffer.alloc(6), Buffer.alloc(6)]);
  await assert.rejects(() => readLimited(stream, 10), /超过 20 MB/);
  const exact = await readLimited(Readable.from([Buffer.alloc(4), Buffer.alloc(6)]), 10);
  assert.equal(exact.length, 10);
});

test('Feishu inbound downloads enforce image and file limits before saving', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-feishu-download-'));
  context.after(() => removeTree(root));
  const store = new FeishuMediaStore({ directory: path.join(root, 'media') });
  const requested = [];
  const client = { im: { messageResource: { get: async request => {
    requested.push(request);
    return { getReadableStream: () => Readable.from([png]) };
  } } } };
  const files = await downloadMany({ client, store, chatId: 'oc_chat', messageId: 'om_1',
    media: [{ kind: 'image', key: 'img_1', name: 'photo' }] });
  assert.equal(files.length, 1);
  assert.equal(files[0].isImage, true);
  assert.deepEqual(requested[0].params, { type: 'image' });
  assert.deepEqual(requested[0].path, { message_id: 'om_1', file_key: 'img_1' });

  const denied = { im: { messageResource: { get: async () => {
    const error = new Error('Request failed with status code 400');
    error.response = { status: 400, data: Readable.from([Buffer.from(JSON.stringify({
      code: 99991672,
      msg: 'Access denied',
      error: { permission_violations: [{ subject: 'im:message:readonly' }] },
    }))]) };
    throw error;
  } } } };
  await assert.rejects(() => downloadMany({ client: denied, store, chatId: 'oc_chat', messageId: 'om_denied',
    media: [{ kind: 'image', key: 'img_denied', name: 'photo' }] }),
  /im:message:readonly.*权限|权限.*im:message:readonly/s);

  const oversized = { im: { messageResource: { get: async () => ({
    getReadableStream: () => Readable.from([Buffer.concat([png,
      Buffer.alloc(10 * 1024 * 1024 - png.length + 1)])]),
  }) } } };
  await assert.rejects(() => downloadMany({ client: oversized, store, chatId: 'oc_chat', messageId: 'om_2',
    media: [{ kind: 'image', key: 'img_2', name: 'large' }] }), /超过 10 MB/);
});

test('Feishu media store writes images and files under its own directory', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-feishu-media-'));
  context.after(() => removeTree(root));
  const store = new FeishuMediaStore({ directory: path.join(root, 'media') });
  const files = await store.saveMany({ chatId: 'oc_chat', messageId: 'om_1', entries: [
    { name: 'photo', bytes: png }, { name: 'notes.txt', bytes: Buffer.from('hello') },
  ] });
  assert.equal(files.length, 2);
  assert.equal(files[0].isImage, true);
  assert.match(files[0].name, /\.png$/);
  assert.equal(files[1].isImage, false);
  assert.equal(fs.readFileSync(files[1].path, 'utf8'), 'hello');
  assert.ok(files.every(file => file.path.startsWith(path.join(root, 'media'))));
});

test('Feishu message events expose image and file keys', () => {
  const base = { event_id: 'e', sender: { sender_id: { open_id: 'ou_12345678' } },
    message: { message_id: 'om_1', chat_id: 'oc_12345678', chat_type: 'p2p' } };
  const image = messageEvent({ ...base, message: { ...base.message, message_type: 'image',
    content: JSON.stringify({ image_key: 'img_v2_1' }) } });
  assert.deepEqual(image.media, [{ kind: 'image', key: 'img_v2_1', name: 'image' }]);
  const file = messageEvent({ ...base, message: { ...base.message, message_type: 'file',
    content: JSON.stringify({ file_key: 'file_v2_1', file_name: 'report.pdf' }) } });
  assert.deepEqual(file.media, [{ kind: 'file', key: 'file_v2_1', name: 'report.pdf' }]);
});

test('outgoing media uploads only explicit inline previews', () => {
  const root = path.resolve('work');
  const artifacts = ['chart.png', 'notes.txt', 'secret.env'].map(name => {
    const file = path.join(root, name);
    return { path: file, canonicalPath: file };
  });
  assert.deepEqual(outgoing(artifacts, '![chart](chart.png)'), [artifacts[0].path]);
  assert.deepEqual(outgoing(artifacts, '[notes](notes.txt) and [chart](chart.png)'), []);
  assert.deepEqual(outgoing(artifacts, 'See ' + artifacts[2].path), []);
});

test('artifact indexes retain only display metadata', () => {
  const files = [{ id: 'a'.repeat(64), name: 'report.pdf', kind: 'document', extension: 'PDF', size: 2048,
    canonical: 'C:/private/report.pdf' }];
  assert.deepEqual(artifactIndex(files), [{ id: 'a'.repeat(64), name: 'report.pdf',
    kind: 'document', extension: 'PDF', size: 2048, seq: undefined }]);
});

test('Feishu artifact pages are numbered and bounded', () => {
  const { page, formatFileSize, summaryText } = require('../src/main/remote/feishu/artifacts');
  const entries = Array.from({ length: 10 }, (_, index) => ({ name: `f${index}.png`, size: index * 1024 }));
  const first = page(entries, 0, 4);
  assert.deepEqual(first.entries.map(entry => entry.number), [1, 2, 3, 4]);
  assert.equal(first.nextOffset, 4);
  const last = page(entries, 8, 4);
  assert.deepEqual(last.entries.map(entry => entry.number), [9, 10]);
  assert.equal(last.nextOffset, null);
  assert.equal(formatFileSize(2048), '2 KB');
  assert.match(summaryText(entries), /10 个产物/);
});
