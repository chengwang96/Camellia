'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StorageScanJob } = require('../src/main/storage-scan-job');

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-scan-job-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test('a completed scan can be reopened and a restart replaces its preview', async t => {
  const dataDir = temporary(t), pending = deferred();
  let cleanup;
  cleanup = {
    dataDir,
    signal: null,
    scan: () => {
      cleanup.onProgress({ phase: 'verify', files: 3, scannedFiles: 3, scannedBytes: 4096,
        totalFiles: 10, totalBytes: 8192, elapsedMs: 1500 });
      return pending.promise;
    },
  };
  const statuses = [];
  const job = new StorageScanJob({ cleanup, onChange: status => statuses.push(status), progressIntervalMs: 0 });
  assert.equal(job.status().state, 'idle');
  assert.equal(job.start().state, 'running');
  const result = { token: 'preview-token', candidates: [], cleanupGroups: [] };
  pending.resolve(result);
  await job.wait();
  assert.equal(job.status().state, 'complete');
  assert.equal(job.status().scannedFiles, 3);
  assert.equal(job.status().totalFiles, 10);
  assert.equal(job.status().totalBytes, 8192);
  assert.equal(job.status().elapsedMs, 1500);
  assert.equal(job.status().hasResult, true);
  assert.ok(statuses.some(status => status.state === 'running' && status.phase === 'verify'
    && status.totalFiles === 10 && status.scannedFiles === 3 && status.elapsedMs === 1500));
  assert.equal(fs.existsSync(path.join(dataDir, '.storage-scan-result.json')), true);
  assert.ok(statuses.some(status => status.state === 'complete'));
  const completed = JSON.parse(fs.readFileSync(path.join(dataDir, '.storage-scan.json'), 'utf8'));
  fs.writeFileSync(path.join(dataDir, '.storage-scan.json'), JSON.stringify({ version: 1, id: completed.id, state: 'complete',
    phase: 'complete', startedAt: Date.now(), updatedAt: Date.now() }));
  // A new job instance is what the Settings window sees after being reopened.
  const reopened = new StorageScanJob({ cleanup, onChange: () => {} });
  assert.deepEqual(reopened.result(), { ok: true, ...result });
  assert.equal(reopened.status().state, 'complete');
  const restored = reopened.savedPreview('preview-token');
  assert.equal(restored?.token, 'preview-token');
  assert.equal(Number.isFinite(restored?.createdAt), true);
  assert.equal(reopened.savedPreview('stale-token'), null);
  reopened.start();
  await reopened.wait();
  assert.equal(reopened.status().state, 'complete');
});

test('a restored complete preview expires after the cleanup preview window', async t => {
  const dataDir = temporary(t);
  const cleanup = { dataDir, signal: null, async scan() { return { token: 'expiring-token', candidates: [] }; } };
  const first = new StorageScanJob({ cleanup, onChange: () => {} });
  first.start();
  await first.wait();
  const scanFile = path.join(dataDir, '.storage-scan.json');
  const saved = JSON.parse(fs.readFileSync(scanFile, 'utf8'));
  saved.updatedAt = Date.now() - 31 * 60 * 1000;
  fs.writeFileSync(scanFile, JSON.stringify(saved));
  const reopened = new StorageScanJob({ cleanup, onChange: () => {} });
  assert.equal(reopened.status().state, 'idle');
  assert.equal(reopened.savedPreview('expiring-token'), null);
});

test('cancellation releases the scan without publishing a preview', async t => {
  const dataDir = temporary(t), pending = deferred();
  const cleanup = { dataDir, signal: null, scan: () => pending.promise };
  const job = new StorageScanJob({ cleanup, onChange: () => {} });
  job.start();
  assert.equal(job.cancel().phase, 'cancelling');
  pending.resolve({ token: 'late-token', candidates: [] });
  await job.promise.catch(() => {});
  assert.equal(job.status().state, 'cancelled');
  assert.equal(job.status().cancelled, true);
  assert.equal(job.result().ok, false);
  assert.equal(fs.existsSync(path.join(dataDir, '.storage-scan-result.json')), false);
});

test('a stopped scan can be restarted and a new result replaces the old preview', async t => {
  const dataDir = temporary(t);
  let calls = 0;
  const cleanup = { dataDir, signal: null, async scan() { calls++; return { token: 'preview-' + calls, candidates: [] }; } };
  const first = new StorageScanJob({ cleanup, onChange: () => {} });
  first.start();
  await first.wait();
  const stale = new StorageScanJob({ cleanup, onChange: () => {} });
  assert.deepEqual(stale.result(), { ok: true, token: 'preview-1', candidates: [] });

  const pending = deferred();
  cleanup.scan = () => pending.promise;
  stale.start();
  pending.resolve({ token: 'preview-2', candidates: [{ path: 'old' }] });
  await stale.wait();
  assert.deepEqual(stale.result(), { ok: true, token: 'preview-2', candidates: [{ path: 'old' }] });
});

test('an open preview expires too, and damaged persisted state does not prevent another scan', async t => {
  const dataDir = temporary(t);
  let now = 1000;
  fs.writeFileSync(path.join(dataDir, '.storage-scan.json'), '{');
  const cleanup = { dataDir, async scan() { return { token: 'review', candidates: [] }; } };
  const job = new StorageScanJob({ cleanup, now: () => now });
  assert.equal(job.status().state, 'idle');
  assert.ok((await job.startAndWait()).ok);
  now += 31 * 60 * 1000;
  assert.equal(job.result().ok, false);
  assert.equal(job.status().state, 'expired');
  await assert.rejects(job.clean({ token: 'review' }), /Scan again/);
  assert.ok((await job.startAndWait()).ok);
});

test('cleanup progress survives the renderer, permits safe retry, and never reopens a consumed token', async t => {
  const dataDir = temporary(t), pending = deferred(), preview = { token: 'once', candidates: [] };
  let calls = 0, scans = 0;
  const cleanup = { dataDir, async scan() { scans++; return preview; },
    async clean() {
      if (++calls === 1) throw Object.assign(new Error('Reference files changed'), { retryable: true });
      cleanup.onProgress({ phase: 'cleaning', scannedFiles: 8, totalFiles: 12 });
      return pending.promise;
    } };
  const job = new StorageScanJob({ cleanup });
  await job.startAndWait();
  await assert.rejects(job.clean(preview), /changed/);
  assert.equal(job.result().token, preview.token);
  const done = job.clean(preview);
  assert.equal(job.status().state, 'cleaning');
  assert.equal(job.status().scannedFiles, 8);
  assert.equal(job.result().ok, false);
  assert.throws(() => job.start(), /already running/);
  await assert.rejects(job.clean(preview), /already running/);
  pending.resolve({ files: 12, bytes: 512, errors: [], skipped: 0 });
  assert.equal((await done).files, 12);
  assert.equal(scans, 1);
  assert.equal(job.status().outcome.files, 12);
  assert.equal(new StorageScanJob({ cleanup }).result().ok, false);
});
