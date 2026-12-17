package app.camellia.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.test.InstrumentationTestRunner;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

public class RemoteDiscussionsTest extends InstrumentationTestCase {
    private RemoteDiscussionsActivity activity;
    private JSONObject oldCredentials, oldState;
    private boolean oldEmbedded;
    private String oldTheme, oldLanguage;
    private CredentialStore credentials, state;
    private final String groupId = "00000000-0000-0000-0000-000000000001";
    private final String memberId = "00000000-0000-0000-0000-000000000002";
    interface Checked { void run() throws Exception; }
    interface Check { boolean ready() throws Exception; }
    private void ui(Checked action) {
        AtomicReference<Throwable> failure = new AtomicReference<>();
        getInstrumentation().runOnMainSync(() -> { try { action.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private static Object field(Object target, String name) throws Exception { var f = target.getClass().getDeclaredField(name); f.setAccessible(true); return f.get(target); }
    private static void field(Object target, String name, Object value) throws Exception { var f = target.getClass().getDeclaredField(name); f.setAccessible(true); f.set(target, value); }
    private void invoke(String name, Class<?>[] types, Object... args) throws Exception { var method = RemoteDiscussionsActivity.class.getDeclaredMethod(name, types); method.setAccessible(true); method.invoke(activity, args); }
    private View view(String tag) { return activity.getWindow().getDecorView().findViewWithTag(tag); }
    private View dialogView(String tag) throws Exception { return ((AlertDialog) field(activity, "dialog")).getWindow().getDecorView().findViewWithTag(tag); }
    private void waitFor(Check check) throws Exception {
        long end = android.os.SystemClock.uptimeMillis() + 20000;
        while (android.os.SystemClock.uptimeMillis() < end) {
            AtomicReference<Boolean> ready = new AtomicReference<>(false); ui(() -> ready.set(check.ready()));
            if (ready.get()) return; Thread.sleep(100);
        }
        fail("Timed out: " + (view("discussionStatus") instanceof TextView ? ((TextView) view("discussionStatus")).getText() : "no status"));
    }
    private boolean boolOnMain(Check check) throws Exception {
        AtomicReference<Boolean> value = new AtomicReference<>(false);
        ui(() -> value.set(check.ready())); return value.get();
    }
    @Override protected void setUp() throws Exception {
        super.setUp(); var context = getInstrumentation().getTargetContext(); EmbeddedNetwork.initialize(context);
        oldTheme = MobilePreferences.get(context, "theme"); oldLanguage = MobilePreferences.get(context, "language");
        android.os.Bundle args = ((InstrumentationTestRunner) getInstrumentation()).getArguments();
        if (args.containsKey("discussionTheme")) MobilePreferences.set(context, "theme", args.getString("discussionTheme"));
        if (args.containsKey("discussionLanguage")) MobilePreferences.set(context, "language", args.getString("discussionLanguage"));
        oldEmbedded = EmbeddedNetwork.enabled(); EmbeddedNetwork.setEnabled(false);
        credentials = new CredentialStore(context); state = new CredentialStore(context, "remote-discussions-private");
        oldCredentials = credentials.load(); oldState = state.load(); state.save(new JSONObject());
    }
    @Override protected void tearDown() throws Exception {
        if (activity != null) { ui(() -> activity.finish()); waitFor(() -> activity.isDestroyed()); getInstrumentation().waitForIdleSync(); }
        credentials.save(oldCredentials); state.save(oldState); EmbeddedNetwork.setEnabled(oldEmbedded);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "theme", oldTheme); MobilePreferences.set(getInstrumentation().getTargetContext(), "language", oldLanguage); super.tearDown();
    }
    private void start(JSONObject profile) throws Exception {
        new ComputerStore(credentials).save(profile);
        activity = (RemoteDiscussionsActivity) getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(), RemoteDiscussionsActivity.class)
            .putExtra("address", profile.getString("address")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        getInstrumentation().waitForIdleSync();
    }
    private JSONObject snapshot(long cursor, String title, String answer) throws Exception {
        JSONObject participant = new JSONObject().put("id", memberId).put("name", "Scientist").put("engine", "codex").put("connection", "subscription")
            .put("model", "fixture").put("identityPrompt", "").put("capability", new JSONObject().put("available", true));
        JSONObject group = new JSONObject().put("id", groupId).put("title", title).put("participants", new JSONArray().put(participant))
            .put("messages", new JSONArray().put(new JSONObject().put("id", "reply").put("seq", 1).put("role", "assistant").put("speakerId", memberId).put("speakerName", "Scientist").put("text", answer)))
            .put("deliveries", new JSONArray()).put("requests", new JSONArray());
        return new JSONObject().put("instanceId", "fixture-instance").put("cursor", cursor).put("group", group).put("nextBefore", JSONObject.NULL);
    }
    private void offlineFixture() throws Exception {
        start(new JSONObject().put("address", "http://100.64.0.1:43129").put("token", "a".repeat(43)).put("deviceId", "fixture-device").put("computerName", "Test computer"));
        ui(() -> {
            invoke("disconnect", new Class<?>[0]); field(activity, "foreground", false); field(activity, "lastError", ""); field(activity, "groupId", groupId);
            invoke("shell", new Class<?>[0]); invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, snapshot(10, "Initial title", "Initial reply"), false);
        });
    }

    public void testMemberSheetUsesAlignedActionsAndSeparateAddEntry() throws Exception {
        offlineFixture();
        String secondId = "00000000-0000-0000-0000-000000000003";
        JSONObject second = new JSONObject().put("id", secondId).put("name", "K3.1 Pro").put("engine", "kimi")
            .put("connection", "subscription").put("model", "kimi-code/k3.1-pro").put("identityPrompt", "")
            .put("verificationError", "Refresh this Kimi account in Settings before sending.")
            .put("capability", new JSONObject().put("available", false));
        JSONObject next = snapshot(11, "Initial title", "Initial reply");
        next.getJSONObject("group").getJSONArray("participants").put(second);
        ui(() -> invoke("apply", new Class<?>[]{JSONObject.class, boolean.class}, next, false));
        ui(() -> view("discussionMembers").performClick());
        waitFor(() -> {
            try {
                View verify = dialogView("discussionVerify:" + memberId);
                return verify != null && verify.getWidth() > 0;
            } catch (Exception notShownYet) {
                return false;
            }
        });
        Thread.sleep(1200);
        screenshot("discussion-members.png");
        ui(() -> {
            View card = dialogView("discussionMemberCard:" + memberId);
            View verify = dialogView("discussionVerify:" + memberId);
            View remove = dialogView("discussionRemove:" + memberId);
            View add = dialogView("discussionAddMember");
            assertNotNull(card); assertNotNull(verify); assertNotNull(remove); assertNotNull(add);
            assertNotNull(dialogView("discussionMemberCard:" + secondId));
            assertNotNull(dialogView("discussionMemberStatus:" + secondId));
            assertTrue("Member actions must be equal width", Math.abs(verify.getWidth() - remove.getWidth()) <= 1);
            assertEquals(verify.getTop(), remove.getTop()); assertEquals(verify.getBottom(), remove.getBottom());
            float density = activity.getResources().getDisplayMetrics().density;
            assertTrue(verify.getHeight() >= Math.round(48 * density));
            assertTrue(remove.getHeight() >= Math.round(48 * density));
            assertTrue(add.getHeight() >= Math.round(48 * density));
            assertTrue("Add member must remain outside the member card", add.getTop() >= card.getBottom());
            android.widget.Button close = ((AlertDialog) field(activity, "dialog")).getButton(AlertDialog.BUTTON_NEGATIVE);
            assertNotNull(close);
            assertTrue(close.getMinimumHeight() >= Math.round(52 * density));
        });
    }

    public void testDiscussionTypingAndConnectionOwnerSurviveBothTabletRotations() throws Exception {
        NativeActivityCleanup.prepareTabletLandscape(getInstrumentation());
        offlineFixture();
        boolean initiallyLandscape = activity.getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        var keyboard = activity.getSystemService(android.view.inputmethod.InputMethodManager.class);
        EditText editor = (EditText) view("discussionComposer"); Object owner = field(activity, "generation");
        waitFor(() -> activity.hasWindowFocus() && editor.isShown() && editor.isLaidOut() && editor.hasWindowFocus());
        ui(() -> { editor.setText("abcdef"); editor.requestFocus(); editor.setSelection(2, 4); keyboard.showSoftInput(editor, 0); });
        try {
            waitFor(() -> keyboard.isActive(editor) && editor.getRootWindowInsets().isVisible(android.view.WindowInsets.Type.ime()));
        } catch (junit.framework.AssertionFailedError error) {
            screenshot("discussion-ime-failure");
            fail("Initial discussion IME: focus=" + editor.hasFocus() + ", window=" + editor.hasWindowFocus()
                + ", active=" + keyboard.isActive(editor) + ", shown=" + editor.isShown() + ", height=" + editor.getHeight()
                + ", fullscreen=" + keyboard.isFullscreenMode() + ", ime=" + editor.getRootWindowInsets().isVisible(android.view.WindowInsets.Type.ime()));
        }
        for (int rotation = 0; rotation < 2; rotation++) {
            boolean landscape = rotation == 0 ? !initiallyLandscape : initiallyLandscape;
            ui(() -> activity.setRequestedOrientation(landscape ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
            waitFor(() -> {
                if (activity.isDestroyed()) return true;
                var bounds = activity.getWindowManager().getCurrentWindowMetrics().getBounds();
                return (bounds.width() > bounds.height()) == landscape && activity.getResources().getConfiguration().orientation
                    == (landscape ? android.content.res.Configuration.ORIENTATION_LANDSCAPE : android.content.res.Configuration.ORIENTATION_PORTRAIT);
            });
            assertFalse("Discussion rotation must retain the current page owner", activity.isDestroyed());
            RenderedFrameFixture.awaitFrames(getInstrumentation(), activity.getWindow().getDecorView());
            assertSame(editor, view("discussionComposer")); assertEquals(owner, field(activity, "generation"));
            waitFor(() -> editor.hasWindowFocus() && editor.hasFocus() && keyboard.isActive(editor)
                && editor.getRootWindowInsets() != null && editor.getRootWindowInsets().isVisible(android.view.WindowInsets.Type.ime()));
            InputDeliveryFixture.type(getInstrumentation(), rotation == 0 ? "x" : "y");
            assertEquals(rotation == 0 ? "abxef" : "abxyef", editor.getText().toString());
        }
    }

    public void testRecipientRowSitsAboveTheComposerWithoutClippingMembers() throws Exception {
        offlineFixture();
        String[] members = {"00000000-0000-0000-0000-000000000003",
            "00000000-0000-0000-0000-000000000004", "00000000-0000-0000-0000-000000000005"};
        JSONObject next = snapshot(12, "Recipient layout", "Reply");
        JSONArray participants = next.getJSONObject("group").getJSONArray("participants");
        for (int index = 0; index < members.length; index++)
            participants.put(new JSONObject().put("id", members[index]).put("name", "Member " + (index + 2))
                .put("engine", "codex").put("connection", "subscription").put("model", "fixture")
                .put("capability", new JSONObject().put("available", true)));
        ui(() -> invoke("apply", new Class<?>[]{JSONObject.class, boolean.class}, next, false));
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View dock = view("discussionComposerBarDock");
            View recipients = view("discussionRecipients");
            View bar = view("discussionComposerBar");
            View input = view("discussionComposer");
            assertNotNull(recipients);
            assertSame("Recipients belong to the dock, not the editor card", dock, recipients.getParent());
            assertTrue("Recipients must sit above the composer card", recipients.getBottom() <= bar.getTop());
            assertTrue("Composer card must retain its full width", bar.getWidth() > 0 && input.getWidth() > 0);
            View last = view("discussionSelect:" + members[2]);
            assertNotNull(last);
            int[] screen = new int[2]; last.getLocationOnScreen(screen);
            assertTrue("The last member chip must remain inside the window", screen[0] + last.getWidth() <= input.getRootView().getWidth());
        });
        getInstrumentation().waitForIdleSync();
        screenshot("discussion-recipient-layout");
    }

    public void testDiscussionNameFormKeepsItsDraftAndFitsAfterBothRotations() throws Exception {
        offlineFixture();
        boolean initial = activity.getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE;
        ui(() -> invoke("editTitle", new Class<?>[]{JSONObject.class}, field(activity, "group")));
        AlertDialog original = (AlertDialog) field(activity, "dialog");
        EditText editor = original.getWindow().getDecorView().findViewWithTag("discussionNameInput");
        ui(() -> editor.setText("Unsaved discussion name"));
        for (boolean landscape : new boolean[]{!initial, initial}) {
            ui(() -> activity.setRequestedOrientation(landscape ? android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE : android.content.pm.ActivityInfo.SCREEN_ORIENTATION_PORTRAIT));
            waitFor(() -> activity.isDestroyed() || activity.getResources().getConfiguration().orientation == (landscape ? android.content.res.Configuration.ORIENTATION_LANDSCAPE : android.content.res.Configuration.ORIENTATION_PORTRAIT));
            assertFalse(activity.isDestroyed()); assertTrue(original.isShowing()); assertSame(original, field(activity, "dialog"));
            waitFor(() -> original.getWindow().getDecorView().getWidth() <= activity.getWindowManager().getCurrentWindowMetrics().getBounds().width());
            assertEquals("Unsaved discussion name", editor.getText().toString());
            assertTrue(editor.getWidth() > 0);
        }
        ui(() -> original.getButton(AlertDialog.BUTTON_NEGATIVE).performClick());
        assertFalse(original.isShowing()); assertEquals("Initial title", ((JSONObject) field(activity, "group")).getString("title"));
    }

    public void testLongDiscussionDraftKeepsInputAndToolsAboveTheKeyboard() throws Exception {
        NativeActivityCleanup.prepareTabletLandscape(getInstrumentation()); offlineFixture();
        ui(() -> activity.setRequestedOrientation(android.content.pm.ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE));
        waitFor(() -> activity.getResources().getConfiguration().orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE);
        EditText editor = (EditText) view("discussionComposer");
        waitFor(() -> editor.isLaidOut() && editor.hasWindowFocus());
        int normalLines = editor.getMaxLines();
        String draft = "A long draft\nLine two\nLine three\nLine four\nLine five\nLine six";
        ui(() -> { editor.setText(draft); editor.requestFocus(); editor.setSelection(editor.length());
            editor.getWindowInsetsController().show(android.view.WindowInsets.Type.ime()); });
        // Rotation can finish after the first request; the IME server rejects a
        // show that races the new window. Retry while the window settles.
        long imeDeadline = android.os.SystemClock.uptimeMillis() + 10000;
        while (!boolOnMain(() -> editor.getRootWindowInsets() != null
                && editor.getRootWindowInsets().isVisible(android.view.WindowInsets.Type.ime()))
                && android.os.SystemClock.uptimeMillis() < imeDeadline) {
            ui(() -> editor.getWindowInsetsController().show(android.view.WindowInsets.Type.ime()));
            Thread.sleep(200);
        }
        waitFor(() -> editor.getRootWindowInsets().isVisible(android.view.WindowInsets.Type.ime()));
        Thread.sleep(350); getInstrumentation().waitForIdleSync();
        android.graphics.Rect input = new android.graphics.Rect(), send = new android.graphics.Rect();
        assertTrue("The long draft editor must remain on screen", editor.getGlobalVisibleRect(input));
        assertTrue("Send must remain reachable with a long draft", view("discussionSend").getGlobalVisibleRect(send));
        float density = editor.getResources().getDisplayMetrics().density;
        assertTrue("Keep a usable editor above the keyboard", input.height() >= 44 * density);
        View stage = view("discussionComposerBarStage"), dock = view("discussionComposerBarDock"), root = (View) field(activity, "root");
        assertTrue("Keep the full send touch target above the keyboard: input=" + input + "/" + editor.getHeight()
            + " maxLines=" + editor.getMaxLines() + ", send=" + send + "/" + view("discussionSend").getHeight()
            + ", stage=" + stage.getHeight() + ", dock=" + dock.getHeight()
            + ", window=" + activity.getWindowManager().getCurrentWindowMetrics().getBounds()
            + ", root=" + root.getHeight() + " padding=" + root.getPaddingTop() + "/" + root.getPaddingBottom()
            + ", IME=" + editor.getRootWindowInsets().getInsets(android.view.WindowInsets.Type.ime())
            + " fullscreen=" + activity.getSystemService(android.view.inputmethod.InputMethodManager.class).isFullscreenMode(), send.height() >= 44 * density);
        assertTrue(input.bottom <= send.bottom); assertEquals(draft, editor.getText().toString());
        ui(() -> editor.getWindowInsetsController().hide(android.view.WindowInsets.Type.ime()));
        waitFor(() -> !editor.getRootWindowInsets().isVisible(android.view.WindowInsets.Type.ime()) && editor.getMaxLines() == normalLines);
        assertEquals(draft, editor.getText().toString());
    }

    public void testReplyModeDropdownPreservesDraftAndSelectsInPlace() throws Exception {
        offlineFixture();
        ui(() -> {
            field(activity, "connected", true); invoke("controls", new Class<?>[0]);
            EditText input = (EditText) view("discussionComposer"); input.setText("Keep this draft"); input.setSelection(4);
            ((ChatComposer) field(activity, "composer")).model.performClick();
            ChoiceDropdown menu = (ChoiceDropdown) field(activity, "choiceDropdown"); assertTrue(menu.isShowing());
            menu.panel.findViewWithTag("dropdownChoice:1").performClick();
            assertEquals("serial", field(activity, "mode")); assertEquals("Keep this draft", input.getText().toString()); assertEquals(4, input.getSelectionStart());
            assertNull(field(activity, "choiceDropdown"));
        });
    }
    public void testDiscussionActionMenusAnchorAndDeleteStillRequiresConfirmation() throws Exception {
        offlineFixture();
        waitFor(() -> view("discussionPageMenu").getWidth() > 0);
        ui(() -> view("discussionPageMenu").performClick()); getInstrumentation().waitForIdleSync();
        ui(() -> {
            ConversationMenu menu = (ConversationMenu) field(activity, "actionMenu"); assertTrue(menu.isShowing());
            assertNotNull(menu.panel.findViewWithTag("conversationAction:settings"));
            menu.panel.findViewWithTag("conversationAction:settings").performClick();
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            ConversationMenu groupMenu = (ConversationMenu) field(activity, "actionMenu"); assertTrue(groupMenu.isShowing());
            groupMenu.panel.findViewWithTag("conversationAction:delete").performClick();
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            AlertDialog confirm = (AlertDialog) field(activity, "dialog"); assertTrue(confirm.isShowing());
            assertTrue(((JSONObject) field(activity, "pending")).length() == 0);
            confirm.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
            assertEquals(groupId, field(activity, "groupId"));
            invoke("pageMenu", new Class<?>[0]);
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            invoke("releasePageViews", new Class<?>[0]);
            assertNull(field(activity, "actionMenu"));
        });
    }
    public void testDiscussionPermissionUsesSharedMenuAndRetainsBusyGuard() throws Exception {
        offlineFixture();
        waitFor(() -> view("discussionPermission").getWidth() > 0);
        ui(() -> {
            field(activity, "rich", true); field(activity, "connected", true); invoke("controls", new Class<?>[0]);
            view("discussionPermission").performClick();
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            RemoteSettingsPopup menu = (RemoteSettingsPopup) field(activity, "permissionPopup"); assertNotNull(menu);
            View panel = (View) field(menu, "surface");
            assertTrue(panel.findViewWithTag("remotePermissionOption:ask").isSelected());
            assertNotNull(panel.findViewWithTag("remotePermissionOption:auto")); assertNotNull(panel.findViewWithTag("remotePermissionOption:full"));
            menu.dismiss(); assertTrue(((JSONObject) field(activity, "pending")).length() == 0);
            ((JSONObject) field(activity, "group")).put("active", true); invoke("controls", new Class<?>[0]);
            assertFalse(view("discussionPermission").isEnabled()); invoke("showPermissionMenu", new Class<?>[0]);
            assertFalse(menu.isShowing(view("discussionPermission")));
        });
    }
    public void testConnectUsesInitialEventSnapshotWithoutADuplicateRead() throws Exception {
        offlineFixture();
        var queries = new java.util.concurrent.atomic.AtomicInteger();
        var opened = new java.util.concurrent.CountDownLatch(1);
        var release = new java.util.concurrent.CountDownLatch(1);
        JSONObject next = snapshot(11, "Streamed title", "Delivered by initial snapshot");
        try {
            ui(() -> {
                field(activity, "remoteClientFactory", (java.util.function.Function<String, RemoteApi>) address -> new RemoteApi(address) {
                    @Override public JSONObject json(String path, String token, JSONObject payload) throws java.io.IOException {
                        assertEquals("Only capability discovery should precede the stream", "/v1/status", path);
                        queries.incrementAndGet();
                        try { return new JSONObject().put("capabilities", new JSONArray().put("discussions").put("discussion-rich")); }
                        catch (Exception error) { throw new java.io.IOException(error); }
                    }
                    @Override public void discussionEvents(String id, String token, SnapshotListener listener) throws java.io.IOException {
                        listener.onSnapshot(next); opened.countDown();
                        try { release.await(); }
                        catch (InterruptedException error) { Thread.currentThread().interrupt(); }
                    }
                    @Override public void cancel() { release.countDown(); }
                });
                field(activity, "foreground", true);
                invoke("connect", new Class<?>[0]);
            });
            assertTrue(opened.await(3, java.util.concurrent.TimeUnit.SECONDS));
            waitFor(() -> (boolean) field(activity, "connected") && ((JSONObject) field(activity, "group")).optString("title").equals("Streamed title"));
            assertEquals(1, queries.get());
        } finally { release.countDown(); }
    }

    private static boolean markdownIdle(View view) {
        if (view instanceof StreamingMarkdownView && !((StreamingMarkdownView) view).idle()) return false;
        if (view instanceof android.view.ViewGroup) for (int i = 0; i < ((android.view.ViewGroup) view).getChildCount(); i++)
            if (!markdownIdle(((android.view.ViewGroup) view).getChildAt(i))) return false;
        return true;
    }
    private static TextView renderedText(View view, String value) {
        if (view instanceof TextView && ((TextView) view).getText().toString().equals(value)) return (TextView) view;
        if (view instanceof android.view.ViewGroup) for (int i = 0; i < ((android.view.ViewGroup) view).getChildCount(); i++) {
            TextView found = renderedText(((android.view.ViewGroup) view).getChildAt(i), value); if (found != null) return found;
        }
        return null;
    }
    private JSONObject historySnapshot(long cursor, int first, int count) throws Exception {
        JSONObject result = snapshot(cursor, "History window", ""); JSONObject group = result.getJSONObject("group");
        JSONArray messages = new JSONArray(), deliveries = new JSONArray(), requests = new JSONArray();
        for (int request = first; request < first + count; request++) {
            String id = "history-request-" + request, delivery = "history-delivery-" + request;
            messages.put(new JSONObject().put("seq", 2L * request - 1).put("role", "user").put("requestId", id).put("text", "Question " + request));
            messages.put(new JSONObject().put("seq", 2L * request).put("role", "assistant").put("requestId", id).put("deliveryId", delivery)
                .put("speakerId", memberId).put("speakerName", "Scientist").put("text", "Answer " + request));
            deliveries.put(new JSONObject().put("id", delivery).put("requestId", id).put("participantId", memberId).put("status", "completed").put("partialText", ""));
            requests.put(new JSONObject().put("id", id).put("mode", "parallel"));
        }
        group.put("messages", messages).put("deliveries", deliveries).put("requests", requests);
        return result.put("instanceId", "history-instance").put("nextBefore", first > 1 ? 2L * first - 1 : JSONObject.NULL);
    }
    public void testHistoryWindowEvictsViewsAndPreservesReadingPosition() throws Exception {
        offlineFixture();
        ui(() -> invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, historySnapshot(100, 151, 150), false));
        waitFor(() -> view("discussionRow:message:350").getHeight() > 0);
        AtomicReference<View> anchor = new AtomicReference<>(), removed = new AtomicReference<>(); AtomicReference<Integer> offset = new AtomicReference<>();
        ui(() -> {
            anchor.set(view("discussionRow:message:350")); android.widget.ScrollView scroll = (android.widget.ScrollView) field(activity, "scroll");
            scroll.scrollTo(0, anchor.get().getTop() + 8); offset.set(anchor.get().getTop() - scroll.getScrollY());
            invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, historySnapshot(99, 1, 150), true);
        });
        waitFor(() -> anchor.get().getTop() - ((android.widget.ScrollView) field(activity, "scroll")).getScrollY() == offset.get());
        ui(() -> {
            assertSame(anchor.get(), view("discussionRow:message:350")); assertNotNull(view("discussionHistoryLimit")); assertNull(view("discussionOlder"));
            removed.set(view("discussionRow:message:2"));
            invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, historySnapshot(101, 301, 20), false);
        });
        waitFor(() -> anchor.get().getTop() - ((android.widget.ScrollView) field(activity, "scroll")).getScrollY() == offset.get());
        ui(() -> {
            DiscussionHistory history = (DiscussionHistory) field(activity, "history");
            assertEquals(600, history.messages.size()); assertEquals(Long.valueOf(41), history.messages.firstKey());
            assertEquals(300, history.requests.size()); assertEquals(300, history.deliveries.size()); assertTrue(history.historyBytes() <= DiscussionHistory.MAX_BYTES);
            assertEquals(600, ((java.util.Map<?, ?>) field(activity, "messageRows")).size()); assertNull(view("discussionRow:message:2")); assertNull(removed.get().getParent());
            StreamingMarkdownView oldBody = removed.get().findViewWithTag("markdown"); assertEquals("", oldBody.source()); assertFalse(oldBody.hasStreamState());
            assertSame(anchor.get(), view("discussionRow:message:350")); assertFalse(((JSONObject) field(activity, "group")).has("messages"));
            JSONObject restarted = historySnapshot(1, 10, 1).put("instanceId", "restarted-host"); invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, restarted, false);
            assertEquals(2, history.messages.size()); assertFalse(history.limited()); assertNull(view("discussionHistoryLimit"));
            invoke("openGroup", new Class<?>[] {String.class}, (Object) null); assertEquals(0, history.estimatedBytes()); assertTrue(history.messages.isEmpty());
            assertEquals(0, ((java.util.Map<?, ?>) field(activity, "messageRows")).size());
        });
    }

    public void testDiscussionToolHeavyHistoryTrimsRecordsAndPreservesCurrentControls() throws Exception {
        offlineFixture(); JSONObject next = historySnapshot(100, 1, 20); JSONObject group = next.getJSONObject("group");
        for (int i = 0; i < 20; i++) group.getJSONArray("deliveries").getJSONObject(i).put("tools", new JSONArray().put(new JSONObject()
            .put("id", "tool-" + i).put("name", "Fixture tool").put("status", "completed").put("inputText", "input").put("output", "x".repeat(150000))));
        for (int i = 0; i < 2; i++) {
            String request = "current-request-" + i, delivery = "current-delivery-" + i;
            // Current work can precede the host's latest message page. Its
            // controls must remain visible even without the initiating message.
            if (i > 0) group.getJSONArray("messages").put(new JSONObject().put("seq", 41 + i).put("role", "user").put("requestId", request).put("text", "Current question " + i));
            group.getJSONArray("requests").put(new JSONObject().put("id", request).put("mode", "serial"));
            group.getJSONArray("deliveries").put(new JSONObject().put("id", delivery).put("requestId", request).put("participantId", memberId)
                .put("status", i == 0 ? "running" : "failed").put("phase", i == 0 ? "approval" : "").put("partialText", "Current answer " + i));
        }
        // A restart leaves an interrupted attempt with recoveryRequired while
        // the member's recovery is already proven. The control must survive
        // history eviction and offer the host-derived recovery action.
        group.getJSONArray("deliveries").put(new JSONObject().put("id", "recover-delivery").put("requestId", "recover-request")
            .put("participantId", memberId).put("status", "interrupted").put("recovery", "native")
            .put("recoveryRequired", true).put("allowedActions", new JSONArray().put("recover")));
        group.getJSONArray("requests").put(new JSONObject().put("id", "recover-request").put("mode", "parallel"));
        group.put("active", true).put("pendingApprovals", new JSONArray().put(new JSONObject().put("deliveryId", "current-delivery-0").put("requestId", "approval")));
        ui(() -> { field(activity, "rich", true); invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, next, false); });
        waitFor(() -> markdownIdle(activity.getWindow().getDecorView()));
        ui(() -> {
            DiscussionHistory history = (DiscussionHistory) field(activity, "history"); assertTrue(history.limited()); assertTrue(history.historyBytes() <= DiscussionHistory.MAX_BYTES);
            assertTrue(history.messages.size() < 42); assertFalse(history.requests.containsKey("history-request-1")); assertFalse(history.deliveries.containsKey("history-delivery-1"));
            assertNotNull(view("discussionStop:current-delivery-0")); assertNotNull(view("discussionApproval:approval")); assertNotNull(view("discussionRetry:current-delivery-1")); assertNotNull(view("discussionSkip:current-delivery-1"));
            assertNotNull(view("discussionRecover:recover-delivery"));
            int size = history.messages.size(); long bytes = history.estimatedBytes();
            next.put("cursor", 101); invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, next, false);
            assertEquals(size, history.messages.size()); assertEquals(bytes, history.estimatedBytes());
            JSONObject retained = (JSONObject) field(activity, "group"); assertFalse(retained.has("messages")); assertFalse(retained.has("requests"));
            // metadata() keeps only open work in the compact current row. The
            // protected recovery entry remains in the phone cache and the
            // rendered tree even though it is not OPEN.
            assertEquals(1, retained.getJSONArray("deliveries").length());
            assertTrue(history.deliveries.containsKey("recover-delivery"));
        });
    }

    public void testOnlyOneHistoryPageRunsAndSwitchingGroupsDiscardsItsResult() throws Exception {
        offlineFixture(); JSONObject latest = historySnapshot(100, 10, 1), earlier = historySnapshot(99, 9, 1);
        java.util.concurrent.CountDownLatch started = new java.util.concurrent.CountDownLatch(1), release = new java.util.concurrent.CountDownLatch(1);
        java.util.concurrent.atomic.AtomicInteger calls = new java.util.concurrent.atomic.AtomicInteger(), finished = new java.util.concurrent.atomic.AtomicInteger();
        RemoteApi client = new RemoteApi("http://100.64.0.1:43129") {
            @Override public JSONObject json(String path, String token, JSONObject payload) throws java.io.IOException {
                calls.incrementAndGet(); started.countDown();
                try { if (!release.await(10, java.util.concurrent.TimeUnit.SECONDS)) throw new java.io.IOException("Fixture was not released"); return earlier; }
                catch (InterruptedException error) { Thread.currentThread().interrupt(); throw new java.io.IOException(error); }
                finally { finished.incrementAndGet(); }
            }
        };
        try {
            ui(() -> {
                invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, latest, false);
                field(activity, "api", client); field(activity, "connected", true); field(activity, "foreground", true); invoke("controls", new Class<?>[0]);
                view("discussionOlder").performClick();
                invoke("readPage", new Class<?>[] {String.class}, "/v1/discussions/" + groupId + "?before=19");
                assertFalse(view("discussionOlder").isEnabled()); assertTrue((boolean) field(activity, "pageLoading"));
            });
            assertTrue(started.await(3, java.util.concurrent.TimeUnit.SECONDS)); assertEquals(1, calls.get());
            ui(() -> {
                field(activity, "foreground", false); String nextGroup = "00000000-0000-0000-0000-000000000004";
                invoke("openGroup", new Class<?>[] {String.class}, nextGroup);
                JSONObject fresh = historySnapshot(1, 30, 1).put("instanceId", "new-host"); fresh.getJSONObject("group").put("id", nextGroup).put("title", "New group");
                invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, fresh, false); field(activity, "foreground", true);
            });
            release.countDown(); waitFor(() -> finished.get() == 1); getInstrumentation().waitForIdleSync();
            ui(() -> {
                DiscussionHistory history = (DiscussionHistory) field(activity, "history"); assertEquals(2, history.messages.size()); assertEquals(Long.valueOf(59), history.messages.firstKey());
                assertEquals("New group", ((TextView) view("discussionTitle")).getText().toString()); assertFalse((boolean) field(activity, "pageLoading"));
            });
        } finally { release.countDown(); }
    }
    public void testParallelStreamingKeepsHistoryRosterAndCompletionViews() throws Exception {
        offlineFixture(); String secondId = "00000000-0000-0000-0000-000000000003";
        JSONObject next = snapshot(20, "Parallel", "## History"); JSONObject group = next.getJSONObject("group");
        group.getJSONArray("participants").put(new JSONObject(group.getJSONArray("participants").getJSONObject(0).toString()).put("id", secondId).put("name", "Reviewer"));
        group.getJSONArray("messages").put(new JSONObject().put("seq", 2).put("role", "user").put("requestId", "request").put("text", "Question"));
        String alpha = "**Alpha**\n\n```java\nline one\n", beta = "## Beta\n\nFirst";
        JSONObject first = new JSONObject().put("id", "alpha").put("requestId", "request").put("participantId", memberId).put("runId", 1).put("status", "running").put("partialText", alpha);
        JSONObject second = new JSONObject().put("id", "beta").put("requestId", "request").put("participantId", secondId).put("runId", 1).put("status", "running").put("partialText", beta);
        group.put("deliveries", new JSONArray().put(first).put(second)).put("requests", new JSONArray().put(new JSONObject().put("id", "request").put("mode", "parallel")));
        ui(() -> invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, next, false));
        waitFor(() -> markdownIdle(activity.getWindow().getDecorView()) && renderedText(activity.getWindow().getDecorView(), "Alpha") != null);
        AtomicReference<View> history = new AtomicReference<>(), chip = new AtomicReference<>(), code = new AtomicReference<>(), betaHeading = new AtomicReference<>();
        ui(() -> { history.set(renderedText(activity.getWindow().getDecorView(), "History")); chip.set(view("discussionSelect:" + memberId)); code.set(view("markdownCodeText")); betaHeading.set(renderedText(activity.getWindow().getDecorView(), "Beta")); });
        first.put("partialText", alpha + "line two\n"); second.put("partialText", beta + "\n\nSecond"); next.put("cursor", 21);
        ui(() -> invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, next, false)); waitFor(() -> markdownIdle(activity.getWindow().getDecorView()));
        ui(() -> { assertSame(history.get(), renderedText(activity.getWindow().getDecorView(), "History")); assertSame(chip.get(), view("discussionSelect:" + memberId)); assertSame(code.get(), view("markdownCodeText")); assertSame(betaHeading.get(), renderedText(activity.getWindow().getDecorView(), "Beta")); });
        String completed = alpha + "line two\n```\n";
        first.put("status", "completed").put("partialText", ""); next.put("cursor", 22);
        group.getJSONArray("messages").put(new JSONObject().put("seq", 3).put("role", "assistant").put("speakerId", memberId).put("speakerName", "Scientist").put("deliveryId", "alpha").put("text", completed));
        ui(() -> invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, next, false)); waitFor(() -> markdownIdle(activity.getWindow().getDecorView()));
        ui(() -> { assertSame(code.get(), view("markdownCodeText")); assertEquals("line one\nline two", ((TextView) code.get()).getText().toString()); assertSame(chip.get(), view("discussionSelect:" + memberId)); assertNull(view("discussionStop:alpha")); });
        second.put("runId", 2).put("partialText", "## Restarted"); next.put("cursor", 23);
        ui(() -> invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, next, false)); waitFor(() -> markdownIdle(activity.getWindow().getDecorView()));
        ui(() -> { assertNotNull(renderedText(activity.getWindow().getDecorView(), "Restarted")); assertNull(renderedText(activity.getWindow().getDecorView(), "Beta")); assertSame(history.get(), renderedText(activity.getWindow().getDecorView(), "History")); });
        ui(() -> invoke("openGroup", new Class<?>[] {String.class}, (Object) null));
        ui(() -> assertEquals(0, ((java.util.Map<?, ?>) field(activity, "messageRows")).size()));
    }
    public void testUnreadableStateSurvivesSavingRecreationAndSuccessfulRetry() throws Exception {
        var context = getInstrumentation().getTargetContext();
        assertTrue(android.os.Build.HARDWARE.equals("ranchu") || android.os.Build.HARDWARE.equals("goldfish"));
        JSONObject computer = new JSONObject().put("address", "http://100.64.0.1:43129").put("token", "a".repeat(43)).put("deviceId", "fixture-device");
        String key = computer.getString("address") + "#fixture-device";
        String requestId = UUID.randomUUID().toString();
        JSONObject stored = new JSONObject().put(key, new JSONObject()
            .put("drafts", new JSONObject().put(groupId, new JSONObject().put("text", "Keep the group draft")))
            .put("pending", new JSONObject().put(requestId, new JSONObject().put("requestId", requestId).put("action", "send"))))
            .put("another-computer", new JSONObject().put("drafts", new JSONObject().put("other", "Keep other data")));
        state.save(stored);
        var preferences = context.getSharedPreferences("remote-discussions-private", 0);
        String original = preferences.getString("credential", null);
        JSONObject envelope = new JSONObject(original);
        byte[] damaged = android.util.Base64.decode(envelope.getString("data"), android.util.Base64.NO_WRAP); damaged[0] ^= 1;
        String unreadable = envelope.put("data", android.util.Base64.encodeToString(damaged, android.util.Base64.NO_WRAP)).toString();
        assertTrue(preferences.edit().putString("credential", unreadable).commit());
        start(computer);
        ui(() -> {
            assertNotNull(view("discussionStateLoadError")); assertNull(view("discussionCreate"));
            assertFalse((boolean) field(activity, "stateReady")); assertNull(field(activity, "api"));
            var save = RemoteDiscussionsActivity.class.getDeclaredMethod("persist"); save.setAccessible(true);
            assertEquals(false, save.invoke(activity));
            invoke("submit", new Class<?>[]{String.class, String.class, JSONObject.class}, "create", null, new JSONObject().put("title", "Must not overwrite"));
        });
        assertEquals(unreadable, preferences.getString("credential", null));
        recreateFromError();
        assertEquals(unreadable, preferences.getString("credential", null));
        ui(() -> assertNotNull(view("discussionStateLoadError")));
        assertTrue(preferences.edit().putString("credential", original).commit());
        recreateFromError();
        ui(() -> {
            invoke("disconnect", new Class<?>[0]);
            assertTrue((boolean) field(activity, "stateReady"));
            assertEquals("Keep the group draft", ((JSONObject) field(activity, "drafts")).getJSONObject(groupId).getString("text"));
            assertEquals(requestId, ((JSONObject) field(activity, "pending")).getJSONObject(requestId).getString("requestId"));
            assertEquals(stored.toString(), ((JSONObject) field(activity, "state")).toString());
        });
        assertEquals(original, preferences.getString("credential", null));
    }

    private void recreateFromError() throws Exception {
        var monitor = getInstrumentation().addMonitor(RemoteDiscussionsActivity.class.getName(), null, false);
        try {
            ui(() -> view("discussionStateRetry").performClick());
            Activity next = getInstrumentation().waitForMonitorWithTimeout(monitor, 6000);
            assertNotNull("Retry must reopen the discussion with a fresh state read", next);
            activity = (RemoteDiscussionsActivity) next; getInstrumentation().waitForIdleSync();
        } finally { getInstrumentation().removeMonitor(monitor); }
    }

    public void testFirstUseWithoutStoredDiscussionStateStillInitializes() throws Exception {
        state.clear();
        start(new JSONObject().put("address", "http://100.64.0.1:43129").put("token", "a".repeat(43)).put("deviceId", "fixture-device"));
        ui(() -> {
            invoke("disconnect", new Class<?>[0]);
            assertTrue((boolean) field(activity, "stateReady")); assertNull(view("discussionStateLoadError"));
            assertNotNull(view("discussionCreate"));
        });
    }

    public void testMalformedProfileIsNotReplacedWithAnEmptyDraft() throws Exception {
        state.save(new JSONObject().put("http://100.64.0.1:43129#fixture-device", new JSONObject().put("drafts", "invalid draft object")));
        var preferences = getInstrumentation().getTargetContext().getSharedPreferences("remote-discussions-private", 0);
        String original = preferences.getString("credential", null);
        start(new JSONObject().put("address", "http://100.64.0.1:43129").put("token", "a".repeat(43)).put("deviceId", "fixture-device"));
        ui(() -> { assertNotNull(view("discussionStateLoadError")); activity.onBackPressed(); });
        getInstrumentation().waitForIdleSync();
        assertEquals(original, preferences.getString("credential", null));
    }

    public void testStreamRefreshPreservesDraftSelectionAndComposerAndRejectsStaleSnapshot() throws Exception {
        offlineFixture();
        ui(() -> {
            field(activity, "connected", true); invoke("controls", new Class<?>[0]);
            String note = ((TextView) view("discussionStatus")).getText().toString();
            assertTrue(note, note.contains("note") || note.contains("仅保存"));
            EditText composer = (EditText) view("discussionComposer"); composer.setText("Unsent draft"); composer.setSelection(4);
            view("discussionSelect:" + memberId).performClick();
            invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, snapshot(12, "Renamed on desktop", "Updated reply"), false);
            assertSame(composer, view("discussionComposer")); assertEquals("Unsent draft", composer.getText().toString()); assertEquals(4, composer.getSelectionStart());
            assertTrue(view("discussionSelect:" + memberId).isSelected());
            invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, snapshot(11, "Stale title", "Old reply"), false);
            assertEquals("Renamed on desktop", ((TextView) view("discussionTitle")).getText().toString());
            invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, snapshot(13, "Wrong group", "Wrong").put("group", snapshot(13, "Wrong group", "Wrong").getJSONObject("group").put("id", UUID.randomUUID().toString())), false);
            assertEquals("Renamed on desktop", ((TextView) view("discussionTitle")).getText().toString());
        });
    }
    public void testIdentityEditorOptionalAndDraftSurvivesSwitchingGroups() throws Exception {
        offlineFixture();
        ui(() -> {
            view("discussionSpeaker:" + memberId).performClick();
            EditText prompt = (EditText) dialogView("discussionIdentityInput"); assertEquals("", prompt.getText().toString());
            assertTrue(prompt.getMaxLines() > 1); ((AlertDialog) field(activity, "dialog")).dismiss();
            ((EditText) view("discussionComposer")).setText("Saved group draft"); view("discussionSelect:" + memberId).performClick();
            invoke("openGroup", new Class<?>[] {String.class}, UUID.randomUUID().toString());
            assertEquals("", ((EditText) view("discussionComposer")).getText().toString());
            invoke("openGroup", new Class<?>[] {String.class}, groupId);
            invoke("apply", new Class<?>[] {JSONObject.class, boolean.class}, snapshot(20, "Returned", "Reply"), false);
            assertEquals("Saved group draft", ((EditText) view("discussionComposer")).getText().toString());
            assertTrue(view("discussionSelect:" + memberId).isSelected());
            assertEquals(android.view.View.GONE, view("discussionStop").getVisibility());
        });
    }

    public void testDiscussionUsesConnectionHeaderAndFixedWorkStatus() throws Exception {
        offlineFixture();
        ui(() -> {
            field(activity, "connected", true); field(activity, "chinese", true);
            JSONObject next = snapshot(20, "Working", "Reply");
            next.getJSONObject("group").put("active", true).put("deliveries", new JSONArray().put(new JSONObject()
                .put("id", "delivery").put("participantId", memberId).put("status", "running").put("tools", new JSONArray()
                    .put(new JSONObject().put("id", "tool").put("name", "read").put("status", "running")))));
            invoke("apply", new Class<?>[]{JSONObject.class, boolean.class}, next, false);
            TextView status = (TextView) view("discussionStatus"), header = (TextView) view("headerConnectionState");
            assertEquals("已连接", header.getText().toString()); assertEquals("正在执行工具…", status.getText().toString());
            status.measure(View.MeasureSpec.makeMeasureSpec(280, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            int height = status.getMeasuredHeight();
            invoke("showError", new Class<?>[]{String.class}, "操作未确认，请检查回执");
            invoke("apply", new Class<?>[]{JSONObject.class, boolean.class}, snapshot(21, "Idle", "Reply"), false);
            assertEquals("操作未确认，请检查回执", status.getText().toString()); assertTrue(status.isClickable());
            status.measure(View.MeasureSpec.makeMeasureSpec(280, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            assertEquals(height, status.getMeasuredHeight()); assertEquals(View.VISIBLE, status.getVisibility()); assertEquals(1, status.getMaxLines());
            assertEquals("已连接", header.getText().toString());
        });
    }
    public void testAndroidDiscussionGatewayWorkflow() throws Exception {
        if (!"true".equals(((InstrumentationTestRunner) getInstrumentation()).getArguments().getString("discussionIntegration"))) return;
        String address = "http://100.64.0.1:43129";
        RemoteApi client = new RemoteApi(address);
        JSONObject request = client.json("/v1/pair/request", null, new JSONObject().put("code", "discussion-fixture-only").put("name", "Discussion test phone"));
        JSONObject profile = client.json("/v1/pair/claim", null, new JSONObject().put("id", request.getString("id")).put("claim", request.getString("claim")));
        profile.put("address", address).put("computerName", "Discussion test host"); String token = profile.getString("token");
        start(profile); waitFor(() -> (boolean) field(activity, "connected"));
        ui(() -> {
            view("discussionCreate").performClick(); ((EditText) dialogView("discussionNameInput")).setText("Android discussion");
            ((AlertDialog) field(activity, "dialog")).getButton(AlertDialog.BUTTON_POSITIVE).performClick();
        });
        waitFor(() -> !((java.util.Set<?>) field(activity, "uncertain")).isEmpty());
        ui(() -> {
            String pendingId = ((JSONObject) field(activity, "pending")).keys().next();
            assertNotNull(view("discussionPending:" + pendingId)); view("discussionPending:" + pendingId).performClick();
        });
        waitFor(() -> field(activity, "groupId") != null && field(activity, "group") != null);
        String id = (String) field(activity, "groupId");
        ui(() -> { view("discussionMembers").performClick(); dialogView("discussionAddMember").performClick(); });
        waitFor(() -> field(activity, "dialog") != null && ((AlertDialog) field(activity, "dialog")).isShowing() && dialogView("camelliaDialogItem:5") != null);
        ui(() -> {
            dialogView("camelliaDialogItem:1").performClick(); // Codex
            dialogView("camelliaDialogItem:0").performClick(); // model
            ((EditText) dialogView("discussionMemberName")).setText("Scientist");
            ((EditText) dialogView("discussionIdentityInput")).setText("You are a scientist.");
            ((AlertDialog) field(activity, "dialog")).getButton(AlertDialog.BUTTON_POSITIVE).performClick();
        });
        waitFor(() -> ((JSONObject) field(activity, "group")).getJSONArray("participants").length() == 1);
        JSONObject catalog = client.json("/v1/discussions/catalog", token, null);
        operation(client, token, "add-member", id, new JSONObject().put("bindingId", catalog.getJSONArray("bindings").getJSONObject(0).getString("id")).put("name", "Developer"));
        waitFor(() -> ((JSONObject) field(activity, "group")).getJSONArray("participants").length() == 2 && ((JSONObject) field(activity, "pending")).length() == 0);
        JSONObject group = client.json("/v1/discussions/" + id, token, null).getJSONObject("group");
        String first = group.getJSONArray("participants").getJSONObject(0).getString("id"), second = group.getJSONArray("participants").getJSONObject(1).getString("id");
        ui(() -> {
            view("discussionSelect:" + first).performClick(); view("discussionSelect:" + second).performClick();
            ((ChatComposer) field(activity, "composer")).model.performClick(); ((ChoiceDropdown) field(activity, "choiceDropdown")).panel.findViewWithTag("dropdownChoice:1").performClick();
            ((EditText) view("discussionComposer")).setText("Discuss the design"); view("discussionSend").performClick();
        });
        waitFor(() -> ((java.util.Map<?, ?>) field(activity, "messages")).size() == 3 && ((EditText) view("discussionComposer")).length() == 0);
        AtomicReference<View> composer = new AtomicReference<>();
        ui(() -> { composer.set(view("discussionComposer")); ((EditText) composer.get()).setText("Keep this draft"); ((EditText) composer.get()).setSelection(4); });
        operation(client, token, "rename", id, new JSONObject().put("title", "Synced from desktop"));
        operation(client, token, "pin", id, new JSONObject().put("pinned", true));
        waitFor(() -> ((TextView) view("discussionTitle")).getText().toString().equals("Synced from desktop"));
        ui(() -> {
            assertSame(composer.get(), view("discussionComposer")); assertEquals("Keep this draft", ((EditText) composer.get()).getText().toString());
            assertEquals(4, ((EditText) composer.get()).getSelectionStart()); view("discussionSpeaker:" + first).performClick();
            ((EditText) dialogView("discussionIdentityInput")).setText("");
            ((AlertDialog) field(activity, "dialog")).getButton(AlertDialog.BUTTON_POSITIVE).performClick();
        });
        waitFor(() -> ((JSONObject) field(activity, "group")).getJSONArray("participants").getJSONObject(0).optString("identityPrompt").isEmpty() && ((JSONObject) field(activity, "pending")).length() == 0);
        ui(() -> { var manager = (android.view.inputmethod.InputMethodManager) activity.getSystemService(Activity.INPUT_METHOD_SERVICE); manager.hideSoftInputFromWindow(view("discussionComposer").getWindowToken(), 0); });
        getInstrumentation().waitForIdleSync(); Thread.sleep(300);
        android.graphics.Bitmap image = getInstrumentation().getUiAutomation().takeScreenshot();
        if (image != null) try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalFilesDir(null), "discussion-integration.png"))) { image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output); image.recycle(); }
        // Return a real image URI through the activity's picker callback. The
        // document follows the shared document reader used by ordinary chat.
        java.io.File camera = new java.io.File(activity.getCacheDir(), "camera"); camera.mkdirs();
        java.io.File photo = new java.io.File(camera, "rich-photo.jpg"), notes = new java.io.File(camera, "rich-notes.txt");
        android.graphics.Bitmap bitmap = android.graphics.Bitmap.createBitmap(24, 24, android.graphics.Bitmap.Config.ARGB_8888); bitmap.eraseColor(android.graphics.Color.BLUE);
        try (var output = new java.io.FileOutputStream(photo)) { bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 90, output); } bitmap.recycle();
        try (var output = new java.io.FileOutputStream(notes)) { output.write("Mobile document bytes".getBytes(java.nio.charset.StandardCharsets.UTF_8)); }
        ui(() -> {
            field(activity, "pickerGroup", id);
            invoke("onActivityResult", new Class<?>[]{int.class, int.class, Intent.class}, 811, Activity.RESULT_OK, new Intent().setData(CameraFileProvider.uri(activity, photo)));
        });
        waitFor(() -> ((java.util.List<?>) field(activity, "images")).size() == 1);
        JSONObject document = ChatDocument.read(activity, CameraFileProvider.uri(activity, notes), false);
        ui(() -> {
            ((java.util.List<JSONObject>) field(activity, "documents")).add(document); invoke("renderAttachments", new Class<?>[0]);
            view("discussionSelect:" + second).performClick(); ((EditText) view("discussionComposer")).setText("RICH_REQUEST"); view("discussionSend").performClick();
        });
        waitFor(() -> view("discussionApproval:rich-question") != null && ((JSONObject) field(activity, "pending")).length() == 0);
        ui(() -> {
            view("discussionApproval:rich-question").performClick(); AlertDialog approval = (AlertDialog) field(activity, "approvalDialog");
            android.view.View root = approval.getWindow().getDecorView();
            // Use the actual choice widgets, including both multi-select boxes.
            clickChoice(root, "Scientist"); clickChoice(root, "Text"); clickChoice(root, "Image");
            ((EditText) root.findViewWithTag("approvalAnswer:notes")).setText("Mobile answer");
        });
        screenshot("discussion-questions.png");
        ui(() -> ((AlertDialog) field(activity, "approvalDialog")).getButton(AlertDialog.BUTTON_POSITIVE).performClick());
        waitFor(() -> ((java.util.Map<?, ?>) field(activity, "messages")).size() == 5 && ((JSONObject) field(activity, "pending")).length() == 0);
        ui(() -> { assertTrue(((java.util.List<?>) field(activity, "images")).isEmpty()); assertTrue(((java.util.List<?>) field(activity, "documents")).isEmpty()); });
        JSONArray artifacts = client.json("/v1/discussions/" + id + "/artifacts", token, null).getJSONArray("artifacts");
        JSONObject artifact = null; for (int i = 0; i < artifacts.length(); i++) if (artifacts.getJSONObject(i).optString("name").equals("mobile-result.txt")) artifact = artifacts.getJSONObject(i);
        assertNotNull(artifact); java.io.ByteArrayOutputStream downloaded = new java.io.ByteArrayOutputStream();
        client.download("/v1/discussions/" + id + "/artifacts/" + artifact.getString("id"), token, downloaded, artifact.getLong("size"), (received, total) -> {});
        assertEquals("Confirmed from phone", downloaded.toString("UTF-8")); photo.delete(); notes.delete();
        JSONObject photoArtifact = null;
        for (int i = 0; i < artifacts.length(); i++) if (artifacts.getJSONObject(i).optString("extension").matches("(?i)\\.?jpe?g")) photoArtifact = artifacts.getJSONObject(i);
        assertNotNull(photoArtifact); String previewTag = "artifactPreview:" + photoArtifact.getString("id");
        ui(() -> invoke("showFiles", new Class<?>[0]));
        Object downloads = field(activity, "downloads");
        waitFor(() -> ((android.app.Dialog) field(downloads, "dialog")).getWindow().getDecorView().findViewWithTag(previewTag) != null);
        ui(() -> ((android.app.Dialog) field(downloads, "dialog")).getWindow().getDecorView().findViewWithTag(previewTag).performClick());
        waitFor(() -> field(downloads, "imagePreview") != null);
        ui(() -> {
            AlertDialog preview = (AlertDialog) field(downloads, "imagePreview");
            android.widget.ImageView picture = preview.getWindow().getDecorView().findViewWithTag("artifactImage");
            assertEquals(24, ((android.graphics.drawable.BitmapDrawable) picture.getDrawable()).getBitmap().getWidth()); preview.dismiss();
            ((android.app.Dialog) field(downloads, "dialog")).dismiss();
        });
        screenshot("discussion-rich-result.png");
        operation(client, token, "delete", id, new JSONObject()); waitFor(() -> field(activity, "groupId") == null);
        client.cancel();
    }
    private void screenshot(String name) throws Exception {
        getInstrumentation().waitForIdleSync();
        Thread.sleep(350); // Let the platform's dialog enter/exit animation finish.
        android.graphics.Bitmap image = getInstrumentation().getUiAutomation().takeScreenshot();
        if (image != null) try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalFilesDir(null), name))) {
            image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output); image.recycle();
        }
    }
    private void clickChoice(View root, String text) {
        View view = root.findViewWithTag(text); assertNotNull(view); view.performClick();
    }
    private JSONObject operation(RemoteApi api, String token, String action, String id, JSONObject parameters) throws Exception {
        String instance = api.json("/v1/status", token, null).getString("instanceId"), requestId = UUID.randomUUID().toString();
        JSONObject command = new JSONObject().put("requestId", requestId).put("instanceId", instance).put("action", action).put("parameters", parameters);
        if (id != null) command.put("id", id);
        JSONObject receipt = api.json("/v1/discussions/commands", token, command);
        for (int i = 0; i < 80 && receipt.optString("state").equals("pending"); i++) {
            Thread.sleep(100); receipt = api.json("/v1/discussions/commands/" + requestId, token, null);
        }
        assertEquals(receipt.toString(), "completed", receipt.optString("state")); return receipt;
    }
}
