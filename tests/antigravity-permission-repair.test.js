'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { LEGACY_DENY, inspect, repair, repairPermissions } = require('../src/engines/antigravity/permission-repair');
const { removeTree } = require('./test-fs.cjs');

function writeSettings(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function legacySettings(extra = {}) {
  return { modelProvider: 'antigravity', enableTelemetry: false,
    permissions: { deny: [...LEGACY_DENY] }, toolPermission: 'request-review', ...extra };
}

test('inspect reports a Camellia-authored deny list without touching the file', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-repair-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'settings.json');
  writeSettings(file, legacySettings());
  const before = fs.readFileSync(file, 'utf8');
  const report = inspect(file);
  assert.equal(report.exists, true);
  assert.equal(report.affected, true);
  assert.equal(report.removed.length, LEGACY_DENY.length);
  assert.equal(report.kept, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'Inspection must not rewrite the file');
  assert.equal(fs.existsSync(file + '.workbench.bak'), false);
});

test('a settings file without the fingerprint is never treated as affected', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-repair-clean-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'settings.json');
  writeSettings(file, { permissions: { deny: ['command(rm -rf /)', 'write_file(/home/user/.ssh)'] }, toolPermission: 'request-review' });
  const report = repair(file);
  assert.equal(report.affected, false);
  assert.equal(report.repaired, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).permissions.deny,
    ['command(rm -rf /)', 'write_file(/home/user/.ssh)'], 'User rules must survive untouched');
});

test('repair removes only the Camellia rules and keeps user rules and unrelated keys', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-repair-mixed-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'settings.json');
  writeSettings(file, legacySettings({ permissions: { deny: [...LEGACY_DENY, 'command(rm -rf /)'], allow: ['command(git status)'] },
    agentMode: 'accept-edits' }));
  const report = repair(file);
  assert.equal(report.repaired, true);
  assert.equal(report.affected, false);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.permissions.deny, ['command(rm -rf /)']);
  assert.deepEqual(after.permissions.allow, ['command(git status)']);
  assert.equal(after.agentMode, 'accept-edits');
  assert.equal(after.toolPermission, 'request-review');
  assert.equal(after.modelProvider, 'antigravity');
  assert.equal(report.kept, 1);
  assert.equal(fs.existsSync(file + '.workbench.bak'), true, 'The original file is backed up before writing');
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.workbench.bak', 'utf8')).permissions.deny,
    [...LEGACY_DENY, 'command(rm -rf /)'], 'The backup keeps the original file verbatim');
});

test('repair drops the permissions object when no rule remains', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-repair-drop-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'settings.json');
  writeSettings(file, legacySettings());
  repair(file);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.permissions, undefined);
  assert.equal(after.enableTelemetry, false);
});

test('invalid or missing files are reported and left alone', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-repair-invalid-'));
  t.after(() => removeTree(root));
  const invalid = path.join(root, 'invalid.json');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(invalid, '{ not json');
  const broken = repair(invalid);
  assert.equal(broken.repaired, false);
  assert.match(broken.error, /Invalid JSON/);
  assert.equal(fs.readFileSync(invalid, 'utf8'), '{ not json');
  const missing = inspect(path.join(root, 'missing.json'));
  assert.equal(missing.exists, false);
  assert.equal(missing.affected, false);
});

test('scan covers the global CLI file, account profiles and discussion members', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-repair-scan-'));
  t.after(() => removeTree(dataDir));
  const cliSettingsFile = path.join(dataDir, 'home', '.gemini', 'antigravity-cli', 'settings.json');
  const account = path.join(dataDir, 'subscription-accounts', 'antigravity', 'default', 'gemini', 'antigravity-cli', 'settings.json');
  const member = path.join(dataDir, 'discussions', 'native-antigravity', randomUUID(),
    'profile', '.gemini', 'antigravity-cli', 'settings.json');
  writeSettings(cliSettingsFile, legacySettings());
  writeSettings(account, legacySettings());
  writeSettings(member, legacySettings());
  const preview = repairPermissions({ dataDir, cliSettingsFile });
  assert.equal(preview.applied, false);
  assert.equal(preview.scanned, 3);
  assert.equal(preview.affected, 3);
  assert.equal(preview.repaired, 0);
  assert.equal(fs.readFileSync(account, 'utf8').includes('unsandboxed(*)'), true, 'Preview must not write');
  const applied = repairPermissions({ dataDir, cliSettingsFile, apply: true });
  assert.equal(applied.scanned, 3);
  assert.equal(applied.repaired, 3);
  assert.equal(applied.affected, 0);
  for (const file of [cliSettingsFile, account, member])
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).permissions, undefined);
  const again = repairPermissions({ dataDir, cliSettingsFile, apply: true });
  assert.equal(again.repaired, 0, 'A second run is a no-op');
});
