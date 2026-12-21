package app.camellia.mobile;

import android.content.Context;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.util.List;

/** The phone uses one selection policy in both chat modes. Only remote has a transfer budget. */
final class ChatAttachments {
    static final int MAX_COUNT = 20;
    static final int IMAGE_MAX_BYTES = 4 * 1024 * 1024;
    static final int IMAGE_MAX_SIDE = 3072;
    static final int DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
    static final long REMOTE_MAX_BYTES = 32L * 1024 * 1024;
    private static final int LEGACY_REMOTE_COUNT = 9;
    private static final long LEGACY_REMOTE_BYTES = 8L * 1024 * 1024;

    private ChatAttachments() {}

    static String limits(boolean chinese, boolean remote) {
        return chinese ? "最多 20 个附件 · 图片 4 MiB/张 · 文档 10 MiB/个" + (remote ? " · 合计 32 MiB" : "")
            : "Up to 20 attachments · 4 MiB/image · 10 MiB/document" + (remote ? " · 32 MiB total" : "");
    }

    static void validate(Context context, List<String> images, List<JSONObject> documents, boolean remote) throws IOException {
        if (images.size() + documents.size() > MAX_COUNT) throw new LocalizedFailure.IO("每条消息最多 20 个附件", "Up to 20 attachments per message");
        long total = 0;
        for (String image : images) {
            long size = AttachmentStore.size(context, image);
            if (size > IMAGE_MAX_BYTES) throw new LocalizedFailure.IO("图片压缩后不能超过 4 MiB", "Compressed image exceeds 4 MiB");
            total += size;
        }
        for (JSONObject document : documents) {
            long size = AttachmentStore.size(context, document.optString("data"));
            if (size > DOCUMENT_MAX_BYTES) throw new LocalizedFailure.IO("单个文档不能超过 10 MiB", "Document exceeds 10 MiB");
            total += size;
        }
        if (remote && total > REMOTE_MAX_BYTES) throw new LocalizedFailure.IO("远程附件合计不能超过 32 MiB", "Remote attachments exceed 32 MiB total");
    }

    static int remoteCount(boolean expanded, boolean files, boolean multiImage) {
        return expanded ? MAX_COUNT : files || multiImage ? LEGACY_REMOTE_COUNT : 1;
    }

    static void validateRemote(Context context, List<String> images, List<JSONObject> documents,
                               boolean expanded, boolean files, boolean multiImage) throws IOException {
        validate(context, images, documents, true);
        if (expanded) return;
        int count = remoteCount(false, files, multiImage);
        if (images.size() + documents.size() > count)
            throw new LocalizedFailure.IO("当前电脑最多 " + count + " 个附件，更新电脑端可提高限额", "This desktop supports " + count + " attachments; update it for higher limits");
        if (files) {
            long total = 0;
            for (String image : images) total += AttachmentStore.size(context, image);
            for (JSONObject document : documents) total += AttachmentStore.size(context, document.optString("data"));
            if (total > LEGACY_REMOTE_BYTES)
                throw new LocalizedFailure.IO("当前电脑附件合计最多 8 MiB，更新电脑端可提高至 32 MiB", "This desktop supports 8 MiB total; update it for 32 MiB");
        } else {
            if (!documents.isEmpty()) throw new LocalizedFailure.IO("发送文档需要更新并重启电脑端", "Update and restart the desktop to send documents");
            for (String image : images) if (AttachmentStore.size(context, image) > 1024 * 1024)
                throw new LocalizedFailure.IO("当前电脑每张图片最多 1 MiB，更新电脑端可提高限额", "This desktop supports 1 MiB per image; update it for higher limits");
        }
    }

    static JSONArray remote(List<String> images, List<JSONObject> documents) throws Exception {
        JSONArray files = new JSONArray();
        for (int index = 0; index < images.size(); index++) files.put(new JSONObject()
            .put("name", "mobile-image-" + (index + 1) + ".jpg").put("data", images.get(index)).put("isImage", true));
        for (JSONObject document : documents) files.put(new JSONObject().put("name", document.getString("name"))
            .put("data", document.getString("data")).put("isImage", false));
        return files;
    }

    static JSONArray conversations(List<JSONObject> conversations) throws Exception {
        JSONArray ids = new JSONArray();
        for (JSONObject conversation : conversations) ids.put(conversation.getString("id"));
        return ids;
    }

    static JSONArray conversationDetails(List<JSONObject> conversations) throws Exception {
        JSONArray items = new JSONArray();
        for (JSONObject conversation : conversations) {
            JSONObject item = new JSONObject();
            for (String key : new String[]{"id", "title", "engine", "workspaceName"}) {
                if (conversation.has(key) && !conversation.isNull(key)) item.put(key, conversation.opt(key));
            }
            items.put(item);
        }
        return items;
    }

    static void restoreConversations(JSONObject payload, List<JSONObject> conversations) throws Exception {
        conversations.clear();
        JSONArray details = payload.optJSONArray("conversationDetails");
        if (details != null) {
            for (int index = 0; index < details.length(); index++) {
                JSONObject item = details.optJSONObject(index);
                if (item != null && !item.optString("id").isEmpty()) conversations.add(new JSONObject(item.toString()));
            }
        }
        if (!conversations.isEmpty()) return;
        Object raw = payload.opt("conversations");
        if (!(raw instanceof JSONArray)) return;
        JSONArray items = (JSONArray) raw;
        for (int index = 0; index < items.length(); index++) {
            Object value = items.opt(index);
            if (value instanceof JSONObject) {
                JSONObject item = (JSONObject) value;
                if (!item.optString("id").isEmpty()) conversations.add(new JSONObject(item.toString()));
            } else if (value instanceof String) {
                String id = (String) value;
                if (!id.isEmpty()) conversations.add(new JSONObject().put("id", id));
            }
        }
    }

    static void discard(Context context, List<String> images, List<JSONObject> documents) {
        AttachmentMaintenance.release(context, images, documents);
    }

    /** Put a finished background import into the original conversation's own draft. */
    static void saveDraft(Context context, JSONObject draftAttachments, String conversationId,
                          List<String> images, List<JSONObject> documents) throws Exception {
        if (draftAttachments == null || conversationId == null || conversationId.isEmpty()) {
            discard(context, images, documents);
            return;
        }
        JSONObject draft = draftAttachments.optJSONObject(conversationId);
        if (draft == null) draft = new JSONObject();
        JSONArray existing = draft.optJSONArray("attachments");
        JSONArray files = new JSONArray();
        if (existing != null) for (int index = 0; index < existing.length(); index++) files.put(existing.get(index));
        int imageCount = count(files, true), documentCount = count(files, false);
        if (imageCount + documentCount + images.size() + documents.size() > MAX_COUNT)
            throw new IOException("Up to " + MAX_COUNT + " attachments per message");
        for (int index = 0; index < images.size(); index++) files.put(new JSONObject()
            .put("name", "mobile-image-" + (imageCount + index + 1) + ".jpg").put("data", images.get(index)).put("isImage", true));
        for (int index = 0; index < documents.size(); index++) files.put(new JSONObject(documents.get(index).toString()));
        draft.put("attachments", files);
        draftAttachments.put(conversationId, draft);
    }

    private static int count(JSONArray files, boolean images) {
        int total = 0;
        for (int index = 0; index < files.length(); index++) {
            JSONObject file = files.optJSONObject(index);
            if (file != null && file.optBoolean("isImage") == images) total++;
        }
        return total;
    }

    static void restore(JSONObject payload, List<String> images, List<JSONObject> documents) throws Exception {
        images.clear(); documents.clear();
        JSONArray files = payload.optJSONArray("attachments");
        if (files != null) {
            for (int index = 0; index < files.length(); index++) {
                JSONObject file = files.getJSONObject(index);
                if (file.optBoolean("isImage")) images.add(file.getString("data"));
                else documents.add(new JSONObject(file.toString()));
            }
        } else {
            JSONArray legacy = payload.optJSONArray("images");
            if (legacy != null) for (int index = 0; index < legacy.length(); index++) images.add(legacy.getString(index));
            else if (payload.has("image")) images.add(payload.getString("image"));
        }
    }
}
