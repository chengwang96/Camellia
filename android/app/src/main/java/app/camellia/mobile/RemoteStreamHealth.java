package app.camellia.mobile;

/** Only a usable snapshot completes startup; quiet streams must keep sending heartbeats. */
final class RemoteStreamHealth {
    static final long INITIAL_TIMEOUT_MS = 30_000, RECOVERY_INITIAL_TIMEOUT_MS = 8_000, IDLE_TIMEOUT_MS = 35_000;
    private final long started, initialTimeout, idleTimeout;
    private long lastFrame, lastData = -1;
    private boolean synced;

    RemoteStreamHealth(long started) { this(started, INITIAL_TIMEOUT_MS); }
    RemoteStreamHealth(long started, long initialTimeout) {
        this(started, initialTimeout, IDLE_TIMEOUT_MS);
    }
    RemoteStreamHealth(long started, long initialTimeout, long idleTimeout) {
        this.started = started;
        this.initialTimeout = initialTimeout;
        this.idleTimeout = idleTimeout;
    }
    synchronized void snapshot(long now) { synced = true; lastFrame = now; lastData = -1; }
    synchronized void progress(long now) { lastData = now; }
    synchronized void heartbeat(long now) { if (synced) lastFrame = now; }
    synchronized boolean synced() { return synced; }
    synchronized boolean fresh(long now, long graceMs) {
        return synced && now - Math.max(lastFrame, lastData) <= graceMs && remaining(now) > 0;
    }
    synchronized long remaining(long now) {
        long deadline = synced ? lastFrame + idleTimeout : started + initialTimeout;
        if (lastData >= 0) {
            long frameLimit = (synced ? lastFrame : started) + 120_000;
            deadline = Math.max(deadline, Math.min(frameLimit, lastData + initialTimeout));
        }
        return Math.max(0, deadline - now);
    }
}
