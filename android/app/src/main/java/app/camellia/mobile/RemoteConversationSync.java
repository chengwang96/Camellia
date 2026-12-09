package app.camellia.mobile;

import org.json.JSONObject;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Silent conversation-list subscription for surfaces that also have a chat
 * stream. Each replacement owns a fresh API client and worker, so a read that
 * never returns cannot block every later retry of this subscription.
 */
final class RemoteConversationSync implements AutoCloseable {
    private ScheduledExecutorService worker = timer("camellia-list-sync");
    private final ScheduledExecutorService retries = timer("camellia-list-sync-retry");
    private final Function<String, RemoteApi> clients;
    private RemoteApi client;
    private long generation;
    private String address = "", token = "", identity = "";
    private Consumer<JSONObject> listener;
    private RemoteStreamHealth health;
    private ScheduledFuture<?> inspection;
    private ScheduledFuture<?> pendingRetry;
    private boolean polling;

    RemoteConversationSync(Function<String, RemoteApi> clients) { this.clients = clients; }

    private static ScheduledExecutorService timer(String name) {
        return Executors.newSingleThreadScheduledExecutor(task -> {
            Thread thread = new Thread(task, name); thread.setDaemon(true); return thread;
        });
    }
    private static long now() { return TimeUnit.NANOSECONDS.toMillis(System.nanoTime()); }

    synchronized void start(String address, String token, Consumer<JSONObject> listener) {
        String key = address + "\n" + token;
        long current = now();
        boolean sameHost = identity.equals(key);
        if (sameHost && health != null && health.remaining(current) > 0) return;
        begin(address, token, listener, sameHost && polling, 0);
    }

    private synchronized void begin(String address, String token, Consumer<JSONObject> listener, boolean poll, int attempt) {
        stop();
        this.address = address;
        this.token = token;
        this.listener = listener;
        identity = address + "\n" + token;
        polling = poll;
        RemoteApi next = clients.apply(address);
        next.listHeadOnly(true);
        client = next;
        long ticket = generation;
        health = new RemoteStreamHealth(now());
        RemoteStreamHealth opening = health;
        next.streamProgress(() -> opening.progress(now()));
        inspect(ticket);
        worker.execute(() -> watch(next, ticket, token, listener, attempt, poll));
    }

    private synchronized boolean current(long ticket) { return generation == ticket && client != null; }

    private void inspect(long ticket) {
        synchronized (this) {
            if (generation != ticket || client == null || health == null) return;
            long remaining = health.remaining(now());
            if (remaining > 0) {
                inspection = retries.schedule(() -> inspect(ticket), remaining, TimeUnit.MILLISECONDS);
                return;
            }
        }
        restart(ticket, polling, 0, 0);
    }

    private synchronized void restart(long ticket, boolean poll, int attempt, long delay) {
        if (!current(ticket)) return;
        pendingRetry = retries.schedule(() -> {
            synchronized (RemoteConversationSync.this) {
                if (generation != ticket || client == null) return;
                begin(address, token, listener, poll, attempt);
            }
        }, delay, TimeUnit.MILLISECONDS);
    }

    private void watch(RemoteApi api, long ticket, String token, Consumer<JSONObject> listener, int attempt, boolean poll) {
        if (!current(ticket)) return;
        boolean[] received = { false };
        boolean fallback = poll;
        long delay;
        try {
            if (poll) {
                JSONObject page = api.json("/v1/conversations?offset=0", token, null);
                received[0] = true;
                if (current(ticket)) listener.accept(page);
            } else {
                api.listEvents(token, snapshot -> {
                    if (!current(ticket)) return;
                    received[0] = true;
                    synchronized (RemoteConversationSync.this) {
                        if (current(ticket) && health != null) health.snapshot(now());
                    }
                    JSONObject page = snapshot.optJSONObject("conversationList");
                    if (page == null) page = api.json("/v1/conversations?offset=0", token, null);
                    if (current(ticket)) listener.accept(page);
                }, () -> {
                    synchronized (RemoteConversationSync.this) {
                        if (current(ticket) && health != null) health.heartbeat(now());
                    }
                });
            }
            delay = poll ? 15_000 : 1_000;
        } catch (Exception error) {
            int status = error instanceof RemoteApi.Failure ? ((RemoteApi.Failure) error).status : 0;
            if (status == 401 || status == 403 || status == 404 && (poll || received[0])) {
                synchronized (this) { if (current(ticket)) stop(); }
                return;
            }
            fallback |= status == 404;
            delay = status == 429 ? 60_000 : poll ? 15_000 : fallback ? 0 : Math.min(30_000, 1_000L << attempt);
        }
        synchronized (this) {
            if (!current(ticket)) return;
            if (inspection != null) { inspection.cancel(false); inspection = null; }
            health = null;
            polling = fallback;
        }
        int nextAttempt = received[0] ? 0 : Math.min(attempt + 1, 5);
        restart(ticket, fallback, nextAttempt, delay);
    }

    synchronized void stop() {
        if (inspection != null) { inspection.cancel(false); inspection = null; }
        if (pendingRetry != null) { pendingRetry.cancel(false); pendingRetry = null; }
        generation++;
        RemoteApi previous = client;
        client = null;
        identity = "";
        address = "";
        token = "";
        listener = null;
        health = null;
        polling = false;
        ScheduledExecutorService previousWorker = worker;
        worker = timer("camellia-list-sync");
        previousWorker.shutdownNow();
        if (previous != null) new Thread(previous::cancel, "camellia-list-disconnect").start();
    }

    @Override public synchronized void close() {
        stop();
        worker.shutdownNow();
        retries.shutdownNow();
    }
}
