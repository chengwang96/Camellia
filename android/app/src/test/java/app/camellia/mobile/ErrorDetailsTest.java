package app.camellia.mobile;

import java.io.IOException;
import org.junit.Test;
import static org.junit.Assert.*;

public class ErrorDetailsTest {
    @Test public void preservesCauseChainAndPlainMessages() {
        Exception error = new IOException("saving failed", new IllegalStateException("disk full"));
        String detail = ErrorDetails.describe(error);
        assertTrue(detail.contains("IOException: saving failed"));
        assertTrue(detail.contains("IllegalStateException: disk full"));
        assertEquals("plain failure", ErrorDetails.withSummary(false, "plain failure", null));
    }

    @Test public void summaryKeepsFallbackAndDetailOnce() {
        Exception error = new IOException("connection reset");
        String summary = ErrorDetails.withSummary(false, "Could not load computers.", error);
        assertTrue(summary.startsWith("Could not load computers."));
        assertEquals(1, summary.split("connection reset", -1).length - 1);
        assertTrue(ErrorDetails.withSummary(false, "IO detail", new IOException("IO detail")).contains("IO detail"));
    }

    @Test public void rendersAppMessagesInOneLanguageWithoutSplittingDiagnostics() {
        Throwable error = new LocalizedFailure.Validation("请粘贴完整 JSON 配置", "Paste the complete JSON configuration");
        assertEquals("请粘贴完整 JSON 配置", ErrorDetails.describe(error, true));
        assertEquals("Paste the complete JSON configuration", ErrorDetails.describe(error, false));
        Throwable cause = new IOException("foo / bar");
        Throwable failure = new LocalizedFailure.IO("文档为空", "Document is empty", cause);
        assertEquals("文档为空\nIOException: foo / bar", ErrorDetails.describe(failure, true));
        assertEquals("Document is empty\nIOException: foo / bar", ErrorDetails.describe(failure, false));
    }

    @Test public void capsErrorText() {
        String detail = ErrorDetails.describe(new IOException("x".repeat(ErrorDetails.limit("").length() + 8192)));
        assertTrue(detail.length() < 8 * 1024 + 16);
        assertTrue(detail.endsWith("…"));
    }
}
