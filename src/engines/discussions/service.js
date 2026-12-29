'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { DiscussionManager } = require('./manager');
const { DiscussionScheduler } = require('./scheduler');
const { evaluateCapability, bindingFingerprint } = require('./capabilities');
const { prepareTextInput } = require('./context');
const { validateReply } = require('./schema');
const { DiscussionAssets } = require('./assets');
const { resolveArtifacts } = require('../../main/turn-artifacts');
const { isVisible: subscriptionModelVisible } = require('../../shared/subscription-models');
const { UNKNOWN_CONTEXT_BUDGET } = require('../../api/context-capacity');
const { VerificationHub } = require('./verification-hub');
const { DiscussionSummaryService } = require('./summary-service');
const { readJson, writeJson } = require('../../shared/json-store');
const {
  OPEN: OPEN_DELIVERY,
  blockedDelivery,
  allowedActions,
  recoveryState,
  recoverySession,
} = require('./delivery-policy');

const { ENGINES: SUPPORTED_ENGINES, apiProviderRef } = require('./catalog');
const ENGINES = new Set(SUPPORTED_ENGINES);
const OPEN = OPEN_DELIVERY;
function input(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid discussion request');
  return value;
}
function cancelledError() {
  return Object.assign(new Error('Discussion cancelled'), { name: 'AbortError' });
}

class DiscussionService {
  constructor({ dataDir, registry, production, getCatalog = () => [], hiddenSubscriptionModels = () => ({}), onEvent = () => {}, onError = () => {}, assertAvailable = () => {}, manager, adapters, platform = process.platform }) {
    this.onError = onError;
    this.platform = platform; this.getCatalog = getCatalog; this.hiddenSubscriptionModels = hiddenSubscriptionModels; this.onEvent = onEvent; this.assertAvailable = assertAvailable;
    this.root = path.join(dataDir, 'discussions');
    this.assets = new DiscussionAssets(this.root);
    this.templateFile = path.join(dataDir, 'discussion-templates.json');
    try { this.templates = new Map((readJson(this.templateFile, []) || []).map(template => [template.title, template])); }
    catch { this.templates = new Map(); }
    this.manager = manager || new DiscussionManager({ dir: this.root, onError });
    this.registry = registry; this.production = production; this.adapters = adapters || {};
    this.memberChecks = new Map();
    this.verificationErrors = new Map();
    this.pendingCommands = new Set();
    this.pendingByParticipant = new Map();
    this.hub = production ? new VerificationHub({
      verify: binding => this.production.verify(binding),
      cancel: key => this.production.cancel?.(key),
      onError,
    }) : null;
    this.scheduler = new DiscussionScheduler({ manager: this.manager, registry, adapters: this.adapters,
      production,
      summary: this.summary = new DiscussionSummaryService({ manager: this.manager, root: this.root,
        adapters: this.adapters, registry, onError, onEvent: event => this.publish(event.discussionId, event) }),
      deferUnavailable: (id, _delivery, participant) => {
        const check = this.memberChecks.get(participant?.id);
        if (check?.id === id && !check.cancelled) return true;
        // A send verifies members before committing. Between that check and
        // the enqueue the binding may become invalid; the delivery must then
        // fail visibly rather than wait for a check that will never exist.
        return this.pendingFor(id).some(op => op.membersById.has(participant?.id));
      },
      prepareInput: (state, delivery, signal, capability) => {
        const plan = prepareTextInput(state, delivery, signal, capability, { summaryStore: this.summary.store });
        if (plan.attachments?.length) this.assets.resolve(state.id, plan.attachments, 256);
        return plan;
      }, onError, onEvent: event => this.publish(event.discussionId, event) });
    this.scheduler.pending = id => this.pendingFor(id).length;
    this.manager.recover();
  }
  operation(groupId, { participantIds = [], members = [], kind = 'command', deliveryId = null, authorize = null } = {}) {
    const op = {
      groupId,
      kind,
      deliveryId,
      authorize,
      participantIds: participantIds.slice(),
      members: members.slice(),
      membersById: new Map(members.map(member => [member.id, member])),
      cancelled: false,
      finished: false,
      checks: new Set(),
      phase: 'pending',
    };
    op.controller = new AbortController();
    op.abortSignal = op.controller.signal;
    op.abort = () => {
      if (op.cancelled) return;
      op.cancelled = true;
      op.controller.abort();
      for (const check of op.checks) check.cancel();
      op.checks.clear();
    };
    op.checkCancelled = () => op.cancelled;
    op.settle = () => {
      if (op.finished) return;
      op.finished = true;
      this.pendingCommands.delete(op);
      if (op.participantIds) {
        for (const participantId of op.participantIds) {
          const entries = this.pendingByParticipant.get(participantId);
          if (!entries) continue;
          entries.delete(op);
          if (!entries.size) this.pendingByParticipant.delete(participantId);
        }
      }
    };
    this.pendingCommands.add(op);
    for (const participantId of op.participantIds) {
      if (!this.pendingByParticipant.has(participantId)) this.pendingByParticipant.set(participantId, new Set());
      this.pendingByParticipant.get(participantId).add(op);
    }
    return op;
  }
  pendingFor(id, participantId = null) {
    const values = participantId
      ? [...(this.pendingByParticipant.get(participantId) || [])]
      : [...this.pendingCommands];
    return values.filter(op => op.groupId === id);
  }
  abortOperations(id, predicate) {
    const values = id === null ? [...this.pendingCommands] : this.pendingFor(id);
    for (const op of values) if (predicate(op)) op.abort();
  }
  bindCheck(op, check) {
    if (op) {
      if (op.cancelled) { check?.cancel(); return; }
      op.checks.add(check);
    }
  }
  subscribeVerification(op, binding, signal = null) {
    if (!this.production) throw new Error('This connection cannot be verified in this version.');
    if (!this.hub) this.hub = new VerificationHub({
      verify: value => this.production.verify(value),
      cancel: key => this.production.cancel?.(key),
      onError: this.onError,
    });
    if (typeof this.production.verify !== 'function') throw new Error('This connection cannot be verified in this version.');
    const subscription = this.hub.subscribe(binding, { signal });
    this.bindCheck(op, subscription);
    subscription.promise.finally(() => op?.checks?.delete(subscription)).catch(() => {});
    return subscription;
  }
  pendingGroupIds() {
    const ids = new Set();
    for (const op of this.pendingCommands) ids.add(op.groupId);
    return ids;
  }
  assertOperation(op, authorize) {
    if (op.cancelled) throw cancelledError();
    if (authorize) authorize();
  }
  async verifyBinding(binding, signal, op = null) {
    const subscription = this.subscribeVerification(op, binding, signal);
    if (!signal) return subscription.promise;
    if (signal.aborted) {
      subscription.cancel();
      throw cancelledError();
    }
    return subscription.promise;
  }
  publish(id, event = {}) {
    if (id) this.bumpEvent(id);
    let summary;
    try { summary = event.type === 'answer' || event.type === 'deleted' ? null : this.listEntry(this.manager.get(id)); }
    catch { /* The event itself still reaches the client. */ }
    try { this.onEvent({ ...event, eventSeq: this.eventSeq(id), ...(summary ? { summary } : {}),
      discussionId: id, type: event.type || 'changed' }); }
    catch { /* rendering cannot undo a committed write */ }
  }
  capability(binding) {
    const adapter = this.registry ? this.registry.get(binding.engine) : this.adapters[binding.engine];
    const value = evaluateCapability(binding, adapter?.runtime, adapter?.evidence?.(binding));
    return !value.available && this.production ? { ...value, detail: this.production.reason(binding),
      canVerify: this.production.canVerify(binding), supported: this.production.canVerify(binding),
      canInstall: this.production.canInstall?.(binding) === true } : value;
  }
  memberUsage(state, participant) {
    const completed = state.deliveries.filter(delivery => delivery.participantId === participant.id
      && delivery.status === 'completed');
    const sum = key => completed.reduce((total, delivery) => total + (Number(delivery.usage?.[key]) || 0), 0);
    const input = sum('input_tokens'), cacheRead = sum('cache_read_input_tokens'), cacheWrite = sum('cache_creation_input_tokens');
    const output = sum('output_tokens'), duration = sum('duration_ms');
    const latest = [...completed].reverse().find(delivery => delivery.usage?.context_window > 0
      && Number(delivery.usage.input_tokens || 0) + Number(delivery.usage.cache_read_input_tokens || 0)
        + Number(delivery.usage.cache_creation_input_tokens || 0) > 0);
    const contextUsed = latest ? Number(latest.usage.input_tokens || 0) + Number(latest.usage.cache_read_input_tokens || 0)
      + Number(latest.usage.cache_creation_input_tokens || 0) : 0;
    return { input, cacheRead, cacheWrite, output, durationMs: duration,
      total: input + output + cacheRead + cacheWrite,
      speed: output > 0 && duration > 0 ? output / (duration / 1000) : 0,
      ...(contextUsed ? { contextUsed, contextWindow: Number(latest.usage.context_window) || participant.contextWindow || 0 } : {}) };
  }
  templateView(template) {
    return {
      title: template.title,
      mode: template.mode,
      members: (template.members || []).map(member => ({
        name: member.name, engine: member.engine, connection: member.connection, model: member.model,
        thinking: member.thinking || '', contextWindow: member.contextWindow || 0,
        canDelegate: member.canDelegate === true, lead: member.lead === true,
      })),
    };
  }
  applyTemplate(payload) {
    const title = String(payload.title || '').trim();
    if (!title || title.length > 120) throw new Error('Enter a discussion title of at most 120 characters.');
    const template = (this.templates || new Map()).get(payload.template);
    if (!template) throw new Error('Discussion template not found.');
    const work = path.join(this.root, 'work', randomUUID()); fs.mkdirSync(work, { recursive: true });
    const created = this.manager.create({ title, cwd: work });
    try {
      for (const member of template.members) {
        const added = this.manager.addMember(created.id, { ...member, name: member.name });
        if (member.lead) this.manager.setLead(created.id, added.id);
      }
    } catch (error) {
      try { this.manager.remove(created.id); } catch { /* Preserve the original template failure. */ }
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* A retained work directory is harmless. */ }
      throw error;
    }
    this.publish(created.id);
    return { group: this.view(this.manager.get(created.id)), mode: template.mode || 'parallel' };
  }
  async catalog() {
    this.production?.refresh();
    const values = await this.getCatalog();
    const hidden = this.hiddenSubscriptionModels();
    return values.filter(row => ENGINES.has(row.binding?.engine) && ['api', 'subscription'].includes(row.binding.connection)
      && (row.binding.connection !== 'subscription' || subscriptionModelVisible(hidden, row.binding.engine, row.binding.model)))
      .map(row => ({ id: bindingFingerprint(row.binding), label: String(row.label || row.binding.model),
        providerId: String(row.providerId || ''), providerLabel: String(row.providerLabel || ''),
        accountLabel: String(row.accountLabel || ''), binding: { engine: row.binding.engine, connection: row.binding.connection,
          model: row.binding.model, accountRef: row.binding.accountRef ?? null, thinking: row.binding.thinking || '',
          contextWindow: row.binding.contextWindow || 0 }, capability: this.capability(row.binding) }));
  }
  view(state) {
    // The renderer needs public discussion state, not native IDs, directories,
    // generated input plans, account homes, launch credentials or ownership records.
    const participantById = new Map(state.participants.map(p => [p.id, p]));
    const requestById = new Map(state.requests.map(r => [r.id, r]));
    const deliveryById = new Map(state.deliveries.map(d => [d.id, d]));
    const serialUnresolved = new Map();
    // Blocked status is rendered for every delivery. The previous helper
    // rebuilt a delivery map for each serial row, which made long histories
    // quadratic. Build each request once, then answer each row in O(1).
    const unresolved = (request, delivery) => {
      if (!request || request.mode !== 'serial') return [];
      let states = serialUnresolved.get(request.id);
      if (!states) {
        states = new Map();
        const open = [];
        for (const id of request.deliveryIds) {
          const row = deliveryById.get(id);
          states.set(id, open.slice());
          // A failed, cancelled or interrupted predecessor remains unresolved
          // until the user retries or skips it. Do not drop it merely because
          // it is no longer OPEN; the successor must still show that blocker.
          if (row && !row.serialResolution && row.status !== 'completed') open.push(row);
        }
        serialUnresolved.set(request.id, states);
      }
      return states.get(delivery.id) || [];
    };
    const checks = [...this.memberChecks.values()].filter(row => row.id === state.id);
    const approvals = this.scheduler.permissions(state.id);
    const verifying = new Set(checks.map(row => row.participantId));
    const workspaceDelivery = [...this.scheduler.runs.values()].find(run => run.identity.discussionId === state.id
      && run.capability?.mode === 'native-tools'
      && this.manager.executionModes?.get(run.identity.deliveryId) === 'native-tools')?.identity.deliveryId || null;
    const recoveryWorkspace = state.participants.some(p => !p.removed && p.retiredSessions.some(s => s.recoveryRequired));
    const blocked = delivery => blockedDelivery(state, delivery, { verifying, approvals, requestById, deliveryById, unresolved,
      workspaceBusy: Boolean((workspaceDelivery && workspaceDelivery !== delivery.id) || recoveryWorkspace),
      workspaceDeliveryId: workspaceDelivery });
    return { id: state.id, title: state.title, pinned: Boolean(state.pinned), revision: state.revision, seq: state.seq, stopping: Boolean(state.stopPending),
      leadParticipantId: state.leadParticipantId || null,
      lastMessageAt: state.lastMessageAt || 0,
      eventSeq: this.eventSeq(state.id),
      cwd: state.cwd, permissionMode: state.permissionMode || 'ask', permissions: approvals,
      preparing: this.pendingFor(state.id).length > 0,
      verifying: checks.length > 0,
      participants: state.participants.map(p => ({ id: p.id, name: p.name, engine: p.engine, connection: p.connection,
        model: p.model, accountLabel: p.accountLabel || '', identityPrompt: p.identityPrompt || '', canDelegate: p.canDelegate === true,
        thinking: p.thinking, contextWindow: p.contextWindow, removed: p.removed,
        removalPending: Boolean(p.removalPending), recoveryRequired: p.retiredSessions.some(s => s.recoveryRequired),
        verifying: checks.some(row => row.participantId === p.id),
        verificationError: this.verificationErrors.get(p.id) || null,
        coveredThroughSeq: p.session.coveredThroughSeq, capability: this.capability(p),
        usage: this.memberUsage(state, p) })),
      messages: state.messages.map(m => ({ id: m.id, seq: m.seq, role: m.role, speakerId: m.speakerId,
        speakerName: m.speakerName, requestId: m.requestId, deliveryId: m.deliveryId, text: m.text,
        delegation: m.delegation || null, attachments: m.attachments || [] })),
      deliveries: state.deliveries.map(d => ({ id: d.id, participantId: d.participantId, requestId: d.requestId,
        status: d.status, phase: d.phase, partialText: d.partialText, reason: d.unavailableReason || d.failureReason,
        usage: d.usage,
        serialResolution: d.serialResolution, inputThroughSeq: d.inputThroughSeq, tools: d.tools || [],
        canDelegate: d.canDelegate === true,
        contextMode: d.contextMode || 'full', context: d.inputPlan?.context || null,
        blockedReason: blocked(d).reason, blockedBy: blocked(d).blockedBy,
        allowedActions: allowedActions(state, d, { verifying }),
        ...(() => {
          const recovery = recoveryState(state, d, participantById.get(d.participantId));
          return { recovery: recovery.recovery, recoveryRequired: recovery.recoveryRequired };
        })() })),
      requests: state.requests.map(r => ({ id: r.id, mode: r.mode, messageId: r.messageId, deliveryIds: r.deliveryIds,
        ...(r.debate ? { debate: true, debateRound: r.debateRound || 1 } : {}), ...(r.kind ? { kind: r.kind } : {}) })),
    };
  }
  eventSeq(id) {
    const key = 'discussion:' + id;
    if (!this.eventCounters) this.eventCounters = new Map();
    return this.eventCounters.get(key) || 0;
  }
  bumpEvent(id) {
    if (!this.eventCounters) this.eventCounters = new Map();
    const key = 'discussion:' + id;
    const value = (this.eventCounters.get(key) || 0) + 1;
    this.eventCounters.set(key, value);
    return value;
  }
  listEntry(state) {
    return { id: state.id, title: state.title, pinned: Boolean(state.pinned), revision: state.revision, seq: state.seq,
      lastMessageAt: state.lastMessageAt || 0, members: state.participants.filter(p => !p.removed).length,
      active: this.busy(state.id, state), preview: (state.messages.at(-1)?.text || '').slice(0, 120) };
  }
  list() {
    return this.manager.list().map(state => this.listEntry(state))
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastMessageAt - a.lastMessageAt || a.id.localeCompare(b.id));
  }
  busy(id, state = this.manager.get(id)) {
    // Admission runs synchronously before any catalog await. Treat that short
    // window as work so a click on Stop is not rejected as "nothing active".
    return this.pendingFor(id).length > 0 || state.stopPending || state.deliveries.some(d => OPEN.has(d.status))
      || this.summary.busy(id)
      || [...this.memberChecks.values()].some(row => row.id === id)
      || [...this.scheduler.runs.values()].some(run => run.identity.discussionId === id)
      || state.participants.some(p => this.production?.checks.has(bindingFingerprint(p)) || p.retiredSessions.some(s => s.recoveryRequired));
  }
  async abortPending(id) {
    this.abortOperations(id, op => op.kind === 'send' || op.kind === 'retry');
  }
  upgradeApiMember(id, member, catalog) {
    if (member.connection !== 'api' || member.removed || member.removalPending) return member;
    const accountRef = apiProviderRef(member.accountRef);
    if (!accountRef || accountRef === member.accountRef) return member;
    const row = catalog.find(row => row.binding.accountRef === accountRef
      && ['engine', 'connection', 'model', 'thinking'].every(key => (row.binding[key] ?? '') === (member[key] ?? '')));
    if (!row) return member;
    // Older beta members pinned an individual key. Preserve their provider,
    // model, route and public history; rebuild native context under the new
    // provider binding through the existing configuration-change lifecycle.
    return this.manager.configureMember(id, member.id, { accountRef, accountLabel: row.accountLabel,
      contextWindow: member.contextWindow || row.binding.contextWindow });
  }
  async resolveMembers(id, participantIds, cancelled = () => false) {
    const assertSelectedAvailable = () => {
      for (const member of this.manager.get(id).participants.filter(p => participantIds.includes(p.id) && !p.removed)) this.assertAvailable(member.engine);
    };
    assertSelectedAvailable();
    const readMember = participantId => {
      const member = this.manager.get(id).participants.find(p => p.id === participantId && !p.removed);
      if (!member) throw new Error('Member not found');
      this.manager.checkAdmission(id, member.id);
      if (member.removalPending || member.retiredSessions.some(s => s.recoveryRequired)) throw new Error('Member requires native activity recovery');
      return member;
    };
    const selected = participantIds.map(readMember);
    this.production?.refresh();
    if (!this.production || !participantIds.length) return selected;
    if (selected.every(member => member.contextWindow && member.contextWindow !== UNKNOWN_CONTEXT_BUDGET
      && !(member.connection === 'api' && apiProviderRef(member.accountRef) && apiProviderRef(member.accountRef) !== member.accountRef)
      && this.capability(member).available)) return selected;
    const catalog = await this.getCatalog();
    if (cancelled()) throw cancelledError();
    const members = participantIds.map(participantId => {
      if (cancelled()) throw cancelledError();
      let member = readMember(participantId);
      member = this.upgradeApiMember(id, member, catalog);
      // Refresh legacy missing/default budgets from this exact binding's
      // current metadata. Preserve explicitly selected non-default limits.
      if (!member.contextWindow || member.contextWindow === UNKNOWN_CONTEXT_BUDGET) {
        const row = catalog.find(row => ['engine', 'connection', 'model', 'accountRef', 'thinking']
          .every(key => (row.binding[key] ?? '') === (member[key] ?? '')) && row.binding.contextWindow > 0);
        if (row && row.binding.contextWindow !== member.contextWindow)
          member = this.manager.configureMember(id, member.id, { contextWindow: row.binding.contextWindow });
      }
      const capability = this.capability(member);
      if (!capability.available && !capability.canVerify) throw new Error(capability.detail || 'This connection cannot be verified in this version.');
      if (!member.contextWindow) throw new Error('Set a context window for this model before sending.');
      return member;
    });
    assertSelectedAvailable();
    return members;
  }
  async prepareMembers(id, participantIds, dispatch, cancelled = () => false, operation = null) {
    const stopped = () => operation?.cancelled === true || cancelled();
    // A retry/send operation can be revoked while it waits on the catalog.
    // Check authorization before starting any billable online verification so
    // a revoked command never spends model quota.
    this.assertOperation(operation, operation?.authorize);
    const members = await this.resolveMembers(id, participantIds, stopped);
    if (stopped()) throw cancelledError();
    if (this.production && participantIds.length) {
      for (const member of members) {
        if (stopped()) throw cancelledError();
        if (!this.capability(member).available) {
          // The catalog lookup above may have taken long enough for remote
          // access to be revoked. Recheck before the online probe and after it.
          this.assertOperation(operation, operation?.authorize);
          const check = this.verifyBinding(member, operation?.abortSignal || null, operation);
          if (stopped()) { check.catch(() => {}); throw cancelledError(); }
          await check;
          this.assertOperation(operation, operation?.authorize);
        }
        if (stopped()) throw cancelledError();
      }
      for (const member of this.manager.get(id).participants.filter(p => participantIds.includes(p.id) && !p.removed)) {
        this.assertAvailable(member.engine);
      }
    }
    if (stopped()) throw cancelledError();
    return dispatch();
  }
  verifyMember(id, participantId) {
    const current = this.memberChecks.get(participantId);
    if (current?.id === id) return current.promise;
    this.verificationErrors.delete(participantId);
    const entry = { id, participantId, cancelled: false };
    const operation = this.operation(id, { participantIds: [participantId], members: [{ id }], kind: 'verification' });
    entry.operation = operation;
    const promise = this.prepareMembers(id, [participantId], () => {}, () => entry.cancelled, operation).catch(error => {
      let member;
      try { member = this.manager.get(id).participants.find(p => p.id === participantId); } catch { /* removed group */ }
      if (!entry.cancelled && member && !member.removed) this.verificationErrors.set(participantId, String(error.message || error));
      throw error;
    }).finally(() => {
      operation.settle();
      if (this.memberChecks.get(participantId) === entry) this.memberChecks.delete(participantId);
      try { this.publish(id); } catch { /* a deleted group still needs its check drained */ }
      try { this.scheduler.pump(id); } catch (error) { this.onError(error); }
    });
    entry.promise = promise;
    entry.operation = operation;
    this.memberChecks.set(participantId, entry);
    this.publish(id);
    return promise;
  }
  startMemberCheck(id, participantId) {
    const current = this.memberChecks.get(participantId);
    if (current?.id === id) return current.promise;
    return this.verifyMember(id, participantId).catch(() => {});
  }
  cancelMemberCheck(id, participantId) {
    const check = this.memberChecks.get(participantId);
    this.abortOperations(id, op => op.kind === 'verification' && op.participantIds.includes(participantId));
    if (check?.id === id) { check.cancelled = true; check.operation?.abort(); }
    // The verification hub owns shared-check lifetime. Canceling one waiter
    // must not directly abort a check another participant still subscribes to.
  }
  cancelUnusedMemberCheck(id, participantId) {
    let state;
    try { state = this.manager.get(id); } catch { return; }
    if (state.deliveries.some(d => d.participantId === participantId && OPEN.has(d.status))) return;
    this.cancelMemberCheck(id, participantId);
  }
  async call(action, payload = {}, { authorize = () => {} } = {}) {
    input(payload);
    authorize();
    if (!['win32', 'darwin'].includes(this.platform)) throw new Error('Agent discussions are currently available on Windows and macOS desktop.');
    if (action === 'catalog') return { bindings: await this.catalog(), runtimes: this.production?.runtimeAvailability?.() || [] };
    if (action === 'cancel-verification') {
      // The picker is a subscriber of the same hub as group checks. Canceling
      // it must detach only this waiter; an unrelated group may still need the
      // underlying online check.
      this.pickerChecks?.get(payload.bindingId)?.cancel();
      // The picker can also share a verification started by a group send.
      // Detaching here must not call production.cancel, which would abort the
      // underlying check while another subscriber still needs it.
      await this.hub?.drain(payload.bindingId);
      return {};
    }
    if (action === 'verify-binding') {
      if (!this.production) throw new Error('This connection cannot be verified in this version.');
      const key = payload.bindingId;
      const prior = this.pickerChecks?.get(key);
      if (prior) return prior.promise;
      const controller = new AbortController();
      const operation = this.operation(null, { kind: 'picker' });
      const promise = (async () => {
        const row = (await this.catalog()).find(row => row.id === key);
        this.assertOperation(operation);
        if (!row) throw new Error('This model or account is no longer available. Refresh the member list.');
        this.assertAvailable(row.binding.engine);
        await this.verifyBinding(row.binding, controller.signal, operation);
        this.assertOperation(operation);
        this.publish(null);
        return { bindings: await this.catalog() };
      })().finally(() => {
        operation.settle();
        this.pickerChecks?.delete(key);
      });
      this.pickerChecks ||= new Map();
      this.pickerChecks.set(key, { promise, cancel: () => { operation.abort(); controller.abort(); } });
      return promise;
    }
    if (action === 'list') return { groups: this.list() };
    if (action === 'create') {
      const title = String(payload.title || '').trim() || 'Agent discussion';
      if (title.length > 120) throw new Error('Use a discussion title of at most 120 characters.');
      const work = path.join(this.root, 'work', randomUUID()); fs.mkdirSync(work, { recursive: true });
      const state = this.manager.create({ title, cwd: work });
      this.publish(state.id); return { group: this.view(state) };
    }
    if (action === 'templates') return { templates: [...(this.templates || new Map()).values()].map(template => this.templateView(template)) };
    if (action === 'apply-template') return this.applyTemplate(payload);
    const state = this.manager.get(payload.id);
    if (action === 'save-template') {
      const title = String(payload.title || '').trim();
      if (!title || title.length > 120) throw new Error('Enter a template name of at most 120 characters.');
      const template = {
        title,
        mode: ['parallel', 'serial', 'debate'].includes(payload.mode) ? payload.mode : 'parallel',
        members: state.participants.filter(p => !p.removed).map(p => ({
          name: p.name, engine: p.engine, connection: p.connection, model: p.model,
          accountRef: p.accountRef ?? null, thinking: p.thinking || '', contextWindow: p.contextWindow || 0,
          identityPrompt: p.identityPrompt || '', canDelegate: p.canDelegate === true,
          lead: state.leadParticipantId === p.id,
        })),
      };
      this.templates ||= new Map();
      this.templates.set(template.title, template);
      writeJson(this.templateFile, [...this.templates.values()]);
      return { templates: [...this.templates.values()].map(row => this.templateView(row)) };
    }
    if (action === 'import-attachments') return { attachments: this.assets.import(state.id, payload.paths) };
    if (action === 'artifacts') {
      const delivery = state.deliveries.find(d => d.id === payload.deliveryId);
      const message = state.messages.find(m => m.deliveryId === delivery?.id);
      if (!delivery || delivery.status !== 'completed') return { files: [] };
      return { files: resolveArtifacts({ text: message?.text || '', cwd: state.cwd,
        paths: (delivery.tools || []).filter(t => t.status === 'completed' && /write|edit|create|save|output|export|patch/i.test(t.name))
          .flatMap(t => [t.input?.file_path, t.input?.TargetFile, t.input?.path, t.input?.output_path].filter(p => typeof p === 'string')),
        explicitPaths: (delivery.tools || []).map(t => t.artifact?.path).filter(Boolean) }) };
    }
    if (action === 'load') {
      if (!payload.refresh) this.production?.refresh();
      if (!this.busy(state.id, state) && state.participants.some(p => p.connection === 'api' && apiProviderRef(p.accountRef) && apiProviderRef(p.accountRef) !== p.accountRef)) {
        const catalog = await this.getCatalog(), current = this.manager.get(state.id);
        if (!this.busy(state.id, current)) for (const member of current.participants) this.upgradeApiMember(state.id, member, catalog);
      }
      const current = this.manager.get(state.id);
      return { group: this.view(current), summary: this.listEntry(current) };
    }
    if (action === 'delete') {
      if (this.busy(state.id, state)) throw new Error('Stop all replies before deleting this discussion.');
      this.manager.remove(state.id);
      for (const member of state.participants) this.verificationErrors.delete(member.id);
      try { this.assets.remove(state.id); } catch (error) { this.onError(error); }
      this.publish(state.id, { type: 'deleted' });
      return { deletedId: state.id, groups: this.list() };
    }
    if (action === 'verify-member') {
      const member = state.participants.find(p => p.id === payload.participantId && !p.removed);
      if (!member || !this.production) throw new Error('This connection cannot be verified in this version.');
      await this.verifyMember(state.id, member.id);
      this.publish(state.id); return { group: this.view(this.manager.get(state.id)), groups: this.list() };
    }
    if (action === 'cancel-member-verification') {
      this.cancelMemberCheck(state.id, payload.participantId);
      this.publish(state.id);
      return {};
    }
    if (action === 'permission-response') {
      this.scheduler.answerPermission(state.id, payload);
    } else if (action === 'set-permission') {
      if (this.busy(state.id, state)) throw new Error('Stop replies before changing permissions.');
      this.manager.setPermission(state.id, payload.permissionMode);
    } else if (action === 'rename') {
      if (typeof payload.title !== 'string' || !payload.title.trim()) throw new Error('Enter a discussion title.');
      this.manager.rename(state.id, payload.title);
    } else if (action === 'pin') {
      this.manager.setPinned(state.id, payload.pinned);
    } else if (action === 'set-delegation') {
      const member = state.participants.find(p => p.id === payload.participantId && !p.removed);
      if (!member) throw new Error('Member not found');
      if (payload.canDelegate === false && this.manager.get(state.id).leadParticipantId === member.id)
        throw new Error('Choose another group lead before disabling this member’s delegation.');
      this.manager.setDelegation(state.id, member.id, payload.canDelegate);
    } else if (action === 'set-lead') {
      const member = state.participants.find(p => p.id === payload.participantId && !p.removed);
      if (!member) throw new Error('Member not found');
      this.manager.setLead(state.id, member.id);
    } else if (action === 'set-identity') {
      const member = state.participants.find(p => p.id === payload.participantId && !p.removed);
      if (!member) throw new Error('Member not found');
      if (this.memberChecks.get(member.id)?.id === state.id
        || this.production?.checks.has(bindingFingerprint(member)))
        throw new Error('Wait for this member to finish replying or stop it before editing its identity.');
      this.manager.setIdentityPrompt(state.id, member.id, payload.identityPrompt);
    } else if (action === 'add-member') {
      if (state.participants.filter(p => !p.removed).length >= 4) throw new Error('A discussion can have at most 4 members.');
      const row = (await this.catalog()).find(b => b.id === payload.bindingId);
      authorize();
      if (!row) throw new Error('This model or account is no longer available. Refresh the member list.');
      this.assertAvailable(row.binding.engine);
      if (row.capability.supported === false) throw new Error(row.capability.detail);
      // Re-read after the asynchronous catalog lookup so concurrent additions
      // cannot both consume the last member slot.
      if (this.manager.get(state.id).participants.filter(p => !p.removed).length >= 4) throw new Error('A discussion can have at most 4 members.');
      const name = String(payload.name || row.binding.model).trim();
      if (payload.canDelegate !== undefined && typeof payload.canDelegate !== 'boolean') throw new Error('Invalid delegation setting');
      if (!name || name.length > 80) throw new Error('Use a member name between 1 and 80 characters.');
      const member = this.manager.addMember(state.id, { ...row.binding, accountLabel: row.accountLabel, name,
        identityPrompt: payload.identityPrompt, canDelegate: payload.canDelegate === true });
      const capability = this.capability(member);
      if (!capability.available && capability.canVerify) this.startMemberCheck(state.id, member.id);
    } else if (action === 'remove-member') {
      this.abortOperations(state.id, op => (op.kind === 'send' || op.kind === 'retry')
        && op.participantIds.includes(payload.participantId));
      this.cancelMemberCheck(state.id, payload.participantId);
      await this.scheduler.removeMember(state.id, payload.participantId);
      this.verificationErrors.delete(payload.participantId);
    } else if (action === 'send') {
      const attachments = this.assets.resolve(state.id, payload.attachments || []);
      if (typeof payload.text !== 'string') throw new Error('Enter a message.');
      if (!payload.text.trim() && attachments.length) payload = { ...payload, text: 'Please review and process these attachments.' };
      if (!payload.text.trim()) throw new Error('Enter a message.');
      validateReply(payload.text);
      if (typeof payload.requestId !== 'string' || !payload.requestId.trim() || Buffer.byteLength(JSON.stringify(payload.requestId)) > 1024) throw new Error('Invalid request ID');
      if (!Array.isArray(payload.participantIds) || new Set(payload.participantIds).size !== payload.participantIds.length
        || !['parallel', 'serial', 'debate'].includes(payload.mode || 'parallel')) throw new Error('Choose the members to mention.');
      if (payload.mode === 'debate' && payload.participantIds.length < 2) throw new Error('Cross-discussion needs at least two members.');
      if (payload.contextMode !== undefined && !['full', 'last_agent', 'custom', 'thread'].includes(payload.contextMode)) throw new Error('Invalid discussion context mode');
      const source = payload.replyToMessageId
        ? state.messages.find(m => m.id === payload.replyToMessageId && m.role === 'assistant') : null;
      if (payload.replyToMessageId && !source) throw new Error('Choose a completed member reply to continue from.');
      const quoted = source ? { sourceDeliveryId: source.deliveryId, sourceParticipantId: source.speakerId, replyToMessageId: source.id,
        contextMode: 'thread' }
        : payload.contextMode !== undefined ? { contextMode: payload.contextMode } : {};
      const operation = this.operation(state.id, { participantIds: payload.participantIds, kind: 'send', authorize });
      if (state.requests.some(r => r.id === payload.requestId)) {
        try {
          this.scheduler.enqueue(state.id, { requestId: payload.requestId, text: payload.text, participantIds: payload.participantIds,
            mode: payload.mode || 'parallel', attachments, ...quoted }, { pump: false });
        } finally { operation.settle(); }
      } else {
        try {
          const members = await this.resolveMembers(state.id, payload.participantIds, operation.checkCancelled);
          for (const member of members) operation.membersById.set(member.id, member);
          this.assertOperation(operation, authorize);
          const current = this.manager.get(state.id);
          if (current.stopPending || this.manager.isStopping(state.id)) throw new Error('Discussion is stopping');
          const historyAttachments = [...new Map([...current.messages.flatMap(m => m.attachments || []), ...attachments].map(a => [a.id, a])).values()];
          this.assets.resolve(state.id, historyAttachments, 256);
          if (historyAttachments.some(a => a.isImage)) for (const p of current.participants.filter(p => payload.participantIds.includes(p.id))) {
            const capability = this.capability(p);
            if (capability.available && capability.supportsImages !== true) throw new Error(p.name + ': This connection does not support image input.');
          }
          this.assertOperation(operation, authorize);
          // Commit the public message first. Verified members start immediately;
          // unverified members are checked in the background and resume from the
          // same queued delivery, so a slow check never holds up the group send.
          operation.phase = 'committing';
          this.scheduler.enqueue(state.id, { requestId: payload.requestId, text: payload.text, participantIds: payload.participantIds,
            mode: payload.mode || 'parallel', attachments, ...quoted }, { pump: false });
          // New deliveries may legitimately wait for a connection check. The
          // send itself has committed, so do not leave its own admission
          // operation in the pending set while those checks run.
          operation.settle();
          for (const member of members) {
            const capability = this.capability(member);
            if (!capability.available && capability.canVerify) this.startMemberCheck(state.id, member.id);
          }
          this.scheduler.pump(state.id);
        } finally {
          operation.settle();
        }
      }
    } else if (action === 'stop') {
      if (!payload.deliveryId && !payload.participantId) {
        // No delivery exists yet while a send is resolving members. Abort that
        // admission operation before the scheduler reports an empty group.
        await this.abortPending(state.id);
      }
      if (!payload.deliveryId || payload.participantId) {
        for (const check of [...this.memberChecks.values()]) {
          if (check.id === state.id && (!payload.participantId || check.participantId === payload.participantId))
            this.cancelMemberCheck(state.id, check.participantId);
        }
      }
      if (payload.deliveryId) {
        const delivery = state.deliveries.find(d => d.id === payload.deliveryId);
        this.abortOperations(state.id, op => op.kind === 'retry' && op.deliveryId === payload.deliveryId);
        await this.scheduler.stop(state.id, payload.deliveryId);
        if (delivery) this.cancelUnusedMemberCheck(state.id, delivery.participantId);
        if (delivery?.status === 'queued') this.cancelUnusedMemberCheck(state.id, delivery.participantId);
      }
      else {
        this.abortOperations(state.id, op => !payload.participantId || op.participantIds.includes(payload.participantId));
        const results = await this.scheduler.stopAll(state.id, payload.participantId || null);
        if (results.some(r => r.status === 'rejected')) throw new Error('Some activities have not confirmed stopping. Try Stop again.');
      }
    } else if (action === 'resolve-serial') {
      const delivery = state.deliveries.find(d => d.id === payload.deliveryId);
      if (!delivery) throw new Error('Delivery not found');
      // A repeated resolution is the same durable decision. Do not inspect
      // availability or authorization again before returning it, because a
      // binding may have changed after the first successful command.
      const resolved = this.manager.findResolution(state.id, delivery.id, payload.resolution, payload.actionId);
      if (resolved) {
        authorize();
        return { group: this.view(this.manager.get(state.id)), groups: this.list() };
      }
      const participant = state.participants.find(p => p.id === delivery.participantId);
      // The view hides skip when the member still needs native recovery. Enforce
      // the same rule transactionally so an older client cannot remove the only
      // route back to a safe state.
      if (payload.resolution === 'skip' && recoverySession(participant))
        throw new Error('Check and release the interrupted activity before skipping this member');
      // Recheck authorization and availability after any read-only decision
      // lookup. A revoked remote command must not reach a durable resolution.
      authorize();
      for (const member of state.participants.filter(p => !p.removed)) this.assertAvailable(member.engine);
      this.scheduler.resolveSerial(state.id, payload.deliveryId, payload.resolution, payload.actionId);
    } else if (action === 'recover-activity') {
      const member = state.participants.find(p => p.id === payload.participantId);
      if (!member) throw new Error('Member not found');
      authorize();
      await this.scheduler.recoverInterrupted(state.id, member.id);
    } else if (action === 'retry') {
      const delivery = state.deliveries.find(d => d.id === payload.deliveryId);
      if (!delivery || !['failed', 'cancelled', 'interrupted'].includes(delivery.status)) throw new Error('This response cannot be retried.');
      // A repeated action ID is a retry of the same intent, not permission to
      // verify again. Return the already committed retry before any catalog or
      // online check.
      const prior = this.manager.findRetry(state.id, delivery.id, payload.actionId);
      if (prior) return { group: this.view(this.manager.get(state.id)), groups: this.list() };
      const operation = this.operation(state.id, { participantIds: [delivery.participantId], kind: 'retry',
        deliveryId: delivery.id, authorize });
      try {
        await this.prepareMembers(state.id, [delivery.participantId], () => {
          this.assertOperation(operation, authorize);
          this.scheduler.retry(state.id, delivery.id, payload.actionId);
        }, operation.checkCancelled, operation);
      } finally {
        operation.settle();
      }
    } else throw Object.assign(new Error('Unknown discussion action'), { code: 'DISCUSSION_ACTION_UNSUPPORTED' });
    this.publish(state.id); return { group: this.view(this.manager.get(state.id)), groups: this.list() };
  }
  get active() { return this.scheduler.runs.size > 0 || this.memberChecks.size > 0
    || this.pendingCommands.size > 0 || this.summary.tasks.size > 0 || Boolean(this.production?.checks.size); }
  async shutdown() {
    this.abortOperations(null, () => true);
    const token = this.scheduler.suspend({ reason: 'app-exit' });
    for (const check of this.memberChecks.values()) check.cancelled = true;
    await this.hub?.shutdown();
    await this.production?.shutdown();
    await Promise.allSettled([...this.memberChecks.values()].map(check => check.promise));
    try { return await this.scheduler.drainSuspension(token); }
    finally { try { this.manager.store.close(); } catch (error) { this.manager.store.report(error); } }
  }
}

module.exports = { DiscussionService };
