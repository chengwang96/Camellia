package app.camellia.mobile;

import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

@android.annotation.SuppressLint("ViewConstructor")
final class SettingsField extends LinearLayout {
    private final EditText input;
    private final TextView feedback;
    private final TextView label;
    private final View focusIndicator;
    private final ChatStyle style;
    private final SettingsStyle settings;
    private final int errorColor;
    private final boolean grouped;

    SettingsField(EditText input) {
        this(input, null);
    }

    SettingsField(EditText input, String labelText) {
        super(input.getContext());
        this.input = input; style = new ChatStyle(getContext());
        settings = new SettingsStyle(getContext()); errorColor = settings.error;
        grouped = labelText != null;
        setOrientation(VERTICAL);
        int inset = style.dp(grouped ? 14 : 2);
        setPadding(inset, style.dp(grouped ? 11 : 2), inset, style.dp(grouped ? 10 : 2));
        if (grouped) {
            if (input.getId() == View.NO_ID) input.setId(View.generateViewId());
            label = new TextView(getContext());
            label.setText(labelText); label.setTextSize(Palette.TEXT_SMALL); label.setTextColor(settings.secondary);
            label.setLabelFor(input.getId());
            addView(label, new LayoutParams(-1, -2));
        } else label = null;
        input.setBackgroundTintList(null);
        input.setPadding(style.dp(grouped ? 0 : 16), style.dp(grouped ? 4 : 14),
            style.dp(grouped ? 0 : 16), style.dp(grouped ? 7 : 14));
        input.setMinimumHeight(style.dp(grouped ? 40 : 52));
        input.setTextColor(settings.ink);
        input.setHintTextColor(settings.palette().caption);
        input.setHighlightColor((style.accent & 0x00ffffff) | 0x33000000);
        addView(input, new LayoutParams(-1, -2));
        if (grouped) {
            focusIndicator = new View(getContext());
            focusIndicator.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            addView(focusIndicator, new LayoutParams(-1, style.dp(2)));
        } else focusIndicator = null;
        feedback = new TextView(getContext()); feedback.setTextSize(Palette.TEXT_NOTE); feedback.setTextColor(errorColor);
        feedback.setPadding(style.dp(grouped ? 0 : 12), style.dp(8), style.dp(grouped ? 0 : 12), style.dp(4));
        feedback.setTag(input.getTag() + "Error"); feedback.setVisibility(GONE);
        feedback.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        addView(feedback, new LayoutParams(-1, -2));
        input.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View host, AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(host, info);
                boolean invalid = feedback.getVisibility() == VISIBLE;
                info.setContentInvalid(invalid); info.setError(invalid ? feedback.getText() : null);
            }
        });
        input.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence text, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence text, int start, int before, int count) {
                if (feedback.getVisibility() == VISIBLE) {
                    feedback.setText(""); feedback.setVisibility(GONE); updateBackground(false);
                }
            }
            @Override public void afterTextChanged(Editable text) {}
        });
        if (grouped) input.setOnFocusChangeListener((view, focused) ->
            updateBackground(feedback.getVisibility() == VISIBLE));
        updateBackground(false);
    }

    private GradientDrawable background(int border) {
        return settings.fieldBackground(border);
    }

    private void updateBackground(boolean invalid) {
        if (grouped) {
            input.setBackground(null);
            int color = invalid ? errorColor : input.hasFocus() ? style.accent : Color.TRANSPARENT;
            focusIndicator.setBackgroundColor(color);
            label.setTextColor(invalid ? errorColor : input.hasFocus() ? style.accent : settings.secondary);
            return;
        }
        StateListDrawable states = new StateListDrawable();
        states.addState(new int[]{android.R.attr.state_focused}, background(invalid ? errorColor : style.accent));
        states.addState(new int[]{}, background(invalid ? errorColor : settings.fieldBorder));
        input.setBackground(states);
    }

    void showError(String message) {
        feedback.setText(message); feedback.setVisibility(VISIBLE); updateBackground(true); input.requestFocus();
    }
}
