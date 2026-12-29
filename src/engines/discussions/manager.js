'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DiscussionStore } = require('./store');
const { bindingFingerprint } = require('./capabilities');
const { apiProviderRef } = require('./catalog');
const { nativeStorage: validateStorage, sameStorage } = require('./native-storage');
const { validateReply, validateIdentityPrompt, replyDigest } = require('./schema');
const { validateAttachments } = require('./assets');
const { UNKNOWN_CONTEXT_BUDGET } = require('../../api/context-capacity');
const { offloadToolOutput } = require('./tool-artifacts');
const { UUID } = require('./schema');

const ENGINES = ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'];
const ACTIVE = new Set(['preparing', 'running', 'stopping']);
const OPEN = new Set(['queued', ...ACTIVE]);
const RETRYABLE = new Set(['failed', 'cancelled', 'interrupted']);
// Persisted v1 rows predate recovery classification. Derive it from the
// durable session/input order instead of storing a new delivery field, so an
// older Camellia build can still enumerate and read the same records.
function prelaunch(value, delivery) {
  if (delivery.status !== 'preparing' || delivery.inputPlan || delivery.nativeId !== undefined) return false;
  const participant = value.participants.find(row => row.id === delivery.participantId);
  return Boolean(participant && participant.session.nativeId === null
    && participant.session.coveredThroughSeq === 0 && participant.session.nativeOwnMessageIds.length === 0);
}
function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid ' + label);
  return value;
}
function profile(input) {
  if (!ENGINES.includes(input.engine) || !['api', 'subscription'].includes(input.connection)) throw new Error('Invalid member connection');
  if (!Number.isSafeInteger(input.contextWindow ?? 0) || (input.contextWindow ?? 0) < 0) throw new Error('Invalid context window');
  // Store references only; never persist arbitrary settings or credentials.
  return { engine: input.engine, connection: input.connection, model: required(input.model, 'model'),
    accountRef: input.accountRef == null ? null : required(input.accountRef, 'account reference'),
    thinking: String(input.thinking ?? ''), contextWindow: input.contextWindow ?? 0 };
}
function freshSession(generation = 1) {
  return { generation, runtimeId: randomUUID(), nativeId: null, coveredThroughSeq: 0, nativeOwnMessageIds: [], summaryRef: null };
}
function member(state, id) {
  const value = state.participants.find(entry => entry.id === id && !entry.removed);
  if (!value) throw new Error('Member not found');
  return value;
}
function availableMember(state, id) {
  const value = member(state, id);
  if (value.removalPending) throw new Error('Member is being removed');
  if (value.retiredSessions.some(s => s.recoveryRequired)) throw new Error('Member requires native activity recovery');
  return value;
}
function append(state, row) {
  const message = { ...row, id: randomUUID(), seq: ++state.seq, threadId: state.threadId };
  state.messages.push(message); return message;
}
function retire(participant, reason, recoveryRequired = false, summaryRef = null) {
  participant.retiredSessions.push({ ...participant.session, profile: profile(participant), reason, recoveryRequired });
  participant.session = freshSession(participant.session.generation + 1);
  participant.session.summaryRef = summaryRef;
}
function stopped(delivery, proof) {
  if (proof?.stopped !== true || proof.released !== true || proof.runtimeId !== delivery.runtimeId
    || proof.deliveryId !== delivery.id || proof.generation !== delivery.generation) {
    throw new Error('Stop and resource release are not confirmed');
  }
}
function finishTools(delivery) {
  for (const tool of delivery.tools || []) if (['pending', 'running'].includes(tool.status)) tool.status = 'interrupted';
}

// Owns discussion state and admission fences, never driver execution. Creating
// a member or queuing a request here cannot start inference.
class DiscussionManager {
  constructor(options) {
    this.store = options.store || new DiscussionStore(options);
    // Fail-closed admission while an intent cannot be written. These fences
    // supplement durable state; a disk failure must not admit replacement work.
    this.controls = new Map();
  }
  control(id) {
    if (!this.controls.has(id)) this.controls.set(id, { all: false, members: new Set(), deliveries: new Set() });
    return this.controls.get(id);
  }
  isStopping(id) { return this.controls.get(id)?.all === true; }
  checkAdmission(id, participantId, deliveryId) {
    const control = this.controls.get(id);
    if (control?.all) throw new Error('Discussion is stopping');
    if (control?.members.has(participantId)) throw new Error('Member is being removed');
    if (control?.deliveries.has(deliveryId)) throw new Error('Delivery is stopping');
  }
  create({ cwd, title = 'Agent discussion' }) {
    required(cwd, 'working directory');
    if (!path.isAbsolute(cwd)) throw new Error('Working directory must be absolute');
    return this.store.create({ version: 1, revision: 1, id: randomUUID(), threadId: randomUUID(), cwd,
      title: required(title, 'title'), seq: 0, participants: [], messages: [], deliveries: [], requests: [] });
  }
  get(id) { return this.store.read(id); }
  list() { return this.store.list(); }
  rename(id, title) {
    title = required(title, 'title').trim();
    if (title.length > 120) throw new Error('Use a discussion title of at most 120 characters.');
    this.store.update(id, state => { state.title = title; });
  }
  setPinned(id, pinned) {
    if (typeof pinned !== 'boolean') throw new Error('Invalid pinned state');
    this.store.update(id, state => { state.pinned = pinned; });
  }
  remove(id) {
    const state = this.get(id);
    if (this.isStopping(id) || state.stopPending || state.deliveries.some(d => OPEN.has(d.status))
      || state.participants.some(p => p.retiredSessions.some(s => s.recoveryRequired))) {
      throw new Error('Stop all replies before deleting this discussion.');
    }
    this.store.remove(id); this.controls.delete(id);
  }
  addMember(id, input) {
    const settings = profile(input);
    const identityPrompt = validateIdentityPrompt(input.identityPrompt ?? '');
    return this.store.update(id, state => {
      const participant = { id: randomUUID(), name: required(input.name, 'member name'), ...settings,
        ...(input.canDelegate === true ? { canDelegate: true } : {}),
        configVersion: 1, removed: false, identityPrompt, session: freshSession(), retiredSessions: [] };
      if (input.accountLabel) participant.accountLabel = String(input.accountLabel).slice(0, 200);
      state.participants.push(participant); return participant;
    }, { admission: true });
  }
  configureMember(id, participantId, input) {
    this.checkAdmission(id, participantId);
    return this.store.update(id, state => {
      const participant = availableMember(state, participantId);
      if (state.deliveries.some(d => d.participantId === participantId && OPEN.has(d.status))) throw new Error('Member has pending requests');
      const next = profile({ ...participant, ...input });
      if (JSON.stringify(profile(participant)) !== JSON.stringify(next)) retire(participant, 'configuration');
      Object.assign(participant, next, { name: required(input.name ?? participant.name, 'member name') });
      if (input.accountLabel !== undefined) participant.accountLabel = String(input.accountLabel).slice(0, 200);
      participant.configVersion++; return participant;
    }, { admission: true });
  }
  setDelegation(id, participantId, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Invalid delegation setting');
    return this.store.update(id, state => {
      const participant = availableMember(state, participantId);
      if (state.deliveries.some(d => d.participantId === participantId && OPEN.has(d.status)))
        throw new Error('Wait for this member to finish replying before changing delegation.');
      if (participant.canDelegate === enabled) return participant;
      participant.canDelegate = enabled; participant.configVersion++;
      return participant;
    });
  }
  setLead(id, participantId) {
    return this.store.update(id, state => {
      const participant = availableMember(state, participantId);
      if (!participant.canDelegate) throw new Error('Enable task delegation before choosing a group lead');
      if (state.deliveries.some(d => d.participantId === participantId && OPEN.has(d.status)))
        throw new Error('Wait for this member to finish replying before changing the group lead.');
      if (state.leadParticipantId === participantId) return participant;
      state.leadParticipantId = participantId;
      return participant;
    });
  }
  beginContinuation(id, participantId) {
    return this.store.update(id, state => {
      const participant = availableMember(state, participantId);
      if (state.deliveries.some(d => d.participantId === participantId && OPEN.has(d.status)))
        throw new Error('Wait for this member to finish replying before starting a continuation.');
      if (participant.session.nativeId !== null || participant.session.coveredThroughSeq > 0
        || participant.session.nativeOwnMessageIds.length > 0) retire(participant, 'configuration');
      return participant.session;
    }, { admission: true });
  }
  synthesis(id, sourceDeliveryId) {
    return this.store.update(id, state => {
      const source = state.deliveries.find(d => d.id === sourceDeliveryId && d.status === 'completed');
      const sourceRequest = state.requests.find(r => r.id === source?.requestId);
      if (!source || !sourceRequest) throw new Error('Discussion synthesis source is unavailable');
      if (sourceRequest.synthesisRequestId) {
        return state.requests.find(r => r.id === sourceRequest.synthesisRequestId) || null;
      }
      const participant = availableMember(state, source.participantId);
      if (participant.session.nativeId !== null || participant.session.coveredThroughSeq > 0
        || participant.session.nativeOwnMessageIds.length > 0) retire(participant, 'configuration');
      const requestId = randomUUID(), text = 'The delegated subtasks are complete. Return one integrated answer for the original request.';
      const fingerprint = JSON.stringify({ text, participantIds: [participant.id], mode: 'parallel' });
      const message = append(state, { role: 'user', speakerId: null, requestId, text });
      const request = { id: requestId, fingerprint, messageId: message.id, mode: 'parallel', deliveryIds: [],
        kind: 'synthesis', sourceDeliveryId: source.id, sourceParticipantId: participant.id };
      const delivery = { id: randomUUID(), requestId, participantId: participant.id, status: 'queued',
        inputThroughSeq: message.seq, generation: null, resultId: null };
      request.deliveryIds.push(delivery.id); state.deliveries.push(delivery);
      state.requests.push(request); sourceRequest.synthesisRequestId = request.id;
      return request;
    }, { admission: true });
  }
  roundup(id, requestId) {
    return this.store.update(id, state => {
      const source = state.requests.find(r => r.id === requestId && r.mode === 'parallel' && !r.kind);
      if (!source) throw new Error('Discussion roundup source is unavailable');
      if (source.roundupRequestId) {
        return state.requests.find(r => r.id === source.roundupRequestId) || null;
      }
      const lead = state.leadParticipantId
        ? state.participants.find(p => p.id === state.leadParticipantId && !p.removed && p.canDelegate === true)
        : state.participants.find(p => !p.removed && p.canDelegate === true);
      if (!lead) return null;
      const participants = state.deliveries.filter(d => d.requestId === source.id && !d.retryOf);
      if (participants.length < 2 || participants.some(d => d.status !== 'completed')) return null;
      const participant = availableMember(state, lead.id);
      if (participant.session.nativeId !== null || participant.session.coveredThroughSeq > 0
        || participant.session.nativeOwnMessageIds.length > 0) retire(participant, 'configuration');
      const requestIdNext = randomUUID();
      const text = 'Round up the independent answers for this discussion turn.';
      const message = append(state, { role: 'user', speakerId: null, requestId: requestIdNext, text });
      const request = { id: requestIdNext, fingerprint: JSON.stringify({ text, participantIds: [participant.id], mode: 'parallel' }),
        messageId: message.id, mode: 'parallel', deliveryIds: [], kind: 'roundup', sourceRequestId: source.id };
      const delivery = { id: randomUUID(), requestId: requestIdNext, participantId: participant.id, status: 'queued',
        inputThroughSeq: message.seq, generation: null, resultId: null, requestKind: 'roundup' };
      request.deliveryIds.push(delivery.id); state.deliveries.push(delivery);
      state.requests.push(request); source.roundupRequestId = request.id;
      return request;
    }, { admission: true });
  }
  debateRebuttal(id, requestId) {
    return this.store.update(id, state => {
      const root = state.requests.find(r => r.id === requestId);
      if (!root?.debate || root.debateRound !== 1) return null;
      if (root.debateRebuttalId) return state.requests.find(r => r.id === root.debateRebuttalId) || null;
      const participants = root.deliveryIds.map(deliveryId => state.deliveries.find(d => d.id === deliveryId))
        .filter(Boolean).map(d => d.participantId);
      if (!participants.length) return null;
      for (const participantId of participants) {
        const participant = availableMember(state, participantId);
        if (participant.session.nativeId !== null || participant.session.coveredThroughSeq > 0
          || participant.session.nativeOwnMessageIds.length > 0) retire(participant, 'configuration');
      }
      const text = 'Reconsider your position after reading the other members’ first-round answers. Focus on disagreements and revised evidence.';
      const fingerprint = JSON.stringify({ text, participantIds: participants, mode: 'parallel', debate: true });
      const requestIdNext = randomUUID();
      const message = append(state, { role: 'user', speakerId: null, requestId: requestIdNext, text });
      const request = { id: requestIdNext, fingerprint, messageId: message.id, mode: 'parallel', deliveryIds: [],
        debate: true, debateRound: 2, debateRootId: root.id };
      for (const participantId of participants) {
        const delivery = { id: randomUUID(), requestId: requestIdNext, participantId, status: 'queued',
          inputThroughSeq: message.seq, generation: null, resultId: null };
        request.deliveryIds.push(delivery.id); state.deliveries.push(delivery);
      }
      state.requests.push(request); root.debateRebuttalId = request.id;
      return request;
    }, { admission: true });
  }
  setIdentityPrompt(id, participantId, value) {
    const identityPrompt = validateIdentityPrompt(value);
    this.checkAdmission(id, participantId);
    return this.store.update(id, state => {
      const participant = availableMember(state, participantId);
      if (state.deliveries.some(d => d.participantId === participantId && OPEN.has(d.status)))
        throw new Error('Wait for this member to finish replying or stop it before editing its identity.');
      if ((participant.identityPrompt || '') === identityPrompt) return participant;
      // A fresh native context prevents the previous persona from remaining
      // active after an edit. Public group history is retained and replayed.
      retire(participant, 'configuration');
      participant.identityPrompt = identityPrompt; participant.configVersion++;
      return participant;
    }, { admission: true });
  }
  beginRemoval(id, participantId) {
    this.control(id).members.add(participantId);
    return this.store.update(id, state => {
      const participant = member(state, participantId);
      participant.removalPending = true;
      for (const delivery of state.deliveries) {
        if (delivery.participantId === participantId && delivery.status === 'queued') delivery.status = 'cancelled';
      }
      return participant;
    });
  }
  removeMember(id, participantId) {
    const result = this.store.update(id, state => {
      const participant = member(state, participantId);
      if (state.deliveries.some(d => d.participantId === participantId && ACTIVE.has(d.status))) throw new Error('Stop member before removal');
      if (participant.retiredSessions.some(s => s.recoveryRequired)) throw new Error('Member requires native activity recovery');
      for (const delivery of state.deliveries) if (delivery.participantId === participantId && delivery.status === 'queued') delivery.status = 'cancelled';
      if (state.leadParticipantId === participantId) delete state.leadParticipantId;
      participant.removed = true; delete participant.removalPending; return participant;
    });
    this.control(id).members.delete(participantId);
    return result;
  }
  setPermission(id, permissionMode) {
    if (!['ask', 'auto', 'full'].includes(permissionMode)) throw new Error('Invalid permission mode');
    return this.store.update(id, state => {
      if (state.deliveries.some(d => OPEN.has(d.status))) throw new Error('Stop replies before changing permissions.');
      if ((state.permissionMode || 'ask') === permissionMode) return;
      for (const p of state.participants.filter(p => !p.removed)) { availableMember(state, p.id); retire(p, 'configuration'); p.configVersion++; }
      state.permissionMode = permissionMode;
    });
  }
  enqueue(id, { requestId, text, participantIds = [], mode = 'parallel', attachments = [], contextMode, delegation,
    requestKind, sourceDeliveryId, sourceParticipantId, replyToMessageId }) {
    required(requestId, 'request ID'); validateReply(required(text, 'message'));
    validateAttachments(attachments);
    if (!Array.isArray(participantIds) || new Set(participantIds).size !== participantIds.length
      || !['parallel', 'serial', 'debate'].includes(mode)) throw new Error('Invalid discussion targets');
    if (mode === 'debate' && participantIds.length < 2) throw new Error('Cross-discussion needs at least two members.');
    if (contextMode !== undefined && !['full', 'last_agent', 'custom', 'thread'].includes(contextMode)) throw new Error('Invalid discussion context mode');
    if (delegation !== undefined) {
      if (!delegation || typeof delegation !== 'object' || Array.isArray(delegation)
        || !Number.isSafeInteger(delegation.depth) || delegation.depth < 1 || delegation.depth > 4
        || participantIds.length !== 1 || delegation.targetParticipantId !== participantIds[0]
        || delegation.participantId === delegation.targetParticipantId || mode !== 'parallel' || attachments.length) {
        throw new Error('Invalid task delegation');
      }
      required(delegation.participantName, 'delegation source name');
    }
    if (requestKind !== undefined && !['synthesis', 'roundup'].includes(requestKind)) throw new Error('Invalid discussion request kind');
    if (sourceDeliveryId !== undefined || sourceParticipantId !== undefined) {
      if (!UUID.test(sourceDeliveryId || '') || !UUID.test(sourceParticipantId || '')) throw new Error('Invalid discussion request source');
    }
    if (replyToMessageId !== undefined && !UUID.test(replyToMessageId)) throw new Error('Invalid discussion reply target');
    const requestMode = mode === 'debate' ? 'parallel' : mode;
    const fingerprint = JSON.stringify({ text, participantIds, mode: requestMode, ...(mode === 'debate' ? { debate: true } : {}),
      ...(attachments.length ? { attachments } : {}) });
    return this.store.update(id, state => {
      if (delegation) {
        const source = state.deliveries.find(d => d.id === delegation.deliveryId && d.status === 'completed');
        const sourceRequest = state.requests.find(r => r.id === source?.requestId);
        const sourceMessage = state.messages.find(m => m.id === sourceRequest?.messageId);
        if (!source || source.participantId !== delegation.participantId || source.canDelegate !== true
          || sourceRequest?.messageId === undefined || (sourceMessage?.delegation?.depth || 0) + 1 !== delegation.depth) {
          throw new Error('Delegation source is not authorized');
        }
      }
      const existing = state.requests.find(r => r.id === requestId);
      if (existing) {
        const storedContextMode = state.deliveries.find(d => existing.deliveryIds.includes(d.id))?.contextMode;
        if (existing.fingerprint !== fingerprint || (storedContextMode ?? undefined) !== contextMode)
          throw new Error('Request ID reused with different input');
        return existing;
      }
      if (participantIds.length && state.stopPending) throw new Error('Discussion is stopping');
      participantIds.forEach(target => { this.checkAdmission(id, target); availableMember(state, target); });
      const message = append(state, { role: 'user', speakerId: null, requestId, text,
        ...(delegation ? { delegation: structuredClone(delegation) } : {}), ...(attachments.length ? { attachments: structuredClone(attachments) } : {}) });
      const source = sourceDeliveryId ? state.deliveries.find(d => d.id === sourceDeliveryId) : null;
      if (sourceDeliveryId && (!source || source.status !== 'completed' || source.participantId !== sourceParticipantId
        || source.requestId === requestId)) throw new Error('Discussion request source is unavailable');
      const replyTo = replyToMessageId ? state.messages.find(m => m.id === replyToMessageId) : null;
      if (replyToMessageId && (!replyTo || replyTo.role !== 'assistant')) throw new Error('Discussion reply target is unavailable');
      const request = { id: requestId, fingerprint, messageId: message.id, mode: requestMode, deliveryIds: [],
        ...(mode === 'debate' ? { debate: true, debateRound: 1 } : {}),
        ...(requestKind ? { kind: requestKind } : {}),
        ...(sourceDeliveryId ? { sourceDeliveryId, sourceParticipantId } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}) };
      for (const participantId of participantIds) {
        const delivery = { id: randomUUID(), requestId, participantId, status: 'queued',
        inputThroughSeq: requestMode === 'parallel' ? message.seq : null, generation: null, resultId: null,
          ...(contextMode !== undefined ? { contextMode } : {}) };
        request.deliveryIds.push(delivery.id); state.deliveries.push(delivery);
      }
      state.requests.push(request);
      return request;
    }, { admission: true });
  }
  prepare(id, deliveryId, executionMode) {
    return this.store.update(id, state => {
      const delivery = state.deliveries.find(d => d.id === deliveryId);
      if (!delivery || delivery.status !== 'queued') throw new Error('Delivery is not queued');
      this.checkAdmission(id, delivery.participantId, deliveryId);
      if (state.stopPending) throw new Error('Discussion is stopping');
      const participant = availableMember(state, delivery.participantId);
      const request = state.requests.find(r => r.id === delivery.requestId);
      const message = state.messages.find(m => m.id === request?.messageId);
      // A plain parallel round is independent text work and may run
      // concurrently. Serial rounds and attachments keep native tools because
      // later members may need earlier products or the selected files.
      const textOnly = executionMode === 'native-tools' && request.mode === 'parallel'
        && !message?.attachments?.length;
      const execution = textOnly ? 'tool-free' : executionMode;
      this.executionModes ||= new Map();
      this.executionModes.set(delivery.id, execution);
      if (execution && participant.session.executionMode !== execution) {
        if (participant.session.nativeId) retire(participant, 'configuration');
      }
      if (state.deliveries.some(d => d.participantId === participant.id && ACTIVE.has(d.status))) throw new Error('Member is busy');
      if (state.deliveries.slice(0, state.deliveries.indexOf(delivery)).some(d => d.participantId === participant.id && d.status === 'queued')) throw new Error('Earlier member request is queued');
      if (request.mode === 'serial') {
        const prior = request.deliveryIds.slice(0, request.deliveryIds.indexOf(deliveryId));
        if (prior.some(key => {
          const previous = state.deliveries.find(d => d.id === key);
          return previous.status !== 'completed' && !previous.serialResolution;
        })) throw new Error('Previous serial member has not completed');
        delivery.inputThroughSeq = state.seq;
      }
      if (request.debate && request.debateRound === 2) delivery.debateRound = 2;
      // A queued parallel snapshot can predate this member's last answer.
      // Rebuild rather than leaking future native context into that snapshot.
      const ownFuture = state.messages.some(m => m.seq > delivery.inputThroughSeq && participant.session.nativeOwnMessageIds.includes(m.id));
      if (participant.session.coveredThroughSeq > delivery.inputThroughSeq || ownFuture) retire(participant, 'snapshot');
      if (execution) participant.session.executionMode = execution;
      delivery.status = 'preparing'; delivery.generation = participant.session.generation;
      delivery.configVersion = participant.configVersion;
      delivery.profile = profile(participant);
      delivery.identityPrompt = participant.identityPrompt || '';
      delivery.permissionMode = state.permissionMode || 'ask';
      if (participant.canDelegate === true) delivery.canDelegate = true;
      if (state.leadParticipantId === participant.id) delivery.lead = true;
      if (request.kind) delivery.requestKind = request.kind;
      delivery.bindingFingerprint = bindingFingerprint(delivery.profile);
      delivery.runtimeId = participant.session.runtimeId;
      return delivery;
    }, { admission: true });
  }
  saveInput(id, deliveryId, generation, plan) {
    return this.store.update(id, state => {
      const { delivery } = this.active(state, deliveryId, generation);
      if (delivery.status !== 'preparing' || delivery.inputPlan) throw new Error('Input plan is already fixed');
      if (!plan || typeof plan.prompt !== 'string' || !plan.prompt.trim()
        || plan.inputThroughSeq !== delivery.inputThroughSeq) throw new Error('Invalid input plan');
      if (plan.attachments !== undefined) validateAttachments(plan.attachments, 256);
      // Exact serialized dispatch text, not merely the intended upper bound.
      // P3 adds coverage, attachment, summary and per-binding budget validation.
      delivery.inputPlan = { prompt: plan.prompt, inputThroughSeq: plan.inputThroughSeq,
        ...(plan.attachments !== undefined ? { attachments: structuredClone(plan.attachments) } : {}),
        ...(plan.context !== undefined ? { context: structuredClone(plan.context) } : {}) };
      return delivery.inputPlan;
    });
  }
  activity(id, deliveryId, generation, phase) {
    return this.store.update(id, state => {
      const { delivery } = this.active(state, deliveryId, generation);
      const allowed = delivery.status === 'preparing' ? ['context', 'summary']
        : delivery.status === 'running' ? ['answer', 'approval'] : [];
      if (!allowed.includes(phase)) throw new Error('Invalid activity phase');
      delivery.phase = phase; return delivery;
    });
  }
  tool(id, deliveryId, generation, value) {
    return this.store.update(id, state => {
      const { delivery } = this.active(state, deliveryId, generation);
      if (delivery.status !== 'running') throw new Error('Delivery is not running');
      const tools = delivery.tools ||= [], prior = tools.find(tool => tool.id === value.id);
      const saved = offloadToolOutput(state.cwd, deliveryId, value.id, value.output ?? prior?.output ?? '');
      const tool = { id: String(value.id), name: String(value.name || prior?.name || 'Tool').slice(0, 500),
        input: value.input ?? prior?.input ?? {}, output: saved.output,
        status: ['completed', 'failed', 'interrupted'].includes(value.status) ? value.status : 'running',
        ...(saved.artifact ? { artifact: saved.artifact } : {}),
        ...(value.permissionBlocked ? { permissionBlocked: true } : {}) };
      if (JSON.stringify(tool.input).length > 12000) tool.input = { preview: JSON.stringify(tool.input).slice(0, 12000) };
      if (prior) Object.assign(prior, tool); else tools.push(tool);
      return tool;
    });
  }
  partial(id, deliveryId, generation, text) {
    // Only adapter-filtered public text belongs here. A draft checkpoint never
    // commits a public message or advances a member's native context coverage.
    return this.store.partial(id, deliveryId, generation, text);
  }
  stop(id, deliveryId) {
    this.control(id).deliveries.add(deliveryId);
    const result = this.store.update(id, state => {
      const delivery = state.deliveries.find(d => d.id === deliveryId);
      if (!delivery) throw new Error('Delivery not found');
      if (delivery.status === 'queued') delivery.status = 'cancelled';
      else if (ACTIVE.has(delivery.status)) { delivery.status = 'stopping'; delivery.phase = 'stopping'; }
      return delivery;
    });
    if (!ACTIVE.has(result.status)) this.control(id).deliveries.delete(deliveryId);
    return result;
  }
  beginStopAll(id) {
    this.control(id).all = true;
    return this.store.update(id, state => {
      state.stopPending = true;
      for (const delivery of state.deliveries) {
        if (delivery.status === 'queued') delivery.status = 'cancelled';
        else if (ACTIVE.has(delivery.status)) { delivery.status = 'stopping'; delivery.phase = 'stopping'; }
      }
      return state.deliveries.filter(d => d.status === 'stopping');
    });
  }
  finishPendingControl(id) {
    const result = this.store.update(id, state => {
      const removed = state.participants.filter(participant => participant.removalPending && !participant.removed
        && !state.deliveries.some(delivery => delivery.participantId === participant.id && ACTIVE.has(delivery.status))
        && !participant.retiredSessions.some(session => session.recoveryRequired));
      for (const participant of removed) {
        if (state.deliveries.some(delivery => delivery.participantId === participant.id && delivery.status === 'queued'))
          throw new Error('Participant still has queued work');
        if (state.leadParticipantId === participant.id) delete state.leadParticipantId;
        participant.removed = true; delete participant.removalPending;
      }
      let stopped = false;
      if (state.stopPending && !state.deliveries.some(delivery => OPEN.has(delivery.status))
        && !state.participants.some(participant => participant.retiredSessions.some(session => session.recoveryRequired))) {
        delete state.stopPending; stopped = true;
      }
      return { removed: removed.map(participant => participant.id), stopped };
    });
    // The disk flag and the in-memory admission fence must settle together.
    // finishStopAll clears both; finishPendingControl is used after native
    // recovery, when no other live run can still be draining.
    if (result.stopped && !this.store.read(id).deliveries.some(delivery => OPEN.has(delivery.status))
      && !this.store.read(id).participants.some(p => p.retiredSessions.some(s => s.recoveryRequired))) this.finishStopAll(id);
    return result;
  }
  finishStopAll(id) {
    const result = this.store.update(id, state => {
      if (state.deliveries.some(d => OPEN.has(d.status))) throw new Error('Discussion is still stopping');
      if (state.participants.some(p => p.retiredSessions.some(s => s.recoveryRequired))) throw new Error('Discussion requires native activity recovery');
      delete state.stopPending; return state.id;
    });
    const control = this.control(id);
    control.all = false; control.deliveries.clear();
    return result;
  }
  confirmRetiredStop(id, participantId, runtimeId, confirmation) {
    if (confirmation?.stopped !== true || confirmation.released !== true || confirmation.runtimeId !== runtimeId) throw new Error('Retired stop is not confirmed');
    return this.store.update(id, state => {
      const participant = member(state, participantId);
      const retired = participant.retiredSessions.find(s => s.runtimeId === runtimeId);
      if (!retired) throw new Error('Retired session not found');
      // A previous successful turn may share this runtime/native ID. Recovery
      // must prove termination of the last interrupted delivery, not reuse the
      // proof from the earlier turn or infer shutdown from a missing handle.
      const interrupted = state.deliveries.filter(d => d.runtimeId === runtimeId
        && d.generation === retired.generation && d.status === 'interrupted');
      // Serial retries can be inserted before a later completed request in the
      // log. Array position is not necessarily native execution order.
      if (interrupted.length !== 1) throw new Error('Retired activity identity is not confirmed');
      stopped(interrupted[0], confirmation);
      retired.recoveryRequired = false; retired.resourcesReleased = true; return retired;
    });
  }
  confirmStop(id, deliveryId, generation, confirmation) {
    // The adapter must establish termination of the entire activity (including
    // summary/approval/tools). A cancel request or timeout is not confirmation.
    if (confirmation?.runtimeId == null || confirmation.stopped !== true) throw new Error('Stop is not confirmed');
    const delivery = this.get(id).deliveries.find(d => d.id === deliveryId);
    if (delivery?.status !== 'stopping' || delivery.runtimeId !== confirmation.runtimeId) throw new Error('Stale stop confirmation');
    return this.fail(id, deliveryId, generation, 'cancelled', confirmation);
  }
  resolveSerial(id, deliveryId, action, actionId) {
    return this.resolveDelivery(id, deliveryId, action, actionId, true);
  }
  retry(id, deliveryId, actionId) {
    return this.resolveDelivery(id, deliveryId, 'retry', actionId);
  }
  findRetry(id, deliveryId, actionId) {
    return this.store.read(id).deliveries.some(delivery => delivery.id === deliveryId
      && delivery.serialResolution === 'retry' && delivery.resolutionActionId === actionId);
  }
  findResolution(id, deliveryId, action, actionId) {
    return this.store.read(id).deliveries.some(delivery => delivery.id === deliveryId
      && delivery.serialResolution === action && delivery.resolutionActionId === actionId);
  }
  resolveDelivery(id, deliveryId, action, actionId, serialOnly = false) {
    required(actionId, 'action ID');
    if (!['skip', 'retry'].includes(action)) throw new Error('Invalid serial action');
    return this.store.update(id, state => {
      const delivery = state.deliveries.find(d => d.id === deliveryId);
      const request = state.requests.find(r => r.id === delivery?.requestId);
      if (!request || serialOnly && request.mode !== 'serial' || !RETRYABLE.has(delivery.status)) throw new Error('Discussion delivery is not retryable');
      if (delivery.serialResolution) {
        if (delivery.resolutionActionId !== actionId || delivery.serialResolution !== action) throw new Error('Serial failure already resolved');
        return action === 'retry' ? state.deliveries.find(d => d.id === delivery.retryDeliveryId) : delivery;
      }
      const index = request.deliveryIds.indexOf(deliveryId);
      // Startup recovery and Stop mark untouched queued successors terminal.
      // They must not prevent an explicit retry/skip of this member. Leave
      // those successors stopped until the user retries each one explicitly.
      if (request.mode === 'serial' && request.deliveryIds.slice(index + 1).some(key => {
        const next = state.deliveries.find(d => d.id === key);
        return next.status !== 'queued' && !(RETRYABLE.has(next.status) && next.generation === null);
      })) throw new Error('Serial successors already changed');
      if (action === 'skip') {
        delivery.serialResolution = action; delivery.resolutionActionId = actionId; return delivery;
      }
      if (state.stopPending) throw new Error('Discussion is stopping');
      this.checkAdmission(id, delivery.participantId);
      const participant = availableMember(state, delivery.participantId);
      if (delivery.profile) {
        const previous = { ...delivery.profile }, current = profile(participant);
        // Retry a pre-migration failure against the same provider pool. All
        // other model, route and subscription checks remain exact.
        if (current.connection === 'api' && current.accountRef && apiProviderRef(previous.accountRef) === current.accountRef)
          previous.accountRef = current.accountRef;
        // Current catalog metadata may repair an older missing/default budget
        // before retry. Prepare a fresh attempt with that corrected capacity;
        // retain the failed attempt's profile and explicit non-default limits.
        if ([0, UNKNOWN_CONTEXT_BUDGET].includes(previous.contextWindow) && current.contextWindow > 0)
          previous.contextWindow = current.contextWindow;
        if (JSON.stringify(previous) !== JSON.stringify(current)) throw new Error('Retry binding changed');
      }
      const retry = { id: randomUUID(), requestId: request.id, participantId: participant.id, status: 'queued',
        inputThroughSeq: request.mode === 'parallel' ? state.messages.find(m => m.id === request.messageId).seq : null,
        generation: null, resultId: null, retryOf: delivery.id,
        ...(delivery.contextMode !== undefined ? { contextMode: delivery.contextMode } : {}),
        ...(delivery.requestKind !== undefined ? { requestKind: delivery.requestKind } : {}) };
      // Keep the explicit skip/retry resolution durable across a retry.
      // Without this a restart would show the original failure as unresolved
      // and could allow a second resolution to replace the first.
      delivery.serialResolution = action; delivery.resolutionActionId = actionId; delivery.retryDeliveryId = retry.id;
      request.deliveryIds.splice(index + 1, 0, retry.id);
      state.deliveries.splice(state.deliveries.indexOf(delivery) + 1, 0, retry);
      return retry;
    }, { admission: true });
  }
  start(id, deliveryId, generation, nativeId, storage) {
    required(nativeId, 'native ID');
    return this.store.update(id, state => {
      const { delivery, participant } = this.active(state, deliveryId, generation);
      if (delivery.status !== 'preparing') throw new Error('Delivery is not preparing');
      if (!delivery.inputPlan) throw new Error('Input plan must be saved before dispatch');
      this.checkAdmission(id, delivery.participantId, deliveryId);
      if (participant.session.nativeId && participant.session.nativeId !== nativeId) throw new Error('Native session changed without a new generation');
      const nativeStorage = storage === undefined ? participant.session.nativeStorage : validateStorage(storage);
      if (nativeStorage && (participant.engine !== 'antigravity' || nativeStorage.connection !== participant.connection)) throw new Error('Native storage binding mismatch');
      if (participant.session.nativeStorage && !sameStorage(participant.session.nativeStorage, nativeStorage)) throw new Error('Native storage changed without a new generation');
      // The store is a synchronous main-process single writer: inspect every
      // group before committing ownership, including removed/retired authors.
      const groups = [state, ...this.store.list().filter(group => group.id !== id)];
      if (groups.some(group => group.participants.some(p =>
        ((group.id !== id || p.id !== participant.id) && p.engine === participant.engine
          && (p.session.nativeId === nativeId || sameStorage(p.session.nativeStorage, nativeStorage)))
        || p.retiredSessions.some(s => s.profile.engine === participant.engine && (s.nativeId === nativeId || sameStorage(s.nativeStorage, nativeStorage)))))) {
        throw new Error('Native session already belongs to another member');
      }
      participant.session.nativeId = nativeId; delivery.nativeId = nativeId;
      if (nativeStorage) { participant.session.nativeStorage = validateStorage(nativeStorage); delivery.nativeStorage = validateStorage(nativeStorage); }
      delivery.status = 'running'; delivery.phase = 'answer'; return delivery;
    });
  }
  active(state, deliveryId, generation) {
    const delivery = state.deliveries.find(d => d.id === deliveryId);
    if (!delivery || !ACTIVE.has(delivery.status) || delivery.generation !== generation) throw new Error('Stale delivery');
    const participant = member(state, delivery.participantId);
    if (participant.session.generation !== generation) throw new Error('Stale generation');
    return { delivery, participant };
  }
  rejectQueued(id, deliveryId, reason) {
    required(reason, 'unavailable reason');
    return this.store.update(id, state => {
      const delivery = state.deliveries.find(d => d.id === deliveryId);
      if (!delivery || delivery.status !== 'queued') throw new Error('Delivery is not queued');
      delivery.status = 'failed'; delivery.unavailableReason = reason;
      delivery.profile = profile(member(state, delivery.participantId));
      return delivery;
    });
  }
  recordSettlement(id, deliveryId, generation, outcome) {
    if (!outcome || !['completed', 'failed', 'cancelled'].includes(outcome.status)) throw new Error('Invalid settlement');
    const intent = outcome.status === 'completed'
      ? { status: outcome.status, text: validateReply(required(outcome.text, 'reply')) } : { status: outcome.status };
    return this.store.update(id, state => {
      const existing = state.deliveries.find(d => d.id === deliveryId);
      if (existing?.generation === generation && existing.settlement) {
        const settled = existing.settlement.resultId
          ? { status: 'completed', text: state.messages.find(m => m.id === existing.resultId).text } : existing.settlement;
        if (JSON.stringify(settled) !== JSON.stringify(intent)) throw new Error('Conflicting settlement');
        return settled;
      }
      const { delivery } = this.active(state, deliveryId, generation);
      if (intent.status === 'completed') {
        if (!delivery.nativeId || !delivery.inputPlan) throw new Error('Delivery has not started');
        delivery.partialText = intent.text;
      }
      delivery.settlement = intent; return intent;
    });
  }
  installSummary(id, participantId, record, deliveryId = null) {
    return this.store.update(id, state => {
      const participant = availableMember(state, participantId);
      if (!record || record.ref !== undefined && typeof record.ref !== 'string'
        || record.participantId !== participantId || !Number.isSafeInteger(record.throughSeq)
        || record.throughSeq < 1 || record.throughSeq > state.seq
        || record.sourceRuntimeId !== participant.session.runtimeId
        || record.sourceGeneration !== participant.session.generation) throw new Error('Stale discussion summary');
      const delivery = deliveryId === null ? null : state.deliveries.find(d => d.id === deliveryId);
      if (deliveryId !== null && (!delivery || delivery.status !== 'preparing' || delivery.inputPlan
        || delivery.generation !== record.sourceGeneration || delivery.participantId !== participantId)) {
        throw new Error('Discussion summary arrived after preparation changed');
      }
      if (deliveryId === null && state.deliveries.some(d => d.participantId === participantId && ACTIVE.has(d.status))) {
        throw new Error('Member is busy');
      }
      const ref = record.ref;
      if (typeof ref !== 'string' || !ref || ref.includes('\0')) throw new Error('Invalid discussion summary reference');
      if (participant.session.summaryRef === ref) return { session: participant.session, delivery, generationChanged: false };
      const reset = participant.session.nativeId !== null || participant.session.coveredThroughSeq > 0
        || participant.session.nativeOwnMessageIds.length > 0;
      if (reset) retire(participant, 'summary', false, ref);
      else participant.session.summaryRef = ref;
      if (delivery) {
        delivery.generation = participant.session.generation;
        delivery.runtimeId = participant.session.runtimeId;
        delivery.configVersion = participant.configVersion;
      }
      return { session: participant.session, delivery, generationChanged: reset };
    }, { admission: true });
  }
  recordUsage(id, deliveryId, generation, usage, durationMs) {
    if (!usage || typeof usage !== 'object') return null;
    const keys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
    const row = Object.fromEntries(keys.map(key => [key, Number.isFinite(usage[key]) && usage[key] >= 0 ? usage[key] : 0]));
    if (Number.isFinite(usage.context_window) && usage.context_window > 0) row.context_window = usage.context_window;
    if (Number.isFinite(durationMs) && durationMs >= 0) row.duration_ms = Math.round(durationMs);
    return this.store.update(id, state => {
      const delivery = state.deliveries.find(d => d.id === deliveryId && d.generation === generation);
      if (!delivery) return null;
      delivery.usage = row;
      return delivery;
    });
  }
  complete(id, deliveryId, generation, text, confirmation) {
    validateReply(required(text, 'reply'));
    const result = this.store.update(id, state => {
      const existing = state.deliveries.find(d => d.id === deliveryId);
      if (existing?.status === 'completed' && existing.generation === generation) {
        const result = state.messages.find(m => m.id === existing.resultId);
        if (result.text !== text) throw new Error('Conflicting completion');
        return result;
      }
      const { delivery, participant } = this.active(state, deliveryId, generation);
      if (delivery.status !== 'running' && !(delivery.status === 'stopping' && delivery.settlement?.status === 'completed')) throw new Error('Delivery is not running');
      if (delivery.settlement && (delivery.settlement.status !== 'completed' || delivery.settlement.text !== text)) throw new Error('Conflicting settlement');
      stopped(delivery, confirmation);
      const result = append(state, { role: 'assistant', speakerId: participant.id, speakerName: participant.name,
        requestId: delivery.requestId, deliveryId, text });
      delivery.resultId = result.id; delivery.status = 'completed'; delete delivery.phase;
      delete delivery.partialText;
      delivery.settlement = { status: 'completed', resultId: result.id, sha256: replyDigest(text) };
      finishTools(delivery);
      participant.session.coveredThroughSeq = delivery.inputThroughSeq;
      participant.session.nativeOwnMessageIds.push(result.id);
      return result;
    });
    this.control(id).deliveries.delete(deliveryId);
    return result;
  }
  fail(id, deliveryId, generation, status = 'failed', confirmation = null, reason = null) {
    if (!['failed', 'cancelled'].includes(status)) throw new Error('Invalid terminal state');
    const result = this.store.update(id, state => {
      const existing = state.deliveries.find(d => d.id === deliveryId);
      if (existing?.status === status && existing.generation === generation) return existing;
      const { delivery, participant } = this.active(state, deliveryId, generation);
      stopped(delivery, confirmation);
      if (delivery.settlement && delivery.settlement.status !== status) throw new Error('Conflicting settlement');
      delivery.status = status; delete delivery.phase;
      finishTools(delivery);
      if (status === 'failed' && reason) delivery.failureReason = String(reason).slice(0, 600);
      // Call only after driver stop confirmation. Public history is retained;
      // an uncertain native input must not be reused by the next request.
      retire(participant, status); return delivery;
    });
    this.control(id).deliveries.delete(deliveryId);
    return result;
  }
  recover() {
    // Startup only, before any drivers run. No inference or automatic retries.
    for (const state of this.store.list()) {
      if (!state.deliveries.some(d => OPEN.has(d.status))
        && !state.participants.some(p => p.removalPending && !p.removed
          && !p.retiredSessions.some(s => s.recoveryRequired))
        && !(state.stopPending && !state.participants.some(p => p.retiredSessions.some(s => s.recoveryRequired)))) continue;
      this.store.update(state.id, value => {
        for (const delivery of value.deliveries) if (OPEN.has(delivery.status)) {
          // A restarted app has lost process handles. Retiring the context is
          // not proof that a native process or its descendants have stopped.
          // Scheduler order saves the input plan before the adapter can create
          // any job or session. A preparing attempt without that plan therefore
          // could not have launched native work and needs no OS recovery proof.
          const preLaunch = prelaunch(value, delivery);
      // Stop all and startup recovery both fence a generation whose launch
      // journal was reserved before account preparation. If no native ID was
      // ever observed, the supervisor can prove an empty OS job by exact ID;
      // keep it isolated rather than guessing the process never started.
          if (ACTIVE.has(delivery.status)) {
            retire(member(value, delivery.participantId), 'interrupted', !preLaunch);
          }
          delivery.status = 'interrupted';
          delete delivery.phase;
          finishTools(delivery);
        }
        // Queued successors are terminal after restart; a stop, failure or
        // removal request that only those records were holding now settles.
        if (value.stopPending && !value.deliveries.some(d => OPEN.has(d.status))
          && !value.participants.some(p => p.retiredSessions.some(s => s.recoveryRequired))) delete value.stopPending;
        for (const participant of value.participants) {
          if (!participant.removalPending || participant.removed) continue;
          if (value.deliveries.some(d => d.participantId === participant.id && ACTIVE.has(d.status))) continue;
          if (participant.retiredSessions.some(s => s.recoveryRequired)) continue;
          if (value.leadParticipantId === participant.id) delete value.leadParticipantId;
          participant.removed = true; delete participant.removalPending;
        }
        return value.id;
      });
    }
    this.store.maintain();
  }
  // Plain parallel text may run alongside another read-only text turn, but a
  // native tool run is the sole writer of the shared group workspace.
  workspaceOwner(id, deliveryId, mode) {
    if (mode !== 'native-tools') return false;
    const state = this.get(id);
    return state.participants.some(member => !member.removed && member.retiredSessions.some(session => session.recoveryRequired))
      || this.otherWorkspaceRun(id, deliveryId);
  }
  otherWorkspaceRun(id, deliveryId) {
    for (const key of this.workspaceRuns || []) {
      if (key.startsWith(id + ':') && key !== id + ':' + deliveryId) return true;
    }
    return false;
  }
  markWorkspaceRun(id, deliveryId, active = true) {
    this.workspaceRuns ||= new Set();
    const key = id + ':' + deliveryId;
    if (active) this.workspaceRuns.add(key); else this.workspaceRuns.delete(key);
  }
}

module.exports = { DiscussionManager };
