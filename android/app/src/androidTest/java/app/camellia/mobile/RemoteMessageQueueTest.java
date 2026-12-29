package app.camellia.mobile;

import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

public class RemoteMessageQueueTest extends InstrumentationTestCase {
    private MainActivity activity;
    private ComputerStore store;
    private final String id = "remote-queue-fixture";
    private long cursor;

    private interface Check { void run() throws Exception; }
    private void ui(Check check) {
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Exception error) { throw new AssertionError(error); } });
    }
    private Object field(String name) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); return member.get(activity);
    }
    private void field(String name, Object value) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); member.set(activity, value);
    }
    private void invoke(String name) throws Exception {
        var method = MainActivity.class.getDeclaredMethod(name); method.setAccessible(true); method.invoke(activity);
    }
    private View view(String tag) {
        View found = activity.getWindow().getDecorView().findViewWithTag(tag);
        if (found != null) return found;
        for (String name : new String[]{"queueDialog", "workDialog"}) {
            try {
                Object dialog = field(name);
                if (dialog instanceof android.app.Dialog) {
                    View view = ((android.app.Dialog) dialog).getWindow().getDecorView().findViewWithTag(tag);
                    if (view != null) return view;
                }
            } catch (Exception ignored) { }
        }
        return null;
    }
    private void openQueueSheet() {
        ui(() -> {
            View tray = view("remoteQueueTray");
            assertNotNull("The compact queue tray must be visible", tray);
            tray.performClick();
        });
        getInstrumentation().waitForIdleSync();
    }

    private EditText input() throws Exception { return (EditText) field("composer"); }
    private JSONObject entry(String key, String state) throws Exception {
        return new JSONObject().put("id", key).put("text", key.equals("one") ? "完成后整理测试结果，并保留附件" : "再检查移动端的队列交互")
            .put("source", key.equals("one") ? "mobile" : "desktop")
            .put("state", state).put("attachments", new JSONArray().put(new JSONObject().put("name", "notes.txt").put("isImage", false)));
    }
    private void snapshot(boolean supported, boolean running, JSONArray queue, long version) throws Exception {
        snapshot(supported, running, queue, version, null);
    }
    private void snapshot(boolean supported, boolean running, JSONArray queue, long version, String goalId) throws Exception {
        JSONObject snapshot = new JSONObject().put("instanceId", "fixture").put("cursor", ++cursor).put("permission", "control")
            .put("conversation", new JSONObject().put("id", id).put("title", "远程消息队列").put("seq", 3)
                .put("activity", running ? "running" : JSONObject.NULL))
            .put("messages", new JSONArray()).put("nextBefore", JSONObject.NULL);
        if (supported) snapshot.put("queue", queue).put("queueVersion", version);
        if (running) snapshot.put("live", new JSONObject().put("runId", 1).put("text", "正在执行当前任务…"));
        if (goalId != null) snapshot.put("queueSteering", new JSONObject().put("goalId", goalId));
        var method = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); method.setAccessible(true); method.invoke(activity, snapshot);
    }
    private void finish(JSONObject payload, JSONObject result) throws Exception {
        var method = MainActivity.class.getDeclaredMethod("finishCommand", JSONObject.class, JSONObject.class);
        method.setAccessible(true); method.invoke(activity, payload, result);
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        CredentialStore encrypted = new CredentialStore(context, "remote-queue-test"); encrypted.clear();
        store = new ComputerStore(encrypted);
        JSONObject credentials = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "test");
        store.save(credentials);
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> {
            invoke("stopNetwork"); field("store", store); field("credentials", credentials);
            field("chinese", true); field("foreground", false); field("conversationId", id);
            invoke("detailScreen"); field("api", null);
        });
    }
    @Override protected void tearDown() throws Exception {
        ui(() -> { field("foreground", false); activity.finish(); });
        getInstrumentation().waitForIdleSync(); super.tearDown();
    }

    public void testRunningSendQueuesAndReceiptAllowsAnotherMessage() {
        ui(() -> {
            snapshot(true, true, new JSONArray(), 1);
            input().setText("完成后整理测试结果");
            assertTrue(view("remoteSend").isEnabled());
            assertEquals(View.VISIBLE, view("remoteSend").getVisibility());
            assertEquals("加入队列", view("remoteSend").getContentDescription());
            assertEquals(View.GONE, view("remoteStop").getVisibility());
            field("foreground", true);
            var send = MainActivity.class.getDeclaredMethod("sendMessage", String.class); send.setAccessible(true); send.invoke(activity, "");
            JSONObject pending = ((JSONObject) field("credentials")).getJSONObject("pendingCommand");
            JSONObject payload = pending.getJSONObject("payload");
            assertTrue(payload.getBoolean("queue")); assertEquals("send", payload.getString("action"));
            assertEquals("完成后整理测试结果", payload.getString("prompt"));
            assertFalse(input().isEnabled());
            finish(payload, new JSONObject().put("ok", false).put("state", "pending"));
            assertEquals(payload.getString("requestId"), ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload").getString("requestId"));
            finish(payload, new JSONObject().put("ok", true).put("state", "queued").put("queueId", "one")
                .put("queue", new JSONArray().put(entry("one", "queued"))).put("queueVersion", 2));
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
            assertNull(field("outgoingMessage")); assertTrue(input().isEnabled());
            assertNotNull(view("remoteQueueTray"));
            assertEquals(View.VISIBLE, view("remoteStop").getVisibility());
            input().setText("第二条消息"); assertTrue(view("remoteSend").isEnabled());
        });
        openQueueSheet();
        ui(() -> {
            field("commandBusy", true); invoke("updateControls");
            assertFalse(view("remoteSend").isEnabled());
            assertNotNull(view("remoteQueue:one"));
            assertFalse(view("remoteQueueRemove:one").isEnabled());
        });
    }

    public void testQueueSnapshotsDoNotResurrectRemovedMessagesAndOldComputersStayCompatible() {
        ui(() -> {
            snapshot(true, true, new JSONArray().put(entry("one", "queued")), 5);
            input().setText("Keep draft");
            snapshot(true, true, new JSONArray(), 7);
            JSONObject pendingPayload = new JSONObject().put("action", "queue-remove").put("requestId", "fixture");
            finish(pendingPayload, new JSONObject().put("ok", true).put("queueVersion", 6).put("queue", new JSONArray().put(entry("one", "queued"))));
            assertNull(view("remoteQueueTray")); assertEquals("Keep draft", input().getText().toString());
            snapshot(false, true, new JSONArray(), 8);
            assertFalse(view("remoteSend").isEnabled()); assertEquals(View.VISIBLE, view("remoteStop").getVisibility());
            snapshot(true, false, new JSONArray(), 9);
            // Goals and startup preparation can be busy without a live reply.
            field("displayedConversation", new JSONObject().put("activity", "running")); invoke("updateControls");
            assertTrue(view("remoteSend").isEnabled());
            field("editingSeq", 3L); invoke("updateControls"); assertFalse(view("remoteSend").isEnabled());
            field("editingSeq", -1L); field("connected", false); invoke("updateControls"); assertFalse(view("remoteSend").isEnabled());
        });
    }

    public void testPausedQueueCanResumeAndStartingMessageCannotBeRemoved() {
        ui(() -> snapshot(true, true, new JSONArray().put(entry("one", "starting")).put(entry("two", "paused")), 3));
        openQueueSheet();
        ui(() -> {
            assertFalse(view("remoteQueueRemove:one").isEnabled()); assertTrue(view("remoteQueueRemove:two").isEnabled());
            assertFalse(view("remoteQueueSteer:two").isEnabled());
            assertTrue(view("remoteQueueResume").isEnabled());
            input().setText("检查完成后再执行下一项");
            field("foreground", true); view("remoteQueueResume").performClick();
            JSONObject pending = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("queue-resume", pending.getString("action"));
            assertEquals("检查完成后再执行下一项", input().getText().toString());
            finish(pending, new JSONObject().put("ok", true).put("queue", new JSONArray().put(entry("two", "queued"))).put("queueVersion", 4));
            assertNull(view("remoteQueueResume"));
        });
        openQueueSheet();
        ui(() -> {
            view("remoteQueueRemove:two").performClick();
            JSONObject remove = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("queue-remove", remove.getString("action")); assertEquals("two", remove.getString("queueId"));
        });
    }

    public void testQueueSheetOpenedFromTrayKeepsActionsInsetAndSeparated() throws Exception {
        ui(() -> {
            snapshot(true, true, new JSONArray().put(entry("one", "queued")).put(entry("two", "queued")), 3);
            assertNull("Queue status belongs in the tray, without a duplicate summary row", view("remoteWorkSummary"));
            input().setText("任务完成后，把最终文件整理到一起");
            View tray = view("remoteQueueTray");
            assertNotNull(tray);
            float density = activity.getResources().getDisplayMetrics().density;
            assertTrue("The inline queue summary must stay compact", tray.getHeight() <= Math.round(80 * density));
        });
        getInstrumentation().waitForIdleSync();
        // Allow the page transition and the first surface frame to finish.
        android.os.SystemClock.sleep(600);
        android.graphics.Bitmap tray = getInstrumentation().getUiAutomation().takeScreenshot();
        assertNotNull(tray);
        java.io.File trayTarget = new java.io.File(getInstrumentation().getTargetContext().getExternalFilesDir(null), "remote-queue-tray.png");
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(trayTarget)) {
            tray.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
        }
        tray.recycle();
        openQueueSheet();
        android.os.SystemClock.sleep(500);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            android.graphics.Rect bounds = new android.graphics.Rect();
            View sheet = view("queueSheet");
            assertTrue(sheet.getGlobalVisibleRect(bounds));
            int screenWidth = activity.getResources().getDisplayMetrics().widthPixels;
            assertTrue("Queue sheet must stay inside the screen", bounds.left >= 0 && bounds.right <= screenWidth);
            assertEquals("Queue cards must stay flat inside the elevated sheet", 0f,
                view("remoteQueue:one").getElevation(), 0f);
            assertFalse("The sheet list should rely on the visible next card, not a scrollbar",
                ((android.widget.ScrollView) view("remoteQueueList")).isVerticalScrollBarEnabled());
            assertNull("The queue phase explanation must stay in the header, not repeat as a banner",
                view("remoteQueueNotice"));
            for (String tag : new String[]{"remoteQueueEdit:one", "remoteQueueSteer:one"}) {
                TextView action = (TextView) view(tag);
                assertTrue(action.getGlobalVisibleRect(bounds)); assertEquals(action.getHeight(), bounds.height());
                assertEquals(1, action.getLineCount());
                assertNotNull("Each queue action must carry its icon", action.getCompoundDrawablesRelative()[0]);
                assertTrue("Action label must fit on narrow screens", action.getPaint().measureText(action.getText().toString())
                    <= action.getWidth() - action.getPaddingLeft() - action.getPaddingRight());
            }
            // The three actions share one inset row; keep clear air between
            // their 44dp targets instead of letting them touch the card edge.
            TextView edit = (TextView) view("remoteQueueEdit:one");
            TextView steer = (TextView) view("remoteQueueSteer:one");
            TextView remove = (TextView) view("remoteQueueRemove:one");
            assertTrue(edit.getGlobalVisibleRect(bounds)); int editRight = bounds.right;
            assertTrue(steer.getGlobalVisibleRect(bounds)); int steerLeft = bounds.left;
            int steerRight = bounds.right;
            assertTrue(remove.getGlobalVisibleRect(bounds)); int removeLeft = bounds.left;
            float density = activity.getResources().getDisplayMetrics().density;
            assertTrue("Edit and Insert must not touch", steerLeft - editRight >= Math.round(6 * density));
            assertTrue("Insert and Remove must not touch", removeLeft - steerRight >= Math.round(6 * density));
            View card = view("remoteQueue:one");
            assertTrue(card.getGlobalVisibleRect(bounds)); int cardInnerRight = bounds.right - card.getPaddingRight();
            assertTrue(remove.getGlobalVisibleRect(bounds));
            assertTrue("Queue actions must stay inset from the card", cardInnerRight - bounds.right >= Math.round(4 * density));
        });
        android.os.SystemClock.sleep(2200);
        getInstrumentation().waitForIdleSync();
        android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
        assertNotNull(screenshot);
        java.io.File target = new java.io.File(getInstrumentation().getTargetContext().getExternalFilesDir(null), "remote-queue.png");
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(target)) { screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output); }
        screenshot.recycle();
    }

    public void testQueueSheetLightAppearanceKeepsHierarchyAndActionsInsideTheSheet() throws Exception {
        ui(() -> snapshot(true, true, new JSONArray().put(entry("one", "queued")).put(entry("two", "queued")), 3));
        openQueueSheet();
        var context = getInstrumentation().getTargetContext();
        String theme = MobilePreferences.get(context, "theme");
        String language = MobilePreferences.get(context, "language");
        try {
            MobilePreferences.set(context, "theme", "light");
            MobilePreferences.set(context, "language", "zh-CN");
            activity.finish();
            getInstrumentation().waitForIdleSync();
            activity = (MainActivity) getInstrumentation().startActivitySync(
                new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            ui(() -> {
                invoke("stopNetwork"); field("store", store); field("credentials", store.load());
                field("chinese", true); field("foreground", false); field("conversationId", id);
                invoke("detailScreen"); field("api", null);
                field("connected", true); field("controlAllowed", true);
                snapshot(true, true, new JSONArray().put(entry("one", "queued")).put(entry("two", "queued")), 4);
            });
            openQueueSheet();
        } catch (Exception error) {
            throw new AssertionError(error);
        }
        ui(() -> {
            android.graphics.Rect bounds = new android.graphics.Rect();
            android.graphics.Rect sheetBounds = new android.graphics.Rect();
            View sheet = view("queueSheet");
            assertTrue(sheet.getGlobalVisibleRect(sheetBounds));
            assertTrue("A light sheet must draw its panel before the screenshot", sheetBounds.width() > 0 && sheetBounds.height() > 0);
            TextView edit = (TextView) view("remoteQueueEdit:one");
            assertTrue(edit.getGlobalVisibleRect(bounds));
            assertTrue("The actions must remain visible in light appearance", bounds.bottom <= sheetBounds.bottom);
            TextView summary = (TextView) view("remoteQueueSummary");
            assertEquals("手机 1 · 电脑 1 · 等待当前任务结束", summary.getText().toString());
            assertEquals("下一条", ((TextView) view("remoteQueueNext")).getText().toString());
        });
        android.os.SystemClock.sleep(900);
        android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
        assertNotNull(screenshot);
        java.io.File target = new java.io.File(context.getExternalFilesDir(null), "remote-queue-light.png");
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(target)) {
            screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
        }
        screenshot.recycle();
        MobilePreferences.set(context, "theme", theme);
        MobilePreferences.set(context, "language", language);
    }

    public void testQueueEditAndSteerAvailabilityTracksRunConnectionAndStartingState() {
        ui(() -> {
            JSONArray queue = new JSONArray().put(entry("one", "queued")).put(entry("two", "starting"));
            snapshot(true, true, queue, 3);
        });
        openQueueSheet();
        ui(() -> {
            JSONArray queue = new JSONArray().put(entry("one", "queued")).put(entry("two", "starting"));
            assertTrue(((TextView) view("remoteQueueState:one")).getText().toString().startsWith("手机 · "));
            assertTrue(((TextView) view("remoteQueueState:two")).getText().toString().startsWith("电脑 · "));
            assertTrue(view("remoteQueueEdit:one").isEnabled()); assertTrue(view("remoteQueueSteer:one").isEnabled());
            assertFalse(view("remoteQueueEdit:two").isEnabled()); assertFalse(view("remoteQueueSteer:two").isEnabled());
            snapshot(true, false, queue, 3);
            assertTrue(view("remoteQueueEdit:one").isEnabled()); assertFalse(view("remoteQueueSteer:one").isEnabled());
            snapshot(true, true, queue, 3);
            assertTrue(view("remoteQueueSteer:one").isEnabled());
            field("connected", false); invoke("updateControls");
            assertFalse(view("remoteQueueEdit:one").isEnabled()); assertFalse(view("remoteQueueSteer:one").isEnabled());
            field("connected", true); field("controlAllowed", false); invoke("updateControls");
            assertFalse(view("remoteQueueEdit:one").isEnabled()); assertFalse(view("remoteQueueSteer:one").isEnabled());
        });
    }

    public void testGoalSteeringBetweenRoundsJournalsGoalIdAndPreservesDraft() {
        ui(() -> snapshot(true, true, new JSONArray().put(entry("one", "queued")), 3, "goal-current"));
        openQueueSheet();
        ui(() -> {
            JSONArray queue = new JSONArray().put(entry("one", "queued"));
            assertTrue(view("remoteQueueSteer:one").isEnabled());
            snapshot(true, false, queue, 3, "goal-current");
            input().setText("保留当前草稿");
            assertTrue(view("remoteQueueSteer:one").isEnabled());
            // Target changes must repaint even with the same queue and no live reply.
            snapshot(true, false, queue, 3);
            assertFalse(view("remoteQueueSteer:one").isEnabled());
            snapshot(true, false, queue, 3, "goal-current");
            assertTrue(view("remoteQueueSteer:one").isEnabled());
            field("foreground", true); view("remoteQueueSteer:one").performClick();
            JSONObject pending = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("queue-steer", pending.getString("action"));
            assertEquals("goal-current", pending.getString("goalId")); assertFalse(pending.has("runId"));
            assertEquals("one", pending.getString("queueId"));
            assertEquals("保留当前草稿", input().getText().toString());
            finish(pending, new JSONObject().put("ok", true).put("state", "accepted")
                .put("queue", new JSONArray()).put("queueVersion", 4));
            assertNull(view("remoteQueueTray")); assertEquals("保留当前草稿", input().getText().toString());
        });
    }

    public void testSteeringJournalsSelectedQueueIdAndCurrentRunWithoutChangingComposer() {
        ui(() -> snapshot(true, true, new JSONArray().put(entry("one", "queued")).put(entry("two", "queued")), 3));
        openQueueSheet();
        ui(() -> {
            input().setText("保留正在输入的草稿");
            field("foreground", true); view("remoteQueueSteer:two").performClick();
            JSONObject pending = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("queue-steer", pending.getString("action")); assertEquals("two", pending.getString("queueId"));
            assertEquals(1, pending.getLong("runId")); assertEquals("保留正在输入的草稿", input().getText().toString());
            finish(pending, new JSONObject().put("ok", true).put("state", "accepted")
                .put("queue", new JSONArray().put(entry("one", "queued"))).put("queueVersion", 4));
            assertEquals(1, ((JSONArray) field("remoteQueue")).length());
            assertEquals("保留正在输入的草稿", input().getText().toString());
        });
    }

    private android.view.accessibility.AccessibilityNodeInfo accessibleText(String text) {
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (android.os.SystemClock.uptimeMillis() < deadline) {
            var root = getInstrumentation().getUiAutomation().getRootInActiveWindow();
            if (root != null) for (var node : root.findAccessibilityNodeInfosByText(text)) {
                if (text.equals(String.valueOf(node.getText()))) return node;
            }
            android.os.SystemClock.sleep(100);
        }
        fail("Missing accessible text: " + text); return null;
    }

    public void testQueueEditorSavesWithoutChangingDraftOrAttachmentsAndRetainsRejectedText() throws Exception {
        String original = entry("one", "queued").getString("text");
        ui(() -> snapshot(true, true, new JSONArray().put(entry("one", "queued").put("source", "desktop")), 3));
        openQueueSheet();
        ui(() -> {
            input().setText("保留草稿"); field("foreground", true); view("remoteQueueEdit:one").performClick();
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            JSONObject pending = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("queue-edit-begin", pending.getString("action"));
            assertEquals("one", pending.getString("queueId"));
            assertEquals(original, pending.getString("expectedText"));
            finish(pending, new JSONObject().put("ok", true).put("state", "accepted").put("editToken", "lease-1"));
        });
        getInstrumentation().waitForIdleSync();
        android.os.Bundle value = new android.os.Bundle();
        value.putCharSequence(android.view.accessibility.AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "修改后的排队消息");
        assertTrue(accessibleText(original).performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_SET_TEXT, value));
        getInstrumentation().waitForIdleSync();
        assertTrue(accessibleText("保存").performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK));
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            JSONObject pending = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("queue-edit-save", pending.getString("action")); assertEquals("one", pending.getString("queueId"));
            assertEquals("lease-1", pending.getString("editToken")); assertEquals("修改后的排队消息", pending.getString("prompt"));
            assertEquals("保留草稿", input().getText().toString());
            assertEquals(1, ((JSONArray) field("remoteQueue")).getJSONObject(0).getJSONArray("attachments").length());
            assertEquals("desktop", ((JSONArray) field("remoteQueue")).getJSONObject(0).getString("source"));
            finish(pending, new JSONObject().put("ok", false).put("state", "failed").put("error", "请检查后重试"));
            assertEquals("保留草稿", input().getText().toString());
        });
        getInstrumentation().waitForIdleSync();
        assertNotNull(accessibleText("修改后的排队消息"));
        android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
        assertNotNull(screenshot);
        java.io.File target = new java.io.File(getInstrumentation().getTargetContext().getExternalFilesDir(null), "remote-queue-editor.png");
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(target)) { screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output); }
        screenshot.recycle();
        assertTrue(accessibleText("取消").performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK));
    }

    public void testWorkStatusQueueHandoffKeepsActionRowClear() throws Exception {
        ui(() -> {
            JSONArray queue = new JSONArray().put(entry("one", "queued"));
            snapshot(true, true, queue, 3);
            field("connected", true); field("controlAllowed", true);
            invoke("updateControls");
            invoke("showWorkSheet");
        });
        android.os.SystemClock.sleep(500);
        getInstrumentation().waitForIdleSync();
        assertNotNull("Work status must show queued messages", view("remoteQueueManage"));
        ui(() -> view("remoteQueueManage").performClick());
        android.os.SystemClock.sleep(500);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            assertNotNull("Work status must open the full send queue", view("queueSheet"));
            assertNotNull("The queued message must remain visible", view("remoteQueue:one"));
            View edit = view("remoteQueueEdit:one");
            View steer = view("remoteQueueSteer:one");
            View remove = view("remoteQueueRemove:one");
            assertNotNull(edit); assertNotNull(steer); assertNotNull(remove);
            android.graphics.Rect bounds = new android.graphics.Rect();
            assertTrue(edit.getGlobalVisibleRect(bounds)); int editRight = bounds.right;
            assertTrue(steer.getGlobalVisibleRect(bounds)); int steerLeft = bounds.left;
            int steerRight = bounds.right;
            assertTrue(remove.getGlobalVisibleRect(bounds)); int removeLeft = bounds.left;
            float density = activity.getResources().getDisplayMetrics().density;
            assertTrue("Work-status and tray views must share the same inset action row",
                steerLeft - editRight >= Math.round(6 * density));
            assertTrue("Work-status and tray views must share the same action gaps",
                removeLeft - steerRight >= Math.round(6 * density));
        });
    }
}
