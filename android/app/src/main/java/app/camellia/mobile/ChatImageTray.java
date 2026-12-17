package app.camellia.mobile;

import android.content.Context;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.Bitmap;
import android.view.Gravity;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import java.util.List;

// Pending attachments and already sent pictures use the same 88 dp tiles, so a
// local chat and a remote chat show images identically. A null remover renders
// the read-only row used inside a message.
final class ChatImageTray {
    interface Remover { void remove(int index); }

    private ChatImageTray() {}

    static void fill(Context context, LinearLayout tray, List<String> images, boolean chinese, Remover remover) {
        tray.removeAllViews();
        ChatStyle style = new ChatStyle(context);
        for (int index = 0; index < images.size(); index++) {
            final int position = index;
            // Both rows reuse the shared, bounded preview cache. Decoding the
            // thumbnail here synchronously made every tray rebuild re-read and
            // re-decode every remaining image on the UI thread.
            String reference = images.get(index);
            String name = (remover == null ? (chinese ? "图片 " : "Image ")
                : (chinese ? "待发送图片 " : "Image to send ")) + (index + 1);
            AttachmentImages.Source source = AttachmentImages.local(context, reference);
            if (remover == null) {
                AttachmentImageView preview = new AttachmentImageView(context, style, name, source, false);
                FrameLayout tile = new FrameLayout(context);
                FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(dp(context, 72), dp(context, 72));
                params.setMargins(dp(context, 4), dp(context, 8), 0, 0); tile.addView(preview, params);
                tray.addView(tile, new LinearLayout.LayoutParams(dp(context, 88), dp(context, 88)));
                continue;
            }
            // A pending tile stays out of InlineImageGallery: that view collects
            // every visible ImageSource, and pending files are not sent yet.
            ImageView preview = new ImageView(context);
            preview.setScaleType(ImageView.ScaleType.CENTER_CROP);
            GradientDrawable shape = new GradientDrawable(); shape.setColor(style.surface); shape.setCornerRadius(dp(context, 14));
            preview.setBackground(shape); preview.setClipToOutline(true);
            String key = reference;
            source.preview(new MarkdownView.ImageCallback() {
                @Override public void loaded(Bitmap bitmap) {
                    if (key.equals(reference)) preview.setImageBitmap(bitmap);
                }
                @Override public void failed() { }
            });
            FrameLayout tile = new FrameLayout(context);
            FrameLayout.LayoutParams previewParams = new FrameLayout.LayoutParams(dp(context, 72), dp(context, 72));
            previewParams.setMargins(dp(context, 4), dp(context, 8), 0, 0); tile.addView(preview, previewParams);
            ImageButton close = new ImageButton(context);
            close.setImageDrawable(new LineIcon("close", Color.WHITE)); close.setPadding(dp(context, 12), dp(context, 12), dp(context, 12), dp(context, 12));
            GradientDrawable circle = new GradientDrawable(); circle.setShape(GradientDrawable.OVAL); circle.setColor(0xb3000000);
            close.setBackground(new android.graphics.drawable.InsetDrawable(circle, dp(context, 8)));
            close.setContentDescription((chinese ? "移除图片 " : "Remove image ") + (index + 1));
            close.setOnClickListener(view -> remover.remove(position));
            tile.addView(close, new FrameLayout.LayoutParams(dp(context, 40), dp(context, 40), Gravity.TOP | Gravity.RIGHT));
            tray.addView(tile, new LinearLayout.LayoutParams(dp(context, 88), dp(context, 88)));
        }
    }

    private static int dp(Context context, int value) { return Math.round(value * context.getResources().getDisplayMetrics().density); }
}
