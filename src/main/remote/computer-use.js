'use strict';

const { createHash } = require('node:crypto');
const { fail } = require('./access');
const { approval } = require('./approvals');

// The remote surface is deliberately narrower than the desktop task view.
// A phone gets enough to understand and answer the task, but not the complete
// accessibility snapshot, full-resolution preview, or internal audit object.
const PREVIEW_BASE64_LIMIT = 1024 * 1024;
const OBSERVATION_TEXT_LIMIT = 8000;
const TIMELINE_LIMIT = 12;
const MAX_TARGETS = 32;

function taskId(task) {
  if (typeof task?.task_id === 'string') return task.task_id;
  return typeof task?.taskId === 'string' ? task.taskId : '';
}

// Approval and confirmation are task-scoped decisions. The fingerprint binds
// the decision to the target and the pending gate, so a stale card cannot
// approve a different task or a replacement confirmation after a reconnect.
function fingerprint(task) {
  return createHash('sha256').update(JSON.stringify({
    taskId: taskId(task),
    kind: task?.kind,
    target: task?.target,
    status: task?.status,
    confirmation: task?.confirmation || null,
  })).digest('hex');
}

function cleanText(value, max) {
  return String(value ?? '').slice(0, max);
}

function preview(value, permission) {
  if (permission !== 'control' || !value || typeof value !== 'object') return null;
  const data = typeof value.data === 'string' ? value.data : '';
  const mimeType = typeof value.mimeType === 'string' ? value.mimeType : '';
  if (!data || !/^image\/(?:png|jpeg|webp)$/.test(mimeType)) return null;
  return { mimeType, data: data.slice(0, PREVIEW_BASE64_LIMIT), truncated: data.length > PREVIEW_BASE64_LIMIT };
}

function observation(value, permission) {
  if (permission !== 'control' || !value || typeof value !== 'object') return null;
  const result = {
    ...(typeof value.title === 'string' ? { title: cleanText(value.title, 300) } : {}),
    ...(typeof value.url === 'string' ? { url: cleanText(value.url, 2048) } : {}),
    ...(typeof value.pageId === 'number' ? { pageId: value.pageId } : {}),
    ...(typeof value.lastAction === 'string' ? { lastAction: cleanText(value.lastAction, 40) } : {}),
  };
  const snapshot = typeof value.snapshot === 'string' ? value.snapshot : '';
  if (snapshot) result.snapshot = snapshot.slice(0, OBSERVATION_TEXT_LIMIT);
  return Object.keys(result).length ? result : null;
}

function confirmation(task) {
  const value = task?.confirmation;
  if (!value || value.settled) return null;
  return {
    id: value.id,
    kind: value.kind,
    ...(value.origin ? { origin: cleanText(value.origin, 512) } : {}),
    ...(value.url ? { url: cleanText(value.url, 2048) } : {}),
    ...(Array.isArray(value.filePaths) ? { filePaths: value.filePaths.slice(0, MAX_TARGETS).map(file => cleanText(file, 4096)) } : {}),
  };
}

function timeline(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(-TIMELINE_LIMIT).map(entry => ({
    at: Number(entry?.at) || 0,
    action: cleanText(entry?.action, 40),
    ...(typeof entry?.result === 'string' ? { result: cleanText(entry.result, 40) } : {}),
    ...(typeof entry?.ok === 'boolean' ? { ok: entry.ok } : {}),
  }));
}

function projectTask(task, permission) {
  if (!task || typeof task !== 'object') return null;
  const target = task.target && typeof task.target === 'object' ? task.target : {};
  const pending = confirmation(task);
  const result = {
    taskId: taskId(task),
    kind: task.kind === 'desktop' ? 'desktop' : 'web',
    status: cleanText(task.status, 40),
    title: cleanText(task.title, 180),
    goal: cleanText(task.goal, 12000),
    startedAt: Number(task.startedAt) || 0,
    updatedAt: Number(task.updatedAt) || 0,
    runId: Number(task.runId) || 0,
    steps: Number(task.steps) || 0,
    summary: cleanText(task.summary, 4000),
    error: cleanText(task.error, 4000),
    target: task.kind === 'desktop'
      ? { kind: 'desktop', ...(target.app ? { app: cleanText(target.app, 512) } : {}),
        ...(Number.isInteger(target.pid) ? { pid: target.pid } : {}),
        ...(Number.isInteger(target.window_id) ? { windowId: target.window_id } : {}) }
      : { kind: 'web', url: cleanText(target.url, 2048) },
    ...(pending ? { confirmation: pending } : {}),
    ...(permission === 'control' && isActionable(task, pending) ? { actionable: true } : {}),
    timeline: timeline(task.timeline),
  };
  const image = preview(task.preview, permission);
  if (image) result.preview = image;
  const last = observation(task.lastObservation, permission);
  if (last) result.lastObservation = last;
  result.fingerprint = fingerprint(result);
  return result;
}

function isActionable(task, pending) {
  if (pending) return ['starting', 'running'].includes(task.status);
  return task.status === 'awaiting_approval';
}

function currentTask(manager, sessionId, permission) {
  const engine = manager?.computerUse;
  if (!engine || typeof engine.view !== 'function') return null;
  let value;
  try { value = engine.view(sessionId); } catch { return null; }
  if (!value || value.status === 'denied') return projectTask(value, permission);
  return projectTask(value, permission);
}

class RemoteComputerUse {
  constructor({ engine, reader, authorize, device }) {
    this.engine = engine;
    this.reader = reader;
    this.authorize = authorize;
    this.device = device;
  }

  project(sessionId, permission) {
    if (!this.engine) return null;
    const task = currentTask(this.reader.manager, sessionId, permission);
    return task || null;
  }

  // Publish a task revision without waiting for a full conversation request.
  view(sessionId, permission = 'control') {
    return this.project(sessionId, permission);
  }

  async perform(deviceId, id, payload) {
    const conversation = this.authorize(deviceId, id);
    const device = this.device?.(deviceId);
    if (!device || device.permission !== 'control') fail(403, 'Control permission required');
    const active = this.reader.manager.recovering.get(id) || this.reader.manager.active.get(id);
    const task = currentTask(this.reader.manager, id, 'control');
    if (!task) fail(409, 'This conversation has no computer-use task');
    if (typeof payload.taskId !== 'string' || payload.taskId !== task.taskId) fail(409, 'The computer-use task changed; refresh before deciding');
    if (payload.fingerprint !== task.fingerprint) fail(409, 'The computer-use request changed; refresh before deciding');
    if (!['approve', 'deny', 'confirm', 'stop', 'take-over'].includes(payload.operation)) fail(400, 'Unsupported computer-use operation');

    // Stop and take-over remain available after the reply ends: a background
    // task is still running and the user must be able to abort it from the
    // phone. Approval and confirmation belong to the live turn instead.
    if (payload.operation === 'stop' || payload.operation === 'take-over') {
      if (payload.operation === 'take-over' && task.kind !== 'desktop') fail(400, 'Only desktop computer use can be taken over');
      const result = payload.operation === 'stop'
        ? await this.engine.stop(id, task.taskId)
        : await this.engine.takeOver(id, task.taskId);
      if (result.ok !== true) fail(409, result.error || 'Computer use could not be stopped');
      return { ...result, state: 'accepted' };
    }

    if (payload.operation !== 'confirm' && (!Number.isSafeInteger(payload.runId) || !active || active.facade.gen !== payload.runId
        || active.cancelled || active.finished))
      fail(409, 'This run is no longer active');
    if (payload.operation !== 'confirm' && task.runId && task.runId !== active?.facade?.gen)
      fail(409, 'This computer-use task belongs to an earlier turn');

    if (payload.operation === 'approve' || payload.operation === 'deny') {
      if (task.status !== 'awaiting_approval') fail(409, 'This computer-use task is not waiting for approval');
      if (payload.operation === 'deny') return { ...await this.engine.deny(id, task.taskId), state: 'accepted' };
      const scope = payload.scope === 'session' ? 'session' : 'once';
      return { ...await this.engine.approve(id, task.taskId, scope), state: 'accepted' };
    }

    const pending = task.confirmation;
    if (!pending) fail(409, 'This computer-use task is not waiting for a confirmation');
    if (typeof payload.confirmationId !== 'string' || payload.confirmationId !== pending.id)
      fail(409, 'This confirmation is no longer pending');
    if (payload.scope === 'session' && pending.kind !== 'origin') fail(400, 'Only website access can be allowed for the session');
    const allow = payload.allow === true;
    return { ...await this.engine.confirm(id, task.taskId, pending.id, allow, payload.scope === 'session' ? 'session' : 'once'),
      state: 'accepted' };
  }
}

module.exports = { RemoteComputerUse, projectTask, fingerprint };
