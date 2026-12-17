package app.camellia.mobile;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * The A launch page, built to match the reviewed card rather than a generic
 * spinner: cat brand, a four-step checklist, a moving progress line and an
 * exit link. The steps follow the real node state; they are not a timed fake
 * animation, so a sign-in pause and an offline route stop on the step that is
 * actually blocking launch.
 */
@android.annotation.SuppressLint("ViewConstructor")
final class StartupGate extends LinearLayout {
    private static final String[] TITLES_ZH = {"准备网络组件", "连接内置网络", "连接电脑", "载入工作台"};
    private static final String[] TITLES_EN = {"Prepare network", "Connect network", "Connect computer", "Load workbench"};
    private static final int STEP_COUNT = TITLES_ZH.length;

    private final boolean chinese;
    private final TextView title;
    private final TextView detail;
    private final TextView count;
    private final TextView skip;
    private final TextView network;
    private final ProgressLine line;
    private final StepRow[] steps = new StepRow[STEP_COUNT];
    private final RingSpinner headerSpinner;
    private final TextView headerCheck;
    private StartupNotice.Stage current = StartupNotice.Stage.PREPARING;
    private RemoteWorkbenchSync.State workbench = RemoteWorkbenchSync.State.CONNECTING;
    private Runnable firstDraw;

    StartupGate(Context context, boolean chinese, Runnable onSkip, Runnable onNetwork) {
        super(context);
        this.chinese = chinese;
        setOrientation(VERTICAL);
        setTag("startupGate");
        setBackgroundColor(Palette.of(context).background);
        setClipToPadding(false);
        setPadding(dp(24), dp(24), dp(24), dp(24));

        // The card centres one content block vertically. A scroll view keeps it
        // centred on a normal phone while still letting larger type or a short
        // screen reach the exit link instead of clipping it.
        ScrollView scroller = ScrollViews.plain(context);
        scroller.setFillViewport(true);
        scroller.setClipToPadding(false);
        addView(scroller, new LinearLayout.LayoutParams(-1, 0, 1f));

        LinearLayout body = new LinearLayout(context);
        body.setOrientation(VERTICAL);
        body.setTag("startupBody");
        body.setGravity(Gravity.CENTER_HORIZONTAL | Gravity.CENTER_VERTICAL);
        scroller.addView(body, new ScrollView.LayoutParams(-1, -2));

        // The phone card was designed inside a narrow handset. Cap the column
        // on tablets so the copy does not turn into long, hard-to-scan lines.
        LinearLayout content = new ContentColumn(context);
        content.setOrientation(VERTICAL);
        body.addView(content, new LinearLayout.LayoutParams(-2, -2));

        ImageView logo = new ImageView(context);
        logo.setImageResource(R.drawable.desktop_logo);
        logo.setScaleType(ImageView.ScaleType.FIT_CENTER);
        logo.setContentDescription("Camellia");
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        LinearLayout.LayoutParams logoParams = new LinearLayout.LayoutParams(dp(72), dp(72));
        logoParams.bottomMargin = dp(22);
        content.addView(logo, logoParams);

        title = text(chinese ? "正在准备网络" : "Preparing the network",
            28, Palette.of(context).ink, true);
        title.setTag("startupTitle");
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(-1, -2);
        titleParams.bottomMargin = dp(8);
        content.addView(title, titleParams);

        detail = text(chinese
                ? "Camellia 先在后台启动内置网络和账号连接。\n准备好后会直接进入工作台。"
                : "Camellia starts the embedded network and account connection in the background.\nHome opens as soon as it is ready.",
            15, Palette.of(context).muted, false);
        detail.setLineSpacing(dp(5), 1);
        detail.setMinLines(2);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(-1, -2);
        detailParams.bottomMargin = dp(24);
        content.addView(detail, detailParams);

        LinearLayout progressCard = new LinearLayout(context);
        progressCard.setOrientation(HORIZONTAL);
        progressCard.setGravity(Gravity.CENTER_VERTICAL);
        progressCard.setPadding(dp(14), dp(12), dp(14), dp(12));
        GradientDrawable face = new GradientDrawable();
        face.setColor(Palette.of(context).controlFill);
        face.setCornerRadius(dp(14));
        progressCard.setBackground(face);
        progressCard.setTag("startupProgressCard");

        FrameLayout headerMark = new FrameLayout(context);
        headerSpinner = new RingSpinner(context);
        headerSpinner.setTag("startupHeaderSpinner");
        headerSpinner.start();
        headerMark.addView(headerSpinner, new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        headerCheck = new TextView(context);
        headerCheck.setGravity(Gravity.CENTER);
        headerCheck.setTextSize(11);
        headerCheck.setIncludeFontPadding(false);
        headerCheck.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        headerCheck.setVisibility(View.GONE);
        headerCheck.setTag("startupHeaderCheck");
        headerMark.addView(headerCheck, new FrameLayout.LayoutParams(dp(18), dp(18), Gravity.CENTER));
        progressCard.addView(headerMark, new LinearLayout.LayoutParams(dp(18), dp(18)));

        line = new ProgressLine(context);
        LinearLayout.LayoutParams lineParams = new LinearLayout.LayoutParams(0, dp(4), 1);
        lineParams.setMargins(dp(10), 0, dp(10), 0);
        progressCard.addView(line, lineParams);

        count = text("1/" + STEP_COUNT, 12, Palette.of(context).muted, false);
        count.setTag("startupCount");
        progressCard.addView(count);
        LinearLayout.LayoutParams cardParams = new LinearLayout.LayoutParams(-1, -2);
        cardParams.bottomMargin = dp(22);
        content.addView(progressCard, cardParams);

        LinearLayout list = new LinearLayout(context);
        list.setOrientation(VERTICAL);
        list.setTag("startupSteps");
        for (int index = 0; index < STEP_COUNT; index++) {
            StepRow row = new StepRow(context, chinese ? TITLES_ZH[index] : TITLES_EN[index]);
            steps[index] = row;
            list.addView(row);
        }
        LinearLayout.LayoutParams listParams = new LinearLayout.LayoutParams(-1, -2);
        content.addView(list, listParams);

        network = text(chinese ? "打开手机访问" : "Open mobile access",
            15, Palette.of(context).accent, false);
        network.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        network.setMinHeight(dp(44));
        network.setTag("startupNetwork");
        network.setPaintFlags(network.getPaintFlags() | Paint.UNDERLINE_TEXT_FLAG);
        network.setOnClickListener(view -> onNetwork.run());
        LinearLayout.LayoutParams networkParams = new LinearLayout.LayoutParams(-1, -2);
        networkParams.topMargin = dp(6);
        content.addView(network, networkParams);

        skip = text(chinese ? "跳过，先进入工作台 →" : "Skip and open Home →",
            15, Palette.of(context).muted, false);
        skip.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        skip.setMinHeight(dp(44));
        skip.setTag("startupSkip");
        skip.setPaintFlags(skip.getPaintFlags() | Paint.UNDERLINE_TEXT_FLAG);
        skip.setOnClickListener(view -> onSkip.run());
        LinearLayout.LayoutParams skipParams = new LinearLayout.LayoutParams(-1, -2);
        skipParams.topMargin = dp(10);
        content.addView(skip, skipParams);

        setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(dp(24) + insets.getSystemWindowInsetLeft(),
                dp(20) + insets.getSystemWindowInsetTop(),
                dp(24) + insets.getSystemWindowInsetRight(),
                dp(24) + insets.getSystemWindowInsetBottom());
            return insets;
        });
        stage(StartupNotice.Stage.PREPARING);
    }

    void stage(StartupNotice.Stage next) {
        if (next == null) return;
        current = next;
        progressTo(next);
    }

    void afterFirstDraw(Runnable action) { firstDraw = action; }

    void workbench(RemoteWorkbenchSync.State next) {
        if (workbench == next) return;
        workbench = next;
        if (current == StartupNotice.Stage.READY) {
            progressTo(current);
        }
    }

    @Override protected void dispatchDraw(Canvas canvas) {
        super.dispatchDraw(canvas);
        if (firstDraw == null) return;
        Runnable drawn = firstDraw;
        firstDraw = null;
        post(drawn);
    }

    private void progressTo(StartupNotice.Stage next) {
        int active = activeIndex(next);
        boolean networkReady = next == StartupNotice.Stage.READY;
        boolean complete = networkReady && workbench == RemoteWorkbenchSync.State.LIVE;
        boolean waiting = StartupNotice.waiting(next) || next == StartupNotice.Stage.SIGN_IN
            || networkReady && !complete;
        line.animateTo(progress(next), waiting);
        boolean failed = next == StartupNotice.Stage.FAILED;
        headerSpinner.setVisibility(networkReady || failed ? View.GONE : View.VISIBLE);
        headerSpinner.setMoving(!complete && !failed && waiting);
        headerCheck.setVisibility(complete || failed ? View.VISIBLE : View.GONE);
        if (complete || failed) {
            GradientDrawable face = new GradientDrawable();
            face.setShape(GradientDrawable.OVAL);
            face.setColor(Palette.of(getContext()).success);
            if (failed) face.setColor(Palette.of(getContext()).error);
            headerCheck.setBackground(face);
            headerCheck.setText(complete ? "✓" : "!");
            headerCheck.setTextColor(Palette.of(getContext()).background);
        } else if (networkReady) {
            // The local check is already earned; only the computer and
            // workbench rows are still in flight.
            GradientDrawable face = new GradientDrawable();
            face.setShape(GradientDrawable.OVAL);
            face.setColor(Palette.of(getContext()).success);
            headerCheck.setBackground(face);
            headerCheck.setText("✓");
            headerCheck.setTextColor(Palette.of(getContext()).background);
            headerCheck.setVisibility(View.VISIBLE);
        }
        setTextAnimated(title, headline(next));
        setTextAnimated(detail, explanation(next));
        count.setText(Math.min(STEP_COUNT, active + 1) + "/" + STEP_COUNT);

        for (int index = 0; index < STEP_COUNT; index++) {
            StepState state;
            if (complete || index < active) state = StepState.DONE;
            else if (index == active) state = failed ? StepState.FAILED : StepState.ACTIVE;
            else state = StepState.PENDING;
            steps[index].setState(state, subtitle(next, index, state));
        }
        boolean networkProblem = next == StartupNotice.Stage.SIGN_IN
            || next == StartupNotice.Stage.OFFLINE
            || next == StartupNotice.Stage.FAILED;
        network.setVisibility(networkProblem ? View.VISIBLE : View.GONE);
    }

    StartupNotice.Stage stage() { return current; }

    private int activeIndex(StartupNotice.Stage stage) {
        switch (stage) {
            case PREPARING:
            case FAILED: return 0;
            case STARTING:
            case SIGN_IN:
            case OFFLINE: return 1;
            case READY:
            default:
                return workbench == RemoteWorkbenchSync.State.LOADING
                    || workbench == RemoteWorkbenchSync.State.LIVE
                    ? STEP_COUNT - 1 : Math.min(2, STEP_COUNT - 1);
        }
    }

    private float progress(StartupNotice.Stage stage) {
        switch (stage) {
            case PREPARING: return 0.30f;
            case STARTING:
            case SIGN_IN: return 0.55f;
            case OFFLINE: return 0.55f;
            case FAILED: return 0.30f;
            case READY:
            default:
                return switch (workbench) {
                    case LIVE -> 1f;
                    case LOADING -> 0.92f;
                    default -> 0.80f;
                };
        }
    }

    private String headline(StartupNotice.Stage stage) {
        switch (stage) {
            case PREPARING:
            case STARTING: return chinese ? "正在准备网络" : "Preparing the network";
            case SIGN_IN: return chinese ? "需要登录网络" : "Sign in to the network";
            case OFFLINE: return chinese ? "等待网络连接" : "Waiting for the network";
            case FAILED: return chinese ? "网络未能启动" : "The network did not start";
            case READY:
            default:
                if (workbench == RemoteWorkbenchSync.State.LOADING
                        || workbench == RemoteWorkbenchSync.State.LIVE)
                    return chinese ? "网络就绪，电脑已连接" : "Network ready, computer connected";
                return chinese ? "网络已就绪" : "Network ready";
        }
    }

    private String explanation(StartupNotice.Stage stage) {
        switch (stage) {
            case PREPARING:
            case STARTING:
                return chinese
                    ? "Camellia 先在后台启动内置网络和账号连接。准备好后会直接进入工作台。"
                    : "Camellia starts the embedded network and account connection in the background. Home opens as soon as it is ready.";
            case SIGN_IN:
                return chinese
                    ? "请在「设置 → 手机访问」完成登录，登录后会进入工作台。"
                    : "Sign in from Settings → Mobile access, then Home will open.";
            case OFFLINE:
                return chinese
                    ? "连接 Wi-Fi 或移动数据后会自动继续。"
                    : "Connect Wi-Fi or mobile data and the launch page will continue.";
            case FAILED:
                return chinese
                    ? "请打开手机访问检查网络，或重新打开 Camellia。"
                    : "Open mobile access to check the network, or reopen Camellia.";
            case READY:
            default:
                if (workbench == RemoteWorkbenchSync.State.LIVE)
                    return chinese ? "电脑已连接，正在进入工作台…" : "Computer connected. Opening Home…";
                if (workbench == RemoteWorkbenchSync.State.LOADING)
                    return chinese ? "电脑已连接，正在载入工作台…" : "Computer connected. Loading the workbench…";
                return chinese ? "正在连接电脑，工作台会在后台同步。"
                    : "Connecting to the computer; the workbench syncs in the background.";
        }
    }

    private String subtitle(StartupNotice.Stage stage, int index, StepState state) {
        if (state == StepState.DONE) return chinese ? "已完成" : "Done";
        if (state == StepState.FAILED) return chinese ? "启动失败" : "Failed";
        if (state == StepState.PENDING) return chinese ? "等待" : "Waiting";
        if (stage == StartupNotice.Stage.SIGN_IN && index == 1)
            return chinese ? "等待登录…" : "Waiting for sign-in…";
        if (stage == StartupNotice.Stage.OFFLINE && index == 1)
            return chinese ? "等待网络连接…" : "Waiting for the network…";
        if (index >= 2) return chinese ? "后台进行中…" : "Continuing in the background…";
        return chinese ? "正在进行…" : "In progress…";
    }

    private void setTextAnimated(TextView view, String value) {
        if (TextUtils.equals(view.getText(), value)) return;
        view.animate().cancel();
        if (current == StartupNotice.Stage.READY) {
            view.setAlpha(1f);
            view.setText(value);
            return;
        }
        view.animate().alpha(0.35f).setDuration(90).withEndAction(() -> {
            view.setText(value);
            view.animate().alpha(1f).setDuration(160).start();
        }).start();
    }

    /** Keeps the phone-sized column centred without stretching it on tablets. */
    private final class ContentColumn extends LinearLayout {
        ContentColumn(Context context) {
            super(context);
        }

        @Override protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
            int available = MeasureSpec.getSize(widthMeasureSpec);
            int capped = Math.min(available, dp(440));
            super.onMeasure(MeasureSpec.makeMeasureSpec(capped, MeasureSpec.EXACTLY), heightMeasureSpec);
        }
    }

    private TextView text(String value, float size, int color, boolean medium) {
        TextView view = new TextView(getContext());
        view.setText(value);
        view.setTextSize(size);
        view.setTextColor(color);
        if (medium) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return view;
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private enum StepState { DONE, ACTIVE, PENDING, FAILED }

    /**
     * The card's active-step mark is a thin ring with one transparent segment,
     * not a platform progress spinner. Drawing it here keeps the ring weight,
     * diameter and rotation identical in the header and every checklist row.
     */
    private final class RingSpinner extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final float stroke;
        private ValueAnimator animator;
        private float angle;
        private boolean moving = true;

        RingSpinner(Context context) {
            super(context);
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeCap(Paint.Cap.ROUND);
            stroke = Math.max(1.2f, dp(1.5f));
            paint.setStrokeWidth(stroke);
            paint.setColor(Palette.of(context).accent);
        }

        void start() {
            if (animator != null && animator.isRunning()) return;
            moving = true;
            animator = ValueAnimator.ofFloat(0f, 360f);
            animator.setDuration(900);
            animator.setRepeatCount(ValueAnimator.INFINITE);
            animator.addUpdateListener(a -> {
                angle = (float) a.getAnimatedValue();
                invalidate();
            });
            animator.start();
        }

        void stop() {
            moving = false;
            if (animator != null) { animator.cancel(); animator = null; }
            angle = 0f;
            invalidate();
        }

        void setMoving(boolean value) {
            if (value == moving) return;
            if (value) start(); else stop();
        }

        @Override protected void onDraw(Canvas canvas) {
            float inset = stroke / 2f + dp(0.4f);
            canvas.save();
            canvas.rotate(angle, getWidth() / 2f, getHeight() / 2f);
            canvas.drawArc(inset, inset, getWidth() - inset, getHeight() - inset,
                -90f, 285f, false, paint);
            canvas.restore();
        }

        @Override protected void onDetachedFromWindow() {
            stop();
            super.onDetachedFromWindow();
        }
    }

    private final class StepRow extends LinearLayout {
        private final FrameLayout marker;
        private final TextView dot;
        private final RingSpinner spinner;
        private final TextView name;
        private final TextView note;

        StepRow(Context context, String label) {
            super(context);
            setOrientation(HORIZONTAL);
            setGravity(Gravity.TOP);
            setPadding(0, dp(1), 0, dp(10));
            setTag("startupStep:" + label);

            marker = new FrameLayout(context);
            dot = new TextView(context);
            dot.setGravity(Gravity.CENTER);
            dot.setTextSize(8);
            dot.setIncludeFontPadding(false);
            dot.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            marker.addView(dot, new FrameLayout.LayoutParams(dp(20), dp(20), Gravity.CENTER));
            spinner = new RingSpinner(context);
            LinearLayout.LayoutParams markerParams = new LinearLayout.LayoutParams(dp(20), dp(20));
            markerParams.setMarginEnd(dp(12));
            addView(marker, markerParams);

            LinearLayout labels = new LinearLayout(context);
            labels.setOrientation(VERTICAL);
            name = text(label, 15, Palette.of(context).ink, true);
            note = text("", 13, Palette.of(context).muted, false);
            note.setPadding(0, dp(2), 0, 0);
            labels.addView(name);
            labels.addView(note);
            addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        }

        void setState(StepState state, String subtitle) {
            Palette palette = Palette.of(getContext());
            spinner.setVisibility(state == StepState.ACTIVE ? View.VISIBLE : View.GONE);
            if (state == StepState.ACTIVE) spinner.setMoving(true); else spinner.setMoving(false);
            dot.setVisibility(state == StepState.ACTIVE ? View.GONE : View.VISIBLE);
            GradientDrawable face = new GradientDrawable();
            face.setShape(GradientDrawable.OVAL);
            switch (state) {
                case DONE:
                    face.setColor(palette.success);
                    dot.setText("✓");
                    dot.setTextColor(palette.background);
                    break;
                case FAILED:
                    face.setColor(palette.error);
                    dot.setText("!");
                    dot.setTextColor(palette.background);
                    break;
                case ACTIVE:
                    face.setColor(android.graphics.Color.TRANSPARENT);
                    dot.setText("");
                    break;
                case PENDING:
                default:
                    face.setColor(android.graphics.Color.TRANSPARENT);
                    face.setStroke(Math.max(1, dp(1.4f)), palette.cardBorder);
                    dot.setText("");
                    break;
            }
            dot.setBackground(face);
            name.setTextColor(state == StepState.PENDING ? palette.muted : palette.ink);
            note.setText(subtitle);
            note.setTextColor(state == StepState.FAILED ? palette.error : palette.muted);
            marker.setAlpha(state == StepState.PENDING ? 0.75f : 1f);
            marker.animate().cancel();
            marker.setScaleX(0.82f); marker.setScaleY(0.82f);
            marker.animate().scaleX(1f).scaleY(1f).setDuration(180).start();
        }
    }

    private final class ProgressLine extends View {
        private final Paint trackPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private ValueAnimator animator;
        private ValueAnimator pulse;
        private float fraction;

        ProgressLine(Context context) {
            super(context);
            trackPaint.setColor(Palette.of(context).progressTrack);
            fillPaint.setColor(Palette.of(context).accent);
        }

        void animateTo(float target, boolean moving) {
            if (animator != null) animator.cancel();
            if (pulse != null) { pulse.cancel(); pulse = null; }
            // Progress is monotonic. A transient probe result must never make
            // the bar move backwards; only a real reset (a new launch page)
            // starts below the current value.
            float destination = Math.max(fraction, Math.max(0f, Math.min(1f, target)));
            animator = ValueAnimator.ofFloat(fraction, destination);
            animator.setDuration(340);
            animator.addUpdateListener(a -> { fraction = (float) a.getAnimatedValue(); invalidate(); });
            animator.start();
            if (moving) {
                // The old pulse reversed from the stage value, which read as the
                // bar shrinking. Give a waiting stage one small forward step.
                float base = Math.max(0.06f, Math.min(0.92f, destination));
                pulse = ValueAnimator.ofFloat(base, Math.min(1f, base + 0.04f));
                pulse.setDuration(1800);
                pulse.setStartDelay(360);
                pulse.addUpdateListener(a -> {
                    if (animator != null && animator.isRunning()) return;
                    fraction = Math.max(fraction, (float) a.getAnimatedValue());
                    invalidate();
                });
                pulse.start();
            }
        }

        @Override protected void onDraw(Canvas canvas) {
            float radius = getHeight() / 2f;
            canvas.drawRoundRect(0, 0, getWidth(), getHeight(), radius, radius, trackPaint);
            if (fraction > 0f)
                canvas.drawRoundRect(0, 0, getWidth() * fraction, getHeight(), radius, radius, fillPaint);
        }

        @Override protected void onDetachedFromWindow() {
            if (animator != null) animator.cancel();
            if (pulse != null) pulse.cancel();
            super.onDetachedFromWindow();
        }
    }
}
