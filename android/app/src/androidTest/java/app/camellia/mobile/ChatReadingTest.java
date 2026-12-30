package app.camellia.mobile;

import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

/** Exercise real layout and the shared scroll owner, without model/network calls. */
public class ChatReadingTest extends InstrumentationTestCase {
    private android.app.Activity activity;
    private ChatScrollView scroll;
    private LinearLayout content;
    private ExecutionProcessView process;
    private JSONArray entries;
    private boolean latestVisible;

    private void ui(Runnable action) {
        var failure = new java.util.concurrent.atomic.AtomicReference<Throwable>();
        getInstrumentation().runOnMainSync(() -> { try { action.run(); } catch (Throwable error) { failure.set(error); } });
        if (failure.get() != null) throw new AssertionError(failure.get());
    }

    private void settle() throws Exception {
        getInstrumentation().waitForIdleSync();
        var idle = new java.util.concurrent.CountDownLatch(1);
        getInstrumentation().runOnMainSync(() -> scroll.whenScrollIdle(idle::countDown));
        assertTrue("A touch fling must settle before measuring reading position", idle.await(5, java.util.concurrent.TimeUnit.SECONDS));
        var frames = new java.util.concurrent.CountDownLatch(1);
        getInstrumentation().runOnMainSync(() -> android.view.Choreographer.getInstance().postFrameCallback(a ->
            android.view.Choreographer.getInstance().postFrameCallback(b -> frames.countDown())));
        assertTrue("Layout must settle", frames.await(5, java.util.concurrent.TimeUnit.SECONDS));
        getInstrumentation().waitForIdleSync();
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        activity = getInstrumentation().startActivitySync(new android.content.Intent(context, MarkdownTestActivity.class)
            .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK));
        ui(() -> {
            try {
                ChatStyle style = new ChatStyle(activity);
                scroll = new ChatScrollView(activity); scroll.setFillViewport(true); scroll.setFollowBottomOnLayout(true);
                scroll.setOnOverflowChanged(visible -> latestVisible = visible);
                content = new LinearLayout(activity); content.setOrientation(LinearLayout.VERTICAL); scroll.addView(content);
                View before = new View(activity); content.addView(before, new LinearLayout.LayoutParams(-1, style.dp(1200)));
                entries = new JSONArray();
                for (int i = 0; i < 165; i++) entries.put(new JSONObject().put("type", "tool").put("id", "step" + i)
                    .put("title", "verify").put("input", "Check step " + i).put("status", "completed").put("text", "Passed"));
                process = new ExecutionProcessView(activity, style, new ExecutionProcessView.State(), "reading");
                process.update(entries, true); content.addView(process);
                TextView answer = new TextView(activity); answer.setText("Final answer\n".repeat(12)); content.addView(answer);
                activity.setContentView(scroll);
            } catch (Exception e) { throw new AssertionError(e); }
        });
        settle();
        ui(() -> { scroll.followOutput(); scroll.scrollTo(0, content.getHeight()); });
        settle();
    }

    @Override protected void tearDown() throws Exception {
        NativeActivityCleanup.finish(getInstrumentation(), activity); super.tearDown();
    }

    public void testSmallUpwardGestureAndDelayedGrowthKeepReading() throws Exception {
        int[] position = new int[1];
        ui(() -> {
            long now = android.os.SystemClock.uptimeMillis();
            var down = android.view.MotionEvent.obtain(now, now, android.view.MotionEvent.ACTION_DOWN, 100, 100, 0);
            var move = android.view.MotionEvent.obtain(now, now + 20, android.view.MotionEvent.ACTION_MOVE, 100, 124, 0);
            var up = android.view.MotionEvent.obtain(now, now + 50, android.view.MotionEvent.ACTION_UP, 100, 124, 0);
            scroll.dispatchTouchEvent(down); scroll.dispatchTouchEvent(move); scroll.dispatchTouchEvent(up);
            down.recycle(); move.recycle(); up.recycle();
            assertFalse("A small history gesture pauses follow", scroll.isFollowingOutput());
        });
        settle();
        ui(() -> {
            position[0] = scroll.getScrollY();
            TextView incoming = new TextView(activity); incoming.setText("New output\n".repeat(40)); content.addView(incoming);
        });
        settle();
        ui(() -> {
            assertEquals(position[0], scroll.getScrollY());
            assertFalse(scroll.isFollowingOutput());
            scroll.followOutput(); scroll.scrollTo(0, content.getHeight());
        });
        settle();
        ui(() -> assertTrue(scroll.isFollowingOutput()));
    }

    public void testReadingKeepsVisibleRowAnchoredWhenEarlierMediaExpands() throws Exception {
        int[] before = new int[1];
        int[] anchorIndex = {-1};
        ui(() -> {
            View footer = new View(activity);
            content.addView(footer, new LinearLayout.LayoutParams(-1, Math.round(3000 * activity.getResources().getDisplayMetrics().density)));
        });
        settle();
        ui(() -> {
            int max = Math.max(0, content.getHeight() - scroll.getHeight());
            int target = -1;
            for (int index = 1; index < content.getChildCount(); index++) {
                View child = content.getChildAt(index);
                if (child.getHeight() > 0 && child.getTop() < max) {
                    target = Math.min(max, child.getTop() + Math.max(1, child.getHeight() / 2));
                    if (target < child.getTop() + child.getHeight()) break;
                }
            }
            assertTrue("The fixture needs room to scroll into a message row", target > 0);
            scroll.scrollTo(0, target);
            before[0] = scroll.getScrollY();
            for (int index = 0; index < content.getChildCount(); index++) {
                View child = content.getChildAt(index);
                if (child.getTop() <= before[0] && child.getTop() + child.getHeight() > before[0]) {
                    anchorIndex[0] = index; break;
                }
            }
            assertTrue("The fixture must start inside a visible message", anchorIndex[0] > 0);
            scroll.readHistory();
        });
        settle();
        int[] offset = new int[1];
        ui(() -> {
            View anchor = content.getChildAt(anchorIndex[0]);
            offset[0] = anchor.getTop() - scroll.getScrollY();
            content.getChildAt(0).getLayoutParams().height += Math.round(180 * activity.getResources().getDisplayMetrics().density);
            content.getChildAt(0).requestLayout();
        });
        settle();
        ui(() -> {
            View anchor = content.getChildAt(anchorIndex[0]);
            assertEquals("Media above the reader must preserve the same visible row offset", offset[0],
                anchor.getTop() - scroll.getScrollY());
            assertFalse(scroll.isFollowingOutput());
        });
    }

    public void testJumpToLatestControlFollowsDistanceFromEnd() throws Exception {
        ui(() -> {
            scroll.scrollTo(0, 0);
            assertTrue("Reading from the top offers a way back", latestVisible);
            scroll.jumpToLatest();
        });
        settle();
        ui(() -> {
            assertFalse("At the end there is nothing to return to", latestVisible);
            assertTrue("Jumping restores follow for the next reply", scroll.isFollowingOutput());
            assertFalse(scroll.canScrollVertically(1));
        });
    }

    public void testExpandedProcessKeepsFirstRecordAcrossUpdatesAndCompletion() throws Exception {
        View header = process.findViewWithTag("processToggle:reading");
        ui(header::performClick); settle();
        int[] top = new int[1];
        ui(() -> {
            assertFalse(scroll.isFollowingOutput());
            android.graphics.Rect visible = new android.graphics.Rect();
            assertTrue(header.getGlobalVisibleRect(visible));
            top[0] = scroll.getScrollY();
            process.update(entries, true);
        });
        settle();
        ui(() -> {
            assertEquals(top[0], scroll.getScrollY());
            process.update(entries, false);
        });
        settle();
        ui(() -> {
            assertEquals(View.VISIBLE, process.findViewWithTag("processBody:reading").getVisibility());
            assertEquals(top[0], scroll.getScrollY());
            View footer = process.findViewWithTag("processCollapse:reading");
            footer.requestRectangleOnScreen(new android.graphics.Rect(0, 0, footer.getWidth(), footer.getHeight()), true);
        });
        settle();
        getInstrumentation().runOnMainSync(() -> process.findViewWithTag("processCollapse:reading").performClick()); settle();
        ui(() -> {
            android.graphics.Rect visible = new android.graphics.Rect();
            assertTrue("Long-distance collapse reveals the header", header.getGlobalVisibleRect(visible));
            assertFalse(scroll.isFollowingOutput());
            header.performClick();
        });
        settle();
        ui(() -> {
            View first = ((LinearLayout) process.findViewWithTag("processBody:reading")).getChildAt(0);
            android.graphics.Rect visible = new android.graphics.Rect();
            assertTrue("Reopen starts at the first record", first.getGlobalVisibleRect(visible));
            assertFalse(scroll.isFollowingOutput());
        });
    }
}
