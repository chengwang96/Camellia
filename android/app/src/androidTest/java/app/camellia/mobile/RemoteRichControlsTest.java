package app.camellia.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.atomic.AtomicReference;

public class RemoteRichControlsTest extends InstrumentationTestCase {
    private Activity activity; private AlertDialog dialog; private RemoteSettingsPopup popup;
    private String oldTheme, oldLanguage;
    interface Checked { void run() throws Exception; }
    private void ui(Checked action) {
        AtomicReference<Throwable> failure = new AtomicReference<>();
        getInstrumentation().runOnMainSync(() -> { try { action.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private static Object field(Object value, String name) throws Exception { var f = value.getClass().getDeclaredField(name); f.setAccessible(true); return f.get(value); }
    private void set(String name, Object value) throws Exception { var f = MainActivity.class.getDeclaredField(name); f.setAccessible(true); f.set(activity, value); }
    @Override protected void setUp() throws Exception {
        super.setUp(); var context = getInstrumentation().getTargetContext();
        oldTheme = MobilePreferences.get(context, "theme"); oldLanguage = MobilePreferences.get(context, "language");
        android.os.Bundle args = ((android.test.InstrumentationTestRunner) getInstrumentation()).getArguments();
        if (args.containsKey("discussionTheme")) MobilePreferences.set(context, "theme", args.getString("discussionTheme"));
        if (args.containsKey("discussionLanguage")) MobilePreferences.set(context, "language", args.getString("discussionLanguage"));
        activity = getInstrumentation().startActivitySync(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        getInstrumentation().waitForIdleSync();
    }
    @Override protected void tearDown() throws Exception {
        ui(() -> { if (dialog != null) dialog.dismiss(); if (popup != null) popup.dismiss(); activity.finish(); }); getInstrumentation().waitForIdleSync();
        MobilePreferences.set(getInstrumentation().getTargetContext(), "theme", oldTheme); MobilePreferences.set(getInstrumentation().getTargetContext(), "language", oldLanguage); super.tearDown();
    }
    public void testDiscussionsAreSearchableCollapsiblePeerRowsWithDirectNavigation() throws Exception {
        AtomicReference<Intent> launched = new AtomicReference<>();
        android.app.Instrumentation.ActivityMonitor monitor = new android.app.Instrumentation.ActivityMonitor() {
            @Override public android.app.Instrumentation.ActivityResult onStartActivity(Intent intent) {
                if (intent.getComponent() != null && intent.getComponent().getClassName().equals(RemoteDiscussionsActivity.class.getName())) {
                    launched.set(intent); return new android.app.Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null);
                }
                return null;
            }
        };
        getInstrumentation().addMonitor(monitor);
        try {
            ui(() -> {
                set("credentials", new JSONObject().put("address", "http://100.64.0.1:43129").put("computerName", "Test computer")
                    .put("token", "a".repeat(43)));
                var list = MainActivity.class.getDeclaredMethod("listScreen"); list.setAccessible(true); list.invoke(activity);
                set("canDiscussions", true); set("allowIndependent", true);
                set("availableWorkspaces", new JSONArray().put(new JSONObject().put("id", "test-workspace").put("name", "Camellia")));
                ((java.util.Map<String, JSONObject>) field(activity, "conversations")).put("ordinary", new JSONObject().put("id", "ordinary").put("title", "测试计划").put("workspaceId", JSONObject.NULL));
                ((java.util.Map<?, ?>) field(activity, "collapsedGroups")).clear();
                activity.getPreferences(Activity.MODE_PRIVATE).edit().remove("collapsed:http://100.64.0.1:43129/discussions").apply();
                set("discussionGroups", new JSONArray().put(new JSONObject().put("id", "group-1").put("title", "研究方案讨论").put("members", 2).put("pinned", true)));
                var render = MainActivity.class.getDeclaredMethod("renderConversations"); render.setAccessible(true); render.invoke(activity);
                View root = activity.getWindow().getDecorView();
                assertNull(root.findViewWithTag("remoteDiscussionsEntry"));
                assertNotNull(root.findViewWithTag("group:"));
                View row = root.findViewWithTag("discussion:group-1"); assertNotNull(row);
                root.findViewWithTag("group:discussions").performClick(); assertNull(root.findViewWithTag("discussion:group-1"));
                // Search still reveals matching rows while the section is collapsed.
                ((EditText) field(activity, "searchInput")).setText("研究"); assertNotNull(root.findViewWithTag("discussion:group-1"));
                ((EditText) field(activity, "searchInput")).setText("missing"); assertNull(root.findViewWithTag("discussion:group-1"));
                ((EditText) field(activity, "searchInput")).setText(""); root.findViewWithTag("group:discussions").performClick();
                root.findViewWithTag("discussion:group-1").performClick();
                assertEquals("group-1", launched.get().getStringExtra("groupId")); assertTrue(launched.get().getBooleanExtra("fromNavigation", false));
                assertFalse(launched.get().getBooleanExtra("createGroup", false));
                root.findViewWithTag("newDiscussion").performClick(); assertTrue(launched.get().getBooleanExtra("createGroup", false));
                assertNull(launched.get().getStringExtra("groupId"));
                root.findViewWithTag("discussion:group-1").performLongClick(); assertTrue(launched.get().getBooleanExtra("showActions", false));
            });
            getInstrumentation().waitForIdleSync(); Thread.sleep(300);
            ui(() -> ((ScrollView) field(activity, "scroll")).fullScroll(View.FOCUS_DOWN));
            getInstrumentation().waitForIdleSync(); Thread.sleep(300);
            android.graphics.Bitmap image = getInstrumentation().getUiAutomation().takeScreenshot();
            if (image != null) try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalFilesDir(null), "discussion-navigation.png"))) { image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output); image.recycle(); }
        } finally { getInstrumentation().removeMonitor(monitor); }
    }
    public void testQuestionsRequireAnswersAndPreserveMultipleChoices() throws Exception {
        AtomicReference<JSONObject> result = new AtomicReference<>();
        JSONObject request = new JSONObject().put("toolName", "Ask").put("questions", new JSONArray()
            .put(new JSONObject().put("id", "single").put("question", "Role").put("options", new JSONArray().put(new JSONObject().put("label", "Scientist"))))
            .put(new JSONObject().put("id", "multi").put("question", "Formats").put("multiSelect", true).put("options", new JSONArray().put(new JSONObject().put("label", "Text")).put(new JSONObject().put("label", "Image"))))
            .put(new JSONObject().put("id", "notes").put("question", "Notes")));
        ui(() -> {
            dialog = RemoteApprovalDialog.show(activity, request, "Agent", (allow, input, optionId) -> { assertTrue(allow); result.set(input); return true; });
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick(); assertNull(result.get()); assertTrue(dialog.isShowing());
            View root = dialog.getWindow().getDecorView(); root.findViewWithTag("Scientist").performClick(); root.findViewWithTag("Text").performClick(); root.findViewWithTag("Image").performClick();
            ((EditText) root.findViewWithTag("approvalAnswer:notes")).setText("Research"); dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            assertEquals("Scientist", result.get().getString("single")); assertEquals(2, result.get().getJSONArray("multi").length()); assertEquals("Research", result.get().getString("notes"));
        });
    }
    public void testSameModelIdCanSelectItsOtherConnection() throws Exception {
        AtomicReference<JSONObject> result = new AtomicReference<>();
        JSONObject settings = new JSONObject().put("connection", "subscription").put("model", "same").put("modelEditable", true).put("models", new JSONArray()
            .put(new JSONObject().put("id", "same").put("connection", "subscription")).put(new JSONObject().put("id", "same").put("connection", "api")));
        ui(() -> {
            FrameLayout frame = new FrameLayout(activity); TextView anchor = new TextView(activity); anchor.setText("Model");
            FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(200, 100, android.view.Gravity.BOTTOM); frame.addView(anchor, params); activity.setContentView(frame);
            popup = new RemoteSettingsPopup(activity, true, -1, 0xff111111, 0xff666666, 0xff4176e6, settings, (key, value) -> {
                try { assertEquals("modelChoice", key); result.set(new JSONObject(value)); } catch (Exception error) { throw new AssertionError(error); }
            }); popup.show(anchor, false);
            LinearLayout body = (LinearLayout) field(popup, "body"); View last = null;
            for (int i = 0; i < body.getChildCount(); i++) if ("remoteModelOption:same".equals(body.getChildAt(i).getTag())) last = body.getChildAt(i);
            assertNotNull(last); last.performClick(); assertEquals("api", result.get().getString("connection")); assertEquals("same", result.get().getString("model"));
        });
    }
    public void testModelChipShowsTheDesktopDisplayName() throws Exception {
        ui(() -> {
            String id = "22222222-2222-4222-8222-222222222222";
            set("credentials", new JSONObject()); set("conversationId", id); set("conversationTitle", "Kimi");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            JSONObject settings = new JSONObject().put("model", "kimi-code/k3.1-pro").put("modelName", "K3.1 Pro")
                .put("connection", "subscription").put("modelEditable", true).put("editable", true);
            JSONObject snapshot = new JSONObject().put("instanceId", "fixture").put("cursor", 1).put("permission", "control")
                .put("conversation", new JSONObject().put("id", id).put("title", "Kimi").put("seq", 1))
                .put("messages", new JSONArray()).put("settings", settings);
            var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true); apply.invoke(activity, snapshot);
            String level = LocalChatThinking.display("", (Boolean) field(activity, "chinese"));
            assertEquals("K3.1 Pro · " + level, ((TextView) field(activity, "modelButton")).getText().toString());
        });
        getInstrumentation().waitForIdleSync();
    }
    public void testActiveConversationEnablesNextTurnModelsButKeepsPermissionsLockedWithoutTokenDisplay() throws Exception {
        ui(() -> {
            String id = "11111111-1111-4111-8111-111111111111";
            set("credentials", new JSONObject()); set("conversationId", id); set("conversationTitle", "Active");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            JSONObject settings = new JSONObject().put("model", "same").put("modelEditable", true).put("editable", false).put("appliesNextTurn", true).put("version", "v");
            JSONObject snapshot = new JSONObject().put("instanceId", "fixture").put("cursor", 1).put("permission", "control")
                .put("conversation", new JSONObject().put("id", id).put("title", "Active").put("seq", 1))
                .put("messages", new JSONArray()).put("settings", settings).put("context", new JSONObject().put("used", 123).put("cap", 32000).put("source", "estimate").put("compacting", true));
            var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true); apply.invoke(activity, snapshot);
            assertTrue(((View) field(activity, "modelButton")).isEnabled()); assertFalse(((View) field(activity, "permissionButton")).isEnabled());
            assertNull(activity.getWindow().getDecorView().findViewWithTag("remoteContext"));
            View marker = activity.getWindow().getDecorView().findViewWithTag("remoteCompaction:compaction:live");
            assertNotNull(marker);
            String value = ((TextView) marker.findViewWithTag("compactionStatus")).getText().toString();
            assertFalse(value.contains("123")); assertFalse(value.contains("32000"));
        });
    }

    public void testCompactionTimelineShowsProgressAndRestoresOneCompletionWithoutTokenCounts() throws Exception {
        ui(() -> {
            String id = "11111111-1111-4111-8111-111111111111";
            set("credentials", new JSONObject()); set("conversationId", id); set("conversationTitle", "Compaction");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true);
            JSONArray rows = new JSONArray().put(new JSONObject().put("seq", 1).put("role", "user").put("text", "Continue"));
            JSONObject snapshot = new JSONObject().put("instanceId", "fixture").put("cursor", 1).put("permission", "control")
                .put("conversation", new JSONObject().put("id", id).put("title", "Compaction").put("seq", 1))
                .put("messages", rows).put("nextBefore", JSONObject.NULL)
                .put("context", new JSONObject().put("used", 123456).put("cap", 32000).put("source", "estimate"));
            apply.invoke(activity, snapshot);
            LinearLayout messages = (LinearLayout) field(activity, "messages");
            assertEquals(1, messages.getChildCount());
            assertNull(activity.getWindow().getDecorView().findViewWithTag("remoteContext"));
            snapshot.put("compaction", new JSONObject().put("state", "running").put("afterSeq", 1).put("stage", "summarizing").put("chunk", 2)
                .put("summaryPhase", "map").put("completedChunks", 2).put("totalChunks", 5).put("elapsedMs", 95000));
            snapshot.put("live", new JSONObject().put("text", "").put("userSeq", 1));
            apply.invoke(activity, snapshot);
            ContextCompactionView marker = messages.findViewWithTag("remoteCompaction:compaction:live");
            assertNotNull(marker); assertEquals(2, messages.getChildCount()); assertSame(marker, messages.getChildAt(1));
            assertEquals(View.VISIBLE, marker.getChildAt(0).getVisibility());
            String runningText = ((TextView) marker.findViewWithTag("compactionStatus")).getText().toString();
            assertTrue(runningText.contains("2/5") || runningText.contains("2／5"));
            assertTrue(((TextView) marker.findViewWithTag("compactionDuration")).getText().toString().contains("35"));
            JSONObject completion = new JSONObject().put("state", "completed").put("durationMs", 42000).put("seq", 2);
            rows.put(new JSONObject().put("seq", 2).put("role", "notice").put("text", "Context compacted").put("compaction", completion));
            snapshot.put("compaction", completion); snapshot.getJSONObject("conversation").put("seq", 2);
            apply.invoke(activity, snapshot); apply.invoke(activity, snapshot);
            assertNull(messages.findViewWithTag("remoteCompaction:compaction:live"));
            marker = messages.findViewWithTag("remoteCompaction:message:2"); assertNotNull(marker);
            assertEquals(3, messages.getChildCount()); assertEquals(View.GONE, marker.getChildAt(0).getVisibility());
            boolean zh = (Boolean) field(activity, "chinese");
            String value = ((TextView) marker.findViewWithTag("compactionStatus")).getText().toString();
            assertTrue(value.contains(zh ? "上下文已压缩" : "Context compacted"));
            assertTrue(((TextView) marker.findViewWithTag("compactionDuration")).getText().toString().contains("42"));
            assertFalse(value.contains("123456")); assertFalse(value.contains("32000")); assertFalse(value.contains("tokens"));
            // Reopening and older hosts' text-only history still restore completion.
            detail.invoke(activity); snapshot.put("compaction", JSONObject.NULL); snapshot.remove("live");
            rows.getJSONObject(1).remove("compaction"); apply.invoke(activity, snapshot);
            messages = (LinearLayout) field(activity, "messages"); assertEquals(2, messages.getChildCount());
            assertNotNull(messages.findViewWithTag("remoteCompaction:message:2"));
            for (String state : new String[] { "failed", "cancelled" }) {
                snapshot.put("compaction", new JSONObject().put("state", state).put("afterSeq", 2)); apply.invoke(activity, snapshot);
                marker = messages.findViewWithTag("remoteCompaction:compaction:live");
                assertNotNull(marker); assertEquals(View.GONE, marker.getChildAt(0).getVisibility());
                assertTrue(((TextView) marker.findViewWithTag("compactionStatus")).getText().toString().contains(zh ? "原对话已保留" : "original conversation is retained"));
            }
            set("conversationId", "22222222-2222-4222-8222-222222222222"); detail.invoke(activity); apply.invoke(activity, snapshot);
            assertEquals(0, ((LinearLayout) field(activity, "messages")).getChildCount());
        });
    }

    public void testCompactionProgressDoesNotPresentGrowingTotalsAsFinal() throws Exception {
        ui(() -> {
            for (boolean chinese : new boolean[] { false, true }) {
                ContextCompactionView marker = new ContextCompactionView(activity, new ChatStyle(activity), chinese);
                TextView status = marker.findViewWithTag("compactionStatus");
                for (String phase : new String[] { "map", "reduce" }) {
                    JSONObject progress = new JSONObject().put("state", "running").put("stage", "summarizing")
                        .put("summaryPhase", phase).put("completedChunks", 2).put("totalChunks", 2).put("totalChunksKnown", false);
                    marker.update(progress);
                    String prefix = phase.equals("reduce") ? (chinese ? "正在合并摘要：已完成 " : "Merging summaries: ")
                        : (chinese ? "正在总结上下文：已完成 " : "Summarizing context: ");
                    String unknown = phase.equals("reduce") ? (chinese ? "2 块…" : "2 chunks completed…")
                        : (chinese ? "2 块；正在扫描历史…" : "2 chunks completed; scanning history…");
                    assertEquals(prefix + unknown, status.getText().toString());
                    // Hosts without the new flag retain their known-total display.
                    progress.remove("totalChunksKnown"); marker.update(progress);
                    assertEquals(prefix + (chinese ? "2／2 块…" : "2/2 chunks completed…"), status.getText().toString());
                }
            }
        });
    }

    public void testCompactionClockKeepsLiveAnnouncementsOnStatusChanges() throws Exception {
        AtomicReference<ContextCompactionView> view = new AtomicReference<>();
        AtomicReference<String> initialStatus = new AtomicReference<>(), initialTime = new AtomicReference<>();
        ui(() -> {
            ContextCompactionView marker = new ContextCompactionView(activity, new ChatStyle(activity), false);
            view.set(marker);
            dialog = new AlertDialog.Builder(activity).setView(marker).create(); dialog.show();
            marker.update(new JSONObject().put("state", "running").put("stage", "summarizing")
                .put("summaryPhase", "map").put("completedChunks", 2).put("totalChunks", 5).put("elapsedMs", 95000));
            TextView status = marker.findViewWithTag("compactionStatus"), time = marker.findViewWithTag("compactionDuration");
            assertEquals(View.ACCESSIBILITY_LIVE_REGION_NONE, marker.getAccessibilityLiveRegion());
            assertEquals(View.ACCESSIBILITY_LIVE_REGION_POLITE, status.getAccessibilityLiveRegion());
            assertEquals(View.ACCESSIBILITY_LIVE_REGION_NONE, time.getAccessibilityLiveRegion());
            initialStatus.set(status.getText().toString()); initialTime.set(time.getText().toString());
        });
        AtomicReference<String> tickedTime = new AtomicReference<>(initialTime.get());
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (initialTime.get().equals(tickedTime.get()) && android.os.SystemClock.uptimeMillis() < deadline) {
            android.os.SystemClock.sleep(50);
            ui(() -> tickedTime.set(((TextView) view.get().findViewWithTag("compactionDuration")).getText().toString()));
        }
        assertFalse("The clock must advance while the announced status stays unchanged", initialTime.get().equals(tickedTime.get()));
        ui(() -> {
            ContextCompactionView marker = view.get();
            TextView status = marker.findViewWithTag("compactionStatus");
            assertEquals(initialStatus.get(), status.getText().toString());
            marker.update(new JSONObject().put("state", "running").put("stage", "summarizing")
                .put("summaryPhase", "map").put("completedChunks", 3).put("totalChunks", 5));
            assertEquals("Summarizing context: 3/5 chunks completed…", status.getText().toString());
            marker.update(new JSONObject().put("state", "completed").put("durationMs", 42000));
            assertEquals("Context compacted", status.getText().toString());
            assertEquals("42 seconds", ((TextView) marker.findViewWithTag("compactionDuration")).getText().toString());
        });
        android.os.SystemClock.sleep(1100);
        ui(() -> assertEquals("42 seconds", ((TextView) view.get().findViewWithTag("compactionDuration")).getText().toString()));
    }

    public void testCompactionClockSurvivesRepeatedSnapshotRendering() throws Exception {
        String id = "11111111-1111-4111-8111-111111111111";
        JSONObject compaction = new JSONObject().put("state", "running").put("afterSeq", 1).put("startedAt", 1793910000000L)
            .put("elapsedMs", 0).put("stage", "summarizing").put("summaryPhase", "map")
            .put("completedChunks", 0).put("totalChunks", 1).put("totalChunksKnown", false);
        JSONObject snapshot = new JSONObject().put("instanceId", "fixture").put("cursor", 1).put("permission", "control")
            .put("conversation", new JSONObject().put("id", id).put("title", "压缩计时测试").put("seq", 1))
            .put("messages", new JSONArray().put(new JSONObject().put("seq", 1).put("role", "user").put("text", "可以进一步验证")))
            .put("compaction", compaction);
        var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true);
        var render = MainActivity.class.getDeclaredMethod("renderMessages", JSONObject.class); render.setAccessible(true);
        AtomicReference<ContextCompactionView> view = new AtomicReference<>();
        int[] previous = {0};
        ui(() -> {
            set("credentials", new JSONObject()); set("conversationId", id); set("conversationTitle", "压缩计时测试"); set("chinese", true);
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            apply.invoke(activity, snapshot);
            view.set(activity.getWindow().getDecorView().findViewWithTag("remoteCompaction:compaction:live"));
        });
        for (int i = 0; i < 8; i++) {
            android.os.SystemClock.sleep(350);
            final int index = i;
            ui(() -> {
                if (index % 2 == 0) {
                    // A retried snapshot still contains the host's original zero elapsed time.
                    snapshot.put("cursor", index + 2); apply.invoke(activity, snapshot);
                } else {
                    // Composer/delivery refreshes also render the same cached compaction.
                    render.invoke(activity, (Object) null);
                }
                ContextCompactionView marker = view.get();
                assertSame(marker, activity.getWindow().getDecorView().findViewWithTag("remoteCompaction:compaction:live"));
                String label = ((TextView) marker.findViewWithTag("compactionDuration")).getText().toString();
                int seconds = Integer.parseInt(label.replaceAll("[^0-9]", ""));
                assertTrue("Elapsed time went backwards: " + label, seconds >= previous[0]);
                previous[0] = seconds;
            });
        }
        assertTrue("Repeated refreshes must not keep the timer at zero", previous[0] >= 2);
        android.graphics.Bitmap image = getInstrumentation().getUiAutomation().takeScreenshot();
        if (image != null) try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalFilesDir(null), "compaction-clock.png"))) {
            image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output); image.recycle();
        }
    }
}
