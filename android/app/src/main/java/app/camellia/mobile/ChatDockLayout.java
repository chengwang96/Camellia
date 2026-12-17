package app.camellia.mobile;

import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.HapticFeedbackConstants;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.LinearLayout;
import android.widget.ScrollView;

/** Shared viewport clipping and composer clearance for all conversation types. */
final class ChatDockLayout {
    private ChatDockLayout() {}
    static void attach(LinearLayout root, ScrollView scroll, LinearLayout content,
                       LinearLayout dock, ChatStyle style, String tag) {
        int index = root.indexOfChild(scroll);
        LinearLayout.LayoutParams placement = (LinearLayout.LayoutParams) scroll.getLayoutParams();
        View composerAnchor = dock.findViewWithTag(tag);
        View composer = composerAnchor == null ? dock : composerAnchor;
        root.removeView(scroll);
        FrameLayout stage = new FrameLayout(root.getContext()); stage.setTag(tag + "Stage");
        stage.setClipChildren(false); stage.setClipToPadding(false);
        FrameLayout viewport = new FrameLayout(root.getContext()); viewport.setTag(tag + "Viewport");
        viewport.setClipChildren(true); viewport.setClipToPadding(true);
        viewport.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
        stage.addView(viewport, new FrameLayout.LayoutParams(-1, -1));
        dock.setTag(tag + "Dock"); dock.setClipChildren(false); dock.setClipToPadding(false);
        style.reserveDockSpace(dock, content);
        stage.addView(dock, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        if (scroll instanceof ChatScrollView chats) {
            ImageButton latest = latestButton(root.getContext(), style, contentDescription(root.getContext()));
            latest.setTag(tag + "Latest");
            latest.setVisibility(View.GONE);
            FrameLayout.LayoutParams latestParams = new FrameLayout.LayoutParams(style.dp(44), style.dp(44),
                Gravity.END | Gravity.BOTTOM);
            latestParams.setMargins(0, 0, style.dp(ChatStyle.PAGE_SIDE_DP + 12), 0);
            stage.addView(latest, latestParams);
            latest.setOnClickListener(view -> {
                MobileHaptics.perform(view, HapticFeedbackConstants.KEYBOARD_TAP);
                chats.jumpToLatest();
            });
            final android.view.View.OnLayoutChangeListener positionLatest = (view, left, top, right, bottom,
                                                                              oldLeft, oldTop, oldRight, oldBottom) -> {
                int target = Math.max(style.dp(8), stage.getHeight() - dock.getTop()
                    - latestAnchorTop(dock, composer) + style.dp(8));
                if (latestParams.bottomMargin != target) {
                    latestParams.bottomMargin = target;
                    latest.setLayoutParams(latestParams);
                }
            };
            stage.addOnLayoutChangeListener(positionLatest);
            dock.addOnLayoutChangeListener(positionLatest);
            composer.addOnLayoutChangeListener(positionLatest);
            latest.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                @Override public void onViewAttachedToWindow(View view) {}
                @Override public void onViewDetachedFromWindow(View view) {
                    stage.removeOnLayoutChangeListener(positionLatest);
                    dock.removeOnLayoutChangeListener(positionLatest);
                    composer.removeOnLayoutChangeListener(positionLatest);
                    chats.clearOnOverflowChanged();
                }
            });
            chats.setOnOverflowChanged(visible -> {
                if (!latest.isAttachedToWindow()) return;
                latest.setVisibility(visible ? View.VISIBLE : View.GONE);
            });
        }
        root.addView(stage, index, placement);
    }

    private static int latestAnchorTop(android.view.ViewGroup dock, View composer) {
        for (int childIndex = dock.indexOfChild(composer) - 1; childIndex >= 0; childIndex--) {
            View child = dock.getChildAt(childIndex);
            if (child.getVisibility() != View.VISIBLE || child.getHeight() == 0) continue;
            Object tag = child.getTag();
            if (tag instanceof String && ((String) tag).endsWith("Fade")) continue;
            return child.getTop();
        }
        return composer.getTop();
    }

    private static String contentDescription(android.content.Context context) {
        return chinese(context) ? "回到底部" : "Back to bottom";
    }

    private static boolean chinese(android.content.Context context) {
        return context.getResources().getConfiguration().getLocales().get(0).getLanguage().equals("zh");
    }

    private static ImageButton latestButton(android.content.Context context, ChatStyle style, String label) {
        ImageButton button = new ImageButton(context);
        button.setImageDrawable(new LineIcon("down", style.ink));
        button.setContentDescription(label);
        button.setTooltipText(label);
        button.setPadding(style.dp(11), style.dp(11), style.dp(11), style.dp(11));
        GradientDrawable face = new GradientDrawable();
        face.setShape(GradientDrawable.OVAL);
        face.setColor(style.cardFill());
        face.setStroke(style.dp(1), style.floatingBarEdge());
        GradientDrawable mask = new GradientDrawable();
        mask.setShape(GradientDrawable.OVAL);
        mask.setColor(Color.WHITE);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(Palette.RIPPLE_ON_CARD), face, mask));
        style.raised(button, 5);
        return button;
    }
}
