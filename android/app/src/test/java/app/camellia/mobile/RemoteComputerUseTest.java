package app.camellia.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class RemoteComputerUseTest {
    private JSONObject task() throws Exception {
        return new JSONObject()
            .put("taskId", "task-1")
            .put("kind", "web")
            .put("status", "awaiting_approval")
            .put("title", "Open the dashboard")
            .put("goal", "Read the latest totals")
            .put("fingerprint", "fingerprint-1")
            .put("actionable", true)
            .put("target", new JSONObject().put("kind", "web").put("url", "https://example.com/app"))
            .put("timeline", new JSONArray().put(new JSONObject().put("at", 1).put("action", "start").put("result", "awaiting_approval")));
    }

    @Test public void approvalAndConfirmationAreTheOnlyActionableStates() throws Exception {
        JSONObject value = task();
        assertTrue(RemoteComputerUse.needsAction(value));
        assertTrue(RemoteComputerUse.awaitingApproval(value));
        assertEquals("Waiting for computer-use approval", RemoteComputerUse.title(value, false));
        value.put("status", "running");
        assertFalse(RemoteComputerUse.needsAction(value));
        value.put("confirmation", new JSONObject().put("id", "confirm-1").put("kind", "origin")
            .put("origin", "https://other.test").put("url", "https://other.test/page"));
        assertTrue(RemoteComputerUse.needsAction(value));
        assertEquals("Allow this website?", RemoteComputerUse.title(value, false));
        assertEquals("https://other.test/page", RemoteComputerUse.confirmationTarget(value));
    }

    @Test public void desktopTargetAndUploadFilesAreBoundedAndReadable() throws Exception {
        JSONObject value = task().put("kind", "desktop")
            .put("target", new JSONObject().put("kind", "desktop").put("app", "Notepad").put("pid", 42).put("windowId", 7))
            .put("confirmation", new JSONObject().put("id", "confirm-2").put("kind", "upload")
                .put("filePaths", new JSONArray().put("C:\\work\\report.csv").put("C:\\work\\image.png")));
        assertEquals("Notepad · PID 42 · Window 7", RemoteComputerUse.target(value, false));
        assertTrue(RemoteComputerUse.isDesktop(value));
        assertFalse(RemoteComputerUse.isWeb(value));
        assertEquals("C:\\work\\report.csv\nC:\\work\\image.png", RemoteComputerUse.confirmationTarget(value));
    }

    @Test public void missingTasksNeverLookActionable() throws Exception {
        assertFalse(RemoteComputerUse.present(null));
        assertFalse(RemoteComputerUse.needsAction(new JSONObject()));
        assertEquals("", RemoteComputerUse.title(null, true));
        assertEquals("", RemoteComputerUse.target(null, true));
        assertEquals("", RemoteComputerUse.confirmationTarget(null));
        assertEquals("", RemoteComputerUse.currentStep(null, true));
    }
}
