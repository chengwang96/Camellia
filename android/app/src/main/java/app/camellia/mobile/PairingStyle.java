package app.camellia.mobile;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

/** The Android pairing page's grouped cards, rows and tonal actions. */
final class PairingStyle {
    private final Context context;
    final SettingsStyle settings;
    final int page, card, ink, muted, line, blue, blueSoft, blueLine, bluePanel, green, dot, iconFill, iconInk;
    private final boolean dark;

    PairingStyle(Context context) {
        this.context = context;
        settings = new SettingsStyle(context);
        dark = settings.palette().dark;
        page = color(0xfff4f5f8, 0xff1a1b22);
        card = color(Color.WHITE, 0xff242630);
        ink = color(0xff1c2430, 0xffe7ebf5);
        muted = color(0xff5e6879, 0xffa9b1c0);
        line = color(0xffe4e7ee, 0xff383c4c);
        blue = color(0xff3e55ce, 0xffb0baff);
        blueSoft = color(0xffedf0ff, 0xff31385e);
        blueLine = color(0xffdce3fb, 0xff414b78);
        bluePanel = color(0xfff6f7ff, 0xff282c44);
        green = color(0xff167249, 0xff7bd9ae);
        dot = color(0xff27945f, 0xff58c896);
        iconFill = color(0xfff0f2f6, 0xff2e3241);
        iconInk = color(0xff626e84, 0xffb0b9d1);
    }

    private int color(int light, int darkValue) { return dark ? darkValue : light; }
    int dp(int value) { return settings.dp(value); }

    TextView label(String value, int size, int color, int weight) {
        TextView text = new TextView(context);
        text.setText(value);
        text.setTextSize(size);
        text.setTextColor(color);
        text.setIncludeFontPadding(false);
        text.setTypeface(typeface(weight));
        return text;
    }

    private Typeface typeface(int weight) {
        if (android.os.Build.VERSION.SDK_INT >= 28) return Typeface.create(Typeface.DEFAULT, weight, false);
        return Typeface.create(weight >= 600 ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL);
    }

    LinearLayout row(int height, int left, int vertical, int right) {
        LinearLayout row = new LinearLayout(context);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(dp(height));
        row.setPaddingRelative(dp(left), dp(vertical), dp(right), dp(vertical));
        return row;
    }

    ImageView icon(String kind, int color, int fill, int size, int inset) {
        ImageView view = new ImageView(context);
        view.setImageDrawable(new LineIcon(kind, color));
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        if (fill != Color.TRANSPARENT) view.setBackground(settings.round(fill, size <= 30 ? 8 : 10));
        view.setPadding(dp(inset), dp(inset), dp(inset), dp(inset));
        view.setLayoutParams(new LinearLayout.LayoutParams(dp(size), dp(size)));
        return view;
    }

    LinearLayout group(LinearLayout parent, boolean network) {
        LinearLayout group = new LinearLayout(context);
        group.setOrientation(LinearLayout.VERTICAL);
        GradientDrawable background = network
            ? new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[]{blueSoft, bluePanel})
            : settings.round(card, 16);
        background.setCornerRadius(dp(16));
        background.setStroke(dp(1), network ? blueLine : line);
        group.setBackground(background);
        group.setPadding(dp(1), dp(1), dp(1), dp(1));
        group.setClipToOutline(true);
        parent.addView(group, new LinearLayout.LayoutParams(-1, -2));
        return group;
    }

    void divider(LinearLayout group, int start, int end, int color) {
        View divider = new View(context);
        divider.setBackgroundColor(color);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, dp(1));
        params.setMarginStart(dp(start)); params.setMarginEnd(dp(end));
        group.addView(divider, params);
    }

    void clickable(View view) {
        view.setFocusable(true);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), null,
            settings.round(Color.WHITE, 10)));
    }

    void compactField(EditText field) {
        field.setMinimumHeight(dp(44));
        field.setPaddingRelative(dp(9), dp(6), dp(9), dp(6));
        field.setTextSize(16);
    }

    Button action(String label, boolean primary) {
        Button button = new Button(context);
        button.setText(label); button.setAllCaps(false); button.setTextSize(primary ? 14 : 13);
        button.setTypeface(typeface(650));
        button.setIncludeFontPadding(false);
        button.setMinHeight(dp(44)); button.setMinimumHeight(dp(44));
        button.setMinWidth(dp(65)); button.setMinimumWidth(dp(65));
        button.setPaddingRelative(dp(8), dp(6), dp(8), dp(6));
        button.setGravity(Gravity.CENTER);
        button.setStateListAnimator(null);
        button.setTextColor(new ColorStateList(
            new int[][]{new int[]{-android.R.attr.state_enabled}, new int[]{}},
            new int[]{muted, primary ? Color.WHITE : blue}));
        GradientDrawable fill = settings.round(primary ? 0xff465ee7 : blueSoft, primary ? 10 : 9);
        RippleDrawable ripple = new RippleDrawable(ColorStateList.valueOf(0x20000000), fill, null);
        button.setBackground(primary ? ripple : new InsetDrawable(ripple, 0, dp(5), 0, dp(5)));
        return button;
    }
}
