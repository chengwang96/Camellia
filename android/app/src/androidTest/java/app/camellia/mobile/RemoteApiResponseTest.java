package app.camellia.mobile;

import android.test.InstrumentationTestCase;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.*;
import org.json.JSONObject;

public class RemoteApiResponseTest extends InstrumentationTestCase {
    public void testNativeUnicodeAtTheExactByteLimit() throws Exception {
        byte[] body = "{\"text\":\"中文 😀\"}".getBytes(StandardCharsets.UTF_8);
        assertEquals("中文 😀", RemoteApi.readJson(new ByteArrayInputStream(body), body.length, () -> false).getString("text"));
    }

    public void testHttpPrefetchRejectsLargeBodyAndNormalJsonStillLoadsIt() throws Exception {
        var context = getInstrumentation().getTargetContext(); EmbeddedNetwork.initialize(context);
        boolean old = EmbeddedNetwork.enabled(); EmbeddedNetwork.setEnabled(false);
        String text = "x".repeat(RemotePrefetch.RESPONSE_LIMIT + 1024); byte[] body = ("{\"text\":\"" + text + "\"}").getBytes(StandardCharsets.UTF_8);
        try {
            try (Server server = new Server(body)) {
                RemoteApi client = client(server);
                try { client.json("/v1/status", null, null, RemotePrefetch.RESPONSE_LIMIT); fail("Oversized prefetch should be skipped"); }
                catch (IOException expected) { assertTrue(expected.getMessage().contains("oversized")); }
                finally { client.cancel(); }
            }
            try (Server server = new Server(body)) {
                RemoteApi client = client(server);
                try { assertEquals(text.length(), client.json("/v1/status", null, null).getString("text").length()); }
                finally { client.cancel(); }
            }
        } finally { EmbeddedNetwork.setEnabled(old); }
    }

    public void testConversationEventsForwardCompleteHeartbeatsAlongsideSnapshots() throws Exception {
        var context = getInstrumentation().getTargetContext(); EmbeddedNetwork.initialize(context);
        boolean old = EmbeddedNetwork.enabled(); EmbeddedNetwork.setEnabled(false);
        String id = "00000000-0000-0000-0000-000000000001";
        byte[] body = (": heartbeat\n\nevent: snapshot\ndata: {\"conversation\":{\"id\":\"" + id
            + "\"},\"messages\":[]}\n\n:heartbeat\n\n").getBytes(StandardCharsets.UTF_8);
        try (Server server = new Server(body, "text/event-stream")) {
            RemoteApi client = client(server); client.incremental(true);
            var snapshots = new java.util.concurrent.atomic.AtomicInteger();
            var heartbeats = new java.util.concurrent.atomic.AtomicInteger();
            try {
                client.events(id, "a".repeat(43), value -> {
                    assertEquals(id, value.optJSONObject("conversation").optString("id")); snapshots.incrementAndGet();
                }, heartbeats::incrementAndGet);
                assertEquals(1, snapshots.get()); assertEquals(2, heartbeats.get());
                assertEquals("GET /v1/conversations/" + id + "/events?incremental=1 HTTP/1.1", server.requestLine);
            } finally { client.cancel(); }
        } finally { EmbeddedNetwork.setEnabled(old); }
    }

    public void testConversationEventsIncludeTheSyncedHistoryVersion() throws Exception {
        var context = getInstrumentation().getTargetContext(); EmbeddedNetwork.initialize(context);
        boolean old = EmbeddedNetwork.enabled(); EmbeddedNetwork.setEnabled(false);
        String id = "00000000-0000-0000-0000-000000000001", version = "a".repeat(64);
        byte[] body = ("event: snapshot\ndata: {\"conversation\":{\"id\":\"" + id
            + "\"},\"historyVersion\":\"" + version + "\"}\n\n").getBytes(StandardCharsets.UTF_8);
        try (Server server = new Server(body, "text/event-stream")) {
            RemoteApi client = client(server); client.incremental(true); client.historyVersion(version);
            var snapshots = new java.util.concurrent.atomic.AtomicInteger();
            try {
                client.events(id, "a".repeat(43), value -> {
                    assertFalse(value.has("messages")); assertEquals(version, value.optString("historyVersion")); snapshots.incrementAndGet();
                });
                assertEquals(1, snapshots.get());
                assertEquals("GET /v1/conversations/" + id + "/events?incremental=1&historyVersion=" + version + " HTTP/1.1", server.requestLine);
            } finally { client.cancel(); }
        } finally { EmbeddedNetwork.setEnabled(old); }
    }

    public void testConversationEventsApplyNegotiatedLiveDeltas() throws Exception {
        var context = getInstrumentation().getTargetContext(); EmbeddedNetwork.initialize(context);
        boolean old = EmbeddedNetwork.enabled(); EmbeddedNetwork.setEnabled(false);
        String id = "00000000-0000-0000-0000-000000000001";
        String full = "{\"instanceId\":\"server\",\"cursor\":1,\"conversation\":{\"id\":\"" + id
            + "\"},\"settings\":{\"model\":\"fixture\"},\"live\":{\"runId\":7,\"eventSeq\":1,\"text\":\"Hello\",\"process\":[{\"type\":\"tool\",\"text\":\"ready\"}]}}";
        String patch = "{\"instanceId\":\"server\",\"cursor\":2,\"delta\":true,\"live\":{\"runId\":7,\"eventSeq\":2,\"textDelta\":\" world\",\"textBaseLength\":5,\"baseEventSeq\":1}}";
        byte[] body = ("event: snapshot\ndata: " + full + "\n\nevent: snapshot\ndata: " + patch + "\n\n").getBytes(StandardCharsets.UTF_8);
        try (Server server = new Server(body, "text/event-stream")) {
            RemoteApi client = client(server); client.incremental(true); client.liveDelta(true);
            var snapshots = new java.util.concurrent.atomic.AtomicInteger();
            var latest = new java.util.concurrent.atomic.AtomicReference<JSONObject>();
            try {
                client.events(id, "a".repeat(43), value -> { latest.set(value); snapshots.incrementAndGet(); });
                assertEquals(2, snapshots.get());
                assertEquals("Hello world", latest.get().getJSONObject("live").getString("text"));
                assertEquals(1, latest.get().getJSONObject("live").getJSONArray("process").length());
                assertEquals("fixture", latest.get().getJSONObject("settings").getString("model"));
                assertEquals("GET /v1/conversations/" + id + "/events?incremental=1&delta=live-v1 HTTP/1.1", server.requestLine);
            } finally { client.cancel(); }
        } finally { EmbeddedNetwork.setEnabled(old); }
    }

    static RemoteApi client(Server server) throws Exception {
        RemoteApi client = new RemoteApi("http://100.80.1.2:" + server.socket.getLocalPort());
        // This private fixture alone uses loopback; the production Endpoint validator remains unchanged.
        var endpoint = RemoteApi.class.getDeclaredField("endpoint"); endpoint.setAccessible(true);
        var origin = Endpoint.class.getDeclaredField("origin"); origin.setAccessible(true);
        origin.set(endpoint.get(client), "http://127.0.0.1:" + server.socket.getLocalPort()); return client;
    }
    static final class Server implements AutoCloseable {
        final ServerSocket socket = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        final ExecutorService worker = Executors.newSingleThreadExecutor(); final Future<?> served;
        volatile String requestLine, authorization;
        Server(byte[] body) throws IOException { this(body, "application/json"); }
        Server(byte[] body, String contentType) throws IOException {
            served = worker.submit(() -> {
                try (Socket peer = socket.accept()) {
                    peer.setSoTimeout(5000);
                    BufferedReader input = new BufferedReader(new InputStreamReader(peer.getInputStream(), StandardCharsets.US_ASCII));
                    requestLine = input.readLine();
                    String line; while ((line = input.readLine()) != null && !line.isEmpty()) {
                        if (line.startsWith("Authorization: ")) authorization = line.substring("Authorization: ".length());
                    }
                    OutputStream output = peer.getOutputStream();
                    output.write(("HTTP/1.1 200 OK\r\nContent-Type: " + contentType + "\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                    output.write(body); output.flush();
                } catch (IOException expectedWhenClientStopsReading) { }
            });
        }
        @Override public void close() throws Exception {
            socket.close(); worker.shutdown(); served.get(5, TimeUnit.SECONDS); assertTrue(worker.awaitTermination(5, TimeUnit.SECONDS));
        }
    }
}
