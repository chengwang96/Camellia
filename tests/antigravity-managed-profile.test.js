'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGoogleAccount } = require('../src/engines/antigravity/subscription');
const { createAntigravity, subscriptionSpawnSpec } = require('../src/engines/antigravity');
const { createProfile } = require('../src/engines/antigravity/profiles');

function quotaOutput() {
  return JSON.stringify({ command: { data: { groups: [{ name: 'Gemini Models',
    buckets: [{ id: 'weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2030-01-01T00:00:00Z' }] }] } } });
}

function writeFixtureCredential(geminiRoot) {
  const dir = path.join(geminiRoot, 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), 'fixture');
}

test('managed Google profile uses its own Gemini directory, file token and no keyring sign-out', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-managed-google-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'account');
  const profile = createProfile({ dataDir: root, id: 'account-1' });
  const calls = [];
  let loginFile = '', loginEnv = {}, cleared = 0;
  const account = createGoogleAccount({ home, profile, cliSettingsFile: profile.settingsFile,
    runtime: () => ({ locate: () => ({ file: 'official-agy', version: '1.5.20' }),
      ensure: async () => ({ file: 'official-agy', version: '1.5.20' }) }),
    environment: () => ({ KEEP: 'yes' }), settings: () => ({ proxyUrl: '' }),
    openLogin: async (file, env) => { loginFile = file; loginEnv = env; writeFixtureCredential(profile.geminiRoot); },
    clearCredentials: async () => { cleared++; },
    run: async (file, args, options) => {
      calls.push({ file, args, options });
      return args.includes('models') ? 'gemini-test\tGemini Test' : quotaOutput();
    },
    sleep: () => Promise.resolve() });

  await account.signIn();
  const state = await account.waitForSignIn();
  assert.equal(state.models.length, 1);
  assert.equal(state.signedOut, false);
  assert.ok(fs.readFileSync(loginFile, 'utf8').includes(profile.geminiRoot));
  assert.equal(loginEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  const models = calls.find(call => call.args.includes('models'));
  assert.ok(models);
  assert.deepEqual(models.args.slice(0, 2), ['--gemini_dir', profile.geminiRoot]);
  assert.equal(models.options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(models.options.env.KEEP, 'yes');
  const quota = calls.find(call => call.args.includes('/quota'));
  assert.ok(quota);
  assert.deepEqual(quota.args.slice(0, 2), ['--gemini_dir', profile.geminiRoot]);

  await account.signOut();
  assert.equal(fs.existsSync(profile.tokenFile), false);
  assert.equal(cleared, 0);
  assert.equal(account.state().signedOut, true);
});

test('managed Google profiles reject an unverified CLI version before opening login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-managed-google-old-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = createProfile({ dataDir: root, id: 'account-1' });
  let opened = 0;
  const account = createGoogleAccount({ home: path.join(root, 'account'), profile,
    runtime: () => ({ locate: () => ({ file: 'official-agy', version: '1.5.9' }),
      ensure: async () => ({ file: 'official-agy', version: '1.5.9' }) }),
    environment: () => ({}), settings: () => ({ proxyUrl: '' }), openLogin: async () => { opened++; } });
  await assert.rejects(account.signIn(), /Update Antigravity CLI to 1.5.20/);
  assert.equal(opened, 0);
});

test('subscription spawn carries the selected profile into the CLI bridge', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-managed-spec-'));
  try {
    const profile = createProfile({ dataDir: root, id: 'account-1' });
    const spec = subscriptionSpawnSpec({ runtime: { file: 'official-agy' }, home: path.join(root, 'home'),
      env: { KEEP: 'yes' }, profile, accountId: 'account-1' });
    const config = JSON.parse(spec.env.CAMELLIA_ANTIGRAVITY_CLI);
    assert.equal(config.accountId, 'account-1');
    assert.equal(config.geminiRoot, profile.geminiRoot);
    assert.equal(config.forceFileToken, true);
    assert.equal(spec.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
    assert.equal(spec.env.KEEP, 'yes');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the Antigravity account pool selects and removes isolated profiles', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-managed-pool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let config = { antigravityProfileMode: 'profiles',
    subscriptionAccounts: { antigravity: [{ id: 'default' }, { id: 'account-1', label: 'Work' }] },
    subscriptionActive: { antigravity: 'default' }, antigravity: { connection: 'subscription' } };
  const saveConfig = patch => { config = { ...config, ...patch,
    subscriptionAccounts: patch.subscriptionAccounts || config.subscriptionAccounts,
    subscriptionActive: patch.subscriptionActive || config.subscriptionActive,
    antigravity: patch.antigravity || config.antigravity }; };
  const runtime = () => ({ locate: () => ({ file: 'official-agy', version: '1.5.20' }),
    ensure: async () => ({ file: 'official-agy', version: '1.5.20' }) });
  const engine = createAntigravity({ dataDir: root, cliSettingsFile: path.join(root, 'official/settings.json'),
    loadConfig: () => config, saveConfig, runtimes: runtime, environment: () => ({}), openLogin: async () => {},
    clearCredentials: async () => {}, log: () => {} });
  assert.equal(engine.accountState().profileMode, 'profiles');
  assert.deepEqual(engine.accountState().accounts.map(account => account.id), ['default', 'account-1']);
  assert.equal(engine.handlers['account-select']({ id: 'account-1' }).activeId, 'account-1');
  assert.equal(engine.accountState().activeId, 'account-1');
  await engine.handlers['account-remove']({ id: 'account-1' });
  assert.deepEqual(engine.accountState().accounts.map(account => account.id), ['default']);
});

test('adding a Google account waits for browser login, shows eligibility failure, and allows retry', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-google-add-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let config = { antigravityProfileMode: 'profiles' };
  let denied = true, transientFailure = false, modelChecks = 0;
  const quotaError = 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.';
  const runtime = { file: 'official-agy', version: '1.5.20' };
  const events = [];
  const engine = createAntigravity({ dataDir: root, cliSettingsFile: path.join(root, 'official/settings.json'),
    loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; },
    runtimes: () => ({ locate: () => runtime, ensure: async () => runtime }),
    environment: () => ({}), openLogin: async () => {}, onAccount: state => events.push(state),
    run: async (_file, args) => {
      if (!args.includes('models')) return denied ? JSON.stringify({ status: 'ERROR', error: quotaError }) : quotaOutput();
      modelChecks++;
      if (transientFailure) {
        transientFailure = false;
        throw Object.assign(new Error('Google account check timed out.'), { timedOut: true });
      }
      fs.writeFileSync(args[args.indexOf('--log-file') + 1], 'OAuth: authenticated successfully as added@example.com\n');
      return 'gemini-test\tGemini Test';
    } });
  t.after(() => engine.accountPool.shutdown());

  async function add() {
    await engine.handlers['account-add']();
    const state = engine.accountState();
    const draft = state.accounts.find(account => account.pendingAdd);
    assert.equal(draft.loginPending, true);
    assert.equal(state.activeId, 'default');
    const checked = engine.accountPool.service(draft.id).waitForSignIn();
    const profile = engine.accountProfileFor(draft.id);
    writeFixtureCredential(profile.geminiRoot);
    await checked;
    return profile;
  }

  const failed = await add();
  assert.equal(modelChecks, 1);
  assert.equal(engine.accountState().addError, quotaError);
  assert.deepEqual(engine.accountState().accounts.map(account => account.id), ['default']);
  assert.equal(fs.existsSync(failed.tokenFile), false);
  assert.ok(events.every(event => !event.accounts.some(account => account.id === failed.id && account.signedIn)));

  denied = false;
  transientFailure = true;
  const added = await add();
  const state = engine.accountState();
  assert.equal(modelChecks, 3);
  assert.equal(state.addError, undefined);
  assert.equal(state.activeId, added.id);
  assert.equal(state.accounts[1].email, 'added@example.com');
  assert.equal(state.accounts[1].signedIn, true);
});

test('a legacy install without a cached account can switch to profiles without a login', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-profile-migrate-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cliSettingsFile = path.join(root, '.gemini/antigravity-cli/settings.json');
  fs.mkdirSync(path.dirname(cliSettingsFile), { recursive: true });
  fs.writeFileSync(cliSettingsFile, '{}\n');
  let config = { antigravityProfileMode: 'legacy', antigravity: { connection: 'subscription' } };
  let opened = 0;
  const engine = createAntigravity({ dataDir: root, cliSettingsFile,
    loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; },
    runtimes: () => ({ locate: () => ({ file: 'official-agy', version: '1.5.20' }),
      ensure: async () => ({ file: 'official-agy', version: '1.5.20' }) }),
    environment: () => ({}), openLogin: async () => { opened++; }, clearCredentials: async () => {}, log: () => {} });
  const state = await engine.handlers['profile-migrate']();
  assert.equal(state.profileMode, 'profiles');
  assert.deepEqual(state.accounts.map(account => account.id), ['default']);
  assert.equal(opened, 0);
  assert.equal(config.antigravityProfileMode, 'profiles');
  assert.equal(config.antigravity.nativeEpoch, 2);
});

test('a legacy cached account migrates through an isolated login and clears the system credential', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-profile-migrate-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cliSettingsFile = path.join(root, '.gemini/antigravity-cli/settings.json');
  fs.mkdirSync(path.dirname(cliSettingsFile), { recursive: true });
  fs.writeFileSync(cliSettingsFile, JSON.stringify({ agentMode: 'default', useG1Credits: true }));
  const home = path.join(root, 'antigravity');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'google-account.json'), JSON.stringify({ models: [{ id: 'old', name: 'Old' }], verifiedAt: Date.now() }));
  let config = { antigravityProfileMode: 'legacy', antigravity: { connection: 'subscription' } };
  let cleared = 0, opened = 0;
  const runs = [];
  const engine = createAntigravity({ dataDir: root, cliSettingsFile,
    loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; },
    runtimes: () => ({ locate: () => ({ file: 'official-agy', version: '1.5.20' }),
      ensure: async () => ({ file: 'official-agy', version: '1.5.20' }) }),
    environment: () => ({}), openLogin: async () => {
      opened++;
      writeFixtureCredential(path.join(root, 'subscription-accounts/antigravity/default/gemini'));
    }, clearCredentials: async () => { cleared++; },
    run: async (file, args) => { runs.push(args);
      return args.includes('models') ? 'gemini-test\tGemini Test' : quotaOutput(); },
    log: () => {} });
  const state = await engine.handlers['profile-migrate']();
  assert.equal(state.profileMode, 'profiles');
  assert.equal(state.accounts.length, 1);
  assert.equal(state.accounts[0].signedIn, true);
  assert.equal(opened, 1);
  assert.equal(cleared, 1);
  assert.equal(config.antigravityProfileMode, 'profiles');
  assert.equal(config.antigravity.nativeEpoch, 2);
  assert.ok(runs.some(args => args.includes('--gemini_dir')));
  assert.ok(fs.existsSync(path.join(root, 'subscription-accounts/antigravity/default/gemini/antigravity-cli/settings.json')));
});

test('profile migration refuses a different Google account and keeps the legacy credential', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-profile-migrate-mismatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cliSettingsFile = path.join(root, '.gemini/antigravity-cli/settings.json');
  fs.mkdirSync(path.dirname(cliSettingsFile), { recursive: true });
  fs.writeFileSync(cliSettingsFile, '{}');
  const home = path.join(root, 'antigravity');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'google-account.json'), JSON.stringify({
    models: [{ id: 'old', name: 'Old' }], verifiedAt: Date.now(), email: 'old@example.com' }));
  let config = { antigravityProfileMode: 'legacy', antigravity: { connection: 'subscription' } };
  let cleared = 0, opened = 0;
  const engine = createAntigravity({ dataDir: root, cliSettingsFile,
    loadConfig: () => config, saveConfig: patch => { config = { ...config, ...patch }; },
    runtimes: () => ({ locate: () => ({ file: 'official-agy', version: '1.5.20' }),
      ensure: async () => ({ file: 'official-agy', version: '1.5.20' }) }),
    environment: () => ({}), openLogin: async () => {
      opened++;
      writeFixtureCredential(path.join(root, 'subscription-accounts/antigravity/default/gemini'));
    }, clearCredentials: async () => { cleared++; },
    run: async (file, args) => {
      if (!args.includes('models')) return quotaOutput();
      const logIndex = args.indexOf('--log-file');
      if (logIndex >= 0) fs.writeFileSync(args[logIndex + 1], 'OAuth: authenticated successfully as other@example.com\n');
      return 'gemini-test\tGemini Test';
    },
    log: () => {} });
  await assert.rejects(engine.handlers['profile-migrate'](),
    /selected other@example\.com, but the existing account is old@example\.com/);
  assert.equal(opened, 1);
  assert.equal(cleared, 0);
  assert.equal(config.antigravityProfileMode, 'legacy');
  assert.equal(config.antigravity.nativeEpoch, undefined);
  assert.equal(fs.existsSync(path.join(root, 'subscription-accounts/antigravity/default/gemini')), false);
});
