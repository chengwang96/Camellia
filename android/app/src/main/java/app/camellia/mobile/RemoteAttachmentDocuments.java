package app.camellia.mobile;

import android.app.Activity;
import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;
import java.io.File;
import java.io.FileOutputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Function;

/** Downloads a document from the sent-message tray and opens it with the system handler. */
final class RemoteAttachmentDocuments {
    interface Opener {
        void open(String name, int index, long seq, String address, String token, String conversation,
                  long size, Function<String, RemoteApi> clients, boolean chinese);
    }

    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final ExecutorService WORKER = Executors.newSingleThreadExecutor(task -> {
        Thread thread = new Thread(task, "message-attachment-open");
        thread.setDaemon(true);
        return thread;
    });

    private RemoteAttachmentDocuments() {}

    static Opener opener(Context context) {
        return (name, index, seq, address, token, conversation, size, clients, chinese) ->
            open(context, name, index, seq, address, token, conversation, size, clients, chinese);
    }

    static void open(Context context, String name, int index, long seq, String address, String token,
                     String conversation, long size, Function<String, RemoteApi> clients, boolean chinese) {
        if (seq < 1 || index < 0 || index >= ChatAttachments.MAX_COUNT || name == null || name.isEmpty()
                || address == null || address.isEmpty() || token == null || conversation == null || clients == null) {
            toast(context, chinese ? "附件位置不可用，请刷新会话。" : "This attachment is unavailable. Refresh the conversation.");
            return;
        }
        toast(context, chinese ? "正在下载附件…" : "Downloading attachment…");
        WORKER.execute(() -> {
            File target = null;
            RemoteApi request = null;
            try {
                File directory = new File(context.getCacheDir(), "message-attachments");
                if (!directory.isDirectory() && !directory.mkdirs()) throw new java.io.IOException("Cannot create attachment cache");
                target = new File(directory, cacheName(seq, index, size, name));
                String path = "/v1/conversations/" + conversation + "/attachments/" + seq + "/" + index;
                request = clients.apply(address);
                if (size > 0) {
                    try (FileOutputStream output = new FileOutputStream(target)) {
                        request.download(path, token, output, size, (received, total) -> { });
                    }
                    if (target.length() != size) throw new java.io.IOException("Attachment size changed");
                } else {
                    byte[] bytes = request.bytes(path, token, ChatAttachments.DOCUMENT_MAX_BYTES);
                    try (FileOutputStream output = new FileOutputStream(target)) { output.write(bytes); }
                }
                if (target.length() == 0) throw new java.io.IOException("Attachment is empty");
                publish(context, target, name, chinese);
            } catch (Exception error) {
                if (target != null) target.delete();
                String message = error instanceof RemoteApi.Failure
                    ? RemoteApi.failureMessage(error, chinese)
                    : chinese ? "无法下载此附件，请刷新会话后重试。" : "Could not download this attachment. Refresh the conversation and retry.";
                MAIN.post(() -> toast(context, message));
            } finally {
                if (request != null) request.cancel();
            }
        });
    }

    /** Opens the encrypted copy still held by this phone for an unsent or just-sent message. */
    static void openLocal(Context context, String name, String reference, boolean chinese) {
        if (!AttachmentStore.isReference(reference)) {
            toast(context, chinese ? "附件不可用，请刷新会话。" : "This attachment is unavailable. Refresh the conversation.");
            return;
        }
        toast(context, chinese ? "正在打开附件…" : "Opening attachment…");
        WORKER.execute(() -> {
            File target = null;
            try {
                byte[] bytes = AttachmentStore.read(context, reference);
                if (bytes.length == 0) throw new java.io.IOException("Attachment is empty");
                File directory = new File(context.getCacheDir(), "message-attachments");
                if (!directory.isDirectory() && !directory.mkdirs()) throw new java.io.IOException("Cannot create attachment cache");
                String safe = ChatDocument.safeName(name);
                int dot = safe.lastIndexOf('.');
                String extension = dot > 0 && safe.length() - dot <= 16 ? safe.substring(dot) : "";
                target = new File(directory, "message-local-" + java.util.UUID.randomUUID() + extension);
                try (FileOutputStream output = new FileOutputStream(target)) { output.write(bytes); }
                publish(context, target, name, chinese);
            } catch (Exception error) {
                if (target != null) target.delete();
                MAIN.post(() -> toast(context, chinese ? "无法打开本地附件，请重试。" : "Could not open this attachment. Retry."));
            }
        });
    }

    private static void publish(Context context, File target, String name, boolean chinese) {
        Uri uri = MessageAttachmentProvider.uri(context, target);
        MAIN.post(() -> {
            if (context instanceof Activity) {
                Activity activity = (Activity) context;
                if (activity.isFinishing() || activity.isDestroyed()) {
                    target.delete();
                    return;
                }
                if (!ArtifactOpen.open(activity, uri, name, chinese)) target.delete();
            } else {
                try {
                    context.startActivity(ArtifactOpen.intent(context, uri, name)
                        .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK));
                } catch (Exception error) {
                    target.delete();
                    toast(context, chinese ? "没有可打开此文件的应用。" : "No app can open this file.");
                }
            }
        });
    }

    private static String cacheName(long seq, int index, long size, String name) {
        String safe = ChatDocument.safeName(name);
        int dot = safe.lastIndexOf('.');
        String extension = dot > 0 && safe.length() - dot <= 16 ? safe.substring(dot) : "";
        String identity = seq + "-" + index + "-" + size + "-" + safe;
        try {
            byte[] digest = java.security.MessageDigest.getInstance("SHA-256")
                .digest(identity.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder value = new StringBuilder();
            for (int position = 0; position < 6; position++)
                value.append(String.format(java.util.Locale.ROOT, "%02x", digest[position] & 0xff));
            return "message-" + value + extension;
        } catch (java.security.NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }

    private static void toast(Context context, String message) {
        if (context instanceof Activity) {
            Activity activity = (Activity) context;
            if (activity.isFinishing() || activity.isDestroyed()) return;
        }
        Toast.makeText(context.getApplicationContext(), message, Toast.LENGTH_LONG).show();
    }
}
