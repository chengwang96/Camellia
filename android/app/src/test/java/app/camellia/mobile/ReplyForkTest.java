package app.camellia.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.json.JSONObject;
import org.junit.Test;

public class ReplyForkTest {
    @Test public void completedReplyWithRequestBecomesForkable() {
        assertTrue(MainActivity.replyForkAvailable(true, true, 7, 8));
        assertTrue(MainActivity.replyForkAvailable(true, true, 1, 2));
    }

    @Test public void readOnlyRunningAndIncompleteBoundariesStayDisabled() {
        assertFalse(MainActivity.replyForkAvailable(false, true, 7, 8));
        assertFalse(MainActivity.replyForkAvailable(true, false, 7, 8));
        assertFalse(MainActivity.replyForkAvailable(true, true, 0, 8));
        assertFalse(MainActivity.replyForkAvailable(true, true, 7, 0));
    }

    @Test public void payloadCarriesTheExactReplyBoundary() throws Exception {
        JSONObject payload = MainActivity.replyForkPayload(
            new JSONObject().put("action", "fork").put("requestId", "request"),
            40, 21, 22);
        assertEquals("fork", payload.getString("action"));
        assertEquals(40, payload.getLong("expectedSeq"));
        assertEquals(21, payload.getLong("userSeq"));
        assertEquals(22, payload.getLong("assistantSeq"));
    }
}
