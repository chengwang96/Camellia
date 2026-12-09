package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.test.InstrumentationTestCase;
import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

public class MessageAttachmentProviderTest extends InstrumentationTestCase {
    private Activity activity;
    private File directory;

    @Override protected void setUp() throws Exception {
        super.setUp();
        activity = getInstrumentation().startActivitySync(
            new Intent(getInstrumentation().getTargetContext(), PopupTestActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        directory = new File(activity.getCacheDir(), "message-attachments");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new AssertionError("Cannot create attachment cache");
    }

    @Override protected void tearDown() throws Exception {
        File[] files = directory.listFiles();
        if (files != null) for (File file : files) file.delete();
        if (activity != null) getInstrumentation().runOnMainSync(activity::finish);
        getInstrumentation().waitForIdleSync();
        super.tearDown();
    }

    public void testProviderServesOnlyNamedFilesInTheAttachmentCache() throws Exception {
        EmbeddedNetwork.initialize(getInstrumentation().getTargetContext());
        EmbeddedNetwork.setEnabled(false);
        File notes = new File(directory, "message-9-1.pdf");
        try (FileOutputStream output = new FileOutputStream(notes)) {
            output.write("PDF fixture".getBytes(StandardCharsets.UTF_8));
        }
        Uri uri = MessageAttachmentProvider.uri(activity, notes);
        assertEquals(notes.getName(), uri.getLastPathSegment());
        assertEquals(activity.getPackageName() + ".attachments", uri.getAuthority());
        try (var input = activity.getContentResolver().openInputStream(uri)) {
            assertNotNull(input);
            assertEquals("PDF fixture", new String(input.readAllBytes(), StandardCharsets.UTF_8));
        }
        assertEquals("application/pdf", activity.getContentResolver().getType(uri));
        try {
            MessageAttachmentProvider.uri(activity, new File(activity.getCacheDir(), "outside.pdf"));
            fail("A file outside the attachment cache must be rejected");
        } catch (IllegalArgumentException expected) { }
        try {
            activity.getContentResolver().openInputStream(
                Uri.parse("content://" + activity.getPackageName() + ".attachments/..%2Fprivate.txt"));
            fail("A path traversal must not open a file outside the attachment cache");
        } catch (java.io.FileNotFoundException expected) { }
    }
}
