'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { SessionPool } = require('./session-pool');
const { AcpSession } = require('./acp-session');
const { ClaudeHistory } = require('./claude-history');
const { ClaudeGoal } = require('./claude-goal');
const { createSessionWorkspaces } = require('./session-workspaces');
const { readJson, writeJson } = require('../shared/json-store');
const { assertSubscriptionPromptFits } = require('./antigravity/prompt-limit.cjs');
const { modelId } = require('../api/api-router-config');
const { pythonEnvironment, globalPythonEnvironment } = require('../main/python-runtime');
const { downloadSettings } = require('../main/download-network');
const { appVersion } = require('../shared/app-version');
const { createGoogleAccount, subscriptionEnvironment, requireGoogleProvider, effectiveSelection, lowestReasoningEffort, stopCli, systemProxy } = require('./antigravity/subscription');
const { clearGoogleCredentials } = require('./antigravity/credentials');
const { valid, fullAccess } = require('./permission-levels');
const { createAccountPool, accountSummary, accountsFor, normalizeLabel, DEFAULT_ACCOUNT_ID } = require('./subscription-accounts');
const { createProfile, prepareProfile, cliProfileArgs, cliProfileEnv, supportsIsolatedProfiles } = require('./antigravity/profiles');
const { getDiscussionLaunch, buildDiscussionSpec, assertDiscussionPoolAccess } = require('./discussions/native-launch');
const { locateRuntime } = require('../main/runtime-manager');
const { harnessThinkingRoute } = require('../api/harness-thinking');
const { withSessionAffinity } = require('../api/session-affinity');
const { repairPermissions } = require('./antigravity/permission-repair');

function antigravitySpawnSpec({ runtime, home, route, config = {}, env, python, executionPolicy, thinkingBudget }) {
  // Explicit main-process launch input, never a native settings/permission-mode
  // field. This primitive does not register production discussion capability.
  if (executionPolicy !== undefined && executionPolicy !== 'tool-free-v1')
    throw new Error('Unverified Antigravity execution policy');
  if (executionPolicy && (Object.keys(config.mcpServers || {}).length || config.skillsPaths?.length))
    throw new Error('Tool-free Antigravity cannot load MCP servers or skills');
  if (thinkingBudget !== undefined) route = harnessThinkingRoute(route, thinkingBudget);
  return { args: ['-u', path.join(__dirname, 'antigravity/bridge.py').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')], modeEngine: 'antigravity',
    ...(thinkingBudget !== undefined ? { applyThinking: false } : {}), env: {
    ...(runtime.packages ? pythonEnvironment(runtime.dir, env) : python ? globalPythonEnvironment(python, env)
      : runtime.custom ? { ...env, PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' } : pythonEnvironment(runtime.dir, env)),
    CAMELLIA_ANTIGRAVITY_CONFIG: JSON.stringify({ home, baseUrl: route.baseUrl + '/compat/antigravity/v1', settings: config,
      ...(executionPolicy === undefined ? {} : { executionPolicy }) }),
    CAMELLIA_APP_VERSION: appVersion,
  } };
}

function subscriptionSpawnSpec({ runtime, home, env, proxyUrl, model = '', effort = '', literalInput = false, discussion = false, skipPermissions = false,
  profile = null, accountId = '', noServer = false }) {
  // Discussion/context inputs must remain text. This prevents native slash
  // expansion only; it is not a tool or extension execution policy.
  if (typeof literalInput !== 'boolean') throw new Error('Unverified Antigravity CLI literal input');
  if (discussion && !literalInput) throw new Error('Antigravity discussions require literal input');
  return { args: [path.join(__dirname, 'antigravity/cli-bridge.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')], modeEngine: 'antigravity',
    nativeSubagentEvents: !discussion, nativeChildControl: !discussion, applyThinking: false, prepareTimeout: 65000, env: {
    ...subscriptionEnvironment(cliProfileEnv(profile, env), proxyUrl), CAMELLIA_ANTIGRAVITY_CLI: JSON.stringify({ exe: runtime.file, home, model, effort,
      ...(profile ? { accountId, ...(profile.managed ? { geminiRoot: profile.geminiRoot, forceFileToken: true } : {}),
        ...(noServer ? { noServer: true } : {}) } : {}),
      ...(literalInput ? { literalInput: true } : {}), ...(discussion ? { discussion: true } : {}), ...(skipPermissions ? { skipPermissions: true } : {}) }),
  } };
}
const sessionConnection = id => id.startsWith('agy-') ? 'subscription' : 'api';
const cascadeId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function supportsSessionMcp(runtime) {
  const [major, minor, patch] = String(runtime?.version || '').split('.').map(Number);
  return major > 1 || major === 1 && (minor > 5 || minor === 5 && patch >= 17);
}

class AntigravityNativeAcp extends AcpSession {
  async request(method, params, timeout) {
    const opening = method === 'session/new' || method === 'session/resume';
    if (opening && params.sessionId) {
      const id = params.sessionId;
      if (!id.startsWith('agy-') || !cascadeId.test(id.slice(4))) throw new Error('Invalid Google subscription session');
      const saved = readJson(path.join(this.spec.home, 'cli-sessions', id + '.json'), null);
      if (!saved?.conversationId) throw Object.assign(new Error('Antigravity native session mapping is missing'), { data: { nativeHistoryUnavailable: true } });
      if (saved.id !== id || saved.cwd !== this.cwd || !cascadeId.test(saved.conversationId))
        throw new Error('Antigravity native session mapping does not match this workspace');
      this.nativeId = saved.conversationId;
    }
    if (method === 'session/prompt') {
      assertSubscriptionPromptFits(params.prompt.filter(part => part.type === 'text').map(part => part.text).join('\n'));
      delete params.nativeHistoryCheckpoint;
    }
    if (method === 'session/set_mode') params = { ...params, modeId: {
      // CLI 1.5.18 rejects "auto" when its OS terminal sandbox is unavailable.
      // Full access is already carried by --dangerously-skip-permissions.
      acceptEdits: 'accept-edits', bypassPermissions: 'accept-edits',
    }[params.modeId] || params.modeId };
    let result;
    try { result = await super.request(method, params, timeout); }
    catch (error) {
      // The CLI rejects an unreadable cascade with "Failed to read session …"
      // rather than "not found". Both mean the native session is gone; the
      // logical history is still intact, so the caller can continue in a new
      // native session instead of ending the turn with this diagnostic.
      if (method === 'session/resume' && /failed to read session|not found|does not exist|no conversation/i.test(error.message))
        error.data = { nativeHistoryUnavailable: true };
      // A disconnected ACP peer cannot acknowledge or safely replay a prompt.
      if (method === 'session/prompt' && (this.dead || ['EPIPE', 'ERR_STREAM_DESTROYED'].includes(error.code)
          || /connection reset|socket hang up|unexpected EOF|transport (?:closed|disconnected)/i.test(error.message))) {
        throw Object.assign(new Error('Antigravity disconnected during this message. Check the conversation and file changes before resending.', { cause: error }),
          { data: { submission: 'unknown' } });
      }
      throw error;
    }
    if (!opening) return result;
    if (!cascadeId.test(result?.sessionId || '') || this.nativeId && result.sessionId !== this.nativeId)
      throw new Error('Antigravity returned a different native session');
    this.nativeId = result.sessionId;
    const id = params.sessionId || 'agy-' + this.nativeId;
    if (!params.sessionId) writeJson(path.join(this.spec.home, 'cli-sessions', id + '.json'),
      { id, cwd: this.cwd, conversationId: this.nativeId });
    return { ...result, sessionId: id };
  }

  write(message) {
    if (this.nativeId && message.params?.sessionId)
      message = { ...message, params: { ...message.params, sessionId: this.nativeId } };
    return super.write(message);
  }

  receive(message) {
    if (this.nativeId && message.params?.sessionId === this.nativeId)
      message = { ...message, params: { ...message.params, sessionId: this.sessionId || this.opts.sessionId } };
    return super.receive(message);
  }
}

class AntigravitySession extends AcpSession {
  async generateTitle(prompt = '') {
    if (this.dead || this.settings.connection !== 'subscription') return '';
    await this.ready;
    if (this.dead || !this.sessionId) return '';
    const result = await this.request('session/camellia_generate_title', { sessionId: this.sessionId, prompt },
      60000 + (this.spec?.prepareTimeout || 0));
    return typeof result?.title === 'string' ? result.title : '';
  }
}

function createAntigravity({ dataDir, cliSettingsFile, node, openLogin, loadConfig, saveConfig, getRoute, getModels, runtimes, environment = () => process.env, python = () => null, onEvent, onGoal, onAccount = () => {}, createUsageMeter = () => null, isBusy = () => false, clearCredentials, run, log }) {
  const sessions = new SessionPool();
  let generation = 0;
  const home = path.join(dataDir, 'antigravity');
  const history = new ClaudeHistory(path.join(dataDir, 'antigravity-history'));
  const discussionHistory = new ClaudeHistory(path.join(dataDir, 'discussions', 'transcripts', 'antigravity'));
  function settings(sessionId) {
    const value = { connection: 'api', permissionMode: 'default', thinkingBudget: '', ...loadConfig().antigravity };
    value.nativeEpoch = nativeEpoch();
    const bound = sessionId && loadConfig().antigravitySessionAccounts?.[sessionId];
    if (bound) value.subscriptionId = bound;
    if (sessionId && sessionConnection(sessionId) !== value.connection) {
      value.connection = sessionConnection(sessionId);
      value.model = value[value.connection + 'Model'] || '';
    }
    return value;
  }
  const nativeEpoch = () => {
    const value = Number(loadConfig().antigravity?.nativeEpoch);
    return Number.isSafeInteger(value) && value > 0 ? value : 1;
  };
  function profileMode() {
    const stored = loadConfig().antigravityProfileMode;
    if (stored === 'legacy' || stored === 'profiles') return stored;
    // Preserve the system-keyring account until the user explicitly opts into
    // isolated profiles. This also keeps upgrades and existing tests on the
    // original single-account path.
    return 'legacy';
  }
  function legacyProfile() {
    const profile = createProfile({ dataDir, id: DEFAULT_ACCOUNT_ID, legacy: true, userHome: os.homedir() });
    const appDataDir = path.dirname(cliSettingsFile);
    const geminiRoot = path.dirname(appDataDir);
    return { ...profile, geminiRoot, appDataDir, settingsFile: cliSettingsFile,
      tokenFile: path.join(appDataDir, 'antigravity-oauth-token'), conversationsDir: path.join(appDataDir, 'conversations'),
      configDir: path.join(geminiRoot, 'config') };
  }
  function profileFor(account) {
    if (account?.id === DEFAULT_ACCOUNT_ID && profileMode() === 'legacy')
      return legacyProfile();
    const id = account?.id || DEFAULT_ACCOUNT_ID;
    return createProfile({ dataDir, id, userHome: os.homedir(),
      ...(id === DEFAULT_ACCOUNT_ID ? { geminiDir: path.join(dataDir, 'subscription-accounts', 'antigravity', id, 'gemini') } : {}) });
  }
  let account;
  function createPool() {
    return createAccountPool({
      engine: 'antigravity', userData: dataDir, root: home, bindingsKey: 'antigravitySessionAccounts',
      loadConfig, saveConfig,
      createService: (entry, onChange) => {
        const profile = profileFor(entry);
        if (profile.id !== DEFAULT_ACCOUNT_ID && !fs.existsSync(profile.settingsFile)) {
          try { copySafeProfileConfig(profileMode() === 'legacy' ? legacyProfile() : profileFor({ id: DEFAULT_ACCOUNT_ID }), profile); }
          catch (error) { log?.('Google profile setup copy: ' + error.message); }
        }
        return createGoogleAccount({ home: entry.home, profile, cliSettingsFile: profile.settingsFile, runtime: runtimes,
          environment, settings: () => settings(), openLogin, clearCredentials, ...(run ? { run } : {}), onChange });
      },
      onState: () => { if (account) onAccount(accountState()); },
    });
  }
  account = createPool();
  function accountState() {
    const value = account.state();
    const accounts = [...(value.accounts || [])];
    if (value.pendingAccount)
      accounts.push({ ...accountSummary('antigravity', value.pendingAccount, value), loginPending: true, pendingAdd: true });
    return { ok: true, ...value, accounts, profileMode: profileMode(), profileSupported: profileSupported(),
      profileBlockedReason: profileBlockedReason(), nativeEpoch: nativeEpoch() };
  }
  function accountStateFor(id) {
    return account.service(id || account.activeId()).state();
  }
  function profileBlockedReason() {
    const env = environment();
    if (/^(?:1|true|yes)$/i.test(String(env.AGY_ADC_AUTH || '')))
      return 'Application Default Credentials and enterprise Google sign-in are not supported by isolated profiles yet. Continue using the system Google account.';
    try {
      const config = readJson(path.join(legacyProfile().geminiRoot, 'config', 'config.json'), {});
      if (config.userSettings?.enableAdc === true)
        return 'Application Default Credentials and enterprise Google sign-in are not supported by isolated profiles yet. Continue using the system Google account.';
      const managedConfig = readJson(path.join(profileFor({ id: DEFAULT_ACCOUNT_ID }).geminiRoot, 'config', 'config.json'), {});
      if (managedConfig.userSettings?.enableAdc === true)
        return 'Application Default Credentials and enterprise Google sign-in are not supported by isolated profiles yet. Continue using the system Google account.';
    } catch { /* Ignore an unreadable legacy config; the CLI will report it. */ }
    return '';
  }
  function profileSupported() {
    if (profileBlockedReason()) return false;
    try { return supportsIsolatedProfiles(runtimes().locate('antigravity', 'subscription')?.version); }
    catch { return false; }
  }
  function stopSubscriptionSessions(accountId = account.activeId()) {
    for (const session of sessions.sessions.values()) {
      if (session.settings?.connection !== 'subscription' || session.dead) continue;
      if ((session.settings.subscriptionId || DEFAULT_ACCOUNT_ID) !== accountId) continue;
      session.cancelled = true;
      if (session.proc) stopCli(session.proc);
      session.kill();
    }
  }
  function copySafeProfileConfig(source, target) {
    prepareProfile(target);
    fs.mkdirSync(path.dirname(target.settingsFile), { recursive: true });
    const settings = readJson(source.settingsFile, {});
    delete settings.modelProvider;
    writeJson(target.settingsFile, settings);
    for (const name of ['hooks.json']) {
      const from = path.join(source.appDataDir, name);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(target.appDataDir, name));
    }
    fs.mkdirSync(target.configDir, { recursive: true });
    for (const name of ['config.json', 'mcp_config.json', 'plugins.json', 'skills.json']) {
      const from = path.join(source.configDir, name);
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(target.configDir, name));
    }
    for (const name of ['plugins', 'skills', 'extensions']) {
      const from = path.join(source.configDir, name);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(target.configDir, name), { recursive: true, force: true });
    }
  }
  let migrating = null;
  async function migrateProfiles() {
    if (profileMode() === 'profiles') return accountState();
    if (migrating) return migrating;
    migrating = (async () => {
      const blocked = profileBlockedReason();
      if (blocked) throw new Error(blocked);
      if (sessions.running || isBusy()) throw new Error('Stop Antigravity conversations before migrating Google accounts.');
      const runtime = await locateRuntime(runtimes(), 'antigravity', 'subscription');
      if (!runtime || !supportsIsolatedProfiles(runtime.version))
        throw new Error('Update Antigravity CLI to 1.5.20 or newer before migrating Google accounts.');
      const legacyState = account.service(DEFAULT_ACCOUNT_ID).state();
      const hadLegacy = Boolean(legacyState.models?.length || legacyState.verifiedAt);
      const expectedEmail = String(legacyState.email || '').trim().toLowerCase();
      for (const session of sessions.sessions.values()) if (session.settings?.connection === 'subscription' && !session.dead) {
        session.cancelled = true;
        if (session.proc) stopCli(session.proc);
        session.kill();
      }
      const legacy = legacyProfile();
      const managed = createProfile({ dataDir, id: DEFAULT_ACCOUNT_ID, userHome: os.homedir(),
        geminiDir: path.join(dataDir, 'subscription-accounts', 'antigravity', DEFAULT_ACCOUNT_ID, 'gemini') });
      const migrationHome = path.join(home, 'migration-state');
      fs.rmSync(migrationHome, { recursive: true, force: true });
      let migration, committed = false;
      try {
        copySafeProfileConfig(legacy, managed);
        if (!hadLegacy) {
          const config = loadConfig();
          saveConfig({ antigravityProfileMode: 'profiles',
            antigravity: { ...config.antigravity, nativeEpoch: nativeEpoch() + 1 } });
          await account.shutdown();
          account = createPool();
          onAccount(accountState());
          return accountState();
        }
        migration = createGoogleAccount({ home: migrationHome, profile: managed, cliSettingsFile: managed.settingsFile,
          runtime: runtimes, environment, settings: () => settings(), openLogin, clearCredentials, ...(run ? { run } : {}) });
        await migration.signIn();
        const state = await migration.waitForSignIn();
        if (!state.models?.length || state.awaitingVerification || state.signedOut)
          throw new Error(state.error || 'Google sign-in did not complete. The existing system account was not changed.');
        const signedInEmail = String(state.email || '').trim().toLowerCase();
        if (expectedEmail && signedInEmail && signedInEmail !== expectedEmail)
          throw new Error(`Google sign-in selected ${state.email}, but the existing account is ${legacyState.email}. `
            + 'Sign in with the existing account to migrate, or add the other account separately.');
        for (const name of ['google-account.json', 'google-quota.json']) {
          const from = path.join(migrationHome, name);
          if (fs.existsSync(from)) fs.copyFileSync(from, path.join(home, name));
        }
        const config = loadConfig();
        saveConfig({ antigravityProfileMode: 'profiles',
          antigravity: { ...config.antigravity, nativeEpoch: nativeEpoch() + 1 } });
        committed = true;
        let cleanupError = '';
        try { await (clearCredentials || clearGoogleCredentials)({ cliSettingsFile: legacy.settingsFile, env: environment() }); }
        catch (error) { cleanupError = error.message; log('Google keyring cleanup: ' + error.message); }
        try { await migration.shutdown(); } catch (error) { log('Google migration cleanup: ' + error.message); }
        try { await account.shutdown(); } catch (error) { log('Google legacy shutdown: ' + error.message); }
        account = createPool();
        try { onAccount(accountState()); } catch (error) { log('Google account event: ' + error.message); }
        return { ...accountState(), migration: { keyringCleared: !cleanupError, cleanupError } };
      } catch (error) {
        await migration?.shutdown?.();
        if (!committed) fs.rmSync(managed.geminiRoot, { recursive: true, force: true });
        throw error;
      } finally {
        fs.rmSync(migrationHome, { recursive: true, force: true });
      }
    })();
    try { return await migrating; } finally { migrating = null; }
  }
  const standaloneCwd = value => value.cwd || path.join(dataDir, 'antigravity-sessions');
  const workspaces = createSessionWorkspaces({ history, loadConfig, saveConfig, metaKey: 'antigravityMeta', settingsKey: 'antigravity',
    standaloneCwd, getSession: () => sessions.legacy, fixedCwd: true, onDetach: id => goal.detachWorkspace(id) });

  function saveSettings(patch) {
    const next = settings();
    if (patch.connection !== undefined && !['api', 'subscription'].includes(patch.connection)) throw new Error('Invalid Antigravity connection');
    if (patch.connection && patch.connection !== next.connection) {
      next[next.connection + 'Model'] = next.model || '';
      next.connection = patch.connection;
      next.model = next[next.connection + 'Model'] || '';
    }
    for (const key of ['cwd', 'permissionMode', 'proxyUrl', 'thinkingBudget']) if (patch[key] !== undefined) next[key] = String(patch[key]).trim();
    if (patch.model !== undefined) {
      const connection = patch.connection || (patch.sessionId ? sessionConnection(patch.sessionId) : next.connection);
      next[connection + 'Model'] = String(patch.model).trim();
      if (connection === next.connection) next.model = next[connection + 'Model'];
    }
    if (next.proxyUrl) next.proxyUrl = downloadSettings({ mode: 'proxy', url: next.proxyUrl }).url;
    if (!valid('antigravity', next.permissionMode)) throw new Error('Invalid Antigravity permission mode');
    saveConfig({ antigravity: next });
    return settings(patch.sessionId);
  }
  async function ensureSession(opts) {
    const discussion = getDiscussionLaunch(opts, 'antigravity');
    assertDiscussionPoolAccess(sessions, opts, discussion);
    const current = sessions.get(opts);
    const value = discussion ? { ...discussion.settings } : { ...settings(opts.sessionId), ...opts.settings };
    const context = opts.cwd ? { cwd: opts.cwd, workspaceId: null } : workspaces.resolveContext(value, opts);
    const selected = { ...value, cwd: context.cwd };
    opts = { ...opts, workspaceId: context.workspaceId };
    if (selected.cwd === standaloneCwd({})) fs.mkdirSync(selected.cwd, { recursive: true });
    if (!fs.statSync(selected.cwd).isDirectory()) throw new Error('Working directory does not exist: ' + selected.cwd);
    const subscription = selected.connection === 'subscription';
    if (discussion && opts.sessionId && sessionConnection(opts.sessionId) !== selected.connection) throw new Error('Discussion native connection is not verified');
    if (!selected.model) throw new Error(subscription ? 'Sign in with Google and refresh available models in Settings → Engine settings → Antigravity.' : 'Select a configured model in the composer first');
    let google = null, googleProfile = null, sessionHome = home;
    if (subscription) {
      const accountId = selected.subscriptionId || account.activeId();
      if (!accountsFor(loadConfig(), 'antigravity').some(account => account.id === accountId))
        throw new Error(discussion ? 'Discussion subscription account is not verified' : 'Subscription account is not verified');
      google = account.service(accountId);
      const googleState = google.state();
      googleProfile = google.profile;
      sessionHome = google.home;
      selected.subscriptionId = accountId;
      if (discussion && googleState.awaitingVerification) throw new Error('Discussion subscription account is not verified');
      requireGoogleProvider(googleProfile.settingsFile);
      if (opts.fork) throw new Error('Google subscription sessions do not support forks. Start a new session instead.');
      // The picker lists one entry per base model; a session saved before that
      // still names a concrete effort id, which maps back onto its family.
      const accountModels = googleState.models || [];
      if (!accountModels.some(model => model.id === selected.model
        || model.modelIds && Object.values(model.modelIds).includes(selected.model))) throw new Error('This model is not in the Google account model list. Refresh the account in Antigravity settings.');
      const selection = effectiveSelection(accountModels, selected.model, selected.thinkingBudget);
      selected.model = selection.model;
      selected.thinkingBudget = selection.thinking;
    } else {
      selected.model = modelId(selected.model);
      if (!getModels().includes(selected.model)) throw new Error('No route is available for this model. Add one in Camellia settings.');
    }
    if (current && !current.dead && !opts.fork && current.opts.goalBridge === opts.goalBridge && current.sessionId === (opts.sessionId || null)
      && current.opts.workspaceId === opts.workspaceId && ['cwd', 'model', 'thinkingBudget', 'permissionMode', 'connection', 'proxyUrl', 'subscriptionId'].every(key => current.settings[key] === selected[key])) return current;
    const runtime = await locateRuntime(runtimes(), 'antigravity', selected.connection);
    if (!runtime) throw new Error('Prepare Antigravity in Settings → Engine Settings, then retry');
    // A configured shared interpreter takes precedence; otherwise the managed
    // SDK environment (or an explicit script path) provides the runtime.
    const sharedPython = !discussion && python() || null;
    const sessionMcp = !discussion && subscription && Boolean(opts.goalBridge);
    if (sessionMcp && !supportsSessionMcp(runtime)) throw new Error('Update Antigravity CLI to 1.5.17 or newer to use Camellia tools');
    const spec = sessionMcp ? { args: ['acp', '--stdio', ...cliProfileArgs(googleProfile, { acp: true }),
      ...(fullAccess('antigravity', selected.permissionMode) ? ['--dangerously-skip-permissions'] : [])],
      home: sessionHome, modeEngine: 'antigravity', thinkingId: 'thought_level',
      env: cliProfileEnv(googleProfile, subscriptionEnvironment(environment(), selected.proxyUrl || await systemProxy())) }
      : discussion ? buildDiscussionSpec(discussion, runtime, selected) : subscription ? subscriptionSpawnSpec({ runtime, env: environment(), proxyUrl: selected.proxyUrl || await systemProxy(),
      model: selected.model, effort: selected.thinkingBudget, home: sessionHome, profile: googleProfile, accountId: selected.subscriptionId })
      : antigravitySpawnSpec({ runtime, home, route: withSessionAffinity(getRoute(), opts.conversationId), env: environment(),
        python: sharedPython?.file ? sharedPython : null, config: readJson(path.join(home, 'settings.json'), {}), thinkingBudget: selected.thinkingBudget || '' });
    const previousClosed = current?.shutdown();
    const Session = sessionMcp ? AntigravityNativeAcp : AntigravitySession;
    const next = new Session({ name: 'Antigravity', gen: ++generation, settings: selected, opts,
      exe: discussion ? spec.exe : subscription && !sessionMcp ? node() : runtime.file, spec, spawn: discussion?.spawn || spawn, log, history: discussion ? discussionHistory : history,
      usageMeter: createUsageMeter('antigravity', { settings: selected, subscriptionId: selected.subscriptionId || null }),
      onEvent: event => { if (sessions.get(opts) === next) onEvent({ ...event, conversationId: opts.conversationId }); },
      onSessionId: id => {
        if (subscription && selected.subscriptionId) saveConfig({ antigravitySessionAccounts: {
          ...loadConfig().antigravitySessionAccounts, [id]: selected.subscriptionId } });
        // A new session starts from the connection the last one actually used,
        // so the settings page does not need a global selector.
        if (!discussion && loadConfig().antigravity?.connection !== selected.connection) saveConfig({ antigravity: { ...loadConfig().antigravity, connection: selected.connection } });
        if (!discussion) workspaces.recordContext(id, opts.workspaceId, selected.cwd); if (!opts.conversationId) goal.rememberSession(next);
      },
      onResult: event => { if (!opts.conversationId && sessions.legacy === next) goal.handleResult(event); },
    });
    sessions.set(opts, next);
    try { next.start(previousClosed); } catch (error) { next.kill(); throw error; }
    return next;
  }
  async function forkNative({ sessionId, conversationId, cwd, settings, goalBridge, registerSession }) {
    if (settings.connection === 'subscription') return null;
    const session = await ensureSession({ sessionId, conversationId, cwd, settings, goalBridge, fork: true });
    registerSession(session);
    try {
      await (session.ready ||= session.open());
      if (session.sessionId === sessionId) throw new Error('Antigravity did not create an independent native fork');
      return { nativeId: session.sessionId };
    } finally { await session.shutdown(); }
  }
  const goal = new ClaudeGoal({ file: () => path.join(dataDir, 'antigravity-goal.json'), getSession: () => sessions.legacy,
    ensureSession, resolveWorkspace: payload => workspaces.resolveContext(settings(), payload).workspaceId,
    onChange: onGoal, log, setTimer: setTimeout, clearTimer: clearTimeout });
  const handlers = {
    'get-live': async () => ({ ok: true, live: await sessions.legacy?.liveState() || null }),
    'get-settings': payload => settings(payload?.sessionId),
    'save-settings': patch => ({ ok: true, settings: saveSettings(patch || {}) }),
    'list-sessions': async payload => ({ ok: true, ...await workspaces.listSessions(payload || {}) }),
    'load-session': async id => ({ ok: true, ...await workspaces.transcript(id), settings: settings(id) }),
    // The shape matches the multi-account engines; legacy mode still exposes
    // only the system-keyring account until it is migrated.
    'account-state': payload => payload?.id
      ? { ok: true, ...accountStateFor(payload.id), profileMode: profileMode(), profileSupported: profileSupported(),
        profileBlockedReason: profileBlockedReason(), nativeEpoch: nativeEpoch() }
      : accountState(),
    'account-label': payload => {
      const state = account.rename(payload?.id || account.activeId(), payload?.label);
      return { ok: true, ...state, profileMode: profileMode(), profileSupported: profileSupported(), nativeEpoch: nativeEpoch() };
    },
    'account-refresh': async payload => {
      const id = payload?.id || account.activeId();
      const state = await account.refresh(id);
      if (id === account.activeId() && state.models.length && !state.signedOut && !state.signingOut) {
        const current = settings().subscriptionModel;
        const supported = current && state.models.some(model => model.id === current
          || model.modelIds && Object.values(model.modelIds).includes(current));
        if (!supported) saveConfig({ antigravity: { ...loadConfig().antigravity, subscriptionModel: state.models[0].id,
          ...(settings().connection === 'subscription' ? { model: state.models[0].id } : {}) } });
      }
      return accountState();
    },
    // Quota-only refresh so the account card can update without re-verifying models.
    'account-refresh-usage': async payload => { await account.refreshUsage({ force: payload?.force !== false }, payload?.id); return accountState(); },
    'account-add': async payload => {
      if (profileMode() !== 'profiles') throw new Error('Migrate the existing Google account to isolated profiles first.');
      const blocked = profileBlockedReason();
      if (blocked) throw new Error(blocked);
      return { ok: true, ...await account.beginAdd(payload?.label) };
    },
    'profile-migrate': () => migrateProfiles(),
    'account-select': payload => ({ ok: true, ...account.select(payload?.id) }),
    'account-remove': async payload => {
      const id = payload?.id || account.activeId();
      stopSubscriptionSessions(id);
      const state = await account.remove(id);
      return { ok: true, ...state, profileMode: profileMode(), nativeEpoch: nativeEpoch() };
    },
    'sign-in': async payload => {
      const id = payload?.id || account.activeId();
      if (profileMode() === 'legacy' && (sessions.running || isBusy())) throw new Error('Stop Antigravity conversations before changing accounts');
      if (profileMode() === 'profiles') {
        const blocked = profileBlockedReason();
        if (blocked) throw new Error(blocked);
      }
      if (profileMode() === 'profiles') stopSubscriptionSessions(id);
      return { ok: true, ...await account.signIn(id) };
    },
    'sign-out': async payload => {
      const id = payload?.id || account.activeId();
      const request = account.signOut(id);
      if (goal.armed && sessions.legacy?.settings?.connection === 'subscription') goal.setPhase('paused');
      stopSubscriptionSessions(id);
      await request;
      return accountState();
    },
    'rename-session': payload => workspaces.renameSession(payload.id, payload.title),
    'archive-session': payload => workspaces.archiveSession(payload.id, payload.archived !== false),
    'meta-op': payload => workspaces.metaOp(payload),
    'send': async payload => {
      if (sessions.legacy?.running) throw new Error('Wait for the response to finish or stop it before sending another message');
      const sessionId = payload.sessionId || null;
      const current = await ensureSession({ sessionId, workspaceId: payload.workspaceId || null, fork: Boolean(payload.fork) });
      return { ok: current.sendUserMessage(String(payload.prompt || ''), payload.attachments || []), runId: current.gen };
    },
    'cancel': runId => {
      if (sessions.legacy?.gen === runId) { if (goal.armed) goal.setPhase('paused'); sessions.legacy.interrupt(); }
      return { ok: true };
    },
    'control-respond': payload => ({ ok: Boolean(sessions.legacy && !sessions.legacy.dead && sessions.legacy.answerPermission(payload.requestId, Boolean(payload.allow), payload.input, payload.message, payload.optionId)) }),
    'goal-get': () => ({ ok: true, goal: goal.view() }), 'goal-start': payload => goal.start(payload),
    'goal-pause': () => goal.setPhase('paused'), 'goal-resume': () => goal.resume(),
    'goal-complete': () => goal.setPhase('complete'), 'goal-clear': () => goal.clear({ interrupt: false }),
    // Older releases could leave a Camellia-authored deny list in a CLI
    // settings file, which blocks every tool regardless of the conversation's
    // permission level. Preview by default; only an explicit apply writes.
    'permission-repair': payload => repairPermissions({ dataDir, cliSettingsFile, apply: payload?.apply === true }),
  };
  return { get session() { return sessions.legacy; }, home, goal, settings, saveSettings, handlers, ensureSession, forkNative, history, sessions, workspaces,
    accountState, accountStateFor, accountPool: account, profileMode, nativeEpoch,
    accountProfileFor: id => profileFor({ id: id || account.activeId() }),
    refreshAccount: id => account.service(id || account.activeId()).refresh(),
    activeProfileSettingsFile: () => account.service().profile.settingsFile,
    subscriptionSessionTools: () => {
      try { return supportsSessionMcp(runtimes().locate('antigravity', 'subscription')); }
      catch { return false; } // Runtime preparation reports invalid paths at launch.
    },
    summaryThinkingBudget: (model, accountId) => lowestReasoningEffort(accountStateFor(accountId).models, model),
    generateTitle: ({ conversation, prompt }) => {
      const session = sessions.get({ conversationId: conversation.id });
      return session && !session.dead ? session.generateTitle?.(prompt) || '' : '';
    },
    nativeStorageDirectory(id) {
      if (sessionConnection(id) === 'api') return path.join(home, 'sessions', id, 'native');
      const accountId = loadConfig().antigravitySessionAccounts?.[id] || account.activeId();
      return profileFor({ id: accountId }).conversationsDir;
    },
    async shutdown() { await sessions.shutdown(); await account.shutdown(); } };
}

module.exports = { createAntigravity, AntigravitySession, AntigravityNativeAcp, antigravitySpawnSpec, subscriptionSpawnSpec };
