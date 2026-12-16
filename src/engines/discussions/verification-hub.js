'use strict';

const { bindingFingerprint } = require('./capabilities');

function cancelledError() {
  return Object.assign(new Error('Discussion cancelled'), { name: 'AbortError' });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  promise.catch(() => {});
  return { promise, resolve, reject };
}
function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelledError());
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

// One online verification may serve several groups, pickers and sends. Each
// caller owns a detachable subscription; canceling one waiter must not abort a
// check that another caller still needs.
class VerificationHub {
  constructor({ verify, cancel, onError = () => {} }) {
    this.verify = verify;
    this.cancelCheck = cancel;
    this.onError = onError;
    this.slots = new Map();
  }

  subscribe(binding, { signal = null } = {}) {
    const key = bindingFingerprint(binding);
    const waiter = deferred();
    waiter.key = key;
    waiter.binding = binding;
    waiter.done = false;
    waiter.queued = false;
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { active: null, after: [] };
      this.slots.set(key, slot);
    }
    if (slot.active && !slot.active.orphaned) {
      slot.active.waiters.add(waiter);
    } else if (slot.active) {
      // Never start a second verify against the same resources while the old
      // one is still draining. The replacement waits for its settlement.
      waiter.queued = true;
      slot.after.push(waiter);
    } else {
      this.start(key, slot, [waiter]);
    }
    return {
      promise: abortable(waiter.promise, signal),
      cancel: () => this.cancel(key, slot, waiter, Boolean(signal)),
    };
  }

  start(key, slot, waiters) {
    const active = { waiters: new Set(waiters), orphaned: false, settled: false, promise: null };
    slot.active = active;
    active.promise = Promise.resolve().then(() => this.verify(waiters[0].binding)).then(
      value => this.finish(key, slot, active, null, value),
      error => this.finish(key, slot, active, error),
    );
    active.promise.catch(() => {});
  }

  finish(key, slot, active, error, value) {
    if (active.settled) return;
    active.settled = true;
    for (const waiter of active.waiters) {
      if (waiter.done) continue;
      waiter.done = true;
      if (error) waiter.reject(error);
      else waiter.resolve(value);
    }
    active.waiters.clear();
    if (slot.active === active) slot.active = null;
    const next = slot.after.splice(0).filter(waiter => !waiter.done);
    if (next.length) this.start(key, slot, next);
    else if (!slot.active && this.slots.get(key) === slot) this.slots.delete(key);
    if (error && error.name !== 'AbortError') {
      try { this.onError(error); } catch { /* observer errors do not own verification */ }
    }
  }

  cancel(key, slot, waiter, aborted = false) {
    if (waiter.done) return;
    waiter.done = true;
    if (!aborted) waiter.reject(cancelledError());
    const active = slot.active;
    if (waiter.queued) {
      slot.after = slot.after.filter(row => row !== waiter);
      return;
    }
    if (!active || active.settled) return;
    active.waiters.delete(waiter);
    if (active.waiters.size || active.orphaned) return;
    // Keep the old check fenced off from new callers while it drains. A new
    // subscriber waits for that settlement and starts a fresh verification.
    active.orphaned = true;
    try { this.cancelCheck(key); } catch (error) { try { this.onError(error); } catch { /* no lifecycle change */ } }
  }

  async drain(key) {
    const slot = this.slots.get(key);
    if (!slot?.active) return;
    try { await slot.active.promise; } catch { /* the waiter already saw the error */ }
  }

  async shutdown() {
    for (const [key, slot] of this.slots) {
      for (const waiter of slot.after.splice(0)) {
        if (waiter.done) continue;
        waiter.done = true;
        waiter.reject(cancelledError());
      }
      if (!slot.active || slot.active.settled) continue;
      slot.active.orphaned = true;
      for (const waiter of slot.active.waiters) {
        if (waiter.done) continue;
        waiter.done = true;
        waiter.reject(cancelledError());
      }
      slot.active.waiters.clear();
      try { this.cancelCheck(key); } catch (error) { try { this.onError(error); } catch { /* drain still required */ } }
    }
    await Promise.allSettled([...this.slots.values()].map(slot => slot.active?.promise).filter(Boolean));
  }
}

module.exports = { VerificationHub };
