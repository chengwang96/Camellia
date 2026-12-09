package app.camellia.mobile;

import android.content.Intent;
import android.test.InstrumentationTestCase;
import org.json.JSONObject;
import java.io.IOException;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

public class RemoteConnectionTest extends InstrumentationTestCase {
    public void testStalledLanHandshakeRestartsVisibleConversationOverTailscale() throws Exception {
        String address = "http://100.80.1.31:43127", token = "a".repeat(43);
        String id = "00000000-0000-0000-0000-000000000031";
        java.net.InetAddress local = ownPrivateAddress();
        CountDownLatch lanOpened = new CountDownLatch(1), tailnetOpened = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        try (var listener = new java.net.ServerSocket(0, 2, local)) {
            String lan = "https://" + local.getHostAddress() + ":" + listener.getLocalPort();
            JSONObject computer = new JSONObject().put("address", address).put("token", token)
                .put("lanAddress", lan).put("lanFingerprint", "a".repeat(64))
                .put("lanPreferred", true).put("activeTransport", ComputerRoutes.LAN);
            Thread server = new Thread(() -> {
                try (var socket = listener.accept()) {
                    lanOpened.countDown();
                    release.await(10, TimeUnit.SECONDS);
                } catch (IOException ignored) {
                    // Closing the listener also releases an unmatched accept.
                } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
            }, "test-stalled-lan-tls");
            server.start();
            try {
                ui(() -> {
                    ComputerRoutes.configure(java.util.List.of(computer));
                    field("credentials", computer); field("conversationId", id);
                    field("remoteClientFactory", (java.util.function.Function<String, RemoteApi>) key -> {
                        if (ComputerRoutes.route(key).isLan()) return new RemoteApi(activity, key);
                        return new RemoteApi(key) {
                            @Override void events(String target, String credential, SnapshotListener snapshots,
                                                  SseReader.HeartbeatListener heartbeat) {
                                if (id.equals(target) && token.equals(credential)) tailnetOpened.countDown();
                                try { release.await(10, TimeUnit.SECONDS); }
                                catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); }
                            }
                        };
                    });
                    invoke("detailScreen");
                    field("capabilityAddress", address); field("capabilityToken", token);
                    invoke("connectEvents");
                });
                assertTrue("The initial detail request must reach the LAN socket", lanOpened.await(3, TimeUnit.SECONDS));
                assertTrue("A silent LAN handshake must open the Tailnet stream before the ordinary detail deadline",
                    tailnetOpened.await(7, TimeUnit.SECONDS));
                assertEquals(ComputerRoutes.TAILSCALE, ComputerRoutes.activeTransport(address));
            } finally {
                release.countDown();
                listener.close();
                server.join(1_000);
                ui(() -> { invoke("stopNetwork"); ComputerRoutes.clear(); });
            }
        }
    }

    private static java.net.InetAddress ownPrivateAddress() throws IOException {
        for (var interfaces = java.net.NetworkInterface.getNetworkInterfaces(); interfaces.hasMoreElements();) {
            var addresses = interfaces.nextElement().getInetAddresses();
            while (addresses.hasMoreElements()) {
                var address = addresses.nextElement();
                if (address instanceof java.net.Inet4Address && address.isSiteLocalAddress()) return address;
            }
        }
        throw new IOException("This LAN test requires a private IPv4 interface");
    }

    public void testPairingUsesSeparateIpAndPortAndRestoresSavedAddress() throws Exception {
        ui(() -> {
            invoke("stopNetwork");
            field("credentials", new JSONObject());
            invoke("pairScreen");
            activity.getWindow().getDecorView().findViewWithTag("pairManualRow").performClick();
            var addressField = MainActivity.class.getDeclaredField("addressInput"); addressField.setAccessible(true);
            var portField = MainActivity.class.getDeclaredField("portInput"); portField.setAccessible(true);
            var address = (android.widget.EditText) addressField.get(activity);
            var port = (android.widget.EditText) portField.get(activity);
            assertEquals("", address.getText().toString());
            assertEquals("43127", port.getText().toString());
            assertEquals(android.text.InputType.TYPE_CLASS_NUMBER, port.getInputType() & android.text.InputType.TYPE_MASK_CLASS);
            assertTrue(address.isShown());
            assertTrue(port.isShown());
            field("credentials", new JSONObject().put("address", "http://100.80.1.2:43128"));
            invoke("pairScreen");
            activity.getWindow().getDecorView().findViewWithTag("pairManualRow").performClick();
            assertEquals("100.80.1.2", ((android.widget.EditText) addressField.get(activity)).getText().toString());
            assertEquals("43128", ((android.widget.EditText) portField.get(activity)).getText().toString());
        });
    }

    public void testPreloadedMessagesRenderWithoutGrantingControlOrMarkingRead() throws Exception {
        ui(() -> {
            String id = "00000000-0000-0000-0000-000000000001";
            JSONObject owner = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43));
            var cacheField = MainActivity.class.getDeclaredField("prefetch"); cacheField.setAccessible(true);
            RemotePrefetch cache = (RemotePrefetch) cacheField.get(activity);
            cache.put(owner, new JSONObject().put("permission", "control").put("instanceId", "server").put("cursor", 7)
                .put("historyVersion", "a".repeat(64)).put("conversation", new JSONObject().put("id", id).put("seq", 2))
                .put("messages", new org.json.JSONArray().put(new JSONObject().put("seq", 2).put("role", "assistant").put("text", "preloaded text"))));
            field("credentials", owner); field("conversationId", id); invoke("detailScreen");
            for (String name : new String[]{"connected", "controlAllowed"}) {
                var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); assertFalse(member.getBoolean(activity));
            }
            var historyField = MainActivity.class.getDeclaredField("history"); historyField.setAccessible(true);
            java.util.Map<?, ?> history = (java.util.Map<?, ?>) historyField.get(activity);
            assertEquals(1, history.size());
            assertEquals("preloaded text", ((JSONObject) history.values().iterator().next()).getString("text"));
            var instance = MainActivity.class.getDeclaredField("instance"); instance.setAccessible(true); assertEquals("server", instance.get(activity));
            var cursor = MainActivity.class.getDeclaredField("cursor"); cursor.setAccessible(true); assertEquals(7L, cursor.get(activity));
            var version = MainActivity.class.getDeclaredField("historyVersion"); version.setAccessible(true); assertEquals("a".repeat(64), version.get(activity));
            var send = MainActivity.class.getDeclaredField("sendButton"); send.setAccessible(true);
            assertFalse(((android.view.View) send.get(activity)).isEnabled());
            var status = MainActivity.class.getDeclaredField("status"); status.setAccessible(true);
            String text = ((android.widget.TextView) status.get(activity)).getText().toString();
            assertTrue(text, text.contains("等待同步会话") || text.contains("Waiting for conversation sync"));
        });
    }

    public void testReturningToAListConversationResumesFromItsCachedHistoryVersion() throws Exception {
        String id = "00000000-0000-0000-0000-000000000001", version = "a".repeat(64);
        CountDownLatch opened = new CountDownLatch(2), closed = new CountDownLatch(1);
        var streams = java.util.Collections.synchronizedList(new java.util.ArrayList<RemoteApi>());
        JSONObject owner = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43));
        JSONObject snapshot = new JSONObject().put("instanceId", "server").put("cursor", 7).put("historyVersion", version)
            .put("permission", "control").put("conversation", new JSONObject().put("id", id).put("seq", 2).put("title", "Cached"))
            .put("messages", new org.json.JSONArray().put(new JSONObject().put("seq", 2).put("role", "assistant").put("text", "Cached reply")));
        try {
            ui(() -> {
                field("foreground", true);
                field("credentials", owner);
                field("capabilityAddress", owner.optString("address"));
                field("capabilityToken", owner.optString("token"));
                field("canIncremental", true);
                invoke("listConnected");
                var cache = (RemotePrefetch) field("prefetch");
                cache.put(owner, snapshot);
                field("remoteClientFactory", (java.util.function.Function<String, RemoteApi>) address -> new RemoteApi(address) {
                    private final CountDownLatch cancelled = new CountDownLatch(1);

                    @Override void events(String conversation, String credential, SnapshotListener listener, SseReader.HeartbeatListener heartbeat) throws IOException {
                        streams.add(this);
                        try {
                            JSONObject delta = new JSONObject(snapshot.toString()).put("cursor", 8); delta.remove("messages");
                            listener.onSnapshot(delta); opened.countDown(); cancelled.await();
                        } catch (InterruptedException error) { Thread.currentThread().interrupt(); throw new IOException(error); }
                        catch (org.json.JSONException error) { throw new IOException(error); }
                    }

                    @Override public void listEvents(String credential, SnapshotListener listener, SseReader.HeartbeatListener heartbeat) throws IOException {
                        try { cancelled.await(); }
                        catch (InterruptedException error) { Thread.currentThread().interrupt(); throw new IOException(error); }
                    }

                    @Override public void cancel() { cancelled.countDown(); closed.countDown(); }
                });
                var open = MainActivity.class.getDeclaredMethod("openListConversation", String.class, String.class);
                open.setAccessible(true); open.invoke(activity, id, "Cached");
                var status = (android.widget.TextView) field("status");
                String text = status.getText().toString();
                assertTrue(text, text.contains("显示上次内容") || text.contains("Showing the last available content"));
            });
            ui(() -> invoke("listScreen"));
            assertTrue("The first stream must close before re-entering its conversation", closed.await(5, TimeUnit.SECONDS));
            ui(() -> {
                var open = MainActivity.class.getDeclaredMethod("openListConversation", String.class, String.class);
                open.setAccessible(true); open.invoke(activity, id, "Cached");
                var loadedVersion = MainActivity.class.getDeclaredField("historyVersion"); loadedVersion.setAccessible(true);
                assertEquals("The second entry must restore the cached resume version", version, loadedVersion.get(activity));
            });
            assertTrue("The cached conversation must reconnect without a full window", opened.await(3, TimeUnit.SECONDS));
            assertEquals(2, streams.size());
            assertTrue(streams.get(1).incremental());
            assertEquals(version, streams.get(1).historyVersion());
        } finally {
            ui(() -> invoke("stopNetwork"));
        }
    }

    public void testOpeningAConversationDoesNotReportAComputerReconnect() throws Exception {
        var routeField = EmbeddedNetwork.class.getDeclaredField("route"); routeField.setAccessible(true);
        Object originalRoute = routeField.get(null);
        try {
            ui(() -> routeField.set(null, new NetworkRoute("online", "links")));
            ui(() -> {
                String id = "00000000-0000-0000-0000-000000000001";
                field("credentials", new JSONObject().put("address", "http://100.64.0.1:43128")
                    .put("token", "a".repeat(43)));
                invoke("listScreen");
                invoke("listConnected");
                android.widget.TextView listHeader =
                    activity.getWindow().getDecorView().findViewWithTag("headerConnectionState");
                assertTrue(listHeader.getText().toString().matches("Connected|已连接"));

                field("conversationId", id);
                invoke("detailScreen");
                android.widget.TextView detailHeader =
                    activity.getWindow().getDecorView().findViewWithTag("headerConnectionState");
                assertTrue("Switching from the list to its conversation must not claim the computer reconnected",
                    detailHeader.getText().toString().matches("Connected|已连接"));
                var statusField = MainActivity.class.getDeclaredField("status"); statusField.setAccessible(true);
                android.widget.TextView status = (android.widget.TextView) statusField.get(activity);
                assertTrue(status.getText().toString().contains("等待同步会话")
                    || status.getText().toString().contains("Waiting for conversation sync"));
            });
        } finally {
            ui(() -> routeField.set(null, originalRoute));
        }
    }

    public void testPhoneConversationHeaderUsesOneOverflowMenu() throws Exception {
        try {
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    EmbeddedNetwork.setEnabled(false);
                    field("foreground", false); invoke("stopNetwork");
                    field("credentials", new JSONObject().put("address", "http://100.64.0.1:43128")
                        .put("computerName", "HP").put("token", "a".repeat(43)));
                    field("conversationId", "00000000-0000-0000-0000-000000000001");
                    field("conversationTitle", "Header fixture");
                    invoke("detailScreen");
                } catch (Exception error) { throw new AssertionError(error); }
            });
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                android.view.View root = activity.getWindow().getDecorView();
                assertNotNull("The phone conversation header has one overflow menu", root.findViewWithTag("remoteConversationMenu"));
                assertNull("The computer switcher moved into that menu", root.findViewWithTag("remoteComputerPicker"));
                android.view.View anchor = root.findViewWithTag("remoteConversationMenu");
                anchor.performClick();
            });
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    ConversationMenu menu = (ConversationMenu) field("conversationPopup");
                    assertNotNull(menu);
                    android.view.View panel = menu.panel;
                    assertNotNull(panel.findViewWithTag("detailConversationMenu"));
                    assertNotNull(panel.findViewWithTag("conversationAction:target"));
                    assertNotNull(panel.findViewWithTag("conversationAction:folder"));
                    assertNotNull(panel.findViewWithTag("conversationAction:edit"));
                    assertNotNull(panel.findViewWithTag("conversationAction:switch-computer"));
                    assertNotNull("The work entry carries a short explanation",
                        panel.findViewWithTag("conversationActionNote:target"));
                    assertNotNull("The files entry explains what it contains",
                        panel.findViewWithTag("conversationActionNote:folder"));
                } catch (Exception error) { throw new AssertionError(error); }
            });
        } finally {
            getInstrumentation().runOnMainSync(() -> {
                try {
                    ConversationMenu menu = (ConversationMenu) field("conversationPopup");
                    if (menu != null) menu.dismiss();
                } catch (Exception ignored) {}
            });
            ui(() -> { invoke("stopNetwork"); field("foreground", false); });
        }
    }

    public void testHttpErrorsAndNativeLoginRemainDistinct() {
        for (int code : new int[] {401, 403, 404, 409, 429, 500, 502, 503, 504}) {
            assertTrue(RemoteApi.failureMessage(new RemoteApi.Failure(code), true).contains("[HTTP " + code + "]"));
            assertTrue(RemoteApi.failureMessage(new RemoteApi.Failure(code), false).contains("[HTTP " + code + "]"));
        }
        assertEquals(ConnectionFailure.Code.LOGIN_REQUIRED, ConnectionFailure.classify(
            new IOException("Embedded connection failed", new Exception("CAMELLIA_LOGIN_REQUIRED")), true));
    }

    public void testDesktopFailureBodyIsPreservedAndRedacted() {
        RemoteApi.Failure failure = new RemoteApi.Failure(500, RemoteApi.clean(
            "{\"error\":\"upstream overloaded\",\"authorization\":\"Bearer PRIVATE_TOKEN\"}"));
        String english = RemoteApi.failureMessage(failure, false);
        assertTrue(english.contains("[HTTP 500]"));
        assertTrue(english.contains("upstream overloaded"));
        assertFalse(english.contains("PRIVATE_TOKEN"));
        assertFalse(english.contains("Bearer PRIVATE_TOKEN"));
    }

    public void testLoginFailurePreservesPairingAndOffersFullDetails() throws Exception {
        var routeField = EmbeddedNetwork.class.getDeclaredField("route"); routeField.setAccessible(true);
        Object originalRoute = routeField.get(null);
        JSONObject credential = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43));
        try {
            ui(() -> {
                routeField.set(null, new NetworkRoute("online", "links"));
                field("credentials", credential);
                var method = MainActivity.class.getDeclaredMethod("showFailure", Exception.class, boolean.class);
                method.setAccessible(true);
                method.invoke(activity, new IOException("Embedded connection failed", new Exception("CAMELLIA_LOGIN_REQUIRED")), true);
                assertTrue(credential.has("token"));
                var statusField = MainActivity.class.getDeclaredField("status"); statusField.setAccessible(true);
                var status = (android.widget.TextView) statusField.get(activity);
                assertTrue(status.getText().toString().contains("[LOGIN_REQUIRED]"));
                assertTrue(status.hasOnClickListeners());
                status.performClick();
            });
            getInstrumentation().waitForIdleSync();
            getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
        } finally {
            ui(() -> routeField.set(null, originalRoute));
        }
    }

    private MainActivity activity;

    @Override protected void setUp() throws Exception {
        super.setUp();
        activity = (MainActivity) getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(), MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> invoke("stopNetwork"));
    }

    @Override protected void tearDown() throws Exception {
        NativeActivityCleanup.finish(getInstrumentation(), activity);
        super.tearDown();
    }

    private interface Check { void run() throws Exception; }
    private void ui(Check check) {
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Exception error) { throw new AssertionError(error); } });
    }

    private void invoke(String name) throws Exception {
        var method = MainActivity.class.getDeclaredMethod(name); method.setAccessible(true); method.invoke(activity);
    }

    private void field(String name, Object value) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); member.set(activity, value);
    }

    private Object field(String name) throws Exception {
        var member = MainActivity.class.getDeclaredField(name); member.setAccessible(true); return member.get(activity);
    }

    public void testCombinedListMetadataAndLegacyFallback() throws Exception {
        AtomicInteger requests = new AtomicInteger();
        JSONObject info = new JSONObject().put("protocol", 1);
        RemoteApi client = new RemoteApi("http://100.64.0.1:43128") {
            @Override public JSONObject json(String path, String token, JSONObject payload) {
                assertEquals("/v1/status", path); requests.incrementAndGet(); return info;
            }
        };
        var method = MainActivity.class.getDeclaredMethod("listInfo", RemoteApi.class, String.class, JSONObject.class);
        method.setAccessible(true);
        assertSame(info, method.invoke(activity, client, "", info));
        assertEquals(0, requests.get());
        assertSame(info, method.invoke(activity, client, "", new JSONObject()));
        assertEquals(1, requests.get());
        try { method.invoke(activity, client, "", new JSONObject().put("protocol", 2)); fail("Unknown protocol accepted"); }
        catch (java.lang.reflect.InvocationTargetException expected) { assertTrue(expected.getCause() instanceof IOException); }
    }

    public void testMatchingInitialSnapshotSkipsRefreshButChangesDoNot() throws Exception {
        verifySnapshot(7, "server", 0);
        verifySnapshot(8, "server", 1);
        verifySnapshot(7, "restarted", 1);
    }

    private void verifySnapshot(long cursor, String instance, int expectedRequests) throws Exception {
        CountDownLatch handled = new CountDownLatch(1);
        CountDownLatch refreshed = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        AtomicInteger requests = new AtomicInteger();
        JSONObject snapshot = new JSONObject().put("cursor", cursor).put("instanceId", instance);
        RemoteApi client = new RemoteApi("http://100.64.0.1:43128") {
            @Override public JSONObject json(String path, String token, JSONObject payload) throws IOException {
                requests.incrementAndGet();
                refreshed.countDown();
                try { return new JSONObject().put("protocol", 1).put("instanceId", instance).put("cursor", cursor); }
                catch (Exception error) { throw new IOException(error); }
            }
            @Override public void listEvents(String token, SnapshotListener listener, SseReader.HeartbeatListener heartbeat) throws IOException {
                try {
                    listener.onSnapshot(snapshot); handled.countDown(); release.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
            }
        };
        try {
            ui(() -> {
                invoke("stopNetwork");
                EmbeddedNetwork.setNetworkListener(null);
                field("foreground", false);
                field("credentials", new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43)));
                invoke("listScreen");
                // listScreen stopped the preceding connection. This fixture
                // starts the replacement stream directly instead of via begin().
                field("eventWorker", java.util.concurrent.Executors.newSingleThreadExecutor());
                field("foreground", true); field("listCursor", 7L); field("listInstance", "server");
                var generation = MainActivity.class.getDeclaredField("generation"); generation.setAccessible(true);
                var method = MainActivity.class.getDeclaredMethod("streamList", RemoteApi.class, int.class, int.class);
                method.setAccessible(true); method.invoke(activity, client, generation.getInt(activity), 0);
            });
            assertTrue("Snapshot not handled", handled.await(3, TimeUnit.SECONDS));
            if (expectedRequests > 0) {
                assertTrue("Changed snapshot not refreshed", refreshed.await(3, TimeUnit.SECONDS));
            } else {
                ui(() -> {
                    var refresh = MainActivity.class.getDeclaredField("listRefreshBusy"); refresh.setAccessible(true);
                    assertFalse("Matching initial snapshot queued a refresh", refresh.getBoolean(activity));
                });
            }
            assertEquals(expectedRequests, requests.get());
        } finally {
            ui(() -> invoke("stopNetwork")); release.countDown();
        }
    }

    public void testBackgroundGraceAndForegroundCancellation() throws Exception {
        var field = EmbeddedNetwork.class.getDeclaredField("lifecycle"); field.setAccessible(true);
        var lifecycle = (NetworkLifecycle<?>) field.get(null);
        ui(() -> {
            EmbeddedNetwork.background();
            long remaining = lifecycle.backgroundDeadline() - android.os.SystemClock.elapsedRealtime();
            assertTrue(remaining > 1_790_000 && remaining <= 1_800_000);
            EmbeddedNetwork.foreground();
            assertEquals(0L, lifecycle.backgroundDeadline());
        });
    }

    public void testOfflineRouteRetainsPendingCommandWithoutSending() throws Exception {
        var routeField = EmbeddedNetwork.class.getDeclaredField("route"); routeField.setAccessible(true);
        Object originalRoute = routeField.get(null);
        JSONObject pending = new JSONObject().put("requestId", "same-request").put("action", "send");
        JSONObject credential = new JSONObject().put("pendingCommand", pending);
        try {
            ui(() -> {
                routeField.set(null, new NetworkRoute(null, null));
                field("screen", "list"); field("foreground", true); field("credentials", credential);
                invoke("networkRouteChanged");
                assertSame(pending, credential.getJSONObject("pendingCommand"));
                var connected = MainActivity.class.getDeclaredField("connected"); connected.setAccessible(true);
                assertFalse(connected.getBoolean(activity));
                var status = MainActivity.class.getDeclaredField("status"); status.setAccessible(true);
                String text = ((android.widget.TextView) status.get(activity)).getText().toString();
                assertTrue(text.contains("Offline") || text.contains("网络已断开"));
            });
        } finally {
            ui(() -> routeField.set(null, originalRoute));
        }
    }

    public void testInitialListAppliesThePushedPageWithoutAGet() throws Exception {
        AtomicInteger requests = new AtomicInteger();
        CountDownLatch received = new CountDownLatch(1), release = new CountDownLatch(1);
        JSONObject owner = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43));
        JSONObject page = new JSONObject().put("protocol", 1).put("permission", "control")
            .put("conversations", new org.json.JSONArray()).put("instanceId", "server").put("cursor", 8);
        try {
            ui(() -> {
                field("foreground", false);
                field("credentials", owner);
                invoke("listScreen");
                field("remoteClientFactory", (java.util.function.Function<String, RemoteApi>) address -> new RemoteApi(address) {
                    @Override public JSONObject json(String path, String token, JSONObject payload) {
                        requests.incrementAndGet();
                        return page;
                    }
                    @Override public void listEvents(String token, SnapshotListener listener, SseReader.HeartbeatListener heartbeat) throws IOException {
                        try {
                            listener.onSnapshot(new JSONObject().put("conversationList", page));
                            received.countDown();
                            release.await();
                        } catch (InterruptedException error) { Thread.currentThread().interrupt(); }
                        catch (org.json.JSONException error) { throw new IOException(error); }
                    }
                });
                field("foreground", true);
                var load = MainActivity.class.getDeclaredMethod("loadList", boolean.class);
                load.setAccessible(true);
                load.invoke(activity, false);
            });
            assertTrue(received.await(3, TimeUnit.SECONDS));
            ui(() -> {
                assertTrue((boolean) field("connected"));
                assertEquals(8L, field("listCursor"));
            });
            assertEquals(0, requests.get());
        } finally {
            release.countDown();
            ui(() -> invoke("stopNetwork"));
        }
    }

    public void testInitialListNetworkFailureRetriesAndConnects() throws Exception {
        AtomicInteger requests = new AtomicInteger();
        JSONObject owner = new JSONObject().put("address", "http://100.64.0.1:43128").put("token", "a".repeat(43));
        ui(() -> {
            invoke("stopNetwork");
            EmbeddedNetwork.setNetworkListener(null);
            field("foreground", false); field("credentials", owner); invoke("listScreen");
            field("foreground", true); field("listEventsUnavailable", true);
            field("remoteClientFactory", (java.util.function.Function<String, RemoteApi>) address -> new RemoteApi(address) {
                @Override public JSONObject json(String path, String token, JSONObject payload) throws IOException {
                    if (requests.incrementAndGet() == 1) throw new java.net.SocketTimeoutException("Network is still recovering");
                    try {
                        return new JSONObject().put("protocol", 1).put("permission", "control")
                            .put("capabilities", new org.json.JSONArray()).put("conversations", new org.json.JSONArray());
                    } catch (org.json.JSONException error) { throw new IOException(error); }
                }
            });
            var load = MainActivity.class.getDeclaredMethod("loadList", boolean.class); load.setAccessible(true); load.invoke(activity, false);
        });
        long deadline = android.os.SystemClock.elapsedRealtime() + 5000;
        while (requests.get() < 2 && android.os.SystemClock.elapsedRealtime() < deadline) {
            Thread.sleep(40); getInstrumentation().waitForIdleSync();
        }
        assertTrue("The first recoverable failure must schedule another initial sync", requests.get() >= 2);
        ui(() -> {
            var connected = MainActivity.class.getDeclaredField("connected"); connected.setAccessible(true);
            var retry = MainActivity.class.getDeclaredField("listRetryPending"); retry.setAccessible(true);
            assertTrue(connected.getBoolean(activity)); assertFalse(retry.getBoolean(activity));
        });
    }

    public void testListRetryPolicyRejectsPairingPermissionAndProtocolFailures() throws Exception {
        var routeField = EmbeddedNetwork.class.getDeclaredField("route"); routeField.setAccessible(true);
        Object originalRoute = routeField.get(null);
        var retryable = MainActivity.class.getDeclaredMethod("retryableListFailure", Exception.class); retryable.setAccessible(true);
        try {
            ui(() -> routeField.set(null, new NetworkRoute("online", "links")));
            assertTrue((Boolean) retryable.invoke(null, new java.net.SocketTimeoutException()));
            assertTrue((Boolean) retryable.invoke(null, ConnectionFailure.failure(ConnectionFailure.Code.NETWORK_STARTING, null)));
            for (int status : new int[] {400, 401, 403, 404, 409})
                assertFalse("HTTP " + status + " must not be retried", (Boolean) retryable.invoke(null, new RemoteApi.Failure(status)));
            for (int status : new int[] {408, 429, 500, 502, 503, 504})
                assertTrue("HTTP " + status + " should be retried", (Boolean) retryable.invoke(null, new RemoteApi.Failure(status)));
            for (ConnectionFailure.Code code : new ConnectionFailure.Code[] {ConnectionFailure.Code.LOGIN_REQUIRED,
                    ConnectionFailure.Code.DEVICE_APPROVAL_REQUIRED, ConnectionFailure.Code.NETWORK_STOPPED,
                    ConnectionFailure.Code.PROTOCOL_ERROR, ConnectionFailure.Code.INVALID_CREDENTIAL})
                assertFalse(code.name(), (Boolean) retryable.invoke(null, ConnectionFailure.failure(code, null)));
        } finally {
            ui(() -> routeField.set(null, originalRoute));
        }
    }
}
