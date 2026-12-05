package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.test.InstrumentationTestCase;
import android.test.InstrumentationTestRunner;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONObject;
import java.util.concurrent.atomic.AtomicBoolean;

public class PairingFlowTest extends InstrumentationTestCase {
    private static final String ADDRESS = "http://100.64.0.1:43129";
    private static final String CODE = "00112233445566778899aabb";
    private MainActivity activity;
    private CredentialStore storage;
    private String previousName, previousLanguage, previousTheme;

    private interface Check { void run() throws Exception; }
    private interface Condition { boolean get() throws Exception; }
    private void ui(Check check) {
        var failure = new java.util.concurrent.atomic.AtomicReference<Throwable>();
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
    private Object field(Object target, String name) throws Exception {
        var member = target.getClass().getDeclaredField(name); member.setAccessible(true); return member.get(target);
    }
    private void invoke(String name) throws Exception {
        var method = MainActivity.class.getDeclaredMethod(name); method.setAccessible(true); method.invoke(activity);
    }
    private EditText input(String tag) { return activity.getWindow().getDecorView().findViewWithTag(tag); }
    private TextView action() { return activity.getWindow().getDecorView().findViewWithTag("pairRequest"); }
    private String status() { return ((TextView) activity.getWindow().getDecorView().findViewWithTag("connectionStatus")).getText().toString(); }
    private void await(Condition condition) throws Exception {
        long deadline = android.os.SystemClock.uptimeMillis() + 90000;
        AtomicBoolean done = new AtomicBoolean();
        while (!done.get() && android.os.SystemClock.uptimeMillis() < deadline) {
            ui(() -> done.set(condition.get()));
            if (!done.get()) android.os.SystemClock.sleep(40);
        }
        if (done.get()) return;
        String state;
        try { state = status(); } catch (Exception error) { state = error.toString(); }
        fail("Timed out waiting for pairing state: " + state + ", screen=" + field(activity, "screen")
            + ", pairingBusy=" + field(activity, "pairingBusy") + ", foreground=" + field(activity, "foreground")
            + ", credentials=" + field(activity, "credentials"));
    }
    private boolean integration() {
        return "true".equals(((InstrumentationTestRunner) getInstrumentation()).getArguments().getString("pairingIntegration"));
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        previousName = MobilePreferences.deviceName(context);
        previousLanguage = MobilePreferences.get(context, "language"); previousTheme = MobilePreferences.get(context, "theme");
        Bundle options = ((InstrumentationTestRunner) getInstrumentation()).getArguments();
        if (options.containsKey("language")) MobilePreferences.set(context, "language", options.getString("language"));
        if (options.containsKey("theme")) MobilePreferences.set(context, "theme", options.getString("theme"));
        EmbeddedNetwork.initialize(context); EmbeddedNetwork.setEnabled(false);
        storage = new CredentialStore(context); storage.clear();
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> invoke("pairScreen"));
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View manual = activity.getWindow().getDecorView().findViewWithTag("pairManualRow");
            if (manual != null) manual.performClick();
        });
        getInstrumentation().waitForIdleSync();
        // The first launch can be idle before the emulator gives the activity
        // focus. Pairing is deliberately ignored while it is in the background.
        await(() -> Boolean.TRUE.equals(field(activity, "foreground")) && activity.hasWindowFocus());
    }

    @Override protected void tearDown() throws Exception {
        ui(() -> activity.finish()); getInstrumentation().waitForIdleSync();
        storage.clear(); MobilePreferences.set(getInstrumentation().getTargetContext(), "deviceName", previousName);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "language", previousLanguage);
        MobilePreferences.set(getInstrumentation().getTargetContext(), "theme", previousTheme);
        super.tearDown();
    }

    public void testValidationAndNetworkRoundTripKeepDraft() throws Exception {
        ui(() -> {
            input("pairAddress").setText("192.168.1.2");
            action().performClick();
            assertTrue(input("pairAddress").createAccessibilityNodeInfo().isContentInvalid());
            input("pairAddress").setText("100.64.0.1"); input("pairPort").setText("0"); action().performClick();
            assertTrue(input("pairPort").createAccessibilityNodeInfo().isContentInvalid());
            input("pairPort").setText("43129"); input("pairCode").setText("short"); action().performClick();
            assertTrue(input("pairCode").createAccessibilityNodeInfo().isContentInvalid());
            input("pairCode").setText(CODE); input("pairName").setText("Draft phone");
            invoke("showNetwork"); activity.onBackPressed();
            assertEquals("100.64.0.1", input("pairAddress").getText().toString());
            assertEquals("43129", input("pairPort").getText().toString());
            assertEquals(CODE, input("pairCode").getText().toString());
            assertEquals("Draft phone", input("pairName").getText().toString());
            assertEquals(0, storage.load().length());
        });
    }

    public void testScanResultNormalizesHostBeforeForegroundAndRejectsBadPayload() throws Exception {
        ui(() -> {
            var foreground = MainActivity.class.getDeclaredField("foreground"); foreground.setAccessible(true); foreground.set(activity, false);
            activity.onActivityResult(44, Activity.RESULT_OK, new Intent().putExtra(QrScanActivity.EXTRA_ADDRESS, ADDRESS).putExtra(QrScanActivity.EXTRA_CODE, CODE.toUpperCase(java.util.Locale.ROOT)));
            assertEquals("100.64.0.1", input("pairAddress").getText().toString());
            assertEquals("43129", input("pairPort").getText().toString());
            assertEquals(CODE, input("pairCode").getText().toString());
            assertEquals(true, field(activity, "pendingScannedPairing")); assertEquals(0, storage.load().length());
            activity.onActivityResult(44, Activity.RESULT_OK, new Intent().putExtra(QrScanActivity.EXTRA_ADDRESS, "http://evil.example").putExtra(QrScanActivity.EXTRA_CODE, CODE));
            assertEquals("100.64.0.1", input("pairAddress").getText().toString());
            assertTrue(status().contains("无效") || status().contains("Invalid"));
            foreground.set(activity, true);
            var pending = MainActivity.class.getDeclaredField("pendingScannedPairing"); pending.setAccessible(true); pending.set(activity, false);
        });
    }

    public void testPairingDraftSurvivesActivityRecreation() throws Exception {
        ui(() -> {
            input("pairAddress").setText("100.64.0.1"); input("pairPort").setText("43129");
            input("pairCode").setText(CODE); input("pairName").setText("Rotated phone");
            Bundle saved = new Bundle(); activity.onSaveInstanceState(saved);
            Bundle draft = saved.getBundle("pairingDraft"); assertNotNull(draft);
            assertEquals(CODE, draft.getString("code"));
        });
        var monitor = getInstrumentation().addMonitor(MainActivity.class.getName(), null, false);
        try {
            ui(() -> activity.recreate());
            Activity replacement = getInstrumentation().waitForMonitorWithTimeout(monitor, 6000); assertNotNull(replacement);
            activity = (MainActivity) replacement; getInstrumentation().waitForIdleSync();
            ui(() -> {
                assertEquals("100.64.0.1", input("pairAddress").getText().toString()); assertEquals(CODE, input("pairCode").getText().toString());
                assertEquals("Rotated phone", input("pairName").getText().toString());
            });
        } finally { getInstrumentation().removeMonitor(monitor); }
    }

    public void testLanScanOffersPinRepairOnlyAfterExistingTrustFails() throws Exception {
        String url = "https://192.168.3.8:43129", identity = "local-pairing-fixture";
        ComputerStore computers = new ComputerStore(storage);
        ui(() -> computers.save(new JSONObject().put("address", url).put("computerId", identity)
            .put("token", "a".repeat(43)).put("lanAddress", url).put("lanFingerprint", "b".repeat(64))
            .put("activeTransport", ComputerRoutes.LAN)));
        for (boolean joinable : new boolean[]{false, true}) {
            ui(() -> {
                var discovery = MainActivity.class.getDeclaredMethod("onLanServices", java.util.List.class);
                discovery.setAccessible(true);
                discovery.invoke(activity, java.util.List.of(new LanDiscovery.Service(
                    "fixture", identity, "Paired computer", url, "c".repeat(64), joinable)));
                assertNull(DialogWindows.focused(activity));
                assertTrue(activity.getWindow().getDecorView().findViewWithTag("lanConnect:" + identity).performClick());
            });
            await(() -> DialogWindows.focused(activity) != null);
            ui(() -> {
                var dialog = (android.app.AlertDialog) DialogWindows.focused(activity);
                var repair = dialog.getButton(android.content.DialogInterface.BUTTON_POSITIVE);
                assertEquals(joinable, repair.getText().toString().contains("PIN"));
                if (joinable) assertTrue(repair.performClick()); else dialog.dismiss();
            });
        }
        await(() -> DialogWindows.focused(activity) != null);
        ui(() -> {
            var dialog = DialogWindows.focused(activity);
            assertNotNull(dialog.findViewById(android.R.id.message));
            assertEquals("a".repeat(43), computers.findByComputerId(identity).getString("token"));
            assertEquals("b".repeat(64), computers.findByComputerId(identity).getString("lanFingerprint"));
            dialog.dismiss();
        });
    }

    public void testScannedQrReturnsFromCameraAndPairsExactlyOnce() throws Exception {
        if (!integration()) return;
        ui(() -> input("pairName").setText("Pairing scan fixture"));
        var monitor = getInstrumentation().addMonitor(QrScanActivity.class.getName(), null, false);
        QrScanActivity scanner = null;
        try {
            ui(() -> activity.getWindow().getDecorView().findViewWithTag("pairScan").performClick());
            scanner = (QrScanActivity) getInstrumentation().waitForMonitorWithTimeout(monitor, 6000); assertNotNull(scanner);
            QrScanActivity current = scanner;
            await(() -> field(current, "camera") != null && (int) field(current, "previewWidth") > 0 && Boolean.FALSE.equals(field(activity, "foreground")));
            ui(() -> {
                assertEquals(false, field(activity, "foreground"));
                int width = (int) field(current, "previewWidth"), height = (int) field(current, "previewHeight");
                String json = new JSONObject().put("v", 1).put("type", "camellia-pair").put("address", ADDRESS).put("code", CODE).toString();
                int size = Math.min(width, height) - 40;
                var qr = new com.google.zxing.qrcode.QRCodeWriter().encode(json, com.google.zxing.BarcodeFormat.QR_CODE, size, size);
                byte[] frame = new byte[width * height * 3 / 2]; java.util.Arrays.fill(frame, (byte) 128);
                java.util.Arrays.fill(frame, 0, width * height, (byte) 255);
                for (int y = 0; y < size; y++) for (int x = 0; x < size; x++) {
                    frame[(y + (height - size) / 2) * width + x + (width - size) / 2] = (byte) (qr.get(x, y) ? 0 : 255);
                }
                current.onPreviewFrame(frame, (android.hardware.Camera) field(current, "camera"));
            });
            await(() -> Boolean.TRUE.equals(field(activity, "foreground"))
                && (Boolean.TRUE.equals(field(activity, "pairingBusy"))
                    && "100.64.0.1".equals(input("pairAddress").getText().toString())
                    && "43129".equals(input("pairPort").getText().toString())
                    || ((JSONObject) field(activity, "credentials")).has("token")));
            ui(() -> {
                if (!Boolean.TRUE.equals(field(activity, "pairingBusy"))) return;
                assertEquals("100.64.0.1", input("pairAddress").getText().toString());
                assertEquals("43129", input("pairPort").getText().toString());
                assertFalse(action().isEnabled());
                assertFalse(input("pairCode").isEnabled());
                invoke("requestPairing"); // Guard also protects programmatic duplicate submissions.
            });
            await(() -> ((JSONObject) field(activity, "credentials")).has("token"));
            ui(() -> {
                assertEquals("list", field(activity, "screen"));
                assertEquals("Pairing test desktop", storage.load().getString("computerName"));
                assertFalse(storage.load().has("claim")); assertEquals(ADDRESS, storage.load().getString("address"));
            });
        } finally {
            if (scanner != null && !scanner.isFinishing()) { QrScanActivity current = scanner; ui(current::finish); }
            getInstrumentation().removeMonitor(monitor);
        }
    }

    public void testManualPairingShowsFailureThenRetriesAndApproves() throws Exception {
        if (!integration()) return;
        ui(() -> {
            input("pairAddress").setText("100.64.0.1"); input("pairPort").setText("43129");
            input("pairCode").setText(CODE); input("pairName").setText("Pairing retry fixture");
            action().performClick(); assertFalse(action().isEnabled()); invoke("requestPairing");
        });
        await(() -> action().isEnabled() && status().contains("503"));
        ui(() -> {
            assertEquals(CODE, input("pairCode").getText().toString());
            action().performClick(); assertFalse(action().isEnabled());
        });
        await(() -> ((JSONObject) field(activity, "credentials")).has("claim"));
        ui(() -> { assertFalse(action().isEnabled()); assertTrue(status().contains("授权") || status().contains("Approve")); });
        await(() -> ((JSONObject) field(activity, "credentials")).has("token"));
        ui(() -> assertEquals("list", field(activity, "screen")));
    }

    public void testExpiredClaimEnablesFreshPairing() throws Exception {
        ui(() -> {
            var credentials = MainActivity.class.getDeclaredField("credentials"); credentials.setAccessible(true);
            credentials.set(activity, new JSONObject().put("address", ADDRESS).put("name", "Expired phone").put("id", "expired").put("claim", "expired").put("expiresAt", 1));
            invoke("waitForApproval");
            assertTrue("Expired pairing must enable a fresh request", action().isEnabled());
            assertFalse("Expired pairing must clear the claim", ((JSONObject) field(activity, "credentials")).has("claim"));
            assertTrue(status().contains("过期") || status().contains("expired"));
        });
    }

    public void testPairingPageUsesSettingsSurfaceAndVisibleAction() throws Exception {
        getInstrumentation().waitForIdleSync();
        // The submit action belongs to the manual form, so this test opens it
        // before checking that the action is laid out and reachable.
        ui(() -> {
            View form = activity.getWindow().getDecorView().findViewWithTag("pairManualForm");
            if (form != null && form.getVisibility() != View.VISIBLE) form.setVisibility(View.VISIBLE);
            action().requestRectangleOnScreen(new android.graphics.Rect(
                0, 0, action().getWidth(), Math.max(1, action().getHeight())), true);
        });
        await(() -> {
            android.graphics.Rect visible = new android.graphics.Rect();
            return action().isLaidOut() && action().getHeight() > 0
                && action().getGlobalVisibleRect(visible) && action().getHeight() == visible.height();
        });
        ui(() -> {
            View root = activity.getWindow().getDecorView();
            assertNotNull(root.findViewWithTag("settingsBack"));
            assertTrue(input("pairAddress").getBackground() instanceof android.graphics.drawable.StateListDrawable);
            android.graphics.Rect visible = new android.graphics.Rect(); assertTrue(action().getGlobalVisibleRect(visible));
            assertEquals(action().getHeight(), visible.height());
        });
        capturePairingPage("pairing-page.png");
    }

    public void testPortraitShowsDiscoveryThenAllPairingMethods() throws Exception {
        ui(() -> {
            View root = activity.getWindow().getDecorView();
            root.findViewWithTag("pairManualRow").performClick();
            String[] names = {"CUHK", "Mac", "MacBook", "ROG"};
            var candidates = new java.util.ArrayList<TailnetDiscovery.Candidate>();
            for (int i = 0; i < names.length; i++) {
                String name = names[i];
                candidates.add(new TailnetDiscovery.Candidate("preview-" + name, name, ADDRESS, "", "", name,
                    i == 0 || i == 3 ? "windows" : "macOS", "", "", ""));
            }
            ((TailnetDiscovery) field(activity, "tailnetDiscovery")).cancel();
            var statusMessage = MainActivity.class.getDeclaredField("tailnetStatusMessage");
            statusMessage.setAccessible(true);
            statusMessage.set(activity, "");
            var onCandidates = MainActivity.class.getDeclaredMethod("onTailnetCandidates", java.util.List.class, String.class);
            onCandidates.setAccessible(true);
            onCandidates.invoke(activity, candidates, "");
            ((PageTransitions) field(activity, "pages")).finishTransition();
        });
        getInstrumentation().waitForIdleSync();
        ui(() -> {
            View root = activity.getWindow().getDecorView();
            View banner = root.findViewWithTag("pairNetwork");
            View discovery = root.findViewWithTag("pairDiscoveryList");
            View qr = root.findViewWithTag("pairScan");
            View lan = root.findViewWithTag("pairLanRow");
            View manual = root.findViewWithTag("pairManualRow");
            assertEquals(left((View) banner.getParent()), left(discovery));
            assertEquals(left((View) qr.getParent()), left(discovery));
            assertEquals(left(qr), left(lan));
            assertEquals(left(lan), left(manual));
            assertTrue(top(banner) < top(discovery) && top(discovery) < top(qr) && top(qr) < top(lan) && top(lan) < top(manual));
            assertFalse("Request pairing is inside the collapsed manual form", action().isShown());
            for (String name : new String[]{"CUHK", "Mac", "MacBook", "ROG"}) {
                View connect = root.findViewWithTag("tailnetConnect:preview-" + name);
                assertNotNull(connect);
                assertTrue(connect.isEnabled());
                assertTrue(connect.getHeight() >= new SettingsStyle(activity).dp(44));
            }
            var config = activity.getResources().getConfiguration();
            if (config.screenHeightDp >= 740 && config.fontScale <= 1.05f) {
                android.graphics.Rect visible = new android.graphics.Rect();
                assertTrue(manual.getGlobalVisibleRect(visible));
                assertEquals("All pairing methods fit on a tall Android phone", manual.getHeight(), visible.height());
            }
        });
        capturePairingPage("pairing-portrait.png");
    }

    private int left(View view) {
        int[] position = new int[2]; view.getLocationOnScreen(position); return position[0];
    }

    private int top(View view) {
        int[] position = new int[2]; view.getLocationOnScreen(position); return position[1];
    }

    private void capturePairingPage(String filename) throws Exception {
        ui(() -> ((PageTransitions) field(activity, "pages")).finishTransition());
        getInstrumentation().waitForIdleSync();
        // The screenshot comes from the compositor, which can still have the
        // outgoing page (or the previous test's activity) after the UI thread is idle.
        getInstrumentation().getUiAutomation().waitForIdle(400, 4000);
        android.graphics.Bitmap bitmap = getInstrumentation().getUiAutomation().takeScreenshot(); assertNotNull(bitmap);
        try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalCacheDir(), filename))) {
            bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
        } finally { bitmap.recycle(); }
    }
}
