'use strict';

const fs = require('node:fs');
const path = require('node:path');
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
const { valid, fullAccess } = require('./permission-levels');
const { accountSummary, accountsFor, normalizeLabel, DEFAULT_ACCOUNT_ID } = require('./subscription-accounts');
const { getDiscussionLaunch, buildDiscussionSpec, assertDiscussionPoolAccess } = require('./discussions/native-launch');
const { locateRuntime } = require('../main/runtime-manager');
const { harnessThinkingRoute } = require('../api/harness-thinking');
const { withSessionAffinity } = require('../api/session-affinity');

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

function subscriptionSpawnSpec({ runtime, home, env, proxyUrl, model = '', effort = '', literalInput = false, discussion = false, skipPermissions = false }) {
  // Discussion/context inputs must remain text. This prevents native slash
  // expansion only; it is not a tool or extension execution policy.
  if (typeof literalInput !== 'boolean') throw new Error('Unverified Antigravity CLI literal input');
  if (discussion && !literalInput) throw new Error('Antigravity discussions require literal input');
  return { args: [path.join(__dirname, 'antigravity/cli-bridge.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')], modeEngine: 'antigravity',
    nativeSubagentEvents: !discussion, nativeChildControl: !discussion, applyThinking: false, prepareTimeout: 65000, env: {
    ...subscriptionEnvironment(env, proxyUrl), CAMELLIA_ANTIGRAVITY_CLI: JSON.stringify({ exe: runtime.file, home, model, effort,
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
      if (method === 'session/resume' && /not found|does not exist|no conversation/i.test(error.message))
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

function createAntigravity({ dataDir, cliSettingsFile, node, openLogin, loadConfig, saveConfig, getRoute, getModels, runtimes, environment = () => process.env, python = () => null, onEvent, onGoal, onAccount = () => {}, createUsageMeter = () => null, isBusy = () => false, clearCredentials, log }) {
  const sessions = new SessionPool();
  let generation = 0;
  const home = path.join(dataDir, 'antigravity');
  const history = new ClaudeHistory(path.join(dataDir, 'antigravity-history'));
  const discussionHistory = new ClaudeHistory(path.join(dataDir, 'discussions', 'transcripts', 'antigravity'));
  function settings(sessionId) {
    const value = { connection: 'api', permissionMode: 'default', thinkingBudget: '', ...loadConfig().antigravity };
    if (sessionId && sessionConnection(sessionId) !== value.connection) {
      value.connection = sessionConnection(sessionId);
      value.model = value[value.connection + 'Model'] || '';
    }
    return value;
  }
  const account = createGoogleAccount({ home, cliSettingsFile, runtime: runtimes, environment, settings, openLogin, clearCredentials,
    onChange: () => onAccount(accountState()) });
  function accountState() {
    const value = account.state();
    return { ok: true, ...value, activeId: DEFAULT_ACCOUNT_ID,
      accounts: [{ ...accountSummary('antigravity', accountsFor(loadConfig(), 'antigravity')[0], value), active: true }] };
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
    if (subscription) {
      if (discussion && (selected.subscriptionId !== DEFAULT_ACCOUNT_ID || account.state().awaitingVerification)) throw new Error('Discussion subscription account is not verified');
      requireGoogleProvider(cliSettingsFile);
      if (opts.fork) throw new Error('Google subscription sessions do not support forks. Start a new session instead.');
      // The picker lists one entry per base model; a session saved before that
      // still names a concrete effort id, which maps back onto its family.
      const accountModels = account.state().models || [];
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
      && current.opts.workspaceId === opts.workspaceId && ['cwd', 'model', 'thinkingBudget', 'permissionMode', 'connection', 'proxyUrl'].every(key => current.settings[key] === selected[key])) return current;
    const runtime = await locateRuntime(runtimes(), 'antigravity', selected.connection);
    if (!runtime) throw new Error('Prepare Antigravity in Settings → Engine Settings, then retry');
    // A configured shared interpreter takes precedence; otherwise the managed
    // SDK environment (or an explicit script path) provides the runtime.
    const sharedPython = !discussion && python() || null;
    const sessionMcp = !discussion && subscription && Boolean(opts.goalBridge);
    if (sessionMcp && !supportsSessionMcp(runtime)) throw new Error('Update Antigravity CLI to 1.5.17 or newer to use Camellia tools');
    const spec = sessionMcp ? { args: ['acp', '--stdio', ...(fullAccess('antigravity', selected.permissionMode) ? ['--dangerously-skip-permissions'] : [])],
      home, modeEngine: 'antigravity', thinkingId: 'thought_level',
      env: subscriptionEnvironment(environment(), selected.proxyUrl || await systemProxy()) }
      : discussion ? buildDiscussionSpec(discussion, runtime, selected) : subscription ? subscriptionSpawnSpec({ runtime, home, env: environment(), proxyUrl: selected.proxyUrl || await systemProxy(),
      model: selected.model, effort: selected.thinkingBudget })
      : antigravitySpawnSpec({ runtime, home, route: withSessionAffinity(getRoute(), opts.conversationId), env: environment(),
        python: sharedPython?.file ? sharedPython : null, config: readJson(path.join(home, 'settings.json'), {}), thinkingBudget: selected.thinkingBudget || '' });
    const previousClosed = current?.shutdown();
    const Session = sessionMcp ? AntigravityNativeAcp : AntigravitySession;
    const next = new Session({ name: 'Antigravity', gen: ++generation, settings: selected, opts,
      exe: discussion ? spec.exe : subscription && !sessionMcp ? node() : runtime.file, spec, spawn: discussion?.spawn || spawn, log, history: discussion ? discussionHistory : history,
      usageMeter: createUsageMeter('antigravity', { settings: selected }),
      onEvent: event => { if (sessions.get(opts) === next) onEvent({ ...event, conversationId: opts.conversationId }); },
      onSessionId: id => {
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
    // The official CLI keeps one global Google credential, so there is exactly
    // one account to report; the shape matches the multi-account engines.
    'account-state': accountState,
    'account-label': payload => {
      const config = loadConfig();
      const accounts = accountsFor(config, 'antigravity').map(item => item.id === DEFAULT_ACCOUNT_ID
        ? { ...item, label: normalizeLabel(payload?.label) } : item);
      saveConfig({ subscriptionAccounts: { ...config.subscriptionAccounts, antigravity: accounts } });
      const state = accountState();
      onAccount(state);
      return state;
    },
    'account-refresh': async () => {
      const state = await account.refresh();
      if (state.models.length && !state.signedOut && !state.signingOut && !settings().subscriptionModel) saveConfig({ antigravity: { ...loadConfig().antigravity, subscriptionModel: state.models[0].id,
        ...(settings().connection === 'subscription' ? { model: state.models[0].id } : {}) } });
      return accountState();
    },
    // Quota-only refresh so the account card can update without re-verifying models.
    'account-refresh-usage': async payload => { await account.refreshUsage({ force: payload?.force !== false }); return accountState(); },
    'sign-in': async () => {
      if (sessions.running || isBusy()) throw new Error('Stop Antigravity conversations before changing accounts');
      return { ok: true, ...await account.signIn() };
    },
    'sign-out': async () => {
      const request = account.signOut();
      if (goal.armed && sessions.legacy?.settings?.connection === 'subscription') goal.setPhase('paused');
      for (const session of sessions.sessions.values()) if (session.settings?.connection === 'subscription' && !session.dead) {
        session.cancelled = true;
        if (session.proc) stopCli(session.proc);
        session.kill();
      }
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
  };
  return { get session() { return sessions.legacy; }, home, goal, settings, saveSettings, handlers, ensureSession, forkNative, history, sessions, workspaces,
    subscriptionSessionTools: () => {
      try { return supportsSessionMcp(runtimes().locate('antigravity', 'subscription')); }
      catch { return false; } // Runtime preparation reports invalid paths at launch.
    },
    summaryThinkingBudget: model => lowestReasoningEffort(account.state().models, model),
    generateTitle: ({ conversation, prompt }) => {
      const session = sessions.get({ conversationId: conversation.id });
      return session && !session.dead ? session.generateTitle?.(prompt) || '' : '';
    },
    nativeStorageDirectory(id) {
      if (sessionConnection(id) === 'api') return path.join(home, 'sessions', id, 'native');
      const env = environment();
      const profile = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || require('node:os').homedir();
      return path.join(profile, '.gemini/antigravity-cli/conversations');
    },
    async shutdown() { await sessions.shutdown(); } };
}

module.exports = { createAntigravity, AntigravitySession, AntigravityNativeAcp, antigravitySpawnSpec, subscriptionSpawnSpec };
