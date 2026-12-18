'use strict';

const { randomUUID } = require('node:crypto');
const { readJson, writeJson } = require('../../shared/json-store');
const { fail } = require('./access');

const QUEUE_STATES = new Set(['queued', 'editing', 'starting', 'paused', 'failed']);
const EDIT_LEASE_MS = 10 * 60_000;
const compareEntries = (first, second) =>
  (Number(first.order) || 0) - (Number(second.order) || 0)
  || (Number(first.at) || 0) - (Number(second.at) || 0)
  || String(first.id).localeCompare(String(second.id));

// Messages accepted from the desktop and paired devices share one computer-owned
// queue. A single monotonic order is what makes the next turn deterministic even
// when both sources add work while the conversation is busy.
class RemoteMessageQueue {
  constructor({ file, manager, authorize, send }) {
    Object.assign(this, { file, manager });
    this.transport = { authorize, send };
    const saved = readJson(file, []);
    this.entries = Array.isArray(saved) ? saved : [];
    this.starting = new Set();
    this.editTimers = new Map();
    this.scheduled = new Set();
    this.closed = false;
    this.revision = Date.now();
    this.order = 0;
    this.entries = this.entries
      .filter(entry => manager.items.has(entry.conversationId) && !this.committed(entry))
      .map((entry, index) => this.normalize(entry, index))
      .sort(compareEntries);
    for (const entry of this.entries) {
      this.order = Math.max(this.order, entry.order);
      if (entry.state === 'editing') {
        delete entry.editToken;
        entry.state = 'paused';
        entry.error = 'Editing was interrupted. Review the message before resuming.';
      } else {
        entry.state = 'paused';
        entry.error = 'Computer restarted. Review and resume the queue.';
      }
    }
    this.save();
  }

  normalize(entry, index = 0) {
    const source = entry.source === 'desktop' ? 'desktop' : 'mobile';
    const at = Number.isFinite(entry.at) ? entry.at : Date.now() + index;
    return {
      ...entry,
      source,
      payload: entry.payload && typeof entry.payload === 'object' ? entry.payload : {},
      state: QUEUE_STATES.has(entry.state) ? entry.state : 'queued',
      at,
      order: Number.isFinite(entry.order) ? entry.order : at + index,
    };
  }

  setTransport({ authorize, send } = {}) {
    this.transport = { authorize, send };
  }

  nextOrder(at = Date.now()) {
    this.order = Math.max(Number(at) || Date.now(), this.order + 1);
    return this.order;
  }

  save() { writeJson(this.file, this.entries); }

  committed(entry) {
    const conversation = this.manager.items.get(entry.conversationId);
    return conversation && this.manager.rawRows(conversation).some(row => row.queueId === entry.id);
  }

  view(id, { source, redactAttachments = false } = {}) {
    return this.entries
      .filter(entry => entry.conversationId === id && (!source || entry.source === source))
      .sort(compareEntries)
      .map(entry => {
        const payload = entry.payload || {};
        const desktop = entry.source === 'desktop';
        // The host desktop editor must retain full attachment paths for every
        // queued source so editing a phone-queued message can preserve or
        // replace its files. Remote device responses always redact them.
        const attachments = !redactAttachments
          ? (payload.attachments || []).map(file => ({ ...file }))
          : (payload.attachments || []).map(file => ({ name: file.name, isImage: file.isImage === true }));
        return {
          id: entry.id,
          source: entry.source,
          text: desktop
            ? payload.displayText ?? payload.text ?? ''
            : payload.displayText ?? payload.prompt ?? '',
          state: entry.state,
          at: entry.at,
          order: entry.order,
          ...(entry.error ? { error: entry.error } : {}),
          ...(entry.state === 'editing' ? {
            editingBy: entry.editingBy === 'desktop' ? 'desktop' : 'mobile',
            editExpiresAt: entry.editExpiresAt,
          } : {}),
          ...(desktop && !redactAttachments ? { displayText: payload.displayText ?? payload.text ?? '' } : {}),
          attachments,
        };
      });
  }

  changed(id) {
    this.save();
    this.revision++;
    if (this.manager.items.has(id)) this.manager.onEvent({ type: 'conversation:remote-queue', session_id: id, ...this.snapshot(id) });
  }

  snapshot(id, options) {
    return { queue: this.view(id, options), queueVersion: this.revision };
  }

  add(deviceId, id, payload) {
    return this.addEntry({ id, source: 'mobile', deviceId, payload });
  }

  addDesktop(id, payload) {
    return this.addEntry({ id, source: 'desktop', payload });
  }

  addEntry({ id, source, deviceId, payload }) {
    if (this.closed) fail(409, 'Camellia is closing');
    if (this.entries.length >= 200 || this.view(id).length >= 50) fail(409, 'Message queue is full');
    const paused = this.entries.some(entry => entry.conversationId === id && ['paused', 'failed'].includes(entry.state));
    const at = Date.now();
    const entry = {
      id: randomUUID(),
      conversationId: id,
      source,
      ...(deviceId ? { deviceId } : {}),
      payload,
      state: paused ? 'paused' : 'queued',
      at,
      order: this.nextOrder(at),
    };
    this.entries.push(entry);
    this.entries.sort(compareEntries);
    try { this.changed(id); }
    catch (error) {
      const index = this.entries.indexOf(entry);
      if (index >= 0) this.entries.splice(index, 1);
      throw error;
    }
    this.schedule(id);
    return { ok: true, state: entry.state, queueId: entry.id, ...this.snapshot(id) };
  }

  remove(id, queueId, { source } = {}) {
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || source && entry.source !== source) fail(409, 'Queued message changed; refresh before removing it');
    if (entry.state === 'editing') fail(409, 'This message is being edited');
    if (entry.state === 'starting') fail(409, 'This message is already starting');
    const index = this.entries.indexOf(entry);
    this.entries.splice(index, 1);
    try { this.changed(id); }
    catch (error) {
      this.entries.splice(index, 0, entry);
      this.entries.sort(compareEntries);
      throw error;
    }
    this.schedule(id);
    return { ok: true, ...this.snapshot(id) };
  }

  // Either device can edit in place without changing ownership or queue order.
  edit(id, queueId, text, expectedText, { source } = {}) {
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || source && entry.source !== source
      || typeof expectedText !== 'string'
      || (entry.payload.displayText ?? entry.payload.text ?? entry.payload.prompt ?? '') !== expectedText)
      fail(409, 'Queued message changed; refresh before editing it');
    if (entry.state === 'editing') fail(409, 'This message is being edited');
    if (entry.state === 'starting') fail(409, 'This message is already starting');
    if (typeof text !== 'string' || !text.trim() || text.length > 16_000) fail(400, 'Enter a message of at most 16000 characters');
    const previous = entry.payload;
    const prompt = String(previous.prompt || '');
    const original = String(previous.text ?? previous.displayText ?? previous.prompt ?? '');
    // Desktop display text can be a card label, while text contains the actual
    // prompt. Keep the prepared attachment context after that original text.
    const boundary = original.length || prompt.indexOf('\n\n');
    const suffix = boundary >= 0 ? prompt.slice(boundary) : '';
    entry.payload = { ...previous, prompt: text.trim() + suffix, displayText: text.trim(),
      ...(entry.source === 'desktop' ? { text: text.trim() } : {}) };
    try { this.changed(id); }
    catch (error) { entry.payload = previous; throw error; }
    return { ok: true, ...this.snapshot(id) };
  }

  // Opening an editor takes a lease on this exact queue entry. While it is
  // held the ordered queue cannot pass this message, so a turn finishing in
  // the middle of an edit cannot send the old text.
  beginEdit(id, queueId, expectedText, { source, deviceId } = {}) {
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || source && entry.source !== source
      || typeof expectedText !== 'string'
      || (entry.payload.displayText ?? entry.payload.text ?? entry.payload.prompt ?? '') !== expectedText)
      fail(409, 'Queued message changed; refresh before editing it');
    if (entry.state === 'starting') fail(409, 'This message is already starting');
    if (entry.state === 'editing') {
      // A retry of the same request is idempotent. Give the caller the same
      // lease instead of making it impossible to recover after a lost reply.
      if (entry.editingBy === source && entry.editingDeviceId === deviceId && entry.editToken)
        return { ok: true, editToken: entry.editToken, ...this.snapshot(id) };
      fail(409, 'This message is being edited on another device');
    }
    // Paused and failed entries remain editable: taking the lease only
    // prevents the ordered queue from passing them. Their state is restored
    // after the edit so resuming the queue still acts deliberately.
    const editToken = randomUUID();
    const editExpiresAt = Date.now() + EDIT_LEASE_MS;
    entry.editPriorState = ['paused', 'failed'].includes(entry.state) ? entry.state : 'queued';
    entry.state = 'editing';
    entry.editToken = editToken;
    entry.editingBy = source === 'desktop' ? 'desktop' : 'mobile';
    entry.editingDeviceId = deviceId;
    entry.editExpiresAt = editExpiresAt;
    delete entry.error;
    try { this.changed(id); }
    catch (error) {
      entry.state = ['paused', 'failed'].includes(entry.editPriorState) ? entry.editPriorState : 'queued';
      delete entry.editToken; delete entry.editingBy; delete entry.editingDeviceId; delete entry.editExpiresAt;
      delete entry.editPriorState;
      throw error;
    }
    this.editTimers.set(entry.id, setTimeout(() => this.expireEdit(id, entry.id, editToken), EDIT_LEASE_MS));
    return { ok: true, editToken, ...this.snapshot(id) };
  }

  saveEdit(id, queueId, text, editToken, { source, deviceId, attachments, preparedPrompt } = {}) {
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || source && entry.source !== source) fail(409, 'Queued message changed; refresh before editing it');
    if (entry.state === 'starting') fail(409, 'This message is already starting');
    if (entry.state !== 'editing' || !editToken || entry.editToken !== editToken
      || entry.editingBy !== source || entry.editingDeviceId !== deviceId)
      fail(409, 'This edit is no longer active; reopen the message before saving');
    if (typeof text !== 'string' || text.length > 16_000) fail(400, 'Enter a message of at most 16000 characters');
    if (preparedPrompt !== undefined && (typeof preparedPrompt !== 'string' || !preparedPrompt.trim() || preparedPrompt.length > 200_000))
      fail(400, 'The message is too large to send');
    if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length > 50
      || attachments.some(file => !file || typeof file !== 'object' || typeof file.path !== 'string' || !file.path
        || typeof file.name !== 'string' || !file.name))) {
      fail(400, 'Invalid queued attachments');
    }
    if (!text.trim() && !(attachments || entry.payload.attachments || []).length) fail(400, 'Enter a message first');
    const previous = entry.payload;
    const previousPrompt = String(previous.prompt || '');
    const original = String(previous.text ?? previous.displayText ?? previous.prompt ?? '');
    const boundary = original.length || previousPrompt.indexOf('\n\n');
    const suffix = boundary >= 0 ? previousPrompt.slice(boundary) : '';
    const nextPrompt = typeof preparedPrompt === 'string' ? preparedPrompt
      : attachments === undefined ? text.trim() + suffix : text.trim();
    const nextAttachments = attachments === undefined ? previous.attachments : attachments.map(file => ({ ...file }));
    entry.payload = { ...previous, prompt: nextPrompt, displayText: text.trim(),
      ...(nextAttachments === undefined ? {} : { attachments: nextAttachments }),
      ...(entry.source === 'desktop' ? { text: text.trim() } : {}) };
    const previousState = entry.editPriorState || 'queued';
    entry.state = previousState;
    delete entry.editToken; delete entry.editingBy; delete entry.editingDeviceId; delete entry.editExpiresAt;
    delete entry.editPriorState;
    delete entry.error;
    try { this.changed(id); }
    catch (error) {
      entry.payload = previous;
      entry.state = 'editing'; entry.editToken = editToken;
      entry.editingBy = source; entry.editingDeviceId = deviceId;
      entry.editPriorState = previousState;
      throw error;
    }
    this.clearEditTimer(entry.id);
    // Releasing the lease must immediately make the head eligible again.
    // Otherwise a drain that started while the editor held it would return
    // without scheduling a replacement.
    if (entry.state === 'queued') setImmediate(() => { this.schedule(id); });
    return { ok: true, ...this.snapshot(id) };
  }

  cancelEdit(id, queueId, editToken, { source, deviceId } = {}) {
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || source && entry.source !== source) fail(409, 'Queued message changed; refresh before editing it');
    if (entry.state !== 'editing' || !editToken || entry.editToken !== editToken
      || entry.editingBy !== source || entry.editingDeviceId !== deviceId) return { ok: true, ...this.snapshot(id) };
    const priorState = entry.editPriorState || 'queued';
    entry.state = priorState;
    delete entry.editToken; delete entry.editingBy; delete entry.editingDeviceId; delete entry.editExpiresAt;
    delete entry.editPriorState;
    this.clearEditTimer(entry.id);
    this.changed(id);
    if (priorState === 'queued') setImmediate(() => { this.schedule(id); });
    return { ok: true, ...this.snapshot(id) };
  }

  clearEditTimer(queueId) {
    const timer = this.editTimers.get(queueId);
    if (timer) clearTimeout(timer);
    this.editTimers.delete(queueId);
  }

  // An abandoned editor must not leave an unsent message blocking the queue
  // forever. Expiry pauses it for review instead of silently sending the old
  // text, which is the same rule used for a failed handoff.
  expireEdit(id, queueId, editToken) {
    this.clearEditTimer(queueId);
    if (this.closed) return;
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || entry.state !== 'editing' || entry.editToken !== editToken) return;
    entry.state = 'paused';
    entry.error = 'Editing timed out. Review the message before resuming the queue.';
    delete entry.editToken; delete entry.editingBy; delete entry.editingDeviceId; delete entry.editExpiresAt;
    delete entry.editPriorState;
    this.changed(id);
  }

  takeDesktop(id, queueId) {
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId && entry.source === 'desktop');
    if (!entry) fail(409, 'Queued message changed; refresh before editing it');
    if (entry.state === 'editing') fail(409, 'This message is being edited');
    if (entry.state === 'starting') fail(409, 'This message is already starting');
    const index = this.entries.indexOf(entry);
    this.entries.splice(index, 1);
    try { this.changed(id); }
    catch (error) {
      this.entries.splice(index, 0, entry);
      this.entries.sort(compareEntries);
      throw error;
    }
    return {
      ok: true,
      entry: {
        id: entry.id,
        text: entry.payload.text ?? entry.payload.displayText ?? entry.payload.prompt ?? '',
        displayText: entry.payload.displayText ?? entry.payload.text ?? '',
        attachments: (entry.payload.attachments || []).map(file => ({ ...file })),
      },
      ...this.snapshot(id),
    };
  }

  authorizeEntry(entry, id) {
    if (entry.source === 'desktop') return this.manager.get(id);
    if (typeof this.transport.authorize !== 'function') fail(503, 'Mobile access is not ready');
    return this.transport.authorize(entry.deviceId, id);
  }

  async steer(id, queueId, runId, goalId, { source } = {}) {
    if (this.closed) fail(409, 'Camellia is closing');
    const entry = this.entries.find(entry => entry.conversationId === id && entry.id === queueId);
    if (!entry || source && entry.source !== source) fail(409, 'Queued message changed; refresh before sending it');
    if (entry.state === 'editing') fail(409, 'This message is being edited');
    if (entry.state === 'starting' || this.starting.has(id)) fail(409, 'A queued message is already starting');
    const conversation = this.authorizeEntry(entry, id);
    const active = this.manager.active.get(id);
    const goal = goalId === undefined ? null : this.manager.goalFor(id);
    if (goal) {
      if (typeof goalId !== 'string' || !goalId || goal.goal?.id !== goalId || !goal.armed || goal.goal.phase !== 'active')
        fail(409, 'This goal is no longer active. Refresh before sending the instruction.');
    } else if (!Number.isSafeInteger(runId) || !active || active.facade.gen !== runId)
      fail(409, 'This run is no longer active. The message is still queued; send it after the current turn finishes.');
    this.starting.add(id);
    try {
      entry.state = 'starting'; this.changed(id);
      const payload = { ...entry.payload, sessionId: id, runId, queueId: entry.id, ...(goal ? { goalId } : {}) };
      const result = await (goal ? this.manager.steerGoal(conversation.currentEngine, payload) : this.manager.steer(conversation.currentEngine, payload));
      if (!result.ok) fail(409, result.error || 'The current task cannot accept an insert right now. The message is still queued.');
      const index = this.entries.indexOf(entry);
      if (index >= 0) this.entries.splice(index, 1);
      this.changed(id);
      return { ...result, ...this.snapshot(id) };
    } catch (error) {
      // A committed instruction must never become a second ordinary send, even
      // when saving or publishing its acknowledgement fails.
      if (this.committed(entry)) {
        const index = this.entries.indexOf(entry);
        if (index >= 0) this.entries.splice(index, 1);
      } else {
        entry.state = 'failed';
        entry.error = error.message;
      }
      // A failed handoff may have reached the engine before its connection
      // failed. Require review rather than replaying it when this turn ends.
      this.pause(id);
      this.changed(id);
      throw error;
    } finally {
      this.starting.delete(id);
      this.scheduleIfIdle(id);
    }
  }

  resume(id, { source } = {}) {
    const entries = this.entries.filter(entry => entry.conversationId === id && (!source || entry.source === source));
    for (const entry of entries) if (entry.source === 'mobile') this.authorizeEntry(entry, id);
    for (const entry of entries) if (!['starting', 'editing'].includes(entry.state)) {
      entry.state = 'queued';
      delete entry.error;
    }
    this.changed(id);
    this.schedule(id);
    return { ok: true, ...this.snapshot(id) };
  }

  pause(id, reason = 'Queue paused. Review and resume when ready.', { source } = {}) {
    let changed = false;
    for (const entry of this.entries) if (entry.conversationId === id && entry.state === 'queued'
      && (!source || entry.source === source)) {
      entry.state = 'paused';
      entry.error = reason;
      changed = true;
    }
    for (const entry of this.entries) {
      if (entry.conversationId !== id || entry.state !== 'editing') continue;
      if (source && entry.editingBy !== source) continue;
      this.clearEditTimer(entry.id);
      entry.state = 'paused';
      entry.error = reason;
      delete entry.editToken; delete entry.editingBy; delete entry.editingDeviceId; delete entry.editExpiresAt;
      delete entry.editPriorState;
      changed = true;
    }
    if (changed) this.changed(id);
  }

  revoke(deviceId) {
    if (this.closed) return;
    const affected = new Set();
    for (const entry of this.entries) if (entry.source === 'mobile' && (!deviceId || entry.deviceId === deviceId)
      && entry.state === 'editing') this.clearEditTimer(entry.id);
    for (const entry of this.entries) if (entry.source === 'mobile' && (!deviceId || entry.deviceId === deviceId)
      && !['starting', 'editing'].includes(entry.state)) {
      entry.state = 'paused';
      entry.error = 'Remote access changed. Review the queue before resuming.';
      affected.add(entry.conversationId);
    }
    for (const entry of this.entries) if (entry.source === 'mobile' && (!deviceId || entry.deviceId === deviceId)
      && entry.state === 'editing') {
      entry.state = 'paused';
      entry.error = 'Remote access changed. Review the queue before resuming.';
      delete entry.editToken; delete entry.editingBy; delete entry.editingDeviceId; delete entry.editExpiresAt;
      delete entry.editPriorState;
      affected.add(entry.conversationId);
    }
    for (const id of affected) this.changed(id);
  }

  schedule(id) {
    if (this.closed || this.scheduled.has(id) || this.starting.has(id) || !this.entries.some(entry => entry.conversationId === id)) return;
    this.scheduled.add(id);
    // Let result/goal/cancellation handlers finish before deciding to send.
    setImmediate(() => {
      this.scheduled.delete(id);
      void this.drain(id).catch(error => this.manager.log(error.message));
    });
  }

  async sendDesktop(id, entry) {
    const conversation = this.manager.get(id);
    const payload = { ...entry.payload, sessionId: id, queueId: entry.id };
    const goal = payload.goalId ? this.manager.goalFor(id) : null;
    if (goal && goal.goal?.id === payload.goalId && goal.armed && goal.goal.phase === 'active')
      return this.manager.steerGoal(conversation.currentEngine, payload);
    delete payload.goalId;
    return this.manager.send(conversation.currentEngine, payload);
  }

  async drain(id) {
    if (this.closed || this.manager.goalToolsClosed || this.starting.has(id) || this.manager.busy(id)) return;
    const entry = this.entries.find(entry => entry.conversationId === id);
    // Never skip a paused, failed or in-flight earlier entry: the queue is one
    // ordered stream even when the next item comes from a different source.
    if (!entry || entry.state !== 'queued') return;
    this.starting.add(id);
    try {
      this.authorizeEntry(entry, id);
      entry.state = 'starting';
      this.changed(id);
      const result = entry.source === 'desktop'
        ? await this.sendDesktop(id, entry)
        : await this.transport.send(entry.deviceId, id, { ...entry.payload, queueId: entry.id });
      if (!result.ok) throw new Error(result.error || 'Could not start the queued message');
      const index = this.entries.indexOf(entry);
      if (index >= 0) this.entries.splice(index, 1);
      this.changed(id);
      // A stopped or failed turn must not quietly launch the next request.
      result.done?.then(outcome => {
        if (this.closed) return;
        if (outcome.is_error || outcome.subtype === 'stopped') this.pause(id);
        else this.schedule(id);
      }).catch(error => { if (!this.closed) this.pause(id, error.message); });
    } catch (error) {
      if (this.committed(entry)) {
        const index = this.entries.indexOf(entry);
        if (index >= 0) this.entries.splice(index, 1);
      } else {
        entry.state = 'failed';
        entry.error = error.message;
      }
      this.pause(id);
      this.changed(id);
    } finally {
      this.starting.delete(id);
      this.scheduleIfIdle(id);
    }
  }

  scheduleIfIdle(id) {
    if (this.entries.find(entry => entry.conversationId === id)?.state === 'queued' && !this.manager.busy(id)) this.schedule(id);
  }

  close() { this.closed = true; }

  discard(id) {
    this.entries = this.entries.filter(entry => entry.conversationId !== id);
    this.changed(id);
  }
}

module.exports = { RemoteMessageQueue };
