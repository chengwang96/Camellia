package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * The A launch page carries the cat brand and the live stage for a paired
 * cold start. Home opens once the node is ready or when the user skips setup.
 */
public class StartupPageTest extends InstrumentationTestCase {
    private Activity activity;
    private static final String ADDRESS = "http://100.80.1.9:43127";

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        EmbeddedNetwork.initialize(context);
        new CredentialStore(context).clear();
        ComputerStore store = new ComputerStore(new CredentialStore(context));
        JSONObject computer = new JSONObject().put("address", ADDRESS).put("token", "a".repeat(43))
            .put("deviceId", "startup-qa").put("computerName", "HP");
        store.save(computer);
        RemoteListCache.workbench(context).remove(computer);
        RemoteListCache.get(context).remove(computer);
        activity = getInstrumentation().startActivitySync(new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    @Override protected void tearDown() throws Exception {
        if (activity != null) getInstrumentation().runOnMainSync(activity::finish);
        getInstrumentation().waitForIdleSync();
        new CredentialStore(getInstrumentation().getTargetContext()).clear();
        super.tearDown();
    }

    public void testStartupPageExplainsNetworkAndLeavesLocalChatAvailable() throws Exception {
        ui(() -> {
            field("startupGateActive", true);
            field("startupLaunchConsumed", false);
            field("homeNodeState", "");
            field("homeNodeFailed", false);
            invoke("openStartupGate");
            View root = activity.getWindow().getDecorView();
            View gate = root.findViewWithTag("startupGate");
            assertNotNull("A paired cold start must explain what the network is doing", gate);
            TextView count = gate.findViewWithTag("startupCount");
            assertNotNull(count);
            assertTrue("The count must show the active step: " + count.getText(),
                count.getText().toString().matches("[1-4]/4"));
            assertNotNull("The status headline must exist", gate.findViewWithTag("startupProgressCard"));
            assertNotNull("The centred launch column must exist", gate.findViewWithTag("startupBody"));
            assertNotNull(gate.findViewWithTag("startupSkip"));
            assertNotNull("The network checklist must exist", gate.findViewWithTag("startupSteps"));
            assertNotNull("The progress line and count must exist", gate.findViewWithTag("startupCount"));
            boolean chinese = (boolean) field("chinese");
            String[] steps = chinese ? new String[]{"准备网络组件", "连接内置网络", "连接电脑", "载入工作台"}
                : new String[]{"Prepare network", "Connect network", "Connect computer", "Load workbench"};
            for (String step : steps) assertNotNull(gate.findViewWithTag("startupStep:" + step));
            assertEquals("The launch page must use one page surface from edge to edge",
                Palette.of(activity).background, ((android.graphics.drawable.ColorDrawable) gate.getBackground()).getColor());
            capture("startup-gate");
        });
    }

    public void testSkipReplacesTheGateWithHome() throws Exception {
        ui(() -> {
            field("startupGateActive", true);
            field("startupLaunchConsumed", false);
            field("homeNodeState", "");
            field("homeNodeFailed", false);
            invoke("openStartupGate");
            View root = activity.getWindow().getDecorView();
            View skip = root.findViewWithTag("startupSkip");
            assertNotNull(skip);
            skip.performClick();
            android.os.SystemClock.sleep(450);
            assertNull(root.findViewWithTag("startupGate"));
            assertNotNull(root.findViewWithTag("localChatEntry"));
            assertNotNull(root.findViewWithTag("workbenchNav"));
        });
    }

    public void testReadyTransitionShowsACompleteMarkWithoutDimmingTheTitle() throws Exception {
        ui(() -> {
            field("startupGateActive", true);
            field("startupLaunchConsumed", false);
            field("homeNodeState", "");
            field("homeNodeFailed", false);
            invoke("openStartupGate");
            View root = activity.getWindow().getDecorView();
            startupGate().stage(StartupNotice.Stage.READY);
            View spinner = root.findViewWithTag("startupHeaderSpinner");
            View check = root.findViewWithTag("startupHeaderCheck");
            TextView title = root.findViewWithTag("startupTitle");
            android.os.SystemClock.sleep(450);
            assertEquals("The ready state must not keep spinning", View.GONE, spinner.getVisibility());
            assertEquals("The ready state needs a terminal mark", View.VISIBLE, check.getVisibility());
            assertEquals("The headline must not stay dimmed after the completion crossfade", 1f,
                title.getAlpha(), 0.01f);
            assertNotNull(root.findViewWithTag("startupSkip"));
        });
    }

    public void testNetworkReadyShowsTheComputerStepAndOpensHomeAfterTheWait() throws Exception {
        boolean embedded = EmbeddedNetwork.enabled();
        CountDownLatch opened = new CountDownLatch(1), release = new CountDownLatch(1);
        CountDownLatch completionDrawn = new CountDownLatch(1);
        try {
            EmbeddedNetwork.setEnabled(true).get(3, TimeUnit.SECONDS);
            ui(() -> {
                invoke("stopNetwork");
                blockWorkbench(opened, release);
                field("foreground", false);
                field("homeNodeState", "Running");
                field("homeNodeFailed", false);
                invoke("openStartupGate");
                field("foreground", true);
                StartupGate gate = startupGate();
                TextView count = gate.findViewWithTag("startupCount");
                invoke("updateStartupGate");
                assertSame("The check must have a chance to draw", gate, startupGate());
                gate.getViewTreeObserver().addOnDrawListener(() -> {
                    if ("3/4".contentEquals(count.getText())) completionDrawn.countDown();
                });
            });
            assertTrue("The computer step must draw while its page is pending", completionDrawn.await(3, TimeUnit.SECONDS));
            assertNotNull("A blocked computer must not close the launch page early", startupGate());
            assertTrue("Ready starts the independent subscription", opened.await(3, TimeUnit.SECONDS));
            awaitHome(15_000);
        } finally {
            release.countDown();
            EmbeddedNetwork.setEnabled(embedded).get(3, TimeUnit.SECONDS);
        }
    }

    public void testCachedColdStartShowsAnimationAndSyncsBehindIt() throws Exception {
        boolean embedded = EmbeddedNetwork.enabled();
        CountDownLatch opened = new CountDownLatch(1), release = new CountDownLatch(1);
        try {
            EmbeddedNetwork.setEnabled(true).get(3, TimeUnit.SECONDS);
            ui(() -> {
                invoke("stopNetwork");
                JSONObject computer = (JSONObject) field("credentials");
                RemoteListCache cache = (RemoteListCache) field("homeCache");
                cache.put(computer, new JSONArray().put(new JSONObject().put("id", "cached-startup")
                    .put("title", "Cached conversation")), -1, new JSONArray(), false);
                blockWorkbench(opened, release);
                field("startupLaunchConsumed", false);
                field("startupGateActive", false);
                invoke("homeScreen");
                assertNotNull("The cold-start animation must also open with a cache", startupGate());
                assertTrue("Sync starts before the gate dismisses", opened.await(2, TimeUnit.SECONDS));
            });
            awaitHome(5_000);
            ui(() -> {
                invoke("homeScreen");
                assertNull("Returning to Home must not replay the intro", startupGate());
            });
        } finally {
            release.countDown();
            EmbeddedNetwork.setEnabled(embedded).get(3, TimeUnit.SECONDS);
        }
    }

    public void testReadyStartupStillReachesHomeWhenTheHostStreamNeverSnapshots() throws Exception {
        boolean embedded = EmbeddedNetwork.enabled();
        CountDownLatch opened = new CountDownLatch(1), release = new CountDownLatch(1);
        try {
            EmbeddedNetwork.setEnabled(true).get(3, TimeUnit.SECONDS);
            ui(() -> {
                invoke("stopNetwork");
                blockWorkbench(opened, release);
                field("foreground", false);
                field("homeNodeState", "Running");
                field("homeNodeFailed", false);
                invoke("openStartupGate");
                field("foreground", true);
                invoke("updateStartupGate");
                startupGate().stage(StartupNotice.Stage.READY);
                android.os.SystemClock.sleep(50);
                invoke("updateStartupGate");
            });
            assertTrue("The ready host subscription must open", opened.await(3, TimeUnit.SECONDS));
            awaitHome(30_000);
        } finally {
            release.countDown();
            EmbeddedNetwork.setEnabled(embedded).get(3, TimeUnit.SECONDS);
        }
    }

    private void blockWorkbench(CountDownLatch opened, CountDownLatch release) throws Exception {
        field("homeClientFactory", (java.util.function.Function<String, RemoteApi>) address -> new RemoteApi(address) {
            @Override void workbenchEvents(String token, SnapshotListener listener, SseReader.HeartbeatListener heartbeat) {
                opened.countDown();
                try { release.await(); }
                catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
            }
        });
    }

    private void awaitHome() throws Exception {
        awaitHome(5_000);
    }

    private void awaitHome(long timeoutMs) throws Exception {
        long deadline = android.os.SystemClock.uptimeMillis() + timeoutMs;
        var shown = new java.util.concurrent.atomic.AtomicBoolean();
        do {
            ui(() -> {
                View root = (View) field("root");
                shown.set(startupGate() == null && root.findViewWithTag("homeConversations") != null
                    && root.findViewWithTag("localChatEntry") != null);
            });
            if (shown.get()) return;
            android.os.SystemClock.sleep(25);
        } while (android.os.SystemClock.uptimeMillis() < deadline);
        fail("Home must open while the workbench snapshot remains blocked");
    }

    private StartupGate startupGate() throws Exception {
        return (StartupGate) field("startupGate");
    }

    private void ui(Check check) {
        var failure = new java.util.concurrent.atomic.AtomicReference<Throwable>();
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private void field(String name, Object value) throws Exception {
        var field = MainActivity.class.getDeclaredField(name); field.setAccessible(true); field.set(activity, value);
    }
    private Object field(String name) throws Exception {
        var field = MainActivity.class.getDeclaredField(name); field.setAccessible(true); return field.get(activity);
    }
    private void invoke(String name) throws Exception {
        var method = MainActivity.class.getDeclaredMethod(name); method.setAccessible(true); method.invoke(activity);
    }
    private void capture(String name) throws Exception {
        android.os.SystemClock.sleep(350);
        java.io.File directory = new java.io.File(activity.getExternalFilesDir(null), "startup-visuals");
        assertTrue(directory.isDirectory() || directory.mkdirs());
        android.graphics.Bitmap bitmap = getInstrumentation().getUiAutomation().takeScreenshot();
        try (var output = new java.io.FileOutputStream(new java.io.File(directory, name + ".png"))) {
            assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output));
            output.flush();
        } finally { bitmap.recycle(); }
    }
    private interface Check { void run() throws Exception; }
}
