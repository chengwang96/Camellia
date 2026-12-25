'use strict';

// Coalesce activity into one idle pass. Referenced old files require no timer;
// newly created files and retained backups get a wake-up at their age limit.
class AttachmentMaintenance {
  constructor({ cleanup, sweep = () => cleanup.sweepAttachments(), log = () => {}, delayMs = 30000, now = Date.now,
    isActive = () => false }) {
    Object.assign(this, { cleanup, sweep, log, delayMs, now, isActive });
    this.abort = new AbortController();
    cleanup.signal = cleanup.signal ? AbortSignal.any([cleanup.signal, this.abort.signal]) : this.abort.signal;
    this.version = 0; this.closed = false; this.running = null;
    this.changedAt = 0; this.lastBusyLogAt = 0;
    this.markDirty();
  }
  schedule(delay) {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, Math.max(1, Math.min(delay, 0x7fffffff)));
    this.timer.unref?.();
  }
  markDirty() {
    if (this.closed) return;
    this.version++;
    this.changedAt = this.now();
    // A fresh change should bring forward a wake-up scheduled for file age.
    if (this.ageTimer) { clearTimeout(this.timer); this.timer = null; this.ageTimer = false; }
    this.schedule(this.delayMs);
  }
  async run() {
    if (this.closed || this.running) return;
    clearTimeout(this.timer); this.timer = null; this.ageTimer = false;
    // Do not start a full history walk while a turn, queue upload or goal owns
    // the files. Poll for idle instead of waiting only for another change: the
    // transcript stops changing when a turn ends, so no markDirty arrives.
    if (this.isActive()) { this.schedule(this.delayMs); return; }
    const version = this.version;
    this.running = this.sweep();
    try {
      const result = await this.running;
      if (this.closed) return;
      if (result.files) this.log(`Reclaimed ${result.files} unused managed files (${result.bytes} bytes)`);
      for (const entry of result.errors || []) this.log('Storage maintenance: ' + entry.error);
      if (result.deferred || this.version !== version) this.schedule(this.delayMs);
      else if (result.nextSweepAt) { this.ageTimer = true; this.schedule(result.nextSweepAt - this.now()); }
    } catch (error) {
      if (!this.closed) {
        // A scan that overlapped a live write is expected on this machine: the
        // active transcript, rollout, WAL and a fresh index tail all move while
        // the worker reads them. Retry that case, but do not log it every 30s.
        const busy = /Reference files changed|already running|changed while reading/i.test(error.message || '');
        if (busy) {
          if (this.now() - this.lastBusyLogAt > 10 * 60 * 1000) {
            this.lastBusyLogAt = this.now();
            this.log('Storage maintenance: references changed while reading; retrying after this activity settles');
          }
          // Let the live turn finish before another full walk; a 60s retry can
          // otherwise race the same transcript for every chunk of a long reply.
          const quietFor = this.now() - this.changedAt;
          this.schedule(quietFor < 90000 ? Math.max(this.delayMs, 90000) : this.delayMs);
        } else {
          this.log('Storage maintenance deferred: ' + error.message);
          // Changed references get a new pass; a stable unreadable record waits
          // for another change or manual cleanup instead of rereading forever.
          if (this.version !== version) this.schedule(this.delayMs);
        }
      }
    } finally { this.running = null; }
  }
  async close() {
    this.closed = true; clearTimeout(this.timer); this.timer = null;
    this.abort.abort();
    await this.running?.catch(() => {});
  }
}

module.exports = { AttachmentMaintenance };
