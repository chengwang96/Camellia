package app.camellia.mobile;

import java.io.IOException;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class RemoteHistorySyncTest {
    private static final String GENERATION = "11111111-1111-1111-1111-111111111111.";
    private static final String VERSION = "a".repeat(64);

    @Test public void cacheCanResumeAcrossConnectionsAndKeepsTheOlderCursor() throws Exception {
        JSONObject cached = new JSONObject().put("historyResume", GENERATION + "8").put("historyVersion", VERSION)
            .put("messages", new JSONArray().put(new JSONObject().put("seq", 8))).put("nextBefore", 8);
        var sync = new RemoteHistorySync(cached);
        JSONObject metadata = new JSONObject().put("historyVersion", VERSION).put("historyResume", GENERATION + "8");
        assertEquals(8, sync.apply(metadata, true).getJSONArray("messages").getJSONObject(0).getInt("seq"));
        assertFalse("Wire metadata is left intact for subsequent deltas", metadata.has("messages"));
        JSONObject append = new JSONObject().put("historyAppendFrom", GENERATION + "8").put("historyResume", GENERATION + "9")
            .put("messages", new JSONArray().put(new JSONObject().put("seq", 9)));
        JSONObject merged = sync.apply(append, false);
        assertEquals(2, merged.getJSONArray("messages").length());
        assertEquals(9, merged.getJSONArray("messages").getJSONObject(1).getInt("seq"));
        assertEquals(8, merged.getInt("nextBefore"));
        assertFalse(merged.has("historyAppendFrom"));
        assertThrows(IOException.class, () -> new RemoteHistorySync(null).apply(append, true));
    }

    @Test public void replacementBecomesTheOnlyBaseForLaterAppends() throws Exception {
        var sync = new RemoteHistorySync(null);
        JSONObject replacement = new JSONObject().put("historyReset", true).put("historyResume", GENERATION + "9")
            .put("messages", new JSONArray().put(new JSONObject().put("seq", 9))).put("nextBefore", JSONObject.NULL);
        assertSame(replacement, sync.apply(replacement, true));
        JSONObject append = new JSONObject().put("historyAppendFrom", GENERATION + "9").put("historyResume", GENERATION + "10")
            .put("messages", new JSONArray().put(new JSONObject().put("seq", 10)));
        assertEquals(2, sync.apply(append, false).getJSONArray("messages").length());
        assertThrows(IOException.class, () -> sync.apply(append, false));
    }
}
