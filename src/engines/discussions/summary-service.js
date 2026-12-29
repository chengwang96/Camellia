'use strict';

const { randomUUID } = require('node:crypto');
const { bindingFingerprint } = require('./capabilities');
const { DiscussionSummaryStore } = require('./summary-store');
const { estimateTokens, nativeUsage } = require('./context');
const { protocolEnvelope } = require('./events');

const matchesScope = (profile, scope) => Object.entries(scope).every(([key, value]) => profile?.[key] === value);

class DiscussionSummaryService {
  constructor({ manager, root, adapters = {}, registry = null, thresholdRatio = 0.55, onEvent = () => {}, onError = () => {} }) {
    this.manager = manager; this.store = new DiscussionSummaryStore(root);
    this.adapters = adapters; this.registry = registry; this.thresholdRatio = thresholdRatio;
    this.onEvent = onEvent; this.onError = onError; this.tasks = new Map();
  }

  key(id, participantId) { return id + ':' + participantId; }
  adapter(participant) {
    const adapter = this.registry ? this.registry.get(participant.engine) : this.adapters[participant.engine];
    if (!adapter) throw new Error('Discussion summary adapter is unavailable');
    return adapter;
  }
  publish(event) { try { Promise.resolve(this.onEvent(protocolEnvelope(event, event.type, event))).catch(error => this.report(error)); } catch (error) { this.report(error); } }
  report(error) { try { Promise.resolve(this.onError(error)).catch(() => {}); } catch { /* diagnostics cannot change a summary */ } }
  busy(id, participantId = null) {
    return [...this.tasks.values()].some(task => task.discussionId === id && (!participantId || task.participantId === participantId));
  }

  needs(id, participantId, throughSeq) {
    const state = this.manager.get(id), participant = state.participants.find(p => p.id === participantId && !p.removed);
    if (!participant || participant.contextWindow < 1024) return false;
    const previous = this.store.load(state, participant);
    if (previous?.throughSeq >= throughSeq) return false;
    const native = nativeUsage(state, { id: null, runtimeId: participant.session.runtimeId });
    const messages = state.messages.filter(m => m.seq <= throughSeq && m.seq > (previous?.throughSeq || participant.session.coveredThroughSeq));
    const estimated = native + estimateTokens(previous?.text || '') + estimateTokens(JSON.stringify(messages));
    return estimated >= participant.contextWindow * this.thresholdRatio;
  }

  schedule(id, participantId) {
    const existing = this.tasks.get(this.key(id, participantId));
    if (existing) { existing.followUp = true; return existing.promise; }
    const state = this.manager.get(id);
    if (state.stopPending || state.deliveries.some(d => d.participantId === participantId
      && ['queued', 'preparing', 'running', 'stopping'].includes(d.status))) return null;
    if (!this.needs(id, participantId, state.seq)) return null;
    return this.start(id, participantId, state.seq);
  }

  start(id, participantId, throughSeq, { deliveryId = null, signal = null } = {}) {
    const key = this.key(id, participantId), existing = this.tasks.get(key);
    if (existing) return existing.promise;
    const state = this.manager.get(id), participant = state.participants.find(p => p.id === participantId && !p.removed);
    if (!participant) throw new Error('Member not found');
    const task = { discussionId: id, participantId, throughSeq, deliveryId, profile: structuredClone(participant),
      controller: new AbortController(), followUp: false, handle: null };
    if (signal) {
      task.abort = () => this.cancelTask(task);
      if (signal.aborted) task.abort();
      else signal.addEventListener('abort', task.abort, { once: true });
    }
    task.promise = this.run(task);
    this.tasks.set(key, task);
    task.promise.catch(error => this.report(error));
    task.promise.finally(() => {
      if (signal && task.abort) signal.removeEventListener('abort', task.abort);
      if (this.tasks.get(key) === task) this.tasks.delete(key);
      if (task.followUp) this.schedule(id, participantId);
    }).catch(error => this.report(error));
    return task.promise;
  }

  async run(task) {
    const { discussionId: id, participantId, throughSeq, deliveryId } = task;
    let state = this.manager.get(id), participant = state.participants.find(p => p.id === participantId && !p.removed);
    if (!participant || participant.session.generation !== task.profile.session.generation) throw new Error('Stale discussion summary member');
    const previous = this.store.load(state, participant);
    if (previous?.throughSeq >= throughSeq) return { summary: previous, delivery: null, generationChanged: false };
    const prompt = this.store.prompt(state, participant, throughSeq, previous);
    const identity = { discussionId: id, threadId: state.threadId, participantId,
      requestId: randomUUID(), deliveryId: randomUUID(), generation: participant.session.generation,
      runtimeId: randomUUID(), bindingFingerprint: bindingFingerprint(participant) };
    task.identity = identity;
    const adapter = this.adapter(participant);
    task.handle = adapter.create({ ...identity, profile: structuredClone(participant), nativeId: null,
      cwd: state.cwd, permissionMode: 'ask', activityKind: 'summary' });
    let result, failure;
    try {
      result = await task.handle.execute({ plan: { prompt, inputThroughSeq: throughSeq }, signal: task.controller.signal,
        onEvent: event => ['started', 'answer'].includes(event.type) });
    } catch (error) { failure = error; }
    try {
      const proof = task.handle ? await task.handle.stop() : null;
      if (proof && (proof.stopped !== true || proof.released !== true || proof.runtimeId !== identity.runtimeId
        || proof.deliveryId !== identity.deliveryId || proof.generation !== identity.generation)) throw new Error('Discussion summary stop is not confirmed');
    } catch (error) { failure ||= error; }
    if (failure) throw failure;
    if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('Discussion summary has no text');
    state = this.manager.get(id); participant = state.participants.find(p => p.id === participantId && !p.removed);
    if (!participant || participant.session.runtimeId !== task.profile.session.runtimeId
      || participant.session.generation !== identity.generation) throw new Error('Discussion summary member changed');
    const saved = this.store.save(state, participant, { throughSeq, text: result.text, previous });
    let installed;
    try {
      installed = this.manager.installSummary(id, participantId, saved, deliveryId);
    } catch (error) {
      if (deliveryId === null && /Member is busy|preparation changed|Stale discussion summary/.test(error.message)) {
        return { summary: saved, skipped: true, generationChanged: false };
      }
      throw error;
    }
    this.publish({ discussionId: id, participantId, type: 'summary', throughSeq, maintenance: true });
    return { ...installed, summary: saved };
  }

  async ensure(id, delivery, signal) {
    const participantId = delivery.participantId, throughSeq = delivery.inputThroughSeq;
    for (let attempt = 0; attempt < 3; attempt++) {
      const state = this.manager.get(id), participant = state.participants.find(p => p.id === participantId && !p.removed);
      if (!participant) throw new Error('Member not found');
      const current = state.deliveries.find(d => d.id === delivery.id);
      const previous = this.store.load(state, participant);
      if (previous?.throughSeq >= throughSeq) return { summary: previous, delivery: current, generationChanged: false };
      const existing = this.tasks.get(this.key(id, participantId));
      if (existing) await existing.promise;
      else await this.start(id, participantId, throughSeq, { deliveryId: delivery.id, signal });
      if (signal?.aborted) throw Object.assign(new Error('Discussion cancelled'), { name: 'AbortError' });
    }
    throw Object.assign(new Error('Discussion summary did not become usable'), { code: 'DISCUSSION_CONTEXT_FULL' });
  }

  busyScope(scope) {
    return [...this.tasks.values()].some(task => matchesScope(task.profile, scope));
  }
  cancelTask(task) {
    task.controller.abort();
    try { Promise.resolve(task.handle?.cancel?.()).catch(error => this.report(error)); } catch (error) { this.report(error); }
  }
  cancel(id, participantId = null) {
    for (const task of this.tasks.values()) if (task.discussionId === id && (!participantId || task.participantId === participantId)) this.cancelTask(task);
  }
  cancelScope(scope) {
    for (const task of this.tasks.values()) if (matchesScope(task.profile, scope)) this.cancelTask(task);
  }
  async drain(id, participantId = null) {
    const tasks = [...this.tasks.values()].filter(task => task.discussionId === id && (!participantId || task.participantId === participantId));
    return Promise.allSettled(tasks.map(task => task.promise));
  }
  async drainScope(scope) {
    const tasks = [...this.tasks.values()].filter(task => matchesScope(task.profile, scope));
    return Promise.allSettled(tasks.map(task => task.promise));
  }
}

module.exports = { DiscussionSummaryService };
