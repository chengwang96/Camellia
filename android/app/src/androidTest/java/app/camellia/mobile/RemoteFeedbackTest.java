package app.camellia.mobile;

import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.TimeUnit;

public class RemoteFeedbackTest extends InstrumentationTestCase {
    private static final String ID = "12345678-1234-1234-1234-123456789abc";
    private MainActivity activity;
    private CredentialStore encrypted;
    private CredentialStore cacheStorage;
    private RemoteListCache cache;
    private DelayedApi client;
    private ReplyReadApi readClient;
    private boolean oldEmbedded;

    private static final class ReplyReadApi extends RemoteApi {
        final CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
        final java.util.List<Long> markers = new java.util.concurrent.CopyOnWriteArrayList<>();
        volatile IOException failure;
        volatile long acknowledgement = -1;
        RemoteApi commands;
        ReplyReadApi() { super("http://100.64.0.1:43128"); }
        @Override public JSONObject json(String path, String token, JSONObject payload) throws IOException {
            new Endpoint("http://100.64.0.1:43128").uri(path);
            if (!path.endsWith("/read") && commands != null) return commands.json(path, token, payload);
            if (!path.equals("/v1/conversations/" + ID + "/read")) throw new IOException("Unexpected read route");
            long at = payload.optLong("lastReplyAt"); markers.add(at); entered.countDown();
            try { if (!release.await(5, TimeUnit.SECONDS)) throw new IOException("Read test timed out"); }
            catch (InterruptedException error) { throw new IOException(error); }
            if (failure != null) throw failure;
            try { return new JSONObject().put("ok", true).put("replyReadAt", acknowledgement < 0 ? at : acknowledgement); }
            catch (Exception error) { throw new IOException(error); }
        }
    }

    private static final class DelayedApi extends RemoteApi {
        final CountDownLatch entered = new CountDownLatch(1), release = new CountDownLatch(1);
        final java.util.Map<Long, JSONObject> historyPages = new java.util.concurrent.ConcurrentHashMap<>();
        final java.util.List<String> historyPaths = new java.util.concurrent.CopyOnWriteArrayList<>();
        JSONObject result;
        IOException failure;
        final java.util.concurrent.atomic.AtomicInteger calls = new java.util.concurrent.atomic.AtomicInteger();
        final CountDownLatch retried = new CountDownLatch(1);
        boolean pendingFirst;
        String requestId;
        DelayedApi() { super("http://100.64.0.1:43128"); }
        @Override public JSONObject json(String path, String token, JSONObject payload) throws IOException {
            if (path.contains("?before=")) historyPaths.add(path);
            entered.countDown();
            try { if (!release.await(10, TimeUnit.SECONDS)) throw new IOException("Test timeout"); }
            catch (InterruptedException error) { throw new IOException(error); }
            if (failure != null) throw failure;
            if (pendingFirst) {
                if (calls.incrementAndGet() == 1) {
                    requestId = payload == null ? "" : payload.optString("requestId");
                    try { return new JSONObject().put("state", "pending"); }
                    catch (Exception error) { throw new IOException(error); }
                }
                if (payload != null && !requestId.isEmpty() && !requestId.equals(payload.optString("requestId")))
                    throw new IOException("Request changed on retry");
                retried.countDown();
            }
            return path.contains("?before=") ? historyPages.getOrDefault(Long.parseLong(path.substring(path.indexOf("?before=") + 8)), result) : result;
        }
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

    private void invoke(String name, JSONObject value) throws Exception {
        var method = MainActivity.class.getDeclaredMethod(name, JSONObject.class); method.setAccessible(true); method.invoke(activity, value);
    }
    private void invoke(String name, String value) throws Exception {
        var method = MainActivity.class.getDeclaredMethod(name, String.class); method.setAccessible(true); method.invoke(activity, value);
    }

    private interface Check { void run() throws Exception; }
    private void ui(Check check) {
        var failure = new java.util.concurrent.atomic.AtomicReference<Throwable>();
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        EmbeddedNetwork.initialize(context); oldEmbedded = EmbeddedNetwork.enabled(); EmbeddedNetwork.setEnabled(false);
        encrypted = new CredentialStore(context, "remote-feedback-test"); encrypted.clear();
        cacheStorage = new CredentialStore(context, "remote-feedback-cache-test"); cacheStorage.clear();
        cache = new RemoteListCache(cacheStorage);
        RemoteConversationCache.get(context).remove(new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43)), null);
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> {
            invoke("stopNetwork");
            ((RemoteListCache) field("listCache")).flush(); field("listCache", cache);
            field("store", new ComputerStore(encrypted));
            field("credentials", new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43)));
            field("conversationId", ID); invoke("detailScreen");
            field("foreground", true); field("connected", true); field("controlAllowed", true);
            field("instance", "server"); field("conversationSeq", 10L);
            client = new DelayedApi(); field("api", client);
            ((java.util.Map<String, RemoteApi>) field("commandClients"))
                .put(MainActivity.commandTransportKey((JSONObject) field("credentials")), client);
        });
    }

    @Override protected void tearDown() throws Exception {
        if (client != null) client.release.countDown();
        if (readClient != null) readClient.release.countDown();
        ui(() -> activity.finish()); getInstrumentation().waitForIdleSync();
        cache.close();
        var writer = RemoteListCache.class.getDeclaredField("writer"); writer.setAccessible(true);
        assertTrue(((ExecutorService) writer.get(cache)).awaitTermination(5, TimeUnit.SECONDS));
        encrypted.clear(); cacheStorage.clear(); EmbeddedNetwork.setEnabled(oldEmbedded); super.tearDown();
    }

    private JSONObject payload() throws Exception {
        return new JSONObject().put("action", "send").put("requestId", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
            .put("instanceId", "server").put("expectedSeq", 10).put("prompt", "instant message");
    }

    private void send() throws Exception {
        ui(() -> {
            ((EditText) field("composer")).setText("instant message");
            invoke("submitCommand", payload());
            assertEquals("", ((EditText) field("composer")).getText().toString());
            assertEquals(1, countText((View) field("messages"), "instant message"));
            assertNotNull(((View) field("messages")).findViewWithTag("outgoingDelivery"));
            assertFalse(((View) field("sendButton")).isEnabled());
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS));
        assertEquals("instant message", new ComputerStore(encrypted).load().getJSONObject("pendingCommand").getString("draft"));
    }

    private int countText(View view, String value) {
        int count = view instanceof TextView && ((TextView) view).getText().toString().equals(value) ? 1 : 0;
        if (view instanceof ViewGroup) for (int index = 0; index < ((ViewGroup) view).getChildCount(); index++) count += countText(((ViewGroup) view).getChildAt(index), value);
        return count;
    }

    private void awaitResult() throws Exception {
        client.release.countDown();
        long deadline = android.os.SystemClock.elapsedRealtime() + 3000;
        var pending = new java.util.concurrent.atomic.AtomicBoolean(true);
        do {
            // A loading indicator can keep the UI queue busy until the entire
            // confirmation window expires. Wait for the receipt, not global idleness.
            ui(() -> pending.set(!((java.util.Set<?>) field("commandRequests")).isEmpty()));
            if (pending.get()) Thread.sleep(10);
        } while (pending.get() && android.os.SystemClock.elapsedRealtime() < deadline);
        assertFalse("Command receipt was not delivered", pending.get());
    }

    private JSONObject snapshot() throws Exception {
        return new JSONObject().put("instanceId", "server").put("cursor", 1).put("permission", "control")
            .put("conversation", new JSONObject().put("id", ID).put("seq", 11))
            .put("messages", new JSONArray().put(new JSONObject().put("seq", 11).put("role", "user").put("text", "instant message")));
    }

    private int visibleText(View view, String value) {
        if (view.getVisibility() != View.VISIBLE) return 0;
        int count = view instanceof TextView && ((TextView) view).getText().toString().equals(value) ? 1 : 0;
        if (view instanceof ViewGroup) for (int i = 0; i < ((ViewGroup) view).getChildCount(); i++) count += visibleText(((ViewGroup) view).getChildAt(i), value);
        return count;
    }

    private int waitingReplies() throws Exception {
        View messages = (View) field("messages");
        return visibleText(messages, "等待输出…") + visibleText(messages, "Waiting for output…");
    }

    public void testDesktopStopBeforeOutputReplacesWaitingAndSurvivesReopening() {
        ui(() -> {
            JSONObject snapshot = snapshot().put("live", new JSONObject().put("runId", 7).put("userSeq", 11).put("text", ""));
            invoke("applySnapshot", snapshot);
            assertEquals(1, waitingReplies());
            View process = ((View) field("messages")).findViewWithTag("executionProcess:" + ID + ":turn:11");
            snapshot.getJSONArray("messages").put(new JSONObject().put("seq", 12).put("role", "assistant").put("text", "")
                .put("turnDetails", new JSONObject().put("state", "stopped").put("duration_ms", 5993)));
            snapshot.getJSONObject("conversation").put("seq", 12).put("activity", JSONObject.NULL);
            snapshot.put("cursor", 2).put("live", JSONObject.NULL);
            invoke("applySnapshot", snapshot);
            assertEquals(0, waitingReplies());
            assertSame(process, ((View) field("messages")).findViewWithTag("executionProcess:" + ID + ":turn:11"));
            String stopped = activity.getString(R.string.turn_stopped_elapsed, "6s");
            assertEquals(1, visibleText((View) field("messages"), stopped));
            assertNull(field("lastLive"));
            assertEquals(View.GONE, ((View) field("stopButton")).getVisibility());
            assertEquals(View.VISIBLE, ((View) field("sendButton")).getVisibility());

            invoke("detailScreen"); invoke("stopNetwork");
            invoke("applySnapshot", snapshot);
            assertEquals(0, waitingReplies());
            assertEquals(1, visibleText((View) field("messages"), stopped));

            // A new run still gets its own waiting indicator; the stopped turn stays stopped.
            snapshot.getJSONArray("messages").put(new JSONObject().put("seq", 13).put("role", "user").put("text", "Continue"));
            snapshot.put("cursor", 3).put("live", new JSONObject().put("runId", 8).put("userSeq", 13).put("text", ""));
            invoke("applySnapshot", snapshot);
            assertEquals(1, waitingReplies());
            assertEquals(1, visibleText((View) field("messages"), stopped));
        });
    }

    public void testUnsyncedSendPrecedesItsLiveReplyAndStopsSayingWaitingForSync() {
        ui(() -> {
            field("conversationId", ID); field("conversationTitle", "Remote session");
            var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
            JSONObject payload = new JSONObject().put("action", "send").put("requestId", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
                .put("prompt", "New question").put("expectedSeq", 11).put("instanceId", "server");
            field("outgoingMessage", new JSONObject().put("conversationId", ID).put("payload", payload)
                .put("delivery", "accepted").put("userSeq", 12));
            JSONObject snapshot = snapshot().put("cursor", 2)
                .put("live", new JSONObject().put("runId", 9).put("userSeq", 12).put("text", ""));
            invoke("applySnapshot", snapshot);
            ViewGroup messages = (ViewGroup) field("messages");
            int outgoing = -1, waiting = -1;
            String waitingLabel = (Boolean) field("chinese") ? "等待输出…" : "Waiting for output…";
            for (int index = 0; index < messages.getChildCount(); index++) {
                View child = messages.getChildAt(index);
                if (countText(child, "New question") > 0) outgoing = index;
                if (countText(child, waitingLabel) > 0) waiting = index;
            }
            assertTrue("outgoing=" + outgoing + ", waiting=" + waiting, outgoing >= 0 && waiting > outgoing);
            String started = (Boolean) field("chinese") ? "电脑已开始处理…" : "Computer started processing…";
            String accepted = (Boolean) field("chinese") ? "电脑已接收，等待同步…" : "Accepted; waiting for sync…";
            assertEquals(1, countText(messages, started));
            assertEquals(0, countText(messages, accepted));
        });
    }

    public void testStoppedPartialReplyRetainsItsTextProcessAndUsage() {
        ui(() -> {
            JSONArray process = new JSONArray().put(new JSONObject().put("type", "tool").put("title", "Shell").put("text", "output").put("status", "cancelled"));
            JSONObject snapshot = snapshot().put("live", new JSONObject().put("runId", 7).put("userSeq", 11).put("text", "Partial answer").put("process", process));
            invoke("applySnapshot", snapshot);
            snapshot.getJSONArray("messages").put(new JSONObject().put("seq", 12).put("role", "assistant").put("text", "Partial answer").put("process", process)
                .put("turnDetails", new JSONObject().put("state", "stopped").put("usage", new JSONObject().put("output_tokens", 3)))
                .put("userSeq", 11));
            snapshot.put("cursor", 2).put("live", JSONObject.NULL);
            invoke("applySnapshot", snapshot);
            View messages = (View) field("messages");
            assertEquals(0, waitingReplies());
            View toggle = messages.findViewWithTag("processToggle:" + ID + ":turn:11");
            String caption = ((TextView) ((ViewGroup) toggle).getChildAt(1)).getText().toString();
            assertTrue(caption, caption.startsWith(activity.getString(R.string.turn_stopped) + " · "));
            assertTrue(caption, caption.contains("1"));
            assertTrue(toggle.isClickable()); toggle.performClick();
            assertEquals(View.VISIBLE, messages.findViewWithTag("processBody:" + ID + ":turn:11").getVisibility());
            assertEquals(View.VISIBLE, messages.findViewWithTag("markdown").getVisibility());
            assertEquals(1, ((java.util.Map<?, ?>) field("replyMessages")).size());
            View usage = messages.findViewWithTag("turnUsage");
            assertEquals(View.VISIBLE, usage.getVisibility());
            ViewGroup footer = (ViewGroup) usage.getParent();
            assertEquals(Arrays.asList("copyMessage", "turnUsage"), footerOrder(footer));
            assertNull("A stopped partial reply is not forkable", footer.findViewWithTag("forkMessage"));
            assertEquals(dp(44), footer.findViewWithTag("copyMessage").getMinimumWidth());
            assertEquals(dp(13), footer.findViewWithTag("copyMessage").getPaddingLeft());
        });
    }

    private static java.util.List<String> footerOrder(ViewGroup footer) {
        java.util.List<String> order = new java.util.ArrayList<>();
        for (int index = 0; index < footer.getChildCount(); index++) {
            Object tag = footer.getChildAt(index).getTag();
            if (tag != null) order.add(String.valueOf(tag));
        }
        return order;
    }

    private int dp(int value) {
        return Math.round(value * activity.getResources().getDisplayMetrics().density);
    }

    public void testEmptyFinishedAndLegacyRepliesNeverShowWaiting() {
        ui(() -> {
            String[] labels = (boolean) field("chinese") ? new String[]{"已停止", "失败", "已完成"}
                : new String[]{"Stopped", "Failed", "Completed"};
            String[] states = {"stopped", "error", "complete", ""};
            for (int i = 0; i < states.length; i++) {
                JSONObject snapshot = snapshot().put("cursor", i + 1);
                JSONObject reply = new JSONObject().put("seq", 12).put("role", "assistant").put("text", "");
                if (!states[i].isEmpty()) reply.put("turnDetails", new JSONObject().put("state", states[i]));
                snapshot.getJSONArray("messages").put(reply);
                invoke("applySnapshot", snapshot);
                assertEquals(0, waitingReplies());
                if (i < labels.length) assertEquals(1, visibleText((View) field("messages"), labels[i]));
            }
        });
    }

    private JSONObject readMarker(long replyAt) throws Exception {
        return new JSONObject().put("id", ID).put("lastReplyAt", replyAt).put("replyReadAt", 0);
    }

    private void useReadClient(ReplyReadApi value) {
        readClient = value;
        ui(() -> field("api", readClient));
    }

    private void awaitReads(int count) throws Exception {
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        while (android.os.SystemClock.uptimeMillis() < deadline) {
            var done = new java.util.concurrent.atomic.AtomicBoolean();
            ui(() -> {
                var active = RemoteReadSync.class.getDeclaredField("active"); active.setAccessible(true);
                done.set(readClient.markers.size() == count && active.get(field("replyReadSync")) == null);
            });
            if (done.get()) return;
            Thread.sleep(25);
        }
        fail("Read markers did not settle: " + readClient.markers);
    }

    public void testReplyReadDoesNotBlockSubmittingAChatCommand() throws Exception {
        useReadClient(new ReplyReadApi()); readClient.commands = client;
        ui(() -> invoke("syncReplyRead", readMarker(100)));
        assertTrue(readClient.entered.await(2, TimeUnit.SECONDS));
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        send(); awaitResult();
        ui(() -> assertEquals("accepted", ((JSONObject) field("outgoingMessage")).getString("delivery")));
        assertEquals(1, readClient.release.getCount());
        readClient.release.countDown(); awaitReads(1);
    }

    public void testReplyReadFailureDoesNotHideAnUnconfirmedSend() throws Exception {
        useReadClient(new ReplyReadApi()); readClient.commands = client;
        readClient.failure = new java.net.SocketTimeoutException("fixture read timeout");
        ui(() -> invoke("syncReplyRead", readMarker(100)));
        assertTrue(readClient.entered.await(2, TimeUnit.SECONDS));
        client.failure = new java.net.SocketTimeoutException("fixture send timeout");
        send(); awaitResult();
        var notice = new java.util.concurrent.atomic.AtomicReference<String>();
        ui(() -> notice.set(((TextView) field("status")).getText().toString()));
        readClient.release.countDown(); awaitReads(1);
        ui(() -> {
            assertEquals(notice.get(), ((TextView) field("status")).getText().toString());
            assertTrue(((JSONObject) field("credentials")).has("pendingCommand"));
        });
    }

    public void testReplyReadCoalescesSnapshotsAndSuppressesAlreadyConfirmedMarkers() throws Exception {
        useReadClient(new ReplyReadApi());
        ui(() -> invoke("syncReplyRead", readMarker(100)));
        assertTrue(readClient.entered.await(2, TimeUnit.SECONDS));
        ui(() -> {
            for (int i = 0; i < 8; i++) invoke("syncReplyRead", readMarker(100));
            invoke("syncReplyRead", readMarker(200)); invoke("syncReplyRead", readMarker(300));
        });
        assertEquals(java.util.List.of(100L), readClient.markers);
        readClient.release.countDown(); awaitReads(2);
        assertEquals(java.util.List.of(100L, 300L), readClient.markers);
        ui(() -> invoke("syncReplyRead", readMarker(300))); awaitReads(2);
    }

    public void testReplyReadFailureIsVisibleAndReconnectRetriesTheSameMarker() throws Exception {
        useReadClient(new ReplyReadApi()); readClient.failure = new java.net.SocketTimeoutException("fixture read timeout");
        readClient.release.countDown();
        ui(() -> invoke("syncReplyRead", readMarker(100))); awaitReads(1);
        ui(() -> {
            assertTrue(((TextView) field("status")).getText().toString().contains("fixture read timeout"));
            assertTrue((boolean) field("connected"));
            for (int i = 0; i < 8; i++) invoke("syncReplyRead", readMarker(100));
        });
        awaitReads(1);
        ui(() -> invoke("stopNetwork"));
        useReadClient(new ReplyReadApi()); readClient.release.countDown();
        ui(() -> { field("connected", true); invoke("syncReplyRead", readMarker(100)); }); awaitReads(1);
        assertEquals(java.util.List.of(100L), readClient.markers);
        ui(() -> assertFalse(((TextView) field("status")).getText().toString().contains("fixture read timeout")));
    }

    public void testReplyReadUsesTheServerMarkerAndReportsPermissionErrors() throws Exception {
        useReadClient(new ReplyReadApi()); readClient.acknowledgement = 50; readClient.release.countDown();
        ui(() -> invoke("syncReplyRead", readMarker(100))); awaitReads(1);
        ui(() -> {
            ((RemoteReadSync) field("replyReadSync")).retry(); invoke("syncReplyRead", readMarker(100));
        }); awaitReads(2);
        assertEquals(java.util.List.of(100L, 100L), readClient.markers);
        readClient.failure = new RemoteApi.Failure(403, "fixture read denied");
        ui(() -> invoke("syncReplyRead", readMarker(200))); awaitReads(3);
        ui(() -> {
            assertTrue(((TextView) field("status")).getText().toString().contains("403"));
            assertTrue((boolean) field("connected")); assertTrue((boolean) field("controlAllowed"));
        });
    }

    public void testReplyReadOldAcknowledgementCannotConfirmAnotherComputer() throws Exception {
        ReplyReadApi old = new ReplyReadApi(); old.acknowledgement = 1000; useReadClient(old);
        ui(() -> invoke("syncReplyRead", readMarker(100)));
        assertTrue(old.entered.await(2, TimeUnit.SECONDS));
        useReadClient(new ReplyReadApi());
        ui(() -> {
            field("credentials", new JSONObject().put("address", "http://100.64.0.2:43128").put("token", "b".repeat(43)));
            invoke("syncReplyRead", readMarker(100));
        });
        old.release.countDown(); readClient.release.countDown(); awaitReads(1);
        ui(() -> invoke("syncReplyRead", readMarker(200))); awaitReads(2);
        assertEquals(java.util.List.of(100L, 200L), readClient.markers);
    }

    public void testImmediateFeedbackAndSnapshotBeforeAcknowledgement() throws Exception {
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        send();
        ui(() -> { invoke("applySnapshot", snapshot()); assertEquals(1, countText((View) field("messages"), "instant message")); });
        awaitResult();
        ui(() -> {
            assertEquals(1, countText((View) field("messages"), "instant message"));
            assertNull(field("outgoingMessage"));
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
        });
    }

    public void testAcknowledgementBeforeSnapshot() throws Exception {
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        send(); awaitResult();
        ui(() -> {
            assertEquals("accepted", ((JSONObject) field("outgoingMessage")).getString("delivery"));
            assertEquals(1, countText((View) field("messages"), "instant message"));
            invoke("applySnapshot", snapshot());
            assertEquals(1, countText((View) field("messages"), "instant message"));
            assertNull(field("outgoingMessage"));
        });
    }

    public void testTimeoutKeepsSameRequestAndPendingBubble() throws Exception {
        client.failure = new java.net.SocketTimeoutException("fixture timeout");
        send(); awaitResult();
        ui(() -> {
            assertEquals("unconfirmed", ((JSONObject) field("outgoingMessage")).getString("delivery"));
            assertEquals(payload().getString("requestId"), ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload").getString("requestId"));
            assertEquals(1, countText((View) field("messages"), "instant message"));
            assertFalse(((View) field("sendButton")).isEnabled());
        });
    }

    public void testRejectedSendRestoresDraftAndImage() throws Exception {
        client.result = new JSONObject().put("ok", false).put("error", "rejected");
        ui(() -> {
            ((EditText) field("composer")).setText("instant message");
            invoke("submitCommand", payload().put("image", "fixture-image"));
        });
        awaitResult();
        ui(() -> {
            assertEquals("failed", ((JSONObject) field("outgoingMessage")).getString("delivery"));
            assertEquals("instant message", ((EditText) field("composer")).getText().toString());
            assertEquals(java.util.List.of("fixture-image"), field("selectedImages"));
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
        });
    }

    public void testUnsentDraftSurvivesReturningToTheListAndReopeningTheConversation() throws Exception {
        ui(() -> ((EditText) field("composer")).setText("unsent remote draft"));
        ui(() -> {
            field("foreground", false);
            invoke("onBackPressed");
        });
        assertEquals("unsent remote draft", new ComputerStore(encrypted).load().getJSONObject("drafts").getString(ID));
        ui(() -> {
            field("foreground", true);
            field("conversationId", ID); field("conversationTitle", "Remote session"); invoke("detailScreen");
        });
        ui(() -> assertEquals("unsent remote draft", ((EditText) field("composer")).getText().toString()));
    }

    public void testAcceptedSendClearsTheSavedDraft() throws Exception {
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        ui(() -> {
            ((EditText) field("composer")).setText("instant message");
            invoke("persistDraft");
        });
        assertEquals("instant message", new ComputerStore(encrypted).load().getJSONObject("drafts").getString(ID));
        send(); awaitResult();
        JSONObject drafts = new ComputerStore(encrypted).load().optJSONObject("drafts");
        assertTrue(drafts == null || !drafts.has(ID));
    }

    private TextView messageBody(View view, String value) {
        if (view instanceof TextView && ((TextView) view).getText().toString().equals(value) && view.hasOnClickListeners()) return (TextView) view;
        if (view instanceof ViewGroup) for (int index = 0; index < ((ViewGroup) view).getChildCount(); index++) {
            TextView found = messageBody(((ViewGroup) view).getChildAt(index), value);
            if (found != null) return found;
        }
        return null;
    }

    public void testTappingSentMessageBodyStartsEditingThatMessage() throws Exception {
        ui(() -> {
            invoke("applySnapshot", snapshot());
            TextView body = messageBody((View) field("messages"), "instant message");
            assertNotNull("the message text itself must accept the tap", body);
            assertTrue(body.performClick());
            assertEquals("instant message", ((EditText) field("composer")).getText().toString());
            assertEquals(11L, ((Long) field("editingSeq")).longValue());
            String status = ((TextView) field("status")).getText().toString().toLowerCase(java.util.Locale.ROOT);
            assertTrue(status.contains("编辑") || status.contains("editing"));
        });
    }

    public void testUnfinishedEditKeepsItsTargetAndClearsAfterAcceptance() throws Exception {
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        ui(() -> {
            invoke("applySnapshot", snapshot());
            messageBody((View) field("messages"), "instant message").performClick();
            field("foreground", false);
            invoke("onBackPressed");
        });
        assertEquals(11L, new ComputerStore(encrypted).load().getJSONObject("draftEdits").getLong(ID));
        ui(() -> {
            field("foreground", true);
            field("conversationId", ID); field("conversationTitle", "Remote session"); invoke("detailScreen");
        });
        ui(() -> {
            assertEquals("instant message", ((EditText) field("composer")).getText().toString());
            assertEquals(11L, ((Long) field("editingSeq")).longValue());
            invoke("applySnapshot", snapshot());
            var send = MainActivity.class.getDeclaredMethod("sendMessage", String.class); send.setAccessible(true); send.invoke(activity, "");
            JSONObject payload = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("resend", payload.getString("action"));
            assertEquals(11L, payload.getLong("editSeq"));
        });
        awaitResult();
        ui(() -> {
            JSONObject stored = new ComputerStore(encrypted).load();
            JSONObject drafts = stored.optJSONObject("drafts");
            assertTrue(drafts == null || !drafts.has(ID));
            JSONObject edits = stored.optJSONObject("draftEdits");
            assertTrue(edits == null || !edits.has(ID));
        });
    }

    public void testRejectedEditRestoresTheDraftAsAnEdit() throws Exception {
        client.result = new JSONObject().put("ok", false).put("error", "rejected");
        ui(() -> {
            invoke("applySnapshot", snapshot());
            messageBody((View) field("messages"), "instant message").performClick();
            var send = MainActivity.class.getDeclaredMethod("sendMessage", String.class); send.setAccessible(true); send.invoke(activity, "");
        });
        awaitResult();
        ui(() -> {
            assertEquals("instant message", ((EditText) field("composer")).getText().toString());
            assertEquals(11L, ((Long) field("editingSeq")).longValue());
        });
        assertEquals(11L, new ComputerStore(encrypted).load().getJSONObject("draftEdits").getLong(ID));
    }

    public void testClearingEditAndReopeningStillResendsTheOriginalMessage() throws Exception {
        client.result = new JSONObject().put("ok", true).put("userSeq", 12);
        ui(() -> {
            invoke("applySnapshot", snapshot());
            messageBody((View) field("messages"), "instant message").performClick();
            ((EditText) field("composer")).setText("");
            assertEquals(11L, field("editingSeq"));
            assertFalse(((View) field("sendButton")).isEnabled());
            field("foreground", false);
            invoke("onBackPressed");
        });
        assertEquals(11L, new ComputerStore(encrypted).load().getJSONObject("draftEdits").getLong(ID));
        ui(() -> {
            field("foreground", true);
            field("conversationId", ID); invoke("detailScreen");
            invoke("applySnapshot", snapshot());
            assertEquals(11L, field("editingSeq"));
            ((EditText) field("composer")).setText("Replacement message");
            var send = MainActivity.class.getDeclaredMethod("sendMessage", String.class);
            send.setAccessible(true); send.invoke(activity, "");
            JSONObject payload = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertEquals("resend", payload.getString("action"));
            assertEquals(11L, payload.getLong("editSeq"));
            assertEquals("Replacement message", payload.getString("prompt"));
        });
        awaitResult();
    }

    public void testCachedBubblesFollowLatestUserAfterNewMessageAndHistoryReplacement() throws Exception {
        ui(() -> {
            invoke("applySnapshot", snapshot());
            JSONObject newer = snapshot().put("cursor", 2);
            newer.getJSONObject("conversation").put("seq", 12);
            newer.getJSONArray("messages").put(new JSONObject().put("seq", 12).put("role", "user").put("text", "New question"));
            invoke("applySnapshot", newer);
            assertEquals(1, countText((View) field("messages"), "instant message"));
            assertNull(messageBody((View) field("messages"), "instant message"));
            assertTrue(messageBody((View) field("messages"), "New question").performClick());
            assertEquals(12L, field("editingSeq"));
            invoke("cancelEdit");
            invoke("applySnapshot", snapshot().put("cursor", 3));
            assertTrue(messageBody((View) field("messages"), "instant message").performClick());
            assertEquals(11L, field("editingSeq"));
        });
    }

    public void testResendReplacesTheEditedBubbleBeforeTheComputerSnapshotArrives() throws Exception {
        client.result = new JSONObject().put("ok", true).put("state", "accepted");
        ui(() -> {
            invoke("applySnapshot", snapshot());
            JSONObject edited = snapshot().put("cursor", 2);
            edited.getJSONObject("conversation").put("seq", 12);
            edited.getJSONArray("messages").put(new JSONObject().put("seq", 12).put("role", "assistant").put("text", "Old reply"));
            invoke("applySnapshot", edited);
            messageBody((View) field("messages"), "instant message").performClick();
            ((EditText) field("composer")).setText("Replacement message");
            var send = MainActivity.class.getDeclaredMethod("sendMessage", String.class);
            send.setAccessible(true); send.invoke(activity, "visible");
            View messages = (View) field("messages");
            assertEquals(0, countText(messages, "instant message"));
            assertEquals(0, countText(messages, "Old reply"));
            assertEquals(1, countText(messages, "Replacement message"));
        });
        client.release.countDown();
    }

    public void testMessageCannotBeEditedWhileReplyingOrReadOnly() throws Exception {
        ui(() -> {
            invoke("applySnapshot", snapshot());
            field("lastLive", new JSONObject().put("runId", 1));
            messageBody((View) field("messages"), "instant message").performClick();
            assertEquals(-1L, field("editingSeq"));
            field("lastLive", null); field("controlAllowed", false);
            messageBody((View) field("messages"), "instant message").performClick();
            assertEquals(-1L, field("editingSeq"));
        });
    }

    @SuppressWarnings("unchecked")
    public void testMultipleImageTrayRemovesOnlySelectedImageAndHidesWhenEmpty() throws Exception {
        ui(() -> {
            java.util.ArrayList<String> images = (java.util.ArrayList<String>) field("selectedImages");
            images.addAll(java.util.List.of("aaaa", "bbbb", "cccc"));
            field("imageConversation", ID); field("imageComputer", "http://100.64.0.1:43128");
            invoke("renderImage"); invoke("updateControls");
            ViewGroup tray = (ViewGroup) field("imageTray");
            View strip = (View) field("imageStrip");
            assertEquals(3, tray.getChildCount()); assertEquals(View.VISIBLE, strip.getVisibility());
            assertTrue(((View) field("sendButton")).isEnabled());
            ((ViewGroup) tray.getChildAt(1)).getChildAt(1).performClick();
            assertEquals(java.util.List.of("aaaa", "cccc"), images);
            assertEquals(2, tray.getChildCount());
            ((ViewGroup) tray.getChildAt(0)).getChildAt(1).performClick();
            ((ViewGroup) tray.getChildAt(0)).getChildAt(1).performClick();
            assertTrue(images.isEmpty()); assertEquals(View.GONE, strip.getVisibility());
            assertFalse(((View) field("sendButton")).isEnabled());
        });
    }

    public void testAttachmentReadIsScopedToItsConversation() throws Exception {
        ui(() -> {
            AttachmentReadStatus reads = (AttachmentReadStatus) field("attachmentReads");
            String original = ((JSONObject) field("credentials")).getString("address") + "\n" + ID;
            reads.begin(original, 10);
            reads.progress(original, 1, 10);

            // The original chat still shows progress but another conversation
            // must not inherit its disabled composer.
            field("conversationId", "other-conversation");
            field("imageConversation", "other-conversation");
            field("imageComputer", "http://100.64.0.1:43128");
            ((EditText) field("composer")).setText("Send elsewhere");
            invoke("renderImage"); invoke("updateControls");
            assertTrue(((View) field("sendButton")).isEnabled());
            assertTrue(((EditText) field("composer")).isEnabled());

            // The original conversation's progress is preserved separately.
            assertEquals("正在读取附件 1/10…", reads.label(original, true));
            reads.finish(original);
        });
    }

    public void testGalleryMultipleSelectionAppendsAndCameraKeepsExistingImages() throws Exception {
        java.io.File directory = new java.io.File(activity.getCacheDir(), "camera");
        assertTrue(directory.isDirectory() || directory.mkdirs());
        java.io.File photo = java.io.File.createTempFile("attachment-test-", ".jpg", directory);
        android.graphics.Bitmap bitmap = android.graphics.Bitmap.createBitmap(160, 160, android.graphics.Bitmap.Config.ARGB_8888);
        bitmap.eraseColor(0xff75a9dd);
        try (var output = new java.io.FileOutputStream(photo)) { bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 90, output); }
        finally { bitmap.recycle(); }
        android.net.Uri uri = CameraFileProvider.uri(activity, photo);
        try {
            ui(() -> {
                field("canMultiImage", true); field("canImage", true);
                field("imageConversation", ID); field("imageComputer", "http://100.64.0.1:43128");
                android.content.ClipData clips = android.content.ClipData.newRawUri("images", uri);
                clips.addItem(new android.content.ClipData.Item(uri));
                Intent result = new Intent(); result.setClipData(clips);
                activity.onActivityResult(42, android.app.Activity.RESULT_OK, result);
                assertFalse(((View) field("sendButton")).isEnabled());
            });
            awaitImages(2);
            ui(() -> activity.onActivityResult(42, android.app.Activity.RESULT_OK, new Intent().setData(uri)));
            awaitImages(3);
            ui(() -> {
                field("cameraImageUri", uri); field("cameraImageFile", photo);
                activity.onActivityResult(43, android.app.Activity.RESULT_OK, null);
            });
            awaitImages(4);
            getInstrumentation().waitForIdleSync();
            android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
            assertNotNull(screenshot);
            try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalFilesDir(null), "multi-image-composer.png"))) {
                screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
            } finally { screenshot.recycle(); }
            ui(() -> {
                assertTrue(((View) field("sendButton")).isEnabled());
                field("conversationId", "other-conversation"); invoke("renderImage");
                assertTrue(((java.util.List<?>) field("selectedImages")).isEmpty());
                assertEquals(View.GONE, ((View) field("imageStrip")).getVisibility());
            });
        } finally { photo.delete(); }
    }

    private void awaitImages(int count) throws Exception {
        long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
        boolean[] ready = {false};
        while (!ready[0] && android.os.SystemClock.elapsedRealtime() < deadline) {
            getInstrumentation().waitForIdleSync();
            ui(() -> {
                int size = ((java.util.List<?>) field("selectedImages")).size();
                boolean active = ((AttachmentReadStatus) field("attachmentReads"))
                    .active((String) field("conversationId"));
                ready[0] = size == count && !active;
            });
            if (!ready[0]) Thread.sleep(20);
        }
        ui(() -> {
            assertFalse(((AttachmentReadStatus) field("attachmentReads")).active((String) field("conversationId")));
            assertEquals(count, ((java.util.List<?>) field("selectedImages")).size());
            assertEquals(count, ((ViewGroup) field("imageTray")).getChildCount());
        });
    }

    @SuppressWarnings("unchecked")
    public void testMultiImageSendClearsTrayAndRestoresEntireRejectedBatch() throws Exception {
        client.result = new JSONObject().put("ok", false).put("error", "rejected");
        ui(() -> {
            java.util.ArrayList<String> images = (java.util.ArrayList<String>) field("selectedImages");
            images.addAll(java.util.List.of("aaaa", "bbbb"));
            field("canMultiImage", true);
            field("imageConversation", ID); field("imageComputer", "http://100.64.0.1:43128");
            invoke("renderImage");
            ((EditText) field("composer")).setText("instant message");
            var send = MainActivity.class.getDeclaredMethod("sendMessage", String.class); send.setAccessible(true); send.invoke(activity, "");
            JSONObject payload = ((JSONObject) field("credentials")).getJSONObject("pendingCommand").getJSONObject("payload");
            assertFalse(payload.has("image")); assertEquals(2, payload.getJSONArray("images").length());
            assertTrue(images.isEmpty()); assertEquals(View.GONE, ((View) field("imageStrip")).getVisibility());
        });
        awaitResult();
        ui(() -> {
            assertEquals(java.util.List.of("aaaa", "bbbb"), field("selectedImages"));
            assertEquals("instant message", ((EditText) field("composer")).getText().toString());
            assertEquals(2, ((ViewGroup) field("imageTray")).getChildCount());
        });
    }

    public void testPendingConfirmationDeadlineAndRestoreAfterNavigation() throws Exception {
        client.result = new JSONObject().put("state", "pending");
        send();
        ui(() -> field("commandCheckDeadline", android.os.SystemClock.elapsedRealtime() - 1));
        awaitResult();
        ui(() -> {
            assertEquals("unconfirmed", ((JSONObject) field("outgoingMessage")).getString("delivery"));
            assertTrue(((JSONObject) field("credentials")).has("pendingCommand"));
            invoke("detailScreen");
            assertEquals(1, countText((View) field("messages"), "instant message"));
            assertEquals("unconfirmed", ((JSONObject) field("outgoingMessage")).getString("delivery"));
        });
    }

    public void testSnapshotMatchingAnUnconfirmedSendClearsThePendingRecord() throws Exception {
        client.failure = new java.net.SocketTimeoutException("fixture timeout");
        send();
        ui(() -> field("commandCheckDeadline", android.os.SystemClock.elapsedRealtime() - 1));
        awaitResult();
        ui(() -> {
            assertEquals("unconfirmed", ((JSONObject) field("outgoingMessage")).getString("delivery"));
            invoke("applySnapshot", snapshot());
            assertNull(field("outgoingMessage"));
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
            assertNull(((View) field("messages")).findViewWithTag("outgoingRetry"));
        });
    }

    public void testUnconfirmedSendRetryRemainsAvailableWhileOffline() throws Exception {
        client.failure = new java.net.SocketTimeoutException("fixture timeout");
        send();
        ui(() -> field("commandCheckDeadline", android.os.SystemClock.elapsedRealtime() - 1));
        awaitResult();
        ui(() -> {
            JSONObject saved = (JSONObject) field("credentials");
            saved.getJSONObject("pendingCommand").remove("uncertain");
            field("connected", false);
            invoke("updateControls");
            View retry = ((View) field("messages")).findViewWithTag("outgoingRetry");
            assertNotNull(retry);
            assertTrue(retry.isEnabled());
        });
    }

    public void testUnknownOutcomeRetainsRequest() throws Exception {
        client.result = new JSONObject().put("state", "unknown");
        send(); awaitResult();
        ui(() -> {
            assertEquals("unconfirmed", ((JSONObject) field("outgoingMessage")).getString("delivery"));
            assertTrue(((JSONObject) field("credentials")).has("pendingCommand"));
            assertEquals("", ((EditText) field("composer")).getText().toString());
        });
    }

    public void testDeletedConversationRetainsUncertainRequestUntilExplicitResolution() throws Exception {
        client.failure = new java.net.SocketTimeoutException("fixture timeout");
        send(); awaitResult();
        ui(() -> {
            // Unavailability is not evidence that the operation never executed.
            var failure = MainActivity.class.getDeclaredMethod("showFailure", Exception.class, boolean.class);
            failure.setAccessible(true); failure.invoke(activity, new RemoteApi.Failure(404, "Conversation not found"), true);
            assertTrue(((JSONObject) field("credentials")).has("pendingCommand"));
            assertNotNull(field("outgoingMessage"));
            assertEquals("", ((EditText) field("composer")).getText().toString());
            String status = ((TextView) activity.getWindow().getDecorView().findViewWithTag("connectionStatus")).getText().toString();
            assertTrue(status.contains("会话不可用") || status.contains("Conversation unavailable"));
        });
    }

    public void testUnavailableOtherConversationKeepsTheQueuedRequest() throws Exception {
        client.failure = new java.net.SocketTimeoutException("fixture timeout");
        send(); awaitResult();
        ui(() -> {
            // A 404 for a different conversation must not discard another
            // conversation's unconfirmed request.
            field("conversationId", "87654321-4321-4321-4321-cba987654321");
            var failure = MainActivity.class.getDeclaredMethod("showFailure", Exception.class, boolean.class);
            failure.setAccessible(true); failure.invoke(activity, new RemoteApi.Failure(404, "Conversation not found"), true);
            assertTrue(((JSONObject) field("credentials")).has("pendingCommand"));
        });
    }

    public void testPreparingAutomaticallyChecksSameRequest() throws Exception {
        client.pendingFirst = true;
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        send(); awaitResult();
        assertTrue(client.retried.await(5, TimeUnit.SECONDS));
        ((ExecutorService) field("commandWorker")).submit(() -> {}).get(3, TimeUnit.SECONDS);
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
            assertEquals("accepted", ((JSONObject) field("outgoingMessage")).getString("delivery"));
        });
    }

    public void testAutomaticCheckDoesNotExtendConfirmationDeadline() throws Exception {
        client.pendingFirst = true;
        client.result = new JSONObject().put("state", "pending");
        send(); awaitResult();
        long[] armed = new long[1];
        ui(() -> armed[0] = (long) field("commandCheckDeadline"));
        assertTrue(armed[0] > android.os.SystemClock.elapsedRealtime());
        // The automatic follow-up check must reuse the window opened by the user
        // action; extending it on every poll kept the wait spinning forever.
        assertTrue(client.retried.await(5, TimeUnit.SECONDS));
        awaitResult();
        ui(() -> {
            assertEquals(armed[0], (long) field("commandCheckDeadline"));
            assertEquals("preparing", ((JSONObject) field("outgoingMessage")).getString("delivery"));
        });
    }

    public void testLateAcknowledgementDoesNotChangeAnotherScreen() throws Exception {
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        send();
        ui(() -> invoke("listScreen"));
        awaitResult();
        ui(() -> {
            assertEquals("list", field("screen"));
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
            assertEquals(0, countText((View) field("content"), "instant message"));
        });
    }

    public void testPendingSendContinuesCheckingAfterReturningToTheList() throws Exception {
        client.pendingFirst = true;
        client.result = new JSONObject().put("ok", true).put("userSeq", 11);
        ui(() -> field("canCommandReceipts", true));
        send();
        awaitResult();
        ui(() -> invoke("listScreen"));
        assertTrue("The background command check did not run", client.retried.await(5, TimeUnit.SECONDS));
        long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
        while (android.os.SystemClock.elapsedRealtime() < deadline) {
            var pending = new java.util.concurrent.atomic.AtomicBoolean();
            ui(() -> pending.set(((JSONObject) field("credentials")).has("pendingCommand")));
            if (!pending.get()) break;
            getInstrumentation().waitForIdleSync(); Thread.sleep(20);
        }
        ui(() -> {
            assertEquals("list", field("screen"));
            assertFalse(((JSONObject) field("credentials")).has("pendingCommand"));
        });
    }

    public void testCachedListDisplaysBeforeNetworkAndIsScopedToCredential() throws Exception {
        ui(() -> {
            JSONObject credential = (JSONObject) field("credentials");
            cache.put(credential, new JSONArray().put(new JSONObject().put("id", ID).put("title", "Cached conversation")), -1, new JSONArray(), true);
            invoke("listScreen");
            assertNotNull(((View) field("content")).findViewWithTag("conversation:" + ID));
            assertFalse((Boolean) field("canCreate"));
            var failure = MainActivity.class.getDeclaredMethod("showFailure", Exception.class, boolean.class);
            failure.setAccessible(true); failure.invoke(activity, new java.net.SocketTimeoutException(), true);
            assertNotNull(((View) field("content")).findViewWithTag("conversation:" + ID));
            var apply = MainActivity.class.getDeclaredMethod("applyConversationPage", JSONObject.class, boolean.class);
            apply.setAccessible(true);
            apply.invoke(activity, new JSONObject().put("conversations", new JSONArray().put(new JSONObject().put("id", ID).put("title", "Fresh conversation"))), false);
            invoke("cacheConversations");
            invoke("listScreen");
            assertEquals(1, countText((View) field("content"), "Fresh conversation"));
            assertEquals(0, countText((View) field("content"), "Cached conversation"));
            field("credentials", new JSONObject(credential.toString()).put("token", "b".repeat(43)));
            invoke("listScreen");
            assertNull(((View) field("content")).findViewWithTag("conversation:" + ID));
        });
    }

    public void testCachePersistsAndRemoves() throws Exception {
        JSONObject credential = new JSONObject().put("address", "computer").put("token", "token");
        cache.put(credential, new JSONArray().put(new JSONObject().put("id", ID)), -1, new JSONArray(), true);
        cache.close();
        var writer = RemoteListCache.class.getDeclaredField("writer"); writer.setAccessible(true);
        assertTrue(((ExecutorService) writer.get(cache)).awaitTermination(5, TimeUnit.SECONDS));
        cache = new RemoteListCache(cacheStorage);
        assertEquals(ID, cache.get(credential).getJSONArray("conversations").getJSONObject(0).getString("id"));
        assertNull(cache.get(new JSONObject(credential.toString()).put("token", "another-token")));
        cache.remove(credential); assertNull(cache.get(credential));
        ui(() -> field("listCache", cache));
    }

    private JSONObject historySnapshot(long sequence, Long before) throws Exception {
        return new JSONObject().put("instanceId", "server").put("cursor", 10).put("permission", "control")
            .put("conversation", new JSONObject().put("id", ID).put("seq", 10))
            .put("messages", new JSONArray().put(new JSONObject().put("seq", sequence).put("role", "assistant").put("text", "History " + sequence)))
            .put("nextBefore", before == null ? JSONObject.NULL : before);
    }

    private boolean refreshing() throws Exception {
        var member = RefreshScrollView.class.getDeclaredField("refreshing"); member.setAccessible(true);
        return member.getBoolean(field("scroll"));
    }

    private void awaitOlder() throws Exception {
        client.release.countDown();
        long deadline = android.os.SystemClock.uptimeMillis() + 5000;
        boolean[] loading = {true};
        while (loading[0] && android.os.SystemClock.uptimeMillis() < deadline) {
            ui(() -> loading[0] = (Boolean) field("olderLoading"));
            if (loading[0]) android.os.SystemClock.sleep(20);
        }
        assertFalse(loading[0]);
        getInstrumentation().waitForIdleSync();
    }

    public void testPullLoadsOlderWithSpinnerAndDisablesAtEnd() throws Exception {
        client.result = historySnapshot(1, null);
        ui(() -> {
            invoke("applySnapshot", historySnapshot(10, 10L));
            RefreshScrollView scroll = (RefreshScrollView) field("scroll");
            assertTrue(scroll.performAccessibilityAction(android.R.id.button1, null));
            assertTrue((Boolean) field("olderLoading")); assertTrue(refreshing());
            assertFalse(((View) field("older")).isEnabled());
            invoke("applySnapshot", historySnapshot(10, 10L));
            assertFalse(((View) field("older")).isEnabled());
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS));
        awaitOlder();
        ui(() -> {
            assertFalse(refreshing());
            assertNull(field("nextBefore"));
            assertEquals(View.GONE, ((View) field("older")).getVisibility());
            assertEquals(1, countText((View) field("messages"), "History 1"));
            assertEquals(1, countText((View) field("messages"), "History 10"));
        });
    }

    public void testOlderFailureStopsSpinnerAndAllowsRetry() throws Exception {
        client.failure = new java.net.SocketTimeoutException();
        ui(() -> {
            invoke("applySnapshot", historySnapshot(10, 10L));
            ((View) field("older")).performClick();
            assertTrue(refreshing());
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS));
        awaitOlder();
        ui(() -> {
            assertFalse(refreshing());
            assertTrue(((View) field("older")).isEnabled());
            assertEquals(10L, field("nextBefore"));
            assertEquals(1, countText((View) field("messages"), "History 10"));
        });
    }

    public void testToolOnlyPageContinuesToVisibleMessagesAndReportsTheActualCount() throws Exception {
        JSONObject tool = historySnapshot(9, 9L);
        tool.getJSONArray("messages").getJSONObject(0).put("role", "tool").put("text", "")
            .put("process", new JSONArray().put(new JSONObject().put("type", "tool").put("text", "Older tool output")));
        client.historyPages.put(10L, tool);
        client.historyPages.put(9L, historySnapshot(8, null));
        ui(() -> {
            field("chinese", false); invoke("applySnapshot", historySnapshot(10, 10L));
            ((View) field("older")).performClick();
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS)); awaitOlder();
        ui(() -> {
            assertEquals(java.util.List.of("/v1/conversations/" + ID + "?before=10", "/v1/conversations/" + ID + "?before=9"), client.historyPaths);
            assertEquals(1, countText((View) field("messages"), "History 8"));
            assertEquals(1, countText((View) field("messages"), "History 10"));
            assertTrue(((TextView) field("status")).getText().toString().contains("Added 1 earlier message."));
            assertFalse(refreshing()); assertNull(field("nextBefore"));
        });
    }

    private JSONObject fullHistory(int count, Long before) throws Exception {
        JSONObject snapshot = historySnapshot(1000, before); JSONArray rows = new JSONArray();
        for (long seq = 1001 - count; seq <= 1000; seq++) rows.put(new JSONObject().put("seq", seq)
            .put("role", seq == 1000 ? "assistant" : "tool").put("text", seq == 1000 ? "Current message" : ""));
        return snapshot.put("messages", rows);
    }

    public void testOlderPageMovesTheWindowBackInsteadOfDiscardingTheRequestedMessages() throws Exception {
        JSONArray rows = new JSONArray();
        for (long seq = 371; seq <= 410; seq++) rows.put(new JSONObject().put("seq", seq).put("role", "assistant").put("text", "Earlier " + seq));
        client.result = historySnapshot(410, 371L).put("messages", rows);
        ui(() -> {
            field("chinese", false); invoke("applySnapshot", fullHistory(590, 411L));
            ((View) field("older")).performClick();
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS)); awaitOlder();
        ui(() -> {
            java.util.TreeMap<?, ?> history = (java.util.TreeMap<?, ?>) field("history");
            assertEquals(600, history.size()); assertEquals(371L, history.firstKey()); assertEquals(970L, history.lastKey());
            assertEquals(1, countText((View) field("messages"), "Earlier 371"));
            assertEquals(1, countText((View) field("messages"), "Earlier 410"));
            String notice = ((TextView) field("status")).getText().toString();
            assertTrue(notice.contains("Added 40 earlier messages"));
            assertTrue((Boolean) field("historyDetached")); assertEquals(371L, field("nextBefore"));
            assertEquals(View.VISIBLE, ((View) field("older")).getVisibility());
            assertTrue(((View) field("older")).isEnabled());
            assertNull(activity.getWindow().getDecorView().findViewWithTag("remoteLatestMessages"));
        });
    }

    public void testAFullHistoryWindowCanContinueLoadingOlderPages() throws Exception {
        client.result = historySnapshot(400, 400L);
        ui(() -> {
            field("chinese", false); invoke("applySnapshot", fullHistory(600, 401L));
            invoke("loadOlder");
            assertTrue((Boolean) field("olderLoading")); assertTrue(refreshing());
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS)); awaitOlder();
        client.result = historySnapshot(399, 399L);
        ui(() -> ((View) field("older")).performClick()); awaitOlder();
        ui(() -> {
            java.util.TreeMap<?, ?> history = (java.util.TreeMap<?, ?>) field("history");
            assertEquals(600, history.size()); assertEquals(399L, history.firstKey());
            assertEquals(998L, history.lastKey()); assertEquals(399L, field("nextBefore"));
            assertEquals(2, client.historyPaths.size()); assertFalse(refreshing());
            assertTrue(((View) field("older")).isEnabled());
        });
    }

    private void moveHistoryWindowBack() throws Exception {
        client.result = historySnapshot(400, 400L);
        ui(() -> { invoke("applySnapshot", fullHistory(600, 401L)); invoke("loadOlder"); });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS)); awaitOlder();
    }

    public void testLiveSnapshotsKeepTheOlderWindowWithoutAComposerJumpButton() throws Exception {
        moveHistoryWindowBack();
        JSONObject latest = historySnapshot(1001, 1001L).put("cursor", 11)
            .put("live", new JSONObject().put("text", "Current live reply"));
        latest.getJSONObject("conversation").put("seq", 1001);
        ui(() -> {
            invoke("applySnapshot", latest);
            java.util.TreeMap<?, ?> history = (java.util.TreeMap<?, ?>) field("history");
            assertEquals(400L, history.firstKey()); assertEquals(999L, history.lastKey());
            assertEquals(1001L, field("conversationSeq")); assertEquals(400L, field("nextBefore"));
            assertEquals(0, countText((View) field("messages"), "Current live reply"));
            assertEquals(0, countText((View) field("messages"), "History 1001"));
            assertNull(activity.getWindow().getDecorView().findViewWithTag("remoteLatestMessages"));
        });
    }

    public void testAHostRestartReplacesTheDetachedWindow() throws Exception {
        moveHistoryWindowBack();
        ui(() -> {
            invoke("applySnapshot", historySnapshot(2, null).put("instanceId", "new-server").put("cursor", 0));
            java.util.TreeMap<?, ?> history = (java.util.TreeMap<?, ?>) field("history");
            assertEquals(java.util.List.of(2L), new java.util.ArrayList<>(history.keySet()));
            assertFalse((Boolean) field("historyDetached")); assertNull(field("nextBefore"));
            assertNull(activity.getWindow().getDecorView().findViewWithTag("remoteLatestMessages"));
        });
    }

    public void testNonAdvancingOlderCursorShowsFailureAndLeavesTheRequestRetryable() throws Exception {
        client.result = historySnapshot(9, 10L);
        ui(() -> { invoke("applySnapshot", historySnapshot(10, 10L)); ((View) field("older")).performClick(); });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS)); awaitOlder();
        ui(() -> {
            assertFalse(refreshing()); assertEquals(10L, field("nextBefore"));
            assertTrue(((View) field("older")).isEnabled());
            assertEquals(0, countText((View) field("messages"), "History 9"));
            assertEquals(1, client.historyPaths.size());
        });
    }

    public void testPrependingHistoryKeepsVisibleMessagePosition() throws Exception {
        JSONObject initial = historySnapshot(10, 10L);
        initial.getJSONArray("messages").getJSONObject(0).put("text", "Current message\n\n".repeat(50));
        client.result = historySnapshot(1, null);
        client.result.getJSONArray("messages").getJSONObject(0).put("text", "Earlier message\n\n".repeat(40));
        ui(() -> invoke("applySnapshot", initial));
        getInstrumentation().waitForIdleSync();
        View[] anchor = {null}; int[] position = {0};
        ui(() -> {
            android.widget.ScrollView scroll = (android.widget.ScrollView) field("scroll");
            ViewGroup messages = (ViewGroup) field("messages");
            anchor[0] = messages.getChildAt(0);
            scroll.scrollTo(0, messages.getTop() + 100);
            position[0] = messages.getTop() + anchor[0].getTop() - scroll.getScrollY();
            invoke("loadOlder");
        });
        assertTrue(client.entered.await(2, TimeUnit.SECONDS));
        awaitOlder();
        android.os.SystemClock.sleep(350);
        ui(() -> {
            android.widget.ScrollView scroll = (android.widget.ScrollView) field("scroll");
            ViewGroup messages = (ViewGroup) field("messages");
            assertSame(messages, anchor[0].getParent());
            assertEquals(position[0], messages.getTop() + anchor[0].getTop() - scroll.getScrollY());
        });
    }

    public void testSelectedComputerCacheIncludesWorkspacesAndIndependentConversations() throws Exception {
        JSONObject computer = new JSONObject().put("address", "http://100.64.0.2:43128").put("token", "b".repeat(43));
        JSONObject info = new JSONObject().put("workspaces", new JSONArray().put(new JSONObject().put("id", "workspace").put("name", "Cached workspace")))
            .put("includeUnassigned", true);
        ui(() -> cache.put(computer, new JSONArray().put(new JSONObject().put("id", ID).put("title", "Cached independent")), 50,
            info.getJSONArray("workspaces"), true));
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            assertNull(cache.get((JSONObject) field("credentials")));
            JSONObject cached = cache.get(computer);
            assertEquals(50, cached.getInt("nextOffset"));
            assertTrue(cached.getBoolean("includeUnassigned"));
            assertEquals("workspace", cached.getJSONArray("workspaces").getJSONObject(0).getString("id"));
            field("credentials", computer); invoke("listScreen");
            assertEquals(1, countText((View) field("content"), "Cached workspace"));
            assertEquals(1, countText((View) field("content"), "Cached independent"));
            assertFalse((Boolean) field("canCreate"));
        });
    }

    public void testStoppingNetworkRetainsTheExistingListCacheAndClearsPrefetch() throws Exception {
        ui(() -> {
            JSONObject computer = (JSONObject) field("credentials");
            cache.put(computer, new JSONArray().put(new JSONObject().put("id", ID)), -1, new JSONArray(), true);
            invoke("stopNetwork");
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            assertEquals(ID, cache.get((JSONObject) field("credentials")).getJSONArray("conversations").getJSONObject(0).getString("id"));
            var pending = RemotePrefetch.class.getDeclaredField("pending"); pending.setAccessible(true);
            assertTrue(((java.util.Map<?, ?>) pending.get(field("prefetch"))).isEmpty());
        });
    }
}
