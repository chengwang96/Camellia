'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readJson, readRecoverableJson, writeJson, writeText, withJsonReadSnapshot } = require('../src/shared/json-store');
const { normalizeConfig, publicState } = require('../src/api/api-router-config');
const { createHarness } = require('./main-process-harness.cjs');

test('JSON projections read each file once, share nested reads and see external edits on the next projection', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.root, 'snapshot.json');
  writeJson(file, { value: 1 });
  const original = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (source, ...args) => { if (source === file) reads++; return original(source, ...args); });
  withJsonReadSnapshot(() => {
    assert.equal(readJson(file).value, 1);
    withJsonReadSnapshot(() => assert.equal(readJson(file).value, 1));
    assert.equal(readJson(file).value, 1);
  });
  assert.equal(reads, 1);
  fs.writeFileSync(file, JSON.stringify({ value: 2 }));
  withJsonReadSnapshot(() => assert.equal(readJson(file).value, 2));
  assert.equal(reads, 2);
  assert.throws(() => withJsonReadSnapshot(() => { readJson(file); throw new Error('projection failed'); }), /projection failed/);
  fs.writeFileSync(file, JSON.stringify({ value: 3 }));
  assert.equal(readJson(file).value, 3, 'A failed projection must release its cache');
});

test('JSON projections preserve missing-file fallbacks, invalidate writes and never hide malformed configuration', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.root, 'snapshot.json');
  withJsonReadSnapshot(() => {
    assert.equal(readJson(file, null), null);
    assert.deepEqual(readJson(file, {}), {});
    writeJson(file, { value: 1 });
    assert.equal(readJson(file).value, 1);
    writeText(file, '{"value":2}');
    assert.equal(readJson(file).value, 2);
    writeText(file, '{"apiKey":"do-not-display-this-secret"');
    for (let i = 0; i < 2; i++) {
      assert.throws(() => readJson(file), error => /Invalid JSON/.test(error.message) && !error.message.includes('do-not-display'));
    }
    writeJson(file, { value: 3 });
    assert.equal(readJson(file).value, 3);
    assert.equal(readRecoverableJson(file, null, () => {}, () => false), null);
    assert.equal(readJson(file, null), null, 'Quarantined records must not remain cached');
  });
});

test('validated desktop configuration snapshots stay isolated and see external edits', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.userData, 'desktop-config.json');
  writeJson(file, { claude: { model: 'first' }, language: 'en' });
  const first = h.call('get-settings').config;
  first.claude.model = 'mutated by caller';
  const second = h.call('get-settings').config;
  assert.equal(second.claude.model, 'first', 'callers cannot mutate the cached document');
  const original = fs.readFileSync;
  let reads = 0;
  t.mock.method(fs, 'readFileSync', (source, ...args) => {
    if (source === file) reads++;
    return original(source, ...args);
  });
  h.call('get-settings');
  h.call('get-settings');
  assert.equal(reads, 0, 'unchanged configuration is parsed once');
  fs.writeFileSync(file, JSON.stringify({ claude: { model: 'external' }, language: 'zh' }));
  assert.equal(h.call('get-settings').config.claude.model, 'external');
  assert.equal(h.call('get-settings').config.language, 'zh');
  assert.equal(reads, 1, 'an external edit invalidates the cache');
});

test('two configuration snapshots cannot share nested object identities', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.userData, 'desktop-config.json');
  writeJson(file, { claude: { model: 'first' }, codexMeta: { titles: { one: 'One' } } });
  const first = h.call('get-settings').config, second = h.call('get-settings').config;
  assert.notEqual(first.claude, second.claude);
  assert.notEqual(first.codexMeta.titles, second.codexMeta.titles);
  first.claude.model = 'mutated';
  first.codexMeta.titles.one = 'mutated';
  assert.equal(second.claude.model, 'first');
  assert.equal(second.codexMeta.titles.one, 'One');
  assert.equal(h.call('get-settings').config.claude.model, 'first');
});

test('warm desktop configuration reads meet the 50-run latency regression target', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.userData, 'desktop-config.json');
  const bindings = {};
  for (let index = 0; index < 2000; index++) bindings['conversation-' + index] = { model: 'fixture', account: 'a' };
  writeJson(file, { language: 'en', codexMeta: { titles: bindings, archived: bindings },
    codexSessionConnections: bindings, codexSessionAccounts: bindings });
  // Warm the process cache once; the measured path is the repeated settings
  // read performed during navigation and sidebar refreshes.
  h.call('get-settings');
  const existsSync = fs.existsSync;
  let runtimeProbes = 0;
  t.mock.method(fs, 'existsSync', (target, ...args) => { runtimeProbes++; return existsSync(target, ...args); });
  const samples = [];
  for (let index = 0; index < 50; index++) {
    const started = performance.now();
    const result = h.call('get-settings');
    samples.push(performance.now() - started);
    assert.equal(result.config.codexMeta.titles['conversation-1999'].model, 'fixture');
  }
  assert.equal(runtimeProbes, 0, 'warm settings reads reuse the detected runtime paths');
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95) - 1];
  // The documented target is a short cached navigation under 150 ms. Keep
  // headroom for shared CI machines while still failing on a full clone or
  // physical reread regression.
  assert.ok(p95 < 150, `warm configuration p95 was ${p95.toFixed(2)} ms (samples: ${samples.slice(-5).map(v => v.toFixed(1)).join(', ')})`);
});

test('atomic configuration replacement leaves original data and no temporary files after a failed rename', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.root, 'config.json');
  writeJson(file, { keep: 'original' });
  const rename = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('disk unavailable'), { code: 'EACCES' }); });
  assert.throws(() => writeJson(file, { keep: 'replacement' }), /disk unavailable/);
  rename.mock.restore();
  assert.deepEqual(readJson(file), { keep: 'original' });
  assert.equal(fs.readdirSync(h.root).some(name => name.endsWith('.tmp')), false);
});

test('a transient rename lock is retried and the replacement still succeeds', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const file = path.join(h.root, 'config.json');
  writeJson(file, { keep: 'original' });
  const real = fs.renameSync;
  let calls = 0;
  const rename = t.mock.method(fs, 'renameSync', (...args) => {
    if (++calls <= 2) throw Object.assign(new Error('locked by scanner'), { code: 'EPERM' });
    return real(...args);
  });
  writeJson(file, { keep: 'replacement' });
  rename.mock.restore();
  assert.equal(calls, 3);
  assert.deepEqual(readJson(file), { keep: 'replacement' });
  assert.equal(fs.readdirSync(h.root).some(name => name.endsWith('.tmp')), false);
});

test('BOM is accepted and malformed configuration is never silently overwritten or exposed', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const dir = h.folder('app'), file = path.join(dir, 'desktop-config.json');
  fs.writeFileSync(file, '\uFEFF{"claude":{"model":"preserve"}}');
  assert.equal(h.call('claude-get-settings').model, 'preserve');
  const broken = '{"apiKey":"do-not-display-this-secret"';
  fs.writeFileSync(file, broken);
  const result = h.call('claude-save-settings', { model: 'new' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid JSON/);
  assert.ok(!result.error.includes('do-not-display-this-secret'));
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
});

test('invalid new API config shapes cannot be mistaken for an empty legacy pool', () => {
  for (const raw of [null, [], { version: 2 }, { version: 2, providers: {} }, { version: 99, providers: [] }, { keys: 'secret' }, { providers: [null] }]) {
    assert.throws(() => normalizeConfig(raw));
  }
  assert.deepEqual(normalizeConfig().providers, []);
});

test('per-model context windows are validated against catalog-learned limits', () => {
  const model = { id: 'm', upstream: 'u', contextWindow: 128000, maxContext: 200000 };
  const ok = normalizeConfig({ providers: [{ id: 'p', baseUrl: 'https://example.test/v1', models: [model], keys: [{ id: 'k', key: 's' }] }] });
  assert.equal(ok.providers[0].models[0].contextWindow, 128000);
  assert.equal(ok.providers[0].models[0].maxContext, 200000);
  assert.throws(() => normalizeConfig({ providers: [{ id: 'p', baseUrl: 'https://example.test/v1', models: [{ id: 'm', upstream: 'u', contextWindow: 1000 }], keys: [{ id: 'k', key: 's' }] }] }), /Context window/);
  assert.throws(() => normalizeConfig({ providers: [{ id: 'p', baseUrl: 'https://example.test/v1', models: [{ id: 'm', upstream: 'u', contextWindow: 256000, maxContext: 200000 }], keys: [{ id: 'k', key: 's' }] }] }), /exceeds the model's maximum/);
  assert.equal(normalizeConfig({ providers: [{ id: 'p', baseUrl: 'https://example.test/v1', models: [{ id: 'm', upstream: 'u', contextWindow: '' }], keys: [{ id: 'k', key: 's' }] }] }).providers[0].models[0].contextWindow, undefined);
});

test('API state snapshots cannot mutate live model mappings or usage; saved counters are finite numbers', () => {
  const when = '2026-09-14T10:00:00.000Z';
  const cfg = normalizeConfig({ providers: [{ id: 'p', baseUrl: 'https://example.test/v1', models: [{ id: 'model', upstream: 'upstream' }], keys: [{ id: 'k', key: 'secret' }] }],
    usage: { k: { requests: '2', inputTokens: '300', outputTokens: -12, failures: 'invalid', lastUsedAt: when, models: { model: { until: Date.now() + 60000, reason: 'cooldown' } } } } });
  assert.equal(cfg.usage.k.requests, 2);
  assert.equal(cfg.usage.k.inputTokens, 300);
  assert.equal(cfg.usage.k.outputTokens, 0);
  assert.equal(cfg.usage.k.failures, 0);
  assert.equal(cfg.usage.k.lastUsedAt, when);
  const state = publicState(cfg);
  state.providers[0].models[0].upstream = 'other-model';
  state.usage.k.models.model.until = 0;
  assert.equal(cfg.providers[0].models[0].upstream, 'upstream');
  assert.ok(cfg.usage.k.models.model.until > Date.now());
  assert.equal('key' in state.providers[0].keys[0], false);
});

test('custom DSH_HOME is preserved and settings validation rejects an invalid port', t => {
  const h = createHarness(); t.after(() => h.cleanup());
  const home = h.folder('custom-home');
  assert.equal(h.call('save-settings', { dshHome: home, port: 0 }).ok, true);
  assert.equal(h.call('get-settings').dshHome, home);
  const credentialsFile = path.join(home, '.credentials.yaml');
  const credentials = 'DEEPSEEK_API_KEY: existing-local-key\n';
  fs.writeFileSync(credentialsFile, credentials);
  assert.equal(fs.existsSync(path.join(h.home, '.dsh', '.credentials.yaml')), false);
  assert.equal(h.call('save-settings', { port: 65536 }).ok, false);
  assert.equal(readJson(path.join(h.userData, 'desktop-config.json')).port, 0);
  assert.equal(fs.readFileSync(credentialsFile, 'utf8'), credentials);
});
