package app.camellia.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.UUID;

public final class SettingsActivity extends Activity {
    private ChatStyle style;
    private SettingsStyle settingsStyle;
    private boolean chinese;
    private String section;
    private LocalChatStore store;
    private PageTransitions pages;
    private LinearLayout content;
    private TextView status;
    private TextView storageStatus;
    private Runnable dismissStatus;
    private AlertDialog dialog;
    private ChoiceDropdown choiceDropdown;
    private java.util.concurrent.ExecutorService worker;
    private boolean computerBusy;
    private boolean finishingAfterSave;
    private TextView storageRetry;
    private String storageError = "";
    private View tabletCategories;
    private int tabletCategoryScroll;
    private List<DownloadedArtifact> downloadedArtifacts;
    private final LinkedHashSet<String> selectedDownloadedArtifacts = new LinkedHashSet<>();
    private final LinkedHashMap<String, DownloadedSelection> downloadedSelections = new LinkedHashMap<>();
    private LinearLayout downloadedSelectAll;
    private LinearLayout downloadedDeleteSelected;
    private int downloadedArtifactsTicket;
    private boolean downloadedDeleting;

    private static final class DownloadedSelection {
        final SelectionMark mark;
        final LinearLayout row;
        final String description;
        final String id;

        DownloadedSelection(SelectionMark mark, LinearLayout row, String description, String id) {
            this.mark = mark;
            this.row = row;
            this.description = description;
            this.id = id;
        }
    }

    @Override protected void attachBaseContext(Context context) { super.attachBaseContext(MobilePreferences.wrap(context)); }

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved); MobileOrientation.lockPhonePortrait(this); PageTransitions.configureActivity(this);
        style = new ChatStyle(this); chinese = getResources().getConfiguration().getLocales().get(0).getLanguage().equals("zh");
        settingsStyle = new SettingsStyle(this);
        section = saved == null ? getIntent().getStringExtra("section") : saved.getString("section");
        if (section == null) section = "providers";
        if (saved != null) tabletCategoryScroll = saved.getInt(TabletScaffold.CATEGORY_SCROLL, 0);
        pages = new PageTransitions(this);
        worker = java.util.concurrent.Executors.newSingleThreadExecutor();
        EmbeddedNetwork.initialize(getApplicationContext());
        getWindow().setStatusBarColor(settingsStyle.background);
        getWindow().setNavigationBarColor(android.graphics.Color.TRANSPARENT);
        if (android.os.Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        if ((getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK) != android.content.res.Configuration.UI_MODE_NIGHT_YES)
            getWindow().getDecorView().setSystemUiVisibility(getWindow().getDecorView().getSystemUiVisibility()
                | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        loadStore();
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) {
            getWindow().setNavigationBarColor(android.graphics.Color.TRANSPARENT);
            if (android.os.Build.VERSION.SDK_INT >= 29) getWindow().setNavigationBarContrastEnforced(false);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent); PageTransitions.configureActivity(this);
        String target = intent.getStringExtra("section");
        if (target != null) selectTabletSection(target);
        TabletScaffold.applyCategoryScroll(this);
    }

    @Override public void onConfigurationChanged(android.content.res.Configuration configuration) {
        android.view.Window focusWindow = EditorFocusState.focusedWindow(this, dialog);
        EditorFocusState focus = EditorFocusState.capture(focusWindow);
        android.widget.EditText previousName = getWindow().getDecorView().findViewWithTag("tabletDeviceNameInput");
        String draftName = previousName == null ? null : previousName.getText().toString();
        ScrollView previousBody = getWindow().getDecorView().findViewWithTag("settingsScroll");
        int bodyY = previousBody == null ? 0 : previousBody.getScrollY();
        super.onConfigurationChanged(configuration); PageTransitions.configureActivity(this);
        if (choiceDropdown != null) choiceDropdown.dismiss();
        try {
            if (store == null) shell(tr("正在读取设置…", "Loading settings…")); else render();
            android.widget.EditText name = getWindow().getDecorView().findViewWithTag("tabletDeviceNameInput");
            if (draftName != null && name != null) name.setText(draftName);
            DialogWindows.requestLayout(this); focus.restore(focusWindow);
            ScrollView body = getWindow().getDecorView().findViewWithTag("settingsScroll");
            if (body != null) TabletScaffold.restoreScroll(body, bodyY);
        } catch (Exception error) { failure(error); }
    }

    private void loadStore() {
        shell(tr("正在读取设置…", "Loading settings…"));
        LocalChatStore.open(this, null, new LocalChatStore.Callback<>() {
            public void done(LocalChatStore value) {
                if (isDestroyed()) return;
                store = value;
                try {
                    render();
                    if (value.cleanupError != null) failure(value.cleanupError);
                    if (value.pendingError != null) storageFailure(value.pendingError);
                }
                catch (Exception error) { failure(error); }
            }
            public void failed(Exception error) {
                if (isDestroyed()) return;
                failure(error);
                TextView retry = settingsStyle.secondaryButton(tr("重新读取", "Read again"),
                    "localStorageLoadRetry", SettingsActivity.this::loadStore);
                content.addView(retry);
            }
        });
    }

    @Override protected void onSaveInstanceState(Bundle saved) {
        super.onSaveInstanceState(saved); saved.putString("section", section);
        tabletCategoryScroll = tabletCategories == null ? TabletScaffold.consumeCategoryScroll(this, tabletCategoryScroll) : TabletScaffold.categoryScroll(tabletCategories);
        saved.putInt(TabletScaffold.CATEGORY_SCROLL, tabletCategoryScroll);
    }
    @Override protected void onStop() {
        if (choiceDropdown != null) choiceDropdown.dismiss();
        clearStatus();
        pages.finishTransition();
        if (store != null) try { store.flush(stored(value -> {})); } catch (Exception error) { storageFailure(error); }
        super.onStop();
    }
    @Override protected void onDestroy() { clearStatus(); if (choiceDropdown != null) choiceDropdown.dismiss(); if (dialog != null) dialog.dismiss(); if (worker != null) worker.shutdownNow(); super.onDestroy(); }
    @Override public void finish() {
        if (choiceDropdown != null) choiceDropdown.dismiss();
        if (store == null || finishingAfterSave) { super.finish(); PageTransitions.closeActivity(this); return; }
        try { store.flush(stored(value -> { finishingAfterSave = true; finish(); })); }
        catch (Exception error) { storageFailure(error); }
    }

    private interface Stored<T> { void run(T value) throws Exception; }
    private <T> LocalChatStore.Callback<T> stored(Stored<T> action) {
        return new LocalChatStore.Callback<>() {
            public void done(T value) {
                if (isDestroyed()) return;
                try { action.run(value); } catch (Exception error) { storageFailure(error); }
            }
            public void failed(Exception error) { if (!isDestroyed()) storageFailure(error); }
        };
    }
    private void storageFailure(Exception error) {
        storageError = ErrorDetails.withSummary(chinese, tr("设置尚未保存，请重试。", "Settings have not been saved. Retry."), error);
        clearStatus();
        if (storageStatus != null) { storageStatus.setText(storageError); storageStatus.setVisibility(View.VISIBLE); }
        if (storageRetry != null) storageRetry.setVisibility(View.VISIBLE);
    }
    private void retryStorage() {
        try { store.flush(stored(value -> { storageError = ""; storageRetry.setVisibility(View.GONE); storageStatus.setText(""); storageStatus.setVisibility(View.GONE); })); }
        catch (Exception error) { storageFailure(error); }
    }

    private String tr(String zh, String en) { return chinese ? zh : en; }
    private int dp(int value) { return style.dp(value); }
    private LinearLayout column() { LinearLayout result = new LinearLayout(this); result.setOrientation(LinearLayout.VERTICAL); return result; }
    private TextView text(String value, int size, int color) {
        TextView result = new TextView(this); result.setText(value); result.setTextSize(size); result.setTextColor(color); result.setPadding(0, dp(5), 0, dp(5)); return result;
    }
    private void shell(String title) {
        clearStatus();
        if (tabletCategories != null) tabletCategoryScroll = TabletScaffold.categoryScroll(tabletCategories);
        tabletCategoryScroll = TabletScaffold.consumeCategoryScroll(this, tabletCategoryScroll);
        tabletCategories = null;
        LinearLayout root = column(); root.setBackground(settingsStyle.palette().pageBackground());
        root.setClipChildren(true); root.setClipToPadding(true);
        root.setPadding(dp(16), dp(6), dp(16), 0);
        root.addView(MobileLayout.useTabletRail(getResources().getConfiguration()) ? settingsStyle.header(title) : settingsStyle.header(title, tr("返回", "Back"), this::finish));
        FrameLayout viewport = new FrameLayout(this); viewport.setTag("settingsViewport");
        // Keep scrolling text and elevated cards inside the body, below the header and system insets.
        viewport.setClipChildren(true); viewport.setClipToPadding(true);
        ScrollView scroll = ScrollViews.plain(this); scroll.setTag("settingsScroll"); scroll.setVerticalScrollBarEnabled(false);
        scroll.setClipToPadding(false); scroll.setPadding(0, 0, 0, dp(20));
        content = column(); content.setPadding(0, dp(12), 0, dp(16)); scroll.addView(content);
        viewport.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        root.addView(viewport, new LinearLayout.LayoutParams(-1, 0, 1));
        status = text("", Palette.TEXT_BODY, settingsStyle.ink); status.setTag("settingsStatus");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setGravity(Gravity.CENTER); status.setPadding(dp(16), dp(12), dp(16), dp(12));
        status.setMaxWidth(dp(560)); status.setElevation(dp(6));
        var bubble = settingsStyle.round(settingsStyle.card, Palette.RADIUS_CAPSULE);
        bubble.setStroke(dp(1), settingsStyle.palette().cardBorder); status.setBackground(bubble);
        status.setVisibility(View.GONE);
        FrameLayout.LayoutParams notice = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        notice.setMargins(dp(8), dp(8), dp(8), dp(12)); viewport.addView(status, notice);
        storageStatus = text(storageError, Palette.TEXT_NOTE, settingsStyle.error); storageStatus.setTag("settingsStorageError");
        storageStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        storageStatus.setVisibility(storageError.isEmpty() ? View.GONE : View.VISIBLE); root.addView(storageStatus);
        storageRetry = settingsStyle.secondaryButton(tr("重试保存", "Retry saving"),
            "settingsStorageRetry", this::retryStorage);
        storageRetry.setVisibility(storageError.isEmpty() ? View.GONE : View.VISIBLE); root.addView(storageRetry);
        View retry = storageRetry;
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            int left = insets.getSystemWindowInsetLeft(), top = insets.getSystemWindowInsetTop();
            int right = insets.getSystemWindowInsetRight();
            // IME resizing is handled by the window. Reserve actual system/cutout
            // space here, not an assumed phone height or a keyboard-sized footer.
            int bottom = Math.min(insets.getSystemWindowInsetBottom(), insets.getStableInsetBottom());
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets safe = insets.getInsets(android.view.WindowInsets.Type.systemBars()
                    | android.view.WindowInsets.Type.displayCutout());
                left = safe.left; top = safe.top; right = safe.right; bottom = safe.bottom;
            }
            view.setPadding(dp(16) + left, dp(6) + top, dp(16) + right, 0);
            // The viewport reaches the physical bottom. Internal padding lets
            // the final line scroll clear of gestures without an opaque strip.
            scroll.setPadding(0, 0, 0, dp(20) + bottom);
            LinearLayout.LayoutParams retryPlacement = (LinearLayout.LayoutParams) retry.getLayoutParams();
            int margin = dp(20) + bottom;
            if (retryPlacement.bottomMargin != margin) { retryPlacement.bottomMargin = margin; retry.setLayoutParams(retryPlacement); }
            return insets;
        });
        View page = root;
        if (MobileLayout.useTabletRail(getResources().getConfiguration())) {
            root.setOnApplyWindowInsetsListener(null);
            root.setPadding(dp(24), dp(8), dp(24), 0);
            View split = TabletScaffold.settingsBody(this, root, section, this::selectTabletSection, tabletCategoryScroll);
            tabletCategories = split.findViewWithTag("tabletSettingsCategories");
            page = TabletScaffold.wrap(this, split, "settings", () -> leaveForTablet("home"),
                () -> leaveForTablet("sessions"), () -> leaveForTablet("computers"), () -> {});
        }
        pages.show(page, section, 0, MobileLayout.useTabletRail(getResources().getConfiguration())); page.requestApplyInsets();
    }

    private void selectTabletSection(String target) {
        if (target.equals(section)) return;
        if (target.equals("network")) { leaveForTablet("network"); return; }
        if (target.equals("usage")) {
            try {
                JSONObject computer = new ComputerStore(new CredentialStore(this)).load();
                TabletScaffold.openSettingsCategory(this, new Intent(this, RemoteUsageActivity.class).putExtra("address", computer.optString("address")));
            } catch (Exception error) { failure(error); }
            return;
        }
        if (choiceDropdown != null) choiceDropdown.dismiss();
        if (dialog != null) dialog.dismiss();
        section = target;
        if (store == null) return;
        try { render(); } catch (Exception error) { failure(error); }
    }

    private void leaveForTablet(String destination) {
        Runnable leave = () -> {
            Intent target = new Intent(this, MainActivity.class).putExtra("tabletDestination", destination)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            if (destination.equals("network")) TabletScaffold.openSettingsCategory(this, target);
            else PageTransitions.openDestination(this, target);
            finishingAfterSave = true; PageTransitions.finishDestination(this);
        };
        if (store == null) { leave.run(); return; }
        try { store.flush(stored(value -> leave.run())); }
        catch (Exception error) { storageFailure(error); }
    }
    private void clearStatus() {
        if (status == null) return;
        if (dismissStatus != null) status.removeCallbacks(dismissStatus);
        dismissStatus = null; status.setText(""); status.setVisibility(View.GONE);
    }
    private void showStatus(String message) { showStatus(message, true); }
    private void showStatus(String message, boolean temporary) {
        clearStatus();
        if (status == null || message == null || message.isEmpty() || isFinishing() || isDestroyed()) return;
        status.setText(message); status.setVisibility(View.VISIBLE);
        if (!temporary) return;
        int duration = 4000;
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            var accessibility = getSystemService(android.view.accessibility.AccessibilityManager.class);
            if (accessibility != null) duration = accessibility.getRecommendedTimeoutMillis(duration,
                android.view.accessibility.AccessibilityManager.FLAG_CONTENT_TEXT);
        }
        dismissStatus = this::clearStatus; status.postDelayed(dismissStatus, duration);
    }
    private void failure(Exception error) { showStatus(error.getMessage() == null ? tr("无法保存，请重试。", "Could not save. Try again.") : LocalizedFailure.message(error, chinese), false); }
    private void render() throws Exception {
        if (section.equals("deviceName")) {
            shell(tr("本机名称", "Device name"));
            LinearLayout group = settingsStyle.group(content, "");
            EditText name = new EditorInput(this); name.setSingleLine(true); name.setTextSize(Palette.TEXT_ROW);
            name.setTextColor(settingsStyle.ink); name.setText(MobilePreferences.deviceName(this));
            name.setContentDescription(tr("本机名称", "Device name")); name.setTag("tabletDeviceNameInput");
            name.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(80)});
            group.addView(new SettingsField(name), new LinearLayout.LayoutParams(-1, -2));
            settingsStyle.action(group, tr("保存名称", "Save name"), "", "tabletDeviceNameSave", false, () -> {
                String value = name.getText().toString().trim();
                if (value.isEmpty()) { ((SettingsField) name.getParent()).showError(tr("请输入设备名称", "Enter a device name")); return; }
                MobilePreferences.set(this, "deviceName", value);
                EmbeddedNetwork.setNodeHostname(value);
                showStatus(tr("名称已保存", "Name saved"));
            });
        } else if (section.equals("about")) {
            shell(tr("关于 Camellia", "About Camellia"));
            String version = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            settingsStyle.valueRow(settingsStyle.group(content, ""), "file", tr("Camellia 版本", "Version"), version, "settings:about");
        } else if (section.equals("general")) general();
        else if (section.equals("reading")) reading();
        else if (section.equals("notifications")) notifications();
        else if (section.equals("downloads")) downloadedArtifactsPage();
        else if (section.equals("archived")) archived(); else providers();
    }

    private void reading() {
        shell(tr("阅读与显示", "Reading & display"));
        LinearLayout group = settingsStyle.group(content, "");
        preference(group, "chatFontSize", tr("聊天字号", "Chat text size"),
            new String[]{tr("小 · 90%", "Small · 90%"), tr("标准 · 100%", "Standard · 100%"),
                tr("大 · 115%", "Large · 115%"), tr("特大 · 130%", "Extra large · 130%")},
            new String[]{"small", "system", "large", "largest"});
        preference(group, ChatFonts.KEY, tr("聊天字体", "Chat font"),
            ChatFonts.labels(chinese), ChatFonts.values());
        settingsStyle.toggle(group, tr("代码自动换行", "Wrap code"),
            tr("长代码按屏幕宽度换行，复制时保留原文。", "Fit long code lines to the screen. Copied code stays unchanged."),
            "preference:codeWrap", MobilePreferences.codeWrap(this), (view, checked) -> {
                MobilePreferences.codeWrap(this, checked); reading();
            });
        preference(group, "processMode", tr("执行过程", "Execution process"),
            new String[]{tr("默认折叠", "Collapsed by default"), tr("执行时展开，完成后折叠", "Expand while running; collapse when finished"),
                tr("默认展开", "Expanded by default")}, new String[]{"system", "live", "expanded"});
        settingsStyle.note(content, tr("应用于这台手机的本地与远程聊天。字体列表来自设备字体库；字号仍随系统字体大小一起缩放。",
            "Applies to local and remote chats on this phone. The font list uses families from the device; text size still follows system scaling."));
        LinearLayout preview = settingsStyle.group(content, tr("预览", "Preview"));
        LinearLayout sample = column(); sample.setPadding(dp(14), dp(8), dp(14), dp(8)); sample.setTag("readingPreview");
        View rendered = new MarkdownView(this, settingsStyle.ink, settingsStyle.secondary, settingsStyle.field, settingsStyle.accent)
            .render(tr("这是聊天内容的字号预览。\n\n```java\nString message = \"Long code lines follow your word wrap setting.\";\n```",
                "Preview of chat text at the selected size.\n\n```java\nString message = \"Long code lines follow your word wrap setting.\";\n```"));
        rendered.findViewWithTag("markdownCodeWrap").setVisibility(View.GONE);
        rendered.findViewWithTag("markdownCodeCopy").setVisibility(View.GONE);
        sample.addView(rendered);
        preview.addView(sample);
    }

    private void notifications() {
        shell(tr("通知控制", "Notifications"));
        LinearLayout group = settingsStyle.group(content, "");
        settingsStyle.toggle(group, tr("会话通知", "Chat notifications"),
            tr("提醒新的回复、审批和执行失败。", "Notify about new replies, approval requests and failures."),
            "preference:chatNotifications", ChatNotifications.enabled(this), (view, checked) -> {
                MobilePreferences.set(this, "chatNotifications", checked ? "enabled" : "disabled");
                if (!checked) ChatNotifications.clear(this);
                if (checked && android.os.Build.VERSION.SDK_INT >= 33
                        && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED)
                    requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 74);
            });
        LinearLayout events = settingsStyle.group(content, tr("提醒内容", "Notify me about"));
        notificationToggle(events, "reply", tr("回复完成", "Reply completed"));
        notificationToggle(events, "approval", tr("等待审批或回答问题", "Approval or answer needed"));
        notificationToggle(events, "error", tr("执行失败", "Execution failed"));
        settingsStyle.toggle(events, tr("查看会话时也提醒", "Also notify while viewing the chat"), "",
            "preference:notifyForeground", MobilePreferences.get(this, "notifyForeground").equals("enabled"),
            (view, checked) -> MobilePreferences.set(this, "notifyForeground", checked ? "enabled" : "disabled"));
        LinearLayout system = settingsStyle.group(content, tr("系统权限", "System permission"));
        settingsStyle.action(system, tr("系统通知设置", "System notification settings"),
            ChatNotifications.allowed(this) ? tr("已允许 · 声音与震动由系统管理", "Allowed · sound and vibration are managed by Android")
                : tr("系统通知未开启，开启后才能收到提醒。", "Notifications are blocked by Android. Enable them to receive alerts."),
            "notificationSystemSettings", false, () -> {
                try { startActivity(new Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getPackageName())); }
                catch (Exception error) { failure(error); }
            });
        settingsStyle.note(content, tr("远程通知在连接保持期间接收；后台接收需要开启“短暂离开时保持连接”。应用被系统关闭后不接收推送。下载和连接保活通知独立管理。",
            "Remote alerts arrive while connected. Enable “Keep connection while away” to receive them in the background. No push alerts arrive after Android closes the app. Download and connection-service notifications are managed separately."));
    }

    private void notificationToggle(LinearLayout group, String type, String title) {
        settingsStyle.toggle(group, title, "", "preference:notify:" + type, ChatNotifications.categoryEnabled(this, type),
            (view, checked) -> {
                MobilePreferences.set(this, "notify:" + type, checked ? "enabled" : "disabled");
                if (!checked) ChatNotifications.clear(this, type);
            });
    }

    @Override protected void onResume() {
        super.onResume();
        if (store != null && section.equals("notifications")) notifications();
        if (store != null && section.equals("downloads") && downloadedArtifacts != null && !downloadedDeleting) {
            loadDownloadedArtifacts();
        }
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] grants) {
        super.onRequestPermissionsResult(request, permissions, grants);
        if (request == 74 && store != null && section.equals("notifications")) notifications();
    }

    private void general() {
        shell(tr("通用", "General"));
        LinearLayout group = settingsStyle.group(content, "");
        preference(group, "language", tr("语言", "Language"), new String[]{tr("跟随系统", "System"), "简体中文", "English"}, new String[]{"system", "zh-CN", "en"});
        settingsStyle.appearance(group, MobilePreferences.get(this, "theme"), tr("外观", "Appearance"),
            new String[]{tr("跟随系统", "System"), tr("浅色", "Light"), tr("深色", "Dark")}, value -> {
                MobilePreferences.set(this, "theme", value); recreate();
            });
        preference(group, "enterMode", tr("键盘回车", "Enter key"),
            new String[]{tr("回车发送，长按换行", "Enter sends; hold for newline"), tr("回车换行，长按发送", "Enter inserts newline; hold to send"), tr("仅点击发送按钮", "Send button only")},
            new String[]{"send", "newline", "button"});
        settingsStyle.toggle(group, tr("震动效果", "Haptic feedback"), tr("遵循系统触感设置", "Respects system haptic settings"),
            "preference:hapticFeedback", MobileHaptics.enabled(this), (view, checked) ->
                MobilePreferences.set(this, "hapticFeedback", checked ? "enabled" : "disabled"));
        downloadSettings();
        LinearLayout remote = settingsStyle.group(content, tr("远程控制", "Remote control"));
        settingsStyle.toggle(remote, tr("短暂离开时保持连接", "Keep connection while away"),
            tr("后台最多保持 30 分钟，短暂切换应用后可直接继续。", "Keep the connection for up to 30 minutes in the background so you can return quickly."),
            "preference:remoteKeepAlive", RemoteKeepAliveService.enabled(this), (view, checked) -> {
                MobilePreferences.set(this, "remoteKeepAlive", checked ? "enabled" : "disabled");
                if (!checked) RemoteKeepAliveService.finish(this, false);
                if (checked && RemoteKeepAliveService.eligible(this) && android.os.Build.VERSION.SDK_INT >= 33
                        && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, 73);
                }
            });
    }

    private void downloadSettings() {
        LinearLayout downloads = settingsStyle.group(content, tr("下载", "Downloads"));
        downloads.setTag("downloadSettings");
        TextView note = settingsStyle.note(content, tr("选择并授权一次，后续下载自动保存；同名文件自动编号。", "Authorize a folder once to save future downloads there. Duplicate names receive a number."));
        note.setTag("downloadDirectoryNote");
        boolean ask = DownloadDirectory.asksEachTime(this);
        settingsStyle.toggle(downloads, tr("每次选择保存位置", "Choose a location each time"), "",
            "preference:askDownloadLocationEachTime", ask, (view, checked) -> {
                DownloadDirectory.setAskEachTime(this, checked);
                renderDownloadFolder(downloads, note, checked);
            });
        renderDownloadFolder(downloads, note, ask);
    }

    private void renderDownloadFolder(LinearLayout downloads, TextView note, boolean ask) {
        // Keep the switch mounted while replacing the folder row and its divider.
        downloads.removeViews(1, downloads.getChildCount() - 1);
        note.setVisibility(ask ? View.GONE : View.VISIBLE);
        if (ask) return;
        String folder = DownloadDirectory.selected(this) == null
            ? tr("选择文件夹", "Choose a folder") : DownloadDirectory.label(this);
        settingsStyle.action(downloads, tr("默认下载目录", "Default download folder"), folder,
            "preference:downloadDirectory", false, () -> {
                try { startActivityForResult(DownloadDirectory.picker(this), DownloadDirectory.PICK_REQUEST); }
                catch (Exception error) { showStatus(tr("无法打开文件夹选择器。", "Cannot open the folder picker.")); }
            });
    }

    @Override protected void onActivityResult(int request, int result, android.content.Intent data) {
        super.onActivityResult(request, result, data);
        if (request != DownloadDirectory.PICK_REQUEST || result != RESULT_OK || data == null) return;
        worker.execute(() -> {
            try {
                DownloadDirectory.saveSelection(this, data);
                runOnUiThread(() -> {
                    if (isDestroyed() || !section.equals("general")) return;
                    LinearLayout downloads = content.findViewWithTag("downloadSettings");
                    if (downloads != null) renderDownloadFolder(downloads, content.findViewWithTag("downloadDirectoryNote"),
                        DownloadDirectory.asksEachTime(this));
                });
            } catch (Exception error) {
                runOnUiThread(() -> { if (!isDestroyed()) showStatus(tr("无法保存下载目录，请选择可写入的文件夹并允许访问。", "Cannot save this folder. Select a writable folder and allow access.")); });
            }
        });
    }
    private void preference(LinearLayout group, String key, String title, String[] labels, String[] values) {
        int selected = java.util.Arrays.asList(values).indexOf(MobilePreferences.get(this, key));
        final int current = Math.max(0, selected);
        // The choice goes on a second line, not in the narrow right-hand column:
        // these labels are sentences ("Enter sends; hold for newline"), and a
        // 100dp single-line slot truncated them to "Enter sends; h…".
        String icon = key.equals("theme") ? "appearance" : key.equals("language") ? "language"
            : key.equals("chatFontSize") || key.equals(ChatFonts.KEY) ? "file" : "settings";
        LinearLayout row = settingsStyle.preference(group, icon, title, labels[current], "preference:" + key, () -> {
            if (!key.equals("enterMode")) {
                if (choiceDropdown != null) choiceDropdown.dismiss();
                choiceDropdown = new ChoiceDropdown(group.findViewWithTag("preference:" + key), title, labels, current, false, which -> {
                    MobilePreferences.set(this, key, values[which]);
                    if (key.equals("chatFontSize") || key.equals(ChatFonts.KEY) || key.equals("processMode")) reading(); else recreate();
                });
                choiceDropdown.onDismiss(() -> choiceDropdown = null); return;
            }
            dialog = new SettingsChoiceDialog(this, title, labels, current, tr("取消", "Cancel"), which -> {
                MobilePreferences.set(this, key, values[which]);
                if (key.equals("chatFontSize") || key.equals(ChatFonts.KEY) || key.equals("processMode")) reading(); else recreate();
            });
            dialog.show();
        });
        if (!key.equals("enterMode")) ChoiceDropdown.indicator(row, false);
    }

    private void providers() throws Exception {
        shell(tr("供应商与 Key", "Providers & keys"));
        JSONArray providers = store.config().optJSONArray("providers");
        int providerCount = providers == null ? 0 : providers.length();
        if (providerCount == 0) {
            providerEmptyState();
        } else {
            providerOverview(providers);
        }
        settingsStyle.note(content, tr("API Key 加密保存在本机。\n导入会替换现有配置，聊天记录保留。",
            "API keys stay encrypted on this phone.\nImporting replaces provider setup; chats are kept."));
        if (providerCount > 0) {
            providerSectionHeader(providerCount);
            LinearLayout cards = settingsStyle.group(content, "");
            for (int index = 0; index < providerCount; index++) {
                if (index > 0) providerDivider(cards);
                cards.addView(providerCard(providers.getJSONObject(index), index),
                    new LinearLayout.LayoutParams(-1, -2));
            }
        }
        LinearLayout transfer = settingsStyle.group(content, tr("配置迁移", "Configuration transfer"));
        List<JSONObject> computers = pairedComputers();
        String computerName = computers.size() == 1 ? computers.get(0).optString("computerName", "").trim() : "";
        String importDetail;
        if (computers.isEmpty()) importDetail = tr("连接电脑后可读取其 API Key 配置", "Available once a computer is paired; reads its API key configuration");
        else if (computers.size() > 1) importDetail = tr("从已配对的电脑中选择要读取的一台", "Choose one of the paired computers");
        else if (computerName.isEmpty()) importDetail = tr("读取已连接电脑端的 API Key 与模型配置", "Reads API keys and models from the paired computer");
        else importDetail = tr("使用「" + computerName + "」的 API Key 与模型配置", "Uses API keys and models from “" + computerName + "”");
        settingsStyle.actionWithIcon(transfer, "computer", tr("从电脑导入", "Import from computer"), importDetail,
            "providerImportComputer", false, this::importFromComputer);
        settingsStyle.actionWithIcon(transfer, "copy", tr("粘贴导入", "Paste import"),
            tr("兼容电脑端配置，不影响聊天记录", "Compatible with desktop exports; chats are kept"),
            "providerImport", false, this::importConfig);
        if (providerCount > 0) {
            settingsStyle.actionWithIcon(transfer, "share", tr("复制导出", "Copy export"),
                tr("包含 API Key，仅粘贴到可信设备", "Includes API keys; paste only on trusted devices"),
                "providerExport", false, this::exportConfig);
        }
    }

    private void providerOverview(JSONArray providers) {
        Palette palette = settingsStyle.palette();
        int enabledCount = enabledProviderCount(providers);
        int routeCount = providerRouteCount();
        boolean ready = enabledCount > 0 && routeCount > 0;
        int signal = ready ? palette.accent : palette.warning;

        LinearLayout summary = new LinearLayout(this);
        summary.setOrientation(LinearLayout.HORIZONTAL);
        summary.setGravity(Gravity.CENTER_VERTICAL);
        summary.setPadding(dp(14), dp(14), dp(12), dp(14));
        summary.setTag("providerSummary");
        int fill = blend(palette.card, palette.accent, palette.dark ? .14f : .055f);
        var background = settingsStyle.round(fill, Palette.RADIUS_GROUP);
        background.setStroke(dp(1), blend(palette.cardBorder, palette.accent, palette.dark ? .24f : .10f));
        summary.setBackground(background);

        FrameLayout iconSurface = new FrameLayout(this);
        iconSurface.setTag("providerSummaryIconSurface");
        iconSurface.setBackground(providerSignalSurface(signal));
        ImageView icon = new ImageView(this);
        icon.setTag("providerSummaryIcon");
        icon.setImageDrawable(new LineIcon("key", signal));
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        iconSurface.addView(icon, new FrameLayout.LayoutParams(dp(21), dp(21), Gravity.CENTER));
        summary.addView(iconSurface, new LinearLayout.LayoutParams(dp(42), dp(42)));

        LinearLayout copy = new LinearLayout(this);
        copy.setOrientation(LinearLayout.VERTICAL);
        copy.setPadding(dp(12), 0, dp(10), 0);
        TextView title = settingsStyle.label(providerOverviewTitle(providers, routeCount),
            Palette.TEXT_ROW_STRONG, settingsStyle.ink);
        title.setTag("providerSummaryTitle");
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        copy.addView(title);
        TextView detail = settingsStyle.label(providerOverviewDetail(providers, routeCount),
            Palette.TEXT_NOTE, settingsStyle.secondary);
        detail.setTag("providerSummaryDetail");
        detail.setMaxLines(2);
        detail.setEllipsize(android.text.TextUtils.TruncateAt.END);
        copy.addView(detail);
        summary.addView(copy, new LinearLayout.LayoutParams(0, -2, 1));

        TextView add = new TextView(this);
        add.setText(tr("+ 添加", "+ Add"));
        add.setTag("providerAdd");
        add.setContentDescription(tr("添加供应商", "Add provider"));
        ActionStyle.page(add, true);
        add.setOnClickListener(view -> editProvider(-1));
        LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(-2, -2);
        addParams.setMarginStart(dp(8));
        summary.addView(add, addParams);

        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(4);
        content.addView(summary, params);
    }

    private void providerSectionHeader(int providerCount) {
        LinearLayout header = new LinearLayout(this);
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(dp(4), dp(16), dp(4), dp(6));
        header.setTag("providerSectionHeader");
        TextView title = settingsStyle.label(tr("我的供应商", "My providers"), Palette.TEXT_NOTE, settingsStyle.secondary);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        header.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        TextView count = new TextView(this);
        count.setText(String.valueOf(providerCount));
        count.setTextSize(Palette.TEXT_TINY);
        count.setTextColor(settingsStyle.secondary);
        count.setGravity(Gravity.CENTER);
        count.setMinWidth(dp(24));
        count.setPadding(dp(7), dp(3), dp(7), dp(3));
        var countBackground = settingsStyle.round(settingsStyle.card, 8);
        countBackground.setStroke(dp(1), settingsStyle.palette().cardBorder);
        count.setBackground(countBackground);
        count.setContentDescription(tr(providerCount + " 个供应商", providerCount == 1 ? "1 provider" : providerCount + " providers"));
        header.addView(count);
        content.addView(header, new LinearLayout.LayoutParams(-1, -2));
    }

    private void providerDivider(LinearLayout group) {
        View line = new View(this);
        line.setBackgroundColor(settingsStyle.divider);
        line.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, Math.max(1, dp(1) / 2));
        params.setMargins(dp(66), 0, dp(16), 0);
        group.addView(line, params);
    }

    private LinearLayout providerCard(JSONObject provider, int index) {
        String name = provider.optString("name", provider.optString("id"));
        String endpoint = provider.optString("baseUrl");
        boolean enabled = provider.optBoolean("enabled", true);
        int signal = providerSignal(provider);
        Palette palette = settingsStyle.palette();

        LinearLayout card = new LinearLayout(this);
        card.setGravity(Gravity.CENTER_VERTICAL);
        card.setMinimumHeight(dp(84));
        card.setPadding(dp(14), dp(12), dp(10), dp(12));
        card.setTag("providerEdit:" + index);
        card.setFocusable(true);
        card.setContentDescription(providerCardDescription(provider));
        card.setBackground(new android.graphics.drawable.RippleDrawable(
            android.content.res.ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), null,
            new android.graphics.drawable.ColorDrawable(Color.WHITE)));
        card.setOnClickListener(view -> editProvider(index));

        TextView avatar = new TextView(this);
        avatar.setText(providerMonogram(name));
        avatar.setTextSize(Palette.TEXT_NOTE);
        avatar.setTextColor(settingsStyle.ink);
        avatar.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        avatar.setGravity(Gravity.CENTER);
        avatar.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        var avatarSurface = settingsStyle.round(palette.card, 12);
        avatarSurface.setStroke(dp(1), palette.cardBorder);
        avatar.setBackground(avatarSurface);
        LinearLayout.LayoutParams avatarParams = new LinearLayout.LayoutParams(dp(42), dp(42));
        avatarParams.setMarginEnd(dp(12));
        card.addView(avatar, avatarParams);

        LinearLayout copy = new LinearLayout(this);
        copy.setOrientation(LinearLayout.VERTICAL);
        copy.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout titleRow = new LinearLayout(this);
        titleRow.setGravity(Gravity.CENTER_VERTICAL);
        TextView title = new TextView(this);
        title.setText(name);
        title.setTextSize(Palette.TEXT_ROW_STRONG);
        title.setTextColor(settingsStyle.ink);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        title.setSingleLine(true);
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        titleRow.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        copy.addView(titleRow);

        TextView endpointView = new TextView(this);
        endpointView.setText(endpoint);
        endpointView.setTextSize(Palette.TEXT_NOTE);
        endpointView.setTextColor(settingsStyle.secondary);
        endpointView.setSingleLine(true);
        endpointView.setEllipsize(android.text.TextUtils.TruncateAt.END);
        endpointView.setPadding(0, dp(1), 0, 0);
        copy.addView(endpointView);

        LinearLayout metaRow = new LinearLayout(this);
        metaRow.setGravity(Gravity.CENTER_VERTICAL);
        metaRow.setPadding(0, dp(5), 0, 0);
        View dot = new View(this);
        dot.setTag("providerStatusDot:" + index);
        dot.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        dot.setBackground(settingsStyle.round(signal, Palette.RADIUS_GRIP));
        LinearLayout.LayoutParams dotParams = new LinearLayout.LayoutParams(dp(6), dp(6));
        dotParams.setMarginEnd(dp(6));
        metaRow.addView(dot, dotParams);
        TextView meta = new TextView(this);
        meta.setTag("providerMeta:" + index);
        meta.setText(providerCardMeta(provider));
        meta.setTextSize(Palette.TEXT_SMALL);
        meta.setTextColor(enabled ? settingsStyle.secondary : palette.faint);
        meta.setMaxLines(2);
        meta.setEllipsize(android.text.TextUtils.TruncateAt.END);
        meta.setLineSpacing(dp(1), 1);
        metaRow.addView(meta, new LinearLayout.LayoutParams(0, -2, 1));
        copy.addView(metaRow);
        card.addView(copy, new LinearLayout.LayoutParams(0, -2, 1));

        SettingsToggle toggle = new SettingsToggle(this);
        toggle.setTag("providerEnabled:" + index);
        toggle.setChecked(enabled);
        toggle.setContentDescription(name + tr("，供应商开关", ", provider switch"));
        final boolean[] syncing = {false};
        toggle.setOnCheckedChangeListener((button, checked) -> {
            if (syncing[0]) return;
            boolean previous = provider.optBoolean("enabled", true);
            try {
                JSONObject config = copyConfig();
                config.getJSONArray("providers").getJSONObject(index).put("enabled", checked);
                store.importConfig(config, new LocalChatStore.Callback<>() {
                    public void done(JSONObject value) {
                        if (isDestroyed()) return;
                        try {
                            provider.put("enabled", checked);
                            updateProviderCard(card, provider, index);
                            refreshProviderOverview();
                        } catch (Exception error) { failure(error); }
                    }
                    public void failed(Exception error) {
                        if (isDestroyed()) return;
                        syncing[0] = true;
                        button.setChecked(previous);
                        syncing[0] = false;
                        storageFailure(error);
                    }
                });
            } catch (Exception error) {
                syncing[0] = true;
                button.setChecked(previous);
                syncing[0] = false;
                failure(error);
            }
        });
        LinearLayout.LayoutParams toggleParams = new LinearLayout.LayoutParams(-2, -2);
        toggleParams.setMarginStart(dp(6));
        card.addView(toggle, toggleParams);
        return card;
    }

    private void updateProviderCard(LinearLayout card, JSONObject provider, int index) {
        boolean enabled = provider.optBoolean("enabled", true);
        TextView meta = card.findViewWithTag("providerMeta:" + index);
        if (meta != null) {
            meta.setText(providerCardMeta(provider));
            meta.setTextColor(enabled ? settingsStyle.secondary : settingsStyle.palette().faint);
        }
        View dot = card.findViewWithTag("providerStatusDot:" + index);
        if (dot != null) dot.setBackground(settingsStyle.round(providerSignal(provider), Palette.RADIUS_GRIP));
        card.setContentDescription(providerCardDescription(provider));
    }

    private void refreshProviderOverview() {
        View summary = content == null ? null : content.findViewWithTag("providerSummary");
        JSONArray providers = store.config().optJSONArray("providers");
        if (!(summary instanceof LinearLayout) || providers == null) return;
        int routeCount = providerRouteCount();
        TextView title = summary.findViewWithTag("providerSummaryTitle");
        if (title != null) title.setText(providerOverviewTitle(providers, routeCount));
        TextView detail = summary.findViewWithTag("providerSummaryDetail");
        if (detail != null) detail.setText(providerOverviewDetail(providers, routeCount));
        int enabledCount = enabledProviderCount(providers);
        int signal = enabledCount > 0 && routeCount > 0 ? settingsStyle.accent : settingsStyle.palette().warning;
        View iconSurface = summary.findViewWithTag("providerSummaryIconSurface");
        if (iconSurface != null) iconSurface.setBackground(providerSignalSurface(signal));
        View icon = summary.findViewWithTag("providerSummaryIcon");
        if (icon instanceof ImageView)
            ((ImageView) icon).setImageDrawable(new LineIcon("key", signal));
    }

    private String providerOverviewTitle(JSONArray providers, int routeCount) {
        int enabledCount = enabledProviderCount(providers);
        if (enabledCount == 0) return tr("供应商均已停用", "All providers are off");
        if (routeCount == 0) return tr("暂无可用模型", "No models available");
        return tr("本地聊天已就绪", "Local chat is ready");
    }

    private String providerOverviewDetail(JSONArray providers, int routeCount) {
        int enabledCount = enabledProviderCount(providers);
        if (enabledCount == 0)
            return tr("开启任意供应商后，模型会重新出现在本机聊天中。",
                "Turn on a provider to make its models available in local chat.");
        if (routeCount == 0)
            return tr("检查已启用的密钥与模型配置。", "Check the enabled keys and models.");
        return tr(enabledCount + " 个供应商已启用 · " + routeCount + " 个模型可用",
            enabledCount + (enabledCount == 1 ? " provider on" : " providers on")
                + " · " + routeCount + (routeCount == 1 ? " model ready" : " models ready"));
    }

    private int enabledProviderCount(JSONArray providers) {
        int count = 0;
        for (int index = 0; index < providers.length(); index++) {
            JSONObject candidate = providers.optJSONObject(index);
            if (candidate != null && candidate.optBoolean("enabled", true)) count++;
        }
        return count;
    }

    private int providerRouteCount() {
        try {
            return LocalChatConfig.routes(store.config()).size();
        } catch (Exception ignored) {
            return 0;
        }
    }

    private int providerSignal(JSONObject provider) {
        Palette palette = settingsStyle.palette();
        if (!provider.optBoolean("enabled", true)) return palette.faint;
        JSONArray keys = provider.optJSONArray("keys");
        boolean hasEnabledKey = false;
        if (keys != null) for (int index = 0; index < keys.length(); index++) {
            JSONObject entry = keys.optJSONObject(index);
            if (entry != null && entry.optBoolean("enabled", true)) {
                hasEnabledKey = true;
                break;
            }
        }
        JSONArray models = provider.optJSONArray("models");
        return hasEnabledKey && models != null && models.length() > 0 ? palette.success : palette.warning;
    }

    private String providerCardMeta(JSONObject provider) {
        String protocol = providerProtocolLabel(provider.optString("protocol", "openai"));
        JSONArray models = provider.optJSONArray("models");
        JSONArray keys = provider.optJSONArray("keys");
        int modelCount = models == null ? 0 : models.length();
        int keyCount = keys == null ? 0 : keys.length();
        int enabledKeys = 0;
        if (keys != null) for (int index = 0; index < keys.length(); index++) {
            JSONObject entry = keys.optJSONObject(index);
            if (entry != null && entry.optBoolean("enabled", true)) enabledKeys++;
        }
        String modelText = tr(modelCount + " 个模型", modelCount == 1 ? "1 model" : modelCount + " models");
        String keyText;
        if (keyCount == 0) keyText = tr("未配置密钥", "No keys");
        else if (enabledKeys == keyCount) keyText = tr(keyCount + " 个密钥", keyCount == 1 ? "1 key" : keyCount + " keys");
        else keyText = tr(enabledKeys + "/" + keyCount + " 个密钥可用",
            enabledKeys + " of " + keyCount + " keys usable");
        String detail = protocol + " · " + modelText + " · " + keyText;
        return provider.optBoolean("enabled", true) ? detail : tr("已停用 · ", "Off · ") + detail;
    }

    private String providerCardDescription(JSONObject provider) {
        String name = provider.optString("name", provider.optString("id"));
        return tr("编辑 ", "Edit ") + name + ", " + providerCardMeta(provider);
    }

    private String providerProtocolLabel(String protocol) {
        if ("anthropic".equals(protocol)) return "Anthropic";
        if ("dual".equals(protocol)) return tr("双协议", "Dual");
        return "OpenAI";
    }

    private String providerMonogram(String name) {
        String trimmed = name == null ? "" : name.trim();
        if (trimmed.isEmpty()) return "AI";
        boolean nonAscii = false;
        for (int index = 0; index < trimmed.length();) {
            int codePoint = trimmed.codePointAt(index);
            if (codePoint > 127) {
                nonAscii = true;
                break;
            }
            index += Character.charCount(codePoint);
        }
        if (nonAscii) return new String(Character.toChars(trimmed.codePointAt(0))).toUpperCase();
        String[] words = trimmed.split("[\\s._-]+");
        if (words.length == 1)
            return words[0].substring(0, Math.min(2, words[0].length())).toUpperCase();
        StringBuilder initials = new StringBuilder();
        for (String word : words) {
            if (word.isEmpty()) continue;
            initials.append(Character.toUpperCase(word.charAt(0)));
            if (initials.length() == 2) break;
        }
        return initials.length() == 0 ? "AI" : initials.toString();
    }

    private android.graphics.drawable.GradientDrawable providerSignalSurface(int color) {
        Palette palette = settingsStyle.palette();
        return settingsStyle.round(blend(palette.card, color, palette.dark ? .18f : .10f), 12);
    }

    private int blend(int from, int to, float amount) {
        return Color.rgb(
            Math.round(Color.red(from) * (1 - amount) + Color.red(to) * amount),
            Math.round(Color.green(from) * (1 - amount) + Color.green(to) * amount),
            Math.round(Color.blue(from) * (1 - amount) + Color.blue(to) * amount));
    }

    private void providerEmptyState() {
        Palette palette = settingsStyle.palette();
        LinearLayout empty = new LinearLayout(this);
        empty.setOrientation(LinearLayout.VERTICAL);
        empty.setGravity(Gravity.CENTER_HORIZONTAL);
        empty.setPadding(dp(22), dp(28), dp(22), dp(24));
        empty.setTag("settingsEmptyState");

        FrameLayout iconSurface = new FrameLayout(this);
        iconSurface.setBackground(providerSignalSurface(palette.accent));
        ImageView icon = new ImageView(this);
        icon.setImageDrawable(new LineIcon("key", palette.accent));
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        iconSurface.addView(icon, new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        LinearLayout.LayoutParams iconParams = new LinearLayout.LayoutParams(dp(52), dp(52));
        iconParams.bottomMargin = dp(16);
        empty.addView(iconSurface, iconParams);

        TextView title = settingsStyle.label(tr("连接第一个供应商", "Connect your first provider"),
            Palette.TEXT_TITLE, settingsStyle.ink);
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        title.setGravity(Gravity.CENTER);
        if (android.os.Build.VERSION.SDK_INT >= 28) title.setAccessibilityHeading(true);
        empty.addView(title);
        TextView detail = settingsStyle.label(
            tr("添加 API Key 后，本机聊天会在这里列出可用模型。也可以从电脑或 JSON 导入。",
                "Add an API key and its models become available in local chat. You can also import from a computer or JSON."),
            Palette.TEXT_BODY, settingsStyle.secondary);
        detail.setGravity(Gravity.CENTER);
        detail.setLineSpacing(dp(3), 1);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(-1, -2);
        detailParams.topMargin = dp(6);
        empty.addView(detail, detailParams);
        TextView add = new TextView(this);
        add.setText(tr("添加供应商", "Add provider"));
        add.setTag("providerAdd");
        add.setContentDescription(tr("添加供应商", "Add provider"));
        ActionStyle.page(add, true);
        add.setOnClickListener(view -> editProvider(-1));
        LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(-2, -2);
        addParams.topMargin = dp(20);
        empty.addView(add, addParams);
        content.addView(empty, new LinearLayout.LayoutParams(-1, -2));
    }

    private List<JSONObject> pairedComputers() {
        List<JSONObject> paired = new ArrayList<>();
        try {
            for (JSONObject computer : new ComputerStore(new CredentialStore(this)).all())
                if (!computer.optString("address").isEmpty() && !computer.optString("token").isEmpty()) paired.add(computer);
        } catch (Exception error) { paired.clear(); }
        return paired;
    }

    private String computerLabel(JSONObject computer) {
        String name = computer.optString("computerName", "").trim();
        if (!name.isEmpty()) return name;
        String address = computer.optString("address", "");
        return address.isEmpty() ? tr("我的电脑", "My computer") : address;
    }

    // Several computers can be paired, so the import must let the user pick the
    // source instead of silently reading whichever profile is active.
    private void importFromComputer() {
        List<JSONObject> computers = pairedComputers();
        if (computers.isEmpty()) { showStatus(tr("请先在主界面连接并配对此电脑。", "Connect and pair with the computer in the main screen first.")); return; }
        if (computers.size() == 1) { confirmImport(computers.get(0)); return; }
        String[] labels = new String[computers.size()];
        for (int index = 0; index < computers.size(); index++) labels[index] = computerLabel(computers.get(index));
        dialog = new SettingsChoiceDialog(this, tr("选择电脑", "Choose a computer"), labels, -1, tr("取消", "Cancel"),
            choice -> confirmImport(computers.get(choice)));
        dialog.show();
    }

    // Reading replaces the phone's API configuration, so confirm the source and
    // the overwrite first, in the same sheet style as the other settings prompts.
    private void confirmImport(JSONObject computer) {
        JSONArray configured = store.config().optJSONArray("providers");
        int existing = configured == null ? 0 : configured.length();
        String name = computerLabel(computer);
        String message = existing == 0
            ? tr("将读取「" + name + "」的 API Key 与模型配置，写入这台手机。聊天记录保留。",
                "API keys and models are read from “" + name + "” onto this phone. Chats are kept.")
            : tr("将用「" + name + "」的 API Key 与模型配置替换这台手机上现有的 " + existing + " 个供应商配置。聊天记录保留。",
                "API keys and models from “" + name + "” replace the " + existing + " provider configurations stored on this phone. Chats are kept.");
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("导入 API 配置？", "Import API configuration?"))
            .setMessage(message).setNegativeButton(tr("取消", "Cancel"), null)
            .setPositiveButton(tr("导入", "Import"), (prompt, which) -> readConfigFrom(computer)).show();
    }

    private void readConfigFrom(JSONObject computer) {
        if (computerBusy) return;
        computerBusy = true;
        String address = computer.optString("address"), token = computer.optString("token");
        String name = computerLabel(computer);
        showStatus(tr("正在读取电脑端 API 配置…", "Reading the API configuration from the computer…"), false);
        worker.execute(() -> {
            try {
                JSONObject bundle = new RemoteApi(this, address).json("/v1/api-keys", token, null);
                JSONObject config = LocalChatConfig.parse(bundle.toString());
                runOnUiThread(() -> {
                    computerBusy = false;
                    if (isFinishing() || isDestroyed()) return;
                    try { store.importConfig(config, stored(result -> { providers(); showStatus(tr("已从「" + name + "」导入 API 配置，聊天记录保留。", "Imported the API configuration from “" + name + "”. Chats are kept.")); })); }
                    catch (Exception error) { failure(error); }
                });
            } catch (Exception error) {
                runOnUiThread(() -> { computerBusy = false; if (!isFinishing() && !isDestroyed()) showStatus(RemoteApi.failureMessage(error, chinese), false); });
            }
        });
    }

    private JSONObject copyConfig() throws Exception {
        JSONObject config = LocalChatRecord.object(store.config());
        if (!config.has("providers")) config.put("providers", new JSONArray());
        config.put("version", 2); if (!config.has("enabled")) config.put("enabled", true); return config;
    }
    private EditText field(LinearLayout form, String label, String tag, String value, boolean secret, boolean multiline) {
        TextView caption = text(label, Palette.TEXT_NOTE, settingsStyle.secondary); caption.setPadding(dp(2), dp(16), dp(2), dp(8)); form.addView(caption);
        EditText field = new EditorInput(this); field.setTextColor(style.ink); field.setTextSize(Palette.TEXT_INPUT); field.setTag(tag);
        field.setInputType(InputType.TYPE_CLASS_TEXT | (secret ? InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
            | (multiline ? InputType.TYPE_TEXT_FLAG_MULTI_LINE : 0));
        field.setSingleLine(!multiline); field.setMinLines(multiline ? 3 : 1); field.setMaxLines(multiline ? 6 : 1);
        if (secret) field.setTransformationMethod(new MaskedKeyTransformation());
        field.setText(value);
        field.setSaveEnabled(false); field.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO); field.setContentDescription(label); form.addView(new SettingsField(field), new LinearLayout.LayoutParams(-1, -2)); return field;
    }
    private void editProvider(int index) {
        try {
            JSONObject original = index < 0 ? new JSONObject() : copyConfig().getJSONArray("providers").getJSONObject(index);
            LinearLayout form = column(); form.setPadding(0, 0, 0, dp(8));
            EditText name = field(form, tr("供应商名称", "Provider name"), "providerName", original.optString("name"), false, false);
            EditText endpoint = field(form, tr("API 地址", "Endpoint"), "providerEndpoint", original.optString("baseUrl", "https://"), false, false);
            form.addView(text(tr("API 协议", "API protocol"), Palette.TEXT_NOTE, style.muted));
            String[] protocols = {"openai", "anthropic", "dual"}, protocolLabels = {"OpenAI", "Anthropic", providerProtocolLabel("dual")};
            int[] selectedProtocol = {Math.max(0, java.util.Arrays.asList(protocols).indexOf(original.optString("protocol", "openai")))};
            TextView protocol = text(protocolLabels[selectedProtocol[0]], Palette.TEXT_ROW, style.ink); protocol.setTag("providerProtocol");
            protocol.setPadding(dp(16), dp(14), dp(16), dp(14)); protocol.setMinHeight(dp(52));
            protocol.setBackground(new android.graphics.drawable.RippleDrawable(android.content.res.ColorStateList.valueOf(settingsStyle.divider),
                settingsStyle.fieldBackground(settingsStyle.fieldBorder), settingsStyle.fieldBackground(settingsStyle.fieldBorder)));
            protocol.setFocusable(true); protocol.setContentDescription(tr("选择 API 协议", "Choose API protocol"));
            ChoiceDropdown.indicator(protocol, false);
            protocol.setOnClickListener(view -> {
                if (choiceDropdown != null) choiceDropdown.dismiss();
                choiceDropdown = new ChoiceDropdown(protocol, tr("API 协议", "API protocol"), protocolLabels, selectedProtocol[0], false, which -> {
                    selectedProtocol[0] = which; protocol.setText(protocolLabels[which]);
                });
                choiceDropdown.onDismiss(() -> choiceDropdown = null);
            }); form.addView(protocol);
            EditText alternate = field(form, tr("Anthropic 地址（可选）", "Anthropic endpoint (optional)"), "providerAlternate", original.optString("anthropicBaseUrl"), false, false);
            JSONArray existingKeys = original.optJSONArray("keys");
            if (existingKeys != null && existingKeys.length() > 0) {
                LinearLayout keyGroup = settingsStyle.group(form, tr("已有密钥", "Existing keys"));
                for (int keyIndex = 0; keyIndex < existingKeys.length(); keyIndex++) {
                    JSONObject entry = existingKeys.getJSONObject(keyIndex);
                    String secret = entry.getString("key");
                    String masked = secret.length() > 8 ? "•••• " + secret.substring(secret.length() - 4) : "••••";
                    settingsStyle.toggle(keyGroup, "Key " + (keyIndex + 1), masked, "providerKeyEnabled:" + keyIndex,
                        entry.optBoolean("enabled", true), (toggle, enabled) -> {
                            try { entry.put("enabled", enabled); } catch (Exception error) { failure(error); }
                        });
                }
                settingsStyle.note(form, tr("关闭后保留密钥，但不参与请求或重试；点击保存后生效。按列表顺序使用已启用密钥，全部关闭时此供应商的模型不可用。", "Disabled keys are kept but skipped for requests and retries. Changes apply on Save. Enabled keys are tried in order; disabling all keys makes this provider’s models unavailable."));
            }
            EditText keys = field(form, tr("API Key（每行一个）", "API keys (one per line)"), "providerKeys", "", true, true);
            keys.setHint(index < 0 ? tr("输入 API Key", "Enter API key") : tr("留空保留已有密钥；填写则替换", "Leave blank to keep keys; enter to replace"));
            StringBuilder modelLines = new StringBuilder(); JSONArray models = original.optJSONArray("models");
            if (models != null) for (int modelIndex = 0; modelIndex < models.length(); modelIndex++) {
                JSONObject model = models.getJSONObject(modelIndex); if (modelLines.length() > 0) modelLines.append('\n');
                modelLines.append(model.getString("id")); if (!model.getString("id").equals(model.getString("upstream"))) modelLines.append('=').append(model.getString("upstream"));
            }
            EditText modelInput = field(form, tr("模型（每行一个 ID，或 别名=上游模型）", "Models (one ID or alias=upstream per line)"), "providerModels", modelLines.toString(), false, true);
            if (index >= 0) {
                LinearLayout manage = settingsStyle.group(form, "");
                settingsStyle.action(manage, tr("移除供应商", "Remove provider"),
                    tr("删除 API 配置，保留聊天记录。", "Delete the API configuration and keep chats."),
                    "providerDelete:" + index, true, () -> confirmRemoveProvider(index, original, dialog));
            }
            TextView errorLabel = text("", Palette.TEXT_NOTE, settingsStyle.error); errorLabel.setTag("providerError");
            errorLabel.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE); form.addView(errorLabel);
            ScrollView scroll = ScrollViews.plain(this); scroll.addView(form);
            dialog = new CamelliaDialog.Builder(this).setTitle(index < 0 ? tr("添加供应商", "Add provider") : tr("编辑供应商", "Edit provider"))
                .setView(scroll).setNegativeButton(tr("取消", "Cancel"), null).setPositiveButton(tr("保存", "Save"), null).create();
            dialog.setOnShowListener(shown -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
                try {
                    JSONObject provider = new JSONObject(original.toString());
                    String title = name.getText().toString().trim(); if (title.isEmpty()) throw new IllegalArgumentException(tr("请输入供应商名称", "Enter a provider name"));
                    if (!provider.has("id")) provider.put("id", UUID.randomUUID().toString());
                    provider.put("name", title).put("type", original.optString("type", "custom"))
                        .put("baseUrl", LocalChatConfig.endpoint(endpoint.getText().toString())).put("protocol", protocols[selectedProtocol[0]]);
                    String extra = alternate.getText().toString().trim(); provider.put("anthropicBaseUrl", extra.isEmpty() ? "" : LocalChatConfig.endpoint(extra));
                    boolean endpointChanged = !provider.optString("baseUrl").equals(original.optString("baseUrl"))
                        || !provider.optString("anthropicBaseUrl").equals(original.optString("anthropicBaseUrl"))
                        || !provider.optString("protocol").equals(original.optString("protocol", "openai"));
                    String secret = keys.getText().toString().trim();
                    if (!secret.isEmpty()) {
                        JSONArray nextKeys = new JSONArray();
                        for (String key : secret.split("\\r?\\n")) if (!key.trim().isEmpty()) nextKeys.put(new JSONObject().put("id", UUID.randomUUID().toString()).put("key", key.trim()).put("enabled", true));
                        provider.put("keys", nextKeys);
                    }
                    if (!provider.has("keys") || provider.getJSONArray("keys").length() == 0) throw new IllegalArgumentException(tr("请填写 API Key", "Enter an API key"));
                    JSONArray nextModels = new JSONArray();
                    for (String line : modelInput.getText().toString().trim().split("\\r?\\n")) {
                        if (line.trim().isEmpty()) continue;
                        String[] parts = line.trim().split("=", 2); String id = parts[0].trim(), upstream = parts.length == 2 ? parts[1].trim() : id;
                        JSONObject model = new JSONObject();
                        if (models != null) for (int modelIndex = 0; modelIndex < models.length(); modelIndex++)
                            if (models.getJSONObject(modelIndex).optString("id").equals(id)) model = new JSONObject(models.getJSONObject(modelIndex).toString());
                        if (endpointChanged || !upstream.equals(model.optString("upstream"))) model.remove("thinking");
                        model.put("id", id).put("upstream", upstream); if (!model.has("protocol")) model.put("protocol", "auto"); nextModels.put(model);
                    }
                    if (nextModels.length() == 0) throw new IllegalArgumentException(tr("至少填写一个模型 ID", "Enter at least one model ID"));
                    provider.put("models", nextModels);
                    JSONObject config = copyConfig();
                    if (index < 0) config.getJSONArray("providers").put(provider); else config.getJSONArray("providers").put(index, provider);
                    LocalChatConfig.routes(config);
                    AlertDialog savingDialog = dialog;
                    savingDialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
                    store.importConfig(config, new LocalChatStore.Callback<>() {
                        public void done(JSONObject value) {
                            if (isDestroyed()) return;
                            try { savingDialog.dismiss(); providers(); } catch (Exception error) { failure(error); }
                        }
                        public void failed(Exception error) {
                            if (isDestroyed()) return;
                            errorLabel.setText(ErrorDetails.describe(error, chinese)); savingDialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(true); storageFailure(error);
                        }
                    });
                } catch (Exception error) { errorLabel.setText(LocalizedFailure.message(error, chinese)); }
            }));
            dialog.setOnDismissListener(closed -> keys.setText(""));
            dialog.show();
        } catch (Exception error) { failure(error); }
    }

    private void confirmRemoveProvider(int index, JSONObject provider, AlertDialog editor) {
        String name = provider.optString("name", provider.optString("id"));
        String id = provider.optString("id");
        dialog = new CamelliaDialog.Builder(this)
            .setTitle(tr("移除「" + name + "」？", "Remove “" + name + "”?"))
            .setMessage(tr("仅删除这个供应商的 API 配置与密钥，聊天记录不受影响。",
                "Only this provider’s API configuration and keys are removed. Chats are kept."))
            .setNegativeButton(tr("取消", "Cancel"), null)
            .setPositiveButton(tr("移除", "Remove"), (prompt, which) -> {
                try {
                    JSONObject config = copyConfig();
                    JSONArray providers = config.getJSONArray("providers");
                    int target = -1;
                    for (int current = 0; current < providers.length(); current++) {
                        JSONObject candidate = providers.optJSONObject(current);
                        if (candidate != null && !id.isEmpty() && id.equals(candidate.optString("id"))) {
                            target = current;
                            break;
                        }
                    }
                    if (target < 0 && index >= 0 && index < providers.length()) target = index;
                    if (target < 0) throw new IllegalArgumentException(tr("供应商已不存在，请返回后重试。",
                        "This provider no longer exists. Go back and try again."));
                    providers.remove(target);
                    store.importConfig(config, stored(result -> {
                        if (isDestroyed()) return;
                        if (dialog != null && dialog.isShowing()) dialog.dismiss();
                        if (editor != null && editor.isShowing()) editor.dismiss();
                        providers();
                    }));
                } catch (Exception error) { failure(error); }
            }).show();
    }

    private void importConfig() {
        LinearLayout form = column(); form.setPadding(0, 0, 0, dp(8));
        form.addView(text(tr("粘贴完整的 Camellia v2 配置。导入会替换供应商与密钥，不删除会话。", "Paste a complete Camellia v2 export. Replaces providers and keys, not chats."), Palette.TEXT_BODY, style.muted));
        EditText source = field(form, "JSON", "providerImportText", "", false, true);
        source.setSaveEnabled(false); source.setFilters(new android.text.InputFilter[]{new android.text.InputFilter.LengthFilter(LocalChatConfig.MAX_IMPORT + 1)});
        TextView errorLabel = text("", Palette.TEXT_NOTE, settingsStyle.error); errorLabel.setTag("providerImportError");
        errorLabel.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE); form.addView(errorLabel);
        ScrollView scroll = ScrollViews.plain(this); scroll.addView(form);
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("粘贴导入", "Paste import")).setView(scroll)
            .setNegativeButton(tr("取消", "Cancel"), null).setPositiveButton(tr("替换配置", "Replace configuration"), null).create();
        dialog.setOnShowListener(shown -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(view -> {
            try {
                JSONObject config = LocalChatConfig.parse(source.getText().toString()); AlertDialog savingDialog = dialog;
                savingDialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(false);
                store.importConfig(config, new LocalChatStore.Callback<>() {
                    public void done(JSONObject value) {
                        if (isDestroyed()) return;
                        try { savingDialog.dismiss(); providers(); showStatus(tr("已导入配置", "Configuration imported")); } catch (Exception error) { failure(error); }
                    }
                    public void failed(Exception error) {
                        if (isDestroyed()) return;
                        errorLabel.setText(ErrorDetails.describe(error, chinese)); savingDialog.getButton(AlertDialog.BUTTON_POSITIVE).setEnabled(true); storageFailure(error);
                    }
                });
            }
            catch (Exception error) { errorLabel.setText(LocalizedFailure.message(error, chinese)); }
        })); dialog.setOnDismissListener(closed -> source.setText(""));
        dialog.show(); dialog.getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE);
    }

    private void exportConfig() {
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("复制包含密钥的配置？", "Copy configuration with API keys?"))
            .setMessage(tr("导出包含明文 API Key。仅粘贴到可信设备，不要发送给他人；剪贴板可能被其他应用读取。", "The export contains raw API keys. Paste only on trusted devices. Other apps may read the clipboard."))
            .setNegativeButton(tr("取消", "Cancel"), null).setPositiveButton(tr("复制", "Copy"), (prompt, which) -> {
                try {
                    String exported = LocalChatConfig.export(store.config());
                    if (exported.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > 400 * 1024)
                        throw new IllegalArgumentException(tr("配置过大，无法安全复制到系统剪贴板。请减少配置后重试。", "Configuration is too large for the system clipboard. Reduce it and retry."));
                    ClipData clip = ClipData.newPlainText("Camellia API configuration", exported);
                    android.os.PersistableBundle extras = new android.os.PersistableBundle(); extras.putBoolean("android.content.extra.IS_SENSITIVE", true); clip.getDescription().setExtras(extras);
                    ((ClipboardManager) getSystemService(CLIPBOARD_SERVICE)).setPrimaryClip(clip);
                    showStatus(tr("已复制配置（含密钥），请妥善保管。", "Configuration copied (includes keys). Keep it private."));
                } catch (Exception error) { failure(error); }
            }).show();
    }

    private void downloadedArtifactsPage() {
        downloadedArtifacts = null;
        downloadedDeleting = false;
        selectedDownloadedArtifacts.clear();
        downloadedSelections.clear();
        downloadedSelectAll = null;
        downloadedDeleteSelected = null;
        shell(tr("已下载产物", "Downloaded files"));
        LinearLayout loading = settingsStyle.group(content, "");
        LinearLayout row = settingsStyle.info(loading, tr("正在读取已下载产物…", "Loading downloaded files…"),
            tr("正在核对文件是否仍在手机中。", "Checking whether each file is still on this phone."));
        row.setTag("downloadedArtifactsLoading");
        settingsStyle.note(content, tr("只显示通过 Camellia 保存且仍保留在下载记录中的文件。",
            "Lists files saved through Camellia that are still in its download records."));
        loadDownloadedArtifacts();
    }

    private void loadDownloadedArtifacts() {
        int ticket = ++downloadedArtifactsTicket;
        worker.execute(() -> {
            try {
                List<DownloadedArtifact> files = DownloadedArtifact.list(this);
                runOnUiThread(() -> {
                    if (isDestroyed() || ticket != downloadedArtifactsTicket || !section.equals("downloads")) return;
                    downloadedArtifacts = files;
                    LinkedHashSet<String> availableIds = new LinkedHashSet<>();
                    for (DownloadedArtifact file : files) availableIds.add(file.id);
                    selectedDownloadedArtifacts.retainAll(availableIds);
                    showDownloadedArtifacts();
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    if (isDestroyed() || ticket != downloadedArtifactsTicket || !section.equals("downloads")) return;
                    shell(tr("已下载产物", "Downloaded files"));
                    settingsStyle.emptyState(content, tr("无法读取已下载产物", "Could not load downloaded files"),
                        tr("下载记录仍保留在手机中，请稍后重试。", "The download records are still on this phone. Try again."),
                        tr("重试", "Retry"), this::downloadedArtifactsPage);
                    showStatus(error.getMessage() == null ? tr("无法读取下载记录。", "Could not read download records.")
                        : error.getMessage(), false);
                });
            }
        });
    }

    private void showDownloadedArtifacts() {
        shell(tr("已下载产物", "Downloaded files"));
        if (downloadedArtifacts == null || downloadedArtifacts.isEmpty()) {
            settingsStyle.emptyState(content, tr("暂无已下载产物", "No downloaded files"),
                tr("从远程会话或讨论下载的文件会出现在这里，可随时打开或清理。",
                    "Files saved from remote chats or discussions appear here, ready to open or remove."), "", null);
            return;
        }
        int total = downloadedArtifacts.size();
        settingsStyle.note(content, tr("共 " + total + " 个文件。点按文件名即可勾选；删除会同时移除手机中的文件和下载记录。",
            (total == 1 ? "1 file" : total + " files")
                + ". Tap a file name to select it; deleting removes both the file and its download record."));
        LinearLayout manage = settingsStyle.group(content, tr("批量管理", "Bulk actions"));
        downloadedSelectAll = settingsStyle.action(manage, tr("全选", "Select all"),
            tr("点按文件名也可勾选", "You can also tap a file name"),
            "downloadedArtifactsSelectAll", false, this::toggleAllDownloadedArtifacts);
        downloadedDeleteSelected = settingsStyle.action(manage, tr("删除所选", "Delete selected"),
            tr("同时删除手机中的文件和下载记录", "Deletes both files and download records"),
            "downloadedArtifactsDeleteSelected", true, this::deleteSelectedDownloadedArtifacts);

        downloadedSelections.clear();
        LinearLayout list = column();
        list.setTag("downloadedArtifactList");
        content.addView(list);
        for (int index = 0; index < downloadedArtifacts.size(); index++) {
            final int position = index;
            final DownloadedArtifact artifact = downloadedArtifacts.get(index);
            LinearLayout card = settingsStyle.group(list, "");
            card.setTag("downloadedArtifact:" + position);
            String meta = downloadedArtifactMeta(artifact);
            String description = artifact.name + ", " + meta;
            LinearLayout summary = settingsStyle.info(card, artifact.name, meta);
            summary.setTag("downloadedArtifactSelect:" + position);
            summary.setFocusable(true);
            summary.setBackground(new android.graphics.drawable.RippleDrawable(
                android.content.res.ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), null,
                new android.graphics.drawable.ColorDrawable(android.graphics.Color.WHITE)));
            summary.setAccessibilityDelegate(new View.AccessibilityDelegate() {
                @Override public void onInitializeAccessibilityNodeInfo(View view, android.view.accessibility.AccessibilityNodeInfo info) {
                    super.onInitializeAccessibilityNodeInfo(view, info);
                    info.setClassName("android.widget.CheckBox");
                    info.setCheckable(true);
                    info.setChecked(view.isSelected());
                    info.setClickable(true);
                }
            });
            SelectionMark mark = new SelectionMark(this, false);
            LinearLayout.LayoutParams markParams = new LinearLayout.LayoutParams(dp(22), dp(22));
            markParams.setMarginEnd(dp(12));
            summary.addView(mark, 0, markParams);
            summary.setOnClickListener(view -> toggleDownloadedArtifact(artifact.id));
            downloadedSelections.put(artifact.id, new DownloadedSelection(mark, summary, description, artifact.id));

            if (artifact.available) {
                settingsStyle.action(card, tr("打开", "Open"), "", "downloadedArtifactOpen:" + position, false,
                    () -> ArtifactOpen.open(this, artifact.uri, artifact.name, chinese));
            }
            settingsStyle.action(card, artifact.available ? tr("删除", "Delete") : tr("移除记录", "Remove record"),
                artifact.available ? tr("同时从手机删除文件", "Also removes the file from this phone")
                    : tr("文件已不可用", "The file is unavailable"),
                "downloadedArtifactDelete:" + position, artifact.available, () -> {
                    if (downloadedDeleting) return;
                    if (artifact.available) {
                        confirmDeleteDownloadedArtifacts(java.util.Collections.singletonList(artifact));
                    } else {
                        confirmForgetDownloadedArtifact(artifact);
                    }
                });
        }
        updateDownloadedArtifactSelection();
        settingsStyle.note(content, tr("在系统文件管理器中删除的文件会显示为不可用，可单独移除记录。无法访问的文件可能无法由 Camellia 删除。",
            "Files deleted outside Camellia appear as unavailable and can be removed individually. Files without access may not be deletable from Camellia."));
    }

    private String downloadedArtifactMeta(DownloadedArtifact artifact) {
        int dot = artifact.name.lastIndexOf('.');
        String kind = dot >= 0 && dot < artifact.name.length() - 1
            ? artifact.name.substring(dot + 1).toUpperCase(java.util.Locale.ROOT) : tr("文件类型", "File");
        if (kind.length() > 10) kind = tr("文件类型", "File");
        String size = artifact.size < 0 ? tr("大小未知", "Unknown size")
            : android.text.format.Formatter.formatFileSize(this, artifact.size);
        String when = artifact.completedAt <= 0 ? "" : java.text.DateFormat.getDateTimeInstance(
            java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT).format(new java.util.Date(artifact.completedAt));
        String meta = kind + " · " + size + (when.isEmpty() ? "" : " · " + when);
        if (!artifact.available) meta += tr(" · 文件不可用", " · Unavailable");
        return meta;
    }

    private void toggleDownloadedArtifact(String id) {
        if (downloadedDeleting) return;
        if (!selectedDownloadedArtifacts.remove(id)) selectedDownloadedArtifacts.add(id);
        updateDownloadedArtifactSelection();
    }

    private void toggleAllDownloadedArtifacts() {
        if (downloadedArtifacts == null || downloadedDeleting) return;
        if (selectedDownloadedArtifacts.size() == downloadedArtifacts.size()) {
            selectedDownloadedArtifacts.clear();
        } else {
            for (DownloadedArtifact artifact : downloadedArtifacts) selectedDownloadedArtifacts.add(artifact.id);
        }
        updateDownloadedArtifactSelection();
    }

    private void updateDownloadedArtifactSelection() {
        int total = downloadedArtifacts == null ? 0 : downloadedArtifacts.size();
        int selected = selectedDownloadedArtifacts.size();
        boolean all = total > 0 && selected == total;
        settingsStyle.updateAction(downloadedSelectAll,
            all ? tr("取消全选", "Clear selection") : tr("全选", "Select all"),
            tr("已选择 " + selected + " / " + total + " 个文件", "Selected " + selected + " of " + total),
            !downloadedDeleting);
        settingsStyle.updateAction(downloadedDeleteSelected,
            tr("删除所选 (" + selected + ")", "Delete selected (" + selected + ")"),
            selected == 0 ? tr("先勾选要删除的文件", "Select files to delete")
                : tr("同时删除手机中的文件和下载记录", "Deletes both files and download records"),
            !downloadedDeleting && selected > 0);
        for (DownloadedSelection selection : downloadedSelections.values()) {
            boolean checked = selectedDownloadedArtifacts.contains(selection.id);
            selection.mark.setChecked(checked);
            selection.row.setSelected(checked);
            selection.row.setContentDescription(selection.description
                + (checked ? tr("，已选择", ", selected") : tr("，未选择", ", not selected")));
        }
    }

    private void deleteSelectedDownloadedArtifacts() {
        if (downloadedDeleting || downloadedArtifacts == null || selectedDownloadedArtifacts.isEmpty()) return;
        List<DownloadedArtifact> selected = new ArrayList<>();
        for (DownloadedArtifact artifact : downloadedArtifacts)
            if (selectedDownloadedArtifacts.contains(artifact.id)) selected.add(artifact);
        if (!selected.isEmpty()) confirmDeleteDownloadedArtifacts(selected);
    }

    private void confirmDeleteDownloadedArtifacts(List<DownloadedArtifact> files) {
        if (files.isEmpty()) return;
        int unavailable = 0;
        for (DownloadedArtifact file : files) if (!file.available) unavailable++;
        boolean single = files.size() == 1;
        String title;
        if (single) title = unavailable == 0 ? tr("删除此文件？", "Delete this file?")
            : tr("移除下载记录？", "Remove download record?");
        else if (unavailable == files.size()) title = tr("移除选中的记录？", "Remove selected records?");
        else title = tr("删除选中的 " + files.size() + " 项？", "Delete " + files.size() + " selected items?");
        String message;
        if (single && unavailable == 0) {
            message = tr("文件和下载记录将从这台手机中移除，无法恢复。",
                "The file and its download record will be removed from this phone. This cannot be undone.");
        } else if (unavailable == files.size()) {
            message = tr("这些文件已不可用，只会移除 Camellia 中的下载记录。",
                "These files are unavailable. Only their Camellia download records will be removed.");
        } else {
            message = tr("将删除手机中可访问的文件，并移除所有选中的下载记录，无法恢复。",
                "Accessible files will be deleted and all selected download records removed. This cannot be undone.");
        }
        String action = unavailable == files.size() ? tr("移除", "Remove") : tr("删除", "Delete");
        boolean unavailableOnly = unavailable == files.size();
        dialog = new CamelliaDialog.Builder(this).setTitle(title).setMessage(message)
            .setNegativeButton(tr("取消", "Cancel"), null)
            .setPositiveButton(action, (prompt, which) -> {
                if (unavailableOnly) forgetDownloadedArtifacts(files); else deleteDownloadedArtifacts(files);
            }).show();
    }

    private void confirmForgetDownloadedArtifact(DownloadedArtifact artifact) {
        String message = artifact.missing
            ? tr("文件已不在手机中。移除这条记录不会影响电脑端文件。", "The file is no longer on this phone. Removing this record does not affect the computer.")
            : tr("文件当前无法访问，Camellia 无法删除文件本身。移除记录后，此文件将不再显示。",
                "Camellia cannot access this file, so it cannot delete the file itself. Removing the record hides it from this list.");
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("移除下载记录？", "Remove download record?"))
            .setMessage(message).setNegativeButton(tr("取消", "Cancel"), null)
            .setPositiveButton(tr("移除", "Remove"), (prompt, which) ->
                forgetDownloadedArtifacts(java.util.Collections.singletonList(artifact))).show();
    }

    private void deleteDownloadedArtifacts(List<DownloadedArtifact> files) {
        if (downloadedDeleting) return;
        downloadedDeleting = true;
        updateDownloadedArtifactSelection();
        worker.execute(() -> {
            DownloadedArtifact.DeleteResult result = null;
            Exception failure = null;
            try {
                result = DownloadedArtifact.delete(this, files);
            } catch (Exception error) {
                failure = error;
            }
            DownloadedArtifact.DeleteResult completed = result;
            Exception error = failure;
            runOnUiThread(() -> {
                downloadedDeleting = false;
                if (isDestroyed()) return;
                if (!section.equals("downloads")) return;
                if (error != null) {
                    updateDownloadedArtifactSelection();
                    showStatus(error.getMessage() == null ? tr("无法删除文件，请稍后重试。", "Could not delete the files. Try again.")
                        : error.getMessage(), false);
                    return;
                }
                LinkedHashSet<String> removed = new LinkedHashSet<>(completed.removed);
                selectedDownloadedArtifacts.removeAll(removed);
                List<DownloadedArtifact> remaining = new ArrayList<>();
                for (DownloadedArtifact artifact : downloadedArtifacts == null ? List.<DownloadedArtifact>of() : downloadedArtifacts)
                    if (!removed.contains(artifact.id)) remaining.add(artifact);
                downloadedArtifacts = remaining;
                showDownloadedArtifacts();
                showStatus(downloadedDeletionMessage(completed), completed.failed == 0);
            });
        });
    }

    private String downloadedDeletionMessage(DownloadedArtifact.DeleteResult result) {
        if (result.failed == 0)
            return tr("已删除或移除 " + result.deleted + " 项下载。", "Deleted or removed " + result.deleted + " downloads.");
        if (result.deleted == 0)
            return tr("未能删除文件。请检查系统文件权限后重试。", "Could not delete the files. Check file permissions and try again.");
        return tr("已清理 " + result.deleted + " 项，另有 " + result.failed + " 项未能删除。请检查权限后重试。",
            "Cleaned up " + result.deleted + " downloads; " + result.failed + " could not be removed. Check permissions and try again.");
    }

    private void forgetDownloadedArtifacts(List<DownloadedArtifact> files) {
        if (downloadedDeleting) return;
        downloadedDeleting = true;
        updateDownloadedArtifactSelection();
        worker.execute(() -> {
            Exception failure = null;
            try {
                DownloadedArtifact.forget(this, files);
            } catch (Exception error) {
                failure = error;
            }
            Exception error = failure;
            runOnUiThread(() -> {
                downloadedDeleting = false;
                if (isDestroyed()) return;
                if (!section.equals("downloads")) return;
                if (error != null) {
                    updateDownloadedArtifactSelection();
                    showStatus(error.getMessage() == null ? tr("无法移除下载记录，请稍后重试。", "Could not remove the record. Try again.")
                        : error.getMessage(), false);
                    return;
                }
                LinkedHashSet<String> removed = new LinkedHashSet<>();
                for (DownloadedArtifact file : files) removed.add(file.id);
                selectedDownloadedArtifacts.removeAll(removed);
                List<DownloadedArtifact> remaining = new ArrayList<>();
                for (DownloadedArtifact artifact : downloadedArtifacts == null ? List.<DownloadedArtifact>of() : downloadedArtifacts)
                    if (!removed.contains(artifact.id)) remaining.add(artifact);
                downloadedArtifacts = remaining;
                showDownloadedArtifacts();
                showStatus(tr("已移除下载记录。", "Download record removed."));
            });
        });
    }

    private void archived() throws Exception {
        shell(tr("已归档", "Archived"));
        settingsStyle.note(content, tr("归档会保留聊天记录，恢复后可继续对话。远程归档由电脑端管理。", "Archived chats keep their history and can be restored. Remote archives are managed on the computer."));
        int count = 0;
        for (int index = 0; index < store.conversations().length(); index++) {
            JSONObject conversation = store.conversations().getJSONObject(index); if (!conversation.optBoolean("archived")) continue;
            count++; String id = conversation.getString("id"), title = conversation.optString("title");
            LinearLayout card = settingsStyle.group(content, "");
            settingsStyle.info(card, title.isEmpty() ? tr("新会话", "New chat") : title, tr("本地会话 · 已归档", "Local chat · Archived"));
            settingsStyle.action(card, tr("恢复会话", "Restore conversation"), "", "archiveRestore:" + id, false, () -> {
                try { store.archiveConversation(id, false, stored(result -> archived())); } catch (Exception error) { failure(error); }
            });
            settingsStyle.action(card, tr("永久删除", "Delete permanently"), "", "archiveDelete:" + id, true, () -> {
                dialog = new CamelliaDialog.Builder(this).setTitle(tr("永久删除此会话？", "Permanently delete this chat?"))
                    .setMessage(tr("聊天记录将被删除，无法恢复。", "The chat history will be deleted. This cannot be undone."))
                    .setNegativeButton(tr("取消", "Cancel"), null).setPositiveButton(tr("删除", "Delete"), (prompt, which) -> {
                        store.deleteConversations(java.util.Set.of(id), stored(result -> archived()));
                    }).show();
            });
        }
        if (count == 0) settingsStyle.emptyState(content, tr("暂无已归档会话", "No archived chats"),
            tr("在本地聊天列表长按会话，即可将它归档到这里。", "Long-press a chat in the local list to archive it here."), "", null);
    }
}
