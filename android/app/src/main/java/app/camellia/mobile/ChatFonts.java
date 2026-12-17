package app.camellia.mobile;

import android.content.Context;
import android.graphics.Typeface;

/**
 * The font families available to the mobile chat surface.
 *
 * <p>Android does not expose an enumerable catalog of third-party fonts. The
 * families below are the public system aliases plus the optional "rounded"
 * family that manufacturers add when available; Typeface resolves a missing
 * alias back to the platform default instead of failing.
 */
final class ChatFonts {
    static final String SYSTEM = "system";
    static final String SANS = "sans";
    static final String SERIF = "serif";
    static final String MONO = "mono";
    static final String ROUNDED = "rounded";
    static final String CONDENSED = "condensed";
    static final String CASUAL = "casual";
    static final String CURSIVE = "cursive";
    static final String SERIF_MONO = "serif-mono";

    static final String KEY = "chatFontFamily";

    private ChatFonts() {}

    static String selected(Context context) {
        String value = MobilePreferences.get(context, KEY);
        return known(value) ? value : SYSTEM;
    }

    static boolean known(String value) {
        return SYSTEM.equals(value) || SANS.equals(value) || SERIF.equals(value)
            || MONO.equals(value) || ROUNDED.equals(value) || CONDENSED.equals(value)
            || CASUAL.equals(value) || CURSIVE.equals(value) || SERIF_MONO.equals(value);
    }

    static String[] values() {
        return new String[]{SYSTEM, SANS, SERIF, MONO, ROUNDED, CONDENSED, CASUAL, CURSIVE, SERIF_MONO};
    }

    static String[] labels(boolean chinese) {
        return new String[]{
            chinese ? "跟随系统" : "System default",
            chinese ? "无衬线" : "Sans serif",
            chinese ? "衬线" : "Serif",
            chinese ? "等宽" : "Monospace",
            chinese ? "圆体" : "Rounded",
            chinese ? "窄体" : "Condensed",
            chinese ? "手写" : "Casual",
            chinese ? "草书" : "Cursive",
            chinese ? "衬线等宽" : "Serif monospace"
        };
    }

    static Typeface typeface(String family, int style) {
        if (SANS.equals(family)) return Typeface.create(style == Typeface.BOLD ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL);
        if (SERIF.equals(family)) return Typeface.create("serif", style);
        if (MONO.equals(family)) return Typeface.create("monospace", style);
        if (ROUNDED.equals(family)) return Typeface.create("sans-serif-rounded", style);
        if (CONDENSED.equals(family)) return Typeface.create(style == Typeface.BOLD ? "sans-serif-condensed-medium" : "sans-serif-condensed", Typeface.NORMAL);
        if (CASUAL.equals(family)) return Typeface.create("casual", style);
        if (CURSIVE.equals(family)) return Typeface.create("cursive", style);
        if (SERIF_MONO.equals(family)) return Typeface.create("serif-monospace", style);
        return Typeface.create(style == Typeface.BOLD ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL);
    }

    /** Apply the selected family while retaining a widget's explicit weight. */
    static void apply(Context context, android.widget.TextView view, int style) {
        view.setTypeface(typeface(selected(context), style));
    }
}

