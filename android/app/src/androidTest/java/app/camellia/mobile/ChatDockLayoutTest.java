package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** The return control belongs to the composer, not to the whole bottom dock. */
public class ChatDockLayoutTest extends InstrumentationTestCase {
    private Activity activity;
    private ChatStyle style;
    private LinearLayout root;
    private ChatScrollView scroll;
    private LinearLayout composer;
    private LinearLayout queue;

    @Override protected void setUp() throws Exception {
        super.setUp();
        activity = getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(), MarkdownTestActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        getInstrumentation().runOnMainSync(() -> {
            style = new ChatStyle(activity);
            root = new LinearLayout(activity);
            root.setOrientation(LinearLayout.VERTICAL);
            scroll = new ChatScrollView(activity);
            scroll.setFillViewport(true);
            scroll.setFollowBottomOnLayout(true);
            LinearLayout content = new LinearLayout(activity);
            content.setOrientation(LinearLayout.VERTICAL);
            scroll.addView(content, new ScrollView.LayoutParams(-1, -2));
            content.addView(new View(activity), new LinearLayout.LayoutParams(-1, style.dp(2000)));
            root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));

            LinearLayout dock = new LinearLayout(activity);
            dock.setOrientation(LinearLayout.VERTICAL);
            dock.setTag("composerBarDock");
            dock.addView(style.dockFade("composerBar"), new LinearLayout.LayoutParams(-1, style.dockFadeHeight()));
            queue = new LinearLayout(activity);
            queue.setGravity(Gravity.CENTER);
            queue.setMinimumHeight(style.dp(64));
            queue.setTag("remoteMessageQueue");
            queue.setVisibility(View.GONE);
            dock.addView(queue, new LinearLayout.LayoutParams(-1, -2));
            composer = new LinearLayout(activity);
            composer.setOrientation(LinearLayout.VERTICAL);
            composer.setTag("composerBar");
            composer.addView(new View(activity), new LinearLayout.LayoutParams(-1, style.dp(120)));
            LinearLayout.LayoutParams composerParams = new LinearLayout.LayoutParams(-1, -2);
            composerParams.bottomMargin = style.dp(8);
            dock.addView(composer, composerParams);
            TextView status = new TextView(activity);
            status.setText("Completed");
            status.setGravity(Gravity.CENTER);
            status.setMinHeight(style.dp(120));
            dock.addView(status, new LinearLayout.LayoutParams(-1, -2));

            ChatDockLayout.attach(root, scroll, content, dock, style, "composerBar");
            activity.setContentView(root);
        });
        settle();
        getInstrumentation().runOnMainSync(() -> scroll.scrollTo(0, 0));
        settle();
    }

    @Override protected void tearDown() throws Exception {
        NativeActivityCleanup.finish(getInstrumentation(), activity);
        super.tearDown();
    }

    public void testReturnControlSitsJustAboveComposerInsteadOfDockTop() throws Exception {
        assertGapAbove(composer, "the composer");
    }

    public void testReturnControlStaysAboveVisibleQueueTray() throws Exception {
        getInstrumentation().runOnMainSync(() -> {
            queue.setVisibility(View.VISIBLE);
            root.requestLayout();
        });
        settle();
        assertGapAbove(queue, "the queue tray");
    }

    public void testReturnControlAlignsWithComposerEdgeInset() throws Exception {
        getInstrumentation().runOnMainSync(() -> {
            View latest = root.findViewWithTag("composerBarLatest");
            View stage = root.findViewWithTag("composerBarStage");
            assertNotNull("The conversation must offer a return control", latest);
            assertNotNull("The return control must live in the conversation stage", stage);
            int[] latestPosition = new int[2], stagePosition = new int[2];
            latest.getLocationOnScreen(latestPosition);
            stage.getLocationOnScreen(stagePosition);
            int inset = stagePosition[0] + stage.getWidth() - latestPosition[0] - latest.getWidth();
            assertEquals("The control shares the composer's page-side inset",
                style.dp(ChatStyle.PAGE_SIDE_DP), inset);
        });
    }

    private void assertGapAbove(View anchor, String label) {
        getInstrumentation().runOnMainSync(() -> {
            View latest = root.findViewWithTag("composerBarLatest");
            assertNotNull("The conversation must offer a return control", latest);
            assertEquals(View.VISIBLE, latest.getVisibility());
            int[] latestPosition = new int[2], anchorPosition = new int[2];
            latest.getLocationOnScreen(latestPosition);
            anchor.getLocationOnScreen(anchorPosition);
            int gap = anchorPosition[1] - (latestPosition[1] + latest.getHeight());
            assertEquals("The control keeps one 8dp touch gap above " + label, style.dp(8), gap);
        });
    }

    private void settle() throws Exception {
        getInstrumentation().waitForIdleSync();
        var idle = new java.util.concurrent.CountDownLatch(1);
        getInstrumentation().runOnMainSync(() -> scroll.whenScrollIdle(idle::countDown));
        assertTrue(idle.await(5, java.util.concurrent.TimeUnit.SECONDS));
        var frames = new java.util.concurrent.CountDownLatch(1);
        getInstrumentation().runOnMainSync(() -> android.view.Choreographer.getInstance().postFrameCallback(a ->
            android.view.Choreographer.getInstance().postFrameCallback(b -> frames.countDown())));
        assertTrue(frames.await(5, java.util.concurrent.TimeUnit.SECONDS));
        getInstrumentation().waitForIdleSync();
    }
}
