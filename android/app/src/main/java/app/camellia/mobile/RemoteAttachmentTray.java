package app.camellia.mobile;

import android.content.Context;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

final class RemoteAttachmentTray {
    private RemoteAttachmentTray() {}

    static View create(Context context, ChatStyle style, JSONArray files, long seq,
                       String address, String token, String conversation, boolean chinese) {
        return create(context, style, files, seq, address, token, conversation, chinese, value -> new RemoteApi(context, value));
    }

    static View create(Context context, ChatStyle style, JSONArray files, long seq,
                       String address, String token, String conversation, boolean chinese,
                       java.util.function.Function<String, RemoteApi> clients) {
        return create(context, style, files, seq, address, token, conversation, chinese, clients,
            RemoteAttachmentDocuments.opener(context));
    }

    static View create(Context context, ChatStyle style, JSONArray files, long seq,
                       String address, String token, String conversation, boolean chinese,
                       java.util.function.Function<String, RemoteApi> clients,
                       RemoteAttachmentDocuments.Opener opener) {
        if (files == null || files.length() == 0) return null;
        LinearLayout tray = new LinearLayout(context);
        tray.setOrientation(LinearLayout.VERTICAL);
        tray.setTag("remoteMessageAttachments");
        LinearLayout images = row(context, "remoteMessageImages");
        LinearLayout documents = row(context, "remoteMessageDocuments");
        for (int index = 0; index < files.length(); index++) {
            JSONObject file = files.optJSONObject(index);
            if (file == null) continue;
            String name = file.optString("name");
            if (name.isEmpty()) continue;
            if (file.optBoolean("isImage")) {
                images.addView(image(context, style, file, index, seq, address, token, conversation, clients),
                    new LinearLayout.LayoutParams(dp(context, 88), dp(context, 88)));
            } else {
                documents.addView(document(context, style, name, file.optString("data"), index, seq, address, token, conversation,
                        file.optLong("size", -1), chinese, clients, opener),
                    new LinearLayout.LayoutParams(-2, dp(context, 48)));
            }
        }
        if (images.getChildCount() > 0) tray.addView(scroller(context, images));
        if (documents.getChildCount() > 0) tray.addView(scroller(context, documents));
        return tray;
    }

    private static View image(Context context, ChatStyle style, JSONObject file, int index, long seq,
                              String address, String token, String conversation, java.util.function.Function<String, RemoteApi> clients) {
        String reference = file.optString("data");
        AttachmentImages.Source source = reference.isEmpty()
            ? AttachmentImages.remote(address, token, conversation, seq, index, file.optLong("size", -1), clients)
            : AttachmentImages.local(context, reference);
        AttachmentImageView tile = new AttachmentImageView(context, style, file.optString("name"), source, true);
        tile.setTag("remoteAttachmentImage:" + index);
        return tile;
    }

    private static View document(Context context, ChatStyle style, String name, String reference, int index, long seq,
                                 String address, String token, String conversation, long size, boolean chinese,
                                 java.util.function.Function<String, RemoteApi> clients,
                                 RemoteAttachmentDocuments.Opener opener) {
        LinearLayout chip = new LinearLayout(context);
        chip.setGravity(Gravity.CENTER_VERTICAL);
        chip.setPadding(dp(context, 10), 0, dp(context, 12), 0);
        chip.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_PAGE),
            style.capsule(style.surface), style.capsule(Color.WHITE)));
        chip.setTag("remoteAttachmentDocument");
        chip.setClickable(true);
        chip.setFocusable(true);
        ImageView icon = new ImageView(context);
        icon.setImageDrawable(new LineIcon("file", style.ink));
        chip.addView(icon, new LinearLayout.LayoutParams(dp(context, 22), dp(context, 22)));
        TextView label = new TextView(context);
        label.setText(name);
        label.setTextColor(style.ink);
        label.setTextSize(Palette.TEXT_NOTE);
        label.setMaxLines(1);
        label.setMaxWidth(dp(context, 180));
        label.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        label.setPadding(dp(context, 8), 0, 0, 0);
        chip.addView(label);
        ImageView open = new ImageView(context);
        open.setImageDrawable(new LineIcon("open-file", style.muted));
        open.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams openParams = new LinearLayout.LayoutParams(dp(context, 16), dp(context, 16));
        openParams.setMarginStart(dp(context, 8));
        chip.addView(open, openParams);
        chip.setContentDescription((chinese ? "打开附件 " : "Open attachment ") + name);
        chip.setOnClickListener(view -> {
            if (AttachmentStore.isReference(reference))
                RemoteAttachmentDocuments.openLocal(context, name, reference, chinese);
            else opener.open(name, index, seq, address, token, conversation, size, clients, chinese);
        });
        return chip;
    }

    private static LinearLayout row(Context context, String tag) {
        LinearLayout row = new LinearLayout(context);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setTag(tag);
        return row;
    }

    private static HorizontalScrollView scroller(Context context, LinearLayout row) {
        HorizontalScrollView scroll = new HorizontalScrollView(context);
        scroll.setHorizontalScrollBarEnabled(false);
        scroll.setFillViewport(false);
        scroll.setClipToPadding(false);
        scroll.setPadding(0, 0, 0, dp(context, 4));
        scroll.addView(row, new FrameLayout.LayoutParams(-2, -2));
        return scroll;
    }

    private static int dp(Context context, int value) {
        return Math.round(value * context.getResources().getDisplayMetrics().density);
    }
}
