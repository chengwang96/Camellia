'use strict';

const { normalize, sum, validSpeed } = require('../shared/composer-usage');
const { outputTokens, hasToken } = require('../shared/composer-speed');

// A single clock in the process that receives the stream. Replaying the IPC
// backlog, switching windows and repainting never start or stop a decode.
class ComposerRun {
  first = null;
  pendingMs = 0;
  calls = 0;
  usage = null;
  speedStats = null;
  accounted = 0;

  get decoding() { return this.first !== null; }

  close(now) {
    if (this.first !== null) this.pendingMs += Math.max(0, now - this.first);
    this.first = null;
  }

  addTime(ms, tokens) {
    if (!(ms > 0) || tokens == null || tokens < 0) return;
    this.speedStats = { decodeMs: (this.speedStats?.decodeMs || 0) + ms,
      decodeTokens: (this.speedStats?.decodeTokens || 0) + tokens };
  }

  capture(event, now = Date.now()) {
    if (event.type === 'stream_event') {
      if (hasToken(event.event)) this.first ??= now;
      return;
    }
    if (event.type === 'gui:tool' || event.type === 'gui:permission' || event.type === 'gui:compaction') {
      this.close(now);
      return;
    }
    const result = event.type === 'result';
    if (!result && event.type !== 'assistant' && !event.stepUsage) return;
    this.close(now);
    if (result) {
      // The result is normally cumulative. Only the as-yet unreported
      // remainder belongs to the pending window(s), even across tool gaps.
      const tokens = outputTokens(normalize(event.usage));
      if (validSpeed(event.speedStats)) this.speedStats = event.speedStats;
      else if (!event.is_error && event.subtype !== 'stopped' && tokens !== null)
        this.addTime(this.pendingMs, tokens - this.accounted);
      this.pendingMs = this.accounted = 0;
      return;
    }
    const usage = normalize(event.stepUsage || event.message?.usage);
    if (!usage) return;
    this.calls++;
    this.usage = sum(this.usage, usage);
    const tokens = outputTokens(usage);
    this.accounted += tokens || 0;
    // ACP delivers already assembled DSH messages. A playback interval is
    // never a measurement of the upstream decode.
    if (event.nativeStep) {
      if (validSpeed(event.nativeStep)) this.addTime(event.nativeStep.decodeMs, event.nativeStep.decodeTokens);
    } else this.addTime(this.pendingMs, tokens);
    this.pendingMs = 0;
  }
}

module.exports = { ComposerRun };
