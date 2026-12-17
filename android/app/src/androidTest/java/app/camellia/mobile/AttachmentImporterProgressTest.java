package app.camellia.mobile;

import android.test.InstrumentationTestCase;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Progress must follow completed work, not the order items were picked. */
public class AttachmentImporterProgressTest extends InstrumentationTestCase {
    public void testSlowFirstItemDoesNotHoldProgress() throws Exception {
        int count = 3;
        CountDownLatch releaseFirst = new CountDownLatch(1);
        List<Integer> reported = java.util.Collections.synchronizedList(new ArrayList<>());
        AttachmentMaintenance.Lease lease = AttachmentMaintenance.protect(getInstrumentation().getTargetContext());
        final List<String>[] values = new List[1];
        Thread importer = new Thread(() -> {
            try {
                values[0] = AttachmentImporter.read(lease, count, 30_000, index -> {
                    if (index == 0) releaseFirst.await(10, TimeUnit.SECONDS);
                    return "item-" + index;
                }, (completed, total) -> reported.add(completed));
            } catch (Exception error) {
                throw new AssertionError(error);
            }
        }, "attachment-progress-test");
        importer.start();
        try {
            // Items 1 and 2 finish while the first pick is still blocked.
            long deadline = android.os.SystemClock.uptimeMillis() + 10_000;
            while (reported.size() < 2 && android.os.SystemClock.uptimeMillis() < deadline) Thread.sleep(10);
            assertEquals(Integer.valueOf(1), reported.get(0));
            assertEquals(Integer.valueOf(2), reported.get(1));
            assertEquals("Item 0 must still be running", 1, releaseFirst.getCount());
            releaseFirst.countDown();
            importer.join(10_000);
            assertEquals(java.util.List.of("item-0", "item-1", "item-2"), values[0]);
            assertEquals(Integer.valueOf(3), reported.get(2));
        } finally {
            releaseFirst.countDown();
            lease.close();
        }
    }
}
