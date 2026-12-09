package app.camellia.mobile;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Resolves wire history updates before the UI can coalesce frames. */
final class RemoteHistorySync {
    private JSONObject page;

    RemoteHistorySync(JSONObject cached) { page = cached; }

    static String version(JSONObject snapshot) {
        String value = snapshot == null ? "" : snapshot.optString("historyVersion", "");
        return value.matches("[a-f0-9]{64}") ? value : "";
    }

    static final class MissingBase extends IOException {
        MissingBase() { super("History update has no matching cached page"); }
    }

    static String checkpoint(JSONObject snapshot) {
        String value = snapshot == null ? "" : snapshot.optString("historyResume", "");
        return value.matches("[a-f0-9-]{36}\\.\\d{1,16}") ? value : "";
    }

    JSONObject apply(JSONObject snapshot, boolean first) throws IOException {
        JSONArray incoming = snapshot.optJSONArray("messages");
        JSONArray cached = page == null ? null : page.optJSONArray("messages");
        try {
            if (snapshot.opt("historyAppendFrom") instanceof String base) {
                if (cached == null || !base.equals(checkpoint(page)) || incoming == null || checkpoint(snapshot).isEmpty())
                    throw new MissingBase();
                JSONObject merged = copy(snapshot);
                merged.remove("historyAppendFrom");
                mergePage(merged, cached, incoming, page.opt("nextBefore"));
                page = merged;
                return merged;
            }
            if (incoming != null) {
                page = snapshot;
            } else if (first && !version(snapshot).isEmpty()) {
                String version = snapshot.optString("historyVersion", "");
                if (cached == null || !version.equals(version(page)))
                    throw new MissingBase();
                JSONObject merged = copy(snapshot);
                page = merged.put("messages", cached).put("nextBefore", page.opt("nextBefore"));
                return merged;
            }
            return snapshot;
        } catch (JSONException error) {
            throw new IOException("Invalid history update", error);
        }
    }

    static JSONObject copy(JSONObject value) throws JSONException {
        JSONObject copy = new JSONObject();
        var keys = value.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            copy.put(key, value.opt(key));
        }
        return copy;
    }

    private static void mergePage(JSONObject snapshot, JSONArray cached, JSONArray incoming, Object before) throws JSONException {
        JSONArray newestFirst = new JSONArray();
        long bytes = 0;
        int total = cached.length() + incoming.length();
        for (int index = total - 1; index >= 0 && newestFirst.length() < 200; index--) {
            JSONObject row = index < cached.length() ? cached.getJSONObject(index) : incoming.getJSONObject(index - cached.length());
            bytes += row.toString().getBytes(StandardCharsets.UTF_8).length;
            if (newestFirst.length() > 0 && bytes > 2 * 1024 * 1024) break;
            newestFirst.put(row);
        }
        JSONArray result = new JSONArray();
        for (int index = newestFirst.length() - 1; index >= 0; index--) result.put(newestFirst.getJSONObject(index));
        if (result.length() < total) before = result.getJSONObject(0).getLong("seq");
        snapshot.put("messages", result).put("nextBefore", before);
    }
}
