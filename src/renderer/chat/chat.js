'use strict';

const $ = (id) => document.getElementById(id);
const context = { sessionId: null, workspaceId: null, draftId: crypto.randomUUID(), draftOnly: false };
function watchConversation(pending = false) {
  const request = window.dshDesktop.watchConversation?.({ sessionId: context.sessionId, pending });
  request?.catch(() => {});
}
function setConversationSessionId(id) {
  if (id !== context.sessionId) context.draftOnly = false;
  context.sessionId = id;
  document.dispatchEvent(new CustomEvent('camellia:conversation-id', { detail: { id } }));
  watchConversation();
}
watchConversation();
let discussionVisible = false, discussionOpening = false, discussionSurface, discussionNavigationSeq = 0;
  const chat = $('chat');
  const attachmentReferences = window.CamelliaAttachmentReferences;
  const emptyStateTemplate = $('emptyState').cloneNode(true);
  const chatScroll = $('chatScroll');
  const inputCard = $('inputCard');
  const input = $('input');
  const sendBtn = $('send');
  const statusLine = $('statusLine');
  const messageSelection = window.CamelliaMessageSelection?.create({
    chat,
    chatScroll,
    inputZone: document.querySelector('.input-zone'),
    header: document.querySelector('.main-header'),
    getSessionId: () => context.sessionId,
    getBusy: () => conversationBusy() || contextBusy(),
    getBlockedReason: () => conversationBusy() || contextBusy() ? 'Wait for this conversation to finish or stop it first.' : null,
    setStatus: text => setStatus(text),
    openActionMenu: (anchor, actions, position, options) => openActionMenu(anchor, actions, position, options),
    closeActionMenu: () => closePops(),
    reload: async () => {
      if (!context.sessionId) return;
      const session = context.sessionId;
      await openHistorySession(session);
    },
  });
  const textQuotes = window.CamelliaTextQuotes?.create({
    chat,
    chatScroll,
    inputCard,
    input: { focus: () => composerEditor.focus() },
    quoteRow: $('quoteRow'),
    isSelectionMode: () => messageSelection?.isSelecting(),
    setStatus: text => setStatus(text),
    onChange: () => { saveDraft(); updateSendEnabled(); },
  });


  let running = false;
  let conversationActivity = null;
  let backgroundWork = null;
  const backgroundStops = new Map();
  // The initiating reply of a user request owns its aggregate usage. Later
  // background follow-ups keep their own rows, so only this element updates
  // when child work reports more tokens.
  const requestTurns = new Map();
  let currentRunId = null;
  let droppedRunReport = '';
  let acceptSessionEvents = false;
  let restoringRun = true;
  let switchingEngine = false;
  // A harness handoff keeps running while the user opens another conversation.
  // Track each origin separately so unrelated conversations stay usable.
  const handoffSessions = new Map();
  // A harness chosen in the selector is only a pending selection for existing
  // conversations. Sending the next message confirms and performs the switch.
  const pendingSwitches = new Map();
  const manualCompactions = new Set();
  const storageCompactions = new Map();
  // A stalled native handoff must not leave its origin locked indefinitely.
  let handoffTimeoutMs = 10 * 60 * 1000;
  let conversationPrefs = { mode: 'direct', warnOnSwitch: false, showOrigin: false };
  let loadedEngine = harnessId;
  let contextPanel = null;
  let reviewPanel = null;
  const eventsDuringRestore = [];
  let turnEl = null;          // current assistant turn container
  let turnEngine = null;      // harness that owns the in-flight turn, which may differ from this page's
  let blocks = {};            // stream block index -> { type, raw, el, ... }
  let pendingTools = {};      // tool_use_id -> card handle
  let runStartedAt = 0;
  let runTimer = null;
  let lastCallUsage = null;
  let contextUsage = null;
  let composerMetrics = {};
  // Older bridges send individual request views instead of a session snapshot.
  const usageRequests = new Map();
  let attachments = [];       // [{ path, name, isImage }]
  let cardActionDraft = null;
  let messageQueue = [];
  let messageQueuePaused = false;
  let remoteMessageQueue = [], remoteQueueVersion = -1;
  let unifiedQueueAvailable = false;
  let migratingQueue = false;
  const conversationQueues = new Map();
  let drainingQueue = false;
  let openPops = [];          // currently open popover elements
  let runAnchorMs = 0;        // timestamp of message_start (drives the 15s clock)
  let statusClockTimer = null;
  // Reading history stays paused across replies until the user returns to the
  // bottom or explicitly sends a message or opens a conversation.
  let followRunOutput = false;
  let userScrollActive = false;
  let userScrollIntentUntil = 0;
  let followScrollFrame = null;
  let todoItems = null;       // latest task snapshot: [{ content, status, activeForm }]
  let todoPanelEl = null;

  let sessionOpenSeq = 0;
  let loadingSession = false;
  let historyOpening = false;
  let editingMessage = null;
  const failedMessageEdits = new Map();
  const suspendedMessageDrafts = new WeakMap();
  let permRequestId = null;   // pending can_use_tool control request id
  const permissionQueue = [];
  const seenPermissionBlocks = new Set();
  let pendingQuestion = null, permissionSubmission = null;
  let textChoice = null, textChoiceTimer = null;
  let computerUseApprovalTaskId = '', computerUseApprovalBusy = false;
  let computerUseApprovalMode = 'start', computerUseApprovalConfirmationId = '', computerUseApprovalSignature = '';
  let computerUseEventVersion = 0;
  const questionDrafts = new Map();
  const selfDeletedIds = new Set();
  let sidebarLoadTimer = 0;
  function scheduleSidebarLoad() {
    clearTimeout(sidebarLoadTimer);
    sidebarLoadTimer = setTimeout(() => { sidebarLoadTimer = 0; void sidebar.load(); }, 100);
  }

  // Offline defaults; a configured pool supplies its explicit model groups.
  const MODELS = [];
  const LEVELS = [
    { id: '', label: 'Default' },
    { id: 'off', label: 'Off' },
    { id: 'low', label: 'Low' },
    { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' },
    { id: 'max', label: 'Max' },
  ];
  if (harnessId !== 'claude') LEVELS.splice(1);
  let currentModel = '';
  let currentLevel = '';
  let currentFastMode = false, savingFastMode = false;
  // Three universal automation levels; stored native values fold into them.
  function permissionLevel(engine, value) {
    if (['ask', 'auto', 'full'].includes(value)) return value;
    if (value === 'default') return engine === 'dsh' ? 'auto' : 'ask';
    return { plan: 'ask', acceptEdits: 'auto', auto: 'auto', 'workspace-write': 'auto',
      bypassPermissions: 'full', yolo: 'full', 'danger-full-access': 'full' }[value] || 'ask';
  }
  let currentPermission = chatProfile.permission;
  let currentConnection = 'api';
  const supportsAccounts = () => ['codex', 'kimi', 'antigravity', 'grok'].includes(harnessId);
  const accountSubscription = () => supportsAccounts() && currentConnection === 'subscription';
  const accountName = () => ({ codex: 'ChatGPT', kimi: 'Kimi', antigravity: 'Google', grok: 'Grok' }[harnessId]);
  let accountModels = [];
  let hiddenSubscriptionModels = {};
  const visibleAccountModels = () => window.CamelliaSubscriptionModels.visibleModels(accountModels, hiddenSubscriptionModels, harnessId);
  let routeModels = [];
  let routeModelCatalog = {};
  const googleSubscription = () => harnessId === 'antigravity' && currentConnection === 'subscription';
  // Antigravity session IDs encode their native runtime, so only drafts can change connection.
  const antigravityConnectionBound = () => harnessId === 'antigravity' && Boolean(context.sessionId) && !context.draftOnly;
  // A session saved before the Google catalog was grouped still names a single
  // effort row; show it as its base model, which now owns the effort timeline.
  const accountFamily = id => accountModels.find(model => model.id === id
    || model.modelIds && Object.values(model.modelIds).includes(id)) || null;
  let uiReady = false, sending = false, settingsLoadSeq = 0;
  const uiPrefix = 'camellia-chat-';
  const pendingConversationSends = new Map();
  const latestConversationSends = new Map();
  function pendingConversationSend() { return pendingConversationSends.get(context.sessionId); }
  // A send can spend minutes compacting before its user row is committed. Keep
  // the optimistic message locally so reloading or switching conversations does
  // not hide it while the request is still being accepted.
  function newSendId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function savePendingSend(sendContext) {
    if (!sendContext.sessionId || sendContext.editSeq) return;
    try {
      localStorage.setItem(uiPrefix + 'pending-send:' + sendContext.sessionId, JSON.stringify({
        id: sendContext.id, text: sendContext.text, displayText: sendContext.displayText,
        promptText: sendContext.promptText, basePrompt: sendContext.basePrompt, quotes: sendContext.quotes || [],
        attachments: sendContext.attachments || [],
        at: sendContext.at, baselineSeq: sendContext.baselineSeq }));
    } catch {}
  }
  function persistedPendingSend(sessionId) {
    const saved = readUi('pending-send:' + sessionId);
    if (!saved?.id || !Number.isFinite(saved.at)) return null;
    return { ...saved, text: typeof saved.text === 'string' ? saved.text : '',
      displayText: typeof saved.displayText === 'string' ? saved.displayText : undefined,
      promptText: typeof saved.promptText === 'string' ? saved.promptText : undefined,
      basePrompt: typeof saved.basePrompt === 'string' ? saved.basePrompt : undefined,
      quotes: Array.isArray(saved.quotes) ? saved.quotes : [],
      attachments: Array.isArray(saved.attachments) ? saved.attachments : [], sessionId };
  }
  function clearPendingSend(sessionId, id) {
    if (!sessionId) return;
    const saved = readUi('pending-send:' + sessionId);
    if (saved && id && saved.id !== id) return;
    try { localStorage.removeItem(uiPrefix + 'pending-send:' + sessionId); } catch {}
  }
  const cleanupReferenceIdentities = { draft: '', queue: '' };
  const draftPresence = new Map();
  // A new composer already uses the ID its saved conversation will have.
  const draftKey = (id = context.sessionId) => id || context.draftId;
  function draftValuePresent(value) {
    return Boolean(value && (typeof value.text === 'string' && value.text.trim() || value.attachments?.length || value.quotes?.length));
  }
  function cachedDraftPresence(id) {
    const key = 'draft:' + draftKey(id);
    if (!draftPresence.has(key)) draftPresence.set(key, draftValuePresent(readUi(key)));
    return draftPresence.get(key);
  }
  function cacheDraftPresence(key, value) {
    const present = draftValuePresent(value), changed = draftPresence.get(key) !== present;
    draftPresence.set(key, present);
    return changed;
  }
  function readUi(key) {
    try { return JSON.parse(localStorage.getItem(uiPrefix + key)); } catch { return null; }
  }
  function writeUi(key, value) {
    const kind = key.startsWith('draft:') ? 'draft' : key.startsWith('queue:') ? 'queue' : null;
    let saved = true;
    if (kind) {
      const files = kind === 'draft' ? value?.attachments || [] : value.flatMap(entry => entry.attachments || []);
      const identity = key + JSON.stringify(files.map(file => [file.path, file.fullPath]));
      if (cleanupReferenceIdentities[kind] !== identity) {
        cleanupReferenceIdentities[kind] = identity;
        void window.dshDesktop.storageReferencesChanged?.();
      }
    }
    try {
      if (value === null) localStorage.removeItem(uiPrefix + key);
      else localStorage.setItem(uiPrefix + key, JSON.stringify(value));
    }
    catch {
      saved = false;
      setStatus('Could not save the draft on this computer. Keep this page open until you copy or send it.');
    }
    if (kind === 'draft' && saved && cacheDraftPresence(key, value)) sidebar.draftChanged(key);
    return saved;
  }
  function pendingSwitchFor(sessionId = context.sessionId) {
    if (!sessionId) return null;
    const saved = pendingSwitches.get(sessionId) || readUi('pending-switch:' + sessionId);
    if (!saved || !Object.hasOwn(ENGINE_SHORT_NAMES, saved.engine)) return null;
    const value = { engine: saved.engine, mode: saved.mode === 'markdown' ? 'markdown' : 'direct' };
    pendingSwitches.set(sessionId, value);
    return value;
  }
  function savePendingSwitch(sessionId, value) {
    if (!sessionId) return;
    if (!value) {
      pendingSwitches.delete(sessionId);
      writeUi('pending-switch:' + sessionId, null);
      return;
    }
    const normalized = { engine: value.engine, mode: value.mode === 'markdown' ? 'markdown' : 'direct' };
    pendingSwitches.set(sessionId, normalized);
    writeUi('pending-switch:' + sessionId, normalized);
  }
  function adoptCommittedEngine(sessionId, engine) {
    if (!sessionId || !Object.hasOwn(ENGINE_SHORT_NAMES, engine)) return false;
    const pending = pendingSwitchFor(sessionId);
    if (pending && pending.engine === engine) savePendingSwitch(sessionId, null);
    if (sessionId !== context.sessionId) return true;
    if (pending && pending.engine !== engine && engine !== loadedEngine) return false;
    loadedEngine = engine;
    if (harnessId !== engine) { applyChatHarness(engine); void loadSettings(); }
    $('engineSwitch').value = engine;
    updateSwitchHint();
    updateConversationControls();
    return true;
  }
  let draftSaveTimer = 0;
  function scheduleDraftSave() {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => { draftSaveTimer = 0; saveDraft(); }, 250);
  }
  function saveDraft() {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = 0;
    if (discussionVisible || !uiReady || loadingSession || (sending && !pendingConversationSend())) return true;
    const key = 'draft:' + draftKey();
    const draft = { text: input.value, attachments, quotes: textQuotes?.getQuotes() || [], pendingForkId,
      codexFastMode: harnessId === 'codex' ? currentFastMode : readUi(key)?.codexFastMode === true };
    const keep = context.sessionId || draftValuePresent(draft) || draft.codexFastMode || pendingForkId;
    return writeUi(key, keep ? draft : null) && saveConversationLocation();
  }
  function saveConversationLocation() {
    return writeUi('location', { sessionId: context.sessionId, workspaceId: context.workspaceId,
      ...(!context.sessionId ? { draftId: context.draftId, engine: harnessId } : {}) });
  }
  async function keepDraftSession(draftId, workspaceId, engine, draft) {
    try {
      const result = await chatApi.createDraftSession({ draftId, workspaceId,
        ...(engine === 'codex' ? { fastMode: draft.codexFastMode === true } : {}) }, engine);
      if (!result.ok) throw new Error(result.error);
      return true;
    } catch (error) {
      setStatus(error.message);
      return false;
    }
  }
  async function saveDraftBeforeNavigation() {
    if (!saveDraft()) return false;
    if (context.sessionId || discussionVisible || !uiReady || loadingSession) return true;
    const { draftId, workspaceId } = context;
    const key = 'draft:' + draftId;
    const draft = readUi(key);
    if (!draftValuePresent(draft)) {
      if (draft && !writeUi(key, null)) return false;
      draftPresence.delete(key);
      context.draftId = crypto.randomUUID();
      return true;
    }
    loadingSession = true;
    input.disabled = true;
    updateSendEnabled();
    updateConversationControls();
    sidebar.updateLabel();
    try {
      if (!await keepDraftSession(draftId, workspaceId, harnessId, draft)) return false;
      setConversationSessionId(draftId);
      context.draftOnly = true;
      context.draftId = crypto.randomUUID();
      saveConversationLocation();
      await sidebar.load();
      return true;
    } finally {
      loadingSession = false;
      input.disabled = false;
      updateSendEnabled();
      updateConversationControls();
      sidebar.updateLabel();
    }
  }
  function restoreDraft() {
    const saved = readUi('draft:' + draftKey());
    input.value = typeof saved?.text === 'string' ? saved.text : '';
    attachments = Array.isArray(saved?.attachments) ? saved.attachments : [];
    textQuotes?.setQuotes(saved?.quotes);
    pendingForkId = saved?.pendingForkId || null;
    if (harnessId === 'codex' && !context.sessionId) { currentFastMode = saved?.codexFastMode === true; renderFastMode(); }
    restoreMessageQueue();
    renderAttachments(); autoResize(); updateSendEnabled();
  }
  function saveMessageQueue(key = draftKey(), queue = messageQueue) {
    conversationQueues.set(key, queue);
    writeUi('queue:' + key, queue);
    if (!queue.length && key === draftKey() && queue === messageQueue) setMessageQueuePaused(false);
  }
  function setMessageQueuePaused(paused) {
    messageQueuePaused = Boolean(paused);
    writeUi('queue-paused:' + draftKey(), messageQueuePaused);
    renderMessageQueue();
  }
  function restoreMessageQueue() {
    const key = draftKey();
    const saved = conversationQueues.get(key) || readUi('queue:' + key);
    messageQueue = Array.isArray(saved) ? saved : [];
    messageQueuePaused = messageQueue.length > 0 && readUi('queue-paused:' + key) === true;
    if (context.sessionId) conversationQueues.set(key, messageQueue);
    renderMessageQueue();
    if (typeof unifiedQueueAvailable !== 'undefined' && unifiedQueueAvailable && context.sessionId
        && typeof migrateLocalQueueToUnified === 'function') {
      queueMicrotask(() => { void migrateLocalQueueToUnified(); });
    }
  }
  window.addEventListener('beforeunload', saveDraft);
  let lastChatScrollTop = chatScroll.scrollTop;
  let lastChatScrollHeight = chatScroll.scrollHeight;
  let lastChatClientHeight = chatScroll.clientHeight;
  function rememberChatScroll() {
    lastChatScrollTop = chatScroll.scrollTop;
    lastChatScrollHeight = chatScroll.scrollHeight;
    lastChatClientHeight = chatScroll.clientHeight;
  }
  rememberChatScroll();
  function enterHistoryReading() {
    followRunOutput = false;
    userScrollIntentUntil = 0;
    if (followScrollFrame !== null) cancelAnimationFrame(followScrollFrame);
    followScrollFrame = null;
  }
  chatScroll.addEventListener('camellia:process-reading', enterHistoryReading);
  chatScroll.addEventListener('scroll', () => {
    if (userScrollActive || performance.now() < userScrollIntentUntil) {
      if (chatScroll.scrollTop < lastChatScrollTop) followRunOutput = false;
      else if (chatScroll.scrollTop > lastChatScrollTop && chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight <= 2) followRunOutput = true;
    }
    rememberChatScroll();
  });
  chatScroll.addEventListener('wheel', event => {
    userScrollIntentUntil = performance.now() + 250;
    if (event.deltaY < 0) followRunOutput = false;
  }, { passive: true });
  chatScroll.addEventListener('touchstart', () => { userScrollActive = true; }, { passive: true });
  chatScroll.addEventListener('touchend', () => { userScrollActive = false; userScrollIntentUntil = performance.now() + 250; }, { passive: true });
  chatScroll.addEventListener('touchcancel', () => { userScrollActive = false; }, { passive: true });
  chatScroll.addEventListener('pointerdown', () => { userScrollActive = true; });
  window.addEventListener('pointerup', () => { userScrollActive = false; userScrollIntentUntil = performance.now() + 250; });
  window.addEventListener('pointercancel', () => { userScrollActive = false; });
  window.addEventListener('keydown', event => {
    const target = event.target;
    if (event.defaultPrevented || (target !== document.body && !chatScroll.contains(target))) return;
    if (target.closest('input, textarea, select, button') || target.isContentEditable) return;
    if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
    userScrollIntentUntil = performance.now() + 250;
    if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || event.key === ' ' && event.shiftKey) followRunOutput = false;
  });

  const SENT = '\x01'; // escaped SOH sentinel — never appears in prose

  // ---------- helpers ----------
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // A replayed turn can hand reasoning back as `<thinking>…</thinking>` text,
  // which the next model then mimics. Split it out so the answer stays clean
  // and the reasoning folds into a Reasoning block instead of showing markup.
  function splitThinking(text) {
    const api = window.CamelliaThinkingTags;
    return api ? api.split(text, { latestOnly: true }) : { body: String(text == null ? '' : text), thinking: '' };
  }
  // The answer as the reader sees it, without any folded reasoning delimiters.
  function answerText(text) { return splitThinking(text).body; }

  function splitTableRow(line) {
    let value = line.trim();
    if (value.startsWith('|')) value = value.slice(1);
    if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
    const cells = [];
    let cell = '';
    for (let i = 0; i < value.length; i++) {
      if (value[i] === '\\' && value[i + 1] === '|') {
        cell += '|';
        i++;
      } else if (value[i] === '|') {
        cells.push(cell.trim());
        cell = '';
      } else {
        cell += value[i];
      }
    }
    cells.push(cell.trim());
    return cells;
  }

  function tableDelimiter(line) {
    if (!line.includes('|')) return null;
    const cells = splitTableRow(line);
    if (!cells.length || cells.some(cell => !/^:?-+:?$/.test(cell))) return null;
    return cells.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : '');
  }

  function isRule(line) {
    return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
  }

  function isQuote(line) {
    return /^\s{0,3}>\s?/.test(line);
  }

  function listMatch(line) {
    return /^(\s*)(?:([-+*])|(\d+)[.)])\s+(.*)$/.exec(line);
  }

  // Four leading spaces (or a tab) start an indented code block. The blank-line
  // separator this chat layout keeps between blocks is tolerated, so a code
  // block can be pasted with or without surrounding blank lines.
  function indentCodeWidth(line) {
    if (!line.trim()) return null;
    return /^ {4}/.test(line) ? 4 : /^\t/.test(line) ? 1 : null;
  }

  // A line with no marker of its own continues the item above it, so bilingual
  // text such as a translation stays attached to its title. A blank line or a
  // line that opens another block ends the list instead. A fenced code block,
  // display formula or table is already a placeholder here, and an unindented
  // block cannot belong to the item above it.
  function listContinuation(line) {
    if (!line.trim()) return false;
    if (new RegExp('^' + SENT + '\\d+' + SENT + '$').test(line.trim())) return false;
    if (isQuote(line) || isRule(line)) return false;
    if (/^\s{0,3}#{1,6}(\s|$)/.test(line)) return false;
    if (/^\s{0,3}(?:`{3,}|~{3,})/.test(line)) return false;
    if (/^\s*\$\$/.test(line)) return false;
    return true;
  }

  // One list block, including nested indentation and GitHub task checkboxes.
  function parseList(lines, start) {
    const base = listMatch(lines[start]);
    const baseIndent = base[1].length;
    const ordered = Boolean(base[3]);
    const items = [];
    let index = start;
    while (index < lines.length) {
      const match = listMatch(lines[index]);
      if (!match) {
        if (items.length && listContinuation(lines[index])) {
          items[items.length - 1].text += '\n' + lines[index].trim();
          index++;
          continue;
        }
        break;
      }
      const indent = match[1].length;
      if (indent < baseIndent || (indent === baseIndent && Boolean(match[3]) !== ordered)) break;
      if (indent > baseIndent && items.length) {
        const nested = parseList(lines, index);
        items[items.length - 1].children.push(nested.list);
        index = nested.next;
        continue;
      }
      const task = /^\[([ xX])\]\s+(.*)$/.exec(match[4]);
      items.push({
        task: task ? task[1].toLowerCase() === 'x' : null,
        text: task ? task[2] : match[4],
        children: [],
      });
      index++;
    }
    return { next: index, list: { ordered, start: ordered ? Number(base[3]) : 1, items } };
  }

  // Chat block layout with Markdown inline formatting and file links.
  let codeWrap = readUi('code-wrap') === true;
  function codeWrapLabel() { return window.CamelliaI18n.t('Word wrap'); }
  function codeWrapIcon() {
    const path = codeWrap ? 'M21 3v18M3 7h8a4 4 0 0 1 0 8H3m4-4-4 4 4 4' : 'M12 3v5m0 8v5M3 12h18m-4-4 4 4-4 4';
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="' + path + '"/></svg>';
  }
  function refreshCodeWrap() {
    document.querySelectorAll('.md-code-block').forEach(panel => {
      panel.classList.toggle('is-wrapped', codeWrap);
      const button = panel.querySelector('.md-code-wrap');
      button.setAttribute('aria-pressed', String(codeWrap));
      button.setAttribute('aria-label', codeWrapLabel());
      button.title = codeWrapLabel();
      button.innerHTML = codeWrapIcon();
    });
  }
  document.addEventListener('click', event => {
    if (!event.target.closest('.md-code-wrap')) return;
    codeWrap = !codeWrap;
    writeUi('code-wrap', codeWrap);
    refreshCodeWrap();
  });
  window.addEventListener('camellia:language', refreshCodeWrap);
  function refreshCodeCopy(button) {
    const copied = button.dataset.copied === 'true';
    const label = window.CamelliaI18n.t(copied ? 'Code copied' : 'Copy code');
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' +
      (copied ? '<path d="m5 12 4 4L19 6"/>' : '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>') + '</svg>';
  }
  function codeCopyButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'md-code-copy';
    refreshCodeCopy(button);
    return button.outerHTML;
  }
  // The LaTeX preview is rendered locally with the bundled KaTeX build, so a
  // LaTeX distribution is never required. The button and its panel only appear
  // for blocks whose language is LaTeX/TeX.
  function isLatexLanguage(language) {
    return /^(?:latex|tex|ltx)$/i.test(String(language || '').trim());
  }
  function latexPreviewLabel() { return window.CamelliaI18n.t('Preview formula'); }
  function latexPreviewIcon() {
    return '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M3 5h18M3 12h4.5M10 5 7 19M14.5 5v14M17 9.5c.6-1.8 1.8-2.7 3.6-2.7"/></svg>';
  }
  function latexPreviewButton() {
    const label = esc(latexPreviewLabel());
    return '<button type="button" class="md-code-latex" aria-expanded="false" aria-label="' + label + '" title="' + label + '">' +
      latexPreviewIcon() + '</button>';
  }
  function latexPreviewMarkup() {
    const close = esc(window.CamelliaI18n.t('Close'));
    return '<div class="md-latex-panel" translate="no" hidden><div class="md-latex-head"><strong>' +
      esc(window.CamelliaI18n.t('Formula preview')) + '</strong><button type="button" class="md-latex-close" aria-label="' + close + '" title="' + close + '">' +
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>' +
      '<p class="md-latex-notice" hidden></p><div class="md-latex-body"></div></div>';
  }
  function latexBlockText(block) {
    return block?.querySelector('.md-code > code')?.textContent || '';
  }
  function renderLatexPanel(block) {
    const panel = block.querySelector('.md-latex-panel');
    const body = panel.querySelector('.md-latex-body');
    const notice = panel.querySelector('.md-latex-notice');
    const source = latexBlockText(block).slice(0, 20001);
    const language = window.CamelliaI18n.language;
    if (panel.previewSource === source && panel.previewLanguage === language) return;
    const result = window.CamelliaLatexPreview.render(source);
    if (result.katex) { panel.previewSource = source; panel.previewLanguage = language; }
    notice.hidden = true; notice.textContent = '';
    if (!result.katex) {
      panel.dataset.state = 'error';
      notice.hidden = false;
      notice.textContent = window.CamelliaI18n.t('KaTeX is still loading; retrying when the preview opens.');
      body.replaceChildren();
      return;
    }
    if (result.empty) {
      panel.dataset.state = 'ready';
      notice.hidden = false;
      notice.textContent = window.CamelliaI18n.t('This LaTeX block has no formula to preview.');
      body.replaceChildren();
      return;
    }
    notice.hidden = false;
    notice.textContent = window.CamelliaI18n.t('Rendered without a LaTeX compiler.') + ' · KaTeX ' + result.version;
    if (result.truncated) notice.textContent += ' ' + window.CamelliaI18n.t('Only the first 20000 characters are previewed.');
    const nodes = result.blocks.map(entry => {
      const node = document.createElement('div');
      node.className = 'md-latex-block';
      if (entry.error) {
        node.classList.add('is-error');
        const title = document.createElement('p'); title.className = 'md-latex-error'; title.textContent = entry.error;
        const source = document.createElement('pre'); source.className = 'md-latex-source'; source.textContent = entry.source;
        node.append(title, source);
      } else {
        node.innerHTML = entry.html;
      }
      return node;
    });
    panel.dataset.state = result.ok ? 'ready' : 'error';
    body.replaceChildren(...nodes);
  }
  function updateStreamingLatex(block) {
    if (block.querySelector('.md-latex-panel:not([hidden])')) renderLatexPanel(block);
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('.md-code-latex');
    if (!button) return;
    const block = button.closest('.md-code-block');
    const panel = block?.querySelector('.md-latex-panel');
    if (!panel) return;
    const open = panel.hidden;
    if (open) renderLatexPanel(block);
    panel.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', event => {
    const close = event.target.closest('.md-latex-close');
    if (!close) return;
    const panel = close.closest('.md-latex-panel');
    if (!panel) return;
    panel.hidden = true;
    const button = panel.closest('.md-code-block')?.querySelector('.md-code-latex');
    if (button) { button.setAttribute('aria-expanded', 'false'); button.focus(); }
  });
  window.addEventListener('camellia:language', () => {
    document.querySelectorAll('.md-code-latex').forEach(button => {
      button.setAttribute('aria-label', latexPreviewLabel());
      button.title = latexPreviewLabel();
    });
    document.querySelectorAll('.md-code-block').forEach(block => {
      const panel = block.querySelector('.md-latex-panel');
      if (!panel) return;
      panel.querySelector('.md-latex-head strong').textContent = window.CamelliaI18n.t('Formula preview');
      const close = panel.querySelector('.md-latex-close');
      close.setAttribute('aria-label', window.CamelliaI18n.t('Close'));
      close.title = window.CamelliaI18n.t('Close');
      if (!panel.hidden) renderLatexPanel(block);
    });
  });
  document.addEventListener('click', async event => {
    const button = event.target.closest('.md-code-copy');
    if (!button || button.disabled) return;
    const code = button.closest('.md-code-block')?.querySelector('.md-code > code');
    if (!code) return;
    button.disabled = true;
    clearTimeout(button.copyResetTimer);
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.dataset.copied = 'true';
      setStatus(window.CamelliaI18n.t('Code copied'));
    } catch {
      delete button.dataset.copied;
      setStatus(window.CamelliaI18n.t('Could not copy the code'));
    } finally {
      button.disabled = false;
      refreshCodeCopy(button);
      button.copyResetTimer = setTimeout(() => {
        delete button.dataset.copied;
        refreshCodeCopy(button);
      }, 2000);
    }
  });
  window.addEventListener('camellia:language', () => {
    document.querySelectorAll('.md-code-copy').forEach(refreshCodeCopy);
  });
  function renderCodeBlock(language, code, highlight = false) {
    const content = code.replace(/\n+$/, '');
    const latex = isLatexLanguage(language);
    return '<div class="md-code-block' + (codeWrap ? ' is-wrapped' : '') + '"><div class="md-code-header"><span>' + esc(language) +
      '</span><div class="md-code-actions">' + (latex ? latexPreviewButton() : '') +
      '<button type="button" class="md-code-wrap" aria-pressed="' + codeWrap + '" aria-label="' + esc(codeWrapLabel()) + '" title="' + esc(codeWrapLabel()) + '">' + codeWrapIcon() +
      '</button>' + codeCopyButton() + '</div></div><pre class="md-code"><code>' + (latex || !highlight ? esc(content) : window.CamelliaMarkdownPreview.highlight(language, content)) + '</code></pre>' +
      (latex ? latexPreviewMarkup() : '') + '</div>';
  }
  function mdRender(src, documentMode = false, baseUrl = '', sources = null) {
    if (documentMode) return window.CamelliaMarkdownPreview.render(src, { baseUrl, sourceLines: true, codeBlock: (language, code) => renderCodeBlock(language, code, true) });
    const cwd = sidebar.sessions.find(session => session.id === context.sessionId)?.cwd
      || sidebar.workspaces.find(workspace => workspace.id === context.workspaceId)?.path || '';
    const inline = value => window.CamelliaMarkdownLinks.renderInline(value, cwd, sources);
    const tokens = [];
    let text = String(src).replace(/\r\n?/g, '\n');
    // Protect math before Markdown rules, including backticks inside TeX text.
    text = window.CamelliaMarkdownLinks.protectMath(text, span => {
      tokens.push({ t: 'math', span });
      return SENT + (tokens.length - 1) + SENT;
    });
    text = text.replace(/^ {0,3}```(\w*)[ \t]*\n?([\s\S]*?)(?:^ {0,3}```[ \t]*$|(?![\s\S]))/gm, (_m, lang, code) => {
      tokens.push({ t: 'code', lang, code });
      return SENT + (tokens.length - 1) + SENT;
    });
    text = text.replace(/`([^`\n]+)`/g, (_m, code) => {
      tokens.push({ t: 'inline', code });
      return SENT + (tokens.length - 1) + SENT;
    });
    const lines = text.split('\n');
    const rendered = [];
    for (let i = 0; i < lines.length; i++) {
      const indentWidth = indentCodeWidth(lines[i]);
      if (indentWidth) {
        const code = [];
        let blank = false;
        while (i < lines.length) {
          const width = indentCodeWidth(lines[i]);
          if (width) {
            const line = lines[i];
            code.push(line.slice(/^\t/.test(line) ? 1 : 4));
            blank = false;
            i++;
            continue;
          }
          // One blank line separates two indented runs; a second one ends the
          // block, and a list, quote, rule or heading ends it immediately.
          if (!blank && !lines[i].trim() && indentCodeWidth(lines[i + 1] || '')) {
            code.push('');
            blank = true;
            i++;
            continue;
          }
          break;
        }
        tokens.push({ t: 'code', lang: '', code: code.join('\n') });
        rendered.push(SENT + (tokens.length - 1) + SENT);
        continue;
      }
      if (listMatch(lines[i])) {
        const parsed = parseList(lines, i);
        tokens.push({ t: 'list', ...parsed.list });
        rendered.push(SENT + (tokens.length - 1) + SENT);
        i = parsed.next - 1;
        continue;
      }
      if (isQuote(lines[i])) {
        const quoted = [];
        while (i < lines.length && isQuote(lines[i])) quoted.push(lines[i++].replace(/^\s{0,3}>\s?/, ''));
        i--;
        tokens.push({ t: 'quote', text: quoted.join('\n') });
        rendered.push(SENT + (tokens.length - 1) + SENT);
        continue;
      }
      if (isRule(lines[i])) {
        tokens.push({ t: 'rule' });
        rendered.push(SENT + (tokens.length - 1) + SENT);
        continue;
      }
      const align = i + 1 < lines.length ? tableDelimiter(lines[i + 1]) : null;
      if (!align || !lines[i].includes('|')) {
        rendered.push(lines[i]);
        continue;
      }
      const header = splitTableRow(lines[i]);
      if (header.length !== align.length) {
        rendered.push(lines[i]);
        continue;
      }
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const row = splitTableRow(lines[i]);
        rows.push(Array.from({ length: header.length }, (_unused, index) => row[index] || ''));
        i++;
      }
      i--;
      tokens.push({ t: 'table', header, align, rows });
      rendered.push(SENT + (tokens.length - 1) + SENT);
    }
    text = rendered.join('\n');
    const sentRe = new RegExp(SENT + '(\\d+)' + SENT, 'g');
    const renderToken = (_m, idx) => {
      const tk = tokens[+idx];
      if (!tk) return _m;
      if (tk.t === 'code') {
        return renderCodeBlock(tk.lang, tk.code);
      }
      if (tk.t === 'inline') return '<code class="md-inline">' + esc(tk.code) + '</code>';
      if (tk.t === 'math') return window.CamelliaMarkdownLinks.renderMath(tk.span);
      if (tk.t === 'rule') return '<hr class="md-rule">';
      if (tk.t === 'quote') {
        const body = inline(tk.text).replace(/\n/g, '<br>').replace(sentRe, renderToken);
        return '<blockquote class="md-quote">' + body + '</blockquote>';
      }
      if (tk.t === 'list') {
        const renderItems = list => list.items.map(item => {
          let body = inline(item.text).replace(sentRe, renderToken);
          if (item.task !== null) {
            body = '<input type="checkbox" disabled' + (item.task ? ' checked' : '') +
              ' aria-label="' + (item.task ? 'Completed' : 'Not completed') + '"> ' + body;
          }
          const nested = item.children.length
            ? '<ul class="md-list">' + item.children.flatMap(renderItems).join('') + '</ul>'
            : '';
          return '<li' + (item.task !== null ? ' class="md-task"' : '') + '>' + body + nested + '</li>';
        }).join('');
        const tag = tk.ordered ? 'ol' : 'ul';
        const startAttr = tk.ordered && tk.start !== 1 ? ' start="' + tk.start + '"' : '';
        return '<' + tag + ' class="md-list"' + startAttr + '>' + renderItems(tk) + '</' + tag + '>';
      }
      const renderCell = value => inline(value).replace(sentRe, renderToken);
      const cells = (tag, values) => values.map((value, index) => {
        const alignAttr = tk.align[index] ? ' style="text-align:' + tk.align[index] + '"' : '';
        return '<' + tag + alignAttr + '>' + renderCell(value) + '</' + tag + '>';
      }).join('');
      return '<div class="md-table-wrap"><table class="md-table"><thead><tr>' + cells('th', tk.header) +
        '</tr></thead><tbody>' + tk.rows.map(row => '<tr>' + cells('td', row) + '</tr>').join('') + '</tbody></table></div>';
    };
    // Blank lines separate paragraphs; they must not also create line boxes
    // around lists, code, tables and display math that have their own margins.
    const prose = value => value.split(/\n[ \t]*\n(?:[ \t]*\n)*/).map(part => {
      part = part.replace(/^\n+|\n+$/g, '');
      if (!part.trim()) return '';
      const body = inline(part).replace(/^(#{1,6})\s*(.+)$/gm, '<strong>$2</strong>')
        .replace(sentRe, renderToken);
      return '<p class="md-paragraph">' + body + '</p>';
    }).join('');
    const output = [];
    let offset = 0;
    for (const match of text.matchAll(sentRe)) {
      const token = tokens[+match[1]];
      if (!token || token.t === 'inline' || token.t === 'math' && !token.span.display) continue;
      output.push(prose(text.slice(offset, match.index)), renderToken(match[0], match[1]));
      offset = match.index + match[0].length;
    }
    output.push(prose(text.slice(offset)));
    return output.join('');
  }

  function replyMarkdown(src, sources = []) {
    return mdRender(src, false, '', window.CamelliaChatControls.sourceRegistry(sources));
  }

  chat.addEventListener('keydown', event => {
    if (!['Enter', ' '].includes(event.key)) return;
    if (event.target.matches('.chat-inline-image')) {
      event.preventDefault();
      void openFilePreview(event.target.dataset.chatFile);
      return;
    }
    if (event.target.matches('.msg-user .chat-inline-video')) return;
    const chip = event.target.closest('.bubble .attachment-ref-chip');
    if (!chip) return;
    event.preventDefault();
    const message = chip.closest('.msg-user')?.messageData;
    const number = Number(chip.dataset.attachmentNumber);
    const item = attachmentReferences.numbered(message?.attachments).find(item => item.number === number);
    if (item?.file) void openUserAttachment(item.file);
  });
  chat.addEventListener('click', event => {
    if (event.target.closest('video')) return;
    const link = event.target.closest('.md [data-chat-file]');
    if (link) {
      event.preventDefault();
      void openFilePreview(link.dataset.chatFile, { line: Number(link.dataset.chatLine) || 0, anchor: link.dataset.chatAnchor || '' });
      return;
    }
    const chip = event.target.closest('.bubble .attachment-ref-chip');
    if (!chip) return;
    event.preventDefault();
    const message = chip.closest('.msg-user')?.messageData;
    const number = Number(chip.dataset.attachmentNumber);
    const item = attachmentReferences.numbered(message?.attachments).find(item => item.number === number);
    if (item?.file) void openUserAttachment(item.file);
  });
  // Resource errors do not bubble. Keep a useful preview link when media was
  // moved, removed, or is unsupported, rather than a broken player or image.
  chat.addEventListener('error', event => {
    const media = event.target;
    if (!media.matches?.('img.chat-inline-image, video.chat-inline-video')) return;
    const link = document.createElement('a');
    link.href = media.src;
    if (media.dataset.chatFile) link.dataset.chatFile = media.dataset.chatFile;
    else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
    link.className = 'chat-image-fallback' + (media.matches('video') ? ' chat-video-fallback' : '');
    link.textContent = media.alt || media.getAttribute('aria-label') || media.dataset.chatFile || media.src;
    link.title = media.dataset.chatFile || media.src;
    media.replaceWith(link);
  }, true);

  function fmtTokens(n) {
    n = Number(n) || 0;
    const compact = window.CamelliaComposerUsage?.compactTokens;
    if (compact) return compact(n);
    const scaled = candidate => candidate >= 100
      ? String(Math.round(candidate))
      : String(Math.round(candidate * 10) / 10);
    if (n >= 1e6) return scaled(n / 1e6) + 'M';
    if (n >= 1e3) return scaled(n / 1e3) + 'K';
    return String(n);
  }
  function fmtDuration(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + 's';
    return Math.floor(s / 60) + 'm' + (s % 60) + 's';
  }
  function fmtStatsDuration(ms) {
    const t = window.CamelliaI18n.t;
    const seconds = Math.max(0, Number(ms) || 0) / 1000;
    if (seconds < 60) return String(Math.round(seconds * 10) / 10) + t('s');
    const whole = Math.round(seconds);
    return Math.floor(whole / 60) + t('m') + (whole % 60) + t('s');
  }
  function exactTokenText(value) {
    return window.CamelliaComposerUsage.exactTokens(Number(value) || 0) + ' tok';
  }
  function syncComposerMetricsDock() {
    const empty = $('composerSpeed').hidden && $('composerTokens').hidden && $('ctxRing').hidden;
    $('composerMetrics').hidden = empty;
    $('composerMetrics').classList.toggle('is-empty', empty);
  }
  function renderComposerMetrics() {
    const t = window.CamelliaI18n.t;
    const composerUsage = window.CamelliaComposerUsage;
    const { formatTokensPerSecond } = window.CamelliaComposerSpeed;

    const statsFor = raw => {
      const stats = composerUsage.normalizeStats(raw);
      if (!stats) return null;
      const timed = stats.decodeMs > 0 && stats.decodeTokens > 0;
      const speed = timed
        ? t('{0} tok/s').replace('{0}', formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1000)))
        : '';
      return { stats, speed, timed };
    };
    const activity = statsFor(composerMetrics.sessionStats) || statsFor(composerMetrics.speedStats);
    const activityStats = activity?.stats || null;
    const activityTimed = activity?.timed === true;
    const speedText = activity?.speed || '';
    const countsText = activityStats && activityStats.steps > 0
      ? t('{0} turns {1} steps').replace('{0}', String(activityStats.turns || 0)).replace('{1}', String(activityStats.steps))
      : '';
    const activityLabel = [countsText, speedText].filter(Boolean).join(' · ');
    // A new turn has not reported its first speed sample yet. Keep the dock
    // legible instead of leaving an unexplained empty strip under the composer.
    const pendingLabel = !activityLabel && running ? t('Generating…') : '';
    const activityReading = activityLabel || pendingLabel;
    const activityButton = $('composerSpeed');
    activityButton.hidden = !activityReading;
    if (activityReading) {
      if (!activityLabel) activityButton.setAttribute('data-pending', 'true');
      else activityButton.removeAttribute('data-pending');
      $('composerSpeedText').textContent = activityReading;
      activityButton.setAttribute('aria-label', activityReading);
      const rows = [];
      if (countsText && speedText) rows.push({ label: t('Turns and steps'), value: countsText });
      if (activityStats && activityTimed) {
        rows.push({ label: t('Decode time'), value: fmtStatsDuration(activityStats.decodeMs) });
        rows.push({ label: t('Output tokens'), value: composerUsage.exactTokens(activityStats.decodeTokens) + ' tok' });
      }
      if (activityStats && activityStats.llmMs > 0)
        rows.push({ label: t('LLM time'), value: fmtStatsDuration(activityStats.llmMs) });
      if (activityStats && activityStats.toolMs > 0)
        rows.push({ label: t('Tool time'), value: fmtStatsDuration(activityStats.toolMs) });
      if (activityStats && activityStats.ttftSteps > 0)
        rows.push({ label: t('Avg time to first token (TTFT)'), value: fmtStatsDuration(activityStats.ttftMs / activityStats.ttftSteps) });
      if (speedText) rows.push({ label: t('Tokens per second (TPS)'), value: speedText });
      activityButton.setAttribute('aria-disabled', String(rows.length === 0));
      window.CamelliaTurnDetails.composerActivity?.(activityButton, rows.length ? {
        title: t('Session statistics'), titleValue: speedText || countsText, rows,
      } : null);
    } else {
      activityButton.removeAttribute('data-pending');
      $('composerSpeedText').textContent = '';
      window.CamelliaTurnDetails.composerActivity?.(activityButton, null);
    }

    const summary = window.CamelliaTurnDetails.conversationUsageDetails([composerMetrics, ...usageRequests.values()]);
    const model = summary?.model;
    const numberOrZero = value => Number.isFinite(value) && value >= 0 ? value : 0;
    const uncached = numberOrZero(model?.input);
    const cacheRead = numberOrZero(model?.cacheRead);
    const cacheWrite = numberOrZero(model?.cacheWrite);
    const billed = uncached + cacheRead + cacheWrite;
    const output = numberOrZero(model?.output);
    const total = summary?.total || 0;
    const childTokens = summary?.childTokens || 0;
    const usageVisible = Boolean(summary) && (billed + output > 0 || childTokens > 0);
    const totalButton = $('composerTokens');
    totalButton.hidden = !usageVisible;
    if (usageVisible) {
      const cacheHit = billed > 0 ? composerUsage.formatCacheHitPercent(cacheRead, billed, 0) : null;
      const totalText = fmtTokens(total) + ' tok';
      const cacheText = cacheHit !== null ? t('Cache hit {0}%').replace('{0}', cacheHit) : '';
      const label = [totalText, cacheText].filter(Boolean).join(' · ');
      $('composerTokensText').textContent = label;
      totalButton.setAttribute('aria-label', label);
      const rows = [];
      if (cacheHit !== null) rows.push({ label: t('Cache hit'), value: cacheHit + '%' });
      rows.push({ label: t('Uncached input'), value: exactTokenText(uncached) });
      rows.push({ label: t('Cache read'), value: exactTokenText(cacheRead) });
      if (cacheWrite !== 0) rows.push({ label: t('Cache write'), value: exactTokenText(cacheWrite) });
      rows.push({ label: t('Output'), value: exactTokenText(output) });
      if (summary.childTasks > 0)
        rows.push({ label: t('Subagents · {0}').replace('{0}', String(summary.childTasks)), value: exactTokenText(childTokens) });
      window.CamelliaTurnDetails.composerUsage?.(totalButton, {
        title: t('Token usage'), titleValue: exactTokenText(total), rows,
      });
    } else {
      $('composerTokensText').textContent = '';
      window.CamelliaTurnDetails.composerUsage?.(totalButton, null);
    }
    syncComposerMetricsDock();
  }
  function setComposerMetrics(snapshot) {
    usageRequests.clear();
    composerMetrics = snapshot || {};
    lastCallUsage = null;
    contextUsage = snapshot?.context ? { ...snapshot.context, model: snapshot.contextModel, engine: snapshot.contextEngine } : null;
    renderComposerMetrics();
    updateCtxRing();
  }
  function resetComposerMetrics() {
    setComposerMetrics(null);
    hideContextTip();
  }

  function recordComposerResult(ev) {
    if (ev.composerMetrics) return setComposerMetrics(ev.composerMetrics);
    const request = ev.requestUsage || ev.usage;
    if (request) usageRequests.set(ev.userSeq ?? ev.assistantSeq ?? Symbol(), request);
    const speedStats = ev.turnMetrics?.speedStats || ev.speedStats;
    composerMetrics = window.CamelliaComposerUsage.addReply(composerMetrics, { turnMetrics: { speedStats } });
    renderComposerMetrics();
  }
  function restoreComposerMetrics(messages, snapshot, sessionStats) {
    if (snapshot) return setComposerMetrics(snapshot);
    const covered = new Map();
    for (const row of messages) if (row.requestUsage) covered.set(row.userSeq, row.requestUsage);
    let metrics = { sessionStats };
    for (const row of messages) {
      if (row.role !== 'assistant' || row.internal) continue;
      metrics = window.CamelliaComposerUsage.addReply(metrics, row);
      if (!covered.has(row.userSeq) && row.usage) covered.set(row.seq == null ? Symbol() : 'row-' + row.seq, row.usage);
    }
    // Legacy responses have no engine/model binding for the latest sample.
    setComposerMetrics({ sessionStats, speedStats: metrics.speedStats, context: metrics.context });
    for (const [key, request] of covered) usageRequests.set(key, request);
    renderComposerMetrics();
  }

  function nearBottom() {
    if (replayingLiveSnapshot) return true;
    return chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 140;
  }
  function scrollToLatest() {
    const seq = sessionOpenSeq;
    const scrollIntent = userScrollIntentUntil;
    followRunOutput = true;
    chatScroll.scrollTop = chatScroll.scrollHeight;
    rememberChatScroll();
    if (followScrollFrame !== null) cancelAnimationFrame(followScrollFrame);
    followScrollFrame = requestAnimationFrame(() => {
      followScrollFrame = null;
      if (seq !== sessionOpenSeq || userScrollActive || scrollIntent !== userScrollIntentUntil) return;
      if (followRunOutput) { chatScroll.scrollTop = chatScroll.scrollHeight; rememberChatScroll(); }
    });
  }
  function scheduleScrollToLatest() {
    if (followScrollFrame !== null) return;
    const seq = sessionOpenSeq, scrollIntent = userScrollIntentUntil;
    followScrollFrame = requestAnimationFrame(() => {
      followScrollFrame = null;
      if (seq !== sessionOpenSeq || userScrollActive || scrollIntent !== userScrollIntentUntil || !followRunOutput) return;
      scrollToLatest();
    });
  }
  function maybeScroll(was) {
    if (!replayingLiveSnapshot && followRunOutput && !userScrollActive && (was || running)) scheduleScrollToLatest();
  }
  let chatResizeFrame = null;
  let chatResizeBottom = false;
  new ResizeObserver(() => {
    // History media can finish loading after the reply and entry scroll have
    // settled. A card can also change its own height while the user reads an
    // earlier message. Only preserve bottom pinning when the pane was already
    // there before the resize; otherwise the layout change must not move the
    // reader.
    const distance = lastChatScrollHeight - lastChatScrollTop - (lastChatClientHeight || chatScroll.clientHeight);
    chatResizeBottom ||= distance >= 0 && distance < 2;
    if (chatResizeFrame !== null) return;
    chatResizeFrame = requestAnimationFrame(() => {
      chatResizeFrame = null;
      const wasAtBottom = chatResizeBottom;
      chatResizeBottom = false;
      if (!replayingLiveSnapshot && followRunOutput && !userScrollActive && wasAtBottom) scrollToLatest();
    });
  }).observe(chat);

  function clearEmpty() {
    const e = chat.querySelector('.empty-state');
    if (e) e.remove();
  }

  // ---------- popovers ----------
  function closePops() {
    window.CamelliaActionMenu.dismissContextMenu();
    for (const p of openPops) {
      const onClose = p.camelliaOnClose;
      p.camelliaOnClose = null;
      p.camelliaAnchor?.setAttribute('aria-expanded', 'false');
      p.remove();
      onClose?.();
    }
    openPops = [];
    $('modelPill').classList.remove('open');
    $('attachBtn').setAttribute('aria-expanded', 'false');
  }
  document.addEventListener('camellia:context-menu-opening', closePops);
  document.addEventListener('mousedown', (e) => {
    if (!openPops.length) return;
    if (openPops.some((p) => p.contains(e.target) || p.dataset.dismissOnMousedown === 'false'
      || $('modelPill').contains(e.target) || $('attachBtn').contains(e.target))) return;
    closePops();
  });

  function clampPopPosition(pop, preferTop, alignRightOf) {
    const w = pop.offsetWidth;
    const h = pop.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let top = preferTop;
    // Keep the whole popover on screen: prefer the requested anchor, then clamp.
    if (top + h > vh - 8) top = Math.max(8, vh - h - 8);
    if (top < 8) top = 8;
    pop.style.top = top + 'px';
    if (alignRightOf != null) {
      pop.style.left = Math.max(8, Math.min(alignRightOf - w, vw - w - 8)) + 'px';
    }
  }

  function showPop(anchorRect, build, width) {
    const pop = document.createElement('div');
    pop.className = 'dsh-pop';
    pop.style.visibility = 'hidden';
    if (width) pop.style.width = width + 'px';
    build(pop);
    document.body.appendChild(pop);
    const h = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(anchorRect.right - pop.offsetWidth, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    clampPopPosition(pop, anchorRect.top - h - 8, null);
    pop.style.visibility = '';
    openPops.push(pop);
    return pop;
  }

  function modelLabel(id, connection = currentConnection) {
    const subscription = supportsAccounts() && connection === 'subscription';
    const m = (subscription && accountModels.find((x) => x.id === id))
      || (!subscription && routeModels.includes(id) && { label: routeModelLabel(id) })
      || MODELS.find((x) => x.id === id) || accountModels.find((x) => x.id === id);
    return id ? (m?.label || m?.name || m?.displayName || id) : window.CamelliaI18n.t(m?.label || "Default model");
  }
  function levelLabel(id) {
    const l = LEVELS.find((x) => x.id === id);
    return l ? l.label : 'Default';
  }
  window.addEventListener('camellia:language', () => {
    renderModelPill();
    renderComposerMetrics();
    updateCtxRing();
    renderMessageQueue();
    if (!context.sessionId) $('headerTitle').textContent = window.CamelliaI18n.t('New session');
  });
  function renderModelPill() {
    $('modelPillName').textContent = modelLabel(currentModel);
    $('modelPillLevel').textContent = currentLevel ? levelLabel(currentLevel) : '';
    renderFastMode();
  }
  function currentFastTier() {
    return harnessId === 'codex' && accountSubscription()
      ? window.CamelliaCodexSpeed.fastTier(accountModels.find(model => model.id === currentModel)) : null;
  }
  function renderFastMode() {
    const button = $('fastModeToggle'), tier = currentFastTier();
    button.hidden = !tier;
    button.setAttribute('aria-pressed', String(Boolean(tier && currentFastMode)));
    button.disabled = savingFastMode || loadingSession || switchingEngine || sending || handoffForCurrentSession();
    const label = currentFastMode ? 'Fast mode on · Uses more subscription allowance' : 'Enable Fast mode · Uses more subscription allowance';
    button.title = window.CamelliaI18n.t(label) + (tier?.description ? '\n' + window.CamelliaI18n.t(tier.description) : '');
  }
  $('fastModeToggle').addEventListener('click', async () => {
    if (!currentFastTier() || savingFastMode) return;
    const fastMode = !currentFastMode;
    const message = fastMode ? 'Fast mode enabled (applies to the next message)' : 'Fast mode disabled (applies to the next message)';
    closePops();
    if (!context.sessionId) {
      currentFastMode = fastMode;
      writeUi('draft:' + draftKey(), { ...readUi('draft:' + draftKey()), codexFastMode: fastMode });
      renderFastMode(); setStatus(message); return;
    }
    savingFastMode = true; renderFastMode();
    try { await persistSettings({ fastMode }, message); }
    finally { savingFastMode = false; renderFastMode(); }
  });
  async function switchToDefaultModel() {
    const sessionId = context.sessionId, engine = harnessId, openSeq = sessionOpenSeq;
    const current = () => sessionId === context.sessionId && engine === harnessId && openSeq === sessionOpenSeq;
    try {
      const settings = await window.dshDesktop.workbenchSettings();
      if (!current()) return;
      if (!settings.ok) throw new Error(settings.error);
      hiddenSubscriptionModels = settings.hiddenSubscriptionModels || {};
      const configured = settings.quickSwitchModels?.[harnessId];
      if (!configured) {
        setStatus('Choose a quick-switch default model in Settings → Model Settings.');
        return;
      }
      // A default saved before the Google catalog was grouped names a concrete
      // effort row; the family that now owns it is the selectable target.
      const target = googleSubscription() && accountFamily(configured)?.id || configured;
      const sections = modelSections();
      const preferredConnection = settings.quickSwitchConnections?.[harnessId]
        || (sections.some(section => section.connection === 'subscription' && section.options.some(model => model.id === target)) ? 'subscription' : undefined);
      if (target !== currentModel || preferredConnection && preferredConnection !== currentConnection) {
        const available = sections.some(section => (!preferredConnection || (section.connection || 'api') === preferredConnection) && section.options.some(model => model.id === target));
        if (!available) {
          setStatus('The quick-switch default model is unavailable. Update it in Settings → Model Settings.');
          return;
        }
        // Save the configured pair together. A connection refresh after the
        // model save must not race a separate reasoning-level save.
        await persistModel(target, settings.quickSwitchLevels?.[harnessId] || '', preferredConnection);
        return;
      }
      if (current()) await applyQuickSwitchLevel(settings);
    } catch (error) { setStatus('Could not load settings: ' + error.message); }
  }

  // The quick-switch default pairs a model with a reasoning level. The level is
  // applied only when this model actually offers it, so a stale preference
  // never sends an unsupported effort to the engine.
  async function applyQuickSwitchLevel(settings) {
    const level = settings.quickSwitchLevels?.[harnessId] || '';
    if (!level || level === currentLevel) return;
    if (!LEVELS.some(option => option.id === level)) return;
    await persistLevel(level);
  }

  async function persistSettings(patch, message) {
    // Model choices (including their connection), reasoning and speed changes
    // apply to the next message and may be saved while the current turn runs.
    // Everything else needs the conversation to be idle.
    const deferred = patch.model !== undefined || patch.thinkingBudget !== undefined || patch.fastMode !== undefined;
    if (conversationBusy() && !deferred) return;
    const sessionId = context.sessionId, engine = harnessId, openSeq = sessionOpenSeq;
    try {
      const result = await chatApi.saveSettings({ ...patch, sessionId: context.sessionId });
      if (!result.ok) throw new Error(result.error);
      if (sessionId !== context.sessionId || engine !== harnessId || openSeq !== sessionOpenSeq) return;
      if (patch.model !== undefined) LEVELS.splice(1);
      applySessionSettings(result.settings);
      updateCtxRing();
      applyApiLevels();
      setStatus(message);
    } catch (error) {
      $('selPermission').value = currentPermission;
      setStatus("Could not save settings: " + error.message);
    }
  }
  function persistModel(model, quickLevel = '', selectedConnection) {
    // Menu choices and quick-switch defaults carry their connection, including
    // IDs offered by both sources. ID-only callers retain the active connection
    // unless only the other source offers the model.
    let connection;
    const canSwitch = supportsAccounts() && model;
    if (canSwitch) {
      const accountOffersModel = visibleAccountModels().some(item => item.id === model);
      const inCurrent = accountSubscription() ? accountOffersModel : routeModels.includes(model);
      const inOther = accountSubscription() ? routeModels.includes(model) : accountOffersModel;
      const selectedAvailable = selectedConnection === 'subscription' ? accountOffersModel
        : selectedConnection === 'api' && routeModels.includes(model);
      if (selectedAvailable && selectedConnection !== currentConnection) connection = selectedConnection;
      else if (!inCurrent && inOther) connection = accountSubscription() ? 'api' : 'subscription';
    }
    const targetConnection = connection || currentConnection;
    const supportedLevels = targetConnection === 'subscription' && supportsAccounts()
      ? (accountModels.find(item => item.id === model)?.supportedReasoningEfforts || [])
        .map(item => item.reasoningEffort || item).filter(id => typeof id === 'string')
      : window.CamelliaModelLevels.levelsFor(model, routeModelCatalog);
    // An explicitly configured quick-switch level wins when the new model
    // offers it. Otherwise a model switch keeps the current level whenever the
    // new model supports it; only an unsupported level falls back to Default.
    const selectedLevel = quickLevel && supportedLevels.includes(quickLevel) ? quickLevel
      : currentLevel && supportedLevels.includes(currentLevel) ? currentLevel : '';
    const levelChanged = selectedLevel ? selectedLevel !== currentLevel
      : !googleSubscription() && Boolean(currentLevel);
    // Google base models own their reasoning timeline, so a model change keeps
    // the saved effort (the engine falls back to the family default if unset).
    return persistSettings({ model, ...(connection ? { connection } : {}),
      ...(selectedLevel ? { thinkingBudget: selectedLevel }
        : !googleSubscription() ? { thinkingBudget: '' } : {}) },
      window.CamelliaI18n.t(levelChanged ? 'Model and reasoning level changed: {0} (applies to the next message)'
        : 'Model changed: {0} (applies to the next message)').replace('{0}', modelLabel(model, targetConnection)))
      .then(() => { if (connection) void loadSettings(); });
  }
  function persistLevel(level) {
    return persistSettings({ thinkingBudget: level }, "Reasoning level changed: " + levelLabel(level) + " (applies to the next message)");
  }

  function chevRight() {
    return '<svg class="pop-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>';
  }
  function checkMark() {
    return '<svg class="pop-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
  }

  function openSubMenu(rowEl, sections, currentId, onPick, manageModels = false) {
    // Remove existing sibling submenus first (keep the root menu).
    const root = openPops[0];
    for (const p of openPops.slice(1)) p.remove();
    openPops = openPops.slice(0, 1);
    const rowRect = rowEl.getBoundingClientRect();
    const sub = document.createElement('div');
    sub.className = 'dsh-pop';
    sub.style.minWidth = '220px';
    for (const section of sections) {
      if (section.title) {
        const g = document.createElement('div');
        g.className = 'pop-group'; g.dataset.i18n = '';
        g.textContent = section.title;
        sub.appendChild(g);
      }
      for (const o of section.options) {
        const el = document.createElement('div');
        const selected = o.id === currentId && (!section.connection || section.connection === currentConnection);
        el.className = 'pop-opt' + (selected ? ' current' : '');
        el.innerHTML = '<span class="pop-label"></span><span class="pop-marks">' + checkMark() + '</span>';
        el.querySelector('.pop-label').textContent = o.label;
        if (section.options === LEVELS || !o.id) el.querySelector('.pop-label').dataset.i18n = '';
        el.addEventListener('click', () => { void onPick(o.id, section.connection); closePops(); });
        if (o.id) el.dataset.modelId = o.id;
        if (section.connection) el.dataset.connection = section.connection;
        sub.appendChild(el);
      }
    }
    if (!sections.some(section => section.options.length)) {
      const empty = document.createElement('div'); empty.className = 'pop-group'; empty.dataset.i18n = '';
      empty.textContent = window.CamelliaI18n.t('No visible models'); sub.appendChild(empty);
    }
    if (manageModels) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'pop-manage';
      button.textContent = window.CamelliaI18n.t('Manage subscription models');
      button.addEventListener('click', () => {
        closePops(); void window.dshDesktop.openSettingsWindow({ page: 'subscriptions', engine: harnessId });
      });
      sub.appendChild(button);
    }
    document.body.appendChild(sub);
    sub.style.visibility = 'hidden';
    const rootRect = root.getBoundingClientRect();
    sub.style.left = Math.max(8, rootRect.left - sub.offsetWidth - 8) + 'px';
    clampPopPosition(sub, rowRect.top - 6, null);
    sub.style.visibility = '';
    openPops.push(sub);
  }

  function routeModelLabel(id) {
    return routeModelCatalog.modelProfiles?.[id]?.name || id;
  }
  function modelSections() {
    // Engines with subscriptions list account and API models together, so the
    // composer itself chooses the connection; a session cannot switch engines.
    if (!supportsAccounts()) return [{ title: 'Model · Same-model failover', options: MODELS }];
    const bound = antigravityConnectionBound();
    // API routes remain selectable even when the saved connection is a
    // subscription with no usable account catalog (including a fresh install).
    if (!accountModels.length && !(googleSubscription() && bound) && routeModels.length) return [{
      title: 'Model · Same-model failover', connection: 'api',
      options: accountSubscription() ? routeModels.map(id => ({ id, label: routeModelLabel(id) })) : MODELS,
    }];
    // With no account or API routes there is only the setup/saved-model list.
    if (!accountModels.length) return [{ title: 'Model · Same-model failover', options: MODELS }];
    const account = { title: 'Model · ' + accountName() + ' account', connection: 'subscription', options: visibleAccountModels().map(model => ({ id: model.id, label: model.name || model.displayName || model.id })) };
    const api = { title: 'Model · Shared API routes', connection: 'api', options: routeModels.map(id => ({ id, label: routeModelLabel(id) })) };
    // An existing Antigravity conversation keeps the runtime that created it
    // (Google CLI or API SDK); a new draft may choose either connection.
    if (bound) return [googleSubscription() ? account : api].filter(section => section.options.length);
    const sections = accountSubscription() ? [account, api] : [api, account];
    // Connection is part of a choice's identity: an API route must not hide
    // the same model offered by the signed-in account.
    return sections.filter(section => section.options.length);
  }

  function openModelMenu() {
    if (openPops.length) { closePops(); return; }
    $('modelPill').classList.add('open');
    const rect = $('modelPill').getBoundingClientRect();
    showPop(rect, (pop) => {
      const rowModel = document.createElement('div');
      rowModel.className = 'pop-row';
      rowModel.innerHTML = "<span data-i18n>Model</span><span class=\"pop-row-value\"></span>" + chevRight();
      rowModel.querySelector('.pop-row-value').textContent = modelLabel(currentModel);
      rowModel.addEventListener('click', () => {
        openSubMenu(rowModel, modelSections(), currentModel,
          (model, connection) => persistModel(model, '', connection), supportsAccounts());
      });
      const rowLevel = document.createElement('div');
      rowLevel.className = 'pop-row';
      rowLevel.innerHTML = "<span data-i18n>Reasoning level</span><span class=\"pop-row-value\"></span>" + chevRight();
      rowLevel.querySelector('.pop-row-value').dataset.i18n = '';
      rowLevel.querySelector('.pop-row-value').textContent = levelLabel(currentLevel);
      rowLevel.addEventListener('click', () => {
        openSubMenu(rowLevel, [{ title: '', options: LEVELS }], currentLevel, persistLevel);
      });
      pop.appendChild(rowModel);
      if (LEVELS.length > 1) pop.appendChild(rowLevel);
    }, 260);
  }

  // A single click opens the model/reasoning menu; a double-click selects
  // the default configured in General settings. Waiting briefly before
  // opening the menu is what tells the two gestures apart, so the menu still
  // owns the plain click (listing models and reasoning levels).
  let modelClickTimer = null;
  $('modelPill').addEventListener('click', () => {
    // An open menu closes on the next click straight away. Deferring the close
    // behind the double-click window leaves a pending timer that swallows the
    // following click, so the menu closes instead of reopening.
    if (openPops.length) { clearTimeout(modelClickTimer); modelClickTimer = null; closePops(); return; }
    if (modelClickTimer) return; // second click of a double-click
    modelClickTimer = setTimeout(() => { modelClickTimer = null; openModelMenu(); }, 220);
  });
  $('modelPill').addEventListener('dblclick', () => {
    clearTimeout(modelClickTimer); modelClickTimer = null;
    if (openPops.length) closePops();
    void switchToDefaultModel();
  });

  // ---------- attachments ----------
  const { isImagePath } = window.CamelliaChatControls;
  const { isVideoPath } = window.CamelliaChatControls;

  const fileViewer = $('fileViewer');
  const fileViewerResize = $('fileViewerResize');
  let preferredPreviewWidth = readUi('preview-width'), preferredGitWidth = readUi('git-width');
  if (!Number.isFinite(preferredPreviewWidth) || preferredPreviewWidth <= 0) preferredPreviewWidth = null;
  if (!Number.isFinite(preferredGitWidth) || preferredGitWidth <= 0) preferredGitWidth = null;
  let previewDrag = null;
  function previewWidthBounds() {
    const available = window.innerWidth - document.querySelector('.sidebar').getBoundingClientRect().width;
    const max = window.innerWidth <= 800 ? Math.max(1, window.innerWidth - 32) : Math.max(300, available - 320);
    return { min: Math.min(300, max), max };
  }
  function updatePreviewWidth(width) {
    const gitMode = fileViewer.dataset.mode === 'git';
    if (width === undefined) width = gitMode ? preferredGitWidth : preferredPreviewWidth;
    const { min, max } = previewWidthBounds();
    if (width === null) {
      width = window.innerWidth <= 800 ? Math.min(window.innerWidth * .88, gitMode ? 680 : 520)
        : window.innerWidth <= 1050 ? Math.min(window.innerWidth * (gitMode ? .58 : .46), gitMode ? 620 : 500)
        : Math.max(gitMode ? 460 : 340, Math.min(window.innerWidth * (gitMode ? .52 : .34), gitMode ? 780 : 560));
    }
    const clamped = Math.round(Math.max(min, Math.min(max, width)));
    const workspace = fileViewer.closest('.project-browser-panel');
    workspace?.style.setProperty('--file-viewer-width', clamped + 'px');
    fileViewer.style.setProperty('--file-viewer-width', clamped + 'px');
    fileViewerResize.setAttribute('aria-valuemin', min);
    fileViewerResize.setAttribute('aria-valuemax', max);
    fileViewerResize.setAttribute('aria-valuenow', clamped);
    return clamped;
  }
  function savePreviewWidth() {
    try {
      localStorage.setItem(uiPrefix + 'preview-width', JSON.stringify(preferredPreviewWidth));
      localStorage.setItem(uiPrefix + 'git-width', JSON.stringify(preferredGitWidth));
    } catch {}
  }
  function finishPreviewResize() {
    if (!previewDrag) return;
    const pointerId = previewDrag.pointerId;
    previewDrag = null;
    document.body.classList.remove('resizing-file-viewer');
    if (fileViewerResize.hasPointerCapture(pointerId)) fileViewerResize.releasePointerCapture(pointerId);
    savePreviewWidth();
  }
  fileViewerResize.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || previewDrag) return;
    event.preventDefault();
    previewDrag = { pointerId: event.pointerId, x: event.clientX, width: (fileViewer.closest('.project-browser-panel') || fileViewer).getBoundingClientRect().width };
    fileViewerResize.setPointerCapture(event.pointerId);
    fileViewerResize.focus();
    document.body.classList.add('resizing-file-viewer');
  });
  fileViewerResize.addEventListener('pointermove', event => {
    if (!previewDrag || event.pointerId !== previewDrag.pointerId) return;
    const width = updatePreviewWidth(previewDrag.width + previewDrag.x - event.clientX);
    if (fileViewer.dataset.mode === 'git') preferredGitWidth = width; else preferredPreviewWidth = width;
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    fileViewerResize.addEventListener(name, finishPreviewResize);
  }
  fileViewerResize.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const { min, max } = previewWidthBounds();
    const step = event.shiftKey ? 50 : 10;
    const width = event.key === 'Home' ? min : event.key === 'End' ? max
      : (fileViewer.closest('.project-browser-panel') || fileViewer).getBoundingClientRect().width + (event.key === 'ArrowLeft' ? step : -step);
    const resized = updatePreviewWidth(width);
    if (fileViewer.dataset.mode === 'git') preferredGitWidth = resized; else preferredPreviewWidth = resized;
    savePreviewWidth();
  });
  window.addEventListener('blur', finishPreviewResize);
  const sidebarElement = $('sidebar');
  const sidebarResize = $('sidebarResize');
  let preferredSidebarWidth = readUi('sidebar-width');
  if (!Number.isFinite(preferredSidebarWidth) || preferredSidebarWidth <= 0) preferredSidebarWidth = null;
  let sidebarDrag = null;
  function sidebarWidthBounds() {
    const reserved = window.innerWidth > 800 ? 540 : 320;
    return { min: 210, max: Math.max(210, Math.min(520, window.innerWidth - reserved)) };
  }
  function updateSidebarWidth(width = preferredSidebarWidth) {
    const { min, max } = sidebarWidthBounds();
    if (width === null) width = window.innerWidth <= 800 ? 210 : 260;
    const clamped = Math.round(Math.max(min, Math.min(max, width)));
    sidebarElement.style.setProperty('--sidebar-width', clamped + 'px');
    sidebarResize.setAttribute('aria-valuemin', min);
    sidebarResize.setAttribute('aria-valuemax', max);
    sidebarResize.setAttribute('aria-valuenow', clamped);
    updatePreviewWidth();
    return clamped;
  }
  function saveSidebarWidth() {
    try { localStorage.setItem(uiPrefix + 'sidebar-width', JSON.stringify(preferredSidebarWidth)); } catch {}
  }
  function finishSidebarResize() {
    if (!sidebarDrag) return;
    const pointerId = sidebarDrag.pointerId;
    sidebarDrag = null;
    document.body.classList.remove('resizing-sidebar');
    if (sidebarResize.hasPointerCapture(pointerId)) sidebarResize.releasePointerCapture(pointerId);
    saveSidebarWidth();
  }
  sidebarResize.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !event.isPrimary || sidebarDrag || previewDrag) return;
    event.preventDefault();
    sidebarDrag = { pointerId: event.pointerId, x: event.clientX, width: sidebarElement.getBoundingClientRect().width };
    sidebarResize.setPointerCapture(event.pointerId);
    sidebarResize.focus();
    document.body.classList.add('resizing-sidebar');
  });
  sidebarResize.addEventListener('pointermove', event => {
    if (!sidebarDrag || event.pointerId !== sidebarDrag.pointerId) return;
    preferredSidebarWidth = updateSidebarWidth(sidebarDrag.width + event.clientX - sidebarDrag.x);
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    sidebarResize.addEventListener(name, finishSidebarResize);
  }
  sidebarResize.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const { min, max } = sidebarWidthBounds();
    const step = event.shiftKey ? 50 : 10;
    const width = event.key === 'Home' ? min : event.key === 'End' ? max
      : sidebarElement.getBoundingClientRect().width + (event.key === 'ArrowRight' ? step : -step);
    preferredSidebarWidth = updateSidebarWidth(width);
    saveSidebarWidth();
  });
  window.addEventListener('blur', finishSidebarResize);
  window.addEventListener('resize', () => { finishSidebarResize(); finishPreviewResize(); updateSidebarWidth(); });
  updateSidebarWidth();

  // The middle conversation column width is a saved preference
  // (Settings → General). "Full" removes the cap instead of naming a pixel
  // value so it keeps tracking the window on every screen size.
  const CHAT_CONTENT_WIDTHS = { standard: '768px', wide: '1080px', full: 'none' };
  function applyChatContentWidth(value) {
    const mode = Object.hasOwn(CHAT_CONTENT_WIDTHS, value) ? value : 'standard';
    document.documentElement.dataset.chatContentWidth = mode;
    document.documentElement.style.setProperty('--composer-width', CHAT_CONTENT_WIDTHS.wide);
    document.documentElement.style.setProperty('--content-width', CHAT_CONTENT_WIDTHS[mode]);
    writeUi('content-width', mode);
    conversationNavigator?.refresh();
  }
  function applyAdvancedAnimations(value) {
    document.documentElement.dataset.advancedAnimations = value === false ? 'off' : 'on';
  }
  let showConversationNavigator = readUi('conversation-navigator') !== false;
  let conversationNavigator = null;
  function applyConversationNavigator(value) {
    showConversationNavigator = value !== false;
    writeUi('conversation-navigator', showConversationNavigator);
    conversationNavigator?.setEnabled(showConversationNavigator);
  }
  window.dshDesktop.onChatContentWidthChanged?.(applyChatContentWidth);
  window.dshDesktop.onAdvancedAnimationsChanged?.(applyAdvancedAnimations);
  window.dshDesktop.onConversationNavigatorChanged?.(applyConversationNavigator);
  // Paint the cached width first so the column never flashes at the default
  // when this window opens; the saved preference confirms or corrects it.
  const cachedContentWidth = readUi('content-width');
  if (CHAT_CONTENT_WIDTHS[cachedContentWidth]) applyChatContentWidth(cachedContentWidth);
  void window.dshDesktop.workbenchSettings().then(settings => {
    if (settings?.ok) {
      applyChatContentWidth(settings.chatContentWidth);
      applyAdvancedAnimations(settings.advancedAnimations);
      applyConversationNavigator(settings.showConversationNavigator);
    }
  }).catch(() => {});
  let gitUI = null;
  const { openFilePreview: openFilePreviewInPanel, closeFilePreview: closeFilePreviewInPanel, cancelPreview, openPreviewExternally, revealFile, revealLabel, formatFileSize, attachmentDragType } = window.CamelliaFilePreview.create({ fileViewer, inputCard, mdRender, setStatus, finishPreviewResize,
    onCloseRequest: (...args) => projectBrowser.closeActiveFile(...args),
    beforeOpen: () => { gitUI?.markClosed(); fileViewer.dataset.mode = 'preview'; updatePreviewWidth(); }, onClose: () => gitUI?.markClosed() });
  function openFilePreview(filePath, location = {}) {
    return projectBrowser.openFile(filePath, location);
  }
  function closeFilePreview(...args) {
    return projectBrowser.closeActiveFile(...args);
  }

  let pendingImagePastes = [];
  const removedHandoffs = new Set();
  function acceptClipboardFiles(files, report = setStatus) {
    if (chatProfile.supportsImages !== false || !files.some(file => file.isImage || isImagePath(file.path))) return true;
    report('Antigravity currently supports text and code attachments. Use Claude or Kimi for images.');
    return false;
  }
  const composerEditor = window.CamelliaAttachmentEditor.create(input, {
    inlineOnly: true,
    acceptFiles: acceptClipboardFiles,
    setFiles(next) {
      attachments = next;
      for (const file of next) removedHandoffs.delete(file.path);
    },
    files: () => attachments,
    preview: path => void openFilePreview(path),
    removeComposerAttachments,
    restoreFiles(files) {
      for (const file of files) removedHandoffs.delete(file.path);
      attachments = files;
      renderAttachments({ preserve: true });
    },
  });

  function removeComposerAttachments(numbers, removeText = false, record = true) {
    const indexes = [...new Set(numbers.map(Number))].map(number => number - 1)
      .filter(index => index >= 0 && index < attachments.length);
    if (!indexes.length) return;
    if (record) composerEditor.remember(true);
    const removed = indexes.map(index => attachments[index]);
    const next = attachments.filter((_, index) => !indexes.includes(index));
    const rebase = text => attachmentReferences.rebase(text, attachments, next);
    const before = input.value;
    input.value = removeText ? '' : rebase(before);
    const caret = removeText ? 0 : Math.min(String(before).length, input.value.length);
    input.setSelectionRange(caret, caret);
    attachments = next.map((file, i) => ({ ...file, attachmentNumber: i + 1 }));
    for (const file of removed) if (file.kind === 'conversation') removedHandoffs.add(file.path);
    renderAttachments({ preserve: true });
    composerEditor.focus(caret, caret);
  }

  // Every attachment a user adds should also become an editable label at the
  // caret. Keeping it only in the collapsed list made drag/drop and the file
  // picker behave differently from a pasted image.
  function clipboardFilePaths(files) {
    return Promise.all(files.map(async file => {
      let filePath = file.path || '';
      try { filePath = window.dshDesktop.attachmentPath(file) || filePath; }
      catch (_error) { /* clipboard files may not have a filesystem path */ }
      if (filePath) return filePath;
      const bytes = new Uint8Array(await file.arrayBuffer());
      let result;
      if (file.type.startsWith('image/')) result = await window.dshDesktop.saveClipboardImage({ type: file.type, bytes });
      if (!result?.ok) result = await window.dshDesktop.saveClipboardFile({ name: file.name, type: file.type, bytes });
      if (!result.ok) throw new Error(result.error);
      return result.attachment.path;
    }));
  }

  function clipboardFiles(event) {
    const data = event.clipboardData;
    if (!data) return [];
    const items = Array.from(data.items || [])
      .filter(item => item.kind === 'file')
      .map(item => item.getAsFile())
      .filter(Boolean);
    return [...new Set(items.length ? items : Array.from(data.files || []))];
  }

  // Dropped files resolve to native paths; an in-memory drop falls back to the
  // same bounded clipboard-file store so every format follows one attachment
  // path regardless of whether it arrived as a paste or a drag.
  async function droppedAttachmentPaths(dataTransfer) {
    const paths = [];
    const previewPath = dataTransfer?.getData(attachmentDragType);
    if (previewPath) paths.push(previewPath);
    const files = Array.from(dataTransfer?.files || []);
    if (!files.length) return paths;
    const resolved = await Promise.all(files.map(async file => {
      let filePath = file.path || '';
      try { filePath = window.dshDesktop.attachmentPath(file) || filePath; }
      catch (_error) { /* dropped bytes may not have a filesystem path */ }
      if (filePath) return filePath;
      const bytes = new Uint8Array(await file.arrayBuffer());
      let result;
      if (file.type.startsWith('image/')) result = await window.dshDesktop.saveClipboardImage({ type: file.type, bytes });
      if (!result?.ok) result = await window.dshDesktop.saveClipboardFile({ name: file.name, type: file.type, bytes });
      if (!result.ok) throw new Error(result.error);
      return result.attachment.path;
    }));
    return paths.concat(resolved);
  }

  function addAttachments(paths, { inline = true, slot } = {}) {
    if (!Array.isArray(paths)) paths = paths ? [paths] : [];
    // The picker opens above a textarea that loses focus. Capture the user's
    // caret before the native file dialog can move the document selection.
    const insertSlot = slot || composerEditor.selection();
    let unsupportedImage = false;
    const added = [];
    const next = attachments.slice();
    for (const p of paths) {
      if (!p) continue;
      if (chatProfile.supportsImages === false && isImagePath(p)) { unsupportedImage = true; continue; }
      let file = next.find(a => a.path === p);
      if (!file) {
        file = { path: p, name: String(p).split(/[\\/]/).pop(), isImage: isImagePath(p), isVideo: isVideoPath(p),
          attachmentNumber: next.length + 1, attachmentId: crypto.randomUUID() };
        next.push(file);
      }
      if (!added.includes(file)) added.push(file);
    }
    if (added.length && (inline || next.length !== attachments.length)) {
      composerEditor.remember();
      attachments = next;
      if (inline) {
        const text = added.map(file => attachmentReferences.promptReference(file.attachmentNumber)).join('');
        composerEditor.insert(text, insertSlot, false);
      }
      renderAttachments({ preserve: true });
    }
    if (unsupportedImage) setStatus('Antigravity currently supports text and code attachments. Use Claude or Kimi for images.');
  }

  function renderAttachments({ preserve = false } = {}) {
    if (!preserve) {
      pendingImagePastes = [];
      composerEditor.reset();
      for (const path of removedHandoffs) {
        if (window.CamelliaAttachmentEditor.clipboardContains(path)) continue;
        if (!attachments.some(a => a.path === path)) void window.dshDesktop.conversationCommand({ engine: harnessId,
          action: 'discard-conversation-attachment', payload: { path } }).catch(error => setStatus(error.message));
      }
      removedHandoffs.clear();
    }
    // A restored pre-upgrade draft can have gaps. Resolve its old numbers
    // before compacting and never mutate files owned by a queue or transcript.
    const items = attachmentReferences.numbered(attachments);
    if (items.some(({ number }, index) => number !== index + 1)) {
      input.value = attachmentReferences.rebase(input.value, attachments, attachments);
    }
    const ids = new Set();
    attachments = items.map(({ file }, index) => {
      const attachmentId = file.attachmentId && !ids.has(file.attachmentId) ? file.attachmentId : crypto.randomUUID();
      ids.add(attachmentId);
      return { ...file, attachmentId, attachmentNumber: index + 1 };
    });
    composerEditor.sync(true);
    autoResize(); saveDraft(); updateSendEnabled();
  }

  function queuedRows() {
    const local = messageQueue.map((message, index) => ({
      message, local: true, source: 'desktop', at: Number(message.at) || 0,
      order: Number(message.at) || 0, index,
    }));
    const unified = remoteMessageQueue.map((message, index) => ({
      message, local: false, source: message.source === 'desktop' ? 'desktop' : 'mobile',
      at: Number(message.at) || 0, order: Number(message.order) || Number(message.at) || 0, index,
    }));
    return [...local, ...unified].sort((first, second) =>
      first.order - second.order || first.at - second.at || first.index - second.index);
  }

  let renderedQueueKey = '', messageQueueCollapsed = false;
  function renderMessageQueue() {
    const container = $('messageQueue');
    const list = $('messageQueueList');
    const toggle = $('messageQueueToggle');
    const t = window.CamelliaI18n.t;
    const rows = queuedRows();
    const key = JSON.stringify([messageQueue, remoteMessageQueue, messageQueuePaused, messageQueueCollapsed,
      sending, drainingQueue, loadingSession, switchingEngine, Boolean(editingMessage),
      Boolean(pendingConversationSend()), goalUI.isDraft(), handoffSessions.has(context.sessionId),
      running, currentRunId, goalUI.waitingId?.(), window.CamelliaI18n.language]);
    if (key === renderedQueueKey) return;
    renderedQueueKey = key;
    container.hidden = rows.length === 0;
    list.hidden = messageQueueCollapsed;
    $('messageQueueSummary').textContent = t(rows.length === 1 ? '{0} queued task' : '{0} queued tasks')
      .replace('{0}', String(rows.length));
    toggle.title = t(messageQueueCollapsed ? 'Expand queue' : 'Collapse queue');
    toggle.setAttribute('aria-label', toggle.title);
    toggle.setAttribute('aria-expanded', String(!messageQueueCollapsed));
    toggle.onclick = () => {
      messageQueueCollapsed = !messageQueueCollapsed;
      renderMessageQueue();
    };
    list.replaceChildren(...rows.map(({ message, local, source }, index) => {
      const row = document.createElement('div');
      row.className = 'queue-item';
      row.dataset.source = source;
      const label = document.createElement('span');
      label.className = 'queue-index';
      label.textContent = t(source === 'mobile' ? 'Mobile queued' : local ? 'Queued' : 'Computer queued') + ' ' + (index + 1);
      const text = document.createElement('span');
      text.className = 'queue-text';
      const attachments = Array.isArray(message.attachments) ? message.attachments : [];
      const content = message.displayText || message.text || attachments.map(item => item.name).join(', ');
      text.textContent = content;
      text.title = message.error || content;
      window.CamelliaTooltip?.bind(text, () => message.error || (text.scrollWidth > text.clientWidth ? content : ''));
      row.append(label, text);

      if (!local && message.state && (source === 'mobile' || message.state !== 'queued')) {
        const state = document.createElement('span');
        state.className = 'queue-index';
        state.textContent = t(message.state === 'editing' ? 'Editing…' : message.state === 'starting' ? 'Sending…'
          : message.state === 'queued' ? 'Queued' : 'Paused');
        row.append(state);
      }

      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'queue-edit';
      edit.title = t(local ? 'Return to editor' : 'Edit queued message');
      edit.setAttribute('aria-label', edit.title);
      edit.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m14 5 5 5M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15z"/></svg>';
      edit.disabled = sending || drainingQueue || loadingSession || switchingEngine || Boolean(editingMessage)
        || Boolean(pendingConversationSend()) || goalUI.isDraft() || handoffSessions.has(context.sessionId)
        || ['starting', 'editing'].includes(message.state);
      edit.addEventListener('click', () => {
        if (local) editQueuedMessage(message);
        else void editUnifiedQueuedMessage(message);
      });
      const steer = document.createElement('button');
      steer.type = 'button'; steer.className = 'queue-steer';
      steer.title = window.CamelliaI18n.t('Send instruction now');
      steer.setAttribute('aria-label', steer.title);
      steer.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M4 4h16M12 20V9m-5 5 5-5 5 5"/></svg>';
      steer.disabled = !canSteerQueuedMessage() || ['starting', 'editing'].includes(message.state);
      steer.addEventListener('click', () => void steerQueuedMessage(message, { local }));
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'queue-remove'; remove.title = t('Remove from queue');
      remove.setAttribute('aria-label', remove.title); remove.textContent = '✕';
      remove.disabled = sending || drainingQueue || ['starting', 'editing'].includes(message.state);
      remove.addEventListener('click', () => {
        if (local) {
          const localIndex = messageQueue.indexOf(message);
          if (localIndex === -1) return;
          messageQueue.splice(localIndex, 1);
          saveMessageQueue();
          renderMessageQueue();
        } else {
          void remoteQueueAction('remote-queue-remove', message.id);
        }
      });
      row.append(edit, steer, remove);
      return row;
    }));
    if (messageQueuePaused && messageQueue.length) {
      const resume = document.createElement('button');
      resume.type = 'button'; resume.className = 'queue-resume';
      resume.textContent = t('Resume queued messages');
      resume.addEventListener('click', () => { setMessageQueuePaused(false); drainMessageQueue(); });
      list.appendChild(resume);
    }
    const pausedUnified = remoteMessageQueue.filter(message => ['paused', 'failed'].includes(message.state));
    if (pausedUnified.length) {
      const resume = document.createElement('button');
      resume.type = 'button'; resume.className = 'queue-resume';
      resume.textContent = pausedUnified.every(message => (message.source || 'mobile') === 'mobile')
        ? t('Resume mobile queue') : t('Resume queued messages');
      resume.onclick = () => void remoteQueueAction('remote-queue-resume');
      list.appendChild(resume);
    }
  }

  function applyRemoteQueue(value) {
    if (!value || !Array.isArray(value.queue) || value.queueVersion < remoteQueueVersion) return;
    unifiedQueueAvailable = true;
    remoteMessageQueue = value.queue; remoteQueueVersion = value.queueVersion;
    renderMessageQueue();
  }

  async function remoteQueueAction(action, queueId) {
    const sessionId = context.sessionId;
    try {
      const result = await window.dshDesktop.conversationCommand({ engine: harnessId, action, payload: { sessionId, queueId } });
      if (!result.ok) throw new Error(result.error);
      if (context.sessionId === sessionId) applyRemoteQueue(result);
    } catch (error) { if (context.sessionId === sessionId) setStatus(error.message); }
  }

  function editQueuedMessage(message) {
    if (sending || drainingQueue || loadingSession || switchingEngine || editingMessage || pendingConversationSend() || goalUI.isDraft()
        || handoffSessions.has(context.sessionId)) return false;
    const index = messageQueue.indexOf(message);
    if (index === -1) return false;
    const returningQuotes = textQuotes?.normalize(message.quotes) || [];
    const quoted = returningQuotes.length > 0;
    const incoming = message.attachments || [];
    const original = quoted ? message.composerText || '' : message.displayText || message.text || '';
    const rebind = text => attachmentReferences.rebase(text, incoming, incoming, attachments.length);
    const displayText = rebind(original);
    const emptyComposer = !input.value.trim() && !textQuotes?.hasQuotes();
    input.value += (input.value && displayText ? '\n\n' : '') + displayText;
    if (quoted) textQuotes?.setQuotes([...textQuotes.getQuotes(), ...returningQuotes]);
    if (typeof clearCardActionDraft === 'function') clearCardActionDraft();
    if (quoted && emptyComposer && message.basePrompt && message.basePrompt !== message.composerText) {
      cardActionDraft = { action: null, text: rebind(message.basePrompt), displayText };
    } else if (!quoted && emptyComposer && message.displayText && message.text !== message.displayText) {
      cardActionDraft = { action: null, text: rebind(message.text), displayText };
    }
    attachments = attachments.concat(incoming.map((file, i) => ({ ...file, attachmentNumber: attachments.length + i + 1 })));
    saveDraft();
    messageQueue.splice(index, 1);
    saveMessageQueue();
    renderAttachments(); autoResize(); renderMessageQueue(); updateSendEnabled();
    composerEditor.focus(input.value.length);
    setStatus('Queued message and attachments returned to the editor.');
    return true;
  }

  async function editUnifiedQueuedMessage(message) {
    if (sending || drainingQueue || loadingSession || switchingEngine || editingMessage || pendingConversationSend() || goalUI.isDraft()
        || handoffSessions.has(context.sessionId) || ['starting', 'editing'].includes(message.state)) return false;
    if (document.querySelector('.queue-editor[open]')) return false;
    const sessionId = context.sessionId, openSeq = sessionOpenSeq;
    const expectedText = message.text || '';
    const t = window.CamelliaI18n.t;
    let editToken = '';
    try {
      const begun = await chatApi.messageQueueEditBegin({ sessionId, queueId: message.id, expectedText });
      if (!begun?.ok) {
        if (context.sessionId === sessionId) setStatus(begun?.error || t('Could not edit the queued message'));
        return false;
      }
      editToken = begun.editToken;
      if (context.sessionId === sessionId && sessionOpenSeq === openSeq) applyRemoteQueue(begun);
    } catch (error) {
      if (context.sessionId === sessionId) setStatus(error.message || t('Could not edit the queued message'));
      return false;
    }
    const dialog = document.createElement('dialog');
    dialog.className = 'question-dialog queue-editor';
    dialog.setAttribute('aria-labelledby', 'queueEditorTitle');
    const form = document.createElement('form');
    const title = document.createElement('h2');
    title.id = 'queueEditorTitle'; title.textContent = t('Edit queued message');
    const detail = document.createElement('p');
    detail.textContent = t(message.source === 'desktop' ? 'Computer queued' : 'Mobile queued') + ' · '
      + t('Saving keeps this message\'s source, queue position and attachments.');
    const editor = document.createElement('textarea');
    editor.value = message.text || ''; editor.maxLength = 16000; editor.rows = 6;
    editor.setAttribute('aria-label', t('Queued message'));
    const rawQueuedAttachments = (message.attachments || []).map((file, index) => ({
      ...file, attachmentNumber: Number(file.attachmentNumber) || index + 1,
      attachmentId: file.attachmentId || crypto.randomUUID(),
    }));
    let queuedAttachments = rawQueuedAttachments.map((file, index) => ({ ...file, attachmentNumber: index + 1 }));
    const status = document.createElement('p');
    status.className = 'queue-editor-status'; status.setAttribute('role', 'status');
    const actions = document.createElement('div'); actions.className = 'queue-editor-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.textContent = t('Cancel'); cancel.onclick = () => dialog.close();
    const save = document.createElement('button');
    save.type = 'submit'; save.textContent = t('Save');
    // A file-only message remains valid, and an attachment chip can be the
    // only visible text after the user removes the last typed character.
    const validate = () => {
      save.disabled = editor.disabled || !editor.value.trim() && !queuedAttachments.length;
    };
    actions.append(cancel, save); form.append(title, detail, editor);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      void chatApi.messageQueueEditCancel({ sessionId, queueId: message.id, editToken })
        .then(result => { if (result?.ok && context.sessionId === sessionId) applyRemoteQueue(result); })
        .catch(() => {});
    };
    dialog.addEventListener('close', () => { release(); dialog.remove(); }, { once: true });
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled) return;
      if (context.sessionId !== sessionId || sessionOpenSeq !== openSeq) { dialog.close(); return; }
      save.disabled = true; editor.disabled = true;
      try {
        const prompt = editor.value.trim();
        if (!prompt && !queuedAttachments.length) return;
        const result = await chatApi.messageQueueEditSave({ sessionId, queueId: message.id,
          prompt, preparedPrompt: buildPrompt(prompt, queuedAttachments), editToken, attachments: queuedAttachments });
        if (!result?.ok) throw new Error(result?.error || t('Could not edit the queued message'));
        released = true;
        if (context.sessionId === sessionId && sessionOpenSeq === openSeq) applyRemoteQueue(result);
        dialog.close();
      } catch (error) {
        status.textContent = error.message;
        editor.disabled = false; validate();
      }
    };
    const queueEditor = window.CamelliaAttachmentEditor.create(editor, {
      files: () => queuedAttachments,
      setFiles: next => { queuedAttachments = next; },
      acceptFiles: files => acceptClipboardFiles(files, message => { status.textContent = message; }),
      preview: path => { if (path) void openFilePreview(path); },
      onChange: () => validate(),
      removeComposerAttachments(numbers, removeText = false, record = true) {
        const remove = new Set(numbers.map(Number));
        const next = attachmentReferences.numbered(queuedAttachments)
          .filter(({ number }) => !remove.has(number)).map(({ file }) => file);
        if (next.length === queuedAttachments.length) return;
        if (record) queueEditor.remember(true);
        const before = editor.value;
        editor.value = attachmentReferences.rebase(before, queuedAttachments, next);
        queuedAttachments = next.map((file, index) => ({ ...file, attachmentNumber: index + 1 }));
        editor.value = attachmentReferences.rebase(editor.value, next, queuedAttachments);
        const caret = Math.min(String(before).length, editor.value.length);
        editor.setSelectionRange(caret, caret);
        queueEditor.sync(true);
        validate();
        queueEditor.focus(caret, caret);
      },
      restoreFiles(files) {
        queuedAttachments = files;
        queueEditor.sync(true);
        validate();
      },
      showRemove: false,
      showDetachedRemove: true,
    });
    const insertQueuedAttachments = (paths, { inline = true, slot } = {}) => {
      if (!Array.isArray(paths)) paths = paths ? [paths] : [];
      const at = slot || queueEditor.selection();
      const next = queuedAttachments.slice();
      const added = [];
      for (const path of paths) {
        if (!path) continue;
        if (chatProfile.supportsImages === false && isImagePath(path)) {
          status.textContent = 'This engine cannot accept images. Your attachments are retained; switch engines or remove the images to continue.';
          continue;
        }
        let file = next.find(item => item.path === path);
        if (!file) {
        file = { path, name: String(path).split(/[\\/]/).pop(), isImage: isImagePath(path), isVideo: isVideoPath(path),
            attachmentNumber: next.length + 1, attachmentId: crypto.randomUUID() };
          next.push(file);
        }
        if (!added.includes(file)) added.push(file);
      }
      if (!added.length) return;
      queueEditor.remember();
      const files = next.map((file, index) => ({ ...file, attachmentNumber: index + 1 }));
      queuedAttachments = files;
      if (inline) {
        const references = added.map(file => attachmentReferences.promptReference(
          files.find(item => item.path === file.path).attachmentNumber)).join('');
        editor.value = editor.value.slice(0, at.start) + references + editor.value.slice(at.end);
        const caret = at.start + references.length;
        editor.setSelectionRange(caret, caret);
      }
      queueEditor.sync(true);
      validate();
      queueEditor.focus(editor.selectionStart, editor.selectionEnd);
    };
    // The rich editor inserts plain text itself. File and attachment handling
    // runs before it so its generic paste listener sees an already-handled
    // event and leaves the reference label in place.
    for (const field of [editor, queueEditor.surface]) field.addEventListener('paste', async event => {
      if (event.defaultPrevented || event.target !== field) return;
      const files = clipboardFiles(event);
      if (files.length) {
        event.preventDefault();
        if (chatProfile.supportsImages === false && files.every(file => file.type.startsWith('image/'))) {
          status.textContent = 'Antigravity currently supports text and code attachments. Use Claude or Kimi for images.';
          return;
        }
        // Reading clipboard bytes can outlast the selection. Capture the caret
        // now and insert all files at exactly that place.
        const slot = queueEditor.selection();
        let paths = [];
        try { paths = await clipboardFilePaths(files); }
        catch (error) { status.textContent = error?.message || t('Could not attach the pasted file.'); }
        if (paths.length) insertQueuedAttachments(paths, { slot });
        return;
      }
      if (event.target !== queueEditor.surface || Array.from(event.clipboardData?.types || []).includes('Files')) return;
      const text = event.clipboardData?.getData('text/plain');
      if (!window.CamelliaLongPaste.shouldAttach(text)) return;
      event.preventDefault();
      let result;
      try { result = await window.dshDesktop.savePastedText({ text }); }
      catch (error) { result = { ok: false, error: error?.message }; }
      if (!dialog.open) return;
      if (!result?.ok) {
        status.textContent = result?.error || t('Could not save the pasted text.');
        return;
      }
      insertQueuedAttachments([result.attachment.path]);
      status.textContent = t('Pasted text is now a .txt attachment · ' + text.length + ' characters');
    }, true);
    form.addEventListener('dragover', event => {
      event.preventDefault(); form.classList.add('dragging');
    });
    form.addEventListener('dragleave', event => {
      if (!form.contains(event.relatedTarget)) form.classList.remove('dragging');
    });
    form.addEventListener('drop', async event => {
      event.preventDefault(); form.classList.remove('dragging');
      try {
        const paths = await droppedAttachmentPaths(event.dataTransfer);
        if (paths.length) insertQueuedAttachments(paths);
      } catch (error) {
        status.textContent = error?.message || t('Could not add attachments');
      }
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
    }, { once: true });
    form.append(status, actions);
    dialog.append(form);
    document.body.append(dialog);
    validate();
    dialog.showModal(); queueEditor.focus(editor.value.length);
    return true;
  }

  function canQueueComposerMessage() {
    // A pending conversation send may be preparing settings or compacting
    // context before dispatch. Queueing is safe there because draining still
    // waits for that send and the resulting turn to finish.
    return !loadingSession && !switchingEngine && !editingMessage
      && !handoffSessions.has(context.sessionId)
      && (!sending || Boolean(pendingConversationSend()));
  }

  function canUseUnifiedQueue() {
    return typeof unifiedQueueAvailable !== 'undefined' && unifiedQueueAvailable && Boolean(context.sessionId) && !pendingForkId
      && loadedEngine === harnessId && !handoffSessions.has(context.sessionId);
  }

  async function migrateLocalQueueToUnified() {
    if (migratingQueue || !canUseUnifiedQueue() || !messageQueue.length || messageQueuePaused
        || drainingQueue || loadingSession || switchingEngine) return false;
    const sessionId = context.sessionId, openSeq = sessionOpenSeq, key = draftKey(), queue = messageQueue;
    migratingQueue = true;
    try {
      while (queue.length && context.sessionId === sessionId && sessionOpenSeq === openSeq) {
        const message = queue[0];
        const atts = Array.isArray(message.attachments) ? message.attachments : [];
        const text = message.text || '';
        if (!text.trim() && !atts.length) {
          queue.shift();
          saveMessageQueue(key, queue);
          continue;
        }
        const waitingGoalId = goalUI.waitingId?.();
        const result = await chatApi.messageQueueAdd({
          sessionId,
          text,
          displayText: message.displayText || text,
          prompt: buildPrompt(text, atts),
          attachments: atts,
          ...(waitingGoalId ? { goalId: waitingGoalId } : {}),
        });
        if (result === undefined) return false;
        if (!result?.ok) throw new Error(result?.error || 'Could not move the queued message to the computer queue');
        // Acceptance belongs to the original queue even if navigation changed
        // the visible conversation while the host was taking ownership.
        const index = queue.indexOf(message);
        if (index >= 0) queue.splice(index, 1);
        saveMessageQueue(key, queue);
        if (context.sessionId !== sessionId || sessionOpenSeq !== openSeq) return !queue.length;
        applyRemoteQueue(result);
      }
      renderMessageQueue();
      return !queue.length;
    } catch (error) {
      if (context.sessionId === sessionId && sessionOpenSeq === openSeq) setStatus(error.message);
      return false;
    } finally {
      migratingQueue = false;
    }
  }

  async function queueComposerMessage() {
    if (!canQueueComposerMessage()) return false;
    const text = input.value.trim();
    const quoteDraft = textQuotes?.getQuotes() || [];
    const actionDraft = typeof cardActionDraft !== 'undefined' ? cardActionDraft : null;
    const basePrompt = actionDraft && actionDraft.displayText === text ? actionDraft.text : text;
    const actionPrompt = textQuotes?.composePrompt(basePrompt, quoteDraft) ?? basePrompt;
    const displayText = textQuotes?.composeDisplayText(text, quoteDraft) ?? text;
    const queuedAttachments = attachments.slice();
    if (!actionPrompt && !queuedAttachments.length) return false;
    if (goalUI.isDraft() || typeof findUI !== 'undefined' && findUI.isDraft()) { setStatus('Finish this command before queueing messages.'); return false; }
    const queued = { text: actionPrompt, attachments: queuedAttachments,
      ...(displayText !== actionPrompt ? { displayText } : {}),
      ...(quoteDraft.length ? { quotes: quoteDraft, composerText: text, basePrompt } : {}) };
    if (canUseUnifiedQueue()) {
      const sessionId = context.sessionId, openSeq = sessionOpenSeq, key = draftKey(), queue = messageQueue;
      const waitingGoalId = goalUI.waitingId?.();
      input.value = ''; attachments = [];
      textQuotes?.clear();
      if (typeof clearCardActionDraft === 'function') clearCardActionDraft();
      renderAttachments(); autoResize(); saveDraft();
      try {
        const result = await chatApi.messageQueueAdd({
          sessionId,
          text: actionPrompt,
          displayText,
          prompt: buildPrompt(actionPrompt, queuedAttachments),
          attachments: queuedAttachments,
          ...(waitingGoalId ? { goalId: waitingGoalId } : {}),
        });
        // Older hosts do not expose the computer-owned queue. Keep their local
        // renderer queue so the desktop remains compatible during an update.
        if (result === undefined) {
          queue.push(queued);
          saveMessageQueue(key, queue);
          if (context.sessionId !== sessionId || sessionOpenSeq !== openSeq) return true;
          renderMessageQueue();
          followRunOutput = true;
          maybeScroll(true);
          const waiting = messageQueue.length
            + (typeof remoteMessageQueue !== 'undefined' && Array.isArray(remoteMessageQueue) ? remoteMessageQueue.length : 0);
          setStatus(window.CamelliaI18n.t('Message queued · {0} waiting').replace('{0}', String(waiting)));
          return true;
        }
        if (!result?.ok) throw new Error(result?.error || 'Could not queue the message');
        if (context.sessionId !== sessionId || sessionOpenSeq !== openSeq) return true;
        applyRemoteQueue(result);
        followRunOutput = true;
        maybeScroll(true);
        setStatus(window.CamelliaI18n.t('Message queued · {0} waiting')
          .replace('{0}', String(result.queue?.length || remoteMessageQueue.length)));
        return true;
      } catch (error) {
        const visible = context.sessionId === sessionId && sessionOpenSeq === openSeq;
        if (visible && !input.value && !attachments.length && !textQuotes?.hasQuotes()) {
          input.value = text;
          attachments = queuedAttachments;
          textQuotes?.setQuotes(quoteDraft);
          renderAttachments(); autoResize(); saveDraft();
        } else {
          // Keep the rejected message with its original conversation without
          // overwriting a newer draft or automatically retrying the request.
          queue.push({ ...queued, error: error.message || 'Could not queue the message' });
          saveMessageQueue(key, queue);
          writeUi('queue-paused:' + key, true);
          if (context.sessionId === sessionId) {
            messageQueuePaused = true;
            renderMessageQueue();
          }
        }
        if (visible) setStatus(error.message || 'Could not queue the message');
        return false;
      }
    }
    messageQueue.push(queued);
    saveMessageQueue();
    input.value = ''; attachments = [];
    textQuotes?.clear();
    if (typeof clearCardActionDraft === 'function') clearCardActionDraft();
    renderAttachments(); autoResize(); renderMessageQueue(); saveDraft();
    followRunOutput = true;
    maybeScroll(true);
    const waiting = messageQueue.length
      + (typeof remoteMessageQueue !== 'undefined' && Array.isArray(remoteMessageQueue) ? remoteMessageQueue.length : 0);
    setStatus(window.CamelliaI18n.t('Message queued · {0} waiting').replace('{0}', String(waiting)));
    return true;
  }

  function drainMessageQueue() {
    if (messageQueuePaused || drainingQueue || !messageQueue.length || running || sending || loadingSession || conversationActivity || pendingConversationSend() || switchingEngine || editingMessage || goalUI.isActive()
        || handoffSessions.has(context.sessionId)) return;
    if (typeof canUseUnifiedQueue === 'function' && canUseUnifiedQueue()) {
      if (typeof migrateLocalQueueToUnified === 'function') void migrateLocalQueueToUnified();
      return;
    }
    const next = messageQueue[0];
    const queue = messageQueue, key = draftKey();
    const openSeq = sessionOpenSeq;
    drainingQueue = true;
    void send(next).then(sent => {
      if (sent && queue[0] === next) {
        queue.shift();
        saveMessageQueue(key, queue);
      }
      if (queue !== messageQueue) return;
      drainingQueue = false;
      renderMessageQueue();
      if (sent && !running && openSeq === sessionOpenSeq) drainMessageQueue();
    }).catch(error => {
      if (openSeq !== sessionOpenSeq) return;
      drainingQueue = false;
      renderMessageQueue();
      setStatus(error.message || 'Could not send the queued message');
    });
  }

  const attachBtn = $('attachBtn');
  function positionAttachPop(pop) {
    const rect = attachBtn.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
    clampPopPosition(pop, rect.top - pop.offsetHeight - 8, null);
  }
  function attachSearchField(translate, placeholder) {
    const shell = document.createElement('div');
    shell.className = 'attach-picker-search-shell';
    const icon = document.createElement('span');
    icon.className = 'attach-picker-search-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>';
    const search = document.createElement('input');
    search.type = 'search'; search.className = 'attach-picker-search';
    search.placeholder = placeholder; search.setAttribute('aria-label', placeholder);
    const clear = document.createElement('button');
    clear.type = 'button'; clear.className = 'attach-picker-search-clear';
    clear.title = translate('Clear'); clear.setAttribute('aria-label', clear.title);
    clear.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';
    clear.onclick = () => {
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      search.focus();
    };
    shell.append(icon, search, clear);
    return { shell, input: search };
  }
  function attachmentMenu() {
    if (openPops.some(pop => pop.classList.contains('attach-pop'))) { closePops(); return; }
    closePops();
    const pop = document.createElement('div');
    pop.className = 'dsh-pop attach-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', window.CamelliaI18n.t('Add attachments'));
    pop.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); closePops(); attachBtn.focus(); }
    };
    document.body.appendChild(pop);
    openPops.push(pop);
    attachBtn.setAttribute('aria-expanded', 'true');
    const t = value => window.CamelliaI18n.t(value);
    const icon = kind => kind === 'file'
      ? '<path d="M21 11.5V17a5 5 0 0 1-10 0V6a3 3 0 0 1 6 0v10a1 1 0 0 1-2 0V7"/>'
      : kind === 'artifact'
        ? '<path d="M4 7h16v12H4zM8 7V5h8v2M8 11h8M8 15h5"/>'
        : '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>';
    function row(label, kind, action) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'pop-row attach-option';
      button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icon(kind) + '</svg><span></span>';
      button.querySelector('span').textContent = t(label);
      button.onclick = action;
      return button;
    }
    function mainMenu() {
      pop.replaceChildren();
      pop.classList.add('attach-menu');
      const heading = document.createElement('div'); heading.className = 'pop-group'; heading.textContent = t('Add');
      const files = row('Files', 'file', async () => {
        closePops();
        try { const result = await window.dshDesktop.pickAttachments(); if (!result.canceled) addAttachments(result.paths); }
        catch (error) { setStatus(error.message || t('Could not add attachments')); }
      });
      const conversation = row('Conversation', 'conversation', showConversations);
      const artifacts = row('Artifacts', 'artifact', () => {
        closePops();
        attachmentPicker({ anchor: attachBtn, initial: 'artifacts' });
      });
      pop.append(heading, files, artifacts, conversation);
      positionAttachPop(pop);
      files.focus();
    }
    let searchSeq = 0;
    function showConversations() {
      pop.replaceChildren();
      pop.classList.remove('attach-menu');
      const header = document.createElement('div'); header.className = 'attach-picker-header';
      const back = document.createElement('button'); back.type = 'button'; back.className = 'attach-picker-back'; back.setAttribute('aria-label', t('Back')); back.textContent = '‹'; back.onclick = mainMenu;
      const title = document.createElement('strong'); title.textContent = t('Attach a conversation');
      header.append(back, title);
      const searchField = attachSearchField(t, t('Search conversations'));
      const search = searchField.input;
      const list = document.createElement('div'); list.className = 'attach-picker-list'; list.setAttribute('role', 'listbox');
      pop.append(header, searchField.shell, list);
      positionAttachPop(pop);
      search.focus();
      async function load() {
        const seq = ++searchSeq;
        list.textContent = t('Loading conversations…');
        try {
          const result = await window.dshDesktop.conversationCommand({ engine: harnessId, action: 'list-attachable-conversations',
            payload: { query: search.value, excludeId: context.sessionId } });
          if (seq !== searchSeq || !pop.isConnected) return;
          if (!result.ok) throw new Error(result.error);
          list.replaceChildren();
          if (!result.sessions.length) { list.textContent = t('No conversations found'); positionAttachPop(pop); return; }
          for (const session of result.sessions) {
            const option = document.createElement('button'); option.type = 'button'; option.className = 'attach-conversation-option';
            option.setAttribute('role', 'option');
            const name = document.createElement('span'); name.className = 'attach-conversation-title'; name.textContent = session.title;
            const detail = document.createElement('span'); detail.className = 'attach-conversation-detail';
            detail.textContent = (ENGINE_SHORT_NAMES[session.engine] || session.engine) + ' · ' + session.cwd;
            option.append(name, detail);
            option.onclick = async () => {
              const alreadyAttached = () => attachments.some(file => file.kind === 'conversation' && file.sourceSessionId === session.id);
              if (alreadyAttached()) { closePops(); composerEditor.focus(); return; }
              option.disabled = true;
              try {
                const attached = await window.dshDesktop.conversationCommand({ engine: harnessId, action: 'attach-conversation', payload: { sessionId: session.id } });
                if (!attached.ok) throw new Error(attached.error);
                if (alreadyAttached()) await window.dshDesktop.conversationCommand({ engine: harnessId,
                  action: 'discard-conversation-attachment', payload: { path: attached.attachment.path } });
                else {
                  attachments.push(attached.attachment);
                  composerEditor.insert(attachmentReferences.promptReference(attachments.length), undefined, false);
                }
                renderAttachments(); closePops(); composerEditor.focus();
              } catch (error) { option.disabled = false; setStatus(error.message || t('Could not attach conversation')); }
            };
            list.append(option);
          }
          positionAttachPop(pop);
        } catch (error) { if (seq === searchSeq && pop.isConnected) list.textContent = error.message; }
      }
      search.oninput = () => void load();
      void load();
    }
    mainMenu();
  }
  attachBtn.addEventListener('click', attachmentMenu);


  // /attach and the Artifacts entry share this searchable two-source picker.
  // The paperclip keeps the native file picker alongside these sources.
  function attachmentPicker({ anchor = attachBtn, initial = 'artifacts' } = {}) {
    closePops();
    const pop = document.createElement('div');
    pop.className = 'dsh-pop attach-pop attach-source-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', window.CamelliaI18n.t('Add attachment'));
    pop.onkeydown = event => {
      if (event.key === 'Escape') { event.preventDefault(); closePops(); anchor.focus(); }
    };
    document.body.appendChild(pop);
    openPops.push(pop);
    if (anchor === attachBtn) attachBtn.setAttribute('aria-expanded', 'true');

    const t = value => window.CamelliaI18n.t(value);
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      pop.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
      clampPopPosition(pop, rect.top - pop.offsetHeight - 8, null);
    };

    const header = document.createElement('div');
    header.className = 'attach-picker-header';
    const back = document.createElement('button');
    back.type = 'button'; back.className = 'attach-picker-back';
    back.setAttribute('aria-label', t('Back')); back.textContent = '‹';
    back.onclick = () => { closePops(); attachmentMenu(); };
    const title = document.createElement('strong'); title.textContent = t('Add attachment');
    header.append(back, title);

    const tabs = document.createElement('div');
    tabs.className = 'attach-source-tabs';
    tabs.setAttribute('role', 'tablist');
    const tabButtons = [
      ['artifacts', t('This conversation')],
      ['conversations', t('All conversations')],
    ].map(([view, label]) => {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'attach-source-tab'; button.textContent = label;
      button.setAttribute('role', 'tab');
      button.onclick = () => {
        if (active === view) return;
        active = view; search.value = ''; updateTabs(); updateSearchPlaceholder();
        search.focus(); void loadActive();
      };
      tabs.appendChild(button);
      return { view, button };
    });

    const searchField = attachSearchField(t, t('Search artifacts'));
    const search = searchField.input;
    const list = document.createElement('div');
    list.className = 'attach-picker-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-live', 'polite');
    pop.append(header, tabs, searchField.shell, list);

    let active = initial === 'conversations' ? 'conversations' : 'artifacts';
    let artifactCache = null;
    let artifactSeq = 0, conversationSeq = 0;
    function updateTabs() {
      for (const { view, button } of tabButtons) {
        const selected = view === active;
        button.setAttribute('aria-selected', String(selected));
        button.classList.toggle('active', selected);
      }
    }
    function updateSearchPlaceholder() {
      search.placeholder = t(active === 'artifacts' ? 'Search artifacts' : 'Search conversations');
      search.setAttribute('aria-label', search.placeholder);
    }
    function artifactOption(file) {
      const option = document.createElement('button');
      option.type = 'button'; option.className = 'attach-conversation-option attach-artifact-option';
      option.setAttribute('role', 'option');
      option.title = file.path;
      const icon = document.createElement('span');
      icon.className = 'attach-artifact-icon';
      icon.textContent = String(file.extension || file.kind || 'FILE').slice(0, 4).toUpperCase();
      icon.setAttribute('aria-hidden', 'true');
      const info = document.createElement('span'); info.className = 'attach-option-info';
      const name = document.createElement('span'); name.className = 'attach-conversation-title'; name.textContent = file.name;
      const detail = document.createElement('span'); detail.className = 'attach-conversation-detail';
      detail.textContent = [file.extension, formatFileSize(file.size)].filter(Boolean).join(' · ');
      info.append(name, detail); option.append(icon, info);
      option.onclick = () => {
        addAttachments([file.path]);
        closePops();
        composerEditor.focus();
      };
      return option;
    }
    function renderArtifacts() {
      if (active !== 'artifacts') return;
      const all = artifactCache || [];
      const term = search.value.trim().toLocaleLowerCase();
      const matches = all.filter(file => !term || [file.name, file.path, file.kind, file.extension]
        .some(value => String(value || '').toLocaleLowerCase().includes(term)));
      list.replaceChildren();
      if (!matches.length) {
        list.textContent = all.length ? t('No artifacts match your search') : t('No artifacts in this conversation');
        position();
        return;
      }
      list.append(...matches.map(artifactOption));
      position();
    }
    async function loadArtifacts() {
      const seq = ++artifactSeq;
      if (!context.sessionId) {
        artifactCache = [];
        renderArtifacts();
        return;
      }
      list.textContent = t('Loading artifacts…');
      position();
      try {
        const result = await window.dshDesktop.conversationCommand({ engine: harnessId,
          action: 'list-attachable-artifacts', payload: { sessionId: context.sessionId } });
        if (seq !== artifactSeq || !pop.isConnected || active !== 'artifacts') return;
        if (!result.ok) throw new Error(result.error);
        artifactCache = Array.isArray(result.artifacts) ? result.artifacts : [];
        renderArtifacts();
      } catch (error) {
        if (seq === artifactSeq && pop.isConnected) {
          list.textContent = error.message || t('Could not load artifacts');
          position();
        }
      }
    }
    async function loadConversations() {
      const seq = ++conversationSeq;
      list.textContent = t('Loading conversations…');
      position();
      try {
        const result = await window.dshDesktop.conversationCommand({ engine: harnessId, action: 'list-attachable-conversations',
          payload: { query: search.value, excludeId: context.sessionId } });
        if (seq !== conversationSeq || !pop.isConnected || active !== 'conversations') return;
        if (!result.ok) throw new Error(result.error);
        list.replaceChildren();
        if (!result.sessions.length) {
          list.textContent = t('No conversations found');
          position();
          return;
        }
        for (const session of result.sessions) {
          const option = document.createElement('button');
          option.type = 'button'; option.className = 'attach-conversation-option';
          option.setAttribute('role', 'option');
          const name = document.createElement('span'); name.className = 'attach-conversation-title'; name.textContent = session.title;
          const detail = document.createElement('span'); detail.className = 'attach-conversation-detail';
          detail.textContent = (ENGINE_SHORT_NAMES[session.engine] || session.engine) + ' · ' + session.cwd;
          option.append(name, detail);
          option.onclick = async () => {
            const alreadyAttached = () => attachments.some(file => file.kind === 'conversation' && file.sourceSessionId === session.id);
            if (alreadyAttached()) { closePops(); composerEditor.focus(); return; }
            option.disabled = true;
            try {
              const attached = await window.dshDesktop.conversationCommand({ engine: harnessId,
                action: 'attach-conversation', payload: { sessionId: session.id } });
              if (!attached.ok) throw new Error(attached.error);
              if (alreadyAttached()) await window.dshDesktop.conversationCommand({ engine: harnessId,
                action: 'discard-conversation-attachment', payload: { path: attached.attachment.path } });
              else {
                attachments.push(attached.attachment);
                composerEditor.insert(attachmentReferences.promptReference(attachments.length), undefined, false);
              }
              renderAttachments(); closePops(); composerEditor.focus();
            } catch (error) { option.disabled = false; setStatus(error.message || t('Could not attach conversation')); }
          };
          list.append(option);
        }
        position();
      } catch (error) {
        if (seq === conversationSeq && pop.isConnected)
          list.textContent = error.message;
      }
    }
    function loadActive() {
      if (active === 'artifacts') {
        if (artifactCache) renderArtifacts();
        else void loadArtifacts();
      } else {
        void loadConversations();
      }
    }
    search.oninput = () => {
      if (active === 'artifacts') {
        if (artifactCache) renderArtifacts();
      } else void loadConversations();
    };
    updateTabs(); updateSearchPlaceholder(); position(); search.focus(); loadActive();
  }

  // Drag & drop onto the input card
  inputCard.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (messageSelection?.isSelecting()) return;
    inputCard.classList.add('dragging');
  });
  inputCard.addEventListener('dragleave', (e) => {
    if (!inputCard.contains(e.relatedTarget)) inputCard.classList.remove('dragging');
  });
  inputCard.addEventListener('drop', (e) => {
    e.preventDefault();
    inputCard.classList.remove('dragging');
    if (messageSelection?.isSelecting() || !e.dataTransfer) return;
    const paths = [];
    const previewPath = e.dataTransfer.getData(attachmentDragType);
    if (previewPath) paths.push(previewPath);
    for (const f of e.dataTransfer.files) {
      try {
        const p = window.dshDesktop.attachmentPath(f) || f.path;
        if (p) paths.push(p);
      } catch (_err) { /* ignore unresolvable drops */ }
    }
    addAttachments(paths);
  });

  // Paste path-backed files and in-memory clipboard files through one path.
  // Very long pasted text becomes a .txt attachment instead of a huge prompt.
  for (const field of [input, composerEditor.surface]) field.addEventListener('paste', async (e) => {
    const files = clipboardFiles(e);
    if (!files.length) {
      await attachLongPastedText(e);
      return;
    }
    e.preventDefault();
    if (chatProfile.supportsImages === false && files.every(file => file.type.startsWith('image/'))) {
      setStatus('Antigravity currently supports text and code attachments. Use Claude or Kimi for images.');
      return;
    }
    const pending = { ...composerEditor.selection(), original: input.value };
    const queue = pendingImagePastes;
    queue.push(pending);
    let paths = [];
    try { paths = await clipboardFilePaths(files); }
    catch (error) { setStatus(error?.message || 'Could not attach the pasted file.'); return; }
    // Finish in paste order even if the second screenshot was saved first.
    // A navigation or send discards the entire old draft's pending queue.
    pending.paths = paths;
    while (queue === pendingImagePastes && queue[0]?.paths) {
      const { paths: ready, original, start, end } = queue.shift();
      if (!ready.length) continue;
      const live = input.value;
      const caret = composerEditor.selection();
      const offset = live.startsWith(original.slice(0, start)) ? start : caret.start;
      const slot = { start: offset, end: live === original ? end : offset };
      addAttachments(ready, { inline: true, slot });
      const delta = input.value.length - live.length;
      const advance = pos => pos < slot.start ? pos : Math.max(slot.end, pos) + delta;
      if (live !== original || caret.start !== start || caret.end !== end) {
        composerEditor.focus(advance(caret.start), advance(caret.end));
      }
      for (const later of queue) {
        if (later.start < slot.start) continue;
        later.start = advance(later.start);
        later.end = later.start;
        later.original = input.value;
      }
    }
  }, true);

  async function attachLongPastedText(event) {
    const origin = pendingImagePastes;
    const data = event.clipboardData;
    if (!data || Array.from(data.types || []).includes('Files')) return;
    // The goal starter accepts text only; keep its draft inline.
    if (goalUI.isDraft()) return;
    if (typeof findUI !== 'undefined' && findUI.isDraft()) return;
    const text = data.getData('text/plain');
    if (!window.CamelliaLongPaste.shouldAttach(text)) return;
    event.preventDefault();
    let result;
    try {
      result = await window.dshDesktop.savePastedText({ text });
    } catch (error) {
      result = { ok: false, error: error?.message };
    }
    if (pendingImagePastes !== origin) return;
    if (!result?.ok) { insertPlainText(text); setStatus(result?.error || 'Could not save the pasted text.'); return; }
    addAttachments([result.attachment.path]);
    setStatus('Pasted text is now a .txt attachment · ' + text.length + ' characters');
  }

  // Fall back to a normal insertion when the pasted block cannot be saved.
  function insertPlainText(text) {
    composerEditor.insert(text);
    saveDraft();
  }

  // ---------- messages ----------
  // One footer builder for both sides of the transcript: a message timestamp
  // plus a copy button, so an agent reply offers the same affordances as a user
  // message. The caller supplies the current text because streams keep growing.
  function messageActions(at, readText, forkTurn = null) {
    const actions = document.createElement('div');
    actions.className = 'message-actions';
    const time = document.createElement('time');
    if (at) {
      const date = new Date(at);
      time.dateTime = date.toISOString(); time.title = date.toLocaleString();
      time.textContent = messageClock(date);
    }
    actions.appendChild(time);
    const copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'message-copy'; copy.title = 'Copy message'; copy.setAttribute('aria-label', 'Copy message');
    copy.dataset.i18nAttrs = 'title aria-label';
    copy.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="8" y="8" width="12" height="12" rx="3"/><path d="M15 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>';
    copy.onclick = async () => {
      const text = readText();
      if (!text) return;
      try { await navigator.clipboard.writeText(text); setStatus('Message copied'); }
      catch { setStatus('Could not copy the message'); }
    };
    actions.appendChild(copy);
    if (forkTurn) {
      const fork = document.createElement('button');
      fork.type = 'button'; fork.className = 'message-fork';
      fork.title = window.CamelliaI18n.t('Fork from this reply');
      fork.setAttribute('aria-label', window.CamelliaI18n.t('Fork from this reply'));
      fork.dataset.i18nAttrs = 'title aria-label';
      fork.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="7" r="2.2"/><path d="M6 7.2v9.6M18 9.2v1.3a5 5 0 0 1-5 5H9.4"/></svg>';
      fork.onclick = () => void forkFromReply(forkTurn, fork);
      actions.appendChild(fork);
    }
    return actions;
  }

  // A same-day message needs only the clock; an older one also carries its
  // date, and a different year carries the year, so history stays unambiguous.
  function messageClock(date) {
    const now = new Date();
    const locale = window.CamelliaI18n?.locale;
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    if (sameDay) return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
    const options = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };
    if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
    return date.toLocaleString(locale, options);
  }

  function addUser(text, atts, meta = {}) {
    const was = !meta.history && nearBottom();
    clearEmpty();
    const div = document.createElement('div');
    div.className = 'msg-user';
    div.messageData = { text, attachments: atts || [], seq: meta.seq, at: meta.at };
    if (meta.seq) div.dataset.seq = String(meta.seq);
    // A prompt is rendered with the same rules as a reply so a pasted snippet
    // keeps its formatting; `textContent` stays the copy/edit source of truth.
    // An attachment-only message keeps its body as empty copy/edit text but
    // draws no bubble and no duplicate attachment tray.
    renderUserBubble(div, text, atts || []);
    const actions = messageActions(meta.at, () => div.messageData.text || (div.messageData.attachments || [])
      .map(attachment => attachment.name).filter(Boolean).join(', '));
    const resend = document.createElement('button');
    resend.type = 'button'; resend.className = 'message-resend'; resend.title = 'Resend message'; resend.setAttribute('aria-label', 'Resend message'); resend.hidden = true;
    resend.dataset.i18nAttrs = 'title aria-label';
    resend.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>';
    resend.onclick = () => resendUserMessage(div);
    actions.appendChild(resend);
    const edit = document.createElement('button');
    edit.type = 'button'; edit.className = 'message-edit'; edit.title = 'Edit message'; edit.setAttribute('aria-label', 'Edit message'); edit.hidden = true;
    edit.dataset.i18nAttrs = 'title aria-label';
    edit.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m14 5 5 5M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15z"/></svg>';
    edit.onclick = () => beginMessageEdit(div);
    actions.appendChild(edit);
    div.appendChild(actions);
    chat.appendChild(div);
    if (!meta.history) updateMessageActions();
    if (meta.scrollToBottom) scrollToLatest();
    else if (!meta.history) maybeScroll(was);
    return div;
  }

  function syncOverflowAttachments(div, attachments) {
    if (!attachments?.some(item => item.autoOverflow) && !div.messageData.attachments?.some(item => item.autoOverflow)) return;
    div.messageData.attachments = attachments;
  }

  function showFailedSend(attempt, existing) {
    if (!attempt || !context.sessionId) return;
    const persisted = !existing && Number.isFinite(attempt.at)
      ? [...chat.querySelectorAll('.msg-user')].reverse().find(row => row.messageData?.seq
        && row.messageData.at >= attempt.at
        && String(row.messageData.text || '') === String(attempt.displayText ?? attempt.text ?? '')) : null;
    const div = existing || persisted || addUser(attempt.displayText ?? attempt.text, attempt.attachments,
      { at: attempt.at || Date.now() });
    if (div.querySelector('.failed-send')) return;
    const cancelled = attempt.cancelled || window.CamelliaContextOverflow.requestCancelledText(attempt.error);
    const controls = document.createElement('div'); controls.className = 'failed-send';
    controls.dataset.state = cancelled ? 'cancelled' : 'failed';
    if (attempt.error) controls.dataset.error = String(attempt.error);
    const recovery = window.CamelliaContextOverflow.contextRecoveryText(attempt.error);
    const canonical = !cancelled && (recovery ? Boolean(chat.querySelector('.context-compaction .context-recovery'))
      : failedCompactionMatches(attempt.error));
    const error = document.createElement('span');
    error.textContent = cancelled ? window.CamelliaI18n.t('Not sent')
      : canonical ? window.CamelliaI18n.t('Failed to start. Recover the context below, then send again.')
      : window.CamelliaI18n.t('Failed to start') + ': ' + window.CamelliaContextOverflow.recoverySummary(attempt.error);
    const edit = document.createElement('button'); edit.type = 'button';
    edit.title = window.CamelliaI18n.t('Edit message'); edit.setAttribute('aria-label', edit.title);
    edit.dataset.i18nAttrs = 'title aria-label';
    edit.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m14 5 5 5M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15z"/></svg>';
    edit.onclick = () => {
      if (div.messageData.seq) {
        beginMessageEdit(div);
        if (editingMessage?.div === div) { writeUi('failed-send:' + context.sessionId, null); controls.remove(); }
        return;
      }
      const quoteDraft = textQuotes?.normalize(attempt.quotes) || [];
      const displayText = quoteDraft.length ? attempt.composerText || '' : attempt.displayText ?? attempt.text;
      input.value = displayText;
      textQuotes?.setQuotes(quoteDraft);
      if (typeof clearCardActionDraft === 'function') clearCardActionDraft();
      if (quoteDraft.length && attempt.basePrompt && attempt.basePrompt !== attempt.composerText) {
        cardActionDraft = { action: null, text: attempt.basePrompt, displayText };
      } else if (!quoteDraft.length && attempt.displayText != null && attempt.text !== displayText) {
        cardActionDraft = { action: null, text: attempt.text, displayText };
      }
      attachments = attempt.attachments || [];
      renderAttachments(); autoResize(); updateSendEnabled(); saveDraft();
      writeUi('failed-send:' + context.sessionId, null);
      div.remove(); composerEditor.focus(input.value.length);
    };
    controls.append(error, edit);
    if (!cancelled) renderContextRecovery(controls, attempt.error);
    div.appendChild(controls);
    updateMessageActions();
  }

  function updateMessageActions() {
    const users = [...chat.querySelectorAll('.msg-user')];
    const editable = context.sessionId && !conversationBusy() && !loadingSession && !sending && !switchingEngine && !handoffForCurrentSession();
    const turnRetrySeqs = new Set([...chat.querySelectorAll('.run-retry')]
      .map(button => button.dataset.retrySeq).filter(Boolean));
    for (const div of users) {
      const available = editable && div === users.at(-1) && Boolean(div.messageData.seq) && !editingMessage;
      const resend = div.querySelector('.message-resend');
      if (resend) resend.hidden = !available || turnRetrySeqs.has(String(div.messageData.seq));
      // A failed send already owns an edit action beside its error. The footer
      // edit would duplicate that pencil for the same message.
      const failed = Boolean(div.querySelector('.failed-send'));
      const edit = div.querySelector('.message-edit');
      if (edit) edit.hidden = !available || failed;
    }
    updateMessageForks();
  }

  function cancelMessageEdit() {
    const state = editingMessage;
    if (!state) return;
    editingMessage = null;
    state.div.classList.remove('editing'); state.form.remove();
    updateConversationControls();
    state.div.querySelector('.message-edit')?.focus();
  }

  function beginMessageEdit(div) {
    if (conversationBusy() || contextBusy() || !div.messageData.seq || div !== [...chat.querySelectorAll('.msg-user')].at(-1)) return;
    cancelMessageEdit();
    if (!div.messageData.attachments.length && !div.querySelector('.bubble')) {
      // An empty row may have no bubble to hide while editing, but the row
      // still needs a visible body for the restored transcript state.
      const bubble = document.createElement('div');
      bubble.className = 'bubble md';
      div.prepend(bubble);
      div.classList.remove('attachment-only');
    }
    const form = document.createElement('form'); form.className = 'message-editor';
    const textarea = document.createElement('textarea'); textarea.setAttribute('aria-label', 'Edit message');
    textarea.value = suspendedMessageDrafts.get(div) ?? div.messageData.text;
    suspendedMessageDrafts.delete(div);
    const hint = document.createElement('div'); hint.className = 'message-edit-hint'; hint.textContent = 'The previous reply and tool history are cleared. File changes are kept.';
    hint.dataset.i18n = ''; textarea.dataset.i18nAttrs = 'aria-label';
    const controls = document.createElement('div'); controls.className = 'message-edit-buttons';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel'; cancel.onclick = cancelMessageEdit;
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'primary'; submit.textContent = 'Send';
    cancel.dataset.i18n = ''; submit.dataset.i18n = '';
    const status = document.createElement('div'); status.className = 'message-edit-status'; status.dataset.i18n = ''; status.hidden = true; status.setAttribute('role', 'status');
    controls.append(cancel, submit); form.append(textarea, hint, status, controls); div.appendChild(form); div.classList.add('editing');
    const state = { div, form, textarea, submit, cancel, status, sessionId: context.sessionId,
      originalAttachments: div.messageData.attachments, attachments: div.messageData.attachments.map(file => ({ ...file })) };
    let editor;
    const removeAttachmentsFromEdit = (numbers, removeText = false, record = true) => {
      const remove = new Set(numbers.map(Number));
      const next = attachmentReferences.numbered(state.attachments)
        .filter(({ number }) => !remove.has(number)).map(({ file }) => file);
      if (next.length === state.attachments.length) return;
      if (record) editor.remember(true);
      const before = textarea.value;
      textarea.value = removeText ? '' : attachmentReferences.rebase(before, state.attachments, next);
      state.attachments = next.map((file, index) => ({ ...file, attachmentNumber: index + 1 }));
      textarea.value = attachmentReferences.rebase(textarea.value, next, state.attachments);
      const caret = removeText ? 0 : Math.min(String(before).length, textarea.value.length);
      textarea.setSelectionRange(caret, caret);
      editor.sync(true);
      resize();
      editor.focus(caret, caret);
    };
    editor = window.CamelliaAttachmentEditor.create(textarea, {
      files: () => state.attachments,
      setFiles: next => { state.attachments = next; },
      acceptFiles: files => acceptClipboardFiles(files, message => showMessageEditStatus(state, message, true)),
      removeComposerAttachments: removeAttachmentsFromEdit,
      restoreFiles(files) {
        state.attachments = files;
        editor.sync(true);
        resize();
      },
      showRemove: false,
      showDetachedRemove: true,
    });
    state.editor = editor; editingMessage = state;
    const addAttachmentsToEdit = (paths, { slot } = {}) => {
      if (!Array.isArray(paths)) paths = paths ? [paths] : [];
      const at = slot || editor.selection();
      const next = state.attachments.slice();
      const added = [];
      for (const filePath of paths) {
        if (!filePath) continue;
        if (chatProfile.supportsImages === false && isImagePath(filePath)) {
          showMessageEditStatus(state, 'This engine cannot accept images. Your attachments are retained; switch engines or remove the images to continue.', true);
          continue;
        }
        let file = next.find(item => item.path === filePath);
        if (!file) {
          file = { path: filePath, name: String(filePath).split(/[\\/]/).pop(), isImage: isImagePath(filePath),
            isVideo: isVideoPath(filePath), attachmentNumber: next.length + 1, attachmentId: crypto.randomUUID() };
          next.push(file);
        }
        if (!added.includes(file)) added.push(file);
      }
      if (!added.length) return;
      editor.remember();
      state.attachments = next;
      const refs = added.map(file => attachmentReferences.promptReference(file.attachmentNumber)).join('');
      editor.insert(refs, at, false);
      editor.sync(true);
      resize();
      editor.focus(textarea.selectionStart ?? textarea.value.length);
    };
    for (const field of [textarea, editor.surface]) field.addEventListener('paste', async event => {
      const files = clipboardFiles(event);
      if (event.defaultPrevented) return;
      const slot = editor.selection();
      if (files.length) {
        event.preventDefault();
        let paths = [];
        try { paths = await clipboardFilePaths(files); }
        catch (error) { showMessageEditStatus(state, error?.message || window.CamelliaI18n.t('Could not attach the pasted file.'), true); return; }
        if (paths.length) addAttachmentsToEdit(paths, { slot });
        return;
      }
      const text = event.clipboardData?.getData('text/plain');
      if (!window.CamelliaLongPaste.shouldAttach(text)) return;
      event.preventDefault();
      let result;
      try { result = await window.dshDesktop.savePastedText({ text }); }
      catch (error) { result = { ok: false, error: error?.message }; }
      if (!result?.ok) {
        showMessageEditStatus(state, result?.error || window.CamelliaI18n.t('Could not save the pasted text.'), true);
        return;
      }
      addAttachmentsToEdit([result.attachment.path], { slot });
      showMessageEditStatus(state, window.CamelliaI18n.t('Pasted text is now a .txt attachment · ' + text.length + ' characters'));
    }, true);
    form.addEventListener('dragover', event => {
      event.preventDefault(); form.classList.add('dragging');
    });
    form.addEventListener('dragleave', event => {
      if (!form.contains(event.relatedTarget)) form.classList.remove('dragging');
    });
    form.addEventListener('drop', async event => {
      event.preventDefault(); form.classList.remove('dragging');
      try {
        const paths = await droppedAttachmentPaths(event.dataTransfer);
        if (paths.length) addAttachmentsToEdit(paths);
      } catch (error) {
        showMessageEditStatus(state, error?.message || window.CamelliaI18n.t('Could not add attachments'), true);
      }
    });
    const resize = () => {
      const previousHeight = textarea.offsetHeight;
      textarea.style.height = 'auto';
      textarea.style.height = Math.min(320, Math.max(100, textarea.scrollHeight)) + 'px';
      submit.disabled = !textarea.value.trim() && !state.attachments.length;
      if (textarea.offsetHeight > previousHeight) requestAnimationFrame(() => {
        if (editingMessage === state) controls.scrollIntoView({ block: 'nearest' });
      });
    };
    textarea.oninput = resize;
    textarea.onkeydown = editor.surface.onkeydown = event => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') { event.preventDefault(); cancelMessageEdit(); }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); void resendEditedMessage(state); }
    };
    form.onsubmit = event => { event.preventDefault(); void resendEditedMessage(state); };
    updateConversationControls(); resize(); editor.focus(textarea.value.length);
    controls.scrollIntoView({ block: 'nearest' });
  }

  function resendUserMessage(div) {
    if (editingMessage || sending || conversationBusy() || contextBusy()) return;
    beginMessageEdit(div);
    if (editingMessage?.div !== div) return;
    // A retry replaces the failed attempt. Keep its stale error and edit
    // action out of the transcript while the replacement request runs.
    const failed = div.querySelector('.failed-send');
    if (failed) {
      writeUi('failed-send:' + context.sessionId, null);
      failed.remove();
    }
    void resendEditedMessage(editingMessage);
  }

  function normalizedFailureText(value) {
    return window.CamelliaContextOverflow.recoverySummary(String(value ?? '')).trim();
  }
  function failedCompactionMatches(error) {
    const text = normalizedFailureText(error);
    if (!text) return false;
    return [...chat.querySelectorAll('.context-compaction[data-state="failed"]:not([data-kind="storage"])')]
      .some(row => row.querySelector('.context-recovery')
        && normalizedFailureText(row.dataset.compactionError) === text);
  }
  function shortenRepeatedFailedCompactionError(error) {
    const text = normalizedFailureText(error);
    if (!text) return;
    chat.querySelectorAll('.failed-send[data-state="failed"]').forEach(controls => {
      if (normalizedFailureText(controls.dataset.error) !== text) return;
      const label = controls.querySelector(':scope > span');
      if (label) label.textContent = window.CamelliaI18n.t('Failed to start. Recover the context below, then send again.');
      controls.querySelector('.context-recovery')?.remove();
    });
    const status = editingMessage?.status;
    if (status && normalizedFailureText(status.dataset.error) === text)
      status.textContent = window.CamelliaI18n.t('Could not resend. Recover the context below, then send again.');
  }

  function messageEditErrorText(text) {
    const recovery = window.CamelliaContextOverflow.contextRecoveryText(text);
    if (!recovery && !failedCompactionMatches(text)) return text;
    // The failed compaction notice below already reports this failure and
    // hosts the recovery choices; repeating the full engine message here would
    // show the same error and the same two buttons twice.
    if (chat.querySelector('.context-compaction .context-recovery'))
      return window.CamelliaI18n.t('Could not resend. Recover the context below, then send again.');
    return window.CamelliaContextOverflow.recoverySummary(text) || text;
  }
  function showMessageEditStatus(state, text, error = false) {
    const display = error ? messageEditErrorText(text) : text;
    state.status.dataset.error = error ? String(text ?? '') : '';
    state.status.textContent = display; state.status.hidden = false;
    state.status.classList.toggle('error', error); state.status.setAttribute('role', error ? 'alert' : 'status');
    renderContextRecovery(state.form, error ? text : '');
    state.status.scrollIntoView({ block: 'nearest' });
    state.submit.scrollIntoView({ block: 'nearest' });
    return display;
  }


  function renderUserDetachedAttachments(div, text, atts) {
    const existing = div.querySelector('.message-attachments');
    const referenced = new Set(attachmentReferences.tokenize(String(text || ''), atts)
      .filter(part => part.file).map(part => part.file));
    const detached = atts.filter(file => file && !file.autoOverflow && !referenced.has(file));
    if (!detached.length) {
      if (existing && !existing.closest('.editing')) existing.remove();
      return;
    }
    const tray = existing || document.createElement('div');
    tray.className = 'message-attachments';
    tray.dataset.attachmentCount = String(detached.length);
    tray.setAttribute('role', 'group');
    tray.setAttribute('aria-label', window.CamelliaI18n.t('Message attachments'));
    window.CamelliaChatControls.renderAttachments(tray, detached, {
      preview: file => void openUserAttachment(file),
      collapsible: detached.length > 12,
    });
    if (!existing) div.insertBefore(tray, div.querySelector('.message-actions'));
  }

  function openUserAttachment(file) {
    if (!file) return;
    const path = typeof file === 'string' ? file : file.path;
    if (path) void openFilePreview(path);
  }

  function renderUserBubble(div, text, atts = []) {
    const hasText = Boolean(String(text || '').trim());
    let bubble = div.querySelector('.bubble');
    if (!hasText) {
      bubble?.remove();
      div.classList.add('attachment-only');
      renderUserDetachedAttachments(div, text, atts);
      return;
    }
    if (!bubble) {
      bubble = document.createElement('div');
      bubble.className = 'bubble md';
      div.prepend(bubble);
    }
    bubble.innerHTML = mdRender(text);
    window.CamelliaAttachmentEditor.decorate(bubble, atts, path => void openFilePreview(path));
    div.classList.remove('attachment-only');
    renderUserDetachedAttachments(div, text, atts);
  }

  function setUserMessageContent(div, text, at) {
    div.messageData.text = text;
    div.messageData.at = at;
    renderUserBubble(div, text, div.messageData.attachments || []);
    const time = div.querySelector('.message-actions time');
    if (!time) return;
    if (!at) { time.textContent = ''; time.removeAttribute('datetime'); time.removeAttribute('title'); return; }
    const date = new Date(at);
    time.dateTime = date.toISOString(); time.title = date.toLocaleString();
    time.textContent = messageClock(date);
  }

  function suspendMessageEditor(state, text, at) {
    if (editingMessage === state) editingMessage = null;
    state.form.hidden = true;
    state.div.classList.remove('editing');
    state.div.messageData.attachments = state.attachments;
    setUserMessageContent(state.div, text, at);
  }

  function snapshotMessageEdit(state) {
    if (!state) return null;
    return { state, text: state.textarea.value, attachments: state.attachments.map(file => ({ ...file })),
      originalText: state.div.messageData.text, originalAt: state.div.messageData.at,
      originalAttachments: state.div.messageData.attachments };
  }

  function closeMessageEditAfterRecovery(edit) {
    if (!edit) return;
    if (edit.text !== edit.originalText) suspendedMessageDrafts.set(edit.state.div, edit.text);
    edit.state.div.messageData.attachments = edit.attachments;
    edit.state.form.remove();
    if (editingMessage === edit.state) editingMessage = null;
    edit.state.div.classList.remove('editing');
    updateConversationControls();
  }

  function restoreMessageEditAfterRecoveryFailure(edit) {
    if (!edit || edit.state.sessionId !== context.sessionId || !edit.state.div.isConnected || editingMessage) return false;
    edit.state.attachments = edit.attachments.map(file => ({ ...file }));
    edit.state.div.messageData.attachments = edit.originalAttachments;
    setUserMessageContent(edit.state.div, edit.originalText, edit.originalAt);
    edit.state.form.hidden = false;
    edit.state.div.classList.add('editing');
    editingMessage = edit.state;
    edit.state.textarea.value = edit.text;
    updateConversationControls();
    edit.state.editor.sync(); edit.state.editor.focus(edit.text.length);
    return true;
  }

  // The composer may hold an unrelated draft, so a pending send keeps its own
  // stop action whenever the composer is offering to queue that draft instead.
  function showPendingSend(sessionId, parent, text = 'Restarting this turn…', stopText = 'Stop') {
    const row = document.createElement('div');
    row.className = 'pending-send'; row.setAttribute('role', 'status');
    const label = document.createElement('span'); label.dataset.i18n = '';
    label.textContent = text;
    const stop = document.createElement('button'); stop.type = 'button';
    stop.textContent = stopText; stop.dataset.i18n = '';
    stop.onclick = async () => {
      if (stop.disabled) return;
      stop.disabled = true; label.textContent = window.CamelliaI18n.t('Stopping…');
      try {
        const result = await chatApi.cancel({ sessionId });
        if (result?.ok === false) throw new Error(result.error || 'Could not stop the response');
      } catch (error) {
        if (!row.isConnected) return;
        label.textContent = error.message; label.classList.add('error');
        row.setAttribute('role', 'alert'); stop.disabled = false;
      }
    };
    row.append(label, stop);
    parent.appendChild(row);
    updatePendingSendStops();
    return row;
  }

  function updatePendingSendStops() {
    const composerOwnsStop = sendBtn.dataset.action === 'stop' && !sendBtn.disabled;
    chat.querySelectorAll('.pending-send button').forEach(stop => { stop.hidden = composerOwnsStop; });
  }

  function reopenMessageEditor(state, originalText, originalAt, text, error, isError = true) {
    // The bubble is hidden while the editor is open. Restore the original text
    // so canceling the edit still rolls the transcript back.
    setUserMessageContent(state.div, originalText, originalAt);
    state.form.hidden = false;
    state.div.classList.add('editing');
    editingMessage = state;
    state.textarea.value = text;
    const display = showMessageEditStatus(state, error, isError);
    updateConversationControls();
    state.editor.sync(); state.editor.focus(text.length);
    return display;
  }

  function renderPendingSend(pending) {
    const div = addUser(pending.displayText ?? pending.text, pending.attachments || [], { at: pending.at, scrollToBottom: false });
    div.messageData.pendingSend = pending;
    showPendingSend(pending.sessionId, div, 'Sending…');
    return div;
  }

  function takePendingSendBubble(sendContext) {
    const bubble = [...chat.querySelectorAll('.msg-user')].find(row => row.messageData?.pendingSend?.id === sendContext.id);
    if (!bubble) return null;
    bubble.querySelector('.pending-send')?.remove();
    delete bubble.messageData.pendingSend;
    return bubble;
  }

  function adoptPendingSendUser(ev) {
    const bubble = [...chat.querySelectorAll('.msg-user')].findLast(row => row.messageData?.pendingSend);
    if (!bubble) return false;
    const pending = bubble.messageData.pendingSend;
    bubble.messageData.seq = ev.userSeq;
    if (ev.attachments?.some(item => item.autoOverflow)) syncOverflowAttachments(bubble, ev.attachments);
    delete bubble.messageData.pendingSend;
    bubble.querySelector('.pending-send')?.remove();
    clearPendingSend(pending.sessionId, pending.id);
    return true;
  }

  function pendingSendCommitted(messages, pending) {
    const lastUser = [...messages].reverse().find(row => row.role === 'user' && !row.internal);
    if (!lastUser) return false;
    const text = lastUser.displayText ?? lastUser.text ?? '';
    if (text === (pending.displayText ?? pending.text)) {
      if (Number.isInteger(pending.baselineSeq) && Number.isInteger(lastUser.seq)) return lastUser.seq > pending.baselineSeq;
      if (!Number.isFinite(lastUser.at) || lastUser.at >= pending.at - 5000) return true;
    }
    // The conversation moved past the attempt while its record was stranded.
    return Number.isFinite(lastUser.at) && lastUser.at > pending.at + 5000;
  }

  // A reload forgets the send promise. The compaction failure is then the only
  // notice that the attempt ended, so turn the optimistic row back into a
  // failed send instead of leaving a message that will never be committed.
  function discardRestoredPendingSend(sessionId, error) {
    if (pendingConversationSends.has(sessionId)) return false;
    const saved = persistedPendingSend(sessionId);
    if (!saved) return false;
    clearPendingSend(sessionId, saved.id);
    const attempt = { text: saved.promptText ?? saved.text, displayText: saved.displayText ?? saved.text,
      composerText: saved.text, basePrompt: saved.basePrompt, quotes: saved.quotes || [],
      attachments: saved.attachments || [], at: saved.at, error };
    writeUi('failed-send:' + sessionId, attempt);
    if (sessionId !== context.sessionId) return true;
    [...chat.querySelectorAll('.msg-user')].findLast(row => row.messageData?.pendingSend?.sessionId === sessionId)?.remove();
    showFailedSend(attempt);
    updateConversationControls();
    return true;
  }

  async function resendEditedMessage(state) {
    if (editingMessage !== state || state.sessionId !== context.sessionId) return;
    if (sending) return;
    if (conversationBusy() || contextBusy()) { showMessageEditStatus(state, 'Wait for this conversation to finish or stop it first.', true); return; }
    const draftText = state.textarea.value, text = draftText.trim();
    const atts = state.attachments.filter(item => !item.autoOverflow || text === state.div.messageData.text);
    if (!text && !atts.length) { showMessageEditStatus(state, 'Message cannot be empty', true); return; }
    const originalText = state.div.messageData.text, originalAt = state.div.messageData.at;
    const editedAttachments = atts.slice();
    const pendingSwitch = pendingSwitchFor(state.sessionId);
    const switchNow = Boolean(pendingSwitch && pendingSwitch.engine === harnessId && loadedEngine !== harnessId);
    const sendContext = { sessionId: state.sessionId, openSeq: sessionOpenSeq, dispatched: true, cancelled: false,
      engine: harnessId, ...(switchNow ? { switchMode: pendingSwitch.mode, switchFrom: loadedEngine } : {}) };
    pendingConversationSends.set(state.sessionId, sendContext);
    sending = true; restoringRun = true; acceptSessionEvents = true;
    clearTransientHandoffStatus();
    // Hide the old reply until the backend accepts the revision. Keeping its
    // nodes connected preserves iframe state and resource listeners if the
    // edit is rejected. Actual removal is permanent and triggers disposal.
    const previousReply = new Map();
    for (let node = state.div.nextSibling; node; node = node.nextSibling) {
      previousReply.set(node, { display: node.style?.getPropertyValue('display'),
        priority: node.style?.getPropertyPriority('display') });
      node.style?.setProperty('display', 'none', 'important');
    }
    const discardPreviousReply = () => {
      for (const node of previousReply.keys()) node.remove();
      previousReply.clear();
      // Pending edits keep replies connected for rollback. Once removal is
      // permanent, the usage index must not keep their DOM trees alive.
      for (const [seq, turn] of requestTurns) if (!turn?.isConnected) requestTurns.delete(seq);
    };
    // From here on the message belongs to the conversation, not to the editor.
    // Compaction can hold the request for a while, so the pending row carries
    // the stop action while the request is being accepted.
    suspendMessageEditor(state, text, Date.now());
    const pendingRow = showPendingSend(state.sessionId, state.div, 'Restarting this turn…', 'Stop resending');
    turnEl = null; blocks = {}; pendingTools = {}; todoItems = null; todoPanelEl = null;
    turnEngine = harnessId;
    setRunning(true);
    scrollToLatest();
    updateConversationControls();
    let res;
    try {
      sendContext.dispatched = true;
      res = await chatApi.send({ sessionId: state.sessionId, workspaceId: context.workspaceId, editSeq: state.div.messageData.seq,
        prompt: buildPrompt(text, atts), displayText: text, attachments: atts,
        ...(sendContext.switchMode ? { switchMode: sendContext.switchMode, switchFrom: sendContext.switchFrom } : {}) });
    } catch (error) { res = { ok: false, error: error.message }; }
    if (pendingConversationSends.get(state.sessionId) === sendContext) pendingConversationSends.delete(state.sessionId);
    if (sendContext.openSeq !== sessionOpenSeq) {
      discardPreviousReply();
      pendingRow.remove();
      void sidebar.load();
      if (res?.ok || (res?.engine && pendingSwitchFor(state.sessionId)?.engine === res.engine))
        savePendingSwitch(state.sessionId, null);
      if (!res?.ok) {
        const cancelled = res?.cancelled || window.CamelliaContextOverflow.requestCancelledText(res?.error);
        failedMessageEdits.set(state.sessionId, { seq: state.div.messageData.seq, text: draftText,
          error: cancelled ? 'Cancelled' : 'Could not resend: ' + (res?.error || 'No response from the app'), isError: !cancelled });
      }
      if (context.sessionId === state.sessionId && !loadingSession && !sending) {
        setUserMessageContent(state.div, originalText, originalAt);
        await openHistorySession(state.sessionId);
      }
      updateConversationControls();
      return;
    }
    sending = false;
    if (!res?.ok) {
      if (res?.engine && (res.engine === pendingSwitchFor(state.sessionId)?.engine || res.engine !== loadedEngine)) {
        const adopted = adoptCommittedEngine(state.sessionId, res.engine);
        if (adopted && sendContext.switchMode && res.engine === sendContext.engine)
          void Promise.resolve(window.dshDesktop.conversationSwitch?.({ engine: res.engine,
            sessionId: state.sessionId, navigate: true, inPlace: true })).catch(() => {});
      }
      pendingRow.remove();
      for (let node = state.div.nextSibling; node;) {
        const next = node.nextSibling;
        if (!previousReply.has(node)) node.remove();
        node = next;
      }
      for (const [node, style] of previousReply) {
        if (style.display) node.style.setProperty('display', style.display, style.priority);
        else node.style?.removeProperty('display');
      }
      previousReply.clear();
      restoringRun = false;
      for (const event of eventsDuringRestore.splice(0)) handleEvent(event);
      clearRunStatus();
      setRunning(false);
      turnEl = null; blocks = {}; pendingTools = {}; todoItems = null; todoPanelEl = null;
      const cancelled = res?.cancelled || window.CamelliaContextOverflow.requestCancelledText(res?.error);
      const error = cancelled ? 'Cancelled' : 'Could not resend: ' + (res?.error || 'No response from the app');
      setStatus(reopenMessageEditor(state, originalText, originalAt, draftText, error, !cancelled));
      return;
    }
    discardPreviousReply();
    pendingRow.remove();
    state.form.remove();
    state.div.messageData.seq = res.userSeq;
    state.div.messageData.attachments = editedAttachments;
    renderUserBubble(state.div, text, editedAttachments);
    if (res.overflowAttachments || editedAttachments.some(item => item.autoOverflow))
      syncOverflowAttachments(state.div, res.overflowAttachments || editedAttachments);
    if (sendContext.switchMode || pendingSwitchFor(state.sessionId)) {
      adoptCommittedEngine(state.sessionId, harnessId);
      void Promise.resolve(window.dshDesktop.conversationSwitch?.({ engine: harnessId,
        sessionId: state.sessionId, navigate: true, inPlace: true })).catch(() => {});
    } else loadedEngine = harnessId;
    currentRunId = res.runId; acceptSessionEvents = true;
    followRunOutput = true; restoringRun = false;
    for (const event of eventsDuringRestore.splice(0)) handleEvent(event);
    updateConversationControls(); void sidebar.load();
  }

  function restoreFailedMessageEdit() {
    const failed = failedMessageEdits.get(context.sessionId);
    if (!failed || conversationBusy() || contextBusy()) return;
    const user = [...chat.querySelectorAll('.msg-user')].find(div => div.messageData.seq === failed.seq);
    if (!user) return;
    beginMessageEdit(user);
    if (!editingMessage) return;
    failedMessageEdits.delete(context.sessionId);
    editingMessage.textarea.value = failed.text;
    editingMessage.editor.sync();
    showMessageEditStatus(editingMessage, failed.error, failed.isError !== false);
  }

  function turnMetaHtml() {
    return turnEngine
      ? engineAvatar(turnEngine) + '<span>' + esc(ENGINE_SHORT_NAMES[turnEngine] || turnEngine) + '</span>'
      : chatAvatar + '<span>Assistant</span>';
  }
  function applyTurnMeta() { const meta = turnEl?.querySelector('.turn-meta'); if (meta) meta.innerHTML = turnMetaHtml(); }
  // A turn can receive its final assistant seq only when the result arrives.
  // Keep that row's fork target explicit instead of inferring it from DOM order.
  function setTurnForks(turn, userSeq, assistantSeq, current, engine = turnEngine) {
    if (!turn) return;
    if (!turn.classList?.contains('turn')) return;
    const available = Number.isSafeInteger(userSeq) && Number.isSafeInteger(assistantSeq);
    if (!available) {
      if (turn.messageData) delete turn.messageData.current;
      updateTurnFork(turn);
      return;
    }
    turn.messageData = { ...(turn.messageData || {}), userSeq, assistantSeq, engine, current: Boolean(current) };
    if (available) turn.dataset.userSeq = String(userSeq);
    updateTurnFork(turn);
  }
  // What a finished reply should put on the clipboard: its own visible text, so
  // a folded execution process is not copied together with the answer.
  function turnCopyText(turn) {
    const body = turn?.querySelector('.turn-body');
    if (!body) return '';
    const visible = [...body.children].filter(el => el.classList.contains('md') && !el.closest('.execution-process'));
    const blocks = visible.length ? visible : [...body.querySelectorAll('.md')];
    return blocks.map(el => el.artifactText ?? el.textContent).filter(text => text?.trim()).join('\n\n').trim()
      || turn?.querySelector('.run-result')?.textContent || '';
  }
  function turnFooter(turn, at, readText, forkTurn = null) {
    if (!turn) return null;
    const existing = turn.querySelector('.turn-actions');
    if (existing) return existing;
    const footer = messageActions(at, readText, forkTurn);
    footer.classList.add('turn-actions');
    footer.appendChild(footer.querySelector('time'));
    turn.appendChild(footer);
    updateTurnFork(turn);
    return footer;
  }
  function updateTurnFork(turn) {
    const fork = turn?.querySelector('.message-fork');
    if (!fork) return;
    const data = turn.messageData || {};
    if (!Number.isSafeInteger(data.userSeq) || !Number.isSafeInteger(data.assistantSeq)) {
      fork.hidden = true;
      fork.disabled = true;
      return;
    }
    fork.hidden = false;
    const available = context.sessionId && !forkingFromReply && !loadingSession && !historyOpening && !sending && !switchingEngine
      && Number.isSafeInteger(data.userSeq) && Number.isSafeInteger(data.assistantSeq)
      && !(data.current && running);
    fork.disabled = !available;
    const label = window.CamelliaI18n.t(data.current
      ? 'Wait for this reply to finish before forking from it' : 'Fork from this reply');
    fork.title = label;
    fork.setAttribute('aria-label', label);
  }
  function updateMessageForks() {
    for (const turn of chat.querySelectorAll('.turn')) updateTurnFork(turn);
  }
  // Keep the footer below the result chip and artifact cards, which are appended
  // after a turn's text during and at the end of a run.
  function moveTurnFooter(turn) { const footer = turn?.querySelector('.turn-actions'); if (footer) turn.appendChild(footer); }
  function turnIsEmpty(turn) {
    if (turn?.querySelector('.turn-body')?.childElementCount) return false;
    return !turn.querySelector('.run-result, .turn-artifacts, .question-pending, .question-card');
  }
  // A finished or detached turn cannot receive this run's blocks. Codex sends
  // tool calls only, so a stale reference would leave the transcript blank with
  // the run still marked active. Report the anomaly once and start fresh.
  function turnAcceptsBlocks(turn) {
    if (!turn) return false;
    if (!turn.isConnected) {
      reportRendererDiagnostic('replaced a detached turn while a run was active');
      return false;
    }
    if (turn.querySelector('.run-result, .turn-completion')) {
      reportRendererDiagnostic('replaced a finished turn while a run was active');
      return false;
    }
    return true;
  }
  function ensureTurn() {
    if (!turnAcceptsBlocks(turnEl)) turnEl = null;
    if (turnEl) return turnEl;
    clearEmpty();
    const div = document.createElement('div');
    div.className = 'turn';
    div.innerHTML =
      '<div class="turn-meta">' + turnMetaHtml() + '</div>' +
      '<div class="turn-body"></div>';
    turnFooter(div, Date.now(), () => turnCopyText(div), () => div);
    chat.appendChild(div);
    turnEl = div;
    return div;
  }
  function turnBody() { return ensureTurn().querySelector('.turn-body'); }

  async function showTurnArtifacts(turn, text, files, paths = [], roots = [], process = []) {
    if (!turn || !window.dshDesktop.resolveArtifacts) return;
    const sessionId = context.sessionId;
    const cwd = sidebar.sessions.find(session => session.id === sessionId)?.cwd
      || sidebar.workspaces.find(workspace => workspace.id === context.workspaceId)?.path || '';
    const modelSearch = process.some(entry => /(?:^|__)camellia_find_files$/.test(entry.title || entry.name || ''));
    const namedFiles = new Set(window.CamelliaArtifacts.referencedArtifacts(files || [], text, window.dshDesktop.platform));
    const retainedFiles = files?.filter(file => !file.explicitDelivery || !modelSearch || namedFiles.has(file));
    try {
      const result = await window.dshDesktop.resolveArtifacts({ sessionId, cwd,
        paths: retainedFiles ? retainedFiles.map(file => file.path) : paths,
        explicitPaths: retainedFiles?.filter(file => file.explicitDelivery).map(file => file.path), text, roots });
      if (!turn.isConnected || !result.ok || !result.files.length) return;
      const was = nearBottom();
      turn.querySelector('.turn-artifacts')?.remove();
      const list = document.createElement('div');
      list.className = 'turn-artifacts'; list.setAttribute('role', 'group');
      list.dataset.i18nAttrs = 'aria-label'; list.setAttribute('aria-label', 'Files from this turn');
      const sortedFiles = window.CamelliaArtifacts.sortArtifacts(result.files);
      workPanel.artifacts(sortedFiles);
      const limit = window.CamelliaArtifacts.VISIBLE_ARTIFACT_LIMIT;
      const overflow = document.createElement('details'); overflow.className = 'artifact-overflow';
      const summary = document.createElement('summary');
      const more = document.createElement('span'); more.className = 'artifact-show-more'; more.dataset.i18n = '';
      more.textContent = 'Show ' + (sortedFiles.length - limit) + ' more files';
      const less = document.createElement('span'); less.className = 'artifact-show-less'; less.dataset.i18n = ''; less.textContent = 'Show fewer files';
      summary.append(more, less); overflow.appendChild(summary);
      const labels = { image: 'Image', video: 'Video', audio: 'Audio', text: 'Text', pdf: 'Document', word: 'Document',
        document: 'Document', spreadsheet: 'Spreadsheet', presentation: 'Presentation', package: 'Package' };
      for (const [index, file] of sortedFiles.entries()) {
        const row = document.createElement('div'); row.className = 'artifact-row';
        const open = document.createElement('button'); open.type = 'button'; open.className = 'artifact-file'; open.dataset.path = file.path;
        const icon = document.createElement('span'); icon.className = 'artifact-icon artifact-' + file.kind;
        icon.textContent = file.extension || 'TXT'; icon.setAttribute('aria-hidden', 'true');
        const info = document.createElement('span'); info.className = 'artifact-info';
        const name = document.createElement('strong'); name.textContent = file.name;
        const meta = document.createElement('span');
        const category = document.createElement('span'); category.dataset.i18n = ''; category.textContent = labels[file.kind] || 'Document';
        meta.append(category, ' · ' + [file.extension, formatFileSize(file.size)].filter(Boolean).join(' · '));
        info.append(name, meta); open.append(icon, info);
        open.onclick = () => void openFilePreview(file.path);
        const menu = document.createElement('button'); menu.type = 'button'; menu.className = 'artifact-open';
        menu.setAttribute('aria-haspopup', 'menu'); menu.dataset.i18n = ''; menu.textContent = 'Open with';
        menu.onclick = () => openActionMenu(menu, [
          { label: 'Open in Camellia', run: () => void openFilePreview(file.path) },
          { label: 'Open with system app', run: async () => {
            try { const result = await window.dshDesktop.openFileExternally(file.path); if (!result.ok) setStatus(result.error); }
            catch (error) { setStatus(error.message); }
          } },
          { label: revealLabel(), run: () => void revealFile(file.path) },
        ]);
        row.append(open, menu); (index < limit ? list : overflow).appendChild(row);
      }
      if (sortedFiles.length > limit) list.appendChild(overflow);
      const resultChip = turn.querySelector('.run-result:not(.turn-completion)');
      if (resultChip) resultChip.before(list); else turn.appendChild(list);
      moveTurnFooter(turn);
      maybeScroll(was);
    } catch (error) { if (turn.isConnected) setStatus(error.message); }
  }

  // ---------- P0: run status row ----------
  function statusRow() {
    const t = ensureTurn();
    let el = t.querySelector('.run-status');
    if (!el) {
      // Only the current reply may advertise live work. A replaced turn can
      // still hold a status row after recovery or a delayed start event.
      for (const row of chat.querySelectorAll('.run-status')) row.remove();
      el = document.createElement('div');
      el.className = 'run-status';
      el.setAttribute('role', 'status');
      el.innerHTML = '<span class="pulse"></span><span class="run-text" data-i18n></span><span class="run-clock"></span>';
      t.insertBefore(el, t.querySelector('.turn-body'));
    }
    return el;
  }
  let apiRouteStatus = '';
  function setRunStatus(text) {
    if (!running && !text) return;
    const el = statusRow();
    el.querySelector('.run-text').textContent = pendingQuestion ? 'Waiting for your answer' : apiRouteStatus || text || "Working…";
  }
  function clearRunStatus() {
    for (const el of chat.querySelectorAll('.run-status')) el.remove();
    clearInterval(statusClockTimer);
    statusClockTimer = null;
  }
  function startStatusClock() {
    clearInterval(statusClockTimer);
    statusClockTimer = setInterval(() => {
      const el = turnEl && turnEl.querySelector('.run-status .run-clock');
      if (!el || !runAnchorMs) return;
      const elapsed = Date.now() - runAnchorMs;
      // Same threshold as the DSH frontend: the clock shows only after 15s.
      el.textContent = elapsed >= 15000 ? fmtDuration(elapsed) : '';
    }, 1000);
  }

  // ---------- P0: todo / task panel ----------
  function todoCounts(items) {
    const c = { pending: 0, in_progress: 0, completed: 0 };
    for (const it of items) c[it.status] = (c[it.status] || 0) + 1;
    return c;
  }
  function todoSummaryText(items) {
    const c = todoCounts(items);
    const parts = [];
    if (c.in_progress) parts.push(c.in_progress + " In progress");
    if (c.pending) parts.push(c.pending + " Pending");
    if (c.completed) parts.push(c.completed + " Completed");
    return parts.join(' · ');
  }
  function todoIconSvg(status) {
    if (status === 'completed') {
      return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#22c55e" stroke-width="2"><circle cx="12" cy="12" r="9"/><polyline points="8 12 11 15 16 9"/></svg>';
    }
    if (status === 'in_progress') {
      return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#4176e6" stroke-width="2"><circle cx="12" cy="12" r="9" stroke-dasharray="14 42" stroke-linecap="round"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="1.2s" repeatCount="indefinite"/></circle></svg>';
    }
    return '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#adb2b8" stroke-width="2" stroke-dasharray="3 3"><circle cx="12" cy="12" r="9"/></svg>';
  }
  function ensureTodoPanel() {
    if (todoPanelEl && todoPanelEl.isConnected) {
      chat.appendChild(todoPanelEl);
      return todoPanelEl;
    }
    clearEmpty();
    const el = document.createElement('div');
    el.className = 'todo-panel';
    el.innerHTML =
      '<div class="todo-head">' +
      '  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>' +
      "  <span data-i18n>Task</span><span class=\"todo-counts\"></span>" +
      '  <span class="chev"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg></span>' +
      '</div>' +
      '<div class="todo-list"></div>';
    el.querySelector('.todo-head').addEventListener('click', () => el.classList.toggle('open'));
    chat.appendChild(el); // panel rides at the bottom of the flow, near the live turn
    todoPanelEl = el;
    return el;
  }
  function renderTodoPanel() {
    if (!todoItems || !todoItems.length) {
      if (todoPanelEl) { todoPanelEl.remove(); todoPanelEl = null; }
      return;
    }
    const el = ensureTodoPanel();
    el.querySelector('.todo-counts').textContent = '　' + todoSummaryText(todoItems);
    const list = el.querySelector('.todo-list');
    list.innerHTML = '';
    for (const it of todoItems) {
      const row = document.createElement('div');
      row.className = 'todo-item ' + it.status;
      const active = it.status === 'in_progress' && it.activeForm
        ? '<span class="todo-activeform">' + esc(it.activeForm) + '</span>' : '';
      row.innerHTML = '<span class="todo-icon">' + todoIconSvg(it.status) + '</span><span>' + esc(it.content) + '</span>' + active;
      list.appendChild(row);
    }
  }
  // Whole-list capture from tool inputs (last-wins, same rule as DSH todo projection).
  function captureTodos(name, inputData) {
    const n = String(name || '');
    if (n === 'TodoWrite' && inputData && Array.isArray(inputData.todos)) {
      todoItems = inputData.todos.map((t) => ({
        content: t.content || '', status: t.status || 'pending', activeForm: t.activeForm || '',
      }));
      renderTodoPanel();
      return;
    }
    if (n === 'TaskCreate' && inputData && inputData.subject) {
      if (!todoItems) todoItems = [];
      todoItems.push({
        id: 'tmp-' + Date.now() + '-' + todoItems.length,
        content: inputData.subject,
        activeForm: inputData.activeForm || '',
        status: 'pending',
      });
      renderTodoPanel();
      return;
    }
    if (n === 'TaskUpdate' && inputData && inputData.taskId && todoItems) {
      const it = todoItems.find((x) => x.id === inputData.taskId);
      if (!it) return;
      if (inputData.status === 'deleted') todoItems = todoItems.filter((x) => x !== it);
      else {
        if (inputData.status) it.status = inputData.status;
        if (inputData.subject) it.content = inputData.subject;
        if (inputData.activeForm) it.activeForm = inputData.activeForm;
      }
      renderTodoPanel();
    }
  }
  function captureTaskResultId(name, resultText) {
    // TaskCreate's result carries the real id ("Task #12 created…"); patch the last temp entry.
    if (String(name) !== 'TaskCreate' || !todoItems) return;
    const m = /task\s*#?(\d+)/i.exec(resultText || '');
    if (!m) return;
    const tmp = todoItems.filter((x) => String(x.id || '').startsWith('tmp-')).pop();
    if (tmp) tmp.id = m[1];
  }

  // ---------- blocks ----------
  let replayingLiveSnapshot = false;
  const deferredTurnLayouts = new Map();
  const deferredVisualCards = new Map();

  function appendTurnBlock(el) {
    const body = turnBody();
    (body.processBlocks ||= []).push(el);
    body.processRevision = (body.processRevision || 0) + 1;
    body.appendChild(el);
  }

  function layoutTurnProcess(finished = false, body = turnEl?.querySelector('.turn-body')) {
    const entries = body?.processBlocks;
    if (!entries?.length) return;
    if (replayingLiveSnapshot) {
      deferredTurnLayouts.set(body, finished || deferredTurnLayouts.get(body) === true);
      return;
    }
    const previous = body.processLayout;
    if (previous?.revision === (body.processRevision || 0) && previous.finished === finished) {
      for (const group of previous.sourceGroups) window.CamelliaChatControls.renumberSources(group);
      return;
    }
    const latestThinking = entries.findLast(el => el.classList.contains('think'));
    for (const el of entries) {
      if (el.classList.contains('think') && el !== latestThinking) el.remove();
    }
    const visuals = entries.filter(el => el.classList.contains('visualize-block'));
    const texts = entries.filter(el => {
      if (!el.classList.contains('md')) return false;
      el.markdownHasContent ??= !!(el.textContent.trim() || el.querySelector('.chat-inline-image, .chat-inline-video'));
      return el.markdownHasContent;
    });
    const settled = texts.filter(el => el.dataset.phase !== 'commentary');
    const lastActivity = entries.findLastIndex(el => !el.classList.contains('md') && !el.classList.contains('visualize-block'));
    let answers = settled.slice(-1);
    if (lastActivity >= 0) answers = settled.filter(el => el.dataset.phase === 'final_answer' || entries.indexOf(el) > lastActivity);
    else if (settled.some(el => el.dataset.phase === 'final_answer')) answers = settled.filter(el => el.dataset.phase === 'final_answer');
    // Progress links have their own scope and never consume answer numbers.
    const sourceGroups = [answers, ...texts.filter(el => !answers.includes(el)).map(el => [el])];
    for (const group of sourceGroups) window.CamelliaChatControls.renumberSources(group);
    const visible = [...(finished ? answers : texts.slice(-1)), ...visuals];
    body.processLayout = { revision: body.processRevision || 0, finished, visible, sourceGroups };
    const archived = entries.filter(el => !visible.includes(el) && (!el.classList.contains('think') || el === latestThinking));
    let process = body.querySelector(':scope > .execution-process');
    if (archived.length && !process) {
      process = window.CamelliaChatControls.executionProcess();
      body.prepend(process);
    }
    if (process) {
      const bucket = process.querySelector('.execution-process-body');
      let next = bucket.firstElementChild;
      for (const el of archived) {
        if (el === next) next = next.nextElementSibling;
        else bucket.insertBefore(el, next);
      }
      process.querySelector('.execution-process-count').textContent = entries.filter(el => el.classList.contains('tool-card')).length + ' tool calls';
      if (finished && process.dataset.userExpanded !== 'true') process.open = false;
      process.hidden = !archived.length;
    }
    for (const el of visible) if (el !== body.lastElementChild) body.appendChild(el);
  }

  function makeTextBlock() {
    const el = document.createElement('div');
    el.className = 'md';
    appendTurnBlock(el);
    return el;
  }

  // A standalone Reasoning box. Streaming adds it to the turn; folded and
  // historical blocks place it themselves, so the builder stays detached.
  function buildThinkBlock(statusText, open, live) {
    const el = document.createElement('div');
    el.className = 'think' + (open ? ' open' : '') + (live ? ' live' : '');
    el.innerHTML =
      "<div class=\"think-head\"><span class=\"arrow\">▶</span><span>💭 <span data-i18n>Reasoning</span></span><span class=\"think-status\" data-i18n></span></div>" +
      '<div class="think-body"></div>';
    el.querySelector('.think-status').textContent = statusText;
    el.querySelector('.think-head').addEventListener('click', () => el.classList.toggle('open'));
    return el;
  }

  function makeThinkBlock() {
    const el = buildThinkBlock('In progress…', true, true);
    appendTurnBlock(el);
    return el;
  }

  // Fold reasoning that arrived as text into the chronological process before the answer.
  function foldThinkingBlock(block, thinking) {
    const body = String(thinking || '').trim();
    if (!body) {
      if (block.thinkEl) block.thinkEl.querySelector('.think-body').textContent = '';
      return;
    }
    if (!block.thinkEl) {
      const el = buildThinkBlock('Completed', false, false);
      const entries = turnBody().processBlocks;
      const index = entries.indexOf(block.el);
      entries.splice(index, 0, el);
      const turn = turnBody();
      turn.processRevision = (turn.processRevision || 0) + 1;
      block.el.parentNode?.insertBefore(el, block.el);
      block.thinkEl = el;
      block.el.foldedThinkEl = el;
    } else if (!turnBody().processBlocks.includes(block.thinkEl)) {
      const turn = turnBody(), entries = turn.processBlocks;
      entries.splice(entries.indexOf(block.el), 0, block.thinkEl);
      turn.processRevision = (turn.processRevision || 0) + 1;
    }
    const text = block.thinkEl.querySelector('.think-body');
    if (text.textContent !== body) text.textContent = body;
  }

  function makeToolCard(name, inputData, id) {
    const card = window.CamelliaChatControls.makeToolCard(name, inputData, openFilePreview);
    appendTurnBlock(card.el);
    if (!turnBody().rebuilding) layoutTurnProcess();
    if (id) {
      card.el.dataset.toolId = String(id);
      card.el.toolCard = card;
      pendingTools[id] = card;
    }
    return card;
  }

  function applyVisualizeFill(displayText) {
    const composer = $('input'), value = String(displayText || '').trim().slice(0, 2000);
    if (!composer || !value) return false;
    // A card action may report the same moment twice (pointerdown plus click
    // in older viewers). An identical visible choice is idempotent; a
    // different draft still requires an explicit clear.
    if (composer.value === value) {
      composer.focus();
      return true;
    }
    if (composer.value.trim()) {
      setStatus(window.CamelliaI18n.t('The message already has text. Clear it before applying the card choice.'));
      return false;
    }
    composer.value = value;
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    composer.focus();
    setStatus(window.CamelliaI18n.t('Card choice added to the message.'));
    return true;
  }

  function cardActionDisplayText(action) {
    const parts = [action?.label, action?.title].filter(Boolean);
    return parts.length
      ? (window.CamelliaI18n?.t?.('Card decision') || 'Card decision') + ' · ' + parts.join(' · ')
      : '';
  }

  function applyVisualizeAction(action) {
    const value = {
      cardId: String(action?.cardId || ''),
      title: String(action?.title || ''),
      type: String(action?.type || ''),
      label: String(action?.label || ''),
      payload: action?.payload ?? null,
    };
    let text;
    try {
      text = 'Camellia card action (structured user choice):\n' + JSON.stringify(value)
        + '\nContinue from this choice. If the result changes this card, update the same cardId.';
    } catch {
      setStatus(window.CamelliaI18n.t('The card action could not be serialized.'));
      return false;
    }
    if (text.length > 1900) {
      setStatus(window.CamelliaI18n.t('The card action is too large for the message box.'));
      return false;
    }
    const displayText = cardActionDisplayText(action);
    if (!applyVisualizeFill(displayText || text)) return false;
    showCardActionDraft(action, text);
    setStatus(window.CamelliaI18n.t('Card action added. Send it to continue the loop.'));
    return true;
  }

  function cardActionRow() {
    let row = $('cardActionDraft');
    if (row) return row;
    row = document.createElement('div');
    row.id = 'cardActionDraft';
    row.className = 'card-action-draft';
    row.hidden = true;
    row.innerHTML = '<span class="card-action-draft-mark" aria-hidden="true">◇</span>'
      + '<span class="card-action-draft-copy"><b></b><span></span></span>'
      + '<button type="button" class="card-action-draft-remove" aria-label="Remove card action" data-i18n-attrs="aria-label">×</button>';
    row.querySelector('.card-action-draft-remove').addEventListener('click', () => {
      clearCardActionDraft({ clearComposer: true });
    });
    inputCard.insertBefore(row, input);
    return row;
  }

  function showCardActionDraft(action, text) {
    const row = cardActionRow();
    cardActionDraft = { action, text, displayText: cardActionDisplayText(action) || text };
    row.querySelector('b').textContent = String(action?.label || action?.type || window.CamelliaI18n.t('Card action'));
    row.querySelector('.card-action-draft-copy > span').textContent = String(action?.title || '');
    row.hidden = false;
  }

  function clearCardActionDraft({ clearComposer = false } = {}) {
    const draft = cardActionDraft;
    cardActionDraft = null;
    const row = $('cardActionDraft');
    if (row) row.hidden = true;
    if (clearComposer && draft && input.value === (draft.displayText || draft.text)) {
      input.value = '';
      autoResize();
      updateSendEnabled();
    }
  }
  input.addEventListener('input', () => {
    if (cardActionDraft && !input.value.trim()) clearCardActionDraft();
  });

  function addVisualizeResult(text, body = null, { defer = false } = {}) {
    const card = window.CamelliaVisualize?.parse(text);
    if (!card) return false;
    // Comparing the target against turnBody() used to call ensureTurn(), which
    // created an empty live turn in the middle of a history repaint. Decide
    // before creating anything: an explicit body is live only when it belongs
    // to the current turn.
    const live = !body || body === turnEl?.querySelector('.turn-body');
    const target = body || turnBody();
    if (!target) return false;
    const id = String(card.cardId);
    if (defer) {
      const previous = deferredVisualCards.get(id);
      if (!previous || (card.revision || 0) >= (previous.revision || 0)) deferredVisualCards.set(id, card);
      return 'deferred';
    }
    const selector = '.visualize-block[data-visualize-card-id="' + CSS.escape(id) + '"]';
    // Tool calls in one reply share a slot. A later reply gets its own slot
    // pinned to the revision that reply delivered.
    const mounted = target.querySelector(selector);
    if (live) {
      for (const previous of chat.querySelectorAll(selector)) {
        if (previous !== mounted) previous.archiveVisualize?.(card.revision);
      }
    }
    if (mounted) {
      mounted.updateVisualize?.(card);
      return 'rendered';
    }
    const block = window.CamelliaVisualize.mount(card, {
      sessionId: context.sessionId, engine: harnessId, pinned: true,
      onFill: applyVisualizeFill, onAction: applyVisualizeAction, onStatus: setStatus,
      onDelete: () => {
        for (const previous of chat.querySelectorAll(selector)) previous.showVisualizeDeleted?.();
      },
    });
    noteCardAvailability(card);
    if (live) {
      appendTurnBlock(block);
      layoutTurnProcess();
    } else {
      (target.processBlocks ||= []).push(block);
      target.appendChild(block);
    }
    return 'rendered';
  }

  function flushDeferredVisualCards(body = null) {
    if (!deferredVisualCards.size) return;
    const pending = [...deferredVisualCards.values()];
    deferredVisualCards.clear();
    if (!body?.isConnected) return;
    for (const card of pending) {
      addVisualizeResult({ ok: true, visualize: card }, body);
    }
  }

  function visualizeOutputLabel(visual, fallback) {
    if (visual === 'deferred') return 'Interactive visualization will render when the reply finishes.';
    if (visual) return 'Interactive visualization rendered in the conversation.';
    return fallback;
  }

  function finalizeStreamBlocks() {
    flushBlockRenders();
    for (const key of Object.keys(blocks)) {
      const b = blocks[key];
      if (b.type === 'text') { b.stopped = true; renderBlock(b); }
      if (b.type === 'thinking' && b.el.classList.contains('live')) {
        b.el.classList.remove('live');
        const st = b.el.querySelector('.think-status');
        if (st) st.textContent = "Completed";
        if (!b.userToggled) b.el.classList.remove('open');
      }
      b.el.querySelector('.cursor')?.remove();
    }
    blocks = {};
  }

  function consolidateFinishedTurn() {
    layoutTurnProcess(true);
  }

  // ---------- streaming ----------
  const pendingBlockRenders = new Set();
  let blockRenderFrame = null;
  let blockRenderTimer = null;
  function appendStreamingText(b, delta) {
    if (!b.thinkingStream) {
      b.thinkingStream = window.CamelliaThinkingTags.createStream({ latestOnly: true });
      b.thinkingStream.append(b.raw.slice(0, b.raw.length - delta.length));
      b.resetMarkdown = true;
    }
    b.textState = b.thinkingStream.append(delta, b.raw);
    b.body = b.textState.body;
    if (b.textState.bodyDelta === null) { b.resetMarkdown = true; b.pendingBody = ''; }
    else b.pendingBody += b.textState.bodyDelta;
  }
  function renderBlock(b, layout = true) {
    if (!b.el.isConnected) {
      b.markdown?.dispose(); b.markdown = null;
      b.thinkingStream?.dispose(); b.thinkingStream = null;
      return;
    }
    if (b.type === 'text') {
      if (b.stopped && b.thinkingStream) {
        b.textState = b.thinkingStream.finish();
        b.thinkingStream.dispose(); b.thinkingStream = null;
      }
      const { body, thinking } = b.textState;
      b.body = body;
      foldThinkingBlock(b, thinking);
      if (!(b.stopped && b.el.markdownFinal && b.el.artifactText === body)) {
        if (b.resetMarkdown) { b.markdown?.dispose(); b.markdown = null; }
        if (!b.markdown) {
          b.markdown = window.CamelliaStreamingMarkdown.create(b.el, {
            render: replyMarkdown, codeBlock: renderCodeBlock, onCodeChange: updateStreamingLatex,
          });
          b.markdown.append(body, body);
        } else b.markdown.append(b.pendingBody, body);
        const previousContent = b.el.markdownHasContent;
        if (b.stopped) {
          b.markdown.finish(body); b.markdown = null;
          b.el.markdownHasContent = !!(b.el.textContent.trim() || b.el.querySelector('.chat-inline-image, .chat-inline-video'));
        } else {
          b.markdown.flush(); b.el.markdownHasContent = b.markdown.hasContent;
        }
        if (previousContent !== b.el.markdownHasContent) {
          const turn = turnBody(); turn.processRevision = (turn.processRevision || 0) + 1;
        }
        b.el.artifactText = body;
        b.el.markdownFinal = !!b.stopped;
      }
      b.pendingBody = ''; b.resetMarkdown = false;
    }
    else if (b.type === 'thinking') {
      const body = b.el.querySelector('.think-body');
      if (!body.firstChild) body.appendChild(document.createTextNode(''));
      body.firstChild.appendData(b.raw.slice(b.thinkingRendered || 0));
      b.thinkingRendered = b.raw.length;
    }
    if (layout) layoutTurnProcess();
  }
  function flushBlockRenders() {
    if (blockRenderFrame !== null) cancelAnimationFrame(blockRenderFrame);
    blockRenderFrame = null;
    clearTimeout(blockRenderTimer); blockRenderTimer = null;
    const was = nearBottom(), bodies = new Set();
    for (const b of pendingBlockRenders) {
      renderBlock(b, false);
      const body = b.el.isConnected ? b.el.closest('.turn-body') : null;
      if (body) bodies.add(body);
    }
    pendingBlockRenders.clear();
    for (const body of bodies) layoutTurnProcess(false, body);
    maybeScroll(was);
  }
  function queueBlockRender(b) {
    pendingBlockRenders.add(b);
    if (blockRenderTimer === null && blockRenderFrame === null) {
      blockRenderTimer = setTimeout(() => {
        blockRenderTimer = null;
        blockRenderFrame = requestAnimationFrame(flushBlockRenders);
      }, 50);
    }
  }

  function onBlockStart(b, index) {
    if (textChoiceTimer || (textChoice?.runId === currentRunId && currentRunId != null)) clearTextChoice();
    const was = nearBottom();
    if (b.type === 'text') {
      blocks[index] = { type: 'text', raw: b.text || '', el: makeTextBlock(), pendingBody: '',
        thinkingStream: window.CamelliaThinkingTags.createStream({ latestOnly: true }) };
      appendStreamingText(blocks[index], b.text || '');
      if (b.phase) blocks[index].el.dataset.phase = b.phase;
      queueBlockRender(blocks[index]);
    } else if (b.type === 'thinking') {
      const el = makeThinkBlock();
      el.querySelector('.think-head').addEventListener('click', () => {
        if (blocks[index]) blocks[index].userToggled = true;
      });
      blocks[index] = { type: 'thinking', raw: b.thinking || '', el };
      queueBlockRender(blocks[index]);
    } else if (b.type === 'tool_use') {
      const card = makeToolCard(b.name, b.input, b.id);
      blocks[index] = { type: 'tool', el: card.el, card, inputJson: '' };
    }
    maybeScroll(was);
  }

  function onBlockDelta(delta, index) {
    const b = blocks[index];
    if (!b) return;
    if (delta.type === 'text_delta' && delta.text && b.type === 'text') {
      b.raw += delta.text;
      appendStreamingText(b, delta.text);
      queueBlockRender(b);
      scheduleTextChoice(b, index);
    } else if (delta.type === 'thinking_delta' && delta.thinking && b.type === 'thinking') {
      b.raw += delta.thinking;
      queueBlockRender(b);
    } else if (delta.type === 'input_json_delta' && delta.partial_json && b.type === 'tool') {
      b.inputJson += delta.partial_json;
    }
  }

  function onBlockStop(index) {
    const b = blocks[index];
    if (!b) return;
    const was = nearBottom();
    pendingBlockRenders.delete(b);
    if (!pendingBlockRenders.size) {
      clearTimeout(blockRenderTimer); blockRenderTimer = null;
      if (blockRenderFrame !== null) cancelAnimationFrame(blockRenderFrame);
      blockRenderFrame = null;
    }
    if (b.type === 'thinking') renderBlock(b);
    // A finished thinking segment settles immediately instead of spinning
    // "In progress…" until the turn ends.
    if (b.type === 'thinking' && b.el.classList.contains('live')) {
      b.el.classList.remove('live');
      const st = b.el.querySelector('.think-status');
      if (st) st.textContent = "Completed";
      if (!b.userToggled) b.el.classList.remove('open');
    }
    if (b.type === 'tool' && b.inputJson) {
      let parsed = null;
      try { parsed = JSON.parse(b.inputJson); } catch (_e) { /* keep raw */ }
      b.card.setInput(parsed || b.inputJson);
      captureTodos(b.card.name, parsed);
    }
    if (b.type === 'text') {
      b.stopped = true;
      clearTimeout(textChoiceTimer);
      textChoiceTimer = null;
      renderBlock(b);
      if (b.el.dataset.phase === 'final_answer') offerTextChoice(turnEl, b.body, true, true, b);
    }
    maybeScroll(was);
  }

  function rebuildTurn(content, messageId) {
    // Reconcile the canonical message with completed streaming blocks. Identical
    // text keeps its DOM and user controls, including repeated terminal events.
    finalizeStreamBlocks();
    const was = nearBottom();
    const body = turnBody();
    const processOpen = body.querySelector('.execution-process')?.open;
    const oldEntries = body.processBlocks || [];
    // A native turn contains one assistant message per model call. Only the
    // current message is authoritative here; earlier calls are completed
    // process history and must survive later canonical snapshots.
    const boundary = Math.max(0, Math.min(Number.isInteger(body.processBoundary) ? body.processBoundary : 0, oldEntries.length));
    const stableEntries = oldEntries.slice(0, boundary);
    const currentEntries = oldEntries.slice(boundary);
    const messageKey = messageId == null ? '' : String(messageId);
    // Claude emits one assistant snapshot per content block, and all blocks in
    // one model message share the same message ID. Stable blocks from the same
    // message may be reused for idempotence, but blocks from earlier messages
    // stay distinct even when their text happens to match.
    const canonicalEpoch = body.canonicalEpoch || 0;
    const sameMessageStable = stableEntries.filter(el => messageKey ? el.assistantMessageId === messageKey
      : el.canonicalEpoch !== undefined && el.canonicalEpoch === canonicalEpoch);
    const oldTexts = currentEntries.filter(el => el.classList.contains('md'));
    const folded = new Set(oldTexts.map(el => el.foldedThinkEl).filter(Boolean));
    const oldThinking = currentEntries.filter(el => el.classList.contains('think') && !folded.has(el));
    const oldVisuals = currentEntries.filter(el => el.classList.contains('visualize-block'));
    const reused = new Set(stableEntries);
    body.processBlocks = [...stableEntries];
    for (const visual of oldVisuals) {
      reused.add(visual);
      body.processBlocks.push(visual);
    }
    body.processLayout = null;
    body.processRevision = (body.processRevision || 0) + 1;
    body.rebuilding = true;
    pendingTools = {};
    for (const el of stableEntries) {
      if (el.dataset.toolId && el.toolCard) pendingTools[el.dataset.toolId] = el.toolCard;
    }
    for (const blk of content || []) {
      if (blk.type === 'text' && blk.text) {
        const exact = oldTexts.find(el => !reused.has(el) && el.artifactText === blk.text);
        const { body: text, thinking } = exact ? { body: blk.text, thinking: '' } : splitThinking(blk.text);
        const el = exact || oldTexts.find(el => !reused.has(el))
          || sameMessageStable.find(el => el.classList.contains('md') && el.artifactText === blk.text)
          || makeTextBlock();
        reused.add(el);
        if (!body.processBlocks.includes(el)) body.processBlocks.push(el);
        if (messageKey) el.assistantMessageId = messageKey;
        else el.canonicalEpoch = canonicalEpoch;
        if (blk.phase) el.dataset.phase = blk.phase; else delete el.dataset.phase;
        foldThinkingBlock({ el, thinkEl: el.foldedThinkEl }, thinking);
        if (thinking && el.foldedThinkEl) reused.add(el.foldedThinkEl);
        else delete el.foldedThinkEl;
        if (!el.markdownFinal || el.artifactText !== text) {
          window.CamelliaStreamingMarkdown.reconcile(el, replyMarkdown(text), updateStreamingLatex);
          el.artifactText = text;
          el.markdownFinal = true;
          el.markdownHasContent = !!(el.textContent.trim() || el.querySelector('.chat-inline-image, .chat-inline-video'));
        }
      } else if (blk.type === 'thinking' && blk.thinking) {
        const el = oldThinking.find(el => !reused.has(el) && el.querySelector('.think-body').textContent === blk.thinking)
          || oldThinking.find(el => !reused.has(el))
          || sameMessageStable.find(el => el.classList.contains('think') && el.querySelector('.think-body').textContent === blk.thinking)
          || makeThinkBlock();
        reused.add(el);
        if (!body.processBlocks.includes(el)) body.processBlocks.push(el);
        if (messageKey) el.assistantMessageId = messageKey;
        else el.canonicalEpoch = canonicalEpoch;
        el.classList.remove('open', 'live');
        el.querySelector('.think-status').textContent = "Completed";
        el.querySelector('.think-body').textContent = blk.thinking;
      } else if (blk.type === 'tool_use') {
        captureTodos(blk.name, blk.input);
        const id = blk.id == null ? '' : String(blk.id);
        const existing = id && (currentEntries.find(el => el.classList.contains('tool-card') && el.dataset.toolId === id)
          || stableEntries.find(el => el.classList.contains('tool-card') && el.dataset.toolId === id));
        if (existing) {
          if (!reused.has(existing)) {
            reused.add(existing);
            if (!body.processBlocks.includes(existing)) body.processBlocks.push(existing);
          }
          if (blk.input !== undefined) existing.toolCard?.setInput(blk.input);
          if (messageKey) existing.assistantMessageId = messageKey;
          else existing.canonicalEpoch = canonicalEpoch;
          if (existing.toolCard) pendingTools[id] = existing.toolCard;
        } else {
          const card = makeToolCard(blk.name, blk.input, blk.id);
          if (messageKey) card.el.assistantMessageId = messageKey;
          else card.el.canonicalEpoch = canonicalEpoch;
        }
      }
    }
    body.rebuilding = false;
    for (const el of currentEntries) if (!reused.has(el)) el.remove();
    body.processBoundary = body.processBlocks.length;
    layoutTurnProcess();
    if (processOpen && body.querySelector('.execution-process')) body.querySelector('.execution-process').open = true;
    maybeScroll(was);
  }

  function extractResultText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((c) => (c && c.text) || '').filter(Boolean).join('\n');
    }
    return content ? JSON.stringify(content, null, 2) : '';
  }

  // ---------- status ----------
  function compactionDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const t = window.CamelliaI18n.t;
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return t(seconds === 1 ? '{0} second' : '{0} seconds').replace('{0}', seconds);
    const minutes = Math.floor(seconds / 60);
    const parts = [t(minutes === 1 ? '{0} minute' : '{0} minutes').replace('{0}', minutes)];
    if (seconds % 60) parts.push(t(seconds % 60 === 1 ? '{0} second' : '{0} seconds').replace('{0}', seconds % 60));
    return parts.join(' ');
  }
  // The label is translated in place, so the elapsed time lives beside it and
  // is re-rendered from the stored milliseconds when the language changes.
  function compactionDurationText(element) {
    const duration = compactionDuration(Number(element.dataset.compactionMs));
    element.textContent = element.dataset.running === 'true'
      ? window.CamelliaI18n.t('Elapsed {0}').replace('{0}', duration) : duration;
  }
  let compactionClockTimer = null;
  function refreshCompactionClocks() {
    const rows = chat.querySelectorAll('.context-compaction[data-state="running"], .handoff-progress[data-state="running"]');
    for (const row of rows) {
      const element = row.querySelector('.context-compaction-duration');
      if (!element) continue;
      element.dataset.compactionMs = Math.max(0, Date.now() - Number(row.dataset.compactionStartedAt));
      compactionDurationText(element);
    }
    if (!rows.length) { clearInterval(compactionClockTimer); compactionClockTimer = null; }
  }
  function compactionLabel(compaction) {
    if (compaction.storage) {
      if (compaction.state === 'running') return 'Compacting stored history…';
      if (compaction.state === 'failed') return 'Stored history compaction failed';
      if (compaction.state === 'cancelled') return 'Stored history compaction canceled';
      return compaction.removedRows ? 'Removed {0} transient tool snapshots from stored history.'
        .replace('{0}', compaction.removedRows) : 'No transient tool snapshots found in stored history.';
    }
    if (compaction.state === 'completed' && compaction.fallback) return 'Context compacted: older context omitted';
    const labels = compaction.native ? {
      running: '{0}: compacting context natively…', completed: '{0}: context compacted natively',
      failed: '{0}: native compaction failed. The original conversation is retained.',
      cancelled: '{0}: native compaction canceled. The original conversation is retained.',
    } : { running: 'Compacting context…', completed: 'Context compacted', failed: 'Context compaction failed. The original conversation is retained.', cancelled: 'Context compaction canceled. The original conversation is retained.' };
    return (labels[compaction.state] || labels.running).replace('{0}', ENGINE_SHORT_NAMES[compaction.engine || loadedEngine] || 'Harness');
  }
  window.addEventListener('camellia:language', () => {
    chat.querySelectorAll('.context-compaction-duration').forEach(compactionDurationText);
    renderBackgroundWork();
  });
  function renderCompactionStatus(compaction, historyBefore, { recoverable = true, replay = false } = {}) {
    if (!compaction) return;
    const was = historyBefore === undefined && nearBottom();
    if (historyBefore === undefined && compaction.state === 'running' && !compaction.storage) clearTransientCompactionStatus();
    let row = compaction.seq ? chat.querySelector('.context-compaction[data-seq="' + compaction.seq + '"]') : null;
    if (!row && historyBefore === undefined) row = chat.querySelector(compaction.storage
      ? '.context-compaction[data-kind="storage"]' : '.context-compaction[data-state="running"]:not([data-kind="storage"])');
    // On reload the backend reports the last failed compaction without a
    // message sequence. If history already painted that notice, update it in
    // place instead of appending a second copy at the end of the transcript.
    if (!row && replay && historyBefore === undefined && ['failed', 'cancelled'].includes(compaction.state))
      row = [...chat.querySelectorAll('.context-compaction:not([data-kind="storage"])')].filter(el => el.dataset.state === compaction.state).at(-1) || null;
    if (!row) {
      row = document.createElement('div');
      row.className = 'context-compaction';
      row.setAttribute('role', 'status');
      row.setAttribute('aria-live', 'polite');
      row.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h2m8-18h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-2M9 8h6m-6 4h6m-6 4h3"/></svg><span data-i18n></span>';
      // History paints the notice at its stored sequence. A live marker belongs
      // at the same point in the transcript, so a turn that is still streaming
      // keeps growing below it instead of leaving the marker pinned at the end.
      chat.insertBefore(row, (historyBefore === undefined ? turnEl : historyBefore) || null);
    }
    if (compaction.storage) {
      row.dataset.kind = 'storage';
      if (compaction.state === 'running' && row.dataset.compactionStartedAt !== String(compaction.startedAt)) chat.appendChild(row);
    }
    row.dataset.state = compaction.state;
    if (compaction.seq) row.dataset.seq = compaction.seq;
    const label = compactionLabel(compaction);
    const hasCounts = Number.isSafeInteger(compaction.completedChunks) && compaction.completedChunks >= 0
      && Number.isSafeInteger(compaction.totalChunks) && compaction.totalChunks > 0 && compaction.completedChunks <= compaction.totalChunks;
    const progress = compaction.stage === 'summarizing' && hasCounts && compaction.totalChunksKnown === false
      ? (compaction.summaryPhase === 'reduce' ? 'Merging summaries: {0} chunks completed…' : 'Summarizing context: {0} chunks completed; scanning history…')
        .replace('{0}', compaction.completedChunks)
      : compaction.stage === 'summarizing' && hasCounts
        ? (compaction.summaryPhase === 'reduce' ? 'Merging summaries: {0}/{1} chunks completed…' : 'Summarizing context: {0}/{1} chunks completed…')
          .replace('{0}', compaction.completedChunks).replace('{1}', compaction.totalChunks)
      : compaction.stage === 'summarizing' && Number.isInteger(compaction.chunk)
        ? (compaction.finalChunk ? 'Summarizing context: chunk {0} (last)…' : 'Summarizing context: chunk {0}…').replace('{0}', compaction.chunk)
      : compaction.stage === 'saving' ? 'Saving compacted context…' : label;
    row.querySelector('span').textContent = compaction.state === 'running' ? progress : label;
    let errorEl = row.querySelector('.context-compaction-error');
    if (compaction.state === 'failed' && compaction.error) {
      row.dataset.compactionError = String(compaction.error);
      if (!errorEl) { errorEl = document.createElement('div'); errorEl.className = 'context-compaction-error'; row.appendChild(errorEl); }
      errorEl.textContent = compaction.storage ? compaction.error : window.CamelliaContextOverflow.recoverySummary(compaction.error);
    } else {
      delete row.dataset.compactionError;
      errorEl?.remove();
    }
    if (recoverable && !compaction.storage && compaction.state === 'failed') renderContextRecovery(row, compaction.error, true);
    else row.querySelector('.context-recovery')?.remove();
    // The label is translated in place, so the elapsed time lives beside it
    // instead of inside the translated text node.
    const running = compaction.state === 'running';
    if (running) row.dataset.compactionStartedAt = Number.isFinite(compaction.startedAt) ? compaction.startedAt
      : Number.isFinite(compaction.elapsedMs) ? Date.now() - compaction.elapsedMs : row.dataset.compactionStartedAt || Date.now();
    const durationMs = running ? Math.max(0, Date.now() - Number(row.dataset.compactionStartedAt))
      : compaction.durationMs ?? compaction.totalMs ?? compaction.elapsedMs
        ?? (row.dataset.compactionStartedAt ? Math.max(0, Date.now() - Number(row.dataset.compactionStartedAt)) : NaN);
    let durationEl = row.querySelector('.context-compaction-duration');
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      if (!durationEl) { durationEl = document.createElement('span'); durationEl.className = 'context-compaction-duration'; durationEl.setAttribute('aria-live', 'off'); row.appendChild(durationEl); }
      durationEl.dataset.compactionMs = durationMs;
      durationEl.dataset.running = running;
      compactionDurationText(durationEl);
    } else if (durationEl) durationEl.remove();
    if (!running) delete row.dataset.compactionStartedAt;
    refreshCompactionClocks();
    if (running && !compactionClockTimer) compactionClockTimer = setInterval(refreshCompactionClocks, 1000);
    if (historyBefore === undefined) maybeScroll(was);
  }
  function handoffLabel(handoff) {
    const from = ENGINE_SHORT_NAMES[handoff.from] || handoff.from || '';
    const to = ENGINE_SHORT_NAMES[handoff.to] || handoff.to || '';
    if (handoff.state === 'running')
      return handoff.text || (handoff.mode === 'markdown'
        ? 'Starting a new session in the target engine with the handoff…' : 'Preparing engine…');
    if (handoff.mode === 'direct') {
      if (handoff.state === 'completed') return 'Continuing with {0}'.replace('{0}', to || from || 'Harness');
      return handoff.state === 'cancelled' ? 'Switching harness canceled' : 'Switching harness failed';
    }
    if (handoff.state === 'completed')
      return 'Markdown handoff: {0} → {1}'.replace('{0}', from || 'Harness').replace('{1}', to || 'Harness');
    return handoff.state === 'cancelled' ? 'Markdown handoff canceled' : 'Markdown handoff failed';
  }
  function clearTransientHandoffStatus() {
    chat.querySelectorAll('.handoff-progress[data-state="failed"]:not([data-seq]), .handoff-progress[data-state="cancelled"]:not([data-seq])')
      .forEach(row => row.remove());
  }
  function renderHandoffStatus(handoff, historyBefore, { replay = false } = {}) {
    if (!handoff) return;
    const was = historyBefore === undefined && nearBottom();
    if (historyBefore === undefined && handoff.state === 'running') clearTransientHandoffStatus();
    let row = handoff.seq ? chat.querySelector('.handoff-progress[data-seq="' + handoff.seq + '"]') : null;
    if (!row && historyBefore === undefined) row = chat.querySelector('.handoff-progress[data-state="running"]:not([data-seq])');
    if (!row && replay && historyBefore === undefined && ['failed', 'cancelled'].includes(handoff.state))
      row = [...chat.querySelectorAll('.handoff-progress:not([data-seq])')].filter(el => el.dataset.state === handoff.state).at(-1) || null;
    if (!row) {
      row = document.createElement('div');
      row.className = 'handoff-progress';
      row.setAttribute('role', 'status');
      row.setAttribute('aria-live', 'polite');
      row.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 7h13l-3-3m3 3-3 3M20 17H7l3-3m-3 3 3 3"/></svg><span data-i18n></span>';
      chat.insertBefore(row, (historyBefore === undefined ? turnEl : historyBefore) || null);
    }
    row.dataset.state = handoff.state;
    if (handoff.seq) row.dataset.seq = String(handoff.seq);
    else delete row.dataset.seq;
    row.querySelector('span').textContent = handoffLabel(handoff);
    let errorEl = row.querySelector('.context-compaction-error');
    if (handoff.state === 'failed' && handoff.error) {
      row.dataset.handoffError = String(handoff.error);
      if (!errorEl) { errorEl = document.createElement('div'); errorEl.className = 'context-compaction-error'; row.appendChild(errorEl); }
      errorEl.textContent = handoff.error;
    } else {
      delete row.dataset.handoffError;
      errorEl?.remove();
    }
    let open = row.querySelector('.handoff-open');
    if (handoff.state === 'completed' && handoff.mode === 'markdown' && handoff.file) {
      if (!open) {
        open = document.createElement('button');
        open.type = 'button'; open.className = 'handoff-open'; open.dataset.i18n = ''; open.textContent = 'Open Markdown';
        row.appendChild(open);
      }
      open.onclick = () => window.dshDesktop.conversationOpenHandoff({ sessionId: context.sessionId, file: handoff.file });
    } else open?.remove();
    const running = handoff.state === 'running';
    if (running) row.dataset.compactionStartedAt = Number.isFinite(handoff.startedAt) ? handoff.startedAt
      : Number.isFinite(handoff.elapsedMs) ? Date.now() - handoff.elapsedMs : row.dataset.compactionStartedAt || Date.now();
    const durationMs = running ? Math.max(0, Date.now() - Number(row.dataset.compactionStartedAt))
      : handoff.durationMs ?? handoff.elapsedMs
        ?? (row.dataset.compactionStartedAt ? Math.max(0, Date.now() - Number(row.dataset.compactionStartedAt)) : NaN);
    let durationEl = row.querySelector('.context-compaction-duration');
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      if (!durationEl) { durationEl = document.createElement('span'); durationEl.className = 'context-compaction-duration'; durationEl.setAttribute('aria-live', 'off'); row.appendChild(durationEl); }
      durationEl.dataset.compactionMs = durationMs;
      durationEl.dataset.running = running;
      compactionDurationText(durationEl);
    } else if (durationEl) durationEl.remove();
    if (!running) delete row.dataset.compactionStartedAt;
    refreshCompactionClocks();
    if (running && !compactionClockTimer) compactionClockTimer = setInterval(refreshCompactionClocks, 1000);
    if (historyBefore === undefined) maybeScroll(was);
  }
  function backgroundWorkText(tasks) {
    const first = tasks[0] || {};
    const detail = tasks.length > 1 ? window.CamelliaI18n.t('{0} background tasks').replace('{0}', tasks.length)
      : first.description || first.id || '';
    const uncertain = tasks.some(task => task.status === 'unknown');
    return window.CamelliaI18n.t(uncertain ? 'Background task status unknown · retrying' : running ? 'Background tasks' : 'Reply completed · background work still running') + (detail ? ' · ' + detail : '');
  }
  const backgroundTaskKey = tasks => tasks.map(({ engine, runId, id }) => JSON.stringify([engine, runId, id])).sort().join('\n');
  async function stopBackgroundWork() {
    const sessionId = context.sessionId, tasks = backgroundWork?.tasks || [];
    if (!sessionId || !tasks.length || backgroundStops.get(sessionId)?.pending) return;
    const state = { pending: true, error: '', key: backgroundTaskKey(tasks) }; backgroundStops.set(sessionId, state);
    const targets = tasks.filter(task => task.canStop).map(({ id, engine, runId }) => ({ id, engine, runId }));
    renderBackgroundWork();
    try {
      const result = await window.dshDesktop.conversationCommand({ engine: harnessId, action: 'stop-background-work', payload: { sessionId, tasks: targets } });
      if (!result?.ok) throw new Error(result?.error || 'Could not stop background tasks. Retry.');
    } catch (error) { state.error = error.message; }
    finally {
      state.pending = false;
      if (!state.error) backgroundStops.delete(sessionId);
      if (context.sessionId === sessionId) renderBackgroundWork();
    }
  }
  function renderBackgroundWork() {
    const tasks = backgroundWork?.tasks || [];
    let state = backgroundStops.get(context.sessionId);
    if (state && !state.pending && state.key !== backgroundTaskKey(tasks)) {
      backgroundStops.delete(context.sessionId); state = null;
    }
    const was = nearBottom();
    let row = chat.querySelector('.background-work-status');
    if (!tasks.length) { row?.remove(); return; }
    const text = backgroundWorkText(tasks);
    if (!row) {
      row = document.createElement('div');
      row.className = 'background-work-status';
      row.setAttribute('role', 'status');
      row.setAttribute('aria-live', 'polite');
      row.innerHTML = '<span class="background-work-pulse" aria-hidden="true"></span><span class="background-work-text"></span>'
        + '<button type="button" class="work-action work-stop background-work-stop"></button><span class="background-work-error" role="alert" hidden></span>';
      row.querySelector('.background-work-stop').onclick = () => void stopBackgroundWork();
      chat.appendChild(row);
    }
    row.classList.toggle('background-work-unknown', tasks.some(task => task.status === 'unknown'));
    const label = row.querySelector('.background-work-text');
    const stop = row.querySelector('.background-work-stop');
    stop.hidden = !tasks.some(task => task.canStop);
    stop.disabled = Boolean(state?.pending);
    stop.textContent = window.CamelliaI18n.t(state?.pending ? 'Stopping…' : 'Stop background tasks');
    stop.setAttribute('aria-label', window.CamelliaI18n.t('Stop background tasks'));
    const error = row.querySelector('.background-work-error');
    error.hidden = !state?.error;
    error.textContent = state?.error ? window.CamelliaI18n.t(state.error) : '';
    if (label.textContent !== text) {
      label.textContent = text;
      maybeScroll(was);
    }
  }
  let statusText = '';
  let conversationPhase = '', conversationPhaseSessionId = null;
  const compactionAttempts = new Map();
  const compactionStatusesDuringRestore = [];
  function setStatus(text) { statusText = text; statusLine.textContent = text; }
  // Live-turn state is invisible to the main process. Send the rare anomalies
  // that can hide an active run's execution process to the application log, so
  // one occurrence is enough to explain them.
  function reportRendererDiagnostic(message) {
    try {
      void window.dshDesktop.conversationCommand({ engine: harnessId, action: 'diagnostic', payload: { message } });
    } catch { /* diagnostics must never break the transcript */ }
  }
  function handleConversationStatus(status) {
    let { sessionId, text, compaction, handoff, replay = false } = status;
    if (handoff && handoff.text === undefined && text) handoff = { ...handoff, text };
    if (!replay && (compaction || handoff) && historyOpening && restoringRun && sessionId === context.sessionId) {
      compactionStatusesDuringRestore.push(status);
      return;
    }
    const pending = pendingConversationSends.get(sessionId);
    // Interrupted summary workers can settle after another attempt starts.
    // Their status must not replace the new attempt or restart a stopped clock.
    if (Number.isFinite(compaction?.startedAt)) {
      const previous = compactionAttempts.get(sessionId);
      if (compaction.startedAt < (pending?.at || 0)
          || previous && (compaction.startedAt < previous.startedAt
            || compaction.startedAt === previous.startedAt && previous.state !== 'running' && compaction.state === 'running')) return;
      compactionAttempts.set(sessionId, { startedAt: compaction.startedAt, state: compaction.state });
    }
    // The transcript marker owns the compaction progress. Mirroring its text
    // into the in-turn run row would print the same sentence twice inside the
    // transcript, so the row keeps its own neutral placeholder meanwhile.
    const runText = compaction?.state === 'running' || handoff?.state === 'running' ? 'Working…' : text;
    if (text && compaction?.native && compaction.state === 'running') text = compactionLabel(compaction);
    if (pending) pending.phase = text;
    if (compaction && ['failed', 'cancelled'].includes(compaction.state))
      discardRestoredPendingSend(sessionId, compaction.error || (compaction.state === 'cancelled' ? 'Compaction canceled' : 'Compaction failed'));
    if (handoff && ['failed', 'cancelled'].includes(handoff.state))
      discardRestoredPendingSend(sessionId, handoff.error || (handoff.state === 'cancelled' ? 'Handoff canceled' : 'Handoff failed'));
    if (handoff?.state === 'completed' && handoff.to && sessionId === context.sessionId
        && pendingSwitchFor(sessionId)?.engine === handoff.to) {
      // The handoff commits the new engine before the user's message is sent,
      // so adopt it here even if that message later fails or is cancelled.
      adoptCommittedEngine(sessionId, handoff.to);
    }
    if (sessionId !== context.sessionId) return;
    conversationPhase = text; conversationPhaseSessionId = sessionId;
    updateHandoffStop();
    if (statusText === 'Stopping…') {
      renderCompactionStatus(compaction, undefined, { replay });
      renderHandoffStatus(handoff, undefined, { replay });
      return;
    }
    if (text) {
      setStatus(text);
      if (running || pending) setRunStatus(runText);
    } else if (running) {
      setStatus('Running…');
      setRunStatus('Waiting for the engine to respond…');
    }
    renderCompactionStatus(compaction, undefined, { replay });
    renderHandoffStatus(handoff, undefined, { replay });
  }
  function startRunTicker() {
    runStartedAt = Date.now();
    clearInterval(runTimer);
    runTimer = setInterval(() => {
      if (statusText === 'Stopping…' || pendingQuestion) return;
      setStatus((conversationPhase || 'Running…') + " · Elapsed " + fmtDuration(Date.now() - runStartedAt));
    }, 1000);
    setStatus(conversationPhase || 'Running…');
  }
  function stopRunTicker() {
    clearInterval(runTimer); runTimer = null; conversationPhase = ''; conversationPhaseSessionId = null;
  }

  // ---------- context usage ring ----------
  let modelCtxCaps = new Map();
  let ctxTip = null;
  const CTX_CIRCUMFERENCE = 2 * Math.PI * 5.5;
  function updateCtxRing() {
    const ring = $('ctxRing');
    const { contextTokens } = window.CamelliaComposerUsage;
    if (lastCallUsage && lastCallUsage !== contextUsage && window.CamelliaComposerUsage.contextSample({ lastCallUsage })) {
      contextUsage = lastCallUsage = { ...lastCallUsage, model: currentModel, engine: harnessId };
    }
    const matches = (!contextUsage?.model || contextUsage.model === currentModel)
      && (!contextUsage?.engine || contextUsage.engine === harnessId);
    const usage = matches ? contextUsage : null;
    const limits = accountSubscription()
      ? { contextWindow: accountModels.find(model => model.id === currentModel)?.contextWindow }
      : modelCtxCaps.get(currentModel) || modelCtxCaps.get(currentModel.replace(/:cloud$/, ''));
    const cap = [usage?.context_window, limits?.effectiveWindow, limits?.contextWindow, limits?.maxContext]
      .find(value => Number.isFinite(value) && value > 0);
    const used = usage ? contextTokens(usage) : null;
    // DSH ContextMeter renders only once both pressure and capacity are known.
    // Missing route capacity or missing usage keeps the ring absent.
    if (!usage || !cap) {
      ring.hidden = true;
      $('ctxRingLabel').textContent = '';
      delete ring.dataset.tip;
      ring.removeAttribute('aria-label');
      hideContextTip();
      syncComposerMetricsDock();
      return;
    }
    const pct = Math.min(100, Math.round(used / cap * 100));
    ring.hidden = false;
    $('ctxRingLabel').textContent = pct + '%';
    const reading = window.CamelliaI18n.t('{0} of context used').replace('{0}', pct + '%');
    ring.setAttribute('aria-label', reading);
    $('ctxFill').classList.remove('calculating', 'hot');
    $('ctxFill').style.strokeDasharray = (CTX_CIRCUMFERENCE * pct / 100) + ' ' + CTX_CIRCUMFERENCE;
    ring.dataset.tip = reading;
    positionContextTip();
    if (ctxTip) ctxTip.textContent = reading;
    syncComposerMetricsDock();
  }
  function positionContextTip() {
    if (!ctxTip || !$('ctxRing').dataset.tip) return;
    ctxTip.textContent = $('ctxRing').dataset.tip;
    const rect = $('ctxRing').getBoundingClientRect();
    ctxTip.style.left = Math.max(8, Math.min(innerWidth - ctxTip.offsetWidth - 8,
      rect.left + rect.width / 2 - ctxTip.offsetWidth / 2)) + 'px';
    ctxTip.style.bottom = (innerHeight - rect.top + 8) + 'px';
  }
  function showContextTip() {
    if (contextPanel?.isOpen?.()) return;
    if (!$('ctxRing').dataset.tip) return;
    if (!ctxTip) {
      ctxTip = document.createElement('div');
      ctxTip.className = 'ctx-tip';
      ctxTip.id = 'contextUsageTip';
      ctxTip.setAttribute('role', 'tooltip');
      document.body.appendChild(ctxTip);
    }
    $('ctxRing').setAttribute('aria-describedby', ctxTip.id);
    positionContextTip();
  }
  function hideContextTip() {
    ctxTip?.remove(); ctxTip = null;
    $('ctxRing').removeAttribute('aria-describedby');
  }
  $('ctxRing').addEventListener('mouseenter', showContextTip);
  $('ctxRing').addEventListener('focus', showContextTip);
  $('ctxRing').addEventListener('mouseleave', hideContextTip);
  $('ctxRing').addEventListener('blur', hideContextTip);
  $('ctxRing').addEventListener('click', hideContextTip);
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && ctxTip) hideContextTip(); });
  window.addEventListener('resize', positionContextTip);

  function resultStats(ev, updateUsage = true) {
    const parts = [];
    if (ev.num_turns != null) parts.push(ev.num_turns + " ");
    if (ev.duration_ms != null || updateUsage) parts.push("Elapsed " + (ev.duration_ms != null ? fmtDuration(ev.duration_ms) : fmtDuration(Date.now() - runStartedAt)));
    if (ev.total_cost_usd != null) parts.push('$' + Number(ev.total_cost_usd).toFixed(4));
    if (updateUsage && !ev.composerMetrics) {
      const sample = ev.lastCallUsage || (!lastCallUsage && window.CamelliaComposerUsage.contextSample(ev));
      if (sample) { lastCallUsage = sample; updateCtxRing(); }
    }
    const u = window.CamelliaComposerUsage.normalize(ev.usage);
    if (u) {
      const input = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      parts.push("Input " + fmtTokens(input) + ' tok');
      parts.push("Output " + fmtTokens(u.output_tokens) + ' tok');
      if (u.cache_read_input_tokens) parts.push("Cache hit " + fmtTokens(u.cache_read_input_tokens) + ' tok');
    }
    return parts;
  }
  function apiFailureLabel(failure) {
    return failure ? failure.provider + ' · ' + window.CamelliaI18n.t(failure.reason) : '';
  }
  function apiRouteProgressText(ev) {
    const t = window.CamelliaI18n.t;
    const failure = apiFailureLabel(ev.failure);
    const template = ev.state === 'waiting'
      ? failure ? 'Trying another route through {0}…' : 'Waiting for a response from {0}…'
      : ev.state === 'exhausted' ? 'No available API route. Waiting for the engine to handle the error…'
        : ev.state === 'interrupted' ? 'The provider response was interrupted. Waiting for the engine…' : '';
    const phase = template.includes('{0}') ? t(template).replace('{0}', ev.provider || '') : t(template);
    const progress = [];
    if (Number.isSafeInteger(ev.attempt) && ev.attempt > 1) progress.push(t('Attempt {0}').replace('{0}', ev.attempt));
    if (Number.isFinite(ev.elapsedMs) && ev.elapsedMs >= 1000) progress.push(t('Waited {0}s').replace('{0}', Math.round(ev.elapsedMs / 1000)));
    return phase && (failure ? failure + ' · ' : '') + phase + (progress.length ? ' · ' + progress.join(' · ') : '');
  }

  function runResultChip(ev, updateUsage = true, retrySeq = null) {
    const stopped = ev.subtype === 'stopped';
    const ok = !ev.is_error && ev.subtype !== 'error_max_turns' && !stopped;
    const stats = resultStats(ev, updateUsage);
    const chip = document.createElement('div');
    chip.className = 'run-result ' + (ok ? 'ok' : 'err');
    const errLabel = ev.subtype && ev.subtype !== 'success' ? ev.subtype : 'Error';
    const label = document.createElement('span');
    label.className = 'run-result-text';
    const detail = ok || stopped ? '' : window.CamelliaContextOverflow.recoverySummary(ev.result) || errLabel;
    const stoppedDetail = stopped && apiFailureLabel(ev.apiRouteFailure);
    label.textContent = (stopped ? '■ Stopped' : ok ? '✓ Done' : '✗ ' + detail)
      + (stoppedDetail ? ' · ' + stoppedDetail : '')
      + (stats.length ? ' · ' + stats.slice(0, 3).join(' · ') : '');
    chip.append(label);
    if (!ok && !stopped && ev.subscriptionIssue) {
      const account = document.createElement('button'); account.type = 'button'; account.className = 'run-retry';
      account.textContent = window.CamelliaI18n.t(ev.subscriptionIssue === 'auth' ? 'Subscription accounts' : 'View usage');
      account.onclick = () => window.dshDesktop.openSettingsWindow({ page: 'subscriptions', focus: 'antigravity' });
      chip.append(account);
    }
    if (!ok && !stopped && !ev.submission && Number.isSafeInteger(retrySeq)) {
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'run-retry';
      retry.textContent = window.CamelliaI18n.t('Retry turn');
      retry.title = window.CamelliaI18n.t('Restart this turn from the saved history');
      retry.dataset.retrySeq = String(retrySeq);
      retry.onclick = () => {
        const user = [...chat.querySelectorAll('.msg-user')].at(-1);
        if (!user || user.messageData?.seq !== retrySeq || conversationBusy() || contextBusy()) return;
        resendUserMessage(user);
      };
      chip.append(retry);
    }
    if (!ok && !stopped) renderContextRecovery(chip, ev.result);
    return { chip, stats, stopped, ok };
  }

  function setRunning(v) {
    apiRouteStatus = '';
    running = v;
    updateConversationControls();
    sidebar.updateLabel();
    if (v) {
      lastCallUsage = null;
      startRunTicker();
      // A run started in this view shows its animated placeholder immediately.
      // The engine may stay silent for minutes (long tool runs, compactions or
      // stalled turns), and a status line outside the transcript is not enough
      // evidence that the reply is coming.
      if (!turnAcceptsBlocks(turnEl)) turnEl = null;
      if (!turnEl?.querySelector('.run-status')) setRunStatus('Working…');
    } else {
      stopRunTicker();
    }
    renderComposerMetrics();
    updateCtxRing();
    updateSendEnabled();
    renderBackgroundWork();
  }

  // ---------- event handling ----------
  function closeComputerUseApprovalDialog() {
    const dialog = $('computerUseApprovalDialog');
    if (dialog.open) dialog.close();
    computerUseApprovalTaskId = '';
    computerUseApprovalMode = 'start';
    computerUseApprovalConfirmationId = '';
    computerUseApprovalSignature = '';
    computerUseApprovalBusy = false;
    $('computerUseApprovalStatus').textContent = '';
    $('computerUseApprovalStatus').classList.remove('error');
    $('computerUseApprovalStatus').setAttribute('role', 'alert');
    dialog.querySelectorAll('.question-actions button').forEach(button => { button.disabled = false; });
  }
  function setComputerUseApprovalBusy(busy) {
    computerUseApprovalBusy = busy;
    $('computerUseApprovalDialog').querySelectorAll('.question-actions button').forEach(button => {
      button.disabled = busy;
    });
  }
  function computerUseTargetText(task) {
    const target = task?.target;
    const t = window.CamelliaI18n.t;
    if (!target) return '';
    if (target.kind === 'web') return target.url || '';
    const parts = [];
    if (target.app) parts.push(String(target.app));
    if (Number.isInteger(target.pid)) parts.push('PID ' + target.pid);
    if (Number.isInteger(target.window_id)) parts.push(t('Window') + ' ' + target.window_id);
    return parts.join(' · ');
  }
  function syncComputerUseApprovalDialog(task) {
    const taskId = String(task?.task_id || '');
    if (!taskId) {
      closeComputerUseApprovalDialog();
      return;
    }
    const confirmation = task.confirmation;
    const awaitingApproval = task.status === 'awaiting_approval';
    if (!awaitingApproval && !confirmation) {
      if (computerUseApprovalTaskId === taskId) closeComputerUseApprovalDialog();
      return;
    }
    if (!context.sessionId) return;
    const dialog = $('computerUseApprovalDialog');
    const signature = taskId + ':' + (confirmation ? 'confirm:' + confirmation.id : 'start');
    if (dialog.open && computerUseApprovalSignature === signature) return;
    if (dialog.open) closeComputerUseApprovalDialog();
    const t = window.CamelliaI18n.t;
    const once = $('computerUseApprovalOnce'), session = $('computerUseApprovalSession');
    if (confirmation) {
      computerUseApprovalMode = 'confirmation';
      computerUseApprovalConfirmationId = String(confirmation.id || '');
      once.textContent = t('Allow once');
      if (confirmation.kind === 'upload') {
        session.hidden = true;
        $('computerUseApprovalKind').textContent = t('File upload');
        $('computerUseApprovalTitle').textContent = t('Allow this file upload?');
        const destination = confirmation.url || confirmation.origin || '';
        $('computerUseApprovalTarget').textContent = [
          destination ? t('Upload to') + ': ' + destination : '',
          (confirmation.filePaths || []).join('\n'),
        ].filter(Boolean).join('\n\n');
        $('computerUseApprovalDetail').textContent = t('The website will receive these files. Allow only if you chose them for this task.');
        $('computerUseApprovalGoal').textContent = '';
        $('computerUseApprovalNote').textContent = t('Camellia copies the selected files to a temporary folder for this upload and deletes it afterward.');
      } else {
        session.hidden = false;
        session.textContent = t('Always allow this site in this conversation');
        $('computerUseApprovalKind').textContent = t('Website access');
        $('computerUseApprovalTitle').textContent = t('Allow access to this website?');
        $('computerUseApprovalTarget').textContent = confirmation.url || confirmation.origin || '';
        $('computerUseApprovalDetail').textContent = t('The task wants to open this website. It can read and act on it after you allow.');
        $('computerUseApprovalGoal').textContent = task.lastObservation?.url ? t('Current site') + ': ' + task.lastObservation.url : '';
        $('computerUseApprovalNote').textContent = t("This site can use logins saved in Camellia's web profile.");
      }
    } else {
      computerUseApprovalMode = 'start';
      computerUseApprovalConfirmationId = '';
      session.hidden = false;
      session.textContent = t('Allow for this session');
      once.textContent = t('Allow once');
      $('computerUseApprovalKind').textContent = t(task.kind === 'web' ? 'Web computer use' : 'Desktop computer use');
      $('computerUseApprovalTitle').textContent = t('Allow background computer use?');
      $('computerUseApprovalTarget').textContent = computerUseTargetText(task);
      $('computerUseApprovalDetail').textContent = task.title || t('Background task');
      $('computerUseApprovalGoal').textContent = task.goal || '';
      $('computerUseApprovalNote').textContent = t("Nothing has been opened yet. Allow once approves this task; Allow for this session also skips approval for later tasks in this conversation. Web tasks use Camellia's dedicated browser profile and can use sites you signed in to there.");
    }
    $('computerUseApprovalStatus').textContent = '';
    $('computerUseApprovalStatus').classList.remove('error');
    $('computerUseApprovalStatus').setAttribute('role', 'alert');
    setComputerUseApprovalBusy(false);
    computerUseApprovalTaskId = taskId;
    computerUseApprovalSignature = signature;
    try { dialog.showModal(); } catch { try { dialog.show(); } catch { /* keep the task pending for its timeout */ } }
    $('computerUseApprovalOnce').focus({ preventScroll: true });
  }
  async function decideComputerUseApproval(decision, scope = 'once') {
    if (computerUseApprovalBusy || !computerUseApprovalTaskId || !context.sessionId) return;
    const t = window.CamelliaI18n.t;
    const taskId = computerUseApprovalTaskId, sessionId = context.sessionId;
    const confirmationMode = computerUseApprovalMode === 'confirmation';
    const confirmationId = computerUseApprovalConfirmationId;
    const status = $('computerUseApprovalStatus');
    setComputerUseApprovalBusy(true);
    status.textContent = t('Updating…');
    status.classList.remove('error');
    status.setAttribute('role', 'status');
    try {
      if (!window.dshDesktop.computerUseCommand) throw new Error(t('The computer-use controls need the desktop application.'));
      const result = confirmationMode
        ? await window.dshDesktop.computerUseCommand('confirm', {
          sessionId, taskId, confirmationId, allow: decision === 'approve', scope })
        : await window.dshDesktop.computerUseCommand(decision, { sessionId, taskId, scope });
      if (!result?.ok) throw new Error(result?.error || t('Could not update computer use'));
      const stillCurrent = computerUseApprovalTaskId === taskId;
      if (context.sessionId === sessionId && stillCurrent) closeComputerUseApprovalDialog();
      const nextTask = result.task || result;
      if (context.sessionId === sessionId && stillCurrent && nextTask?.task_id) workPanel.computerUse(nextTask);
      if (context.sessionId === sessionId) setStatus(t(confirmationMode
        ? decision === 'approve'
          ? scope === 'session' ? 'Website allowed for this conversation' : 'Computer use action approved'
          : 'Computer use action denied'
        : decision === 'approve'
          ? scope === 'session' ? 'Computer use approved for this session' : 'Computer use approved'
          : 'Computer use denied'));
    } catch (error) {
      if (context.sessionId !== sessionId || computerUseApprovalTaskId !== taskId) return;
      setComputerUseApprovalBusy(false);
      status.textContent = error.message;
      status.classList.add('error');
      status.setAttribute('role', 'alert');
      setStatus(error.message);
    }
  }
  $('computerUseApprovalOnce').onclick = () => void decideComputerUseApproval('approve');
  $('computerUseApprovalSession').onclick = () => void decideComputerUseApproval('approve', 'session');
  $('computerUseApprovalDeny').onclick = () => void decideComputerUseApproval('deny');
  $('computerUseApprovalDialog').addEventListener('cancel', event => {
    event.preventDefault();
    if (!computerUseApprovalBusy) void decideComputerUseApproval('deny');
  });
  document.addEventListener('keydown', event => {
    const dialog = $('computerUseApprovalDialog');
    if (event.key !== 'Tab' || !dialog.open) return;
    const focusable = [...dialog.querySelectorAll('.question-actions button:not([disabled])')]
      .filter(button => button.getClientRects().length);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (!dialog.contains(document.activeElement)) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  let pendingSyncedHistory = null, syncedHistoryTimer = null;
  function scheduleSyncedHistory(id) {
    pendingSyncedHistory = id;
    if (syncedHistoryTimer) clearTimeout(syncedHistoryTimer);
    syncedHistoryTimer = setTimeout(() => {
      syncedHistoryTimer = null;
      if (pendingSyncedHistory !== id || context.sessionId !== id) return;
      if (running || loadingSession || sending || switchingEngine || historyOpening || messageQueue.length) return;
      pendingSyncedHistory = null;
      void openHistorySession(id, { keepStatus: true, preserveScroll: true });
    }, 0);
  }
  function handleEvent(ev) {
    if (!ev) return;
    if (ev.type === 'conversation:turn-end' && ev.session_id === pendingSyncedHistory) scheduleSyncedHistory(ev.session_id);
    if (ev.type === 'conversation:computer-use') {
      if (ev.session_id === context.sessionId) {
        computerUseEventVersion += 1;
        // Approval is a dedicated decision dialog. The work panel opens only
        // after a task starts and remains the place for progress and controls.
        workPanel.computerUse(ev.task, { open: ev.status === 'started' || ev.status === 'confirmation' || ev.task?.status === 'needs_login' });
        syncComputerUseApprovalDialog(ev.task);
      }
      return;
    }
    if (ev.type === 'gui:subagent') {
      if (restoringRun) { eventsDuringRestore.push(ev); return; }
      if (ev.session_id === context.sessionId) workPanel.update(ev.tasks);
      if (ev.session_id === context.sessionId && ev.requestUsage && Number.isSafeInteger(ev.userSeq)) {
        recordComposerResult(ev);
        const lead = requestTurns.get(ev.userSeq);
        if (lead?.isConnected) window.CamelliaTurnDetails.update(lead, ev.requestUsage);
      }
      return;
    }
    if (ev.type === 'conversation:archived') {
      void sidebar.archivedChanged(ev.session_id, ev.archived !== false);
      return;
    }
    if (ev.type === 'conversation:review-consent') {
      if (ev.session_id === context.sessionId) reviewPanel?.receiveConsent(ev.consent);
      return;
    }
    if (ev.type === 'conversation:review') {
      if (ev.session_id === context.sessionId) {
        reviewPanel?.receive(ev.review);
        workPanel?.refreshReviews?.();
      }
      return;
    }
    if (ev.type === 'conversation:model-changed' && ev.session_id === context.sessionId) {
      // The engine resolved a saved subscription model against the serving
      // account; reload so the composer reports the model that actually runs.
      void loadSettings();
      return;
    }
    if (ev.type === 'conversation:turn-end' && ev.session_id === context.sessionId) {
      void reviewPanel?.refreshContext();
      return;
    }
    if (['conversation:workspaces', 'conversation:read'].includes(ev.type)) { scheduleSidebarLoad(); return; }
    if (ev.type === 'conversation:activity') {
      sidebar.onConversationActivity(ev);
      scheduleSidebarLoad();
      if (restoringRun) { eventsDuringRestore.push(ev); return; }
      if (ev.session_id === context.sessionId) {
        conversationActivity = ev.activity;
        backgroundWork = ev.backgroundWork || null;
        updateConversationControls();
        renderBackgroundWork();
        if (!conversationActivity && !running && statusText === 'Stopping…') setStatus('Stopped');
        if (!conversationActivity) drainMessageQueue();
      }
      return;
    }
    // A /find answered on this computer (or by the paired phone) appends rows
    // without an engine stream, so the open transcript reloads in place.
    if (ev.type === 'conversation:transcript') {
      scheduleSidebarLoad();
      if (restoringRun) { eventsDuringRestore.push(ev); return; }
      if (ev.deleted && ev.session_id === context.sessionId) {
        messageSelection?.exit();
        return;
      }
      // The window that issued the search already reloaded; only a search
      // started elsewhere (for example on the phone) needs this reload.
      if (ev.origin === 'desktop') return;
      if (ev.session_id === context.sessionId && !loadingSession && !sending && !running) void openHistorySession(ev.session_id);
      return;
    }
    if (ev.type === 'conversation:title') {
      if (restoringRun) { eventsDuringRestore.push(ev); return; }
      scheduleSidebarLoad();
      if (ev.session_id === context.sessionId) {
        $('headerTitle').textContent = ev.title;
        $('headerTitle').dataset.titled = '1';
      }
      return;
    }
    if (restoringRun) { eventsDuringRestore.push(ev); return; }
    if (ev.session_id !== context.sessionId) {
      // Already-queued events and new-send buffering can outlive navigation.
      // Output belonging to another conversation is ordinary background work.
      return;
    }
    if (ev.type === 'conversation:remote-queue') { applyRemoteQueue(ev); return; }
    if (ev.type === 'conversation:approval-resolved') {
      const index = permissionQueue.findIndex(request => request.requestId === ev.requestId && request.runId === ev.runId);
      if (index >= 0) {
        permissionQueue.splice(index, 1);
        if (permRequestId === ev.requestId) {
          const text = ev.allow === true ? 'Answers sent' : ev.allow === false ? 'Questions skipped' : 'This request is no longer active';
          finishQuestion(text, ev.allow === true, ev.answers, questionResponseKey(ev));
          setStatus(text);
          permissionSubmission = null;
          permRequestId = null; $('permMask').classList.remove('visible');
          if (permissionQueue.length) showPermissionDialog(permissionQueue[0]);
          else if (running) setRunStatus('Working…');
          return;
        }
      }
      // Live snapshots omit resolved permission requests. The response carries
      // its own questions so navigation can restore the completed card.
      if (ev.questions?.length && currentRunId === ev.runId) renderQuestionResponse(ev, ensureTurn());
      return;
    }
    if (ev.type === 'conversation:started') acceptSessionEvents = true;
    if (ev.engine && ev.engine !== turnEngine) { turnEngine = ev.engine; applyTurnMeta(); }
    if (ev.handoff && ev.type === 'gui:permission') {
      queuePermission(ev); return;
    }
    if (!acceptSessionEvents) return;
    if (ev.type === 'conversation:steered') {
      if (currentRunId !== ev.runId) return;
      clearTextChoice();
      const previousTurn = turnEl;
      const previousStatus = previousTurn?.querySelector('.run-status');
      addUser(ev.displayText ?? ev.prompt, ev.attachments, { seq: ev.userSeq, at: Date.now() });
      turnEl = null;
      if (previousStatus) {
        ensureTurn().insertBefore(previousStatus, turnBody());
        if (turnIsEmpty(previousTurn)) previousTurn.remove();
      }
      return;
    }
    if (ev.type === 'conversation:continued') {
      if (currentRunId !== ev.runId) return;
      clearTextChoice();
      finalizeStreamBlocks();
      clearRunStatus();
      // A continuation is the same task handing off to a new attempt, not a
      // second live worker. Keep the earlier content without its live marker.
      if (turnEl && turnIsEmpty(turnEl)) turnEl.remove();
      if (ev.reason === 'subscription-account-switch') {
        const note = document.createElement('div');
        note.className = 'handoff-notice continuation-notice';
        note.dataset.i18n = '';
        note.textContent = 'Subscription account switched. Continuing with the saved conversation history.';
        chat.appendChild(note);
      }
      turnEl = null; blocks = {}; pendingTools = {};
      setRunning(true);
      return;
    }
    if (ev.type === 'conversation:started') {
      if (ev.composerMetrics) setComposerMetrics(ev.composerMetrics);
      context.draftOnly = false;
      if (ev.runId !== currentRunId) {
        clearTextChoice();
        currentRunId = ev.runId;
        deferredVisualCards.clear();
        turnEl = null; blocks = {}; pendingTools = {};
        if (!ev.background && !adoptPendingSendUser(ev))
          addUser(ev.displayText ?? ev.prompt, ev.attachments, { seq: ev.userSeq, at: Date.now() });
        setRunning(true);
      }
      return;
    }
    if (currentRunId != null && ev.runId != null && currentRunId !== ev.runId) {
      // A live run whose events never reach the transcript is invisible until
      // it finishes; record the first dropped event for each run pair.
      const pair = currentRunId + ':' + ev.runId;
      if (running && pair !== droppedRunReport) {
        droppedRunReport = pair;
        reportRendererDiagnostic('dropped ' + (ev.type || 'event') + ' for run ' + ev.runId
          + ' while the view runs ' + currentRunId);
      }
      return;
    }
    const was = nearBottom();

    if (ev.type === 'gui:api-route') {
      if (!running || statusText === 'Stopping…') return;
      apiRouteStatus = apiRouteProgressText(ev);
      setRunStatus('Working…');
      maybeScroll(was);
      return;
    }

    if (ev.type === 'gui:prompt-queue') {
      handleConversationStatus({ sessionId: ev.session_id, text: 'Background work in progress · request queued' });
      return;
    }

    if (ev.type === 'gui:compaction') {
      handleConversationStatus({ sessionId: ev.session_id, text: ev.state === 'running' ? 'Compacting context…' : '',
        compaction: { state: ev.state, native: ev.native !== false, engine: ev.engine || turnEngine || loadedEngine, seq: ev.compactionSeq,
          durationMs: ev.compactionDurationMs, startedAt: ev.compactionStartedAt, elapsedMs: ev.compactionElapsedMs } });
      contextPanel?.refresh({ includeStatic: true });
      return;
    }

    if (ev.type === 'gui:usage') {
      if (replayingLiveSnapshot) return;
      if (ev.composerMetrics) setComposerMetrics(ev.composerMetrics);
      else {
        const stats = window.CamelliaComposerUsage.normalizeStats(ev.usage?.session_stats);
        if (stats) {
          composerMetrics.sessionStats = stats;
          renderComposerMetrics();
        }
      }
      if (window.CamelliaComposerUsage.contextSample({ lastCallUsage: ev.usage })) {
        if (!ev.composerMetrics) { lastCallUsage = ev.usage; updateCtxRing(); }
        contextPanel?.refresh();
      }
      return;
    }

    if (ev.type === 'system' && ev.subtype === 'init') {
      loadedEngine = harnessId;
      // A native engine id must never replace the conversation the view is
      // showing: every later event carries the conversation id and would then
      // be dropped as another conversation's output.
      if (!context.sessionId) setConversationSessionId(ev.session_id || context.sessionId);
      else if (ev.session_id && ev.session_id !== context.sessionId)
        reportRendererDiagnostic('init reported session ' + ev.session_id + ' while the view holds ' + context.sessionId);
      context.workspaceId = ev.workspaceId || null;
      contextPanel?.refresh({ includeStatic: true });
      sidebar.render();
      scheduleSidebarLoad();
      return;
    }

    if (ev.type === 'gui:message-phase') {
      const block = blocks[ev.index];
      if (block?.type === 'text') {
        block.el.dataset.phase = ev.phase;
        const body = turnBody(); body.processRevision = (body.processRevision || 0) + 1;
        layoutTurnProcess();
        if (ev.phase === 'commentary' && textChoice?.sourceBlock === block) clearTextChoice();
        if (ev.phase === 'final_answer') offerTextChoice(turnEl, block.body, true, true, block);
      }
      return;
    }
    if (ev.type === 'stream_event' && ev.event) {
      const e = ev.event;
      if (e.type === 'message_start') {
        if (!running) setRunning(true);
        const body = turnEl?.querySelector('.turn-body');
        if (body?.processBlocks) {
          body.processBoundary = body.processBlocks.length;
          body.canonicalEpoch = (body.canonicalEpoch || 0) + 1;
        }
        runAnchorMs = Date.now();
        startStatusClock();
        setRunStatus("Working…");
      } else if (e.type === 'content_block_start') {
        const b = e.content_block || {};
        if (conversationPhase === 'Background work in progress · request queued') handleConversationStatus({ sessionId: ev.session_id, text: '' });
        if (b.type === 'thinking') setRunStatus("Thinking…");
        else if (b.type === 'text') setRunStatus("Writing a response…");
        else if (b.type === 'tool_use') setRunStatus("Preparing tool " + (b.name || '') + '…');
        onBlockStart(b, e.index);
      } else if (e.type === 'content_block_delta' && e.delta) {
        onBlockDelta(e.delta, e.index);
      } else if (e.type === 'content_block_stop') {
        const b = blocks[e.index];
        // After the tool call JSON is complete, the tool is executing → richer status.
        if (b && b.type === 'tool' && running) {
          let desc = '';
          try { const d = JSON.parse(b.inputJson || '{}'); desc = d.activeForm || d.description || ''; } catch (_x) { /* partial */ }
          setRunStatus("Running " + b.card.name + (desc ? " (" + desc + ")" : '') + '…');
        }
        onBlockStop(e.index);
      }
      return;
    }

    if (ev.type === 'assistant' && ev.message) {
      if (!replayingLiveSnapshot && ev.message.usage) {
        if (ev.composerMetrics) setComposerMetrics(ev.composerMetrics);
        else { lastCallUsage = ev.message.usage; updateCtxRing(); }
      }
      rebuildTurn(ev.message.content || [], ev.message.id);
      return;
    }

    if (ev.type === 'user' && ev.message) {
      for (const blk of ev.message.content || []) {
        if (blk.type === 'tool_result') {
          const card = pendingTools[blk.tool_use_id];
          const text = extractResultText(blk.content).trim();
          if (card) {
            const visual = addVisualizeResult(text, null, { defer: running });
            card.setOutput(visualizeOutputLabel(visual, text), blk.is_error);
            if (!visual) captureTaskResultId(card.name, text);
          }
          if (running) setRunStatus("Working…");
        }
      }
      maybeScroll(was);
      return;
    }

    if (ev.type === 'gui:permission') {
      queuePermission(ev);
      return;
    }

    if (ev.type === 'gui:tool') {
      if (conversationPhase === 'Background work in progress · request queued') handleConversationStatus({ sessionId: ev.session_id, text: '' });
      const card = pendingTools[ev.id] || makeToolCard(ev.name || "Tool", ev.input, ev.id);
      if (ev.input !== undefined) card.setInput(ev.input);
      if (ev.status === 'completed' || ev.status === 'failed') {
        const visual = addVisualizeResult(ev.output || '', null, { defer: running });
        card.setOutput(visualizeOutputLabel(visual, ev.output || ''),
          ev.is_error || ev.status === 'failed');
      }
      if (ev.permissionBlocked && !seenPermissionBlocks.has(ev.runId + ':' + ev.id)) {
        seenPermissionBlocks.add(ev.runId + ':' + ev.id);
        const dialog = $('permissionBlockedDialog');
        $('permissionBlockedDetail').textContent = ev.output || '';
        if (!dialog.open) dialog.showModal();
      }
      if (running) setRunStatus(ev.status === 'in_progress' ? "Running " + (ev.name || card.name) + '…' : "Working…");
      maybeScroll(was);
      return;
    }
    if (ev.type === 'gui:plan') {
      todoItems = (ev.entries || []).map(entry => ({ content: entry.content, status: entry.status }));
      renderTodoPanel();
      return;
    }
    // The Google subscription bridge pins its model and effort at launch, so
    // it reports no native config options; the model menu owns the levels.
    if (ev.type === 'gui:config' && harnessId !== 'claude' && !googleSubscription()) {
      // API efforts are pinned in the route. A CLI's internal default is not
      // the selected provider effort and must not replace the composer value.
      if (!accountSubscription()) { applyApiLevels(); return; }
      const thinking = (ev.options || []).find(option => ['thinking', 'reasoning_effort'].includes(option.id));
      if (!thinking?.options?.length) applyApiLevels();
      else LEVELS.splice(0, LEVELS.length, { id: '', label: 'Default' },
        ...thinking.options.map(option => ({ id: option.value,
          label: String(option.name || option.value).replace(/^Thinking\s+/i, '') })));
      currentLevel = thinking?.currentValue || '';
      renderModelPill();
      return;
    }

    if (ev.type === 'prompt_suggestion' || (ev.type === 'system' && ev.subtype === 'prompt_suggestion')) {
      const text = ev.suggestion || ev.message || '';
      if (text && !running) showSuggestion(text);
      return;
    }

    if (ev.type === 'result') {
      const viewport = chatScroll.getBoundingClientRect();
      const readingEntry = followRunOutput ? null : [...(turnEl?.querySelectorAll('.execution-process[open] .execution-process-body > *') || [])]
        .find(el => { const rect = el.getBoundingClientRect(); return rect.bottom > viewport.top && rect.top < viewport.bottom; });
      const readingTop = readingEntry?.getBoundingClientRect().top;
      finishQuestion(ev.subtype === 'stopped' ? 'Stopped' : 'This request is no longer active');
      permissionSubmission = null;
      permRequestId = null;
      permissionQueue.length = 0;
      $('permMask').classList.remove('visible');
      finalizeStreamBlocks();
      const completedBody = turnEl?.querySelector('.turn-body')
        || (deferredVisualCards.size ? turnBody() : null);
      flushDeferredVisualCards(completedBody);
      clearRunStatus();
      consolidateFinishedTurn();
      const { chip, stats, stopped, ok } = runResultChip(ev, true, ev.userSeq);
      recordComposerResult(ev);
      for (const card of Object.values(pendingTools)) if (!card.finished) card.setOutput(stopped ? 'Stopped before a tool result was received.' : 'No tool result was received before the response ended.', true);
      // A turn that ends without any visible block means its output was never
      // attached to the transcript. A detached turn cannot be repaired in
      // place, so repaint the stored reply after recording it.
      if (!turnEl?.isConnected || !turnEl.querySelector('.turn-body')?.childElementCount) {
        const detached = Boolean(turnEl && !turnEl.isConnected);
        reportRendererDiagnostic('completed a turn with no visible content: '
          + (detached ? 'detached turn' : turnEl ? 'empty turn' : 'no turn'));
        const sessionId = context.sessionId;
        if (detached && sessionId && !restoringRun && !loadingSession && !sending && !switchingEngine) {
          setTimeout(() => {
            if (context.sessionId !== sessionId || running || loadingSession || sending || switchingEngine
                || historyOpening || messageQueue.length) return;
            void openHistorySession(sessionId);
          }, 0);
        }
      }
      (turnEl || chat).appendChild(chip);
      if (turnEl?.isConnected && Number.isSafeInteger(ev.assistantSeq)) {
        turnEl.dataset.seq = String(ev.assistantSeq);
        setTurnForks(turnEl, ev.userSeq, ev.assistantSeq, false, turnEngine || ev.engine);
        if (messageSelection?.isSelecting()) messageSelection.refresh();
      }
      if (turnEl?.isConnected) goalUI.placeStatus?.(turnEl);
      updateMessageForks();
      moveTurnFooter(turnEl);
      const requestUsage = ev.requestUsageLead && ev.requestUsage?.breakdown ? ev.requestUsage : null;
      if (ev.requestUsageLead && Number.isSafeInteger(ev.userSeq)) requestTurns.set(ev.userSeq, turnEl);
      else if (Number.isSafeInteger(ev.userSeq) && ev.requestUsage) {
        const lead = requestTurns.get(ev.userSeq);
        if (lead?.isConnected && lead !== turnEl) window.CamelliaTurnDetails.update(lead, ev.requestUsage);
      }
      window.CamelliaTurnDetails.render(turnEl, { ...ev, ...ev.turnMetrics, requestUsage });
      if (ev.session_id) {
        setConversationSessionId(ev.session_id);
        context.workspaceId = ev.workspaceId || null;
      }
      const artifactTools = Object.values(pendingTools).filter(card => card.finished && !card.failed);
      void showTurnArtifacts(turnEl, Array.from(turnEl?.querySelectorAll('.md') || []).map(element => element.artifactText || '').join('\n'), ev.artifacts,
        artifactTools.flatMap(card => window.CamelliaArtifacts.toolPaths(card.name, card.inputData)),
        artifactTools.flatMap(card => window.CamelliaArtifacts.toolRoots(card.inputData)
          .concat(window.CamelliaArtifacts.toolDirectories(card.inputData))), artifactTools);
      setStatus((stopped ? "Stopped · " : ok ? '' : "Error · ") + stats.join(' · '));
      const completedTurn = turnEl;
      turnEl = null;
      pendingTools = {};
      setRunning(false);
      // Completion replaces the live status/summary above an open process.
      // Keep its visible record fixed even though that header changes height.
      if (readingEntry?.isConnected && !followRunOutput)
        chatScroll.scrollTo({ top: chatScroll.scrollTop + readingEntry.getBoundingClientRect().top - readingTop, behavior: 'instant' });
      currentRunId = null;
      scheduleSidebarLoad();
      void gitUI.refresh(true);
      contextPanel?.refresh({ includeStatic: true });
      maybeScroll(was);
      drainMessageQueue();
      if (ok && !messageQueue.length && !goalUI.isActive()) {
        const finalText = answerText(ev.outputBlocks?.filter(block => block.phase === 'final_answer').at(-1)?.text || ev.result);
        if (!offerTextChoice(completedTurn, finalText, true)) clearTextChoice();
      } else clearTextChoice();
      return;
    }
  }

  // ---------- send ----------
  function buildPrompt(text, atts) {
    if (!atts.length) return text;
    const lines = attachmentReferences.numbered(atts).map(({ file, number }) => {
      const tag = attachmentReferences.promptReference(number);
      if (file.kind === 'conversation') return tag + ' [Attached Camellia conversation handoff; read this overview first and consult the linked full transcript in bounded sections only as needed] ' + file.path;
      return tag + (file.isImage ? ' (image; inspect its contents directly)' : '') + ' ' + file.path;
    });
    const base = text || (atts.some(a => a.kind === 'conversation')
      ? 'Continue the attached Camellia conversation from where it stopped. Read its handoff overview, inspect current files and state, and consult the linked full transcript in bounded sections only when needed. Avoid repeating completed actions.'
      : 'Please review and process these attachments.');
    return base + '\n\n' + lines.join('\n');
  }

  function updateSendEnabled() {
    // In /find mode an empty composer is a real request, so the button stays
    // live instead of collapsing into the stop action.
    const findReady = typeof findUI !== 'undefined' && findUI.isDraft();
    const hasMessage = Boolean(input.value.trim() || attachments.length || textQuotes?.hasQuotes() || findReady);
    const pendingSend = pendingConversationSend();
    // Armed Goals keep the shared conversation busy while waiting, but have
    // no live reply to queue behind. New instructions can wake the same Goal.
    const active = running || Boolean(pendingSend) || (Boolean(conversationActivity) && !goalUI.waitingId?.());
    sendBtn.classList.toggle('stop', active && !hasMessage);
    sendBtn.classList.toggle('queue', active && hasMessage);
    const action = active && !hasMessage ? 'stop' : active ? 'queue' : 'send';
    sendBtn.title = action === 'stop' ? 'Stop' : action === 'queue' ? 'Queue message' : 'Send';
    if (sendBtn.dataset.action !== action) {
      sendBtn.dataset.action = action;
      sendBtn.innerHTML = action === 'stop'
        ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
    }
    const handoffHere = handoffSessions.has(context.sessionId);
    sendBtn.disabled = (handoffHere && !active) || (loadingSession && !(active && !hasMessage)) || (sending && !(pendingSend && (hasMessage || (active && !hasMessage)))) || (Boolean(editingMessage) && !(pendingSend && active && !hasMessage)) || (!active && goalUI.isActive() && !goalUI.waitingId?.()) || (!active && !hasMessage);
    updatePendingSendStops();
    renderMessageQueue();
  }

  function canSteerQueuedMessage() {
    return !drainingQueue && !sending && !loadingSession && !switchingEngine && !editingMessage && !pendingConversationSend()
      && (running ? Boolean(currentRunId) : Boolean(goalUI.waitingId?.()));
  }

  function clearTransientCompactionStatus() {
    chat.querySelectorAll('.context-compaction:not([data-kind="storage"])[data-state="failed"], .context-compaction:not([data-kind="storage"])[data-state="cancelled"]').forEach(row => {
      if (!row.dataset.seq) row.remove();
      else row.querySelector('.context-recovery')?.remove();
    });
    // Also clean up startup chips created by older versions of the renderer.
    chat.querySelectorAll('.run-result.err').forEach(row => {
      if (row.dataset.sendFailure || /^Failed to start: /.test(row.textContent)) row.remove();
    });
  }

  async function steerUnifiedQueuedMessage(message) {
    const sessionId = context.sessionId, openSeq = sessionOpenSeq;
    const goalId = running ? undefined : goalUI.waitingId?.();
    sending = true; updateSendEnabled();
    setStatus('Sending instruction…');
    try {
      const result = await chatApi.messageQueueSteer({
        sessionId,
        queueId: message.id,
        ...(running && currentRunId ? { runId: currentRunId } : {}),
        ...(goalId ? { goalId } : {}),
      });
      if (!result?.ok) throw new Error(result?.error || 'The instruction was not accepted.');
      if (context.sessionId !== sessionId || sessionOpenSeq !== openSeq) return;
      applyRemoteQueue(result);
      setStatus('Instruction accepted by the active turn');
    } catch (error) {
      if (context.sessionId === sessionId && sessionOpenSeq === openSeq) setStatus(error.message);
    } finally {
      if (context.sessionId === sessionId && sessionOpenSeq === openSeq) {
        sending = false; updateSendEnabled();
      }
    }
  }

  async function steerQueuedMessage(message, { local = true } = {}) {
    if (!canSteerQueuedMessage()) return;
    if (!local) {
      await steerUnifiedQueuedMessage(message);
      return;
    }
    if (!messageQueue.includes(message)) return;
    if (!running) {
      // Waiting Goals have no live run to steer. Send the selected entry through
      // the Goal handoff, keeping its queue and draft tied to this conversation.
      const queue = messageQueue, key = draftKey(), openSeq = sessionOpenSeq;
      drainingQueue = true; updateSendEnabled();
      try {
        if (await send(message)) {
          const index = queue.indexOf(message);
          if (index !== -1) queue.splice(index, 1);
          saveMessageQueue(key, queue);
        }
      } catch (error) {
        if (openSeq === sessionOpenSeq) setStatus(error.message || 'Could not send the queued message');
      } finally {
        if (openSeq === sessionOpenSeq) {
          drainingQueue = false; updateSendEnabled(); drainMessageQueue();
        }
      }
      return;
    }
    const text = message.text, displayText = message.displayText || text, atts = message.attachments.slice();
    if (goalUI.isDraft() || typeof findUI !== 'undefined' && findUI.isDraft()) { setStatus('Finish this command before sending instructions.'); return; }
    const sessionId = context.sessionId, runId = currentRunId, openSeq = sessionOpenSeq;
    sending = true; updateSendEnabled();
    setStatus('Sending instruction…');
    try {
      const result = await chatApi.steer({ sessionId, runId, prompt: buildPrompt(text, atts), displayText, attachments: atts });
      if (!result?.ok) throw new Error(result?.error || 'The instruction was not accepted.');
      if (context.sessionId !== sessionId || sessionOpenSeq !== openSeq) return;
      const index = messageQueue.indexOf(message);
      if (index !== -1) messageQueue.splice(index, 1);
      saveMessageQueue();
      setStatus('Instruction accepted by the active turn');
    } catch (error) {
      if (context.sessionId === sessionId && sessionOpenSeq === openSeq) setStatus(error.message);
    } finally {
      if (context.sessionId === sessionId && sessionOpenSeq === openSeq) {
        sending = false; updateSendEnabled(); drainMessageQueue();
      }
    }
  }

  async function send(queuedMessage = null) {
    const pendingSend = pendingConversationSend();
    const handoffHere = handoffSessions.has(context.sessionId);
    const pendingSwitch = pendingSwitchFor(context.sessionId);
    const composerHasMessage = Boolean(input.value.trim() || attachments.length || textQuotes?.hasQuotes());
    if ((loadingSession && !((running || conversationActivity || pendingSend) && !queuedMessage && !composerHasMessage))
        || (sending && !(pendingSend && !queuedMessage))) return;
    const waitingGoalId = goalUI.waitingId?.();
    const active = running || Boolean(pendingSend) || (Boolean(conversationActivity) && !waitingGoalId);
    if (active && !queuedMessage) {
      if ((input.value.trim() || attachments.length || textQuotes?.hasQuotes()) && (editingMessage || switchingEngine || handoffHere)) return;
      if (input.value.trim() || attachments.length || textQuotes?.hasQuotes()) { void queueComposerMessage(); return; }
      const stopSessionId = context.sessionId, stopRunId = currentRunId, stopOpenSeq = sessionOpenSeq;
      if (messageQueue.length) setMessageQueuePaused(true);
      setStatus("Stopping…");
      try {
        const pending = pendingConversationSend();
        if (pending && !pending.dispatched) { pending.cancelled = true; return; }
        const result = await chatApi.cancel({ sessionId: stopSessionId, ...(running && !pending ? { runId: stopRunId } : {}) });
        if (result?.ok === false) throw new Error(result.error || 'Could not stop the response');
      } catch (error) {
        if (context.sessionId === stopSessionId && currentRunId === stopRunId && sessionOpenSeq === stopOpenSeq && statusText === 'Stopping…') {
          setStatus(error.message || 'Could not stop the response');
        }
      }
      return;
    }
    if (editingMessage || handoffHere || !canChangeContext() || (conversationBusy() && !waitingGoalId)) return;
    if (context.sessionId && loadedEngine !== harnessId) {
      if (!pendingSwitch || pendingSwitch.engine !== harnessId) {
        // A conversation keeps its own harness unless the user deliberately
        // chose another one in the selector. Reopen stale harness state.
        await openHistorySession(context.sessionId);
        return;
      }
    }
    const text = queuedMessage ? queuedMessage.text : input.value.trim();
    const quoteDraft = queuedMessage ? [] : textQuotes?.getQuotes() || [];
    const sentQuotes = queuedMessage?.quotes || quoteDraft;
    const actionDraft = typeof cardActionDraft !== 'undefined' ? cardActionDraft : null;
    const basePrompt = queuedMessage ? queuedMessage.basePrompt ?? text
      : actionDraft && actionDraft.displayText === text ? actionDraft.text : text;
    const actionPrompt = queuedMessage ? text
      : textQuotes?.composePrompt(basePrompt, quoteDraft) ?? basePrompt;
    const displayText = queuedMessage?.displayText
      || (textQuotes?.composeDisplayText(text, quoteDraft) ?? text);
    if (!queuedMessage && typeof findUI !== 'undefined' && findUI.isDraft()) {
      // An empty composer is a valid search here: it lists the files recent
      // conversations produced, for a user who cannot name what they want.
      input.value = '';
      autoResize();
      updateSendEnabled();
      await findUI.run(text);
      saveDraft();
      return;
    }
    if (!queuedMessage && goalUI.isDraft()) {
      // Goal draft mode turns the composer into the goal starter; attachments
      // stay put for the following message.
      if (!text) return;
      input.value = '';
      autoResize();
      const goalDraftKey = draftKey(), newGoal = !context.sessionId;
      const started = await goalUI.startFromComposer(text, harnessId === 'codex' && newGoal ? { fastMode: currentFastMode } : {});
      if (started) writeUi('draft:' + goalDraftKey, {});
      return;
    }
    const atts = queuedMessage ? queuedMessage.attachments : attachments.slice();
    if (!actionPrompt && !atts.length) return;
    if (chatProfile.supportsImages === false && atts.some(a => a.isImage)) {
      setStatus('This engine cannot accept images. Your attachments are retained; switch engines or remove the images to continue.');
      return;
    }
    saveDraft();
    const sentDraftKey = draftKey();
    if (context.sessionId) {
      writeUi('failed-send:' + context.sessionId, null);
      chat.querySelectorAll('.failed-send').forEach(row => {
        const message = row.closest('.msg-user');
        if (message?.messageData?.seq) row.remove(); else message?.remove();
      });
      clearTransientCompactionStatus();
      clearTransientHandoffStatus();
    }
    const sentAt = Date.now();
    const baselineSeq = [...chat.querySelectorAll('.msg-user')].reduce((max, row) =>
      Number.isSafeInteger(row.messageData?.seq) ? Math.max(max, row.messageData.seq) : max, 0);
    const switchNow = Boolean(pendingSwitch && pendingSwitch.engine === harnessId && loadedEngine !== harnessId);
    const sendContext = { id: newSendId(), text, displayText, promptText: actionPrompt, basePrompt, quotes: sentQuotes,
      attachments: atts.slice(), at: sentAt, baselineSeq,
      sessionId: context.sessionId || null, workspaceId: context.workspaceId, engine: harnessId,
      fork: Boolean(pendingForkId), openSeq: sessionOpenSeq, dispatched: false, cancelled: false, fastMode: currentFastMode,
      ...(switchNow ? { switchMode: pendingSwitch.mode, switchFrom: loadedEngine } : {}),
      ...(waitingGoalId ? { goalId: waitingGoalId } : {}) };
    if (sendContext.sessionId && !sendContext.fork) {
      latestConversationSends.set(sendContext.sessionId, sendContext.id);
      pendingConversationSends.set(sendContext.sessionId, sendContext);
      savePendingSend(sendContext);
    }
    sending = true;
    turnEngine = harnessId;
    if (!queuedMessage) followRunOutput = true;
    restoringRun = true;
    if (!queuedMessage) {
      input.value = '';
      textQuotes?.clear();
      if (typeof clearCardActionDraft === 'function') clearCardActionDraft();
      attachments = [];
      renderAttachments();
      autoResize();
    }
    chat.querySelector('.switch-hint')?.remove();
    clearTextChoice();
    const userMessage = addUser(displayText, atts, { at: sentAt, scrollToBottom: !queuedMessage });
    setRunning(true);
    setRunStatus('Working…');
    updateSendEnabled();
    acceptSessionEvents = true;
    sidebar.render();
    if (pendingConversationSend()) saveDraft();
    let res;
    try {
      const settings = await chatApi.getSettings({ sessionId: sendContext.sessionId }, sendContext.engine);
      if (sendContext.cancelled) throw new Error('Request canceled before sending');
      sendContext.dispatched = true;
      if (sendContext.openSeq === sessionOpenSeq && (!sendContext.sessionId || sendContext.fork)) watchConversation(true);
      res = await chatApi.send({
        prompt: queuedMessage?.prompt || buildPrompt(actionPrompt, atts),
        displayText,
        attachments: atts,
        sessionId: sendContext.sessionId,
        workspaceId: sendContext.workspaceId,
        fork: sendContext.fork,
        ...(sendContext.switchMode ? { switchMode: sendContext.switchMode, switchFrom: sendContext.switchFrom } : {}),
        ...(sendContext.goalId ? { goalId: sendContext.goalId } : {}),
        ...(sendContext.engine === 'codex' && !sendContext.sessionId ? { fastMode: sendContext.fastMode } : {}),
        settings,
      }, sendContext.engine);
    } catch (err) { res = { ok: false, error: err.message }; }
    if (sendContext.sessionId && !sendContext.fork && latestConversationSends.get(sendContext.sessionId) !== sendContext.id)
      return Boolean(res.ok);
    if (pendingConversationSends.get(sendContext.sessionId) === sendContext) pendingConversationSends.delete(sendContext.sessionId);
    clearPendingSend(sendContext.sessionId, sendContext.id);
    const cancelled = !res.ok && (sendContext.cancelled || res.cancelled || window.CamelliaContextOverflow.requestCancelledText(res.error));
    const attempt = { text: actionPrompt, displayText, composerText: text, basePrompt, quotes: sentQuotes,
      attachments: atts, error: res.error || 'No response from the app',
      at: userMessage.messageData.at, cancelled };
    if (sendContext.openSeq !== sessionOpenSeq) {
      void sidebar.load();
      if (sendContext.sessionId) {
        const pendingNow = pendingSwitchFor(sendContext.sessionId);
        if (pendingNow && (res.ok || pendingNow.engine === res.engine)) savePendingSwitch(sendContext.sessionId, null);
      }
      if (!res.ok && !queuedMessage && sendContext.sessionId && sendContext.dispatched) {
        writeUi('failed-send:' + sendContext.sessionId, attempt);
        const saved = readUi('draft:' + sentDraftKey);
        if (saved?.text === text) writeUi('draft:' + sentDraftKey, { ...saved, text: '', attachments: [] });
      } else if (!res.ok && !queuedMessage) {
        const saved = readUi('draft:' + sentDraftKey);
        if (!saved?.text && !saved?.attachments?.length && !saved?.quotes?.length) writeUi('draft:' + sentDraftKey, { ...saved, text, attachments: atts, quotes: sentQuotes });
      } else if (res.ok) {
        const saved = readUi('draft:' + sentDraftKey);
        if (saved?.text === text) writeUi('draft:' + sentDraftKey, { ...saved, text: '', attachments: [] });
        // If the started event was missed, adopt a restored row directly.
        const bubble = takePendingSendBubble(sendContext);
        if (bubble) {
          bubble.messageData.seq = res.userSeq;
          if (res.overflowAttachments) syncOverflowAttachments(bubble, res.overflowAttachments);
          updateMessageActions();
        }
      }
      if (context.sessionId === sendContext.sessionId && !loadingSession && !sending) {
        if (!res.ok) {
          if (sendContext.dispatched) {
            if (sendContext.sessionId && input.value === text) { input.value = ''; attachments = []; renderAttachments(); autoResize(); saveDraft(); }
            showFailedSend(attempt, takePendingSendBubble(sendContext));
          }
          clearRunStatus();
          if (turnEl && turnIsEmpty(turnEl)) { turnEl.remove(); turnEl = null; }
          setStatus(cancelled ? 'Stopped' : 'Failed to start: ' + window.CamelliaContextOverflow.recoverySummary(res.error));
        }
        updateConversationControls();
      }
      return Boolean(res.ok);
    }
    sending = false;
    if (!res.ok) watchConversation();
    if (!res.ok && sendContext.sessionId && context.sessionId === sendContext.sessionId) {
      const pendingNow = pendingSwitchFor(sendContext.sessionId);
      if (res.engine && (res.engine === pendingNow?.engine || res.engine !== loadedEngine)) {
        const adopted = adoptCommittedEngine(sendContext.sessionId, res.engine);
        if (adopted && sendContext.switchMode && res.engine === sendContext.engine)
          void Promise.resolve(window.dshDesktop.conversationSwitch?.({ engine: res.engine,
            sessionId: sendContext.sessionId, navigate: true, inPlace: true })).catch(() => {});
      }
    }
    // The run is dispatched: refresh the controls so a model change can be
    // queued behind it even if the engine has not emitted an event yet.
    updateConversationControls();
    if (!res.ok) {
      if (messageQueue.length) setMessageQueuePaused(true);
      const keepAttempt = sendContext.sessionId && !queuedMessage
        && (sendContext.dispatched || cancelled && Boolean(input.value || attachments.length || textQuotes?.hasQuotes()));
      if (keepAttempt) {
        writeUi('failed-send:' + sendContext.sessionId, attempt);
        showFailedSend(attempt, userMessage);
      } else if (!queuedMessage && !input.value && !attachments.length && !textQuotes?.hasQuotes()) {
        input.value = text; attachments = atts; textQuotes?.setQuotes(sentQuotes); renderAttachments(); autoResize();
      }
      if (cancelled && !sendContext.dispatched && !keepAttempt) userMessage.remove();
      saveDraft();
      finalizeStreamBlocks();
      // The uncommitted message already owns its failure and edit action.
      // A cancelled compaction has its own neutral marker, never an error chip.
      if (!cancelled && !keepAttempt
          && !chat.querySelector('.context-compaction[data-state="failed"]:not([data-kind="storage"])')) {
        const chip = document.createElement('div');
        chip.className = 'run-result err'; chip.dataset.sendFailure = 'true';
        chip.textContent = 'Failed to start: ' + window.CamelliaContextOverflow.recoverySummary(attempt.error);
        chat.appendChild(chip);
      }
      updateSwitchHint();
      clearRunStatus();
      if (turnEl && turnIsEmpty(turnEl)) { turnEl.remove(); turnEl = null; }
      setRunning(false);
      acceptSessionEvents = false;
      restoringRun = false;
      // Activity/title changes may have arrived while compaction held send().
      // In particular, keep the terminal activity so Stop cannot remain stuck.
      for (const event of eventsDuringRestore.splice(0))
        if (event.type === 'conversation:activity' || event.type === 'conversation:title') handleEvent(event);
      setStatus(cancelled ? 'Stopped' : 'Failed to start');
      return false;
    }
    if (pendingForkId) {
      pendingForkId = null;
      if (running) setStatus("Forking session…");
    }
    if (running) currentRunId = res.runId;
    if (res.sessionId) setConversationSessionId(res.sessionId);
    context.draftOnly = false;
    userMessage.messageData.seq = res.userSeq;
    if (res.overflowAttachments) syncOverflowAttachments(userMessage, res.overflowAttachments);
    if (res.userSeq) userMessage.dataset.seq = String(res.userSeq);
    if (sendContext.sessionId && (sendContext.switchMode || pendingSwitchFor(sendContext.sessionId))) {
      adoptCommittedEngine(sendContext.sessionId, harnessId);
      void Promise.resolve(window.dshDesktop.conversationSwitch?.({ engine: harnessId,
        sessionId: sendContext.sessionId, navigate: true, inPlace: true })).catch(() => {});
    } else {
      loadedEngine = harnessId;
    }
    restoringRun = false;
    if (typeof canUseUnifiedQueue === 'function' && typeof migrateLocalQueueToUnified === 'function'
        && canUseUnifiedQueue() && messageQueue.length) void migrateLocalQueueToUnified();
    for (const event of eventsDuringRestore.splice(0)) handleEvent(event);
    updateSendEnabled(); void sidebar.load();
    writeUi('draft:' + sentDraftKey, null);
    saveDraft();
    return true;
  }

  function autoResize() {
    composerEditor.sync();
    if (input.hidden) return;
    input.style.height = 'auto';
    input.style.height = Math.min(Math.max(input.scrollHeight, 52), 180) + 'px';
  }
  input.addEventListener('input', () => {
    autoResize();
    updateSendEnabled();
    scheduleDraftSave();
    renderSlash();
  });
  sendBtn.addEventListener('click', () => void send());
  // ---------- slash commands ----------
  const SLASH_COMMANDS = [
    { id: 'goal', label: '/goal', desc: 'Set a goal; the engine keeps working until done or blocked',
      icon: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
      run: () => goalUI.reveal() },
    { id: 'find', label: '/find', desc: 'Find files on this computer and download them',
      icon: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4.2-4.2"/>',
      run: () => findUI.reveal() },
    { id: 'attach', label: '/attach', desc: 'Attach current artifacts or another conversation',
      icon: '<path d="M21 11.5V17a5 5 0 0 1-10 0V6a3 3 0 0 1 6 0v10a1 1 0 0 1-2 0V7"/>',
      run: () => attachmentPicker({ anchor: input }) },
    { id: 'tasks', label: '/tasks', desc: 'Schedule periodic experiment checks',
      icon: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', run: () => void tasksUI.reveal() },
    { id: 'usage', label: '/usage', desc: 'Show request and token usage through the local router',
      icon: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
      run: () => void showUsageCard() },
    { id: 'compact', label: '/compact', desc: 'Compact context; keep recent messages if summarization fails',
      icon: '<path d="M8 3H3v5M16 3h5v5M21 16v5h-5M8 21H3v-5"/>',
      run: () => void compactConversation() },
    { id: 'compact-storage', label: '/compact-storage', desc: 'Remove transient tool snapshots from stored history',
      icon: '<path d="M4 7h16M4 12h16M4 17h10"/>',
      run: () => void compactConversation({ storage: true }) },
  ];
  let slashPop = null, slashIndex = 0;
  function slashMatches() {
    const m = /^\/([a-z-]*)$/i.exec(input.value);
    if (!m) return [];
    const query = m[1].toLowerCase(), matches = SLASH_COMMANDS.filter(c => c.id.startsWith(query));
    const exact = matches.find(c => c.id === query);
    return exact ? [exact] : matches;
  }
  function closeSlash() { slashPop?.remove(); slashPop = null; }
  function renderSlash() {
    const matches = slashMatches();
    if (!matches.length) { closeSlash(); return; }
    slashIndex = Math.min(slashIndex, matches.length - 1);
    if (!slashPop) {
      slashPop = document.createElement('div');
      slashPop.className = 'dsh-pop slash-pop';
      document.body.appendChild(slashPop);
    }
    slashPop.replaceChildren(...matches.map((command, i) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'pop-row slash-row' + (i === slashIndex ? ' current' : '');
      row.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">' + command.icon + '</svg><strong></strong><span></span>';
      row.querySelector('strong').textContent = command.label;
      const desc = row.querySelector('span'); desc.dataset.i18n = ''; desc.textContent = command.desc;
      row.addEventListener('click', () => { slashIndex = i; runSlashActive(); });
      return row;
    }));
    const rect = input.getBoundingClientRect();
    slashPop.style.left = Math.max(8, rect.left) + 'px';
    slashPop.style.bottom = (innerHeight - rect.top + 8) + 'px';
  }
  function runSlashActive() {
    const command = slashMatches()[slashIndex];
    input.value = ''; closeSlash(); autoResize(); updateSendEnabled();
    saveDraft();
    if (command) command.run();
  }
  async function showUsageCard() {
    const card = document.createElement('div');
    card.className = 'usage-card';
    const title = document.createElement('strong'); title.dataset.i18n = ''; title.textContent = 'Local API usage';
    const body = document.createElement('div'); body.className = 'usage-card-body'; body.textContent = '...';
    card.append(title, body);
    chat.appendChild(card); chatScroll.scrollTop = chatScroll.scrollHeight;
    try {
      const state = await window.dshDesktop.apiRouterGetState();
      const days = [...Array(7)].map((_, i) => { const d = new Date(Date.now() - i * 86400000); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); });
      const blank = () => ({ requests: 0, failures: 0, inputTokens: 0, outputTokens: 0 });
      const today = blank(), week = blank();
      for (const entry of Object.values(state?.usage || {})) {
        for (const [day, models] of Object.entries(entry.daily || {})) {
          if (!days.includes(day)) continue;
          for (const target of day === days[0] ? [today, week] : [week]) {
            for (const m of Object.values(models)) {
              target.requests += m.requests || 0; target.failures += m.failures || 0;
              target.inputTokens += m.inputTokens || 0; target.outputTokens += m.outputTokens || 0;
            }
          }
        }
      }
      const t = window.CamelliaI18n.t;
      const line = (label, u) => label + ': ' + u.requests + ' requests, ' + fmtTokens(u.inputTokens) + ' in, ' + fmtTokens(u.outputTokens) + ' out' + (u.failures ? ', ' + u.failures + ' failed' : '');
      body.textContent = [line(t('Today'), today), line(t('Last 7 days'), week), t('Requests through the shared router on this computer')].join(String.fromCharCode(10));
      const open = document.createElement('button'); open.type = 'button'; open.dataset.i18n = ''; open.textContent = 'Open Usage settings';
      open.addEventListener('click', () => window.dshDesktop.openSettingsWindow({ page: 'usage' }));
      card.appendChild(open);
    } catch (error) { body.textContent = error.message; }
  }
  function syncRecoveryHandoff(root = chat) {
    const handoff = handoffForCurrentSession();
    for (const card of root.querySelectorAll('.context-recovery')) {
      const hint = card.querySelector('p'), actions = card.querySelector('.context-recovery-actions');
      if (!hint || !actions) continue;
      if (handoff) {
        if (!card.dataset.recoveryHint) card.dataset.recoveryHint = hint.textContent;
        hint.textContent = window.CamelliaI18n.t('Handoff in progress…');
        actions.hidden = true;
      } else if (card.dataset.recoveryHint !== undefined) {
        hint.textContent = card.dataset.recoveryHint;
        delete card.dataset.recoveryHint;
        actions.hidden = false;
      }
    }
  }
  function renderContextRecovery(host, error, failedCompaction = false) {
    const existing = host.querySelector('.context-recovery');
    if (!(failedCompaction || window.CamelliaContextOverflow.contextRecoveryText(error))) {
      existing?.remove(); return;
    }
    // One set of recovery choices per conversation. The failed compaction
    // notice survives edits and reloads, so it owns the canonical card; other
    // error rows point at it instead of repeating the same two buttons.
    if (!failedCompaction) {
      const cards = chat.querySelectorAll('.context-recovery');
      if (existing && cards.length === 1) return;
      if (cards.length) { existing?.remove(); return; }
    } else {
      chat.querySelectorAll('.context-recovery').forEach(card => { if (card !== existing) card.remove(); });
      // Status can arrive after the message or editor's rejected send.
      // Reconcile that earlier error too, regardless of callback order.
      shortenRepeatedFailedCompactionError(error);
    }
    if (existing) return;
    const sessionId = context.sessionId;
    const row = document.createElement('div'); row.className = 'context-recovery';
    const hint = document.createElement('p'); hint.dataset.i18n = '';
    hint.textContent = 'Recover here. Your message and attachments are kept. The original history remains saved.';
    const actions = document.createElement('div'); actions.className = 'context-recovery-actions';
    for (const [action, label, title] of [
      ['compact', 'Compact context', 'Summarize this conversation; if that fails, keep recent messages. Full history stays saved.'],
      ['markdown', 'Markdown handoff', 'Open a fresh session in the current harness with a Markdown overview and the full saved transcript.'],
      ['new-session', 'New conversation', 'Keep this transcript saved and start a fresh conversation. Use this when no recovery path fits the current window.'],
    ]) {
      const button = document.createElement('button'); button.type = 'button'; button.dataset.recoveryAction = action;
      button.textContent = label; button.title = title; button.dataset.i18n = ''; button.dataset.i18nAttrs = 'title';
      button.disabled = conversationBusy() || contextBusy() || sending || handoffForCurrentSession();
      button.onclick = async () => {
        if (sessionId !== context.sessionId || conversationBusy() || contextBusy() || sending || handoffForCurrentSession()) return;
        if (action === 'new-session') {
          const editing = editingMessage;
          if (editing) {
            const snapshot = snapshotMessageEdit(editing);
            suspendedMessageDrafts.set(editing.state.div, snapshot.text);
            suspendMessageEditor(editing.state, snapshot.originalText, snapshot.originalAt);
            if (!input.value.trim() && snapshot.text !== snapshot.originalText) {
              input.value = snapshot.text;
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
          await newSession(context.workspaceId);
          return;
        }
        const edit = editingMessage;
        const editSnapshot = action === 'compact' ? snapshotMessageEdit(edit) : null;
        if (editSnapshot) {
          suspendMessageEditor(editSnapshot.state, editSnapshot.originalText, editSnapshot.originalAt);
          updateConversationControls();
        }
        row.setAttribute('aria-busy', 'true');
        const result = action === 'compact' ? await compactConversation() : await switchConversation(harnessId, 'markdown');
        row.removeAttribute('aria-busy');
        if (context.sessionId !== sessionId) return;
        if (!result?.ok) {
          restoreMessageEditAfterRecoveryFailure(editSnapshot);
          actions.hidden = false;
          hint.textContent = window.CamelliaContextOverflow.recoverySummary(result?.error) || 'Context recovery failed. Try another recovery option.';
          return;
        }
        closeMessageEditAfterRecovery(editSnapshot);
        if (edit && editingMessage === edit) showMessageEditStatus(edit, 'Context ready. Send your message again.');
        chat.querySelectorAll('.context-recovery').forEach(recovery => {
          recovery.querySelector('.context-recovery-actions')?.remove();
          recovery.querySelector('p').textContent = 'Context ready. Send your message again.';
        });
        setStatus('Context ready. Send your message again.');
      };
      actions.appendChild(button);
    }
    row.append(hint, actions); host.appendChild(row);
    syncRecoveryHandoff(row);
  }

  async function compactConversation({ storage = false } = {}) {
    if (!context.sessionId) {
      setStatus(storage ? 'Start a conversation first, then compact its stored history.' : 'Start a conversation first, then compact it.');
      return;
    }
    if (conversationBusy() || contextBusy() || sending || handoffForCurrentSession()) { setStatus('Available when this conversation stops working'); return; }
    const sessionId = context.sessionId;
    const startedAt = Date.now();
    const action = storage ? 'compact-history-storage' : 'compact';
    manualCompactions.add(sessionId);
    input.disabled = true;
    updateConversationControls();
    if (storage) {
      const progress = { storage, startedAt, state: 'running' };
      storageCompactions.set(sessionId, progress);
      renderCompactionStatus(progress);
    }
    setStatus(storage ? 'Compacting stored history…' : 'Compacting context…');
    let result;
    try {
      result = await window.dshDesktop.conversationCommand({ engine: harnessId, action, payload: { sessionId } });
    } catch (error) {
      result = { ok: false, error: error.message };
    } finally {
      manualCompactions.delete(sessionId);
    }
    if (storage) {
      const cancelled = result?.cancelled || window.CamelliaContextOverflow.requestCancelledText(result?.error);
      const state = result?.ok ? 'completed' : cancelled ? 'cancelled' : 'failed';
      const status = { storage, startedAt, state, durationMs: Date.now() - startedAt,
        removedRows: result?.removedRows, error: result?.error };
      storageCompactions.set(sessionId, status);
      if (context.sessionId === sessionId && !loadingSession) renderCompactionStatus(status);
    }
    if (context.sessionId === sessionId && !loadingSession && !discussionVisible) {
      input.disabled = handoffForCurrentSession();
      updateConversationControls();
      if (storage) setStatus(compactionLabel(storageCompactions.get(sessionId)));
      else if (!result?.ok) setStatus(window.CamelliaContextOverflow.recoverySummary(result?.error) || 'Compaction failed');
      else {
        const duration = compactionDuration(result.durationMs);
        const label = result.fallback ? 'Context compacted: older context omitted'
          : result.native ? compactionLabel({ state: 'completed', native: true }) : 'Context compacted. The conversation continues with the summary.';
        setStatus(window.CamelliaI18n.t(label) + (duration ? ' · ' + duration : ''));
      }
      drainMessageQueue();
    }
    return result;
  }
  for (const field of [input, composerEditor.surface]) field.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (slashPop) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const n = slashMatches().length; slashIndex = (((slashIndex + (e.key === 'ArrowDown' ? 1 : -1)) % n) + n) % n; renderSlash(); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) { e.preventDefault(); runSlashActive(); return; }
      if (e.key === 'Escape') { e.preventDefault(); closeSlash(); return; }
    }
    if (e.key === 'Escape' && findUI.isDraft()) { e.preventDefault(); findUI.setDraft(false); return; }
    if (e.key === 'Enter' && e.altKey && !e.isComposing && (running || conversationActivity || pendingConversationSend())) { e.preventDefault(); void queueComposerMessage(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });

  async function newSession(workspaceId = null) {
    if (!canChangeContext()) return;
    if (!await saveDraftBeforeNavigation()) return;
    if (!await leaveDiscussion()) return;
    const wasReady = uiReady; uiReady = false;
    const seq = ++sessionOpenSeq;
    resetConversationView();
    loadingSession = true; input.disabled = true;
    updateConversationControls();
    closePops();
    acceptSessionEvents = false;
    currentRunId = null;
    setConversationSessionId(null);
    context.draftId = crypto.randomUUID();
    // The goal chip was loaded for the previous conversation. Drop it before the
    // async switch below so a stale "Goal blocked" never shows in a new session.
    goalUI.reset();
    messageSelection?.exit();
    // The previous reset ran before the id was cleared; render the new
    // session's empty state now that there is no conversation to inspect.
    contextPanel?.reset();
    reviewPanel?.reset();
    void tasksUI.refresh();
    loadedEngine = harnessId;
    $('conversationOrigin').hidden = true;
    updateSwitchHint();
    context.workspaceId = workspaceId;
    saveConversationLocation();
    updateConversationLocation();
    pendingForkId = null;
    turnEl = null;
    turnEngine = null;
    blocks = {};
    pendingTools = {};
    resetComposerMetrics();
    todoItems = null;
    if (todoPanelEl) { todoPanelEl.remove(); todoPanelEl = null; }
    $('headerTitle').textContent = window.CamelliaI18n.t("New session");
    delete $('headerTitle').dataset.titled;
    chat.replaceChildren(emptyStateTemplate.cloneNode(true));
    input.value = '';
    attachments = [];
    renderAttachments();
    autoResize();
    hideSuggestion();
    updateSendEnabled();
    const ws = sidebar.workspaces.find((w) => w.id === workspaceId);
    if (ws && ws.collapsed) await sidebar.metaOp({ op: 'toggle-collapse', workspaceId });
    sidebar.render();
    const navigation = await window.dshDesktop.conversationSwitch({ engine: harnessId, navigate: true, inPlace: true });
    if (seq !== sessionOpenSeq) return;
    await sidebar.load();
    await loadSettings();
    await goalUI.refresh();
    restoreDraft(); uiReady = wasReady; loadingSession = false; input.disabled = false; updateSendEnabled(); updateConversationControls(); sidebar.updateLabel(); saveDraft();
    if (navigation?.ok === false) setStatus(navigation.error);
    input.focus();
  }
  $('newSessionBtn').addEventListener('click', () => void newSession(null));

  $('backToHome').addEventListener('click', async () => {
    if (canChangeContext() && await saveDraftBeforeNavigation()) await window.dshDesktop.switchMode('home');
  });

  // Permission select auto-persists (applies to the next run).
  const permissionSelect = $('selPermission');
  permissionSelect.addEventListener('change', () => void persistSettings(
    { permissionMode: permissionSelect.value }, "Permission mode saved. Applies to the next message."));
  window.CamelliaTooltip.bind(permissionSelect, select => {
    const mode = select.querySelector('selectedcontent').checkVisibility() ? '' : select.selectedOptions[0]?.textContent;
    const help = googleSubscription()
      ? window.CamelliaI18n.t('CLI permission rules apply. Camellia asks for your approval when a tool requires review.') : '';
    return [mode, help].filter(Boolean).join(' · ');
  });

  // ---------- Task questions and tool permissions ----------
  function scheduleTextChoice(block, index) {
    clearTimeout(textChoiceTimer);
    textChoiceTimer = null;
    const phase = block.el.dataset.phase;
    if (currentRunId == null || pendingQuestion ||
      (phase !== 'final_answer' && !(harnessId === 'codex' && phase == null))) return;
    const turn = turnEl, runId = currentRunId;
    // A final-answer phase may arrive only after Codex finishes the item. A
    // short quiet period lets a streamed list open while that item is still live.
    textChoiceTimer = setTimeout(() => {
      textChoiceTimer = null;
      const currentPhase = block.el.dataset.phase;
      if (currentRunId === runId && turnEl === turn && blocks[index] === block &&
        (currentPhase === 'final_answer' || harnessId === 'codex' && currentPhase == null))
        if (!offerTextChoice(turn, block.body, true, true, block) && textChoice?.sourceBlock === block) clearTextChoice();
    }, 300);
  }
  function clearTextChoice() {
    clearTimeout(textChoiceTimer);
    textChoiceTimer = null;
    const dialog = $('textChoiceDialog');
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
    textChoice?.slot.remove();
    textChoice = null;
  }
  function offerTextChoice(turn, reply, autoOpen = false, live = false, sourceBlock = null) {
    if (!turn?.isConnected || pendingQuestion || (loadedEngine !== harnessId && pendingSwitchFor()?.engine !== harnessId)) return false;
    if (live && (!context.sessionId || currentRunId == null)) return false;
    const choice = window.CamelliaAssistantChoice.parse(reply);
    if (!choice) return false;
    const choiceKey = JSON.stringify(choice);
    if (textChoice?.turn === turn && textChoice.choiceKey === choiceKey) {
      textChoice.runId = live ? currentRunId : null;
      textChoice.sourceBlock = sourceBlock;
      return true;
    }
    const saved = textChoice ? { selected: textChoice.field.choices.filter(option => option.checked).map(option => option.value),
      custom: textChoice.field.custom.value } : null;
    clearTextChoice();
    const dialog = $('textChoiceDialog');
    const card = document.createElement('form'); card.className = 'question-card';
    const header = document.createElement('header'); header.className = 'question-header';
    const title = document.createElement('h3'); title.id = 'textChoiceTitle'; title.dataset.i18n = ''; title.textContent = 'Choose a reply';
    const hint = document.createElement('p'); hint.id = 'textChoiceHint'; hint.className = 'question-hint'; hint.dataset.i18n = '';
    hint.textContent = 'Selecting sends a new message to this conversation.';
    header.append(title, hint);
    const fieldList = document.createElement('div'); fieldList.className = 'question-fields';
    const [field] = window.CamelliaChatControls.questionFields(fieldList, [{ id: 'reply', question: choice.question,
      options: choice.options.map(label => ({ label })) }], saved ? { saved: { reply: saved } } : {});
    const status = document.createElement('div'); status.className = 'question-status'; status.setAttribute('role', 'status');
    const actions = document.createElement('div'); actions.className = 'question-actions';
    const later = document.createElement('button'); later.type = 'button'; later.className = 'btn-secondary'; later.dataset.i18n = ''; later.textContent = 'Later';
    later.onclick = () => dialog.close();
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn-primary'; submit.dataset.i18n = ''; submit.textContent = 'Send reply';
    actions.append(later, submit); card.append(header, fieldList, status, actions);
    const slot = document.createElement('div'); slot.className = 'question-pending text-choice-pending';
    const description = document.createElement('div'), label = document.createElement('strong'), preview = document.createElement('p');
    label.dataset.i18n = ''; label.textContent = 'Choose a reply'; preview.textContent = choice.question;
    description.append(label, preview);
    const openButton = document.createElement('button'); openButton.type = 'button'; openButton.className = 'btn-secondary'; openButton.dataset.i18n = ''; openButton.textContent = 'Answer questions';
    openButton.onclick = () => { if (!dialog.open && !pendingQuestion) dialog.showModal(); };
    slot.append(description, openButton);
    turn.insertBefore(slot, turn.querySelector('.run-result:not(.turn-completion), .turn-actions'));
    const state = { slot, turn, field, choiceKey, sourceBlock, sessionId: context.sessionId,
      openSeq: sessionOpenSeq, runId: live ? currentRunId : null };
    textChoice = state;
    card.onsubmit = async event => {
      event.preventDefault();
      if (textChoice !== state || context.sessionId !== state.sessionId || sessionOpenSeq !== state.openSeq) return;
      const answer = field.custom.value.trim() || field.choices.find(option => option.checked)?.value || '';
      if (!answer) { status.textContent = 'Answer each question before submitting'; status.setAttribute('role', 'alert'); return; }
      if (state.runId != null && running && currentRunId === state.runId) {
        if (sending || submit.disabled) return;
        submit.disabled = true;
        status.textContent = window.CamelliaI18n.t('Sending answer…'); status.setAttribute('role', 'status');
        try {
          const response = await chatApi.steer({ sessionId: state.sessionId, runId: state.runId,
            prompt: answer, displayText: answer, attachments: [] });
          if (!response?.ok) throw new Error(response?.error || window.CamelliaI18n.t('The answer was not accepted.'));
          if (textChoice === state) clearTextChoice();
        } catch (error) {
          if (textChoice === state) { status.textContent = error.message; status.setAttribute('role', 'alert'); submit.disabled = false; }
        }
        return;
      }
      if (conversationBusy() || contextBusy() || sending) {
        status.textContent = 'Wait for this conversation to finish or stop it first.'; status.setAttribute('role', 'alert'); return;
      }
      clearTextChoice();
      input.value = answer; autoResize();
      void send();
    };
    dialog.replaceChildren(card);
    if (autoOpen) queueMicrotask(() => {
      if (textChoice === state && (!running || live && currentRunId === state.runId)
        && !sending && !loadingSession && !document.querySelector('dialog[open]')) dialog.showModal();
    });
    return true;
  }
  function queuePermission(ev) {
    if (permissionQueue.some(request => request.requestId === ev.requestId && request.runId === ev.runId)) return;
    if (currentPermission === 'full' && !ev.questions?.length) { void autoAllowPermission(ev); return; }
    permissionQueue.push(ev);
    if (!permRequestId) showPermissionDialog(permissionQueue[0]);
  }
  function openQuestionDialog() {
    if (!pendingQuestion || pendingQuestion.requestId !== permRequestId) return;
    const dialog = $('questionDialog');
    if (dialog.open) return;
    dialog.replaceChildren(pendingQuestion.card);
    dialog.showModal();
    window.CamelliaChatControls.resizeQuestionFields(dialog);
    // Focus the question, without preselecting an option or a submit button.
    $('questionTitle').focus();
  }
  function deferQuestion() {
    const state = pendingQuestion;
    if (!state) return;
    if ($('questionDialog').open) $('questionDialog').close();
    state.openButton.focus({ preventScroll: true });
  }
  $('questionDialog').addEventListener('cancel', event => { event.preventDefault(); deferQuestion(); });
  function questionError(text) {
    if (!pendingQuestion) return;
    pendingQuestion.status.textContent = text;
    pendingQuestion.status.classList.add('error');
    pendingQuestion.status.setAttribute('role', 'alert');
  }
  function collapseQuestion(state, text, confirmed, submittedAnswers) {
    const title = state.card.querySelector('h3'); title.removeAttribute('id'); title.textContent = text;
    state.card.querySelector('.question-hint')?.removeAttribute('id');
    for (const control of state.card.querySelectorAll('input, textarea, button')) control.disabled = true;
    state.status.textContent = text; state.status.classList.remove('error'); state.status.setAttribute('role', 'status');
    // Collapse the answered form: a compact answer summary stays visible while
    // the full option lists fold behind a toggle.
    const answers = document.createElement('div'); answers.className = 'question-answers';
    for (const { question: q, choices, custom } of state.fields) {
      const picked = choices.filter(c => c.checked).map(c => c.value);
      const submitted = submittedAnswers?.[q.id];
      const values = submittedAnswers ? (Array.isArray(submitted) ? submitted : typeof submitted === 'string' ? [submitted] : [])
        : [...picked, ...(custom.value.trim() ? [custom.value.trim()] : [])];
      const value = confirmed ? q.isSecret ? '••••••' : values.join(' · ') : '';
      if (confirmed && submittedAnswers && !q.isSecret) {
        choices.forEach(choice => choice.checked = values.includes(choice.value));
        custom.value = values.filter(answer => !choices.some(choice => choice.value === answer)).join(' · ');
      }
      if (q.isSecret || !confirmed) { custom.value = ''; choices.forEach(choice => choice.checked = false); }
      const line = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = q.question;
      const answer = document.createElement('span'); answer.textContent = value || '—';
      line.append(name, answer); answers.append(line);
    }
    const review = document.createElement('details'); review.className = 'question-review';
    const toggle = document.createElement('summary'); toggle.dataset.i18n = ''; toggle.textContent = 'Review options';
    review.append(toggle);
    for (const field of state.card.querySelectorAll('fieldset')) review.append(field);
    state.card.querySelector('.question-fields').remove();
    state.card.insertBefore(answers, state.status);
    state.card.insertBefore(review, state.status);
    state.card.classList.add('done');
    state.card.dataset.questionKey = state.key;
  }
  function questionResponseKey(response) {
    // Native run/request IDs can repeat after a restart; saved responses have
    // a durable transcript sequence that keeps separate answers distinct.
    return JSON.stringify(response.responseSeq !== undefined ? [context.sessionId, 'response', response.responseSeq]
      : [context.sessionId, response.runId, response.requestId]);
  }
  function renderQuestionResponse(response, parent, before = null) {
    const key = questionResponseKey(response);
    const card = document.createElement('form'); card.className = 'question-card';
    const header = document.createElement('header'); header.className = 'question-header';
    const title = document.createElement('h3'); title.dataset.i18n = ''; header.append(title);
    const fieldList = document.createElement('div'); fieldList.className = 'question-fields';
    const fields = window.CamelliaChatControls.questionFields(fieldList, response.questions);
    const status = document.createElement('div'); status.className = 'question-status'; status.dataset.i18n = '';
    card.append(header, fieldList, status);
    collapseQuestion({ card, fields, status, key }, response.allow ? 'Answers sent' : 'Questions skipped', response.allow, response.answers);
    parent.insertBefore(card, before);
  }
  function finishQuestion(text, confirmed = false, submittedAnswers, key = pendingQuestion?.key) {
    if (!pendingQuestion) return;
    const state = pendingQuestion;
    if ($('questionDialog').open) $('questionDialog').close();
    collapseQuestion({ ...state, key }, text, confirmed, submittedAnswers);
    state.slot.replaceWith(state.card);
    $('questionDialog').replaceChildren();
    questionDrafts.delete(state.key); pendingQuestion = null;
  }
  function showQuestion(ev) {
    clearTextChoice();
    $('permMask').classList.remove('visible');
    const was = nearBottom(), key = JSON.stringify([context.sessionId, ev.runId, ev.requestId]);
    const saved = questionDrafts.get(key) || {};
    const card = document.createElement('form'); card.className = 'question-card';
    const header = document.createElement('header'); header.className = 'question-header';
    const heading = document.createElement('div'); heading.className = 'question-heading';
    const title = document.createElement('h3'); title.dataset.i18n = ''; title.textContent = 'Your input is needed';
    title.id = 'questionTitle'; title.tabIndex = -1;
    const close = document.createElement('button'); close.type = 'button'; close.className = 'question-close';
    close.setAttribute('aria-label', 'Close'); close.title = 'Answer later'; close.dataset.i18nAttrs = 'aria-label title';
    close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
    close.onclick = deferQuestion; heading.append(title, close);
    const hint = document.createElement('p'); hint.className = 'question-hint'; hint.dataset.i18n = '';
    hint.id = 'questionHint'; hint.textContent = 'Choose or write an answer to continue this task. Answering later keeps it waiting.';
    const fieldList = document.createElement('div'); fieldList.className = 'question-fields';
    // A queued question can outlive the turn that asked it, so name its
    // conversation. Otherwise a deferred dialog reads as an orphaned form.
    const origin = document.createElement('p'); origin.className = 'question-context';
    const originId = ev.session_id || context.sessionId;
    const originSession = sidebar.sessions.find(entry => entry.id === originId);
    const headerTitle = $('headerTitle').dataset.titled ? $('headerTitle').textContent : '';
    const originTitle = originSession?.title || headerTitle || (originId ? 'Session ' + String(originId).slice(0, 8) : '');
    origin.textContent = originTitle ? window.CamelliaI18n.t('Conversation') + ' · ' + originTitle : '';
    header.append(heading, origin, hint); card.append(header, fieldList);
    const fields = window.CamelliaChatControls.questionFields(fieldList, ev.questions, { saved,
      changed: fields => questionDrafts.set(key, Object.fromEntries(fields.filter(f => !f.question.isSecret).map(f => [f.question.id, { selected: f.choices.filter(c => c.checked).map(c => c.value), custom: f.custom.value }]))),
    });
    const status = document.createElement('div'); status.className = 'question-status'; status.dataset.i18n = ''; status.setAttribute('role', 'status');
    const actions = document.createElement('div'); actions.className = 'question-actions';
    const later = document.createElement('button'); later.type = 'button'; later.className = 'btn-secondary question-later'; later.dataset.i18n = ''; later.textContent = 'Answer later';
    later.onclick = deferQuestion;
    const skip = document.createElement('button'); skip.type = 'button'; skip.className = 'question-skip'; skip.dataset.i18n = ''; skip.textContent = 'Skip questions';
    skip.onclick = () => void answerPermission(false);
    const submit = document.createElement('button'); submit.type = 'submit'; submit.className = 'btn-primary'; submit.dataset.i18n = ''; submit.textContent = 'Submit answers';
    actions.append(later, skip, submit); card.append(status, actions);
    card.onsubmit = event => { event.preventDefault(); void answerPermission(true); };
    const slot = document.createElement('div'); slot.className = 'question-pending';
    const description = document.createElement('div'), label = document.createElement('strong'), preview = document.createElement('p');
    const firstTopic = typeof ev.questions[0].header === 'string' ? ev.questions[0].header.trim() : '';
    label.dataset.i18n = ''; label.textContent = 'Waiting for your answer';
    preview.textContent = firstTopic ? firstTopic + ' · ' + ev.questions[0].question : ev.questions[0].question;
    description.append(label, preview);
    const openButton = document.createElement('button'); openButton.type = 'button'; openButton.className = 'btn-secondary'; openButton.dataset.i18n = ''; openButton.textContent = 'Answer questions';
    openButton.onclick = openQuestionDialog; slot.append(description, openButton);
    pendingQuestion = { card, status, fields, key, slot, openButton, requestId: ev.requestId };
    // Keep the pending entry outside streamed text so replies cannot erase it.
    ensureTurn().append(slot); setRunStatus('Waiting for your answer'); setStatus('Waiting for your answer');
    if (was && followRunOutput && !userScrollActive) slot.scrollIntoView({ block: 'start' });
    openQuestionDialog();
  }
  async function autoAllowPermission(ev) {
    if (ev.questions?.length) return;
    const payload = { requestId: ev.requestId, allow: true };
    Object.assign(payload, { sessionId: context.sessionId, runId: ev.runId });
    try { await chatApi.controlRespond(payload); } catch { /* the request may already be gone */ }
  }
  function showPermissionDialog(ev) {
    permRequestId = ev.requestId;
    if (ev.questions?.length) { showQuestion(ev); return; }
    $('permTool').textContent = "Tool: " + (ev.toolName || "Unnamed action");
    $('permReason').hidden = !ev.reason;
    $('permReason').textContent = ev.reason ? 'Native permission rule: ' + ev.reason : '';
    const data = ev.input || {};
    const detail = typeof data.command === 'string' ? data.command : Object.keys(data).length ? JSON.stringify(data, null, 2) : '';
    $('permInput').hidden = !detail;
    $('permInput').textContent = detail;
    $('permOptions').replaceChildren();
    $('permAllow').textContent = 'Allow';
    $('permDefaultActions').hidden = Boolean(ev.options);
    if (ev.options) {
      for (const option of ev.options) {
        const button = document.createElement('button');
        button.className = option.kind.startsWith('allow') ? 'perm-allow' : 'perm-deny';
        button.dataset.i18n = ''; button.textContent = ({ 'Approve once': "Allow once", 'Approve for this session': "Allow for this session", 'Reject': "Deny" })[option.name] || option.name;
        button.addEventListener('click', () => void answerPermission(false, option.optionId));
        $('permOptions').appendChild(button);
      }
      const cancel = document.createElement('button');
      cancel.className = 'perm-deny';
      cancel.dataset.i18n = ''; cancel.textContent = "Cancel";
      cancel.addEventListener('click', () => void answerPermission(false));
      if (!ev.options.some(option => option.kind.startsWith('reject'))) $('permOptions').appendChild(cancel);
    }
    $('permMask').classList.add('visible');
  }
  async function answerPermission(allow, optionId) {
    if (!permRequestId || permissionSubmission) return;
    const answered = permRequestId, sessionId = context.sessionId, runId = permissionQueue[0]?.runId;
    // A plain Allow click must keep the native tool's original input. Sending
    // an empty object here replaces Bash's command (or Write's file/content).
    let input;
    const question = pendingQuestion;
    if (question && allow) {
      const entries = question.fields.map(({ question: q, choices, custom }) => {
        const selected = choices.filter(choice => choice.checked).map(choice => choice.value), text = custom.value.trim();
        return [q.id, q.multiSelect ? [...selected, ...(text ? [text] : [])] : text || selected[0] || ''];
      });
      if (entries.some(([, value]) => !value.length)) { questionError('Answer each question before submitting'); return; }
      input = Object.fromEntries(entries);
    }
    const submission = {}; permissionSubmission = submission;
    if (question) { question.status.textContent = 'Sending…'; question.status.classList.remove('error'); question.status.setAttribute('role', 'status'); question.card.querySelectorAll('input, textarea, button').forEach(el => el.disabled = true); }
    let result;
    try {
      result = await chatApi.controlRespond({ requestId: answered, allow, optionId, input,
        ...(question && !allow ? { message: 'The user skipped these questions without selecting an answer. Continue from the existing request; no option has been confirmed.' } : {}),
        sessionId, runId });
    } catch (error) { result = { ok: false, error: error.message }; }
    if (permissionSubmission === submission) permissionSubmission = null;
    if (context.sessionId !== sessionId || permissionQueue[0]?.runId !== runId) return;
    if (permRequestId !== answered) return;
    if (!result?.ok) {
      const error = result?.error || 'This request is no longer active';
      if (question && pendingQuestion === question) { question.card.querySelectorAll('input, textarea, button').forEach(el => el.disabled = false); questionError(error); }
      setStatus(error); return;
    }
    // Key the answered card by its transcript sequence when the reply beat the
    // approval event; otherwise that event would append a second identical card.
    finishQuestion(allow ? 'Answers sent' : 'Questions skipped', allow, input,
      result?.responseSeq === undefined ? undefined : questionResponseKey({ responseSeq: result.responseSeq }));
    setStatus(allow ? 'Answers sent' : 'Questions skipped');
    permRequestId = null;
    permissionQueue.shift();
    $('permMask').classList.remove('visible');
    if (permissionQueue.length) showPermissionDialog(permissionQueue[0]);
    else if (running) setRunStatus('Working…');
  }
  $('permAllow').addEventListener('click', () => void answerPermission(true));
  $('permDeny').addEventListener('click', () => void answerPermission(false));
  $('permLater').onclick = () => $('permMask').classList.remove('visible');

  // ---------- P3: prompt suggestion ----------
  function hideSuggestion() {
    $('suggestion').classList.remove('visible');
    $('suggestion').textContent = '';
  }
  function showSuggestion(text) {
    const el = $('suggestion');
    el.textContent = '💡 ' + text;
    el.classList.add('visible');
  }
  $('suggestion').addEventListener('click', () => {
    input.value = $('suggestion').textContent.replace(/^💡\s*/, '');
    $('suggestion').classList.remove('visible');
    autoResize();
    updateSendEnabled();
    saveDraft();
    input.focus();
  });

  function openActionMenu(anchor, actions, position, { dismissOnMousedown = true, onClose = null } = {}) {
    closePops();
    const pop = window.CamelliaActionMenu.open(anchor, actions, position, {
      finish: action => {
        closePops();
        if (action) action.run();
        else anchor.focus({ preventScroll: true });
      },
    });
    pop.camelliaAnchor = anchor;
    pop.camelliaOnClose = onClose;
    anchor.setAttribute('aria-expanded', 'true');
    if (!dismissOnMousedown) pop.dataset.dismissOnMousedown = 'false';
    openPops.push(pop);
    return pop;
  }
  function conversationBusy() { return running || Boolean(conversationActivity) || Boolean(pendingConversationSend()) || goalUI.isActive() || manualCompactions.has(context.sessionId); }
  function contextBusy() {
    return (loadingSession && !historyOpening) || switchingEngine || (sending && !pendingConversationSend());
  }
  function canChangeContext() {
    if (!contextBusy()) return true;
    setStatus('Please wait for the conversation to open.');
    return false;
  }
  function handoffForCurrentSession() { return handoffSessions.has(context.sessionId); }
  function stopHandoffSessionId() {
    if (handoffSessions.has(context.sessionId) || manualCompactions.has(context.sessionId)) return context.sessionId;
    if (handoffSessions.size === 1) return handoffSessions.keys().next().value;
    return conversationPhase && conversationPhaseSessionId === context.sessionId ? context.sessionId : null;
  }
  function updateHandoffStop() {
    const button = $('handoffStop');
    const sessionId = stopHandoffSessionId();
    button.hidden = !sessionId;
    button.textContent = manualCompactions.has(sessionId) ? 'Stop compaction' : 'Stop handoff';
  }
  function clearHandoffSession(sessionId, expected = null) {
    const handoff = handoffSessions.get(sessionId);
    if (!handoff || expected && handoff !== expected) return false;
    clearTimeout(handoff.timer);
    handoffSessions.delete(sessionId);
    if (context.sessionId === sessionId) {
      if (handoff.cancelled || handoff.timedOut) conversationActivity = null;
      conversationPhase = '';
      conversationPhaseSessionId = null;
      input.disabled = loadingSession;
    }
    updateConversationControls();
    syncRecoveryHandoff();
    return true;
  }
  function beginHandoffSession(sessionId) {
    const handoff = { sessionId, startedAt: Date.now(), timer: null, cancelled: false, timedOut: false };
    handoff.timer = setTimeout(() => {
      if (handoffSessions.get(sessionId) !== handoff) return;
      handoff.timedOut = true;
      clearHandoffSession(sessionId, handoff);
      if (context.sessionId === sessionId) setStatus('Handoff timed out. The conversation is unlocked; cancellation was requested.');
      void Promise.resolve().then(() => chatApi.cancel({ sessionId })).catch(error => {
        if (context.sessionId === sessionId) setStatus('Handoff timed out, but it could not be stopped: ' + error.message);
      });
    }, handoffTimeoutMs);
    handoffSessions.set(sessionId, handoff);
    syncRecoveryHandoff();
    return handoff;
  }
  function updateConversationControls() {
    const locked = conversationBusy() || loadingSession || switchingEngine || sending || handoffForCurrentSession();
    // Changing the model or reasoning level is queued the same way a message is:
    // it applies to the next message, not the running turn, so it stays usable
    // while a response runs. Switching harness, and the session-level settings
    // that restart the engine process, still wait for the turn to stop.
    $('engineSwitch').disabled = locked;
    $('engineSwitch').title = locked ? 'Available when this conversation stops working' : 'Switch chat mode';
    $('modelPill').disabled = loadingSession || switchingEngine || sending || handoffForCurrentSession();
    renderFastMode();
    $('selPermission').disabled = locked;
    chat.querySelectorAll('.context-recovery button').forEach(button => { button.disabled = locked; });
    updateHandoffStop();
    updateSendEnabled();
    updateMessageActions();
  }
  function resetConversationView() {
    cardFinder?.close();
    currentFastMode = false;
    chatScroll.classList.remove('history-opening');
    workPanel.reset();
    closeComputerUseApprovalDialog();
    computerUseEventVersion = 0;
    contextPanel?.reset();
    reviewPanel?.reset();
    historyOpening = false;
    replayingLiveSnapshot = false;
    deferredTurnLayouts.clear();
    deferredVisualCards.clear();
    sending = false;
    drainingQueue = false;
    closePops();
    resetComposerMetrics();
    hideContextTip();
    closeSlash();
    cancelMessageEdit();
    clearTextChoice();
    if ($('questionDialog').open) $('questionDialog').close();
    $('questionDialog').replaceChildren();
    pendingQuestion = null; permissionSubmission = null;
    acceptSessionEvents = false; currentRunId = null; conversationActivity = null; backgroundWork = null;
    requestTurns.clear();
    restoringRun = false; eventsDuringRestore.length = 0;
    compactionStatusesDuringRestore.length = 0;
    permRequestId = null; permissionQueue.length = 0; $('permMask').classList.remove('visible');
    seenPermissionBlocks.clear();
    if ($('permissionBlockedDialog').open) $('permissionBlockedDialog').close();
    clearRunStatus(); setRunning(false);
    conversationPhase = ''; conversationPhaseSessionId = null;
    updateHandoffStop();
    messageQueue = []; messageQueuePaused = false; remoteMessageQueue = []; remoteQueueVersion = -1;
    unifiedQueueAvailable = false; renderMessageQueue();
  }
  const sidebar = createClaudeSidebar({ $, context, contextBusy, canChangeContext, setStatus,
    canReadReply: () => !discussionVisible && !loadingSession && !restoringRun,
    hasDraft: id => cachedDraftPresence(id),
    getDiscussionId: () => discussionVisible ? discussionSurface?.groupId : null, discussionVisible: () => discussionVisible, discussionOpening: () => discussionOpening,
    newSession, openHistorySession, openDiscussions, forkSession, openActionMenu, closePops,
    noteLocalDelete: (id) => {
      draftPresence.delete('draft:' + id);
      pendingSwitches.delete(id);
      for (const key of Object.keys(localStorage)) if (key.startsWith('camellia-chat-') && key.endsWith(':' + id)) localStorage.removeItem(key);
      selfDeletedIds.add(id);
      setTimeout(() => selfDeletedIds.delete(id), 5000);
    } });
  gitUI = window.CamelliaGitPanel.create({
    context,
    openPreview: () => projectBrowser.openGitPreview(),
    getCwd: () => sidebar.sessions.find(session => session.id === context.sessionId)?.cwd
      || sidebar.workspaces.find(workspace => workspace.id === context.workspaceId)?.path || '',
    setStatus, fileViewer, closeFilePreview, openPreviewExternally, revealFile, updatePreviewWidth, openActionMenu,
    closeWorkPanel: () => workPanel.setOpen(false), onUpdate: () => workPanel.render(),
  });
  const workPanel = window.createWorkPanel({ context, setStatus, openFilePreview,
    shouldFollow: () => followRunOutput && !userScrollActive, gitPanel: gitUI,
    onComputerUseSync: task => syncComputerUseApprovalDialog(task),
    onProjectPreview: () => projectBrowser.open(),
    getEngine: () => loadedEngine || harnessId, getGoal: () => window.CamelliaGoalState?.get() || null });
  window.CamelliaWorkPanelGoal = goal => workPanel.goal?.(goal);
  $('projectBrowserStage').appendChild(fileViewer);
  const projectBrowser = window.createProjectBrowser?.({
    context, setStatus,
    openFilePreview: openFilePreviewInPanel, closeFilePreview: closeFilePreviewInPanel, cancelPreview, openActionMenu,
    closeOtherPanels: () => { workPanel.setOpen(false); contextPanel?.setOpen(false); reviewPanel?.setOpen(false); },
    closeGitViewer: () => gitUI?.markClosed(),
    onAnnotations: ({ prompt, attachments: paths }) => {
      composerEditor.insert(prompt, composerEditor.selection(), false);
      addAttachments(paths);
      renderAttachments({ preserve: true });
      composerEditor.focus();
    },
  }) || { open() {} };
  contextPanel = window.createContextPanel({
    context,
    getEngine: () => loadedEngine || harnessId,
    setStatus,
    onOpen: () => workPanel.setOpen(false),
    openConversation: id => void openHistorySession(id),
  });
  reviewPanel = window.createReviewPanel({ context, getEngine: () => loadedEngine || harnessId, setStatus,
    onOpen: () => { workPanel.setOpen(false); contextPanel?.setOpen(false); } });
  // A card created during the turn makes the finder relevant without a reload.
  function noteCardAvailability(card) {
    if (!card || !card.cardId) return;
    cardFinder?.setAvailable(true);
  }
  // Scrolls to a card and draws attention to it. A card may sit inside a
  // collapsed process disclosure, so opening that disclosure is part of the
  // reveal rather than an instruction to the user.
  function revealCard(card) {
    const id = String(card.cardId || '');
    if (!id) return;
    const selector = '.visualize-block[data-visualize-card-id="' + CSS.escape(id) + '"]';
    const block = [...chat.querySelectorAll(selector)].findLast(
      entry => !card.revision || Number(entry.dataset.visualizeRevision) === card.revision);
    if (!block) {
      $('cardSearchToggle').focus();
      void window.CamelliaVisualize.previewRevision(card, context.sessionId, harnessId);
      return;
    }
    const process = block.closest('.execution-process');
    if (process && !process.open) process.open = true;
    followRunOutput = false;
    block.scrollIntoView({ block: 'center', behavior: 'smooth' });
    block.classList.add('is-revealed');
    setTimeout(() => block.classList.remove('is-revealed'), 1600);
  }
  // Cards outnumber turns, so finding one by title must not mean scrolling the
  // transcript. The finder reads the stored index and scrolls to the card.
  const cardFinder = window.CamelliaCardFinder?.mount({
    button: $('cardSearchToggle'), panel: $('cardFinder'), input: $('cardFinderInput'),
    status: $('cardFinderStatus'), list: $('cardFinderList'),
    getSessionId: () => context.sessionId,
    onStatus: setStatus,
    onOpen: card => {
      if (card.historical) {
        $('cardSearchToggle').focus();
        void window.CamelliaVisualize.previewRevision(card, context.sessionId, harnessId);
      } else {
        revealCard(card);
      }
    },
  });
  // The button only appears when the conversation actually has cards, so a
  // plain chat keeps its original header.
  async function refreshCardFinderAvailability() {
    const sessionId = context.sessionId;
    if (!cardFinder || !sessionId || !window.dshDesktop.visualizeList) {
      cardFinder?.setAvailable(false);
      return;
    }
    try {
      const result = await window.dshDesktop.visualizeList({ sessionId });
      if (context.sessionId !== sessionId) return;
      cardFinder.setAvailable(Boolean(result?.ok && result.cards?.length));
    } catch {
      cardFinder.setAvailable(false);
    }
  }
  $('ctxRing').addEventListener('click', () => {
    const open = !contextPanel?.isOpen?.();
    contextPanel?.setOpen(open);
    $('ctxRing').setAttribute('aria-expanded', String(Boolean(open)));
  });
  // A side panel reserves room beside the chat only while the remaining
  // column still fits inline media at its fixed size. When the window narrows
  // past that budget the panel gives way first, before the conversation list
  // collapses, so the conversation keeps its width. A panel opened by hand in
  // a tighter window floats over the chat instead of shrinking it.
  const mainElement = document.querySelector('.app > .main');
  conversationNavigator = window.CamelliaConversationNavigator?.create({
    rail: $('conversationRail'), scroll: chatScroll, chat, main: mainElement, enabled: showConversationNavigator,
  });
  const INLINE_MEDIA_WIDTH = 560; // Keep in sync with --inline-media-width
  const CHAT_GUTTER = 48;         // chat-scroll left and right padding
  const SIDE_PANEL_RESERVE = 472; // Keep in sync with --side-panel-width + 16px
  let sidePanelFitKind = null, sidePanelFits = false;
  function updatePanelReservation() {
    const open = ['context', 'work', 'project', 'review'].find(kind => mainElement.classList.contains('has-' + kind + '-panel'))
      || (mainElement.classList.contains('has-card-finder') ? 'cards' : null);
    const panels = { context: contextPanel, work: workPanel, project: projectBrowser.launcher, review: reviewPanel };
    const fits = Boolean(open)
      && mainElement.clientWidth - SIDE_PANEL_RESERVE - CHAT_GUTTER >= INLINE_MEDIA_WIDTH;
    mainElement.classList.toggle('panel-fits', fits);
    if (open && open === sidePanelFitKind && sidePanelFits && !fits) {
      if (open === 'cards') cardFinder?.close();
      else panels[open]?.setOpen(false);
    }
    sidePanelFitKind = open;
    sidePanelFits = fits;
  }
  new ResizeObserver(updatePanelReservation).observe(mainElement);
  new MutationObserver(updatePanelReservation).observe(mainElement, { attributes: true, attributeFilter: ['class'] });
  updatePanelReservation();
  const goalUI = createClaudeGoalUI({ $, context, setSessionId: setConversationSessionId, watchConversation, canChangeContext: () => !editingMessage && !handoffForCurrentSession() && canChangeContext() && !running, openHistorySession, setStatus,
    acceptEvents: () => { acceptSessionEvents = true; }, onChange: () => { sidebar.updateLabel(); updateConversationControls(); queueMicrotask(drainMessageQueue); }, openActionMenu, closePops });

  // /find turns the composer into a file search box: type what you want, and
  // the matching files come back on this computer as a normal reply, ready for
  // the artifact panel here and the download sheet on the phone.
  function createFindUI() {
    let draft = false, savedPlaceholder = null;
    const row = $('findRow');
    function render() {
      row.replaceChildren();
      row.hidden = !draft;
      if (!draft) return;
      const chip = document.createElement('span');
      chip.className = 'goal-chip draft';
      chip.title = 'File search';
      chip.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-4.2-4.2"/></svg><span class="goal-chip-text"></span><button class="attchip-x" title="Remove">✕</button>';
      const text = chip.querySelector('.goal-chip-text');
      text.dataset.i18n = '';
      text.textContent = 'Find files';
      chip.querySelector('.attchip-x').addEventListener('click', event => { event.stopPropagation(); setDraft(false); });
      row.appendChild(chip);
      const scope = document.createElement('span');
      scope.className = 'goal-chip draft';
      scope.title = 'Searched folders';
      const scopeText = document.createElement('span');
      scopeText.className = 'goal-chip-text'; scopeText.dataset.i18n = '';
      scopeText.textContent = findScopeLabel();
      scope.appendChild(scopeText);
      row.appendChild(scope);
    }
    function findScopeLabel() {
      const session = sidebar.sessions.find(entry => entry.id === context.sessionId);
      const workspace = sidebar.workspaces.find(item => item.id === (session?.workspaceId || context.workspaceId));
      return workspace ? 'Folder: ' + workspace.name : 'This conversation folder';
    }
    function setDraft(value, focus = true) {
      draft = value;
      if (draft) {
        if (!savedPlaceholder) savedPlaceholder = input.placeholder;
        input.placeholder = "Describe the file (press Enter with nothing to list recent files)";
        if (focus) input.focus();
      } else if (savedPlaceholder) {
        input.placeholder = savedPlaceholder;
        savedPlaceholder = null;
      }
      render();
      updateSendEnabled();
    }
    async function run(query) {
      if (context.sessionId && conversationBusy()) { setStatus('Available when this conversation stops working'); return false; }
      setStatus(query ? 'Looking for files…' : 'Listing recent files…');
      try {
        const result = await chatApi.find({ sessionId: context.sessionId || null, workspaceId: context.workspaceId || null, query });
        if (!result?.ok) { setStatus(result?.error || 'Search failed'); return false; }
        setDraft(false);
        if (result.sessionId !== context.sessionId) await openHistorySession(result.sessionId);
        else await openHistorySession(context.sessionId);
        setStatus(result.count ? window.CamelliaI18n.t(result.count === 1 ? '{0} file found' : '{0} files found').replace('{0}', String(result.count))
          : query ? 'No matching files' : 'No files from earlier conversations yet');
        return true;
      } catch (error) { setStatus(error.message); return false; }
    }
    return { isDraft: () => draft, reveal: () => setDraft(true), setDraft, run };
  }
  const findUI = createFindUI();

  let pendingForkId = null;
  let forkingFromReply = false;
  const tasksUI = createScheduledTasksUI({ $, context, setStatus });
  async function forkSession(s) {
    if (!canChangeContext()) return;
    loadingSession = true;
    input.disabled = true;
    updateConversationControls();
    updateSendEnabled();
    sidebar.updateLabel();
    setStatus('Forking session…');
    try {
      await window.CamelliaI18n.ready;
      const title = window.CamelliaI18n.t('Fork of {0}').replace('{0}', () => s.title);
      const res = await chatApi.forkSession({ sessionId: s.id, title });
      if (!res.ok) throw new Error(res.error);
      pendingForkId = null;
      const workspace = sidebar.workspaces.find(entry => entry.id === context.workspaceId);
      if (workspace?.collapsed) await chatApi.metaOp({ op: 'toggle-collapse', workspaceId: workspace.id });
      await sidebar.load();
      loadingSession = false;
      if (await openHistorySession(res.sessionId, { keepStatus: true })) {
        setStatus('Session forked. Use Rename in its sidebar menu to change its name.');
        input.focus();
      }
    } catch (err) { setStatus('Could not fork session: ' + err.message); }
    finally {
      loadingSession = false;
      input.disabled = false;
      updateConversationControls();
      updateSendEnabled();
      sidebar.updateLabel();
    }
  }
  async function forkFromReply(message, control = null) {
    const sessionId = context.sessionId;
    const turn = typeof message === 'function' ? message() : message;
    const data = turn?.messageData || {};
    if (forkingFromReply || control?.disabled) return;
    if (!sessionId || !Number.isSafeInteger(data.userSeq) || !Number.isSafeInteger(data.assistantSeq)) {
      setStatus('Choose a completed reply to fork from');
      return;
    }
    if (data.current) {
      setStatus('Wait for this reply to finish before forking from it');
      return;
    }
    if (!canChangeContext()) return;
    const source = sidebar.sessions.find(entry => entry.id === sessionId);
    forkingFromReply = true;
    updateMessageForks();
    try {
      await window.CamelliaI18n.ready;
      const sourceTitle = source?.title || $('headerTitle').textContent || 'this conversation';
      const title = window.CamelliaI18n.t('Fork of {0}').replace('{0}', () => sourceTitle);
      setStatus(window.CamelliaI18n.t('Forking from this reply...'));
      const res = await chatApi.forkSession({ sessionId, title, userSeq: data.userSeq, assistantSeq: data.assistantSeq });
      if (!res.ok) throw new Error(res.error);
      pendingForkId = null;
      const workspace = sidebar.workspaces.find(entry => entry.id === context.workspaceId);
      if (workspace?.collapsed) await chatApi.metaOp({ op: 'toggle-collapse', workspaceId: workspace.id });
      await sidebar.load();
      if (await openHistorySession(res.sessionId, { keepStatus: true })) {
        setStatus('Session forked. Use Rename in its sidebar menu to change its name.');
        input.focus();
      }
    } catch (error) {
      setStatus('Could not fork this reply: ' + error.message);
    } finally {
      forkingFromReply = false;
      updateMessageForks();
    }
  }
  function updateConversationLocation() {
    const query = new URLSearchParams(location.search);
    query.set('harness', harnessId);
    for (const key of ['new', 'workspace', 'addWorkspace']) query.delete(key);
    if (context.sessionId) query.set('conversation', context.sessionId);
    else query.delete('conversation');
    history.replaceState(null, '', '?' + query);
  }
  function applyChatHarness(engine) {
    if (engine === harnessId) return;
    ++settingsLoadSeq;
    setChatHarness(engine);
    accountModels = [];
    MODELS.length = 0;
    LEVELS.splice(0, LEVELS.length, { id: '', label: 'Default' });
    currentModel = ''; currentLevel = ''; currentConnection = 'api'; currentFastMode = false;
    currentPermission = chatProfile.permission;
    emptyStateTemplate.querySelector('[data-harness-name]').textContent = chatProfile.name;
    $('engineSwitch').value = engine;
    window.CamelliaWorkbenchNavigation?.rememberEngine(engine);
    updateConversationLocation();
  }
  async function openHistorySession(id, { keepStatus = false, preserveScroll = false } = {}) {
    const preservedScroll = preserveScroll ? { top: chatScroll.scrollTop, follow: followRunOutput } : null;
    if (!canChangeContext()) return false;
    if (!await saveDraftBeforeNavigation()) return false;
    if (!await leaveDiscussion()) return false;
    const seq = ++sessionOpenSeq;
    let draftRestored = false;
    resetConversationView();
    followRunOutput = preservedScroll ? preservedScroll.follow : true;
    userScrollActive = false;
    userScrollIntentUntil = 0;
    const computerUseVersion = computerUseEventVersion;
    chatScroll.classList.add('history-opening');
    loadingSession = true; input.disabled = true;
    historyOpening = true;
    restoringRun = true;
    // History loads asynchronously; drop the previous conversation's goal chip
    // now instead of leaving its blocked/paused state visible until the incoming
    // conversation's goal arrives. Reloading the same conversation keeps it.
    if (context.sessionId !== id) goalUI.reset();
    setConversationSessionId(id);
    messageSelection?.exit();
    // resetConversationView cleared the panel while the old session id was
    // still current; clear it again for the incoming id so it shows the new
    // conversation's loading state instead of the previous one's request.
    contextPanel?.reset();
    reviewPanel?.reset();
    context.workspaceId = sidebar.sessions.find(entry => entry.id === id)?.workspaceId || null;
    conversationActivity = sidebar.sessions.find(entry => entry.id === id)?.activity || null;
    input.value = ''; attachments = []; clearCardActionDraft(); renderAttachments();
    updateConversationControls();
    updateSendEnabled();
    sidebar.updateLabel();
    try {
      const res = await chatApi.loadSession(id);
      if (seq !== sessionOpenSeq) return false;
      if (!res.ok) {
        setConversationSessionId(null);
        contextPanel?.reset();
        reviewPanel?.reset();
        conversationActivity = null;
        chat.replaceChildren(emptyStateTemplate.cloneNode(true));
        throw new Error(res.error);
      }
      const s = sidebar.sessions.find((entry) => entry.id === id);
      const engine = res.currentEngine || harnessId;
      loadedEngine = engine;
      // Even returning to the current engine supersedes a pending switch in
      // the main process, keeping the native menu and window title in sync.
      const opened = await window.dshDesktop.conversationSwitch({ engine, sessionId: id, navigate: true, inPlace: true });
      if (seq !== sessionOpenSeq || opened.canceled) return false;
      if (!opened.ok) throw new Error(opened.error);
      if (engine !== harnessId) {
        applyChatHarness(engine);
        // History can be read through any engine; its settings must belong to
        // the engine we just adopted before the restored composer is revealed.
        res.settings = await chatApi.getSettings({ sessionId: id });
        if (seq !== sessionOpenSeq) return false;
        if (res.settings?.ok === false) throw new Error(res.settings.error);
      }
      setConversationSessionId(id);
      context.draftOnly = res.createdFromDraft === true && res.seq === 0;
      // Side panels load when opened. Fetching their snapshots for every
      // conversation competes with the transcript on large histories.
      if (contextPanel?.isOpen()) contextPanel.refresh();
      if (res.remoteQueue) applyRemoteQueue(res.remoteQueue);
      void tasksUI.refresh();
      context.workspaceId = res.workspaceId || null;
      saveConversationLocation();
      updateConversationLocation();
      conversationPrefs = res.preferences || conversationPrefs;
      loadedEngine = res.currentEngine || harnessId;
      conversationActivity = res.activity || null;
      backgroundWork = res.backgroundWork || null;
      updateConversationControls();
      $('conversationOrigin').hidden = !conversationPrefs.showOrigin || !res.origin;
      $('conversationOrigin').textContent = res.origin === harnessId ? 'Created in this engine' : 'Created in ' + res.origin;
      if (res.settings) applySessionSettings(res.settings);
      const savedPending = pendingSwitchFor(id);
      if (savedPending?.engine === loadedEngine) savePendingSwitch(id, null);
      else if (savedPending && savedPending.engine !== harnessId) applyChatHarness(savedPending.engine);
      void loadSettings();
      updateConversationControls();
      acceptSessionEvents = false;
      currentRunId = null;
      pendingForkId = null;
      turnEl = null;
      turnEngine = null;
      blocks = {};
      pendingTools = {};
      todoItems = null;
      todoPanelEl = null;
      hideSuggestion();
      chat.innerHTML = '';
      const title = s?.title || res.title || "Session " + id.slice(0, 8);
      $('headerTitle').textContent = context.draftOnly && title === 'New session' ? window.CamelliaI18n.t(title) : title;
      $('headerTitle').dataset.titled = '1';
      // A failed compaction notice only offers recovery while the backend still
      // reports it as the current boundary (not after a successful handoff or
      // once the conversation moved on).
      const historyOptions = { recoverFailure: Boolean(res.compaction), requestUsage: res.requestUsage || null,
        sessionStats: res.sessionStats || null, metrics: res.composerMetrics };
      if (!res.live && !await renderHistoryMessages(res.messages, res.historyPage, historyOptions)) return false;
      if (!res.live) {
        const last = res.messages.findLast(message => ['user', 'assistant'].includes(message.role));
        const failedReply = last?.role === 'assistant' && last.runResult?.subtype === 'error'
          && last.runResult.is_error !== false;
        if (failedReply) void window.dshDesktop.conversationCommand({
          engine: res.currentEngine || harnessId, action: 'mark-reply-handled', payload: { id },
        });
        if (last?.role === 'assistant' && (!last.runResult || last.runResult.subtype === 'success'))
          offerTextChoice([...chat.querySelectorAll('.turn')].at(-1),
            answerText(last.outputBlocks?.filter(block => block.phase === 'final_answer').at(-1)?.text || last.text));
      }
      showFailedSend(readUi('failed-send:' + id));
      if (!chat.childElementCount) chat.innerHTML = "<div class=\"empty-state\"><div class=\"empty-state-desc\" data-i18n>No messages to display. Send a message to continue this session.</div></div>";
      sidebar.render();
      // The reply is now visible even if a later side panel fails to restore.
      // Acknowledge it here so the unread label cannot outlive the transcript.
      if (res.lastReplyAt) sidebar.markReplyRead(id, res.lastReplyAt);
      restoreDraft();
      if (canUseUnifiedQueue() && messageQueue.length) void migrateLocalQueueToUnified();
      draftRestored = true;
      // A completed history load needs no status line; keep the two cases that
      // tell the user something they must act on.
      if (!keepStatus) setStatus(res.interrupted ? 'The last turn was interrupted. Review its result before continuing.' : res.truncated ? "Showing the latest 200 messages. Continuation uses the full history." : '');
      if (!await applyLiveRun(res.live, historyOptions)) return false;
      workPanel.update(res.subagents);
      if (computerUseEventVersion === computerUseVersion) {
        workPanel.computerUse(res.computerUse || null);
        syncComputerUseApprovalDialog(res.computerUse);
      }
      void workPanel.syncComputerUseState(id);
      void reviewPanel?.refreshContext();
      void refreshCardFinderAvailability();
      renderBackgroundWork();
      if (seq !== sessionOpenSeq) return false;
      const lastSeq = res.live?.eventSeq || 0;
      const liveRun = res.live?.runId;
      restoringRun = false;
      for (const event of eventsDuringRestore.splice(0)) if (event.type === 'conversation:activity' || event.runId !== liveRun || event.eventSeq > lastSeq) handleEvent(event);
      // A send waiting on compaction has no committed user row yet. Restore
      // its optimistic message so reloading or switching back does not hide it.
      const livePending = pendingConversationSend();
      // Edited messages keep their original row in history until the backend
      // accepts the revision; only a new message needs an optimistic copy.
      const storedPending = livePending ? (livePending.editSeq ? null : livePending) : persistedPendingSend(id);
      if (storedPending) {
        // A live run already carries its own committed user row.
        if (res.live || pendingSendCommitted(res.messages, storedPending)) {
          clearPendingSend(id, storedPending.id);
        } else if (livePending || res.activity === 'running' || res.compaction?.state === 'running' || res.handoff?.state === 'running') {
          renderPendingSend(storedPending);
        } else if (['failed', 'cancelled'].includes(res.compaction?.state) || ['failed', 'cancelled'].includes(res.handoff?.state)) {
          const failure = ['failed', 'cancelled'].includes(res.compaction?.state) ? res.compaction : res.handoff;
          const attempt = { text: storedPending.promptText ?? storedPending.text, displayText: storedPending.displayText,
            composerText: storedPending.text, basePrompt: storedPending.basePrompt, quotes: storedPending.quotes || [],
            attachments: storedPending.attachments || [], at: storedPending.at,
            error: failure.error || (failure.state === 'cancelled'
              ? (failure === res.handoff ? 'Handoff canceled' : 'Compaction canceled')
              : (failure === res.handoff ? 'Handoff failed' : 'Compaction failed')) };
          clearPendingSend(id, storedPending.id);
          writeUi('failed-send:' + id, attempt);
          showFailedSend(attempt);
        } else {
          clearPendingSend(id, storedPending.id);
        }
      }
      const pending = pendingConversationSend();
      if (pending?.phase || res.compaction || res.handoff) handleConversationStatus({ sessionId: id, replay: true,
        text: pending?.phase || (res.compaction?.state === 'running' ? 'Compacting context…'
          : res.handoff?.state === 'running' ? res.handoff.text || 'Handoff in progress…' : ''),
        compaction: res.compaction, handoff: res.handoff });
      for (const status of compactionStatusesDuringRestore.splice(0)) handleConversationStatus(status);
      updateSwitchHint();
      if (handoffForCurrentSession()) {
        updateHandoffStop();
        if (!conversationPhase) setStatus('Handoff in progress…');
      }
      void goalUI.refresh();
      // Hidden Windows windows may never deliver an animation frame. Bound the
      // presentation wait and finish pending renders before the final scroll.
      await new Promise(resolve => {
        let frame;
        const finish = () => { clearTimeout(timer); cancelAnimationFrame(frame); resolve(); };
        const timer = setTimeout(finish, 100);
        frame = requestAnimationFrame(finish);
      });
      if (seq !== sessionOpenSeq) return false;
      flushBlockRenders();
      if (preservedScroll && !preservedScroll.follow) chatScroll.scrollTop = preservedScroll.top;
      else if (followRunOutput && !userScrollActive) scrollToLatest();
      return true;
    } catch (err) {
      if (seq === sessionOpenSeq) {
        if (!/archived/i.test(err.message)) setStatus("Could not load: " + err.message);
        // Do not leave the panel on its switch-in-progress row when opening
        // the session failed after the id was adopted.
        contextPanel?.refresh({ includeStatic: true });
      }
      return false;
    }
    finally {
      if (seq === sessionOpenSeq) {
        historyOpening = false; loadingSession = false;
        input.disabled = handoffForCurrentSession() || manualCompactions.has(context.sessionId);
        restoringRun = false;
        renderCompactionStatus(storageCompactions.get(context.sessionId));
        updateSendEnabled(); updateConversationControls(); sidebar.updateLabel();
        if (draftRestored) saveDraft(); else restoreDraft();
        if (preservedScroll && !preservedScroll.follow) chatScroll.scrollTop = preservedScroll.top;
        else if (followRunOutput && !userScrollActive) chatScroll.scrollTop = chatScroll.scrollHeight;
        chatScroll.classList.remove('history-opening');
        restoreFailedMessageEdit();
      }
    }
  }

  function attachRequestUsage(rows, usage) {
    if (!usage) return rows;
    return rows.map(row => {
      const view = row.role === 'assistant' && Number.isSafeInteger(row.userSeq) ? usage[row.userSeq] : null;
      return view && view.leadSeq === row.seq ? { ...row, requestUsage: view } : row;
    });
  }

  async function renderHistoryMessages(messages, pagination, { recoverFailure = true, requestUsage = null, sessionStats = null, metrics } = {}) {
      messages = attachRequestUsage(messages, requestUsage);
      const openSeq = sessionOpenSeq;
      const latestAssistant = messages.findLast(message => message.role === 'assistant');
      const latestUser = messages.findLast(message => message.role === 'user');
      restoreComposerMetrics(messages, metrics, sessionStats);
      const pageSize = 100;
      let start = Math.max(0, messages.length - pageSize);
      if (start || pagination?.nextBefore != null) {
        const earlier = document.createElement('button');
        earlier.type = 'button'; earlier.className = 'history-earlier';
        earlier.textContent = window.CamelliaI18n.t('Load earlier messages');
        chat.appendChild(earlier);
        earlier.onclick = async () => {
          earlier.disabled = true;
          const anchor = earlier.nextSibling;
          const top = anchor?.getBoundingClientRect().top;
          try {
            let rows;
            if (start) {
              const end = start; start = Math.max(0, start - pageSize); rows = messages.slice(start, end);
            } else {
              const response = await chatApi.loadSession(context.sessionId, { before: pagination.nextBefore, version: pagination.version });
              if (openSeq !== sessionOpenSeq) return;
              if (!response.ok) throw new Error(response.error);
              rows = attachRequestUsage(response.messages, response.requestUsage || requestUsage); pagination = response.historyPage;
            }
            if (!await paint(rows, anchor) || openSeq !== sessionOpenSeq) return;
            if (!start && pagination?.nextBefore == null) earlier.remove();
            if (anchor) chatScroll.scrollTop += anchor.getBoundingClientRect().top - top;
            updateMessageActions();
          } catch (error) { if (openSeq === sessionOpenSeq) setStatus(error.message); }
          finally { if (openSeq === sessionOpenSeq) earlier.disabled = false; }
        };
      }
      if (!await paint(messages.slice(start)) || openSeq !== sessionOpenSeq) return false;
      updateMessageActions();
      updateSwitchHint();
      return true;

      async function paint(rows, before = null) {
        let batchStarted = performance.now();
        for (const m of rows) {
          if (openSeq !== sessionOpenSeq) return false;
          if (performance.now() - batchStarted > 8) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (openSeq !== sessionOpenSeq) return false;
            batchStarted = performance.now();
          }
          if (m.role === 'notice') {
            if (m.questionResponse?.questions?.length) {
              renderQuestionResponse({ ...m.questionResponse, responseSeq: m.seq }, chat, before);
              continue;
            }
            if (m.compaction || ['Context compacted automatically', 'Context compacted: summary saved'].includes(m.text)) {
              renderCompactionStatus({ ...m.compaction, engine: m.engine, state: m.compaction?.state || 'completed', error: m.compaction?.error || (m.compaction?.state === 'failed' ? m.text : ''), seq: m.seq }, before,
                { recoverable: recoverFailure });
              continue;
            }
            if (m.handoff || /^Markdown handoff:/i.test(String(m.text || ''))) {
              const match = /^Markdown handoff:\s*([\w-]+)\s*→\s*([\w-]+)/i.exec(String(m.text || ''));
              renderHandoffStatus({ from: m.handoff?.from || match?.[1], to: m.handoff?.to || match?.[2],
                mode: m.handoff?.mode || 'markdown', state: 'completed', seq: m.seq, file: m.file,
                durationMs: m.handoff?.durationMs }, before);
              continue;
            }
            if (!conversationPrefs.showOrigin) continue;
            const note = document.createElement('div'); note.className = 'handoff-notice'; note.textContent = m.text;
            if (m.file) { const button = document.createElement('button'); button.dataset.i18n = ''; button.textContent = 'Open Markdown'; button.onclick = () => window.dshDesktop.conversationOpenHandoff({ sessionId: context.sessionId, file: m.file }); note.appendChild(button); }
            chat.insertBefore(note, before);
          }
          else if (m.role === 'user') {
            // A remote transcript names attachments as `attachedFiles` and
            // deliberately omits host paths. Convert that metadata into the
            // row's names-only attachment records so its tray still renders.
            const metadata = Array.isArray(m.attachments) ? m.attachments
              : Array.isArray(m.attachedFiles) ? m.attachedFiles.filter(file => file && typeof file.name === 'string').slice(0, 20)
              : m.attachments;
            const user = addUser(m.displayText ?? m.text, metadata, { ...m, history: true });
            if (before) chat.insertBefore(user, before);
          }
          else {
            const div = document.createElement('div');
            div.className = 'turn';
            div.dataset.seq = String(m.seq || '');
            const label = m.engine ? ENGINE_SHORT_NAMES[m.engine] || m.engine : 'Assistant';
            div.innerHTML = '<div class="turn-meta">' + (m.engine ? engineAvatar(m.engine) : chatAvatar) + '<span>' + esc(label) + '</span></div><div class="turn-body"><div class="md"></div></div>';
            const runResult = m.runResult;
            const resultOnly = runResult && m.text === runResult.result;
            const body = div.querySelector('.turn-body');
            body.innerHTML = '';
            body.processBlocks = [];
            const process = Array.isArray(m.process) ? m.process : [];
            let finalText = process.length ? m.mobileText ?? m.text : m.text;
            if (process.length && runResult?.result && typeof finalText === 'string') {
              // Terminal mobile text includes the status already shown by the
              // result chip, and may fall back to prose archived in process.
              const suffix = '\n\n' + runResult.result;
              if (finalText === runResult.result) finalText = '';
              else if (finalText.endsWith(suffix)) finalText = finalText.slice(0, -suffix.length);
              const progress = process.filter(block => block.type === 'text').map(block => block.text || '');
              if (finalText === progress.join('\n\n') || finalText === progress.join('')) finalText = '';
            }
            const outputBlocks = Array.isArray(m.outputBlocks) ? m.outputBlocks
              : [{ phase: 'final_answer', text: finalText }];
            // Saved process entries already contain the chronological progress,
            // reasoning and tools. outputBlocks also repeats that progress, so
            // use only its full final answers when restoring a saved process.
            const historyBlocks = process.length
              ? [...process.map(block => ({ ...block, phase: 'commentary' })), ...outputBlocks.filter(block => block.phase === 'final_answer')]
              : outputBlocks;
            await paintProcessBlocks(historyBlocks, body, m, runResult, resultOnly, openSeq);
            layoutTurnProcess(true, body);
            if (runResult) div.appendChild(runResultChip(runResult, false,
              m === latestAssistant && latestUser?.seq < m.seq ? m.userSeq || latestUser.seq : null).chip);
            turnFooter(div, m.at, () => turnCopyText(div), () => div);
            if (Number.isSafeInteger(m.userSeq)) {
              div.messageData = { userSeq: m.userSeq, assistantSeq: m.seq, current: false, engine: m.engine };
              updateTurnFork(div);
            }
            window.CamelliaTurnDetails.render(div, { ...runResult, ...m.turnMetrics, usage: m.usage || runResult?.usage,
              ...(m.requestUsage ? { requestUsage: m.requestUsage } : {}) });
            if (m.requestUsage && Number.isSafeInteger(m.userSeq)) requestTurns.set(m.userSeq, div);
            chat.insertBefore(div, before);
            goalUI.placeStatus?.(div);
            void showTurnArtifacts(div, resultOnly ? '' : m.text, m.artifacts, [], [], m.process || []);
          }
        }
        return true;
      }

      // A saved turn can contain over a hundred tool cards. Their shells are
      // cheap, but decoding every multi-megabyte input and output blocks the
      // history switch. Defer that work until the process disclosure opens.
      async function paintProcessBlocks(blocks, body, message, runResult, resultOnly, openSeq) {
        const tools = blocks.filter(block => block.type === 'tool');
        const deferred = tools.length > 12;
        const deferredCards = [];
        let batchStarted = performance.now();
        for (const block of blocks) {
          if (openSeq !== sessionOpenSeq) return false;
          if (performance.now() - batchStarted > 8) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (openSeq !== sessionOpenSeq) return false;
            batchStarted = performance.now();
          }
          if (block.type === 'tool') {
            const card = window.CamelliaChatControls.makeToolCard(block.title || 'Tool', block.input, openFilePreview,
              { deferred });
            const unfinished = !['completed', 'failed', 'cancelled'].includes(block.status);
            const output = block.text || (unfinished ? runResult?.subtype === 'stopped'
              ? 'Stopped before a tool result was received.' : 'No tool result was received before the response ended.' : '');
            // Parsing a multi-megabyte tool result is exactly the work this
            // disclosure defers. Look for the marker only; parse and mount it
            // when the process opens.
            // Visualization cards are part of the visible answer, not of the
            // collapsed tool log. Parsing one only when the output carries the
            // marker keeps large terminal payloads deferred, while no longer
            // making the card depend on the process disclosure being opened.
            // A finished turn keeps that disclosure closed, so the old order
            // silently lost every card after switching away and back even
            // though both history and card files were intact.
            // Stored Codex tool results wrap the payload as an escaped JSON
            // string, so the marker arrives as \"visualize\" rather than
            // "visualize". Match the key itself instead of one serialization.
            const visualHint = !unfinished && typeof output === 'string' && /\\?"visualize\\?"/.test(output);
            const visual = deferred && !visualHint ? false : addVisualizeResult(output, body);
            const failed = unfinished || block.status === 'failed' || block.status === 'cancelled';
            card.setOutput(visualizeOutputLabel(visual, output), failed);
            if (deferred) deferredCards.push(card);
            body.processBlocks.push(card.el);
            body.appendChild(card.el);
            continue;
          }
          if (block.type === 'thinking') {
            if (block.text?.trim()) {
              const think = buildThinkBlock('Completed', false, false);
              think.querySelector('.think-body').textContent = block.text;
              body.processBlocks.push(think);
              body.appendChild(think);
            }
            continue;
          }
          if (!block.text || resultOnly && block.phase === 'final_answer') continue;
          if (block.type === 'plan') {
            const plan = document.createElement('div'); plan.className = 'md';
            plan.dataset.phase = 'commentary'; plan.textContent = block.text;
            body.processBlocks.push(plan);
            body.appendChild(plan);
            continue;
          }
          const { body: text, thinking } = splitThinking(block.text);
          if (thinking.trim()) {
            const think = buildThinkBlock('Completed', false, false);
            think.querySelector('.think-body').textContent = thinking.trim();
            body.processBlocks.push(think);
            body.appendChild(think);
          }
          const el = document.createElement('div'); el.className = 'md'; el.innerHTML = replyMarkdown(text, message.sources);
          el.dataset.phase = block.phase || 'commentary';
          el.artifactText = text;
          body.processBlocks.push(el);
          body.appendChild(el);
        }
        if (!deferredCards.length) return true;
        const process = body.querySelector(':scope > .execution-process');
        let filled = false;
        const load = async () => {
          if (filled) return;
          filled = true;
          let batchStarted = performance.now();
          for (const card of deferredCards) {
            if (openSeq !== sessionOpenSeq || !body.isConnected) return;
            if (performance.now() - batchStarted > 8) {
              await new Promise(resolve => setTimeout(resolve, 0));
              if (openSeq !== sessionOpenSeq || !body.isConnected) return;
              batchStarted = performance.now();
            }
            card.fill();
          }
        };
        const arm = () => {
          const current = body.querySelector(':scope > .execution-process');
          if (!current || current.dataset.deferredCards) return;
          current.dataset.deferredCards = 'true';
          current.addEventListener('toggle', () => { if (current.open && !filled) void load(); });
        };
        if (process) arm();
        setTimeout(arm, 0);
        return true;
      }
  }

  function updateSwitchHint() {
    chat.querySelector('.switch-hint')?.remove();
    if (!context.sessionId || !loadedEngine || loadedEngine === harnessId) return;
    const hint = document.createElement('div');
    hint.className = 'switch-hint';
    const pending = pendingSwitchFor(context.sessionId);
    const waiting = pending?.engine === harnessId;
    const mode = (waiting ? pending.mode : conversationPrefs.mode) === 'markdown' ? 'Markdown handoff' : 'Continue directly';
    const t = window.CamelliaI18n.t;
    hint.textContent = t(waiting ? 'Last reply from {0} · Next message continues with {1}: {2}'
      : 'Last reply from {0} · Continuing with {1}: {2}')
      .replace('{0}', ENGINE_SHORT_NAMES[loadedEngine] || loadedEngine)
      .replace('{1}', chatProfile.name).replace('{2}', t(mode));
    chat.appendChild(hint);
  }

  function flushLiveSnapshotBatch() {
    flushBlockRenders();
    const layouts = [...deferredTurnLayouts];
    deferredTurnLayouts.clear();
    replayingLiveSnapshot = false;
    for (const [body, finished] of layouts) if (body.isConnected) layoutTurnProcess(finished, body);
    maybeScroll(true);
    replayingLiveSnapshot = true;
  }

  async function applyLiveRun(live, historyOptions) {
    if (!live) { acceptSessionEvents = true; return true; }
    const openSeq = sessionOpenSeq;
    setConversationSessionId(live.sessionId); context.workspaceId = live.workspaceId;
    currentRunId = live.runId; acceptSessionEvents = true;
    turnEl = null; blocks = {}; pendingTools = {}; todoItems = null; todoPanelEl = null;
    if (live.engine) turnEngine = live.engine;
    followRunOutput = true;
    requestTurns.clear();
    chat.innerHTML = '';
    if (!await renderHistoryMessages(live.messages, live.historyPage, historyOptions)) return false;
    if (!live.background) addUser(live.displayText ?? live.prompt, live.attachments || [], { seq: live.userSeq, at: live.startedAt });
    setRunning(true);
    runStartedAt = live.startedAt || Date.now();
    sidebar.render();
    scrollToLatest();
    chatScroll.classList.remove('history-opening');
    setStatus('Restoring live progress…');
    replayingLiveSnapshot = true;
    try {
      // Tool approvals and task questions are independent of transcript layout.
      // Restore them before the event backlog so a long run cannot hide an
      // action that needs input. This includes `AskUserQuestion`: its dialog
      // must open immediately, not after every earlier event has replayed.
      const replayEvents = [];
      for (const event of live.events) {
        if (event.type === 'gui:permission') queuePermission(event);
        else replayEvents.push(event);
      }
      // Other snapshot events retain their order. New arrivals remain buffered
      // until this snapshot has been painted, then replay after its cursor.
      for (let index = 0; index < replayEvents.length; index++) {
        if (index && index % 50 === 0) {
          flushLiveSnapshotBatch();
          await new Promise(resolve => setTimeout(resolve, 0));
          if (openSeq !== sessionOpenSeq) return false;
        }
        const buffering = restoringRun;
        restoringRun = false;
        try { handleEvent(replayEvents[index]); }
        finally { restoringRun = buffering; }
      }
      flushLiveSnapshotBatch();
      const attached = turnEl && turnEl.isConnected;
      const position = attached ? [...chat.children].indexOf(turnEl) + 1 : 0;
      reportRendererDiagnostic('live restore ' + live.sessionId + ' run ' + live.runId + ': '
        + live.events.length + ' events, '
        + (attached ? 'turn ' + position + '/' + chat.children.length + ' with '
          + (turnEl.querySelector('.turn-body')?.childElementCount || 0) + ' blocks' : 'no attached turn'));
      return true;
    } finally {
      replayingLiveSnapshot = false;
      deferredTurnLayouts.clear();
    }
  }
  // ---------- settings panel ----------
  $('settingsBtn').addEventListener('click', () => { closePops(); void window.dshDesktop.openSettingsWindow(); });
  function applyRouterModels(state) {
    if (state?.ok === false) return;
    routeModelCatalog = state || {};
    if (Array.isArray(state?.providers)) modelCtxCaps.clear();
    for (const p of state?.providers || []) {
      if (state.enabled === false || p.enabled === false || (p.keys && !p.keys.some(key => key.enabled))) continue;
      for (const m of p.models || []) {
        const previous = modelCtxCaps.get(m.id) || {};
        const limits = { ...previous };
        for (const field of ['contextWindow', 'maxContext']) {
          if (m[field] > 0) limits[field] = previous[field] ? Math.min(previous[field], m[field]) : m[field];
        }
        const effectiveWindow = m.contextWindow || m.maxContext;
        if (effectiveWindow > 0) limits.effectiveWindow = previous.effectiveWindow ? Math.min(previous.effectiveWindow, effectiveWindow) : effectiveWindow;
        modelCtxCaps.set(m.id, limits);
      }
    }
    for (const [id, profile] of Object.entries(state?.modelProfiles || {})) {
      const limits = { ...modelCtxCaps.get(id) };
      if (!limits.effectiveWindow) limits.effectiveWindow = profile.contextWindow;
      if (!limits.maxContext) limits.maxContext = profile.maxContext;
      modelCtxCaps.set(id, limits);
    }
    updateCtxRing();
    if (Array.isArray(state?.models)) routeModels = state.enabled ? state.models : [];
    applyApiLevels();
    if (accountSubscription() && (accountModels.length || googleSubscription())) return;
    if (!Array.isArray(state?.models)) return;
    const models = state.enabled ? state.models : [];
    const canonical = currentModel.replace(/:cloud$/, '');
    // Keep the saved selection ID on its canonical row, including legacy :cloud IDs.
    MODELS.splice(0, MODELS.length, ...(models.length ? [] : [{ id: '', label: "Configure models in Camellia first" }]),
      ...models.map(id => ({ id: id === canonical ? currentModel : id, label: routeModelLabel(id) })));
    if (currentModel && !models.includes(canonical)) {
      MODELS.push({ id: currentModel, label: canonical + " (no route configured)" });
    }
    renderModelPill();
    const route = state.lastRoute;
    if (route && route.model === canonical) {
      $('modelPill').title = route.providerName + ' · ' + route.reason;
    }
  }

  function applySessionSettings(s) {
    currentConnection = s.connection || 'api';
    if (harnessId === 'antigravity') {
      $('selPermission').querySelector('[value="ask"]').textContent = googleSubscription() ? 'CLI defaults' : 'Ask before acting';
    }
    currentPermission = permissionLevel(harnessId, s.permissionMode || chatProfile.permission);
    $('selPermission').value = currentPermission;
    currentLevel = s.thinkingBudget || '';
    currentModel = s.model || '';
    currentFastMode = harnessId === 'codex' && (context.sessionId ? s.fastMode : readUi('draft:' + draftKey())?.codexFastMode) === true;
    if (googleSubscription()) {
      const family = accountFamily(currentModel);
      if (family) currentModel = family.id;
    }
    // Keep previously saved custom model selectable even if not in the list.
    if (currentModel && !MODELS.some((m) => m.id === currentModel)) {
      MODELS.push({ id: currentModel, label: currentModel });
    }
    renderModelPill();
  }

  function applyApiLevels() {
    const model = accountModels.find(m => m.id === currentModel);
    const efforts = accountSubscription() ? (model?.supportedReasoningEfforts || [])
      .map(e => e.reasoningEffort || e).filter(id => typeof id === 'string') : window.CamelliaModelLevels.levelsFor(currentModel, routeModelCatalog);
    LEVELS.splice(0, LEVELS.length, { id: '', label: 'Default' },
      ...efforts.map(id => ({ id, label: window.CamelliaModelLevels.labelFor(id, currentModel, accountSubscription() ? undefined : routeModelCatalog) })));
    // The saved level may have been rendered before its model's levels loaded.
    renderModelPill();
  }
  async function loadSettings() {
    const seq = ++settingsLoadSeq, sessionId = context.sessionId, engine = harnessId;
    try {
      const selected = await chatApi.getSettings({ sessionId });
      if (seq !== settingsLoadSeq || sessionId !== context.sessionId || engine !== harnessId) return;
      if (selected.ok === false) throw new Error(selected.error);
      const subscription = supportsAccounts() && selected.connection === 'subscription';
      // Engines with subscriptions load both lists so the composer can offer
      // account and API models together and pick the connection itself.
      const [routerState, accountState, preferences] = await Promise.all([
        window.dshDesktop.apiRouterGetState(),
        supportsAccounts() ? Promise.resolve().then(() => window.dshDesktop[engine + 'AccountState'](
          ['codex', 'antigravity'].includes(engine) ? { id: selected.subscriptionId } : undefined))
          .catch(error => ({ ok: false, error: error.message })) : Promise.resolve(null),
        window.dshDesktop.workbenchSettings(),
      ]);
      if (seq !== settingsLoadSeq || sessionId !== context.sessionId || engine !== harnessId) return;
      hiddenSubscriptionModels = preferences?.hiddenSubscriptionModels || {};
      accountModels = accountState?.ok && Array.isArray(accountState.models) ? accountState.models : [];
      applySessionSettings(selected);
      // Fills API routes and context caps independently of account sign-in.
      applyRouterModels(routerState);
      if (subscription) {
        const account = accountState || {};
        const apiOnly = !accountModels.length && !(googleSubscription() && antigravityConnectionBound()) && routeModels.length > 0;
        if (!account.ok && !apiOnly) throw new Error(account.error);
        if (!apiOnly) {
          const visible = visibleAccountModels();
          MODELS.splice(0, MODELS.length, ...(accountModels.length ? [] : [{ id: '', label: 'Connect ' + accountName() + ' in settings' }]),
            ...visible.map(model => ({ id: model.id, label: model.name || model.displayName || model.id })));
          if (currentModel && !accountModels.some(model => model.id === currentModel)) {
            // A saved model can belong to the account that was active when it
            // was chosen. The engine resolves the next turn against this
            // account, so show the model that will answer rather than an id
            // this account cannot serve.
            const fallback = accountModels.find(model => model.isDefault) || accountModels[0];
            if (fallback) { currentModel = fallback.id; renderModelPill(); updateCtxRing(); }
            else MODELS.push({ id: currentModel, label: currentModel + ' (refresh account)' });
          }
        }
        $('modelPill').title = window.CamelliaI18n.t('Model · double-click to switch to your model and reasoning default');
        renderModelPill(); updateCtxRing();
      }
      applyApiLevels();
    } catch (error) { if (seq === settingsLoadSeq && sessionId === context.sessionId) setStatus("Could not load settings: " + error.message); }
  }

  window.dshDesktop.onEngineSettingsChanged(({ engine }) => { if (engine === harnessId) void loadSettings(); });
  window.dshDesktop.onArchivedChanged?.(({ id, action, ids }) => {
    // Our own delete already reloaded and moved to the neighbor; ignore its echo.
    if (selfDeletedIds.has(id)) { selfDeletedIds.delete(id); return; }
    if (action === 'delete-all') {
      if (context.sessionId && ids?.includes(context.sessionId)) void newSession(null);
      else void sidebar.load();
      return;
    }
    if (action === 'delete' && context.sessionId === id) void newSession(null);
    else void sidebar.load();
  });

  window.CamelliaWorkbenchNavigation?.rememberEngine(harnessId);
  sidebar.render();
  void goalUI.refresh();
  chatApi.onEvent((ev) => handleEvent(ev));
  window.dshDesktop.onCodexSyncChanged?.(event => {
    if (event?.phase === 'complete' && event.ok === true && event.addedMessages > 0 && event.sessionId === context.sessionId)
      scheduleSyncedHistory(event.sessionId);
  });
  window.addEventListener('camellia:language', () => messageSelection?.refresh());

  async function restoreStoredDrafts(previous, resumeDraft) {
    let created = false;
    if (previous?.draftId && !previous.sessionId) {
      const key = 'draft:' + previous.draftId;
      const draft = readUi(key);
      if (resumeDraft) context.draftId = previous.draftId;
      else if (draftValuePresent(draft)) {
        if (!await keepDraftSession(previous.draftId, previous.workspaceId, previous.engine || harnessId, draft)) {
          context.draftId = previous.draftId;
          return false;
        }
        created = true;
      } else if (draft) writeUi(key, null);
    }
    // Older versions stored one new-session draft per workspace. Keep those
    // drafts reachable even if another conversation was last open.
    const legacyPrefix = uiPrefix + 'draft:new:';
    for (const storageKey of Object.keys(localStorage).filter(key => key.startsWith(legacyPrefix))) {
      const key = storageKey.slice(uiPrefix.length);
      const workspace = storageKey.slice(legacyPrefix.length);
      const workspaceId = workspace === 'standalone' ? null : workspace;
      const saved = readUi(key);
      const resumeLegacy = resumeDraft && !previous?.draftId && workspaceId === (previous?.workspaceId || null);
      if (!draftValuePresent(saved) && !(resumeLegacy && saved?.codexFastMode)) continue;
      const { draftId = crypto.randomUUID(), ...draft } = saved;
      if (!writeUi(key, { ...draft, draftId }) || !writeUi('draft:' + draftId, draft)) continue;
      if (resumeLegacy) {
        context.draftId = draftId;
        if (!saveConversationLocation()) continue;
      } else {
        if (!await keepDraftSession(draftId, workspaceId, harnessId, draft)) continue;
        created = true;
      }
      writeUi(key, null);
      draftPresence.delete(key);
    }
    if (created) await sidebar.load();
    return true;
  }

  void (async () => {
    input.disabled = true;
    await sidebar.load();
    const previous = readUi('location');
    const navigation = new URLSearchParams(location.search), newDraft = navigation.get('new') === '1';
    const id = newDraft ? null : navigation.get('conversation') || previous?.sessionId;
    if (!running) {
      const selectWorkspace = workspace => { context.workspaceId = sidebar.workspaces.some(w => w.id === workspace) ? workspace : null; };
      selectWorkspace(newDraft ? navigation.get('workspace') : previous?.workspaceId);
      if (await restoreStoredDrafts(previous, !newDraft && !id)) {
        if (id) await openHistorySession(id);
      } else selectWorkspace(previous?.workspaceId);
    }
    restoringRun = false; eventsDuringRestore.length = 0;
    await loadSettings();
    await goalUI.refresh();
    restoreDraft(); uiReady = true; input.disabled = false; saveDraft(); sidebar.render();
    if (navigation.get('addWorkspace') === '1') $('wsCreateBtn')?.click();
    if (newDraft) { for (const key of ['new', 'workspace', 'addWorkspace']) navigation.delete(key); history.replaceState(null, '', '?' + navigation); }
    if (navigation.get('discussion') === '1') {
      await openDiscussions({ group: navigation.get('group'), intent: navigation.get('intent') });
    } else if (window.requestIdleCallback) requestIdleCallback(() => { void discussionSurface.prepare().catch(() => {}); });
  })().catch(error => { input.disabled = false; setStatus('Could not restore the conversation: ' + error.message); });
  window.dshDesktop.onApiRouterState(applyRouterModels);

  window.CamelliaChatModeSelect.populate($('engineSwitch'), harnessId);
  $('engineSwitch').disabled = false;
  async function switchConversation(target, mode) {
    const handoffHere = handoffForCurrentSession();
    if (switchingEngine || handoffHere || conversationBusy() || sending || loadingSession) {
      setStatus(handoffHere
        ? 'A handoff is still running. Stop it before starting another.'
        : 'Available when this conversation stops working');
      return { ok: false, error: 'The conversation is busy' };
    }
    const edit = editingMessage;
    const sessionId = context.sessionId;
    const openSeq = sessionOpenSeq;
    const background = Boolean(sessionId);
    const handoff = background ? beginHandoffSession(sessionId) : null;
    if (!background) switchingEngine = true;
    $('engineSwitch').disabled = true;
    updateHandoffStop();
    input.disabled = true;
    updateConversationControls();
    saveDraft();
    setStatus('Preparing conversation…');
    let completed = false;
    try {
      if (!sessionId && currentConnection !== 'subscription' && currentModel) {
        const saved = await chatApi.saveSettings({ model: currentModel });
        if (!saved.ok) throw new Error(saved.error);
      }
      const result = background
        ? await window.dshDesktop.conversationHandoff({ engine: target, sessionId, mode, inPlace: true })
        : await window.dshDesktop.conversationSwitch({ engine: target, sessionId, mode, inPlace: true });
      if (handoff?.cancelled || handoff?.timedOut) return { ok: false, error: 'Handoff stopped' };
      if (!result.ok) throw new Error(result.error);
      if (result.canceled) return result;
      completed = true;
      if (!background && context.sessionId === null && sessionOpenSeq === openSeq) {
        applyChatHarness(target);
        loadedEngine = target;
        resetConversationView();
        chat.replaceChildren(emptyStateTemplate.cloneNode(true));
        await loadSettings();
        await goalUI.refresh();
        restoreDraft();
        sidebar.render();
      }
      return result;
    } catch (error) {
      if (context.sessionId === sessionId) setStatus(error.message);
      return { ok: false, error: error.message };
    } finally {
      if (background && handoff) clearHandoffSession(sessionId, handoff);
      if (!background) switchingEngine = false;
      if (completed && mode === 'markdown' && edit) failedMessageEdits.set(edit.sessionId, {
        seq: edit.div.messageData.seq, text: edit.textarea.value, error: 'Context ready. Send your message again.', isError: false,
      });
      if (context.sessionId === sessionId) {
        conversationPhase = ''; conversationPhaseSessionId = null;
        input.disabled = loadingSession;
      }
      updateConversationControls();
      $('engineSwitch').value = harnessId;
      // The handoff may finish while another conversation is open. Only the
      // conversation that started it reloads, and only after its new native
      // session has been committed.
      if (background && completed && context.sessionId === sessionId && !discussionVisible) await openHistorySession(sessionId);
    }
  }
  async function selectHarnessForConversation(target, mode = conversationPrefs.mode) {
    if (!Object.hasOwn(ENGINE_SHORT_NAMES, target)) return { ok: false, error: 'Unknown engine' };
    const sessionId = context.sessionId;
    if (!sessionId) return switchConversation(target, mode);
    const handoffHere = handoffForCurrentSession();
    if (switchingEngine || handoffHere || conversationBusy() || sending || loadingSession) {
      setStatus(handoffHere ? 'A handoff is still running. Stop it before switching again.'
        : 'Available when this conversation stops working');
      $('engineSwitch').value = pendingSwitchFor()?.engine || harnessId;
      return { ok: false, error: 'The conversation is busy' };
    }
    if (target === loadedEngine) {
      savePendingSwitch(sessionId, null);
      clearTransientHandoffStatus();
      if (harnessId !== loadedEngine) applyChatHarness(loadedEngine);
      await loadSettings();
      updateSwitchHint();
      updateConversationControls();
      $('engineSwitch').value = harnessId;
      return { ok: true, pending: false };
    }
    const value = { engine: target, mode: mode === 'markdown' ? 'markdown' : 'direct' };
    savePendingSwitch(sessionId, value);
    clearTransientHandoffStatus();
    if (harnessId !== target) {
      applyChatHarness(target);
      await loadSettings();
    }
    updateSwitchHint();
    updateConversationControls();
    $('engineSwitch').value = harnessId;
    return { ok: true, pending: true, engine: target, mode: value.mode };
  }
  async function switchOptions(target) {
    const handoffHere = handoffForCurrentSession();
    if (switchingEngine || handoffHere || conversationBusy() || sending || loadingSession) {
      setStatus(handoffHere
        ? 'A handoff is still running. Stop it before switching again.'
        : 'Available when this conversation stops working');
      $('engineSwitch').value = pendingSwitchFor()?.engine || harnessId;
      return;
    }
    const settings = await window.dshDesktop.workbenchSettings(); conversationPrefs = settings.conversations || conversationPrefs;
    if (context.sessionId && conversationPrefs.warnOnSwitch) {
      $('switchTarget').value = target; $('switchMethod').value = conversationPrefs.mode;
      $('switchDialog').showModal();
    } else if (context.sessionId) {
      await selectHarnessForConversation(target, conversationPrefs.mode);
    } else {
      await switchConversation(target, conversationPrefs.mode);
    }
  }
  async function openDiscussions(navigation) {
    if (!uiReady || !canChangeContext()) return;
    const ticket = ++discussionNavigationSeq;
    discussionOpening = true;
    try {
      await discussionSurface.prepare();
      if (ticket !== discussionNavigationSeq || !canChangeContext()) return;
      if (!(discussionVisible ? await discussionSurface.suspend() : await closeFilePreview())) return;
      if (ticket !== discussionNavigationSeq || !canChangeContext()) return;
      await discussionSurface.open(navigation);
      if (ticket !== discussionNavigationSeq || !canChangeContext()) return;
      if (!discussionVisible) {
        if (!await saveDraftBeforeNavigation() || ticket !== discussionNavigationSeq) return;
        ++sessionOpenSeq; resetConversationView();
        loadingSession = false; input.disabled = false;
        setConversationSessionId(null); context.workspaceId = null;
        contextPanel?.reset();
        reviewPanel?.reset();
        discussionVisible = true; document.querySelector('.app > .main').hidden = true;
        $('discussionSurface').hidden = false;
      }
      if (ticket === discussionNavigationSeq && discussionVisible) { setWorkbenchSidebarOpen(false); sidebar.render(); updateDiscussionLocation(); discussionSurface.refresh(); }
    } catch (error) { if (ticket === discussionNavigationSeq) { if (discussionVisible) discussionSurface.error(error); else setStatus(error.message); } }
    finally { if (ticket === discussionNavigationSeq) discussionOpening = false; }
  }
  async function leaveDiscussion() {
    if (discussionVisible && !await discussionSurface.suspend()) return false;
    ++discussionNavigationSeq;
    discussionOpening = false;
    discussionVisible = false;
    setWorkbenchSidebarOpen(false);
    updateDiscussionLocation();
    if ($('discussionSurface')) $('discussionSurface').hidden = true;
    document.querySelector('.app > .main').hidden = false;
    return true;
  }
  function updateDiscussionLocation() {
    const query = new URLSearchParams(location.search);
    for (const key of ['discussion', 'group', 'intent']) query.delete(key);
    if (discussionVisible) {
      query.delete('conversation'); query.set('discussion', '1');
      if (discussionSurface.groupId) query.set('group', discussionSurface.groupId);
    }
    history.replaceState(null, '', '?' + query);
  }
  const discussionHost = document.createElement('section');
  discussionHost.id = 'discussionSurface'; discussionHost.className = 'discussion-surface'; discussionHost.hidden = true;
  document.querySelector('.app').append(discussionHost);
  // The conversation list is a drawer on phones and a collapsible column on
  // desktop. As the window narrows the side panels close first, then the
  // sidebar collapses, so the conversation keeps its width for as long as
  // possible.
  const SIDEBAR_DRAWER_WIDTH = 680;
  // The list stays open while the chat column beside it can still show inline
  // media at full width. Below that it collapses before the media is squeezed.
  const sidebarAutoCollapseWidth = () => (preferredSidebarWidth || 260) + INLINE_MEDIA_WIDTH + CHAT_GUTTER;
  let sidebarCollapsedPreference = readUi('sidebar-collapsed') === true;
  let sidebarAutoOverride = false;
  const sidebarDrawer = () => innerWidth <= SIDEBAR_DRAWER_WIDTH;
  function sidebarCollapsedNow() {
    return !sidebarDrawer() && (sidebarCollapsedPreference
      || (innerWidth < sidebarAutoCollapseWidth() && !sidebarAutoOverride));
  }
  function syncSidebarChrome() {
    const drawerOpen = sidebarDrawer() && document.body.classList.contains('workbench-sidebar-open');
    const collapsed = sidebarCollapsedNow();
    const visible = sidebarDrawer() ? drawerOpen : !collapsed;
    document.body.classList.toggle('workbench-sidebar-collapsed', collapsed);
    $('sidebar').inert = !visible;
    $('workbenchSidebarBackdrop').hidden = !drawerOpen;
    const toggle = $('workbenchSidebarToggle');
    toggle.setAttribute('aria-expanded', String(visible));
    const label = window.CamelliaI18n.t(visible ? 'Hide sidebar' : 'Show sidebar');
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    discussionHost.shadowRoot?.getElementById('sidebarToggle')?.setAttribute('aria-expanded', String(visible));
  }
  function setWorkbenchSidebarOpen(open) {
    if (sidebarDrawer()) document.body.classList.toggle('workbench-sidebar-open', open);
    else document.body.classList.remove('workbench-sidebar-open');
    syncSidebarChrome();
  }
  const toggleWorkbenchSidebar = () => {
    if (sidebarDrawer()) {
      setWorkbenchSidebarOpen(!document.body.classList.contains('workbench-sidebar-open'));
      return;
    }
    const collapsed = sidebarCollapsedNow();
    sidebarCollapsedPreference = !collapsed;
    sidebarAutoOverride = collapsed && innerWidth < sidebarAutoCollapseWidth();
    writeUi('sidebar-collapsed', sidebarCollapsedPreference);
    syncSidebarChrome();
  };
  $('workbenchSidebarToggle').onclick = toggleWorkbenchSidebar;
  $('workbenchSidebarBackdrop').onclick = () => setWorkbenchSidebarOpen(false);
  window.addEventListener('resize', () => {
    if (innerWidth >= sidebarAutoCollapseWidth()) sidebarAutoOverride = false;
    setWorkbenchSidebarOpen(false);
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !document.querySelector('dialog[open]') && !discussionHost.shadowRoot?.querySelector('dialog[open]')) setWorkbenchSidebarOpen(false);
  });
  setWorkbenchSidebarOpen(false);
  let selectedDiscussionId = null;
  async function navigateFromDiscussion(target) {
    if (target !== harnessId) return window.dshDesktop.conversationSwitch({ engine: target, navigate: true });
    const previous = readUi('location');
    if (previous?.sessionId) await openHistorySession(previous.sessionId); else await newSession(previous?.workspaceId);
    return { ok: true };
  }
  discussionSurface = window.CamelliaDiscussionSurface.create({ host: discussionHost,
    onChange: id => { if (discussionVisible && id !== selectedDiscussionId) { selectedDiscussionId = id; sidebar.render(); updateDiscussionLocation(); } },
    onRename: row => sidebar.renameDiscussion(row), onSidebarToggle: toggleWorkbenchSidebar,
  });
  $('engineSwitch').onchange = () => {
    const target = $('engineSwitch').value;
    const current = pendingSwitchFor()?.engine || harnessId;
    $('engineSwitch').value = current;
    if (target !== current) void switchOptions(target);
  };
  window.dshDesktop.onHarnessNavigate?.(target => {
    if (discussionVisible) void navigateFromDiscussion(target);
    else if (target !== (pendingSwitchFor()?.engine || harnessId)) void switchOptions(target);
  });
  window.dshDesktop.onDiscussionNavigate?.(openDiscussions);
  $('switchCancel').onclick = () => {
    $('switchDialog').close();
    $('engineSwitch').value = pendingSwitchFor()?.engine || harnessId;
  };
  $('switchConfirm').onclick = () => {
    $('switchDialog').close();
    const target = $('switchTarget').value, mode = $('switchMethod').value;
    if (context.sessionId) void selectHarnessForConversation(target, mode);
    else void switchConversation(target, mode);
  };
  $('handoffStop').onclick = () => {
    const sessionId = stopHandoffSessionId();
    if (!sessionId) return;
    const handoff = handoffSessions.get(sessionId);
    if (handoff) {
      handoff.cancelled = true;
      clearHandoffSession(sessionId, handoff);
      setStatus('Stopping…');
    }
    void Promise.resolve().then(() => chatApi.cancel({ sessionId })).catch(error => {
      if (context.sessionId === sessionId) setStatus(error.message);
    });
  };
  window.dshDesktop.onConversationStatus(handleConversationStatus);
  document.addEventListener('camellia:surface-change', event => {
    if (event.detail?.surface !== 'agent') return;
    $('engineSwitch').value = harnessId;
    updateConversationControls();
  });
