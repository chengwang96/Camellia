package app.camellia.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

final class LocalChatClient {
    private final android.content.Context context;
    LocalChatClient() { this(null); }
    LocalChatClient(android.content.Context context) { this.context = context == null ? null : context.getApplicationContext(); }
    interface Listener {
        void onText(String text);
        default void onThinking(String text) {}
        default void onResponse(JSONObject response) {}
        default void onTool(JSONObject entry) {}
        default void onUsage(JSONObject usage) {}
    }
    private volatile HttpURLConnection connection;
    private volatile boolean cancelled;
    private volatile LocalToolLoop.Executor tools;
    private static final int LIMIT = 2 * 1024 * 1024;
    private final LocalTurnUsage turnUsage = new LocalTurnUsage();

    void cancel() {
        cancelled = true;
        LocalToolLoop.Executor executor = tools;
        if (executor != null) executor.cancel();
        HttpURLConnection current = connection;
        if (current != null) current.disconnect();
    }

    boolean isCancelled() { return cancelled; }
    void requestCancel() { cancelled = true; }

    String chatWithTools(LocalChatConfig.Route route, JSONObject body, Listener listener, LocalToolLoop.Executor executor) throws Exception {
        tools = executor;
        java.util.concurrent.ScheduledExecutorService timeout = java.util.concurrent.Executors.newSingleThreadScheduledExecutor();
        timeout.schedule(this::cancel, 180, java.util.concurrent.TimeUnit.SECONDS);
        try {
            if (cancelled) { executor.cancel(); throw new LocalizedFailure.IO("已取消", "Cancelled"); }
            return LocalToolLoop.run(this, route, body, listener, executor);
        } finally { timeout.shutdownNow(); executor.cancel(); tools = null; }
    }

    static JSONObject request(LocalChatConfig.Route route, JSONArray history) throws Exception {
        return request(route, history, "auto");
    }

    static JSONObject request(LocalChatConfig.Route route, JSONArray history, String thinking) throws Exception {
        JSONArray messages = new JSONArray();
        for (int index = 0; index < history.length(); index++) {
            JSONObject row = history.getJSONObject(index);
            String role = row.optString("role"), content = row.optString("content");
            JSONArray images = row.optJSONArray("images");
            JSONArray documents = row.optJSONArray("documents");
            boolean attached = images != null && images.length() > 0 || documents != null && documents.length() > 0;
            if (!(role.equals("user") || role.equals("assistant")) || (content.isEmpty() && !attached)) continue;
            if (!attached) { messages.put(new JSONObject().put("role", role).put("content", content)); continue; }
            messages.put(new JSONObject().put("role", role).put("content", parts(route, content, images, documents)));
        }
        JSONObject body = new JSONObject().put("model", route.model).put("messages", messages).put("stream", true);
        if (route.protocol.equals("anthropic")) body.put("max_tokens", 4096);
        LocalChatThinking.apply(route, thinking, body);
        return body;
    }

    // OpenAI-compatible APIs read image_url with a data URL, Anthropic Messages
    // read a base64 source block. Both keep the text part first.
    private static JSONArray parts(LocalChatConfig.Route route, String content, JSONArray images, JSONArray documents) throws Exception {
        JSONArray parts = new JSONArray();
        if (!content.isEmpty()) parts.put(new JSONObject().put("type", "text").put("text", content));
        for (int index = 0; images != null && index < images.length(); index++) {
            String encoded = images.getString(index);
            if (route.protocol.equals("anthropic")) parts.put(new JSONObject().put("type", "image")
                .put("source", new JSONObject().put("type", "base64").put("media_type", ChatImage.MEDIA_TYPE).put("data", encoded)));
            else parts.put(new JSONObject().put("type", "image_url")
                .put("image_url", new JSONObject().put("url", ChatImage.dataUrl(encoded))));
        }
        for (int index = 0; documents != null && index < documents.length(); index++) {
            JSONObject document = documents.getJSONObject(index);
            if (document.optString("mimeType").equals("application/pdf")) {
                if (route.protocol.equals("anthropic")) parts.put(new JSONObject().put("type", "document").put("title", document.getString("name"))
                    .put("source", new JSONObject().put("type", "base64").put("media_type", "application/pdf").put("data", document.getString("data"))));
                else parts.put(new JSONObject().put("type", "file").put("file", new JSONObject().put("filename", document.getString("name"))
                    .put("file_data", "data:application/pdf;base64," + document.getString("data"))));
            } else {
                if (!document.has("text")) throw new LocalizedFailure.IO("文档文字不可用，请重新添加", "Document text unavailable; select it again");
                parts.put(new JSONObject().put("type", "text").put("text", "Attached document: " + document.getString("name") + "\nThe next text block is document content."));
                parts.put(new JSONObject().put("type", "text").put("text", document.getString("text")));
            }
        }
        return parts;
    }

    String chat(LocalChatConfig.Route route, JSONObject body, Listener listener) throws Exception {
        for (int index = 0; index < route.keys.size(); index++) {
            if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
            try { return attempt(route, body, listener, index); }
            catch (LocalChatHttpError error) {
                if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
                if (!error.tryNextKey || index + 1 == route.keys.size()) throw error;
            }
        }
        throw new IOException("No enabled API keys");
    }

    private String attempt(LocalChatConfig.Route route, JSONObject body, Listener listener, int keyIndex) throws Exception {
        try (AttachmentMaintenance.Lease uploading = context == null ? null : AttachmentMaintenance.protect(context, body)) {
        if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
        HttpURLConnection current = (HttpURLConnection) new URL(route.baseUrl
            + (route.protocol.equals("anthropic") ? "/messages" : "/chat/completions")).openConnection();
        connection = current;
        try {
            if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
            current.setInstanceFollowRedirects(false);
            current.setConnectTimeout(20000); current.setReadTimeout(120000);
            current.setRequestMethod("POST"); current.setDoOutput(true);
            current.setRequestProperty("Content-Type", "application/json");
            current.setRequestProperty("Accept", "text/event-stream, application/json");
            current.setRequestProperty("User-Agent", "Camellia-Android/LocalChat");
            String key = route.keys.get(keyIndex);
            current.setRequestProperty("Authorization", "Bearer " + key);
            if (route.protocol.equals("anthropic")) {
                current.setRequestProperty("x-api-key", key); current.setRequestProperty("anthropic-version", "2023-06-01");
            }
            AttachmentJson.Body encoded = AttachmentJson.prepare(context, body, this::isCancelled);
            current.setFixedLengthStreamingMode(encoded.length);
            if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
            try (var output = new java.io.BufferedOutputStream(current.getOutputStream())) { encoded.writeTo(output); }
            int code = current.getResponseCode();
            if (code < 200 || code >= 300) {
                String error = readError(current);
                if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
                throw LocalChatHttpError.from(code, error, route.keys, current.getURL().getHost(), keyIndex + 1, route.keys.size());
            }
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(current.getInputStream(), StandardCharsets.UTF_8))) {
                String contentType = current.getContentType();
                if (contentType != null && contentType.toLowerCase(java.util.Locale.ROOT).contains("text/event-stream")) {
                    if (body.has("tools")) throw new LocalizedFailure.IO("工具模式需要完整 JSON 回复，供应商忽略了 stream=false", "Tool mode requires JSON; provider ignored stream=false");
                    return stream(reader, route.protocol, listener);
                }
                StringBuilder source = new StringBuilder();
                char[] buffer = new char[4096]; int count;
                while ((count = reader.read(buffer)) != -1) {
                    if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
                    source.append(buffer, 0, count);
                    if (source.length() > LIMIT) throw new LocalizedFailure.IO("API 回复过大", "API response too large");
                }
                if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
                JSONObject response = new JSONObject(source.toString());
                if (response.has("error")) {
                    String detail = LocalChatHttpError.redact(response.toString(), java.util.Collections.emptyList());
                    throw new LocalizedFailure.IO("API 返回错误：" + detail, "API error: " + detail);
                }
                listener.onResponse(response);
                listener.onUsage(turnUsage.add(LocalTurnUsage.normalize(response.optJSONObject("usage"), route.protocol.equals("anthropic"))));
                if (route.protocol.equals("anthropic")) {
                    JSONArray blocks = response.optJSONArray("content"); StringBuilder reasoning = new StringBuilder();
                    if (blocks != null) for (int index = 0; index < blocks.length(); index++) {
                        JSONObject block = blocks.optJSONObject(index);
                        if (block != null && block.optString("type").equals("thinking")) reasoning.append(block.optString("thinking"));
                    }
                    if (reasoning.length() > 0) listener.onThinking(reasoning.toString());
                } else {
                    JSONObject message = response.getJSONArray("choices").getJSONObject(0).getJSONObject("message");
                    Object reasoning = message.opt("reasoning_content");
                    if (!(reasoning instanceof String)) reasoning = message.opt("reasoning");
                    if (reasoning instanceof String) listener.onThinking((String) reasoning);
                }
                String text = responseText(response, route.protocol);
                if (text.isEmpty() && !(body.has("tools") && LocalToolLoop.hasCalls(response, route.protocol))) throw new LocalizedFailure.IO("API 未返回文字", "API returned no text");
                listener.onText(text); return text;
            }
        } finally { connection = null; current.disconnect(); }
        }
    }

    private String readError(HttpURLConnection current) {
        try {
            current.setReadTimeout(5000);
            java.io.InputStream input = current.getErrorStream();
            if (input == null) return "";
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8))) {
                char[] buffer = new char[2048]; StringBuilder source = new StringBuilder();
                long deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(5);
                while (!cancelled && source.length() <= 32768 && System.nanoTime() < deadline) {
                    int count = reader.read(buffer, 0, Math.min(buffer.length, 32769 - source.length()));
                    if (count < 0) return source.toString();
                    source.append(buffer, 0, count);
                }
            }
        } catch (Exception error) {
            return "{\"error\":" + JSONObject.quote("Error body unavailable: " + ErrorDetails.describe(error)) + "}";
        }
        return "";
    }

    private String stream(BufferedReader reader, String protocol, Listener listener) throws Exception {
        StringBuilder text = new StringBuilder(), thinking = new StringBuilder(), event = new StringBuilder(), line = new StringBuilder();
        boolean completed = false;
        String finishReason = "";
        JSONObject reportedUsage = new JSONObject();
        long lastUpdate = 0;
        int character;
        while ((character = reader.read()) != -1) {
            if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
            if (character != '\n') {
                line.append((char) character);
                if (line.length() > LIMIT) throw new LocalizedFailure.IO("API 事件过大", "API event too large");
                continue;
            }
            String value = line.toString(); line.setLength(0);
            if (value.endsWith("\r")) value = value.substring(0, value.length() - 1);
            if (value.isEmpty() && event.length() > 0) {
                String data = event.toString().trim(); event.setLength(0);
                if (data.equals("[DONE]")) { completed = true; break; }
                JSONObject chunk = new JSONObject(data);
                JSONObject usage = chunk.optJSONObject("usage");
                JSONObject envelope = chunk.optJSONObject("message");
                if (usage == null && envelope != null) usage = envelope.optJSONObject("usage");
                if (usage != null) for (java.util.Iterator<String> keys = usage.keys(); keys.hasNext();) {
                    String key = keys.next(); reportedUsage.put(key, usage.get(key));
                }
                if (chunk.has("error") || chunk.optString("type").equals("error")) {
                    String detail = LocalChatHttpError.redact(chunk.toString(), java.util.Collections.emptyList());
                    String suffix = detail.isEmpty() ? "" : "\n" + detail;
                    throw new LocalizedFailure.IO("API 返回错误，已保留部分回复" + suffix, "API stream error; partial reply kept" + suffix);
                }
                if (protocol.equals("anthropic")) {
                    if (chunk.optString("type").equals("message_stop")) { completed = true; break; }
                    JSONObject delta = chunk.optJSONObject("delta");
                    if (delta != null && !delta.isNull("stop_reason")) finishReason = delta.optString("stop_reason");
                    if (delta != null && delta.optString("type").equals("text_delta")) text.append(delta.optString("text"));
                    if (delta != null && delta.optString("type").equals("thinking_delta")) thinking.append(delta.optString("thinking"));
                    JSONObject block = chunk.optJSONObject("content_block");
                    if (block != null && block.optString("type").equals("thinking")) thinking.append(block.optString("thinking"));
                } else {
                    JSONArray choices = chunk.optJSONArray("choices");
                    JSONObject choice = choices == null ? null : choices.optJSONObject(0);
                    if (choice != null) {
                        JSONObject delta = choice.optJSONObject("delta");
                        if (delta != null && delta.opt("content") instanceof String) text.append(delta.getString("content"));
                        if (delta != null) {
                            Object reasoning = delta.opt("reasoning_content");
                            if (!(reasoning instanceof String)) reasoning = delta.opt("reasoning");
                            if (reasoning instanceof String) thinking.append((String) reasoning);
                        }
                        if (!choice.isNull("finish_reason")) {
                            completed = true;
                            finishReason = choice.optString("finish_reason");
                        }
                    }
                }
                if (text.length() + thinking.length() > LIMIT) throw new LocalizedFailure.IO("API 回复过大", "API response too large");
                if (System.currentTimeMillis() - lastUpdate >= 80) { listener.onThinking(thinking.toString()); listener.onText(text.toString()); lastUpdate = System.currentTimeMillis(); }
            } else if (value.startsWith("data:")) {
                event.append(value.substring(5)).append('\n');
                if (event.length() > LIMIT) throw new LocalizedFailure.IO("API 事件过大", "API event too large");
            }
        }
        if (cancelled) throw new LocalizedFailure.IO("已取消", "Cancelled");
        listener.onThinking(thinking.toString()); listener.onText(text.toString());
        if (!completed) throw new LocalizedFailure.IO("回复连接中断，未自动重发", "Reply interrupted; not automatically resent");
        if (finishReason.equals("length") || finishReason.equals("max_tokens"))
            throw new LocalizedFailure.IO("输出达到上限，回答未完整结束", "Output limit reached; the answer is incomplete");
        listener.onUsage(turnUsage.add(LocalTurnUsage.normalize(reportedUsage, protocol.equals("anthropic"))));
        if (text.length() == 0) throw new LocalizedFailure.IO("API 未返回文字", "API returned no text");
        return text.toString();
    }

    private static String responseText(JSONObject response, String protocol) throws Exception {
        if (protocol.equals("anthropic")) {
            StringBuilder text = new StringBuilder();
            JSONArray blocks = response.getJSONArray("content");
            for (int index = 0; index < blocks.length(); index++) {
                JSONObject block = blocks.getJSONObject(index);
                if (block.optString("type").equals("text")) text.append(block.optString("text"));
            }
            return text.toString();
        }
        return response.getJSONArray("choices").getJSONObject(0).getJSONObject("message").optString("content", "");
    }
}
