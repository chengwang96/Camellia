'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { removeTree } = require('./test-fs.cjs');
const { runReviewJob } = require('../src/engines/review-worker');

test('review worker captures, copies and rechecks a real workspace without blocking the caller', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-worker-'));
  t.after(() => removeTree(root));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'change.txt'), 'reviewed content');
  const summary = await runReviewJob('summary', { cwd: root });
  assert.equal(summary.count, 1);
  const target = await runReviewJob('capture', { cwd: root, options: { includeUntracked: true } });
  assert.equal(target.untracked[0].text, 'reviewed content');
  const snapshot = await runReviewJob('snapshot', { cwd: target.cwd, destination: path.join(root, 'snapshot') });
  assert.equal(snapshot.files, 1);
  assert.equal(fs.readFileSync(path.join(snapshot.directory, 'change.txt'), 'utf8'), 'reviewed content');
  assert.equal(fs.readFileSync(path.join(root, 'change.txt'), 'utf8'), 'reviewed content');
});

test('review snapshots honor includeUntracked and bound unrelated untracked files', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-worker-bound-'));
  const snapshots = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-worker-snapshots-'));
  t.after(() => removeTree(root));
  t.after(() => removeTree(snapshots));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'tracked content');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root, windowsHide: true });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'],
    { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'changed.txt'), 'review target');
  fs.writeFileSync(path.join(root, 'scratch.bin'), Buffer.alloc(8192, 1));
  const withoutUntracked = await runReviewJob('snapshot', {
    cwd: root, destination: path.join(snapshots, 'without-untracked'), options: { includeUntracked: false },
  });
  assert.equal(fs.existsSync(path.join(withoutUntracked.directory, 'changed.txt')), false);
  assert.equal(fs.existsSync(path.join(withoutUntracked.directory, 'scratch.bin')), false);
  assert.equal(fs.existsSync(path.join(withoutUntracked.directory, 'tracked.txt')), true);
  const bounded = await runReviewJob('snapshot', {
    cwd: root, destination: path.join(snapshots, 'bounded'),
    options: { includeUntracked: true, importantUntracked: ['changed.txt'],
      maxBytes: fs.statSync(path.join(root, 'tracked.txt')).size + fs.statSync(path.join(root, 'changed.txt')).size + 16,
      excludeWhenFull: true },
  });
  assert.equal(fs.existsSync(path.join(bounded.directory, 'changed.txt')), true);
  assert.equal(fs.existsSync(path.join(bounded.directory, 'scratch.bin')), false);
  assert.equal(bounded.skippedFileCount, 1);
  assert.deepEqual(bounded.skippedFiles, ['scratch.bin']);
  assert.ok(bounded.bytes > 0);
  const noOptionalBytes = await runReviewJob('snapshot', {
    cwd: root, destination: path.join(snapshots, 'no-optional-bytes'),
    options: { includeUntracked: true, importantUntracked: ['changed.txt'],
      maxBytes: 1024 * 1024, maxOptionalBytes: 0, excludeWhenFull: true },
  });
  assert.equal(fs.existsSync(path.join(noOptionalBytes.directory, 'changed.txt')), true);
  assert.equal(fs.existsSync(path.join(noOptionalBytes.directory, 'scratch.bin')), false);
  assert.equal(noOptionalBytes.skippedFileCount, 1);
  const noOptionalFiles = await runReviewJob('snapshot', {
    cwd: root, destination: path.join(snapshots, 'no-optional-files'),
    options: { includeUntracked: true, importantUntracked: ['changed.txt'],
      maxBytes: 1024 * 1024, maxOptionalFiles: 0, excludeWhenFull: true },
  });
  assert.equal(fs.existsSync(path.join(noOptionalFiles.directory, 'changed.txt')), true);
  assert.equal(fs.existsSync(path.join(noOptionalFiles.directory, 'scratch.bin')), false);
  assert.equal(noOptionalFiles.skippedFileCount, 1);
});

test('review capture skips oversized and binary untracked files and bounds text', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-worker-capture-'));
  t.after(() => removeTree(root));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'a.txt'), 'text a');
  fs.writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(path.join(root, 'huge.bin'), Buffer.alloc(4 * 1024 * 1024 + 1, 1));
  for (let index = 0; index < 5; index++) fs.writeFileSync(path.join(root, 'part' + index + '.txt'), 'x'.repeat(40000));
  const target = await runReviewJob('capture', { cwd: root, options: { includeUntracked: true } });
  assert.deepEqual(target.untracked.map(file => file.path), ['a.txt', 'part0.txt', 'part1.txt', 'part2.txt']);
  assert.ok(target.untracked.reduce((total, file) => total + file.text.length, 0) <= 120000);
});

test('review summary and target capture honor includeUntracked for untracked-only changes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-worker-untracked-'));
  t.after(() => removeTree(root));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'only untracked');
  const summaryAll = await runReviewJob('summary', { cwd: root, options: { includeUntracked: true } });
  assert.equal(summaryAll.count, 1);
  const summaryTracked = await runReviewJob('summary', { cwd: root, options: { includeUntracked: false } });
  assert.equal(summaryTracked.count, 0);
  const targetAll = await runReviewJob('capture', { cwd: root, options: { includeUntracked: true } });
  assert.equal(targetAll.status.length, 1);
  assert.equal(targetAll.untracked.length, 1);
  const targetTracked = await runReviewJob('capture', { cwd: root, options: { includeUntracked: false } });
  assert.equal(targetTracked.status.length, 0);
  assert.equal(targetTracked.untracked.length, 0);
});

test('review snapshots still fail when the review target itself exceeds the limit', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-worker-required-'));
  t.after(() => removeTree(root));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'target.txt'), 'review target');
  await assert.rejects(runReviewJob('snapshot', {
    cwd: root, destination: path.join(root, 'snapshot'),
    options: { importantUntracked: ['target.txt'], excludeWhenFull: true, maxBytes: 4 },
  }), /exceed the isolated snapshot limit/);
});

test('review worker accepts cancellation and remains usable for later work', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-cancel-'));
  t.after(() => removeTree(root));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'change.txt'), 'later work');
  const controller = new AbortController();
  const pending = runReviewJob('capture', { cwd: root, options: {} }, controller.signal);
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  const summary = await runReviewJob('summary', { cwd: root });
  assert.equal(summary.count, 1);
});

test('cancelling review preparation removes partial snapshots and releases its reservation', async t => {
  const { ReviewController } = require('../src/engines/review-control');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-review-prepare-cancel-'));
  t.after(() => removeTree(root));
  execFileSync('git', ['init'], { cwd: root, windowsHide: true });
  fs.writeFileSync(path.join(root, 'change.txt'), 'content');
  const target = await runReviewJob('capture', { cwd: root, options: {} });
  const parent = { id: 'parent', currentEngine: 'codex', cwd: root };
  const manager = { items: new Map([['parent', parent]]), get: () => parent, busy: () => false,
    validateEngine() {}, settings: () => ({ connection: 'api', model: 'fixture' }) };
  const controller = new ReviewController({ manager, dir: path.join(root, 'reviews'), skills: {} });
  const started = controller.start('parent', { reviewerEngine: 'codex', allowSameEngine: true }, { target });
  let id;
  for (let attempt = 0; attempt < 100 && !controller.pendingSnapshots.size; attempt++) await new Promise(resolve => setTimeout(resolve, 2));
  id = controller.pendingSnapshots.keys().next().value;
  assert.ok(id);
  await controller.cancel(id);
  await assert.rejects(started, error => error.name === 'AbortError');
  assert.equal(controller.pendingSnapshots.size, 0);
  assert.deepEqual(fs.readdirSync(controller.snapshotRoot), []);
});
