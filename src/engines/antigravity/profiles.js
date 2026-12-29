'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The official CLI exposes file-token storage and per-profile Gemini data.
// These remain internal compatibility points, so profiles stay behind this
// version gate until the pinned runtime proves both flags still isolate auth.
const MIN_PROFILE_VERSION = '1.5.20';
const FORCE_FILE_TOKEN_ENV = 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE';
const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function versionParts(value) {
  const match = String(value || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : null;
}

function supportsIsolatedProfiles(version) {
  const current = versionParts(version);
  const minimum = versionParts(MIN_PROFILE_VERSION);
  if (!current) return false;
  for (let index = 0; index < minimum.length; index++) {
    if (current[index] !== minimum[index]) return current[index] > minimum[index];
  }
  return true;
}

function accountHome({ dataDir, id = 'default' }) {
  if (!ACCOUNT_ID.test(String(id))) throw new Error('Invalid Antigravity account id');
  return id === 'default' ? path.join(dataDir, 'antigravity')
    : path.join(dataDir, 'subscription-accounts', 'antigravity', id);
}

function createProfile({ dataDir, id = 'default', legacy = false, userHome = os.homedir(), geminiDir = null }) {
  const home = accountHome({ dataDir, id });
  if (legacy) {
    if (geminiDir) throw new Error('The legacy Google profile cannot use a custom Gemini directory');
    const geminiRoot = path.join(userHome, '.gemini');
    const appDataDir = path.join(geminiRoot, 'antigravity-cli');
    return {
      id, mode: 'legacy', managed: false, home, geminiRoot, appDataDir,
      settingsFile: path.join(appDataDir, 'settings.json'),
      tokenFile: path.join(appDataDir, 'antigravity-oauth-token'),
      conversationsDir: path.join(appDataDir, 'conversations'),
      configDir: path.join(geminiRoot, 'config'),
    };
  }
  const geminiRoot = path.resolve(geminiDir || path.join(home, 'gemini'));
  const appDataDir = path.join(geminiRoot, 'antigravity-cli');
  return {
    id, mode: 'managed', managed: true, home, geminiRoot, appDataDir,
    settingsFile: path.join(appDataDir, 'settings.json'),
    tokenFile: path.join(appDataDir, 'antigravity-oauth-token'),
    conversationsDir: path.join(appDataDir, 'conversations'),
    configDir: path.join(geminiRoot, 'config'),
  };
}

function memberProfile({ root, runtimeId }) {
  if (typeof runtimeId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runtimeId))
    throw new Error('Invalid discussion member runtime id');
  const home = path.resolve(root, 'native-antigravity', runtimeId);
  const relative = path.relative(path.resolve(root), home);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Invalid discussion member storage path');
  const geminiRoot = path.join(home, 'profile', '.gemini');
  const appDataDir = path.join(geminiRoot, 'antigravity-cli');
  return {
    id: runtimeId, mode: 'member', managed: true, home, geminiRoot, appDataDir,
    member: true, settingsShared: false,
    settingsFile: path.join(appDataDir, 'settings.json'),
    tokenFile: path.join(appDataDir, 'antigravity-oauth-token'),
    conversationsDir: path.join(appDataDir, 'conversations'),
    configDir: path.join(geminiRoot, 'config'),
  };
}

function prepareProfile(profile) {
  fs.mkdirSync(profile.home, { recursive: true });
  if (profile.managed) fs.mkdirSync(profile.geminiRoot, { recursive: true });
  return profile;
}

// Top-level CLI flags use --gemini_dir; the ACP subcommand exposes both
// spellings and accepts --gemini-dir. Global flags go before subcommands such
// as `models`; callers are responsible for that argument order.
function cliProfileArgs(profile, { acp = false } = {}) {
  if (!profile?.managed) return [];
  return [acp ? '--gemini-dir' : '--gemini_dir', profile.geminiRoot];
}

// Setting the internal force-file switch only for managed profiles keeps the
// legacy account on the native system credential store. An inherited copy of
// the switch is always removed so one account cannot silently change another.
function cliProfileEnv(profile, base = process.env) {
  const env = { ...base };
  delete env[FORCE_FILE_TOKEN_ENV];
  if (profile?.managed) env[FORCE_FILE_TOKEN_ENV] = '1';
  return env;
}

module.exports = {
  MIN_PROFILE_VERSION,
  FORCE_FILE_TOKEN_ENV,
  versionParts,
  supportsIsolatedProfiles,
  accountHome,
  createProfile,
  memberProfile,
  prepareProfile,
  cliProfileArgs,
  cliProfileEnv,
};
