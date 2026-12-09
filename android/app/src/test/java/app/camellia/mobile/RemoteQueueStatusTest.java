package app.camellia.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class RemoteQueueStatusTest {
    private static JSONObject entry(String id, String source, String state) throws Exception {
        return new JSONObject().put("id", id).put("source", source).put("state", state)
            .put("text", id);
    }

    @Test public void phasePrioritisesPausedAndFailureOverOrdinaryBusyWork() throws Exception {
        JSONArray queue = new JSONArray().put(entry("next", "mobile", "queued"));
        assertEquals(RemoteQueueStatus.Phase.READY, RemoteQueueStatus.phase(queue, false, false, false));
        assertEquals(RemoteQueueStatus.Phase.WAITING, RemoteQueueStatus.phase(queue, true, false, false));
        assertEquals(RemoteQueueStatus.Phase.GOAL, RemoteQueueStatus.phase(queue, false, true, false));
        assertEquals(RemoteQueueStatus.Phase.SUBMITTING, RemoteQueueStatus.phase(queue, true, false, true));
        queue.put(entry("later", "desktop", "failed"));
        assertTrue(RemoteQueueStatus.hasFailed(queue));
        assertEquals(RemoteQueueStatus.Phase.PAUSED, RemoteQueueStatus.phase(queue, false, true, false));
        assertEquals(RemoteQueueStatus.Phase.EMPTY, RemoteQueueStatus.phase(new JSONArray(), true, true, true));
    }

    @Test public void waitingCopiesNameTheCurrentTargetAndKeepOrder() throws Exception {
        JSONArray queue = new JSONArray()
            .put(entry("first", "mobile", "queued"))
            .put(entry("second", "desktop", "queued"));
        assertEquals("Waiting for the current task",
            RemoteQueueStatus.phaseLabel(RemoteQueueStatus.Phase.WAITING, false));
        assertEquals("等待当前任务结束",
            RemoteQueueStatus.phaseLabel(RemoteQueueStatus.Phase.WAITING, true));
        assertEquals("Next to send", RemoteQueueStatus.state(queue.getJSONObject(0), 0, false, false, false));
        assertEquals("Queued", RemoteQueueStatus.state(queue.getJSONObject(1), 1, false, false, false));
        assertEquals("Waiting for the current task",
            RemoteQueueStatus.state(queue.getJSONObject(1), 1, true, false, false));
        assertEquals("Waiting for the goal",
            RemoteQueueStatus.state(queue.getJSONObject(1), 1, false, true, false));
        assertEquals("Mobile · Sending", "Mobile · " + RemoteQueueStatus.state(
            entry("first", "mobile", "starting"), 0, true, true, false));
    }

    @Test public void countsAndErrorsDoNotDependOnTheFirstMessage() throws Exception {
        JSONArray queue = new JSONArray()
            .put(entry("first", "mobile", "queued"))
            .put(entry("second", "desktop", "queued"));
        assertEquals("1 mobile · 1 computer", RemoteQueueStatus.counts(queue, false));
        assertEquals("手机 1 · 电脑 1", RemoteQueueStatus.counts(queue, true));
        queue.put(new JSONObject().put("id", "empty"));
        assertFalse(RemoteQueueStatus.hasFailed(queue));
        assertEquals("", RemoteQueueStatus.error(queue));
        queue.put(new JSONObject().put("id", "failed").put("state", "paused").put("error", "Computer restarted."));
        assertEquals("Computer restarted.", RemoteQueueStatus.error(queue));
    }

    @Test public void pausedCopyStillDistinguishesSubmittingFromARealPause() {
        assertEquals("Updating the queue",
            RemoteQueueStatus.phaseLabel(RemoteQueueStatus.Phase.SUBMITTING, false));
        assertEquals("Queue paused",
            RemoteQueueStatus.phaseLabel(RemoteQueueStatus.Phase.PAUSED, false));
    }

    @Test public void anEntryBeingEditedIsVisibleAndIsNotReportedAsStarting() throws Exception {
        JSONArray queue = new JSONArray().put(entry("leased", "desktop", "editing").put("editingBy", "desktop"));
        assertTrue(RemoteQueueStatus.isEditing(queue, "leased"));
        assertFalse(RemoteQueueStatus.isEditing(queue, "another"));
        assertEquals("Editing on computer", RemoteQueueStatus.state(queue.getJSONObject(0), 0, false, false, false));
        assertEquals("电脑上正在编辑", RemoteQueueStatus.state(queue.getJSONObject(0), 0, false, false, true));
    }
}
