package app.camellia.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewTreeObserver;
import android.widget.EditText;
import android.widget.ImageButton;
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
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** A controller for discussions owned by the selected computer. */
public final class RemoteDiscussionsActivity extends Activity {
    private static final long ATTACHMENT_TIMEOUT_MS = 90_000;
    @Override protected void attachBaseContext(android.content.Context context) { super.attachBaseContext(MobilePreferences.wrap(context)); }
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Handler viewHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService reads = Executors.newFixedThreadPool(2);
    // Discussion attachment imports keep their own pool so page loads and
    // command polling cannot starve the picker.
    private final ExecutorService attachmentWorker = Executors.newFixedThreadPool(2);
    private final ExecutorService events = Executors.newSingleThreadExecutor();
    private final LinkedHashSet<String> selected = new LinkedHashSet<>();
    private final DiscussionHistory history = new DiscussionHistory();
    private final TreeMap<Long, JSONObject> messages = history.messages;
    private final LinkedHashMap<String, JSONObject> deliveries = history.deliveries;
    private final LinkedHashMap<String, JSONObject> requests = history.requests;
    private final LinkedHashMap<String, JSONObject> groups = new LinkedHashMap<>();
    private final java.util.Set<String> polling = new java.util.HashSet<>();
    private final java.util.Set<String> uncertain = new java.util.HashSet<>();
    private final java.util.Map<String, Integer> pollAttempts = new java.util.HashMap<>();
    private final java.util.Set<String> scheduledPolls = new java.util.HashSet<>();
    private final java.util.Set<String> missingReceipts = new java.util.HashSet<>();
    private ChatStyle style;
    private SettingsStyle settingsStyle;
    private MarkdownView markdown;
    private final java.util.LinkedHashMap<String, DiscussionRow> messageRows = new java.util.LinkedHashMap<>();
    private String rosterSignature = "";
    private View olderMessages;
    private TextView historyNotice;
    private ViewTreeObserver.OnPreDrawListener historyScrollPending;
    private ScrollView historyScrollOwner;
    private CredentialStore stateStore;
    private JSONObject state = new JSONObject(), profile = new JSONObject(), credentials = new JSONObject(), group;
    private JSONObject pending = new JSONObject(), drafts = new JSONObject();
    private String address, profileKey, groupId, instance = "", mode = "parallel", lastError = "";
    private long cursor = -1, nextBefore = -1;
    private int generation, nextOffset = -1;
    private long pageRequest;
    private boolean pageLoading;
    private boolean chinese, foreground, connected, restoring, stateReady;
    private RemoteApi api;
    private final java.util.function.Function<String, RemoteApi> remoteClientFactory = address -> new RemoteApi(this, address);
    private LinearLayout root, content, roster, toolbar, pendingBar;
    private ScrollView scroll;
    private TextView title, status, membersButton;
    private TextView headerConnection;
    private ChatStatusLine workStatus;
    private boolean reconnecting, connectionBlocked;
    private ChatComposer composer;
    private View pageHeader, composerFade, statusContainer;
    private PermissionTool permissionButton;
    private AlertDialog dialog;
    private ChoiceDropdown choiceDropdown;
    private ConversationMenu actionMenu;
    private RemoteSettingsPopup permissionPopup;
    private LinearLayout memberPanel;
    private final List<String> images = new ArrayList<>();
    private final List<JSONObject> documents = new ArrayList<>();
    private LinearLayout attachmentTray;
    private android.widget.HorizontalScrollView attachmentStrip;
    private boolean rich;
    private final AttachmentReadStatus attachmentReads = new AttachmentReadStatus();
    private String preferenceSignature;
    private final ChatNotifications chatNotifications = new ChatNotifications();
    private String pickerGroup, approvalKey = "";
    private java.io.File cameraFile;
    private ArtifactDownloads downloads;
    private AttachmentMaintenance.Lease composerAttachments, stateAttachments;
    private AlertDialog approvalDialog;

    private String tr(String zh, String en) { return chinese ? zh : en; }
    private int dp(int value) { return style.dp(value); }
    private static JSONObject object(Object... values) {
        JSONObject result = new JSONObject();
        try { for (int i = 0; i < values.length; i += 2) result.put((String) values[i], values[i + 1]); }
        catch (org.json.JSONException error) { throw new IllegalArgumentException(error); }
        return result;
    }
    private static List<JSONObject> rows(JSONArray array) {
        List<JSONObject> result = new ArrayList<>();
        if (array != null) for (int i = 0; i < array.length(); i++) if (array.optJSONObject(i) != null) result.add(array.optJSONObject(i));
        return result;
    }
    private LinearLayout column() { LinearLayout view = new LinearLayout(this); view.setOrientation(LinearLayout.VERTICAL); return view; }
    private TextView text(String value, int size, int color) {
        TextView view = new TextView(this); view.setText(value); view.setTextSize(size); view.setTextColor(color); return view;
    }
    private TextView button(String label, String tag, Runnable action) {
        TextView button = new TextView(this); button.setText(label); button.setTag(tag); ActionStyle.page(button, false);
        button.setOnClickListener(view -> action.run()); return button;
    }
    private EditText field(String hint, String value, int limit, boolean multiline, String tag) {
        EditText input = new EditText(this); input.setTag(tag); input.setText(value); input.setHint(hint);
        input.setTextColor(style.ink); input.setHintTextColor(style.muted); input.setTextSize(16); input.setSingleLine(!multiline);
        input.setInputType(android.text.InputType.TYPE_CLASS_TEXT | (multiline ? android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE : 0));
        input.setFilters(new InputFilter[] { new InputFilter.LengthFilter(limit) }); input.setMinHeight(dp(multiline ? 100 : 52));
        input.setMaxLines(multiline ? 6 : 1); input.setGravity(Gravity.TOP | Gravity.START);
        input.setPadding(dp(14), dp(12), dp(14), dp(12)); input.setBackground(settingsStyle.fieldBackground(settingsStyle.fieldBorder));
        input.setContentDescription(hint); return input;
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved); MobileOrientation.lockPhonePortrait(this); EmbeddedNetwork.initialize(getApplicationContext());
        preferenceSignature = MobilePreferences.signature(this);
        composerAttachments = AttachmentMaintenance.protect(this); stateAttachments = AttachmentMaintenance.protect(this);
        chinese = getResources().getConfiguration().getLocales().get(0).getLanguage().equals("zh");
        style = new ChatStyle(this); settingsStyle = new SettingsStyle(this);
        markdown = new MarkdownView(this, style.ink, style.muted, style.surface, style.accent);
        stateStore = new CredentialStore(this, "remote-discussions-private");
        downloads = new ArtifactDownloads(this, saved);
        if (saved != null) { pickerGroup = saved.getString("pickerGroup"); if (saved.containsKey("cameraFile")) cameraFile = new java.io.File(saved.getString("cameraFile")); }
        address = getIntent().getStringExtra("address");
        groupId = saved != null ? saved.getString("groupId") : getIntent().getStringExtra("groupId");
        try {
            java.util.List<JSONObject> computers = new ComputerStore(new CredentialStore(this)).all();
            ComputerRoutes.configure(computers);
            for (JSONObject computer : computers)
                if (computer.optString("address").equals(address)) credentials = computer;
            if (!credentials.has("token")) throw new IllegalStateException(tr("请先配对电脑。", "Pair with the computer first."));
            new Endpoint(ComputerRoutes.route(address).url);
            profileKey = address + "#" + credentials.optString("deviceId");
            state = stateStore.load(); profile = state.has(profileKey) ? state.getJSONObject(profileKey) : new JSONObject();
            stateAttachments.replace(profile);
            drafts = profile.has("drafts") ? profile.getJSONObject("drafts") : new JSONObject();
            pending = profile.has("pending") ? profile.getJSONObject("pending") : new JSONObject();
            uncertain.addAll(keys(pending));
            stateReady = true;
            restoreDraft();
        } catch (Exception error) { stateLoadError(error); return; }
        shell();
    }
    @Override protected void onStart() {
        super.onStart(); foreground = true; EmbeddedNetwork.foreground();
        AttachmentMaintenance.foreground(this);
        if (!stateReady) return;
        EmbeddedNetwork.setNetworkListener(() -> handler.post(() -> { if (foreground) connect(); })); connect();
    }
    @Override protected void onResume() {
        super.onResume();
        if (preferenceSignature != null && !preferenceSignature.equals(MobilePreferences.signature(this))) recreate();
    }
    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) notifyApprovalRequests();
    }
    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        ComposerSpeech.permissionResult(this, requestCode, grantResults, chinese);
    }
    @Override protected void onStop() {
        dismissMenus();
        saveDraft(); foreground = false; disconnect();
        EmbeddedNetwork.setNetworkListener(null); EmbeddedNetwork.background();
        if (dialog != null) dialog.dismiss(); super.onStop();
    }
    @Override protected void onDestroy() { disconnect(); releasePageViews(); history.clear(); group = null; if (composerAttachments != null) composerAttachments.close(); if (stateAttachments != null) stateAttachments.close(); downloads.close(); reads.shutdownNow(); attachmentWorker.shutdownNow(); events.shutdownNow(); super.onDestroy(); }
    @Override protected void onSaveInstanceState(Bundle saved) {
        saveDraft(); saved.putString("groupId", groupId); saved.putString("pickerGroup", pickerGroup);
        if (cameraFile != null) saved.putString("cameraFile", cameraFile.getAbsolutePath()); downloads.save(saved); super.onSaveInstanceState(saved);
    }
    @Override public void onConfigurationChanged(android.content.res.Configuration configuration) {
        android.view.Window focusWindow = EditorFocusState.focusedWindow(this, approvalDialog, dialog);
        EditorFocusState focus = EditorFocusState.capture(focusWindow);
        super.onConfigurationChanged(configuration);
        dismissMenus();
        // This page already measures its native controls against the window.
        // Keep its transcript, connection and unsaved forms attached on resize.
        if (root != null) { root.requestApplyInsets(); root.requestLayout(); }
        DialogWindows.requestLayout(this); focus.restore(focusWindow);
    }

    @Override public void onBackPressed() { if (groupId == null || getIntent().getBooleanExtra("fromNavigation", false)) finish(); else openGroup(null); }
    @Override public void finish() { dismissMenus(); super.finish(); }
    private void dismissMenus() {
        if (choiceDropdown != null) choiceDropdown.dismiss();
        if (actionMenu != null) { actionMenu.dismiss(); actionMenu = null; }
        if (permissionPopup != null) { permissionPopup.dismiss(); permissionPopup = null; }
    }

    private void stateLoadError(Exception error) {
        stateReady = false;
        root = column(); root.setTag("discussionStateLoadError"); root.setBackground(style.pageBackground());
        root.setGravity(Gravity.CENTER_VERTICAL); root.setPadding(dp(24), dp(24), dp(24), dp(24));
        root.addView(text(tr("群聊数据无法读取", "Discussion data unavailable"), 20, style.ink));
        TextView details = text(ErrorDetails.withSummary(chinese, tr("无法读取或解密本地群聊数据，原数据已保留。", "Could not read or decrypt local discussion data. Stored data has been preserved."), error), 14, style.muted);
        details.setPadding(0, dp(16), 0, dp(20)); root.addView(details);
        root.addView(button(tr("重新读取", "Read again"), "discussionStateRetry", this::recreate));
        root.addView(button(tr("返回", "Back"), "discussionStateBack", this::finish));
        setContentView(root);
    }

    private boolean persist() {
        if (!stateReady || profileKey == null) return false;
        try {
            profile.put("drafts", drafts).put("pending", pending); stateAttachments.replace(profile);
            JSONObject latest = stateStore.load(); latest.put(profileKey, profile);
            stateStore.save(latest); state = latest; return true;
        }
        catch (Exception error) { showError(LocalizedFailure.message(error, chinese)); return false; }
    }
    private void saveDraft() {
        if (!stateReady || groupId == null || composer == null) return;
        try { drafts.put(groupId, object("text", composer.input.getText().toString(), "selected", new JSONArray(selected), "mode", mode, "attachments", ChatAttachments.remote(images, documents))); persist(); }
        catch (Exception error) { showError(LocalizedFailure.message(error, chinese)); }
    }
    private void restoreDraft() {
        selected.clear(); images.clear(); documents.clear(); mode = "parallel";
        composerAttachments.replace();
        JSONObject draft = groupId == null ? null : drafts.optJSONObject(groupId);
        if (draft == null) return;
        try { ChatAttachments.restore(draft, images, documents); } catch (Exception error) { showError(LocalizedFailure.message(error, chinese)); }
        composerAttachments.replace(images, documents);
        mode = draft.optString("mode", "parallel");
        if (!mode.equals("parallel") && !mode.equals("serial") && !mode.equals("debate")) mode = "parallel";
        JSONArray ids = draft.optJSONArray("selected"); if (ids != null) for (int i = 0; i < ids.length(); i++) selected.add(ids.optString(i));
    }
    private void openGroup(String id) {
        if (!stateReady) { finish(); return; }
        if (approvalDialog != null) { approvalDialog.dismiss(); approvalDialog = null; } downloads.stop();
        saveDraft(); disconnect(); groupId = id; group = null; cursor = -1; nextBefore = -1; lastError = ""; reconnecting = false;
        history.clear(); restoreDraft(); shell(); connect();
    }

    private void shell() {
        releasePageViews(); rosterSignature = "";
        root = new EditorLayout(this); root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(ChatStyle.PAGE_SIDE_DP), dp(10), dp(ChatStyle.PAGE_SIDE_DP), dp(8)); root.setBackground(style.pageBackground()); root.setClipToPadding(false);
        getWindow().setStatusBarColor(style.background); getWindow().setNavigationBarColor(style.background);
        if (android.os.Build.VERSION.SDK_INT >= 27) getWindow().getDecorView().setSystemUiVisibility(android.graphics.Color.red(style.background) < 128 ? 0
            : View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        root.setOnApplyWindowInsetsListener(this::applyDiscussionInsets);
        LinearLayout header = new LinearLayout(this); pageHeader = header; style.pageHeader(header);
        header.addView(style.backButton(tr("返回", "Back"), this::onBackPressed), new LinearLayout.LayoutParams(dp(48), dp(48)));
        LinearLayout labels = column(); labels.setPadding(dp(8), 0, dp(6), 0);
        title = text(tr("Agent 讨论 (beta)", "Agent discussions (beta)"), Palette.TEXT_CARD, style.ink); title.setTag("discussionTitle");
        title.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL)); title.setMaxLines(1); title.setEllipsize(TextUtils.TruncateAt.END);
        labels.addView(title);
        LinearLayout computer = new LinearLayout(this); computer.setGravity(Gravity.CENTER_VERTICAL);
        ImageView computerIcon = new ImageView(this); computerIcon.setImageDrawable(new LineIcon("computer", style.muted));
        computer.addView(computerIcon, new LinearLayout.LayoutParams(dp(14), dp(14)));
        TextView computerName = text(credentials.optString("computerName", "Camellia"), 12, style.muted);
        computerName.setPadding(dp(6), 0, 0, 0); computerName.setSingleLine(true); computerName.setEllipsize(TextUtils.TruncateAt.END);
        computer.addView(computerName, new LinearLayout.LayoutParams(0, -2, 1));
        headerConnection = text("", 12, style.muted); headerConnection.setTag("headerConnectionState");
        headerConnection.setSingleLine(true); headerConnection.setMaxWidth(dp(112)); headerConnection.setEllipsize(TextUtils.TruncateAt.END);
        headerConnection.setPadding(dp(6), 0, dp(6), 0); computer.addView(headerConnection); labels.addView(computer);
        header.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        ImageButton pageMenu = style.lineButton("more", tr("切换和管理", "Switch and manage"), this::pageMenu); pageMenu.setTag("discussionPageMenu");
        header.addView(pageMenu, new LinearLayout.LayoutParams(dp(48), dp(48)));
        root.addView(header);
        toolbar = new LinearLayout(this); toolbar.setPadding(0, dp(8), 0, dp(8)); toolbar.setGravity(Gravity.CENTER_VERTICAL); root.addView(toolbar);
        if (groupId == null) toolbar.addView(button(tr("新建讨论群", "New discussion"), "discussionCreate", this::createGroup));
        else {
            membersButton = button(tr("成员", "Members"), "discussionMembers", this::showMembers);
            toolbar.addView(membersButton); TextView beta = text(tr("Agent 讨论 (beta)", "Agent discussions (beta)"), 12, style.muted);
            beta.setPadding(dp(12), 0, 0, 0); beta.setMaxLines(2); toolbar.addView(beta, new LinearLayout.LayoutParams(0, -2, 1));
        }
        scroll = new ChatScrollView(this); scroll.setFillViewport(true); scroll.setClipToPadding(false);
        ((ChatScrollView) scroll).setFollowBottomOnLayout(true);
        ((ChatScrollView) scroll).setOnReading(this::clearHistoryScroll);
        content = column(); content.setPadding(0, dp(6), 0, dp(12)); scroll.addView(content);
        root.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        pendingBar = column(); pendingBar.setTag("discussionPendingCommands"); root.addView(pendingBar);
        LinearLayout discussionDock = null;
        if (groupId != null) {
            LinearLayout dock = column(); discussionDock = dock; dock.setBackground(style.dockBackdrop());
            composerFade = style.dockFade("discussionComposerBar");
            dock.addView(composerFade, new LinearLayout.LayoutParams(-1, style.dockFadeHeight()));
            root.removeView(pendingBar); dock.addView(pendingBar);
            LinearLayout bar = column(); bar.setTag("discussionComposerBar");
            composer = new ChatComposer(bar, style, chinese, tr("提出问题，或粘贴讨论材料…", "Ask a question or paste discussion material…"), 16000,
                this::chooseMode, this::send, () -> submit("stop", groupId, new JSONObject()), () -> {});
            composer.input.setTag("discussionComposer"); composer.send.setTag("discussionSend"); composer.stop.setTag("discussionStop");
            composer.longPasteHandler(this::attachPastedText);
            ImageButton attach = style.lineButton("plus", tr("添加内容", "Add"), this::attachmentMenu); attach.setTag("discussionAttach"); composer.addTool(attach);
            boolean expandedPermission = MobileLayout.useExpandedComposerControls(getResources().getConfiguration());
            permissionButton = new PermissionTool(this, style, chinese, expandedPermission, this::showPermissionMenu);
            permissionButton.setTag("discussionPermission");
            composer.addTool(permissionButton, expandedPermission ? -2 : 48);
            attachmentStrip = new android.widget.HorizontalScrollView(this); attachmentStrip.setHorizontalScrollBarEnabled(false);
            attachmentTray = new LinearLayout(this); attachmentStrip.addView(attachmentTray); bar.addView(attachmentStrip, 0); renderAttachments();
            LinearLayout recipients = column(); recipients.setTag("discussionRecipients");
            recipients.setBackgroundColor(style.background);
            recipients.setPadding(dp(12), 0, dp(12), dp(6));
            roster = new LinearLayout(this); roster.setOrientation(LinearLayout.VERTICAL);
            roster.setGravity(Gravity.CENTER_VERTICAL); roster.setTag("discussionRecipientRow");
            recipients.addView(roster, new LinearLayout.LayoutParams(-1, -2));
            dock.addView(recipients, dock.indexOfChild(bar));
            restoring = true;
            JSONObject draft = drafts.optJSONObject(groupId); composer.input.setText(draft == null ? "" : draft.optString("text"));
            restoring = false;
            composer.input.addTextChangedListener(new android.text.TextWatcher() {
                public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
                public void onTextChanged(CharSequence s, int start, int before, int count) {
                    controls(); handler.removeCallbacks(saveDraftLater); if (!restoring) handler.postDelayed(saveDraftLater, 400);
                }
                public void afterTextChanged(android.text.Editable s) {}
            });
            LinearLayout.LayoutParams barParams = new LinearLayout.LayoutParams(-1, -2); barParams.bottomMargin = dp(8); dock.addView(bar, barParams);
        }
        status = text("", 11, style.muted); status.setTag("discussionStatus");
        status.setSingleLine(true); status.setMinLines(1); status.setEllipsize(TextUtils.TruncateAt.END);
        workStatus = new ChatStatusLine(status, style, chinese);
        if (!lastError.isEmpty()) workStatus.error(lastError, false);
        if (discussionDock == null) {
            LinearLayout.LayoutParams statusLayout = new LinearLayout.LayoutParams(-1, -2); statusLayout.topMargin = dp(8); root.addView(status, statusLayout);
        } else {
            style.dockStatus(status); status.setBackgroundColor(style.background);
            android.widget.FrameLayout footer = new android.widget.FrameLayout(this); statusContainer = footer;
            footer.addView(status, new android.widget.FrameLayout.LayoutParams(-1, -2));
            discussionDock.addView(footer, new LinearLayout.LayoutParams(-1, -2));
            ChatDockLayout.attach(root, scroll, content, discussionDock, style, "discussionComposerBar");
        }
        setContentView(root); root.requestApplyInsets(); controls();
    }
    private final Runnable saveDraftLater = this::saveDraft;
    private android.view.WindowInsets applyDiscussionInsets(View view, android.view.WindowInsets insets) {
        int left = insets.getSystemWindowInsetLeft(), top = insets.getSystemWindowInsetTop();
        int right = insets.getSystemWindowInsetRight(), bottom = insets.getSystemWindowInsetBottom();
        boolean keyboard = bottom > dp(120);
        int height = getResources().getDisplayMetrics().heightPixels;
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            var safe = insets.getInsets(android.view.WindowInsets.Type.systemBars() | android.view.WindowInsets.Type.displayCutout());
            left = safe.left; top = safe.top; right = safe.right;
            bottom = Math.max(safe.bottom, insets.getInsets(android.view.WindowInsets.Type.ime()).bottom);
            keyboard = insets.isVisible(android.view.WindowInsets.Type.ime());
            height = getWindowManager().getCurrentWindowMetrics().getBounds().height();
        }
        view.setPadding(dp(ChatStyle.PAGE_SIDE_DP) + left, dp(10) + top,
            dp(ChatStyle.PAGE_SIDE_DP) + right, dp(8) + bottom);
        int contentHeight = height - view.getPaddingTop() - view.getPaddingBottom();
        boolean compactTyping = composer != null && keyboard && contentHeight < dp(360);
        for (View auxiliary : new View[]{pageHeader, toolbar, composerFade, statusContainer, roster == null ? null : (View) roster.getParent()}) {
            if (auxiliary != null) auxiliary.setVisibility(compactTyping ? View.GONE : View.VISIBLE);
        }
        if (composer != null) {
            composer.fitInputToBarHeight(compactTyping ? contentHeight - dp(8) : Integer.MAX_VALUE);
        }
        return insets;
    }
    private void showError(String error) {
        lastError = error == null ? tr("操作失败，请刷新重试。", "Operation failed. Refresh and retry.") : error;
        if (workStatus != null) workStatus.error(lastError, false);
    }
    private void disconnect() {
        generation++; pageRequest++; pageLoading = false; connected = false; if (api != null) api.cancel(); api = null;
        handler.removeCallbacksAndMessages(null); polling.clear(); scheduledPolls.clear(); pollAttempts.clear(); controls();
    }
    private void connect() {
        if (!stateReady || !foreground || !credentials.has("token")) return;
        connectionBlocked = false; disconnect(); int ticket = generation; String target = groupId;
        RemoteApi client = remoteClientFactory.apply(address); api = client;
        reads.execute(() -> {
            try {
                JSONObject info = client.json("/v1/status", credentials.optString("token"), null);
                if (!String.valueOf(info.optJSONArray("capabilities")).contains("\"discussions\""))
                    throw new IllegalStateException(tr("这台主机尚未开放远程讨论，请更新主机并检查设备授权。", "Remote discussions are unavailable. Update the host and check device access."));
                deliver(ticket, () -> {
                    rich = String.valueOf(info.optJSONArray("capabilities")).contains("\"discussion-rich\"");
                    events.execute(() -> {
                        try {
                            boolean[] initial = { true };
                            client.discussionEvents(target, credentials.optString("token"), next -> {
                                boolean first = initial[0]; initial[0] = false;
                                deliver(ticket, () -> {
                                    connected = true; reconnecting = false; workStatus.reconnected();
                                    apply(next, false); controls();
                                    if (first) {
                                        if (getIntent().getBooleanExtra("createGroup", false)) { getIntent().removeExtra("createGroup"); createGroup(); }
                                        if (group != null && getIntent().getBooleanExtra("showActions", false)) { getIntent().removeExtra("showActions"); groupMenu(group); }
                                        for (String id : keys(pending)) poll(id, false);
                                    }
                                });
                            });
                            throw new java.io.IOException("Discussion event stream disconnected");
                        }
                        catch (Exception error) { deliver(ticket, () -> connectionError(error)); }
                    });
                });
            } catch (Exception error) { deliver(ticket, () -> connectionError(error)); }
        });
    }
    private void connectionError(Exception error) {
        boolean limited = error instanceof RemoteApi.Failure && ((RemoteApi.Failure) error).status == 429;
        boolean retry = limited || !(error instanceof RemoteApi.Failure) || ((RemoteApi.Failure) error).status >= 500;
        connectionBlocked = !retry;
        connected = false; reconnecting = true; controls(); workStatus.error(RemoteApi.failureMessage(error, chinese), true);
        if (retry) handler.postDelayed(this::connect, limited ? 60_000 : 3000);
    }
    private void deliver(int ticket, Runnable action) { handler.post(() -> { if (foreground && ticket == generation && !isFinishing()) action.run(); }); }
    private static List<String> keys(JSONObject value) { List<String> result = new ArrayList<>(); value.keys().forEachRemaining(result::add); return result; }

    private void apply(JSONObject snapshot, boolean older) {
        if (groupId != null && !(snapshot.optBoolean("deleted") && groupId.equals(snapshot.optString("id")))) {
            JSONObject target = snapshot.optJSONObject("group");
            if (target == null || !groupId.equals(target.optString("id"))) return;
        }
        String nextInstance = snapshot.optString("instanceId"); long nextCursor = snapshot.optLong("cursor", -1);
        if (older && !nextInstance.equals(instance)) return;
        if (!older && nextInstance.equals(instance) && nextCursor < cursor) return;
        if (!older) { if (!instance.equals(nextInstance)) { disposeMessageRows(); history.clear(); group = null; nextBefore = -1; } instance = nextInstance; cursor = nextCursor; }
        if (snapshot.optBoolean("deleted") && groupId != null && groupId.equals(snapshot.optString("id"))) { openGroup(null); return; }
        if (groupId == null) {
            if (!older) groups.clear();
            for (JSONObject row : rows(snapshot.optJSONArray("groups"))) groups.put(row.optString("id"), row);
            nextOffset = snapshot.optInt("nextOffset", -1); renderGroups();
        } else {
            JSONObject next = snapshot.optJSONObject("group"); if (next == null || !groupId.equals(next.optString("id"))) return;
            HistoryPosition position = historyPosition(older);
            if (!older) {
                boolean approvalPending = false;
                for (JSONObject request : rows(next.optJSONArray("pendingApprovals")))
                    if (approvalToken(request).equals(approvalKey)) approvalPending = true;
                if (approvalDialog != null && !approvalPending) { approvalDialog.dismiss(); approvalDialog = null; }
            }
            history.merge(next, older); group = history.group;
            if (!older) chatNotifications.discussion(this, credentials, instance, next, foreground && hasWindowFocus());
            if (history.limited()) nextBefore = -1;
            else if (older || messages.size() <= rows(next.optJSONArray("messages")).size()) nextBefore = snapshot.optLong("nextBefore", -1);
            renderGroup(position);
        }
        controls();
    }
    private void renderGroups() {
        content.removeAllViews(); content.setGravity(groups.isEmpty() ? Gravity.CENTER : Gravity.TOP);
        if (groups.isEmpty()) {
            TextView welcome = text(tr("Agent 讨论 (beta)", "Agent discussions (beta)"), 23, style.ink); welcome.setGravity(Gravity.CENTER); content.addView(welcome);
            TextView hint = text(tr("创建讨论群，添加成员，选择由谁回答。", "Create a discussion, add members and choose who replies."), 14, style.muted);
            hint.setGravity(Gravity.CENTER); hint.setPadding(0, dp(14), 0, dp(20)); content.addView(hint);
            content.addView(button(tr("创建讨论群", "Create discussion"), "discussionEmptyCreate", this::createGroup));
        }
        for (JSONObject row : groups.values()) {
            String id = row.optString("id"), name = row.optString("title");
            LinearLayout line = new LinearLayout(this); line.setGravity(Gravity.CENTER_VERTICAL);
            String detail = (row.optBoolean("pinned") ? tr("置顶 · ", "Pinned · ") : "") + (row.optBoolean("active") ? tr("正在回复", "Replying") : row.optInt("members") + tr(" 位成员", " members"));
            ConversationRow item = new ConversationRow(this, style, false, name, detail, "discussionRow:" + id, "discussionState:" + id,
                () -> openGroup(id), () -> groupMenu(row)); line.addView(item, new LinearLayout.LayoutParams(0, -2, 1));
            ImageButton menu = style.composerToolButton("more", name + tr("：更多操作", ": more actions"), style.muted,
                () -> groupMenu(row)); menu.setTag("discussionActions:" + id);
            line.addView(menu, new LinearLayout.LayoutParams(dp(48), dp(48))); content.addView(line);
        }
        if (nextOffset >= 0) content.addView(button(tr("加载更多", "Load more"), "discussionMoreGroups", () -> readPage("/v1/discussions?offset=" + nextOffset)));
    }
    private void readPage(String path) {
        if (!connected || api == null || pageLoading || groupId != null && history.limited()) return;
        int ticket = generation; RemoteApi client = api; long pageTicket = ++pageRequest;
        pageLoading = true; controls();
        reads.execute(() -> { try {
            JSONObject page = client.json(path, credentials.optString("token"), null);
            deliver(ticket, () -> { if (pageTicket != pageRequest) return; pageLoading = false; apply(page, true); controls(); });
        } catch (Exception error) {
            deliver(ticket, () -> { if (pageTicket != pageRequest) return; pageLoading = false; showError(RemoteApi.failureMessage(error, chinese)); controls(); });
        } });
    }
    private JSONObject member(String id) {
        if (group != null) for (JSONObject p : rows(group.optJSONArray("participants"))) if (id.equals(p.optString("id"))) return p;
        return null;
    }
    private void renderGroup() {
        renderGroup(historyPosition(false));
    }
    private void renderGroup(HistoryPosition position) {
        title.setText(group.optString("title")); membersButton.setText(String.format(java.util.Locale.getDefault(), tr("成员 %d / 4", "Members %d / 4"), liveMembers().size()));
        java.util.Set<String> live = new java.util.HashSet<>();
        for (JSONObject participant : liveMembers()) live.add(participant.optString("id"));
        selected.retainAll(live);
        JSONArray rosterKey = new JSONArray();
        for (JSONObject participant : liveMembers()) rosterKey.put(new JSONArray().put(participant.optString("id")).put(participant.optString("name")).put(selected.contains(participant.optString("id"))));
        String signature = rosterKey.toString();
        if (!signature.equals(rosterSignature)) {
            rosterSignature = signature; roster.removeAllViews();
            LinearLayout current = new LinearLayout(this); current.setOrientation(LinearLayout.HORIZONTAL);
            current.setGravity(Gravity.CENTER_VERTICAL); roster.addView(current);
            int available = roster.getWidth() - roster.getPaddingLeft() - roster.getPaddingRight();
            if (available <= 0) available = getResources().getDisplayMetrics().widthPixels
                - dp(2 * ChatStyle.PAGE_SIDE_DP) - dp(24);
            int used = 0;
            TextView choose = text(tr("选择回答者", "Respondents"), 12, style.muted);
            choose.setPadding(dp(8), 0, dp(8), 0); current.addView(choose);
            choose.measure(0, 0); used += choose.getMeasuredWidth();
            for (JSONObject p : liveMembers()) {
                String id = p.optString("id"); live.add(id);
                TextView chip = button("@" + p.optString("name"), "discussionSelect:" + id, () -> {
                    if (!selected.remove(id)) selected.add(id); saveDraft(); renderGroup();
                });
                chip.setTextColor(selected.contains(id) ? style.accent : style.muted); chip.setSelected(selected.contains(id));
                chip.setContentDescription((selected.contains(id) ? tr("已选择：", "Selected: ") : tr("选择回答者：", "Select respondent: ")) + p.optString("name"));
                chip.measure(0, 0);
                int width = chip.getMeasuredWidth() + dp(8);
                if (used + width > available && current.getChildCount() > 1) {
                    current = new LinearLayout(this); current.setOrientation(LinearLayout.HORIZONTAL);
                    current.setGravity(Gravity.CENTER_VERTICAL); current.setPadding(0, dp(4), 0, 0);
                    roster.addView(current); used = 0;
                }
                LinearLayout.LayoutParams spacing = new LinearLayout.LayoutParams(-2, dp(40));
                spacing.setMargins(dp(4), 0, dp(4), dp(4)); current.addView(chip, spacing);
                used += width;
            }
        }
        List<View> desired = new ArrayList<>(); java.util.Set<String> retained = new java.util.HashSet<>();
        content.setGravity(messages.isEmpty() ? Gravity.CENTER : Gravity.TOP);
        if (messages.isEmpty()) {
            TextView hint = text(tr("选择回答者，开始讨论", "Choose respondents to begin"), 20, style.ink); hint.setGravity(Gravity.CENTER); desired.add(hint);
            if (liveMembers().isEmpty()) desired.add(button(tr("添加成员", "Add member"), "discussionEmptyAdd", this::loadCatalog));
        }
        if (history.limited()) {
            if (historyNotice == null) {
                historyNotice = text(tr("已达到手机历史显示上限，完整历史可在电脑查看。", "Phone history display limit reached. Full history is available on the computer."), 12, style.muted);
                historyNotice.setTag("discussionHistoryLimit"); historyNotice.setPadding(dp(4), dp(8), dp(4), dp(12));
            }
            desired.add(historyNotice);
        } else if (nextBefore > 0) {
            if (olderMessages == null) olderMessages = button(tr("加载更早消息", "Load earlier messages"), "discussionOlder", () -> readPage("/v1/discussions/" + groupId + "?before=" + nextBefore));
            desired.add(olderMessages);
        }
        java.util.Set<String> completed = new java.util.HashSet<>();
        java.util.Set<String> shownDeliveries = new java.util.HashSet<>();
        for (JSONObject message : messages.values()) if (message.has("deliveryId")) completed.add(message.optString("deliveryId"));
        for (JSONObject message : messages.values()) {
            boolean user = message.optString("role").equals("user");
            String key = "message:" + message.optLong("seq"); retained.add(key);
            DiscussionRow row = row(key, user, message.optString("deliveryId"));
            updateRow(row, message.optString("speakerId"), message.optString("speakerName", tr("你", "You")), message.optString("text"), false);
            String files = String.valueOf(message.optJSONArray("attachments"));
            if (!files.equals(row.filesSignature)) {
                row.filesSignature = files; row.files.removeAllViews();
                for (JSONObject attachment : rows(message.optJSONArray("attachments"))) row.files.addView(button(attachment.optString("name"), "discussionFile:" + attachment.optString("id"), this::showFiles));
            }
            updateRowTools(row, user ? null : deliveries.get(message.optString("deliveryId"))); desired.add(row.outer);
            if (user) for (JSONObject d : deliveries.values()) if (d.optString("requestId").equals(message.optString("requestId")) && !completed.contains(d.optString("id")) && d.optString("serialResolution").isEmpty()) {
                String deliveryKey = "delivery:" + d.optString("id"); retained.add(deliveryKey);
                DiscussionRow delivery = row(deliveryKey, false, ""); updateDelivery(delivery, d); desired.add(delivery.outer);
                shownDeliveries.add(d.optString("id"));
            }
        }
        // The host includes current work even when its initiating message is
        // outside this page. Keep its stop/approval/serial controls accessible.
        for (JSONObject delivery : deliveries.values()) {
            String id = delivery.optString("id");
            if (!history.protectedDelivery(id) || shownDeliveries.contains(id) || completed.contains(id)) continue;
            String key = "delivery:" + id; retained.add(key);
            DiscussionRow row = row(key, false, ""); updateDelivery(row, delivery); desired.add(row.outer);
        }
        java.util.Iterator<java.util.Map.Entry<String, DiscussionRow>> iterator = messageRows.entrySet().iterator();
        while (iterator.hasNext()) {
            java.util.Map.Entry<String, DiscussionRow> entry = iterator.next();
            if (retained.contains(entry.getKey())) continue;
            if (entry.getValue().body != null) entry.getValue().body.dispose(); iterator.remove();
        }
        MessageViews.reconcile(content, desired);
        restoreHistoryPosition(position);
        if (memberPanel != null) renderMembers(); controls();
        viewHandler.post(this::notifyApprovalRequests);
    }
    private View speaker(String id, String name) {
        TextView label = button("●  " + name, "discussionSpeaker:" + id, () -> { JSONObject current = member(id); if (current != null && !current.optBoolean("removed")) editIdentity(current); });
        label.setGravity(Gravity.START | Gravity.CENTER_VERTICAL); label.setTextColor(style.muted); label.setBackgroundColor(android.graphics.Color.TRANSPARENT);
        label.setPadding(0, 0, 0, dp(6)); return label;
    }

    private static final class HistoryPosition {
        ScrollView owner;
        View anchor;
        long seq = -1;
        int offset, y;
        boolean bottom;
    }
    private HistoryPosition historyPosition(boolean older) {
        HistoryPosition position = new HistoryPosition(); position.owner = scroll; position.y = scroll.getScrollY();
        position.bottom = !older && ((ChatScrollView) scroll).isFollowingOutput();
        for (int i = 0; i < content.getChildCount(); i++) {
            View child = content.getChildAt(i); Object tag = child.getTag();
            if (!(tag instanceof String) || !((String) tag).startsWith("discussionRow:")) continue;
            if (content.getTop() + child.getBottom() <= position.y) continue;
            position.anchor = child; position.offset = content.getTop() + child.getTop() - position.y;
            String key = ((String) tag).substring("discussionRow:".length());
            if (key.startsWith("message:")) position.seq = Long.parseLong(key.substring("message:".length()));
            break;
        }
        return position;
    }
    private void clearHistoryScroll() {
        if (historyScrollPending != null && historyScrollOwner.getViewTreeObserver().isAlive())
            historyScrollOwner.getViewTreeObserver().removeOnPreDrawListener(historyScrollPending);
        historyScrollPending = null; historyScrollOwner = null;
    }
    private void restoreHistoryPosition(HistoryPosition position) {
        clearHistoryScroll(); historyScrollOwner = position.owner;
        historyScrollPending = () -> {
            if (position.owner != scroll || isFinishing()) { clearHistoryScroll(); return true; }
            if (scroll.isLayoutRequested() || content.isLayoutRequested()) return true;
            clearHistoryScroll();
            if (position.bottom) scroll.scrollTo(0, content.getHeight());
            else {
                View anchor = position.anchor;
                if (anchor != null && anchor.getParent() != content && position.seq >= 0) {
                    Map.Entry<Long, JSONObject> nearest = messages.ceilingEntry(position.seq);
                    DiscussionRow row = nearest == null ? null : messageRows.get("message:" + nearest.getKey());
                    anchor = row == null ? null : row.outer;
                }
                scroll.scrollTo(0, anchor != null && anchor.getParent() == content
                    ? content.getTop() + anchor.getTop() - position.offset : position.y);
            }
            return true;
        };
        position.owner.getViewTreeObserver().addOnPreDrawListener(historyScrollPending); position.owner.invalidate();
    }
    private void updateDelivery(DiscussionRow row, JSONObject delivery) {
        String deliveryId = delivery.optString("id");
        JSONObject participant = member(delivery.optString("participantId"));
        String state = delivery.optString("status"), phase = delivery.optString("phase"), value = delivery.optString("partialText");
        long run = delivery.optLong("runId");
        if (row.run != run) { row.body.restart(); row.run = run; }
        updateRow(row, delivery.optString("participantId"), participant == null ? "Agent" : participant.optString("name"), value, true);
        row.body.update(value, !List.of("queued", "preparing", "running", "stopping").contains(state));
        String label = switch (state) {
            case "queued" -> blockedLabel(delivery).isEmpty() ? tr("等待回复", "Queued") : blockedLabel(delivery);
            case "preparing" -> tr("正在准备…", "Preparing…");
            case "stopping" -> tr("正在停止…", "Stopping…"); case "failed" -> tr("回复失败", "Reply failed");
            case "cancelled" -> tr("已停止", "Stopped"); case "interrupted" -> tr("回复中断", "Interrupted");
            case "running" -> phase.equals("approval") ? tr("等待审批或回答问题", "Waiting for approval or answers") : tr("正在回复…", "Replying…");
            default -> state;
        };
        row.note.setText(label); row.note.setTag("discussionDelivery:" + delivery.optString("id")); row.note.setVisibility(View.VISIBLE);
        updateRowTools(row, delivery);
        String reason = delivery.optString("reason"); JSONObject request = requests.get(delivery.optString("requestId"));
        String actions = state + "\u0000" + reason + "\u0000" + (request == null ? "" : request.optString("mode"))
            + "\u0000" + delivery.optString("blockedReason") + "\u0000" + delivery.optString("recovery")
            + "\u0000" + array(delivery.optJSONArray("allowedActions"));
        if (!actions.equals(row.actionsSignature)) {
        row.actionsSignature = actions; LinearLayout block = row.actions; block.removeAllViews(); block.setVisibility(View.VISIBLE);
        if (!reason.isEmpty()) { TextView detail = text(reason, 13, settingsStyle.error); detail.setTextIsSelectable(true); block.addView(detail); }
        boolean prelaunch = "prelaunch".equals(delivery.optString("recovery"));
        boolean recovery = !prelaunch && (delivery.optBoolean("recoveryRequired") || array(delivery.optJSONArray("allowedActions")).contains("recover"));
        if (recovery) {
            block.addView(button(tr("检查中断的活动", "Check activity"), "discussionRecover:" + deliveryId,
                () -> submit("recover-activity", groupId, object("participantId", delivery.optString("participantId")))));
        } else if (prelaunch || List.of("failed", "cancelled", "interrupted").contains(state)) {
            block.addView(button(tr("重试", "Retry"), "discussionRetry:" + deliveryId, () -> submit("retry", groupId, object("deliveryId", deliveryId))));
            if (request != null && request.optString("mode").equals("serial")) block.addView(button(tr("跳过", "Skip"), "discussionSkip:" + deliveryId,
                () -> submit("resolve-serial", groupId, object("deliveryId", deliveryId, "resolution", "skip"))));
        } else if (List.of("queued", "preparing", "running").contains(state)) block.addView(button(tr("停止", "Stop"), "discussionStop:" + deliveryId,
            () -> submit("stop", groupId, object("deliveryId", deliveryId))));
        }
    }
    private String blockedLabel(JSONObject delivery) {
        return switch (delivery.optString("blockedReason")) {
            case "serial-predecessor" -> tr("等待前一位成员", "Waiting for the previous member");
            case "workspace-busy" -> tr("等待共享工作区", "Waiting for the shared workspace");
            case "verifying" -> tr("正在检查连接", "Checking the connection");
            case "recovery-required" -> tr("正在检查中断的活动", "Checking interrupted activity");
            case "draining" -> tr("正在完成停止", "Finishing the stop");
            case "approval" -> tr("等待您的确认", "Waiting for your input");
            default -> "";
        };
    }
    private List<String> array(JSONArray value) {
        List<String> result = new ArrayList<>();
        for (int i = 0; value != null && i < value.length(); i++) result.add(value.optString(i));
        return result;
    }

    private static final class DiscussionRow {
        LinearLayout outer, block, wrapper, files, tools, actions;
        StreamingMarkdownView body;
        TextView text, note;
        View speaker;
        String identity = "", value = "", filesSignature = "", toolsSignature = "", actionsSignature = "";
        boolean user;
        long run;
    }
    private DiscussionRow row(String key, boolean user, String deliveryId) {
        DiscussionRow row = messageRows.get(key);
        if (row == null && !deliveryId.isEmpty()) row = messageRows.remove("delivery:" + deliveryId);
        if (row != null) { row.outer.setTag("discussionRow:" + key); messageRows.put(key, row); return row; }
        row = new DiscussionRow(); row.user = user; row.outer = column(); row.block = style.messageBlock(user);
        if (user) { row.text = text("", 16, style.ink); row.text.setTextIsSelectable(true); style.messageTypography(row.text); row.block.addView(row.text); }
        else {
            ScrollView target = scroll;
            row.body = new StreamingMarkdownView(this, markdown, new MarkdownScrollAnchor(target, () -> scroll == target && groupId != null)); row.block.addView(row.body);
        }
        row.note = text("", 13, style.muted); row.note.setVisibility(View.GONE); row.block.addView(row.note);
        row.actions = column(); row.actions.setVisibility(View.GONE); row.block.addView(row.actions);
        DiscussionRow owner = row; row.wrapper = style.messageWithFooter(row.block, user, () -> owner.value, 0, chinese); row.outer.addView(row.wrapper);
        row.files = column(); row.outer.addView(row.files); row.tools = column(); row.outer.addView(row.tools);
        row.outer.setTag("discussionRow:" + key); messageRows.put(key, row); return row;
    }
    private void updateRow(DiscussionRow row, String speakerId, String name, String value, boolean delivery) {
        String identity = speakerId + "\u0000" + name;
        if (!row.user && !identity.equals(row.identity)) {
            if (row.speaker != null) row.block.removeView(row.speaker);
            row.identity = identity; row.speaker = speaker(speakerId, name); row.block.addView(row.speaker, 0);
        }
        boolean first = row.body != null && row.body.source().isEmpty() && row.body.idle() && !row.body.hasStreamState();
        row.value = value;
        if (row.user) { if (!android.text.TextUtils.equals(row.text.getText(), value)) row.text.setText(value); }
        else {
            if (!delivery) { if (first) row.body.history(value); else row.body.update(value, true); }
            row.body.setVisibility(value.isEmpty() ? View.GONE : View.VISIBLE);
        }
        row.wrapper.findViewWithTag("messageFooter").setVisibility(!delivery && !value.isEmpty() ? View.VISIBLE : View.GONE);
        LinearLayout.LayoutParams spacing = (LinearLayout.LayoutParams) row.wrapper.getLayoutParams(); spacing.bottomMargin = delivery ? dp(18) : 0; row.wrapper.setLayoutParams(spacing);
        if (!delivery) {
            row.note.setVisibility(View.GONE); row.note.setTag(null); row.actions.setVisibility(View.GONE);
            row.actions.removeAllViews(); row.actionsSignature = "";
        }
        if (delivery && row.tools.getParent() != row.block) {
            row.outer.removeView(row.tools); row.block.addView(row.tools, row.block.indexOfChild(row.actions));
        } else if (!delivery && row.tools.getParent() != row.outer) { row.block.removeView(row.tools); row.outer.addView(row.tools); }
    }
    private void updateRowTools(DiscussionRow row, JSONObject delivery) {
        String signature = delivery == null ? "" : String.valueOf(delivery.optJSONArray("tools")) + delivery.optBoolean("toolsTruncated")
            + delivery.optString("status") + String.valueOf(group.optJSONArray("pendingApprovals"));
        if (signature.equals(row.toolsSignature)) return;
        row.toolsSignature = signature; row.tools.removeAllViews(); if (delivery != null) renderTools(row.tools, delivery);
    }
    private void disposeMessageRows() {
        for (DiscussionRow row : messageRows.values()) if (row.body != null) row.body.dispose(); messageRows.clear();
    }

    private void releasePageViews() {
        dismissMenus();
        viewHandler.removeCallbacksAndMessages(null); handler.removeCallbacks(saveDraftLater);
        clearHistoryScroll(); disposeMessageRows();
        if (workStatus != null) { workStatus.close(); workStatus = null; }
        if (dialog != null) { dialog.dismiss(); dialog = null; }
        if (approvalDialog != null) { approvalDialog.dismiss(); approvalDialog = null; }
        approvalKey = ""; composer = null; permissionButton = null; memberPanel = null;
        roster = null; membersButton = null; attachmentTray = null; attachmentStrip = null;
        olderMessages = null; historyNotice = null;
        root = null; content = null; scroll = null; toolbar = null; pendingBar = null;
        pageHeader = null; composerFade = null; statusContainer = null;
        title = null; status = null; headerConnection = null;
    }
    private List<JSONObject> liveMembers() {
        List<JSONObject> result = new ArrayList<>(); if (group != null) for (JSONObject p : rows(group.optJSONArray("participants"))) if (!p.optBoolean("removed")) result.add(p); return result;
    }
    private boolean memberBusy(String id) {
        for (JSONObject d : deliveries.values()) if (id.equals(d.optString("participantId")) && List.of("queued", "preparing", "running", "stopping").contains(d.optString("status"))) return true;
        JSONObject p = member(id); return p != null && (p.optBoolean("verifying") || p.optBoolean("removalPending"));
    }
    private void controls() {
        if (olderMessages != null) olderMessages.setEnabled(connected && !pageLoading && !history.limited());
        View moreGroups = content == null ? null : content.findViewWithTag("discussionMoreGroups");
        if (moreGroups != null) moreGroups.setEnabled(connected && !pageLoading);
        if (headerConnection != null) headerConnection.setText(connected ? tr("已连接", "Connected")
            : connectionBlocked || !EmbeddedNetwork.online() ? tr("离线", "Offline") : reconnecting ? tr("正在重连", "Reconnecting") : tr("正在连接", "Connecting"));
        if (workStatus != null) {
            if (connected) workStatus.reconnected();
            String value = !connected ? tr("等待同步会话…", "Waiting for conversation sync…")
                : hasPendingFor(groupId) ? tr("操作待确认…", "Awaiting action confirmation…") : RemoteWorkStatus.discussion(group, chinese);
            if (value.isEmpty()) value = attachmentReads.active(groupId) ? attachmentReads.label(groupId, chinese)
                : composer != null && selected.isEmpty() ? tr("未选择回答者：仅保存记录", "No respondents selected: saves a note") : tr("就绪", "Ready");
            workStatus.work(value);
        }
        if (toolbar != null) for (int i = 0; i < toolbar.getChildCount(); i++) toolbar.getChildAt(i).setEnabled(connected);
        if (composer != null) {
            boolean active = group != null && (group.optBoolean("active") || group.optBoolean("verifying"));
            composer.send.setEnabled(connected && !attachmentReads.active(groupId) && !hasPendingFor(groupId) && (composer.input.length() > 0 || !images.isEmpty() || !documents.isEmpty()));
            composer.stop.setVisibility(active ? View.VISIBLE : View.GONE); composer.stop.setEnabled(connected && active);
            composer.send.setVisibility(View.VISIBLE);
            composer.model.setText(mode.equals("serial") ? tr("依次回答", "Sequential replies")
                : mode.equals("debate") ? tr("交叉讨论", "Cross-discuss") : tr("并行回答", "Parallel replies"));
            composer.model.setContentDescription(tr("回答方式", "Reply mode")); composer.model.setEnabled(connected);
            if (permissionButton != null) permissionButton.level(
                group == null ? "ask" : group.optString("permissionMode"),
                rich && connected && group != null && !group.optBoolean("active"));
        }
        if (pendingBar != null) {
            pendingBar.removeAllViews();
            for (String id : keys(pending)) {
                if (!uncertain.contains(id)) continue;
                TextView check = button(tr("操作待确认 · 查询 / 重试", "Unconfirmed action · check / retry"), "discussionPending:" + id, () -> poll(id, true));
                check.setEnabled(!polling.contains(id)); pendingBar.addView(check);
            }
        }
    }
    private void chooseMode() {
        if (choiceDropdown != null) choiceDropdown.dismiss();
        choiceDropdown = new ChoiceDropdown(composer.model, tr("回答方式", "Reply mode"),
            new String[] { tr("并行回答", "Parallel replies"), tr("依次回答", "Sequential replies"), tr("交叉讨论", "Cross-discuss") },
            mode.equals("debate") ? 2 : mode.equals("serial") ? 1 : 0, false,
            index -> { mode = index == 2 ? "debate" : index == 1 ? "serial" : "parallel"; saveDraft(); controls(); });
        choiceDropdown.onDismiss(() -> choiceDropdown = null);
    }
    private void send() {
        if (scroll instanceof ChatScrollView) ((ChatScrollView) scroll).followOutput();
        if (composer == null || attachmentReads.active(groupId) || composer.input.getText().toString().trim().isEmpty() && images.isEmpty() && documents.isEmpty()) return;
        try {
            ChatAttachments.validate(this, images, documents, true);
            if (images.size() + documents.size() > 16) throw new IllegalArgumentException(tr("讨论最多 16 个附件。", "Up to 16 discussion attachments."));
            JSONObject parameters = object("text", composer.input.getText().toString(), "participantIds", new JSONArray(selected), "mode", mode);
            if (!images.isEmpty() || !documents.isEmpty()) {
                if (!rich) throw new IllegalStateException(tr("请更新并重启主机以使用讨论附件。", "Update and restart the host for discussion attachments."));
                parameters.put("attachments", ChatAttachments.remote(images, documents));
            }
            saveDraft(); submit("send", groupId, parameters);
        } catch (Exception error) { showError(LocalizedFailure.message(error, chinese)); }
    }
    private void renderTools(LinearLayout block, JSONObject delivery) {
        for (JSONObject tool : rows(delivery.optJSONArray("tools"))) {
            String state = switch (tool.optString("status")) {
                case "completed" -> tr("已完成", "Completed"); case "failed" -> tr("失败", "Failed");
                case "running" -> tr("执行中", "Running"); default -> tool.optString("status");
            };
            TextView label = button(tool.optString("name") + " · " + state, "discussionTool:" + tool.optString("id"), () -> {
                String note = tool.optBoolean("detailsTruncated") ? tr("内容较长，仅显示部分详情；完整记录可在电脑查看。\n\n", "Showing part of a long result. Full details are available on the computer.\n\n") : "";
                TextView details = text(note + tool.optString("inputText") + "\n\n" + tool.optString("output"), 13, style.ink); details.setTypeface(Typeface.MONOSPACE); details.setTextIsSelectable(true);
                ScrollView scroll = ScrollViews.plain(this); scroll.addView(details);
                dialog = new CamelliaDialog.Builder(this).setTitle(tool.optString("name")).setView(scroll).setPositiveButton(tr("关闭", "Close"), null).show();
            }); label.setGravity(Gravity.START | Gravity.CENTER_VERTICAL); block.addView(label);
        }
        if (delivery.optBoolean("toolsTruncated")) block.addView(text(tr("仅显示最近的工具记录。", "Showing the latest tool entries."), 12, style.muted));
        for (JSONObject request : rows(group.optJSONArray("pendingApprovals"))) if (request.optString("deliveryId").equals(delivery.optString("id"))) {
            block.addView(button(tr("处理审批 / 问题", "Review request"), "discussionApproval:" + request.optString("requestId"), () -> review(request)));
        }
        if (delivery.optString("status").equals("completed") && rows(delivery.optJSONArray("tools")).size() > 0)
            block.addView(button(tr("查看产物", "Files"), "discussionArtifacts:" + delivery.optString("id"), this::showFiles));
    }
    private String approvalToken(JSONObject request) {
        return groupId + ":" + instance + ":" + request.optString("deliveryId") + ":" + request.optString("runId") + ":" + request.optString("fingerprint");
    }
    private void notifyApprovalRequests() {
        if (!foreground || !connected || groupId == null || group == null) return;
        String scope = new JSONArray().put(address).put(credentials.optString("deviceId"))
            .put(instance).put("discussion").put(groupId).toString();
        MobileHaptics.pendingRequests(this, content, scope, group.optJSONArray("pendingApprovals"));
    }
    private void review(JSONObject request) {
        if (!rich || !request.optBoolean("responseSupported")) { showError(tr("请更新主机，或在电脑查看此请求。", "Update the host or review this request on the computer.")); return; }
        String target = groupId, server = instance; JSONObject p = member(request.optString("participantId")); approvalKey = approvalToken(request);
        if (approvalDialog != null) approvalDialog.dismiss();
        approvalDialog = RemoteApprovalDialog.show(this, request, p == null ? "Agent" : p.optString("name"), (allow, input, optionId) -> {
            if (!connected || pending.length() > 0 || !target.equals(groupId) || !server.equals(instance)) return false;
            JSONObject parameters = object("deliveryId", request.optString("deliveryId"), "runId", request.opt("runId"), "approvalId", request.optString("requestId"), "fingerprint", request.optString("fingerprint"), "allow", allow);
            if (input != null) parameters.put("input", input); if (optionId != null) parameters.put("optionId", optionId);
            submit("permission-response", target, parameters); return pending.length() > 0;
        });
    }
    private void showFiles() { if (rich && groupId != null) downloads.showDiscussion(address, credentials.optString("token"), groupId); }
    private void renderAttachments() {
        composerAttachments.replace(images, documents);
        if (attachmentTray == null) return;
        attachmentStrip.setVisibility(images.isEmpty() && documents.isEmpty() ? View.GONE : View.VISIBLE);
        ChatImageTray.fill(this, attachmentTray, images, chinese, index -> { if (pending.length() == 0) { images.remove(index); renderAttachments(); saveDraft(); controls(); } });
        ChatDocumentTray.append(this, attachmentTray, documents, chinese, index -> { if (pending.length() == 0) { documents.remove(index); renderAttachments(); saveDraft(); controls(); } });
    }

    private void storeEncodedAttachments(String target, List<String> nextImages, List<JSONObject> nextDocuments,
                                         AttachmentMaintenance.Lease imported) {
        if (target == null) {
            ChatAttachments.discard(this, nextImages, nextDocuments);
            imported.close();
            return;
        }
        try {
            JSONObject current = drafts.optJSONObject(target);
            if (current == null) current = new JSONObject();
            List<String> allImages = new ArrayList<>(); List<JSONObject> allDocuments = new ArrayList<>();
            ChatAttachments.restore(current, allImages, allDocuments);
            allImages.addAll(nextImages); allDocuments.addAll(nextDocuments);
            if (allImages.size() + allDocuments.size() > 16) throw new IllegalArgumentException(tr("最多 16 个附件", "Up to 16 attachments"));
            current.put("attachments", ChatAttachments.remote(allImages, allDocuments));
            drafts.put(target, current);
            persist();
        } catch (Exception error) {
            ChatAttachments.discard(this, nextImages, nextDocuments);
            handler.post(() -> { if (foreground && !isDestroyed()) showError(LocalizedFailure.message(error, chinese)); });
            imported.close();
            return;
        }
        handler.post(() -> {
            imported.close();
            if (!isDestroyed() && java.util.Objects.equals(target, groupId)) {
                // This save writes the draft restored when the group reopens;
                // finish only after that write so a reopen sees both the
                // attachments and a ready composer.
                attachmentReads.finish(target);
                images.addAll(nextImages); documents.addAll(nextDocuments); renderAttachments(); saveDraft(); controls();
            } else {
                attachmentReads.finish(target);
            }
        });
    }

    private void attachPastedText(CharSequence text) {
        if (!connected || groupId == null || attachmentReads.active(groupId) || pending.length() > 0
                || images.size() + documents.size() >= 16) {
            showError(images.size() + documents.size() >= 16
                ? tr("讨论最多 16 个附件。", "Up to 16 discussion attachments.")
                : tr("请等待当前操作完成。", "Wait for the current operation to finish."));
            return;
        }
        if (!rich) {
            showError(tr("请更新并重启主机以使用讨论附件。", "Update and restart the host for discussion attachments."));
            return;
        }
        String target = groupId;
        new Thread(() -> {
            AttachmentMaintenance.Lease imported = AttachmentMaintenance.protect(this);
            try {
                JSONObject document;
                try (AttachmentMaintenance.Import scope = imported.captureImports()) {
                    document = LongPaste.attach(this, text);
                }
                JSONObject attached = document;
                runOnUiThread(() -> {
                    try {
                        if (!java.util.Objects.equals(target, groupId) || !rich) {
                            ChatAttachments.discard(this, List.of(), List.of(attached));
                            return;
                        }
                        documents.add(attached);
                        renderAttachments(); saveDraft(); controls();
                        workStatus.notice(LongPaste.notice(text.length(), chinese));
                    } finally { imported.close(); }
                });
            } catch (Exception error) {
                imported.close();
                runOnUiThread(() -> showError(ErrorDetails.withSummary(chinese,
                    tr("无法保存粘贴的文本。", "Could not save the pasted text."), error)));
            }
        }, "camellia-paste-text").start();
    }

    private void attachmentMenu() {
        if (groupId == null) return;
        AttachSheet sheet = new AttachSheet(this); LinearLayout panel = sheet.panel();
        boolean ready = rich && connected && !attachmentReads.active(groupId) && pending.length() == 0 && images.size() + documents.size() < 16;
        dialog = new CamelliaDialog.Builder(this).setView(panel).create();
        sheet.header(panel, "plus", tr("添加内容", "Add"), tr("关闭", "Close"), () -> dialog.dismiss());
        sheet.sectionLabel(panel, tr("从手机添加", "From this phone"));
        sheet.tiles(panel, List.of(new AttachSheet.Tile("camera", tr("拍照", "Camera"), "discussionCamera", ready, () -> pickAttachment(3)),
            new AttachSheet.Tile("image", tr("照片", "Photos"), "discussionPhotos", ready, () -> pickAttachment(1)),
            new AttachSheet.Tile("file", tr("文件", "Files"), "discussionDocuments", ready, () -> pickAttachment(2))));
        sheet.note(panel, tr("最多 16 个附件 · 图片 4 MiB/张 · 文档 10 MiB/个 · 合计 32 MiB", "16 attachments · 4 MiB/image · 10 MiB/document · 32 MiB total"));
        LinearLayout options = sheet.group(panel, "");
        sheet.row(options, "folder", tr("查看产物", "Files"), "", "", "discussionFiles", rich && connected, () -> { dialog.dismiss(); showFiles(); });
        if (!rich) sheet.note(panel, tr("请更新并重启电脑端以启用附件和审批。", "Update and restart the host for attachments and approvals."));
        dialog.show();
    }

    private void showPermissionMenu() {
        if (group == null || groupId == null || !rich || !connected || group.optBoolean("active")) return;
        dismissMenus(); String target = groupId;
        permissionPopup = new RemoteSettingsPopup(this, chinese, style.background, style.ink, style.muted, style.accent,
            object("permissionMode", group.optString("permissionMode", "ask")), (key, value) -> {
                if (target.equals(groupId) && group != null && connected && !group.optBoolean("active"))
                    submit("set-permission", target, object("permissionMode", value));
            });
        permissionPopup.show(permissionButton, true);
    }
    private void pickAttachment(int kind) {
        dialog.dismiss(); pickerGroup = groupId;
        try {
            if (kind == 1) { PhotoPicker.open(this, 811, 16 - images.size() - documents.size()); return; }
            android.content.Intent intent;
            if (kind == 3) {
                java.io.File directory = new java.io.File(getCacheDir(), "camera"); if (!directory.exists() && !directory.mkdirs()) throw new java.io.IOException("Camera directory unavailable");
                cameraFile = java.io.File.createTempFile("discussion-", ".jpg", directory);
                intent = new android.content.Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE).putExtra(android.provider.MediaStore.EXTRA_OUTPUT, CameraFileProvider.uri(this, cameraFile))
                    .addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION | android.content.Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            } else intent = new android.content.Intent(android.content.Intent.ACTION_GET_CONTENT).setType("*/*")
                .addCategory(android.content.Intent.CATEGORY_OPENABLE).putExtra(android.content.Intent.EXTRA_ALLOW_MULTIPLE, true);
            startActivityForResult(intent, 810 + kind);
        } catch (Exception error) { showError(LocalizedFailure.message(error, chinese)); }
    }
    @Override protected void onActivityResult(int request, int result, android.content.Intent data) {
        super.onActivityResult(request, result, data);
        if (request == ArtifactDownloads.SAVE_REQUEST) { downloads.result(result, data, address, credentials.optString("token")); return; }
        if (request < 811 || request > 813) return;
        List<android.net.Uri> uris = new ArrayList<>(); final java.io.File photo = cameraFile;
        if (result == RESULT_OK) {
            if (request == 813 && photo != null) uris.add(CameraFileProvider.uri(this, photo));
            else if (data != null && data.getClipData() != null) for (int i = 0; i < data.getClipData().getItemCount(); i++) uris.add(data.getClipData().getItemAt(i).getUri());
            else if (data != null && data.getData() != null) uris.add(data.getData());
        }
        if (uris.isEmpty()) { if (request == 813 && photo != null) photo.delete(); return; }
        String target = pickerGroup;
        attachmentReads.begin(target, uris.size());
        controls();
        attachmentWorker.execute(() -> {
            List<String> nextImages = new ArrayList<>(); List<JSONObject> nextDocuments = new ArrayList<>();
            AttachmentMaintenance.Lease imported = AttachmentMaintenance.protect(this);
            try (AttachmentMaintenance.Import scope = imported.captureImports()) {
                if (uris.size() > 16) throw new IllegalArgumentException(tr("最多 16 个附件", "Up to 16 attachments"));
                List<Object> importedItems = AttachmentImporter.read(imported, uris.size(), ATTACHMENT_TIMEOUT_MS, index -> {
                    android.net.Uri uri = uris.get(index);
                    String type = getContentResolver().getType(uri);
                    if (request != 812 || type != null && type.startsWith("image/")) return ChatImage.encode(this, uri, ChatAttachments.IMAGE_MAX_SIDE, ChatAttachments.IMAGE_MAX_BYTES);
                    return ChatDocument.read(this, uri, false);
                }, (completed, total) -> handler.post(() -> {
                    attachmentReads.progress(target, completed, total);
                    if (java.util.Objects.equals(target, groupId)) controls();
                }));
                for (Object item : importedItems) {
                    if (item instanceof JSONObject) nextDocuments.add((JSONObject) item);
                    else nextImages.add((String) item);
                }
                runOnUiThread(() -> {
                    boolean saved = false;
                    try {
                        if (isDestroyed()) { ChatAttachments.discard(this, nextImages, nextDocuments); imported.close(); return; }
                        if (!java.util.Objects.equals(target, groupId)) {
                            storeEncodedAttachments(target, nextImages, nextDocuments, imported);
                            return;
                        }
                        List<String> allImages = new ArrayList<>(images); allImages.addAll(nextImages); List<JSONObject> allDocuments = new ArrayList<>(documents); allDocuments.addAll(nextDocuments);
                        if (allImages.size() + allDocuments.size() > 16) throw new IllegalArgumentException(tr("最多 16 个附件", "Up to 16 attachments"));
                        ChatAttachments.validate(this, allImages, allDocuments, true);
                        images.addAll(nextImages); documents.addAll(nextDocuments);
                        // Keep the read state active until this batch has been
                        // saved into the group draft that reopening restores.
                        if (!persist()) throw new java.io.IOException("Could not save the attachment draft");
                        saved = true;
                        renderAttachments();
                    } catch (Exception error) { attachmentReads.fail(target); ChatAttachments.discard(this, nextImages, nextDocuments); showError(LocalizedFailure.message(error, chinese)); imported.close(); }
                    finally { if (saved) attachmentReads.finish(target); controls(); }
                });
            } catch (Exception error) {
                ChatAttachments.discard(this, nextImages, nextDocuments); imported.close();
                String message = LocalizedFailure.message(error, chinese);
                runOnUiThread(() -> { attachmentReads.fail(target);
                    if (!isDestroyed()) { showError(message); controls(); } });
            }
            finally { if (request == 813 && photo != null) photo.delete(); }
        });
    }
    private void pageMenu() {
        dismissMenus(); boolean current = group != null;
        String[] labels = current
            ? new String[]{tr("普通会话", "Regular conversations"), tr("讨论群列表", "Discussions"), tr("刷新", "Refresh"), tr("管理当前群", "Manage discussion")}
            : new String[]{tr("普通会话", "Regular conversations"), tr("讨论群列表", "Discussions"), tr("刷新", "Refresh")};
        String[] icons = current ? new String[]{"back", "sessions", "refresh", "settings"} : new String[]{"back", "sessions", "refresh"};
        Runnable[] actions = current ? new Runnable[]{this::finish, () -> openGroup(null), this::connect, () -> { if (group != null) groupMenu(group); }}
            : new Runnable[]{this::finish, () -> openGroup(null), this::connect};
        actionMenu = new ConversationMenu(root.findViewWithTag("discussionPageMenu"), style, labels, icons, actions);
    }
    private void createGroup() { editTitle(null); }
    private void editTitle(JSONObject target) {
        EditorInput input = new EditorInput(this); input.setTag("discussionNameInput");
        input.setText(target == null ? "" : target.optString("title")); input.setHint(tr("讨论群名称", "Discussion name"));
        input.setTextColor(style.ink); input.setHintTextColor(style.muted); input.setTextSize(16); input.setSingleLine(true);
        input.setInputType(android.text.InputType.TYPE_CLASS_TEXT);
        input.setFilters(new InputFilter[] { new InputFilter.LengthFilter(120) }); input.setMinHeight(dp(52));
        input.setPadding(dp(14), dp(12), dp(14), dp(12)); input.setBackground(settingsStyle.fieldBackground(settingsStyle.fieldBorder));
        input.setContentDescription(tr("讨论群名称", "Discussion name"));
        dialog = new CamelliaDialog.Builder(this).setTitle(target == null ? tr("新建讨论群", "New discussion") : tr("重命名", "Rename")).setView(new SettingsField(input))
            .setPositiveButton(tr("保存", "Save"), (d, w) -> submit(target == null ? "create" : "rename", target == null ? null : target.optString("id"), object("title", input.getText().toString())))
            .setNegativeButton(tr("取消", "Cancel"), (d, w) -> { if (target == null && groupId == null && getIntent().getBooleanExtra("fromNavigation", false)) finish(); }).show();
        input.beginEditing();
    }
    private void groupMenu(JSONObject target) {
        dismissMenus();
        View anchor = root.findViewWithTag("discussionActions:" + target.optString("id"));
        if (anchor == null) anchor = root.findViewWithTag("discussionPageMenu");
        actionMenu = new ConversationMenu(anchor, style, new String[]{tr("重命名", "Rename"),
            target.optBoolean("pinned") ? tr("取消置顶", "Unpin") : tr("置顶", "Pin"), tr("删除讨论群", "Delete discussion")},
            new String[]{"edit", "pin", "delete"}, new Runnable[]{() -> editTitle(target),
                () -> submit("pin", target.optString("id"), object("pinned", !target.optBoolean("pinned"))),
                () -> { dialog = new CamelliaDialog.Builder(this).setTitle(tr("删除讨论群？", "Delete discussion?"))
                    .setMessage(tr("将删除这个群的记录和附件。请先停止正在进行的回复。", "This deletes the group's history and attachments. Stop active replies first."))
                    .setPositiveButton(tr("删除", "Delete"), (x, y) -> submit("delete", target.optString("id"), new JSONObject())).setNegativeButton(tr("取消", "Cancel"), null).show();
                }});
    }
    private void showMembers() {
        if (group == null) return;
        memberPanel = column(); renderMembers();
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("群成员", "Members")).setView(memberPanel).setNegativeButton(tr("关闭", "Close"), null).show();
        dialog.setOnDismissListener(d -> memberPanel = null);
    }
    private void renderMembers() {
        if (memberPanel == null) return;
        memberPanel.removeAllViews();
        TextView note = text(tr("一个主题，最多四位成员。", "One topic, up to four members."), Palette.TEXT_NOTE, style.muted);
        note.setLineSpacing(dp(3), 1);
        LinearLayout.LayoutParams noteParams = new LinearLayout.LayoutParams(-1, -2); noteParams.bottomMargin = dp(12);
        memberPanel.addView(note, noteParams);
        for (JSONObject participant : liveMembers()) memberPanel.addView(memberCard(participant));
        if (liveMembers().size() < 4) {
            TextView add = new TextView(this);
            add.setText("+  " + tr("添加成员", "Add member")); add.setTag("discussionAddMember");
            add.setTextSize(Palette.TEXT_BODY); add.setTextColor(style.accent);
            add.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL)); add.setGravity(Gravity.CENTER);
            add.setMinHeight(dp(48)); add.setSingleLine(true); add.setFocusable(true); add.setPadding(dp(12), 0, dp(12), 0);
            GradientDrawable fill = settingsStyle.round(Color.argb(18, Color.red(style.accent), Color.green(style.accent), Color.blue(style.accent)),
                Palette.RADIUS_SETTINGS_CONTROL);
            add.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), fill,
                settingsStyle.round(Color.WHITE, Palette.RADIUS_SETTINGS_CONTROL)));
            add.setAccessibilityDelegate(buttonAccessibility());
            add.setOnClickListener(view -> { if (dialog != null) dialog.dismiss(); loadCatalog(); });
            LinearLayout.LayoutParams addParams = new LinearLayout.LayoutParams(-1, dp(48)); addParams.topMargin = dp(2);
            memberPanel.addView(add, addParams);
        }
    }
    private String usageText(int value) {
        if (value < 1000) return Integer.toString(value);
        return value < 1000000 ? String.format(java.util.Locale.US, "%.1fK", value / 1000d).replace(".0K", "K")
            : String.format(java.util.Locale.US, "%.1fM", value / 1000000d).replace(".0M", "M");
    }
    private LinearLayout memberCard(JSONObject participant) {
        String id = participant.optString("id"), name = participant.optString("name");
        LinearLayout card = column(); card.setTag("discussionMemberCard:" + id);
        card.setPadding(dp(14), dp(12), dp(14), dp(12)); card.setBackground(settingsStyle.cardBackground());
        card.setClipToOutline(true); SurfaceElevation.apply(card, 1);
        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(-1, -2); cardParams.bottomMargin = dp(10); card.setLayoutParams(cardParams);

        LinearLayout header = new LinearLayout(this); header.setOrientation(LinearLayout.HORIZONTAL); header.setGravity(Gravity.CENTER_VERTICAL);
        header.setMinimumHeight(dp(48)); header.setTag("discussionSpeaker:" + id); header.setFocusable(true);
        header.setContentDescription(tr("编辑成员身份：", "Edit member identity: ") + name);
        header.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), null,
            settingsStyle.round(Color.WHITE, Palette.RADIUS_SETTINGS_CONTROL)));
        header.setOnClickListener(view -> { JSONObject current = member(id); if (current != null && !current.optBoolean("removed")) editIdentity(current); });
        header.addView(new AgentBadge(this, participant.optString("engine"), 36), new LinearLayout.LayoutParams(dp(36), dp(36)));
        LinearLayout labels = column(); labels.setPadding(dp(10), 0, dp(8), 0);
        TextView nameView = text(name, Palette.TEXT_ROW, style.ink); nameView.setTag("discussionMemberName:" + id);
        nameView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        nameView.setMaxLines(2); nameView.setEllipsize(TextUtils.TruncateAt.END); labels.addView(nameView);
        TextView metadata = text(RemoteEngines.label(participant.optString("engine")) + " · " + participant.optString("connection")
            + " · " + participant.optString("model"), Palette.TEXT_SMALL, style.muted);
        metadata.setSingleLine(true); metadata.setEllipsize(TextUtils.TruncateAt.END); labels.addView(metadata);
        header.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        ImageView edit = new ImageView(this); edit.setImageDrawable(new LineIcon("edit", style.faint));
        edit.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        header.addView(edit, new LinearLayout.LayoutParams(dp(18), dp(18)));
        card.addView(header, new LinearLayout.LayoutParams(-1, -2));

        JSONObject capability = participant.optJSONObject("capability");
        boolean verifying = participant.optBoolean("verifying");
        boolean available = capability != null && capability.optBoolean("available");
        String state = verifying ? tr("正在验证连接…", "Verifying connection…") : available ? tr("连接可用", "Connection ready")
            : participant.optString("verificationError", capability == null ? tr("连接待验证", "Connection unverified")
            : capability.optString("detail", tr("连接待验证", "Connection unverified")));
        LinearLayout statusRow = new LinearLayout(this); statusRow.setGravity(Gravity.CENTER_VERTICAL);
        View dot = new View(this); GradientDrawable dotShape = new GradientDrawable(); dotShape.setShape(GradientDrawable.OVAL);
        dotShape.setColor(available && !verifying ? settingsStyle.palette().success : style.accent); dot.setBackground(dotShape);
        dot.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams dotParams = new LinearLayout.LayoutParams(dp(7), dp(7)); dotParams.setMarginEnd(dp(8));
        statusRow.addView(dot, dotParams);
        TextView status = text(state, Palette.TEXT_NOTE, available && !verifying ? style.muted : style.accent);
        status.setTag("discussionMemberStatus:" + id); status.setMaxLines(3); status.setEllipsize(TextUtils.TruncateAt.END);
        status.setLineSpacing(dp(2), 1); status.setContentDescription(state);
        statusRow.addView(status, new LinearLayout.LayoutParams(0, -2, 1));
        LinearLayout.LayoutParams statusParams = new LinearLayout.LayoutParams(-1, -2); statusParams.topMargin = dp(8);
        card.addView(statusRow, statusParams);
        JSONObject usage = participant.optJSONObject("usage");
        if (usage != null && usage.optInt("total") > 0) {
            String text = usageText(usage.optInt("total")) + " tok";
            if (usage.optInt("contextWindow") > 0)
                text += " · " + Math.min(100, Math.round(usage.optInt("contextUsed") * 100f / usage.optInt("contextWindow"))) + "% ctx";
            if (usage.optDouble("speed") > 0)
                text += " · " + (usage.optDouble("speed") >= 100 ? String.format(java.util.Locale.US, "%.0f", usage.optDouble("speed"))
                    : String.format(java.util.Locale.US, "%.1f", usage.optDouble("speed"))) + " tok/s";
            TextView usageView = text(text, Palette.TEXT_SMALL, style.muted);
            usageView.setTag("discussionMemberUsage:" + id);
            card.addView(usageView, new LinearLayout.LayoutParams(-1, -2));
        }

        String identity = participant.optString("identityPrompt").trim();
        if (!identity.isEmpty()) {
            TextView identityView = text(tr("身份 · ", "Identity · ") + identity, Palette.TEXT_SMALL, style.muted);
            identityView.setMaxLines(2); identityView.setEllipsize(TextUtils.TruncateAt.END);
            identityView.setLineSpacing(dp(2), 1); identityView.setContentDescription(tr("成员身份：", "Member identity: ") + identity);
            LinearLayout.LayoutParams identityParams = new LinearLayout.LayoutParams(-1, -2); identityParams.topMargin = dp(8);
            card.addView(identityView, identityParams);
        }

        LinearLayout actions = new LinearLayout(this); actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setTag("discussionMemberActions:" + id); actions.setClipToOutline(true);
        actions.setBackground(settingsStyle.round(settingsStyle.field, Palette.RADIUS_SETTINGS_CONTROL));
        String verifyLabel = verifying ? tr("取消验证", "Cancel") : tr("验证连接", "Verify");
        TextView verify = memberAction(verifyLabel, "discussionVerify:" + id, style.accent,
            () -> submit(verifying ? "cancel-member-verification" : "verify-member", groupId, object("participantId", id)));
        verify.setContentDescription((verifying ? tr("取消验证成员：", "Cancel verification for ") : tr("验证成员连接：", "Verify connection for ")) + name);
        actions.addView(verify, new LinearLayout.LayoutParams(0, dp(48), 1));
        View divider = new View(this); divider.setBackgroundColor(settingsStyle.divider);
        LinearLayout.LayoutParams dividerParams = new LinearLayout.LayoutParams(dp(1), dp(24)); dividerParams.gravity = Gravity.CENTER_VERTICAL;
        actions.addView(divider, dividerParams);
        TextView remove = memberAction(tr("移除", "Remove"), "discussionRemove:" + id, settingsStyle.error,
            () -> submit("remove-member", groupId, object("participantId", id)));
        remove.setContentDescription(tr("移除成员：", "Remove member: ") + name);
        actions.addView(remove, new LinearLayout.LayoutParams(0, dp(48), 1));
        LinearLayout.LayoutParams actionParams = new LinearLayout.LayoutParams(-1, dp(48)); actionParams.topMargin = dp(12);
        card.addView(actions, actionParams);
        return card;
    }
    private TextView memberAction(String label, String tag, int activeColor, Runnable action) {
        TextView button = new TextView(this); button.setText(label); button.setTag(tag);
        button.setTextSize(Palette.TEXT_BODY); button.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        button.setTextColor(new ColorStateList(new int[][]{{-android.R.attr.state_enabled}, {}}, new int[]{style.faint, activeColor}));
        button.setGravity(Gravity.CENTER); button.setSingleLine(true); button.setEllipsize(TextUtils.TruncateAt.END);
        button.setMinHeight(dp(48)); button.setPadding(dp(8), 0, dp(8), 0); button.setFocusable(true);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), null,
            settingsStyle.round(Color.WHITE, 0)));
        button.setAccessibilityDelegate(buttonAccessibility());
        button.setOnClickListener(view -> action.run());
        return button;
    }
    private View.AccessibilityDelegate buttonAccessibility() {
        return new View.AccessibilityDelegate() {
            @Override public void onInitializeAccessibilityNodeInfo(View host, android.view.accessibility.AccessibilityNodeInfo info) {
                super.onInitializeAccessibilityNodeInfo(host, info); info.setClassName("android.widget.Button");
            }
        };
    }
    private void editIdentity(JSONObject participant) {
        if (memberBusy(participant.optString("id"))) { showError(tr("请等待该成员回复或验证完成，也可以先停止。", "Wait for this member to finish replying or verifying, or stop it first.")); return; }
        if (dialog != null) dialog.dismiss();
        EditText identity = field(tr("身份 prompt（可选）", "Identity prompt (optional)"), participant.optString("identityPrompt"), 4096, true, "discussionIdentityInput");
        dialog = new CamelliaDialog.Builder(this).setTitle(participant.optString("name")).setMessage(tr("例如：你是一位科学家。留空使用默认身份，从下一次回复生效。", "For example: You are a scientist. Leave blank for the default identity. Applies to the next reply."))
            .setView(identity).setPositiveButton(tr("保存", "Save"), (d, w) -> submit("set-identity", groupId, object("participantId", participant.optString("id"), "identityPrompt", identity.getText().toString())))
            .setNegativeButton(tr("取消", "Cancel"), null).show();
    }
    private void loadCatalog() {
        if (!connected || api == null) return;
        int ticket = generation; RemoteApi client = api;
        workStatus.notice(tr("正在读取主机模型…", "Loading host models…"));
        reads.execute(() -> { try { JSONObject result = client.json("/v1/discussions/catalog", credentials.optString("token"), null); deliver(ticket, () -> chooseHarness(rows(result.optJSONArray("bindings")))); }
            catch (Exception error) { deliver(ticket, () -> showError(RemoteApi.failureMessage(error, chinese))); } });
    }
    private void chooseHarness(List<JSONObject> bindings) {
        String[] engines = { "claude", "codex", "dsh", "kimi", "antigravity", "grok" };
        String[] labels = { "Claude Code", "Codex CLI", "DeepSeek Harness", "Kimi Code", "Antigravity", "Grok Build" };
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("选择 Harness", "Choose harness")).setItems(labels, (d, index) -> {
            List<JSONObject> filtered = new ArrayList<>(); for (JSONObject row : bindings) if (row.optJSONObject("binding").optString("engine").equals(engines[index])) filtered.add(row);
            if (filtered.isEmpty()) { showError(tr("这个 Harness 尚无已配置的模型，请先在主机上配置。", "This harness has no configured models. Configure them on the host first.")); return; }
            chooseConnection(filtered);
        }).show();
    }
    private void chooseConnection(List<JSONObject> bindings) {
        LinkedHashSet<String> connections = new LinkedHashSet<>(); for (JSONObject row : bindings) connections.add(row.optJSONObject("binding").optString("connection"));
        List<String> modes = new ArrayList<>(connections);
        if (modes.size() == 1) { chooseBinding(bindings); return; }
        String[] labels = modes.stream().map(value -> value.equals("subscription") ? tr("订阅", "Subscription") : "API").toArray(String[]::new);
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("连接方式", "Connection")).setItems(labels, (d, index) -> {
            List<JSONObject> filtered = new ArrayList<>(); for (JSONObject row : bindings) if (row.optJSONObject("binding").optString("connection").equals(modes.get(index))) filtered.add(row); chooseBinding(filtered);
        }).show();
    }
    private void chooseBinding(List<JSONObject> bindings) {
        String[] labels = bindings.stream().map(row -> row.optString("label") + (row.optString("providerLabel").isEmpty() ? "" : " · " + row.optString("providerLabel"))
            + (row.optJSONObject("binding").optString("connection").equals("subscription") && !row.optString("accountLabel").isEmpty() ? " · " + row.optString("accountLabel") : "")).toArray(String[]::new);
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("选择模型", "Choose model")).setItems(labels, (d, index) -> addMember(bindings.get(index))).show();
    }
    private void addMember(JSONObject binding) {
        JSONObject capability = binding.optJSONObject("capability");
        if (capability != null && capability.has("supported") && !capability.optBoolean("supported")) { showError(capability.optString("detail")); return; }
        LinearLayout form = column();
        EditText name = field(tr("成员昵称", "Member name"), binding.optString("label"), 80, false, "discussionMemberName");
        EditText identity = field(tr("身份 prompt（可选）", "Identity prompt (optional)"), "", 4096, true, "discussionIdentityInput");
        form.addView(name); TextView note = text(tr("例如：你是一位科学家。也可以留空。", "For example: You are a scientist. You can leave this blank."), 13, style.muted);
        note.setPadding(0, dp(14), 0, dp(8)); form.addView(note); form.addView(identity);
        form.addView(text(tr("添加后自动验证连接，会消耗少量模型用量。", "The connection is checked automatically after adding and uses a small amount of model usage."), 12, style.muted));
        dialog = new CamelliaDialog.Builder(this).setTitle(tr("添加成员", "Add member")).setView(form)
            .setPositiveButton(tr("添加", "Add"), (d, w) -> submit("add-member", groupId, object("bindingId", binding.optString("id"), "name", name.getText().toString(), "identityPrompt", identity.getText().toString())))
            .setNegativeButton(tr("取消", "Cancel"), null).show();
    }

    private void submit(String action, String id, JSONObject parameters) {
        if (!stateReady || !connected || api == null || (!action.equals("stop") && !action.equals("cancel-member-verification") && hasPendingFor(id))) return;
        String requestId = UUID.randomUUID().toString();
        JSONObject command = object("requestId", requestId, "instanceId", instance, "action", action, "parameters", parameters);
        try {
            if (id != null) command.put("id", id); pending.put(requestId, command);
            if (!persist()) { pending.remove(requestId); controls(); return; }
        }
        catch (Exception error) { showError(LocalizedFailure.message(error, chinese)); return; }
        sendCommand(requestId);
    }
    private void sendCommand(String requestId) {
        JSONObject command = pending.optJSONObject(requestId); if (command == null || api == null) return;
        lastError = ""; workStatus.clear();
        int ticket = generation; RemoteApi client = api; polling.add(requestId); controls();
        reads.execute(() -> {
            try { JSONObject result = client.json("/v1/discussions/commands", credentials.optString("token"), command); deliver(ticket, () -> receipt(command, result)); }
            catch (Exception error) { deliver(ticket, () -> {
                polling.remove(requestId); uncertain.add(requestId);
                if (error instanceof RemoteApi.Failure && List.of(400, 403, 409, 413).contains(((RemoteApi.Failure) error).status)) { pending.remove(requestId); persist(); }
                else schedulePoll(requestId, error instanceof RemoteApi.Failure && ((RemoteApi.Failure) error).status == 429 ? 60_000 : 2000);
                showError(RemoteApi.failureMessage(error, chinese)); controls();
            }); }
        });
    }
    private void poll(String requestId, boolean offerRetry) {
        JSONObject command = pending.optJSONObject(requestId); if (command == null || polling.contains(requestId)) return;
        if (offerRetry && uncertain.contains(requestId)) {
            dialog = new CamelliaDialog.Builder(this).setTitle(tr("核对未确认操作", "Check unconfirmed action"))
                .setMessage(tr("操作可能已经执行。解除待确认仅清除手机记录，不会取消电脑操作。", "The action may have executed. Resolving clears only the phone's pending record; it does not cancel desktop work."))
                .setPositiveButton(missingReceipts.contains(requestId) ? tr("重试原请求", "Retry original request") : tr("继续查询", "Check again"),
                    (d, w) -> { if (missingReceipts.contains(requestId)) sendCommand(requestId); else poll(requestId, false); })
                .setNeutralButton(tr("已核对，解除待确认", "Checked; resolve"), (d, w) -> { pending.remove(requestId); uncertain.remove(requestId); persist(); controls(); })
                .setNegativeButton(tr("暂不处理", "Later"), null).show(); return;
        }
        if (api == null || !connected) return;
        int ticket = generation; RemoteApi client = api; polling.add(requestId); controls();
        reads.execute(() -> {
            try { JSONObject result = client.json("/v1/discussions/commands/" + requestId, credentials.optString("token"), null); deliver(ticket, () -> receipt(command, result)); }
            catch (Exception error) { deliver(ticket, () -> {
                polling.remove(requestId);
                uncertain.add(requestId);
                if (error instanceof RemoteApi.Failure && ((RemoteApi.Failure) error).status == 404) {
                    missingReceipts.add(requestId);
                    uncertain.add(requestId);
                    showError(tr("主机未找到这次操作的回执。可以重试原操作，不会创建新的请求。", "No receipt was found. You can retry the original operation with the same request ID."));
                    if (offerRetry) dialog = new CamelliaDialog.Builder(this).setTitle(tr("重试未确认的操作？", "Retry the unconfirmed operation?"))
                        .setMessage(lastError).setPositiveButton(tr("重试", "Retry"), (d, w) -> sendCommand(requestId))
                        .setNegativeButton(tr("暂不处理", "Later"), null).setNeutralButton(tr("已核对，解除待确认", "Checked; resolve"), (d, w) -> { pending.remove(requestId); persist(); controls(); }).show();
                } else {
                    showError(RemoteApi.failureMessage(error, chinese));
                    int code = error instanceof RemoteApi.Failure ? ((RemoteApi.Failure) error).status : 0;
                    if (code == 0 || code == 429 || code >= 500) {
                        int attempt = pollAttempts.getOrDefault(requestId, 0); pollAttempts.put(requestId, Math.min(5, attempt + 1));
                        schedulePoll(requestId, code == 429 ? 60_000 : Math.min(30_000, 2000L << attempt));
                    }
                }
                controls();
            }); }
        });
    }
    private boolean hasPendingFor(String target) {
        for (String id : keys(pending)) {
            JSONObject command = pending.optJSONObject(id);
            if (command != null && java.util.Objects.equals(target, command.has("id") ? command.optString("id") : null)) return true;
        }
        return false;
    }
    private void schedulePoll(String requestId, long delay) {
        if (!scheduledPolls.add(requestId)) return;
        int ticket = generation;
        handler.postDelayed(() -> { scheduledPolls.remove(requestId); if (foreground && ticket == generation) poll(requestId, false); }, delay);
    }
    private void receipt(JSONObject command, JSONObject result) {
        String requestId = command.optString("requestId"); polling.remove(requestId);
        missingReceipts.remove(requestId);
        pollAttempts.remove(requestId);
        uncertain.remove(requestId);
        if (!pending.has(requestId)) return;
        if (result.optString("state").equals("pending")) {
            schedulePoll(requestId, 1000); controls(); return;
        }
        if (!result.optString("state").equals("completed") && !result.optString("state").equals("failed")) {
            uncertain.add(requestId);
            showError(tr("操作结果尚未确认，请核对后重试同一请求。", "The result is unconfirmed. Inspect it and retry the same request."));
            controls(); return;
        }
        boolean completed = result.optString("state").equals("completed");
        String action = command.optString("action"), target = command.optString("id"), sent = "";
        JSONArray sentFiles = null;
        boolean clearFiles = false, deletedCurrent = completed && action.equals("delete") && target.equals(groupId);
        try {
            JSONObject nextPending = new JSONObject(pending.toString()), nextDrafts = new JSONObject(drafts.toString());
            nextPending.remove(requestId);
            if (completed && action.equals("send")) {
                sent = command.getJSONObject("parameters").optString("text");
                sentFiles = command.getJSONObject("parameters").optJSONArray("attachments");
                JSONObject draft = nextDrafts.optJSONObject(target);
                if (sentFiles != null && draft != null && sentFiles.toString().equals(String.valueOf(draft.optJSONArray("attachments")))) {
                    draft.remove("attachments"); clearFiles = true;
                }
                if (draft != null && draft.optString("text").equals(sent)) draft.put("text", "");
            }
            if (completed && action.equals("delete")) nextDrafts.remove(target);
            JSONObject nextState = stateStore.load(), nextProfile = new JSONObject(profile.toString());
            nextProfile.put("pending", nextPending).put("drafts", nextDrafts); nextState.put(profileKey, nextProfile);
            stateStore.save(nextState);
            state = nextState; profile = nextProfile; pending = nextPending; drafts = nextDrafts; stateAttachments.replace(profile);
        } catch (Exception error) { uncertain.add(requestId); showError(LocalizedFailure.message(error, chinese)); controls(); return; }
        if (completed) {
            lastError = ""; workStatus.clear();
            if (action.equals("send") && target.equals(groupId)) {
                if (clearFiles && AttachmentStore.references(sentFiles).equals(AttachmentStore.references(List.of(images, documents)))) { images.clear(); documents.clear(); renderAttachments(); }
                if (composer != null && composer.input.getText().toString().equals(sent)) composer.input.setText("");
            }
            if (deletedCurrent) { groupId = null; images.clear(); documents.clear(); composerAttachments.replace(); if (getIntent().getBooleanExtra("fromNavigation", false)) finish(); else openGroup(null); return; }
            if (action.equals("create")) { openGroup(result.optString("groupId")); return; }
            workStatus.notice(tr("操作已完成", "Action completed"));
        } else showError(result.optString("error", tr("操作失败", "Action failed")));
        controls();
    }
}
