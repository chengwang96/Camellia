'use strict';

const { fail } = require('./access');
const { createHash } = require('node:crypto');
const { approval } = require('./commands');
const { projectOutput, cleanProcess } = require('../../shared/mobile-output');
const { mobileTurnDetails } = require('../../shared/mobile-turn-details');
const { normalizeSchedule, taskNotice } = require('../../shared/task-schedule');
const { settingsView } = require('./settings');
const { latestFilePreview } = require('./conversation-preview');
const { MAX_COUNT: MAX_ATTACHMENTS } = require('./attachments');
const { projectTask: projectComputerUse } = require('./computer-use');

const TEXT_LIMIT = 256 * 1024;
const REMOTE_TAIL_ROWS = 32;
const REMOTE_TAIL_BYTES = 96 * 1024;

function sessionGroup(meta, id) {
  return meta.pinned[id] ? 'pinned' : meta.sessionWorkspace[id] || 'recent';
}

function sessionRanks(order) {
  return new Map(order.map((id, index) => [id, index]));
}

function boundedSubtasks(tasks) {
  const budget = Math.floor(512 * 1024 / Math.max(1, tasks.length));
  return tasks.map(task => {
    const value = { ...task, history: [...(task.history || [])], approvals: [...(task.approvals || [])] };
    while (Buffer.byteLength(JSON.stringify(value)) > budget) {
      value.detailsTruncated = true;
      if (value.history.length) value.history.shift();
      else if (value.approvals.length) value.approvals.pop();
      else {
        const key = ['goal', 'progress', 'result'].sort((a, b) => (value[b]?.length || 0) - (value[a]?.length || 0))[0];
        if (!value[key]?.length) break;
        value[key] = value[key].slice(-Math.floor(value[key].length / 2));
      }
    }
    return value;
  });
}
function text(value) {
  const source = typeof value === 'string' ? value : '';
  return { text: source.slice(-TEXT_LIMIT), textTruncated: source.length > TEXT_LIMIT };
}
function mobileTask(task) {
  // Project display fields explicitly; scheduler tokens and pending reports
  // stay on the host. Keep the same text bounds as the task editor/scheduler.
  let schedule;
  try { schedule = normalizeSchedule(task); } catch { /* Invalid settings remain editable on the host. */ }
  return { id: task.id, instruction: String(task.instruction || '').slice(0, 12000), status: task.status,
    schedule, stopping: Boolean(task.stopping), pauseReason: task.pauseReason, waitingReason: task.waitingReason,
    notice: taskNotice(task).slice(0, 4000), noticeZh: taskNotice(task, 'zh-CN').slice(0, 4000),
    lastCheck: task.lastCheck ? { at: task.lastCheck.at, status: task.lastCheck.status, summary: String(task.lastCheck.summary || '').slice(0, 4000) } : undefined,
    state: task.state, intervalMinutes: task.intervalMinutes, maxHours: task.maxHours,
    runs: task.runs, maxRuns: task.maxRuns, repairs: task.repairs, maxRepairs: task.maxRepairs,
    nextRunAt: task.nextRunAt, expiresAt: task.expiresAt,
    lastResult: String(task.lastResult || '').slice(0, 4000),
    history: (task.history || []).slice(-10).map(entry => ({ at: entry.at, message: String(entry.message || '').slice(0, 4000) })) };
}
const VISUALIZATION_STYLES = new Set(['whale', 'editorial', 'paper', 'sketch', 'terminal']);
const VISUALIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function visualizationValue(value, depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return null;
    try { return visualizationValue(JSON.parse(trimmed), depth + 1); }
    catch { return null; }
  }
  if (typeof value !== 'object') return null;
  if (value.ok !== false && value.visualize) return value.visualize;
  if (typeof value.output === 'string') {
    const card = visualizationValue(value.output, depth + 1);
    if (card) return card;
  }
  if (Array.isArray(value.content)) {
    for (const item of value.content) {
      const card = visualizationValue(item?.text ?? item?.structuredContent ?? item, depth + 1);
      if (card) return card;
    }
  }
  if (value.structuredContent) return visualizationValue(value.structuredContent, depth + 1);
  return null;
}
function visualizationsFromProcess(process) {
  const cards = new Map();
  for (const entry of Array.isArray(process) ? process : []) {
    if (!entry || entry.type !== 'tool' || !/(?:^|__)camellia_visualize$/.test(String(entry.title || ''))) continue;
    const card = visualizationValue(entry.text);
    if (!card || !VISUALIZATION_ID.test(String(card.cardId || ''))) continue;
    const title = String(card.title || '').trim().slice(0, 120);
    if (!title) continue;
    const revision = Number.isSafeInteger(card.revision) && card.revision > 0 ? card.revision : 1;
    const current = cards.get(card.cardId);
    if (current && current.revision > revision) continue;
    cards.set(card.cardId, {
      cardId: card.cardId,
      title,
      summary: String(card.summary || '').slice(0, 500),
      mode: card.mode === 'wide' ? 'wide' : 'card',
      style: VISUALIZATION_STYLES.has(card.style) ? card.style : 'whale',
      revision,
    });
  }
  return [...cards.values()];
}
function compactionView(value) {
  if (!value || !['running', 'completed', 'failed', 'cancelled'].includes(value.state)) return null;
  const result = { state: value.state, native: value.native === true };
  if (['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'].includes(value.engine)) result.engine = value.engine;
  if (['summarizing', 'saving'].includes(value.stage)) result.stage = value.stage;
  if (['map', 'reduce'].includes(value.summaryPhase)) result.summaryPhase = value.summaryPhase;
  for (const key of ['seq', 'afterSeq', 'chunk', 'durationMs', 'startedAt', 'elapsedMs', 'completedChunks', 'totalChunks']) {
    if (Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
  }
  if (typeof value.totalChunksKnown === 'boolean') result.totalChunksKnown = value.totalChunksKnown;
  // Reconnecting phones receive a current duration without depending on their
  // clock agreeing with the host. The phone advances it locally between events.
  if (result.state === 'running' && result.startedAt !== undefined)
    result.elapsedMs = Math.max(0, Date.now() - result.startedAt);
  if (value.finalChunk === true) result.finalChunk = true;
  return result;
}
function apiRouteView(value) {
  if (!value || !['waiting', 'exhausted', 'interrupted', 'clear'].includes(value.state)) return null;
  if (value.state === 'clear') return null;
  const result = { state: value.state };
  for (const key of ['provider']) if (typeof value[key] === 'string' && value[key].trim())
    result[key] = value[key].trim().slice(0, 120);
  if (value.failure && typeof value.failure === 'object') {
    const failure = {};
    for (const key of ['provider', 'reason']) if (typeof value.failure[key] === 'string' && value.failure[key].trim())
      failure[key] = value.failure[key].trim().slice(0, 240);
    if (Object.keys(failure).length) result.failure = failure;
  }
  for (const key of ['attempt', 'elapsedMs']) if (Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
  return result;
}
function message(row) {
  let value = row.displayText ?? row.mobileText ?? row.text, process = cleanProcess(row.process);
  if (row.role === 'tool') {
    try { process = projectOutput([JSON.parse(row.text)], true).process; } catch {}
    value = '';
  }
  if (row.role === 'assistant' && Array.isArray(row.outputBlocks)) {
    const answer = row.outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text || '').join('\n\n');
    if (!row.runResult) value = answer;
    else if (!row.mobileText) value = answer && answer !== row.runResult.result
      ? [answer, row.runResult.result].filter(Boolean).join('\n\n') : row.runResult.result || answer;
    if (!process.length) process = cleanProcess(row.outputBlocks.filter(block => block.phase !== 'final_answer')
      .map(block => ({ type: 'text', text: block.text })));
  }
  const attachedFiles = (Array.isArray(row.attachments) ? row.attachments : []).filter(file => typeof file?.name === 'string')
    .slice(0, MAX_ATTACHMENTS).map(file => ({ name: file.name.replace(/[\\/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '_').slice(0, 180),
      isImage: file.isImage === true, ...(Number.isSafeInteger(file.size) && file.size >= 0 ? { size: file.size } : {}) }));
  const compaction = row.role === 'notice' && row.compaction
    ? compactionView({ ...row.compaction, state: row.compaction.state || 'completed', engine: row.engine, seq: row.seq }) : null;
  const turnDetails = mobileTurnDetails(row);
  const visualizations = visualizationsFromProcess(process);
  return { seq: row.seq, role: row.role, engine: row.engine, at: row.at, ...text(value),
    ...(row.role === 'assistant' && Number.isSafeInteger(row.userSeq) ? { userSeq: row.userSeq } : {}),
    ...(compaction ? { compaction } : {}),
    ...(turnDetails ? { turnDetails } : {}),
    ...(Array.isArray(row.sources) && row.sources.length ? { sources: row.sources } : {}),
    ...(process.length ? { process } : {}), ...(visualizations.length ? { visualizations } : {}),
    ...(attachedFiles.length ? { attachedFiles } : {}) };
}

function mobileGoal(goal, rows, info) {
  if (!goal) return null;
  const completedAt = goal.phase === 'complete' ? Number(goal.verified?.at || goal.updatedAt || 0) : 0;
  // The saved goal remains available on the computer. Its completion belongs
  // to the finished work, not every later turn (including after reconnecting).
  const datedCompletion = Number.isFinite(completedAt) && completedAt > 0;
  if (datedCompletion && (info ? info.userAt > completedAt : rows.some(row => row.role === 'user' && row.at > completedAt))) return null;
  const waiting = goal.phase === 'active' && goal.armed === true && goal.waiting
    && Number.isSafeInteger(goal.waiting.until) && goal.waiting.until > 0
    ? { reason: typeof goal.waiting.reason === 'string' ? goal.waiting.reason.slice(0, 2000) : '', until: goal.waiting.until } : null;
  const verification = goal.verification && typeof goal.verification === 'object' ? goal.verification : null;
  const claim = verification ? {
    ...(verification.claimId ? { claimId: String(verification.claimId).slice(0, 100) } : {}),
    status: String(verification.status || 'pending').slice(0, 40),
    ...(Number.isSafeInteger(verification.attempt) ? { attempt: verification.attempt } : {}),
    ...(Number.isSafeInteger(verification.assistantSeq) ? { assistantSeq: verification.assistantSeq } : {}),
    ...(verification.reason ? { reason: String(verification.reason).slice(0, 2000) } : {}),
    ...(verification.code ? { code: String(verification.code).slice(0, 100) } : {}),
    ...(Number.isSafeInteger(verification.at) ? { at: verification.at } : {}),
    ...(Number.isSafeInteger(verification.completedAt) ? { completedAt: verification.completedAt } : {}),
    canRetry: Boolean(verification.report),
  } : null;
  return { ...(goal.id ? { id: String(goal.id).slice(0, 100) } : {}),
    objective: String(goal.objective || '').slice(0, 2000), phase: goal.phase, roundsStarted: goal.roundsStarted, armed: goal.armed,
    ...(waiting ? { waiting } : {}),
    ...(goal.blockedReason?.code || goal.blockedReason?.message ? { blockedReason: {
      ...(goal.blockedReason.code ? { code: String(goal.blockedReason.code).slice(0, 100) } : {}),
      ...(goal.blockedReason.message ? { message: String(goal.blockedReason.message).slice(0, 12000) } : {}) } } : {}),
    ...(claim ? { verification: claim } : {}),
    ...(goal.lastVerify ? { lastVerify: String(goal.lastVerify).slice(0, 12000) } : {}),
    ...(goal.manualComplete === true ? { manualComplete: true } : {}),
    ...(Number.isSafeInteger(goal.revision) ? { revision: goal.revision } : {}),
    ...(datedCompletion ? { completedAt } : {}) };
}

class RemoteReadModel {
  constructor(manager) {
    this.manager = manager;
    this.previewCache = new WeakMap(); this.compactions = new WeakMap(); this.activeOutputs = new WeakMap();
  }
  activeOutput(active) {
    if (!active) return null;
    const previous = this.activeOutputs.get(active);
    if (previous && previous.eventSeq === active.eventSeq && previous.events === active.events) return previous.output;
    const output = active.events?.length ? projectOutput(active.events) : null;
    this.activeOutputs.set(active, { eventSeq: active.eventSeq, events: active.events, output });
    return output;
  }
  observeCompaction(update) {
    if (!update?.compaction && update?.type !== 'gui:compaction') return;
    const conversation = this.manager.items.get(update?.sessionId || update?.session_id);
    if (!conversation) return;
    const value = compactionView(update.type === 'gui:compaction'
      ? { state: update.state, native: true, engine: update.engine, seq: update.compactionSeq, durationMs: update.compactionDurationMs,
        startedAt: update.compactionStartedAt, elapsedMs: update.compactionElapsedMs }
      : update.compaction);
    if (!value) return;
    const previous = this.compactions.get(conversation);
    value.afterSeq = previous?.value.state === 'running' ? previous.value.afterSeq : conversation.seq;
    this.compactions.set(conversation, { value, observedSeq: conversation.seq });
  }
  currentCompaction(conversation, active, transcript, info) {
    const saved = this.compactions.get(conversation);
    const last = conversation.lastCompaction;
    const current = compactionView(this.manager.switching?.get(conversation.id)?.compaction || active?.compaction
      || (['failed', 'cancelled'].includes(last?.outcome) && Number.isSafeInteger(last.boundary)
        && !(info ? info.userSeq > last.boundary : transcript.some(row => row.role === 'user' && row.seq > last.boundary))
        ? { state: last.outcome, engine: last.engine || conversation.currentEngine,
        native: last.route === 'native' } : null));
    if (current) return { ...current, afterSeq: saved?.value.state === 'running' ? saved.value.afterSeq : conversation.seq };
    // A missing running state is not evidence of success. Terminal events survive
    // stream coalescing, but a later user turn retires this transient indicator.
    if (!saved || saved.value.state === 'running' || (info ? info.userSeq > saved.observedSeq : transcript.some(row => row.role === 'user' && row.seq > saved.observedSeq))) return null;
    return saved.value;
  }
  workspaces() {
    return this.manager.workspaces.sessionMeta().workspaces.map(({ id, name, kind, host, port }) =>
      ({ id, name, ...(kind === 'ssh' ? { kind, host, port: Number(port || 22) } : {}) }));
  }
  allowed(device, conversation, meta = this.manager.workspaces.sessionMeta(), includeArchived = false) {
    if (conversation.internal) return false;
    const workspaceId = meta.sessionWorkspace[conversation.id];
    if (meta.archived[conversation.id] && !includeArchived) return false;
    if (!workspaceId) return device.allWorkspaces === true || device.includeUnassigned === true;
    return Boolean((device.allWorkspaces === true || device.workspaceIds.includes(workspaceId))
      && meta.workspaces.some(workspace => workspace.id === workspaceId));
  }
  conversation(device, id) {
    const conversation = this.manager.items.get(id);
    if (!conversation || !this.allowed(device, conversation)) fail(404, 'Conversation not found');
    return conversation;
  }
  conversationState(device, conversation) {
    const archivedAt = this.manager.workspaces.sessionMeta().archived[conversation.id] || 0;
    return { permission: archivedAt ? 'read' : device.permission,
      ...(archivedAt ? { archived: { at: archivedAt } } : {}) };
  }
  // The one write an archived detail page may perform. Restoring ends the
  // read-only state; every other command still goes through conversation().
  canRestore(device, conversation) {
    return device.permission === 'control'
      && Boolean(this.manager.workspaces.sessionMeta().archived[conversation.id]);
  }
  // Archived conversations are readable, but they are not a second control
  // surface. The stream checks this rather than `allowed()` so a heartbeat does
  // not turn an intentionally read-only transcript into a 404.
  readable(device, conversation, meta = this.manager.workspaces.sessionMeta()) {
    return this.allowed(device, conversation, meta, true);
  }
  readableConversation(device, id) {
    const conversation = this.manager.items.get(id);
    if (!conversation || !this.readable(device, conversation)) fail(404, 'Conversation not found');
    return conversation;
  }
  archived(device, offset = 0) {
    const meta = this.manager.workspaces.sessionMeta();
    const entries = [...this.manager.items.values()].filter(conversation => meta.archived[conversation.id] && this.allowed(device, conversation, meta, true))
      .sort((first, second) => meta.archived[second.id] - meta.archived[first.id] || first.id.localeCompare(second.id));
    return { conversations: entries.slice(offset, offset + 100).map(conversation => ({ ...this.summary(conversation, meta, true), archivedAt: meta.archived[conversation.id] })),
      nextOffset: entries.length > offset + 100 ? offset + 100 : null };
  }
  filePreview(conversation) {
    const source = this.manager.historyInfo?.(conversation)?.source;
    const previous = this.previewCache.get(conversation);
    if (previous && previous.seq === conversation.seq && previous.updatedAt === conversation.updatedAt && previous.source === source) return previous.value;
    let value = null;
    if (this.manager.latestPreviewRows) {
      for (const row of this.manager.latestPreviewRows(conversation)) { value = latestFilePreview([row]); if (value) break; }
    } else value = latestFilePreview(this.manager.rows ? this.manager.rows(conversation) : this.manager.messages(conversation));
    this.previewCache.set(conversation, { seq: conversation.seq, updatedAt: conversation.updatedAt, source, value });
    return value;
  }
  summary(conversation, meta = this.manager.workspaces.sessionMeta(), includePreview = false) {
    const filePreview = includePreview ? this.filePreview(conversation) : null;
    const backgroundWork = this.manager.backgroundStatus?.(conversation.id) || null;
    const selected = this.manager.settings?.(conversation.currentEngine, conversation.id);
    const model = typeof selected?.model === 'string' ? selected.model : '';
    const choice = model && this.manager.conversationModels?.(conversation.currentEngine, selected).find(choice => choice.id === model);
    const modelName = typeof choice?.name === 'string' && choice.name.trim() ? choice.name : model;
    return { id: conversation.id, title: String(meta.titles[conversation.id] || conversation.title).slice(0, 200),
      engine: conversation.currentEngine, model, modelName, pinned: Boolean(meta.pinned[conversation.id]), workspaceId: meta.sessionWorkspace[conversation.id] || null,
      workspaceName: meta.workspaces.find(workspace => workspace.id === meta.sessionWorkspace[conversation.id])?.name || null,
      updatedAt: conversation.updatedAt, seq: conversation.seq, lastReplyAt: conversation.lastReplyAt || 0, replyReadAt: conversation.replyReadAt || 0,
      activity: this.manager.activity(conversation.id), ...(conversation.status ? { status: conversation.status } : {}),
      ...(meta.archived[conversation.id] ? { archivedAt: meta.archived[conversation.id] } : {}),
      ...(backgroundWork ? { backgroundWork } : {}), ...(filePreview ? { filePreview } : {}) };
  }
  list(device, offset = 0, limit = 100, query = '') {
    const meta = this.manager.workspaces.sessionMeta();
    const conversations = [...this.manager.items.values()].filter(conversation => this.allowed(device, conversation, meta)
      && (!query || String(meta.titles[conversation.id] || conversation.title).toLowerCase().includes(query)))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const groups = new Map();
    conversations.forEach((conversation, index) => {
      const group = sessionGroup(meta, conversation.id);
      if (!Object.hasOwn(meta.sessionOrder, group)) return;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(index);
    });
    for (const [group, slots] of groups) {
      const ranks = sessionRanks(meta.sessionOrder[group]);
      const sorted = slots.map(index => conversations[index]).sort((first, second) => (ranks.get(first.id) ?? -1) - (ranks.get(second.id) ?? -1));
      slots.forEach((slot, index) => { conversations[slot] = sorted[index]; });
    }
    conversations.sort((left, right) => Number(Boolean(meta.pinned[right.id])) - Number(Boolean(meta.pinned[left.id])));
    return { conversations: conversations.slice(offset, offset + limit).map(conversation => this.summary(conversation, meta, true)),
      query, nextOffset: conversations.length > offset + limit ? offset + limit : null };
  }
  workbench(device) {
    const meta = this.manager.workspaces.sessionMeta();
    const failed = value => value?.version === 1 && value.state === 'failed';
    const entries = [...this.manager.items.values()]
      .filter(conversation => this.allowed(device, conversation, meta))
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const active = [], recent = [];
    for (const conversation of entries) {
      const activity = this.manager.activity(conversation.id);
      const tasks = (this.manager.backgroundStatus?.(conversation.id)?.tasks || []).filter(task => task?.id);
      const backgroundTaskCount = tasks.length;
      const backgroundUnknown = tasks.some(task => task.status === 'unknown');
      const failure = failed(conversation.status);
      const working = ['running', 'permission', 'question'].includes(activity);
      const running = working || backgroundTaskCount > 0 || failure;
      if (!running && recent.length >= 30) continue;
      const summary = this.summary(conversation, meta);
      // Home never needs transcripts, file previews, task commands or stream counters.
      const { id, title, engine, model, modelName, workspaceName, updatedAt, lastReplyAt, replyReadAt, status } = summary;
      (running ? active : recent).push({ id, title, engine, model, modelName, workspaceName, updatedAt, lastReplyAt, replyReadAt,
        ...(status ? { status } : {}), activity: failure && !working ? 'failed' : activity, backgroundTaskCount,
        ...(backgroundUnknown ? { backgroundUnknown } : {}) });
    }
    const conversations = [...active, ...recent];
    const listVersion = createHash('sha256').update(JSON.stringify(conversations)).digest('hex');
    return { conversations, listVersion };
  }
  listSnapshot(device) {
    const meta = this.manager.workspaces.sessionMeta();
    const hash = createHash('sha256');
    hash.update(JSON.stringify(meta.workspaces.filter(workspace => device.allWorkspaces === true || device.workspaceIds.includes(workspace.id)).map(({ id, name, kind, host, port }) =>
      ({ id, name, ...(kind === 'ssh' ? { kind, host, port: Number(port || 22) } : {}) }))));
    const orders = new Map();
    for (const conversation of this.manager.items.values()) {
      if (this.allowed(device, conversation, meta)) {
        const group = sessionGroup(meta, conversation.id);
        if (!orders.has(group)) orders.set(group, sessionRanks(meta.sessionOrder[group] || []));
        hash.update(JSON.stringify([this.summary(conversation, meta), group, orders.get(group).get(conversation.id) ?? -1]));
      }
    }
    return { listVersion: hash.digest('hex') };
  }
  snapshot(device, id, before, previousHistoryVersion, resume) {
    const conversation = this.manager.items.get(id);
    if (!conversation || !this.readable(device, conversation)) fail(404, 'Conversation not found');
    const state = this.conversationState(device, conversation);
    const permission = state.permission;
    const info = this.manager.remoteHistoryRows && this.manager.historyInfo(conversation);
    const transcript = info ? [] : (this.manager.rows ? this.manager.rows(conversation) : this.manager.messages(conversation))
      .filter(row => !row.internal && ['user', 'assistant', 'notice', 'tool'].includes(row.role));
    const rows = transcript.filter(row => before === undefined || row.seq < before);
    const historyVersion = createHash('sha256').update(JSON.stringify(info
      ? [info.generation, info.source] : transcript)).digest('hex');
    const unchanged = before === undefined && (previousHistoryVersion === null || previousHistoryVersion === historyVersion);
    const tail = Boolean(info && resume && before === undefined);
    const historyResume = tail && info.ordered && Number.isSafeInteger(info.maxSeq) ? `${info.generation}.${info.maxSeq}` : undefined;
    const [generation, sequence] = tail ? resume.split('.') : [];
    const boundary = Number(sequence);
    const after = historyResume && generation === info.generation && Number.isSafeInteger(boundary) && boundary >= 0 && boundary <= info.maxSeq
      ? boundary : undefined;
    const build = (afterSeq) => {
      const messages = []; let size = 0, more = false, revisedUsage = false;
      const source = info ? this.manager.remoteHistoryRows(conversation, before, afterSeq) : rows.slice(-200).reverse();
      for (const row of source) {
        if (messages.length === (tail ? REMOTE_TAIL_ROWS : 200)) { more = true; break; }
        const selected = message(this.manager.withRequestUsage?.(conversation, row) || row);
        size += tail ? Buffer.byteLength(JSON.stringify(selected))
          : selected.text.length + JSON.stringify(selected.process || []).length + JSON.stringify(selected.visualizations || []).length;
        // Send a single oversized message intact so its text and file references
        // are available. A catch-up page with any missing rows cannot be appended.
        if (messages.length && size > (tail ? REMOTE_TAIL_BYTES : 1024 * 1024)) { more = true; break; }
        messages.unshift(selected);
        if (afterSeq !== undefined && row.role === 'assistant' && row.usage
            && conversation.requestUsage?.[row.userSeq]?.leadSeq <= afterSeq) revisedUsage = true;
      }
      return { messages, nextBefore: more || !info && rows.length > messages.length ? messages[0]?.seq ?? null : null,
        ...(afterSeq !== undefined && !more && !revisedUsage ? { historyAppendFrom: resume } : {}) };
    };
    const catchup = !unchanged && after !== undefined ? build(after) : null;
    const saved = unchanged ? {} : catchup?.historyAppendFrom ? { messages: catchup.messages, historyAppendFrom: resume }
      : info ? this.manager.historyStore.projection(id, tail ? 'remote:tail' : 'remote:' + (before ?? 'latest'), () => build()) : build();
    const historyReset = tail && !unchanged && !saved.historyAppendFrom;
    const active = this.manager.recovering.get(id) || this.manager.active.get(id);
    const output = this.activeOutput(active);
    const apiRoute = apiRouteView(active?.events?.findLast?.(event => event?.type === 'gui:api-route'));
    let computerUse = null;
    // An archived conversation is a read-only transcript. Do not advertise a
    // live task there: downstream notification or action code could otherwise
    // treat it as a pending decision.
    if (!state.archived && this.manager.computerUse?.tools) {
      try {
        const value = this.manager.computerUse.view(id);
        computerUse = value ? projectComputerUse(value, permission) : null;
      } catch { computerUse = null; }
    }
    const live = !before && active && !active.internal ? { runId: active.facade.gen, eventSeq: active.eventSeq,
      startedAt: active.startedAt, userSeq: active.userSeq, ...text(output ? output.text : active.text || active.assistant.join('\n\n')),
      ...(output?.process.length ? { process: output.process } : {}),
      pendingApprovals: active.permissions.size, approvals: permission === 'control' ? [...active.permissions.values()].map(approval) : [],
      apiRoute } : null;
    const goal = this.manager.goalFor?.(id)?.view();
    const selected = active?.settings || this.manager.settings(conversation.currentEngine, id);
    const pressure = this.manager.contextPressure?.(conversation, conversation.currentEngine, selected, active);
    const compaction = before === undefined ? this.currentCompaction(conversation, active, transcript, info) : null;
    const start = this.manager.controlStarts?.get(id);
    const subagents = boundedSubtasks((this.manager.subagentView?.(id) || []).filter(task => !task.managedConversationId
      || this.manager.items.has(task.managedConversationId) && this.allowed(device, this.manager.items.get(task.managedConversationId))).map(task => {
      const { artifacts, approvals, ...rest } = task;
      return { ...rest, approvals: permission === 'control' ? approvals : [],
        pendingApprovals: approvals.length, canReply: permission === 'control' && task.canReply,
        canStop: permission === 'control' && task.canStop };
    }));
    return { conversation: this.summary(conversation), historyVersion, ...saved,
      ...(historyResume ? { historyResume } : {}), ...(historyReset ? { historyReset: true } : {}), live, permission,
      canRestore: this.canRestore(device, conversation),
      ...(state.archived ? { archived: state.archived } : {}),
      subagents,
      ...(computerUse ? { computerUse } : {}),
      preparation: start && !start.cancelled && typeof start.startId === 'string' ? { startId: start.startId } : null,
      compaction,
      ...(pressure ? { context: { used: Math.max(0, Math.round(pressure.used)), cap: pressure.cap, source: pressure.source,
        compacting: compaction?.state === 'running', compactionState: compaction?.state || '' } } : {}),
      ...(permission === 'control' && this.manager.remoteQueue
        ? this.manager.remoteQueue.snapshot(id, { redactAttachments: true }) : {}),
      queueSteering: permission === 'control' && goal?.id && goal.armed && goal.phase === 'active'
        ? { goalId: goal.id } : null,
      automation: { goal: mobileGoal(goal, transcript, info),
        tasks: (this.manager.tasks?.list(id) || []).map(mobileTask) },
      ...(permission === 'control' ? { settings: settingsView(this.manager, conversation) } : {}),
      };
  }
}

module.exports = { RemoteReadModel };
