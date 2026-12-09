package app.camellia.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicReference;

public class RemoteAttachmentDocumentsTest extends InstrumentationTestCase {
    private static final String CONVERSATION = "12345678-1234-1234-1234-123456789abc";
    private static final String TOKEN = "t".repeat(43);
    private Activity activity;
    private final AtomicReference<String> requested = new AtomicReference<>();
    private final AtomicReference<Throwable> failure = new AtomicReference<>();

    @Override protected void setUp() throws Exception {
        super.setUp();
        EmbeddedNetwork.initialize(getInstrumentation().getTargetContext());
        EmbeddedNetwork.setEnabled(false);
        activity = getInstrumentation().startActivitySync(
            new Intent(getInstrumentation().getTargetContext(), PopupTestActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    @Override protected void tearDown() throws Exception {
        File[] files = new File(activity.getCacheDir(), "message-attachments").listFiles();
        if (files != null) for (File file : files) file.delete();
        if (activity != null) getInstrumentation().runOnMainSync(activity::finish);
        getInstrumentation().waitForIdleSync();
        super.tearDown();
    }

    public void testDocumentTapDownloadsAndOpensTheMessageAttachment() throws Exception {
        AtomicReference<Intent> launch = new AtomicReference<>();
        Instrumentation.ActivityMonitor monitor = new Instrumentation.ActivityMonitor() {
            @Override public Instrumentation.ActivityResult onStartActivity(Intent intent) {
                launch.set(new Intent(intent));
                return new Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
            }
        };
        getInstrumentation().addMonitor(monitor);
        try {
            String address = "http://100.64.0.1:43127";
            getInstrumentation().runOnMainSync(() -> RemoteAttachmentDocuments.open(activity, "notes.pdf", 1, 9,
                address, TOKEN, CONVERSATION, -1,
                value -> new RemoteApi(activity, value) {
                    @Override public byte[] bytes(String path, String token, int limit) throws java.io.IOException {
                        requested.set(path);
                        if (!path.equals("/v1/conversations/" + CONVERSATION + "/attachments/9/1")
                                || !TOKEN.equals(token)) throw new java.io.IOException("Unexpected attachment request");
                        return "PDF fixture".getBytes(StandardCharsets.UTF_8);
                    }
                }, false));
            long deadline = android.os.SystemClock.elapsedRealtime() + 10_000;
            File cache = new File(activity.getCacheDir(), "message-attachments");
            while (monitor.getHits() == 0
                    && android.os.SystemClock.elapsedRealtime() < deadline)
                android.os.SystemClock.sleep(50);
            assertEquals("The document tap must launch one viewer: requested=" + requested.get()
                + " failure=" + failure.get(), 1, monitor.getHits());
            assertNotNull("The viewer Intent must be captured", launch.get());
            assertNotNull("The download request must reach the desktop", requested.get());
            assertEquals("/v1/conversations/" + CONVERSATION + "/attachments/9/1", requested.get());
            long deadlineFile = android.os.SystemClock.elapsedRealtime() + 10_000;
            File[] cached = cache.listFiles();
            while ((cached == null || cached.length == 0) && android.os.SystemClock.elapsedRealtime() < deadlineFile) {
                android.os.SystemClock.sleep(50);
                cached = new File(activity.getCacheDir(), "message-attachments").listFiles();
            }
            assertNotNull(cached);
            assertEquals(1, cached.length);
            assertEquals("PDF fixture", new String(java.nio.file.Files.readAllBytes(cached[0].toPath()), StandardCharsets.UTF_8));
            assertEquals(Intent.ACTION_VIEW, launch.get().getAction());
            assertEquals("application/pdf", launch.get().getType());
            assertTrue((launch.get().getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0);
        } finally {
            getInstrumentation().removeMonitor(monitor);
        }
    }
}
