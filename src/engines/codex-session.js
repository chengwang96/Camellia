'use strict';

const fs = require('node:fs');
const { CodexClient } = require('./codex-client');
const { StreamingSession } = require('./streaming-session');
const { validSessionId } = require('./claude-history');
const { CodexTitles } = require('./codex-title');
const { codexUsageUpdate } = require('./subscription-meter');
const { announcesPendingWork } = require('../shared/pending-work');
const { ACTIVE } = require('./native-subagents');
const { pruneTasks } = require('../shared/subagents');
const TERMINAL_CHILD_STATES = new Set(['completed', 'failed', 'stopped']);

const PERMISSIONS = {
  default: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  acceptEdits: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  plan: { approvalPolicy: 'never', sandbox: 'read-only' },
  bypassPermissions: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};
// Universal levels reuse the closest native combination.
const LEVEL_MODES = { ask: 'default', auto: 'acceptEdits', full: 'bypassPermissions' };
const permissionModeOf = settings => LEVEL_MODES[settings.permissionMode] || settings.permissionMode || 'default';
const MAX_ANNOUNCEMENT_CONTINUATIONS = 2;
const CONTINUATION_INSTRUCTIONS = 'Continue the same task from the current native conversation and tool state. '
  + 'Perform the next step instead of describing or announcing it, then finish with a final answer. '
  + 'If something genuinely blocks you, state the blocker plainly.';
const OUTPUT_CONTINUATION_INSTRUCTIONS = 'Continue exactly where the previous answer stopped. '
  + 'Do not repeat the visible prefix, do not add a preamble, and finish the answer.';

function displayUsage({ input, output, cacheRead, cacheWrite }) {
  return { input_tokens: Math.max(0, input - cacheRead - cacheWrite), output_tokens: output,
    cache_read_input_tokens: cacheRead, ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}) };
}

class CodexSession extends StreamingSession {
  constructor(options) {
    super(); Object.assign(this, options);
    this.name = 'Codex'; this.sessionId = null; this.running = false; this.dead = false;
    this.permissions = new Map(); this.eventSeq = 0;
    this.children = new Map();
    this.childReads = new Set();
    this.retiredChildTurns = new Map();
  }
  start(waitFor) {
    this.starting = Promise.resolve(waitFor).then(() => {
      if (this.dead) throw new Error('Codex startup canceled');
      this.client = new CodexClient({ ...this.spec, spawnProcess: this.spawn, log: this.log, verboseLog: this.log.verbose,
        onNotification: (method, params) => this.notify(method, params),
        onRequest: request => this.requestApproval(request),
        onClose: error => {
          this.titles?.close(error);
          this.dead = true; clearTimeout(this.childTimer);
          for (const [id, task] of [...this.children]) if (this.children.has(id)) this.childUpdate(id, { canReply: false, canStop: false, approvals: [],
            ...(['starting', 'running', 'waiting'].includes(task.status) ? { status: 'unavailable' } : {}) });
          this.finish({ subtype: this.cancelled ? 'stopped' : 'error', is_error: !this.cancelled, result: error.message });
        },
      });
      return this.client.ready;
    });
    this.starting.catch(() => {});
  }
  async generateTitle(prompt) {
    if (this.dead || this.settings.connection !== 'subscription') return '';
    // The first user turn opens its native thread asynchronously.
    await this.ready;
    if (this.dead || !this.sessionId) return '';
    this.titles ||= new CodexTitles({ spec: this.spec, model: this.spec.model || this.settings.model, spawnProcess: this.spawn, log: this.log });
    return this.titles.generate(prompt);
  }
  async open() {
    await this.starting;
    const sourceId = this.opts.sessionId;
    // An SSH workspace runs on its own verified Linux path. Do not leak the
    // desktop's path (or a standalone fallback) into its native thread.
    const params = { cwd: this.spec.remoteCwd || this.settings.cwd, model: this.spec.model || this.settings.model,
      ...(this.spec.discussionInstructions ? { baseInstructions: this.spec.discussionInstructions } : {}),
      ...(this.spec.developerInstructions ? { developerInstructions: this.spec.developerInstructions } : {}),
      ...(this.settings.connection === 'subscription' ? { serviceTier: this.settings.serviceTier || null } : {}),
      ...(this.opts.goalBridge ? { config: { 'mcp_servers.camellia_goals': this.opts.goalBridge.config,
        ...(this.opts.goalBridge.webTools ? { web_search: 'disabled' } : {}) } } : {}),
      modelProvider: this.settings.connection === 'api' ? 'camellia' : 'openai',
      ...PERMISSIONS[permissionModeOf(this.settings)],
      ...((this.settings.permissionMode || 'default') === 'default' ? this.spec.permissions : {}) };
    const result = await this.client.request(sourceId ? this.opts.fork ? 'thread/fork' : 'thread/resume' : 'thread/start',
      { ...params, ...(sourceId ? { threadId: sourceId,
        ...(this.opts.fork && this.opts.forkSourcePath ? { path: this.opts.forkSourcePath } : {}),
        ...(this.opts.lastTurnId ? { lastTurnId: this.opts.lastTurnId } : {}) } : { allowProviderModelFallback: false }) });
    if (this.opts.lastTurnId && result.thread.turns?.at(-1)?.id !== this.opts.lastTurnId)
      throw new Error('Codex could not restore the selected turn boundary. Update the Codex runtime before retrying. Nothing was sent.');
    this.sessionId = result.thread.id;
    this.lastTurnId = result.thread.turns?.at(-1)?.id || null;
    this.threadTurns = result.thread.turns || [];
    if (!validSessionId(this.sessionId)) throw new Error('Codex returned an invalid thread ID');
    if (this.opts.fork && !this.opts.lastTurnId) {
      const source = this.history.find(sourceId);
      if (source) fs.copyFileSync(source, this.historyFile());
    }
    this.onSessionId(this.sessionId);
  }
  async editBoundary(prompt) {
    await (this.ready ||= this.open());
    // The process can have completed many Goal turns since open(). Query the
    // persisted thread instead of matching against that stale initial snapshot.
    const result = await this.client.request('thread/read', { threadId: this.sessionId, includeTurns: true });
    const turns = result.thread?.turns || [];
    for (let index = turns.length - 1; index >= 0; index--) {
      const users = turns[index]?.items?.filter(item => item.type === 'userMessage') || [];
      const text = users[0]?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n');
      // Automatic announcement continuations are not editable user turns.
      // Look through them to the turn that carried the original prompt.
      if (users.length === 1 && (text === CONTINUATION_INSTRUCTIONS || text === OUTPUT_CONTINUATION_INSTRUCTIONS)) continue;
      if (users.length !== 1 || !text || text.includes('Conversation context from earlier turns follows as JSON data.')
          || !(text === prompt || text.endsWith('\n\n' + prompt))) return null;
      return turns[index - 1]?.id || null;
    }
    return null;
  }
  sendUserMessage(prompt, attachments = []) {
    if (this.running || this.dead) return false;
    this.running = true; this.cancelled = false; this.prompt = prompt; this.text = '';
    this.replayEvents = []; this.blockIndex = 0; this.activeBlock = null;
    this.outputBlocks = []; this.outputItems = new Map(); this.lastOutputItem = null;
    this.turnId = null; this.items = new Map(); this.startedAt = Date.now(); this.turnUsage = null;
    // A native turn can stop after an interim announcement. Track what the
    // protocol told us so a new turn can resume the work without inventing a
    // final answer from commentary.
    this.continuations = 0; this.awaitingContinuation = false; this.outputIncomplete = false;
    this.outputContinuation = false; this.outputContinued = false;
    this.turnHadActivity = false; this.interruptRequestedFor = null;
    this.attemptBlockStart = 0; this.continuationParams = null; this.promoteTerminalOnFailure = false;
    void this.run(prompt, attachments); return true;
  }
  compact({ onProgress = () => {}, timeoutMs = 120000 } = {}) {
    if (this.running || this.dead) return Promise.reject(new Error('Codex is busy or unavailable'));
    this.running = true; this.cancelled = false; this.turnId = null;
    const done = new Promise((resolve, reject) => {
      this.compaction = { resolve, reject, onProgress, timer: setTimeout(() => {
        this.finish({ subtype: 'error', is_error: true, result: 'Codex context compaction timed out; the original thread is retained.' });
        void this.kill();
      }, timeoutMs) };
    });
    const operation = this.compaction;
    void (async () => {
      try {
        await (this.ready ||= this.open());
        if (this.compaction !== operation) return;
        if (this.cancelled) { this.finish({ subtype: 'stopped' }); return; }
        await this.usageMeter?.begin(this.sessionId, () => this.compaction === operation && !this.dead && !this.cancelled);
        if (this.compaction !== operation) return;
        if (this.cancelled) { this.finish({ subtype: 'stopped' }); return; }
        await this.client.request('thread/compact/start', { threadId: this.sessionId });
      } catch (error) {
        if (this.compaction !== operation) return;
        this.finish({ subtype: this.cancelled ? 'stopped' : 'error', is_error: !this.cancelled,
          result: error.message, code: error.code });
        if (error.code !== -32601) void this.kill();
      }
    })();
    return done;
  }
  async run(prompt, attachments) {
    try {
      await (this.ready ||= this.open());
      if (this.usageMeter) await this.usageMeter.begin(this.sessionId, () => this.running && !this.dead && !this.cancelled);
      if (!this.running) return;
      this.emit({ type: 'system', subtype: 'init', session_id: this.sessionId, editBaseTurnId: this.lastTurnId });
      if (this.cancelled) return this.finish({ subtype: 'stopped' });
      this.appendHistory('user', prompt); this.emitStream({ type: 'message_start' });
      const input = [{ type: 'text', text: prompt }, ...attachments.filter(a => a.isImage).map(a => ({ type: 'localImage', path: a.path }))];
      const params = { threadId: this.sessionId, input, model: this.spec.model || this.settings.model };
      // Explicit null clears the previous thread tier when the toggle is off.
      if (this.settings.connection === 'subscription') params.serviceTier = this.settings.serviceTier || null;
      if (this.settings.thinkingBudget) params.effort = this.settings.thinkingBudget;
      if (this.settings.permissionMode === 'plan') params.collaborationMode = { mode: 'plan', settings: {
        model: this.spec.model || this.settings.model, reasoning_effort: this.settings.thinkingBudget || null, developer_instructions: null } };
      // A continuation is another turn in the same native thread, so it keeps
      // the model, tier, effort and collaboration mode captured for this run.
      this.continuationParams = { ...params }; delete this.continuationParams.input;
      const result = await this.client.request('turn/start', params);
      if (this.running) { this.turnId = result.turn.id; this.lastTurnId = result.turn.id; if (this.cancelled) this.interrupt(); }
    } catch (error) {
      this.finish({ subtype: this.cancelled ? 'stopped' : 'error', is_error: !this.cancelled, result: error.message });
      this.kill();
    }
  }
  async steerUserMessage(prompt, attachments = []) {
    if (!this.running || this.dead || this.cancelled || !this.turnId) throw new Error('The active turn is not ready or has already finished. Your message was not sent.');
    const turnId = this.turnId;
    const result = await this.client.request('turn/steer', {
      threadId: this.sessionId, expectedTurnId: turnId,
      input: [{ type: 'text', text: prompt }, ...attachments.filter(attachment => attachment.isImage).map(attachment => ({ type: 'localImage', path: attachment.path }))],
    });
    if (result?.turnId !== turnId) throw new Error('The engine did not confirm the expected turn. Check the conversation before retrying.');
    this.appendHistory('user', prompt);
    return { turnId };
  }
  textDelta(id, type, text) {
    if (!text) return;
    if (type === 'text') this.text += text;
    if (this.activeBlock?.id !== id || this.activeBlock.type !== type) {
      this.endBlock(); this.activeBlock = { id, type, index: this.blockIndex++ };
      const output = type === 'text' ? this.outputItems?.get(id) : null;
      if (output) output.indices.push(this.activeBlock.index);
      this.emitStream({ type: 'content_block_start', index: this.activeBlock.index,
        content_block: { type, ...(output ? { phase: output.phase || 'commentary' } : {}) } });
    }
    this.emitStream({ type: 'content_block_delta', index: this.activeBlock.index,
      delta: type === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } });
  }
  outputItem(id, phase, kind) {
    let output = this.outputItems.get(id);
    if (!output) {
      output = { type: 'text', text: '', phase: phase || null, kind: kind || null, indices: [] };
      this.outputItems.set(id, output); this.outputBlocks.push(output);
    } else {
      if (phase) output.phase = phase;
      if (kind) output.kind = kind;
    }
    this.lastOutputItem = output;
    return output;
  }
  finish(result) {
    if (!this.running) return;
    if (this.compaction) {
      const operation = this.compaction;
      void this.usageMeter?.end(result);
      this.compaction = null; this.running = false;
      clearTimeout(operation.timer); clearTimeout(this.cancelTimer);
      if (result.subtype === 'success' && !result.is_error && !this.cancelled) operation.resolve({ ok: true });
      else operation.reject(Object.assign(new Error(result.result || 'Codex compaction canceled'), { code: result.code, codexErrorInfo: result.codexErrorInfo }));
      return;
    }
    if (this.autoCompacting) {
      this.autoCompacting = false;
      this.emit({ type: 'gui:compaction', state: this.cancelled ? 'cancelled' : 'failed' });
    }
    if (this.outputBlocks) {
      const success = result.subtype === 'success' && !result.is_error && !this.cancelled;
      const hasFinalAnswer = this.outputBlocks.some(block => block.text && block.phase === 'final_answer');
      // A turn that only announced its next step is not a finished task. Resume
      // it in the same native thread, bounded so a model that will not act
      // cannot loop forever. The previous turn ID is already complete, so this
      // is a new turn rather than a steer.
      if (success && this.outputIncomplete && (this.continuations || 0) < MAX_ANNOUNCEMENT_CONTINUATIONS) {
        this.continueAnnouncement(true); return;
      }
      if (success && (this.continuations || 0) < MAX_ANNOUNCEMENT_CONTINUATIONS && this.shouldContinueAnnouncement(hasFinalAnswer)) {
        this.continueAnnouncement(); return;
      }
      // After a continuation, only a final answer or tool activity shows the
      // task moved on. Otherwise report the stop instead of claiming Done.
      if (result.subtype === 'success' && (this.outputIncomplete && this.continuations > 0 || !hasFinalAnswer && this.continuations > 0 && !this.turnHadActivity)) {
        result = { ...result, subtype: 'incomplete', is_error: true,
          result: this.outputIncomplete && this.continuations > 0 ? 'Codex output was still incomplete after the automatic continuation limit.'
            : 'Codex stopped after announcing the next step without finishing the task.' };
        this.promoteTerminalOnFailure = true;
      }
      const finalSuccess = result.subtype === 'success' && !result.is_error && !this.cancelled;
      const outputBlocks = this.outputBlocks.filter(block => block.text).map(block => {
        const latestAttempt = this.outputBlocks.indexOf(block) >= (this.attemptBlockStart || 0);
        const terminalAgentMessage = ((finalSuccess && !hasFinalAnswer) || this.promoteTerminalOnFailure)
          && latestAttempt && block === this.lastOutputItem && block.kind === 'agentMessage';
        const phase = terminalAgentMessage ? 'final_answer'
          : block.phase || (finalSuccess && block === this.lastOutputItem ? 'final_answer' : 'commentary');
        for (const index of block.indices) this.emit({ type: 'gui:message-phase', index, phase });
        return { type: 'text', text: block.text, phase };
      });
      this.text = this.outputContinuation
        ? outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text).join('')
        : outputBlocks.filter(block => block.phase === 'final_answer').map(block => block.text).join('\n\n');
      result = { ...result, outputBlocks };
    }
    const childPermissions = [...this.permissions].filter(([, request]) => this.children.has(request.params.threadId));
    super.finish(this.turnUsage ? { ...result, usage: displayUsage(this.turnUsage) } : result);
    for (const [id, request] of childPermissions) this.permissions.set(id, request);
    if (!this.running) {
      this.outputItems?.clear();
      this.outputBlocks = [];
      this.lastOutputItem = null;
    }
  }
  shouldContinueAnnouncement(hasFinalAnswer) {
    if (this.cancelled || this.turnHadActivity || hasFinalAnswer) return false;
    return this.lastOutputItem?.kind === 'agentMessage' && announcesPendingWork(this.lastOutputItem.text);
  }
  continueAnnouncement(outputIncomplete = false) {
    const params = this.continuationParams;
    if (!params || !this.client) {
      this.finish({ subtype: 'incomplete', is_error: true,
        result: outputIncomplete ? 'Codex output was truncated and the session cannot continue it automatically.'
          : 'Codex stopped after announcing the next step, and the session cannot continue it automatically.' });
      return;
    }
    this.continuations = (this.continuations || 0) + 1;
    this.outputIncomplete = outputIncomplete;
    if (outputIncomplete) this.outputContinuation = true;
    this.awaitingContinuation = true;
    this.turnHadActivity = false;
    this.attemptBlockStart = this.outputBlocks.length;
    this.lastOutputItem = null;
    this.endBlock();
    this.log(`Codex: continuing after ${outputIncomplete ? 'an output limit' : 'an announced step'} (${this.continuations}/${MAX_ANNOUNCEMENT_CONTINUATIONS})`);
    void this.client.request('turn/start', { ...params, input: [{ type: 'text', text: outputIncomplete ? OUTPUT_CONTINUATION_INSTRUCTIONS : CONTINUATION_INSTRUCTIONS }] })
      .then(result => {
        const startedHere = this.awaitingContinuation;
        this.awaitingContinuation = false;
        if (!this.running) return;
        if (result?.turn?.id) { this.turnId = result.turn.id; this.lastTurnId = result.turn.id; }
        // turn/started may already have observed the cancellation and sent
        // the interrupt; do not send a second one for the same turn.
        if (this.cancelled && startedHere) this.interrupt();
      })
      .catch(error => {
        this.awaitingContinuation = false;
        if (!this.running) return;
        this.finish({ subtype: this.cancelled ? 'stopped' : 'error',
          ...(this.cancelled ? {} : { is_error: true, result: 'Codex could not continue after an announced step: ' + error.message }) });
        if (!this.cancelled) this.kill();
      });
  }
  recordTokenUsage(raw) {
    const update = codexUsageUpdate(raw, this.previousUsageTotal);
    if (!update) return;
    const { last, total, sample } = update;
    this.previousUsageTotal = total;
    if (this.compaction) return;
    // Usage spans all requests in the reply. Context pressure uses the last prompt.
    if (sample && !this.turnUsage) this.turnUsage = sample;
    else if (sample) for (const [key, count] of Object.entries(sample)) this.turnUsage[key] += count;
    this.emit({ type: 'gui:usage', ...(sample ? { stepUsage: displayUsage(sample) } : {}), usage: { ...displayUsage(last),
      ...(raw.modelContextWindow ? { context_window: raw.modelContextWindow } : {}) } });
  }
  notify(method, params) {
    if (this.dead) return;
    if (method === 'thread/started') {
      const thread = params.thread, source = thread?.source?.subAgent || thread?.source?.subagent;
      const parent = source?.thread_spawn?.parent_thread_id;
      if (parent === this.sessionId || this.children.has(parent)) this.childUpdate(thread.id, {
        parentId: parent, title: thread.name || thread.agentNickname || thread.agentRole || undefined, status: 'starting' });
    }
    if (params.threadId !== this.sessionId && this.children.has(params.threadId)) {
      const id = params.threadId;
      const child = this.children.get(id);
      if (method === 'turn/started' && !this.retiredChildTurns.get(id)?.has(params.turn.id)
          && !(child.turnId === params.turn.id && TERMINAL_CHILD_STATES.has(child.status)))
        this.childUpdate(id, { turnId: params.turn.id, status: 'running',
          ...(child.turnId !== params.turn.id ? { result: '', progress: '', approvals: [] } : {}) });
      if (method === 'turn/completed' && (!child.turnId || child.turnId === params.turn.id))
        this.childUpdate(id, { turnId: params.turn.id, status: params.turn.status === 'completed' ? 'completed' : params.turn.status === 'interrupted' ? 'stopped' : 'failed', canStop: false, progress: params.turn.error?.message || undefined });
      if (method === 'item/agentMessage/delta' && (!params.turnId || !child.turnId || params.turnId === child.turnId))
        this.childUpdate(id, { progress: ((this.children.get(id)?.progress || '') + params.delta).slice(-16000) });
      return;
    }
    if (!this.running || params.threadId !== this.sessionId) return;
    if (method === 'thread/tokenUsage/updated') {
      // Resume and fork can replay the previous turn's usage during startup.
      if (params.turnId && params.turnId !== this.turnId) return;
      this.usageMeter?.codex(params.tokenUsage);
      this.recordTokenUsage(params.tokenUsage);
      return;
    }
    if (method === 'model/rerouted') {
      this.usageMeter?.reroute(params.toModel);
      if (this.spec.discussionInstructions && params.toModel !== this.settings.model) {
        this.interrupt(); this.finish({ subtype: 'error', is_error: true, result: 'The provider changed the discussion model. Add a member with the available model explicitly.' });
        return;
      }
    }
    if (method === 'item/started' && /collab/i.test(params.item?.type || '')) this.usageMeter?.incomplete();
    if (this.compaction) {
      if (method === 'turn/started') { this.turnId = params.turn.id; if (this.cancelled) this.interrupt(); }
      else if (['item/started', 'item/completed'].includes(method) && params.item?.type === 'contextCompaction') {
        this.compaction.onProgress({ state: 'running' });
      } else if (method === 'turn/completed') {
        this.finish({ subtype: params.turn.status === 'completed' ? 'success' : params.turn.status === 'interrupted' ? 'stopped' : 'error',
          result: params.turn.error?.message, codexErrorInfo: params.turn.error?.codexErrorInfo });
      }
      return;
    }
    if (method === 'turn/started') { this.awaitingContinuation = false; this.turnId = params.turn.id; this.lastTurnId = params.turn.id; if (this.cancelled) this.interrupt(); }
    else if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
      const kind = method === 'item/plan/delta' ? 'plan' : 'agentMessage';
      const output = this.outputItem(params.itemId, kind === 'plan' ? 'commentary' : null, kind);
      output.text += params.delta;
      this.items.set(params.itemId, true); this.textDelta(params.itemId, 'text', params.delta);
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      this.textDelta(params.itemId, 'thinking', params.delta);
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = params.item, complete = method === 'item/completed';
      if (!['userMessage', 'reasoning', 'contextCompaction', 'agentMessage', 'plan'].includes(item.type)) this.turnHadActivity = true;
      if (item.type === 'collabAgentToolCall') {
        for (const id of new Set([...(item.receiverThreadIds || []), ...Object.keys(item.agentsStates || {})])) {
          const state = item.agentsStates?.[id], statuses = { pendingInit: 'starting', running: 'running', completed: 'completed', errored: 'failed', interrupted: 'stopped', shutdown: 'stopped', notFound: 'unavailable' };
          this.childUpdate(id, { parentId: item.senderThreadId || this.sessionId, ...(item.tool === 'spawnAgent' ? { goal: item.prompt || '' } : {}),
            ...(state ? { status: statuses[state.status] || 'unavailable', progress: state.message || '',
              ...(state.status === 'completed' ? { result: state.message || '' } : {}) } : {}) });
        }
      } else if (item.type === 'subAgentActivity') this.childUpdate(item.agentThreadId, { title: item.agentPath,
        status: item.kind === 'interrupted' ? 'stopped' : item.kind === 'completed' ? 'completed' : 'running',
        ...(['completed', 'interrupted'].includes(item.kind) ? { canStop: false } : {}) });
      if (['agentMessage', 'plan'].includes(item.type)) {
        const output = this.outputItem(item.id, item.type === 'plan' ? 'commentary' : item.phase, item.type);
        if (complete && !this.items.has(item.id)) {
          output.text = item.text || ''; this.textDelta(item.id, 'text', item.text);
        }
        if (complete) {
          if (output.phase) for (const index of output.indices) this.emit({ type: 'gui:message-phase', index, phase: output.phase });
          this.endBlock();
        }
      } else if (item.type === 'contextCompaction') {
        this.autoCompacting = !complete;
        this.emit({ type: 'gui:compaction', state: complete ? 'completed' : 'running' });
      } else if (!['userMessage', 'reasoning'].includes(item.type)) {
        this.lastOutputItem = null;
        this.endBlock();
        const output = item.aggregatedOutput ?? item.result ?? item.contentItems ?? (item.changes && item.changes.map(c => c.path + '\n' + c.diff).join('\n'));
        const failed = Boolean(item.error || ['failed', 'declined'].includes(item.status) || item.exitCode);
        this.emit({ type: 'gui:tool', id: item.id, name: item.tool || item.type,
          // File diffs already appear in output. Keeping them in input as well
          // doubled each event, replay snapshot and saved tool record.
          input: item.command ? { command: item.command, cwd: item.cwd } : item.arguments
            || (item.type === 'fileChange' ? { ...item, changes: (item.changes || []).map(({ diff, ...change }) => change) } : item),
          output: typeof output === 'string' ? output : output ? JSON.stringify(output, null, 2) : '',
          status: complete ? failed ? 'failed' : 'completed' : 'in_progress', is_error: failed });
      }
    } else if (method === 'turn/plan/updated') {
      this.emit({ type: 'gui:plan', entries: params.plan.map(p => ({ content: p.step, status: p.status === 'inProgress' ? 'in_progress' : p.status })) });
    } else if (method === 'turn/completed') {
      // The turn that just finished is being resumed; a duplicate completion
      // must not start a second continuation or settle the run early.
      const turn = params.turn, failed = turn.status === 'failed';
      if (this.awaitingContinuation || turn.id && this.turnId && turn.id !== this.turnId) return;
      this.outputIncomplete = Boolean(turn.incomplete || turn.error?.code === 'max_output_tokens'
        || turn.incomplete_details?.reason === 'max_output_tokens');
      if (!this.outputIncomplete && turn.status === 'completed') {
        const answer = this.text.trim();
        const output = Number(this.turnUsage?.output || 0);
        if (answer && answer.length <= 24 && output >= 1024) this.outputIncomplete = true;
      }
      this.finish({ subtype: this.cancelled || turn.status === 'interrupted' ? 'stopped' : failed ? 'error' : 'success',
        ...(!failed && turn.id === this.turnId ? { nativeContextRetained: true } : {}),
        is_error: failed, ...(failed ? { result: turn.error?.message || 'Codex turn failed', codexErrorInfo: turn.error?.codexErrorInfo } : {}) });
    }
  }
  requestApproval(request) {
    const { method, params, id } = request;
    const child = this.children.get(params.threadId);
    if (this.compaction && !child) {
      this.client.write({ id, error: { code: -32600, message: 'Interactions are unavailable during compaction' } }); return;
    }
    if ((!child && (!this.running || params.threadId !== this.sessionId || this.cancelled))
        || child && (TERMINAL_CHILD_STATES.has(child.status) || params.turnId && child.turnId && params.turnId !== child.turnId) || this.dead) {
      this.client.write({ id, error: { code: -32600, message: 'No active turn' } }); return;
    }
    const requestId = String(id);
    if (method === 'item/tool/requestUserInput') {
      this.permissions.set(requestId, request);
      const event = { type: 'gui:permission', requestId, toolName: 'Codex needs your input', questions: params.questions };
      if (child) this.childApproval(child.id, event); else this.emit(event);
      return;
    }
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval'].includes(method)) {
      this.client.write({ id, error: { code: -32601, message: 'This interaction is not supported by Camellia' } }); return;
    }
    this.permissions.set(requestId, request);
    const event = { type: 'gui:permission', requestId, toolName: method.split('/')[1], input: params,
      options: [{ optionId: 'accept', kind: 'allow_once', name: 'Allow once' }, { optionId: 'decline', kind: 'reject_once', name: 'Deny' }] };
    if (child) this.childApproval(child.id, event); else this.emit(event);
  }
  answerPermission(requestId, allow, input, _message, optionId) {
    const request = this.permissions.get(requestId);
    if (!request || this.dead) return false;
    const approved = optionId ? optionId === 'accept' : allow;
    let result;
    if (request.method === 'item/tool/requestUserInput') {
      result = { answers: Object.fromEntries(request.params.questions.map(q => {
        const value = input?.[q.id];
        const answers = approved ? (Array.isArray(value) ? value : [value]).filter(answer => typeof answer === 'string' && answer.trim()) : [];
        if (approved && !answers.length) throw new Error('Answer each question before submitting');
        return [q.id, { answers }];
      })) };
    } else if (request.method === 'item/permissions/requestApproval') result = { permissions: approved ? request.params.permissions : {}, scope: 'turn' };
    else result = { decision: approved ? 'accept' : 'decline' };
    this.client.write({ id: request.id, result }); this.permissions.delete(requestId);
    const child = this.children.get(request.params.threadId);
    if (child) {
      const approvals = (child.approvals || []).filter(event => event.requestId !== requestId);
      this.childUpdate(child.id, { approvals, status: approvals.length ? 'waiting' : 'running' });
    }
    this.replayEvents = (this.replayEvents || []).filter(e => e.type !== 'gui:permission' || e.requestId !== requestId);
    return true;
  }
  interrupt() {
    if (!this.running || this.dead) return;
    this.cancelled = true;
    for (const [id, request] of this.permissions) if (request.params.threadId === this.sessionId) this.answerPermission(id, false);
    // No native turn is active while the resumed turn is being created. Let
    // that request settle and interrupt the turn it starts, with a bounded wait.
    if (this.awaitingContinuation) {
      clearTimeout(this.cancelTimer); this.cancelTimer = setTimeout(() => this.kill(), 8000);
      return;
    }
    if (this.turnId && this.interruptRequestedFor !== this.turnId) {
      this.interruptRequestedFor = this.turnId;
      void this.client.request('turn/interrupt', { threadId: this.sessionId, turnId: this.turnId })
        .catch(error => { this.log('Codex: ' + error.message); this.kill(); });
    }
    clearTimeout(this.cancelTimer); this.cancelTimer = setTimeout(() => this.kill(), 8000);
  }
  kill() {
    const titleClosed = this.titles?.close(new Error('Codex session stopped'));
    this.dead = true;
    clearTimeout(this.childTimer);
    for (const [id, task] of [...this.children]) if (this.children.has(id)) this.childUpdate(id, { canReply: false, canStop: false,
      ...(['starting', 'running', 'waiting'].includes(task.status) ? { status: 'unavailable' } : {}) });
    this.finish({ subtype: this.cancelled ? 'stopped' : 'error', is_error: !this.cancelled, result: 'Codex process stopped' });
    return Promise.all([this.client?.shutdown(), titleClosed]);
  }
  async shutdown() { if (this.running) this.cancelled = true; await this.kill(); await this.usageMeter?.flush(); }
  childUpdate(id, update) {
    if (typeof id !== 'string' || !id || id === this.sessionId) return;
    const previous = this.children.get(id);
    const child = require('../shared/subagents').mergeTask(previous, { ...update, id }, { engine: 'codex' });
    if (!child) return;
    if (previous?.turnId && child.turnId && previous.turnId !== child.turnId) {
      const retired = this.retiredChildTurns.get(id) || new Set();
      retired.add(previous.turnId);
      if (retired.size > 32) retired.delete(retired.values().next().value);
      this.retiredChildTurns.set(id, retired);
    }
    if (!ACTIVE.has(child.status)) { child.canStop = false; child.approvals = []; }
    if (TERMINAL_CHILD_STATES.has(child.status))
      for (const [requestId, request] of this.permissions) if (request.params.threadId === id) this.permissions.delete(requestId);
    if (previous && JSON.stringify({ ...previous, updatedAt: 0 }) === JSON.stringify({ ...child, updatedAt: 0 })) return;
    this.children.delete(id); this.children.set(id, child);
    if (update.status && update.status !== previous?.status) this.childReads.add(id);
    this.emit({ type: 'gui:subagent', task: child });
    for (const task of pruneTasks(this.children)) {
      this.childReads.delete(task.id); this.retiredChildTurns.delete(task.id);
    }
    if (!this.childTimer && !this.childPolling && !this.dead) { this.childTimer = setTimeout(() => this.pollChildren(), 2000); this.childTimer.unref?.(); }
  }
  childApproval(id, event) {
    const child = this.children.get(id), approvals = (child.approvals || []).filter(row => row.requestId !== event.requestId);
    approvals.push({ ...event, subagentId: id }); this.childUpdate(id, { approvals, status: 'waiting' });
  }
  async pollChildren() {
    clearTimeout(this.childTimer);
    this.childTimer = null;
    if (this.dead || this.childPolling) return;
    this.childPolling = true;
    for (const child of [...this.children.values()]) {
      if (!['starting', 'running', 'waiting'].includes(child.status) && !this.childReads.has(child.id)) continue;
      this.childReads.delete(child.id);
      try {
        const { thread } = await this.client.request('thread/read', { threadId: child.id, includeTurns: true }, 8000);
        if (this.dead) break;
        if (!this.children.has(child.id)) continue;
        if (this.children.get(child.id) !== child) { this.childReads.add(child.id); continue; }
        const turn = thread.turns?.at(-1), items = turn?.items || [];
        if (turn?.id && this.retiredChildTurns.get(child.id)?.has(turn.id)) { this.childReads.add(child.id); continue; }
        const messages = items.filter(item => item.type === 'agentMessage');
        const history = items.slice(-40).map(item => ({ type: item.type, text: item.text || item.command || item.aggregatedOutput || (item.changes || []).map(file => file.path).join('\n') }));
        const artifacts = items.flatMap(item => item.type === 'fileChange' ? (item.changes || []).map(file => ({ path: file.path })) : []);
        const waiting = (child.approvals || []).length || (thread.status?.activeFlags || []).some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag));
        // A persisted read may still show inProgress after the native end
        // event. That same turn cannot become live again because of disk lag.
        const status = turn?.id === child.turnId && TERMINAL_CHILD_STATES.has(child.status) ? child.status
          : turn?.status === 'completed' ? 'completed' : turn?.status === 'interrupted' ? 'stopped'
          : turn?.status === 'failed' ? 'failed' : ['notLoaded', 'systemError'].includes(thread.status?.type) ? 'unavailable'
          : waiting ? 'waiting' : turn?.status === 'inProgress' ? 'running' : child.status;
        this.childUpdate(child.id, { title: thread.name || thread.agentNickname || child.title, turnId: turn?.id || child.turnId,
          progress: messages.at(-1)?.text || child.progress, ...(status === 'completed' ? { result: messages.filter(item => item.phase === 'final_answer').map(item => item.text).join('\n\n') || messages.at(-1)?.text || child.result } : {}),
          status, history, artifacts, canReply: status !== 'unavailable' && thread.canAcceptDirectInput === true, canStop: ACTIVE.has(status) && turn?.status === 'inProgress' });
      } catch (error) {
        if (this.dead) break;
        this.childReads.add(child.id);
        if (this.children.get(child.id) === child && ACTIVE.has(child.status) && !child.approvals?.length)
          this.childUpdate(child.id, { status: 'unavailable', canStop: false, canReply: false });
        this.log('Codex child status: ' + error.message);
      }
    }
    this.childPolling = false;
    if (!this.dead && (this.childReads.size || [...this.children.values()].some(child => ['starting', 'running', 'waiting'].includes(child.status)))) {
      clearTimeout(this.childTimer); this.childTimer = setTimeout(() => this.pollChildren(), 3000); this.childTimer.unref?.();
    }
  }
  async controlChild(id, { operation, prompt, expectedTurnId, approvalId, response }) {
    const child = this.children.get(id);
    if (!child || this.dead) throw new Error('This subtask is no longer connected');
    if (operation === 'approve') {
      const request = this.permissions.get(approvalId);
      if (!request || request.params.threadId !== id || !this.answerPermission(approvalId, response.allow, response.input, '', response.optionId)) throw new Error('The subtask request changed');
      return;
    }
    if (!child.turnId || child.turnId !== expectedTurnId) throw new Error('The subtask changed; refresh before responding');
    if (operation === 'stop') {
      if (!child.canStop) throw new Error('This subtask is not running');
      await this.client.request('turn/interrupt', { threadId: id, turnId: child.turnId });
    } else if (operation === 'reply') {
      if (!child.canReply || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) throw new Error('Direct input is unavailable for this subtask');
      await this.client.request(child.canStop ? 'turn/steer' : 'turn/start', { threadId: id,
        input: [{ type: 'text', text: prompt, text_elements: [] }], ...(child.canStop ? { expectedTurnId: child.turnId } : {}) });
      this.childUpdate(id, { status: 'running', progress: prompt, canStop: false });
    } else throw new Error('Unsupported subtask action');
  }
}

module.exports = { CodexSession, PERMISSIONS, CONTINUATION_INSTRUCTIONS };
