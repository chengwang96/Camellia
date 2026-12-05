package app.camellia.mobile;

import android.annotation.SuppressLint;
import android.os.Build;
import android.text.Layout;
import android.widget.TextView;

/** Stable wrapping for selectable-looking prose outside a selection editor. */
final class ReadableText {
    private ReadableText() {}

    @SuppressLint("WrongConstant")
    static void wrap(TextView view) {
        view.setHorizontallyScrolling(false);
        if (Build.VERSION.SDK_INT >= 29) {
            view.setBreakStrategy(android.graphics.text.LineBreaker.BREAK_STRATEGY_HIGH_QUALITY);
        } else if (Build.VERSION.SDK_INT >= 23) {
            view.setBreakStrategy(Layout.BREAK_STRATEGY_HIGH_QUALITY);
        }
        if (Build.VERSION.SDK_INT >= 23) {
            view.setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE);
        }
    }
}
