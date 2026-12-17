package app.camellia.mobile;

import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.view.View;
import android.widget.LinearLayout;

/**
 * One grouped surface for a workspace header and its conversations.
 *
 * <p>The header keeps its existing disclosure and action tags so the list
 * remains navigable and long-pressable. The rows themselves are flat; the
 * section owns the outline and the inset hairlines between rows.
 */
@android.annotation.SuppressLint("ViewConstructor")
final class ConversationSection extends LinearLayout {
    final LinearLayout body;
    private final ChatStyle style;
    private final Palette palette;

    ConversationSection(Context context, ChatStyle style, View header) {
        this(context, style, header, true);
    }

    /**
     * @param headerInSurface whether the header belongs to the card and shares
     * its outline. Workspaces use that form. The standalone peer section puts
     * its heading on the page and cards only the conversations beneath it, so
     * it cannot be mistaken for another workspace row.
     */
    ConversationSection(Context context, ChatStyle style, View header, boolean headerInSurface) {
        super(context);
        this.style = style;
        palette = Palette.of(context);
        setOrientation(VERTICAL);
        setElevation(0f);
        if (headerInSurface) {
            setClipToOutline(true);
            GradientDrawable surface = style.rounded(palette.card);
            surface.setCornerRadius(style.dp(Palette.RADIUS_GROUP));
            surface.setStroke(style.dp(1), palette.cardBorder);
            setBackground(surface);
        }
        header.setMinimumHeight(style.dp(52));
        LinearLayout headerShell = new LinearLayout(context);
        headerShell.setOrientation(VERTICAL);
        // The section's outline replaces the old page margin. Inset a
        // dedicated shell rather than mutating the caller's header, so a
        // reused header cannot accumulate padding on a later render.
        headerShell.setPadding(headerInSurface ? style.dp(Palette.GROUP_HEADER_INSET) : 0, 0, 0, 0);
        headerShell.addView(header, new LayoutParams(-1, -2));
        addView(headerShell, new LayoutParams(-1, -2));
        body = new LinearLayout(context);
        body.setOrientation(VERTICAL);
        body.setPadding(0, 0, 0, style.dp(4));
        if (!headerInSurface) {
            GradientDrawable bodySurface = style.rounded(palette.card);
            bodySurface.setCornerRadius(style.dp(Palette.RADIUS_GROUP));
            bodySurface.setStroke(style.dp(1), palette.cardBorder);
            body.setBackground(bodySurface);
            body.setClipToOutline(true);
        }
        addView(body, new LayoutParams(-1, -2));
    }

    void setExpanded(boolean expanded) {
        body.setVisibility(expanded ? VISIBLE : GONE);
    }

    void addRow(View row) {
        if (body.getChildCount() > 0) addHairline();
        body.addView(row, new LayoutParams(-1, -2));
    }

    private void addHairline() {
        View line = new View(getContext());
        line.setBackgroundColor(palette.divider);
        line.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LayoutParams params = new LayoutParams(-1, Math.max(1, style.dp(1) / 2));
        params.setMargins(style.dp(43), 0, style.dp(12), 0);
        body.addView(line, params);
    }
}
