'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { removeTree } = require('./test-fs.cjs');
const { createVisualizeStore, MAX_STORED_BYTES, MAX_STATE_BYTES,
  MAX_CARDS_PER_CONVERSATION } = require('../src/engines/visualize-store');
const { embedWorkspaceImages, embedWorkspaceVideos, embedWorkspaceData, workspaceImageDataUrl, readVisualizationResponse } =
  require('../src/engines/visualize-assets');

test('whole-fragment JSON escaping is decoded once for new cards and existing pinned versions', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-card-escape-'));
  t.after(() => removeTree(dir));
  const store = createVisualizeStore({ dir });
  const html = '<div>\n<style>\n.x{display:grid}\n</style>\n<script>\nconst line = "a\\nb";\n</script></div>';
  const fragment = JSON.stringify(html).slice(1, -1);
  const { cardId } = store.create('test', { title: 'Escapes', fragment });
  assert.equal(store.get('test', cardId).html, html);
  const file = path.join(dir, 'test', cardId + '.html');
  fs.writeFileSync(file, fragment);
  const meta = path.join(dir, 'test', cardId + '.json');
  const metadata = JSON.parse(fs.readFileSync(meta));
  metadata.contentHash = require('node:crypto').createHash('sha256').update(fragment).digest('hex');
  fs.writeFileSync(meta, JSON.stringify(metadata));
  fs.unlinkSync(path.join(dir, 'test', cardId + '.revisions', '1.json'));
  assert.equal(store.getAt('test', cardId, 1).html, html);
  assert.equal(store.get('test', cardId).externalEdit, false);
  assert.equal(fs.readFileSync(file, 'utf8'), fragment);
  store.update('test', cardId, { oldStr: 'grid', newStr: 'flex' });
  assert.equal(store.getAt('test', cardId, 1).html, html);
  assert.equal(store.get('test', cardId).html, html.replace('grid', 'flex'));
  const literal = '<pre>\\n</pre><script>const line = "a\\nb";</script>';
  store.update('test', cardId, { fragment: literal });
  assert.equal(store.get('test', cardId).html, literal);
});

test('visualize store persists cards and rejects unsafe document shapes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const card = store.create('conversation-1', {
    title: 'Parameter explorer',
    summary: 'A small simulator',
    mode: 'wide',
    fragment: '<div id="app">Hello</div><script>document.body.dataset.ready="1"</script>',
  });
  assert.match(card.cardId, /^[0-9a-f-]{36}$/);
  assert.equal(card.mode, 'wide');
  const loaded = store.get('conversation-1', card.cardId);
  assert.equal(loaded.layoutVersion, 2);
  assert.equal(loaded.title, 'Parameter explorer');
  assert.match(loaded.html, /Hello/);
  const updated = store.update('conversation-1', card.cardId, {
    oldStr: 'Hello', newStr: 'Updated', summary: 'Changed result', style: 'paper',
  });
  assert.equal(updated.revision, 2);
  assert.equal(updated.layoutVersion, 2);
  assert.equal(updated.summary, 'Changed result');
  assert.equal(updated.style, 'paper');
  assert.match(store.get('conversation-1', card.cardId).html, /Updated/);
  assert.throws(() => store.update('conversation-1', card.cardId, {
    oldStr: 'missing', newStr: 'nope',
  }), /match exactly once/);
  await assert.rejects(async () => store.get('conversation-2', card.cardId), /not found/);
  assert.throws(() => store.create('conversation-1', {
    title: 'Unsafe', fragment: '<html><body>bad</body></html>',
  }), /must not contain/);
  assert.throws(() => store.create('conversation-1', {
    title: 'Large', fragment: 'x'.repeat(MAX_STORED_BYTES + 1),
  }), /exceeds/);
  await store.remove('conversation-1');
  assert.equal(fs.existsSync(path.join(root, 'conversation-1')), false);
});

test('visualize workspace images are embedded only from the conversation workspace', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-images-'));
  t.after(() => removeTree(root));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(root, 'figure.png'), png);
  fs.writeFileSync(path.join(root, 'note.txt'), 'not an image');
  const embedded = embedWorkspaceImages('<img data-viz-src="figure.png" alt="Result">', root);
  assert.match(embedded.fragment, /data:image\/png;base64,/);
  assert.equal(embedded.assets[0].path, 'figure.png');
  assert.throws(() => embedWorkspaceImages('<img data-viz-src="../outside.png">', root), /inside|not found/i);
  assert.throws(() => embedWorkspaceImages('<img data-viz-src="note.txt">', root), /Unsupported|match its extension/i);
  assert.throws(() => embedWorkspaceImages('<img data-viz-src="https://example.com/a.png">', root), /workspace path/);
});

test('a card can resolve an image path assembled in JavaScript from the workspace', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-runtime-image-'));
  t.after(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'shots'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(path.join(root, 'shots', 'card.jpg'), Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff]), png,
  ]));
  const image = workspaceImageDataUrl(root, 'shots/card.jpg');
  assert.match(image.dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(image.path, 'shots/card.jpg');
  assert.throws(() => workspaceImageDataUrl(root, '../outside.jpg'), /inside|not found/i);
  assert.throws(() => workspaceImageDataUrl(root, 'shots/card.jpg?cache=1'), /not found/i);
});

test('visualize patches keep replacement dollar sequences literal', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-patch-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const card = store.create('conversation-1', { title: 'Patch', fragment: '<div>before</div>' });
  const replacement = '$& $$ $` $\'';
  store.update('conversation-1', card.cardId, { oldStr: 'before', newStr: replacement });
  assert.equal(store.get('conversation-1', card.cardId).html, '<div>' + replacement + '</div>');
});

test('visualize full replacements accept embedded media above the raw fragment limit', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-update-media-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: path.join(root, 'cards') });
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(160000),
  ]);
  fs.writeFileSync(path.join(root, 'figure.png'), png);
  const card = store.create('conversation-1', { title: 'Image', fragment: '<div>Original</div>' });
  const embedded = embedWorkspaceImages('<img data-viz-src="figure.png" alt="Result">', root);
  assert.ok(Buffer.byteLength(embedded.fragment) > 200000);
  store.update('conversation-1', card.cardId, { fragment: embedded.fragment });
  assert.equal(store.get('conversation-1', card.cardId).html, embedded.fragment);
  assert.throws(() => store.update('conversation-1', card.cardId, {
    fragment: 'x'.repeat(MAX_STORED_BYTES + 1),
  }), /exceeds/);
});

test('visualize workspace videos are embedded with bounded local data URLs', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-videos-'));
  t.after(() => removeTree(root));
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom', 'ascii'), Buffer.alloc(8)]);
  fs.writeFileSync(path.join(root, 'clip.mp4'), mp4);
  fs.writeFileSync(path.join(root, 'fake.mp4'), 'not a video');
  const embedded = embedWorkspaceVideos(
    '<video data-viz-src="clip.mp4" controls playsinline></video>', root,
  );
  assert.match(embedded.fragment, /data:video\/mp4;base64,/);
  assert.match(embedded.fragment, /controls playsinline/);
  assert.equal(embedded.assets[0].path, 'clip.mp4');
  assert.equal(embedded.assets[0].mime, 'video/mp4');
  assert.throws(() => embedWorkspaceVideos('<video data-viz-src="../outside.mp4"></video>', root), /inside|not found/i);
  assert.throws(() => embedWorkspaceVideos('<video data-viz-src="fake.mp4"></video>', root), /match its extension/i);
});

test('visualize state persists across revisions and can be cleared', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-state-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const card = store.create('conversation-1', {
    title: 'Stateful card',
    fragment: '<div>Hello</div>',
  });
  assert.equal(store.get('conversation-1', card.cardId).state, null);
  assert.deepEqual(store.setState('conversation-1', card.cardId, {
    selected: 'coast',
    weights: { scenery: 42, ease: 30 },
  }).state, { selected: 'coast', weights: { scenery: 42, ease: 30 } });
  store.update('conversation-1', card.cardId, { oldStr: 'Hello', newStr: 'Updated' });
  assert.deepEqual(store.setState('conversation-1', card.cardId, { selected: 'city' },
    { revision: card.revision }), { stale: true });
  assert.deepEqual(store.setState('conversation-1', card.cardId, null,
    { revision: card.revision, clear: true }), { stale: true });
  assert.deepEqual(store.get('conversation-1', card.cardId).state, {
    selected: 'coast',
    weights: { scenery: 42, ease: 30 },
  });
  assert.throws(() => store.setState('conversation-1', card.cardId, {
    tooLarge: 'x'.repeat(MAX_STATE_BYTES),
  }), /exceeds/);
  assert.equal(store.setState('conversation-1', card.cardId, null,
    { revision: card.revision + 1, clear: true }).state, null);
  assert.equal(store.get('conversation-1', card.cardId).state, null);
});

test('card fetch stops reading oversized data and preserves split UTF-8 characters', async () => {
  const bytes = Buffer.from('卡片');
  assert.equal(await readVisualizationResponse(null), '');
  assert.equal(await readVisualizationResponse([bytes.subarray(0, 1), bytes.subarray(1)]), '卡片');
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readVisualizationResponse(body), /exceeds 2 MB/);
  assert.equal(cancelled, true);
});

test('visualization network origins are HTTPS-only and approval resets when origins change', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-network-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  assert.throws(() => store.create('conversation-1', {
    title: 'Unsafe network',
    fragment: '<div>Network</div>',
    networkOrigins: ['http://example.com'],
  }), /HTTPS/);
  const card = store.create('conversation-1', {
    title: 'Network card',
    fragment: '<div>Network</div>',
    networkOrigins: ['https://example.com/path', 'https://example.com', 'https://api.example.com'],
  });
  assert.deepEqual(card.networkOrigins, ['https://example.com', 'https://api.example.com']);
  assert.equal(card.networkApproved, false);
  assert.equal(store.setNetworkApproval('conversation-1', card.cardId, true).networkApproved, true);
  assert.equal(store.get('conversation-1', card.cardId).networkApproved, true);
  assert.equal(store.update('conversation-1', card.cardId, {
    networkOrigins: ['https://media.example.com'],
  }).networkApproved, false);
  assert.deepEqual(store.get('conversation-1', card.cardId).networkOrigins, ['https://media.example.com']);
  assert.throws(() => store.setNetworkApproval('conversation-1', card.cardId, true, { revision: 1 }), /version/i);
  assert.equal(store.network('conversation-1', card.cardId).networkApproved, false);
  store.setNetworkApproval('conversation-1', card.cardId, true, { revision: 2 });
  assert.throws(() => store.network('conversation-1', card.cardId, 1), /version/i);
});

test('visualize workspace data binds JSON and CSV internally', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-data-'));
  t.after(() => removeTree(root));
  fs.writeFileSync(path.join(root, 'scores.csv'), 'city,score\nOsaka,8\nKyoto,9\n');
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1, theme: 'paper' }));
  const fragment = '<script type="application/json" data-viz-data="scores.csv" data-viz-name="scores"></script>' +
    '<script type="application/json" data-viz-data="config.json" data-viz-name="config"></script>';
  const result = embedWorkspaceData(fragment, root);
  assert.deepEqual(result.assets.map(asset => [asset.name, asset.format]), [['scores', 'csv'], ['config', 'json']]);
  const values = Object.fromEntries([...result.fragment.matchAll(
    /<script type="application\/json" data-viz-name="([^"]+)">([\s\S]*?)<\/script>/g,
  )].map(match => [match[1], JSON.parse(match[2])]));
  assert.deepEqual(values.scores[0], { city: 'Osaka', score: '8' });
  assert.deepEqual(values.config, { version: 1, theme: 'paper' });
  assert.throws(() => embedWorkspaceData(
    '<script type="application/json" data-viz-data="../outside.csv"></script>', root,
  ), /inside|not found/i);
});

test('visualize result detection accepts only successful cards', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/chat/visualize-card.js'), 'utf8'),
    { window, JSON, String, Number, Math, console, TextEncoder });
  const parse = window.CamelliaVisualize.parse;
  assert.deepEqual(parse(JSON.stringify({ ok: true, visualize: { cardId: 'card-1', title: 'Dashboard' } })),
    { cardId: 'card-1', title: 'Dashboard' });
  assert.equal(parse(JSON.stringify({ ok: false, error: 'no' })), null);
  assert.equal(parse('not json'), null);
  assert.equal(parse(JSON.stringify({ ok: true, visualize: { title: 'missing id' } })), null);
  const result = { ok: true, visualize: { cardId: 'card-2', title: 'Envelope' } };
  const mcp = { content: [{ type: 'text', text: JSON.stringify(result) }] };
  assert.deepEqual(parse(JSON.stringify(mcp)), result.visualize);
  assert.deepEqual(parse({ type: 'gui:tool', output: JSON.stringify(mcp) }), result.visualize);
});

test('a conversation stops accepting cards at the per-conversation cap', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-cap-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  for (let index = 0; index < MAX_CARDS_PER_CONVERSATION; index++)
    store.create('conversation-1', { title: 'Card ' + index, fragment: '<div>' + index + '</div>' });
  assert.equal(store.cards('conversation-1').length, MAX_CARDS_PER_CONVERSATION);
  assert.throws(() => store.create('conversation-1', {
    title: 'One too many', fragment: '<div>overflow</div>',
  }), /already has/);
});

test('the card index tracks revisions and drops deleted entries', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-index-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const first = store.create('conversation-1', { title: 'Indexed', createdAt: 1000, fragment: '<div>one</div>' });
  assert.deepEqual(store.cards('conversation-1').map(card => card.cardId), [first.cardId]);
  const second = store.create('conversation-1', { title: 'Indexed', createdAt: 2000, fragment: '<div>other</div>' });
  store.update('conversation-1', first.cardId, { oldStr: 'one', newStr: 'two', updatedAt: 3000 });
  store.update('conversation-1', first.cardId, { title: 'Renamed', updatedAt: 4000 });
  const indexPath = path.join(root, 'conversation-1', 'index.json');
  const oldIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  oldIndex.version = 1;
  for (const card of oldIndex.cards) delete card.createdAt;
  fs.writeFileSync(indexPath, JSON.stringify(oldIndex));
  const rebuilt = new Map(store.cards('conversation-1').map(card => [card.cardId, card]));
  assert.equal(rebuilt.size, 2);
  assert.equal(rebuilt.get(first.cardId).revision, 3);
  assert.equal(rebuilt.get(first.cardId).createdAt, 1000);
  assert.equal(rebuilt.get(second.cardId).createdAt, 2000);
  assert.equal(JSON.parse(fs.readFileSync(indexPath, 'utf8')).version, 2);
  const indexed = store.cards('conversation-1', { includeRevisions: true });
  assert.deepEqual(indexed.find(card => card.cardId === first.cardId).revisions.map(card => card.revision), [2, 1]);
  assert.deepEqual(indexed.find(card => card.cardId === second.cardId).revisions, []);
  const older = store.getRevision('conversation-1', first.cardId, 2);
  assert.equal(older.title, 'Indexed');
  assert.equal(older.updatedAt, 3000);
  assert.equal(older.html, '<div>two</div>');
  assert.equal(store.getRevision('conversation-1', first.cardId, 1).html, '<div>one</div>');
  assert.equal(store.get('conversation-1', first.cardId).title, 'Renamed');
  assert.throws(() => store.getRevision('conversation-1', first.cardId, 77), /unavailable/);
  store.removeCard('conversation-1', first.cardId);
  assert.deepEqual(store.cards('conversation-1').map(card => card.cardId), [second.cardId]);
  assert.equal(fs.existsSync(path.join(root, 'conversation-1', first.cardId + '.html')), false);
  assert.equal(fs.existsSync(path.join(root, 'conversation-1', first.cardId + '.revisions')), false);
});

test('getAt resolves the live card for its own revision and flags older snapshots', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-getat-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const card = store.create('conversation-1', { title: 'Pinned', fragment: '<div>one</div>' });
  store.update('conversation-1', card.cardId, { oldStr: 'one', newStr: 'two' });
  store.setState('conversation-1', card.cardId, { selected: 'coast' });
  const latest = store.getAt('conversation-1', card.cardId, 2);
  assert.equal(latest.revision, 2);
  assert.match(latest.html, /two/);
  assert.deepEqual(latest.state, { selected: 'coast' });
  assert.equal(latest.historical, undefined);
  const current = store.getAt('conversation-1', card.cardId);
  assert.match(current.html, /two/);
  const old = store.getAt('conversation-1', card.cardId, 1);
  assert.equal(old.historical, true);
  assert.match(old.html, /one/);
  assert.equal(old.state, undefined);
  assert.throws(() => store.getAt('conversation-1', card.cardId, 77), /unavailable/);
  assert.throws(() => store.getAt('conversation-1', card.cardId, 0), /Invalid visualization revision/);
  await store.remove('conversation-1');
});

test('restoring an external edit keeps the exact pinned version, including the first one', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-restore-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const id = 'conversation-1';
  const { cardId } = store.create(id, { title: 'Example', fragment: '<p>first</p>' });
  const file = path.join(root, id, cardId + '.html');
  store.setState(id, cardId, { page: 3 });
  for (const [revision, html] of [[1, '<p>first</p>'], [2, '<p>second</p>']]) {
    if (revision === 2) store.update(id, cardId, { fragment: html });
    fs.writeFileSync(file, 'outside');
    assert.equal(store.get(id, cardId).externalEdit, true);
    assert.equal(store.revert(id, cardId, { revision }).revision, revision);
    const restored = store.getAt(id, cardId, revision);
    assert.equal(restored.html, html);
    assert.equal(restored.externalEdit, false);
    assert.deepEqual(restored.state, { page: 3 });
  }
  assert.throws(() => store.revert(id, cardId, { revision: 1 }), /version/i);
  assert.equal(store.get(id, cardId).html, '<p>second</p>');
  assert.equal(store.getAt(id, cardId, 1).html, '<p>first</p>');
});

test('missing or corrupt recorded HTML never replaces the working file with the previous version', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-legacy-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const id = 'conversation-1';
  const { cardId } = store.create(id, { title: 'Example', fragment: '<p>first</p>' });
  const { contentHash } = store.update(id, cardId, { fragment: '<p>second</p>' });
  const file = path.join(root, id, cardId + '.html');
  const archive = path.join(root, id, cardId + '.revisions', contentHash + '.html');
  fs.writeFileSync(file, 'external edit');
  fs.writeFileSync(archive, 'damaged');
  assert.throws(() => store.revert(id, cardId, { revision: 2 }), /unavailable/);
  fs.unlinkSync(archive);
  fs.writeFileSync(path.join(root, id, cardId + '.previous.html'), '<p>first</p>');
  assert.equal(store.get(id, cardId).canRestore, false);
  assert.throws(() => store.revert(id, cardId, { revision: 2 }), /unavailable/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'external edit');
});

test('an external edit to a card file is reported instead of hidden', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-external-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const card = store.create('conversation-1', { title: 'Guarded', fragment: '<div>original</div>' });
  assert.equal(store.get('conversation-1', card.cardId).externalEdit, false);
  fs.writeFileSync(path.join(root, 'conversation-1', card.cardId + '.html'), '<div>edited outside</div>');
  assert.equal(store.get('conversation-1', card.cardId).externalEdit, true);
  store.update('conversation-1', card.cardId, { oldStr: 'edited outside', newStr: 'restored' });
  assert.equal(store.get('conversation-1', card.cardId).externalEdit, false);
  assert.deepEqual(store.cards('conversation-1', { includeRevisions: true })[0].revisions.map(v => v.revision), [1]);
  assert.equal(store.getAt('conversation-1', card.cardId, 1).html, '<div>original</div>');
});

test('deleting one card frees its slot and leaves the others intact', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-visualize-delete-'));
  t.after(() => removeTree(root));
  const store = createVisualizeStore({ dir: root });
  const kept = store.create('conversation-1', { title: 'Keep', fragment: '<div>keep</div>' });
  const removed = store.create('conversation-1', { title: 'Remove', fragment: '<div>remove</div>' });
  store.setState('conversation-1', removed.cardId, { page: 4 });
  const result = store.removeCard('conversation-1', removed.cardId);
  assert.deepEqual(result, { ok: true, cardId: removed.cardId });
  assert.deepEqual(store.cards('conversation-1').map(card => card.cardId), [kept.cardId]);
  for (const suffix of ['.html', '.json', '.state.json'])
    assert.equal(fs.existsSync(path.join(root, 'conversation-1', removed.cardId + suffix)), false, suffix);
  assert.equal(store.get('conversation-1', kept.cardId).title, 'Keep');
  assert.throws(() => store.get('conversation-1', removed.cardId), /not found/);
});

test('visualize document exposes persistent state and structured actions', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/chat/visualize-card.js'), 'utf8'),
    { window, JSON, String, Number, Math, console, TextEncoder });
  const documentHtml = window.CamelliaVisualize.documentFor(
    { cardId: 'card-1', style: 'paper' }, '<div id="app">Hello</div>', 'light', { selected: 'coast' },
  );
  assert.match(documentHtml, /window\.camelliaVisualize/);
  assert.match(documentHtml, /"selected":"coast"/);
  assert.match(documentHtml, /camellia-visualize-action/);
  assert.match(documentHtml, /camellia-visualize-state/);
  // A card action must reach the host directly. An extra confirmation tray
  // used to swallow the click, leaving the composer empty.
  const rendererSource = fs.readFileSync(path.join(__dirname, '../src/renderer/chat/visualize-card.js'), 'utf8');
  assert.doesNotMatch(rendererSource, /visualize-action-tray|Continue in chat/);
  // The tray's helpers were removed with it. A stale call would throw while
  // rendering an updated card and leave the conversation stuck in Running.
  assert.doesNotMatch(rendererSource, /\bhideAction\s*\(/);
  const networkHtml = window.CamelliaVisualize.documentFor({
    cardId: 'card-2', style: 'paper',
    networkOrigins: ['https://media.example.com'], networkApproved: true,
  }, '<div>Network</div>', 'light', {});
  assert.match(networkHtml, /media-src[^;]*https:\/\/media\.example\.com/);
  assert.match(networkHtml, /networkAllowed=true/);
  assert.match(networkHtml, /camellia-visualize-network-request/);
});

test('visualize document resolves relative image src values through the host bridge', () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/chat/visualize-card.js'), 'utf8'),
    { window, JSON, String, Number, Math, console, TextEncoder });
  const documentHtml = window.CamelliaVisualize.documentFor(
    { cardId: 'legacy-card', style: 'paper' },
    '<img src="09_网站方案/_card/cardV2_0.jpg" alt="Legacy preview"><script>img.src=ROOT+f;</script>',
    'light', {},
  );
  assert.match(documentHtml, /camellia-visualize-local-image/);
  assert.match(documentHtml, /HTMLImageElement\.prototype/);
  assert.match(documentHtml, /img\[src\]/);
  assert.match(documentHtml, /<img src="09_网站方案\/_card\/cardV2_0\.jpg"/);
  // JS-created images use the src setter, while parsed HTML images are found
  // by the insertion watcher. Both paths must call the host bridge.
  assert.match(documentHtml, /resolveRelativeImages\(document\)/);
  assert.match(documentHtml, /new MutationObserver/);
});
