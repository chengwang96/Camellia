'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { jsonLines } = require('../shared/json-lines');
const { StreamingSession } = require('./streaming-session');
const { validSessionId } = require('./claude-history');
const { failedToolResult } = require('../api/tool-results');
const { nativeMode } = require('./permission-levels');
const { NativeSubagents, nativeStatus } = require('./native-subagents');
const { BackgroundTaskMonitor } = require('./background-task-monitor');
const { appVersion } = require('../shared/app-version');
const { normalize, normalizeStats } = require('../shared/composer-usage');

function outputLimitMismatch(response, output, maxOutputTokens) {
  if (response.stopReason !== 'max_tokens' || !(maxOutputTokens >= 1024) || output.tool) return false;
  const tokens = response.usage?.output_tokens ?? response.usage?.completion_tokens;
  return Number.isFinite(tokens) ? tokens <= 1 : output.chars <= 4;
}

function stopReasonError(stopReason) {
  if (stopReason === 'max_tokens') return 'The output token limit was still reached after 3 automatic continuations.';
  if (stopReason === 'refusal') return 'The model refused the request.';
  if (stopReason === 'max_turn_requests') return 'The model reached the native turn-request limit.';
  return '';
}

function kimiCompactionState(text) {
  if (/^Compaction completed\.\n- Messages compacted: [\d,]+\n- Tokens before: [\d,]+\n- Tokens after: [\d,]+$/.test(text)) return 'completed';
  if (text === 'Compaction cancelled.') return 'cancelled';
  if (text === 'Compacting conversation context…' || text === 'Compacting conversation context...'
      || text.startsWith('Compacting conversation context with instruction: ')
      || text.startsWith('Compaction is blocked by the current turn;')) return 'running';
  return '';
}

// ACP stays at the process boundary. The renderer receives the same stream and
// session events as the other harness, never upstream keys or CLI internals.
class AcpSession extends StreamingSession {
  constructor({ gen, settings, opts, exe, spec, spawn, log, history, onEvent, onSessionId, onResult, usageMeter, name = 'Kimi' }) {
    super();
    Object.assign(this, { gen, settings, opts, exe, spec, spawn, log, history, onEvent, onSessionId, onResult, usageMeter, name });
    this.sessionId = null;
    this.running = false;
    this.dead = false;
    this.sequence = 0;
    this.pending = new Map();
    this.permissions = new Map();
    this.tools = new Map();
    this.backgroundTasks = new Map();
    this.backgroundMonitor = new BackgroundTaskMonitor({ tasks: this.backgroundTasks,
      closed: () => this.dead, log: message => this.log(this.name + ': ' + message),
      read: (ids, signal) => this.readBackgroundTasks(ids, signal),
      apply: (id, task) => this.observeBackgroundTask({ task: { ...this.backgroundTasks.get(id), ...task } }),
      publish: () => this.publishBackgroundTasks() });
    this.eventSeq = 0;
    this.subagents = new NativeSubagents(spec.modeEngine || name.toLowerCase(), (task, replacesIds) => {
      for (const request of this.permissions.values()) if (replacesIds?.includes(request.subagentId)) request.subagentId = task.id;
      if (['completed', 'failed', 'stopped', 'unavailable'].includes(task.status))
        for (const [id, request] of this.permissions) if (request.subagentId === task.id) this.permissions.delete(id);
      this.emit({ type: 'gui:subagent', task, ...(replacesIds ? { replacesIds } : {}) });
    }, { onEvict: (id, aliases) => this.forgetChild(id, aliases) });
    this.children = this.subagents.children;
    if (spec.modeEngine === 'kimi' && spec.env?.KIMI_CODE_HOME)
      this.childHistory = new (require('./kimi-subagents').KimiSubagents)(this, spec.env.KIMI_CODE_HOME);
  }

  start(waitFor) {
    if (waitFor) {
      this.starting = waitFor.then(() => {
        if (this.dead) throw new Error(`${this.name} startup canceled`);
        this.spawnProcess();
      });
      this.starting.catch(() => {}); // open() reports startup errors to the turn.
    } else this.spawnProcess();
  }

  spawnProcess() {
    // libuv's Windows recursive watcher can abort on 8.3 paths. Use the same
    // physical cwd for both the child process and ACP, preserving UI metadata.
    this.cwd = process.platform === 'win32' ? fs.realpathSync.native(this.settings.cwd) : this.settings.cwd;
    this.proc = this.spawn(this.exe, this.spec.args, { env: this.spec.env, cwd: this.cwd,
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.lines = jsonLines(this.proc.stdout);
    this.lines.on('data', line => {
      let message;
      try { message = JSON.parse(line); }
      catch { this.log(this.name + ': ignored a non-JSON stdout line'); return; }
      // One bad message or handler must not stop subsequent messages.
      try { this.receive(message); }
      catch (error) { this.log(this.name + ': event handling failed: ' + error.message); }
    });
    this.lines.on('error', error => this.close(error));
    this.proc.stderr.on('data', chunk => this.log.verbose?.(this.name + ': ' + String(chunk).trim()));
    this.proc.on('error', error => this.close(error));
    // close follows the last stdout data; exit can precede the final ACP reply.
    this.proc.on('close', code => this.close(new Error(`${this.name} process exited (${code})`)));
    this.proc.stdin.on('error', error => this.close(error));
  }

  write(message) {
    if (this.dead) throw new Error(`${this.name} process is unavailable`);
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  request(method, params, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = timeout ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} request timed out: ${method}`));
      }, timeout) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  receive(message) {
    if (this.dead) return;
    if (message.method) {
      if (message.method === 'session/update' && message.params.update?.sessionUpdate === 'available_commands_update'
          && (!this.sessionId || message.params.sessionId === this.sessionId)) {
        this.availableCommands = message.params.update.availableCommands; return;
      }
      // Native-denial notices and background-task lifecycle events can arrive
      // after the visible turn ended. They still describe this live session.
      const lateDenial = this.running === false && !this.dead && !this.cancelled && !this.compaction
        && message.method === 'session/update' && message.params.update?.permissionBlocked === true;
      const childUpdate = message.params?.update?.sessionUpdate === 'camellia_subagent'
        && this.children.has(this.subagents.resolve(message.params.update.task?.id));
      const backgroundUpdate = ['camellia_background_task', 'camellia_background_turn'].includes(message.params?.update?.sessionUpdate);
      if (message.method === 'session/update' && message.params.sessionId === this.sessionId && (this.running || lateDenial || childUpdate || backgroundUpdate)) this.update(message.params.update);
      else if (message.id !== undefined) {
        const child = message.params?._meta?.camelliaSubagentId && this.children.get(this.subagents.resolve(message.params._meta.camelliaSubagentId));
        if (message.method === 'session/request_permission' && message.params.sessionId === this.sessionId
            && (child ? !['completed', 'failed', 'stopped'].includes(child.status) : this.running) && !this.cancelled && !this.compaction) {
          const requestId = String(message.id);
          this.permissions.set(requestId, message);
          const tool = message.params.toolCall || {};
          const content = toolContent(tool.content);
          const event = { type: 'gui:permission', requestId, toolName: tool.title || tool.kind || '',
            input: tool.rawInput || (content ? { command: content } : tool.locations?.length ? { paths: tool.locations.map(loc => loc.path).join('\n') } : {}),
            options: message.params.options, ...(Array.isArray(message.params.questions) ? { questions: message.params.questions } : {}) };
          const nativeId = message.params._meta?.camelliaSubagentId;
          const child = nativeId && this.children.get(this.subagents.resolve(nativeId));
          if (child) {
            message.subagentId = child.id;
            this.subagents.update(child.id, { status: 'waiting', approvals: [...(child.approvals || []), { ...event, subagentId: child.id }] });
          } else this.emit(event);
        } else if (message.method === 'session/request_permission') {
          this.write({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
        } else this.write({ id: message.id, error: { code: -32601, message: 'Unsupported client method: ' + message.method } });
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(Object.assign(new Error(message.error.message), { code: message.error.code, data: message.error.data }));
    else pending.resolve(message.result);
  }

  async open() {
    await this.starting;
    const initResult = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'Camellia', version: appVersion } });
    this.agentCapabilities = initResult?.agentCapabilities || {};
    this.promptCapabilities = initResult?.agentCapabilities?.promptCapabilities || {};
    const sourceId = this.opts.sessionId;
    const method = sourceId ? this.opts.fork ? 'session/fork' : 'session/resume' : 'session/new';
    const bridge = this.opts.goalBridge?.config;
    const mcpServers = bridge ? [{ name: 'camellia_goals', command: bridge.command, args: bridge.args, env: Object.entries(bridge.env).map(([name, value]) => ({ name, value })) }] : [];
    const undo = this.spec.modeEngine === 'kimi' && this.opts.fork && this.opts.undoCount;
    const hostFork = this.spec.modeEngine === 'dsh' && this.opts.fork;
    if (undo || hostFork) {
      if (!this.spec.nativeHistory) throw new Error('Native history is unavailable in this runtime');
      await this.request('session/resume', { sessionId: sourceId, cwd: this.cwd, mcpServers: [] });
    }
    const result = await this.request(undo ? 'session/camellia_fork_undo' : hostFork ? 'session/camellia_fork' : method,
      { ...(sourceId ? { sessionId: sourceId } : {}), cwd: this.cwd, mcpServers,
        ...(undo ? { undoCount: this.opts.undoCount, undoDigest: this.opts.undoDigest } : {}),
        ...(hostFork && this.opts.atSeq !== undefined ? { atSeq: this.opts.atSeq } : {}) });
    this.sessionId = result.sessionId || sourceId;
    if (!validSessionId(this.sessionId)) throw new Error(`${this.name} returned an invalid session ID`);
    if (this.opts.fork && !undo && !hostFork) {
      const source = this.history.find(sourceId);
      if (source) fs.copyFileSync(source, this.historyFile());
    }
    // Resume keeps native model and permission state; always apply the
    // workbench selection explicitly, including on forks.
    let config = await this.request('session/set_config_option', { sessionId: this.sessionId, configId: 'model', value: this.spec.modelValue || this.settings.model });
    if (this.settings.thinkingBudget && this.spec.applyThinking !== false) config = await this.request('session/set_config_option', {
      sessionId: this.sessionId, configId: this.spec.thinkingId || 'thinking', value: this.spec.thinkingValue || this.settings.thinkingBudget });
    if (!this.spec.noModes) await this.request('session/set_mode', { sessionId: this.sessionId, modeId: nativeMode(this.spec.modeEngine || 'kimi', this.settings.permissionMode || 'default') });
    this.onSessionId(this.sessionId);
    this.emit({ type: 'gui:config', options: config.configOptions });
  }

  async prepareNativeStorage() {
    if (this.spec.modeEngine !== 'antigravity' || this.running || this.dead || !this.sessionId)
      throw new Error('Native preparation is unavailable');
    const result = await this.request('session/camellia_prepare', { sessionId: this.sessionId }, this.spec.prepareTimeout || 30000);
    const pattern = this.sessionId.startsWith('agy-') ? /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/ : /^[0-9a-f]{32}$/;
    if (this.dead || this.running || result?.sessionId !== this.sessionId || typeof result.conversationId !== 'string' || !pattern.test(result.conversationId))
      throw new Error('Native preparation returned an invalid identity');
    return result.conversationId;
  }

  forgetChild(id, aliases = []) {
    for (const key of new Set([id, ...aliases])) this.childHistory?.forget(key);
  }
  sendUserMessage(prompt, attachments = [], nativeHistoryCheckpoint) {
    if (this.running || this.dead) return false;
    this.subagents.begin();
    this.running = true;
    this.prompt = prompt;
    this.replayEvents = [];
    this.tools.clear();
    this.cancelled = false;
    this.text = '';
    this.hasReplyText = false;
    this.blockIndex = 0;
    this.activeBlock = null;
    this.startedAt = Date.now();
    void this.run(prompt, attachments, nativeHistoryCheckpoint);
    return true;
  }

  async run(prompt, attachments, nativeHistoryCheckpoint) {
    try {
      await (this.ready ||= this.open());
      if (this.childHistory) await this.childHistory.begin().catch(error => this.log('Kimi subtasks: ' + error.message));
      if (this.usageMeter) await this.usageMeter.begin(this.sessionId, () => this.running && !this.dead && !this.cancelled);
      if (!this.running) return;
      if (this.dead) throw new Error(`${this.name} process stopped`);
      this.emit({ type: 'system', subtype: 'init', session_id: this.sessionId });
      if (typeof this.restoreComposerStats === 'function') void this.restoreComposerStats();
      if (this.cancelled) { this.finish({ subtype: 'stopped' }); return; }
      this.appendHistory('user', prompt);
      this.emitStream({ type: 'message_start' });
      const parts = [{ type: 'text', text: prompt }];
      const imageTypes = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
      for (const attachment of attachments) {
        const mimeType = imageTypes[path.extname(attachment.path).toLowerCase()];
        if (!attachment.isImage || !mimeType) continue;
        if (this.promptCapabilities.image !== true)
          throw new Error(`${this.name} did not advertise inline image prompts; send this message without the image or use an engine with image input.`);
        parts.push({ type: 'image', mimeType, data: fs.readFileSync(attachment.path).toString('base64') });
      }
      let response, outputLimitError = '';
      let continuations = 0;
      for (;;) {
        const continuation = continuations > 0;
        this.promptOutput = { chars: 0, tool: false };
        response = await this.request('session/prompt', { sessionId: this.sessionId, prompt: continuation
          ? [{ type: 'text', text: 'The previous response reached the output token limit. Continue the same task from the current native conversation and tool state. Resume at the interruption point without restarting or duplicating completed work, and keep making progress toward the original request.' }]
          : parts, ...(!continuation && nativeHistoryCheckpoint ? { nativeHistoryCheckpoint } : {}) }, 0);
        const promptOutput = this.promptOutput;
        this.promptOutput = null;
        if (this.childHistory) await this.childHistory.poll().catch(error => this.log('Kimi subtasks: ' + error.message));
        outputLimitError = '';
        if (!this.cancelled && outputLimitMismatch(response, promptOutput, this.spec.maxOutputTokens)) {
          const tokens = response.usage?.output_tokens ?? response.usage?.completion_tokens;
          const evidence = Number.isFinite(tokens) ? `${tokens} output token${tokens === 1 ? '' : 's'}`
            : `${promptOutput.chars} character${promptOutput.chars === 1 ? '' : 's'} of output`;
          outputLimitError = `${this.name} reported max_tokens after only ${evidence}, despite a configured limit of ${this.spec.maxOutputTokens} tokens. The native response is inconsistent.`;
          this.log(outputLimitError);
        }
        if (!this.running || this.cancelled || response.stopReason !== 'max_tokens' || outputLimitError || continuations >= 3) break;
        continuations++;
        this.log(`${this.name}: output token limit reached; continuing (${continuations}/3)`);
      }
      // A native task notification can start a follow-up before the prompt
      // response crosses the process boundary. Keep its output in this run.
      while (this.backgroundTurn) await this.backgroundTurn.done;
      const stopped = this.cancelled || response.stopReason === 'cancelled';
      const failed = !stopped && (Boolean(outputLimitError) || ['refusal', 'max_tokens', 'max_turn_requests'].includes(response.stopReason));
      // A queued/no-launch acknowledgement is not a successful model reply.
      // Keep tool-only work valid, but surface empty Kimi turns so Goal mode's
      // bounded error retries cannot become an endless stream of blank turns.
      const empty = !stopped && !failed && this.spec.modeEngine === 'kimi' && !this.hasReplyText && !this.tools.size;
      this.finish({ subtype: stopped ? 'stopped' : outputLimitError ? 'error' : failed ? response.stopReason : empty ? 'empty_response' : 'success',
        is_error: failed || empty,
        ...(failed || empty ? { result: outputLimitError || stopReasonError(response.stopReason) || 'Kimi returned no reply or tool activity.' } : {}),
        ...(response.usage ? { usage: response.usage } : {}),
        ...(response.nativeHistoryCheckpoint ? { nativeHistoryCheckpoint: response.nativeHistoryCheckpoint } : {}) });
    } catch (error) {
      this.finish({ subtype: this.cancelled ? 'stopped' : 'error', is_error: !this.cancelled, result: error.message,
        ...(['unknown', 'accepted'].includes(error.data?.submission) ? { submission: error.data.submission } : {}),
        ...(error.data?.nativeHistoryUnavailable === true ? { nativeHistoryUnavailable: true } : {}) });
      // A failed initialization cannot be reused. Prompt errors may be retried
      // by resuming the native session in a fresh process.
      this.kill();
    }
  }

  compact({ timeoutMs = 120000 } = {}) {
    if (this.running || this.dead) return Promise.reject(new Error(`${this.name} is busy or unavailable`));
    this.running = true; this.cancelled = false; this.replayEvents = [];
    const done = new Promise((resolve, reject) => {
      this.compaction = { resolve, reject, timer: setTimeout(() => {
        this.settleCompaction(new Error(`${this.name} context compaction timed out; the original session is retained.`));
        this.kill();
      }, timeoutMs) };
    });
    const operation = this.compaction;
    void (async () => {
      try {
        await (this.ready ||= this.open());
        if (this.compaction !== operation) return;
        if (this.cancelled) throw new Error('Compaction canceled');
        if (this.spec.modeEngine !== 'kimi' || !this.availableCommands?.some(command => command.name === 'compact'))
          throw Object.assign(new Error('Native manual compaction is not advertised by this harness'), { code: -32601 });
        await this.usageMeter?.begin(this.sessionId, () => this.compaction === operation && !this.dead && !this.cancelled);
        if (this.compaction !== operation) return;
        if (this.cancelled || this.dead) throw new Error('Compaction canceled');
        const response = await this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: '/compact' }] }, 0);
        if (this.compaction !== operation) return;
        if (response.stopReason !== 'end_turn') throw new Error('Native compaction was not accepted: ' + response.stopReason);
        operation.accepted = true;
        if (operation.completed) this.settleCompaction();
      } catch (error) {
        if (this.compaction === operation) {
          this.settleCompaction(error);
          if (error.code !== -32601) this.kill();
        }
      }
    })();
    return done;
  }

  settleCompaction(error) {
    const operation = this.compaction;
    if (!operation) return;
    this.compaction = null; this.running = false;
    void this.usageMeter?.end({ subtype: this.cancelled ? 'stopped' : error ? 'error' : 'success', is_error: Boolean(error) });
    clearTimeout(operation.timer); clearTimeout(this.cancelTimer);
    if (error || this.cancelled) operation.reject(error || new Error('Compaction canceled'));
    else operation.resolve({ ok: true });
  }

  update(update) {
    const kind = update.sessionUpdate;
    if (kind === 'plan') this.nativePlanActive = true;
    if (kind === 'camellia_background_turn') {
      if (this.dead || this.compaction) return;
      if (update.state === 'started' && !this.cancelled) {
        const operation = { id: update.turnId, adopted: !this.running };
        operation.done = new Promise(resolve => { operation.resolve = resolve; });
        this.backgroundTurn = operation;
        if (!operation.adopted) return;
        this.running = true;
        this.text = ''; this.hasReplyText = false; this.tools.clear();
        this.replayEvents = []; this.blockIndex = 0; this.activeBlock = null;
        this.startedAt = Date.now();
        operation.meterReady = this.usageMeter?.begin(this.sessionId, () => this.running && !this.dead);
        this.emit({ type: 'gui:background-turn', session_id: this.sessionId,
          ...(Number.isSafeInteger(this.subagentUserSeq) ? { originUserSeq: this.subagentUserSeq } : {}) });
        this.emitStream({ type: 'message_start' });
      } else if (update.state === 'ended' && this.backgroundTurn?.id === update.turnId) {
        const operation = this.backgroundTurn;
        this.backgroundTurn = null;
        operation.resolve();
        if (!operation.adopted) return;
        const stopped = this.cancelled || update.stopReason === 'cancelled';
        const failed = !stopped && update.stopReason !== 'end_turn';
        const finish = () => this.finish({ subtype: stopped ? 'stopped' : failed ? 'error' : 'success', is_error: failed,
          ...(failed ? { result: update.error || 'Kimi background response failed: ' + update.stopReason } : {}) });
        if (operation.meterReady) Promise.resolve(operation.meterReady).then(finish, error => {
          this.log(this.name + ': background usage initialization failed: ' + error.message); finish();
        });
        else finish();
      }
      return;
    }
    if (kind === 'camellia_subagent') {
      if (!this.compaction && update.task) this.subagents.native(update.task.id, { ...update.task, canReply: false,
        canStop: this.spec.nativeChildControl === true && update.task.canStop === true });
      return;
    }
    const child = update._meta?.camelliaSubagentId && this.children.get(this.subagents.resolve(update._meta.camelliaSubagentId));
    if (child && ['tool_call', 'tool_call_update'].includes(kind)) {
      const detail = toolContent(update.content) || update.title || '';
      this.subagents.update(child.id, { progress: detail, history: [...(child.history || []), { type: kind, text: detail }] });
      return;
    }
    if (kind === 'camellia_usage') {
      this.usageMeter?.antigravityStep(update.stepId, update.usage);
      const lastCallUsage = normalize(update.usage);
      if (lastCallUsage) this.emit({ type: 'gui:usage', usage: {}, lastCallUsage });
      return;
    }
    if (kind === 'usage_update' && (update._meta?.camelliaStats || update._meta?.camelliaUsage)) {
      const stats = normalizeStats(update._meta.camelliaStats);
      const stepUsage = normalize(update._meta.camelliaUsage);
      if (stats || stepUsage) {
        this.composerStatsUpdated = true;
        this.emit({ type: 'gui:usage', usage: {
          ...(stats ? { session_stats: stats } : {}),
        }, ...(stepUsage ? { stepUsage, nativeStep: update._meta.camelliaStep || {} } : {}) });
      }
      return;
    }
    if (kind === 'usage_update') {
      // Standard ACP used/size describes the current context alone. It is
      // never a provider bill, including when the server supplies no bill.
      if (!this.compaction && Number.isFinite(update.used) && update.used >= 0 && Number.isFinite(update.size) && update.size > 0)
        this.emit({ type: 'gui:usage', usage: { input_tokens: update.used, context_window: update.size } });
      return;
    }
    if (kind === 'available_commands_update') { this.availableCommands = update.availableCommands; return; }
    if (kind === 'camellia_background_task') {
      this.observeBackgroundTask(update);
      this.publishBackgroundTasks();
      return;
    }
    if (this.compaction) {
      if (kind === 'agent_message_chunk' && update.content?.type === 'text') {
        const text = update.content.text, state = kimiCompactionState(text);
        if (state === 'completed') {
          this.compaction.completed = true;
          if (this.compaction.accepted) this.settleCompaction();
        } else if (state === 'cancelled' || text.startsWith('Compaction is blocked by the current turn;')) this.settleCompaction(new Error(text));
      }
      return;
    }
    if (this.spec.modeEngine === 'kimi' && kind === 'agent_message_chunk' && update.content?.type === 'text') {
      const state = kimiCompactionState(update.content.text);
      if (state) { this.emit({ type: 'gui:compaction', state }); return; }
    }
    if (kind === 'camellia_compaction') { this.emit({ type: 'gui:compaction', state: update.state }); return; }
    if (kind === 'camellia_progress' && update.content?.type === 'text') {
      const text = update.content.text;
      if (!text) return;
      if (this.activeBlock?.type !== 'progress') {
        this.endBlock();
        this.activeBlock = { type: 'progress', index: this.blockIndex++ };
        this.emitStream({ type: 'content_block_start', index: this.activeBlock.index,
          content_block: { type: 'text', phase: 'commentary' } });
      }
      this.emitStream({ type: 'content_block_delta', index: this.activeBlock.index,
        delta: { type: 'text_delta', text } });
      return;
    }
    if (kind === 'agent_message_chunk' && update._meta?.camelliaQueuedPrompt) {
      this.endBlock();
      this.emit({ type: 'gui:prompt-queue', state: 'queued' });
      return;
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      if (update.content.type !== 'text') return;
      const text = update.content.text;
      if (this.promptOutput) this.promptOutput.chars += text.length;
      const type = kind === 'agent_message_chunk' ? 'text' : 'thinking';
      const startsBlock = this.activeBlock?.type !== type;
      if (type === 'text') {
        // ACP messages are streamed as chunks, but separate agent text blocks
        // can also arrive without their original separator. Preserve the block
        // boundary in the accumulated result without breaking token streaming.
        if (startsBlock && this.text && !text.startsWith('\n'))
          this.text += this.text.endsWith('\n') ? '\n' : '\n\n';
        this.text += text;
        if (text.trim()) this.hasReplyText = true;
      }
      if (startsBlock) {
        this.endBlock();
        this.activeBlock = { type, index: this.blockIndex++ };
        this.emitStream({ type: 'content_block_start', index: this.activeBlock.index, content_block: { type } });
      }
      this.emitStream({ type: 'content_block_delta', index: this.activeBlock.index,
        delta: type === 'text' ? { type: 'text_delta', text } : { type: 'thinking_delta', thinking: text } });
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (this.promptOutput) {
        this.promptOutput.tool = true;
        if (['completed', 'failed'].includes(update.status)) this.promptOutput = { chars: 0, tool: false };
      }
      this.endBlock();
      const tool = this.tools.get(update.toolCallId) || { type: 'gui:tool', id: update.toolCallId };
      if (update.title != null) tool.name = update.title;
      if (update.rawInput != null) tool.input = update.rawInput;
      if (update.content != null) tool.output = toolContent(update.content);
      if (update.status != null) tool.status = update.status;
      if (update.permissionBlocked === true) tool.permissionBlocked = true;
      tool.is_error = tool.status === 'failed' || (tool.status === 'completed' && failedToolResult(tool.name, tool.output || ''));
      if (tool.is_error) tool.status = 'failed';
      this.tools.set(tool.id, tool);
      if (!this.spec.nativeSubagentEvents) this.subagents.observe(tool, update);
      this.emit({ ...tool });
    } else if (kind === 'config_option_update') this.emit({ type: 'gui:config', options: update.configOptions });
    else if (kind === 'plan') this.emit({ type: 'gui:plan', source: 'acp', entries: update.entries });
  }

  async readBackgroundTasks(ids, signal) {
    if (this.spec.modeEngine !== 'kimi' || !this.spec.nativeBackgroundTasks || this.dead || !this.sessionId)
      throw new Error('Native background task status is unavailable');
    const rows = [];
    for (let start = 0; start < ids.length; start += 100) {
      if (signal?.aborted) throw new Error('Native background task refresh cancelled');
      const result = await this.request('session/camellia_read_background', { sessionId: this.sessionId, taskIds: ids.slice(start, start + 100) }, 10000);
      if (signal?.aborted) throw new Error('Native background task refresh cancelled');
      if (!Array.isArray(result?.tasks)) throw new Error('Invalid native background task snapshot');
      rows.push(...result.tasks.map(task => ({ ...task, status: nativeStatus(task.status) || 'unknown' })));
    }
    return rows;
  }

  observeBackgroundTask(update) {
    const task = update.task;
    if (this.dead || !task || typeof task.id !== 'string' || !task.id) return;
    const status = nativeStatus(task.status) || (['unknown', 'unavailable'].includes(task.status) ? task.status : task.status ? 'unknown' : 'running');
    if (update.terminated || ['completed', 'failed', 'stopped', 'unavailable'].includes(status)) this.backgroundTasks.delete(task.id);
    else this.backgroundTasks.set(task.id, { id: task.id, description: String(task.description || '').slice(0, 500),
      kind: String(task.kind || ''), status, canStop: this.spec.nativeBackgroundTasks === true });
  }

  publishBackgroundTasks() {
    this.emit({ type: 'gui:background-work', tasks: [...this.backgroundTasks.values()] });
    this.backgroundMonitor.changed();
  }

  answerPermission(requestId, allow, input, _message, optionId) {
    const request = this.permissions.get(requestId);
    if (!request || this.dead) return false;
    const options = request.params.options;
    const chosen = optionId ? options.find(o => o.optionId === optionId) : options.find(o => o.kind === (allow ? 'allow_once' : 'reject_once'));
    if (optionId && !chosen) return false;
    this.write({ id: request.id, result: { outcome: chosen ? { outcome: 'selected', optionId: chosen.optionId } : { outcome: 'cancelled' },
      ...(request.params.questions?.length ? { input: allow ? input || {} : {} } : {}) } });
    this.permissions.delete(requestId);
    if (request.subagentId) {
      const task = this.children.get(request.subagentId);
      const approvals = (task?.approvals || []).filter(row => row.requestId !== requestId);
      this.subagents.update(request.subagentId, { approvals, status: approvals.length ? 'waiting' : 'running' });
    }
    this.replayEvents = this.replayEvents.filter(event => event.type !== 'gui:permission' || event.requestId !== requestId);
    return true;
  }

  async controlChild(id, { operation, approvalId, response, expectedTurnId }) {
    const task = this.children.get(id);
    if (!task || this.dead) throw new Error('This subtask is no longer connected');
    if (operation === 'approve') {
      if (this.permissions.get(approvalId)?.subagentId !== id || !this.answerPermission(approvalId, response.allow, response.input, undefined, response.optionId))
        throw new Error('The subtask request changed');
      return;
    }
    if (task.turnId !== expectedTurnId) throw new Error('The subtask changed; refresh before responding');
    if (operation !== 'stop' || !task.canStop || !this.spec.nativeChildControl) throw new Error('This subtask does not support that action');
    await this.request('session/camellia_subagent_cancel', { sessionId: this.sessionId, taskId: this.subagents.nativeId(id), turnId: expectedTurnId });
  }

  finish(result) {
    const approvals = [...this.permissions].filter(([, request]) => request.subagentId);
    super.finish(result);
    if (!this.dead) for (const [id, request] of approvals) this.permissions.set(id, request);
  }

  interrupt() {
    if (!this.running || this.dead) return;
    this.cancelled = true;
    if (this.compaction) { this.kill(); return; }
    for (const id of this.permissions.keys()) this.answerPermission(id, false);
    if (this.sessionId) this.write({ method: 'session/cancel', params: { sessionId: this.sessionId } });
    // A stuck tool must not leave the stop button spinning forever.
    this.cancelTimer = setTimeout(() => this.kill(), 8000);
  }

  close(error) {
    this.backgroundMonitor.stop();
    this.backgroundTurn?.resolve(); this.backgroundTurn = null;
    this.settleCompaction(error);
    if (this.backgroundTasks.size) {
      this.backgroundTasks.clear();
      this.emit({ type: 'gui:background-work', tasks: [] });
    }
    this.dead = true;
    this.subagents.disconnect();
    this.childHistory?.stop();
    clearTimeout(this.cancelTimer);
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.permissions.clear();
    this.lines?.destroy();
  }

  kill() {
    this.close(new Error(`${this.name} process stopped`));
    // A failed spawn has no PID. Never signal its native handle: PID zero
    // targets the calling process group on Unix.
    if (Number.isInteger(this.proc?.pid) && this.proc.pid > 0) this.proc.kill();
  }

  async shutdown() {
    if (!this.dead && this.sessionId) {
      if (this.running) this.interrupt();
      try { await this.request('session/close', { sessionId: this.sessionId }, 5000); }
      catch (error) { this.log(this.name + ': close failed: ' + error.message); }
    }
    this.kill();
    await Promise.resolve();
    await this.usageMeter?.flush();
  }
}

function toolContent(content) {
  return (content || []).map(part => {
    if (part.type === 'content' && part.content.type === 'text') return part.content.text;
    if (part.type === 'diff') return part.path + '\n' + (part.newText || '');
    return '';
  }).filter(Boolean).join('\n');
}

module.exports = { AcpSession };
