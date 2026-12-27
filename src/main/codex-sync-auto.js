'use strict';

const fs = require('node:fs');
const path = require('node:path');

function createCodexSyncAutomation({
  shared, stateFile, sync = require('./codex-desktop-import'), publish = () => {}, log = () => {}, accountScope = null,
  watch = fs.watch, setTimer = setTimeout, clearTimer = clearTimeout, debounceMs = 700, rescanMs = 5 * 60 * 1000,
}) {
  const home = path.dirname(stateFile);
  const watchers = new Set();
  const queued = new Set();
  const idleWaiters = new Set();
  let started = false, running = false, rerun = false, timer = null, revision = 0;
  let periodic = null, scanAll = false;

  function emit(event) {
    publish({ ...event, revision: ++revision, at: Date.now() });
  }
  function settleIdle() {
    if (timer || running || queued.size) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  }
  function schedule(id) {
    if (!started) return;
    if (id) queued.add(id); else scanAll = true;
    if (timer) clearTimer(timer);
    timer = setTimer(() => { timer = null; void run(); }, debounceMs);
  }
  function scheduleRescan() {
    if (!started || rescanMs <= 0) return;
    periodic = setTimer(() => {
      if (!started) return;
      // Independent of the debounce timer so continuous writes cannot starve
      // a full check, including links outside a queued single-session edit.
      scanAll = true;
      void run();
      scheduleRescan();
    }, rescanMs);
    periodic.unref?.();
  }
  function watchDirectory(directory, recursive, filter) {
    if (!fs.existsSync(directory)) return;
    try {
      const watcher = watch(directory, { persistent: false, recursive: recursive === true }, (_event, filename) => {
        if (!filter || filter(String(filename || ''))) schedule();
      });
      watcher.on('error', error => log('Codex sync watcher: ' + error.message));
      watchers.add(watcher);
    } catch (error) { log('Codex sync watcher unavailable: ' + error.message); }
  }
  function start() {
    if (started) return;
    started = true;
    watchDirectory(home, false, name => {
      if (/^auth\.json$/i.test(name)) { accountScope?.invalidate(); return true; }
      return /^(?:state_5\.sqlite(?:-(?:wal|shm))?|sessions)$/i.test(name);
    });
    watchDirectory(path.join(home, 'sessions'), true, name => /\.jsonl(?:\.zst)?(?:\.append\.part)?$/i.test(name));
    watchDirectory(path.join(home, 'sqlite'), false, name => /^codex\.db(?:-(?:wal|shm))?$/i.test(name));
    schedule();
    scheduleRescan();
  }
  function stop() {
    started = false; queued.clear(); rerun = false;
    if (timer) clearTimer(timer);
    if (periodic) clearTimer(periodic);
    timer = periodic = null;
    scanAll = false;
    for (const watcher of watchers) { try { watcher.close(); } catch {} }
    watchers.clear(); settleIdle();
  }
  function onConversationEvent(event) {
    const id = event?.session_id;
    if (!id) return;
    if (event.type === 'conversation:deleted') { queued.delete(id); return; }
    if (!['result', 'conversation:turn-end', 'conversation:transcript'].includes(event.type)) return;
    const conversation = shared.items.get(id);
    if (!conversation?.codexSyncPaused && (conversation?.codexSyncLink?.threadId || conversation?.importThreadId)) schedule(id);
  }
  function publicPlan(plan) {
    return { sessionId: plan.id, threadId: plan.threadId, phase: 'preview', action: plan.action,
      addedMessages: plan.addedMessages || 0, pushedMessages: plan.pushedMessages || 0,
      recovery: plan.recovery === true, error: plan.error || null };
  }
  async function synchronize(id) {
    const conversation = shared.items.get(id);
    if (!conversation || conversation.internal || conversation.codexSyncPaused || shared.workspaces.sessionMeta().archived[id]
        || !(conversation.codexSyncLink?.threadId || conversation.importThreadId)) return null;
    const plan = await sync.prepareDesktopSync(shared, stateFile, id);
    if (!started || conversation.codexSyncPaused || shared.items.get(id) !== conversation ||
        (conversation.codexSyncLink?.threadId || conversation.importThreadId) !== plan.threadId) return null;
    emit(publicPlan(plan));
    if (!plan.token || !['pull', 'push'].includes(plan.action) && !(plan.action === 'reconcile' && plan.recovery)) return plan;
    const result = await sync.applyDesktopSync(shared, stateFile, id, plan.token);
    emit({ ...result, sessionId: id, phase: 'complete', ok: true });
    return result;
  }
  async function run() {
    if (!started) return [];
    if (running) { rerun = true; return []; }
    running = true;
    const ids = !scanAll && queued.size ? [...queued] : [...shared.items.values()]
      .filter(conversation => !conversation.internal && (conversation.codexSyncLink?.threadId || conversation.importThreadId))
      .map(conversation => conversation.id);
    queued.clear(); scanAll = false;
    const results = [];
    try {
      for (const id of ids) {
        if (!started) break;
        try { const result = await synchronize(id); if (result) results.push(result); }
        catch (error) {
          log('Codex automatic sync failed for ' + id + ': ' + error.message);
          emit({ sessionId: id, phase: 'error', ok: false, error: error.message });
          results.push({ id, ok: false, error: error.message });
        }
      }
    } finally {
      running = false;
      if (started && rerun) { rerun = false; schedule(); }
      settleIdle();
    }
    if (started) emit({ phase: 'refresh', conversationIds: ids });
    return results;
  }
  return {
    start, stop, run,
    invalidate: id => schedule(id),
    onConversationEvent,
    announce: result => emit({ ...result, sessionId: result.id || result.sessionId, phase: result.phase || 'complete' }),
    whenIdle() {
      if (!timer && !running && !queued.size) return Promise.resolve();
      return new Promise(resolve => idleWaiters.add(resolve));
    },
    get watcherCount() { return watchers.size; },
  };
}

module.exports = { createCodexSyncAutomation };
