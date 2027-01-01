package app.camellia.mobile;

import android.app.AlertDialog;
import android.app.Dialog;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Questions must be answerable from the same work sheet that announces them. */
public class RemoteApprovalSheetTest extends InstrumentationTestCase {
    private MainActivity activity;
    private JSONObject snapshot, request;
    private String oldLanguage, oldTheme;

    private interface Check { void run() throws Exception; }
    private void ui(Check check) {
        AtomicReference<Throwable> failure = new AtomicReference<>();
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private Object field(String name) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); return member.get(activity);
    }
    private void field(String name, Object value) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); member.set(activity, value);
    }
    private void apply() throws Exception {
        var method = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); method.setAccessible(true); method.invoke(activity, new JSONObject(snapshot.toString()));
    }
    private Dialog sheet() throws Exception { return (Dialog) field("workDialog"); }
    private AlertDialog form() throws Exception { return (AlertDialog) field("remoteApprovalDialog"); }
    private View openSheet() throws Exception {
        View root = activity.getWindow().getDecorView();
        assertNull("Work state must not create a separate row above the composer", root.findViewWithTag("remoteWorkSummary"));
        TextView footer = root.findViewWithTag("connectionStatus");
        assertTrue(footer.isShown());
        assertTrue(footer.getText().toString().contains("1"));
        assertTrue(footer.performClick());
        assertNotNull(sheet()); return sheet().getWindow().getDecorView();
    }
    public void testQuestionDraftAndTypingSurviveBothTabletRotations() throws Exception {
        if (activity.getResources().getConfiguration().smallestScreenWidthDp < 600) return;
        ui(() -> activity.setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE));
        awaitRotation(true);
        ui(() -> openSheet().findViewWithTag("workApprovalAnswer:question-1").performClick());
        AlertDialog original = form(); assertNotNull(original);
        EditText editor = original.getWindow().getDecorView().findViewWithTag("approvalAnswer:network");
        var keyboard = activity.getSystemService(android.view.inputmethod.InputMethodManager.class);
        ui(() -> { editor.setText("abcdef"); editor.requestFocus(); editor.setSelection(2, 4); keyboard.showSoftInput(editor, 0); });
        long end = android.os.SystemClock.uptimeMillis() + 6000;
        while (!keyboard.isActive(editor) && android.os.SystemClock.uptimeMillis() < end) Thread.sleep(60);
        assertTrue(keyboard.isActive(editor));
        for (boolean landscape : new boolean[]{false, true}) {
            ui(() -> activity.setRequestedOrientation(landscape ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
            awaitRotation(landscape);
            assertTrue("Rotation must keep the unanswered question form open", original.isShowing());
            assertSame(original, form()); assertNull("The work sheet was closed when its question form opened", sheet());
            end = android.os.SystemClock.uptimeMillis() + 6000;
            while ((!editor.hasFocus() || !keyboard.isActive(editor)) && android.os.SystemClock.uptimeMillis() < end) { Thread.sleep(60); getInstrumentation().waitForIdleSync(); }
            assertTrue(editor.hasFocus()); assertTrue(keyboard.isActive(editor));
            getInstrumentation().sendStringSync(landscape ? "y" : "x"); getInstrumentation().waitForIdleSync();
            assertEquals(landscape ? "abxyef" : "abxef", editor.getText().toString());
        }
        ui(() -> { original.getButton(AlertDialog.BUTTON_NEUTRAL).performClick(); snapshot.getJSONObject("live").put("approvals", new JSONArray()).put("pendingApprovals", 0); apply(); });
        assertFalse(original.isShowing());
        var pending = MainActivity.class.getDeclaredMethod("pendingCommand"); pending.setAccessible(true);
        assertNull("Rotation and Later must not submit answers", pending.invoke(activity));
    }

    public void testWorkSheetStaysOpenAndUpdatesAcrossBothTabletRotations() throws Exception {
        if (activity.getResources().getConfiguration().smallestScreenWidthDp < 600) return;
        ui(() -> activity.setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE)); awaitRotation(true);
        ui(() -> openSheet()); Dialog original = sheet(); assertNotNull(original);
        for (boolean landscape : new boolean[]{false, true}) {
            ui(() -> activity.setRequestedOrientation(landscape ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
            awaitRotation(landscape); assertTrue("Rotation must keep the work sheet open", original.isShowing()); assertSame(original, sheet());
            ui(() -> { request.put("fingerprint", landscape ? "landscape" : "portrait"); apply(); });
            assertNotNull(original.getWindow().getDecorView().findViewWithTag("workApprovalAnswer:question-1"));
        }
        ui(() -> { var home = MainActivity.class.getDeclaredMethod("homeScreen"); home.setAccessible(true); home.invoke(activity); });
        assertFalse("Leaving the conversation must release its work sheet", original.isShowing());
    }

    private void awaitRotation(boolean landscape) throws Exception {
        long end = android.os.SystemClock.uptimeMillis() + 6000;
        int expected = landscape ? android.content.res.Configuration.ORIENTATION_LANDSCAPE : android.content.res.Configuration.ORIENTATION_PORTRAIT;
        while (activity.getResources().getConfiguration().orientation != expected && android.os.SystemClock.uptimeMillis() < end) { Thread.sleep(60); getInstrumentation().waitForIdleSync(); }
        assertEquals(expected, activity.getResources().getConfiguration().orientation); getInstrumentation().waitForIdleSync();
    }

    private boolean hasText(View view, String text) {
        if (view instanceof TextView && text.equals(((TextView) view).getText().toString())) return true;
        if (view instanceof ViewGroup) for (int i = 0; i < ((ViewGroup) view).getChildCount(); i++)
            if (hasText(((ViewGroup) view).getChildAt(i), text)) return true;
        return false;
    }
    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        oldLanguage = MobilePreferences.get(context, "language"); oldTheme = MobilePreferences.get(context, "theme");
        android.os.Bundle args = ((android.test.InstrumentationTestRunner) getInstrumentation()).getArguments();
        MobilePreferences.set(context, "language", args.getString("approvalLanguage", "zh"));
        MobilePreferences.set(context, "theme", args.getString("approvalTheme", "light"));
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> {
            var stop = MainActivity.class.getDeclaredMethod("stopNetwork"); stop.setAccessible(true); stop.invoke(activity);
            CredentialStore store = new CredentialStore(context, "remote-approval-sheet-test"); store.clear(); field("store", new ComputerStore(store));
            field("foreground", false); field("credentials", new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43)));
            field("conversationId", "approval-sheet-test"); field("conversationTitle", "连接修复");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            request = new JSONObject().put("requestId", "question-1").put("fingerprint", "original").put("toolName", "Codex needs your input")
                .put("details", "{}").put("responseSupported", true).put("actionable", false)
                .put("questions", new JSONArray().put(new JSONObject().put("id", "network").put("header", "连接修复")
                    .put("question", "是否允许短暂断开连接，以重启服务？")
                    .put("options", new JSONArray().put(new JSONObject().put("label", "允许重启").put("description", "重启后自动重连")) )));
            snapshot = new JSONObject().put("instanceId", "host-1").put("cursor", 1).put("permission", "control")
                .put("conversation", new JSONObject().put("id", "approval-sheet-test").put("seq", 1).put("title", "连接修复"))
                .put("messages", new JSONArray()).put("live", new JSONObject().put("runId", 42).put("text", "等待确认")
                    .put("approvals", new JSONArray().put(request)).put("pendingApprovals", 1));
            apply();
        });
    }
    @Override protected void tearDown() throws Exception {
        ui(() -> activity.finish()); getInstrumentation().waitForIdleSync(); super.tearDown();
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (!activity.isDestroyed() && android.os.SystemClock.uptimeMillis() < deadline) android.os.SystemClock.sleep(20);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "language", oldLanguage);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "theme", oldTheme);
    }
    private void capture(String name) throws Exception {
        getInstrumentation().waitForIdleSync(); android.os.SystemClock.sleep(600);
        android.graphics.Bitmap bitmap = getInstrumentation().getUiAutomation().takeScreenshot(); assertNotNull(bitmap);
        java.io.File folder = new java.io.File(activity.getExternalFilesDir(null), "approval-visuals");
        assertTrue(folder.isDirectory() || folder.mkdirs());
        try (var output = new java.io.FileOutputStream(new java.io.File(folder, name + ".png"))) {
            assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output));
        } finally { bitmap.recycle(); }
    }
    public void testWorkSheetAnswersQuestionsInItsOwnStepView() throws Exception {
        capture("work-footer");
        ui(() -> {
            View root = openSheet();
            assertTrue("The work sheet must preview the actual question", hasText(root, "是否允许短暂断开连接，以重启服务？"));
            assertFalse("An empty native tool input is not question details", hasText(root, "{}"));
            View answer = root.findViewWithTag("workApprovalAnswer:question-1");
            assertNotNull(answer);
            assertTrue(answer.isEnabled());
        });
        capture("work-sheet");
        ui(() -> {
            View answer = sheet().getWindow().getDecorView().findViewWithTag("workApprovalAnswer:question-1");
            answer.performClick();
            assertTrue(sheet().isShowing());
            assertNull("Questions must stay inside the work sheet", form());
            View root = sheet().getWindow().getDecorView();
            assertNotNull(root.findViewWithTag("workQuestionView"));
            assertNotNull(root.findViewWithTag("workQuestionTitle"));
            assertNotNull(root.findViewWithTag("workQuestionPrompt"));
            assertNotNull(root.findViewWithTag("workQuestionNext"));
            assertEquals(View.VISIBLE, root.findViewWithTag("workQuestionView").getVisibility());
        });
        capture("work-question");
        ui(() -> {
            View root = sheet().getWindow().getDecorView();
            root.findViewWithTag("workQuestionLater").performClick();
            assertTrue(sheet().isShowing());
            assertNull(form());
            assertEquals(1, snapshot.getJSONObject("live").getJSONArray("approvals").length());
        });
    }

    public void testWorkSheetQuestionButtonsKeepThePrimaryActionDominant() throws Exception {
        ui(() -> {
            View root = openSheet();
            root.findViewWithTag("workApprovalAnswer:question-1").performClick();
        });
        getInstrumentation().waitForIdleSync();
        android.os.SystemClock.sleep(300);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View question = sheet().getWindow().getDecorView().findViewWithTag("workQuestionView");
            assertNotNull(question);
            ViewGroup footer = (ViewGroup) question.findViewWithTag("workQuestionFooter");
            assertNotNull(footer);
            View next = footer.findViewWithTag("workQuestionNext");
            assertNotNull(next);
            assertFalse("Nothing is preselected: the user must choose an answer first", next.isEnabled());
            float density = activity.getResources().getDisplayMetrics().density;
            if (next instanceof TextView) {
                TextView label = (TextView) next;
                assertTrue("The submit action must have been laid out", label.getHeight() > 0);
                assertTrue("The submit label must fit on one line at its actual height",
                    label.getMinimumHeight() >= label.getPaint().getFontMetricsInt(null) + Math.round(16 * density));
                assertEquals("Submit answer", 1, label.getLineCount());
            }
            assertTrue(hasText(footer, "提交回答"));
            View option = question.findViewWithTag("workQuestionOption:network:允许重启");
            assertNotNull(option);
            option.performClick();
            assertTrue("Choosing an option enables the main action", next.isEnabled());
        });
    }

    public void testWorkQuestionPromptIsFullyVisibleWhenTheSheetOpens() throws Exception {
        ui(() -> {
            View root = openSheet();
            root.findViewWithTag("workApprovalAnswer:question-1").performClick();
        });
        getInstrumentation().waitForIdleSync();
        android.os.SystemClock.sleep(300);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View question = sheet().getWindow().getDecorView().findViewWithTag("workQuestionView");
            assertNotNull(question);
            TextView prompt = question.findViewWithTag("workQuestionPrompt");
            assertNotNull(prompt);
            assertEquals(View.VISIBLE, prompt.getVisibility());
            assertTrue("The question prompt needs a measured, non-zero height", prompt.getHeight() > 0);
            assertEquals(0, question.findViewWithTag("workQuestionBodyScroll")
                instanceof android.widget.ScrollView
                ? ((android.widget.ScrollView) question.findViewWithTag("workQuestionBodyScroll")).getScrollY() : 0);
        });
    }

    public void testLongAnswersStillLeaveAResizableQuestionBody() throws Exception {
        final String longPrompt = "你希望把这一套 0.824 / basic 旧口径的统计方式，从 ELON 主稿、"
            + "补充材料、主图以及所有下游分析中移除到什么范围？请同时说明是否保留旧口径以便审计。";
        ui(() -> {
            JSONObject question = request.getJSONArray("questions").getJSONObject(0);
            question.put("question", longPrompt);
            JSONArray options = question.getJSONArray("options");
            options.put(new JSONObject().put("label", "canonical 608 口径")
                .put("description", "保留旧 reproduction 记录，仅统一主稿与主图的报告口径")
                .put("recommended", true));
            snapshot.getJSONObject("live").put("approvals", new JSONArray().put(request));
            apply();
            View root = openSheet();
            root.findViewWithTag("workApprovalAnswer:question-1").performClick();
        });
        getInstrumentation().waitForIdleSync();
        android.os.SystemClock.sleep(300);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View question = sheet().getWindow().getDecorView().findViewWithTag("workQuestionView");
            TextView prompt = question.findViewWithTag("workQuestionPrompt");
            View body = question.findViewWithTag("workQuestionBody");
            View scroll = question.findViewWithTag("workQuestionBodyScroll");
            assertNotNull(prompt); assertNotNull(body); assertNotNull(scroll);
            android.util.Log.i("CamelliaApproval", "long question: panel=" + question.getHeight()
                + " scroll=" + scroll.getHeight() + " min=" + scroll.getMinimumHeight()
                + " body=" + body.getHeight() + " prompt=" + prompt.getHeight()
                + " footer=" + question.findViewWithTag("workQuestionFooter").getHeight()
                + " density=" + activity.getResources().getDisplayMetrics().density);
            assertTrue("A long prompt must keep a useful answer viewport",
                scroll.getHeight() >= Math.round(120 * activity.getResources().getDisplayMetrics().density));
            assertTrue("The options and prompt must remain in the scrolling answer body",
                body.getParent() == scroll);
            assertTrue("The prompt itself must not be clamped to zero", prompt.getHeight() > 0);
        });
    }

    public void testWorkSheetQuestionPanelIsOpaqueAndKeepsItsFooterInside() throws Exception {
        ui(() -> {
            View root = openSheet();
            root.findViewWithTag("workApprovalAnswer:question-1").performClick();
            View content = sheet().getWindow().getDecorView().findViewWithTag("workSheetContent");
            View question = sheet().getWindow().getDecorView().findViewWithTag("workQuestionView");
            assertNotNull(content);
            assertNotNull(question);
            assertNotNull(content.getBackground());
            assertEquals(View.VISIBLE, question.getVisibility());
            View footer = question.findViewWithTag("workQuestionFooter");
            View body = question.findViewWithTag("workQuestionBody");
            assertNotNull(footer);
            assertNotNull(body);
            assertSame(question, footer.getParent());
            assertNotSame(question, body.getParent());
            assertEquals(View.VISIBLE, footer.getVisibility());
        });
    }

    public void testWorkSheetLaterIsAVisibleCapsuleAction() throws Exception {
        ui(() -> {
            View root = openSheet();
            View later = root.findViewWithTag("workSheetDone");
            assertNotNull(later);
            assertEquals(44 * activity.getResources().getDisplayMetrics().density,
                later.getMinimumHeight(), 1f);
            assertNotNull(later.getBackground());
            assertTrue(later instanceof android.view.ViewGroup);
            assertEquals(2, ((android.view.ViewGroup) later).getChildCount());
        });
    }

    public void testAdaptiveWorkSheetDoesNotClipTheLastActionAtLargeFont() throws Exception {
        ui(() -> openSheet());
        getInstrumentation().waitForIdleSync();
        android.os.SystemClock.sleep(400);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View root = sheet().getWindow().getDecorView();
            View content = sheet().getWindow().getDecorView().findViewWithTag("workSheetContent");
            assertNotNull(content);
            // The sheet keeps its real 12dp gap above the visible frame, not
            // the old 58% fraction that cut off the action above the navigation
            // bar at a large font.
            android.graphics.Rect visible = new android.graphics.Rect();
            root.getWindowVisibleDisplayFrame(visible);
            int[] location = new int[2];
            content.getLocationOnScreen(location);
            int bottom = location[1] + content.getHeight();
            assertTrue("Sheet bottom " + bottom + " must clear the visible frame " + visible,
                bottom <= visible.bottom);
            View done = root.findViewWithTag("workSheetDone");
            assertNotNull(done);
            assertTrue(done.isShown());
        });
    }

    public void testWorkStatusPagesShareOneHeaderAndActionSystem() throws Exception {
        ui(() -> {
            View root = openSheet();
            View overviewTitle = root.findViewWithTag("workSheetHeading");
            assertNotNull(overviewTitle);
            assertEquals(18 * activity.getResources().getDisplayMetrics().density,
                ((TextView) overviewTitle).getTextSize(), 1f);
            root.findViewWithTag("workApprovalAnswer:question-1").performClick();
            View questionTitle = sheet().getWindow().getDecorView().findViewWithTag("workQuestionTitle");
            assertNotNull(questionTitle);
            assertEquals("回答问题", ((TextView) questionTitle).getText().toString());
            assertEquals(18 * activity.getResources().getDisplayMetrics().density,
                ((TextView) questionTitle).getTextSize(), 1f);
            View answer = sheet().getWindow().getDecorView().findViewWithTag("workQuestionNext");
            assertNotNull(answer);
            assertEquals(48 * activity.getResources().getDisplayMetrics().density,
                answer.getMinimumHeight(), 1f);
        });
    }

    public void testFooterRetainsFailureDetailsRetryAndWorkActions() throws Exception {
        AtomicInteger retries = new AtomicInteger();
        ui(() -> {
            ChatStatusLine footer = (ChatStatusLine) field("workStatus");
            footer.error("fixture send failure", false);
            footer.retry(retries::incrementAndGet);
            activity.getWindow().getDecorView().findViewWithTag("connectionStatus").performClick();
        });
        getInstrumentation().waitForIdleSync();
        var root = activeWindowContaining("fixture send failure");
        assertFalse(root.findAccessibilityNodeInfosByText("fixture send failure").isEmpty());
        boolean zh = (boolean) field("chinese");
        var work = root.findAccessibilityNodeInfosByText(zh ? "工作状态" : "Work status");
        assertFalse(work.isEmpty());
        assertTrue(work.get(0).performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK));
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            assertNotNull(sheet());
            assertNotNull(sheet().getWindow().getDecorView().findViewWithTag("workApprovalAnswer:question-1"));
            assertEquals(0, retries.get());
            sheet().dismiss();
            activity.getWindow().getDecorView().findViewWithTag("connectionStatus").performClick();
        });
        getInstrumentation().waitForIdleSync();
        root = activeWindowContaining(zh ? "重试同一请求" : "Retry same request");
        var retry = root.findAccessibilityNodeInfosByText(zh ? "重试同一请求" : "Retry same request");
        assertFalse(retry.isEmpty());
        assertTrue(retry.get(0).performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK));
        getInstrumentation().waitForIdleSync();
        assertEquals(1, retries.get());
    }

    private android.view.accessibility.AccessibilityNodeInfo activeWindowContaining(String text) {
        var automation = getInstrumentation().getUiAutomation();
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (android.os.SystemClock.uptimeMillis() < deadline) {
            var root = automation.getRootInActiveWindow();
            if (root != null && !root.findAccessibilityNodeInfosByText(text).isEmpty()) return root;
            android.os.SystemClock.sleep(25);
        }
        throw new AssertionError("Accessibility window did not expose: " + text);
    }
    public void testWorkSheetTracksRequestChangesAndRejectsStaleQuestionButtons() throws Exception {
        ui(() -> {
            View root = openSheet(); View stale = root.findViewWithTag("workApprovalAnswer:question-1"); assertNotNull(stale);
            request.put("fingerprint", "changed"); apply();
            stale.performClick(); assertNull("A replaced request must not open an old form", form());
            View current = root.findViewWithTag("workApprovalAnswer:question-1"); assertNotNull(current); assertNotSame(stale, current);
            current.performClick();
            View question = sheet().getWindow().getDecorView().findViewWithTag("workQuestionView");
            assertNotNull(question); assertEquals(View.VISIBLE, question.getVisibility());
            snapshot.getJSONObject("live").put("approvals", new JSONArray()).put("pendingApprovals", 0); apply();
            assertEquals("Answering on the desktop must close the phone's obsolete question",
                View.GONE, question.getVisibility());
        });
    }
    public void testUnsupportedQuestionNeverBecomesAllowDenyInWorkSheet() throws Exception {
        ui(() -> {
            request.put("responseSupported", false); apply(); View root = openSheet();
            assertNull(root.findViewWithTag("workApprovalAnswer:question-1"));
            assertFalse(hasText(root, "允许一次")); assertFalse(hasText(root, "拒绝"));
        });
    }
    public void testReadOnlyOrDisconnectedWorkSheetCannotAnswer() throws Exception {
        ui(() -> {
            View root = openSheet();
            snapshot.put("permission", "read"); apply();
            assertNull(root.findViewWithTag("workApprovalAnswer:question-1"));
            sheet().dismiss(); snapshot.put("permission", "control"); apply(); root = openSheet();
            field("connected", false);
            var controls = MainActivity.class.getDeclaredMethod("updateControls"); controls.setAccessible(true); controls.invoke(activity);
            View answer = root.findViewWithTag("workApprovalAnswer:question-1"); assertNotNull(answer); assertFalse(answer.isEnabled());
            answer.performClick(); assertNull(form());
        });
    }
    public void testConversationAndSheetUseTheSameQuestionForm() throws Exception {
        ui(() -> {
            ViewGroup approvals = (ViewGroup) field("approvals");
            assertFalse(hasText(approvals, "{}"));
            assertTrue(hasText(approvals, "是否允许短暂断开连接，以重启服务？"));
            for (int i = 0; i < approvals.getChildCount(); i++) {
                View child = approvals.getChildAt(i);
                if (child instanceof android.widget.Button) { child.performClick(); break; }
            }
            assertNotNull(form()); assertTrue(form().isShowing());
            ((EditText) form().getWindow().getDecorView().findViewWithTag("approvalAnswer:network")).setText("先保存连接恢复方法，再重启");
            // No foreground session: the command must not dismiss the unsent answer.
            form().getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            assertTrue(form().isShowing());
        });
    }
    public void testSheetSubmitsNativeAnswersOnceWithTheOriginalRequestIdentity() throws Exception {
        AtomicReference<JSONObject> sent = new AtomicReference<>(); AtomicInteger calls = new AtomicInteger();
        CountDownLatch dispatched = new CountDownLatch(1);
        RemoteApi capture = new RemoteApi("http://100.64.0.1:43128") {
            @Override public JSONObject json(String path, String token, JSONObject payload) throws java.io.IOException {
                try {
                    sent.set(new JSONObject(payload.toString())); calls.incrementAndGet(); dispatched.countDown();
                    return new JSONObject().put("ok", false).put("state", "pending");
                } catch (Exception error) { throw new java.io.IOException(error); }
            }
        };
        ui(() -> {
            ((java.util.Map<String, RemoteApi>) field("commandClients")).put(MainActivity.commandTransportKey((JSONObject) field("credentials")), capture);
            field("foreground", true);
            openSheet().findViewWithTag("workApprovalAnswer:question-1").performClick();
            View root = sheet().getWindow().getDecorView();
            root.findViewWithTag("workQuestionOption:network:允许重启").performClick();
            View next = root.findViewWithTag("workQuestionNext");
            assertTrue(next.isEnabled());
            next.performClick();
            View submitting = root.findViewWithTag("workQuestionNext");
            assertFalse("Submitting must disable repeat answers", submitting.isEnabled());
            submitting.performClick();
            JSONObject pending = RemotePendingCommands.get((JSONObject) field("credentials"), "approval-sheet-test", false).getJSONObject("payload");
            assertEquals("approve", pending.getString("action")); assertEquals("host-1", pending.getString("instanceId"));
            assertEquals(42, pending.getLong("runId")); assertEquals("question-1", pending.getString("approvalId"));
            assertEquals("original", pending.getString("fingerprint")); assertTrue(pending.getBoolean("allow"));
            assertEquals("允许重启", pending.getJSONObject("input").getString("network"));
            assertEquals(pending.getString("requestId"), RemotePendingCommands.get((JSONObject) field("credentials"), "approval-sheet-test", false).getJSONObject("payload").getString("requestId"));
        });
        assertTrue("The answer must reach the remote command transport", dispatched.await(5, TimeUnit.SECONDS));
        assertEquals(1, calls.get()); assertEquals("允许重启", sent.get().getJSONObject("input").getString("network"));
    }

    public void testWorkSheetClosesSubmittingWhenTheAnswerReceiptCompletes() throws Exception {
        ui(() -> {
            field("foreground", true);
            openSheet().findViewWithTag("workApprovalAnswer:question-1").performClick();
            View root = sheet().getWindow().getDecorView();
            root.findViewWithTag("workQuestionOption:network:允许重启").performClick();
            root.findViewWithTag("workQuestionNext").performClick();
            JSONObject pending = RemotePendingCommands.get((JSONObject) field("credentials"),
                "approval-sheet-test", false).getJSONObject("payload");
            View submitting = root.findViewWithTag("workQuestionNext");
            assertFalse(submitting.isEnabled());
            assertTrue(hasText(root, "正在提交"));
            var finish = MainActivity.class.getDeclaredMethod("finishCommand", JSONObject.class, JSONObject.class);
            finish.setAccessible(true); finish.invoke(activity, pending, new JSONObject().put("ok", true).put("state", "accepted"));
            assertEquals("An accepted answer must leave its submitting form immediately",
                View.GONE, root.findViewWithTag("workQuestionView").getVisibility());
            assertEquals(View.VISIBLE, root.findViewWithTag("workSheet").getVisibility());
        });
    }

}
