package app.camellia.mobile;

import android.content.Context;
import android.content.res.Configuration;
import java.util.Locale;

final class MobilePreferences {
    static String get(Context context, String key) {
        return context.getSharedPreferences("mobile-preferences", Context.MODE_PRIVATE).getString(key, "system");
    }

    static void set(Context context, String key, String value) {
        context.getSharedPreferences("mobile-preferences", Context.MODE_PRIVATE).edit().putString(key, value).apply();
    }

    static String enterMode(Context context) {
        String value = get(context, "enterMode");
        return value.equals("newline") || value.equals("button") ? value : "send";
    }

    static String deviceName(Context context) {
        String saved = savedDeviceName(context);
        if (!saved.isEmpty()) return saved;
        String model = android.os.Build.MODEL;
        return model == null || model.trim().isEmpty() ? "Android" : model.trim();
    }

    /** Only the name the user chose; empty means the platform default. */
    static String savedDeviceName(Context context) {
        if (context == null) return "";
        String value = context.getSharedPreferences("mobile-preferences", Context.MODE_PRIVATE).getString("deviceName", "");
        if (value != null && !value.trim().isEmpty()) return value.trim();
        return "";
    }

    /** New nodes follow the phone name; an upgraded node keeps its existing Tailscale name. */
    static boolean followDeviceName(Context context) {
        return context != null && !"existing".equals(get(context, "deviceNameFollow"));
    }

    static boolean hostnameInitialized(Context context) {
        return context != null && context.getSharedPreferences("mobile-preferences", Context.MODE_PRIVATE)
            .getString("deviceNameHostnameInitialized", "").equals("1");
    }

    static float chatTextSize(Context context, float base) {
        String size = get(context, "chatFontSize");
        return base * (size.equals("small") ? .9f : size.equals("large") ? 1.15f : size.equals("largest") ? 1.3f : 1f);
    }

    static boolean codeWrap(Context context) {
        return context.getSharedPreferences("markdown", Context.MODE_PRIVATE).getBoolean("codeWrap", false);
    }

    static void codeWrap(Context context, boolean enabled) {
        context.getSharedPreferences("markdown", Context.MODE_PRIVATE).edit().putBoolean("codeWrap", enabled).apply();
    }

    static boolean processExpanded(Context context, boolean live) {
        String mode = get(context, "processMode");
        return mode.equals("expanded") || mode.equals("live") && live;
    }

    static String signature(Context context) {
        return get(context, "language") + ":" + get(context, "theme") + ":" + get(context, "chatFontSize")
            + ":" + ChatFonts.selected(context)
            + ":" + codeWrap(context) + ":" + get(context, "processMode");
    }

    static Context wrap(Context context) {
        // Override only preferences. Copying the current configuration also pins
        // orientation, window bounds and dp sizes to the values at launch, so a
        // handled rotation keeps rebuilding the portrait layout on a tablet.
        Configuration config = new Configuration();
        String language = get(context, "language"), theme = get(context, "theme");
        if (!language.equals("system")) config.setLocale(Locale.forLanguageTag(language));
        if (!theme.equals("system")) config.uiMode = (config.uiMode & ~Configuration.UI_MODE_NIGHT_MASK)
            | (theme.equals("dark") ? Configuration.UI_MODE_NIGHT_YES : Configuration.UI_MODE_NIGHT_NO);
        return context.createConfigurationContext(config);
    }
}
