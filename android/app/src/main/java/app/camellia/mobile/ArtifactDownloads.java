package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class ArtifactDownloads {
    static final int SAVE_REQUEST = 704;
    private final Activity activity;
    private final ChatStyle style;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final boolean chinese;
    private final java.util.function.Function<String, RemoteApi> apiFactory;
    private RemoteApi client;
    private ArtifactSheet dialog;
    private android.app.AlertDialog imagePreview;
    private JSONObject pending;
    private int generation;

    ArtifactDownloads(Activity activity, Bundle saved) {
        this(activity, saved, address -> new RemoteApi(activity, address));
    }

    ArtifactDownloads(Activity activity, Bundle saved, java.util.function.Function<String, RemoteApi> apiFactory) {
        this.activity = activity;
        this.apiFactory = apiFactory;
        style = new ChatStyle(activity);
        chinese = activity.getResources().getConfiguration().getLocales().get(0).getLanguage().equals("zh");
        try { if (saved != null && saved.containsKey("artifactSave")) pending = new JSONObject(saved.getString("artifactSave")); }
        catch (Exception ignored) { pending = null; }
    }

    private String tr(String zh, String en) { return chinese ? zh : en; }
    void save(Bundle saved) { if (pending != null) saved.putString("artifactSave", pending.toString()); }

    private TextView label(String value, int size) {
        TextView label = new TextView(activity); label.setText(value); label.setTextSize(size); label.setTextColor(style.ink);
        label.setPadding(style.dp(8), style.dp(10), style.dp(8), style.dp(10)); return label;
    }

    void show(String address, String token, String conversation) {
        show(address, token, conversation, false, 0, null);
    }
    void showFile(String address, String token, String conversation, long seq, String reference) {
        show(address, token, conversation, false, seq, reference);
    }
    void showDiscussion(String address, String token, String conversation) { show(address, token, conversation, true, 0, null); }
    private boolean discussion;
    private String selectedReference;
    private long selectedSeq;
    private void show(String address, String token, String conversation, boolean discussion, long seq, String reference) {
        stop();
        this.discussion = discussion;
        selectedReference = reference; selectedSeq = seq;
        int ticket = generation;
        RemoteApi request = apiFactory.apply(address); client = request;
        dialog = new ArtifactSheet(activity, reference == null ? tr("会话产物", "Conversation files")
            : tr("文件详情", "File"), "", true);
        ArtifactSheet sheet = dialog;
        if (reference == null && !ArtifactDownloadService.snapshot().phase.equals("idle")) {
            LinearLayout task = sheet.style.group(sheet.content, tr("下载任务", "Download"));
            sheet.style.action(task, ArtifactDownloadService.snapshot().name, tr("查看进度与结果", "View progress and result"), "artifactCurrentTask", false, this::showProgress);
        }
        TextView status = label(tr("正在读取产物…", "Loading files…"), 13); status.setTextColor(sheet.muted);
        status.setTag("artifactStatus"); sheet.content.addView(status);
        LinearLayout rows = sheet.column();
        var frame = sheet.rounded(android.graphics.Color.TRANSPARENT, 16);
        frame.setStroke(sheet.dp(1), sheet.border);
        rows.setBackground(frame); rows.setClipToOutline(true);
        rows.setPadding(sheet.dp(1), sheet.dp(1), sheet.dp(1), sheet.dp(1));
        rows.setVisibility(View.GONE);
        sheet.content.addView(rows);
        TextView more = sheet.action(tr("加载更多", "Load more"), false, () -> {});
        more.setVisibility(View.GONE); sheet.content.addView(more);
        LinearLayout destination = sheet.column();
        destination.setVisibility(View.GONE);
        if (DownloadDirectory.forAutomaticSave(activity) != null) {
            LinearLayout location = new LinearLayout(activity);
            location.setGravity(android.view.Gravity.CENTER_VERTICAL);
            location.setMinimumHeight(sheet.dp(35));
            location.setPaddingRelative(sheet.dp(9), sheet.dp(5), sheet.dp(9), sheet.dp(5));
            location.setBackground(sheet.rounded(sheet.canvas, 9));
            android.widget.ImageView folder = new android.widget.ImageView(activity);
            folder.setImageDrawable(new LineIcon("folder", sheet.muted));
            folder.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            location.addView(folder, new LinearLayout.LayoutParams(sheet.dp(15), sheet.dp(15)));
            TextView path = sheet.compactText(tr("保存到 ", "Save to ") + DownloadDirectory.label(activity), 12, sheet.muted);
            path.setPaddingRelative(sheet.dp(7), 0, 0, 0);
            location.addView(path, new LinearLayout.LayoutParams(0, -2, 1));
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
            params.topMargin = sheet.dp(8);
            destination.addView(location, params);
        }
        sheet.content.addView(destination);
        if (reference != null) {
            TextView all = sheet.compactText(tr("查看全部产物", "View all files"), 14, sheet.accent);
            all.setTag("artifactViewAll"); all.setMinimumHeight(sheet.dp(44));
            all.setGravity(android.view.Gravity.CENTER_VERTICAL);
            all.setPaddingRelative(sheet.dp(4), 0, sheet.dp(4), 0);
            all.setOnClickListener(view -> show(address, token, conversation, discussion, 0, null));
            sheet.content.addView(all);
        }
        dialog.setOnDismissListener(ignored -> { if (ticket == generation) { request.cancel(); client = null; generation++; } });
        dialog.show();
        loadPage(request, address, token, conversation, 0, ticket, rows, status, more, destination);
    }

    private void loadPage(RemoteApi request, String address, String token, String conversation, long offset, int ticket,
                          LinearLayout rows, TextView status, TextView more, View destination) {
        more.setEnabled(false);
        String route = "/v1/" + (discussion ? "discussions/" : "conversations/") + conversation + "/artifacts?offset=" + offset
            + (selectedReference == null ? "" : "&seq=" + selectedSeq + "&reference=" + ArtifactReferences.query(selectedReference));
        worker.submit(() -> {
            try {
                JSONObject result = request.json(route, token, null);
                JSONArray files = result.getJSONArray("artifacts");
                java.util.Map<String, ArtifactDownloadHistory.Entry> savedById = new java.util.HashMap<>();
                for (int index = 0; index < files.length(); index++) {
                    JSONObject file = files.optJSONObject(index);
                    if (file == null) continue;
                    String id = file.optString("id");
                    ArtifactDownloadHistory.Entry candidate = ArtifactDownloadHistory.find(activity, address, conversation,
                        discussion, id);
                    if (candidate != null && DownloadedArtifact.inspectDestination(activity, candidate.destination).available) {
                        savedById.put(id, candidate);
                    }
                }
                handler.post(() -> {
                    if (ticket != generation || activity.isDestroyed()) return;
                    for (int index = 0; index < files.length(); index++) {
                        JSONObject file = files.optJSONObject(index);
                        if (file == null) continue;
                        ArtifactSheet sheet = dialog;
                        ArtifactDownloadHistory.Entry saved = savedById.get(file.optString("id"));
                        rows.addView(fileRow(sheet, file, saved, rows.getChildCount() > 0,
                            () -> choose(file, address, token, conversation),
                            () -> preview(request, token, conversation, file, ticket, status)));
                    }
                    String statusText = rows.getChildCount() == 0 ? selectedReference != null
                        ? tr("此文件不可用，可能已被移动或删除。请更新并重启电脑端后重试。", "This file is unavailable. It may have been moved or deleted. Update and restart the desktop, then retry.")
                        : tr("未找到可下载文件。只显示此会话引用且仍存在的产物（含在其他目录中生成的文件）；若刚生成，请关闭后重新打开，或更新并重启电脑端。", "No downloadable files found. Only files this conversation referenced and that still exist are shown, including ones produced in another directory. Reopen this panel after generation, or update and restart the desktop.")
                        : "";
                    status.setText(statusText);
                    status.setVisibility(statusText.isEmpty() ? View.GONE : View.VISIBLE);
                    boolean populated = rows.getChildCount() > 0;
                    rows.setVisibility(populated ? View.VISIBLE : View.GONE);
                    destination.setVisibility(populated ? View.VISIBLE : View.GONE);
                    long next = result.optLong("nextOffset", -1);
                    if (selectedReference == null) dialog.fileCount(rows.getChildCount(), next >= 0);
                    more.setText(tr("加载更多", "Load more"));
                    more.setVisibility(next >= 0 ? View.VISIBLE : View.GONE); more.setEnabled(true);
                    more.setOnClickListener(view -> loadPage(request, address, token, conversation, next, ticket, rows, status, more, destination));
                });
            } catch (Exception error) {
                handler.post(() -> {
                    if (ticket != generation || activity.isDestroyed()) return;
                    status.setText(error instanceof RemoteApi.Failure && (((RemoteApi.Failure) error).status == 404 || selectedReference != null && ((RemoteApi.Failure) error).status == 400)
                        ? tr("请更新并重启电脑端，或检查会话访问权限。", "Update and restart the desktop, or check conversation access.")
                        : RemoteApi.failureMessage(error, chinese));
                    status.setVisibility(View.VISIBLE);
                    more.setVisibility(View.VISIBLE); more.setEnabled(true); more.setText(tr("重试", "Retry"));
                    more.setOnClickListener(view -> loadPage(request, address, token, conversation, offset, ticket, rows, status, more, destination));
                });
            }
        });
    }

    private LinearLayout fileRow(ArtifactSheet sheet, JSONObject file, ArtifactDownloadHistory.Entry saved,
                                 boolean separated, Runnable download, Runnable preview) {
        String id = file.optString("id"), filename = file.optString("name");
        String type = file.optString("extension").replaceFirst("^\\.", "").toUpperCase(java.util.Locale.ROOT);
        boolean image = java.util.Set.of("PNG", "JPG", "JPEG", "WEBP", "GIF").contains(type)
            && file.optLong("size") <= 32L * 1024 * 1024;
        LinearLayout entry = sheet.column();
        entry.setTag("artifactFile:" + id);
        if (separated) {
            View divider = new View(activity);
            divider.setBackgroundColor(sheet.border);
            LinearLayout.LayoutParams rule = new LinearLayout.LayoutParams(-1, sheet.dp(1));
            rule.setMarginStart(sheet.dp(52)); rule.setMarginEnd(sheet.dp(12));
            entry.addView(divider, rule);
        }
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(android.view.Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(sheet.dp(67));
        row.setPaddingRelative(sheet.dp(10), sheet.dp(8), sheet.dp(6), sheet.dp(8));
        TextView tile = sheet.compactText(type.isEmpty() ? "—" : type, 9, image ? sheet.accent : sheet.muted);
        tile.setTypeface(android.graphics.Typeface.MONOSPACE, android.graphics.Typeface.BOLD);
        tile.setGravity(android.view.Gravity.CENTER); tile.setSingleLine(true);
        tile.setEllipsize(android.text.TextUtils.TruncateAt.END);
        tile.setBackground(sheet.rounded(image ? sheet.tint : sheet.canvas, 8));
        tile.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(tile, new LinearLayout.LayoutParams(sheet.dp(34), sheet.dp(39)));
        LinearLayout copy = sheet.column();
        copy.setPaddingRelative(sheet.dp(9), 0, sheet.dp(3), 0);
        TextView name = sheet.compactText(filename, 14, sheet.ink);
        name.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL));
        name.setMaxLines(2); name.setEllipsize(android.text.TextUtils.TruncateAt.END);
        copy.addView(name);
        String size = android.text.format.Formatter.formatFileSize(activity, file.optLong("size"));
        TextView metadata = sheet.compactText((type.isEmpty() ? "" : type + " · ") + size
            + (saved == null ? "" : " · " + tr("已下载", "Saved")), 12, sheet.muted);
        metadata.setPadding(0, sheet.dp(4), 0, 0);
        copy.addView(metadata);
        row.addView(copy, new LinearLayout.LayoutParams(0, -2, 1));
        if (image) {
            View button = sheet.iconAction("eye", tr("查看图片 ", "View image ") + filename,
                sheet.muted, android.graphics.Color.TRANSPARENT, preview);
            button.setTag("artifactPreview:" + id); row.addView(button);
        } else {
            row.addView(new View(activity), new LinearLayout.LayoutParams(sheet.dp(44), 1));
        }
        View action = sheet.iconAction(saved == null ? "download" : "open-file",
            (saved == null ? tr("下载 ", "Download ") : tr("打开 ", "Open ")) + filename,
            sheet.accent, sheet.tint, saved == null ? download : () -> {
                String openName = saved.name == null || saved.name.isEmpty() ? filename : saved.name;
                if (ArtifactOpen.open(activity, saved.destination, openName, chinese)) sheet.dismiss();
            });
        action.setTag((saved == null ? "artifactDownload:" : "artifactOpen:") + id);
        row.addView(action);
        entry.addView(row);
        return entry;
    }

    private void choose(JSONObject file, String address, String token, String conversation) {
        if (ArtifactDownloadService.snapshot().active()) {
            if (selectedReference == null) showProgress();
            else toast(tr("已有文件正在下载。可在会话产物中查看进度，完成或取消后再下载此文件。", "A file is already downloading. View its progress in Conversation files, then finish or cancel it before downloading this file."));
            return;
        }
        try {
            Uri directory = DownloadDirectory.forAutomaticSave(activity);
            if (directory != null && DownloadDirectory.hasPermission(activity, directory)) {
                JSONObject selected = new JSONObject(file.toString()).put("address", address).put("conversation", conversation).put("discussion", discussion);
                try { ArtifactDownloadService.startInDirectory(activity, selected, token, directory); showProgress(); }
                catch (Exception error) { toast(tr("无法启动下载，可能已有任务或系统限制，请重试。", "Cannot start download. Another task or a system restriction may be active. Retry.")); }
                return;
            }
            if (directory != null) toast(tr("下载目录权限已失效，请重新设置。本次请选择保存位置。", "Folder access has expired. Choose a save location and set the default folder again."));
            pending = new JSONObject(file.toString()).put("address", address).put("conversation", conversation).put("discussion", discussion);
            String name = DownloadDirectory.filename(file.getString("name"));
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE, name);
            activity.startActivityForResult(intent, SAVE_REQUEST);
            stop();
        } catch (Exception error) { pending = null; toast(tr("无法打开保存位置选择器。", "Cannot open the file picker.")); }
    }

    void result(int result, Intent data, String address, String token) {
        JSONObject file = pending; pending = null;
        if (result != Activity.RESULT_OK || data == null || data.getData() == null || file == null) return;
        Uri destination = data.getData();
        if (!address.equals(file.optString("address")) || token.isEmpty()) { cleanup(destination); return; }
        try {
            int flags = data.getFlags();
            boolean persistable = (flags & Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION) != 0;
            boolean readable = (flags & Intent.FLAG_GRANT_READ_URI_PERMISSION) != 0;
            boolean writable = (flags & Intent.FLAG_GRANT_WRITE_URI_PERMISSION) != 0;
            if (persistable && readable && writable)
                activity.getContentResolver().takePersistableUriPermission(destination, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            else if (persistable && readable)
                activity.getContentResolver().takePersistableUriPermission(destination, Intent.FLAG_GRANT_READ_URI_PERMISSION);
            else if (persistable && writable)
                activity.getContentResolver().takePersistableUriPermission(destination, Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
        } catch (SecurityException ignored) { }
        stop();
        try { ArtifactDownloadService.start(activity, file, token, destination); showProgress(); }
        catch (Exception error) { cleanup(destination); toast(tr("无法启动下载，可能已有任务或系统限制，请重试。", "Cannot start download. Another task or a system restriction may be active. Retry.")); }
    }

    private void preview(RemoteApi request, String token, String conversation, JSONObject file, int ticket, TextView status) {
        status.setText(tr("正在读取图片…", "Loading image…"));
        status.setVisibility(View.VISIBLE);
        String route = "/v1/" + (discussion ? "discussions/" : "conversations/") + conversation + "/artifacts/" + file.optString("id");
        worker.submit(() -> {
            java.io.File temporary = null;
            try {
                temporary = java.io.File.createTempFile("artifact-preview-", ".image", activity.getCacheDir());
                try (var output = new java.io.FileOutputStream(temporary)) { request.download(route, token, output, file.optLong("size"), (read, total) -> {}); }
                android.graphics.BitmapFactory.Options options = new android.graphics.BitmapFactory.Options(); options.inJustDecodeBounds = true;
                android.graphics.BitmapFactory.decodeFile(temporary.getPath(), options); options.inJustDecodeBounds = false; options.inSampleSize = 1;
                while (Math.max(options.outWidth, options.outHeight) / options.inSampleSize > 2048) options.inSampleSize *= 2;
                android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeFile(temporary.getPath(), options);
                if (bitmap == null) throw new java.io.IOException(tr("无法读取图片。", "Cannot read this image."));
                handler.post(() -> {
                    if (ticket != generation || activity.isDestroyed()) { bitmap.recycle(); return; }
                    if (imagePreview != null) imagePreview.dismiss();
                    android.widget.ImageView image = new android.widget.ImageView(activity); image.setAdjustViewBounds(true); image.setImageBitmap(bitmap); image.setTag("artifactImage");
                    image.setContentDescription(file.optString("name"));
                    android.app.AlertDialog preview = new CamelliaDialog.Builder(activity).setTitle(file.optString("name")).setView(image)
                        .setPositiveButton(tr("关闭", "Close"), null).show();
                    imagePreview = preview;
                    preview.setOnDismissListener(ignored -> { image.setImageDrawable(null); bitmap.recycle(); if (imagePreview == preview) imagePreview = null; });
                    status.setVisibility(View.GONE);
                });
            } catch (Exception error) { handler.post(() -> { if (ticket == generation && !activity.isDestroyed()) status.setText(RemoteApi.failureMessage(error, chinese)); }); }
            finally { if (temporary != null) temporary.delete(); }
        });
    }

    void showProgress() {
        stop();
        ArtifactDownloadService.State initial = ArtifactDownloadService.snapshot();
        if (initial.phase.equals("idle")) return;
        dialog = new ArtifactSheet(activity, tr("下载到手机", "Save to phone"), tr("离开此页面，下载也不会中断。", "Leave this page without interrupting your download."));
        ArtifactSheet sheet = dialog;
        LinearLayout card = sheet.style.group(sheet.content, ""); card.setPadding(style.dp(20), style.dp(22), style.dp(20), style.dp(22));
        TextView filename = sheet.text(initial.name, Palette.TEXT_DIALOG, sheet.style.ink); filename.setMaxLines(3); filename.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
        filename.setTypeface(android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)); card.addView(filename);
        TextView percentage = sheet.text("0%", 44, sheet.style.ink); percentage.setPadding(0, style.dp(24), 0, style.dp(12)); percentage.setTag("downloadPercent"); card.addView(percentage);
        android.widget.ProgressBar bar = sheet.style.progressBar(); bar.setTag("downloadProgress");
        card.addView(bar, new LinearLayout.LayoutParams(-1, style.dp(6)));
        TextView bytes = sheet.text("", Palette.TEXT_NOTE, sheet.style.secondary); bytes.setPadding(0, style.dp(12), 0, 0); card.addView(bytes);
        TextView detail = sheet.text("", Palette.TEXT_BODY, sheet.style.secondary); detail.setTag("downloadDetail");
        detail.setPadding(style.dp(16), style.dp(8), style.dp(16), style.dp(18)); sheet.content.addView(detail);
        TextView primary = sheet.action(tr("在后台继续", "Continue in background"), true, () -> {});
        primary.setTag("downloadBackground"); sheet.actions.addView(primary);
        TextView secondary = sheet.action(tr("取消下载", "Cancel download"), false, () -> {});
        secondary.setTag("downloadCancel");
        LinearLayout.LayoutParams space = new LinearLayout.LayoutParams(-1, -2); space.topMargin = style.dp(10); sheet.actions.addView(secondary, space);
        sheet.setOnDismissListener(ignored -> handler.removeCallbacksAndMessages(null)); sheet.show();
        handler.post(new Runnable() {
            @Override public void run() {
                if (!sheet.isShowing() || activity.isDestroyed()) return;
                ArtifactDownloadService.State state = ArtifactDownloadService.snapshot();
                int percent = ArtifactDownloadService.percent(state.received, state.total);
                percentage.setText(state.phase.equals("complete") ? "100%" : percent + "%"); bar.setProgress(percent);
                bytes.setText(android.text.format.Formatter.formatFileSize(activity, state.received) + " / " + android.text.format.Formatter.formatFileSize(activity, state.total));
                boolean notificationsEnabled = activity.getSystemService(android.app.NotificationManager.class).areNotificationsEnabled();
                detail.setText(state.active() ? (notificationsEnabled
                    ? tr("可切换应用或锁屏。通知栏可查看进度；短暂断线会自动重试并续传。", "Switch apps or lock your phone. Track progress in notifications; brief interruptions are retried automatically.")
                    : tr("可切换应用或锁屏；短暂断线会自动重试并续传。", "Switch apps or lock your phone; brief interruptions are retried automatically.")) : state.detail);
                boolean complete = "complete".equals(state.phase) && state.destination != null;
                if (state.active()) {
                    primary.setText(tr("在后台继续", "Continue in background")); primary.setTag("downloadBackground");
                    primary.setOnClickListener(view -> sheet.dismiss());
                    secondary.setText(tr("取消下载", "Cancel download")); secondary.setTag("downloadCancel");
                    secondary.setVisibility(View.VISIBLE); secondary.setOnClickListener(view -> ArtifactDownloadService.cancel(activity));
                } else if (complete) {
                    primary.setText(tr("打开", "Open")); primary.setTag("downloadOpen");
                    primary.setOnClickListener(view -> {
                        if (ArtifactOpen.open(activity, state.destination, state.name, chinese)) sheet.dismiss();
                    });
                    secondary.setText(tr("完成", "Done")); secondary.setTag("downloadDone");
                    secondary.setVisibility(View.VISIBLE); secondary.setOnClickListener(view -> sheet.dismiss());
                } else {
                    primary.setText(tr("完成", "Done")); primary.setTag("downloadDone");
                    primary.setOnClickListener(view -> sheet.dismiss());
                    secondary.setVisibility(View.GONE);
                }
                handler.postDelayed(this, 500);
            }
        });
    }

    private void cleanup(Uri destination) {
        try { android.provider.DocumentsContract.deleteDocument(activity.getContentResolver(), destination); }
        catch (Exception ignored) {}
    }

    private void toast(String message) { Toast.makeText(activity, message, Toast.LENGTH_LONG).show(); }

    void stop() {
        generation++;
        handler.removeCallbacksAndMessages(null);
        if (client != null) { client.cancel(); client = null; }
        if (imagePreview != null) { imagePreview.dismiss(); imagePreview = null; }
        if (dialog != null) { dialog.dismiss(); dialog = null; }
    }

    void close() { stop(); worker.shutdownNow(); }
}
