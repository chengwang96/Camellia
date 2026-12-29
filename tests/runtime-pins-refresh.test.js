'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { prepareCandidates } = require('../scripts/refresh-runtime-pins.cjs');
const { removeTree } = require('./test-fs.cjs');

test('candidate runtime pins resolve a fresh lock and must pass npm ci', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-pins-refresh-'));
  t.after(() => removeTree(root));
  const staging = path.join(root, 'staging');
  fs.mkdirSync(staging);
  const oldLock = JSON.parse(fs.readFileSync(path.join(__dirname, '../runtimes/codex/package-lock.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../runtimes/codex/package.json'), 'utf8'));
  manifest.dependencies['@openai/codex'] = '0.175.0';
  const commands = [];
  await prepareCandidates(staging, {
    packages: [{ id: 'codex', pkg: '@openai/codex', manifest, version: '0.178.0' }],
    sdk: '0.1.24',
    config: { sdk: '0.1.24', python: '3.13.14', cli: { version: '1.5.32', platforms: {} } },
    platforms: [],
  }, async (file, args, options) => {
    commands.push({ file, args, cwd: options.cwd });
    if (args.includes('--package-lock-only')) {
      fs.writeFileSync(path.join(options.cwd, 'package-lock.json'), JSON.stringify({
        ...oldLock, packages: { ...oldLock.packages, 'node_modules/@openai/codex-win32-x64': { version: '0.178.0-win32-x64' } },
      }));
    }
  });
  assert.equal(commands.length, 2);
  assert.ok(commands[0].args.includes('--package-lock-only'));
  assert.ok(commands[1].args.includes('ci'));
  assert.equal(commands[0].cwd, commands[1].cwd);
  assert.ok(fs.existsSync(path.join(commands[0].cwd, 'package.json')));
  assert.ok(fs.existsSync(path.join(commands[0].cwd, 'package-lock.json')));
  assert.equal(fs.existsSync(path.join(staging, 'codex/package-lock.json')), true);
});

test('runtime manifests and documentation pin the verified harness releases', () => {
  const root = path.join(__dirname, '..');
  const manifest = engine => JSON.parse(fs.readFileSync(path.join(root, 'runtimes', engine, 'package.json'), 'utf8'));
  const versions = {
    claude: ['@anthropic-ai/claude-code', '2.1.358'],
    codex: ['@openai/codex', '0.180.0'],
    dsh: ['@deepseek-ai/dsh', '0.4.0-rc.2'],
    kimi: ['@moonshot-ai/kimi-code', '2.11.1'],
    grok: ['@xai-official/grok', '1.0.122'],
  };
  for (const [engine, [pkg, version]] of Object.entries(versions)) {
    assert.equal(manifest(engine).dependencies[pkg], version, engine);
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'runtimes', engine, 'package-lock.json'), 'utf8'));
    assert.equal(lock.packages[''].dependencies[pkg], version, engine + ' lock');
    assert.equal(lock.packages['node_modules/' + pkg].version, version, engine + ' resolved lock');
  }
  const antigravity = JSON.parse(fs.readFileSync(path.join(root, 'runtimes/antigravity/runtime.json'), 'utf8'));
  assert.equal(antigravity.sdk, '0.1.24');
  assert.equal(antigravity.cli.version, '1.6.5');
  for (const release of Object.values(antigravity.cli.platforms)) assert.equal(release.version, '1.6.5');
  const development = fs.readFileSync(path.join(root, 'docs/development.md'), 'utf8');
  for (const [pkg, version] of Object.values(versions)) assert.match(development, new RegExp('`' + pkg + '@' + version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '`'));
  assert.match(development, /CLI 1\.6\.5 on desktop/);
});
