'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { removeTree } = require('./test-fs.cjs');
const { BAD_PORTS } = require('./bad-ports.cjs');
const { downloadLargeFile } = require('../src/main/large-download');
const { createDownloadConnection } = require('../src/main/download-network');

async function fixture(t, { ranges = true, advertiseRanges = ranges } = {}) {
  const payload = Buffer.alloc(512 * 1024);
  for (let index = 0; index < payload.length; index++) payload[index] = index % 251;
  const requests = [];
  let active = 0, maxActive = 0, fullRequests = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'HEAD') {
      res.setHeader('content-length', payload.length);
      if (advertiseRanges) res.setHeader('accept-ranges', 'bytes');
      res.end();
      return;
    }
    const match = ranges && /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!match) {
      fullRequests++;
      res.writeHead(200, { 'content-length': payload.length });
      res.end(payload);
      return;
    }
    const start = Number(match[1]), end = Math.min(Number(match[2]), payload.length - 1);
    requests.push({ start, end });
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 40));
    res.writeHead(206, {
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${payload.length}`,
    });
    res.end(payload.subarray(start, end + 1));
    active--;
  });
  for (;;) {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    if (!BAD_PORTS.has(server.address().port)) break;
    await new Promise(resolve => server.close(resolve));
  }
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-large-download-'));
  t.after(() => removeTree(root));
  return {
    payload,
    file: path.join(root, 'download.bin'),
    url: `http://127.0.0.1:${server.address().port}/artifact`,
    sha512: createHash('sha512').update(payload).digest('hex'),
    requests,
    get maxActive() { return maxActive; },
    get fullRequests() { return fullRequests; },
  };
}

test('large downloads use concurrent ranges and verify the complete artifact', async t => {
  const f = await fixture(t);
  const connection = createDownloadConnection({ mode: 'direct', url: '' });
  t.after(() => connection.close());
  const messages = [];
  await downloadLargeFile({ connection, url: f.url, file: f.file, expectedSha512: f.sha512,
    report: message => messages.push(message), threshold: 64 * 1024, segmentSize: 64 * 1024,
    downloadTimeout: 10000, segmentTimeout: 5000, attempts: 2,
    createSegmentConnection: () => createDownloadConnection({ mode: 'direct', url: '' }) });
  assert.deepEqual(fs.readFileSync(f.file), f.payload);
  assert.equal(f.requests.length, 8);
  assert.ok(f.maxActive >= 2, `expected concurrent ranges, saw ${f.maxActive}`);
  assert.match(messages.at(-1), /Downloading file… 1 MB \/ 1 MB/);
});

test('a server that ignores ranges falls back to one verified stream', async t => {
  const f = await fixture(t, { ranges: false, advertiseRanges: true });
  const connection = createDownloadConnection({ mode: 'direct', url: '' });
  t.after(() => connection.close());
  const messages = [];
  await downloadLargeFile({ connection, url: f.url, file: f.file, expectedSha512: f.sha512,
    report: message => messages.push(message), threshold: 64 * 1024, segmentSize: 64 * 1024,
    downloadTimeout: 10000, segmentTimeout: 5000, attempts: 2,
    createSegmentConnection: () => createDownloadConnection({ mode: 'direct', url: '' }) });
  assert.deepEqual(fs.readFileSync(f.file), f.payload);
  assert.ok(f.fullRequests >= 2, `expected failed ranges and a single fallback, saw ${f.fullRequests} full requests`);
  assert.ok(messages.some(message => /parallel download failed .*retrying with one connection/.test(message)));
});
