package app.camellia.mobile;

import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ImageView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

/** The work card and its controls follow the snapshot's permission and task state. */
public class RemoteComputerUseTest extends InstrumentationTestCase {
    private MainActivity activity;
    private JSONObject snapshot;
    private String oldLanguage, oldTheme;

    private interface Check { void run() throws Exception; }
    private void ui(Check check) {
        java.util.concurrent.atomic.AtomicReference<Throwable> failure = new java.util.concurrent.atomic.AtomicReference<>();
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private void field(String name, Object value) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); member.set(activity, value);
    }
    private View root() { return activity.getWindow().getDecorView(); }
    private ViewGroup bar() { return root().findViewWithTag("remoteComputerUse"); }
    private View card() { return root().findViewWithTag("remoteComputerUseCard"); }
    private void apply() throws Exception {
        var method = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class);
        method.setAccessible(true); method.invoke(activity, new JSONObject(snapshot.toString()));
    }

    private JSONObject task(String status, String kind) throws Exception {
        JSONObject task = new JSONObject().put("taskId", "task-1").put("kind", kind)
            .put("status", status).put("title", "Open the dashboard").put("goal", "Read the totals")
            .put("fingerprint", "fingerprint-1").put("actionable", true)
            .put("target", new JSONObject().put("kind", kind).put("url", "https://example.com/app"))
            .put("timeline", new JSONArray().put(new JSONObject().put("at", 1).put("action", "start").put("result", status)));
        if (kind.equals("desktop")) task.put("target", new JSONObject().put("kind", "desktop").put("app", "Notepad").put("pid", 42));
        return task;
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        oldLanguage = MobilePreferences.get(context, "language"); oldTheme = MobilePreferences.get(context, "theme");
        MobilePreferences.set(context, "language", "en"); MobilePreferences.set(context, "theme", "system");
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> {
            var stop = MainActivity.class.getDeclaredMethod("stopNetwork"); stop.setAccessible(true); stop.invoke(activity);
            field("credentials", new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43)));
            field("chinese", false); field("foreground", false);
            field("conversationId", "computer-use-test"); field("conversationTitle", "Computer use");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            snapshot = new JSONObject().put("instanceId", "host-1").put("cursor", 1).put("permission", "control")
                .put("conversation", new JSONObject().put("id", "computer-use-test").put("title", "Computer use"))
                .put("messages", new JSONArray().put(new JSONObject().put("seq", 1).put("role", "assistant").put("text", "Working")))
                .put("nextBefore", JSONObject.NULL);
        });
    }

    @Override protected void tearDown() throws Exception {
        ui(() -> activity.finish());
        getInstrumentation().waitForIdleSync();
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (!activity.isDestroyed() && android.os.SystemClock.uptimeMillis() < deadline) android.os.SystemClock.sleep(20);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "language", oldLanguage);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "theme", oldTheme);
        super.tearDown();
    }

    public void testApprovalCardExposesOnlyAllowOnceAndDeny() {
        ui(() -> {
            snapshot.put("computerUse", task("awaiting_approval", "web"));
            apply();
            assertEquals(View.VISIBLE, bar().getVisibility());
            assertNotNull(card().findViewWithTag("computerUse:Allow once"));
            assertNotNull(card().findViewWithTag("computerUse:Deny"));
            assertNull(card().findViewWithTag("computerUse:Stop computer use"));
            TextView footer = root().findViewWithTag("connectionStatus");
            assertTrue(footer.getText().toString().contains("Waiting for computer-use approval"));
        });
    }

    public void testReadOnlyTaskCannotDecideAndHidesPreview() {
        ui(() -> {
            JSONObject value = task("awaiting_approval", "web").put("preview", new JSONObject()
                .put("mimeType", "image/png").put("data", "iVBORw0KGgo="));
            snapshot.put("permission", "read").put("computerUse", value);
            apply();
            View allow = card().findViewWithTag("computerUse:Allow once");
            assertNull("A read-only card must not expose an approval button", allow);
            assertNull("A read-only card must not expose a deny button", card().findViewWithTag("computerUse:Deny"));
            for (ImageView image : views(card(), ImageView.class)) {
                String description = image.getContentDescription() == null ? "" : image.getContentDescription().toString();
                assertFalse("A read-only card must not render a task preview", description.contains("preview"));
            }
            snapshot.put("permission", "control").put("live", new JSONObject().put("runId", 4).put("text", "Working"));
            apply();
            assertTrue(card().findViewWithTag("computerUse:Allow once").isEnabled());
        });
    }

    public void testDesktopRunningOffersStopAndTakeOverButWebDoesNot() {
        ui(() -> {
            snapshot.put("computerUse", task("running", "desktop"));
            apply();
            assertNotNull(card().findViewWithTag("computerUse:Stop computer use"));
            assertNotNull(card().findViewWithTag("computerUse:Take over"));
            snapshot.put("computerUse", task("running", "web"));
            apply();
            assertNull(card().findViewWithTag("computerUse:Take over"));
        });
    }

    public void testArchivedConversationDoesNotKeepComputerUseControls() {
        ui(() -> {
            snapshot.put("computerUse", task("awaiting_approval", "web"));
            apply();
            snapshot.put("archived", new JSONObject().put("at", 2));
            apply();
            assertEquals(View.GONE, bar().getVisibility());
            assertNull(root().findViewWithTag("computerUse:Allow once"));
        });
    }

    public void testUploadConfirmationShowsDestinationAndEveryFile() {
        ui(() -> {
            JSONArray files = new JSONArray();
            for (int index = 1; index <= 32; index++) files.put("C:\\work\\file-" + index + ".pdf");
            JSONObject value = task("running", "web").put("confirmation", new JSONObject()
                .put("id", "upload-1").put("kind", "upload").put("origin", "https://example.com")
                .put("url", "https://example.com/form").put("filePaths", files));
            snapshot.put("computerUse", value);
            apply();
            String expected = RemoteComputerUse.confirmationTarget(value, false);
            TextView target = null;
            for (TextView view : views(card(), TextView.class)) {
                if (view.getText().toString().equals(expected)) target = view;
            }
            assertNotNull(target);
            assertEquals(Integer.MAX_VALUE, target.getMaxLines());
            assertNull(target.getEllipsize());
            assertTrue(expected.startsWith("Upload to: https://example.com/form\n\nC:\\work\\file-1.pdf\n"));
            assertTrue(expected.endsWith("\nC:\\work\\file-32.pdf"));
            target.measure(View.MeasureSpec.makeMeasureSpec(720, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            assertTrue("Expected every file line to be laid out", target.getLayout().getLineCount() >= 34);
        });
    }


    private <T extends View> java.util.List<T> views(View root, Class<T> type) {
        java.util.ArrayList<T> found = new java.util.ArrayList<>();
        collect(root, type, found);
        return found;
    }
    private <T extends View> void collect(View view, Class<T> type, java.util.List<T> found) {
        if (type.isInstance(view)) found.add(type.cast(view));
        if (view instanceof ViewGroup) for (int index = 0; index < ((ViewGroup) view).getChildCount(); index++)
            collect(((ViewGroup) view).getChildAt(index), type, found);
    }
}
