package app.camellia.mobile;

import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.View.MeasureSpec;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Non-interactive speech feedback above the finger, outside the measured chat dock. */
final class DictationBubble {
    private final ComposerInput input;
    private final ChatStyle style;
    private final ViewGroup root;
    private final LinearLayout panel;
    private final TextView preview, status;
    private final GradientDrawable face;
    private final LineIcon meter;
    private final int normal, warning;

    DictationBubble(ComposerInput input, ChatStyle style) {
        this.input = input;
        this.style = style;
        root = (ViewGroup) input.getRootView();
        Palette palette = Palette.of(input.getContext());
        normal = palette.accent;
        warning = palette.error;
        face = style.rounded(normal);
        panel = new LinearLayout(input.getContext());
        panel.setLayoutDirection(input.getLayoutDirection());
        panel.setBackground(face);
        panel.setElevation(style.dp(5));
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setPadding(style.dp(16), style.dp(12), style.dp(16), style.dp(12));
        preview = new TextView(input.getContext());
        preview.setTextSize(Palette.TEXT_ROW);
        preview.setTextColor(palette.onAccent);
        preview.setSingleLine();
        preview.setEllipsize(TextUtils.TruncateAt.START);
        preview.setPadding(0, 0, 0, style.dp(6));
        panel.addView(preview, new LinearLayout.LayoutParams(-2, -2));
        status = new TextView(input.getContext());
        status.setGravity(Gravity.CENTER);
        status.setTextSize(Palette.TEXT_BODY);
        status.setTextColor(palette.onAccent);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        meter = new LineIcon("voice", palette.onAccent);
        meter.setBounds(0, 0, style.dp(22), style.dp(22));
        status.setCompoundDrawablePadding(style.dp(8));
        panel.addView(status, new LinearLayout.LayoutParams(-2, -2));
        root.getOverlay().add(panel);
    }

    void show(String prompt, String text, boolean discard) {
        face.setColor(discard ? warning : normal);
        status.setText(prompt);
        status.setCompoundDrawables(discard ? null : meter, null, null, null);
        preview.setVisibility(text.isEmpty() ? View.GONE : View.VISIBLE);
        preview.setText(text);
        int[] anchor = new int[2], origin = new int[2];
        input.getLocationInWindow(anchor);
        root.getLocationInWindow(origin);
        int width = Math.min(input.getWidth(), style.dp(380));
        panel.measure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.AT_MOST), MeasureSpec.UNSPECIFIED);
        int left = anchor[0] - origin[0] + (input.getWidth() - panel.getMeasuredWidth()) / 2;
        int top = Math.max(style.dp(8), anchor[1] - origin[1] - panel.getMeasuredHeight() - style.dp(80));
        panel.layout(left, top, left + panel.getMeasuredWidth(), top + panel.getMeasuredHeight());
    }

    void level(float rms) {
        meter.setLevel(Math.round(Math.min(1f, Math.max(0f, rms / 10f)) * 10000));
    }

    void dismiss() { root.getOverlay().remove(panel); }
}
