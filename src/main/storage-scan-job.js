'use strict';

const { randomUUID } = require('node:crypto');

// A manual storage scan belongs to the application, not to the Settings
// renderer that started it. Keeping the pending promise and preview in the main
// process lets the user close Settings, keep working, and reopen the page to
// the same progress or completed result.
const fs = require('node:fs');
const path = require('node:path');

const SCAN_FILE = '.storage-scan.json';
const RESULT_FILE = '.storage-scan-result.json';
const PREVIEW_TTL_MS = 30 * 60 * 1000;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; } // These files are disposable. A corrupt preview must not block startup.
}

function saveJson(file, value) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx' });
    fs.renameSync(temporary, file);
    return true;
  } catch { return false; }
  finally { try { fs.unlinkSync(temporary); } catch {} }
}

class StorageScanJob {
  constructor({ cleanup, onChange = () => {}, now = Date.now, id = randomUUID, progressIntervalMs = 250 }) {
    Object.assign(this, { cleanup, onChange, now, id, progressIntervalMs });
    this.scanFile = path.join(cleanup.dataDir, SCAN_FILE);
    this.resultFile = path.join(cleanup.dataDir, RESULT_FILE);
    this.controller = null;
    this.promise = null;
    this.lastProgressAt = 0;
    this.cleanup.onProgress = progress => this.progress(progress);
    this.current = this.resume();
    if (this.current?.state === 'complete') this.scheduleExpiry();
  }

  resume() {
    const saved = readJson(this.scanFile);
    if (saved?.version !== 1 || typeof saved.id !== 'string') return null;
    if (['running', 'cleaning'].includes(saved.state)) {
      return { ...saved, state: 'stopped', phase: 'stopped', error: saved.state === 'cleaning'
        ? 'Cleanup was interrupted. Scan again to check the remaining files.'
        : 'The previous scan stopped before it finished. Start it again.' };
    }
    if (saved.state !== 'complete' || !this.fresh(saved.updatedAt)) return null;
    const preview = readJson(this.resultFile);
    if (preview?.version !== 1 || preview.id !== saved.id || !this.fresh(preview.savedAt)
      || typeof preview.result?.token !== 'string' || !Array.isArray(preview.result?.candidates)
      || !preview.result.candidates.every(row => typeof row?.fingerprint === 'string')) return null;
    return { ...saved, restored: true, result: preview.result, savedAt: preview.savedAt };
  }

  fresh(at) {
    const age = this.now() - at;
    return Number.isFinite(at) && age >= 0 && age <= PREVIEW_TTL_MS;
  }

  scheduleExpiry() {
    clearTimeout(this.expiry);
    const job = this.current;
    this.expiry = setTimeout(() => {
      if (this.current !== job || job.state !== 'complete') return;
      this.status();
      if (job.state === 'expired') this.publish();
    }, Math.max(1, PREVIEW_TTL_MS + 1 - (this.now() - job.savedAt)));
    this.expiry.unref?.();
  }

  status() {
    const job = this.current;
    if (!job) return { state: 'idle' };
    if (job.state === 'complete' && !this.fresh(job.savedAt)) {
      job.state = job.phase = 'expired';
      job.result = null;
      job.error = 'Scan again before cleaning space';
      try { fs.unlinkSync(this.resultFile); } catch {}
    }
    const { result, restored, ...state } = job;
    return { ...state, hasResult: Boolean(result && job.state === 'complete') };
  }

  result() {
    const status = this.status();
    return status.hasResult ? { ok: true, ...this.current.result }
      : { ok: false, error: status.error || 'Scan is not complete' };
  }

  savedPreview(token) {
    if (!this.status().hasResult || !this.current.restored || this.current.result.token !== token) return null;
    return { createdAt: this.current.savedAt, ...this.current.result };
  }

  publish(persist = false) {
    this.current.updatedAt = this.now();
    const state = this.status();
    if (persist) {
      const { detail, outcome, ...summary } = state;
      saveJson(this.scanFile, { ...summary, version: 1 });
    }
    try { this.onChange(state); } catch { /* Closing Settings does not cancel a job. */ }
  }

  progress(update) {
    const job = this.current;
    if (!['running', 'cleaning'].includes(job?.state) || job.cancelled || !update) return;
    const at = this.now();
    if (job.phase === update.phase && at - this.lastProgressAt < this.progressIntervalMs
      && !(update.totalFiles && update.scannedFiles === update.totalFiles)) return;
    this.lastProgressAt = at;
    job.phase = update.phase;
    job.detail = update.detail || '';
    for (const key of ['files', 'scannedFiles', 'scannedBytes', 'reusedBytes', 'totalFiles', 'totalBytes', 'elapsedMs'])
      job[key] = Number.isFinite(update[key]) ? update[key] : 0;
    this.publish();
  }

  complete(result) {
    const job = this.current;
    job.result = result;
    job.savedAt = result.createdAt ?? this.now();
    job.state = job.phase = 'complete';
    job.detail = '';
    // A read-only profile still has a valid in-memory review.
    saveJson(this.resultFile, { version: 1, id: job.id, savedAt: job.savedAt, result });
    this.scheduleExpiry();
  }

  async startAndWait() {
    this.start();
    await this.wait();
    return this.result();
  }

  start() {
    if (this.current?.state === 'running') return this.status();
    if (this.current?.state === 'cleaning' || this.cleanup.running) throw new Error('Space cleanup is already running');
    const controller = this.controller = new AbortController();
    const previous = this.cleanup.signal;
    this.cleanup.signal = previous ? AbortSignal.any([previous, controller.signal]) : controller.signal;
    const job = this.current = { id: this.id(), state: 'running', phase: 'references', startedAt: this.now(), cancelled: false };
    clearTimeout(this.expiry);
    this.lastProgressAt = 0;
    this.publish(true);
    this.promise = (async () => {
      await new Promise(resolve => setImmediate(resolve));
      try {
        controller.signal.throwIfAborted();
        const result = await this.cleanup.scan();
        controller.signal.throwIfAborted();
        this.complete(result);
      } catch (error) {
        job.state = job.phase = controller.signal.aborted ? 'cancelled' : 'error';
        job.error = controller.signal.aborted ? null : error.message;
      } finally {
        this.cleanup.signal = previous;
        this.controller = null;
        this.publish(true);
      }
    })();
    return this.status();
  }

  async clean({ token, selectedGroups, selectedCategories } = {}) {
    if (['running', 'cleaning'].includes(this.current?.state)) throw new Error('Space cleanup is already running');
    if (!this.status().hasResult || this.current.result.token !== token) throw new Error('Scan again before cleaning space');
    const restored = this.savedPreview(token);
    const previous = this.current;
    clearTimeout(this.expiry);
    const job = this.current = { id: this.id(), state: 'cleaning', phase: 'references', startedAt: this.now() };
    this.publish(true);
    try {
      const result = await this.cleanup.clean(token, selectedGroups, restored, selectedCategories);
      job.outcome = { files: result.files, bytes: result.bytes, skipped: result.skipped, errors: result.errors, retry: result.retry };
      if (result.nextPreview) this.complete(result.nextPreview);
      else {
        job.state = job.phase = 'cleaned';
        try { fs.unlinkSync(this.resultFile); } catch {}
      }
      return result;
    } catch (error) {
      if (error.retryable && this.fresh(previous.savedAt)) {
        this.current = previous;
        previous.error = error.message;
        this.scheduleExpiry();
      } else {
        job.state = job.phase = 'error';
        job.error = error.message;
      }
      throw error;
    } finally { this.publish(true); }
  }

  cancel() {
    const job = this.current;
    if (job?.state === 'running' && this.controller && !job.cancelled) {
      job.cancelled = true;
      job.phase = 'cancelling';
      this.controller.abort(new Error('Scan cancelled'));
      this.publish();
    }
    return this.status();
  }

  async wait() {
    if (this.promise) await this.promise;
    return this.status();
  }
}
module.exports = { StorageScanJob };
