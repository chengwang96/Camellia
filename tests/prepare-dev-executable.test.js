'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  developmentExecutableIsCurrent,
  developmentExecutablePaths,
  prepareDevelopmentExecutable,
} = require('../scripts/prepare-dev-executable.cjs');

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-dev-executable-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'electron.exe');
  const icon = path.join(directory, 'icon.ico');
  fs.writeFileSync(source, 'source');
  fs.writeFileSync(icon, 'icon');
  return { directory, source, icon };
}

test('development executable paths stay beside Electron resources', t => {
  const { directory, source, icon } = fixture(t);
  const paths = developmentExecutablePaths(source, icon);
  assert.equal(paths.source, source);
  assert.equal(paths.icon, icon);
  assert.equal(paths.target, path.join(directory, 'Camellia Dev.exe'));
  assert.equal(paths.cache, paths.target + '.json');
});

test('development executable cache follows Electron and icon changes', t => {
  const { source, icon } = fixture(t);
  const paths = developmentExecutablePaths(source, icon);
  fs.writeFileSync(paths.target, 'patched');
  const sourceStat = fs.statSync(source);
  const iconStat = fs.statSync(icon);
  const cache = {
    version: 1,
    productName: 'Camellia',
    sourceSize: sourceStat.size,
    sourceMtimeMs: sourceStat.mtimeMs,
    iconSize: iconStat.size,
    iconMtimeMs: iconStat.mtimeMs,
  };
  fs.writeFileSync(paths.cache, JSON.stringify(cache));

  assert.equal(developmentExecutableIsCurrent(paths), true);
  fs.writeFileSync(icon, 'changed icon');
  assert.equal(developmentExecutableIsCurrent(paths), false);
  fs.writeFileSync(paths.cache, JSON.stringify({ ...cache, iconSize: fs.statSync(icon).size,
    iconMtimeMs: fs.statSync(icon).mtimeMs, productName: 'Electron' }));
  assert.equal(developmentExecutableIsCurrent(paths), false);
});

test('development executable preparation is a no-op outside Windows', () => {
  const electronPath = path.join('C:', 'electron', 'electron.exe');
  assert.deepEqual(prepareDevelopmentExecutable({ electronPath, platform: 'darwin' }),
    { executable: electronPath, developmentIdentity: false });
});
