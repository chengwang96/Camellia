package app.camellia.mobile;

import android.content.Context;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.widget.ScrollView;

/** Keeps an already bottom-aligned conversation there when media changes size. */
class ChatScrollView extends ScrollView {
    static final int FOLLOW_THRESHOLD_DP = 120;

    private boolean followBottomOnLayout;
    private boolean followingOutput = true;
    private boolean positioning;
    private boolean userScrolling;
    private View readingAnchor;
    private int readingAnchorOffset, readingAnchorScroll;
    private float touchY;
    private long interactionRevision;
    private Runnable onReading;
    private java.util.function.Consumer<Boolean> onOverflowChanged;
    private Boolean overflowVisible;
    private final Runnable finishUserScroll = new Runnable() {
        @Override public void run() {
            if (touching) return;
            long remaining = SCROLL_IDLE_MS - (SystemClock.uptimeMillis() - lastScroll);
            if (remaining > 0) postDelayed(this, remaining);
            else userScrolling = false;
        }
    };
    private boolean touching;
    private boolean flinging;
    private boolean laidOut;
    private int previousBottom;
    private long lastScroll;
    private Runnable idleAction;
    private final Runnable checkIdle = this::runIdleAction;
    private static final long SCROLL_IDLE_MS = 180;

    ChatScrollView(Context context) { super(context); }

    void setFollowBottomOnLayout(boolean enabled) { followBottomOnLayout = enabled; }
    boolean isFollowingOutput() { return followBottomOnLayout && followingOutput; }
    long interactionRevision() { return interactionRevision; }
    void setOnReading(Runnable action) { onReading = action; }
    void setOnOverflowChanged(java.util.function.Consumer<Boolean> listener) {
        onOverflowChanged = listener;
        overflowVisible = null;
        notifyOverflowChanged();
    }
    void clearOnOverflowChanged() { onOverflowChanged = null; overflowVisible = null; }
    void followOutput() { followingOutput = true; interactionRevision++; }
    void readHistory() {
        followingOutput = false; interactionRevision++;
        if (onReading != null) onReading.run();
    }
    void jumpToLatest() {
        followOutput();
        View content = getChildAt(0);
        if (content == null) return;
        int target = Math.max(0, content.getHeight() + getPaddingTop() + getPaddingBottom() - getHeight());
        scrollTo(0, target);
    }

    /** Apply a disclosure and its scroll destination before the next paint. */
    void changeProcess(android.view.View header, boolean opening, Runnable change) {
        int[] origin = new int[2], location = new int[2];
        getLocationInWindow(origin); header.getLocationInWindow(location);
        int previousTop = location[1] - origin[1];
        readHistory();
        long revision = interactionRevision;
        change.run();
        getViewTreeObserver().addOnPreDrawListener(new android.view.ViewTreeObserver.OnPreDrawListener() {
            @Override public boolean onPreDraw() {
                if (!isAttachedToWindow() || !header.isAttachedToWindow() || revision != interactionRevision) {
                    getViewTreeObserver().removeOnPreDrawListener(this); return true;
                }
                if (isLayoutRequested() || getChildAt(0).isLayoutRequested()) return false;
                getViewTreeObserver().removeOnPreDrawListener(this);
                getLocationInWindow(origin); header.getLocationInWindow(location);
                int inset = Math.round(12 * getResources().getDisplayMetrics().density);
                int preview = opening ? Math.min(Math.round(160 * getResources().getDisplayMetrics().density), getHeight() / 3) : 0;
                int target = previousTop >= getPaddingTop() + inset
                    && previousTop + header.getHeight() + preview <= getHeight() - getPaddingBottom()
                    ? previousTop : getPaddingTop() + inset;
                positioning = true;
                scrollTo(0, getScrollY() + location[1] - origin[1] - target);
                positioning = false;
                return true;
            }
        });
        invalidate();
    }

    /** Coalesce live list changes until both the gesture and its fling have settled. */
    void whenScrollIdle(Runnable action) {
        idleAction = action;
        runIdleAction();
    }

    private void runIdleAction() {
        removeCallbacks(checkIdle);
        if (idleAction == null || touching || isFlinging()) return;
        long remaining = SCROLL_IDLE_MS - (SystemClock.uptimeMillis() - lastScroll);
        if (remaining > 0) { postDelayed(checkIdle, remaining); return; }
        Runnable action = idleAction;
        idleAction = null;
        action.run();
    }

    boolean isFlinging() { return flinging; }

    @Override public void fling(int velocityY) {
        flinging = true;
        lastScroll = SystemClock.uptimeMillis();
        super.fling(velocityY);
        postInvalidateOnAnimation();
    }

    @Override public void computeScroll() {
        super.computeScroll();
        if (!flinging) return;
        if (SystemClock.uptimeMillis() - lastScroll < SCROLL_IDLE_MS) postInvalidateOnAnimation();
        else {
            flinging = false;
            if (idleAction != null) post(checkIdle);
        }
    }

    @Override protected void onScrollChanged(int x, int y, int oldX, int oldY) {
        super.onScrollChanged(x, y, oldX, oldY);
        if (!positioning && followBottomOnLayout) {
            if (y < oldY && (touching || userScrolling || isFollowingOutput())) readHistory();
            else if (y > oldY && !canScrollVertically(1)) followOutput();
        }
        lastScroll = SystemClock.uptimeMillis();
        if (userScrolling) { removeCallbacks(finishUserScroll); postDelayed(finishUserScroll, SCROLL_IDLE_MS); }
        if (idleAction != null) runIdleAction();
        notifyOverflowChanged();
    }

    @Override protected void onSizeChanged(int width, int height, int oldWidth, int oldHeight) {
        super.onSizeChanged(width, height, oldWidth, oldHeight);
        // Elevated cards must stay inside the scrolling viewport, even when
        // the surrounding page allows shadows outside its children.
        setClipBounds(new android.graphics.Rect(0, 0, width, height));
        notifyOverflowChanged();
    }

    @Override protected void onLayout(boolean changed, int left, int top, int right, int bottom) {
        // Layout growth follows only the reader's existing intent. Measuring
        // proximity after an update must never opt a history reader back in.
        boolean following = isFollowingOutput() && laidOut && !touching;
        int previousY = getScrollY();
        boolean restoreReading = laidOut && followBottomOnLayout && !followingOutput;
        if (restoreReading) {
            if (readingAnchor != null && readingAnchor.isAttachedToWindow()
                    && readingAnchorScroll == previousY) captureReadingAnchor(previousY, readingAnchor);
            else captureReadingAnchor(previousY, null);
        }
        positioning = true;
        super.onLayout(changed, left, top, right, bottom);
        int contentHeight = getChildCount() == 0 ? 0 : getChildAt(0).getHeight();
        previousBottom = Math.max(0, contentHeight + getPaddingTop() + getPaddingBottom() - getHeight());
        laidOut = true;
        if (following) scrollTo(0, previousBottom);
        else if (restoreReading) scrollTo(0, readingAnchor == null || !readingAnchor.isAttachedToWindow()
            ? previousY : absoluteTop(readingAnchor) - readingAnchorOffset);
        readingAnchorScroll = getScrollY();
        positioning = false;
        notifyOverflowChanged();
    }

    private void captureReadingAnchor(int scrollY, View preferred) {
        View content = getChildAt(0);
        if (!(content instanceof android.view.ViewGroup)) { readingAnchor = null; return; }
        if (preferred != null && preferred.getParent() != null && preferred.isShown()) {
            int top = absoluteTop(preferred);
            readingAnchor = preferred; readingAnchorOffset = top - scrollY;
            return;
        }
        readingAnchor = null;
        android.view.ViewGroup group = (android.view.ViewGroup) content;
        for (int index = 0; index < group.getChildCount(); index++) {
            View child = group.getChildAt(index);
            if (child.getVisibility() != VISIBLE) continue;
            int top = content.getTop() + child.getTop(), bottom = top + child.getHeight();
            if (bottom > scrollY) {
                readingAnchor = top <= scrollY ? deepestReadingDescendant(child, top, scrollY) : child;
                if (readingAnchor == null) readingAnchor = child;
                readingAnchorOffset = absoluteTop(readingAnchor) - scrollY;
                return;
            }
        }
    }

    private int absoluteTop(View view) {
        int top = view.getTop();
        android.view.ViewParent parent = view.getParent();
        while (parent instanceof View) {
            View container = (View) parent;
            top += container.getTop();
            if (container == getChildAt(0)) break;
            parent = container.getParent();
        }
        return top;
    }

    private View deepestReadingDescendant(View parent, int parentTop, int scrollY) {
        View result = parent;
        while (parent instanceof android.view.ViewGroup) {
            android.view.ViewGroup group = (android.view.ViewGroup) parent;
            View next = null;
            for (int index = 0; index < group.getChildCount(); index++) {
                View child = group.getChildAt(index);
                if (child.getVisibility() != VISIBLE) continue;
                int top = parentTop + child.getTop();
                if (top > scrollY) break;
                next = child; parentTop = top;
            }
            if (next == null) break;
            result = next; parent = next;
        }
        return result;
    }

    private void notifyOverflowChanged() {
        if (onOverflowChanged == null || !isAttachedToWindow()) return;
        View content = getChildAt(0);
        int distance = content == null ? 0
            : content.getHeight() + getPaddingTop() + getPaddingBottom() - getScrollY() - getHeight();
        boolean visible = distance >= Math.round(FOLLOW_THRESHOLD_DP * getResources().getDisplayMetrics().density);
        if (overflowVisible != null && overflowVisible == visible) return;
        overflowVisible = visible;
        onOverflowChanged.accept(visible);
    }

    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
            touching = true; userScrolling = false; touchY = event.getY();
        } else if (event.getActionMasked() == MotionEvent.ACTION_MOVE) {
            userScrolling = true;
            if (event.getY() > touchY) readHistory();
            touchY = event.getY();
        }
        try { return super.dispatchTouchEvent(event); }
        finally {
            if (event.getActionMasked() == MotionEvent.ACTION_UP || event.getActionMasked() == MotionEvent.ACTION_CANCEL) {
                touching = false;
                lastScroll = SystemClock.uptimeMillis();
                if (idleAction != null) runIdleAction();
                removeCallbacks(finishUserScroll); postDelayed(finishUserScroll, SCROLL_IDLE_MS);
            }
        }
    }

    @Override public boolean dispatchGenericMotionEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_SCROLL) {
            userScrolling = true;
            if (event.getAxisValue(MotionEvent.AXIS_VSCROLL) > 0) readHistory();
        }
        return super.dispatchGenericMotionEvent(event);
    }

    @Override public boolean dispatchKeyEvent(android.view.KeyEvent event) {
        if (event.getAction() == android.view.KeyEvent.ACTION_DOWN) {
            int key = event.getKeyCode();
            if (key == android.view.KeyEvent.KEYCODE_DPAD_UP || key == android.view.KeyEvent.KEYCODE_PAGE_UP || key == android.view.KeyEvent.KEYCODE_MOVE_HOME) {
                userScrolling = true; readHistory();
            } else if (key == android.view.KeyEvent.KEYCODE_DPAD_DOWN || key == android.view.KeyEvent.KEYCODE_PAGE_DOWN || key == android.view.KeyEvent.KEYCODE_MOVE_END) userScrolling = true;
        }
        return super.dispatchKeyEvent(event);
    }

    @Override protected void onDetachedFromWindow() {
        touching = false;
        flinging = false;
        idleAction = null;
        removeCallbacks(checkIdle);
        removeCallbacks(finishUserScroll);
        super.onDetachedFromWindow();
    }
}
