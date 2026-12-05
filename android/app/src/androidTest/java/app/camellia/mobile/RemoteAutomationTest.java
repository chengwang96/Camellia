package app.camellia.mobile;

import android.Manifest;
import android.app.AlertDialog;
import android.content.ContentValues;
import android.content.Intent;
import android.provider.CalendarContract;
import android.provider.CalendarContract.Calendars;
import android.provider.CalendarContract.Events;
import android.provider.CalendarContract.Reminders;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.time.Instant;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.time.temporal.ChronoUnit;

// The phone shows the goal and scheduled-task state the desktop already reports
// in its snapshot, and pauses or resumes them with the existing commands.
public class RemoteAutomationTest extends InstrumentationTestCase {
    private MainActivity activity;
    private JSONObject credentials;
    private String previousTheme;

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        previousTheme = MobilePreferences.get(context, "theme");
        MobilePreferences.set(context, "theme", "system");
        context.getSharedPreferences("remote-status-test", 0).edit().clear().commit();
        credentials = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "test");
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> {
            var stop = MainActivity.class.getDeclaredMethod("stopNetwork"); stop.setAccessible(true); stop.invoke(activity);
            field("credentials", credentials); field("chinese", true); field("foreground", false);
            field("conversationId", "automation-test");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
        });
    }

    @Override protected void tearDown() throws Exception {
        ui(() -> activity.finish());
        getInstrumentation().waitForIdleSync();
        // onStop persists drafts. Finish the old fixture's lifecycle before
        // another test writes its own credentials and pending command.
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (!activity.isDestroyed() && android.os.SystemClock.uptimeMillis() < deadline) android.os.SystemClock.sleep(20);
        assertTrue("Automation fixture activity did not finish", activity.isDestroyed());
        MobilePreferences.set(getInstrumentation().getTargetContext(), "theme", previousTheme);
        super.tearDown();
    }

    private interface Check { void run() throws Exception; }
    private void ui(Check check) {
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Exception error) { throw new AssertionError(error); } });
    }

    private void field(String name, Object value) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); member.set(activity, value);
    }

    private void render(JSONObject automation) throws Exception {
        render(automation, new JSONArray());
    }

    private void render(JSONObject automation, JSONArray rows) throws Exception {
        render(automation, rows, null, "control");
    }

    private void render(JSONObject automation, JSONArray rows, JSONObject live, String permission) throws Exception {
        var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true);
        JSONObject snapshot = new JSONObject().put("instanceId", "test").put("cursor", 1)
            .put("conversation", new JSONObject().put("id", "automation-test").put("title", "自动化"))
            .put("messages", rows).put("nextBefore", JSONObject.NULL).put("permission", permission);
        if (live != null) snapshot.put("live", live);
        if (automation != null) snapshot.put("automation", automation);
        apply.invoke(activity, snapshot);
    }

    private ViewGroup bar() { return activity.getWindow().getDecorView().findViewWithTag("remoteAutomation"); }

    /** The action is an icon + one-line label container; read the label itself. */
    private TextView goalLabel(View toggle) {
        View label = toggle == null ? null : toggle.findViewWithTag("remoteGoalToggleLabel");
        assertNotNull("Goal action is missing its label", label);
        return (TextView) label;
    }

    private android.app.Dialog workSheet() throws Exception {
        var member = MainActivity.class.getDeclaredField("workDialog"); member.setAccessible(true);
        return (android.app.Dialog) member.get(activity);
    }

    private View openWorkSheet() throws Exception {
        assertNull(activity.getWindow().getDecorView().findViewWithTag("remoteWorkSummary"));
        TextView footer = activity.getWindow().getDecorView().findViewWithTag("connectionStatus");
        assertTrue(footer.isShown());
        assertTrue(footer.getText().toString().contains("目标") || footer.getText().toString().contains("定时任务"));
        assertTrue(footer.performClick());
        assertTrue(workSheet().isShowing());
        return workSheet().getWindow().getDecorView();
    }

    public void testWorkSheetShowsRootGoalDuringLiveTurnAndUpdatesInPlace() {
        ui(() -> {
            String objective = "核对原文后建立从零起转的十秒脚本基线，保存每一步证据与进度，随后验证因果反馈和扰动恢复。";
            JSONObject goal = new JSONObject().put("id", "live-goal").put("objective", objective)
                .put("phase", "active").put("armed", true).put("roundsStarted", 3);
            JSONObject automation = new JSONObject().put("goal", goal);
            JSONObject live = new JSONObject().put("runId", 3).put("text", "正在核对原文");
            render(automation, new JSONArray(), live, "control");
            View sheet = openWorkSheet();
            TextView detail = sheet.findViewWithTag("remoteGoalObjective");
            assertNotNull("The summary must open the goal from snapshot.automation, not live.automation", detail);
            assertEquals(objective, detail.getText().toString());
            assertEquals(Integer.MAX_VALUE, detail.getMaxLines());
            assertFalse("The goal body must not enter Android's selectable-text layout path",
                detail.isTextSelectable());
            assertTrue("Long press still copies the whole goal",
                detail.isLongClickable() && detail.hasOnLongClickListeners());
            assertEquals("目标进行中", ((TextView) sheet.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("第 3 轮", ((TextView) sheet.findViewWithTag("remoteGoalRounds")).getText().toString());
            String goalSubtitle = ((TextView) sheet.findViewWithTag("workSheetSubtitle")).getText().toString();
            assertTrue(goalSubtitle.contains("目标进行中"));
            assertEquals("The goal action keeps a 48dp touch target",
                Math.round(48 * activity.getResources().getDisplayMetrics().density),
                sheet.findViewWithTag("remoteGoalToggle").getMinimumHeight());
            assertTrue(sheet.findViewWithTag("remoteGoalToggle").isEnabled());
            live.put("text", "原文核对仍在进行");
            render(automation, new JSONArray(), live, "control");
            assertSame("Live text updates must preserve goal content", detail, sheet.findViewWithTag("remoteGoalObjective"));
            assertEquals("Live updates must keep the full-width wrapping layout", ViewGroup.LayoutParams.MATCH_PARENT,
                detail.getLayoutParams().width);
            goal.put("phase", "paused").put("armed", false);
            render(automation, new JSONArray(), null, "control");
            assertTrue(workSheet().isShowing());
            assertEquals("目标已暂停", ((TextView) sheet.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("恢复", (goalLabel(sheet.findViewWithTag("remoteGoalToggle")).getText().toString()));
            render(automation, new JSONArray(), null, "view");
            assertFalse("Read-only devices cannot control the goal", sheet.findViewWithTag("remoteGoalToggle").isEnabled());
            render(automation, new JSONArray(), null, "control");
            assertTrue("Reconnecting re-enables the control", sheet.findViewWithTag("remoteGoalToggle").isEnabled());
            render(null);
            assertNull("Removing automation must clear an open sheet", sheet.findViewWithTag("remoteGoal"));
            assertEquals("就绪", ((TextView) activity.getWindow().getDecorView().findViewWithTag("connectionStatus")).getText().toString());
        });
    }

    public void testFooterCombinesLiveGoalScheduledAndBackgroundWork() {
        ui(() -> {
            JSONObject automation = new JSONObject().put("goal", new JSONObject().put("id", "footer-goal")
                .put("objective", "核对测试结果").put("phase", "active").put("armed", true))
                .put("tasks", new JSONArray().put(new JSONObject().put("id", "footer-task")
                    .put("instruction", "检查构建").put("status", "scheduled").put("intervalMinutes", 10)));
            render(automation, new JSONArray(), new JSONObject().put("runId", 7).put("text", "正在核对"), "control");
            field("displayedConversation", new JSONObject().put("id", "automation-test").put("activity", "running").put("backgroundTaskCount", 2));
            var update = MainActivity.class.getDeclaredMethod("updateControls"); update.setAccessible(true); update.invoke(activity);
            TextView footer = activity.getWindow().getDecorView().findViewWithTag("connectionStatus");
            assertEquals("正在回复… · 目标进行中 · 定时任务 1 · 后台任务 2  ›", footer.getText().toString());
            assertEquals(1, footer.getMaxLines());
            View sheet = openWorkSheet();
            assertNotNull(sheet.findViewWithTag("remoteGoalObjective"));
            assertNotNull(sheet.findViewWithTag("remoteTaskRow:footer-task"));
        });
    }

    public void testWorkSheetShowsWaitingGoalWithoutLiveTurn() throws Exception {
        ui(() -> {
            render(new JSONObject().put("goal", new JSONObject().put("id", "waiting-sheet")
                .put("objective", "完成十秒基线验证后，继续因果反馈和扰动恢复研究，并保存可复查的进度。")
                .put("phase", "active").put("armed", true).put("waiting", new JSONObject()
                    .put("reason", "仿真仍在运行，等待结果后继续核对。").put("until", System.currentTimeMillis() + 120000))));
            View sheet = openWorkSheet();
            assertNotNull(sheet.findViewWithTag("remoteGoalObjective"));
            assertEquals("目标等待中", ((TextView) sheet.findViewWithTag("remoteGoalState")).getText().toString());
            assertNotNull(sheet.findViewWithTag("remoteGoalWaitingReason"));
            assertNotNull(sheet.findViewWithTag("remoteGoalNextCheck"));
            assertTrue(((TextView) sheet.findViewWithTag("workSheetSubtitle")).getText().toString().contains("目标等待中"));
            assertEquals("暂停", (goalLabel(sheet.findViewWithTag("remoteGoalToggle")).getText().toString()));
        });
        getInstrumentation().waitForIdleSync();
        android.os.SystemClock.sleep(300);
        java.io.File directory = new java.io.File(activity.getExternalFilesDir(null), "workbench-visuals");
        assertTrue(directory.isDirectory() || directory.mkdirs());
        android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
        try (var output = new java.io.FileOutputStream(new java.io.File(directory, "goal-work-sheet.png"))) {
            assertTrue(screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output));
        } finally { screenshot.recycle(); }
    }

    public void testWorkSheetKeepsTasksButDoesNotReviveAnOldCompletedGoal() {
        ui(() -> {
            JSONObject task = new JSONObject().put("id", "task-sheet").put("instruction", "每十分钟检查构建与测试结果，失败时保留完整日志。")
                .put("status", "scheduled").put("intervalMinutes", 10);
            JSONObject automation = new JSONObject().put("goal", new JSONObject().put("id", "old-goal")
                .put("objective", "旧目标").put("phase", "complete").put("completedAt", 2000))
                .put("tasks", new JSONArray().put(task));
            render(automation, new JSONArray().put(message(1, "user", 3000)));
            View sheet = openWorkSheet();
            assertNull(sheet.findViewWithTag("remoteGoal"));
            assertTrue(sheet.findViewWithTag("remoteTaskRow:task-sheet").performClick());
            assertEquals(task.optString("instruction"), ((TextView) sheet.findViewWithTag("remoteTaskInstruction")).getText().toString());
            assertEquals("暂停任务", ((TextView) sheet.findViewWithTag("remoteTaskToggle")).getText().toString());
            task.put("status", "paused"); render(automation);
            assertEquals("恢复任务", ((TextView) sheet.findViewWithTag("remoteTaskToggle")).getText().toString());
            assertSame(sheet.findViewWithTag("remoteTaskToggle").getParent(), sheet.findViewWithTag("remoteTaskCancel").getParent());
            assertTrue(sheet.findViewWithTag("remoteTaskBack").performClick());
            assertTrue(sheet.findViewWithTag("remoteTaskFilter:active").performClick());
            assertNull(sheet.findViewWithTag("remoteTaskRow:task-sheet"));
            assertTrue(sheet.findViewWithTag("remoteTaskFilter:paused").performClick());
            assertNotNull(sheet.findViewWithTag("remoteTaskRow:task-sheet"));
            var rebuild = MainActivity.class.getDeclaredMethod("rebuildDetailForConfiguration"); rebuild.setAccessible(true); rebuild.invoke(activity);
            assertNull("Rebuilding the page must dismiss its old sheet", workSheet());
            sheet = openWorkSheet();
            assertNotNull("Retained automation must survive a layout rebuild", sheet.findViewWithTag("remoteTaskRow:task-sheet"));
            assertNull(sheet.findViewWithTag("remoteGoal"));
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            assertNull(workSheet());
            render(null);
            assertEquals("就绪", ((TextView) activity.getWindow().getDecorView().findViewWithTag("connectionStatus")).getText().toString());
        });
    }

    private JSONObject message(long seq, String role, long at) throws Exception {
        return new JSONObject().put("seq", seq).put("role", role).put("at", at).put("text", "会话内容 " + seq);
    }

    public void testCompletedGoalDisappearsAfterNewUserMessageAndStaysHiddenOnReopen() {
        ui(() -> {
            JSONObject automation = new JSONObject().put("goal", new JSONObject().put("id", "goal-1")
                .put("objective", "完成季度报告").put("phase", "complete").put("completedAt", 2000));
            JSONArray rows = new JSONArray().put(message(1, "user", 1000)).put(message(2, "assistant", 2000));
            render(automation, rows);
            assertNotNull(bar().findViewWithTag("remoteGoal"));
            // Drafts, failed/unconfirmed sends, and assistant-only updates are
            // not a later user turn in the confirmed transcript.
            var composer = MainActivity.class.getDeclaredField("composer"); composer.setAccessible(true);
            ((android.widget.EditText) composer.get(activity)).setText("下一项任务的草稿");
            field("outgoingMessage", new JSONObject().put("conversationId", "automation-test").put("delivery", "failed")
                .put("payload", new JSONObject().put("action", "send").put("requestId", "failed-send").put("prompt", "下一项任务")));
            rows.put(message(3, "assistant", 2500)); render(automation, rows);
            assertNotNull(bar().findViewWithTag("remoteGoal"));
            field("outgoingMessage", null);
            rows.put(message(4, "user", 3000)); render(automation, rows);
            assertEquals(View.GONE, bar().getVisibility());
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            render(automation, rows);
            assertEquals(View.GONE, bar().getVisibility());
            // A distinct goal with the same objective still gets its notice.
            automation.getJSONObject("goal").put("id", "goal-2").put("completedAt", 4000);
            render(automation, rows);
            assertNotNull(bar().findViewWithTag("remoteGoal"));
        });
    }

    public void testLegacyCompletionDoesNotReturnAndTasksRemainVisible() {
        ui(() -> {
            JSONObject goal = new JSONObject().put("objective", "完成季度报告").put("phase", "complete");
            JSONObject automation = new JSONObject().put("goal", goal).put("tasks", new JSONArray()
                .put(new JSONObject().put("id", "t1").put("instruction", "检查日志").put("status", "paused").put("intervalMinutes", 10)));
            JSONArray rows = new JSONArray().put(message(1, "user", 1000));
            render(automation, rows);
            assertNull(bar().findViewWithTag("remoteGoal"));
            assertNotNull(bar().findViewWithTag("remoteTask"));
            goal.put("phase", "active").put("armed", true); render(automation, rows);
            goal.put("phase", "complete").put("armed", false); render(automation, rows);
            assertNotNull(bar().findViewWithTag("remoteGoal"));
            rows.put(message(2, "user", 2000)); render(automation, rows);
            assertNull(bar().findViewWithTag("remoteGoal"));
            assertEquals(View.VISIBLE, bar().getVisibility());
            assertEquals("恢复", ((TextView) bar().findViewWithTag("remoteTaskToggle")).getText().toString());
        });
    }

    public void testNewMessagesKeepUnfinishedGoalControls() {
        ui(() -> {
            JSONObject goal = new JSONObject().put("id", "goal-1").put("objective", "完成季度报告").put("phase", "active").put("armed", true);
            JSONObject automation = new JSONObject().put("goal", goal);
            JSONArray rows = new JSONArray().put(message(1, "user", 1000));
            render(automation, rows);
            rows.put(message(2, "user", 3000)); render(automation, rows);
            assertEquals("暂停", (goalLabel(bar().findViewWithTag("remoteGoalToggle")).getText().toString()));
            goal.put("phase", "blocked").put("armed", false); render(automation, rows);
            assertEquals("恢复", (goalLabel(bar().findViewWithTag("remoteGoalToggle")).getText().toString()));
        });
    }

    public void testGoalStateIsVisibleWithItsObjective() {
        ui(() -> {
            render(new JSONObject().put("goal", new JSONObject()
                .put("objective", "完成季度报告").put("phase", "active").put("armed", true).put("roundsStarted", 2)));
            assertEquals(View.VISIBLE, bar().getVisibility());
            View card = bar().findViewWithTag("remoteGoal");
            assertNotNull(card);
            assertEquals("目标进行中", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("完成季度报告", ((TextView) card.findViewWithTag("remoteGoalObjective")).getText().toString());
            assertEquals("第 2 轮", ((TextView) card.findViewWithTag("remoteGoalRounds")).getText().toString());
            TextView summary = card.findViewWithTag("remoteGoalObjective");
            assertEquals(2, summary.getMaxLines());
            assertFalse("The transcript summary must wrap instead of staying single-line", summary.isSingleLine());
            // A running goal offers Pause; the label must match the state.
            View toggle = card.findViewWithTag("remoteGoalToggle");
            assertNotNull(toggle);
            assertEquals("暂停", goalLabel(toggle).getText().toString());
            assertEquals("The native action stays on one line", 1, goalLabel(toggle).getMaxLines());
            assertNotNull("The pause icon sits beside the label, both inside the centred action",
                toggle.findViewWithTag("remoteGoalToggleIcon"));
            assertEquals("Icon and label share one horizontal row", LinearLayout.HORIZONTAL,
                ((LinearLayout) toggle).getOrientation());
            assertTrue(toggle.hasOnClickListeners());
        });
    }

    public void testPausedAndBlockedGoalsOfferResumeAndCompletedGoalsDoNotAct() {
        ui(() -> {
            render(new JSONObject().put("goal", new JSONObject()
                .put("objective", "完成季度报告").put("phase", "active").put("armed", false)));
            View card = bar().findViewWithTag("remoteGoal");
            assertEquals("目标已暂停", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("恢复", (goalLabel(card.findViewWithTag("remoteGoalToggle")).getText().toString()));
            // The real pause command and reopening a saved Goal use phase=paused.
            render(new JSONObject().put("goal", new JSONObject()
                .put("objective", "完成季度报告").put("phase", "paused").put("armed", false)));
            card = bar().findViewWithTag("remoteGoal");
            assertEquals("目标已暂停", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("恢复", (goalLabel(card.findViewWithTag("remoteGoalToggle")).getText().toString()));
            assertTrue(card.findViewWithTag("remoteGoalToggle").hasOnClickListeners());
            render(new JSONObject().put("goal", new JSONObject()
                .put("objective", "完成季度报告").put("phase", "blocked").put("armed", false)));
            card = bar().findViewWithTag("remoteGoal");
            assertEquals("目标受阻", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("恢复", (goalLabel(card.findViewWithTag("remoteGoalToggle")).getText().toString()));
            // A finished goal is reported, never toggled.
            render(new JSONObject().put("goal", new JSONObject()
                .put("objective", "完成季度报告").put("phase", "complete").put("armed", false)));
            card = bar().findViewWithTag("remoteGoal");
            assertEquals("目标已完成", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertNull(card.findViewWithTag("remoteGoalToggle"));
        });
    }

    public void testWaitingGoalShowsDetailsAndClearsThemWhenPausedOrRunningAgain() {
        ui(() -> {
            long until = System.currentTimeMillis() + 120000;
            JSONObject goal = new JSONObject().put("id", "waiting-goal").put("objective", "等待构建完成")
                .put("phase", "active").put("armed", true).put("waiting", new JSONObject()
                    .put("reason", "构建仍在运行，请等待下一次检查。").put("until", until));
            JSONObject automation = new JSONObject().put("goal", goal);
            render(automation);
            View card = bar().findViewWithTag("remoteGoal");
            assertEquals("目标等待中", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertEquals("构建仍在运行，请等待下一次检查。", ((TextView) card.findViewWithTag("remoteGoalWaitingReason")).getText().toString());
            String date = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT,
                java.util.Locale.SIMPLIFIED_CHINESE).format(new java.util.Date(until));
            assertEquals("下次检查：" + date, ((TextView) card.findViewWithTag("remoteGoalNextCheck")).getText().toString());
            assertEquals("暂停", (goalLabel(card.findViewWithTag("remoteGoalToggle")).getText().toString()));
            field("chinese", false); render(automation);
            card = bar().findViewWithTag("remoteGoal");
            assertEquals("Goal waiting", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertTrue(((TextView) card.findViewWithTag("remoteGoalNextCheck")).getText().toString().startsWith("Next check: "));
            field("chinese", true);
            goal.put("phase", "paused").put("armed", false); render(automation);
            card = bar().findViewWithTag("remoteGoal");
            assertEquals("恢复", (goalLabel(card.findViewWithTag("remoteGoalToggle")).getText().toString()));
            assertNull(card.findViewWithTag("remoteGoalWaitingReason")); assertNull(card.findViewWithTag("remoteGoalNextCheck"));
            View sheet = openWorkSheet();
            assertEquals("The sheet subtitle follows a live goal change",
                "自动化 · 目标已暂停", ((TextView) sheet.findViewWithTag("workSheetSubtitle")).getText().toString());
            goal.remove("waiting"); goal.put("phase", "active").put("armed", true); render(automation);
            assertEquals("The open sheet subtitle updates in place",
                "自动化 · 目标进行中", ((TextView) sheet.findViewWithTag("workSheetSubtitle")).getText().toString());
            card = bar().findViewWithTag("remoteGoal");
            assertEquals("目标进行中", ((TextView) card.findViewWithTag("remoteGoalState")).getText().toString());
            assertNull(card.findViewWithTag("remoteGoalWaitingReason")); assertNull(card.findViewWithTag("remoteGoalNextCheck"));
        });
    }

    public void testScheduledTaskOffersPauseBetweenChecksAndResumeAfterPausing() {
        ui(() -> {
            JSONObject task = new JSONObject().put("id", "scheduled-task").put("instruction", "检查构建")
                .put("status", "scheduled").put("intervalMinutes", 10);
            JSONObject automation = new JSONObject().put("tasks", new JSONArray().put(task));
            render(automation);
            View card = bar().findViewWithTag("remoteTask");
            assertEquals("等待", ((TextView) card.findViewWithTag("remoteTaskState")).getText().toString());
            assertEquals("暂停", ((TextView) card.findViewWithTag("remoteTaskToggle")).getText().toString());
            assertTrue(card.findViewWithTag("remoteTaskToggle").hasOnClickListeners());
            task.put("status", "paused"); render(automation);
            card = bar().findViewWithTag("remoteTask");
            assertEquals("恢复", ((TextView) card.findViewWithTag("remoteTaskToggle")).getText().toString());
            task.put("status", "complete"); render(automation);
            assertNull(bar().findViewWithTag("remoteTaskToggle"));
        });
    }

    public void testTaskSheetShowsFullEvidenceLimitsHistoryAndReadOnlyControls() {
        ui(() -> {
            String instruction = "检查完整日志与内存趋势，保留证据。".repeat(80);
            String result = "记录检查结果，不推断没有证据的结论。".repeat(50);
            JSONObject task = new JSONObject().put("id", "task-details").put("instruction", instruction)
                .put("status", "scheduled").put("intervalMinutes", 10).put("runs", 2).put("maxRuns", 48)
                .put("repairs", 0).put("maxRepairs", 0).put("nextRunAt", 1794909600000L).put("expiresAt", 1795082400000L)
                .put("lastResult", result).put("history", new JSONArray().put(new JSONObject().put("at", 1794909000000L).put("message", "检查证据")));
            JSONObject automation = new JSONObject().put("tasks", new JSONArray().put(task));
            render(automation);
            View sheet = openWorkSheet();
            assertTrue(sheet.findViewWithTag("remoteTaskRow:task-details").performClick());
            assertTrue(sheet.findViewWithTag("remoteTaskDescriptionToggle").performClick());
            assertEquals(instruction, ((TextView) sheet.findViewWithTag("remoteTaskInstruction")).getText().toString());
            assertEquals(4, ((TextView) sheet.findViewWithTag("remoteTaskInstruction")).getMaxLines());
            sheet.findViewWithTag("remoteTaskInstructionExpand").performClick();
            assertEquals(Integer.MAX_VALUE, ((TextView) sheet.findViewWithTag("remoteTaskInstruction")).getMaxLines());
            assertEquals(result, ((TextView) sheet.findViewWithTag("remoteTaskResult")).getText().toString());
            assertEquals("2/48 次检查 · 0/0 次恢复", ((TextView) sheet.findViewWithTag("remoteTaskCounts")).getText().toString());
            assertTrue(((TextView) sheet.findViewWithTag("remoteTaskNextCheck")).getText().toString().startsWith("下次检查："));
            assertNotNull(sheet.findViewWithTag("remoteTaskDeadline"));
            assertEquals(View.GONE, sheet.findViewWithTag("remoteTaskHistory").getVisibility());
            sheet.findViewWithTag("remoteTaskHistoryToggle").performClick();
            assertEquals(View.VISIBLE, sheet.findViewWithTag("remoteTaskHistory").getVisibility());
            assertTrue(sheet.findViewWithTag("remoteTaskCancel").hasOnClickListeners());
            assertTrue(sheet.findViewWithTag("remoteTaskCancel").isEnabled());
            field("chinese", false);
            render(automation, new JSONArray(), null, "read");
            assertEquals(Integer.MAX_VALUE, ((TextView) sheet.findViewWithTag("remoteTaskInstruction")).getMaxLines());
            assertFalse(sheet.findViewWithTag("remoteTaskToggle").isEnabled());
            assertFalse(sheet.findViewWithTag("remoteTaskCancel").isEnabled());
            assertEquals("2/48 checks · 0/0 recoveries", ((TextView) sheet.findViewWithTag("remoteTaskCounts")).getText().toString());
            task.put("status", "cancelled"); render(automation);
            assertEquals("Cancelled", ((TextView) sheet.findViewWithTag("remoteTaskState")).getText().toString());
            assertNull(sheet.findViewWithTag("remoteTaskCancel"));
            assertNull(sheet.findViewWithTag("remoteTaskToggle"));
        });
    }

    public void testTaskFilterAndDetailsSurviveRotation() throws Exception {
        boolean landscape = activity.getResources().getConfiguration().orientation
            == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        android.app.Dialog[] retained = new android.app.Dialog[1];
        ui(() -> {
            JSONObject paused = new JSONObject().put("id", "rotation-paused").put("instruction", "检查任务状态")
                .put("status", "paused").put("intervalMinutes", 30).put("maxRuns", 5);
            JSONObject active = new JSONObject().put("id", "rotation-active").put("instruction", "整理定时记录")
                .put("status", "scheduled").put("intervalMinutes", 90);
            render(new JSONObject().put("tasks", new JSONArray().put(paused).put(active)));
            View sheet = openWorkSheet();
            assertTrue(sheet.findViewWithTag("remoteTaskFilter:paused").performClick());
            assertTrue(sheet.findViewWithTag("remoteTaskRow:rotation-paused").performClick());
            assertTrue(sheet.findViewWithTag("remoteTaskDescriptionToggle").performClick());
            retained[0] = workSheet();
        });
        try {
            rotateTaskPage(!landscape);
            assertTaskPageRetained(retained[0]);
            rotateTaskPage(landscape);
            assertTaskPageRetained(retained[0]);
            ui(() -> {
                View sheet = retained[0].getWindow().getDecorView();
                assertTrue(sheet.findViewWithTag("remoteTaskBack").performClick());
                assertTrue(sheet.findViewWithTag("remoteTaskFilter:paused").isSelected());
                assertNull(sheet.findViewWithTag("remoteTaskRow:rotation-active"));
                assertNotNull(sheet.findViewWithTag("remoteTaskRow:rotation-paused"));
            });
        } finally {
            ui(() -> activity.setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED));
        }
    }

    private void rotateTaskPage(boolean landscape) throws Exception {
        int orientation = landscape ? android.content.res.Configuration.ORIENTATION_LANDSCAPE
            : android.content.res.Configuration.ORIENTATION_PORTRAIT;
        ui(() -> activity.setRequestedOrientation(landscape ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
            : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
        long until = System.nanoTime() + 5_000_000_000L;
        while (activity.getResources().getConfiguration().orientation != orientation && System.nanoTime() < until)
            Thread.sleep(25);
        getInstrumentation().waitForIdleSync();
        assertEquals(orientation, activity.getResources().getConfiguration().orientation);
    }

    private void assertTaskPageRetained(android.app.Dialog retained) {
        ui(() -> {
            assertSame(retained, workSheet());
            assertTrue(retained.isShowing());
            View sheet = retained.getWindow().getDecorView();
            assertTrue(sheet.findViewWithTag("remoteTaskInstruction").isShown());
            View resume = sheet.findViewWithTag("remoteTaskToggle"), cancel = sheet.findViewWithTag("remoteTaskCancel");
            int[] a = new int[2], b = new int[2];
            resume.getLocationOnScreen(a); cancel.getLocationOnScreen(b);
            assertEquals(a[1], b[1]);
            assertTrue(a[0] + resume.getWidth() <= b[0]);
            assertTrue(cancel.getWidth() > 0);
        });
    }

    public void testTaskSheetVisualsAndOutsideDismissal() throws Exception {
        ui(() -> {
            long now = System.currentTimeMillis();
            JSONObject task = new JSONObject().put("id", "visual-task")
                .put("instruction", "每小时检查进程内存、系统压力和日志增长，保留具体数值，不把单次峰值当作泄漏证据。".repeat(20))
                .put("status", "scheduled").put("intervalMinutes", 60).put("runs", 1).put("maxRuns", 48)
                .put("repairs", 0).put("maxRepairs", 0).put("nextRunAt", now + 3_600_000).put("expiresAt", now + 86_400_000)
                .put("lastResult", "已采集 62 次样本，覆盖 61 分钟。主进程 164.4 MiB，渲染器 130.7 MiB。当前没有持续增长告警，继续观察。")
                .put("history", new JSONArray().put(new JSONObject().put("at", now).put("message", "首轮检查已完成，等待下一轮检查。")));
            Instant december = java.time.LocalDate.of(2036, 12, 1).atTime(12, 0).atZone(ZoneId.systemDefault()).toInstant();
            JSONObject once = new JSONObject().put("id", "visual-once").put("instruction", "出门带 Venchi 代金券")
                .put("status", "paused").put("schedule", new JSONObject().put("type", "once").put("at", december.toString()));
            render(new JSONObject().put("tasks", new JSONArray().put(task).put(once)));
            View sheet = openWorkSheet();
            View onceRow = sheet.findViewWithTag("remoteTaskRow:visual-once");
            TextView onceTime = onceRow.findViewWithTag("remoteTaskTime");
            assertEquals("执行一次 · 12月1日 · 已暂停", onceTime.getText().toString());
            assertEquals(1, onceTime.getMaxLines());
            assertTrue(sheet.findViewWithTag("remoteTaskRow:visual-task").performClick());
            TextView add = sheet.findViewWithTag("remoteTaskCalendar");
            assertEquals("添加下次检查到日历", add.getText().toString());
        });
        getInstrumentation().waitForIdleSync();
        java.io.File directory = new java.io.File(activity.getExternalFilesDir(null), "workbench-visuals");
        assertTrue(directory.isDirectory() || directory.mkdirs());
        android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
        try (var output = new java.io.FileOutputStream(new java.io.File(directory, "task-work-sheet.png"))) {
            assertTrue(screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output));
        } finally { screenshot.recycle(); }
        long at = android.os.SystemClock.uptimeMillis();
        float y = activity.getResources().getDisplayMetrics().heightPixels / 2f;
        android.view.MotionEvent down = android.view.MotionEvent.obtain(at, at, android.view.MotionEvent.ACTION_DOWN, 2, y, 0);
        android.view.MotionEvent up = android.view.MotionEvent.obtain(at, at + 80, android.view.MotionEvent.ACTION_UP, 2, y, 0);
        try { getInstrumentation().sendPointerSync(down); getInstrumentation().sendPointerSync(up); }
        finally { down.recycle(); up.recycle(); }
        getInstrumentation().waitForIdleSync();
        ui(() -> assertNull("Tapping outside the work sheet dismisses it", workSheet()));
    }

    public void testWorkSheetAddsPausedDailyTaskAndReminderToPhoneCalendar() throws Exception {
        var context = getInstrumentation().getTargetContext();
        var automation = getInstrumentation().getUiAutomation();
        automation.grantRuntimePermission(context.getPackageName(), Manifest.permission.READ_CALENDAR);
        automation.grantRuntimePermission(context.getPackageName(), Manifest.permission.WRITE_CALENDAR);
        var resolver = context.getContentResolver();
        String account = "Camellia calendar test " + System.nanoTime();
        var adapter = Calendars.CONTENT_URI.buildUpon().appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, account).appendQueryParameter(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL);
        var values = new ContentValues();
        values.put(Calendars.ACCOUNT_NAME, account);
        values.put(Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL);
        values.put(Calendars.NAME, account);
        values.put(Calendars.CALENDAR_DISPLAY_NAME, account);
        values.put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER);
        values.put(Calendars.OWNER_ACCOUNT, account);
        values.put(Calendars.VISIBLE, 1);
        values.put(Calendars.SYNC_EVENTS, 1);
        values.put(Calendars.MAX_REMINDERS, 1);
        values.put(Calendars.ALLOWED_REMINDERS, "1");
        var calendar = resolver.insert(adapter.build(), values);
        assertNotNull(calendar);
        String calendarId = calendar.getLastPathSegment();
        try {
            var start = Instant.now().plusSeconds(7200).truncatedTo(ChronoUnit.MINUTES);
            var zone = ZoneId.of("Asia/Hong_Kong");
            String title = "陪小鼠玩";
            String notes = title + "\n周一、周三和周五也给小猫刷牙";
            JSONObject task = new JSONObject().put("id", "calendar-test").put("instruction", notes).put("status", "paused")
                .put("runs", 1).put("maxRuns", 3).put("expiresAt", start.plus(3, ChronoUnit.DAYS).toEpochMilli())
                .put("schedule", new JSONObject().put("type", "daily").put("time", DateTimeFormatter.ofPattern("HH:mm", java.util.Locale.ROOT).withZone(zone).format(start))
                    .put("timeZone", zone.getId()));
            ui(() -> {
                render(new JSONObject().put("tasks", new JSONArray().put(task)), new JSONArray(), null, "read");
                View sheet = openWorkSheet();
                assertTrue(sheet.findViewWithTag("remoteTaskRow:calendar-test").performClick());
                TextView add = sheet.findViewWithTag("remoteTaskCalendar");
                assertEquals("添加到手机日历", add.getText().toString());
                assertTrue("Calendar saves are local to the phone", add.isEnabled());
                add.performClick();
            });
            AlertDialog[] picker = new AlertDialog[1];
            long deadline = System.nanoTime() + 5_000_000_000L;
            while (picker[0] == null && System.nanoTime() < deadline) {
                ui(() -> {
                    if (DialogWindows.focused(activity) instanceof AlertDialog dialog) picker[0] = dialog;
                });
                if (picker[0] == null) Thread.sleep(20);
            }
            assertNotNull("Calendar confirmation must open", picker[0]);
            ui(() -> {
                TextView message = picker[0].findViewById(android.R.id.message);
                assertTrue(message.getText().toString().contains("每天重复"));
                assertTrue(message.getText().toString().contains(zone.getId()));
                View add = picker[0].getButton(AlertDialog.BUTTON_POSITIVE);
                if (add != null) {
                    assertTrue(message.getText().toString().contains(account));
                } else {
                    var matches = new java.util.ArrayList<View>();
                    picker[0].getWindow().getDecorView().findViewsWithText(matches, account, View.FIND_VIEWS_WITH_TEXT);
                    assertEquals(1, matches.size());
                    add = matches.get(0);
                    while (!add.isClickable()) add = (View) add.getParent();
                }
                assertTrue(add.performClick());
            });
            long eventId = -1;
            deadline = System.nanoTime() + 5_000_000_000L;
            String[] columns = {Events._ID, Events.TITLE, Events.DESCRIPTION, Events.DTSTART, Events.EVENT_TIMEZONE, Events.RRULE};
            while (eventId < 0 && System.nanoTime() < deadline) {
                try (var cursor = resolver.query(Events.CONTENT_URI, columns, Events.CALENDAR_ID + " = ?", new String[]{calendarId}, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        assertEquals(1, cursor.getCount());
                        eventId = cursor.getLong(0);
                        assertEquals(title, cursor.getString(1));
                        assertEquals(notes, cursor.getString(2));
                        assertEquals(start.toEpochMilli(), cursor.getLong(3));
                        assertEquals(zone.getId(), cursor.getString(4));
                        String until = DateTimeFormatter.ofPattern("uuuuMMdd'T'HHmmss'Z'", java.util.Locale.ROOT)
                            .withZone(java.time.ZoneOffset.UTC).format(start.plus(1, ChronoUnit.DAYS));
                        assertEquals("FREQ=DAILY;UNTIL=" + until, cursor.getString(5));
                    }
                }
                if (eventId < 0) Thread.sleep(20);
            }
            assertTrue("The calendar provider must receive the event", eventId >= 0);
            try (var cursor = Reminders.query(resolver, eventId, new String[]{Reminders.MINUTES, Reminders.METHOD})) {
                assertNotNull(cursor);
                assertTrue(cursor.moveToFirst());
                assertEquals(0, cursor.getInt(0));
                assertEquals(Reminders.METHOD_ALERT, cursor.getInt(1));
            }
        } finally {
            resolver.delete(adapter.appendPath(calendarId).build(), null, null);
        }
    }

    public void testScheduledTasksAreListedWithTheirIntervalAndControls() {
        ui(() -> {
            render(new JSONObject().put("tasks", new JSONArray()
                .put(new JSONObject().put("id", "t1").put("instruction", "检查训练日志").put("status", "running").put("intervalMinutes", 10))
                .put(new JSONObject().put("id", "t2").put("instruction", "核对指标").put("status", "paused").put("intervalMinutes", 30))));
            assertEquals(View.VISIBLE, bar().getVisibility());
            ViewGroup bar = bar();
            int tasks = 0;
            for (int index = 0; index < bar.getChildCount(); index++) {
                View child = bar.getChildAt(index);
                if (child.getTag() != null && child.getTag().toString().equals("remoteTask")) tasks++;
            }
            assertEquals(2, tasks);
            // A running task pauses, a paused one resumes.
            View first = null, second = null;
            for (int index = 0; index < bar.getChildCount(); index++) {
                View child = bar.getChildAt(index);
                if (child.getTag() != null && child.getTag().toString().equals("remoteTask")) {
                    if (first == null) first = child; else second = child;
                }
            }
            assertEquals("检查中", ((TextView) first.findViewWithTag("remoteTaskState")).getText().toString());
            assertEquals("暂停", ((TextView) first.findViewWithTag("remoteTaskToggle")).getText().toString());
            assertEquals("已暂停", ((TextView) second.findViewWithTag("remoteTaskState")).getText().toString());
            assertEquals("恢复", ((TextView) second.findViewWithTag("remoteTaskToggle")).getText().toString());
        });
    }

    public void testWorkSheetDefaultsToAllAndCollapsesEndedTasks() throws Exception {
        ui(() -> {
            JSONObject ended = new JSONObject().put("id", "ended-task")
                .put("instruction", "每小时检查构建与测试结果，失败时保留完整日志。")
                .put("status", "cancelled").put("intervalMinutes", 60)
                .put("maxRuns", 24).put("maxHours", 24).put("maxRepairs", 0)
                .put("runs", 0).put("repairs", 0);
            render(new JSONObject().put("tasks", new JSONArray().put(ended)));
            View sheet = openWorkSheet();
            assertTrue(sheet.findViewWithTag("remoteTaskFilter:all").isSelected());
            assertEquals("1", ((TextView) sheet.findViewWithTag("remoteTaskFilterCount:all")).getText().toString());
            assertNotNull(sheet.findViewWithTag("remoteTaskHistoryToggle"));
            assertNull("All with only ended tasks must not render an empty active state",
                sheet.findViewWithTag("remoteTaskEmpty"));
            assertNotNull(sheet.findViewWithTag("remoteTaskRow:ended-task"));

            assertTrue(sheet.findViewWithTag("remoteTaskFilter:active").performClick());
            assertNull(sheet.findViewWithTag("remoteTaskRow:ended-task"));
            assertEquals("没有活跃任务", ((TextView) sheet.findViewWithTag("remoteTaskEmptyTitle")).getText().toString());
            assertTrue(sheet.findViewWithTag("remoteTaskShowAll").performClick());
            assertTrue(sheet.findViewWithTag("remoteTaskFilter:all").isSelected());
            assertNotNull(sheet.findViewWithTag("remoteTaskRow:ended-task"));

            assertTrue(sheet.findViewWithTag("remoteTaskHistoryToggle").performClick());
            assertNull(sheet.findViewWithTag("remoteTaskRow:ended-task"));
            assertTrue(sheet.findViewWithTag("remoteTaskHistoryToggle").performClick());
            assertNotNull(sheet.findViewWithTag("remoteTaskRow:ended-task"));
        });
    }

    public void testNoAutomationLeavesTheBarHidden() {
        ui(() -> {
            render(null);
            assertEquals(View.GONE, bar().getVisibility());
            render(new JSONObject().put("goal", JSONObject.NULL).put("tasks", new JSONArray()));
            assertEquals(View.GONE, bar().getVisibility());
        });
    }
}
