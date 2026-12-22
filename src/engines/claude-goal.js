'use strict';

const fs = require('node:fs');
const { readRecoverableJson, writeJson } = require('../shared/json-store');

// A goal may wait for an external job, but an unchecked model-provided value
// must never exceed Node's timer range or turn into a one-millisecond loop.
const MAX_WAIT_MS = 60 * 60 * 1000;
const MAX_TIMER_MS = 0x7fffffff;
const BUSY_RETRY_MS = 5000;
const MAX_VERIFICATION_ATTEMPTS = 3;
const MIN_VERIFICATION_DEADLINE_MS = 30 * 1000;
const MAX_VERIFICATION_DEADLINE_MS = 10 * 60 * 1000;

// One driver owns its saved goal, continuation timer and in-flight turn.
// Loading a saved goal never grants permission to continue automatically.
class ClaudeGoal {
  constructor({ file, getSession, ensureSession, resolveWorkspace, onChange, log, onLoadError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, verifyCompletion, isBusy, verificationTimeoutMs }) {
    Object.assign(this, { file, getSession, ensureSession, resolveWorkspace, onChange, log, onLoadError, setTimer, clearTimer, now, verifyCompletion, isBusy, verificationTimeoutMs });
    this.goal = null;
    this.armed = false;
    this.timer = null;
    this.owner = null;
    this.verification = null;
    this.verificationTimer = null;
    this.storageError = null;
    this.loadError = null;
  }

  load() {
    this.cancelTimer(); this.owner = null; this.storageError = null;
    this.cancelVerification();
    this.loadError = null; this.goal = null;
    try {
      const saved = readRecoverableJson(this.file(), null, this.onLoadError, value => value === null || typeof value?.objective === 'string');
      if (saved && typeof saved.objective === 'string') {
        this.goal = { ...saved, waiting: null, waitStreak: 0, lastWait: null };
        if (saved.phase === 'active') {
          // Count only time known to have elapsed before shutdown, never time offline.
          Object.assign(this.goal, this.stoppedClock(saved.updatedAt), { phase: 'paused' });
        }
      }
    }
    catch (err) { this.loadError = err; this.onLoadError(err); this.log(`goal: load failed: ${err.message}`); }
    this.armed = false;
  }

  view() { return this.goal ? { ...this.goal, armed: this.armed, ...(this.storageError ? { storageError: this.storageError.message } : {}) } : null; }

  publish() {
    try {
      if (this.loadError) throw this.loadError;
      if (this.goal) writeJson(this.file(), this.goal);
      else {
        try { fs.unlinkSync(this.file()); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    } catch (err) {
      this.storageError = new Error('Could not save goal state: ' + err.message, { cause: err });
      this.log(this.storageError.message); return false;
    }
    this.storageError = null;
    this.onChange(this.view());
    return true;
  }

  storageFailure() {
    const session = this.ownedSession();
    this.armed = false; this.owner = null; this.cancelTimer(); this.cancelVerification();
    if (this.goal?.phase === 'active') Object.assign(this.goal, this.stoppedClock(), { phase: 'blocked', verifying: null, waiting: null,
      blockedReason: { code: 'storage-error', message: this.storageError.message } });
    this.onChange(this.view(), this.storageError.message);
    this.interrupt(session);
    return { ok: false, goal: this.view(), error: this.storageError.message };
  }

  touch(patch) {
    const previous = { ...this.goal };
    Object.assign(this.goal, patch, { updatedAt: this.now() });
    if (!this.publish()) {
      for (const key of Object.keys(this.goal)) delete this.goal[key];
      Object.assign(this.goal, previous); this.storageFailure(); return false;
    }
    return true;
  }

  cancelTimer() {
    this.clearTimer(this.timer);
    this.timer = null;
  }

  cancelVerification() {
    const verification = this.verification;
    if (this.verificationTimer) {
      this.clearTimer(this.verificationTimer);
      this.verificationTimer = null;
    }
    this.verification = null;
    verification?.abort();
  }

  schedule(delay, action = () => this.drive()) {
    this.cancelTimer();
    if (this.armed && this.goal?.phase === 'active') {
      const wait = Math.max(1, Math.min(Number.isFinite(delay) ? delay : MAX_WAIT_MS, MAX_WAIT_MS));
      this.timer = this.setTimer(action, Math.min(wait, MAX_TIMER_MS));
    }
  }

  busy() {
    try { return Boolean(this.getSession()?.running || this.isBusy?.()); }
    catch { return true; }
  }

  start(payload, { adoptSession } = {}) {
    if (adoptSession && (this.getSession() !== adoptSession || !adoptSession.running)) return { ok: false, error: 'The current turn is no longer available' };
    if (this.busy() && !adoptSession) return { ok: false, error: "Wait for the response to finish or stop it before starting a goal" };
    const objective = String(payload.objective || '').trim();
    if (!objective) return { ok: false, error: "Goal cannot be empty" };
    if (this.goal && this.goal.phase !== 'complete') return { ok: false, error: "An unfinished goal already exists. Complete or clear it first." };
    this.cancelVerification();
    const previous = this.goal;
    this.goal = {
      id: 'goal-' + this.now().toString(36), objective, phase: 'active', revision: 0, lastRevision: null,
      criterion: String(payload.criterion || '').trim() || null,
      roundsStarted: adoptSession ? 1 : 0, createdAt: this.now(), updatedAt: this.now(),
      elapsedMs: 0, activeSince: this.now(),
      blockedReason: null, errorStreak: 0, lastErrorSubtype: null,
      blockerStreak: 0, lastBlocker: null,
      waiting: null, waitStreak: 0, lastWait: null,
      verifyStreak: 0, lastVerify: null, verifying: null, verified: null,
      verification: null,
      sessionId: payload.sessionId || null, workspaceId: this.resolveWorkspace(payload),
      ...(payload.engine ? { engine: payload.engine } : {}),
    };
    this.armed = true;
    this.owner = adoptSession ? { goalId: this.goal.id, gen: adoptSession.gen } : null;
    if (!this.publish()) { this.goal = previous; this.owner = null; return this.storageFailure(); }
    if (!adoptSession) this.schedule(100);
    return { ok: true, goal: this.view() };
  }

  revise(payload) {
    if (!this.goal) return { ok: false, error: 'No current goal' };
    if (this.goal.phase === 'complete') return { ok: false, error: 'This goal is already complete. Start a new goal to do more work.' };
    const hasObjective = Object.hasOwn(payload, 'objective'), hasCriterion = Object.hasOwn(payload, 'criterion');
    if (!hasObjective && !hasCriterion) return { ok: false, error: 'Provide an objective or criterion to revise the goal' };
    if (hasObjective && (typeof payload.objective !== 'string' || !payload.objective.trim())) return { ok: false, error: 'Goal cannot be empty' };
    if (hasCriterion && typeof payload.criterion !== 'string') return { ok: false, error: 'Invalid completion criterion' };
    if (typeof payload.reason !== 'string' || !payload.reason.trim() || typeof payload.user_request !== 'string' || !payload.user_request.trim())
      return { ok: false, error: 'A goal revision requires a reason and user_request' };
    const objective = hasObjective ? payload.objective.trim() : this.goal.objective;
    const criterion = hasCriterion ? payload.criterion.trim() || null : this.goal.criterion || null;
    if (objective === this.goal.objective && criterion === (this.goal.criterion || null)) return { ok: true, updated: false, goal: this.view() };
    this.cancelTimer();
    this.cancelVerification();
    const saved = this.touch({ objective, criterion, revision: (this.goal.revision || 0) + 1,
      lastRevision: { at: this.now(), reason: payload.reason.trim(), userRequest: payload.user_request.trim(),
        previousObjective: this.goal.objective, previousCriterion: this.goal.criterion || null },
      blockedReason: null, errorStreak: 0, lastErrorSubtype: null, blockerStreak: 0, lastBlocker: null,
      waiting: null, waitStreak: 0, lastWait: null,
      verifyStreak: 0, lastVerify: null, verifying: null, verified: null, verification: null, manualComplete: false });
    if (!saved) return { ok: false, goal: this.view(), error: this.storageError.message };
    if (this.armed && !this.ownedSession()?.running) this.schedule(100);
    return { ok: true, updated: true, goal: this.view() };
  }

  setPhase(phase, { interrupt = true, manual = false } = {}) {
    if (!this.goal) return { ok: false, error: "No current goal" };
    const session = this.ownedSession();
    this.armed = false;
    this.cancelTimer();
    this.cancelVerification();
    const saved = this.touch({ ...this.stoppedClock(), phase, blockedReason: null, verifying: null,
      ...(phase === 'complete' ? { manualComplete: manual === true, verified: manual ? null : this.goal.verified || null } : {}),
      waiting: null, waitStreak: 0, lastWait: null });
    if (saved && interrupt) this.interrupt(session);
    return { ok: saved, goal: this.view(), ...(!saved ? { error: this.storageError.message } : {}) };
  }

  resume({ adoptSession, engine, carryFindings = false } = {}) {
    if (!this.goal) return { ok: false, error: "No current goal" };
    if (this.goal.phase === 'complete') return { ok: false, error: "This goal is already complete. Start a new goal to do more work." };
    if (adoptSession && (this.getSession() !== adoptSession || !adoptSession.running)) return { ok: false, error: 'The current turn is no longer available' };
    if (this.busy() && !adoptSession) return { ok: false, error: "Wait for the response to finish or stop it before resuming the goal" };
    if (this.armed) {
      if (adoptSession && this.ownedSession() !== adoptSession) return { ok: false, error: 'Another turn owns the active goal' };
      return { ok: true, resumed: false, goal: this.view() };
    }
    this.cancelTimer();
    this.cancelVerification();
    const alreadyCounted = adoptSession && this.ownedSession() === adoptSession;
    this.armed = true;
    this.owner = adoptSession ? { goalId: this.goal.id, gen: adoptSession.gen } : null;
    if (!this.touch({ phase: 'active', activeSince: this.now(), roundsStarted: this.goal.roundsStarted + (adoptSession && !alreadyCounted ? 1 : 0),
      ...(adoptSession && engine ? { engine } : {}), blockedReason: null, errorStreak: 0, lastErrorSubtype: null,
      blockerStreak: 0, lastBlocker: null, waiting: null, waitStreak: 0, lastWait: null, verifying: null,
      verifyStreak: 0, lastVerify: null, ...(carryFindings ? {} : { verification: null }) }))
      return { ok: false, goal: this.view(), error: this.storageError.message };
    if (!adoptSession) this.schedule(100);
    return { ok: true, resumed: true, goal: this.view() };
  }

  retryVerification() {
    if (!this.goal) return { ok: false, error: 'No current goal' };
    const saved = this.goal.verification;
    if (!saved || typeof saved.report !== 'string' || !saved.report.trim())
      return { ok: false, error: 'There is no saved completion claim to recheck' };
    if (this.isBusy?.()) return { ok: false, error: 'Wait for this conversation to finish or stop it before rechecking' };
    if (this.verification || saved.status === 'running') return { ok: false, error: 'This claim is already being checked' };
    const session = this.getSession();
    if (session?.running || this.isBusy?.()) return { ok: false, error: 'Wait for this conversation to finish or stop it before rechecking' };
    this.cancelTimer();
    this.armed = true;
    this.owner = null;
    if (!this.touch({ phase: 'active', activeSince: this.now(), blockedReason: null, verifying: null, manualComplete: false,
      verifyStreak: 0, lastVerify: null,
      verification: { ...saved, claimId: 'verify-' + this.now().toString(36), attempt: 0, attempts: 0,
        status: 'pending', source: 'retry', completedAt: null } }))
      return { ok: false, goal: this.view(), error: this.storageError.message };
    void this.verify(saved.report, { report: saved.report, assistantSeq: saved.assistantSeq, source: 'retry-only',
      claimId: this.goal.verification.claimId, attempt: 1 });
    return { ok: true, goal: this.view() };
  }

  settleVerification(verdict) {
    if (!this.verification || !this.goal || this.goal.phase !== 'active' || !this.armed) return false;
    return this.finishVerification(this.verification, verdict);
  }

  clear({ interrupt = false } = {}) {
    const session = this.ownedSession();
    const previous = this.goal;
    this.goal = null;
    this.owner = null;
    this.armed = false;
    this.cancelTimer();
    this.cancelVerification();
    const saved = this.publish();
    if (!saved) { this.goal = previous; this.storageFailure(); }
    if (!saved || interrupt) this.interrupt(session);
    return { ok: saved, goal: this.view(), ...(!saved ? { error: this.storageError.message } : {}) };
  }

  detachWorkspace(id) {
    if (this.goal?.workspaceId === id) this.touch({ workspaceId: null });
  }

  rememberSession(session) {
    if (this.owner?.goalId === this.goal?.id && this.owner?.gen === session.gen && session.sessionId && !this.goal.sessionId) {
      this.touch({ sessionId: session.sessionId });
    }
  }

  rememberAssistantSeq(seq) {
    if (!this.goal || !Number.isSafeInteger(seq)) return;
    const record = this.goal.verification;
    if (record && record.assistantSeq == null && ['running', 'pending'].includes(record.status)) {
      this.touch({ verification: { ...record, assistantSeq: seq } });
    }
  }

  setOwnerAssistantSeq(seq) {
    if (!this.owner || !Number.isSafeInteger(seq)) return;
    this.owner.assistantSeq = seq;
  }

  ownedSession() {
    const session = this.getSession();
    return this.owner && this.owner.goalId === this.goal?.id && this.owner.gen === session?.gen ? session : null;
  }

  interrupt(session) {
    if (!session?.running) return;
    try { session.interrupt?.(); }
    catch (error) { this.log(`goal: could not stop current response: ${error.message}`); }
  }

  stoppedClock(at = this.now()) {
    return { elapsedMs: (this.goal.elapsedMs || 0) + (Number.isFinite(this.goal.activeSince)
      ? Math.max(0, at - this.goal.activeSince) : 0), activeSince: null };
  }

  drive(instruction) {
    this.cancelTimer();
    if (!this.armed || this.goal?.phase !== 'active') return false;
    if (this.busy()) {
      if (!instruction) this.schedule(BUSY_RETRY_MS);
      return false;
    }
    if (!instruction && this.goal.waiting?.until > this.now()) {
      this.schedule(this.goal.waiting.until - this.now());
      return false;
    }
    if (instruction) this.cancelVerification();
    const expected = this.goal;
    let created;
    try { created = this.ensureSession({ sessionId: this.goal.sessionId, workspaceId: this.goal.workspaceId }); }
    catch (err) { this.block('workspace-unavailable', err.message); return; }
    if (created && typeof created.then === 'function') {
      return Promise.resolve(created).then(session => this.driveWithSession(session, instruction, expected), err => {
        if (this.armed && this.goal === expected && this.goal?.phase === 'active') this.block('workspace-unavailable', err.message);
        if (instruction) throw err;
        return false;
      });
    }
    return this.driveWithSession(created, instruction, expected);
  }

  driveWithSession(session, instruction, expected) {
    if (!this.armed || this.goal !== expected || this.goal?.phase !== 'active') return false;
    if (this.busy()) {
      if (!instruction) this.schedule(BUSY_RETRY_MS);
      return false;
    }
    if (!this.touch({ roundsStarted: this.goal.roundsStarted + 1, waiting: null,
      ...(instruction ? { verifying: null, waitStreak: 0, lastWait: null } : {}) })) return false;
    this.owner = { goalId: this.goal.id, gen: session.gen };
    try {
      const accepted = session.sendUserMessage(goalPrompt(this.goal), instruction);
      if (accepted) this.rememberSession(session);
      else if (this.busy()) {
        this.owner = null;
        this.touch({ roundsStarted: Math.max(0, this.goal.roundsStarted - 1), errorStreak: 0, lastErrorSubtype: null,
          blockerStreak: 0, lastBlocker: null, waiting: null, waitStreak: 0, lastWait: null });
        if (!instruction) this.schedule(BUSY_RETRY_MS);
      } else this.block('session-unavailable', "Session process is unavailable; cannot continue");
      return accepted;
    } catch (error) {
      if (error?.code === 'session-busy' || this.busy()) {
        this.owner = null;
        this.touch({ roundsStarted: Math.max(0, this.goal.roundsStarted - 1), errorStreak: 0, lastErrorSubtype: null,
          blockerStreak: 0, lastBlocker: null, waiting: null, waitStreak: 0, lastWait: null });
        if (!instruction) this.schedule(BUSY_RETRY_MS);
      } else this.block('session-unavailable', error.message);
      if (instruction) throw error;
    }
  }

  retryBusy() {
    if (!this.armed || this.goal?.phase !== 'active') return false;
    const owned = this.owner?.goalId === this.goal.id;
    if (owned) this.owner = null;
    this.touch({ ...(owned ? { roundsStarted: Math.max(0, this.goal.roundsStarted - 1) } : {}),
      errorStreak: 0, lastErrorSubtype: null, blockerStreak: 0, lastBlocker: null,
      waiting: null, waitStreak: 0, lastWait: null });
    this.schedule(BUSY_RETRY_MS);
    return true;
  }

  observeBackgroundTurn() {
    if (!this.armed || this.goal?.phase !== 'active') return false;
    this.owner = null;
    this.schedule(BUSY_RETRY_MS);
    return true;
  }

  block(code, message, patch = {}) {
    if (!this.goal) return;
    this.armed = false;
    this.cancelTimer();
    this.cancelVerification();
    this.touch({ ...this.stoppedClock(), phase: 'blocked', blockedReason: { code, message }, verifying: null, waiting: null, waitStreak: 0, lastWait: null, ...patch });
    this.log(`goal: blocked (${code}): ${message}`);
  }

  handleResult(event) {
    const session = this.getSession();
    if (!this.owner || this.owner.goalId !== this.goal?.id || this.owner.gen !== session?.gen) return;
    const ownerAssistantSeq = this.owner.assistantSeq ?? null;
    this.rememberSession(session);
    this.owner = null;
    if (!this.armed || this.goal.phase !== 'active') return;
    if (event.subtype === 'stopped') { this.setPhase('paused'); return; }
    if (event.is_error) {
      if (event.transientBusy) {
        if (!this.touch({ errorStreak: 0, lastErrorSubtype: null, blockerStreak: 0, lastBlocker: null,
          waiting: null, waitStreak: 0, lastWait: null })) return;
        this.schedule(BUSY_RETRY_MS);
        return;
      }
      const subtype = event.subtype || 'unknown';
      const streak = (this.goal.errorStreak || 0) + 1;
      if (!this.touch({ errorStreak: streak, lastErrorSubtype: subtype, blockerStreak: 0, lastBlocker: null,
        waiting: null, waitStreak: 0, lastWait: null })) return;
      if (streak >= 3) { this.block('repeated-errors', `Execution failed 3 times in a row. ${event.result || subtype}`); return; }
      this.schedule(1200 * streak);
      return;
    }
    const signal = event.goalReport ? { type: event.goalReport.status, reason: event.goalReport.reason } : event.ignoreGoalMarkers ? null : goalSignal(event.result);
    if (signal?.type === 'waiting') {
      const streak = (this.goal.waitStreak || 0) + 1;
      const requested = Number(event.goalReport?.wait_seconds);
      const seconds = Math.max(Number.isFinite(requested) ? Math.min(requested, 3600) : 60,
        Math.min(900, 60 * 2 ** Math.min(streak - 1, 4)));
      const reason = signal.reason || 'Work is still in progress';
      if (!this.touch({ waiting: { reason, until: this.now() + seconds * 1000 }, waitStreak: streak, lastWait: reason,
        blockerStreak: 0, lastBlocker: null, errorStreak: 0, lastErrorSubtype: null })) return;
      this.schedule(seconds * 1000);
      return;
    }
    if (signal?.type === 'complete') {
      if (this.touch({ waiting: null, waitStreak: 0, lastWait: null })) void this.verify(event.goalReport?.reason || event.result, {
        report: event.goalReport ? String(event.goalReport.reason || '') : String(event.result || ''),
        assistantSeq: Number.isSafeInteger(event.assistantSeq) ? event.assistantSeq
          : Number.isSafeInteger(ownerAssistantSeq) ? ownerAssistantSeq : null,
      });
      return;
    }
    if (signal?.type === 'blocked') {
      const streak = (this.goal.blockerStreak || 0) + 1;
      const reason = signal.reason || 'The model reported that it cannot make further progress';
      if (!this.touch({ blockerStreak: streak, lastBlocker: reason, errorStreak: 0, lastErrorSubtype: null,
        waiting: null, waitStreak: 0, lastWait: null })) return;
      if (streak >= 3) { this.block('model-reported', reason); return; }
    } else if (!this.touch({ blockerStreak: 0, lastBlocker: null, errorStreak: 0, lastErrorSubtype: null,
      waiting: null, waitStreak: 0, lastWait: null })) return;
    this.schedule(1200);
  }

  // A completion claim is never taken at face value when a verifier is wired:
  // an independent session checks it against the goal and criterion first.
  async verify(report, { report: fullReport, assistantSeq = null, source = 'agent', claimId: requestedClaimId, attempt: requestedAttempt } = {}) {
    if (!this.goal || this.goal.phase !== 'active' || !this.armed) return;
    if (this.verification) return;
    if (typeof this.verifyCompletion !== 'function') { this.setPhase('complete'); return; }
    const goal = this.goal;
    const verification = new AbortController();
    this.verification = verification;
    const previous = goal.verification;
    const sameClaim = Boolean(previous?.claimId && Number.isSafeInteger(previous.assistantSeq) && previous.assistantSeq === assistantSeq
      && ['rejected', 'inconclusive', 'error', 'running', 'pending'].includes(previous.status));
    const claimId = requestedClaimId || (!requestedAttempt && sameClaim ? previous.claimId : 'verify-' + this.now().toString(36));
    const attempt = Number.isInteger(requestedAttempt) && requestedAttempt > 0 ? requestedAttempt
      : previous?.claimId === claimId ? (previous.attempt || 0) + 1 : 1;
    const claimReport = String(fullReport ?? report ?? '').slice(0, 12000);
    const timeoutMs = Math.max(MIN_VERIFICATION_DEADLINE_MS, Math.min(MAX_VERIFICATION_DEADLINE_MS,
      Number.isFinite(this.verificationTimeoutMs) ? this.verificationTimeoutMs : MIN_VERIFICATION_DEADLINE_MS));
    verification.timedOut = false;
    verification.markTimedOut = () => {
      verification.timedOut = true;
      verification.abort(new Error('Verification timed out'));
    };
    const timer = this.setTimer(() => {
      verification.markTimedOut();
    }, timeoutMs);
    this.verificationTimer = timer;
    verification.claimId = claimId;
    verification.attempt = attempt;
    if (!this.touch({
      verifying: { at: this.now(), report: claimReport.slice(0, 4000), claimId, attempt },
      verification: { ...previous, claimId, report: claimReport, at: previous?.claimId === claimId ? previous.at : this.now(),
        assistantSeq: assistantSeq ?? previous?.assistantSeq ?? null, attempts: attempt, attempt, status: 'running',
        source, ...(previous?.lastReason ? { lastReason: previous.lastReason } : {}) },
    })) { this.clearTimer(timer); return; }
    let verdict;
    try {
      verdict = await this.verifyCompletion({ objective: goal.objective, criterion: goal.criterion || '', report: claimReport }, { signal: verification.signal, claimId, attempt });
    } catch (error) {
      verdict = { status: error?.name === 'AbortError' ? 'cancelled' : 'error', error: error.message, code: error?.code || 'verification-error' };
    } finally {
      this.clearTimer(timer);
      if (this.verificationTimer === timer) this.verificationTimer = null;
    }
    return this.finishVerification(verification, verdict);
  }

  finishVerification(verification, verdict) {
    if (this.verification !== verification || !this.goal || this.goal.phase !== 'active' || !this.armed) return;
    const timedOut = Boolean(verification.timedOut);
    this.verification = null;
    if (!this.touch({ verifying: null })) return;
    const status = verdict?.status || (verdict?.pass === true ? 'pass' : verdict?.pass === false ? 'reject' : timedOut ? 'inconclusive' : 'error');
    const outcome = { pass: 'passed', reject: 'rejected', rejected: 'rejected', inconclusive: 'inconclusive',
      error: 'error', cancelled: 'cancelled' }[status] || 'inconclusive';
    const detail = String(verdict?.detail || verdict?.reason || verdict?.error || '').trim().slice(0, 12000);
    const reason = String(verdict?.reason || verdict?.error || '').trim().slice(0, 2000);
    const diagnostic = { ...(verdict?.diagnostic || {}), ...(verdict?.code ? { code: verdict.code } : {}),
      ...(timedOut ? { code: 'verification-timeout' } : {}) };
    const saved = this.goal.verification || {};
    const claimId = saved.claimId;
    const claimReport = saved.report || '';
    const attempt = saved.attempt || 1;
    const record = { ...saved, claimId, report: claimReport, at: saved.at || this.now(),
      assistantSeq: saved.assistantSeq ?? null, attempts: attempt, attempt, status: outcome,
      ...(diagnostic.code ? { code: diagnostic.code } : {}),
      ...(reason ? { reason } : {}), ...(detail ? { detail } : {}), ...(Object.keys(diagnostic).length ? { diagnostic } : {}),
      completedAt: this.now() };
    if (outcome === 'passed') {
      if (!this.touch({ verifyStreak: 0, lastVerify: null, manualComplete: false, verification: { ...record, status: 'passed' },
        verified: { at: this.now(), evidence: verdict.reason || verdict.detail || '' } })) return;
      this.setPhase('complete');
      return;
    }
    if (outcome === 'rejected') {
      const streak = (this.goal.verifyStreak || 0) + 1;
      const findings = detail || reason || 'The verifier found the goal incomplete';
      if (!this.touch({ verifyStreak: streak, lastVerify: findings, verification: record, errorStreak: 0, lastErrorSubtype: null })) return;
      if (saved.source === 'retry-only') {
        this.block('verification-failed', findings, { verification: record });
        return;
      }
      if (streak >= 3) {
        this.block('verification-failed', findings, { verification: record });
        return;
      }
      this.schedule(1200);
      return;
    }
    if (outcome === 'cancelled' && !timedOut) return;
    // A checker that could not run or reach a verdict is retried without
    // spending a Goal work round or being mistaken for an engine failure.
    if (!this.touch({ verification: record, errorStreak: 0, lastErrorSubtype: null })) return;
    if (attempt >= MAX_VERIFICATION_ATTEMPTS) {
      const code = outcome === 'inconclusive' ? 'verification-inconclusive' : 'verification-error';
      const message = outcome === 'inconclusive'
        ? (reason || 'The independent check did not produce a reliable verdict.')
        : 'Verification could not run after ' + attempt + ' attempts. ' + (detail || reason || '');
      this.block(code, message, { verification: record });
      return;
    }
    this.schedule(1200 * attempt, () => { void this.verify(claimReport, { report: claimReport, assistantSeq: record.assistantSeq,
      source: saved.source === 'retry-only' ? 'retry-only' : 'retry', claimId, attempt: attempt + 1 }); });
  }
}

// ACP can concatenate text blocks without their original separators. Prefer a
// standalone marker, but accept one immediately after sentence punctuation so
// an already-concatenated reply remains parseable. Prose examples such as
// "output <verify:pass>" and fenced or quoted examples stay rejected.
function markerAllowed(line, index) {
  const before = line.slice(0, index);
  if (!before.trim()) return /^ {0,3}$/.test(before);
  if (/^ {0,3}>/.test(line)) return false;
  if (/^ {0,3}["'“”]/.test(line)) return false;
  return /[.!?;:。！？；：]["'”’\])】）]?[ \t]*$/.test(before);
}

function inlineCodeAt(line, index) {
  let open = 0;
  for (let cursor = 0; cursor < index;) {
    if (line[cursor] !== '`') { cursor++; continue; }
    let width = 1;
    while (line[cursor + width] === '`') width++;
    if (!open) open = width;
    else if (open === width) open = 0;
    cursor += width;
  }
  return open !== 0;
}

function statusSignal(result, pattern, collectFollowing = false) {
  let fence = null, signal = null;
  for (const line of String(result || '').split(/\r?\n/)) {
    const delimiter = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length) fence = null;
      continue;
    }
    if (fence) continue;
    const matches = [...line.matchAll(pattern)].filter(match => !inlineCodeAt(line, match.index)
      && markerAllowed(line, match.index));
    if (matches.length) {
      const match = matches.at(-1);
      signal = { type: match[1].toLowerCase(), reason: line.slice(match.index + match[0].length).trim() };
    } else if (signal && collectFollowing && line.trim()) {
      signal.reason += (signal.reason ? '\n' : '') + line.trimEnd();
    }
  }
  return signal;
}

function goalSignal(result) {
  return statusSignal(result, /<goal:(complete|blocked|waiting)>/gi);
}

function goalPrompt(goal) {
  return [
    `[${goal.roundsStarted === 1 ? 'Goal' : 'Goal continuation'}] ${goal.objective}`,
    goal.criterion ? `Completion criterion (the acceptance standard an independent verifier will check): ${goal.criterion}` : null,
    goal.lastRevision ? `The user changed the goal (revision ${goal.revision}): ${goal.lastRevision.reason}. Latest user instruction: ${goal.lastRevision.userRequest}. Work toward the current objective and criterion above.` : null,
    'Keep working autonomously until this goal is fully achieved or a serious blocker prevents further progress. There is no fixed turn limit.',
    'Continue from the existing progress, verify the result, and fix recoverable errors. Do not stop after a plan, a partial result, or one failed approach. Do not repeat completed actions.',
    'Respect the configured permissions and the user\'s instructions. If permission or essential input is required, request it; never bypass it to keep the goal running.',
    'When an external operation is still running and no useful independent work remains, check its state once, report status: "waiting" and a reason with camellia_update_goal, then end the turn. Optionally set wait_seconds (60 to 3600) for an expected completion time. Without Camellia tools, output <goal:waiting> followed by the reason on its own line. Camellia waits 1 minute, then backs off repeated waiting checks to 2, 4, 8 and at most 15 minutes, or longer when requested. Do not sleep or poll repeatedly within the turn.',
    'Keep routine waiting updates brief. Ask for user input only when it is essential; do not repeatedly ask whether to keep monitoring an operation that the user already authorized.',
    goal.lastWait ? `Previous check found work still in progress (${goal.waitStreak} consecutive waiting checks): ${goal.lastWait}. Check once for completion or a meaningful change, then report waiting again if the operation is still running.` : '',
    'Only when all requested work and relevant verification are complete, run objective checks (tests, builds, inspecting changed files), report the concrete evidence, then output <goal:complete> on its own line. Never mark an incomplete goal complete. An independent verifier will review the claim against the goal and criterion; a rejected claim comes back as work to finish.',
    'If a failure, missing essential input or required permission prevents all useful progress, explain what is needed to unblock it and output <goal:blocked> followed by a short reason on its own line. Try reasonable alternatives first. Camellia pauses after three consecutive blocker reports. Treat an operation that is still running as waiting.',
    goal.lastBlocker ? `Previous blocker report (${goal.blockerStreak}/3): ${goal.lastBlocker}. Check whether it can be resolved or independent work remains. If it still blocks all progress, report it again.` : '',
    goal.lastVerify ? `The verifier rejected the completion claim (${goal.verifyStreak}/3): ${goal.lastVerify}. Address these gaps with real changes, then re-verify before claiming completion again.` : '',
    goal.verification?.status === 'rejected' && goal.verification?.detail && goal.verification.detail !== goal.lastVerify
      ? `Latest verification findings:\n${goal.verification.detail}` : '',
    'Do not quote or put status markers in code blocks. Otherwise keep working; Camellia will continue automatically after this response.',
  ].filter(Boolean).join('\n\n');
}

// The verifier runs in a fresh session with no shared history: it judges the
// claim from the workspace state, not from the claimant's narration.
function verifyPrompt({ objective, criterion, report, cwd }) {
  return [
    'You are an independent verifier for an autonomous coding goal. Another agent claims the work below is complete. You share no context with it; trust nothing in the claim and check the workspace yourself.',
    `Goal: ${objective}`,
    criterion ? `Completion criterion: ${criterion}` : null,
    `Working directory: ${cwd}`,
    `The agent's completion claim: ${String(report || '').trim() || '(no evidence reported)'}`,
    'Inspect the files and run objective checks (tests, builds, git diff) as appropriate. Do not modify project files; temporary test artifacts are fine. Do not fix the work — your only job is to judge it.',
    'Then output exactly one verdict: start a line with <verify:pass> and a one-line evidence summary if the goal and every point of the criterion are genuinely met, or start a line with <verify:fail> and a one-line summary followed by the specific gaps that remain. Put a concrete gap on the verdict line itself, then list every additional gap on the following lines.',
  ].filter(Boolean).join('\n\n');
}

function verifySignal(result) {
  return statusSignal(result, /<verify:(pass|fail)>/gi, true);
}

module.exports = { ClaudeGoal, goalPrompt, verifyPrompt, goalSignal, verifySignal };
