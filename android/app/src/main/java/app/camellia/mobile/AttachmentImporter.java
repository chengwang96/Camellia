package app.camellia.mobile;

import android.os.SystemClock;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Bounded parallel decoding for one attachment batch, with a hard deadline. */
final class AttachmentImporter {
    interface Work<T> { T read(int index) throws Exception; }
    interface Progress { void update(int completed, int total); }
    private static final long ITEM_TIMEOUT_MS = 30_000;

    static <T> List<T> read(AttachmentMaintenance.Lease lease, int count, long timeoutMs, Work<T> work, Progress progress)
            throws Exception {
        if (count <= 0) return Collections.emptyList();
        int parallel = 3;
        ExecutorService pool = Executors.newFixedThreadPool(parallel, task -> {
            Thread thread = new Thread(task, "camellia-attachment-import");
            thread.setDaemon(true);
            return thread;
        });
        List<Future<T>> futures = new ArrayList<>(count);
        java.util.concurrent.atomic.AtomicInteger finished = new java.util.concurrent.atomic.AtomicInteger();
        for (int index = 0; index < count; index++) {
            final int position = index;
            futures.add(pool.submit(() -> {
                try (AttachmentMaintenance.Import scope = lease.captureImports()) {
                    T value = work.read(position);
                    // Report each item as it lands. Waiting for items in pick
                    // order used to hold the visible count at zero whenever the
                    // first photo was the slowest one.
                    if (progress != null) progress.update(finished.incrementAndGet(), count);
                    return value;
                }
            }));
        }
        List<T> result = new ArrayList<>(count);
        for (int index = 0; index < count; index++) result.add(null);
        long deadline = SystemClock.elapsedRealtime() + Math.max(1, timeoutMs);
        try {
            for (int index = 0; index < count; index++) {
                long remaining = deadline - SystemClock.elapsedRealtime();
                if (remaining <= 0) throw new IOException("Attachment read timed out");
                Future<T> future = futures.get(index);
                try {
                    // Cloud-backed providers may not interrupt a blocking read.
                    // A cancelled worker is abandoned, but its own deadline must
                    // not keep the user waiting for the entire batch.
                    T value = future.get(Math.min(remaining, ITEM_TIMEOUT_MS), TimeUnit.MILLISECONDS);
                    result.set(index, value);
                } catch (TimeoutException error) {
                    throw new IOException("Attachment read timed out; try fewer photos or copy them to this phone first", error);
                } catch (ExecutionException error) {
                    Throwable cause = error.getCause();
                    if (cause instanceof Exception) throw (Exception) cause;
                    throw new IOException(cause);
                } catch (InterruptedException error) {
                    Thread.currentThread().interrupt();
                    throw new IOException("Attachment read interrupted", error);
                }
                if (Thread.currentThread().isInterrupted()) throw new IOException("Attachment read cancelled");
            }
            return result;
        } finally {
            for (Future<T> future : futures) future.cancel(true);
            pool.shutdownNow();
        }
    }

    private AttachmentImporter() {}
}
