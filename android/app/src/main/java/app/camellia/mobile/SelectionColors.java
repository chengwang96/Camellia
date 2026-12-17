package app.camellia.mobile;

import android.widget.TextView;

/** Theme-aligned text-selection colours for native selectable prose. */
final class SelectionColors {
    private SelectionColors() {}

    static void prepare(TextView view, int accent, boolean selectable) {
        view.setHighlightColor(highlight(accent));
        if (selectable) view.setTextIsSelectable(true);
    }

    static int highlight(int accent) {
        return (accent & 0x00ffffff) | 0x33000000;
    }
}
