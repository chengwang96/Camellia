'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MIN_PROFILE_VERSION,
  FORCE_FILE_TOKEN_ENV,
  supportsIsolatedProfiles,
  accountHome,
  createProfile,
  prepareProfile,
  cliProfileArgs,
  cliProfileEnv,
} = require('../src/engines/antigravity/profiles');

test('profile support starts at the pinned CLI version', () => {
  assert.equal(MIN_PROFILE_VERSION, '1.5.20');
  assert.equal(supportsIsolatedProfiles('1.5.9'), false);
  assert.equal(supportsIsolatedProfiles('1.5.19'), false);
  assert.equal(supportsIsolatedProfiles('1.5.20'), true);
  assert.equal(supportsIsolatedProfiles('1.5.21'), true);
  assert.equal(supportsIsolatedProfiles('1.6.0'), true);
  assert.equal(supportsIsolatedProfiles('2.0.0'), true);
  assert.equal(supportsIsolatedProfiles('unknown'), false);
});

test('legacy and managed profiles resolve separate CLI state', () => {
  const dataDir = path.join(os.tmpdir(), 'camellia-profiles-test');
  const userHome = path.join(dataDir, 'user');
  const legacy = createProfile({ dataDir, id: 'default', legacy: true, userHome });
  assert.equal(legacy.mode, 'legacy');
  assert.equal(legacy.managed, false);
  assert.equal(legacy.home, path.join(dataDir, 'antigravity'));
  assert.equal(legacy.geminiRoot, path.join(userHome, '.gemini'));
  assert.equal(legacy.appDataDir, path.join(userHome, '.gemini', 'antigravity-cli'));
  assert.equal(legacy.tokenFile, path.join(userHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));

  const managed = createProfile({ dataDir, id: 'account-1', userHome });
  assert.equal(managed.mode, 'managed');
  assert.equal(managed.managed, true);
  assert.equal(managed.home, path.join(dataDir, 'subscription-accounts', 'antigravity', 'account-1'));
  assert.equal(managed.geminiRoot, path.join(managed.home, 'gemini'));
  assert.equal(managed.appDataDir, path.join(managed.home, 'gemini', 'antigravity-cli'));
  assert.equal(managed.settingsFile, path.join(managed.home, 'gemini', 'antigravity-cli', 'settings.json'));
  assert.equal(managed.tokenFile, path.join(managed.home, 'gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  assert.equal(managed.conversationsDir, path.join(managed.home, 'gemini', 'antigravity-cli', 'conversations'));
  assert.equal(managed.configDir, path.join(managed.home, 'gemini', 'config'));
});

test('managed profiles expose CLI flags and force file tokens; legacy profiles do not', () => {
  const dataDir = path.join(os.tmpdir(), 'camellia-profiles-test');
  const legacy = createProfile({ dataDir, id: 'default', legacy: true });
  const managed = createProfile({ dataDir, id: 'account-1' });
  assert.deepEqual(cliProfileArgs(legacy), []);
  assert.deepEqual(cliProfileArgs(legacy, { acp: true }), []);
  assert.deepEqual(cliProfileArgs(managed), ['--gemini_dir', managed.geminiRoot]);
  assert.deepEqual(cliProfileArgs(managed, { acp: true }), ['--gemini-dir', managed.geminiRoot]);

  const base = { [FORCE_FILE_TOKEN_ENV]: 'inherited', KEEP: 'yes' };
  const managedEnv = cliProfileEnv(managed, base);
  assert.equal(managedEnv[FORCE_FILE_TOKEN_ENV], '1');
  assert.equal(managedEnv.KEEP, 'yes');
  assert.equal(base[FORCE_FILE_TOKEN_ENV], 'inherited');
  const legacyEnv = cliProfileEnv(legacy, base);
  assert.equal(Object.hasOwn(legacyEnv, FORCE_FILE_TOKEN_ENV), false);
  assert.equal(legacyEnv.KEEP, 'yes');
  assert.equal(base[FORCE_FILE_TOKEN_ENV], 'inherited');
});

test('profile ids cannot escape the account directory', () => {
  const dataDir = path.join(os.tmpdir(), 'camellia-profiles-test');
  assert.throws(() => accountHome({ dataDir, id: '../escape' }), /Invalid Antigravity account id/);
  assert.throws(() => accountHome({ dataDir, id: 'UPPER' }), /Invalid Antigravity account id/);
  assert.throws(() => createProfile({ dataDir, id: 'default', legacy: true, geminiDir: 'custom' }),
    /legacy Google profile cannot use a custom Gemini directory/);
});

test('prepareProfile creates only the profile parent directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-profiles-dirs-'));
  try {
    const profile = createProfile({ dataDir: root, id: 'account-1' });
    prepareProfile(profile);
    assert.equal(fs.statSync(profile.home).isDirectory(), true);
    assert.equal(fs.statSync(profile.geminiRoot).isDirectory(), true);
    assert.equal(fs.existsSync(profile.tokenFile), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
