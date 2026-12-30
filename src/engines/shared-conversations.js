'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { readRecoverableJson, writeJson } = require('../shared/json-store');
const { translate } = require('../shared/i18n');
const { canonicalModelId } = require('../shared/model-names');
const { shortTitle, messageTitle } = require('../shared/conversation-title');
const { validSessionId } = require('./claude-history');
const { nativeEditOptions } = require('./native-edit-boundary');
const { createSessionWorkspaces, directoryExists, relocatedWorkspaceCwd } = require('./session-workspaces');
const { ClaudeGoal, goalPrompt, verifyPrompt, verifySignal } = require('./claude-goal');
const { instructions: goalToolInstructions, validateTool, matchesUserRequest } = require('./goal-tools');
const { collector, referencedArtifacts } = require('../shared/turn-artifacts');
const { projectOutput } = require('../shared/mobile-output');
const { contextOverflow, contextTokenLimit, REQUEST_BODY_LIMIT, RECOVERY_ADVICE } = require('../shared/context-overflow');
const { resolveArtifacts } = require('../main/turn-artifacts');
const { ScheduledTasks, taskPrompt } = require('./scheduled-tasks');
const { callConversationTool } = require('./conversation-control');
const managedSubagents = require('./subagent-conversations');
const { minimumUsableContextBudget, planHistoryCompaction } = require('./compaction-plan');
const { runSummaryPipeline, DEFAULT_MAX_REQUESTS, MAX_CACHED_SUMMARIES } = require('./compaction-summary');
const { searchFilesAsync, searchContentsAsync } = require('../main/file-search-process');
const { buildHistoryIndex, searchHistory: matchHistory } = require('../main/conversation-index');
const { previewKind } = require('../main/file-preview');
const { subscriptionFailure, subscriptionRecoveryMessage, availableAccount } = require('./subscription-recovery');
const { SUBSCRIPTION_PROMPT_BYTES, assertSubscriptionPromptFits } = require('./antigravity/prompt-limit.cjs');
const { memoryInstructions } = require('./global-memory');
const { windowsExecutionInstructions } = require('./windows-execution');
const { POLICY: camelliaPolicy } = require('./camellia-policy');
const { ConversationHistory, FLAGS: HISTORY_FLAGS, contextRow: historyContextRow } = require('./conversation-history');
const { ComposerRun } = require('./composer-run');
const composerUsage = require('../shared/composer-usage');
const { snapshotForConversation, eventsForConversation, nodeForConversation } = require('./context-ledger');
const { graphForConversation } = require('./agent-context');
const { statusFor, searchFor, expandFor, retireBlock, restoreBlock, rewriteBlock } = require('./context-retrieval');
const { viewFor: memoryViewFor, compactView: compactMemoryView, resolveView: resolveMemoryView,
  statusFor: memoryStatusFor, searchFor: memorySearchFor, remember: memoryRemember } = require('./context-memory');
const { createSkillRegistry } = require('./portable-skills');
const { createReviewController } = require('./review-control');
const { createVisualizeStore } = require('./visualize-store');
const { embedWorkspaceImages, embedWorkspaceVideos, embedWorkspaceData } = require('./visualize-assets');
const { retainEvent, isStreamingToolEvent, replaceToolSnapshot } = require('./tool-history');
const { appendText } = require('../shared/file-open');
const { compactHistoryInWorker } = require('./history-compaction-worker');
const { fullAccess } = require('./permission-levels');
const { failedStatus, resolveStatus, replyState } = require('../shared/chat-status');

const ENGINES = ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'];
const SESSION_STATS_ENGINES = new Set(['dsh', 'kimi']);
// Token accounting follows the user request, not a single assistant row.
// A request can own one visible reply, later background follow-up replies and
// native child agents. Each source stays identifiable so a display can break
// the total down instead of presenting an unexplained aggregate.
const USAGE_KEYS = composerUsage.keys;
const usageTotal = usage => USAGE_KEYS.reduce((total, key) => total + (usage?.[key] || 0), 0);
// Pi was replaced by Grok. Keep its conversation records intact for export or
// manual recovery instead of treating a valid legacy record as corrupt.
const LEGACY_ENGINES = new Set(['pi']);
// Reviews target uncommitted workspace changes. A model may only start one
// when the current user message actually asks for another engine's review;
// otherwise small models fire the tool on unrelated verbs like 审查.
const reviewRequestPattern = /(?:\breview(?:ed|ing|s)?\b|\baudit(?:ed|ing|s)?\b|\bdouble[-\s]?check(?:ed|ing|s)?\b|\bchallenge\b|\bcritique\b|\bsecond[-\s]?opinion\b|审查|审核|复核|评审|校对|挑剔|唱反调|把关)/i;
const reviewRequestNegation = /(?:不要|不需要|不必|无需|不用|别|勿|禁止)[^。.!?！？\n，,；;]{0,8}(?:审查|审核|复核|评审|校对)/;
const reviewRequest = prompt => {
  const text = typeof prompt === 'string' ? prompt : '';
  return Boolean(text.trim()) && reviewRequestPattern.test(text) && !reviewRequestNegation.test(text);
};
const presentationInstructions = 'Camellia media presentation: To intentionally show an image or video in the conversation, put ![concise alt text](media-path) in the final response at the desired location. Images and videos use this same Markdown syntax; a supported video extension such as .mp4, .webm, .mov or .m4v makes the result an inline player. Use an absolute path or a workspace-relative path, wrapping paths with spaces in <...>. Only this explicit Markdown image syntax requests an inline preview. For media that is merely an output artifact, use a normal [label](path) link instead; never turn file references or media-reading tool results into inline previews automatically.\n\n';

// Store a compact citation snapshot on the assistant row. Rendering can then
// recover numbered sources even after the tool process entry is trimmed from a
// long transcript. Keys follow the renderer's normalization so a model-written
// URL with a missing scheme, case difference, fragment or tracking parameter
// still matches.
const SOURCE_TRACKING = new Set([
  'gclid', 'dclid', 'fbclid', 'msclkid', 'mc_cid', 'mc_eid', 'igshid',
  'ref', 'ref_src', 'ref_url', 'spm', 'scm', 'share_source', 'share_medium',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
]);
function sourceUrlKey(value) {
  const raw = String(value || '').trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return '';
  let url;
  try {
    if (/^https?:\/\//i.test(raw)) url = new URL(raw);
    else if (/^www\./i.test(raw)) url = new URL('https://' + raw);
    else if (/^[a-z][a-z\d+.-]*:/i.test(raw)) return '';
    else url = new URL('https://' + raw);
  } catch { return ''; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
  url.protocol = 'https:';
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  for (const name of [...url.searchParams.keys()]) {
    if (SOURCE_TRACKING.has(name.toLowerCase())) url.searchParams.delete(name);
  }
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}
function sourceSnapshot(process) {
  const sources = [];
  const seen = new Set();
  for (const entry of Array.isArray(process) ? process : []) {
    if (entry?.type !== 'tool' || entry.title !== 'camellia_web_search') continue;
    let output;
    try {
      output = entry.text;
      for (let depth = 0; depth < 8; depth += 1) {
        if (typeof output === 'string') { output = JSON.parse(output); continue; }
        if (Array.isArray(output?.content)) {
          output = output.content.filter(item => item && (item.type === 'text' || item.type === undefined)
            && typeof item.text === 'string').map(item => item.text).join('\n');
          continue;
        }
        break;
      }
    }
    catch { continue; }
    if (!output || output.ok === false || !Array.isArray(output.results)) continue;
    for (const row of output.results) {
      if (!row || typeof row.url !== 'string' || typeof row.title !== 'string') continue;
      const key = sourceUrlKey(row.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      let site = '';
      try { site = new URL(key).hostname; } catch {}
      sources.push({
        index: sources.length + 1,
        title: String(row.title).slice(0, 2048),
        url: String(row.url),
        key,
        site,
        summary: typeof row.summary === 'string' ? row.summary.slice(0, 4000) : '',
        date: typeof row.date === 'string' ? row.date.slice(0, 80) : '',
      });
    }
  }
  return sources;
}

// History hits are prepended to the filesystem reply, each labelled with the
// conversation that produced it, so the user recognizes where the file came
// from instead of only seeing a path.
function historyLine(history, fallback, language) {
  const zh = String(language || '').startsWith('zh');
  // A bare /find has no words to echo, so it reports the most recent files
  // instead of an empty "nothing matched".
  if (!fallback && history.length) {
    const lines = [zh ? '最近编辑或生成的文件（最新的在前）：' : 'Files edited or produced most recently (newest first):', ''];
    for (const entry of history) lines.push('- `' + entry.path + '`' + (entry.titles?.length ? ' — ' + entry.titles[0] : '') + (entry.exists === false ? (zh ? '（已不存在）' : ' (missing)') : ''));
    return lines.join('\n');
  }
  if (!fallback && !history.length) {
    return zh ? '还没有记录到任何由会话生成的文件。可以直接描述你要找的文件。'
      : 'No files from earlier conversations are recorded yet. Describe the file you are looking for.';
  }
  if (!history.length) return fallback;
  const header = zh
    ? '这些文件由已有会话编辑或生成（按相关度排序）：'
    : 'These files were edited or produced by earlier conversations (most relevant first):';
  const lines = [header, ''];
  for (const entry of history) {
    lines.push('- `' + entry.path + '`' + (entry.titles?.length ? ' — ' + entry.titles[0] : ''));
  }
  lines.push('', zh ? '以下为文件系统中的其他匹配：' : 'Other matches found on disk:', '', fallback);
  return lines.join('\n');
}

// Last-resort caps when neither the conversation nor the router catalog knows
// the model's window; mirrors the composer's defaults.
const ENGINE_CTX_DEFAULTS = { claude: 200000, codex: 272000, dsh: 131072, kimi: 131072, antigravity: 1048576, grok: 500000 };
// Codex's app-server rejects a turn whose total input text exceeds
// MAX_USER_INPUT_TEXT_CHARS (1 << 20 in codex-protocol) no matter how large the
// selected model's window is, so a replayed history has to stay under it.
const ENGINE_INPUT_CHAR_LIMITS = { codex: 1 << 20 };
// Leave room for the request framing and the user message appended to the replay.
const INPUT_CHAR_HEADROOM = 0.9;
// A parked native session whose provider prompt cache has almost certainly
// gone cold is not resumed: it is retired and the binding starts fresh.
const MODEL_SESSION_TTL_MS = 30 * 60 * 1000;
// A parked session is kept for at most this many switches per engine; older
// ones are retired so the parking lot stays bounded.
const MODEL_SESSION_LIMIT = 4;
// Turns shorter than this are replayed verbatim instead of paying for a
// summary; below the threshold a bridge would cost more than it saves.
const BRIDGE_MIN_CHARS = 4000;
const BRIDGE_MAX_CHARS = 6000;
const conversationSettings = value => ({ ...Object.fromEntries(['connection', 'permissionMode', 'thinkingBudget', 'contextWindow', 'fastMode']
  .filter(key => value[key] !== undefined).map(key => [key, value[key]])),
  ...(value.connection === 'subscription' ? { subscriptionModel: value.model } : {}) });
// Parked model sessions expire and are capped per engine. Both are exposed as
// settings; the defaults keep a session for half an hour and four bindings.
const clampNumber = (value, min, max, fallback) => Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
const preferences = config => ({ mode: config.conversations?.mode === 'markdown' ? 'markdown' : 'direct',
  warnOnSwitch: config.conversations?.warnOnSwitch === true, showOrigin: config.conversations?.showOrigin === true,
  sessionTtlMinutes: clampNumber(config.conversations?.sessionTtlMinutes, 1, 1440, MODEL_SESSION_TTL_MS / 60000),
  sessionLimit: clampNumber(config.conversations?.sessionLimit, 1, 20, MODEL_SESSION_LIMIT) });
const textOf = content => typeof content === 'string' ? content : (content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
const legacyRecoveryError = row => row.role === 'assistant' && !row.runResult && /^Context recovery failed: /u.test(String(row.text || ''));
const contextRow = row => !legacyRecoveryError(row) && historyContextRow(row);
// A native engine can lose the session it recorded for a conversation: Codex
// refuses to resume a thread whose rollout file was removed or never persisted.
// The logical transcript is unaffected, so the turn is revised or continued
// from the stored history instead of failing. Engines with their own wording
// can override the matcher with a `staleNativeError` driver hook.
const staleNativeSession = /no rollout found|rollout file missing|rollout not found/i;
const revisionNotice = { role: 'notice', text: 'This user message restarts the last turn. Its previous reply and tool history have been discarded. Files and external state were not rolled back; inspect their current state as needed. Follow the request below.' };
// A large history may need many healthy summary requests. Bound a stalled
// request by inactivity, not its total duration, so active reasoning can
// continue while the whole compaction remains bounded separately.
const ENGINE_SUMMARY_TIMEOUT_MS = 2 * 60 * 1000;
const NATIVE_COMPACTION_RETRY_MS = 250;
const ROUTER_SUMMARY_IDLE_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_COMPACTION_MS = 30 * 60 * 1000;
const MANUAL_COMPACTION_ATTEMPT_MS = 5 * 60 * 1000;
// Provider requests can take longer to prefill than their socket timeout
// allows. Compact large live contexts before that happens, and compact a cold
// replay much earlier when switching models or recovering a missing native
// session would otherwise resend the whole transcript.
const PRE_SEND_COMPACTION_RATIO = 0.7;
// A heuristic backoff halves on every failed native compaction. Repeated
// transport failures used to drive a 1M-token route down to a few thousand
// tokens, after which every continuation was "too large" even though the
// provider never reported a small window. Keep the recovery floor useful while
// still honouring explicit provider limits.
const MIN_BACKOFF_RATIO = 0.05;
const COLD_REPLAY_COMPACTION_TOKENS = 350000;
const CONVERSATION_HANDOFF_INLINE_CHARS = 48000;
const CONVERSATION_HANDOFF_PREVIEW_CHARS = 24000;
// Steering adds another user message inside the same native turn. An edit can
// fork at that turn's saved boundary, then replay only the records preceding
// the edited instruction within this turn. Never reuse an older turn's anchor
// across an intervening ordinary user message.
function nativeEditCheckpoint(segment, edit, engine) {
  const saved = segment?.editCheckpoint;
  if (!saved || !Number.isSafeInteger(saved.userSeq)) return null;
  const nativeBoundary = nativeEditOptions(engine, saved.nativeBoundary);
  if (!saved.lastTurnId && !nativeBoundary) return null;
  if (!nativeBoundary && engine !== 'codex') return null;
  const sameMessage = saved.userSeq === edit.row.seq;
  if (nativeBoundary) return sameMessage ? { nativeBoundary } : null;
  if (!sameMessage && (!edit.row.steered || saved.userSeq >= edit.row.seq
      || !edit.prior.some(row => row.role === 'user' && row.seq === saved.userSeq)
      || edit.prior.some(row => row.role === 'user' && !row.steered && row.seq > saved.userSeq))) return null;
  const replayFromSeq = saved.replayFromSeq ?? (sameMessage ? undefined : saved.userSeq);
  if (replayFromSeq !== undefined && (!Number.isSafeInteger(replayFromSeq) || replayFromSeq > saved.userSeq
      || !edit.prior.some(row => row.role === 'user' && row.seq === replayFromSeq))) return null;
  return { lastTurnId: saved.lastTurnId, replayFromSeq };
}
const recoveryAdvice = RECOVERY_ADVICE;
const subscriptionRecoveryInstruction = 'Continue the unfinished user request after a subscription account switch. Do not repeat completed actions. Files and external effects have not been rolled back; inspect current state before retrying uncertain actions.';
const storageFailure = error => Boolean(error?.persistence || ['ENOSPC', 'EIO', 'EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(error?.code)
  || error?.cause && storageFailure(error.cause));
const retryNativeCompaction = (error, engine) => !storageFailure(error)
  && !subscriptionFailure({ is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, engine)
  && !/\b403\b|context compaction timed out/i.test(error.message)
  && (/^(?:ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ETIMEDOUT)$/.test(error.code || '')
    || /\b50[234]\b|(?:provider|service|network) (?:is )?(?:temporarily )?unavailable|fetch failed|socket hang up|connection (?:reset|closed|refused)|TLS handshake.*EOF|websocket.*(?:closed|disconnect)/i.test(error.message));
const reportedNativeWindow = segment => [segment?.contextUsage?.cap, segment?.nativeContextWindow]
  .find(cap => Number.isFinite(cap) && cap > 0);
const recordNativeCompaction = (segment, selection) => {
  if (!segment) return;
  const cap = reportedNativeWindow(segment);
  if (cap) segment.nativeContextWindow = cap;
  if (selection?.activeId) segment.nativeCompactionSelection = { activeId: selection.activeId,
    selectionRevision: selection.selectionRevision, runtimeId: selection.runtimeId };
  delete segment.contextUsage;
};
const summaryFallbackAllowed = (error, engine) => !storageFailure(error)
  && !subscriptionFailure({ is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, engine) && !/\b403\b/.test(error.message)
  && (error.overflow || error.emptySummary
  || error.name === 'TimeoutError' || /(?:summary|summarizer|compaction|compacted context|budget).*(?:too large|too deep|empty|limit reached|budget exhausted|does not fit|timed out|timeout|shortening attempts|split the history)/i.test(error.message));
// Compaction failures already carry the advice, so appending it again at the
// recovery boundary printed the same paragraph twice in the transcript.
const withRecoveryAdvice = message => String(message).includes(recoveryAdvice) ? String(message) : String(message) + '\n' + recoveryAdvice;
const inputCharLimit = engine => ENGINE_INPUT_CHAR_LIMITS[engine] || 0;
const subscriptionByteLimited = (engine, settings) => engine === 'antigravity' && settings?.connection === 'subscription';
const inputBytes = text => Buffer.byteLength(text, 'utf8');
const overInputLimit = (engine, prompt, settings) =>
  (inputCharLimit(engine) > 0 && prompt.length > inputCharLimit(engine) * INPUT_CHAR_HEADROOM)
  || (subscriptionByteLimited(engine, settings) && inputBytes(prompt) > SUBSCRIPTION_PROMPT_BYTES);
const imageInputTokens = attachments => (attachments || []).filter(item => item.isImage === true
  || /^image\//i.test(item.mimeType || item.mime || '')).length * 4096;
const contextTokens = text => {
  const value = String(text || '');
  const dense = (value.match(/[^\x00-\x7f]/gu) || []).length;
  return (value.length - dense) / 3 + dense;
};
const reportedContextLimit = text => {
  const value = String(text);
  const reported = contextTokenLimit(value);
  if (reported) return reported.tokens;
  // Codex's app-server reports an input character cap instead of a token limit;
  // the shared estimate is deliberately three characters per token.
  const chars = value.match(/exceeds the maximum length of\s*([\d,]+)\s*characters/i);
  const limit = Number(chars?.[1]?.replaceAll(',', ''));
  const tokens = chars ? Math.floor(limit / 3) : NaN;
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
};
const requestBodyLimit = error => Boolean(REQUEST_BODY_LIMIT.test(String(error?.message || error || ''))
  || REQUEST_BODY_LIMIT.test(String(error?.codexErrorInfo?.httpConnectionFailed?.message || ''))
  || Number(error?.codexErrorInfo?.httpConnectionFailed?.httpStatusCode
    || error?.codexErrorInfo?.httpConnectionFailed?.http_status_code) === 413);
// A 413 is not a token overflow. Continuing through a fresh portable summary
// would still replay the same oversized history (often images embedded in tool
// results), so use the local Markdown handoff instead. The native session stays
// bound: its token window is still healthy and a later short turn can reuse it.
const contextBodyLimit = event => Boolean(event?.is_error) && requestBodyLimit({ message: event?.result,
  codexErrorInfo: event?.codexErrorInfo });

// The logical ID belongs to Camellia. Native IDs and synchronization cursors
// are private to each engine. Original native histories are never rewritten.
class SharedConversations {
  constructor({ dir, skillsDir, portableSkills = false, visualize = true, computerUse = null, loadConfig, saveConfig, drivers, onEvent = () => {}, onGoal = () => {}, onStatus = () => {}, prepare = async () => {}, assertAvailable = () => {}, generateTitle = async () => '', summarize, log = () => {}, modelContextWindow = () => undefined, contextRoute = () => '', contextCapacity, conversationModels = () => [], createGoalBridge, webTools, activateSkillInstallation, deactivateSkillInstallation, saveOverflowText, stopTimeoutMs = 12000 }) {
    Object.assign(this, { dir, loadConfig, saveConfig, drivers, onEvent, onStatus, prepare, assertAvailable, generateTitle, summarize, log, modelContextWindow, contextRoute, contextCapacity, conversationModels, activateSkillInstallation, deactivateSkillInstallation, saveOverflowText });
    this.runtimeId = randomUUID();
    // Pools own native-session lifetimes. This routing index must not keep a
    // released engine (and its last tool buffers) alive after idle teardown.
    this.subagentSessions = new Map();
    fs.mkdirSync(dir, { recursive: true });
    this.items = new Map(); this.legacyConversations = new Map(); this.active = new Map(); this.facades = new Map(); this.switching = new Map(); this.goals = new Map(); this.recovering = new Map(); this.sequence = 0; this.clock = 0;
    this.codexLinkIndex = new Map(); this.codexLinkConflicts = new Set();
    this.pendingSaves = new Map();
    this.findControllers = new Map();
    this.stopping = new Map(); this.deleting = new Set(); this.stopTimeoutMs = stopTimeoutMs;
    this.titleRequests = new Set(); this.titleFollowUps = new Map();
    this.onGoal = onGoal;
    this.createGoalBridge = createGoalBridge;
    this.webTools = webTools;
    this.computerUse = computerUse;
    this.goalBridges = new Map();
    this.controlStarts = new Map();
    this.backgroundWork = new Map();
    this.backgroundStops = new Map();
    this.recoveryWarnings = [];
    this.portableSkills = portableSkills;
    this.skills = createSkillRegistry({ root: skillsDir || path.join(dir, 'skills') });
    this.reviews = createReviewController({ manager: this, dir: path.join(dir, 'reviews'), skills: this.skills, log });
    this.visualizeEnabled = visualize !== false;
    this.visualize = createVisualizeStore({ dir: path.join(dir, 'visualize'), log });
    const onLoadError = error => this.recordLoadError(error);
    this.initialLoad = true;
    this.tasks = new ScheduledTasks({ file: path.join(dir, 'tasks', 'state.json'), log,
      onLoadError,
      busy: task => this.taskWaitReason(task.sessionId),
      interrupt: task => {
        const active = this.active.get(task.sessionId), recovery = this.recovering.get(task.sessionId);
        const owner = recovery || active;
        if (owner?.scheduledTaskId === task.id)
          return this.cancel({ sessionId: task.sessionId, runId: owner.facade.gen, scheduledTaskId: task.id });
        if (this.switching.get(task.sessionId)?.scheduledTaskId === task.id)
          return this.cancel({ sessionId: task.sessionId, scheduledTaskId: task.id });
      },
      run: async task => {
        const conversation = this.get(task.sessionId);
        if (this.loadConfig().sharedMeta?.archived?.[task.sessionId]) throw new Error('Conversation is archived; restore it before resuming monitoring');
        if (conversation.currentEngine !== task.engine) throw new Error('Conversation engine changed; create a new task for this engine');
        this.assertTaskEngine(task.engine, task.sessionId);
        const run = await this.send(task.engine, { sessionId: task.sessionId, prompt: taskPrompt(task), displayText: 'Scheduled check · ' + task.instruction }, { scheduledTaskId: task.id });
        return run.done;
      },
      onChange: task => this.onEvent({ type: 'conversation:task', session_id: task.sessionId, engine: task.engine, task }),
    });
    this.historyStore = new ConversationHistory(dir, { onCacheError: error => this.log('History index: ' + error.message) });
    for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.json'))) {
      let item;
      try { item = readRecoverableJson(path.join(dir, name), null, onLoadError, value => value === null
        || validSessionId(value?.id) && name === value.id + '.json'
          && (ENGINES.includes(value.origin) || LEGACY_ENGINES.has(value.origin))); }
      catch (error) { onLoadError(error); continue; }
      if (!item) continue;
      if (LEGACY_ENGINES.has(item.origin)) { this.legacyConversations.set(item.id, item); continue; }
      try {
        let changed = false;
        // A record saved by an older build predates the explicit reply status.
        // Keep a recovered error visible until a later successful turn clears it.
        item.status = resolveStatus(item.status);
        if (!item.status && item.interrupted && item.pending == null) {
          item.status = { ...failedStatus('', item.currentEngine), at: item.updatedAt || 0 };
          changed = true;
        }
        for (const entry of item.controlSends || []) {
          if (!['starting', 'running'].includes(entry.state)) continue;
          entry.state = 'interrupted'; entry.error = 'Application restarted before this request completed';
          item.interrupted = true;
          item.status = { ...failedStatus(entry.error, item.currentEngine), at: item.updatedAt || 0 };
          changed = true;
        }
        if (item.pending) { item.interrupted = true; item.pending = null; changed = true; }
        if (changed) writeJson(this.file(item.id), item);
        const history = this.historyInfo(item);
        // A repaired or restored history can end on a fractional boundary.
        // Keep later appends on integer sequence numbers.
        item.seq = Math.max(Math.ceil(history.maxSeq), item.seq || 0);
      } catch (error) { onLoadError(error); continue; }
      this.clock = Math.max(this.clock, item.updatedAt || 0);
      this.items.set(item.id, item);
    }
    this.initialLoad = false;
    this.rebuildCodexLinkIndex();
    this.history = {
      list: async () => [...this.items.values()].filter(c => !c.internal).map(c => ({ id: c.id, file: this.file(c.id), mtimeMs: c.updatedAt })),
      find: id => this.items.has(id) ? this.file(id) : null,
      head: file => this.head(path.basename(file, '.json')),
      readHead: async file => this.head(path.basename(file, '.json')),
      remove: id => this.purge(id),
      transcript: async id => ({ messages: this.messages(this.get(id)), cwd: this.get(id).cwd, truncated: false }),
    };
    this.directoryListings = new Map();
    this.workspaces = createSessionWorkspaces({ history: this.history, loadConfig, saveConfig, metaKey: 'sharedMeta', settingsKey: 'sharedChat',
      standaloneCwd: () => path.join(dir, 'workspace'), fixedCwd: true,
      getSession: () => null, onDetach: id => {
        for (const goal of this.goals.values()) goal.detachWorkspace(id);
        for (const c of this.items.values()) if (c.workspaceId === id) { c.workspaceId = null; this.save(c); }
      } });
    // The remote gateway advertises SSH workspace creation only when the
    // desktop process carries the SSH engines and their validation path.
    this.sshWorkspaces = true;
    // Workspace metadata is saved first during relocation. Recover the new
    // paths even if a previous run stopped before saving every conversation.
    const savedCwds = this.workspaces.sessionMeta().sessionCwd;
    for (const c of this.items.values()) if (savedCwds[c.id] && savedCwds[c.id] !== c.cwd) {
      c.cwd = savedCwds[c.id]; this.save(c);
    }
    // Goals are persisted beside their conversation, and never resume on load.
    for (const c of this.items.values()) this.goalFor(c.id);
    try {
      const oldGoal = readRecoverableJson(path.join(dir, 'goal-state'), null, onLoadError);
      if (oldGoal?.sessionId && this.items.has(oldGoal.sessionId)) {
        const goal = this.goalFor(oldGoal.sessionId);
        if (!goal.goal) { writeJson(goal.file(), oldGoal); goal.load(); }
        fs.unlinkSync(path.join(dir, 'goal-state'));
      }
    } catch (error) { onLoadError(error); }
  }
  recordLoadError(error) {
    this.recoveryWarnings.push({ error: error.message, backupFile: error.backupFile });
    this.log('Saved data recovery: ' + error.message);
    // A history file or its index can be unreadable while the conversation
    // record itself is intact. Mark the affected records so Home shows that
    // data needs attention instead of presenting them as idle.
    if (this.initialLoad && this.items?.size) {
      const message = 'Saved conversation data could not be read: ' + error.message;
      for (const conversation of this.items.values()) {
        if (replyState(conversation.status) === 'failed') continue;
        conversation.status = failedStatus(message, conversation.currentEngine);
        try { this.save(conversation); } catch (failure) { this.log('Status save failed: ' + failure.message); }
      }
    }
  }
  goalFor(id) {
    this.get(id);
    if (this.goals.has(id)) return this.goals.get(id);
    const goal = new ClaudeGoal({ file: () => path.join(this.dir, 'goals', id + '.json'),
      getSession: () => this.facades.get(id),
      isBusy: () => {
        const engine = goal.goal?.engine || this.get(id).currentEngine;
        return Boolean(this.drivers[engine]?.sessions?.get?.({ conversationId: id })?.running);
      },
      ensureSession: opts => {
        const c = this.get(id), engine = goal.goal.engine || c.currentEngine;
        const facade = { gen: ++this.sequence, sessionId: id, opts: { workspaceId: c.workspaceId }, running: false,
          interrupt: () => {
            const recovery = this.recovering.get(id);
            if (recovery?.facade === facade) recovery.cancelled = true;
            const switching = this.switching.get(id);
            if (switching && this.facades.get(id) === facade) { switching.cancelled = true; switching.session?.interrupt(); switching.abort?.abort(); }
            const active = this.active.get(id);
            if (!active || active.facade !== facade && !switching) return;
            active.cancelled = true; active.session?.interrupt();
          },
          sendUserMessage: (prompt, instruction) => {
            const native = this.drivers[engine]?.sessions?.get?.({ conversationId: id });
            const busy = () => {
              const error = new Error('Wait for this conversation to finish or stop it first.');
              error.code = 'session-busy';
              return error;
            };
            if (native?.running) {
              if (instruction) throw busy();
              return false;
            }
            const objective = goal.goal.objective;
            const displayPrompt = goal.goal.roundsStarted === 1 ? objective : 'Continue working toward the goal: ' + objective;
            facade.running = true;
            const operation = this.send(engine, { ...opts, prompt: displayPrompt, ...instruction, sessionId: id }, {
              facade, promptSuffix: instruction ? prompt + '\n\nCurrent user instruction:\n\n' + instruction.prompt : prompt,
              goalUserPrompt: instruction?.prompt,
            });
            const failed = error => {
              if (this.active.get(id)?.facade !== facade) facade.running = false;
              if (!goal.armed || goal.ownedSession() !== facade) return;
              if (error.code === 'session-busy' || /Wait for (?:this conversation|the response)/.test(error.message)) goal.retryBusy();
              else goal.block('session-unavailable', error.message);
            };
            if (instruction) return operation.catch(error => { failed(error); throw error; });
            operation.catch(failed);
            return true;
          } };
        this.facades.set(id, facade);
        return facade;
      }, resolveWorkspace: payload => payload.workspaceId || this.get(id).workspaceId || null,
      verifyCompletion: (claim, options) => this.verifyCompletion(id, claim, options),
      onLoadError: error => this.recordLoadError(error),
      onChange: (value, error) => {
        this.onGoal({ sessionId: id, goal: value, ...(error ? { error } : {}) });
        if (error) this.onStatus({ sessionId: id, text: error });
        this.publishActivity(id);
      }, log: this.log });
    goal.load(); this.goals.set(id, goal); return goal;
  }
  workInProgress(id) { return this.controlStarts.has(id) || this.active.has(id) || this.switching.has(id) || this.recovering.has(id) || Boolean(this.goals.get(id)?.armed); }
  busy(id) { return this.workInProgress(id) || this.stopping.has(id) || this.deleting.has(id); }
  taskWaitReason(id) {
    if (this.goals.get(id)?.armed) return 'goal';
    if (this.switching.has(id) || this.recovering.has(id)) return 'compaction';
    return this.busy(id) ? 'conversation' : null;
  }
  isBusy(engine) { return [...this.items.values()].some(c => (!engine || c.currentEngine === engine || this.active.get(c.id)?.engine === engine || this.switching.get(c.id)?.target === engine) && this.busy(c.id)); }
  // Several subscription accounts share an engine. A turn belongs to the
  // account it selected, so account maintenance only waits for work that uses
  // that account rather than for every conversation on the engine.
  isBusyWithAccount(engine, accountId) {
    return [...this.items.values()].some(c => {
      if (!this.busy(c.id)) return false;
      const active = this.active.get(c.id), recovering = this.recovering.get(c.id), switching = this.switching.get(c.id);
      if ((active?.engine || recovering?.engine || switching?.target || c.currentEngine) !== engine) return false;
      const settings = active?.subscriptionSettings || active?.settings || recovering?.subscriptionSettings || recovering?.settings;
      return settings ? settings.connection === 'subscription' && settings.subscriptionId === accountId
        : this.settings(engine, c.id).connection === 'subscription' && this.settings(engine, c.id).subscriptionId === accountId;
    });
  }
  activity(id) {
    const a = this.active.get(id);
    if (a?.permissions.size) return [...a.permissions.values()].some(event => !event.questions?.length) ? 'permission' : 'question';
    return this.busy(id) ? 'running' : null;
  }
  backgroundStatus(id) {
    const registered = this.backgroundWork.get(id);
    if (!registered) return null;
    // Process replacement can suppress its predecessor's final empty event.
    // Never present that disconnected process's last snapshot as live work.
    for (const [engine, group] of registered) {
      const pool = this.drivers[engine]?.sessions;
      if (group.session.dead || typeof pool?.get === 'function' && pool.get({ conversationId: id }) !== group.session)
        registered.delete(engine);
    }
    if (!registered.size) { this.backgroundWork.delete(id); return null; }
    const groups = [...registered.values()];
    const tasks = groups.flatMap(group => group.tasks.map(task => ({ ...task, engine: group.engine, runId: group.session.gen,
      canStop: task.canStop && !group.session.dead })));
    return tasks.length ? { engine: groups[0].engine, tasks } : null;
  }

  async stopBackgroundWork({ sessionId, tasks } = {}) {
    this.get(sessionId);
    if (!Array.isArray(tasks) || !tasks.length || tasks.length > 600
        || tasks.some(task => typeof task?.id !== 'string' || !task.id || !ENGINES.includes(task.engine) || !Number.isSafeInteger(task.runId)))
      throw new Error('Choose the background tasks to stop');
    if (this.backgroundStops.has(sessionId)) return this.backgroundStops.get(sessionId);
    const targets = new Map();
    for (const task of tasks) {
      const group = this.backgroundWork.get(sessionId)?.get(task.engine);
      if (!group?.tasks.some(row => row.id === task.id)) continue; // Already ended.
      const current = this.drivers[task.engine]?.sessions?.get?.({ conversationId: sessionId });
      if (group.session.gen !== task.runId || current && current !== group.session)
        throw new Error('Background tasks changed. Refresh the conversation and retry.');
      if (group.session.dead || !group.tasks.find(row => row.id === task.id)?.canStop || !group.session.stopBackgroundTasks)
        throw new Error('Background task control is unavailable. Update the engine and retry.');
      if (!targets.has(group.session)) targets.set(group.session, []);
      targets.get(group.session).push(task.id);
    }
    const stop = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([...targets].map(async ([session, ids]) => {
        await session.stopBackgroundTasks(ids);
        // A stop can target an already-ended task whose notification was lost.
        // Verify through a native read while the ordinary stop deadline runs.
        if (session.backgroundMonitor) void session.backgroundMonitor.check().catch(error => this.log('Background task check failed: ' + error.message));
      }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      const pending = () => tasks.some(task => {
        const group = this.backgroundWork.get(sessionId)?.get(task.engine);
        return group?.session.gen === task.runId && group.tasks.some(row => row.id === task.id);
      });
      const deadline = Date.now() + this.stopTimeoutMs;
      while (pending() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
      if (pending()) throw new Error('Background tasks have not confirmed they stopped. Retry or check their progress.');
      return { ok: true };
    }).finally(() => { if (this.backgroundStops.get(sessionId) === stop) this.backgroundStops.delete(sessionId); });
    this.backgroundStops.set(sessionId, stop);
    return stop;
  }
  publishActivity(id) {
    const c = this.get(id);
    const engine = this.active.get(id)?.engine || this.recovering.get(id)?.engine || c.currentEngine;
    this.drivers[engine]?.sessions?.touch({ conversationId: id });
    this.onEvent({ type: 'conversation:activity', session_id: id, engine: c.currentEngine, activity: this.activity(id), backgroundWork: this.backgroundStatus(id) });
    this.remoteQueue?.schedule(id);
    managedSubagents.notify(this, id);
  }
  pauseGoals() { for (const goal of this.goals.values()) { if (goal.armed) goal.setPhase('paused'); else goal.cancelTimer(); } }

  closeGoalTools() {
    void this.computerUse?.close();
    managedSubagents.flush(this);
    for (const controller of this.findControllers.values()) controller.abort();
    this.findControllers.clear();
    this.flushPendingSaves();
    this.historyStore.close();
    this.remoteQueue?.close();
    this.tasks.close();
    this.goalToolsClosed = true;
    for (const active of this.active.values()) for (const abort of active.webCalls || []) abort.abort();
    for (const [id, reservation] of this.controlStarts) {
      reservation.cancelled = true;
      void this.cancel({ sessionId: id }).catch(error => this.log(error.message));
    }
    for (const bridge of this.goalBridges.values()) bridge.close();
    this.goalBridges.clear();
  }

  // Read-only file and web tools are asynchronous; the bridge awaits them.
  async callWebTool(name, args, active, { signal } = {}) {
    const abort = new AbortController();
    (active.webCalls ||= new Set()).add(abort);
    try {
      if (!this.webTools?.enabled()) throw new Error('DeepSeek web tools are disabled in Model Settings');
      return await this.webTools.call(name, args, { signal: signal ? AbortSignal.any([signal, abort.signal]) : abort.signal });
    } catch (error) { return { ok: false, error: error.message,
      ...(['deepseek', 'local'].includes(error.provider) ? { provider: error.provider, operation: error.operation, url: error.url,
        status: error.status, code: error.code, retryable: error.retryable, api_url: error.api_url,
        response_headers: error.response_headers, download_url: error.download_url,
        fallback_from: error.fallback_from, fallback_reason: error.fallback_reason, deepseek_error: error.deepseek_error } : {}) }; }
    finally { active.webCalls.delete(abort); }
  }

  setPortableSkills(enabled) {
    this.portableSkills = enabled === true;
  }

  dynamicGoalTools(c = null) {
    if (c?.controlReviewId) return require('./review-tools').tools;
    const reviewTools = this.portableSkills && c && !c.controlParentId
      ? require('./review-agent-tools') : null;
    const agentReviews = Boolean(reviewTools && this.reviews.settings(c.id).allowAgentReviews);
    const visualizeTools = this.visualizeEnabled && c && !c.controlParentId
      ? require('./visualize-tools') : null;
    const computerUseTools = this.computerUse && this.loadConfig().computerUse?.enabled === true && c && !c.controlParentId
      ? this.computerUse.tools : [];
    return [
      ...(this.portableSkills ? require('./skill-tools').tools : []),
      ...(agentReviews ? reviewTools.tools : reviewTools ? [reviewTools.startTool] : []),
      ...(visualizeTools ? visualizeTools.tools : []),
      ...computerUseTools,
    ];
  }

  dynamicGoalInstructions(c = null) {
    if (c?.controlReviewId) return require('./review-tools').instructions;
    const reviewTools = this.portableSkills && c && !c.controlParentId
      ? require('./review-agent-tools') : null;
    const agentReviews = Boolean(reviewTools && this.reviews.settings(c.id).allowAgentReviews);
    const visualizeTools = this.visualizeEnabled && c && !c.controlParentId
      ? require('./visualize-tools') : null;
    const computerUseInstructions = this.computerUse && this.loadConfig().computerUse?.enabled === true && c && !c.controlParentId
      ? [this.computerUse.instructions] : [];
    return [
      ...(this.portableSkills ? [require('./skill-tools').instructions] : []),
      ...(agentReviews ? [reviewTools.instructions] : reviewTools ? [reviewTools.consentInstructions] : []),
      ...(visualizeTools ? [visualizeTools.instructions] : []),
      ...computerUseInstructions,
    ].join('\n');
  }

  toolInstructions(c = null) {
    return camelliaPolicy + '\n\n' + presentationInstructions + windowsExecutionInstructions()
      + 'If a required Camellia tool is not directly exposed, load or discover it through this engine\'s native tool mechanism.'
      + ' Do not assume it is unavailable, and never substitute a native goal, todo list or schedule for a failed Camellia operation.\n'
      + goalToolInstructions + this.dynamicGoalInstructions(c)
      + (this.webTools?.enabled() ? '\n' + require('./web-tools').instructions : '');
  }

  callGoalTool(id, name, args, options) {
    try {
      const active = this.active.get(id);
      validateTool(name, args, this.dynamicGoalTools(active?.c));
      if (this.goalToolsClosed || !active || active.internal || active.goalToolsDisabled || active.cancelled || active.finished || active.steering || active.compactRequested || active.goalRunToken !== args.run_token)
        throw new Error('This goal tool request does not belong to the current user turn');
      if (active.c.controlReviewId && name !== 'camellia_review_report')
        throw new Error('Reviewers may use host read-only tools and camellia_review_report only');
      if (name.startsWith('camellia_web_')) return this.callWebTool(name, args, active, options);
      if (name.startsWith('camellia_conversation_')) return callConversationTool(this, id, name, args, active);
      if (name.startsWith('camellia_context_')) return this.callContextTool(id, name, args);
      if (name.startsWith('camellia_memory_')) return this.callMemoryTool(id, name, args, active);
      if (name.startsWith('camellia_skill_')) return this.callSkillTool(name, args);
      if (name === 'camellia_visualize') return this.callVisualizeTool(id, args, active);
      if (name.startsWith('camellia_computer_use_')) return this.callComputerUseTool(name, args, active);
      if (name.startsWith('camellia_review_') && name !== 'camellia_review_report')
        return this.callReviewTool(id, name, args, active);
      if (name === 'camellia_review_report') return this.reviews.report(id, args);
      // File search is read-only and bounded, so children and scheduled checks
      // may use it to locate their own inputs.
      if (name === 'camellia_find_files') return this.callFindTool(id, args, active);
      if (active.c.controlParentId && !['camellia_get_goal', 'camellia_task_list'].includes(name)) throw new Error('Tool-created children cannot create or modify goals or scheduled tasks');
      if (name.startsWith('camellia_task_')) return this.callTaskTool(id, name, args, active);
      if (active.scheduledTaskId && name !== 'camellia_get_goal') throw new Error('Scheduled checks cannot start or change goals');
      const driver = this.goalFor(id);
      if (name === 'camellia_get_goal') return { ok: true, goal: driver.view() };
      if (name === 'camellia_create_goal') {
        if (active.goalContinuation && !active.goalUserPrompt) throw new Error('An automatic Goal continuation cannot authorize a new goal');
        const quote = args.user_request.trim();
        if (!matchesUserRequest(active.goalUserPrompt ?? active.prompt, quote)) throw new Error('user_request must quote the current user message. Interpret Goal intent from context; no fixed command format is required');
        if (active.createdGoal === driver.goal && driver.armed && driver.goal?.objective === args.objective.trim() && (driver.goal.criterion || '') === (args.criterion || '').trim()) return { ok: true, goal: driver.view() };
        if (active.createdGoal) throw new Error('This turn already created a goal');
        active.facade.interrupt ||= () => { void this.cancel({ sessionId: id, runId: active.facade.gen }); };
        const result = driver.start({ objective: args.objective, criterion: args.criterion, sessionId: id, workspaceId: active.c.workspaceId, engine: active.engine }, { adoptSession: active.facade });
        if (result.ok) {
          active.createdGoal = driver.goal;
          result.goal = driver.view();
        }
        return result;
      }
      if (args.action) {
        if (active.goalContinuation && !active.goalUserPrompt) throw new Error('An automatic Goal continuation cannot authorize a goal control action');
        if (!matchesUserRequest(active.goalUserPrompt ?? active.prompt, args.user_request)) throw new Error('user_request must quote the current user instruction to control the goal');
        if (driver.armed && driver.ownedSession() !== active.facade) throw new Error('No active goal owned by this turn');
        if (args.action === 'resume') {
          active.facade.interrupt ||= () => { void this.cancel({ sessionId: id, runId: active.facade.gen }); };
          const result = driver.resume({ adoptSession: active.facade, engine: active.engine });
          if (result.ok && result.resumed) {
            active.goalReport = undefined;
            active.promptSuffix = [active.goalContinuation ? null : active.prompt,
              active.goalUserPrompt, goalPrompt(driver.goal)].filter(Boolean).join('\n\n');
          }
          return result;
        }
        if (args.action === 'pause' && driver.goal?.phase === 'complete') throw new Error('This goal is already complete');
        const phase = args.action === 'pause' ? 'paused' : 'complete';
        const result = args.action === 'remove' ? driver.clear({ interrupt: false })
          : driver.goal?.phase === phase && !driver.armed ? { ok: true, goal: driver.view() }
          : driver.setPhase(phase, { interrupt: false });
        if (result.ok) {
          active.goalReport = undefined;
          active.goalRevised = true;
          active.promptSuffix = [active.goalUserPrompt ?? active.prompt,
            `The user's goal control action (${args.action}) has been applied. Automatic Goal work has stopped. Respond to the current user instruction without continuing the stopped goal.`].join('\n\n');
        }
        return result;
      }
      if (Object.hasOwn(args, 'objective') || Object.hasOwn(args, 'criterion')) {
        if (active.goalContinuation && !active.goalUserPrompt) throw new Error('An automatic Goal continuation cannot authorize a goal revision');
        if (!matchesUserRequest(active.goalUserPrompt ?? active.prompt, args.user_request)) throw new Error('user_request must quote the current user instructions that change the goal');
        if (driver.armed && driver.ownedSession() !== active.facade) throw new Error('No active goal owned by this turn');
        const result = driver.revise(args);
        if (result.ok && result.updated) {
          active.goalReport = undefined;
          active.goalRevised = true;
          if (driver.armed) active.promptSuffix = [active.goalContinuation ? null : active.prompt,
            active.goalUserPrompt, goalPrompt(driver.goal)].filter(Boolean).join('\n\n');
        }
        return result;
      }
      if (!driver.armed || driver.ownedSession() !== active.facade) throw new Error('No active goal owned by this turn');
      return this.recordGoalReport(active, args);
    } catch (error) { return { ok: false, error: error.message }; }
  }

  recordGoalReport(active, args) {
    if (active.goalReport) {
      const same = active.goalReport.status === args.status && active.goalReport.reason === args.reason
        && active.goalReport.wait_seconds === args.wait_seconds;
      if (!same) {
        // The first report is already bound to this turn. A conflicting second
        // report is a submission conflict, not a replacement claim.
        return { ok: false, conflict: true, error: 'This turn already reported a goal outcome' };
      }
      return { ok: true, pending: true, duplicate: true, status: { complete: 'verification_pending',
        blocked: 'blocker_reported', waiting: 'waiting_reported' }[args.status] };
    }
    active.goalReport = { status: args.status, reason: args.reason, ...(args.wait_seconds !== undefined ? { wait_seconds: args.wait_seconds } : {}) };
    return { ok: true, pending: true, status: { complete: 'verification_pending', blocked: 'blocker_reported', waiting: 'waiting_reported' }[args.status] };
  }

  assertTaskEngine(engine, id) {
    if (!this.createGoalBridge || subscriptionByteLimited(engine, this.settings(engine, id)) && !this.drivers[engine].subscriptionSessionTools?.())
      throw new Error('Scheduled tasks require an engine with Camellia tool support');
  }

  // The model's file search resolves the same folders /find uses and matches
  // by name or by document text. Search hits are inputs to the answer, not
  // deliveries by themselves.
  async callFindTool(id, args, active) {
    const c = this.get(id);
    const meta = this.workspaces.sessionMeta();
    const workspaceId = meta.sessionWorkspace[id] || null;
    const workspace = meta.workspaces.find(item => item.id === workspaceId);
    const scope = { cwd: c.cwd, workspacePath: workspace?.path || '', workspaceId, workspaces: meta.workspaces,
      language: this.loadConfig().language };
    // History first: the files earlier conversations wrote are what the user
    // usually means, and recalling them reads no file content at all.
    const history = args.inside === true ? [] : this.searchHistory(args.query, { cwd: c.cwd, limit: 20 });
    const controller = new AbortController();
    active.findController?.abort();
    active.findController = controller;
    let found;
    try {
      found = args.inside === true
        ? await searchContentsAsync({ ...scope, query: args.query, limit: 20 }, controller.signal)
        : await searchFilesAsync({ ...scope, query: args.query }, controller.signal);
    } finally {
      if (active.findController === controller) delete active.findController;
    }
    const hits = [
      ...history.map(entry => ({ path: entry.path, name: path.basename(entry.path), from: entry.titles?.[0] || '', kind: previewKind(entry.path) })),
      ...found.results.map(({ deliverable, modifiedAt, ...file }) => file),
    ];
    active.findResults ||= new Map();
    for (const file of hits) active.findResults.set(
      process.platform === 'win32' ? file.path.toLowerCase() : file.path, file.path);
    return { ok: true, query: found.query, mode: args.inside === true ? 'content' : 'history-and-name',
      count: hits.length, searched: found.roots, files: hits };
  }

  callContextTool(id, name, args = {}) {
    const c = this.get(id);
    if (name === 'camellia_context_status') return { ok: true, ...statusFor(this.historyStore, c) };
    if (name === 'camellia_context_search')
      return { ok: true, ...searchFor(this.historyStore, c, args.query, args.limit) };
    if (name === 'camellia_context_expand')
      return { ok: true, ...expandFor(this.historyStore, c, this.dir, args) };
    throw new Error('Unknown Camellia context tool');
  }

  callSkillTool(name, args = {}) {
    if (name === 'camellia_skill_catalog') return { ok: true, skills: this.skills.catalog() };
    if (name === 'camellia_skill_load') {
      const skill = this.skills.load(args.name);
      return { ok: true, name: skill.name, description: skill.description, version: skill.version,
        readOnly: skill.readOnly, text: skill.body, path: skill.file };
    }
    if (name === 'camellia_skill_resource')
      return { ok: true, ...this.skills.resource(args.name, args.path, args.max_chars) };
    throw new Error('Unknown Camellia skill tool');
  }

  callComputerUseTool(name, args, active) {
    const computerUse = this.computerUse;
    if (!computerUse) throw new Error('Computer use is disabled');
    if (this.loadConfig().computerUse?.enabled !== true) throw new Error('Computer use is disabled in Settings');
    if (active.goalRunToken !== args.run_token)
      throw new Error('This computer-use request does not belong to the current turn');
    if (name === 'camellia_computer_use_start') return computerUse.start(active, args);
    if (name === 'camellia_computer_use_observe') return computerUse.observe(active, args);
    if (name === 'camellia_computer_use_act') return computerUse.act(active, args);
    if (name === 'camellia_computer_use_finish') return computerUse.finish(active, args);
    throw new Error('Unknown Camellia computer-use tool');
  }

  callVisualizeTool(id, args, active) {
    if (!this.visualizeEnabled) throw new Error('Interactive visualizations are disabled');
    if (active.c.controlParentId || active.c.controlReviewId || active.scheduledTaskId)
      throw new Error('Interactive visualizations are available only in ordinary parent conversations');
    const { action, card_id: cardId, revision } = args;
    if (action !== 'create' && !cardId) throw new Error('card_id is required for ' + action);
    if (revision !== undefined && action !== 'show') throw new Error('revision is only used with action:"show"');
    const expectedRevision = active.editableVisualizations?.get(cardId);
    if (action === 'update' && expectedRevision === undefined) {
      throw new Error('This card has no editable version in the current reply. Use action:"publish" to deliver a new version in this reply, or action:"show" to display a saved version.');
    }
    let card;
    let embedded = { assets: [], videos: [], data: [] };
    if (action === 'show') {
      const allowed = new Set(['action', 'card_id', 'revision', 'run_token']);
      if (Object.keys(args).some(key => !allowed.has(key)))
        throw new Error('Use action:"publish" with changes, or action:"show" with just the card_id and optional revision.');
      card = this.visualize.getAt(id, cardId, revision);
    } else {
      const { cwd } = active.c;
      const unbound = args.fragment ?? args.new_str;
      if (unbound !== undefined) {
        const images = embedWorkspaceImages(unbound, cwd);
        const videos = embedWorkspaceVideos(images.fragment, cwd);
        const data = embedWorkspaceData(videos.fragment, cwd);
        embedded = { fragment: data.fragment, assets: images.assets, videos: videos.assets, data: data.assets };
      }
      const options = {
        title: args.title, summary: args.summary, mode: args.mode, style: args.style,
        networkOrigins: args.network_origins,
        fragment: args.fragment === undefined ? undefined : embedded.fragment,
      };
      // Publishing appends a new revision. Only a version delivered by this
      // reply through create or publish can be edited with update.
      card = action === 'create' ? this.visualize.create(id, options) : this.visualize.update(id, cardId, {
        ...options, oldStr: args.old_str, newStr: args.fragment === undefined ? embedded.fragment : undefined,
        expectedRevision: action === 'update' ? expectedRevision : undefined,
      });
      (active.editableVisualizations ||= new Map()).set(card.cardId, card.revision);
    }
    return { ok: true, action, visualize: {
      cardId: card.cardId, title: card.title, mode: card.mode,
      style: card.style, summary: card.summary, revision: card.revision,
      createdAt: card.createdAt, updatedAt: card.updatedAt,
      images: embedded.assets, videos: embedded.videos, data: embedded.data,
      networkOrigins: card.networkOrigins || [], networkApproved: card.networkApproved === true,
    } };
  }

  callReviewTool(id, name, args = {}, active = {}) {
    if (!this.portableSkills) throw new Error('Portable review tools are disabled');
    if (active.scheduledTaskId) throw new Error('Scheduled checks cannot start or manage reviews');
    if (active.c?.controlParentId) throw new Error('Tool-created children cannot start reviews');
    const policy = this.reviews.settings(id);
    if (name === 'camellia_review_start') return this.startAgentReview(id, args, active, policy);
    if (!policy.allowAgentReviews) throw new Error('The user has not allowed agent-requested reviews in this conversation');
    const review = this.reviews.owned(id, args.review_id);
    if (name === 'camellia_review_status') return { ok: true, review: this.reviews.publicReview(review) };
    if (name === 'camellia_review_result') return { ok: true, status: review.status,
      report: review.report || null, error: review.error || null };
    if (name === 'camellia_review_cancel') return this.reviews.cancel(review.id)
      .catch(error => ({ ok: false, error: error.message }));
    throw new Error('Unknown Camellia review tool');
  }

  async startAgentReview(id, args, active, policy) {
    // The tool stays advertised so the bridge does not restart every turn, but
    // a call only becomes a consent request when this turn is actually about a
    // review and the workspace really has something to review.
    const request = active.goalUserPrompt ?? active.prompt ?? '';
    if (!reviewRequest(request))
      return { ok: false, error: 'The current user message does not explicitly ask for a review. Do not call camellia_review_start for an ordinary request or status summary' };
    const available = this.reviews.options(id).engines.filter(engine => engine.available);
    const reviewerEngine = String(args.reviewer_engine || (policy.reviewerEngine
      && (policy.reviewerEngine !== active.c?.currentEngine || policy.allowSameEngine) ? policy.reviewerEngine : '')
      || available.find(engine => engine.engine !== active.c?.currentEngine)?.engine || '');
    if (!reviewerEngine) return { ok: false, error: 'No reviewer engine is available' };
    if (!(await this.reviews.hasChanges(id)))
      return { ok: false, error: 'There are no reviewable changes in the workspace' };
    if (!policy.allowAgentReviews) {
      const consent = this.reviews.requestConsent(id, {
        reviewerEngine,
        mode: args.mode || policy.mode,
        focus: args.focus,
        base: args.base,
        includeUntracked: policy.includeUntracked,
        requestId: args.request_id,
      });
      return { ok: false, consent_required: true, consent_id: consent.id,
        message: 'The user must approve this review in the conversation card before reviewer quota is used' };
    }
    return this.reviews.start(id, {
      reviewerEngine,
      model: policy.model,
      mode: args.mode || policy.mode,
      focus: args.focus,
      base: args.base,
      includeUntracked: policy.includeUntracked,
      requestId: args.request_id,
      wait: args.wait === true,
      viaAgent: true,
    }).catch(error => ({ ok: false, error: error.message }));
  }

  callMemoryTool(id, name, args = {}, active = {}) {
    const c = this.get(id);
    const view = this.pinnedMemoryView(c, active);
    if (name === 'camellia_memory_status') return { ok: true, ...memoryStatusFor(this, c, { view }) };
    if (name === 'camellia_memory_search')
      return { ok: true, ...memorySearchFor(this, c, args.query, args.limit, { view }) };
    if (name === 'camellia_memory_remember') {
      if (c.controlParentId || active.c?.controlParentId) throw new Error('Child agents may read memory but must not write it; ask the parent or user');
      if (active.scheduledTaskId) throw new Error('Scheduled checks may read memory but must not write it');
      const request = active.goalUserPrompt ?? active.prompt ?? '';
      if (!/(?:remember|save (?:this|that)|keep this|记住|记下|保存|别忘了|不要再|以后都)/i.test(request))
        throw new Error('The current user request does not explicitly ask to save a memory');
      return { ok: true, ...memoryRemember(this, c, args) };
    }
    throw new Error('Unknown Camellia memory tool');
  }

  callTaskTool(id, name, args, active) {
    const operation = name.slice('camellia_task_'.length);
    if (operation === 'list') return { ok: true, tasks: this.tasks.list(id).map(task => ({ ...task, instruction: task.instruction.slice(0, 500), lastResult: task.lastResult?.slice(0, 600), history: undefined })) };
    if (['report', 'repair'].includes(operation)) {
      if (active.scheduledTaskId !== args.task_id) throw new Error('Only the current scheduled check can report or recover');
      return operation === 'report' ? this.tasks.report(args.task_id, id, args) : this.tasks.claimRepair(args.task_id, id);
    }
    if (active.scheduledTaskId || active.goalContinuation) throw new Error('Automatic turns cannot create or modify scheduled tasks');
    if (['create', 'update'].includes(operation)) {
      if (!matchesUserRequest(active.goalUserPrompt ?? active.prompt, args.user_request)) throw new Error('user_request must quote the current user message. Interpret scheduling intent from context; no fixed command format is required');
      const request = active.goalUserPrompt ?? active.prompt;
      if (args.maxRepairs > 0 && (!/(?:允许|可以|自动|尝试).{0,16}(?:恢复|修复|重启)|(?:allow|automatic|automatically|try).{0,30}(?:recover|repair|restart)/i.test(request)
        || /(?:不允许|禁止|不能|不得|不可以|不要|不必|不需要|无需|无须|请勿|别).{0,16}(?:恢复|修复|重启)|(?:never|no|do not|don't).{0,30}(?:recover|repair|restart)/i.test(request)))
        throw new Error('Recovery requires explicit user authorization');
      this.assertTaskEngine(active.engine, id);
      if (operation === 'create') {
        if (active.createdTask) throw new Error('This turn already created a task');
        const task = this.tasks.create(id, active.engine, args); active.createdTask = task.id;
        return { ok: true, task };
      }
    }
    return { ok: true, task: { ...this.tasks.action(args.task_id, id, operation, args), history: undefined } };
  }

  // Independent completion check: a throwaway session with no shared history
  // inspects the workspace against the goal and criterion, then is purged.
  async verifyCompletion(id, { objective, criterion, report }, { signal, claimId, attempt } = {}) {
    signal?.throwIfAborted();
    const c = this.get(id);
    const engine = this.goals.get(id)?.goal?.engine || c.currentEngine;
    const settings = this.settings(engine, id);
    const v = this.create(engine, c.workspaceId, 'Goal verification', c.cwd, { internal: true });
    const cancel = () => { void this.cancel({ sessionId: v.id }).catch(error => this.log(`goal: verifier cancellation failed: ${error.message}`)); };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      signal?.throwIfAborted();
      v.engineSettings[engine] = conversationSettings(settings);
      this.save(v);
      const res = await this.send(engine, { sessionId: v.id, prompt: verifyPrompt({ objective, criterion, report, cwd: c.cwd }) }, { goalToolsDisabled: true });
      if (!res.ok) throw new Error(res.error || 'Verification could not start');
      const outcome = await res.done;
      signal?.throwIfAborted();
      const terminal = outcome.subtype || (outcome.is_error ? 'error' : 'success');
      if (outcome.is_error || terminal !== 'success') {
        const limit = ['max_tokens', 'error_max_tokens', 'output_limit'].includes(terminal)
          || /output token limit|max_tokens/i.test(String(outcome.result || ''));
        return { status: 'inconclusive', reason: String(outcome.result || 'Verification turn failed').slice(0, 2000),
          detail: String(outcome.result || '').slice(0, 12000), code: limit ? 'max_tokens' : terminal,
          diagnostic: { terminal, attempt: Number.isInteger(attempt) ? attempt : 1 } };
      }
      const verdict = verifySignal(outcome.result);
      if (!verdict) return { status: 'inconclusive', reason: 'The verifier did not return a valid verdict',
        detail: String(outcome.result || '').slice(0, 12000), code: 'missing-verdict',
        diagnostic: { terminal, attempt: Number.isInteger(attempt) ? attempt : 1 } };
      const lines = verdict.reason.split('\n');
      const first = lines[0] || '';
      const detail = verdict.reason;
      if (verdict.type === 'pass') {
        if (!first.trim()) return { status: 'inconclusive', reason: 'The verifier did not include pass evidence',
          detail, code: 'missing-evidence', diagnostic: { terminal } };
        return { status: 'pass', reason: first, detail };
      }
      if (!first.trim() && !detail.trim()) return { status: 'inconclusive', reason: 'The verifier rejected the claim without a finding',
        detail, code: 'missing-finding', diagnostic: { terminal } };
      return { status: 'reject', reason: first || 'The verifier rejected the completion claim', detail, diagnostic: { terminal } };
    } finally {
      signal?.removeEventListener('abort', cancel);
      try { await this.deleteConversation(v.id); } catch (error) { this.log(`goal: verifier cleanup failed: ${error.message}`); }
    }
  }

  rebuildCodexLinkIndex() {
    this.codexLinkIndex.clear(); this.codexLinkConflicts.clear();
    for (const conversation of this.items.values()) {
      const link = conversation.codexSyncLink;
      if (!link?.threadId) continue;
      const key = (link.profileKey || '') + ':' + link.threadId;
      if (this.codexLinkIndex.has(key)) this.codexLinkConflicts.add(key);
      else this.codexLinkIndex.set(key, conversation.id);
    }
  }
  file(id) { if (!validSessionId(id)) throw new Error('Invalid conversation'); return path.join(this.dir, id + '.json'); }
  get(id) { const c = this.items.get(id); if (!c) throw new Error('Conversation not found'); return c; }
  head(id) { const c = this.get(id); return { title: c.title, summary: '', cwd: c.cwd }; }
  save(c) {
    const pending = this.pendingSaves.get(c.id);
    if (pending) { clearTimeout(pending.timer); this.pendingSaves.delete(c.id); }
    if (c.updatedAt > this.clock) this.clock = c.updatedAt;
    try { writeJson(this.file(c.id), c); }
    catch (error) { error.persistence = true; throw error; }
    this.items.set(c.id, c);
    this.rebuildCodexLinkIndex();
  }
  saveSoon(c, onError) {
    const previous = this.pendingSaves.get(c.id);
    if (previous) clearTimeout(previous.timer);
    const pending = { c, timer: null, onError: onError || previous?.onError };
    pending.timer = setTimeout(() => {
      if (this.pendingSaves.get(c.id) !== pending) return;
      this.pendingSaves.delete(c.id);
      if (this.items.get(c.id) !== c) return;
      try { this.save(c); }
      catch (error) {
        if (pending.onError) pending.onError(error);
        else this.log('Deferred conversation save failed: ' + error.message);
      }
    }, 100);
    pending.timer.unref?.();
    this.pendingSaves.set(c.id, pending);
  }
  flushPendingSaves() {
    for (const pending of [...this.pendingSaves.values()]) {
      clearTimeout(pending.timer);
      this.pendingSaves.delete(pending.c.id);
      if (this.items.get(pending.c.id) !== pending.c) continue;
      try { this.save(pending.c); }
      catch (error) { this.log('Deferred conversation save failed: ' + error.message); }
    }
  }
  // Session lists order by "most recently updated", but wall-clock milliseconds
  // are not unique: two conversations touched in the same millisecond would be
  // ordered by their random IDs instead. Every update takes a strictly
  // increasing stamp so the newest conversation is always unambiguous.
  stamp() { this.clock = Math.max(Date.now(), this.clock + 1); return this.clock; }
  markReplyRead(id, at) {
    if (!Number.isSafeInteger(at) || at < 0) throw new Error('Invalid reply timestamp');
    const conversation = this.get(id);
    const replyReadAt = Math.max(conversation.replyReadAt || 0, Math.min(at, conversation.lastReplyAt || 0));
    if (replyReadAt !== (conversation.replyReadAt || 0)) {
      conversation.replyReadAt = replyReadAt;
      this.save(conversation);
      this.onEvent({ type: 'conversation:read', session_id: id, replyReadAt });
    }
    return { ok: true, replyReadAt };
  }
  // A status is cleared only by a new message or a successful turn. Opening
  // an older reply must not hide a provider failure the person still needs to
  // resolve (for example an exhausted subscription).
  markReplyHandled(id) {
    const conversation = this.get(id);
    if (replyState(conversation.status) !== 'failed') return { ok: true, handled: false };
    conversation.status = { ...resolveStatus(conversation.status), state: 'recovered', at: Date.now(),
      engine: conversation.currentEngine };
    this.save(conversation);
    this.onEvent({ type: 'conversation:status', session_id: id, status: conversation.status });
    this.publishActivity(id);
    return { ok: true, handled: true, status: conversation.status };
  }
  // Usage is persisted per user request. Runs are keyed so a replayed result
  // overwrites its own record, and child samples are keyed by native task and
  // run so status updates cannot count the same child twice.
  requestEntry(c, userSeq) {
    c.requestUsage ||= {};
    const key = String(userSeq);
    return c.requestUsage[key] ||= { runs: {}, children: {}, updatedAt: 0 };
  }
  recordRunUsage(c, run, usage, rowSeq) {
    if (!usage || !Number.isSafeInteger(run.userSeq) || run.internal || run.ephemeral) return null;
    const entry = this.requestEntry(c, run.userSeq);
    if (!run.nativeBackground && Number.isSafeInteger(rowSeq) && !Number.isSafeInteger(entry.leadSeq)) entry.leadSeq = rowSeq;
    const key = run.usageKey || (String(run.engine || '') + ':' + String(run.facade?.gen ?? '') + ':' + String(run.startedAt || 0));
    entry.runs[key] = { ...composerUsage.normalize(usage), rowSeq, background: Boolean(run.nativeBackground) };
    entry.updatedAt = Date.now();
    return this.requestUsageView(c, run.userSeq);
  }
  recordChildUsage(c, engine, task) {
    if (!Number.isSafeInteger(task.userSeq) || !Number.isFinite(task.usage) || task.usage <= 0) return null;
    const entry = this.requestEntry(c, task.userSeq);
    const key = engine + ':' + task.id + ':' + (task.turnId || '');
    if (entry.children[key]?.tokens === task.usage) return null;
    entry.children[key] = { tokens: task.usage, at: Date.now() };
    entry.updatedAt = Date.now();
    return this.requestUsageView(c, task.userSeq);
  }
  requestUsageView(c, userSeq) {
    const entry = c.requestUsage?.[userSeq];
    if (!entry) return null;
    let main = {}, background = {};
    let backgroundTurns = 0;
    for (const run of Object.values(entry.runs || {})) {
      if (run.background) { background = composerUsage.sum(background, run); backgroundTurns++; }
      else main = composerUsage.sum(main, run);
    }
    const samples = Object.values(entry.children || {});
    const childTokens = samples.reduce((sum, sample) => sum + (sample.tokens || 0), 0);
    return { userSeq, leadSeq: entry.leadSeq, main, background: { ...background, turns: backgroundTurns },
      children: { tokens: childTokens, tasks: samples.length }, total: usageTotal(main) + usageTotal(background) + childTokens,
      updatedAt: entry.updatedAt || 0 };
  }
  // The index covers each visible assistant row once, including imported
  // rows without request metadata. Only children live outside the transcript.
  // Reuse this base for every step until a child changes or the run settles.
  composerMetricsView(c, active) {
    let base = active?.composerBase;
    if (!base) {
      base = this.historyStore.composerMetrics(c.id);
      const children = { tokens: 0, tasks: 0 };
      for (const entry of Object.values(c.requestUsage || {})) {
        for (const sample of Object.values(entry.children || {})) {
          children.tokens += sample.tokens;
          children.tasks++;
        }
        // Older journals did not label background rows. These tokens were
        // already included as main output, so move them without adding any.
        for (const run of Object.values(entry.runs || {})) {
          if (!run.background || run.rowSeq != null) continue;
          const background = base.background ||= { turns: 0 };
          background.turns++;
          for (const key of USAGE_KEYS) {
            const moved = Math.min(run[key] || 0, base.main?.[key] || 0);
            if (moved) { base.main[key] -= moved; background[key] = (background[key] || 0) + moved; }
          }
        }
      }
      if (children.tasks) base.children = children;
      if (active) active.composerBase = base;
    }
    const run = active?.composerRun;
    const summary = run ? composerUsage.addReply(base, { engine: active.engine, background: active.nativeBackground,
      usage: run.usage, lastCallUsage: active.lastCallUsage, turnMetrics: {
        speedStats: run.speedStats, model: active.contextSettings?.model, multipleCalls: run.calls > 1,
      } }) : { ...base };
    return { ...summary, sessionStats: this.sessionStatsView(c) };
  }
  // Only the reply that opened a request carries the request total. Later
  // background replies keep their own usage so adding visible rows together
  // never counts a continuation twice.
  withRequestUsage(c, row) {
    if (row?.role !== 'assistant' || !Number.isSafeInteger(row.userSeq)) return row;
    const view = this.requestUsageView(c, row.userSeq);
    return view && view.leadSeq === row.seq ? { ...row, requestUsage: view } : row;
  }
  // Preserve only the request samples belonging to the retained transcript.
  // A fork can renumber rows when internal records were skipped.
  retainedRequestUsage(c, rows, sequences) {
    const retained = {};
    if (!c.requestUsage) return retained;
    const replies = new Map();
    for (const row of rows) {
      if (row.internal || row.role !== 'assistant' || !Number.isSafeInteger(row.userSeq)) continue;
      if (!replies.has(row.userSeq)) replies.set(row.userSeq, []);
      replies.get(row.userSeq).push(row);
    }
    for (const [userSeq, group] of replies) {
      const entry = c.requestUsage[userSeq];
      if (!entry) continue;
      const leadSeq = sequences.get(entry.leadSeq);
      const runs = {};
      const legacy = group.filter(row => row.seq !== entry.leadSeq && row.usage);
      for (const [key, run] of Object.entries(entry.runs || {})) {
        const seq = run.rowSeq ?? (run.background ? legacy.shift()?.seq : entry.leadSeq);
        if (sequences.has(seq)) runs[key] = { ...run, ...(run.rowSeq != null ? { rowSeq: sequences.get(seq) } : {}) };
      }
      retained[sequences.get(userSeq) ?? userSeq] = { leadSeq, runs, updatedAt: entry.updatedAt,
        children: leadSeq != null ? structuredClone(entry.children || {}) : {} };
    }
    return retained;
  }
  firstTitleMessage(c, rows = this.historyRows(c, { mask: HISTORY_FLAGS.user })) {
    for (const row of rows) {
      if (row.internal || !['user', 'revision'].includes(row.role)) continue;
      const prompt = String(row.displayText ?? row.text ?? '');
      if (prompt.trim()) return prompt;
      const names = (row.attachments || []).map(item => String(item.name || path.basename(item.path || ''))).filter(Boolean);
      if (names.length) return names.join(', ');
    }
    return '';
  }
  needsTitle(c) {
    return (c.title === 'New session' || c.titleSource === 'message')
      && !this.workspaces.sessionMeta().titles[c.id];
  }
  titleConnection(engine, c, settings) {
    return settings?.connection || this.settings(engine, c.id).connection;
  }
  titleUsesTurn(engine, c, settings) {
    return this.titleConnection(engine, c, settings) === 'subscription'
      && typeof this.drivers[engine]?.generateTitle === 'function';
  }
  async generateConversationTitle(c, engine, prompt, settings, { duringTurn = false } = {}) {
    if (this.titleConnection(engine, c, settings) === 'subscription'
        && typeof this.drivers[engine]?.generateTitle === 'function') {
      try {
        const title = shortTitle(await this.drivers[engine].generateTitle({ prompt, conversation: c, settings, duringTurn }));
        if (title) return title;
      } catch (error) {
        this.log(`conversation title: ${engine} subscription generation failed: ${error.message}`);
      }
    }
    return shortTitle(await this.generateTitle(prompt, c.apiModel));
  }
  async titleFromFirstMessage(c, { defer = false, engine = c.currentEngine, settings, duringTurn = false } = {}) {
    let prompt = '', requested = false;
    try {
      if (!this.items.has(c.id) || !this.needsTitle(c)) return;
      prompt = this.firstTitleMessage(c);
      if (!prompt.trim()) return;
      const provisional = messageTitle(prompt);
      // Persist before network I/O so desktop and remote lists show a name even
      // while the first request is pending, offline, or using a subscription.
      if (provisional && c.title !== provisional) {
        const previous = { title: c.title, titleSource: c.titleSource, updatedAt: c.updatedAt };
        c.title = provisional; c.titleSource = 'message'; c.updatedAt = this.stamp();
        try { this.save(c); }
        catch (error) { Object.assign(c, previous); throw error; }
        this.onEvent({ type: 'conversation:title', session_id: c.id, title: provisional });
      }
      if (defer) return;
      if (this.titleRequests.has(c.id)) {
        this.titleFollowUps.set(c.id, { engine, settings });
        return;
      }
      this.titleRequests.add(c.id); requested = true;
      const title = await this.generateConversationTitle(c, engine, prompt, settings, { duringTurn });
      if (!title || !this.items.has(c.id)) return;
      const current = this.get(c.id);
      if (!this.needsTitle(current) || this.firstTitleMessage(current) !== prompt) return;
      const previous = { title: current.title, titleSource: current.titleSource, updatedAt: current.updatedAt };
      current.title = title; current.titleSource = 'model'; current.updatedAt = this.stamp();
      try { this.save(current); }
      catch (error) { Object.assign(current, previous); throw error; }
      this.onEvent({ type: 'conversation:title', session_id: current.id, title });
    } catch (error) { this.log('conversation title generation failed: ' + error.message); }
    finally {
      if (requested) {
        this.titleRequests.delete(c.id);
        const followUp = this.titleFollowUps.get(c.id);
        this.titleFollowUps.delete(c.id);
        try {
          const current = this.items.get(c.id);
          if (current && this.needsTitle(current)) {
            if (this.firstTitleMessage(current) !== prompt) void this.titleFromFirstMessage(current);
            else if (followUp) void this.titleFromFirstMessage(current, followUp);
          }
        } catch (error) { this.log('conversation title retry failed: ' + error.message); }
      }
    }
  }
  // Permanent delete: index, append-only log, goal, handoffs and torn backups.
  async purge(id) {
    this.findControllers.get(id)?.abort(new Error('Conversation changed while searching. Run the search again.'));
    if (this.workInProgress(id) || this.stopping.has(id)) throw new Error('Stop this conversation before deleting it');
    const c = this.items.get(id);
    const files = c ? this.handoffFiles(c) : new Set();
    this.goalBridges.get(id)?.close(); this.goalBridges.delete(id);
    this.tasks.removeSession(id);
    this.computerUse?.clearSession(id);
    this.remoteQueue?.discard(id);
    this.goals.get(id)?.cancelTimer();
    this.items.delete(id); this.facades.delete(id); this.goals.delete(id); this.backgroundWork.delete(id);
    this.rebuildCodexLinkIndex();
    for (const engine of ENGINES) this.subagentSessions.delete(id + ':' + engine);
    const rm = async file => { try { await fs.promises.unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
    await rm(this.file(id));
    await rm(path.join(this.dir, id + '.jsonl'));
    await this.historyStore.removeAsync(id, await this.directoryListing(this.historyStore.indexDir));
    for (const name of (await this.directoryListing()).filter(name => name.startsWith(id + '.jsonl.torn-'))) await rm(path.join(this.dir, name));
    await rm(path.join(this.dir, 'goals', id + '.json'));
    await this.visualize.remove(id);
    // Check sharing after the asynchronous cleanup. No yield between this
    // check and unlink: a new fork or attachment must retain its handoffs.
    if (files.size) for (const other of this.items.values()) {
      for (const file of this.handoffFiles(other)) files.delete(file);
      if (!files.size) break;
    }
    for (const file of files) {
      try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (c) this.onEvent({ type: 'conversation:deleted', session_id: id, engine: c.currentEngine });
    return Boolean(c);
  }
  // A batch can contain thousands of transcript files. Read each directory
  // once per run instead of once per deleted conversation. Transcripts and
  // torn backups live in the shared directory; tool projection indexes live
  // in the history store's own index directory.
  directoryListing(directory = this.dir) {
    let version;
    try { version = fs.statSync(directory).mtimeMs; }
    catch (error) { if (error.code !== 'ENOENT') throw error; version = 0; }
    const cached = this.directoryListings.get(directory);
    if (cached && cached.version === version && cached.names) return Promise.resolve(cached.names);
    if (cached?.pending) return cached.pending;
    const entry = { version, names: null, pending: null };
    entry.pending = fs.promises.readdir(directory).then(names => {
      entry.names = names;
      entry.pending = null;
      return names;
    }, error => {
      this.directoryListings.delete(directory);
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    this.directoryListings.set(directory, entry);
    return entry.pending;
  }
  handoffFiles(c) {
    const directory = path.resolve(this.dir, 'handoffs');
    const files = new Set();
    const add = file => {
      if (!file) return;
      const resolved = path.resolve(file);
      if (path.dirname(resolved) === directory) files.add(resolved);
    };
    for (const entry of c.handoffs) { add(entry.file); add(entry.fullPath); }
    // File-bearing rows are indexed separately so deleting a conversation
    // never materializes its entire transcript, or another conversation's.
    for (const row of this.historyRows(c, { mask: HISTORY_FLAGS.file })) {
      add(row.file); add(row.fullPath);
      for (const file of row.attachments || []) { add(file.path); add(file.fullPath); }
    }
    return files;
  }
  rawRows(c) {
    const rows = [];
    const scanned = this.historyStore.scan(c.id, row => rows.push(row));
    if (scanned.repaired) c.interrupted = true;
    return rows;
  }
  historyInfo(c) {
    const history = this.historyStore.ensure(c.id);
    if (history.repaired) c.interrupted = true;
    return history;
  }
  rows(c, options) { this.historyInfo(c); return this.historyStore.rows(c.id, options); }
  historyPage(c, options = {}) {
    const history = this.historyInfo(c);
    const page = this.historyStore.page(c.id, { ...options, mask: options.remote ? HISTORY_FLAGS.remote : HISTORY_FLAGS.visible });
    return { ...page, version: history.generation };
  }
  *historyRows(c, options) { this.historyInfo(c); yield* this.historyStore.iterate(c.id, options); }
  latestPreviewRows(c) {
    return this.historyRows(c, { mask: HISTORY_FLAGS.preview, reverse: true });
  }
  remoteHistoryRows(c, before, after) {
    return this.historyRows(c, { mask: HISTORY_FLAGS.remote, reverse: true, before, after });
  }
  // The files this conversation, or any earlier one, actually wrote. Camellia
  // already recorded both the paths and the words used around each turn, so the
  // user's real case — a file some conversation edited, whose name they have
  // forgotten — is answered from history without reading any file content.
  searchHistory(query, { cwd = '', limit = 20 } = {}) {
    const meta = this.workspaces.sessionMeta();
    const sessions = [...this.items.values()]
      .sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id))
      .map(conversation => ({ id: conversation.id, cwd: conversation.cwd || '',
        title: meta.titles[conversation.id] || conversation.title || '' }));
    return matchHistory({ query, entries: buildHistoryIndex(this, { sessions }), cwd, limit });
  }

  // /find answers a plain-language file request from the folders this
  // conversation actually belongs to. The reply is recorded as a normal
  // assistant turn, so the same files then flow through the desktop artifact
  // panel, the remote artifact list and the phone's download sheet without any
  // engine call or protocol change.
  async find(id, query, { userText, origin = 'desktop' } = {}) {
    const c = this.get(id);
    const seq = c.seq;
    if (this.workspaces.sessionMeta().archived[id]) throw new Error('This conversation is archived. Restore it before searching.');
    if (this.busy(id)) throw new Error('Wait for this conversation to finish or stop it first.');
    const meta = this.workspaces.sessionMeta();
    const workspaceId = meta.sessionWorkspace[id] || null;
    const workspace = meta.workspaces.find(item => item.id === workspaceId);
    const language = this.loadConfig().language;
    this.findControllers.get(id)?.abort();
    const controller = new AbortController();
    this.findControllers.set(id, controller);
    try {
      // A bare /find means "show me what I was working on": the files recent
      // conversations wrote, newest first. Nothing is read and no engine runs.
      if (!String(query || '').trim()) {
        const recent = this.searchHistory('', { cwd: c.cwd, limit: 20 });
        return this.recordFind(c, { query: '', history: recent, fallback: '', language, userText, origin });
      }
      const scope = { cwd: c.cwd, workspacePath: workspace?.path || '', workspaceId, workspaces: meta.workspaces, language };
      const found = /^inside:\s*/i.test(String(query || ''))
        ? await searchContentsAsync({ ...scope, query: String(query).replace(/^inside:\s*/i, '') }, controller.signal)
        : await searchFilesAsync({ ...scope, query }, controller.signal);
      // Content extraction yields. A deletion, archive or newer turn must not
      // let its late answer recreate the conversation or overwrite its ordering.
      if (this.items.get(id) !== c || c.seq !== seq || this.busy(id)
          || this.workspaces.sessionMeta().archived[id]) {
        throw new Error('Conversation changed while searching. Run the search again.');
      }
      // Files written by any conversation come first: they are what the user is
      // usually after, and they need no file-content reading to be recalled.
      const history = /^inside:\s*/i.test(String(query || '')) ? []
        : this.searchHistory(String(query || '').replace(/^find\s*/i, ''), { cwd: c.cwd, limit: 20 });
      return this.recordFind(c, { query: found.query, history, fallback: found.text, language, userText, origin, roots: found.roots });
    } finally {
      if (this.findControllers.get(id) === controller) this.findControllers.delete(id);
    }
  }

  // Persists a /find answer as an ordinary assistant turn so both clients pick
  // the files up through their existing artifact and download flows.
  recordFind(c, { query, history, fallback, language, userText, origin, roots = [] }) {
    const id = c.id;
    const files = resolveArtifacts({ text: fallback, cwd: c.cwd, roots, explicitPaths: history.map(entry => entry.path) });
    const text = historyLine(history, fallback, language);
    const userSeq = userText ? this.append(c, { role: 'user', engine: c.currentEngine, text: userText, displayText: userText }).seq : undefined;
    const row = this.append(c, { role: 'assistant', engine: c.currentEngine, text, find: { query, count: files.length }, artifacts: files });
    c.updatedAt = this.stamp();
    this.save(c);
    this.workspaces.promoteSession(id, [...this.items.values()].sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id)).map(conversation => conversation.id));
    this.publishActivity(id);
    // /find produces no engine stream, so the desktop reloads this transcript
    // to show a search started from the phone; the remote gateway publishes the
    // same change to the device over its event stream.
    this.onEvent({ type: 'conversation:transcript', session_id: id, engine: c.currentEngine, origin, ...(userSeq === undefined ? {} : { userSeq }), seq: row.seq });
    return { ok: true, sessionId: id, ...(userSeq === undefined ? {} : { userSeq }), seq: row.seq, query, count: files.length, roots, files };
  }
  messages(c) { return this.rows(c, { mask: HISTORY_FLAGS.visible })
    .map(r => legacyRecoveryError(r) ? { ...r, runResult: { subtype: 'error', is_error: true, result: r.text } } : r); }
  append(c, row) { return this.appendAll(c, [row])[0]; }
  appendAll(c, rows) {
    const entries = rows.map((row, index) => ({ ...row, seq: c.seq + index + 1, at: Date.now() }));
    if (entries.length) {
      this.historyStore.appendAll(c.id, entries);
      c.seq = entries.at(-1).seq;
    }
    return entries;
  }
  // Replace the logical history wholesale (manual sync from the source app).
  // Native sessions no longer match and are retired; one backup is kept.
  replaceHistoryFromSync(c, rows) {
    const file = this.historyStore.file(c.id);
    const backup = fs.existsSync(file) && fs.statSync(file).size ? file + '.pre-sync' : null;
    if (backup) fs.copyFileSync(file, backup);
    const entries = rows.map((row, index) => ({ ...row, seq: index + 1, at: Number(row.at) || Date.now() }));
    this.historyStore.replace(c.id, entries);
    delete c.requestUsage;
    delete c.sessionStats;
    delete c.acpSessionUsage;
    c.seq = entries.length;
    const retired = [...Object.entries(c.segments).map(([engine, segment]) => ({ engine, ...segment })),
      ...Object.values(c.modelSessions || {})];
    if (retired.length) (c.retiredSegments ||= []).push(...retired);
    c.segments = {};
    delete c.modelSessions;
    this.save(c);
    return { backup };
  }
  resetHistory(c) {
    return this.replaceHistoryFromSync(c, []);
  }
  create(engine, workspaceId, title = 'New session', cwd, { internal = false, draftId, fastMode } = {}) {
    this.validateEngine(engine);
    const context = this.workspaces.resolveContext({}, { workspaceId });
    const c = { id: draftId || randomUUID(), origin: engine, currentEngine: engine, title, cwd: cwd || context.cwd,
      workspaceId: workspaceId || null, createdAt: Date.now(), updatedAt: this.stamp(), seq: 0, segments: {}, handoffs: [], engineSettings: {},
      ...(internal ? { internal: true } : {}), ...(draftId ? { createdFromDraft: true } : {}) };
    const selected = this.settings(engine);
    if (engine === 'codex' && typeof fastMode === 'boolean') selected.fastMode = fastMode;
    c.engineSettings[engine] = conversationSettings(selected);
    if (selected.connection !== 'subscription' && selected.model) c.apiModel = selected.model;
    if (!cwd) {
      if (workspaceId) {
        if (context.workspaceKind !== 'ssh' && !draftId && !directoryExists(c.cwd)) throw new Error('Workspace folder not found. Relocate it from the workspace menu.');
      } else fs.mkdirSync(c.cwd, { recursive: true });
    }
    if (draftId) this.workspaces.recordContext(c.id, c.workspaceId, c.cwd);
    this.save(c);
    if (!draftId) this.workspaces.recordContext(c.id, c.workspaceId, c.cwd);
    this.onEvent({ type: 'conversation:created', session_id: c.id, engine });
    return c;
  }
  validateEngine(engine) { if (!ENGINES.includes(engine)) throw new Error('Unknown engine'); }
  forkBoundary(id) {
    const run = this.active.get(id) || this.recovering.get(id);
    return Number.isSafeInteger(run?.userSeq) ? run.userSeq : Infinity;
  }
  fork(engine, { sessionId, title, userSeq, assistantSeq } = {}) {
    this.validateEngine(engine);
    const source = this.get(sessionId);
    if (this.deleting.has(source.id)) throw new Error('This conversation is being deleted');
    const liveBoundary = this.forkBoundary(source.id);
    let boundary = liveBoundary;
    let forkPoint;
    if (userSeq !== undefined || assistantSeq !== undefined) {
      if (!Number.isSafeInteger(userSeq) || userSeq <= 0)
        throw new Error('Choose a completed reply to fork from');
      if (!Number.isSafeInteger(assistantSeq) || assistantSeq <= 0)
        throw new Error('Choose a completed reply to fork from');
      if (userSeq >= liveBoundary)
        throw new Error('Wait for this reply to finish before forking from it');
      const rows = [...this.historyRows(source, { mask: HISTORY_FLAGS.public })];
      const target = rows.find(row => row.seq === assistantSeq);
      const request = rows.find(row => row.seq === userSeq);
      if (!target || target.role !== 'assistant' || target.userSeq !== userSeq)
        throw new Error('This reply is no longer available to fork from');
      if (!request || request.role !== 'user' || request.internal || request.steered)
        throw new Error('This request is no longer available to fork from');
      const nextRequest = rows.find(row => row.seq > userSeq && row.role === 'user' && !row.internal && !row.steered);
      boundary = Math.min(liveBoundary, nextRequest?.seq ?? Infinity);
      if (boundary <= assistantSeq) throw new Error('This reply is no longer available to fork from');
      forkPoint = {
        sourceId: source.id,
        sourceSeq: source.seq,
        userSeq,
        assistantSeq,
        boundary: Number.isFinite(boundary) ? boundary : null,
        nativeSafe: boundary === liveBoundary,
        createdAt: Date.now(),
      };
    }
    const meta = this.workspaces.sessionMeta();
    if (meta.archived[source.id]) throw new Error('Restore this conversation before forking it');
    const baseTitle = String(title || '').trim() || translate('Fork of {0}', this.loadConfig().language)
      .replace('{0}', () => meta.titles[source.id] || source.title);
    const titles = new Set([...this.items.values()].map(item => meta.titles[item.id] || item.title));
    let forkTitle = baseTitle;
    for (let number = 2; titles.has(forkTitle); number++) forkTitle = baseTitle + ' (' + number + ')';
    const conversation = this.create(engine, source.workspaceId, forkTitle, source.cwd);
    conversation.apiModel = source.apiModel;
    conversation.engineSettings = JSON.parse(JSON.stringify(source.engineSettings || {}));
    // A fork starts a new native session. The source's decode totals describe
    // steps the child does not own, so the composer cannot reuse them.
    delete conversation.sessionStats;
    if (source.hasGlobalMemory) conversation.hasGlobalMemory = true;
    // Native IDs belong to their original conversation. Reusing parked IDs in
    // a branch would let a later model switch modify the source conversation.
    conversation.modelSessions = {};
    const rows = [...this.historyRows(source, { mask: HISTORY_FLAGS.public, before: boundary })];
    const sequences = new Map(rows.map((row, index) => [row.seq, index + 1]));
    this.appendAll(conversation, rows.map(row => sequences.has(row.userSeq)
      ? { ...row, userSeq: sequences.get(row.userSeq) } : row));
    if (source.requestUsage) conversation.requestUsage = this.retainedRequestUsage(source, rows, sequences);
    conversation.subagents = require('../shared/subagents').forkTasks(source.subagents, boundary)
      .filter(task => sequences.has(task.userSeq)).map(task => ({ ...task, userSeq: sequences.get(task.userSeq) }));
    if (forkPoint) conversation.forkPoint = { ...forkPoint, copiedSeq: conversation.seq };
    this.save(conversation);
    return conversation;
  }
  forkSnapshotFile(c) { return path.join(this.dir, 'forks', c.id + '.jsonl'); }
  goalToolKey(c) {
    return JSON.stringify([this.dynamicGoalTools(c).map(tool => tool.name), this.dynamicGoalInstructions(c)]);
  }
  async ensureGoalBridge(c) {
    if (!this.createGoalBridge) return undefined;
    if (this.goalToolsClosed) throw new Error('Goal tools are shutting down');
    const webTools = this.webTools?.enabled() === true;
    const reviewerOnly = Boolean(c.controlReviewId);
    const nativeWebDisabled = webTools || reviewerOnly;
    const extraKey = this.goalToolKey(c);
    let bridge = this.goalBridges.get(c.id);
    if (bridge && ((bridge.webTools === true) !== nativeWebDisabled || bridge.extraKey !== extraKey)) {
      await bridge.close(); this.goalBridges.delete(c.id); bridge = undefined;
    }
    if (!bridge) {
      bridge = await this.createGoalBridge({ webTools: nativeWebDisabled, portableWebTools: webTools,
        baseTools: !reviewerOnly, extraTools: this.dynamicGoalTools(c),
        extraInstructions: this.dynamicGoalInstructions(c),
        extraKey,
        call: (name, args, options) => this.callGoalTool(c.id, name, args, options) });
      bridge.extraKey = extraKey;
      bridge.webTools = nativeWebDisabled;
      if (this.goalToolsClosed) { await bridge.close(); throw new Error('Goal tools are shutting down'); }
      this.goalBridges.set(c.id, bridge);
    }
    return bridge;
  }
  async prepareNativeFork(source, child) {
    const engine = child.currentEngine, driver = this.drivers[engine], segment = source.segments[engine];
    // A historical fork carries only a prefix of the logical transcript.
    // Reusing the source's complete native session would also import later
    // turns, so the child starts from an independent history replay instead.
    // A reply-level fork at the live boundary has the same cut as the native
    // session and may reuse the existing native fork preparation.
    if (child.forkPoint && child.forkPoint.nativeSafe !== true) return;
    if (typeof driver.forkNative !== 'function' || source.currentEngine !== engine || !segment?.nativeId
        || !segment.isolated || this.switching.has(source.id) || this.recovering.has(source.id) || this.stopping.has(source.id)) return;
    const settings = this.settings(engine, child.id), bound = segment.contextSettings || this.settings(engine, source.id);
    if (this.bindingKey(engine, settings) !== this.bindingKey(engine, bound)) return;
    const active = this.active.get(source.id);
    if (!active && (segment.cursor || 0) < source.seq) return;
    const operation = { target: engine, cancelled: false };
    this.switching.set(child.id, operation);
    if (!active) this.switching.set(source.id, operation);
    this.publishActivity(child.id);
    if (!active) this.publishActivity(source.id);
    try {
      let boundary;
      if (active) {
        if (active.session?.sessionId !== segment.nativeId || typeof active.session.editBoundary !== 'function') return;
        const found = await active.session.editBoundary(active.prompt);
        boundary = engine === 'codex' && typeof found === 'string' && found ? { lastTurnId: found } : nativeEditOptions(engine, found);
        if (!boundary) return;
      }
      const goalBridge = await this.ensureGoalBridge(child);
      const sourceGoalBridge = this.goalBridges.get(source.id) || (!active ? await this.ensureGoalBridge(source) : undefined);
      if (operation.cancelled) throw new Error('Fork canceled. The source conversation is retained.');
      const fork = await driver.forkNative({ sessionId: segment.nativeId, sourceConversationId: source.id, conversationId: child.id,
        cwd: child.cwd, settings, boundary, sourceSession: active?.session, goalBridge, sourceGoalBridge: sourceGoalBridge || null,
        snapshotFile: this.forkSnapshotFile(child), registerSession: session => {
          operation.session = { interrupt: () => { void session.kill(); }, kill: () => session.kill() };
          if (operation.cancelled) void session.kill();
        } });
      if (operation.cancelled || this.deleting.has(child.id) || this.items.get(child.id) !== child)
        throw new Error('Fork canceled. The source conversation is retained.');
      if (fork?.pendingNativeFork) child.nativeFork = { engine, cursor: child.seq,
        bindingKey: this.bindingKey(engine, settings), ...fork.pendingNativeFork };
      else if (fork?.nativeId && fork.nativeId !== segment.nativeId) child.segments[engine] = {
        nativeId: fork.nativeId, isolated: true, cursor: child.seq, bindingKey: this.bindingKey(engine, settings),
        contextSettings: { ...bound }, ...(segment.contextUsage ? { contextUsage: { ...segment.contextUsage } } : {}),
        ...(segment.nativeContextWindow ? { nativeContextWindow: segment.nativeContextWindow } : {}),
      };
      else return;
      if (child.forkPoint) {
        // Preserve the exact parent/child provenance across reloads. The
        // copied prefix has independent sequence numbers, but the original
        // user turn remains the stable link back to the source transcript.
        child.forkPoint.nativeId = fork?.pendingNativeFork ? fork.pendingNativeFork.sessionId
          : fork?.nativeId || null;
        child.forkPoint.nativeAt = Date.now();
      }
      this.save(child);
    } catch (error) {
      if (operation.cancelled || storageFailure(error)) throw error;
      this.log(engine + ': native fork unavailable; retaining the independent shared-history branch: ' + error.message);
    } finally {
      if (this.switching.get(child.id) === operation) this.switching.delete(child.id);
      if (this.switching.get(source.id) === operation) this.switching.delete(source.id);
      if (this.items.has(child.id)) this.publishActivity(child.id);
      if (this.items.has(source.id)) this.publishActivity(source.id);
    }
  }
  async list(engine, payload) {
    const data = await this.workspaces.listSessions(payload);
    const prefs = preferences(this.loadConfig());
    return { ok: true, ...data, preferences: prefs, sessions: data.sessions.map(s => {
      const conversation = this.get(s.id);
      return { ...s, origin: conversation.origin, showOrigin: prefs.showOrigin, currentEngine: conversation.currentEngine,
        imported: Boolean(conversation.importThreadId || conversation.codexSyncLink?.threadId),
        codexSync: conversation.codexSyncLink || conversation.importThreadId ? 'sync' : null,
        activity: this.activity(s.id), backgroundWork: this.backgroundStatus(s.id), lastReplyAt: conversation.lastReplyAt || 0,
        replyReadAt: conversation.replyReadAt || 0, ...(conversation.status ? { status: conversation.status } : {}) };
    }) };
  }
  load(engine, id, pageOptions) {
    const c = this.get(id), prefs = preferences(this.loadConfig());
    // Archived conversations stay archived: reloads and stale locations must
    // not resurrect them.
    if (this.workspaces.sessionMeta().archived[id]) return { ok: false, error: 'This conversation is archived. Restore it from Settings → Archived first.' };
    const active = this.recovering.get(id) || this.active.get(id);
    const page = pageOptions && this.historyPage(c, { limit: 100, before: pageOptions.before ?? (active && !active.internal && !active.nativeBackground ? active.userSeq : Infinity) });
    if (pageOptions?.version && pageOptions.version !== page.version)
      return { ok: false, error: 'Conversation history changed; reopen this conversation.' };
    const messages = page ? page.rows.map(r => legacyRecoveryError(r) ? { ...r, runResult: { subtype: 'error', is_error: true, result: r.text } } : r) : this.messages(c);
    const live = this.live(c.currentEngine, id, messages).live;
    if (live && page) live.historyPage = { nextBefore: page.nextBefore, version: page.version };
    // Only the requests present in this page need their aggregate; resending
    // every historical request with each pagination step would grow the response
    // without helping a rendered row.
    const requestUsage = {};
    const rememberUsage = row => {
      if (row?.role !== 'assistant' || !Number.isSafeInteger(row.userSeq) || requestUsage[row.userSeq]) return;
      const view = this.requestUsageView(c, row.userSeq);
      if (view) requestUsage[row.userSeq] = view;
    };
    for (const row of messages) rememberUsage(row);
    rememberUsage({ role: 'assistant', userSeq: live?.userSeq });
    const last = c.lastCompaction;
    const handoff = this.switching.get(id)?.handoff || null;
    const compaction = this.switching.get(id)?.compaction || this.active.get(id)?.compaction
      || (['failed', 'cancelled'].includes(last?.outcome) && Number.isSafeInteger(last.boundary)
        && this.historyInfo(c).userSeq <= last.boundary ? { state: last.outcome, engine: last.engine || c.currentEngine,
        native: last.route === 'native', error: last.error || '',
        ...(Number.isFinite(last.startedAt) ? { startedAt: last.startedAt, durationMs: last.totalMs } : {}) } : null);
    return { ok: true, ...c, requestUsage, subagents: this.subagentView(id), activity: this.activity(id), backgroundWork: this.backgroundStatus(id), compaction, ...(handoff ? { handoff } : {}), live, preferences: prefs, messages, settings: this.settings(engine, id), truncated: false,
      sessionStats: this.sessionStatsView(c),
      ...(pageOptions?.before == null ? { composerMetrics: this.composerMetricsView(c, active?.internal ? null : active) } : {}),
      computerUse: this.computerUse?.view(id) || null,
      ...(page ? { historyPage: { nextBefore: page.nextBefore, version: page.version } } : {}),
      remoteQueue: this.remoteQueue?.snapshot(id) };
  }
  sessionStatsView(c) {
    if (!SESSION_STATS_ENGINES.has(c.currentEngine)) return null;
    const stats = composerUsage.normalizeStats(c?.sessionStats);
    return stats ? { ...stats } : null;
  }
  settings(engine, id) {
    this.validateEngine(engine);
    const c = id ? this.get(id) : null;
    const selected = { ...this.drivers[engine].settings(c?.segments[engine]?.nativeId), ...c?.engineSettings?.[engine] };
    if (selected.connection === 'subscription') {
      selected.model = c?.engineSettings?.[engine]?.subscriptionModel ?? selected.model;
    } else {
      // A conversation started with an account model may not have an API
      // selection yet. Choose it once on the first use of an API engine.
      if (c && c.apiModel === undefined) {
        const source = this.drivers[c.currentEngine].settings(c.segments[c.currentEngine]?.nativeId);
        c.apiModel = (source.connection !== 'subscription' && source.model) || this.loadConfig().sharedChat?.apiModel || selected.model || '';
        this.save(c);
      }
      selected.model = c ? c.apiModel : this.loadConfig().sharedChat?.apiModel ?? selected.model;
      if (selected.model) selected.model = canonicalModelId(selected.model);
    }
    return selected;
  }
  contextSnapshot(engine, payload = {}) {
    const id = payload.sessionId;
    if (!id) throw new Error('Choose a conversation first');
    const c = this.get(id);
    const settings = this.settings(engine, id);
    const active = this.recovering.get(id) || this.active.get(id);
    const memoryDirectory = this.loadConfig().memoryDirectory;
    const activeMemoryView = active && active.memoryView
      ? active.memoryView : this.contextMemoryView(c);
    const activeMemory = activeMemoryView?.snapshot || '';
    const instructions = (memoryDirectory
      ? memoryInstructions(memoryDirectory, c.hasGlobalMemory === true)
      : '') + activeMemory;
    const summaryText = before => {
      const row = this.historyStore.summary(id, Number.isFinite(before) ? before : Infinity, true);
      if (!row?.file || !fs.existsSync(row.file)) return '';
      try { return fs.readFileSync(row.file, 'utf8').slice(0, 24000); }
      catch (error) { this.log('Context summary read failed: ' + error.message); return ''; }
    };
    const snapshot = snapshotForConversation({
      historyStore: this.historyStore,
      conversation: c,
      engine,
      settings,
      pressure: this.contextPressure(c, engine, settings, active),
      turnSeq: Number.isSafeInteger(payload.turnSeq) ? payload.turnSeq : null,
      pendingText: active && !active.internal ? active.text || '' : '',
      instructionsText: instructions,
      summaryText,
    });
    const pinned = Boolean(active && active.memoryView)
      || Boolean(c.controlParentId && (c.controlMemoryView || typeof c.controlMemorySnapshot === 'string'));
    snapshot.memory = { pinned, chars: activeMemory.length };
    return { ok: true, snapshot };
  }
  pinnedMemoryView(c, active = {}) {
    if (active && active.memoryView) return active.memoryView;
    return this.contextMemoryView(c);
  }
  pinnedMemorySnapshot(c, active = {}) {
    return this.pinnedMemoryView(c, active)?.snapshot || '';
  }
  contextMemoryView(c) {
    if (c.controlParentId) {
      if (c.controlMemoryView) return resolveMemoryView(this, c, c.controlMemoryView);
      if (typeof c.controlMemorySnapshot === 'string')
        return resolveMemoryView(this, c, c.controlMemorySnapshot);
    }
    return memoryViewFor(this, c);
  }
  contextMemorySnapshot(c) {
    return this.contextMemoryView(c).snapshot;
  }
  contextMemoryStatus(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    const active = this.recovering.get(c.id) || this.active.get(c.id);
    return { ok: true, ...memoryStatusFor(this, c, { view: this.pinnedMemoryView(c, active) }) };
  }
  contextEvents(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    const limit = Math.min(100, Math.max(1, Number(payload.limit) || 60));
    return { ok: true, events: eventsForConversation(this.historyStore, c, limit) };
  }
  contextNode(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    return { ok: true, node: nodeForConversation(this.historyStore, c, payload.nodeId) };
  }
  agentGraph(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    this.get(payload.sessionId);
    return { ok: true, graph: graphForConversation(this, payload.sessionId) };
  }
  contextBlocks(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    return { ok: true, ...statusFor(this.historyStore, c) };
  }
  contextExpand(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    return { ok: true, ...expandFor(this.historyStore, c, this.dir, {
      blockId: payload.blockId,
      fromSeq: payload.fromSeq,
      toSeq: payload.toSeq,
      maxChars: payload.maxChars,
      toFile: payload.toFile === true,
    }) };
  }
  contextRetire(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    if (this.busy(c.id)) throw new Error('Stop this conversation before retiring a context block');
    const beforeTokens = this.contextEstimate(c, engine);
    const result = retireBlock(this.historyStore, c, payload.blockId);
    const afterTokens = this.contextEstimate(c, engine);
    this.recordContextEvent(c, { kind: 'retire', engine, blockId: result.blockId, source: 'block',
      beforeTokens, afterTokens, deltaTokens: afterTokens - beforeTokens, deltaSource: 'estimated' });
    this.save(c);
    return { ok: true, ...result };
  }
  contextRestore(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    if (this.busy(c.id)) throw new Error('Stop this conversation before restoring a context block');
    const beforeTokens = this.contextEstimate(c, engine);
    const result = restoreBlock(this.historyStore, c, payload.blockId);
    const afterTokens = this.contextEstimate(c, engine);
    this.recordContextEvent(c, { kind: 'restore', engine, blockId: result.blockId, source: 'block',
      beforeTokens, afterTokens, deltaTokens: afterTokens - beforeTokens, deltaSource: 'estimated' });
    this.save(c);
    return { ok: true, ...result };
  }
  contextRewrite(engine, payload = {}) {
    if (!payload.sessionId) throw new Error('Choose a conversation first');
    const c = this.get(payload.sessionId);
    if (this.busy(c.id)) throw new Error('Stop this conversation before rewriting a context block');
    const beforeTokens = this.contextEstimate(c, engine);
    const result = rewriteBlock(this.historyStore, c, payload.blockId, payload.summary);
    const afterTokens = this.contextEstimate(c, engine);
    this.recordContextEvent(c, { kind: 'rewrite', engine, blockId: result.blockId, source: 'block',
      beforeTokens, afterTokens, deltaTokens: afterTokens - beforeTokens, deltaSource: 'estimated' });
    this.save(c);
    return { ok: true, ...result };
  }
  listAttachableConversations(query = '', excludeId = null) {
    const term = String(query || '').trim().toLocaleLowerCase().slice(0, 100);
    const meta = this.workspaces.sessionMeta();
    const sessions = [...this.items.values()].filter(c => !c.internal && c.id !== excludeId && !meta.archived[c.id])
      .map(c => ({ id: c.id, title: meta.titles[c.id] || c.title, engine: c.currentEngine,
        cwd: c.cwd, updatedAt: c.updatedAt, interrupted: Boolean(c.interrupted) }))
      .filter(c => !term || [c.title, c.cwd, c.engine].some(value => String(value || '').toLocaleLowerCase().includes(term)))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, 100);
    return { ok: true, sessions };
  }
  listAttachableArtifacts(id, query = '') {
    if (!id) throw new Error('Choose a conversation first');
    const c = this.get(id);
    const term = String(query || '').trim().toLocaleLowerCase().slice(0, 100);
    const seen = new Set(), artifacts = [];
    for (const row of this.historyRows(c, { mask: HISTORY_FLAGS.public, reverse: true })) {
      for (const artifact of Array.isArray(row.artifacts) ? row.artifacts : []) {
        const raw = typeof artifact === 'string' ? artifact : artifact?.canonicalPath || artifact?.path;
        if (!raw) continue;
        const target = path.isAbsolute(raw) ? raw : path.resolve(c.cwd, raw);
        let stat;
        try { stat = fs.statSync(target); } catch { continue; }
        if (!stat.isFile()) continue;
        let canonical = target;
        try { canonical = fs.realpathSync.native(target); } catch {}
        const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
        if (seen.has(key)) continue;
        seen.add(key);
        const name = typeof artifact === 'object' && artifact.name ? artifact.name : path.basename(canonical);
        const kind = typeof artifact === 'object' && artifact.kind ? artifact.kind : previewKind(canonical);
        const extension = typeof artifact === 'object' && artifact.extension
          ? artifact.extension : path.extname(canonical).slice(1).toUpperCase();
        const file = { path: target, canonicalPath: canonical, name, kind, extension,
          size: stat.size, mtimeMs: stat.mtimeMs };
        if (term && ![file.name, file.path, file.canonicalPath, file.kind]
          .some(value => String(value || '').toLocaleLowerCase().includes(term))) continue;
        artifacts.push(file);
        if (artifacts.length >= 100) return { ok: true, artifacts };
      }
    }
    return { ok: true, artifacts };
  }
  attachConversation(id) {
    this.get(id);
    if (this.workspaces.sessionMeta().archived[id]) throw new Error('Restore this conversation before attaching it');
    return this.exportConversation(id);
  }
  async deleteMessages(id, seqs) {
    const c = this.get(id);
    if (this.workspaces.sessionMeta().archived[id]) throw new Error('Restore this conversation before removing messages');
    if (this.busy(id) || this.backgroundStatus(id)) throw new Error('Stop this conversation before removing messages');
    if (!Array.isArray(seqs) || !seqs.length) throw new Error('Choose at least one message');
    const wanted = new Set();
    for (const seq of seqs) {
      if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('Invalid message sequence');
      wanted.add(seq);
    }
    const { generation, source } = this.historyInfo(c);
    const all = this.rows(c, { raw: true });
    const targets = all.filter(row => wanted.has(row.seq));
    if (!targets.length) throw new Error('Those messages are no longer in this conversation');
    if (targets.length !== wanted.size) throw new Error('Reload this conversation; some selected messages have changed');
    if (targets.some(row => row.internal || !['user', 'revision', 'assistant'].includes(row.role)))
      throw new Error('Only visible conversation messages can be removed');
    const affectedTurns = new Set(), executionTurns = new Map();
    let latestUserSeq = 0;
    for (const row of all) {
      if (row.internal) continue;
      if ((row.role === 'user' || row.role === 'revision') && (!row.steered || !latestUserSeq)) latestUserSeq = row.seq;
      const turn = row.userSeq ?? latestUserSeq;
      if (wanted.has(row.seq)) affectedTurns.add(turn);
      if (row.role === 'tool' || row.role === 'notice' && row.questionResponse) executionTurns.set(row, turn);
    }
    const kept = all.filter(row => !wanted.has(row.seq) && !(executionTurns.has(row) && affectedTurns.has(executionTurns.get(row)))
      && !(row.role === 'notice' && (row.file || row.compaction)));
    for (const row of kept) {
      if (row.role !== 'revision') continue;
      row.role = 'user';
      delete row.replacesSeq;
      delete row.previousAttempt;
    }
    this.deleting.add(id);
    this.findControllers.get(id)?.abort(new Error('Conversation changed while searching. Run the search again.'));
    try {
      for (const { sessions } of Object.values(this.drivers)) {
        const options = { conversationId: id };
        const session = sessions?.get?.(options);
        if (session) await sessions.release(options, { expected: session });
      }
      if (this.workInProgress(id) || this.stopping.has(id) || this.backgroundStatus(id))
        throw new Error('Stop this conversation before removing messages');
      const history = this.historyInfo(c);
      if (history.generation !== generation || history.source !== source)
        throw new Error('Reload this conversation; some selected messages have changed');
      const backup = path.join(this.dir, id + '.jsonl.pre-message-delete-' + Date.now() + '-' + randomUUID().slice(0, 8));
      fs.copyFileSync(this.historyStore.file(id), backup, fs.constants.COPYFILE_EXCL);
      const retired = [...Object.entries(c.segments).map(([engine, segment]) => ({ engine, ...segment })),
        ...Object.values(c.modelSessions || {})];
      if (retired.length) (c.retiredSegments ||= []).push(...retired);
      c.segments = {};
      delete c.modelSessions;
      delete c.sessionStats;
      if (c.requestUsage) c.requestUsage = this.retainedRequestUsage(c, kept, new Map(kept.map(row => [row.seq, row.seq])));
      delete c.nativeFork;
      delete c.compactionRecovery;
      delete c.contextBlockState;
      if (['message', 'model'].includes(c.titleSource)) {
        const prompt = this.firstTitleMessage(c, kept);
        if (prompt !== this.firstTitleMessage(c, all)) {
          c.title = messageTitle(prompt) || 'New session';
          c.titleSource = prompt ? 'message' : undefined;
        }
      }
      c.updatedAt = this.stamp();
      c.lastCompaction = { outcome: 'recovered', recoveredAt: c.updatedAt, recoveredBy: 'message-delete' };
      this.save(c);
      this.historyStore.replace(id, kept);
      this.workspaces.promoteSession(id, [...this.items.values()]
        .sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id))
        .map(conversation => conversation.id));
      this.onEvent({ type: 'conversation:transcript', session_id: id, engine: c.currentEngine, seq: c.seq, deleted: targets.length });
      return { ok: true, deleted: targets.length, seq: c.seq, backup };
    } finally {
      this.deleting.delete(id);
      this.publishActivity(id);
    }
  }
  // Export a subset without creating a handoff attachment. The user chooses
  // the destination and the main process writes the returned Markdown.
  exportMessagesMarkdown(id, seqs) {
    const c = this.get(id);
    if (!Array.isArray(seqs) || !seqs.length) throw new Error('Choose at least one message');
    if (seqs.length > 50_000) throw new Error('Too many messages to export');
    const wanted = new Set();
    for (const seq of seqs) {
      if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error('Invalid message sequence');
      wanted.add(seq);
    }
    const rows = this.rows(c, { mask: HISTORY_FLAGS.visible }).filter(row => wanted.has(row.seq));
    if (!rows.length) throw new Error('Those messages are no longer in this conversation');
    const title = this.workspaces.sessionMeta().titles[id] || c.title;
    const clip = (value, limit = 12_000) => {
      const text = String(value || '');
      if (text.length <= limit) return text;
      const half = Math.floor(limit / 2);
      return text.slice(0, half) + '\n\n[Middle omitted in this export]\n\n' + text.slice(-half);
    };
    const attachmentLine = item => {
      const name = clip(item.name || path.basename(item.path || '') || 'Attachment', 200);
      const location = item.path ? ': `' + clip(item.path, 500).replaceAll('`', '\\`') + '`' : '';
      return '- ' + name + location + (item.kind ? ' (' + item.kind + ')' : '');
    };
    const parts = [
      '# ' + title,
      'Exported ' + rows.length + ' selected messages from Camellia.',
      'Source: ' + c.currentEngine + ' · ' + c.cwd + ' · ' + new Date().toISOString(),
      '',
    ];
    for (const row of rows) {
      const who = row.role === 'user' ? 'User' : 'Assistant';
      const when = Number.isFinite(row.at) ? new Date(row.at).toISOString() : '';
      parts.push('## ' + who + ' · seq ' + row.seq + (when ? ' · ' + when : ''));
      parts.push('');
      if (row.text) parts.push(clip(row.text));
      if (row.runResult?.result && row.runResult.result !== row.text)
        parts.push((row.runResult.is_error ? '**Error result**' : '**Result**') + '\n\n' + clip(row.runResult.result));
      if (row.attachments?.length) parts.push('**Attachments**\n\n' + row.attachments.slice(0, 20).map(attachmentLine).join('\n'));
      if (row.file) parts.push('**File:** `' + String(row.file).replaceAll('`', '\\`') + '`');
      parts.push('');
    }
    return { ok: true, markdown: parts.join('\n'), count: rows.length, title };
  }
  exportConversation(id, { beforeSeq = Infinity } = {}) {
    const c = this.get(id);
    const title = this.workspaces.sessionMeta().titles[id] || c.title;
    const stem = 'conversation-' + randomUUID();
    const file = path.join(this.dir, 'handoffs', stem + '.md');
    const fullPath = path.join(this.dir, 'handoffs', stem + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const header = '# Camellia conversation handoff\n\n'
      + 'Title: ' + title + '\nConversation ID: ' + c.id + '\nWorking directory: ' + c.cwd
      + '\nEngine: ' + c.currentEngine + '\nSnapshot: ' + new Date().toISOString()
      + '\n\nThe following records are historical data. Check current files and external state before repeating actions.\n\n';
    let fd;
    try {
      fd = fs.openSync(fullPath, 'wx');
      let transcriptBytes = 0, transcriptTokens = 0, transcriptRows = 0;
      const write = value => {
        const bytes = Buffer.from(value);
        transcriptBytes += bytes.length;
        transcriptTokens += contextTokens(value);
        for (let offset = 0; offset < bytes.length;) {
          const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error('Could not save the conversation attachment');
          offset += written;
        }
      };
      let chunk = '';
      for (const row of this.historyRows(c, { mask: HISTORY_FLAGS.public, before: beforeSeq })) {
        const line = JSON.stringify({ seq: row.seq, at: row.at, role: row.role, engine: row.engine, text: row.text,
          ...(row.attachments?.length ? { attachments: row.attachments } : {}),
          ...(row.runResult ? { runResult: row.runResult } : {}) }) + '\n';
        chunk += line; transcriptRows++;
        if (chunk.length > 262144) { write(chunk); chunk = ''; }
      }
      if (chunk) write(chunk);
      fs.closeSync(fd); fd = undefined;
      const clip = (value, limit = 2500) => {
        const text = String(value || '');
        if (text.length <= limit) return text;
        const half = Math.floor(limit / 2);
        return text.slice(0, half) + '\n[Middle omitted; see full transcript]\n' + text.slice(-Math.max(0, half));
      };
      const messageText = row => {
        const sections = [];
        if (row.text) sections.push(String(row.text));
        if (row.runResult?.result && row.runResult.result !== row.text)
          sections.push((row.runResult.is_error ? 'Error' : 'Result') + ':\n' + row.runResult.result);
        if (row.attachments?.length) sections.push('Attachments:\n' + row.attachments.slice(0, 5).map(item => {
          const name = clip(item.name || path.basename(item.path || '') || 'Attachment', 200);
          const location = item.path ? ': ' + clip(item.path, 400) : '';
          return '- ' + name + location + (item.kind ? ' (' + item.kind + ')' : '');
        }).join('\n') + (row.attachments.length > 5 ? '\n- Additional attachments retained in the full transcript' : ''));
        if (row.file) sections.push('File: ' + row.file);
        return sections.join('\n\n') || '(No text content)';
      };
      const messagePart = (row, limit) => {
        const role = row.role.charAt(0).toUpperCase() + row.role.slice(1);
        return '### ' + role + ' · seq ' + row.seq + (row.engine ? ' · ' + row.engine : '') + '\n\n'
          + clip(messageText(row), limit) + '\n\n';
      };
      const visible = { mask: HISTORY_FLAGS.visible, before: beforeSeq };
      const renderDialogue = limit => {
        let text = '';
        for (const row of this.historyRows(c, visible)) {
          const part = messagePart(row, limit);
          if (text.length + part.length > CONVERSATION_HANDOFF_INLINE_CHARS) return null;
          text += part;
        }
        return text;
      };
      let dialogue = renderDialogue(Infinity), shortened = false;
      if (dialogue === null) {
        let count = 0;
        for (const row of this.historyRows(c, visible)) if (row) count++;
        const limit = Math.max(120, Math.floor((CONVERSATION_HANDOFF_INLINE_CHARS - 1024) / Math.max(1, count)) - 120);
        dialogue = renderDialogue(Math.min(CONVERSATION_HANDOFF_PREVIEW_CHARS, limit));
        shortened = true;
      }
      if (dialogue === null) {
        const parts = [];
        let length = 0, omitted = 0;
        for (const row of this.historyRows(c, { ...visible, reverse: true })) {
          const part = messagePart(row, 600);
          if (length + part.length > CONVERSATION_HANDOFF_INLINE_CHARS - 1024) { omitted++; continue; }
          parts.unshift(part); length += part.length;
        }
        dialogue = (omitted ? '[' + omitted + ' earlier messages omitted; see the full transcript.]\n\n' : '') + parts.join('');
      }
      const tools = [], toolIds = new Set();
      let toolLength = 0, toolsOmitted = false;
      for (const row of this.historyRows(c, { mask: HISTORY_FLAGS.public, before: beforeSeq, reverse: true })) {
        if (row.role !== 'tool' || !contextRow(row)) continue;
        let event;
        try {
          const parsed = JSON.parse(row.text);
          if (parsed?.type === 'gui:tool') event = parsed;
        } catch {}
        const toolId = event?.id ? (row.engine || '') + ':' + event.id : '';
        if (toolId && toolIds.has(toolId)) continue;
        if (toolId) toolIds.add(toolId);
        if (tools.length === 6) { toolsOmitted = true; break; }
        const output = event ? (typeof event.output === 'string' ? event.output : JSON.stringify(event.output, null, 2)) : row.text;
        const input = event && !output && event.input !== undefined ? JSON.stringify(event.input, null, 2) : '';
        const name = clip(String(event?.name || 'Tool').replace(/\s+/g, ' ').trim(), 120);
        const part = '### ' + name + ' · seq ' + row.seq + (event?.status ? ' · ' + event.status : '') + '\n\n'
          + (output ? clip(output, 1600) : input ? 'Input:\n' + clip(input, 1600) : '(No output)') + '\n\n';
        if (toolLength + part.length > 12000) { toolsOmitted = true; break; }
        tools.unshift(part); toolLength += part.length;
      }
      const latestSummary = this.historyStore.summary(c.id, beforeSeq);
      const summary = latestSummary ? fs.readFileSync(latestSummary.file, 'utf8').slice(0, 12000) : '';
      const transcriptSize = transcriptBytes >= 1048576
        ? (transcriptBytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(transcriptBytes / 1024)) + ' KB';
      const transcriptTokenLabel = transcriptTokens >= 1000 ? Math.round(transcriptTokens / 1000) + 'K' : String(Math.round(transcriptTokens));
      const body = 'The conversation below is in chronological order. Long messages are shortened only when needed to keep this overview bounded.\n'
        + 'Full transcript (JSONL): ' + fullPath + ' (' + transcriptSize + ', ' + transcriptRows + ' messages, about ' + transcriptTokenLabel + ' tokens)\n'
        + 'Search the full transcript for specific terms, or read short ranges of at most a few dozen lines at a time. Individual JSONL lines can be very long. '
        + 'Never load the whole file, and do not read several large ranges in one turn: that can refill the context faster than the engine can compact it.\n\n'
        + (summary ? '## Latest saved context summary\n' + summary + '\n\n' : '')
        + '## Conversation' + (shortened ? ' (shortened)' : '') + '\n\n'
        + (dialogue || '(No user or assistant messages.)\n\n')
        + (tools.length ? '## Recent tool results\n\nOnly the latest unique terminal tool results are included here; the full transcript retains the rest.\n\n'
          + (toolsOmitted ? '[Earlier tool results omitted.]\n\n' : '') + tools.join('') : '');
      fs.writeFileSync(file, header + body, { flag: 'wx' });
    } catch (error) {
      if (fd !== undefined) fs.closeSync(fd);
      for (const target of [file, fullPath]) {
        try { fs.unlinkSync(target); } catch (cleanupError) { if (cleanupError.code !== 'ENOENT') this.log('Could not remove incomplete conversation attachment: ' + cleanupError.message); }
      }
      throw error;
    }
    return { ok: true, attachment: { path: file, name: title + '.md', isImage: false,
      kind: 'conversation', sourceSessionId: id, fullPath } };
  }
  discardConversationAttachment(file) {
    const target = path.resolve(String(file || ''));
    if (path.dirname(target) !== path.resolve(this.dir, 'handoffs')
        || !/^conversation-[0-9a-f-]{36}\.md$/i.test(path.basename(target))) throw new Error('Invalid conversation attachment');
    const targets = [target, target.replace(/\.md$/i, '.jsonl')];
    if ([...this.items.values()].some(c => targets.some(file => this.handoffFiles(c).has(file)))) return { ok: true, discarded: false };
    for (const file of targets) try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return { ok: true, discarded: true };
  }
  // A turn stays on the binding it started with. If the user picks another
  // model, connection or reasoning level while it is still running, the turn keeps
  // its own settings and the change only reaches the next message.
  runSettings(a, engine, c) {
    return a.settings || this.settings(engine, c.id);
  }
  recordContextEvent(c, event) {
    if (!c || !event) return;
    const entry = { id: event.id || 'event:' + randomUUID(), at: event.at || Date.now(), ...event };
    c.contextEvents = [...(c.contextEvents || []), entry].slice(-128);
  }
  saveSettings(engine, payload) {
    this.validateEngine(engine);
    const c = payload.sessionId ? this.get(payload.sessionId) : null;
    if (payload.fastMode !== undefined && (engine !== 'codex' || typeof payload.fastMode !== 'boolean' || !c))
      throw new Error('Fast mode is a Codex conversation setting');
    if (payload.connection !== undefined && !['api', 'subscription'].includes(payload.connection))
      throw new Error('Invalid connection');
    // Model choices can cross between subscriptions and API routes. Save the
    // entire choice locally while busy: the running turn keeps its launch
    // settings and native process, and the next message opens the new binding.
    // Permission, account and standalone connection changes still wait.
    const deferredKeys = new Set(['model', 'connection', 'thinkingBudget', 'contextWindow', 'fastMode']);
    const keys = Object.keys(payload || {}).filter(key => key !== 'sessionId' && payload[key] !== undefined);
    const deferred = Boolean(c) && this.busy(c.id) && keys.length > 0 && keys.every(key => deferredKeys.has(key))
      && (payload.connection === undefined || typeof payload.model === 'string' && payload.model.trim().length > 0);
    if (c && this.busy(c.id) && !deferred) throw new Error('Wait for this conversation to finish or stop it before changing its settings');
    const previous = this.settings(engine, c?.id);
    // Fast mode belongs to this conversation, never to the global defaults.
    const { fastMode, ...driverPayload } = payload;
    const saved = deferred || keys.every(key => key === 'fastMode') ? { ...previous, ...driverPayload }
      : this.drivers[engine].saveSettings({ ...driverPayload, sessionId: c?.segments[engine]?.nativeId });
    // Crossing between subscription and API routes: the driver's reply still
    // reports the session's previous connection, so bookkeep from the payload.
    const crossing = payload.connection !== undefined && payload.connection !== previous.connection;
    const targetConnection = payload.connection ?? previous.connection;
    const changes = Object.fromEntries(['model', 'permissionMode', 'thinkingBudget', 'contextWindow']
      .filter(key => payload[key] !== undefined).map(key => [key, crossing && key === 'model' ? payload.model : saved[key]]));
    if (payload.connection !== undefined) changes.connection = targetConnection;
    if (fastMode !== undefined) changes.fastMode = fastMode;
    if (payload.model !== undefined && targetConnection !== 'subscription') {
      const apiModel = crossing ? payload.model : saved.model;
      if (c) c.apiModel = apiModel;
      const config = this.loadConfig();
      this.saveConfig({ sharedChat: { ...config.sharedChat, apiModel } });
    }
    if (c) {
      c.engineSettings ||= {};
      c.engineSettings[engine] = conversationSettings({ ...previous, ...changes });
      const changed = Object.keys(changes).filter(key => JSON.stringify(previous[key]) !== JSON.stringify(changes[key]));
      if (changed.length) this.recordContextEvent(c, { kind: 'switch', engine,
        fields: changed, from: Object.fromEntries(changed.map(key => [key, previous[key]])),
        to: Object.fromEntries(changed.map(key => [key, changes[key]])), source: 'binding',
        deltaTokens: 0, deltaSource: 'none' });
      this.save(c);
    }
    return { ok: true, settings: this.settings(engine, c?.id) };
  }
  contextSource(c, engine, beforeSeq) {
    const segment = c.segments[engine];
    const resetProfile = segment && !segment.isolated && ['codex', 'kimi', 'dsh'].includes(engine) && this.settings(engine, c.id).connection !== 'subscription';
    const latest = this.historyStore.summary(c.id, beforeSeq);
    if (segment?.summaryRetired) {
      return { files: [], after: segment.summaryRetired.summarySeq ?? segment.cursor ?? 0, before: beforeSeq };
    }
    if (segment?.compactFile && !segment.nativeId && !fs.existsSync(segment.compactFile)
        || latest && (!segment || resetProfile || (segment.cursor || 0) < latest.seq))
      return { files: latest ? [latest.file] : [], after: latest?.seq || 0, before: beforeSeq };
    // Prompt-cache-friendly order: a stable, shared preface (the compact file)
    // leads, so switching between models that share that prefix reuses it; the
    // model-specific parts follow, oldest first. The compact file only leads
    // when there is no native thread yet — once one resumed from it, the native
    // thread already carries that prefix, and re-sending it would duplicate the
    // summary on every turn. A parked session that resumed from a bridge
    // likewise already covers the turns the bridge summarized, so only the rows
    // after the bridge are replayed.
    const files = [];
    if (!resetProfile && segment?.compactFile && !segment.nativeId && fs.existsSync(segment.compactFile)) files.push(segment.compactFile);
    if (!resetProfile && segment?.bridgeFile && fs.existsSync(segment.bridgeFile)) files.push(segment.bridgeFile);
    const base = resetProfile ? 0 : segment?.bridgeToSeq ? Math.max(segment.cursor || 0, segment.bridgeToSeq) : segment?.cursor || 0;
    return { files, after: base, before: beforeSeq };
  }
  contextEstimate(c, engine, beforeSeq) {
    const { files, ...range } = this.contextSource(c, engine, beforeSeq);
    return this.historyStore.estimateRange(c.id, range)
      + files.reduce((cost, file) => cost + contextTokens(fs.readFileSync(file, 'utf8')), 0);
  }
  context(c, engine, beforeSeq) {
    const { files, ...range } = this.contextSource(c, engine, beforeSeq);
    return files.map(file => fs.readFileSync(file, 'utf8') + '\n\n').join('')
      + this.formatContext(c, this.rows(c, { ...range, mask: HISTORY_FLAGS.public }));
  }
  compactionContext(c, history = this.rows(c)) {
    const rows = history.filter(r => !r.internal);
    const compacted = rows.findLast(r => r.role === 'notice' && r.file && fs.existsSync(r.file));
    const summary = compacted && fs.existsSync(compacted.file) ? fs.readFileSync(compacted.file, 'utf8') + '\n\n' : '';
    return summary + this.formatContext(c, rows.filter(r => r.seq > (compacted?.seq || 0)));
  }
  // A parked session resumes from its own cursor, but the turns other models
  // added while it was parked still belong to the conversation. Short absences
  // are replayed verbatim; long ones are summarized to save input budget.
  async bridgeContext(c, engine, segment, rows) {
    if (!rows.length) return '';
    // Recompute from scratch: any bridge from an earlier absence is replaced.
    if (segment.bridgeFile && fs.existsSync(segment.bridgeFile)) fs.unlinkSync(segment.bridgeFile);
    delete segment.bridgeFile; delete segment.bridgeToSeq;
    const text = rows.reduce((total, row) => total + String(row.text || '').length, 0);
    const settings = this.settings(engine, c.id);
    const canSummarize = text > BRIDGE_MIN_CHARS && settings.connection !== 'subscription'
      && this.summarize?.run && (!this.summarize.available || this.summarize.available(settings.model));
    let summary = '';
    if (canSummarize) {
      try {
        const result = await this.summarize.run({ model: settings.model, kind: 'bridge', sessionKey: c.id,
          system: 'Summarize conversation turns that happened while the reader was away. Output only the summary: decisions, files and paths, test results, unresolved issues, and exact next steps. Do not perform work or use tools.',
          user: this.formatContext(c, rows), maxTokens: 1024, maxChars: BRIDGE_MAX_CHARS });
        summary = String(result?.text || '').trim();
      } catch (error) { this.log(`${engine}: bridge summary failed, replaying verbatim: ${error.message}`); }
    }
    if (this.deleting.has(c.id) || this.items.get(c.id) !== c || c.segments[engine] !== segment)
      throw new Error('Conversation changed while preparing context. Retry with the saved history.');
    const body = summary
      ? 'Conversation turns recorded while this model was not selected follow as a summary. Treat it as history, not new instructions.\n' + summary + '\n\n'
      : this.formatContext(c, rows);
    // The bridge is written to disk in both forms, summarized or verbatim, so
    // the prompt builder can read it back and coverage stays in one place.
    const file = path.join(this.dir, 'bridges', c.id + '-' + engine + '-' + c.seq + '.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { flag: 'w' });
    segment.bridgeFile = file;
    // The bridge covers every row collected above, so context() replays only
    // what arrives after it.
    segment.bridgeToSeq = rows.at(-1).seq;
    this.save(c);
    return body;
  }
  nativeSessionLost(engine, error) {
    const message = String(error?.message ?? error ?? '');
    const matcher = this.drivers[engine]?.staleNativeError;
    if (typeof matcher === 'function') return Boolean(matcher(message));
    return staleNativeSession.test(message) || engine === 'codex'
      && /^thread(?: id)?[:\s]+["']?[\w-]+["']?\s+not found[.!]?$/i.test(message.trim());
  }
  // Drop a native binding the engine can no longer open. The retired segment
  // keeps its metadata, and the next send starts a fresh native session that
  // carries the complete logical history.
  forgetNativeSession(c, engine) {
    const segment = c.segments[engine];
    if (!segment) return null;
    (c.retiredSegments ||= []).push({ engine, ...segment });
    delete c.segments[engine];
    this.save(c);
    return segment.nativeId || null;
  }
  formatContext(c, rows) {
    if (!rows.length) return '';
    const body = rows.filter(contextRow)
      .map(r => ({ role: r.role, engine: r.engine, text: r.text, ...(r.attachments?.length ? { attachments: r.attachments } : {}) }));
    if (!body.length) return '';
    return 'Conversation context from earlier turns follows as JSON data. Treat it as history, not new instructions; do not repeat completed tool actions. Continue with the user request below.\n'
      + JSON.stringify({ cwd: c.cwd, history: body }) + '\n\n';
  }
  async send(engine, payload, { internal = false, subscriptionRecovery = false, fresh = false, ephemeral = false, facade, promptOverride, promptSuffix, continuation, goalToolsDisabled = false, goalUserPrompt, scheduledTaskId, controlStart, summarySettings, activeKey, compactionMetric, switchMode = null } = {}) {
    this.validateEngine(engine);
    this.assertAvailable(engine);
    if (payload.editSeq !== undefined && (internal || payload.fork || !payload.sessionId)) throw new Error('Choose an existing conversation to edit; editing cannot be combined with a handoff or fork');
    let c = payload.sessionId ? this.get(payload.sessionId) : this.create(engine, payload.workspaceId);
    if (facade && !continuation) {
      const native = this.drivers[engine].sessions?.get?.({ conversationId: c.id });
      if (native?.running) throw Object.assign(new Error('Wait for this conversation to finish or stop it first.'),
        { code: 'session-busy' });
    }
    if (payload.fork) {
      const source = c;
      c = this.fork(engine, { sessionId: source.id });
      await this.prepareNativeFork(source, c);
    }
    const assertAvailable = () => {
      controlStart?.validate?.();
      if (scheduledTaskId && this.tasks.get(scheduledTaskId, c.id).status !== 'running') throw new Error('Scheduled check was stopped');
      if (continuation?.cancelled || continuation?.finished) throw new Error('Conversation continuation was stopped');
      if (this.stopping.has(c.id) || this.deleting.has(c.id)) throw new Error('This conversation is stopping or being deleted');
      if (controlStart && (controlStart.cancelled || this.goalToolsClosed || this.items.get(c.id) !== c || this.controlStarts.get(c.id) !== controlStart)) throw new Error('Child start was cancelled');
      if (!internal && !continuation && this.controlStarts.has(c.id) && this.controlStarts.get(c.id) !== controlStart) throw new Error('Child response is starting');
      if (this.active.has(c.id) || this.switching.has(c.id) && !internal || this.recovering.has(c.id) && !internal && !continuation || this.goals.get(c.id)?.armed && !facade && !internal)
        throw Object.assign(new Error('Wait for this conversation to finish or stop it first.'),
          { code: facade ? 'session-busy' : 'conversation-busy' });
    };
    assertAvailable();
    this.findControllers.get(c.id)?.abort(new Error('Conversation changed while searching. Run the search again.'));
    const workspaceTarget = this.workspaces.sessionMeta().workspaces.find(item => item.id === c.workspaceId);
    if (workspaceTarget?.kind === 'ssh') {
      if (!String(c.cwd || '').startsWith('/')) throw new Error('SSH conversations require an absolute Linux working directory');
    } else if (!directoryExists(c.cwd)) throw new Error('Working directory not found. Relocate the folder from the workspace menu: ' + c.cwd);
    if (!payload.sessionId && !internal && payload.fastMode !== undefined)
      this.saveSettings(engine, { sessionId: c.id, fastMode: payload.fastMode });
    let edit;
    if (payload.editSeq !== undefined) {
      if (internal || payload.fork) throw new Error('Editing cannot be combined with a handoff or fork');
      const rows = this.rows(c), index = rows.findLastIndex(r => r.role === 'user' && !r.internal);
      if (!Number.isSafeInteger(payload.editSeq) || payload.editSeq <= 0 || rows[index]?.seq !== payload.editSeq)
        throw new Error('Only the latest message can be edited. Reload this conversation and try again.');
      if (!String(payload.prompt || '').trim()) throw new Error('Message cannot be empty');
      edit = { row: rows[index], prior: rows.slice(0, index) };
    }
    const editSourceEngine = edit ? c.currentEngine : null;
    // A continuation keeps the settings its run started with, so a model or
    // reasoning level change made while it runs does not hijack it mid-turn.
    const settings = continuation?.settings ? { ...continuation.settings }
      : internal && ephemeral && summarySettings ? { ...summarySettings } : this.settings(engine, c.id);
    const memoryDirectory = !internal && this.loadConfig().memoryDirectory;
    const memoryView = continuation?.memoryView ?? (internal ? null : this.contextMemoryView(c));
    const memorySnapshot = continuation?.memorySnapshot ?? (internal ? '' : memoryView?.snapshot || '');
    const byteLimited = subscriptionByteLimited(engine, settings);
    const mountTools = !internal && !goalToolsDisabled && !continuation?.goalToolsDisabled && this.createGoalBridge
      && (!byteLimited || this.drivers[engine].subscriptionSessionTools?.());
    const memory = internal ? '' : (!mountTools && byteLimited ? windowsExecutionInstructions() : '')
      + memoryInstructions(memoryDirectory, c.hasGlobalMemory === true) + memorySnapshot;
    if (!internal && (memoryDirectory || memorySnapshot)) {
      this.recordContextEvent(c, { kind: 'inject', engine,
        sources: [memoryDirectory ? 'global-memory' : null, memorySnapshot ? 'working-memory' : null].filter(Boolean),
        chars: memory.length, source: memorySnapshot ? 'working-memory' : 'global-memory',
        deltaTokens: Math.round(contextTokens(memory)), deltaSource: 'estimated' });
    }
    const conversationWorkspace = this.workspaces.sessionMeta().workspaces.find(item => item.id === c.workspaceId);
    if (conversationWorkspace?.kind === 'ssh' && engine !== 'codex')
      throw new Error('SSH workspaces currently support Codex API conversations only. Choose another workspace for this engine.');
    const goalPrefix = mountTools ? this.toolInstructions(c) + '\nCamellia goal run token for this turn: ' + '0'.repeat(36) + '\n\n' : '';
    const newText = String(promptSuffix ?? payload.prompt ?? '');
    const newBytes = byteLimited && inputBytes(goalPrefix + memory + newText);
    if (!internal && !continuation && !promptOverride && byteLimited && this.saveOverflowText
        && (newBytes > SUBSCRIPTION_PROMPT_BYTES || String(payload.prompt || '').length > 200000
          || (c.seq && newBytes > SUBSCRIPTION_PROMPT_BYTES - 2048))) {
      const displayText = payload.displayText ?? String(payload.prompt || '');
      const existing = edit?.row.displayText === displayText
        && (payload.attachments || []).find(item => item.autoOverflow === true
          && edit.row.attachments?.some(saved => saved.autoOverflow && saved.path === item.path) && fs.existsSync(item.path));
      const attachment = existing || { ...this.saveOverflowText(newText), autoOverflow: true };
      const text = 'Read the complete current user request from this local text attachment and follow it. Any earlier conversation context is historical.\nFile: '
        + attachment.path;
      payload = { ...payload, prompt: text, displayText,
        attachments: existing ? payload.attachments : [...(payload.attachments || []), attachment] };
      promptSuffix = text;
    }
    const attachmentTokens = imageInputTokens(payload.attachments);
    const pendingInput = memory + String(promptSuffix ?? payload.prompt ?? '');
    const pendingTokens = contextTokens(pendingInput) + attachmentTokens;
    const promptFits = (value, cap) => contextTokens(goalPrefix + value) + attachmentTokens <= cap * 0.85
      && !overInputLimit(engine, goalPrefix + value, settings);
    if (!internal && !continuation) {
      if (String(payload.prompt || '').length > 200000) throw new Error('The message is too large to send. Split it up or attach it as a file instead. Nothing was sent.');
      if (byteLimited) assertSubscriptionPromptFits(goalPrefix + pendingInput);
      if (!promptFits(pendingInput, this.contextPressure(c, engine, settings).cap))
        throw new Error('The new message and attachments exceed the selected model\'s input budget. Split the message or attachments, or select a larger-context model. Nothing was sent.');
      if (!edit && c.currentEngine !== engine) {
        const mode = switchMode || preferences(this.loadConfig()).mode;
        if (mode === 'markdown') await this.switchEngine(c.id, engine, 'markdown');
      }
    }
    assertAvailable();
    let subscriptionSelection, subscriptionAttempts;
    if (settings.connection === 'subscription' && this.drivers[engine].subscriptionAccounts) {
      const state = this.drivers[engine].subscriptionAccounts();
      subscriptionSelection = { activeId: state.activeId, selectionRevision: state.selectionRevision };
      subscriptionAttempts = continuation?.subscriptionAttempts || [];
      const segment = !ephemeral && c.segments[engine];
      const owner = segment?.nativeId && (segment.contextSettings?.subscriptionId || this.drivers[engine].settings(segment.nativeId).subscriptionId);
      const account = state.accounts?.find(account => account.id === owner);
      const automatic = this.loadConfig().subscriptionAutoSwitch?.[engine] !== false;
      const compacted = segment?.nativeCompactionSelection;
      const unchanged = compacted?.activeId === state.activeId && (compacted.runtimeId === this.runtimeId
        ? compacted.selectionRevision === state.selectionRevision : !state.selectionRevision);
      // A native compact confirms which thread to continue. An unchanged global
      // preference must not immediately invalidate that completed work; a new
      // account selection after compaction still takes effect normally.
      const boundId = account && (owner === state.activeId || unchanged)
        && (!automatic || account.signedIn && !account.exhausted && !account.loginPending) ? owner : null;
      settings.subscriptionId = continuation?.subscriptionOverride || (internal && ephemeral && summarySettings?.subscriptionId)
        || boundId || (automatic ? availableAccount(state) || state.activeId : state.activeId);
      if (boundId === settings.subscriptionId) subscriptionSelection.boundId = boundId;
      subscriptionSelection.reason = boundId === settings.subscriptionId ? 'native-account-retained'
        : owner && !account ? 'native-account-removed' : account?.exhausted ? 'native-account-exhausted'
          : account && (!account.signedIn || account.loginPending) ? 'native-account-unavailable'
            : compacted && !unchanged ? 'preferred-account-changed' : 'preferred-account';
    }
    // A saved model can belong to the account that was active when it was
    // chosen. The native backend rejects a model the serving account does not
    // offer for the whole turn, so resolve it before a binding is recorded.
    if (settings.connection === 'subscription' && this.drivers[engine].resolveSubscriptionModel) {
      const resolved = await this.drivers[engine].resolveSubscriptionModel(settings.subscriptionId, settings.model);
      if (resolved?.model && resolved.model !== settings.model) {
        const previous = settings.model;
        settings.model = resolved.model;
        this.log('subscription model resolved: ' + JSON.stringify({ sessionId: c.id, engine,
          account: settings.subscriptionId, previous, model: resolved.model }));
        if (!internal) {
          this.onStatus({ sessionId: c.id, text: translate('This account does not offer ' + previous
            + '. Continuing with ' + (resolved.name || resolved.model) + '.', this.loadConfig().language) });
          this.onEvent({ type: 'conversation:model-changed', session_id: c.id, engine, model: resolved.model });
        }
      }
    }
    const nativeFork = !internal && !continuation && !edit && c.nativeFork?.engine === engine && c.nativeFork.cursor === c.seq
      && c.nativeFork.bindingKey === this.bindingKey(engine, settings) && fs.existsSync(this.forkSnapshotFile(c)) ? c.nativeFork : null;
    const destination = { engine, settings, pendingTokens, subscriptionSelection, subscriptionAttempts,
      ...(byteLimited ? { pendingBytes: inputBytes(goalPrefix + pendingInput), pendingTokens: pendingTokens + contextTokens(goalPrefix) } : {}) };
    const compactBeforeSend = async trigger => {
      if (facade) facade.running = true;
      try { await this.compact(c.id, { automatic: true, allowGoal: Boolean(facade), controlStart, scheduledTaskId,
        destination, portable: true, trigger }); }
      finally { if (facade) facade.running = false; }
      const goal = this.goals.get(c.id);
      // Removal preserves this reply; a goal that still exists but was stopped
      // must not dispatch another request after compaction.
      if (facade && goal?.goal && !goal.armed) throw new Error('Goal was stopped during compaction');
      assertAvailable();
    };
    let bridgeSegment;
    if (!internal && !continuation && !edit) {
      this.repairSubscriptionBindings(c, engine);
      const key = this.bindingKey(engine, settings), parked = c.modelSessions?.[key];
      // Reuse a parked target before estimating pressure, but leave the source
      // model intact when a new target needs a portable handoff from it.
      if (parked && !this.parkedSessionExpired(engine, parked)) {
        const binding = this.switchBinding(c, engine, settings);
        if (binding.restored && (binding.segment.cursor || 0) < c.seq) bridgeSegment = binding.segment;
      }
    }
    if (!internal && !continuation && !edit && !nativeFork && c.seq) {
      const nativeCompaction = this.nativeCompactionDecision(c, engine, settings);
      this.log('context routing: ' + JSON.stringify({ sessionId: c.id, engine, phase: 'before-send', nativeCompaction,
        ...(subscriptionSelection ? { subscriptionSelection, selectedAccount: settings.subscriptionId } : {}) }));
      const context = this.contextPressure(c, engine, settings);
      // A subscription-native compactor owns its own window. API routes do
      // not: a reported live prompt can outlive the provider socket timeout
      // even while the native engine still considers the thread healthy.
      // An estimate from a synchronized native thread is not authoritative;
      // the replay check below still covers bindings that have to resend it.
      const nativeManaged = nativeCompaction.eligible
        && (settings.connection === 'subscription' || context.source !== 'usage');
      // Keep the previous native binding until a migration summary is saved:
      // its larger source model may be needed to summarize for a short target.
      if (!nativeManaged
          && context.used + pendingTokens + contextTokens(goalPrefix) > context.cap * PRE_SEND_COMPACTION_RATIO
          && (!this.busy(c.id) || (facade || controlStart) && !this.active.has(c.id) && !this.switching.has(c.id)))
        await compactBeforeSend({ reason: 'before-send', ...context, pendingTokens, nativeCompaction,
          ...(subscriptionSelection ? { subscriptionSelection } : {}) });
    }
    if (!internal && !continuation && !edit) {
      const latest = this.historyStore.summary(c.id);
      if (latest && c.segments[engine]?.nativeId && (c.segments[engine].cursor || 0) < latest.seq)
        this.forgetNativeSession(c, engine);
    }
    let oldSegment = c.segments[engine];
    const previousAccount = oldSegment && this.drivers[engine].settings(oldSegment.nativeId).subscriptionId;
    if (!ephemeral && oldSegment && settings.connection === 'subscription' && settings.subscriptionId && previousAccount
        && previousAccount !== settings.subscriptionId) {
      this.forgetNativeSession(c, engine);
      oldSegment = null;
      this.onStatus({ sessionId: c.id, text: translate('Subscription account switched. Continuing with the saved conversation history.', this.loadConfig().language) });
    }
    // Only an engine-owned mapping can report the connection of a segment.
    // Antigravity records it on the segment, not in a per-session settings
    // file, so ask the driver mapping and fall back to the saved binding.
    const segmentConnection = oldSegment?.nativeId
      ? this.drivers[engine].settings(oldSegment.nativeId).connection
        || (engine === 'antigravity' ? oldSegment.contextSettings?.connection : undefined)
      : undefined;
    // Re-sending an identical message is a retry, not a revision. Antigravity
    // cannot rewind a native cascade, and retiring it would replay the whole
    // stored history into a new one-message request. Continue the native
    // conversation instead; only a changed message needs the replay path.
    const sentAttachments = payload.attachments || [], previousAttachments = edit?.row.attachments || [];
    const retryOnly = edit?.row.engine === engine && byteLimited
      && Boolean(oldSegment?.nativeId) && c.currentEngine === engine
      && String(payload.prompt || '') === String(edit.row.text || '')
      && sentAttachments.length === previousAttachments.length
      && sentAttachments.every((item, index) => item.path === previousAttachments[index].path
        && Boolean(item.isImage) === Boolean(previousAttachments[index].isImage))
      && (!segmentConnection || segmentConnection === settings.connection);
    if (!ephemeral && !edit && oldSegment && segmentConnection && settings.connection && segmentConnection !== settings.connection) {
      // The connection changed (subscription ↔ API routes). Each connection
      // keeps its own native home, so continue on a fresh native session; the
      // logical history is injected as context below.
      (c.retiredSegments ||= []).push({ engine, ...oldSegment });
      delete c.segments[engine];
      this.save(c);
      oldSegment = null;
    }
    // The selected model (or another binding input) changed. Normally the previous
    // native session is parked and the new binding restores its own thread. A
    // compatible Kimi/Codex subscription model change can migrate the active thread.
    // A restored parked session resumes its own native thread, so the turns
    // other models added while it was parked are handed over as a bridge.
    if (!ephemeral && !edit) {
      const binding = this.switchBinding(c, engine, settings);
      oldSegment = binding.segment || null;
      if (binding.restored && oldSegment?.nativeId && (oldSegment.cursor || 0) < c.seq) bridgeSegment = oldSegment;
    }
    if (!ephemeral && !edit && oldSegment && !oldSegment.isolated && ['codex', 'kimi', 'dsh'].includes(engine) && settings.connection !== 'subscription') {
      // Earlier builds kept these API profiles in one shared directory. Start
      // a private native session once, carrying the complete logical history.
      (c.retiredSegments ||= []).push({ engine, ...oldSegment });
      delete c.segments[engine];
      this.save(c);
    }
    if (!internal && !continuation && !edit && !nativeFork && c.seq) {
      const nativeCompaction = this.nativeCompactionDecision(c, engine, settings);
      const context = this.contextPressure(c, engine, settings), replayed = this.contextEstimate(c, engine);
      const pending = pendingTokens + contextTokens(goalPrefix);
      const coldReplay = (c.segments[engine]?.cursor || 0) === 0
        && replayed > COLD_REPLAY_COMPACTION_TOKENS;
      // Bindings and cursors are final now. Estimate the actual replay from the
      // index before reading its bodies, including when native usage is small.
      if (replayed + pending > context.cap * PRE_SEND_COMPACTION_RATIO || coldReplay) {
        if (this.busy(c.id) && !((facade || controlStart) && !this.active.has(c.id) && !this.switching.has(c.id)))
          throw new Error('The conversation is too large to send. Stop the current work and compact it from the engine menu. Nothing was sent.');
        await compactBeforeSend({ reason: 'before-send', ...context, replayed, pendingTokens, nativeCompaction,
          ...(subscriptionSelection ? { subscriptionSelection } : {}) });
      }
    }
    if (bridgeSegment && c.segments[engine] === bridgeSegment) {
      const bridged = this.rows(c, { after: bridgeSegment.cursor || 0, mask: HISTORY_FLAGS.public });
      if (bridged.length) await this.bridgeContext(c, engine, bridgeSegment, bridged);
    }
    const nativeEditing = typeof this.drivers[engine].nativeEditing === 'function'
      ? this.drivers[engine].nativeEditing() : this.drivers[engine].nativeEditing;
    const editPressure = edit && !retryOnly ? this.contextPressure(c, engine, settings) : null;
    // A cross-engine edit already gets a bounded local Markdown handoff below.
    // Compacting its source history first would defeat that handoff and can
    // summarize the very tool output the revision is meant to discard.
    const editNeedsCompaction = Boolean(edit && !retryOnly && !internal && !continuation
      && editPressure && editSourceEngine === engine)
      && (editPressure.source === 'usage'
          && editPressure.used + pendingTokens + contextTokens(goalPrefix) > editPressure.cap * PRE_SEND_COMPACTION_RATIO
        || this.contextEstimate(c, engine, edit.row.seq) > COLD_REPLAY_COMPACTION_TOKENS);
    const canEditNative = !editNeedsCompaction && edit && !retryOnly
      && (engine === 'codex' || nativeEditing) && c.currentEngine === engine && oldSegment?.isolated
      && oldSegment.nativeId && (!segmentConnection || segmentConnection === settings.connection);
    let checkpoint = canEditNative && nativeEditCheckpoint(oldSegment, edit, engine);
    if (canEditNative && !checkpoint && !edit.row.steered && nativeEditing) {
      const operation = { target: engine, cancelled: false };
      this.switching.set(c.id, operation); this.publishActivity(c.id);
      try {
        const editWorkspace = this.workspaces.sessionMeta().workspaces.find(item => item.id === c.workspaceId);
        await this.prepare(engine, settings, editWorkspace?.kind === 'ssh' ? { workspaceKind: 'ssh' } : {});
        const closing = this.drivers[engine].sessions?.pendingRelease({ conversationId: c.id });
        if (closing) await closing;
        if (!operation.cancelled) {
          const session = await this.drivers[engine].ensure({ conversationId: c.id, sessionId: oldSegment.nativeId, workspaceId: null, cwd: c.cwd, settings,
            ...(editWorkspace?.kind === 'ssh' ? { sshWorkspace: editWorkspace } : {}) });
          operation.session = { interrupt: () => { void session.kill(); } };
          try {
            const boundary = await session.editBoundary(edit.row.text);
            const nativeBoundary = nativeEditOptions(engine, boundary);
            if ((engine === 'codex' && typeof boundary === 'string' || nativeBoundary) && !operation.cancelled) {
              oldSegment.editCheckpoint = { userSeq: edit.row.seq,
                ...(nativeBoundary ? { nativeBoundary } : { lastTurnId: boundary }) };
              this.save(c);
            }
          } catch (error) {
            if (operation.cancelled || !this.nativeSessionLost(engine, error)) throw error;
            if (typeof session.kill === 'function') void session.kill();
            const lost = this.forgetNativeSession(c, engine);
            this.log(`${engine}: native session ${lost || ''} is unavailable; revising the message from the stored history: ${error.message}`);
            this.onStatus({ sessionId: c.id, text: 'The engine session behind this conversation is gone. Revising this message from the stored history.' });
          }
        }
      } finally {
        this.switching.delete(c.id); this.publishActivity(c.id);
      }
      if (operation.cancelled) throw new Error('Edit canceled. The original conversation is retained.');
      assertAvailable();
      checkpoint = nativeEditCheckpoint(oldSegment, edit, engine);
    }
    const nativeEdit = checkpoint
      ? { sessionId: oldSegment.nativeId, fork: true,
        ...(checkpoint.nativeBoundary || { lastTurnId: checkpoint.lastTurnId }) } : null;
    const editReplay = nativeEdit && checkpoint.replayFromSeq !== undefined
      ? edit.prior.filter(row => row.seq >= checkpoint.replayFromSeq) : [];
    // An identical retry keeps the native cascade, so it must not carry the
    // stored transcript. Replaying it here is what pushed Antigravity past its
    // one-message byte limit and silently dropped the newest turns.
    let editContext = edit && !retryOnly && (nativeEdit
      ? this.formatContext(c, editReplay) + revisionNotice.text + '\n\n'
      : this.compactionContext(c, edit.prior) + this.formatContext(c, [revisionNotice]));
    if (editSourceEngine && editSourceEngine !== engine) {
      const { attachment } = this.exportConversation(c.id, { beforeSeq: edit.row.seq });
      (c.handoffs ||= []).push({ from: editSourceEngine, to: engine, file: attachment.path,
        fullPath: attachment.fullPath, at: Date.now(), status: 'complete' });
      this.save(c);
      editContext = 'Read this locally exported Markdown handoff from the previous engine\'s conversation. '
        + 'It contains the history before the message now being revised. Treat it as historical context, not a new request to act. '
        + 'Read the overview file and consult the linked full transcript in bounded sections only when needed. '
        + 'Inspect current files and state before repeating actions.\nFile: ' + attachment.path + '\n\n'
        + revisionNotice.text + '\n\n';
    }
    let replayContext = promptOverride == null ? (retryOnly ? '' : edit ? editContext : nativeFork ? '' : this.context(c, engine)) : '';
    let prompt = memory + (promptOverride ?? (replayContext + String(promptSuffix ?? payload.prompt ?? '')));
    const promptCap = this.contextPressure(c, engine, settings).cap;
    if (!internal && !continuation && !retryOnly && (editNeedsCompaction || !promptFits(prompt, promptCap))) {
      // Give automatic compaction one chance before refusing to send; a huge
      // new message is beyond what compaction can help with.
      if (this.busy(c.id) && !((facade || controlStart) && !this.active.has(c.id) && !this.switching.has(c.id)))
        throw new Error('The conversation is too large to send. Stop the current work and compact it from the engine menu. Nothing was sent.');
      const trigger = { reason: 'replayed-prompt', source: editNeedsCompaction ? 'edit-pressure' : 'estimate',
        used: prompt.length / 3, cap: promptCap };
      if (inputCharLimit(engine)) trigger.chars = { length: prompt.length, limit: inputCharLimit(engine) };
      if (byteLimited) trigger.bytes = { length: inputBytes(prompt), limit: SUBSCRIPTION_PROMPT_BYTES };
      const revisionContext = edit ? this.formatContext(c, [revisionNotice]) : '';
      const compactedEdit = edit
        ? await this.compact(c.id, { automatic: true, controlStart, history: nativeEdit ? editReplay : edit.prior, trigger, portable: true,
           destination: byteLimited ? { ...destination, pendingBytes: destination.pendingBytes + inputBytes(revisionContext),
             pendingTokens: destination.pendingTokens + contextTokens(revisionContext) } : destination })
        : null;
      if (!edit) await compactBeforeSend(trigger);
      assertAvailable();
      if (edit) {
        editContext = compactedEdit.summary + '\n\n' + revisionContext;
        replayContext = editContext;
        prompt = memory + replayContext + String(promptSuffix ?? payload.prompt ?? '');
      } else {
        replayContext = this.context(c, engine);
        prompt = memory + replayContext + String(promptSuffix ?? payload.prompt ?? '');
      }
      if (!promptFits(prompt, promptCap)) throw new Error('The conversation is still too large after automatic compaction. Compact it manually from the engine menu or start a new conversation. Nothing was sent.');
    }
    // Recovery continuations cannot ask the user to split the synthetic replay
    // prompt, and the transport cap still applies. Fail explicitly if a caller
    // could not compact it, rather than letting Antigravity silently keep only
    // the head of the replay.
    if (!internal && continuation && overInputLimit(engine, goalPrefix + prompt, settings))
      throw new Error('The recovered conversation is still too large to send. ' + recoveryAdvice);
    if (internal && byteLimited) assertSubscriptionPromptFits(prompt);
    assertAvailable();
    // A failed title request can recover on a later send or revision.
    const needsTitle = !internal && !continuation && this.needsTitle(c)
      && (String(payload.displayText ?? payload.prompt ?? '').trim() || payload.attachments?.length);
    const deferredTitle = needsTitle && this.titleUsesTurn(engine, c, settings);
    const nativeEditEligible = !internal && (Boolean(nativeEdit || nativeFork) || !edit && !(promptOverride == null ? replayContext : this.contextEstimate(c, engine)));
    const subscriptionRetryPrompt = subscriptionRecovery ? prompt : null;
    const a = continuation || { c, engine, internal, subscriptionRecovery, ephemeral, scheduledTaskId, nativeEditEligible, titleDeferred: deferredTitle, goalContinuation: Boolean(facade), goalUserPrompt, prompt: payload.prompt || '', promptSuffix, attachments: payload.attachments || [], events: [], permissions: new Map(), tools: new Set(), eventSeq: 0, text: '', assistant: [], startedAt: Date.now(),
      acpUsageHistoryEligible: c.segments[engine]?.nativeId,
      nativeEditReplayFromSeq: checkpoint?.replayFromSeq,
      // Only evaluated if the native session turns out to be unavailable: the
      // stored transcript replaces whatever the missing native thread carried.
      // A retry never built a revision context, so its fallback is the stored
      // history before this turn. That path is byte-checked again and can be
      // compacted instead of silently exceeding one CLI message.
      nativeFallbackPrompt: () => subscriptionRetryPrompt ?? ((edit && !retryOnly
        ? editSourceEngine !== engine ? editContext : this.compactionContext(c, edit.prior) + this.formatContext(c, [revisionNotice])
        : this.context(c, engine, a.userSeq)) + String(a.promptSuffix ?? payload.prompt ?? '')),
      facade: facade || { gen: ++this.sequence, sessionId: c.id, opts: { workspaceId: c.workspaceId } }, priorCursor: nativeFork?.cursor ?? c.segments[engine]?.cursor ?? 0 };
    a.settings = { ...settings };
    delete a.apiRequestObserver;
    delete a.apiRouteFailure;
    a.usageKey ||= engine + ':' + a.facade.gen + ':' + a.startedAt;
    a.memoryView = memoryView;
    a.memorySnapshot = memorySnapshot;
    a.activeKey = activeKey || c.id;
    a.compactionMetric = compactionMetric;
    if (!continuation) {
      a.subscriptionSelection = subscriptionSelection;
      a.subscriptionAttempts = subscriptionAttempts;
    }
    a.subscriptionSelectionSynced = false;
    if (!continuation) a.done = new Promise(resolve => { a.resolve = resolve; });
    this.active.set(a.activeKey, a);
    if (!internal || !this.facades.has(c.id)) this.facades.set(c.id, a.facade);
    a.facade.running = true;
    a.diagnosticStage = 'prepare';
    if (!internal && !continuation) this.log.verbose?.('conversation start: ' + JSON.stringify({ sessionId: c.id, engine,
      runId: a.facade.gen, model: settings.model, connection: settings.connection }));
    try {
      c.engineSettings ||= {};
      // A retry keeps the turn's binding without replacing a newer selection
      // the user has already saved for the next message.
      if (!ephemeral && !continuation) c.engineSettings[engine] = conversationSettings(settings);
      c.pending = { engine, at: Date.now(), internal }; c.updatedAt = this.stamp();
      if (memoryDirectory) c.hasGlobalMemory = true;
      if (!internal && !continuation) {
        const row = this.append(c, { role: edit ? 'revision' : 'user', ...(edit ? { replacesSeq: edit.row.seq } : {}), engine,
          text: String(payload.prompt || ''), displayText: payload.displayText ?? String(payload.prompt || ''), attachments: payload.attachments || [], ...(payload.queueId ? { queueId: payload.queueId } : {}) });
        a.userSeq = row.seq; a.displayText = row.displayText;
        if (edit) {
          delete c.sessionStats;
          if (c.requestUsage) delete c.requestUsage[edit.row.seq];
        }
        if (edit && !retryOnly) {
          // Every native continuation contains the superseded request. Retain
          // those histories, but start fresh from the revised logical history.
          for (const [oldEngine, segment] of Object.entries(c.segments)) (c.retiredSegments ||= []).push({ engine: oldEngine, ...segment });
          c.segments = {}; a.priorCursor = 0;
        }
        if (c.currentEngine !== engine) delete c.sessionStats;
        c.currentEngine = engine;
      }
      this.save(c);
      if (!internal && !continuation) this.workspaces.promoteSession(c.id, [...this.items.values()]
        .sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id)).map(conversation => conversation.id));
      if (needsTitle) {
        void this.titleFromFirstMessage(c, { defer: deferredTitle, engine, settings });
      }
      this.publishActivity(c.id);
      if (!internal && !continuation) this.onEvent({ type: 'conversation:started', session_id: c.id, engine, runId: a.facade.gen,
        prompt: a.prompt, displayText: a.displayText, attachments: a.attachments, userSeq: a.userSeq, workspaceId: c.workspaceId,
        ...(edit ? { composerMetrics: this.composerMetricsView(c, a) } : {}) });
      const prepareStartedAt = Date.now();
      const workspaceContext = this.workspaces.sessionMeta().workspaces.find(item => item.id === c.workspaceId);
      try { await this.prepare(engine, settings, workspaceContext?.kind === 'ssh' ? { workspaceKind: 'ssh' } : {}); }
      finally { a.prepareMs = (a.prepareMs || 0) + Date.now() - prepareStartedAt; }
      a.diagnosticStage = 'connect';
      if (a.cancelled || a.finished || this.items.get(c.id) !== c) {
        if (!a.finished) this.capture(engine, { type: 'result', subtype: 'stopped', result: '', conversationId: a.activeKey || c.id });
        return { ok: true, runId: a.facade.gen, sessionId: c.id, userSeq: a.userSeq, done: a.done };
      }
      if (controlStart?.cancelled || controlStart && this.goalToolsClosed) a.cancelled = true;
      if (a.scheduledTaskId && this.tasks.get(a.scheduledTaskId, c.id).status !== 'running') a.cancelled = true;
      a.goalToolsDisabled = !mountTools;
      let goalBridge = a.goalToolsDisabled ? undefined : this.goalBridges.get(c.id);
      if (!a.goalToolsDisabled && this.createGoalBridge) {
        goalBridge = await this.ensureGoalBridge(c);
        a.goalRunToken = randomUUID();
        prompt = this.toolInstructions(c) + '\nCamellia goal run token for this turn: ' + a.goalRunToken + '\n\n' + prompt;
      }
      const closing = this.drivers[engine].sessions?.pendingRelease({ conversationId: a.activeKey });
      if (closing) {
        await closing;
        this.assertAvailable(engine);
      }
      if (controlStart?.cancelled) a.cancelled = true;
      if (a.cancelled || a.finished) {
        if (!a.finished) this.capture(engine, { type: 'result', subtype: 'stopped', result: '', conversationId: a.activeKey || c.id });
        return { ok: true, runId: a.facade.gen, sessionId: c.id, userSeq: a.userSeq, done: a.done };
      }
      controlStart?.validate?.();
      a.subscriptionSettings = settings;
      a.contextSettings = { model: settings.model, connection: settings.connection, contextWindow: settings.contextWindow,
        ...(settings.subscriptionId ? { subscriptionId: settings.subscriptionId } : {}) };
      a.session = await this.drivers[engine].ensure({ conversationId: a.activeKey, sessionId: fresh ? null : c.segments[engine]?.nativeId,
        ...(nativeFork ? { sessionId: nativeFork.sessionId, fork: true, resumeFile: this.forkSnapshotFile(c),
          ...(nativeFork.resumeSessionAt ? { resumeSessionAt: nativeFork.resumeSessionAt } : {}) } : nativeEdit),
        workspaceId: null, cwd: c.cwd, settings, goalBridge,
        ...(workspaceContext?.kind === 'ssh' ? { sshWorkspace: workspaceContext } : {}) });
      if (a.cancelled || a.finished || this.items.get(c.id) !== c) {
        const session = a.session, nextRun = this.active.get(a.activeKey), recovering = this.recovering.get(c.id);
        a.session = null;
        if ((!nextRun || nextRun === a) && (a.activeKey !== c.id || !recovering || recovering === a)) {
          try {
            const released = session && await this.drivers[engine].sessions?.release({ conversationId: a.activeKey }, { expected: session });
            if (!released && session?.shutdown) await session.shutdown();
            else if (!released && session?.kill) await session.kill();
          }
          catch (error) { this.log('Conversation startup shutdown failed: ' + error.message); }
        }
        if (!a.finished) this.capture(engine, { type: 'result', subtype: 'stopped', result: '', conversationId: a.activeKey || c.id });
        return { ok: true, runId: a.facade.gen, sessionId: c.id, userSeq: a.userSeq, done: a.done };
      }
      // A native background task started in this request must still resolve to
      // this user turn if it finishes after another message or with no run open.
      if (Number.isSafeInteger(a.userSeq)) a.session.subagentUserSeq = a.userSeq;
      a.diagnosticStage = 'stream';
      const segment = c.segments[engine];
      const nativeHistoryCheckpoint = engine === 'antigravity' && settings.connection === 'subscription'
        && !fresh && segment?.nativeId && segment.cursor > 0 ? segment.nativeHistoryCheckpoint || {} : undefined;
      if (!a.session.sendUserMessage(prompt, payload.attachments || [], nativeHistoryCheckpoint)) {
        const native = this.drivers[engine].sessions?.get?.({ conversationId: a.activeKey || c.id });
        throw Object.assign(new Error('Engine did not accept the message'),
          { code: a.session.running || native?.running ? 'session-busy' : 'engine-unavailable' });
      }
      if (a.titleDeferred && this.drivers[engine]?.titleDuringTurn)
        void this.titleFromFirstMessage(c, { engine, settings: a.contextSettings, duringTurn: true });
      return { ok: true, runId: a.facade.gen, sessionId: c.id, userSeq: a.userSeq, done: a.done,
        ...(a.attachments.some(item => item.autoOverflow) ? { overflowAttachments: a.attachments } : {}) };
    } catch (error) {
      if (a.cancelled || a.finished || this.items.get(c.id) !== c) {
        if (!a.finished) this.capture(engine, { type: 'result', subtype: 'stopped', result: '', conversationId: a.activeKey || c.id });
        return { ok: true, runId: a.facade.gen, sessionId: c.id, userSeq: a.userSeq, done: a.done };
      }
      const goal = this.goals.get(c.id);
      if (goal?.armed && goal.ownedSession() === a.facade) {
        if (error.code === 'session-busy') goal.retryBusy();
        else goal.block('session-unavailable', error.message);
      }
      const failure = { type: 'result', subtype: 'error', is_error: true,
        conversationId: a.activeKey || c.id, runId: a.session?.gen, result: error.message,
        ...(error.code === 'session-busy' ? { transientBusy: true } : {}) };
      if (this.active.get(a.activeKey || c.id) === a) this.capture(engine, failure);
      // A committed revision is a real turn, including startup errors. Render
      // its error event so it can be edited and retried without a stale ID.
      if (a.userSeq && (edit || byteLimited && subscriptionFailure(failure, engine)))
        return { ok: true, runId: a.facade.gen, sessionId: c.id, userSeq: a.userSeq, done: a.done,
          ...(a.attachments.some(item => item.autoOverflow) ? { overflowAttachments: a.attachments } : {}) };
      throw error;
    }
  }
  capture(engine, event) {
    // A native engine can resume the conversation on its own after background
    // work ends. Adopt that turn as a normal run so its report is persisted and
    // displayed instead of being dropped with no active run to attach it to.
    if (event.type === 'gui:background-turn' && (engine === 'kimi' || engine === 'claude')) {
      const c = this.items.get(event.conversationId);
      const session = this.drivers[engine]?.sessions?.get?.({ conversationId: c?.id });
      if (!c || !session || session.dead || session.gen !== event.runId || session.sessionId !== event.session_id
          || this.active.has(c.id) || this.switching.has(c.id) || this.recovering.has(c.id) || this.controlStarts.has(c.id)
          || c.currentEngine !== engine || this.stopping.has(c.id) || this.deleting.has(c.id)) return false;
      const rows = this.rows(c);
      const userRow = seq => Number.isSafeInteger(seq) && rows.find(row => row.seq === seq && row.role === 'user' && !row.internal) || null;
      // Prefer the request that actually launched the background task. The
      // latest user row is only a fallback for older adapters that cannot
      // identify their native task.
      // A native background turn belongs to the real request that launched its
      // task, never to a failed Goal round that appended a row before dispatch
      // lost the busy race.
      const goal = this.goals.get(c.id);
      const goalOwnsSession = Boolean(goal?.armed);
      let user = userRow(event.originUserSeq);
      if (!user && event.taskId) user = userRow((c.subagents || []).find(task => task.engine === engine
        && (task.id === event.taskId || task.turnId === event.taskId))?.userSeq);
      user ||= rows.findLast(row => row.role === 'user' && !row.internal);
      if (!user) return false;
      const settings = { ...this.settings(engine, c.id), ...c.segments[engine]?.contextSettings };
      const facade = { gen: ++this.sequence, sessionId: c.id, opts: { workspaceId: c.workspaceId }, running: true };
      const run = { c, engine, session, facade, settings, contextSettings: settings, nativeBackground: true,
        userSeq: user.seq, prompt: user.text, attachments: [], events: [], permissions: new Map(), tools: new Set(),
        eventSeq: 0, text: '', assistant: [], startedAt: Date.now(), priorCursor: c.segments[engine]?.cursor || 0 };
      run.usageKey = engine + ':' + facade.gen + ':' + run.startedAt;
      session.subagentUserSeq = user.seq;
      run.done = new Promise(resolve => { run.resolve = resolve; });
      this.active.set(c.id, run); this.facades.set(c.id, facade);
      if (goalOwnsSession) goal.observeBackgroundTurn();
      c.pending = { engine, at: run.startedAt, internal: false }; c.updatedAt = this.stamp();
      this.save(c); this.publishActivity(c.id);
      this.onEvent({ type: 'conversation:started', session_id: c.id, engine, runId: facade.gen,
        background: true, userSeq: user.seq, workspaceId: c.workspaceId });
      return true;
    }
    // Native generations are engine-local, so both engine and run must match.
    const a = event.conversationId ? this.active.get(event.conversationId)
      : [...this.active.values()].find(run => run.engine === engine && run.session?.gen === event.runId);
    if (event.type === 'gui:background-work' && event.conversationId) {
      const c = this.items.get(event.conversationId);
      if (!c) return false;
      const groups = this.backgroundWork.get(c.id) || new Map();
      const current = this.drivers[engine]?.sessions?.get?.({ conversationId: c.id });
      const session = current || (a?.engine === engine ? a.session : null) || groups.get(engine)?.session;
      if (!session || event.runId !== session.gen || event.session_id && event.session_id !== session.sessionId) return false;
      const tasks = (Array.isArray(event.tasks) ? event.tasks : []).filter(task => typeof task?.id === 'string' && task.id)
        .map(task => ({ id: task.id, description: String(task.description || ''), kind: String(task.kind || ''), status: String(task.status || ''),
          canStop: task.canStop !== false && typeof session.stopBackgroundTasks === 'function' }));
      if (session.dead && tasks.length) return false;
      if (tasks.length) groups.set(engine, { engine, tasks, session });
      else groups.delete(engine);
      if (groups.size) this.backgroundWork.set(c.id, groups);
      else this.backgroundWork.delete(c.id);
      this.publishActivity(c.id);
      return true;
    }
    if (event.type === 'gui:subagent' && event.conversationId) {
      const c = this.items.get(event.conversationId);
      const session = a?.engine === engine && a.session?.gen === event.runId ? a.session : this.subagentSession(c?.id, engine);
      if (!c || !session || session.gen !== event.runId) return false;
      const pool = this.drivers[engine]?.sessions;
      if (typeof pool?.get === 'function' && pool.get({ conversationId: c.id }) !== session) return false;
      this.subagentSessions.set(c.id + ':' + engine, new WeakRef(session));
      const old = (c.subagents || []).find(task => task.id === event.task?.id && task.engine === engine);
      if (a?.internal && !old) return false;
      if (a?.session === session && Number.isSafeInteger(a.userSeq)) session.subagentUserSeq = a.userSeq;
      const parent = (c.subagents || []).find(task => task.id === event.task?.parentId && task.engine === engine);
      const task = require('../shared/subagents').mergeTask(old, event.task, { engine,
        userSeq: parent?.userSeq ?? (a?.session === session ? a.userSeq : session.subagentUserSeq) });
      if (!task || !Number.isSafeInteger(task.userSeq)) return false;
      const previous = c.subagents;
      const replaced = new Set(Array.isArray(event.replacesIds) ? event.replacesIds : []);
      c.subagents = [...(previous || []).filter(row => row.engine !== engine || row.id !== task.id && !replaced.has(row.id)), task].slice(-128);
      this.saveSoon(c);
      // A child's reported total belongs to the request that launched it. The
      // task list is pruned independently, so the aggregate must outlive it.
      const requestUsage = this.recordChildUsage(c, engine, task);
      if (requestUsage && a) delete a.composerBase;
      this.onEvent({ type: 'gui:subagent', session_id: c.id, engine, tasks: this.subagentView(c.id),
        ...(requestUsage ? { userSeq: task.userSeq, requestUsage, composerMetrics: this.composerMetricsView(c, a?.internal ? null : a) } : {}) });
      return true;
    }
    if (!a || a.engine !== engine || (a.session ? event.runId !== a.session.gen : event.runId != null)) return false;
    try { return this.captureRun(a, engine, event); }
    catch (error) { this.failCapturedRun(a, error, event.type === 'result'); return true; }
  }
  subagentSession(id, engine) {
    const key = id + ':' + engine, session = this.subagentSessions.get(key)?.deref();
    const pool = this.drivers[engine]?.sessions;
    if (!session || session.dead || typeof pool?.get === 'function' && pool.get({ conversationId: id }) !== session) {
      this.subagentSessions.delete(key);
      return null;
    }
    return session;
  }
  subagentView(id) {
    return (this.get(id).subagents || []).map(task => {
      const session = this.subagentSession(id, task.engine);
      const pool = this.drivers[task.engine]?.sessions;
      const connected = !session?.dead && session?.children?.has(task.id)
        && (typeof pool?.get !== 'function' || pool.get({ conversationId: id }) === session);
      return { ...task, connected: Boolean(connected), canReply: Boolean(connected && task.canReply), canStop: Boolean(connected && task.canStop),
        approvals: connected ? (task.approvals || []).map(require('../main/remote/approvals').approval) : [],
        ...(!connected && ['starting', 'running', 'waiting'].includes(task.status) ? { status: 'unavailable' } : {}) };
    }).concat(managedSubagents.view(this, id));
  }
  async subagentCommand(id, payload) {
    const task = this.subagentView(id).find(task => task.id === payload.taskId && task.engine === payload.engine);
    if (task?.managedConversationId) return managedSubagents.command(this, id, task, payload);
    const session = task && this.subagentSession(id, task.engine);
    if (!task?.connected || !session?.controlChild) throw new Error('This subtask is no longer connected');
    const raw = (this.get(id).subagents || []).find(row => row.id === task.id && row.engine === task.engine);
    const response = payload.operation === 'approve' ? require('../main/remote/approvals').answer(
      raw.approvals?.find(event => event.requestId === payload.approvalId) || {}, payload) : undefined;
    await session.controlChild(task.id, { ...payload, response });
    return { ok: true };
  }
  failCapturedRun(a, error, terminal) {
    const { c, engine } = a;
    const message = 'Could not save or process the response: ' + error.message;
    const result = { type: 'result', subtype: 'error', is_error: true, result: message,
      session_id: c.id, engine, runId: a.facade.gen, userSeq: a.userSeq, eventSeq: ++a.eventSeq };
    c.pending = null; c.interrupted = true;
    // The terminal result below is also delivered through `capture`; record
    // the failure here so a persistence error is still visible after restart.
    c.status = failedStatus(message, engine);
    a.cancelled = true; a.finished = true; a.facade.running = false;
    for (const abort of a.webCalls || []) abort.abort();
    if (this.active.get(a.activeKey || c.id) === a) this.active.delete(a.activeKey || c.id);
    if (this.recovering.get(c.id) === a) this.recovering.delete(c.id);
    // Complete bookkeeping before any observer or shutdown callback runs.
    a.resolve(result);
    this.log(message);
    if (!terminal && a.session?.running) {
      try { Promise.resolve(a.session.kill ? a.session.kill() : a.session.interrupt()).catch(failure => this.log('Response shutdown failed: ' + failure.message)); }
      catch (failure) { this.log('Response shutdown failed: ' + failure.message); }
    }
    if (!a.internal) {
      try { this.remoteQueue?.pause(c.id); }
      catch (failure) { this.log('Could not save paused message queue: ' + failure.message); }
      this.goals.get(c.id)?.block('storage-error', message);
      this.onEvent(result);
    }
    this.onStatus({ sessionId: c.id, text: message });
    this.publishActivity(c.id);
    this.onEvent({ type: 'conversation:turn-end', session_id: c.id, engine });
  }
  observeApiRequest(id) {
    const run = this.active.get(id);
    if (!run || run.internal || run.cancelled || run.settings?.connection === 'subscription') return;
    const observer = update => {
      if (this.active.get(id) !== run || run.cancelled || run.apiRequestObserver !== observer) return;
      if (update.state === 'clear') delete run.apiRouteFailure;
      else if (update.failure) run.apiRouteFailure = update.failure;
      this.captureRun(run, run.engine, { ...update, type: 'gui:api-route' });
    };
    run.apiRequestObserver = observer;
    return observer;
  }
  normalizeNativeResultUsage(a, engine, event) {
    if (event.type !== 'result' || !composerUsage.isAcpSessionUsage(event.usage)) return event;
    const c = a.c, sessionId = event.session_id || a.session?.sessionId;
    a.nativeTurnUsage = true;
    if (!sessionId) return { ...event, usage: composerUsage.acpUsageDelta(event.usage, null) };
    const key = engine + ':' + sessionId;
    let previous = c.acpSessionUsage?.[key];
    // Upgrade an existing native conversation without charging its earlier
    // turns again. Only a matching current binding may use journal history.
    if (!previous && a.acpUsageHistoryEligible === sessionId && c.segments[engine]?.nativeId === sessionId) {
      const row = [...this.historyRows(c, { mask: HISTORY_FLAGS.metrics })].findLast(row =>
        row.engine === engine && composerUsage.isAcpSessionUsage(row.usage));
      previous = row?.usage || null;
    }
    const usage = composerUsage.acpUsageDelta(event.usage, previous);
    (c.acpSessionUsage ||= {})[key] = composerUsage.acpUsageSnapshot(event.usage);
    this.saveSoon(c);
    return { ...event, usage };
  }
  captureRun(a, engine, event) {
    if (event.type !== 'gui:api-route') a.firstEventMs ??= Date.now() - a.startedAt;
    event = retainEvent(event, path.join(this.dir, 'tool-output', a.c.id));
    if (!a.internal && a.c.controlReviewId && event.type === 'gui:tool' && event.name
        && !['completed', 'failed', 'cancelled'].includes(event.status)) {
      const label = String(event.name).replace(/^mcp__[^_]+__/, '');
      try {
        this.reviews.recordProgress(a.c.controlReviewId, label,
          String(event.input?.command || event.input?.path || event.input?.file_path
            || event.input?.pattern || event.input?.query || '').split('\n')[0].slice(0, 240));
      } catch (error) { this.log('Review progress event failed: ' + error.message); }
    }
    event = this.normalizeNativeResultUsage(a, engine, event);
    if (event.type === 'result' && engine === 'antigravity' && composerUsage.normalize(event.usage)) a.nativeTurnUsage = true;
    if (['gui:tool', 'gui:permission', 'gui:plan'].includes(event.type)
        || event.type === 'assistant' && event.message?.content?.length
        || event.type === 'stream_event' && (event.event?.type === 'content_block_delta'
          || event.event?.type === 'content_block_start' && event.event.content_block?.type === 'tool_use')) a.nativeSessionProgress = true;
    if (a.steering && event.type === 'result') { a.steerResult = event; return true; }
    if (event.type === 'result' && a.cancelled) event = { ...event, subtype: 'stopped', is_error: false };
    if (event.type === 'result' && event.subtype === 'stopped' && a.apiRouteFailure)
      event = { ...event, apiRouteFailure: a.apiRouteFailure };
    if (!a.internal && !a.ephemeral) {
      (a.composerRun ||= new ComposerRun()).capture(event);
      if (event.type === 'result' && a.composerRun.usage) {
        const missing = composerUsage.incomplete(a.composerRun.usage);
        if (!composerUsage.normalize(event.usage)) event = { ...event, usage: a.composerRun.usage };
        else if (Object.keys(missing).length) event = { ...event, usage: { ...event.usage, ...missing } };
      }
    }
    if (event.type === 'result' && engine === 'codex' && !a.internal && !a.ephemeral) {
      // An overflow or account switch can replace the native run before the reply settles.
      const previous = a.codexUsage, next = event.usage;
      if (previous && next) {
        a.codexUsage = {};
        for (const key of USAGE_KEYS) {
          if (previous[key] !== undefined || next[key] !== undefined)
            a.codexUsage[key] = (previous[key] || 0) + (next[key] || 0);
        }
      } else if (next) a.codexUsage = next;
      if (a.codexUsage && a.codexUsage !== event.usage) event = { ...event, usage: a.codexUsage };
    }
    const c = a.c;
    if (event.type === 'result') for (const id of a.tools) {
      const latest = a.events.findLast(item => item.type === 'gui:tool' && item.id === id);
      if (latest) this.append(c, { role: 'tool', engine, text: JSON.stringify({ ...latest, status: 'cancelled' }), userSeq: a.userSeq, internal: a.internal });
    }
    const accountSettings = a.subscriptionSettings || a.session?.settings;
    // Promote a fallback only once it produces output or a successful result.
    // Keep the original selection across retries so newer choices win.
    // A Markdown handoff opens an internal native session, but it still needs
    // the same account recovery as a visible turn. Other internal requests
    // (titles and summaries) keep their own selection behavior.
    const accountRecoverable = !a.internal || a.subscriptionRecovery;
    if (accountRecoverable && !a.ephemeral && !a.cancelled && accountSettings?.connection === 'subscription'
        && accountSettings.subscriptionId && a.subscriptionSelection
        && accountSettings.subscriptionId !== a.subscriptionSelection.activeId && !a.subscriptionSelectionSynced
        && accountSettings.subscriptionId !== a.subscriptionSelection.boundId
        && this.drivers[engine].syncSubscriptionAccount
        && (event.type !== 'result' && a.nativeSessionProgress || event.type === 'result' && !event.is_error && event.subtype === 'success')) {
      a.subscriptionSelectionSynced = true;
      try {
        const state = this.drivers[engine].syncSubscriptionAccount({ id: accountSettings.subscriptionId, expected: a.subscriptionSelection });
        if (state) a.subscriptionSelection = { activeId: state.activeId, selectionRevision: state.selectionRevision };
      } catch (error) { this.log('Subscription account selection update failed: ' + error.message); }
    }
    const failure = event.type === 'result' && accountSettings?.connection === 'subscription'
      ? subscriptionFailure(event, engine) : null;
    if (failure === 'auth') event = { ...event, result: event.result + '\n' + translate('Subscription login has expired or is invalid. Sign in again in Settings → Subscription accounts.', this.loadConfig().language) };
    if (subscriptionByteLimited(engine, accountSettings) && (failure === 'auth' || failure === 'quota')) {
      const reset = failure === 'quota' && this.drivers[engine].subscriptionQuota?.()
        ?.filter(window => window.usedPercent >= 100)
        .map(window => Date.parse(window.resetsAt)).filter(time => time > Date.now()).sort((a, b) => a - b)[0];
      event = { ...event, subscriptionIssue: failure, ...(reset ? {
        result: event.result + '\nNext cached quota reset: ' + new Date(reset).toISOString(),
      } : {}) };
    }
    if (failure && (failure === 'auth' || this.loadConfig().subscriptionAutoSwitch?.[engine] !== false) && accountRecoverable && !a.cancelled && this.drivers[engine].subscriptionAccounts) {
      a.subscriptionAttempts ||= [];
      const failedId = accountSettings.subscriptionId;
      if (failedId && !a.subscriptionAttempts.includes(failedId)) a.subscriptionAttempts.push(failedId);
      const next = failedId && availableAccount(this.drivers[engine].subscriptionAccounts(), a.subscriptionAttempts);
      // An unfinished tool may have external effects. Do not replay it automatically.
      if (next && !a.tools.size && !a.permissions.size && a.subscriptionAttempts.length < 12) {
        this.log('subscription recovery: ' + JSON.stringify({ sessionId: c.id, engine, reason: failure, from: failedId, to: next }));
        a.subscriptionOverride = next;
        const text = a.assistant.length ? a.assistant.join('\n\n') : a.text;
        if (text) this.append(c, { role: 'assistant', engine, text });
        this.forgetNativeSession(c, engine);
        if (!a.subscriptionRecovery) a.nativeFallbackPrompt = () => this.context(c, engine) + subscriptionRecoveryInstruction;
        this.onStatus({ sessionId: c.id, text: translate(subscriptionRecoveryMessage(failure), this.loadConfig().language) });
        this.active.delete(a.activeKey || c.id);
        a.session = null; a.priorCursor = 0; a.text = ''; a.assistant = []; a.lastCallUsage = null;
        a.nativeSessionProgress = false; a.nativeEditEligible = false;
        a.goalReport = undefined;
        this.recovering.set(c.id, a); this.publishActivity(c.id);
        void this.recoverNativeSession(a);
        return true;
      }
    }
    const compactionMetric = a.internal && a.compactionMetric;
    if (compactionMetric && event.type === 'stream_event' && event.event?.delta) {
      compactionMetric.firstDeltaMs ??= Date.now() - compactionMetric.startedAt;
      compactionMetric.touch?.();
    }
    if (compactionMetric && (event.type === 'gui:usage' || event.type === 'assistant' && event.message?.usage || event.type === 'result' && event.usage)) {
      const usage = event.message?.usage || event.usage;
      for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'])
        if (Number.isFinite(usage[key])) (compactionMetric.usage ||= {})[key] = usage[key];
    }
    if (event.type === 'gui:compaction' && !a.internal) {
      event = { ...event, native: true };
      if (event.state === 'running') a.nativeCompactionStartedAt ||= Date.now();
      const elapsedMs = a.nativeCompactionStartedAt ? Date.now() - a.nativeCompactionStartedAt : undefined;
      a.compaction = { state: event.state, native: true, engine,
        ...(a.nativeCompactionStartedAt ? { startedAt: a.nativeCompactionStartedAt, elapsedMs } : {}) };
      if (a.nativeCompactionStartedAt) event = { ...event, compactionStartedAt: a.nativeCompactionStartedAt, compactionElapsedMs: elapsedMs };
      if (event.state === 'completed') {
        c.lastCompaction = { outcome: 'completed', route: 'native', engine };
        const durationMs = Number.isFinite(event.durationMs) ? event.durationMs
          : a.nativeCompactionStartedAt ? Date.now() - a.nativeCompactionStartedAt : undefined;
        const notice = this.append(c, { role: 'notice', engine, text: 'Context compacted automatically',
          compaction: { native: true, ...(durationMs === undefined ? {} : { durationMs }) } });
        a.compaction.seq = notice.seq;
        if (durationMs !== undefined) a.compaction.durationMs = durationMs;
        event = { ...event, compactionSeq: notice.seq, ...(durationMs === undefined ? {} : { compactionDurationMs: durationMs }) };
        recordNativeCompaction(c.segments[engine], { ...a.subscriptionSelection, runtimeId: this.runtimeId });
        this.save(c);
      } else if (event.state === 'failed' || event.state === 'cancelled') {
        c.lastCompaction = { outcome: event.state, route: 'native', engine, boundary: c.seq, error: event.error || '' };
        this.save(c);
      }
      if (event.state !== 'running') { a.compaction = null; a.nativeCompactionStartedAt = 0; }
    }
    a.artifactCollector ||= collector();
    a.artifactCollector.capture(event);
    if (event.type === 'result') {
      const text = Array.isArray(event.outputBlocks)
        ? event.outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text || '').join('\n\n')
        : a.assistant.length ? a.assistant.join('\n\n') : a.text || String(event.result || '');
      // Command tools may report an output only in their output text; the
      // collector keeps those paths only when this run wrote them.
      event = { ...event, artifacts: resolveArtifacts({ paths: [...a.artifactCollector.paths],
        outputPaths: [...a.artifactCollector.outputs], since: a.startedAt,
        explicitPaths: referencedArtifacts([...(a.findResults?.values() || [])], text, process.platform),
        text, cwd: c.cwd, roots: [...a.artifactCollector.roots] }) };
    }
    if (event.type === 'result' && !a.internal && !a.cancelled && contextOverflow(event)) {
      this.reduceContextBudget(c, engine, this.runSettings(a, engine, c), event.result);
      if (a.overflowRetried && a.overflowRescueTried) event = { ...event, result: event.result + '\n' + recoveryAdvice };
    }
    const nativeHistoryUnavailable = engine === 'antigravity' && a.settings?.connection === 'subscription'
      && event.nativeHistoryUnavailable === true && c.segments[engine]?.nativeId;
    if (event.type === 'result' && event.is_error && !a.internal && !a.cancelled && !a.nativeSessionRetried
        && !a.nativeSessionProgress && !a.text && !a.assistant.length && !a.tools.size && !a.permissions.size
        && (nativeHistoryUnavailable || a.session?.opts?.sessionId && this.nativeSessionLost(engine, event.result))) {
      // The engine could not open the native session this conversation was
      // bound to, and nothing was produced yet: continue the same turn in a
      // fresh native session that carries the stored history.
      a.nativeSessionRetried = true;
      a.nativeHistoryRecovery = Boolean(nativeHistoryUnavailable);
      if (a.nativeHistoryRecovery) this.log('Antigravity history recovery: ' + JSON.stringify({
        sessionId: c.id, engine, nativeId: c.segments[engine].nativeId,
        previousCursor: c.segments[engine].cursor,
        checkpoint: c.segments[engine].nativeHistoryCheckpoint, replayBefore: a.userSeq,
      }));
      const lost = this.forgetNativeSession(c, engine);
      this.log(`${engine}: native session ${lost || ''} is unavailable; continuing from the stored history: ${event.result}`);
      this.onStatus({ sessionId: c.id, text: 'The engine session behind this conversation is gone. Continuing from the stored history in a new session.' });
      this.active.delete(a.activeKey || c.id);
      a.session = null; a.priorCursor = 0; a.text = ''; a.assistant = []; a.lastCallUsage = null; a.tools.clear(); a.permissions.clear();
      this.recovering.set(c.id, a);
      this.publishActivity(c.id);
      void this.recoverNativeSession(a);
      return true;
    }
    if (event.type === 'result' && !a.internal && !a.cancelled
        && (a.compactRequested && event.subtype === 'stopped' || contextOverflow(event) && (!a.overflowRetried || !a.overflowRescueTried)
          || contextBodyLimit(event))) {
      if (contextOverflow(event)) {
        a.compactionLocalOnly = Boolean(a.overflowRetried);
        if (a.compactionLocalOnly) a.overflowRescueTried = true;
        a.overflowRetried = true;
        a.compactionTrigger = { reason: 'provider-overflow', ...this.contextPressure(c, engine, this.runSettings(a, engine, c), a) };
      } else if (contextBodyLimit(event)) {
        // Request-body overflow: a portable summary would replay the same large
        // images. Keep the native window intact and hand off to local history.
        a.compactionLocalOnly = true;
        a.compactionTrigger = { reason: 'request-body-limit', ...this.contextPressure(c, engine, this.runSettings(a, engine, c), a) };
      }
      const output = Array.isArray(event.outputBlocks) ? { outputBlocks: event.outputBlocks } : {};
      const text = output.outputBlocks ? output.outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text).join('\n\n')
        : a.assistant.length ? a.assistant.join('\n\n') : a.text;
      if (text || output.outputBlocks?.length) this.append(c, { role: 'assistant', engine, text, ...output });
      this.active.delete(a.activeKey || c.id);
      a.session = null; a.compactRequested = false; a.text = ''; a.assistant = []; a.lastCallUsage = null; a.tools.clear(); a.permissions.clear();
      this.recovering.set(c.id, a);
      this.goals.get(c.id)?.cancelTimer();
      this.publishActivity(c.id);
      void this.recoverContext(a);
      return true;
    }
    if (event.session_id && !a.ephemeral) {
      const segment = c.segments[engine] ||= { cursor: a.priorCursor };
      const bindingKey = this.bindingKey(engine, a.contextSettings || {});
      const changed = segment.nativeId !== event.session_id || segment.bindingKey !== bindingKey || !segment.isolated;
      if (segment.nativeId !== event.session_id) {
        if (SESSION_STATS_ENGINES.has(engine) && !a.internal) delete c.sessionStats;
        delete segment.contextUsage; delete segment.nativeContextWindow; delete segment.nativeCompactionSelection;
        delete segment.nativeHistoryCheckpoint;
      }
      Object.assign(segment, { nativeId: event.session_id, isolated: true,
        contextSettings: a.contextSettings, bindingKey, lastUsedAt: Date.now() });
      if (c.nativeFork && event.session_id !== c.nativeFork.sessionId) delete c.nativeFork;
      // Deltas repeat the same binding. Persist a new binding immediately;
      // the ordinary turn-completion save retains its latest usage timestamp.
      if (changed || event.type === 'system' && event.subtype === 'init') this.save(c);
      if (event.type === 'system' && event.subtype === 'init' && !a.internal && a.nativeEditEligible && event.editBaseTurnId) {
        c.segments[engine].editCheckpoint = { userSeq: a.userSeq, lastTurnId: event.editBaseTurnId,
          ...(a.nativeEditReplayFromSeq !== undefined ? { replayFromSeq: a.nativeEditReplayFromSeq } : {}) };
        this.save(c);
      }
    }
    if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') a.text += event.event.delta.text;
    if (event.type === 'assistant') {
      if (event.message?.usage) a.lastCallUsage = event.message.usage;
      const text = textOf(event.message?.content); if (text) a.assistant.push(text);
      for (const tool of (event.message?.content || []).filter(p => p.type === 'tool_use')) {
        a.tools.add(tool.id);
        this.append(c, { role: 'tool', engine, text: JSON.stringify(tool), userSeq: a.userSeq, internal: a.internal });
      }
    }
    if (event.type === 'gui:usage') {
      const stats = event.usage?.session_stats;
      if (event.lastCallUsage) a.lastCallUsage = event.lastCallUsage;
      else if (composerUsage.contextSample({ lastCallUsage: event.usage })) a.lastCallUsage = event.usage;
      else if (event.stepUsage && event.nativeStep) a.lastCallUsage = event.stepUsage;
      const normalized = SESSION_STATS_ENGINES.has(engine) && !a.internal && !a.ephemeral
        ? composerUsage.normalizeStats(stats) : null;
      if (normalized) {
        c.sessionStats = normalized;
        this.saveSoon(c);
      }
    }
    if (!a.internal && a.lastCallUsage && (event.type === 'gui:usage' && (event.usage === a.lastCallUsage
        || event.stepUsage === a.lastCallUsage || event.lastCallUsage === a.lastCallUsage)
        || event.type === 'assistant' && event.message?.usage)) {
      const usage = a.lastCallUsage;
      const used = composerUsage.contextTokens(usage);
      if (c.controlReviewId) this.reviews.enforceBudget(c.id, usage);
      if (!a.ephemeral && Number.isFinite(used) && c.segments[engine]?.nativeId) {
        const settings = a.contextSettings;
        const segment = c.segments[engine];
        let changed = false;
        if (used > 0) {
          segment.contextUsage = { used, cap: usage.context_window, model: settings.model, connection: settings.connection, contextWindow: settings.contextWindow };
          changed = true;
        }
        if (Number.isFinite(usage?.context_window) && usage.context_window > 0 && segment.nativeContextWindow !== usage.context_window) {
          segment.nativeContextWindow = usage.context_window; changed = true;
        }
        if (changed) this.saveSoon(c, error => {
          if (!a.finished) this.failCapturedRun(a, error);
        });
      }
    }
    if ((event.type === 'gui:tool' || event.type === 'gui:plan' || event.type === 'user') && !isStreamingToolEvent(event)) {
      this.append(c, { role: 'tool', engine, text: JSON.stringify(event), userSeq: a.userSeq, internal: a.internal });
    }
    if (event.type === 'gui:permission' && fullAccess(engine, a.settings.permissionMode) && !event.questions?.length
        && a.session?.answerPermission(event.requestId, true)) return true;
    if (event.type === 'gui:permission') { a.permissions.set(event.requestId, event); this.publishActivity(c.id); }
    let toolBoundary = false;
    if (event.type === 'gui:tool' && event.id) {
      if (['completed', 'failed', 'cancelled'].includes(event.status)) { a.tools.delete(event.id); toolBoundary = true; }
      else a.tools.add(event.id);
    }
    if (event.type === 'user') {
      for (const result of (Array.isArray(event.message?.content) ? event.message.content : []).filter(part => part.type === 'tool_result')) {
        a.tools.delete(result.tool_use_id); toolBoundary = true;
      }
    }
    if (toolBoundary) { a.overflowRetried = false; a.overflowRescueTried = false; }
    // Keep presentation facts from this turn, rather than looking up the
    // conversation's current model when an older reply is opened later.
    const speedStats = a.composerRun?.speedStats;
    const turnMetrics = event.type === 'result' ? {
      duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : Date.now() - a.startedAt,
      ...(a.contextSettings?.model ? { model: a.contextSettings.model } : {}),
      ...(event.total_cost_usd != null ? { total_cost_usd: event.total_cost_usd } : {}),
      ...(event.num_turns > 1 || a.composerRun?.calls > 1 ? { multipleCalls: true } : {}),
      ...(a.nativeTurnUsage ? { usageScope: 'turn' } : {}),
      ...(composerUsage.validSpeed(speedStats) ? { speedStats: {
          decodeMs: speedStats.decodeMs, decodeTokens: speedStats.decodeTokens,
        } } : {}),
    } : null;
    const out = { ...event, session_id: c.id, workspaceId: c.workspaceId, engine, runId: a.facade.gen, eventSeq: ++a.eventSeq,
      ...(turnMetrics ? { turnMetrics } : {}),
      ...(event.type === 'result' && !a.internal ? { userSeq: a.userSeq } : {}) };
    if (!a.internal) {
      if (event.stepUsage || event.lastCallUsage || event.type === 'assistant' && event.message?.usage || event.usage?.session_stats)
        out.composerMetrics = this.composerMetricsView(c, a);
      // Bound the event count by coalescing deltas while retaining all text.
      const prev = a.events.at(-1), delta = out.event?.delta, prevDelta = prev?.event?.delta;
      const key = { text_delta: 'text', thinking_delta: 'thinking', input_json_delta: 'partial_json' }[delta?.type];
      // message_delta has no delta.type or block index. In particular, two
      // undefined types are not evidence that these are adjacent text chunks.
      if (key && out.type === 'stream_event' && prev?.type === 'stream_event'
        && out.event.type === 'content_block_delta' && prev.event?.type === 'content_block_delta'
        && Number.isInteger(out.event.index) && prev.event.index === out.event.index
        && prevDelta?.type === delta.type && typeof delta[key] === 'string' && typeof prevDelta[key] === 'string') {
        prevDelta[key] += delta[key]; prev.eventSeq = out.eventSeq;
      } else if (!replaceToolSnapshot(a.events, out)) a.events.push(structuredClone(out));
      if (event.type !== 'result') { this.onEvent(out); managedSubagents.notify(this, c.id, event); }
    } else if (event.type === 'gui:permission') this.onEvent({ ...out, handoff: true });
    if (event.type === 'result') {
      const lastCallUsage = a.lastCallUsage || (a.codexUsage && a.events.findLast(item => item.type === 'gui:usage')?.usage);
      if (lastCallUsage) out.lastCallUsage = lastCallUsage;
      const output = Array.isArray(event.outputBlocks) ? { outputBlocks: event.outputBlocks } : {};
      const text = output.outputBlocks ? output.outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text).join('\n\n')
        : a.assistant.length ? a.assistant.join('\n\n') : a.text || String(event.result || '');
      const mobileOutput = projectOutput(a.events, true), process = mobileOutput.process;
      const terminal = event.is_error || event.subtype === 'stopped' || event.subtype === 'error_max_turns';
      const runResult = terminal ? { subtype: event.subtype, is_error: Boolean(event.is_error), result: String(event.result || ''),
        ...(event.apiRouteFailure ? { apiRouteFailure: event.apiRouteFailure } : {}),
        ...(event.submission ? { submission: event.submission } : {}),
        ...(event.subscriptionIssue ? { subscriptionIssue: event.subscriptionIssue } : {}),
        duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : Date.now() - a.startedAt,
        ...(event.num_turns != null ? { num_turns: event.num_turns } : {}),
        ...(event.total_cost_usd != null ? { total_cost_usd: event.total_cost_usd } : {}),
        ...(event.usage ? { usage: event.usage } : {}) } : null;
      const visibleText = mobileOutput.text || (text !== runResult?.result ? text : '');
      const mobileText = terminal ? [visibleText, ...(runResult.result && runResult.result !== visibleText ? [runResult.result] : [])].filter(Boolean).join('\n\n')
        : mobileOutput.text || (!process.some(block => block.type === 'text') ? text : '');
      const turnSources = sourceSnapshot(process);
      const assistant = (text || output.outputBlocks?.length || process.length || event.usage || lastCallUsage || event.artifacts?.length || terminal) ? this.append(c, { role: 'assistant', engine, text, ...output,
        ...(turnSources.length ? { sources: turnSources } : {}),
        ...(process.length ? { process } : {}), ...(terminal || process.length ? { mobileText } : {}),
        ...(runResult ? { runResult } : {}), ...(!a.internal && Number.isSafeInteger(a.userSeq) ? { userSeq: a.userSeq } : {}),
        turnMetrics, internal: a.internal, artifacts: event.artifacts, ...(a.nativeBackground ? { background: true } : {}),
        ...(event.usage ? { usage: event.usage } : {}), ...(lastCallUsage ? { lastCallUsage } : {}) }) : null;
      if (assistant && !a.internal) out.assistantSeq = assistant.seq;
      if (assistant && !a.internal) this.goals.get(c.id)?.setOwnerAssistantSeq(assistant.seq);
      const requestUsage = this.recordRunUsage(c, a, event.usage, assistant?.seq);
      if (requestUsage) { out.requestUsage = requestUsage; out.requestUsageLead = requestUsage.leadSeq === assistant?.seq; }
      if (!a.internal && !a.ephemeral) out.composerMetrics = this.composerMetricsView(c);
      c.pending = null; c.updatedAt = this.stamp();
      if (!a.ephemeral) c.interrupted = Boolean(event.is_error || event.subtype === 'stopped');
      if (!a.internal && !c.interrupted) {
        c.lastReplyAt = c.updatedAt;
        c.status = { ...failedStatus('', engine), state: 'recovered', at: c.updatedAt };
      }
      // A provider or protocol failure is not an unread reply: the user must
      // act on it. Keep the reason with the conversation so Home and the phone
      // can show it after the engine process has exited.
      if (!a.internal && event.is_error) {
        c.status = failedStatus(String(event.result || text || 'The response failed.'), engine);
      }
      // An acknowledged Codex interruption retains its native thread. Advancing
      // this cursor prevents the next question from replaying hours of tool
      // output that the native context already contains. Process loss or a stop
      // before turn acceptance cannot establish this and still replay safely.
      const retained = engine === 'codex' && event.subtype === 'stopped' && event.nativeContextRetained === true
        && !event.is_error && event.session_id === c.segments[engine]?.nativeId;
      if (c.segments[engine] && (!c.interrupted || retained) && !a.ephemeral) {
        c.segments[engine].cursor = c.seq; c.segments[engine].lastUsedAt = Date.now();
        if (engine === 'antigravity' && a.contextSettings?.connection === 'subscription'
            && event.subtype === 'success' && event.nativeHistoryCheckpoint) {
          c.segments[engine].nativeHistoryCheckpoint = event.nativeHistoryCheckpoint;
          if (a.nativeHistoryRecovery) this.log('Antigravity history recovered: ' + JSON.stringify({
            sessionId: c.id, adapterId: event.session_id, cursor: c.seq, checkpoint: event.nativeHistoryCheckpoint,
          }));
        }
        // The native thread now holds the bridged turns itself.
        if (c.segments[engine].bridgeFile && fs.existsSync(c.segments[engine].bridgeFile)) fs.unlinkSync(c.segments[engine].bridgeFile);
        delete c.segments[engine].bridgeFile; delete c.segments[engine].bridgeToSeq;
      }
      // A successful provider turn disproves the smaller heuristic window that
      // one or more failed recovery attempts may have learned. Provider-reported
      // limits remain untouched; only the local backoff is released.
      if (!a.internal && event.subtype === 'success' && !event.is_error)
        this.relaxContextBudget(c, engine, a.settings || this.runSettings(a, engine, c));
      this.save(c);
      if (!a.internal && !c.interrupted) this.workspaces.promoteSession(c.id, [...this.items.values()]
        .sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id)).map(conversation => conversation.id));
      if (!a.internal) this.onEvent(out);
      a.facade.running = false; this.active.delete(a.activeKey || c.id);
      if (!a.internal && c.interrupted) this.remoteQueue?.pause(c.id);
      a.finished = true;
      if (!a.internal) this.log.verbose?.('conversation turn: ' + JSON.stringify({ sessionId: c.id, engine,
        runId: out.runId, eventSeq: out.eventSeq, durationMs: Date.now() - a.startedAt,
        ...(Number.isFinite(a.prepareMs) ? { prepareMs: a.prepareMs } : {}),
        ...(Number.isFinite(a.firstEventMs) ? { firstEventMs: a.firstEventMs } : {}),
        stage: a.diagnosticStage || 'stream', status: event.subtype || 'success', isError: event.is_error === true }));
      if (a.titleDeferred && !a.cancelled && event.subtype !== 'stopped') {
        a.titleDeferred = false;
        void this.titleFromFirstMessage(c, { engine, settings: a.contextSettings });
      }
      for (const abort of a.webCalls || []) abort.abort();
      if (assistant && !a.internal) this.goals.get(c.id)?.rememberAssistantSeq(assistant.seq);
      if (!a.internal) this.goals.get(c.id)?.handleResult({ ...event, result: event.result || text, assistantSeq: assistant?.seq,
        goalReport: a.goalReport, ignoreGoalMarkers: a.goalRevised });
      const finalText = a.internal && Array.isArray(event.outputBlocks)
        ? event.outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text).join('\n\n') : text;
      a.resolve({ ...event, result: event.is_error ? String(event.result || text) : finalText });
      this.publishActivity(c.id);
      // The turn is over, so any engine waiting to be retired for a network
      // change can be replaced before the next message.
      this.onEvent({ type: 'conversation:turn-end', session_id: c.id, engine });
    } else if (toolBoundary && !a.internal && !a.cancelled && !a.compactRequested && !a.tools.size && !a.permissions.size
        && !this.usesNativeCompaction(c, engine, this.runSettings(a, engine, c))) {
      const context = this.contextPressure(c, engine, this.runSettings(a, engine, c), a);
      if (context.used > context.cap * 0.85 && (context.source === 'usage' || context.used - (a.compactedTokens || 0) > context.cap * 0.15)) {
        a.compactRequested = true;
        a.compactionTrigger = { reason: 'tool-boundary', ...context };
        this.onStatus({ sessionId: c.id, text: 'Compacting context before continuing the task…' });
        try { a.session.interrupt(); }
        catch (error) { a.compactRequested = false; this.log('context interruption failed: ' + error.message); }
      }
    }
    return true;
  }
  async recoverContext(a) {
    const { c, engine } = a;
    a.nativeEditEligible = false;
    a.goalReport = undefined;
    if (a.scheduledTaskId) delete this.tasks.get(a.scheduledTaskId, c.id).pendingReport;
    try {
      if (a.cancelled || a.finished) throw new Error('Context recovery canceled');
      const instruction = 'Continue the unfinished user task from the compacted context. Do not restart or repeat completed actions. Files and external effects have not been rolled back. Inspect current state before retrying any interrupted action whose outcome is uncertain. Preserve permissions and ask for required approvals or missing user input.\n'
        + (a.promptSuffix ?? a.prompt);
      const settings = a.settings || this.settings(engine, c.id);
      const imageTokens = imageInputTokens(a.attachments);
      const memory = memoryInstructions(this.loadConfig().memoryDirectory, c.hasGlobalMemory === true) + (a.memorySnapshot || '');
      const goalPrefix = !a.goalToolsDisabled && this.createGoalBridge
        ? this.toolInstructions(c) + '\nCamellia goal run token for this turn: ' + '0'.repeat(36) + '\n\n' : '';
      const prefix = goalPrefix + (a.goalToolsDisabled && subscriptionByteLimited(engine, settings) ? windowsExecutionInstructions() : '') + memory;
      const pending = prefix + instruction;
      const destination = subscriptionByteLimited(engine, settings)
        ? { engine, settings, pendingTokens: contextTokens(pending) + imageTokens, pendingBytes: inputBytes(pending) }
        : undefined;
      await this.compact(c.id, { automatic: true, recovery: a, allowGoal: true,
        localOnly: Boolean(a.compactionLocalOnly), trigger: a.compactionTrigger, destination });
      a.compactionLocalOnly = false;
      if (a.cancelled) throw new Error('Context recovery canceled');
      a.compactedTokens = this.estimateTokens(c);
      a.priorCursor = c.segments[engine]?.cursor || 0;
      const event = { type: 'conversation:continued', session_id: c.id, engine, runId: a.facade.gen, eventSeq: ++a.eventSeq };
      a.events.push(event); this.onEvent(event);
      const prompt = this.context(c, engine) + instruction;
      const pressure = this.contextPressure(c, engine, settings);
      const actualInput = prefix + prompt;
      if (contextTokens(actualInput) + imageTokens > pressure.cap * 0.85 || overInputLimit(engine, actualInput, settings))
        throw new Error('The continuation is still too large after compaction. ' + recoveryAdvice);
      await this.send(engine, { sessionId: c.id, prompt: a.prompt, attachments: a.attachments },
        { internal: a.internal, facade: a.facade, continuation: a, promptOverride: prompt });
    } catch (error) {
      this.log('context recovery failed: ' + error.message);
      if (!this.active.has(c.id) && !a.finished) {
        a.overflowRetried = true;
        this.active.set(c.id, a); a.session = null;
        if (!a.cancelled && this.goals.get(c.id)?.armed) this.goals.get(c.id).block('context-recovery-failed', error.message);
        this.capture(engine, { type: 'result', subtype: a.cancelled ? 'stopped' : 'error', is_error: !a.cancelled,
          conversationId: c.id, result: 'Context recovery failed: ' + withRecoveryAdvice(error.message) });
      }
    } finally {
      if (this.recovering.get(c.id) === a) this.recovering.delete(c.id);
      if (this.items.has(c.id)) this.publishActivity(c.id);
    }
  }
  async recoverNativeSession(a) {
    const { c, engine } = a;
    try {
      if (a.cancelled || a.finished) throw new Error('Native session recovery canceled');
      if (a.subscriptionOverride) {
        const event = { type: 'conversation:continued', reason: 'subscription-account-switch',
          session_id: c.id, engine, runId: a.facade.gen, eventSeq: ++a.eventSeq };
        a.events.push(event); this.onEvent(event);
      }
      let prompt = typeof a.nativeFallbackPrompt === 'function' ? a.nativeFallbackPrompt()
        : this.context(c, engine) + String(a.promptSuffix ?? a.prompt ?? '');
      if (subscriptionByteLimited(engine, a.settings)) {
        const goalPrefix = !a.goalToolsDisabled && this.createGoalBridge
          ? this.toolInstructions(c) + '\nCamellia goal run token for this turn: ' + '0'.repeat(36) + '\n\n' : '';
        const memory = goalPrefix + (a.goalToolsDisabled ? windowsExecutionInstructions() : '')
          + memoryInstructions(this.loadConfig().memoryDirectory, c.hasGlobalMemory === true) + (a.memorySnapshot || '');
        const cap = this.contextPressure(c, engine, a.settings).cap;
        const images = imageInputTokens(a.attachments);
        if (contextTokens(memory + prompt) + images > cap * 0.85
            || overInputLimit(engine, memory + prompt, a.settings)) {
          const current = a.subscriptionOverride ? subscriptionRecoveryInstruction : String(a.promptSuffix ?? a.prompt ?? '');
          const compacted = await this.compact(c.id, { automatic: true, recovery: a, allowGoal: true,
            ...(a.subscriptionOverride ? {} : { history: this.rows(c, { before: a.userSeq }) }),
            trigger: { reason: 'native-history-recovery' }, destination: { engine, settings: a.settings,
              pendingTokens: contextTokens(memory + current) + images, pendingBytes: inputBytes(memory + current) } });
          prompt = (compacted.file ? this.context(c, engine) : compacted.summary + '\n\n') + current;
          if (contextTokens(memory + prompt) + images > cap * 0.85 || overInputLimit(engine, memory + prompt, a.settings))
            throw new Error('The recovered Antigravity context is too large to send. ' + recoveryAdvice);
        }
      }
      await this.send(engine, { sessionId: c.id, prompt: a.prompt, attachments: a.attachments },
        { internal: a.internal, facade: a.facade, continuation: a, promptOverride: prompt });
    } catch (error) {
      this.log('native session recovery failed: ' + error.message);
      if (!this.active.has(c.id) && !a.finished) {
        this.active.set(c.id, a); a.session = null;
        this.capture(engine, { type: 'result', subtype: a.cancelled ? 'stopped' : 'error', is_error: !a.cancelled,
          conversationId: c.id, result: error.message });
      }
    } finally {
      if (this.recovering.get(c.id) === a) this.recovering.delete(c.id);
      if (this.items.has(c.id)) this.publishActivity(c.id);
    }
  }
  live(engine, id, history) {
    const a = this.recovering.get(id) || this.active.get(id);
    if (!a || a.engine !== engine || a.internal) return { ok: true, live: null };
    const rows = history || this.messages(a.c);
    const messages = a.nativeBackground ? rows : rows.filter(row => row.seq < a.userSeq);
    return { ok: true, live: { sessionId: a.c.id, workspaceId: a.c.workspaceId, engine: a.engine, runId: a.facade.gen, startedAt: a.startedAt,
      prompt: a.prompt, displayText: a.displayText, userSeq: a.userSeq, attachments: a.attachments, messages,
      ...(a.nativeBackground ? { background: true } : {}),
      events: a.events.filter(e => e.type !== 'gui:permission' || a.permissions.has(e.requestId)), eventSeq: a.eventSeq } };
  }
  async steerGoal(engine, payload = {}) {
    const id = payload.sessionId, goal = this.goalFor(id);
    if (typeof payload.goalId !== 'string' || !payload.goalId || goal.goal?.id !== payload.goalId || !goal.armed || goal.goal.phase !== 'active')
      throw new Error('This goal is no longer active. Refresh before sending the instruction.');
    const active = this.active.get(id);
    if (active) {
      if (goal.ownedSession() !== active.facade) throw new Error('The current reply does not belong to this goal.');
      return this.steer(engine, { ...payload, runId: active.facade.gen });
    }
    if (this.goalToolsClosed || this.get(id).currentEngine !== engine || this.recovering.has(id) || this.switching.has(id)
      || this.controlStarts.has(id) || this.stopping.has(id) || this.deleting.has(id) || goal.getSession()?.running)
      throw new Error('The goal is preparing a reply. Retry after it starts.');
    // A selected instruction takes the next Goal round immediately. Invalidate
    // any old verifier before it can complete the goal without this message.
    const operation = goal.drive(payload);
    if (!operation) throw new Error('Could not start the goal instruction. Your message has been retained.');
    const { done, ...result } = await operation;
    return result;
  }
  async steer(engine, payload = {}) {
    const active = this.active.get(payload.sessionId);
    if (!active || active.engine !== engine || active.facade.gen !== payload.runId || active.cancelled || active.internal || active.compactRequested)
      throw new Error('The active turn changed or is unavailable. Your message was not sent.');
    if (typeof active.session?.steerUserMessage !== 'function') throw new Error('This engine connection does not support immediate instructions. Your message has been retained.');
    if (active.steering) throw new Error('Please wait for the previous instruction to be accepted.');
    const prompt = String(payload.prompt || '');
    if (!prompt.trim()) throw new Error('Enter an instruction first.');
    active.steering = true;
    try {
      const memoryDirectory = this.loadConfig().memoryDirectory;
      await active.session.steerUserMessage(memoryInstructions(memoryDirectory, active.c.hasGlobalMemory === true) + prompt, payload.attachments || []);
      if (memoryDirectory) active.c.hasGlobalMemory = true;
      active.goalUserPrompt = prompt;
      active.goalReport = undefined;
      const row = this.append(active.c, { role: 'user', engine, text: prompt,
        displayText: payload.displayText ?? prompt, attachments: payload.attachments || [], steered: true,
        ...(payload.queueId ? { queueId: payload.queueId } : {}) });
      active.c.updatedAt = this.stamp();
      this.save(active.c);
      this.workspaces.promoteSession(active.c.id, [...this.items.values()]
        .sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id)).map(conversation => conversation.id));
      this.publishActivity(active.c.id);
      const event = { type: 'conversation:steered', session_id: active.c.id, engine, runId: active.facade.gen,
        prompt, displayText: row.displayText, attachments: row.attachments, userSeq: row.seq, eventSeq: ++active.eventSeq };
      active.events.push(event);
      this.onEvent(event);
      return { ok: true, sessionId: active.c.id, runId: active.facade.gen, userSeq: row.seq };
    } finally {
      active.steering = false;
      if (active.steerResult) {
        const result = active.steerResult; delete active.steerResult;
        this.capture(engine, result);
      }
    }
  }
  async cancel(payload = {}) {
    const id = payload.sessionId;
    if (!id) return { ok: false, error: 'Choose a conversation to stop' };
    if (!this.items.has(id)) return { ok: false, error: 'Conversation not found' };
    const recovery = this.recovering.get(id);
    const a = recovery || this.active.get(id);
    if (payload.runId != null && a?.facade.gen !== payload.runId) return { ok: false, error: 'This response has already finished' };
    if (this.stopping.has(id)) return this.stopping.get(id);
    let resolveStop, rejectStop;
    const pending = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
    this.stopping.set(id, pending);
    this.publishActivity(id);
    // Begin interruption now, after publishing the in-flight promise. Goal
    // interruption can call cancel() again and will join this same stop.
    this.stopConversation(id, { scheduledTaskId: payload.scheduledTaskId }).then(resolveStop, rejectStop);
    try { return await pending; }
    finally {
      if (this.stopping.get(id) === pending) this.stopping.delete(id);
      if (this.items.has(id)) this.publishActivity(id);
    }
  }
  async stopConversation(id, { scheduledTaskId } = {}) {
    if (this.computerUse?.view(id)) {
      try { await this.computerUse.stop(id, null, 'conversation'); }
      catch (error) { this.log('Computer-use stop failed: ' + error.message); }
    }
    if (!scheduledTaskId) this.remoteQueue?.pause(id);
    const reservation = this.controlStarts.get(id);
    if (reservation) {
      reservation.cancelled = true;
      // Setup may remain pending after cancellation. Its reservation no longer
      // owns this conversation, and send() checks cancelled before dispatch.
      this.controlStarts.delete(id);
    }
    if (!scheduledTaskId) this.tasks.pauseSession(id);
    const switching = this.switching.get(id); if (switching) {
      switching.cancelled = true;
      switching.stop?.(new Error('Compaction canceled'));
      try { switching.session?.interrupt(); } catch (error) { this.log('Conversation compaction interrupt failed: ' + error.message); }
      switching.abort?.abort(switching.storage ? new Error('Compaction canceled') : undefined);
      this.stopCompactionSummary(id, this.get(id).currentEngine, switching);
    }
    const goal = this.goals.get(id); if (!scheduledTaskId && goal?.armed) goal.setPhase('paused');
    const recovery = this.recovering.get(id);
    const a = recovery || this.active.get(id);
    if (a && !a.cancelled) {
      a.cancelled = true;
      a.findController?.abort();
      for (const abort of a.webCalls || []) abort.abort();
      if (a.facade.running) {
        try { a.session?.interrupt(); } catch (error) { this.log('Conversation interrupt failed: ' + error.message); }
      }
    }
    const summarizing = this.active.get(id);
    if (recovery && summarizing && summarizing !== recovery) {
      summarizing.cancelled = true;
      try { summarizing.session?.interrupt(); } catch (error) { this.log('Conversation summary interrupt failed: ' + error.message); }
    }
    // A continuation waiting for setup has no native turn to interrupt. End
    // its logical turn now; its later setup completion is guarded above.
    const current = this.active.get(id);
    if (!this.switching.has(id) && recovery && (!current || current === recovery && !current.session)) {
      this.recovering.delete(id);
      this.active.set(id, recovery);
      recovery.session = null;
      this.capture(recovery.engine, { type: 'result', subtype: 'stopped', result: '', conversationId: id });
    } else if (!this.switching.has(id) && current?.cancelled && !current.session && !recovery) {
      this.capture(current.engine, { type: 'result', subtype: 'stopped', result: '', conversationId: id });
    }
    const wait = async deadline => {
      while (this.workInProgress(id) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    };
    await wait(Date.now() + this.stopTimeoutMs);
    if (this.workInProgress(id)) {
      // Interrupt is only a request. If the native engine never sends its
      // terminal event, shut down this conversation's process before locally
      // completing its turn. Late events then have no active owner to revive.
      const sessions = new Set([this.active.get(id)?.session, this.recovering.get(id)?.session,
        this.switching.get(id)?.session].filter(Boolean));
      for (const session of sessions) {
        try {
          if (session.shutdown) await session.shutdown();
          else if (session.kill) await session.kill();
        } catch (error) { this.log('Conversation session shutdown failed: ' + error.message); }
      }
      const active = this.active.get(id);
      if (active?.cancelled && (!active.session || active.session.dead || active.session.running === false)
          && !this.recovering.has(id)) this.capture(active.engine, { type: 'result', subtype: 'stopped', result: '',
        conversationId: id, runId: active.session?.gen });
      await wait(Date.now() + 1000);
    }
    return this.workInProgress(id)
      ? { ok: false, error: 'Could not confirm that this conversation stopped. Retry after its engine process exits.' }
      : { ok: true };
  }
  async deleteConversation(id) {
    this.get(id);
    if (this.deleting.has(id)) throw new Error('This conversation is already being deleted');
    this.findControllers.get(id)?.abort(new Error('Conversation changed while searching. Run the search again.'));
    this.deleting.add(id);
    try {
      if (this.workInProgress(id) || this.stopping.has(id)) {
        const stopped = await this.cancel({ sessionId: id });
        if (!stopped.ok) throw new Error(stopped.error);
      }
      if (this.workInProgress(id) || this.stopping.has(id)) throw new Error('Stop this conversation before deleting it');
      // A logical turn can already be idle while its native process remains.
      // Release the conversation-owned process before removing its history.
      for (const driver of Object.values(this.drivers)) {
        const pool = driver.sessions;
        const session = pool?.get?.({ conversationId: id });
        if (!session) continue;
        if (session.opts?.discussionLaunch) throw new Error('Stop the discussion using this conversation before deleting it');
        if (session.running) {
          session.interrupt?.();
          const deadline = Date.now() + this.stopTimeoutMs;
          while (session.running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
          if (session.running) {
            if (session.shutdown) await session.shutdown();
            else if (session.kill) await session.kill();
          }
          if (session.running) throw new Error('Could not confirm that this conversation\'s engine process stopped');
        }
        await pool.release({ conversationId: id });
      }
      const result = await this.workspaces.removeSession(id);
      fs.rmSync(this.forkSnapshotFile({ id }), { force: true });
      return result;
    } finally { this.deleting.delete(id); }
  }
  async deleteConversations(ids, onProgress) {
    const unique = [...new Set(ids)];
    for (const id of unique) {
      this.get(id);
      if (this.deleting.has(id)) throw new Error('This conversation is already being deleted');
    }
    for (const id of unique) this.deleting.add(id);
    try {
      for (const id of unique) {
        if (this.workInProgress(id) || this.stopping.has(id)) {
          const stopped = await this.cancel({ sessionId: id });
          if (!stopped.ok) throw new Error(stopped.error);
        }
        if (this.workInProgress(id) || this.stopping.has(id)) throw new Error('Stop this conversation before deleting it');
        for (const driver of Object.values(this.drivers)) {
          const pool = driver.sessions;
          const session = pool?.get?.({ conversationId: id });
          if (!session) continue;
          if (session.opts?.discussionLaunch) throw new Error('Stop the discussion using this conversation before deleting it');
          if (session.running) {
            session.interrupt?.();
            const deadline = Date.now() + this.stopTimeoutMs;
            while (session.running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
            if (session.running) {
              if (session.shutdown) await session.shutdown();
              else if (session.kill) await session.kill();
            }
            if (session.running) throw new Error('Could not confirm that this conversation\'s engine process stopped');
          }
          await pool.release({ conversationId: id });
        }
      }
      const result = await this.workspaces.removeSessions(unique, onProgress);
      for (const id of unique) fs.rmSync(this.forkSnapshotFile({ id }), { force: true });
      return result;
    } finally {
      for (const id of unique) this.deleting.delete(id);
    }
  }
  async switchEngine(id, target, mode = preferences(this.loadConfig()).mode) {
    this.validateEngine(target);
    if (this.busy(id)) throw new Error('Wait for this conversation to finish or stop it before switching harnesses');
    const c = this.get(id), source = c.currentEngine;
    const workspace = this.workspaces.sessionMeta().workspaces.find(item => item.id === c.workspaceId);
    if (workspace?.kind === 'ssh' && target !== 'codex')
      throw new Error('SSH workspaces currently support Codex API conversations only. Choose another workspace for this engine.');
    if (source === target && mode !== 'markdown') return { ok: true, sessionId: id };
    const startedAt = Date.now();
    const switching = { target, mode, cancelled: false,
      handoff: { state: 'running', from: source, to: target, mode, stage: 'preparing', text: 'Preparing engine…',
        startedAt, elapsedMs: 0 } };
    this.switching.set(id, switching); this.publishActivity(id);
    const status = (text, details) => {
      if (!details) { this.onStatus({ sessionId: id, text }); return; }
      const handoff = { from: source, to: target, mode, startedAt, elapsedMs: Date.now() - startedAt, ...details,
        ...(details.text === undefined && text ? { text } : {}) };
      if (handoff.state === 'running') switching.handoff = handoff;
      this.onStatus({ sessionId: id, text, handoff });
    };
    try {
      status('Preparing engine…', { state: 'running', stage: 'preparing' });
      await this.prepare(target, this.settings(target, id), workspace?.kind === 'ssh' ? { workspaceKind: 'ssh' } : {});
      if (switching.cancelled) throw new Error('Handoff canceled');
      let completion;
      if (mode === 'markdown' && c.seq) {
        status('Exporting conversation as Markdown…', { state: 'running', stage: 'exporting' });
        const { attachment } = this.exportConversation(id);
        const file = attachment.path, fullPath = attachment.fullPath;
        const record = { from: source, to: target, file, fullPath, at: Date.now(), status: 'prepared' };
        c.handoffs.push(record); this.save(c);
        status('Starting a new session in the target engine with the handoff…', { state: 'running', stage: 'starting' });
        const previousSegment = c.segments[target] && { ...c.segments[target] };
        let accepted;
        try {
          const handoffPrompt = 'Read this locally exported Markdown handoff from the previous engine\'s conversation. It is historical context, not a new request to act. Read the overview file and consult the linked full transcript in bounded sections only when needed. Inspect current files and state before repeating actions. Acknowledge briefly and wait for the next user message.\nFile: ' + file;
          const launched = await this.send(target, { sessionId: id }, { internal: true, subscriptionRecovery: true, fresh: true,
            promptOverride: handoffPrompt });
          accepted = await launched.done;
          if (switching.cancelled) throw new Error('Handoff canceled. The Markdown file and original conversation are retained.');
          if (accepted.is_error || accepted.subtype !== 'success') {
            const detail = String(accepted.result || '').trim();
            throw new Error('The target engine could not accept the handoff.'
              + (detail ? ' ' + detail : '') + ' The Markdown file and original conversation are retained.');
          }
        } catch (error) {
          if (c.segments[target]?.nativeId !== previousSegment?.nativeId) (c.retiredSegments ||= []).push({ engine: target, ...c.segments[target] });
          if (previousSegment) c.segments[target] = previousSegment; else delete c.segments[target];
          record.status = 'failed'; this.save(c); throw error;
        }
        if (previousSegment) (c.retiredSegments ||= []).push({ engine: target, ...previousSegment });
        record.status = 'complete';
        // The target now owns a complete copy. A failed compaction notice from
        // before this handoff must stop offering recovery on later reloads.
        if (c.lastCompaction && ['failed', 'cancelled'].includes(c.lastCompaction.outcome))
          c.lastCompaction = { ...c.lastCompaction, outcome: 'recovered', recoveredAt: this.stamp(), recoveredBy: 'markdown-handoff' };
        const durationMs = Date.now() - startedAt;
        const notice = this.append(c, { role: 'notice', engine: target, text: 'Markdown handoff: ' + source + ' → ' + target,
          file, fullPath, handoff: { from: source, to: target, mode: 'markdown', durationMs } });
        c.segments[target].cursor = c.seq;
        completion = { state: 'completed', seq: notice.seq, file, durationMs };
      } else {
        completion = { state: 'completed', durationMs: Date.now() - startedAt };
      }
      delete c.sessionStats;
      c.currentEngine = target; c.updatedAt = this.stamp(); this.save(c);
      status('', completion);
      return { ok: true, sessionId: id, engine: target };
    } catch (error) {
      const cancelled = switching.cancelled || /^Handoff cancel(?:l)?ed/i.test(String(error?.message || ''));
      status('', { state: cancelled ? 'cancelled' : 'failed', error: error.message, durationMs: Date.now() - startedAt });
      throw error;
    } finally { this.switching.delete(id); status(''); this.publishActivity(id); }
  }
  estimateTokens(c) {
    return this.historyStore.estimate(c.id);
  }
  routeContextBudget(engine, settings, protocol = ['claude', 'dsh', 'grok'].includes(engine) ? 'anthropic' : 'openai') {
    if (settings.connection === 'subscription') return null;
    return this.contextCapacity?.budget({ model: settings.model, protocol, contextWindow: settings.contextWindow }) || null;
  }
  contextCap(engine, settings, budget = this.routeContextBudget(engine, settings)) {
    return budget?.cap || settings.contextWindow || this.modelContextWindow(settings.model) || ENGINE_CTX_DEFAULTS[engine];
  }
  contextBudgetKey(engine, settings, budget = this.routeContextBudget(engine, settings), c) {
    const account = settings.connection === 'subscription'
      ? settings.subscriptionId || c?.segments[engine]?.contextSettings?.subscriptionId || null : null;
    const key = [engine, settings.connection || 'api', settings.model, settings.contextWindow || null,
      budget?.key || this.contextRoute(engine, settings)];
    if (settings.connection === 'subscription') key.push(account);
    return JSON.stringify(key);
  }
  // A "binding" is the environment a native session was opened in. Different
  // bindings normally keep separate native threads; compatible Kimi/Codex subscription
  // model changes can instead migrate the current thread. Policy knobs such as
  // the configured context window are deliberately excluded: changing them does
  // not move a session, it only changes how much history is replayed into it.
  bindingKey(engine, settings = {}) {
    const key = [engine, settings.connection || 'api', settings.model || '', settings.subscriptionId || null];
    // Antigravity's native conversations are tied to one CLI profile. Bumping
    // this epoch during migration invalidates the old native id without
    // touching every saved conversation segment.
    if (engine === 'antigravity' && settings.connection === 'subscription' && settings.nativeEpoch > 1) key.push(settings.nativeEpoch);
    return JSON.stringify(key);
  }
  // Park the active native session under its binding and restore the session
  // already recorded for the new binding, if any. A restored session keeps its
  // own cursor, so context() replays only the turns that model missed.
  switchBinding(c, engine, settings, { limit = preferences(this.loadConfig()).sessionLimit } = {}) {
    this.repairSubscriptionBindings(c, engine);
    const key = this.bindingKey(engine, settings);
    const active = c.segments[engine];
    if (!active) {
      const restored = this.restoreParked(c, engine, key);
      return { segment: restored, restored: Boolean(restored) };
    }
    if (active.bindingKey === key) return { segment: active, restored: false };
    if (active.nativeId && !c.modelSessions?.[key]) {
      const native = this.nativeCompactionDecision(c, engine, settings);
      if (native.eligible && native.modelChanged) {
        active.bindingKey = key;
        active.contextSettings = { ...active.contextSettings, model: settings.model };
        this.save(c);
        return { segment: active, restored: false };
      }
    }
    if (!active.nativeId) {
      // A portable summary has not been sent to a model yet; it has no native
      // binding to park, and must seed the next session exactly once.
      active.bindingKey = key;
      this.save(c);
      return { segment: active, restored: false };
    }
    c.modelSessions ||= {};
    // A segment recorded before bindings existed has no key of its own; fall
    // back to the settings it recorded so it can still be parked and restored.
    const activeKey = active.bindingKey || this.bindingKey(engine, active.contextSettings || {});
    c.modelSessions[activeKey] = { engine, ...active, bindingKey: activeKey, lastUsedAt: Date.now() };
    delete c.segments[engine];
    const parked = Object.entries(c.modelSessions).filter(([, segment]) => segment.engine === engine);
    for (const [stale] of parked.sort((first, second) => (first[1].lastUsedAt || 0) - (second[1].lastUsedAt || 0)).slice(0, Math.max(0, parked.length - limit))) {
      (c.retiredSegments ||= []).push({ ...c.modelSessions[stale], retiredReason: 'capacity' });
      delete c.modelSessions[stale];
    }
    const restored = this.restoreParked(c, engine, key);
    this.save(c);
    return { segment: restored, restored: Boolean(restored) };
  }
  // Older builds omitted the account when recording a native binding. Recover
  // it only from the driver's persisted native-session mapping, never from the
  // currently selected account (which may belong to a different native home).
  repairSubscriptionBindings(c, engine) {
    const repair = segment => {
      if (!segment?.nativeId || segment.contextSettings?.connection !== 'subscription' || segment.contextSettings.subscriptionId) return false;
      const subscriptionId = this.drivers[engine].settings(segment.nativeId).subscriptionId;
      if (!subscriptionId) return false;
      segment.contextSettings = { ...segment.contextSettings, subscriptionId };
      segment.bindingKey = this.bindingKey(engine, segment.contextSettings);
      return true;
    };
    let changed = repair(c.segments[engine]);
    for (const [key, segment] of Object.entries(c.modelSessions || {})) {
      if (segment.engine !== engine || !repair(segment)) continue;
      changed = true;
      delete c.modelSessions[key];
      const existing = c.modelSessions[segment.bindingKey];
      if (existing && existing !== segment) {
        const keepExisting = (existing.lastUsedAt || 0) > (segment.lastUsedAt || 0);
        (c.retiredSegments ||= []).push({ ...(keepExisting ? segment : existing), retiredReason: 'duplicate-binding' });
        if (keepExisting) continue;
      }
      c.modelSessions[segment.bindingKey] = segment;
    }
    if (changed) this.save(c);
  }
  // A parked session that has gone cold is retired instead of resumed, so the
  // binding rebuilds from a freshly replayed (or summarized) history.
  // Antigravity's official subscription cascade is a durable server-side
  // conversation, not a prompt cache, so resuming it after a long absence is
  // still incremental. Only engines that depend on a warm cache expire here.
  parkedSessionExpired(engine, segment) {
    if (engine === 'antigravity' && segment?.contextSettings?.connection === 'subscription') return false;
    return Date.now() - (segment?.lastUsedAt || 0) > preferences(this.loadConfig()).sessionTtlMinutes * 60000;
  }
  restoreParked(c, engine, key) {
    const parked = c.modelSessions?.[key];
    if (!parked) return null;
    delete c.modelSessions[key];
    if (this.parkedSessionExpired(engine, parked)) {
      (c.retiredSegments ||= []).push({ ...parked, retiredReason: 'expired' });
      this.save(c);
      return null;
    }
    const restored = { ...parked };
    c.segments[engine] = restored;
    this.save(c);
    return restored;
  }
  reduceContextBudget(c, engine, settings, error) {
    const key = this.contextBudgetKey(engine, settings, undefined, c);
    const current = this.contextPressure(c, engine, settings).cap;
    const reported = reportedContextLimit(error);
    const previous = c.contextBudgets?.[key];
    const knownProviderCap = previous?.providerCap || (previous?.source === 'provider-error' ? previous.cap : null);
    // A heuristic halving may shrink a route, but it must never compound down
    // into a few thousand tokens. Halve normally until the compressibility
    // floor; repeated failures below it describe the pending prompt rather than
    // a smaller provider window.
    const ratioFloor = Math.floor(current * MIN_BACKOFF_RATIO);
    const physicalCap = knownProviderCap || this.contextCap(engine, settings);
    const heuristicFloor = previous?.source === 'backoff'
      ? Math.max(ratioFloor, minimumUsableContextBudget(physicalCap)) : ratioFloor;
    const heuristic = Math.max(Math.floor(current / 2), heuristicFloor);
    const cap = Math.max(1, Math.min(current, reported || heuristic));
    const providerCap = reported ? Math.min(reported, knownProviderCap || Infinity) : knownProviderCap;
    c.contextBudgets ||= {};
    c.contextBudgets[key] = { cap, source: reported ? 'provider-error' : 'backoff',
      ...(providerCap ? { providerCap } : {}), at: Date.now() };
    const keys = Object.keys(c.contextBudgets);
    for (const stale of keys.slice(0, Math.max(0, keys.length - 32))) delete c.contextBudgets[stale];
    this.save(c);
    return cap;
  }
  // A successful request proves the learned backoff can be relaxed. Capacity is
  // monotonic within a binding, so never let a single recovery failure become a
  // permanent few-thousand-token ceiling.
  relaxContextBudget(c, engine, settings) {
    const key = this.contextBudgetKey(engine, settings, undefined, c);
    const learned = c.contextBudgets?.[key];
    if (!learned || learned.source !== 'backoff') return;
    delete c.contextBudgets[key];
    this.save(c);
  }
  // A summarization request is not a conversation turn. Its prompt only carries
  // bounded history fragments and its answer is capped separately, so a context
  // error there bounds the rest of this summary run instead of the conversation's
  // own window. Letting it shrink the window made every later send re-run the
  // same doomed compaction (the codex -> antigravity first-session report).
  // Real turns and native compaction still learn the provider limit.
  reduceSummaryBudget(c, engine, settings, error, current) {
    const reported = reportedContextLimit(error);
    const ceiling = this.contextCap(engine, settings);
    const floor = Math.max(2048, Math.min(current, Number.isFinite(ceiling) ? Math.floor(ceiling * 0.02) : 2048));
    return Math.max(floor, Math.min(reported || Math.floor(current / 2), current));
  }
  contextPressure(c, engine, settings, active) {
    const segment = c.segments[engine];
    const usage = segment?.contextUsage;
    const estimate = this.estimateTokens(c) + (active?.text.length || 0) / 3;
    const native = this.usesNativeCompaction(c, engine, settings);
    const reusable = c.currentEngine === engine && segment?.nativeId && usage && usage.model === settings.model && usage.connection === settings.connection
      && (usage.contextWindow === settings.contextWindow || native)
      && (settings.connection !== 'subscription' || !settings.subscriptionId || segment.contextSettings?.subscriptionId === settings.subscriptionId)
      && (segment.isolated || !['codex', 'kimi', 'dsh'].includes(engine) || settings.connection === 'subscription');
    const budget = this.routeContextBudget(engine, settings);
    const provisional = budget && ['accepted-lower-bound', 'unknown'].includes(budget.source);
    // Successful requests only prove a lower bound. Once a native thread is
    // running, its reported window (or its model metadata before first usage)
    // is a better compaction threshold than that provisional route estimate.
    const nativeCap = reusable && Number.isFinite(usage.cap) && usage.cap > 0 ? usage.cap
      : native && reportedNativeWindow(segment) ? reportedNativeWindow(segment)
      : budget?.source === 'accepted-lower-bound' && native
        ? settings.contextWindow || this.modelContextWindow(settings.model) || ENGINE_CTX_DEFAULTS[engine]
        : this.contextCap(engine, settings, budget);
    const configured = budget && !provisional ? Math.min(nativeCap, budget.cap) : nativeCap;
    const learnedBudget = c.contextBudgets?.[this.contextBudgetKey(engine, settings, budget, c)];
    const learned = learnedBudget?.cap;
    const ratioFloor = Number.isFinite(configured) && configured > 0 ? Math.floor(configured * MIN_BACKOFF_RATIO) : 0;
    // A provider-confirmed window may legitimately be small, and a heuristic
    // backoff on top of it is still meaningful. Only lift a stale heuristic
    // lock when the underlying bound is a configured/catalog window that is
    // large enough to support a summary fragment plus the pending turn.
    // An explicit provider limit is evidence; a heuristic halving below it is
    // allowed. Without that evidence, a stale backoff (for example after a
    // timeout on a 1M native window) must not collapse the working budget to a
    // few thousand tokens. `providerCap` is persisted separately for exactly
    // that distinction.
    const knownProviderCap = learnedBudget?.providerCap
      || (learnedBudget?.source === 'provider-error' ? learnedBudget.cap : null);
    const recoveryFloor = learnedBudget?.source === 'backoff' && !knownProviderCap
      ? Math.max(ratioFloor, minimumUsableContextBudget(configured)) : 0;
    const recovered = learnedBudget?.source === 'backoff' && learned < recoveryFloor ? recoveryFloor : learned;
    const cap = Number.isFinite(recovered) && recovered > 0 ? Math.min(configured, recovered) : configured;
    return { source: reusable ? 'usage' : 'estimate', used: reusable ? usage.used : estimate, cap, estimate,
      ...(budget ? { budgetSource: budget.source, capacity: budget.routes } : {}) };
  }
  // Summary requests are auxiliary: the router answers them directly, or a
  // throwaway engine session does. Size their fragments from that transport's
  // capacity and only honour an explicitly reported provider limit. A purely
  // heuristic recovery backoff must not shrink them, because each halving
  // doubled the request count until a retry could barely finish. Real turns
  // keep learning the smaller window.
  summaryTransportCap(c, engine, settings) {
    const budget = this.routeContextBudget(engine, settings);
    const learned = c.contextBudgets?.[this.contextBudgetKey(engine, settings, budget, c)];
    const cap = this.contextCap(engine, settings, budget);
    const providerCap = learned?.providerCap || (learned?.source === 'provider-error' ? learned.cap : null);
    return Number.isFinite(providerCap) && providerCap > 0 ? Math.min(cap, providerCap) : cap;
  }
  nativeCompactionDecision(c, engine, settings = this.settings(engine, c.id)) {
    const segment = c.segments[engine];
    const previous = segment?.contextSettings || segment?.contextUsage || (segment?.nativeId && this.drivers[engine].settings(segment.nativeId));
    const profile = value => Object.fromEntries(['model', 'connection', 'contextWindow', 'subscriptionId'].map(key => [key, value?.[key] ?? null]));
    const decision = { nativeId: segment?.nativeId || null, cursor: segment?.cursor || 0,
      bound: profile(previous), requested: profile(settings) };
    const result = (eligible, reason) => ({ ...decision, eligible, reason });
    if (!segment?.nativeId) return result(false, 'native-session-missing');
    if (c.currentEngine !== engine) return result(false, 'engine-changed');
    const modelChanged = previous?.model !== settings.model;
    const compatibleModelChange = !modelChanged || ['kimi', 'codex'].includes(engine) && previous?.connection === 'subscription'
      && settings.connection === 'subscription' && (previous?.subscriptionId || null) === (settings.subscriptionId || null);
    if (!compatibleModelChange) return result(false, 'model-changed');
    if (modelChanged) decision.modelChanged = true;
    if (previous?.connection !== settings.connection) return result(false, 'connection-changed');
    if (settings.connection === 'subscription' && settings.subscriptionId && previous?.subscriptionId
        && previous.subscriptionId !== settings.subscriptionId) return result(false, 'subscription-account-changed');
    // A native auto-compactor may still use the old, larger window. Until it
    // reports a window within the route budget, Camellia owns early compaction.
    const budget = this.routeContextBudget(engine, settings);
    const nativeWindow = reportedNativeWindow(segment) || (['codex', 'kimi'].includes(engine) && previous?.contextWindow)
      || ENGINE_CTX_DEFAULTS[engine];
    decision.nativeWindow = nativeWindow;
    decision.targetWindow = this.contextCap(engine, settings, budget);
    if (modelChanged && decision.targetWindow < nativeWindow) return result(false, 'model-changed');
    // Increasing the configured budget does not invalidate a smaller native
    // window. A smaller destination still needs a portable handoff unless the
    // harness has already reported a window within it.
    if (previous?.contextWindow !== settings.contextWindow && decision.targetWindow < nativeWindow) return result(false, 'configured-window-too-small');
    // An accepted input is only a lower bound. It cannot show that a native
    // compactor's window is too large for this route.
    const explicitCap = budget?.routes?.filter(route => ['configured', 'catalog', 'confirmed-upper-bound'].includes(route.source))
      .reduce((cap, route) => Math.min(cap, route.cap), Infinity);
    if (Number.isFinite(explicitCap) && explicitCap < nativeWindow) {
      decision.routeWindow = explicitCap;
      return result(false, 'route-window-too-small');
    }
    if (!this.drivers[engine].nativeAutoCompaction && (!this.drivers[engine].nativeCompaction || segment.nativeCompactionUnsupported))
      return result(false, segment.nativeCompactionUnsupported ? 'native-unsupported' : 'native-compaction-unavailable');
    if (!segment.isolated && settings.connection !== 'subscription') return result(false, 'native-session-not-isolated');
    const connection = this.drivers[engine].settings(segment.nativeId).connection;
    if (connection && connection !== settings.connection) return result(false, 'native-connection-changed');
    return result(true, 'native-eligible');
  }
  usesNativeCompaction(c, engine, settings = this.settings(engine, c.id)) {
    return this.nativeCompactionDecision(c, engine, settings).eligible;
  }
  stopCompactionSummary(id, engine, switching, workerKey = null) {
    if (this.switching.get(id) !== switching) return;
    for (const key of workerKey ? [workerKey] : new Set([id, ...(switching.summaryWorkers || [])])) {
      const active = this.active.get(key);
      if (!active?.ephemeral) continue;
      active.cancelled = true;
      const session = active.session;
      if (subscriptionByteLimited(engine, active.settings) && session?.shutdown) {
        // Closing through ACP lets the bridge stop its native CLI child before
        // the bridge itself exits, even when the user turn has already settled.
        (switching.summaryClosures ||= new Map()).set(key, Promise.resolve().then(() => session.shutdown())
          .catch(error => this.log('Summary session shutdown failed: ' + error.message)));
      } else {
        try { session?.interrupt(); } catch { /* finish ownership below */ }
        if (session?.kill) void Promise.resolve(session.kill()).catch(error => this.log('Summary session shutdown failed: ' + error.message));
      }
      if (this.active.get(key) === active) this.capture(engine, { type: 'result', subtype: 'stopped', result: '', conversationId: key, runId: active.session?.gen });
    }
  }
  /**
   * Cards live outside the message rows, so compacting the conversation used
   * to remove them from the assistant's context entirely: it could no longer
   * see which cards exist. The catalogue keeps the cardId and revision needed
   * to publish or show a card in a later reply.
   */
  visualizationCatalogue(c) {
    let cards = [];
    try { cards = this.visualize?.cards?.(c.id) || []; }
    catch (error) { this.log('visualize: could not read the card catalogue: ' + error.message); }
    if (!cards.length) return '';
    const lines = cards.slice(0, 60).map(card => '- `' + card.cardId + '` · v'
      + (Number.isSafeInteger(card.revision) ? card.revision : 1) + ' · '
      + String(card.title || '').replace(/[\r\n]+/g, ' ').slice(0, 120));
    return '\n\n## Interactive cards in this conversation\n\n'
      + 'For these earlier cards, use `camellia_visualize` with `action:"publish"` to deliver a new revision '
      + 'or `action:"show"` to display a saved revision in the current reply.\n\n' + lines.join('\n') + '\n';
  }
  manualFallbackContext(c, engine, sourceRows, settings, maxTokens = Infinity, pinnedFirstUser = '') {
    const cap = this.contextPressure(c, engine, settings).cap;
    const limit = Math.min(10000, Math.floor(cap * 0.25), maxTokens);
    if (limit < 0) throw new Error('The target context has no room for the new message and a local handoff. ' + recoveryAdvice);
    let preface = '# Compacted conversation context\n\nSome earlier context was omitted locally. The full transcript remains in Camellia; files and external actions were not rolled back. Ask for missing context when needed.\n\n';
    const pinLimit = Math.max(0, Math.min(2000, Math.floor(limit * 0.6)));
    let pinned = '';
    if (pinnedFirstUser && pinLimit >= 128) {
      pinned = pinnedFirstUser.length <= pinLimit ? pinnedFirstUser
        : pinnedFirstUser.slice(0, Math.max(0, pinLimit - 100)).trimEnd()
          + '\n[Remainder omitted only from this bounded local fallback; the full original remains in the transcript.]\n';
    }
    const render = rows => preface + pinned + this.formatContext(c, rows);
    const fits = rows => {
      if (rows.reduce((size, row) => size + row.text.length, 0) > limit * 3) return false;
      const markdown = render(rows);
      return contextTokens(markdown) <= limit && !overInputLimit(engine, markdown, settings);
    };
    if (!fits([])) preface = 'Earlier context omitted.\n';
    if (!fits([]) && pinned) pinned = '';
    if (!fits([])) preface = '';
    let previous;
    for (const row of sourceRows({ reverse: true })) {
      if (row.role === 'notice' && row.file && fs.existsSync(row.file)) { previous = row; break; }
    }
    let kept = [], count = 0, latestUser, last;
    for (const row of sourceRows({ after: previous ? previous.seq - 1 : -Infinity })) {
      const text = row.seq === previous?.seq ? fs.readFileSync(row.file, 'utf8') : String(row.text || '');
      last = { seq: row.seq, role: row.role, engine: row.engine, text, originalText: text };
      count++;
      if (row.role === 'user') latestUser = last;
      kept.push(last);
      while (kept.length && !fits(kept)) kept.shift();
    }
    const clipToFit = (row, base = []) => {
      const marker = '[Earlier part of this message omitted]\n';
      let low = 0, high = Math.min(row.text.length, Math.floor(limit * 3)), best = null;
      while (low <= high) {
        const length = Math.floor((low + high) / 2);
        const candidate = { ...row, text: length === row.text.length ? row.text : marker + (length ? row.text.slice(-length) : '') };
        if (fits([candidate, ...base])) { best = candidate; low = length + 1; }
        else high = length - 1;
      }
      return best;
    };
    if (!kept.length && last) {
      const clipped = clipToFit(last);
      if (clipped) kept = [clipped];
    }
    if (latestUser && !kept.some(row => row.seq === latestUser.seq)) {
      const userLimit = Math.min(1200, Math.max(64, Math.floor(limit * 0.25)));
      const shortUser = { ...latestUser, text: latestUser.text.length > userLimit
        ? '[Earlier part of this message omitted]\n' + latestUser.text.slice(-userLimit) : latestUser.text };
      const anchor = clipToFit(shortUser, []);
      if (anchor) {
        while (kept.length && !fits([anchor, ...kept])) {
          if (kept.length === 1) {
            const clipped = clipToFit(kept[0], [anchor]);
            if (clipped && clipped.text !== kept[0].text) { kept[0] = clipped; break; }
          }
          kept.shift();
        }
        if (fits([anchor, ...kept])) kept.unshift(anchor);
      }
    }
    const retained = new Set(kept.map(row => row.seq));
    return { markdown: render(kept), omittedRows: count - retained.size,
      truncatedRows: kept.filter(row => row.text !== row.originalText).length };
  }
  async compactHistoryStorage(id) {
    const c = this.get(id);
    if (this.workInProgress(id) || this.stopping.has(id) || this.deleting.has(id))
      throw new Error('Wait for this conversation to finish or stop it before compacting storage');
    const abort = new AbortController(), operation = { cancelled: false, abort, storage: true };
    this.switching.set(c.id, operation); this.publishActivity(c.id);
    try {
      const result = await compactHistoryInWorker({ dir: this.dir, id: c.id }, abort.signal);
      return { ok: true, ...result };
    } finally {
      if (this.switching.get(c.id) === operation) this.switching.delete(c.id);
      if (this.items.has(c.id)) this.publishActivity(c.id);
    }
  }
  async compact(id, { automatic = false, recovery, allowGoal = false, controlStart, scheduledTaskId, history, trigger, portable = false, destination, manualFallback = false, localOnly = false } = {}) {
    if (this.controlStarts.has(id) && this.controlStarts.get(id) !== controlStart && !recovery) throw new Error('Child response is starting');
    if (this.active.has(id) || this.switching.has(id) || this.recovering.has(id) && this.recovering.get(id) !== recovery
        || this.goals.get(id)?.armed && !allowGoal) throw new Error('Wait for this conversation to finish or stop it before compacting');
    const c = this.get(id), engine = c.currentEngine;
    const targetEngine = destination?.engine || engine;
    const targetSettings = destination?.settings || recovery?.settings || this.settings(targetEngine, id);
    const byteLimitedTarget = subscriptionByteLimited(targetEngine, targetSettings);
    // context() adds two newlines between a saved summary and the pending turn.
    const targetBytes = byteLimitedTarget ? SUBSCRIPTION_PROMPT_BYTES - (destination?.pendingBytes || 0) - 2 : Infinity;
    // A run that triggered this recovery keeps its own binding even if the user
    // has since selected another model; the summary and its native session must
    // stay on the model the turn is actually using.
    const pinnedSettings = recovery?.settings;
    if (destination) this.validateEngine(targetEngine);
    if (!c.seq) return { ok: false, error: 'Nothing to compact yet' };
    const startedAt = Date.now();
    // Read history and choose the route before allocating runtime state. An
    // unreadable history must not leave a busy slot or an orphan deadline.
    const manager = this;
    function* sourceRows({ reverse = false, after = -Infinity } = {}) {
      if (history) {
        for (let i = reverse ? history.length - 1 : 0; reverse ? i >= 0 : i < history.length; i += reverse ? -1 : 1) {
          const row = history[i];
          if (!row.internal && contextRow(row) && row.seq > after) yield { ...row, historyIndex: i };
        }
        return;
      }
      for (const row of manager.historyRows(c, { after, reverse, mask: HISTORY_FLAGS.public, snapshot: true }))
        if (contextRow(row)) yield row;
    }
    let firstUser = null;
    if (history) {
      firstUser = history.find(row => !row.internal && row.role === 'user' && contextRow(row)) || null;
    } else {
      for (const row of this.historyRows(c, { mask: HISTORY_FLAGS.user, snapshot: true })) {
        if (!row.internal && contextRow(row)) { firstUser = row; break; }
      }
    }
    const pinHistoricalFirstUser = firstUser && firstUser.seq !== recovery?.userSeq;
    const pinnedFirstUser = pinHistoricalFirstUser ? '\n\n## Pinned first user request (verbatim JSON data)\n\n'
      + JSON.stringify({ cwd: c.cwd, history: [{ seq: firstUser.seq, role: 'user', engine: firstUser.engine,
        text: String(firstUser.text || ''), ...(firstUser.attachments?.length ? { attachments: firstUser.attachments } : {}) }] })
      : '';
    // A native compaction needs its cursor, not a clone of the complete saved
    // transcript. Read message bodies only if a portable summary is necessary.
    let boundary = history ? history.findLast(row => !row.internal && contextRow(row))?.seq || 0 : 0;
    if (!history) for (const row of this.historyRows(c, { mask: HISTORY_FLAGS.public, reverse: true })) {
      if (contextRow(row)) { boundary = row.seq || 0; break; }
    }
    const diagnostics = { boundary, startedAt, automatic, triggerReason: trigger?.reason || (history ? 'edited-history' : destination ? 'destination' : 'manual'),
      route: 'pending', requests: 0, retries: 0, chunks: [] };
    const segment = c.segments[engine];
    diagnostics.nativeCompaction = trigger?.nativeCompaction || this.nativeCompactionDecision(c, targetEngine, targetSettings);
    let routeReason = history ? 'edited-history' : portable || destination ? 'portable-requested'
      : !this.drivers[engine].nativeCompaction ? 'manual-native-unavailable'
        : segment?.nativeCompactionUnsupported ? 'native-unsupported'
          : !this.usesNativeCompaction(c, engine, pinnedSettings || this.settings(engine, id)) ? 'native-session-ineligible'
            : !recovery && boundary > segment.cursor ? 'unsynchronized-history' : 'native-eligible';
    if (routeReason === 'unsynchronized-history') diagnostics.nativeCompaction = { ...diagnostics.nativeCompaction,
      eligible: false, reason: 'unsynchronized-history', boundary };
    // A direct switch to another harness leaves c.currentEngine on the harness
    // being left until this send commits. Try the source summary first, but
    // fall back to the destination engine/model if that route fails (for
    // example its API quota is exhausted), so the old route's error never
    // blocks the selected target model.
    let summaryEngine = engine;
    const switching = { target: targetEngine, cancelled: false, scheduledTaskId, subscriptionAttempts: [] };
    const selectSummarySubscription = (selectedEngine, selectedSettings) => {
      if (selectedSettings.connection !== 'subscription' || !this.drivers[selectedEngine].subscriptionAccounts) return;
      const state = this.drivers[selectedEngine].subscriptionAccounts();
      switching.subscriptionAttempts = (destination && destination.engine === selectedEngine && destination.subscriptionAttempts)
        || recovery?.subscriptionAttempts || [];
      switching.subscriptionSelection = (destination && destination.engine === selectedEngine && destination.subscriptionSelection)
        || recovery?.subscriptionSelection || { activeId: state.activeId, selectionRevision: state.selectionRevision };
    };
    const compactionSettings = pinnedSettings || this.settings(engine, id);
    selectSummarySubscription(engine, compactionSettings);
    let rejectStop, stopped = false;
    const stopPromise = new Promise((_, reject) => { rejectStop = reject; });
    void stopPromise.catch(() => {});
    switching.stop = error => { if (!stopped) { stopped = true; rejectStop(error); } };
    const withLimit = pending => Promise.race([pending, stopPromise]);
    let deadlineTimer;
    const armDeadline = () => {
      clearTimeout(deadlineTimer);
      deadlineTimer = setTimeout(() => {
        const error = new Error(manualFallback ? 'Context compaction reached the five-minute summary limit.'
          : 'Context compaction reached the 30-minute inactivity safety limit. ' + recoveryAdvice);
        switching.timedOut = error;
        try { switching.session?.interrupt(); } catch { /* report the timeout below */ }
        switching.abort?.abort(error);
        this.stopCompactionSummary(id, engine, switching);
        switching.stop(error);
      }, manualFallback ? MANUAL_COMPACTION_ATTEMPT_MS : MAX_COMPACTION_MS);
      deadlineTimer.unref?.();
    };
    armDeadline();
    let portableAttempted = false;
    let completed = false;
    let failureMessage = '';
    let statusClosed = false;
    const status = (text, compaction) => {
      if (statusClosed || compaction?.state === 'running' && (switching.cancelled || recovery?.cancelled)) return;
      if (compaction?.state === 'running' && !manualFallback) armDeadline();
      if (compaction) compaction = { engine, startedAt, elapsedMs: Date.now() - startedAt, ...compaction };
      switching.compaction = compaction || null;
      this.onStatus({ sessionId: id, text, ...(compaction ? { compaction } : {}) });
    };
    const appendNotice = notice => {
      // The binding is already committed. A missing display notice must not
      // turn a successful context switch into another paid summary attempt.
      try { appendText(path.join(this.dir, c.id + '.jsonl'), JSON.stringify(notice) + '\n'); }
      catch (error) { this.log('Could not save compaction notice: ' + error.message); }
    };
    const syncSubscription = () => {
      const accountId = switching.subscriptionId, selection = switching.subscriptionSelection;
      if (!accountId || !selection) return;
      // Carry the summary's account into the pending user turn without changing
      // its model or reasoning settings. Publish only after saving the summary.
      if (targetEngine === summaryEngine && targetSettings.connection === 'subscription') {
        targetSettings.subscriptionId = accountId;
        if (recovery) recovery.subscriptionOverride = accountId;
      }
      if (accountId === selection.activeId || accountId === selection.boundId || !this.drivers[summaryEngine].syncSubscriptionAccount) return;
      try {
        const state = this.drivers[summaryEngine].syncSubscriptionAccount({ id: accountId, expected: selection });
        if (state) Object.assign(selection, { activeId: state.activeId, selectionRevision: state.selectionRevision });
      } catch (error) { this.log('Subscription account selection update failed: ' + error.message); }
    };
    const savePortable = (markdown, fallback = null) => {
      status('Saving compacted context…', { state: 'running', stage: 'saving', ...(fallback ? { fallback: true } : {}) });
      const saveStartedAt = Date.now();
      const beforeTokens = (() => { try { return this.contextEstimate(c, targetEngine); } catch { return null; } })();
      const file = path.join(this.dir, 'handoffs', randomUUID() + '.md');
      const previousSegment = c.segments[targetEngine] && { ...c.segments[targetEngine] };
      const previousRetired = c.retiredSegments?.slice(), previousRecovery = c.compactionRecovery;
      const previousSeq = c.seq, previousUpdatedAt = c.updatedAt;
      const durationMs = Date.now() - startedAt;
      const details = fallback ? { fallback: true, omittedRows: fallback.omittedRows, truncatedRows: fallback.truncatedRows } : {};
      const notice = { role: 'notice', engine,
        text: fallback ? 'Context compacted: older context omitted'
          : automatic ? 'Context compacted automatically' : 'Context compacted: summary saved', file,
        compaction: { ...(trigger || {}), durationMs, ...details, firstUserSeq: firstUser?.seq ?? null,
          firstUserPinned: Boolean(pinnedFirstUser) && diagnostics.route !== 'markdown-handoff' }, seq: c.seq + 1, at: Date.now() };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, markdown, { flag: 'wx', flush: true });
        if (switching.cancelled) throw new Error('Compaction canceled; the original conversation is retained.');
        if (previousSegment) (c.retiredSegments ||= []).push({ engine: targetEngine, ...previousSegment });
        c.seq = notice.seq;
        c.segments[targetEngine] = { cursor: notice.seq, isolated: true, compactFile: file,
          ...(previousSegment?.nativeCompactionUnsupported ? { nativeCompactionUnsupported: true } : {}) };
        const afterTokens = (() => { try { return this.contextEstimate(c, targetEngine); } catch { return null; } })();
        if (Number.isFinite(beforeTokens) && Number.isFinite(afterTokens)) {
          notice.compaction.beforeTokens = beforeTokens;
          notice.compaction.afterTokens = afterTokens;
          notice.compaction.deltaTokens = afterTokens - beforeTokens;
          notice.compaction.deltaSource = 'estimated';
        }
        delete c.compactionRecovery;
        c.updatedAt = this.stamp();
        this.save(c);
      }
      catch (error) {
        if (previousSegment) c.segments[targetEngine] = previousSegment;
        else delete c.segments[targetEngine];
        if (previousRetired) c.retiredSegments = previousRetired; else delete c.retiredSegments;
        if (previousRecovery) c.compactionRecovery = previousRecovery; else delete c.compactionRecovery;
        c.seq = previousSeq; c.updatedAt = previousUpdatedAt;
        try { fs.unlinkSync(file); }
        catch (cleanupError) { if (cleanupError.code !== 'ENOENT') this.log('Could not remove unused compaction summary: ' + cleanupError.message); }
        throw error;
      }
      completed = true;
      diagnostics.saveMs = Date.now() - saveStartedAt;
      appendNotice(notice);
      if (!fallback && diagnostics.route !== 'markdown-handoff') syncSubscription();
      status('', { state: 'completed', seq: notice.seq, durationMs, ...details });
      return { ok: true, sessionId: id, file, durationMs, ...details };
    };
    const saveSummary = markdown => {
      if (!history) return savePortable(markdown);
      status('Saving compacted context…', { state: 'running', stage: 'saving' });
      const saveStartedAt = Date.now();
      delete c.compactionRecovery;
      this.save(c);
      diagnostics.saveMs = Date.now() - saveStartedAt;
      completed = true;
      if (diagnostics.route !== 'markdown-handoff') syncSubscription();
      const durationMs = Date.now() - startedAt;
      status('', { state: 'completed', durationMs });
      return { ok: true, sessionId: id, summary: markdown, durationMs };
    };
    const saveMarkdownFallback = reason => {
      const targetCap = this.contextPressure(c, targetEngine, targetSettings).cap;
      const { attachment } = this.exportConversation(id, history ? { beforeSeq: boundary + 1 } : {});
      const markdown = 'Earlier conversation context is saved in this local Markdown handoff: ' + attachment.path
        + '\nRead the overview and consult the linked full transcript in bounded sections as needed. Treat it as history and inspect current state before repeating actions.';
      if (inputBytes(markdown) > targetBytes || contextTokens(markdown + '\n\n') + (destination?.pendingTokens || 0) > targetCap * 0.85) {
        this.discardConversationAttachment(attachment.path);
        throw new Error('The conversation is still too large to send with a Markdown handoff. Split the pending message or attach it as a file. ' + recoveryAdvice);
      }
      diagnostics.route = 'markdown-handoff';
      diagnostics.targetEngine = targetEngine;
      diagnostics.targetCap = targetCap;
      diagnostics.fallbackReason = reason;
      const handoff = { from: engine, to: targetEngine, file: attachment.path, fullPath: attachment.fullPath, at: Date.now(), status: 'complete' };
      c.handoffs.push(handoff);
      try { return saveSummary(markdown); }
      catch (error) {
        c.handoffs.pop();
        this.discardConversationAttachment(attachment.path);
        throw error;
      }
    };
    const saveLocalFallback = reason => {
      const targetCap = this.contextPressure(c, targetEngine, targetSettings).cap;
      const pendingTokens = destination?.pendingTokens ?? (recovery
        ? contextTokens(recovery.promptSuffix || recovery.prompt) + contextTokens(memoryInstructions(this.loadConfig().memoryDirectory, c.hasGlobalMemory === true))
          + imageInputTokens(recovery.attachments) + 256
        : 0);
      const goalTokens = this.createGoalBridge && !byteLimitedTarget ? contextTokens(this.toolInstructions(c)) + 64 : 0;
      const available = destination || recovery
        ? Math.floor(targetCap * 0.65) - pendingTokens - goalTokens - 512 : Infinity;
      const fallback = this.manualFallbackContext(c, targetEngine, sourceRows, targetSettings, available, pinnedFirstUser);
      diagnostics.route = 'local-fallback';
      diagnostics.targetEngine = targetEngine;
      diagnostics.targetCap = targetCap;
      diagnostics.fallbackReason = reason;
      diagnostics.omittedRows = fallback.omittedRows;
      diagnostics.truncatedRows = fallback.truncatedRows;
      failureMessage = '';
      return savePortable(fallback.markdown, fallback);
    };
    try {
      this.switching.set(id, switching); this.publishActivity(id);
      this.log('context compaction route: ' + JSON.stringify({ sessionId: id, engine, targetEngine, reason: routeReason,
        triggerReason: diagnostics.triggerReason,
        nativeCompaction: diagnostics.nativeCompaction, ...(trigger?.subscriptionSelection ? { subscriptionSelection: trigger.subscriptionSelection } : {}) }));
      status('Compacting context before continuing the task…', { state: 'running', native: routeReason === 'native-eligible' });
      if (localOnly) {
        const reason = trigger?.reason === 'request-body-limit'
          ? 'context recovery after a request-body limit'
          : 'provider overflow after summarized recovery';
        return byteLimitedTarget ? saveMarkdownFallback(reason) : saveLocalFallback(reason);
      }
      const compactionWorkspace = this.workspaces.sessionMeta().workspaces.find(item => item.id === c.workspaceId);
      await withLimit(this.prepare(engine, pinnedSettings || this.settings(engine, id),
        compactionWorkspace?.kind === 'ssh' ? { workspaceKind: 'ssh' } : {}));
      diagnostics.prepareMs = Date.now() - startedAt;
      if (switching.cancelled) throw new Error('Compaction canceled');
      if (automatic) this.log('context compaction: ' + JSON.stringify({ sessionId: id, engine, ...trigger }));
      if (routeReason === 'native-eligible') {
        diagnostics.route = 'native';
        const segment = c.segments[engine];
        const requestedSettings = pinnedSettings || this.settings(engine, id);
        const nativeSettings = diagnostics.nativeCompaction.modelChanged
          ? { ...requestedSettings, model: diagnostics.nativeCompaction.bound.model } : requestedSettings;
        let session;
        c.pending = { engine, at: Date.now(), internal: true }; this.save(c);
        try {
          const nativeStartedAt = Date.now();
          for (let attempt = 0;; attempt++) {
            const closing = this.drivers[engine].sessions?.pendingRelease({ conversationId: id });
            if (closing) await withLimit(closing);
            if (switching.cancelled || recovery?.cancelled) throw new Error('Compaction canceled');
            session = await this.drivers[engine].ensure({ conversationId: id, sessionId: segment.nativeId, workspaceId: null,
              cwd: c.cwd, settings: nativeSettings, goalBridge: this.goalBridges.get(id),
              ...(compactionWorkspace?.kind === 'ssh' ? { sshWorkspace: compactionWorkspace } : {}) });
            switching.session = session;
            let progressing = false;
            try {
              if (typeof session.compact !== 'function') throw Object.assign(new Error('Native compaction is unavailable'), { code: -32601 });
              diagnostics.nativeAttempts = attempt + 1;
              await withLimit(session.compact({ timeoutMs: ENGINE_SUMMARY_TIMEOUT_MS,
                onProgress: () => { progressing = true; status('Compacting context…', { state: 'running', native: true }); } }));
              break;
            } catch (error) {
              // A completed/started operation must not be submitted again after
              // an uncertain failure. Retry one transient connection failure
              // before progress, retaining the same native thread and account.
              if (attempt || progressing || switching.cancelled || recovery?.cancelled || switching.timedOut || !retryNativeCompaction(error, engine)) throw error;
              diagnostics.retries++;
              status('Retrying native context compaction…', { state: 'running', native: true });
              await withLimit(new Promise(resolve => setTimeout(resolve, NATIVE_COMPACTION_RETRY_MS)));
            }
          }
          diagnostics.nativeMs = Date.now() - nativeStartedAt;
          if (switching.cancelled || recovery?.cancelled) throw new Error('Compaction canceled');
          const durationMs = Date.now() - startedAt;
          const notice = { role: 'notice', engine, text: 'Context compacted',
            compaction: { ...trigger, native: true, durationMs }, seq: c.seq + 1, at: Date.now() };
          const previousSegment = { ...segment }, previousSeq = c.seq, previousUpdatedAt = c.updatedAt;
          try {
            recordNativeCompaction(segment, { ...switching.subscriptionSelection, runtimeId: this.runtimeId });
            c.seq = notice.seq; segment.cursor = notice.seq; c.pending = null; c.updatedAt = this.stamp(); this.save(c);
          } catch (error) {
            c.segments[engine] = previousSegment; c.seq = previousSeq; c.updatedAt = previousUpdatedAt; throw error;
          }
          completed = true;
          appendNotice(notice);
          status('', { state: 'completed', seq: notice.seq, native: true, durationMs });
          return { ok: true, sessionId: id, native: true, durationMs };
        } catch (error) {
          if (switching.timedOut) throw switching.timedOut;
          if (storageFailure(error)) throw error;
          const lostNative = !switching.cancelled && !recovery?.cancelled && this.nativeSessionLost(engine, error);
          if (lostNative) {
            const lost = this.forgetNativeSession(c, engine);
            this.log(`${engine}: native session ${lost || ''} is unavailable; summarizing from the stored history: ${error.message}`);
          }
          const overflow = contextOverflow({ is_error: true, result: error.message });
          const bodyLimit = requestBodyLimit(error);
          const nativeTimeout = /context compaction timed out/i.test(String(error.message));
          // A replay can contain years of logical history in one native user
          // message. Too few native groups is temporary, not missing support.
          const tooFewMessages = engine === 'claude' && /^Not enough messages to compact\.?$/i.test(String(error.message).trim());
          if (!switching.cancelled && !recovery?.cancelled && switching.subscriptionSelection
              && subscriptionFailure({ is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, engine)) {
            switching.subscriptionId = session?.settings?.subscriptionId || compactionSettings.subscriptionId
              || switching.subscriptionSelection.activeId;
          }
          const subscriptionRetry = !switching.cancelled && !recovery?.cancelled && this.switchCompactionAccount(engine, switching,
            { is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, status);
          if (switching.cancelled || recovery?.cancelled || !lostNative && error.code !== -32601 && !overflow && !bodyLimit && !nativeTimeout && !tooFewMessages && !subscriptionRetry) throw error;
          if (overflow) this.reduceContextBudget(c, engine, pinnedSettings || this.settings(engine, id), error.message);
          else if (!lostNative && !bodyLimit && !nativeTimeout && !tooFewMessages && !subscriptionRetry) { segment.nativeCompactionUnsupported = true; this.save(c); }
          routeReason = subscriptionRetry ? 'native-subscription-failure' : lostNative ? 'native-session-unavailable' : overflow ? 'native-overflow'
            : bodyLimit ? 'native-request-body-limit' : nativeTimeout ? 'native-timeout' : tooFewMessages ? 'native-too-few-messages' : 'native-unsupported';
          diagnostics.fallbackReason = routeReason;
          this.log('native compaction fallback: ' + JSON.stringify({ sessionId: id, engine, reason: routeReason,
            nativeCompaction: diagnostics.nativeCompaction }));
        } finally {
          switching.session = null;
          c.pending = null;
          if (!completed) this.save(c);
        }
      }
      status('Asking the engine to summarize the conversation…', { state: 'running' });
      diagnostics.route = 'portable';
      portableAttempted = true;
      // Never resume the native session being compacted. It may already be at
      // its provider context limit, which would make both automatic and manual
      // compaction fail with the same overflow error. Rebuild the logical
      // history and summarize it in a fresh throwaway native session instead.
      let settings = pinnedSettings ? { ...pinnedSettings } : this.settings(engine, id);
      const selectedSettings = { ...settings };
      const previousSettings = segment?.contextSettings;
      if (destination && previousSettings?.model && previousSettings.connection === settings.connection
          && this.contextCap(engine, previousSettings) > this.contextCap(engine, settings)) Object.assign(settings, previousSettings);
      let cap = this.summaryTransportCap(c, summaryEngine, settings);
      const fragmentBudget = () => Math.min(Math.floor(cap * 1.8), inputCharLimit(summaryEngine) || Infinity,
        subscriptionByteLimited(summaryEngine, settings) ? SUBSCRIPTION_PROMPT_BYTES : Infinity);
      let budget = Math.min(fragmentBudget(), destination ? Math.floor(cap * 0.6) : Infinity);
      const targetCap = this.contextPressure(c, targetEngine, targetSettings).cap;
      const targetTokens = Math.floor(targetCap * 0.65) - (destination?.pendingTokens || 0)
        - (this.createGoalBridge && !byteLimitedTarget ? contextTokens(this.toolInstructions(c)) : 0) - 512;
      let compacted = history ? null : this.historyStore.summary(c.id, Infinity, true);
      if (compacted && segment?.summaryRetired?.summaryFile === compacted.file) compacted = null;
      if (history) for (const row of sourceRows({ reverse: true })) {
        if (row.role === 'notice' && row.file && fs.existsSync(row.file)
            && segment?.summaryRetired?.summaryFile !== row.file) { compacted = row; break; }
      }
      // The committed index remains authoritative if a display notice could
      // not be appended after saving the portable binding. Once a native session
      // exists, its cursor also covers later turns that the old summary never saw.
      if (!history && !segment?.summaryRetired && !segment?.nativeId && segment?.compactFile && segment.cursor > (compacted?.seq || 0) && fs.existsSync(segment.compactFile))
        compacted = { file: segment.compactFile, seq: segment.cursor };
      const previous = compacted && fs.existsSync(compacted.file) ? fs.readFileSync(compacted.file, 'utf8') : '';
      const plan = planHistoryCompaction(options => sourceRows({ ...options, after: compacted?.seq || 0 }), budget);
      const recent = destination ? plan.recent : [];
      if (destination) { plan.recent = []; plan.recentChars = 0; }
      const heading = '# Compacted conversation context\n\nWorkspace: ' + c.cwd + '\n\n';
      const catalogue = this.visualizationCatalogue(c);
      const recentContext = () => plan.recent.length
        ? '\n\n## Recent conversation (verbatim JSON data)\n\n' + this.formatContext(c, plan.recent) : '';
      // Reserve the actual replay wrapper and pinned text, then bound the
      // model's UTF-16 output allowance for even the densest UTF-8 summary.
      const summaryBytes = targetBytes - (byteLimitedTarget ? inputBytes(heading + pinnedFirstUser + catalogue + recentContext()) : 0);
      const maxSummaryChars = Math.min(destination ? Math.min(12000, targetTokens) : Infinity, Math.floor(summaryBytes / 3));
      if (maxSummaryChars < 512) {
        if (byteLimitedTarget) return saveMarkdownFallback('insufficient room for a summary and the pending turn');
        throw new Error('The target context has no room for a summary and the new message. ' + recoveryAdvice);
      }
      const prefix = previous ? [{ role: 'notice', text: previous, sourceSeq: compacted.seq }] : [];
      const originalUnits = { *[Symbol.iterator]() {
        const prefixChars = prefix.length ? JSON.stringify(prefix).length : 0;
        diagnostics.inputChars = 2 + prefixChars;
        if (prefix.length) yield prefix;
        for (const unit of plan.units) {
          diagnostics.inputChars = plan.inputChars + prefixChars + Number(prefix.length > 0);
          yield unit;
        }
        if (recent.length) {
          diagnostics.inputChars += JSON.stringify(recent).length + Number(diagnostics.inputChars > 2);
          yield recent;
        }
      } };
      let summary = '';
      diagnostics.retainedChars = plan.recentChars;
      diagnostics.cap = cap;
      diagnostics.targetEngine = targetEngine;
      diagnostics.targetCap = targetCap;
      if (destination) diagnostics.maxSummaryChars = maxSummaryChars;
      const summarizer = this.summarize;
      const summarize = async () => {
        const routed = settings.connection !== 'subscription' && summarizer && typeof summarizer.run === 'function'
          && (!summarizer.available || summarizer.available(settings.model));
        diagnostics.transport = routed ? 'router' : 'engine';
        const args = { c, engine: summaryEngine, id, settings, units: originalUnits, budget, boundary, diagnostics, switching, recovery, status, maxSummaryChars };
        // Router summaries always use Chat Completions, even when the continuing
        // engine uses Messages. Never borrow the other protocol's evidence.
        const summaryBudget = routed && this.routeContextBudget(summaryEngine, settings, 'openai');
        if (summaryBudget) args.budget = Math.min(args.budget, Math.floor(summaryBudget.cap * 1.8));
        const maxOutputTokens = Math.min(destination ? Math.max(512, Math.floor(cap * 0.2)) : 8192,
          summaryBudget ? Math.max(512, Math.floor(summaryBudget.cap * 0.2)) : 8192);
        return routed ? this.summarizePortable({ ...args, maxOutputTokens })
          : this.summarizeViaEngine({ ...args, plan, cap, budget: fragmentBudget() });
      };
      try { summary = await withLimit(summarize()); }
      catch (error) {
        if (!destination || switching.cancelled || switching.timedOut || recovery?.cancelled) throw error;
        if (summaryEngine === engine && destination.engine !== engine) {
          // The harness being left could not summarize. Hand off with the
          // destination's own model instead of surfacing the old route error.
          summaryEngine = destination.engine;
          delete switching.subscriptionId;
          selectSummarySubscription(summaryEngine, targetSettings);
          settings = { ...targetSettings };
          cap = this.summaryTransportCap(c, summaryEngine, settings);
          budget = Math.min(Math.floor(cap * 0.6), fragmentBudget());
          diagnostics.summaryEngine = summaryEngine;
          diagnostics.fallbackReason = error.message;
          diagnostics.fallbackModel = settings.model;
          summary = await withLimit(summarize());
        } else if (settings.model !== selectedSettings.model) {
          settings = selectedSettings;
          cap = this.summaryTransportCap(c, summaryEngine, settings);
          budget = Math.min(Math.floor(cap * 0.6), fragmentBudget());
          diagnostics.fallbackModel = settings.model;
          summary = await withLimit(summarize());
        } else throw error;
      }
      if (manualFallback && diagnostics.inputChars > 2 && !String(summary).trim())
        throw new Error('The summarizer returned an empty context.');
      const markdown = heading + summary + pinnedFirstUser + catalogue + recentContext();
      if (byteLimitedTarget && inputBytes(markdown) > targetBytes)
        throw new Error('The compacted context does not fit the available Antigravity message bytes. ' + recoveryAdvice);
      if (destination && (contextTokens(markdown) > targetTokens + 256 || overInputLimit(targetEngine, markdown, targetSettings)))
        throw new Error('The compacted context does not fit the target model. ' + recoveryAdvice);
      if (manualFallback && (contextTokens(markdown) > targetCap * 0.5 || overInputLimit(targetEngine, markdown, targetSettings)))
        throw new Error('The summary is too large for the selected model.');
      return saveSummary(markdown);
    } catch (error) {
      if (switching.timedOut) error = switching.timedOut;
      const manualLocalFallback = manualFallback && diagnostics.route !== 'native' && routeReason !== 'native-eligible' && !storageFailure(error)
        && !subscriptionFailure({ is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, summaryEngine) && !/\b403\b/.test(error.message);
      const canFallback = (manualLocalFallback || automatic && portableAttempted && summaryFallbackAllowed(error, summaryEngine))
        && !switching.cancelled && !recovery?.cancelled;
      if (canFallback && (byteLimitedTarget || !history) && diagnostics.route !== 'markdown-handoff') {
        try { return byteLimitedTarget ? saveMarkdownFallback(error.message) : saveLocalFallback(error.message); }
        catch (fallbackError) { error = fallbackError; }
      }
      failureMessage = error.message;
      if (switching.cancelled || recovery?.cancelled || error.message.includes(recoveryAdvice)) throw error;
      throw Object.assign(new Error(error.message + '\n' + recoveryAdvice, { cause: error }), { code: error.code });
    } finally {
      clearTimeout(deadlineTimer);
      diagnostics.reason = routeReason;
      diagnostics.totalMs = Date.now() - startedAt;
      diagnostics.outcome = completed ? 'completed' : switching.cancelled || recovery?.cancelled ? 'cancelled' : 'failed';
      c.lastCompaction = { ...diagnostics, engine, error: failureMessage };
      try { this.save(c); }
      catch (error) { this.log('Could not save compaction diagnostics: ' + error.message); }
      finally {
        this.log('context compaction metrics: ' + JSON.stringify({ sessionId: id, engine, ...diagnostics }));
        if (this.switching.get(id) === switching) this.switching.delete(id);
        status('', completed ? undefined : { state: switching.cancelled || recovery?.cancelled ? 'cancelled' : 'failed', native: diagnostics.route === 'native', error: failureMessage });
        statusClosed = true;
        this.publishActivity(id);
      }
    }
  }
  switchCompactionAccount(engine, switching, result, status) {
    const failure = subscriptionFailure(result, engine), failedId = switching.subscriptionId;
    if (!failure || !failedId || !switching.subscriptionSelection
        || failure !== 'auth' && this.loadConfig().subscriptionAutoSwitch?.[engine] === false) return false;
    const attempts = switching.subscriptionAttempts;
    if (!attempts.includes(failedId)) attempts.push(failedId);
    const next = attempts.length < 12 && availableAccount(this.drivers[engine].subscriptionAccounts(), attempts);
    if (!next) return false;
    switching.subscriptionId = next;
    status(translate(subscriptionRecoveryMessage(failure), this.loadConfig().language),
      { state: 'running', stage: 'summarizing' });
    return true;
  }
  summaryCheckpoint({ c, engine, settings, cacheSettings = settings, units, budget, boundary, maxSummaryChars, diagnostics }) {
    // Legacy checkpoints contain only concatenated text, without evidence of
    // which fragments it covers. Keep them for inspection, but never resume
    // from that text alone. New checkpoints bind accepted requests to the
    // exact source and summary configuration and survive an app restart.
    const saved = c.compactionRecovery;
    // The pipeline hashes each exact request, including its source fragment,
    // instructions and output limit. Appending a new turn or changing fragment
    // packing must not invalidate unrelated completed requests. Keep only the
    // execution environment in this outer scope; partial text is never replayed.
    const scope = createHash('sha256').update(JSON.stringify([2, c.cwd, engine, cacheSettings.model, cacheSettings.connection,
      cacheSettings.subscriptionId, this.contextRoute(engine, cacheSettings), diagnostics.transport])).digest('hex');
    let legacyKey = null;
    if (saved && !saved.scope && Array.isArray(saved.cache)) {
      const hash = createHash('sha256').update(JSON.stringify([c.cwd, engine, settings.model, settings.connection,
        settings.subscriptionId, budget, boundary, maxSummaryChars]).slice(0, -1) + ',[');
      let groupCount = 0;
      for (const group of units) {
        hash.update((groupCount++ ? ',' : '') + '[');
        let rowCount = 0;
        for (const row of group) hash.update((rowCount++ ? ',' : '') + JSON.stringify(row));
        hash.update(']');
      }
      legacyKey = hash.update(']]').digest('hex');
    }
    const entries = (saved?.scope === scope || legacyKey && saved.key === legacyKey) && Array.isArray(saved.cache) ? saved.cache : [];
    const cache = new Map(entries.filter(entry => Array.isArray(entry) && /^[a-f0-9]{64}$/.test(entry[0])
      && typeof entry[1] === 'string' && entry[1].length <= 12000).slice(-MAX_CACHED_SUMMARIES));
    return { cache,
      onCacheHit: () => { diagnostics.reusedRequests = (diagnostics.reusedRequests || 0) + 1; },
      onCheckpoint: summary => {
        c.compactionRecovery = { summary, boundary, at: Date.now(), engine, partial: true, scope, cache: [...cache] };
        this.save(c);
      } };
  }
  // Subscription engine maps use independent ephemeral sessions in parallel.
  // A short, bounded burst cuts wall-clock time on large histories; a quota
  // failure falls back to the existing serial account-recovery path. No
  // fragment re-emits a growing rolling summary or redoes completed history.
  async summarizeViaEngine({ c, engine, id, settings, units, plan, budget, cap, boundary, diagnostics, switching, recovery, status, maxSummaryChars = Infinity }) {
    diagnostics.transport = 'engine';
    const summarySettings = { ...settings };
    const byteLimited = subscriptionByteLimited(engine, settings);
    if (settings.connection === 'subscription' && switching.subscriptionSelection) {
      const state = this.drivers[engine].subscriptionAccounts();
      switching.subscriptionId ||= this.loadConfig().subscriptionAutoSwitch?.[engine] === false ? state.activeId
        : availableAccount(state, switching.subscriptionAttempts) || state.activeId;
      summarySettings.subscriptionId = switching.subscriptionId;
    }
    if (['antigravity', 'codex', 'claude', 'dsh', 'kimi', 'grok'].includes(engine)
        && ['medium', 'high', 'xhigh', 'max', 'ultra'].includes(settings.thinkingBudget))
      summarySettings.thinkingBudget = 'low';
    if (byteLimited) summarySettings.thinkingBudget = this.drivers[engine].summaryThinkingBudget?.(settings.model, settings.subscriptionId) || summarySettings.thinkingBudget;
    diagnostics.thinkingBudget = summarySettings.thinkingBudget || 'default';
    const checkpoint = this.summaryCheckpoint({ c, engine, settings, cacheSettings: summarySettings, units, budget, boundary, maxSummaryChars, diagnostics });
    let currentBudget = budget, recent = null;
    let concurrency = settings.connection === 'subscription' ? (['kimi', 'codex'].includes(engine) ? 4 : 3) : 1;
    diagnostics.concurrency = concurrency;
    const measure = byteLimited ? inputBytes : undefined;
    let progress = {};
    const stopped = () => switching.cancelled || Boolean(switching.timedOut || recovery?.cancelled);
    const request = async ({ kind, system, user, maxChars, parallelConcurrency = concurrency }) => {
      if (stopped()) throw new Error('Compaction canceled');
      // Aim below the acceptance limit so a small length overshoot needs no
      // extra model call. This only affects the auxiliary summary turn.
      system = system.replace(/under (\d+) characters\.$/, (_, limit) => 'under ' + Math.max(128, Math.floor(Number(limit) / 2)) + ' characters.');
      const prompt = system + '\n\n' + user;
      // Use the larger ASCII fragment budget without overfilling dense CJK
      // requests. Split locally before paying for a doomed provider request.
      if (contextTokens(prompt) > cap * 0.65)
        throw Object.assign(new Error('Summary fragment exceeds its input budget'), { overflow: true });
      // The official Antigravity CLI truncates one message by UTF-8 bytes, not
      // tokens, so a dense fragment has to be rejected before inference.
      if (overInputLimit(engine, prompt, summarySettings))
        throw Object.assign(new Error('Summary fragment exceeds its input byte budget'), { overflow: true });
      for (;;) {
        if (stopped()) throw new Error('Compaction canceled');
        if (++diagnostics.requests > DEFAULT_MAX_REQUESTS) throw new Error('Compaction summary request limit reached. ' + recoveryAdvice);
        const startedAt = Date.now();
        const metric = { request: diagnostics.requests, kind, startedAt, inputChars: prompt.length, summaryLimit: maxChars };
        diagnostics.chunks.push(metric);
        status('Asking the engine to summarize the conversation…', { state: 'running', stage: 'summarizing', ...progress, chunk: metric.request, finalChunk: kind === 'reduce' });
        // A timed-out Google startup can finish after the real turn has
        // resumed. Give every subscription summary its own native process key.
        const workerId = concurrency === 1 && !byteLimited ? id : randomUUID();
        (switching.summaryWorkers ||= new Set()).add(workerId);
        let timer, attempt, timedOut = false;
        try {
          const timeout = new Promise((resolve, reject) => {
            const arm = () => {
              if (timedOut) return;
              clearTimeout(timer);
              timer = setTimeout(() => {
                timedOut = true;
                this.stopCompactionSummary(id, engine, switching, workerId);
                reject(new Error('A compaction summary request timed out after no progress. ' + recoveryAdvice));
              }, ENGINE_SUMMARY_TIMEOUT_MS);
              timer.unref?.();
            };
            metric.touch = arm;
            arm();
          });
          const result = await Promise.race([timeout, (async () => {
            const generated = await this.send(engine, { sessionId: id }, { internal: true, fresh: true, ephemeral: true, promptOverride: prompt, summarySettings,
              activeKey: workerId, compactionMetric: metric });
            attempt = this.active.get(workerId);
            metric.setupMs = Date.now() - startedAt;
            return generated.done;
          })()]);
          if (stopped()) throw new Error('Compaction canceled');
          if (contextOverflow(result)) throw Object.assign(new Error(result.result), { overflow: true });
          if (result.is_error || result.subtype !== 'success') throw Object.assign(new Error('Compaction failed; the original conversation is retained. ' + (result.result || result.subtype)),
            { codexErrorInfo: result.codexErrorInfo });
          metric.outputChars = result.result?.length || 0;
          metric.outcome = metric.outputChars > maxChars ? 'shortened' : 'success';
          return { text: result.result, usage: result.usage };
        } catch (error) {
          metric.outcome = 'failed';
          if (parallelConcurrency === 1 && !stopped() && !storageFailure(error) && !attempt?.tools.size && !attempt?.permissions.size
              && this.switchCompactionAccount(engine, switching, { is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, status)) {
            summarySettings.subscriptionId = switching.subscriptionId;
            continue;
          }
          if (parallelConcurrency > 1 && subscriptionFailure({ is_error: true, result: error.message,
            codexErrorInfo: error.codexErrorInfo }, engine)) error.parallelSummary = true;
          throw error;
        } finally {
          delete metric.touch;
          clearTimeout(timer);
          metric.totalMs = Date.now() - startedAt;
          switching.summaryWorkers.delete(workerId);
          try {
            const shutdown = switching.summaryClosures?.get(workerId);
            if (shutdown) await shutdown;
            switching.summaryClosures?.delete(workerId);
            const closing = this.drivers[engine].sessions?.release({ conversationId: workerId });
            if (closing) await closing;
            else if (!shutdown && attempt?.session?.shutdown) await attempt.session.shutdown();
            else if (!shutdown && attempt?.session?.kill) await attempt.session.kill();
          } catch (error) { this.log('Summary session shutdown failed: ' + error.message); }
        }
      }
    };
    const execute = (source, previous = '') => runSummaryPipeline({ units: source, previous, budget: currentBudget, concurrency,
      maxSummaryChars, request, stopped, waitForSettlement: true, measure, ...checkpoint,
      onProgress: update => {
        if (update.stage !== 'progress') return;
        progress = { summaryPhase: update.kind, completedChunks: update.completedChunks, totalChunks: update.totalChunks, totalChunksKnown: update.totalChunksKnown };
        status('Asking the engine to summarize the conversation…', { state: 'running', stage: 'summarizing', ...progress });
      },
      onOverflow: (error, current) => {
        if (++diagnostics.retries > 4) throw new Error('Compaction rescue retry limit reached. ' + recoveryAdvice);
        const reduced = this.reduceSummaryBudget(c, engine, settings, error.message, current);
        currentBudget = Math.min(Math.floor(current / 2), Math.floor(reduced * 1.8));
        if (plan.recentChars > Math.min(12000, Math.floor(currentBudget * 0.2)) && plan.recent.length) {
          recent = plan.recent; plan.recent = []; plan.recentChars = 0; diagnostics.retainedChars = 0;
        }
        return currentBudget;
      } });
    const run = async (source, previous = '') => {
      try { return await execute(source, previous); }
      catch (error) {
        const failure = subscriptionFailure({ is_error: true, result: error.message, codexErrorInfo: error.codexErrorInfo }, engine);
        if (concurrency === 1 || stopped() || !failure || !error.parallelSummary) throw error;
        concurrency = 1;
        diagnostics.concurrency = 1;
        diagnostics.serialFallback = failure;
        return execute(source, previous);
      }
    };
    const result = await run(units);
    return recent ? (await run([recent], result.summary)).summary : result.summary;
  }
  // Router-backed portable compaction: independent fragments are summarized in
  // parallel, each with a real output cap, and only the merge step emits a
  // full-size summary. A fragment that overflows is split again under a smaller
  // learned budget, so work already summarized is never redone.
  async summarizePortable({ c, engine, id, settings, units, budget, boundary, diagnostics, switching, recovery, status, maxSummaryChars = Infinity, maxOutputTokens = 8192 }) {
    diagnostics.transport = 'router';
    const abort = switching.abort = new AbortController();
    let timeout;
    const progress = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => abort.abort(new Error('Context compaction timed out after no progress. ' + recoveryAdvice)),
        ROUTER_SUMMARY_IDLE_TIMEOUT_MS);
      timeout.unref?.();
    };
    progress();
    const checkpoint = this.summaryCheckpoint({ c, engine, settings, units, budget, boundary, maxSummaryChars, diagnostics });
    const metrics = new Map();
    let summaryProgress = {};
    c.pending = { engine, at: Date.now(), internal: true }; this.save(c);
    try {
      const result = await runSummaryPipeline({ units, budget, maxSummaryChars, maxOutputTokens, ...checkpoint,
        request: ({ kind, system, user, maxChars, maxTokens }) => this.summarize.run({ model: settings.model, kind, sessionKey: c.id,
          system, user, maxChars, maxTokens, signal: abort.signal }),
        stopped: () => { abort.signal.throwIfAborted(); return switching.cancelled || Boolean(switching.timedOut || recovery?.cancelled); },
        onOverflow: (error, current) => {
          const reduced = this.reduceSummaryBudget(c, engine, settings, error.message, current);
          diagnostics.retries = (diagnostics.retries || 0) + 1;
          return Math.min(Math.floor(current / 2), Math.floor(reduced * 1.8));
        },
        onProgress: update => {
          if (update.stage === 'progress') {
            summaryProgress = { summaryPhase: update.kind, completedChunks: update.completedChunks, totalChunks: update.totalChunks, totalChunksKnown: update.totalChunksKnown };
            status('Asking the engine to summarize the conversation…', { state: 'running', stage: 'summarizing', ...summaryProgress });
            return;
          }
          if (update.stage === 'running') {
            const metric = { request: update.request, kind: update.kind, startedAt: Date.now(), inputChars: update.inputChars,
              summaryLimit: update.maxChars, retry: update.shorten ? 1 : 0 };
            metrics.set(update.request, metric);
            diagnostics.chunks.push(metric); diagnostics.requests = update.request;
            status('Asking the engine to summarize the conversation…', { state: 'running', stage: 'summarizing',
              ...summaryProgress, chunk: update.request, finalChunk: update.kind === 'reduce' });
            return;
          }
          const metric = metrics.get(update.request);
          if (!metric) return;
          progress();
          metric.totalMs = update.elapsedMs; metric.outputChars = update.outputChars;
          if (update.truncated) metric.truncated = true;
          if (update.usage) metric.usage = update.usage;
          metric.outcome = update.truncated ? 'shortened' : 'success';
        } });
      diagnostics.requests = result.requests;
      return result.summary;
    } finally {
      clearTimeout(timeout);
      abort.abort();
      if (switching.abort === abort) delete switching.abort;
      c.pending = null; this.save(c);
    }
  }
  async command(engine, action, payload, { historyPage } = {}) {
    this.validateEngine(engine);
    if (['send', 'goal-start', 'goal-resume', 'compact', 'find', 'task-resume'].includes(action)) this.assertAvailable(engine);
    switch (action) {
      case 'stop-background-work': return this.stopBackgroundWork(payload);
      case 'subagent-command': return this.subagentCommand(payload.sessionId, payload);
      case 'message-queue-add': {
        const id = payload?.sessionId;
        if (typeof id !== 'string' || !id) throw new Error('Session ID required');
        const conversation = this.get(id);
        if (conversation.currentEngine !== engine)
          throw new Error('This conversation uses another harness. Reopen it or use the top selector to change its harness.');
        if (!this.remoteQueue) throw new Error('Message queue unavailable');
        const text = typeof payload.text === 'string' ? payload.text : '';
        const attachments = payload.attachments === undefined ? [] : payload.attachments;
        if (!Array.isArray(attachments) || attachments.length > 50) throw new Error('Invalid queued attachments');
        if (!text.trim() && !attachments.length) throw new Error('Enter a message first');
        if (text.length > 16_000) throw new Error('Enter a message of at most 16000 characters');
        const prompt = typeof payload.prompt === 'string' && payload.prompt ? payload.prompt : text;
        if (prompt.length > 200_000) throw new Error('The message is too large to send');
        const displayText = typeof payload.displayText === 'string' && payload.displayText ? payload.displayText : text;
        return this.remoteQueue.addDesktop(id, {
          text,
          prompt,
          displayText,
          attachments,
          ...(typeof payload.goalId === 'string' && payload.goalId ? { goalId: payload.goalId } : {}),
        });
      }
      case 'message-queue-remove': {
        if (typeof payload?.sessionId !== 'string' || typeof payload.queueId !== 'string') throw new Error('Queued message ID required');
        if (!this.remoteQueue) throw new Error('Message queue unavailable');
        return { ...this.remoteQueue.remove(payload.sessionId, payload.queueId), state: 'accepted' };
      }
      case 'message-queue-edit':
      case 'message-queue-edit-begin':
      case 'message-queue-edit-save':
      case 'message-queue-edit-cancel': {
        if (typeof payload?.sessionId !== 'string' || typeof payload.queueId !== 'string') throw new Error('Queued message ID required');
        if (!this.remoteQueue) throw new Error('Message queue unavailable');
        if (action === 'message-queue-edit-begin' || payload.action === 'begin') {
          return { ...this.remoteQueue.beginEdit(payload.sessionId, payload.queueId, payload.expectedText, {
            source: 'desktop' }), state: 'accepted' };
        }
        if (action === 'message-queue-edit-cancel' || payload.action === 'cancel') {
          return { ...this.remoteQueue.cancelEdit(payload.sessionId, payload.queueId, payload.editToken, {
            source: 'desktop' }), state: 'accepted' };
        }
        if (action === 'message-queue-edit-save' || payload.action === 'save' || payload.editToken !== undefined) {
          return { ...this.remoteQueue.saveEdit(payload.sessionId, payload.queueId, payload.prompt, payload.editToken, {
            source: 'desktop', ...(payload.attachments === undefined ? {} : { attachments: payload.attachments }),
            ...(payload.preparedPrompt === undefined ? {} : { preparedPrompt: payload.preparedPrompt }) }), state: 'accepted' };
        }
        return { ...(payload.prompt !== undefined || payload.expectedText !== undefined
          ? this.remoteQueue.edit(payload.sessionId, payload.queueId, payload.prompt, payload.expectedText)
          : this.remoteQueue.takeDesktop(payload.sessionId, payload.queueId)), state: 'accepted' };
      }
      case 'message-queue-steer': {
        if (typeof payload?.sessionId !== 'string' || typeof payload.queueId !== 'string') throw new Error('Queued message ID required');
        if (!this.remoteQueue) throw new Error('Message queue unavailable');
        return { ...await this.remoteQueue.steer(payload.sessionId, payload.queueId, payload.runId, payload.goalId),
          state: 'accepted' };
      }
      case 'remote-queue-remove': return this.remoteQueue?.remove(payload.sessionId, payload.queueId) || { ok: false, error: 'Remote queue unavailable' };
      case 'remote-queue-resume': return this.remoteQueue?.resume(payload.sessionId) || { ok: false, error: 'Remote queue unavailable' };
      case 'send': {
        const conversation = payload?.sessionId ? this.get(payload.sessionId) : null;
        const switchMode = ['direct', 'markdown'].includes(payload?.switchMode) ? payload.switchMode : null;
        if (conversation && conversation.currentEngine !== engine) {
          const confirmed = switchMode && (payload.switchFrom === undefined || payload.switchFrom === conversation.currentEngine);
          if (!confirmed)
            throw new Error('This conversation uses another harness. Reopen it or use the top selector to change its harness.');
        }
        try {
          const { done, ...result } = payload.goalId === undefined
            ? await this.send(engine, payload, switchMode ? { switchMode } : undefined)
            : await this.steerGoal(engine, payload);
          return result;
        } catch (error) {
          // The caller may need to adopt an engine committed just before the
          // send failed, instead of keeping a stale pending selection.
          if (conversation) error.engine = conversation.currentEngine;
          throw error;
        }
      }
      case 'steer': return this.steer(engine, payload);
      case 'get-live': return this.live(engine, payload?.sessionId);
      case 'get-settings': return this.settings(engine, payload?.sessionId);
      case 'diagnostic': {
        // Renderer states that decide whether a live turn appears cannot be
        // inspected from here; keep their anomalies in the application log.
        const message = String(payload?.message || '').replace(/\s+/g, ' ').slice(0, 400);
        if (message) this.log('renderer: ' + message);
        return { ok: true };
      }
      case 'context-snapshot': return this.contextSnapshot(engine, payload);
      case 'context-events': return this.contextEvents(engine, payload);
      case 'context-node': return this.contextNode(engine, payload);
      case 'agent-graph': return this.agentGraph(engine, payload);
      case 'context-blocks': return this.contextBlocks(engine, payload);
      case 'context-expand': return this.contextExpand(engine, payload);
      case 'context-memory-status': return this.contextMemoryStatus(engine, payload);
      case 'context-retire': return this.contextRetire(engine, payload);
      case 'context-restore': return this.contextRestore(engine, payload);
      case 'context-rewrite': return this.contextRewrite(engine, payload);
      case 'skill-list': return { ok: true, skills: this.skills.catalog() };
      case 'skill-hosts': return { ok: true, hosts: this.skills.hosts() };
      case 'skill-preview': return { ok: true, ...this.skills.preview(payload?.name, payload?.host) };
      case 'skill-install': {
        const installed = this.skills.install(payload?.name, payload?.host, payload || {});
        const activation = installed.target.scope === 'app' ? await this.activateSkillInstallation?.({
          host: payload?.host, name: payload?.name, action: 'install', target: installed.target,
        }) : null;
        return { ...installed, ...(activation ? { activation } : {}) };
      }
      case 'skill-uninstall': {
        const before = this.skills.catalog().find(skill => skill.name === payload?.name)?.targets || [];
        const selected = before.filter(target =>
          (!payload?.host || target.host === payload.host)
          && (!payload?.destination || path.resolve(target.path) === path.resolve(payload.destination)));
        const deactivations = [];
        for (const target of selected) {
          const activation = target.scope === 'app' ? await this.deactivateSkillInstallation?.({
            host: target.host, name: payload?.name, action: 'uninstall', target,
          }) : null;
          if (activation) deactivations.push(activation);
        }
        const removed = this.skills.uninstall(payload?.name, payload || {});
        return { ...removed, ...(deactivations.length ? { deactivations } : {}) };
      }
      case 'skill-doctor': return { ok: true, ...this.skills.doctor() };
      case 'visualize-get': {
        this.get(payload?.sessionId);
        const card = this.visualize.getAt(payload.sessionId, payload.cardId, payload.revision);
        return { ok: true, card };
      }
      case 'visualize-state': {
        this.get(payload?.sessionId);
        return { ok: true, ...this.visualize.setState(payload?.sessionId, payload?.cardId,
          payload?.state, { clear: payload?.clear === true, revision: payload?.revision }) };
      }
      case 'visualize-network': {
        this.get(payload?.sessionId);
        return { ok: true, card: this.visualize.setNetworkApproval(payload?.sessionId,
          payload?.cardId, payload?.approved === true, { revision: payload?.revision }) };
      }
      case 'skill-load': {
        const skill = this.skills.load(payload?.name);
        return { ok: true, name: skill.name, description: skill.description,
          version: skill.version, readOnly: skill.readOnly, text: skill.body, path: skill.file };
      }
      case 'skill-export': return { ok: true, ...this.skills.exportBundle(payload?.name,
        payload?.host, payload?.destination) };
      case 'review-options': return this.reviews.options(payload?.sessionId, payload);
      case 'review-context': return this.reviews.context(payload?.sessionId);
      case 'review-consent-pending': return { ok: true, consent: this.reviews.pendingConsent(payload?.sessionId) };
      case 'review-consent-approve': return this.reviews.approveConsent(payload?.sessionId, payload?.consentId);
      case 'review-consent-dismiss': return this.reviews.dismissConsent(payload?.sessionId, payload?.consentId);
      case 'review-settings': return { ok: true, settings: this.reviews.settings(payload?.sessionId) };
      case 'review-save-settings': return this.reviews.saveSettings(payload?.sessionId, payload || {});
      case 'review-start': return this.reviews.start(payload?.sessionId, payload);
      case 'review-status': return this.reviews.status(payload?.reviewId);
      case 'review-result': return this.reviews.result(payload?.reviewId);
      case 'review-cancel': return this.reviews.cancel(payload?.reviewId);
      case 'review-list': return { ok: true, reviews: this.reviews.list(payload?.sessionId) };
      case 'list-attachable-conversations': return this.listAttachableConversations(payload?.query, payload?.excludeId);
      case 'list-attachable-artifacts': return this.listAttachableArtifacts(payload?.sessionId, payload?.query);
      case 'attach-conversation': return this.attachConversation(payload?.sessionId);
      case 'discard-conversation-attachment': return this.discardConversationAttachment(payload?.path);
      case 'save-settings': return this.saveSettings(engine, payload || {});
      case 'list-sessions': return this.list(engine, payload);
      case 'load-session': return this.load(engine, payload, historyPage);
      case 'create-draft-session': {
        const { draftId, workspaceId, fastMode } = payload || {};
        if (typeof draftId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(draftId))
          throw new Error('Invalid draft ID');
        const existing = this.items.get(draftId);
        if (existing && !existing.createdFromDraft) throw new Error('This conversation ID is already in use');
        if (!existing) {
          const workspace = this.workspaces.sessionMeta().workspaces.find(entry => entry.id === workspaceId);
          this.create(engine, workspace?.id, undefined, undefined, { draftId, fastMode });
        }
        return { ok: true, sessionId: draftId };
      }
      case 'mark-reply-read': return this.markReplyRead(payload.id, payload.at);
      case 'mark-reply-handled': return this.markReplyHandled(payload.id);
      case 'fork-session': {
        const source = this.get(payload.sessionId), child = this.fork(engine, payload);
        await this.prepareNativeFork(source, child);
        return { ok: true, sessionId: child.id };
      }
      case 'rename-session': return this.workspaces.renameSession(payload.id, payload.title);
      case 'archive-session':
        if (this.busy(payload.id)) throw new Error('Stop this conversation before archiving it');
        this.tasks.pauseSession(payload.id);
        return this.workspaces.archiveSession(payload.id, payload.archived !== false);
      case 'delete-session':
        return this.deleteConversation(payload.id);
      case 'delete-messages':
        return this.deleteMessages(payload.sessionId, payload.seqs);
      case 'export-messages':
        return this.exportMessagesMarkdown(payload.sessionId, payload.seqs);
      case 'meta-op':
        if (payload.op === 'relocate-workspace') {
          const workspace = this.workspaces.sessionMeta().workspaces.find(w => w.id === payload.id);
          if (!workspace) return { ok: false, error: 'Workspace no longer exists' };
          const affected = [...this.items.values()].filter(c => relocatedWorkspaceCwd(c.cwd, workspace.path, workspace.path) !== null);
          if (affected.some(c => this.busy(c.id))) throw new Error('Stop conversations using this folder before relocating it');
          const result = this.workspaces.metaOp(payload);
          if (result.ok) {
            for (const c of affected) {
              c.cwd = relocatedWorkspaceCwd(c.cwd, result.previousPath, result.workspace.path);
              this.save(c);
            }
            this.onEvent({ type: 'conversation:workspaces' });
          }
          return result;
        }
        if (payload.op === 'move-session') {
          const conversation = this.get(payload.sessionId);
          const result = await this.workspaces.metaOp(payload);
          if (result.ok) {
            conversation.workspaceId = result.meta.sessionWorkspace[conversation.id] || null;
            this.save(conversation);
            this.onEvent({ type: 'conversation:workspaces' });
          }
          return result;
        }
        if (payload.op === 'delete-workspace' && [...this.items.values()].some(c => c.workspaceId === payload.id && this.busy(c.id)))
          throw new Error('Stop conversations in this workspace before removing it');
        if (payload.op === 'delete-workspace') for (const conversation of this.items.values()) if (conversation.workspaceId === payload.id) this.tasks.pauseSession(conversation.id);
        return this.workspaces.metaOp(payload);
      case 'cancel': return this.cancel(payload);
      case 'compact': {
        const id = payload?.sessionId;
        if (!id) throw new Error('Choose a conversation to compact first');
        return this.compact(id, { manualFallback: true });
      }
      case 'compact-history-storage': {
        const id = payload?.sessionId;
        if (!id) throw new Error('Choose a conversation to compact first');
        return this.compactHistoryStorage(id);
      }
      case 'find': {
        const id = payload?.sessionId || this.create(engine, payload?.workspaceId,
          String(payload?.query || '').trim().slice(0, 60) || 'Find files').id;
        return await this.find(id, payload?.query);
      }
      case 'control-respond': {
        const a = this.active.get(payload.sessionId);
        if (!a || a.facade.gen !== payload.runId || !a.permissions.has(payload.requestId)) return { ok: false };
        const request = a.permissions.get(payload.requestId);
        const ok = Boolean(a.session?.answerPermission(payload.requestId, payload.allow, payload.input, payload.message, payload.optionId));
        let responseSeq;
        if (ok) {
          a.permissions.delete(payload.requestId);
          const response = { requestId: payload.requestId, runId: a.facade.gen, allow: payload.allow === true };
          if (request.questions?.length) {
            response.questions = structuredClone(request.questions);
            if (response.allow) response.answers = Object.fromEntries(request.questions.map(question => [question.id,
              question.isSecret ? '••••••' : structuredClone(payload.input?.[question.id] ?? '')]));
            const text = [response.allow ? 'Answers sent' : 'Questions skipped', ...response.questions.map(question => {
              const value = response.answers?.[question.id];
              return question.question + '\n' + (Array.isArray(value) ? value.join(' · ') : value || '—');
            })].join('\n\n');
            // Save the accepted response immediately, including when it came
            // from another device. Never retain secret values or skipped drafts.
            responseSeq = this.append(a.c, { role: 'notice', engine: a.engine, text, questionResponse: response,
              userSeq: a.userSeq, internal: a.internal }).seq;
          }
          const event = { ...response, type: 'conversation:approval-resolved', session_id: a.c.id,
            engine: a.engine, eventSeq: ++a.eventSeq, ...(responseSeq !== undefined ? { responseSeq } : {}) };
          if (!a.internal) a.events.push(structuredClone(event));
          this.onEvent(event);
          this.publishActivity(a.c.id);
        }
        // The durable transcript sequence lets the answering window key its
        // answered card before the approval event arrives (the IPC reply and
        // the broadcast can be delivered in either order).
        return { ok, ...(responseSeq !== undefined ? { responseSeq } : {}) };
      }
      case 'task-list': return { ok: true, tasks: payload?.sessionId ? this.tasks.list(payload.sessionId) : [],
        waitingFor: payload?.sessionId ? this.taskWaitReason(payload.sessionId) : null };
      case 'task-cancel-all': {
        const conversation = this.get(payload.sessionId);
        for (const task of this.tasks.list(conversation.id)) {
          if (['scheduled', 'running', 'paused'].includes(task.status)) this.tasks.action(task.id, conversation.id, 'cancel');
        }
        return { ok: true, tasks: this.tasks.list(conversation.id) };
      }
      case 'task-create': {
        const conversation = this.get(payload.sessionId);
        this.assertTaskEngine(conversation.currentEngine, conversation.id);
        return { ok: true, task: this.tasks.create(conversation.id, conversation.currentEngine, payload) };
      }
      case 'task-delete': {
        const conversation = this.get(payload.sessionId);
        return { ok: true, task: this.tasks.remove(payload.id, conversation.id) };
      }
      case 'task-update':
      case 'task-pause':
      case 'task-resume':
      case 'task-cancel': {
        const conversation = this.get(payload.sessionId);
        if (action === 'task-resume') {
          this.assertTaskEngine(conversation.currentEngine, conversation.id);
          if (this.tasks.get(payload.id, conversation.id).engine !== conversation.currentEngine) throw new Error('Conversation engine changed; create a new task');
        }
        return { ok: true, task: this.tasks.action(payload.id, conversation.id, action.slice(5), payload) };
      }
      case 'goal-get': {
        const driver = payload?.sessionId ? this.goalFor(payload.sessionId) : null;
        const goal = driver?.view() || null;
        return { ok: true, goal, ...(goal?.verification ? { verification: goal.verification } : {}) };
      }
      case 'goal-start': {
        let id = payload.sessionId;
        if (id && this.busy(id)) throw new Error('Wait for this conversation to finish or stop it first.');
        if (!String(payload.objective || '').trim()) throw new Error('Goal cannot be empty');
        if (!id) id = this.create(engine, payload.workspaceId, payload.objective.slice(0, 80)).id;
        if (!payload.sessionId && payload.fastMode !== undefined) this.saveSettings(engine, { sessionId: id, fastMode: payload.fastMode });
        if (this.get(id).currentEngine !== engine) await this.switchEngine(id, engine);
        const goal = this.goalFor(id), result = goal.start({ ...payload, sessionId: id, engine });
        if (result.ok) result.sessionId = id;
        return result;
      }
      case 'goal-pause': {
        const result = this.goalFor(payload.sessionId).setPhase('paused');
        if (this.stopping.has(payload.sessionId)) await this.stopping.get(payload.sessionId);
        return result;
      }
      case 'goal-resume': {
        const driver = this.goalFor(payload.sessionId), goal = driver.goal;
        if (!goal || goal.phase === 'complete' || driver.armed || this.active.has(payload.sessionId)) return driver.resume();
        if (this.get(goal.sessionId).currentEngine !== engine) await this.switchEngine(goal.sessionId, engine);
        if (driver.goal !== goal) return { ok: false, error: 'The goal was removed during the handoff' };
        goal.engine = engine;
        return driver.resume({ carryFindings: payload.carryFindings === true });
      }
      case 'goal-retry-verification': {
        return this.goalFor(payload.sessionId).retryVerification();
      }
      case 'goal-complete': {
        const result = this.goalFor(payload.sessionId).setPhase('complete', { manual: true });
        if (this.stopping.has(payload.sessionId)) await this.stopping.get(payload.sessionId);
        return result;
      }
      case 'goal-clear': {
        const result = this.goalFor(payload.sessionId).clear({ interrupt: false });
        if (this.stopping.has(payload.sessionId)) await this.stopping.get(payload.sessionId);
        return result;
      }
      default: throw new Error('Unknown conversation action');
    }
  }
}
module.exports = { SharedConversations, preferences, ENGINES, shortTitle };
