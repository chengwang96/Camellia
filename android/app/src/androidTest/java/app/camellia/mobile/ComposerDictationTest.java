package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.speech.RecognitionListener;
import android.speech.SpeechRecognizer;
import android.test.InstrumentationTestCase;
import android.view.Gravity;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.ViewConfiguration;
import android.widget.LinearLayout;
import java.util.ArrayList;
import java.util.List;

public class ComposerDictationTest extends InstrumentationTestCase {
    private Activity activity;
    private ComposerInput input;
    private ChatStyle style;
    private final Speech speech = new Speech();
    private int sends;
    private long down;

    private static final class Speech extends ComposerSpeech {
        boolean allowed = true;
        boolean serviceGranted = true;
        int requests, starts, stops, closes;
        RecognitionListener callback;
        @Override boolean available(Activity activity) { return true; }
        @Override boolean permitted(Activity activity) { requests++; return allowed; }
        @Override boolean servicePermission(Activity activity) { return serviceGranted; }
        @Override void start(Activity activity, boolean chinese, RecognitionListener listener) {
            starts++;
            callback = listener;
            listener.onReadyForSpeech(new Bundle());
        }
        @Override void stop() { stops++; }
        @Override void close(boolean cancel) { closes++; }
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        var context = getInstrumentation().getTargetContext();
        activity = LocalChatFixture.start(getInstrumentation(), new Intent(context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        getInstrumentation().runOnMainSync(() -> {
            style = new ChatStyle(activity);
            LinearLayout root = new LinearLayout(activity);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setGravity(Gravity.BOTTOM);
            root.setFocusableInTouchMode(true);
            LinearLayout bar = new LinearLayout(activity);
            root.addView(bar, new LinearLayout.LayoutParams(-1, -2));
            ChatComposer composer = new ChatComposer(bar, style, true, "输入消息", 40,
                () -> {}, () -> sends++, () -> {}, () -> {});
            input = composer.input;
            input.enableDictation(style, true, "输入消息", speech);
            activity.setContentView(root);
            root.requestFocus();
        });
        getInstrumentation().waitForIdleSync();
        long until = SystemClock.uptimeMillis() + 3000;
        while (!input.hasWindowFocus() && SystemClock.uptimeMillis() < until) SystemClock.sleep(20);
        assertTrue(input.hasWindowFocus());
    }

    @Override protected void tearDown() throws Exception {
        NativeActivityCleanup.finish(getInstrumentation(), activity);
        super.tearDown();
    }

    private void touch(int action, int upDp) {
        long now = SystemClock.uptimeMillis();
        if (action == MotionEvent.ACTION_DOWN) down = now;
        MotionEvent.PointerProperties pointer = new MotionEvent.PointerProperties();
        pointer.id = 0;
        pointer.toolType = MotionEvent.TOOL_TYPE_FINGER;
        MotionEvent.PointerCoords coords = new MotionEvent.PointerCoords();
        coords.x = input.getWidth() / 2f;
        coords.y = input.getHeight() / 2f - style.dp(upDp);
        MotionEvent event = MotionEvent.obtain(down, now, action, 1,
            new MotionEvent.PointerProperties[]{pointer}, new MotionEvent.PointerCoords[]{coords},
            0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
        try { input.dispatchTouchEvent(event); } finally { event.recycle(); }
    }

    private void hold() {
        touch(MotionEvent.ACTION_DOWN, 0);
        assertTrue(input.performLongClick());
    }

    private Bundle words(String phrase) {
        Bundle data = new Bundle();
        data.putStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION, new ArrayList<>(List.of(phrase, "other")));
        return data;
    }

    public void testPlatformLongPressWaitsForReleaseAndNeverSendsOrOpensKeyboard() throws Throwable {
        runTestOnUiThread(() -> {
            assertTrue(input.getHint().toString().contains("长按"));
            touch(MotionEvent.ACTION_DOWN, 0);
        });
        SystemClock.sleep(ViewConfiguration.getLongPressTimeout() + 200);
        runTestOnUiThread(() -> {
            assertEquals(1, speech.starts);
            speech.callback.onPartialResults(words("今天"));
            assertEquals("", input.getText().toString());
            speech.callback.onResults(words("今天下午开会。"));
            assertEquals("", input.getText().toString());
            touch(MotionEvent.ACTION_UP, 0);
            assertEquals("今天下午开会。", input.getText().toString());
            assertEquals(input.length(), input.getSelectionStart());
            assertFalse(input.hasFocus());
            assertEquals(0, sends);
            assertEquals(1, speech.closes);
        });
    }

    public void testTapTypesAndReleasedResultReplacesOnlyTheSelection() throws Throwable {
        runTestOnUiThread(() -> {
            touch(MotionEvent.ACTION_DOWN, 0);
            touch(MotionEvent.ACTION_UP, 0);
            assertTrue(input.hasFocus());
            assertEquals("输入消息", input.getHint().toString());
            assertEquals(0, speech.requests);
            input.setText("前旧后"); input.setSelection(1, 2);
            hold();
            touch(MotionEvent.ACTION_UP, 0);
            assertEquals(1, speech.stops);
            assertEquals("前旧后", input.getText().toString());
            speech.callback.onResults(words("新文字"));
            speech.callback.onResults(words("重复"));
            assertEquals("前新文字后", input.getText().toString());
            assertEquals(4, input.getSelectionStart());
            assertEquals(0, sends);
        });
    }

    public void testSlideCancelInterruptionAndOldResultsLeaveDraftIntact() throws Throwable {
        runTestOnUiThread(() -> {
            input.setText("草稿");
            hold();
            speech.callback.onResults(words("提早返回"));
            touch(MotionEvent.ACTION_MOVE, 80);
            touch(MotionEvent.ACTION_UP, 80);
            assertEquals("草稿", input.getText().toString());
            hold();
            RecognitionListener old = speech.callback;
            touch(MotionEvent.ACTION_CANCEL, 0);
            hold();
            old.onResults(words("旧结果"));
            touch(MotionEvent.ACTION_MOVE, 80);
            touch(MotionEvent.ACTION_UP, 0);
            speech.callback.onResults(words("继续"));
            assertEquals("草稿继续", input.getText().toString());
            hold();
            touch(MotionEvent.ACTION_UP, 0);
            input.setText("已经改写");
            speech.callback.onResults(words("迟到"));
            assertEquals("已经改写", input.getText().toString());
            hold();
            input.setEnabled(false);
            touch(MotionEvent.ACTION_UP, 0);
            speech.callback.onResults(words("禁用"));
            assertEquals("已经改写", input.getText().toString());
            assertEquals(5, speech.closes);
            assertEquals(0, sends);
        });
    }

    public void testPermissionRequiresNewHoldAndDetachingDropsLateText() throws Throwable {
        runTestOnUiThread(() -> {
            speech.allowed = false;
            hold();
            speech.allowed = true;
            touch(MotionEvent.ACTION_UP, 0);
            assertEquals(0, speech.starts);
            assertEquals(0, speech.stops);
            hold();
            assertEquals(1, speech.starts);
            touch(MotionEvent.ACTION_UP, 0);
            activity.setContentView(new LinearLayout(activity));
            speech.callback.onResults(words("另一个会话"));
            assertEquals(1, speech.closes);
            assertEquals("", input.getText().toString());
        });
    }

    public void testDraggingBeforeLongPressKeepsNativeEditingAndErrorsPreserveText() throws Throwable {
        runTestOnUiThread(() -> {
            input.setText("原来的文字");
            touch(MotionEvent.ACTION_DOWN, 0);
            touch(MotionEvent.ACTION_MOVE, 18);
        });
        SystemClock.sleep(ViewConfiguration.getLongPressTimeout() + 150);
        runTestOnUiThread(() -> {
            touch(MotionEvent.ACTION_CANCEL, 0);
            assertEquals(0, speech.requests);
            hold();
            speech.callback.onPartialResults(words("未确认"));
            speech.callback.onError(SpeechRecognizer.ERROR_NO_MATCH);
            touch(MotionEvent.ACTION_UP, 0);
            speech.callback.onResults(words("已失效"));
            assertEquals("原来的文字", input.getText().toString());
            assertEquals(1, speech.closes);
            assertEquals(0, sends);
        });
    }

    public void testServicePermissionExplainsWithoutLeavingTheComposer() throws Throwable {
        runTestOnUiThread(() -> {
            input.setText("草稿");
            hold();
            speech.callback.onError(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS);
            assertEquals("草稿", input.getText().toString());
            assertEquals(1, speech.closes);
            assertTrue(activity.getWindow().getDecorView().isShown());
        });
    }

    public void testMissingSpeechEnginePermissionKeepsDraftAndDoesNotLaunchSettings() throws Throwable {
        runTestOnUiThread(() -> {
            input.setText("语音草稿");
            speech.serviceGranted = false;
            hold();
            speech.callback.onError(SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS);
            assertEquals("语音草稿", input.getText().toString());
            assertEquals(1, speech.closes);
            assertTrue(activity.getWindow().getDecorView().isShown());
        });
    }

}
