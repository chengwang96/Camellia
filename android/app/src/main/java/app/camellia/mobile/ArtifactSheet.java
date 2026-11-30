package app.camellia.mobile;

import android.app.Dialog;
import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

final class ArtifactSheet extends Dialog {
    final SettingsStyle style;
    final LinearLayout content, actions;

    private final boolean compact;
    private TextView count;
    private final boolean chinese;
    final int accent, tint, muted, canvas, border, ink;

    ArtifactSheet(Context context, String title, String subtitle) {
        this(context, title, subtitle, false);
    }

    ArtifactSheet(Context context, String title, String subtitle, boolean compact) {
        super(context); requestWindowFeature(Window.FEATURE_NO_TITLE);
        style = new SettingsStyle(context);
        this.compact = compact;
        chinese = context.getResources().getConfiguration().getLocales().get(0).getLanguage().equals("zh");
        boolean dark = style.palette().dark;
        accent = dark ? 0xffb6c1ff : 0xff3e54d4;
        tint = dark ? 0xff303a61 : 0xffeef0ff;
        muted = dark ? 0xffabb5cc : 0xff57647b;
        canvas = dark ? 0xff1b1e27 : 0xfff1f3f8;
        border = dark ? 0xff3a4256 : 0xffe4e8f2;
        ink = dark ? 0xffe9edf7 : 0xff1c2435;
        int surface = dark ? 0xff252936 : Color.WHITE;
        LinearLayout panel = column();
        panel.setPadding(dp(15), dp(compact ? 9 : 12), dp(15), dp(17));
        panel.setBackground(rounded(compact ? surface : style.background, compact ? 26 : Palette.RADIUS_SHEET));
        View handle = new View(context); handle.setBackground(rounded(style.divider, Palette.RADIUS_GRIP));
        handle.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams grip = new LinearLayout.LayoutParams(dp(compact ? 32 : 36), dp(4));
        grip.gravity = Gravity.CENTER_HORIZONTAL; grip.bottomMargin = dp(compact ? 3 : 12); panel.addView(handle, grip);
        if (compact) {
            LinearLayout header = new LinearLayout(context);
            header.setGravity(Gravity.CENTER_VERTICAL); header.setMinimumHeight(dp(65));
            header.setPaddingRelative(dp(4), dp(4), 0, dp(9));
            LinearLayout titles = column();
            TextView heading = compactText(title, 21, ink);
            heading.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
            if (android.os.Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
            titles.addView(heading);
            count = compactText("", 12, muted); count.setPadding(0, dp(3), 0, 0);
            count.setVisibility(View.GONE);
            titles.addView(count);
            header.addView(titles, new LinearLayout.LayoutParams(0, -2, 1));
            ImageButton close = iconAction("close", chinese ? "关闭" : "Close", muted, canvas, this::dismiss);
            close.setTag("artifactDone"); header.addView(close);
            panel.addView(header);
        } else {
            panel.addView(style.header(title, chinese ? "返回" : "Back", this::dismiss));
        }
        if (!subtitle.isEmpty()) style.note(panel, subtitle);
        content = column();
        ScrollView scroll = compact ? ScrollViews.capped(context,
            () -> Math.max(dp(100), Math.min(dp(565), context.getResources().getDisplayMetrics().heightPixels * 83 / 100 - dp(95))))
            : ScrollViews.plain(context);
        scroll.setFillViewport(false); scroll.addView(content);
        panel.addView(scroll, compact ? new LinearLayout.LayoutParams(-1, -2) : new LinearLayout.LayoutParams(-1, 0, 1));
        actions = column(); panel.addView(actions); setContentView(panel);
        getWindow().setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_DIM_BEHIND); getWindow().setDimAmount(.28f);
        getWindow().setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
    }

    @Override public void show() {
        super.show();
        android.util.DisplayMetrics metrics = getContext().getResources().getDisplayMetrics();
        getWindow().setLayout(Math.min(dp(compact ? 424 : 560), metrics.widthPixels - dp(compact ? 16 : 24)),
            compact ? android.view.WindowManager.LayoutParams.WRAP_CONTENT : Math.min(dp(660), (int) (metrics.heightPixels * .83f)));
        var attributes = getWindow().getAttributes(); attributes.y = dp(12); getWindow().setAttributes(attributes);
    }
    TextView compactText(String value, int size, int color) {
        TextView result = text(value, size, color);
        result.setIncludeFontPadding(false);
        result.setLineSpacing(0, 1);
        return result;
    }

    void fileCount(int total, boolean more) {
        count.setText(chinese ? (more ? "已加载 " : "") + total + " 个文件"
            : (more ? "Loaded " : "") + total + (total == 1 ? " file" : " files"));
        count.setVisibility(View.VISIBLE);
    }

    ImageButton iconAction(String icon, String label, int color, int fill, Runnable action) {
        ImageButton button = new ImageButton(getContext());
        button.setLayoutParams(new LinearLayout.LayoutParams(dp(44), dp(44)));
        button.setImageDrawable(new LineIcon(icon, color));
        button.setScaleType(android.widget.ImageView.ScaleType.FIT_CENTER);
        GradientDrawable shape = rounded(fill, icon.equals("close") ? 20 : 10);
        RippleDrawable ripple = new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_CARD),
            null, rounded(Color.WHITE, 10));
        button.setBackground(new InsetDrawable(shape, dp(5)));
        button.setPadding(dp(12), dp(12), dp(12), dp(12));
        button.setForeground(ripple);
        button.setContentDescription(label);
        if (android.os.Build.VERSION.SDK_INT >= 26) button.setTooltipText(label);
        button.setOnClickListener(view -> action.run());
        return button;
    }

    int dp(int value) { return style.dp(value); }
    LinearLayout column() { LinearLayout layout = new LinearLayout(getContext()); layout.setOrientation(LinearLayout.VERTICAL); return layout; }
    GradientDrawable rounded(int color, int radius) { return style.round(color, radius); }
    TextView text(String value, int size, int color) {
        TextView text = new TextView(getContext()); text.setText(value); text.setTextSize(size); text.setTextColor(color);
        text.setLineSpacing(dp(3), 1); return text;
    }
    TextView action(String value, boolean primary, Runnable action) {
        TextView button = new TextView(getContext()); button.setText(value); ActionStyle.dialog(button, primary);
        button.setOnClickListener(view -> action.run());
        button.setAccessibilityDelegate(new View.AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(host, info); info.setClassName("android.widget.Button");
            }
        });
        return button;
    }
}
