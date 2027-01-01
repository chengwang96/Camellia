package app.camellia.mobile;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.os.SystemClock;
import android.text.Editable;
import android.text.InputType;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputConnectionWrapper;

final class ComposerInput extends EditorInput {
    private Runnable send;
    private LongPasteHandler longPaste;
    private boolean enterDown, held;
    private long enterDownAt;
    private ComposerDictation dictation;
    private boolean fingerDown, voiceGesture;
    private float downX, downY;

    ComposerInput(Context context) { super(context); }

    void enableDictation(ChatStyle style, boolean chinese, String hint, ComposerSpeech speech) {
        cancelDictation();
        dictation = new ComposerDictation(this, style, chinese, hint, speech);
        dictation.updateHint();
    }

    // Let EditText handle the original events, including taps, double taps and scrolling.
    // Only a stationary finger can claim its long press for speech. Mouse, stylus and
    // accessibility long clicks keep the system editing menu.
    @android.annotation.SuppressLint("ClickableViewAccessibility") // All clicks go through EditText's native touch path.
    @Override public boolean onTouchEvent(MotionEvent event) {
        if (dictation == null) return super.onTouchEvent(event);
        int action = event.getActionMasked();
        if (action == MotionEvent.ACTION_DOWN) {
            voiceGesture = false;
            fingerDown = isEnabled() && event.getToolType(0) == MotionEvent.TOOL_TYPE_FINGER;
            downX = event.getX();
            downY = event.getY();
        } else if (voiceGesture) {
            if (action == MotionEvent.ACTION_MOVE || action == MotionEvent.ACTION_UP) {
                dictation.slide(downY - event.getY());
                if (action == MotionEvent.ACTION_UP) dictation.release();
            } else if (action == MotionEvent.ACTION_CANCEL || action == MotionEvent.ACTION_POINTER_DOWN) {
                dictation.cancel();
            }
            if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) voiceGesture = false;
            return true;
        } else if (fingerDown) {
            int slop = ViewConfiguration.get(getContext()).getScaledTouchSlop();
            if (action != MotionEvent.ACTION_MOVE || Math.hypot(event.getX() - downX, event.getY() - downY) > slop) {
                fingerDown = false;
            }
        }
        return super.onTouchEvent(event);
    }

    @Override public boolean performLongClick() {
        if (!fingerDown || !isEnabled() || !hasWindowFocus() || !dictation.start()) return super.performLongClick();
        fingerDown = false;
        voiceGesture = true;
        // End the native press without moving the caret, opening Paste or raising the IME.
        long now = SystemClock.uptimeMillis();
        MotionEvent cancel = MotionEvent.obtain(now, now, MotionEvent.ACTION_CANCEL, downX, downY, 0);
        try { super.onTouchEvent(cancel); } finally { cancel.recycle(); }
        return true;
    }

    private void cancelDictation() {
        fingerDown = false;
        if (dictation != null) dictation.cancel();
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused) cancelDictation();
    }

    @Override protected void onDetachedFromWindow() {
        cancelDictation();
        super.onDetachedFromWindow();
    }

    @Override protected void onVisibilityChanged(View changedView, int visibility) {
        super.onVisibilityChanged(changedView, visibility);
        if (visibility != VISIBLE) cancelDictation();
    }

    @Override public void setEnabled(boolean enabled) {
        if (!enabled) cancelDictation();
        super.setEnabled(enabled);
    }

    @Override protected void onTextChanged(CharSequence text, int start, int before, int count) {
        super.onTextChanged(text, start, before, count);
        // A send, edit or newly typed draft supersedes a pending recognition result.
        if (dictation != null) dictation.cancel();
    }

    void setSendAction(Runnable action) { send = action; }

    void setLongPasteHandler(LongPasteHandler handler) { longPaste = handler; }

    interface LongPasteHandler {
        void attach(CharSequence text);
    }

    // Keyboards choose between their send key and a plain enter key from the editor info they are
    // handed. Flagging the editor as multi-line makes TextView add IME_FLAG_NO_ENTER_ACTION, which
    // turns the keyboard's send key back into a plain enter key and also takes away its own
    // hold-for-newline gesture, so let the keyboard see a plain text field and keep the multi-line
    // display on our side: committed and held newlines still wrap here because the view stays
    // non-single-line and only the editor info drops the multi-line flag.
    void useMultiLineInput() {
        setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
            | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        setRawInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
    }

    private String enterMode() { return MobilePreferences.enterMode(getContext()); }

    private void insertNewline() {
        Editable text = getText();
        if (text == null) return;
        int start = Math.max(0, getSelectionStart()), end = Math.max(0, getSelectionEnd());
        text.replace(Math.min(start, end), Math.max(start, end), "\n");
    }

    // The keyboard invoked its send/confirm function. Send-button-only mode keeps the keyboard
    // from sending; every other mode honours it, including keyboards that report a long press as
    // an editor action instead of key events.
    private void sendFromKeyboard() {
        if (!isEnabled()) return;
        if (enterMode().equals("button")) { insertNewline(); return; }
        if (send != null) send.run();
    }

    private void enter(boolean longPress) {
        if (!isEnabled()) return;
        String mode = enterMode();
        boolean sends = !mode.equals("button") && (mode.equals("send") != longPress);
        if (sends) { if (send != null) send.run(); }
        else insertNewline();
    }

    private boolean handleEnter(KeyEvent event) {
        int keyCode = event.getKeyCode();
        if (keyCode != KeyEvent.KEYCODE_ENTER && keyCode != KeyEvent.KEYCODE_NUMPAD_ENTER) return false;
        int action = event.getAction();
        if (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) return false;
        if (action == KeyEvent.ACTION_DOWN) {
            if (!enterDown) { enterDown = true; held = false; enterDownAt = SystemClock.uptimeMillis(); }
            held |= event.isLongPress() || event.getRepeatCount() > 0;
            return true;
        }
        held |= event.isLongPress();
        boolean perform = enterDown && !event.isCanceled();
        long eventHeld = event.getDownTime() > 0 && event.getDownTime() <= event.getEventTime()
            ? event.getEventTime() - event.getDownTime() : 0;
        long arrivalHeld = enterDown ? SystemClock.uptimeMillis() - enterDownAt : 0;
        boolean longPress = held || eventHeld >= ViewConfiguration.getLongPressTimeout()
            || arrivalHeld >= ViewConfiguration.getLongPressTimeout();
        enterDown = false; held = false;
        if (perform) enter(longPress);
        return true;
    }

    // A multi-line editor normally forces a plain enter key. Declare the action that matches the
    // chosen mode so the keyboard labels the key correctly and offers its own hold-for-newline
    // gesture: keyboards only provide that gesture while they show a send key.
    private void applyEnterOptions(EditorInfo info) {
        info.imeOptions &= ~(EditorInfo.IME_MASK_ACTION | EditorInfo.IME_FLAG_NO_ENTER_ACTION
            | EditorInfo.IME_FLAG_NAVIGATE_NEXT | EditorInfo.IME_FLAG_NAVIGATE_PREVIOUS);
        if (enterMode().equals("send")) info.imeOptions |= EditorInfo.IME_ACTION_SEND;
        else info.imeOptions |= EditorInfo.IME_ACTION_NONE | EditorInfo.IME_FLAG_NO_ENTER_ACTION;
    }

    @Override public boolean onKeyDown(int keyCode, KeyEvent event) {
        return handleEnter(event) || super.onKeyDown(keyCode, event);
    }

    @Override public boolean onKeyUp(int keyCode, KeyEvent event) {
        return handleEnter(event) || super.onKeyUp(keyCode, event);
    }

    @Override public boolean onTextContextMenuItem(int id) {
        if (id == android.R.id.paste) {
            ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
            ClipData.Item item = clip == null || clip.getItemCount() == 0 ? null : clip.getItemAt(0);
            CharSequence text = item == null ? null : item.coerceToText(getContext());
            if (handleLongPaste(text, false)) return true;
        }
        return super.onTextContextMenuItem(id);
    }

    private boolean handleLongPaste(CharSequence text, boolean onlyFromClipboard) {
        if (longPaste == null || !isEnabled() || !LongPaste.shouldAttach(text)) return false;
        if (onlyFromClipboard && !clipboardContains(text)) return false;
        longPaste.attach(text);
        return true;
    }

    private boolean clipboardContains(CharSequence text) {
        ClipboardManager clipboard = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
        ClipData clip = clipboard == null ? null : clipboard.getPrimaryClip();
        if (clip == null || clip.getItemCount() == 0) return false;
        CharSequence value = clip.getItemAt(0).coerceToText(getContext());
        return value != null && text != null && value.toString().contentEquals(text.toString());
    }

    @Override protected void onFocusChanged(boolean focused, int direction, android.graphics.Rect previous) {
        enterDown = false; held = false;
        super.onFocusChanged(focused, direction, previous);
        if (dictation != null) dictation.updateHint();
        if (focused) EditorFocusState.watch(this);
    }

    @Override public InputConnection onCreateInputConnection(EditorInfo info) {
        InputConnection connection = super.onCreateInputConnection(info);
        if (connection == null) return null;
        applyEnterOptions(info);
        return new InputConnectionWrapper(connection, false) {
            @Override public boolean sendKeyEvent(KeyEvent event) {
                return handleEnter(event) || super.sendKeyEvent(event);
            }
            @Override public boolean commitText(CharSequence text, int newCursorPosition) {
                // A committed newline is the keyboard inserting a line break, for example the
                // hold-for-newline gesture of a send key; it never means "send the draft".
                boolean newline = "\n".contentEquals(text);
                if (newline && !isEnabled()) return true;
                if (handleLongPaste(text, true)) return true;
                return super.commitText(text, newCursorPosition);
            }
            @Override public boolean performEditorAction(int action) {
                // A keyboard without an action for this field is showing its Enter key. Sogou
                // reports its newline key as ACTION_UNSPECIFIED, so the two plain-enter modes
                // must insert a line break instead of taking the default Send path.
                String mode = enterMode();
                boolean plainEnter = mode.equals("newline") || mode.equals("button");
                if (action == EditorInfo.IME_ACTION_NONE) { if (isEnabled()) insertNewline(); return true; }
                if (action == EditorInfo.IME_ACTION_SEND || action == EditorInfo.IME_ACTION_DONE) {
                    sendFromKeyboard(); return true;
                }
                if (action == EditorInfo.IME_ACTION_UNSPECIFIED) {
                    if (plainEnter) { if (isEnabled()) insertNewline(); }
                    else sendFromKeyboard();
                    return true;
                }
                return super.performEditorAction(action);
            }
        };
    }
}
