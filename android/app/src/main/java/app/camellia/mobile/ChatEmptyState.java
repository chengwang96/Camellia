package app.camellia.mobile;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

@android.annotation.SuppressLint("ViewConstructor")
final class ChatEmptyState extends LinearLayout {
    private final ChatStyle style;

    ChatEmptyState(Context context, ChatStyle style, String icon, String title, String description) {
        this(context, style, icon, title, description, "", null);
    }

    ChatEmptyState(Context context, ChatStyle style, String icon, String title, String description,
                   String actionLabel, Runnable action) {
        super(context); setOrientation(VERTICAL); setGravity(Gravity.CENTER); setTag("chatEmptyState");
        this.style = style;
        setPadding(style.dp(20), style.dp(24), style.dp(20), style.dp(24));
        ImageView mark = new ImageView(context);
        if (icon.equals("brand")) mark.setImageResource(R.drawable.desktop_logo);
        else {
            mark.setImageDrawable(new LineIcon(icon, style.ink));
            mark.setPadding(style.dp(9), style.dp(9), style.dp(9), style.dp(9));
            mark.setBackground(style.capsule(style.surface));
        }
        mark.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        addView(mark, new LayoutParams(style.dp(52), style.dp(52)));
        TextView heading = new TextView(context); heading.setText(title); heading.setTextColor(style.ink); heading.setTextSize(Palette.TEXT_DISPLAY);
        ChatFonts.apply(context, heading, Typeface.BOLD); heading.setGravity(Gravity.CENTER);
        heading.setPadding(0, style.dp(20), 0, style.dp(8));
        if (android.os.Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        addView(heading, new LayoutParams(-1, -2));
        TextView hint = new TextView(context); hint.setText(description); hint.setTextColor(style.muted); hint.setTextSize(Palette.TEXT_BODY);
        hint.setGravity(Gravity.CENTER); hint.setLineSpacing(style.dp(4), 1); addView(hint, new LayoutParams(-1, -2));
        if (action != null && !actionLabel.isEmpty()) addAction(actionLabel, "emptyStateAction", action);
    }

    void addAction(String label, String tag, Runnable action) {
        TextView button = new TextView(getContext()); button.setText(label); button.setTextColor(style.ink); button.setTextSize(Palette.TEXT_INPUT);
        ChatFonts.apply(getContext(), button, Typeface.BOLD);
        button.setGravity(Gravity.CENTER); button.setMinHeight(style.dp(48)); button.setPadding(style.dp(20), style.dp(10), style.dp(20), style.dp(10));
        android.graphics.drawable.GradientDrawable face = style.outlinedCapsule(style.surface);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_PAGE), face, style.capsule(Color.WHITE)));
        style.raised(button, 1);
        button.setFocusable(true); button.setTag(tag); button.setOnClickListener(view -> action.run());
        LayoutParams params = new LayoutParams(-2, -2); params.topMargin = style.dp(20); addView(button, params);
    }
}
