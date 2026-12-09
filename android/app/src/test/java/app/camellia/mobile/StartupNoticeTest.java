package app.camellia.mobile;

import org.junit.Test;
import static org.junit.Assert.*;

/**
 * The launch page must name what is actually happening without claiming a
 * sign-in or a connection before one is known.
 */
public class StartupNoticeTest {
    @Test public void freshInstallWalksPreparationBeforeSignIn() {
        assertEquals(StartupNotice.Stage.PREPARING,
            StartupNotice.stage(false, true, false, "", false, false));
        assertEquals("准备网络组件", StartupNotice.label(false, true, false, "", false, false, true));
        assertFalse(StartupNotice.settled(false, true, false, "", false, false));
    }

    @Test public void existingIdentityDoesNotAskForSignIn() {
        assertEquals(StartupNotice.Stage.STARTING,
            StartupNotice.stage(true, true, false, "", false, false));
        assertEquals("启动内置网络", StartupNotice.label(true, true, false, "", false, false, true));
    }

    @Test public void runningNodeIsReadyBeforeAnyDesktopResponse() {
        assertEquals(StartupNotice.Stage.READY,
            StartupNotice.stage(true, true, false, "Running", false, false));
        assertTrue(StartupNotice.settled(true, true, false, "Running", false, false));
    }

    @Test public void externalModeHasNothingToWaitFor() {
        assertEquals(StartupNotice.Stage.READY,
            StartupNotice.stage(false, false, true, "", false, false));
        assertTrue(StartupNotice.settled(false, false, true, "", false, false));
    }

    @Test public void loginAndFailureAreExplicitTerminalStates() {
        assertEquals(StartupNotice.Stage.SIGN_IN,
            StartupNotice.stage(true, true, false, "NeedsLogin", false, false));
        assertEquals("等待登录", StartupNotice.label(true, true, false, "NeedsLogin", false, false, true));
        assertTrue(StartupNotice.settled(true, true, false, "NeedsLogin", false, false));
        assertEquals(StartupNotice.Stage.FAILED,
            StartupNotice.stage(true, true, false, "", true, false));
        assertEquals("网络启动失败", StartupNotice.label(true, true, false, "", true, false, true));
    }

    @Test public void englishAndChineseUseTheSameStages() {
        assertEquals(StartupNotice.Stage.PREPARING,
            StartupNotice.stage(false, true, false, "", false, false));
        assertNotEquals(StartupNotice.label(false, true, false, "", false, false, true),
            StartupNotice.label(false, true, false, "", false, false, false));
    }

    @Test public void knownOfflinePathStaysExplainedInsteadOfSpinningForever() {
        assertEquals(StartupNotice.Stage.OFFLINE,
            StartupNotice.stage(true, true, false, "Stopped", false, true));
        assertTrue(StartupNotice.waiting(StartupNotice.stage(true, true, false, "Stopped", false, true)));
        assertFalse(StartupNotice.settled(true, true, false, "Stopped", false, true));
        assertEquals("等待网络连接", StartupNotice.label(true, true, false, "Stopped", false, true, true));
    }

}
