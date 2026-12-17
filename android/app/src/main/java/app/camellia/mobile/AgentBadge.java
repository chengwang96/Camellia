package app.camellia.mobile;

import android.content.Context;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.TextView;

/** A compact engine mark used by session rows and work cards. */
@android.annotation.SuppressLint("ViewConstructor")
final class AgentBadge extends TextView {
    AgentBadge(Context context, String engine, int sizeDp) {
        super(context);
        String label = initial(engine);
        setTag("agentBadge");
        setText(label);
        setTextSize(11);
        setTextColor(Palette.of(context).ink);
        setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        setGravity(Gravity.CENTER);
        setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        GradientDrawable face = new GradientDrawable();
        face.setShape(GradientDrawable.RECTANGLE);
        face.setCornerRadius(dp(sizeDp * 0.3f));
        face.setColor(Palette.of(context).surface);
        face.setStroke(dp(1), Palette.of(context).cardBorder);
        setBackground(face);
        setMinWidth(dp(sizeDp));
        setMinHeight(dp(sizeDp));
    }

    private static String initial(String engine) {
        if (engine == null || engine.isEmpty() || engine.equals("null")) return "•";
        return switch (engine) {
            case "codex" -> "C";
            case "claude" -> "Cl";
            case "kimi" -> "K";
            case "dsh" -> "D";
            case "antigravity" -> "A";
            case "grok" -> "G";
            default -> engine.isBlank() ? "A" : engine.substring(0, 1).toUpperCase(java.util.Locale.ROOT);
        };
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
