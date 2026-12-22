'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ConversationHistory, FLAGS, tokens, contextRow } = require('../src/engines/conversation-history');
const { SharedConversations, ENGINES } = require('../src/engines/shared-conversations');
const { RemoteReadModel } = require('../src/main/remote/read-model');
const { RemoteGateway } = require('../src/main/remote/gateway');
const { removeTree } = require('./test-fs.cjs');

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-history-storage-'));
  assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
  const history = new ConversationHistory(root, options);
  t.after(() => { history.close(); removeTree(root); });
  const seed = rows => fs.writeFileSync(path.join(root, 'sample.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
  return { root, history, seed };
}
function logical(rows) {
  const result = [];
  for (const original of rows) {
    const { previousAttempt, ...row } = original;
    if (row.role === 'revision') {
      const at = result.findIndex(r => r.role === 'user' && r.seq === row.replacesSeq);
      result.splice(at, result.length - at, { ...row, role: 'user' });
    } else result.push(row);
  }
  return result;
}
function managerFixture(t) {
  const { root, history } = fixture(t);
  history.close();
  let config = { sharedMeta: { workspaces: [] } };
  const args = { dir: root, loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; },
    drivers: Object.fromEntries(ENGINES.map(engine => [engine, { settings: () => ({ model: 'test', connection: 'api' }) }])) };
  const manager = new SharedConversations(args);
  t.after(() => manager.closeGoalTools());
  const conversation = manager.create('codex', null, 'History', root);
  return { root, manager, conversation, args };
}

test('cold indexing is chunked; 100 warm remote refreshes never reread or reparse saved history', t => {
  const { root, manager, conversation: c } = managerFixture(t);
  const benchmark = process.env.CAMELLIA_HISTORY_BENCHMARK === '1', count = benchmark ? 50000 : 10000;
  const rows = Array.from({ length: count }, (_, i) => ({ seq: i + 1, role: i % 2 ? 'assistant' : 'user', at: i, text: '汉😀 x '.repeat(120) }));
  fs.writeFileSync(path.join(root, c.id + '.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''));
  c.seq = rows.length; manager.save(c);
  const reader = new RemoteReadModel(manager), device = { id: 'phone', permission: 'read', allWorkspaces: true };
  const first = reader.snapshot(device, c.id);
  assert.equal(first.messages.length, 200); assert.equal(first.nextBefore, count - 199);
  const baseline = { ...manager.historyStore.metrics };
  if (benchmark) global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed; let heapPeak = heapBefore;
  for (let i = 0; i < 100; i++) {
    assert.deepEqual(reader.snapshot(device, c.id), first);
    if (benchmark) heapPeak = Math.max(heapPeak, process.memoryUsage().heapUsed);
  }
  if (benchmark) global.gc?.();
  assert.equal(manager.historyStore.metrics.historyBytes, baseline.historyBytes);
  assert.equal(manager.historyStore.metrics.parsedRows, baseline.parsedRows);
  assert.equal(manager.historyStore.metrics.indexBytes, baseline.indexBytes);
  assert.ok(manager.historyStore.used <= manager.historyStore.limit);
  t.diagnostic(JSON.stringify({ historyMiB: +(fs.statSync(path.join(root, c.id + '.jsonl')).size / 1048576).toFixed(3),
    updates: 100, repeatedHistoryBytes: manager.historyStore.metrics.historyBytes - baseline.historyBytes,
    repeatedParsedRows: manager.historyStore.metrics.parsedRows - baseline.parsedRows,
    indexKiB: +(fs.statSync(manager.historyStore.index(c.id)).size / 1024).toFixed(2),
    ...(benchmark ? { rows: count, chargedCacheMiB: +(manager.historyStore.used / 1048576).toFixed(3),
      warmHeapPeakIncreaseMiB: +((heapPeak - heapBefore) / 1048576).toFixed(3),
      warmRetainedHeapIncreaseMiB: +((process.memoryUsage().heapUsed - heapBefore) / 1048576).toFixed(3) } : {}) }));
});

test('history page lookups read only the requested index slice and stay bounded across a large transcript', t => {
  const h = fixture(t);
  const count = 5000;
  h.seed(Array.from({ length: count }, (_, i) => ({ seq: i + 1, role: i % 2 ? 'assistant' : 'user', text: 'row ' + i })));
  const first = h.history.page('sample', { limit: 100 });
  assert.equal(first.rows.length, 100);
  assert.equal(first.rows[0].seq, count - 99);
  assert.equal(first.nextBefore, count - 99);
  const baseline = { ...h.history.metrics };
  for (let i = 0; i < 50; i++) {
    const page = h.history.page('sample', { limit: 100 });
    assert.equal(page.rows.at(-1).text, 'row ' + (count - 1));
  }
  assert.equal(h.history.metrics.rebuilds, baseline.rebuilds);
  assert.ok(h.history.metrics.indexBytes - baseline.indexBytes < 100 * 80 * 64,
    'warm paging must not reread the complete sparse index');
  assert.ok(h.history.metrics.historyBytes - baseline.historyBytes <= 50 * 100 * 128,
    'warm paging reads only the selected rows, not the whole transcript');
});

test('append updates only the new index record and retains cached immutable messages', t => {
  const h = fixture(t);
  h.seed(Array.from({ length: 600 }, (_, i) => ({ seq: i + 1, role: 'user', text: 'message ' + i })));
  h.history.page('sample'); const bytes = h.history.metrics.historyBytes, parsed = h.history.metrics.parsedRows;
  h.history.append('sample', { seq: 601, role: 'assistant', text: 'New answer' });
  const page = h.history.page('sample');
  assert.equal(page.rows.at(-1).text, 'New answer');
  assert.ok(h.history.metrics.historyBytes - bytes < 200);
  assert.equal(h.history.metrics.parsedRows - parsed, 1);
  assert.equal(h.history.metrics.rebuilds, 1);
});

test('legacy and appended streaming tool snapshots stay out of public replay and token estimates', t => {
  const h = fixture(t), event = (id, status, output) => JSON.stringify({ type: 'gui:tool', id, status, output });
  const source = [{ seq: 1, role: 'user', text: 'Inspect the result' },
    { seq: 2, role: 'tool', text: event('write', 'pending', '') },
    { seq: 3, role: 'tool', text: event('write', 'in_progress', 'PARTIAL_OUTPUT') },
    { seq: 4, role: 'tool', text: event('write', 'completed', 'FINAL_OUTPUT') },
    { seq: 5, role: 'tool', text: 'Plain tool result' },
    { seq: 6, role: 'assistant', text: 'Finished' }];
  h.seed(source);
  const file = path.join(h.root, 'sample.jsonl'), original = fs.readFileSync(file);
  assert.deepEqual(h.history.rows('sample').map(row => row.seq), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(h.history.rows('sample', { mask: FLAGS.public }).map(row => row.seq), [1, 4, 5, 6]);
  assert.deepEqual(h.history.rows('sample', { mask: FLAGS.remote }).map(row => row.seq), [1, 4, 5, 6]);
  const retained = source.filter(row => [1, 4, 5, 6].includes(row.seq));
  const wanted = retained.reduce((sum, row) => sum + tokens(row.text) + 200 / 3, 0);
  assert.ok(Math.abs(h.history.estimate('sample') - wanted) < 1e-8);
  assert.ok(Math.abs(h.history.estimateRange('sample', { after: 1 }) - (wanted - tokens(source[0].text) - 200 / 3)) < 1e-8);
  assert.deepEqual(fs.readFileSync(file), original);

  h.history.append('sample', { seq: 7, role: 'tool', text: event('search', 'running', 'STREAMING_SEARCH') });
  assert.deepEqual(h.history.rows('sample', { mask: FLAGS.public }).map(row => row.seq), [1, 4, 5, 6]);
  h.history.append('sample', { seq: 8, role: 'tool', text: event('search', 'failed', 'SEARCH_ERROR') });
  assert.deepEqual(h.history.rows('sample', { mask: FLAGS.public }).map(row => row.seq), [1, 4, 5, 6, 8]);
  assert.deepEqual(h.history.rows('sample').map(row => row.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('streaming history compaction preserves retained bytes and rebuilds a usable index', t => {
  const h = fixture(t), event = (id, status, output) => JSON.stringify({ type: 'gui:tool', id, status, output });
  const source = [{ seq: 1, role: 'user', text: 'Inspect the result', attachments: [{ path: ' retained.txt' }] },
    { seq: 2, role: 'tool', internal: true, text: event('write', 'pending', '') },
    { seq: 3, role: 'tool', internal: true, text: event('write', 'in_progress', 'PARTIAL_OUTPUT') },
    { seq: 4, role: 'tool', text: event('write', 'completed', 'FINAL_OUTPUT') },
    { seq: 5, role: 'tool', internal: true, text: 'Internal evidence' },
    { seq: 6, role: 'assistant', text: 'Finished' }];
  h.seed(source);
  const file = path.join(h.root, 'sample.jsonl'), original = fs.readFileSync(file);
  h.history.page('sample');
  const result = h.history.compactStreaming('sample');
  assert.equal(result.changed, true);
  assert.equal(result.removedRows, 2);
  assert.equal(fs.readFileSync(result.backup).equals(original), true);
  const retained = [source[0], source[3], source[4], source[5]];
  assert.deepEqual(fs.readFileSync(file), Buffer.from(retained.map(row => JSON.stringify(row) + '\n').join('')));
  assert.deepEqual(h.history.rows('sample').map(row => row.seq), [1, 4, 5, 6]);
  assert.deepEqual(h.history.rows('sample', { mask: FLAGS.public }).map(row => row.seq), [1, 4, 6]);
  h.history.append('sample', { seq: 7, role: 'assistant', text: 'After compaction' });
  assert.deepEqual(h.history.page('sample').rows.map(row => row.seq), [1, 6, 7]);
  assert.equal(h.history.compactStreaming('sample').changed, false);
});

test('streaming history compaction refuses to replace a source that changes before commitment', t => {
  const h = fixture(t);
  h.seed([{ seq: 1, role: 'user', text: 'Keep' },
    { seq: 2, role: 'tool', internal: true, text: JSON.stringify({ type: 'gui:tool', id: 'write', status: 'running', output: 'temporary' }) }]);
  const file = path.join(h.root, 'sample.jsonl'), original = fs.readFileSync(file), copy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (source, target, mode) => {
    copy(source, target, mode);
    if (source === file && target.includes('.pre-stream-compact-'))
      fs.appendFileSync(file, JSON.stringify({ seq: 3, role: 'assistant', text: 'Concurrent reply' }) + '\n');
  });
  assert.throws(() => h.history.compactStreaming('sample'), /changed while compacting/);
  assert.deepEqual(fs.readFileSync(file), Buffer.concat([original, Buffer.from(JSON.stringify({ seq: 3, role: 'assistant', text: 'Concurrent reply' }) + '\n')]));
  assert.equal(h.history.rows('sample').at(-1).text, 'Concurrent reply');
  assert.equal(fs.readdirSync(h.root).some(name => name.includes('.stream-') && name.endsWith('.tmp')), false);
});

test('shared history compaction runs in a worker while blocking new sends', async t => {
  const { manager, conversation: c } = managerFixture(t);
  manager.append(c, { role: 'user', text: 'Keep this request' });
  manager.append(c, { role: 'tool', internal: true, text: JSON.stringify({ type: 'gui:tool', id: 'write', status: 'running', output: 'temporary' }) });
  manager.append(c, { role: 'tool', text: JSON.stringify({ type: 'gui:tool', id: 'write', status: 'completed', output: 'final' }) });
  manager.save(c);
  const pending = manager.command('codex', 'compact-history-storage', { sessionId: c.id });
  assert.equal(manager.busy(c.id), true);
  await assert.rejects(manager.send('codex', { sessionId: c.id, prompt: 'Do not interleave' }), /Wait for this conversation/);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.removedRows, 1);
  assert.equal(manager.busy(c.id), false);
  assert.deepEqual(manager.rows(c).map(row => row.seq), [1, 3]);
});

test('high-frequency conversation saves coalesce and immediate saves cancel pending work', async t => {
  const { manager, conversation: c } = managerFixture(t);
  const persist = manager.save.bind(manager);
  let writes = 0;
  manager.save = conversation => { writes++; return persist(conversation); };
  manager.saveSoon(c); manager.saveSoon(c);
  assert.equal(writes, 0);
  manager.save(c);
  assert.equal(writes, 1);
  manager.saveSoon(c); manager.saveSoon(c);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(writes, 2);
});

test('reference indexing reads only appended rows within the same generation', t => {
  const h = fixture(t), first = 'a'.repeat(64), second = randomUUID(), third = 'b'.repeat(64);
  h.seed([{ seq: 1, role: 'user', text: 'Retain ' + first }, { seq: 2, role: 'assistant', text: 'Also retain ' + second }]);
  assert.deepEqual([...h.history.referenceIds('sample')].sort(), [first, second.toLowerCase()].sort());
  const before = { ...h.history.metrics };
  h.history.append('sample', { seq: 3, role: 'assistant', text: 'New reference ' + third });
  assert.deepEqual([...h.history.referenceIds('sample')].sort(), [first, second.toLowerCase(), third].sort());
  assert.equal(h.history.metrics.parsedRows - before.parsedRows, 1);
  assert.ok(h.history.metrics.historyBytes - before.historyBytes < 200);
  h.history.append('sample', { seq: 4, role: 'revision', replacesSeq: 1, text: 'Replace the request' });
  assert.equal(h.history.referenceIds('sample').has(first), true);
  assert.equal(h.history.referenceIds('sample').has(third), true);
});

test('fork persists the copied transcript in one batch', t => {
  const { root, manager, conversation: c } = managerFixture(t);
  const rows = Array.from({ length: 1200 }, (_, i) => ({ seq: i + 1, role: i % 2 ? 'assistant' : 'user', text: 'message ' + i }));
  fs.writeFileSync(path.join(root, c.id + '.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''));
  c.seq = rows.length; manager.save(c); manager.historyStore.ensure(c.id);
  const append = fs.appendFileSync;
  let writes = 0;
  t.mock.method(fs, 'appendFileSync', (file, ...args) => { writes++; return append(file, ...args); });
  const child = manager.fork('codex', { sessionId: c.id });
  assert.equal(writes, 1);
  assert.deepEqual(manager.messages(child).map(row => row.text), rows.map(row => row.text));
});

test('deleting a large conversation reads no message bodies and yields during file cleanup', async t => {
  const { root, manager, conversation: c } = managerFixture(t);
  const file = path.join(root, c.id + '.jsonl');
  const text = 'large saved message '.repeat(800);
  fs.writeFileSync(file, Array.from({ length: 1200 }, (_, i) =>
    JSON.stringify({ seq: i + 1, role: i % 2 ? 'assistant' : 'user', text }) + '\n').join(''));
  c.seq = 1200; manager.save(c);
  manager.historyStore.ensure(c.id);
  const before = { ...manager.historyStore.metrics };
  const started = performance.now();
  let settled = false;
  const deleting = manager.deleteConversation(c.id).then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'file cleanup must let the main process handle input before it finishes');
  assert.equal((await deleting).ok, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(manager.historyStore.metrics.historyBytes, before.historyBytes, 'deletion must not reread saved message text');
  assert.equal(manager.historyStore.metrics.parsedRows, before.parsedRows);
  t.diagnostic(JSON.stringify({ historyMiB: +(1200 * Buffer.byteLength(text) / 1048576).toFixed(2),
    deleteMs: +(performance.now() - started).toFixed(2), rereadHistoryBytes: manager.historyStore.metrics.historyBytes - before.historyBytes }));
});

test('handoff cleanup reads only file references and preserves references in another conversation', async t => {
  const { root, manager, conversation: c } = managerFixture(t);
  const sibling = manager.create('codex', null, 'Keep', root);
  const directory = path.join(root, 'handoffs');
  fs.mkdirSync(directory);
  const shared = path.join(directory, 'shared.md'), owned = path.join(directory, 'owned.md');
  fs.writeFileSync(shared, 'shared handoff'); fs.writeFileSync(owned, 'owned handoff');
  const text = 'unrelated message body '.repeat(800);
  for (const conversation of [c, sibling]) {
    const rows = Array.from({ length: 600 }, (_, i) => ({ seq: i + 1, role: i % 2 ? 'assistant' : 'user', text }));
    rows.push({ seq: 601, role: 'user', text: 'handoff attachment', attachments: [{ fullPath: shared }] });
    if (conversation === c) rows.push({ seq: 602, role: 'notice', text: 'summary', file: owned });
    fs.writeFileSync(path.join(root, conversation.id + '.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''));
    conversation.seq = rows.at(-1).seq; manager.save(conversation);
    manager.historyStore.ensure(conversation.id);
  }
  const before = { ...manager.historyStore.metrics };
  await manager.deleteConversation(c.id);
  assert.equal(fs.existsSync(owned), false);
  assert.equal(fs.existsSync(shared), true);
  assert.ok(manager.historyStore.metrics.historyBytes - before.historyBytes < 4096, 'unrelated histories must not be loaded during deletion');
  await manager.deleteConversation(sibling.id);
  assert.equal(fs.existsSync(shared), false);
});

test('handoff references exclude discarded edits and internal rows after restart', t => {
  const { root, manager, conversation: c, args } = managerFixture(t);
  const file = name => path.join(root, 'handoffs', name + '.md');
  manager.append(c, { role: 'user', text: 'discarded request', attachments: [{ path: file('old') }] });
  manager.append(c, { role: 'notice', text: 'discarded summary', file: file('summary') });
  manager.append(c, { role: 'revision', replacesSeq: 1, text: 'edited request', attachments: [{ fullPath: file('current') }] });
  manager.append(c, { role: 'tool', internal: true, text: 'private', file: file('private') });
  manager.append(c, { role: 'user', text: 'external file', attachments: [{ path: path.join(root, 'keep.md') }] });
  manager.save(c);
  const restarted = new SharedConversations(args);
  t.after(() => restarted.closeGoalTools());
  assert.deepEqual([...restarted.handoffFiles(restarted.get(c.id))], [file('current')]);
});

test('remote pages stop at their output budget and cache projections of oversized uncached rows', t => {
  const { root, manager, conversation: c } = managerFixture(t);
  const file = path.join(root, c.id + '.jsonl'), text = 'x'.repeat(6 * 1024 * 1024);
  const older = Array.from({ length: 20 }, (_, i) => JSON.stringify({ seq: i + 1, role: 'user', text: 'o'.repeat(300000) }) + '\n').join('');
  fs.writeFileSync(file, older + [21, 22, 23].map(seq => JSON.stringify({ seq, role: 'assistant', text }) + '\n').join(''));
  c.seq = 23; manager.historyStore.ensure(c.id);
  const reader = new RemoteReadModel(manager), device = { id: 'phone', permission: 'read', allWorkspaces: true };
  const parsed = manager.historyStore.metrics.parsedRows;
  const first = reader.snapshot(device, c.id);
  assert.equal(first.messages.length, 3); assert.equal(first.nextBefore, 21);
  assert.equal(manager.historyStore.metrics.parsedRows - parsed, 4);
  const baseline = { ...manager.historyStore.metrics };
  for (let i = 0; i < 5; i++) assert.deepEqual(reader.snapshot(device, c.id), first);
  assert.equal(manager.historyStore.metrics.parsedRows, baseline.parsedRows);
  assert.equal(manager.historyStore.metrics.historyBytes, baseline.historyBytes);
  assert.ok(manager.historyStore.used <= manager.historyStore.limit);
});

test('a restarted store reuses its persisted index without scanning history', t => {
  const h = fixture(t); h.seed(Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, role: 'user', text: 'x'.repeat(500) })));
  h.history.ensure('sample'); h.history.close();
  const restarted = new ConversationHistory(h.root); t.after(() => restarted.close());
  assert.equal(restarted.ensure('sample').maxSeq, 1000);
  assert.equal(restarted.metrics.historyBytes, 0); assert.equal(restarted.metrics.parsedRows, 0);
  assert.equal(restarted.page('sample', { limit: 100 }).rows.length, 100);
  assert.equal(restarted.metrics.parsedRows, 101);
});

test('revisions, repeated edits, internal rows and discarded attempts match the original effective history', t => {
  const h = fixture(t);
  const source = [{ seq: 1, role: 'user', text: 'first' }, { seq: 2, role: 'assistant', text: 'first answer', previousAttempt: { secret: 'discarded' } },
    { seq: 3, role: 'user', text: 'original' }, { seq: 4, role: 'assistant', text: 'old answer' }, { seq: 5, role: 'tool', internal: true, text: 'old tool' }];
  h.seed(source); const generation = h.history.ensure('sample').generation;
  const edit = { seq: 6, role: 'revision', replacesSeq: 3, text: 'edited' };
  h.history.append('sample', edit); source.push(edit);
  assert.notEqual(h.history.ensure('sample').generation, generation);
  assert.deepEqual(h.history.rows('sample'), logical(source));
  h.history.append('sample', { seq: 7, role: 'assistant', text: 'second attempt' }); source.push({ seq: 7, role: 'assistant', text: 'second attempt' });
  const again = { seq: 8, role: 'revision', replacesSeq: 6, text: 'edited again' }; h.history.append('sample', again); source.push(again);
  assert.deepEqual(h.history.rows('sample'), logical(source));
  assert.equal(h.history.ensure('sample').maxSeq, 8);
  const wanted = logical(source).filter(r => !r.internal && contextRow(r)).reduce((sum, r) => sum + tokens(r.text) + 200 / 3, 0);
  assert.ok(Math.abs(h.history.estimate('sample') - wanted) < 1e-8);
});

test('compaction estimates retain the original rules and detect changed or removed summary files', t => {
  const h = fixture(t), summary = path.join(h.root, 'summary.md');
  fs.writeFileSync(summary, 'Summary 中文😀');
  const source = [{ seq: 1, role: 'user', text: 'OLD'.repeat(1000) }, { seq: 2, role: 'notice', text: 'compacted', file: summary },
    { seq: 3, role: 'assistant', text: 'Context recovery failed: original retained' },
    { seq: 4, role: 'assistant', text: 'Error', runResult: { result: 'Error' } },
    { seq: 5, role: 'tool', internal: true, text: 'internal' }, { seq: 6, role: 'user', text: 'new 中文😀' }];
  h.seed(source);
  assert.ok(Math.abs(h.history.estimate('sample') - (tokens('Summary 中文😀') + tokens('new 中文😀') + 200 / 3)) < 1e-8);
  fs.writeFileSync(summary, 'Changed longer summary');
  assert.ok(Math.abs(h.history.estimate('sample') - (tokens('Changed longer summary') + tokens('new 中文😀') + 200 / 3)) < 1e-8);
  fs.unlinkSync(summary);
  const wanted = source.filter(r => !r.internal && contextRow(r)).reduce((sum, r) => sum + tokens(r.text) + 200 / 3, 0);
  assert.ok(Math.abs(h.history.estimate('sample') - wanted) < 1e-8);
});

test('native compaction notices are skipped without probing an undefined summary file', t => {
  const h = fixture(t), summary = path.join(h.root, 'summary.md');
  fs.writeFileSync(summary, 'Portable summary');
  h.seed([{ seq: 1, role: 'user', text: 'Before' },
    { seq: 2, role: 'notice', text: 'Context compacted', file: summary, compaction: { state: 'completed' } },
    { seq: 3, role: 'notice', text: 'Context compacted automatically', compaction: { native: true } },
    { seq: 4, role: 'user', text: 'After' }]);
  const original = fs.existsSync, invalid = [];
  fs.existsSync = value => {
    if (typeof value !== 'string' && !Buffer.isBuffer(value) && !(value instanceof URL)) invalid.push(value);
    return original(value);
  };
  try {
    assert.equal(h.history.summary('sample').seq, 2);
  } finally {
    fs.existsSync = original;
  }
  assert.deepEqual(invalid, []);
});

test('replay range estimates use only the index and respect effective sequences and internal rows', t => {
  const h = fixture(t);
  const source = [{ seq: 1, role: 'user', text: 'Old task' }, { seq: 2, role: 'assistant', text: 'Discarded' },
    { seq: 3, role: 'revision', replacesSeq: 1, text: 'Revised 中文😀' },
    { seq: 4, role: 'assistant', text: 'Kept answer' }, { seq: 5, role: 'tool', internal: true, text: 'Hidden' },
    { seq: 6, role: 'user', text: 'Next task' }];
  h.seed(source); h.history.ensure('sample');
  const parsed = h.history.metrics.parsedRows;
  for (const after of [-Infinity, 3, 4, 6]) for (const before of [4, 6, Infinity]) {
    const expected = logical(source).filter(row => row.seq > after && row.seq < before && !row.internal)
      .reduce((cost, row) => cost + tokens(row.text) + 200 / 3, 0);
    assert.ok(Math.abs(h.history.estimateRange('sample', { after, before }) - expected) < 1e-8);
  }
  assert.equal(h.history.metrics.parsedRows, parsed);
});

test('a summary snapshot survives internal appends after cache eviction and excludes the appended records', t => {
  const h = fixture(t, { cacheBytes: 8192 });
  h.seed([{ seq: 1, role: 'user', text: 'Original request' },
    { seq: 4, role: 'tool', text: 'x'.repeat(20000) }, { seq: 3, role: 'assistant', text: 'Older out-of-order record' }]);
  const source = h.history.iterate('sample', { mask: FLAGS.public, snapshot: true });
  assert.equal(source.next().value.seq, 1);
  h.history.forget('sample');
  h.history.append('sample', { seq: 5, role: 'assistant', internal: true, text: 'Internal summary' });
  assert.deepEqual([...source].map(row => row.seq), [4, 3]);
  assert.equal(h.history.rows('sample').at(-1).seq, 5);
  const invalid = h.history.iterate('sample', { snapshot: true });
  invalid.next();
  h.history.append('sample', { seq: 6, role: 'revision', replacesSeq: 1, text: 'Changed request' });
  assert.throws(() => [...invalid], /changed while reading/);
});

test('external replacement, truncation and corrupt derived headers rebuild without stale rows', t => {
  const h = fixture(t); h.seed([{ seq: 1, role: 'user', text: 'old' }]); h.history.rows('sample');
  const file = path.join(h.root, 'sample.jsonl'), next = file + '.new';
  fs.writeFileSync(next, JSON.stringify({ seq: 2, role: 'user', text: 'replacement' }) + '\n'); fs.renameSync(next, file);
  assert.equal(h.history.rows('sample')[0].text, 'replacement');
  fs.writeFileSync(file, ''); assert.deepEqual(h.history.rows('sample'), []);
  h.seed([{ seq: 3, role: 'user', text: 'final' }]); h.history.ensure('sample'); h.history.close();
  fs.writeFileSync(h.history.index('sample'), 'damaged derived data');
  assert.equal(h.history.rows('sample')[0].text, 'final');
});

test('damaged index records and edited header statistics rebuild from the unchanged JSONL', t => {
  const h = fixture(t); h.seed(Array.from({ length: 300 }, (_, i) => ({ seq: i + 1, role: 'user', text: 'message ' + i })));
  const expected = h.history.rows('sample'), original = fs.readFileSync(path.join(h.root, 'sample.jsonl'));
  const file = h.history.index('sample'), buffer = fs.readFileSync(file);
  buffer[4096 + 299 * 80 + 16] ^= 1; fs.writeFileSync(file, buffer);
  assert.deepEqual(h.history.page('sample', { limit: 5 }).rows, expected.slice(-5));
  const header = fs.readFileSync(file).subarray(0, 4096), parsed = JSON.parse(header.subarray(0, header.indexOf(0)).toString());
  parsed.total = 1; parsed.maxSeq = 999999;
  const changed = Buffer.alloc(4096); Buffer.from(JSON.stringify(parsed)).copy(changed);
  const fd = fs.openSync(file, 'r+'); try { fs.writeSync(fd, changed, 0, changed.length, 0); } finally { fs.closeSync(fd); }
  assert.equal(h.history.ensure('sample').maxSeq, 300);
  assert.deepEqual(fs.readFileSync(path.join(h.root, 'sample.jsonl')), original);
});

test('an unwritable derived cache falls back to an owned temporary index and retains readable history', t => {
  const h = fixture(t); h.seed([{ seq: 1, role: 'user', text: 'readable original' }]);
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (target, ...args) => {
    if (target === h.history.indexDir) throw Object.assign(new Error('Read-only cache'), { code: 'EACCES' });
    return mkdir(target, ...args);
  });
  assert.equal(h.history.rows('sample')[0].text, 'readable original');
  assert.equal(h.history.temporary.size, 1);
  const file = [...h.history.temporary][0]; assert.equal(path.dirname(file), os.tmpdir());
  h.history.close(); assert.equal(fs.existsSync(file), false);
});

test('UTF-8 byte offsets, CRLF, empty lines and valid unterminated rows retain exact message text', t => {
  const h = fixture(t), texts = ['中文😀\n\r"\\\ud800', 'second message'];
  fs.writeFileSync(path.join(h.root, 'sample.jsonl'), JSON.stringify({ seq: 1, role: 'user', text: texts[0] }) + '\r\n\n'
    + JSON.stringify({ seq: 2, role: 'assistant', text: texts[1] }));
  assert.deepEqual(h.history.rows('sample').map(r => r.text), texts);
  assert.equal(h.history.ensure('sample').tail !== null, true);
});

test('torn tails retain the original file; complete invalid lines still reject the conversation', t => {
  const h = fixture(t), file = path.join(h.root, 'sample.jsonl');
  const text = JSON.stringify({ seq: 1, role: 'user', text: 'valid' }) + '\n{"role":'; fs.writeFileSync(file, text);
  assert.equal(h.history.rows('sample')[0].text, 'valid'); assert.equal(h.history.ensure('sample').repaired, true);
  const backup = fs.readdirSync(h.root).find(n => n.startsWith('sample.jsonl.torn-'));
  assert.equal(fs.readFileSync(path.join(h.root, backup), 'utf8'), text);
  fs.writeFileSync(file, '{broken}\n');
  assert.throws(() => h.history.rows('sample'), /history is damaged/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken}\n');
});

test('cache eviction remains bounded across long conversations and cannot change authoritative history', t => {
  const h = fixture(t, { cacheBytes: 32 * 1024 });
  for (let i = 0; i < 20; i++) {
    const id = 'conversation-' + i;
    fs.writeFileSync(path.join(h.root, id + '.jsonl'), JSON.stringify({ seq: 1, role: 'user', text: 'x'.repeat(16000) }) + '\n');
    const rows = h.history.rows(id); rows[0].text = 'mutated caller copy';
    assert.ok(h.history.used <= h.history.limit);
    assert.equal(h.history.rows(id)[0].text.length, 16000);
  }
});

test('a lost derived append write never reports an already committed message as failed', t => {
  const h = fixture(t); h.seed([{ seq: 1, role: 'user', text: 'first' }]); h.history.ensure('sample');
  const write = fs.writeSync; let failed = false;
  const denied = t.mock.method(fs, 'writeSync', (...args) => { if (!failed) { failed = true; throw Object.assign(new Error('cache disk full'), { code: 'ENOSPC' }); } return write(...args); });
  assert.doesNotThrow(() => h.history.append('sample', { seq: 2, role: 'assistant', text: 'committed answer' }));
  denied.mock.restore();
  assert.equal(h.history.rows('sample').at(-1).text, 'committed answer');
});

test('desktop pages preserve continuation and reject a cursor from the history before an edit', t => {
  const { manager, conversation: c } = managerFixture(t);
  for (let i = 0; i < 250; i++) manager.append(c, { role: i % 2 ? 'assistant' : 'user', text: 'Message ' + i });
  const page = manager.load('codex', c.id, {});
  assert.equal(page.messages.length, 100); assert.equal(page.historyPage.nextBefore, 151); assert.equal(page.truncated, false);
  const earlier = manager.load('codex', c.id, { before: page.historyPage.nextBefore, version: page.historyPage.version });
  assert.deepEqual(earlier.messages.map(r => r.seq), Array.from({ length: 100 }, (_, i) => i + 51));
  manager.append(c, { role: 'revision', replacesSeq: 249, text: 'Revised' });
  assert.equal(manager.load('codex', c.id, { before: 151, version: page.historyPage.version }).ok, false);
  assert.equal(manager.messages(c).at(-1).text, 'Revised');
});

test('large-history paging stays bounded and meets the warm-page latency regression target', t => {
  const { manager, conversation: c } = managerFixture(t);
  for (let index = 0; index < 5000; index++) manager.append(c, { role: index % 2 ? 'assistant' : 'user',
    text: 'Large history row ' + index + ' ' + 'payload '.repeat(20) });
  manager.load('codex', c.id, {});
  const samples = [];
  for (let index = 0; index < 50; index++) {
    const started = performance.now();
    const page = manager.load('codex', c.id, {});
    samples.push(performance.now() - started);
    assert.equal(page.messages.length, 100);
    assert.equal(page.truncated, false);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95) - 1];
  assert.ok(p95 < 150, `warm history p95 was ${p95.toFixed(2)} ms (samples: ${samples.slice(-5).map(v => v.toFixed(1)).join(', ')})`);
});

test('model continuation reads only messages beyond its own native cursor', t => {
  const { root, manager, conversation: c } = managerFixture(t);
  fs.writeFileSync(path.join(root, c.id + '.jsonl'), Array.from({ length: 1000 }, (_, i) => JSON.stringify({ seq: i + 1, role: 'user', text: 'Message ' + i }) + '\n').join(''));
  c.seq = 1000; c.segments.codex = { nativeId: 'native-context', cursor: 990, isolated: true };
  manager.historyStore.ensure(c.id); const parsed = manager.historyStore.metrics.parsedRows;
  const context = manager.context(c, 'codex');
  assert.match(context, /Message 990/); assert.doesNotMatch(context, /Message 989\b/);
  assert.equal(manager.historyStore.metrics.parsedRows - parsed, 10);
  assert.equal(c.segments.codex.nativeId, 'native-context'); assert.equal(c.segments.codex.cursor, 990);
});

test('attachment previews invalidate when an external replacement keeps the same conversation metadata', t => {
  const { root, manager, conversation: c } = managerFixture(t), reader = new RemoteReadModel(manager);
  manager.append(c, { role: 'user', text: 'attachment', attachments: [{ path: '/old.txt' }] });
  assert.equal(reader.filePreview(c).name, 'old.txt');
  fs.writeFileSync(path.join(root, c.id + '.jsonl'), JSON.stringify({ seq: c.seq, role: 'user', text: 'attachment', attachments: [{ path: '/new.txt' }] }) + '\n');
  assert.equal(reader.filePreview(c).name, 'new.txt');
});

test('a conversation event refreshes its subscribers and navigation, while global changes refresh everyone', async t => {
  const gateway = new RemoteGateway({ access: { clearPairing() {} }, reader: {} }); t.after(() => gateway.stop());
  const updates = [], stream = id => ({ id, device: { id: 'phone' }, kind: 'conversations', response: { write() { updates.push(id); return true; }, end() {}, destroy() {} } });
  gateway.streams.add(stream('A')); gateway.streams.add(stream('B')); gateway.streams.add(stream(null));
  gateway.streamSnapshot = s => ({ listVersion: String(gateway.sequence), id: s.id });
  gateway.publish({ session_id: 'A' }); await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(updates, ['A', null]); updates.length = 0;
  gateway.publish(); await new Promise(resolve => setTimeout(resolve, 300));
  assert.deepEqual(updates, ['A', 'B', null]);
});
