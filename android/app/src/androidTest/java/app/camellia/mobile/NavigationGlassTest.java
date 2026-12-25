package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.os.PowerManager;
import android.os.SystemClock;
import android.test.InstrumentationTestCase;
import android.view.ContextThemeWrapper;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ScrollView;

/** Real backdrop pixels, scroll alignment, idle cost and power-mode lifecycle. */
public class NavigationGlassTest extends InstrumentationTestCase {
    private Activity activity;
    private ScrollView scroll;
    private Bands bands;
    private WorkbenchNavigation navigation;
    private PopupSurface glass;

    @Override protected void setUp() throws Exception {
        super.setUp();
        activity = getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(),
            PopupTestActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
    }

    @Override protected void tearDown() throws Exception {
        if (activity != null) ui(activity::finish);
        super.tearDown();
    }

    private final class Bands extends View {
        final Paint paint = new Paint();
        int draws, stripeHeight, first = Color.RED;
        Bands(android.content.Context context) { super(context); }
        @Override protected void onDraw(Canvas canvas) {
            draws++;
            for (int i = 0; i < 3; i++) {
                paint.setColor(i == 0 ? first : i == 1 ? Color.BLUE : Color.GREEN);
                canvas.drawRect(0, i * stripeHeight, getWidth(), (i + 1) * stripeHeight, paint);
            }
        }
    }

    private void mount(boolean dark) throws Exception {
        mount(dark, "home");
    }
    private void mount(boolean dark, String selected) throws Exception {
        ui(() -> {
            ContextThemeWrapper context = new ContextThemeWrapper(activity, android.R.style.Theme_Material_Light_NoActionBar);
            Configuration configuration = new Configuration(activity.getResources().getConfiguration());
            configuration.uiMode = (configuration.uiMode & ~Configuration.UI_MODE_NIGHT_MASK)
                | (dark ? Configuration.UI_MODE_NIGHT_YES : Configuration.UI_MODE_NIGHT_NO);
            configuration.setLocales(android.os.LocaleList.forLanguageTags(dark ? "en" : "zh-CN"));
            context.applyOverrideConfiguration(configuration);
            FrameLayout stage = new FrameLayout(context);
            stage.setBackgroundColor(dark ? Color.BLACK : Color.WHITE);
            stage.setOnApplyWindowInsetsListener((view, insets) -> {
                view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                    insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
                return insets;
            });
            scroll = new ScrollView(context); scroll.setFillViewport(true); scroll.setClipToPadding(false);
            scroll.setPadding(0, 0, 0, dp(WorkbenchNavigation.HEIGHT_DP + WorkbenchNavigation.CONTENT_GAP_DP));
            stage.addView(scroll, new FrameLayout.LayoutParams(-1, -1));
            bands = new Bands(context);
            scroll.addView(bands, new ScrollView.LayoutParams(-1, 10000));
            navigation = new WorkbenchNavigation(context, selected, () -> {}, () -> {}, () -> {}, () -> {});
            FrameLayout.LayoutParams placement = new FrameLayout.LayoutParams(dp(300), dp(64), Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
            placement.bottomMargin = dp(4); stage.addView(navigation, placement);
            navigation.setBackdropSource(scroll);
            activity.setContentView(stage);
            stage.requestApplyInsets();
        });
        SystemClock.sleep(150);
        ui(() -> {
            assertTrue("Fixture must have a laid out viewport", scroll.getHeight() > dp(100));
            bands.stripeHeight = scroll.getHeight();
            bands.setMinimumHeight(bands.stripeHeight * 3);
            bands.invalidate();
            glass = (PopupSurface) navigation.getChildAt(0);
        });
        SystemClock.sleep(150);
        getInstrumentation().waitForIdleSync();
    }

    public void testBackdropTracksScrollAndContentWithoutAnIdleRedrawLoop() throws Exception {
        assertFalse(activity.getSystemService(PowerManager.class).isPowerSaveMode());
        for (boolean dark : new boolean[] {false, true}) {
            mount(dark);
            awaitColor(Color.RED);
            int[] idleDraws = new int[1];
            ui(() -> idleDraws[0] = bands.draws);
            SystemClock.sleep(350);
            ui(() -> {
                int extra = bands.draws - idleDraws[0];
                assertTrue("Idle glass must not schedule continuous page captures (extra draws: " + extra + ")",
                    extra >= 0 && extra <= 1);
            });
            ui(() -> scroll.scrollTo(0, bands.stripeHeight));
            awaitColor(Color.BLUE);
            screenshot("navigation-glass-" + (dark ? "dark" : "light") + "-scrolled");
            ui(() -> scroll.scrollTo(0, 0));
            awaitColor(Color.RED);
            ui(() -> { bands.first = Color.MAGENTA; bands.invalidate(); });
            awaitColor(Color.MAGENTA);
            ui(() -> {
                View selected = navigation.findViewWithTag("nav:home");
                assertTrue(selected.isSelected());
                assertEquals(1f, selected.getAlpha(), 0f);
                assertEquals(1f, navigation.getAlpha(), 0f);
                assertEquals(0f, navigation.getElevation(), 0f);
                assertEquals(Color.TRANSPARENT, backgroundColor(navigation));
                assertEquals(Color.TRANSPARENT, backgroundColor(glass));
            });
        }
    }

    public void testNavigationReleasesAndRestoresBackdropInPowerSaver() throws Exception {
        assertTrue("Requires disposable emulator", android.os.Build.HARDWARE.equals("ranchu")
            || android.os.Build.HARDWARE.equals("goldfish"));
        shell("dumpsys battery unplug");
        try {
            powerSave(false);
            mount(false); awaitColor(Color.RED);
            Bitmap previous = (Bitmap) field(glass, "snapshot");
            powerSave(true);
            ui(() -> {
                assertNull(glass.findViewWithTag("glassBackdrop"));
                assertNull(field(glass, "snapshot"));
                assertNull(field(glass, "sourceObserver"));
                assertTrue(previous.isRecycled());
                assertEquals(Palette.of(glass.getContext()).card, backgroundColor(glass));
            });
            powerSave(false); awaitColor(Color.RED);
            ui(() -> {
                assertNotSame(previous, field(glass, "snapshot"));
                activity.setContentView(new View(activity));
                assertNull(field(glass, "snapshot"));
                assertNull(field(glass, "sourceObserver"));
                assertNull(field(glass, "powerReceiver"));
            });
        } finally {
            powerSave(false);
            shell("dumpsys battery reset");
        }
    }

    public void testProductionCascadeTracksScrollAndStopsWhenIdle() throws Exception {
        mount(false);
        ui(() -> {
            FrameLayout stage = (FrameLayout) scroll.getParent();
            stage.removeView(navigation);
            stage.removeView(scroll);
            NavigationDockLayout dock = new NavigationDockLayout(stage.getContext(), scroll);
            stage.addView(dock, new FrameLayout.LayoutParams(-1, -1));
            navigation = new WorkbenchNavigation(stage.getContext(), "sessions", () -> {}, () -> {}, () -> {}, () -> {});
            dock.setNavigation(navigation);
            glass = (PopupSurface) navigation.getChildAt(0);
            scroll.scrollTo(0, 0);
        });
        int[] initial = {0};
        awaitGlassDifference(initial, 0);
        ui(() -> scroll.scrollTo(0, bands.stripeHeight));
        awaitGlassDifference(initial, 40);
        ui(() -> scroll.scrollTo(0, 0));
        awaitGlassDifference(initial, 0);
        SystemClock.sleep(1200);
        long[] idle = {0, 0};
        int[] draws = {0};
        ui(() -> {
            View veil = ((View) navigation.getParent()).findViewWithTag("navigationVeil");
            idle[0] = (long) field(glass, "backdropVersion");
            idle[1] = (long) field(veil, "backdropVersion");
            draws[0] = bands.draws;
            System.out.println("GLASS idle start glass=" + idle[0] + " veil=" + idle[1]
                + " scrollDirty=" + scroll.isDirty() + " veilDirty=" + veil.isDirty());
        });
        SystemClock.sleep(350);
        ui(() -> {
            View veil = ((View) navigation.getParent()).findViewWithTag("navigationVeil");
            long glassVersion = (long) field(glass, "backdropVersion"), veilVersion = (long) field(veil, "backdropVersion");
            System.out.println("GLASS idle end glass=" + glassVersion + " veil=" + veilVersion
                + " scrollDirty=" + scroll.isDirty() + " veilDirty=" + veil.isDirty()
                + " pageDraws=" + (bands.draws - draws[0]));
            assertEquals("Idle cascade must stop sampling", idle[0], glassVersion);
            assertTrue("Idle cascade must not redraw the page", bands.draws - draws[0] <= 1);
        });
        screenshot("navigation-live-cascade");
    }

    private void awaitGlassDifference(int[] initial, int minimum) throws Exception {
        int[] actual = {0};
        for (int attempt = 0; attempt < 60; attempt++) {
            ui(() -> {
                Bitmap snapshot = (Bitmap) field(glass, "snapshot");
                if (snapshot != null) actual[0] = snapshot.getPixel(snapshot.getWidth() / 2, snapshot.getHeight() / 2);
            });
            if (initial[0] == 0) {
                initial[0] = actual[0];
                if (actual[0] != 0) return;
            } else if (minimum == 0 && actual[0] == initial[0]) return;
            else if (minimum > 0 && distance(initial[0], actual[0]) >= minimum) return;
            SystemClock.sleep(25);
        }
        fail("Production glass did not follow the current scrolled backdrop: initial="
            + Integer.toHexString(initial[0]) + " actual=" + Integer.toHexString(actual[0]));
    }

    public void testAllSelectedButtonsKeepTheirToneOverLightAndDarkPageContent() throws Exception {
        String[] destinations = {"home", "sessions", "computers", "settings"};
        for (boolean dark : new boolean[] {false, true}) {
            int[] selectedReference = new int[2], backgroundReference = new int[2];
            for (int index = 0; index < destinations.length; index++) {
                String selected = destinations[index], inactive = destinations[(index + 1) % destinations.length];
                mount(dark, selected);
                int[] pageColors = {Color.BLACK, Color.WHITE};
                for (int pageIndex = 0; pageIndex < pageColors.length; pageIndex++) {
                    int pageColor = pageColors[pageIndex];
                    ui(() -> { bands.first = pageColor; bands.invalidate(); }); awaitColor(pageColor);
                    int[] selectedPixel = new int[2], backgroundPixel = new int[2];
                    ui(() -> {
                        samplePoint(navigation.findViewWithTag("nav:" + selected), selectedPixel);
                        samplePoint(navigation.findViewWithTag("nav:" + inactive), backgroundPixel);
                    });
                    Bitmap frame = RenderedFrameFixture.screenshot(getInstrumentation(), navigation);
                    int selectedColor, backgroundColor;
                    try {
                        selectedColor = frame.getPixel(selectedPixel[0], selectedPixel[1]);
                        backgroundColor = frame.getPixel(backgroundPixel[0], backgroundPixel[1]);
                    } finally { frame.recycle(); }
                    if (index == 0) { selectedReference[pageIndex] = selectedColor; backgroundReference[pageIndex] = backgroundColor; }
                    String scene = (dark ? "dark/" : "light/") + selected + "/" + pageIndex;
                    assertTrue(scene + ": equal backdrops must give equal selected tones across destinations: "
                        + Integer.toHexString(selectedReference[pageIndex]) + " / " + Integer.toHexString(selectedColor),
                        distance(selectedReference[pageIndex], selectedColor) <= 8);
                    assertTrue(scene + ": equal backdrops must give equal glass tones across destinations: "
                        + Integer.toHexString(backgroundReference[pageIndex]) + " / " + Integer.toHexString(backgroundColor),
                        distance(backgroundReference[pageIndex], backgroundColor) <= 8);
                    assertTrue("The selected segment remains visibly distinct from the glass", distance(selectedColor, backgroundColor) >= 10);
                    assertTrue("Selection is a neutral tonal overlay", dark
                        ? Color.red(selectedColor) > Color.red(backgroundColor)
                        : Color.red(selectedColor) < Color.red(backgroundColor));
                }
                screenshot("navigation-consistent-" + (dark ? "dark-" : "light-") + selected);
            }
            // Glass must transmit the backdrop. Requiring black and white
            // backdrops to produce the same pixels would force opaque paint.
            int transmission = distance(backgroundReference[0], backgroundReference[1]);
            assertTrue("The pane must be translucent rather than opaque or fully clear: " + transmission,
                transmission >= 70 && transmission <= 190);
        }
    }

    private int backgroundColor(View view) {
        return ((android.graphics.drawable.GradientDrawable) view.getBackground()).getColor().getDefaultColor();
    }

    private void samplePoint(View item, int[] point) {
        item.getLocationOnScreen(point);
        point[0] += item.getWidth() - dp(8); point[1] += item.getHeight() / 2;
    }
    private int distance(int first, int second) {
        return Math.max(Math.abs(Color.red(first) - Color.red(second)), Math.max(Math.abs(Color.green(first) - Color.green(second)), Math.abs(Color.blue(first) - Color.blue(second))));
    }

    private void awaitColor(int expected) throws Exception {
        int[] actual = {0};
        for (int attempt = 0; attempt < 60; attempt++) {
            ui(() -> {
                Bitmap snapshot = (Bitmap) field(glass, "snapshot");
                if (snapshot != null) actual[0] = snapshot.getPixel(snapshot.getWidth() / 2, snapshot.getHeight() / 2);
            });
            if (actual[0] == expected) return;
            SystemClock.sleep(25);
        }
        screenshot("navigation-glass-unexpected-pixels");
        ui(() -> {
            int[] position = new int[2]; navigation.getLocationOnScreen(position);
            System.out.println("GLASS geometry: scroll=" + scroll.getWidth() + "x" + scroll.getHeight()
                + " bands=" + bands.getWidth() + "x" + bands.getHeight() + " stripe=" + bands.stripeHeight
                + " draws=" + bands.draws + " scrollY=" + scroll.getScrollY()
                + " barY=" + position[1] + " sampleY=" + field(glass, "sampleTop"));
        });
        assertEquals("Glass must sample the content directly under it at the current scroll offset", expected, actual[0]);
    }

    private void powerSave(boolean enabled) throws Exception {
        shell("cmd power set-mode " + (enabled ? "1" : "0"));
        PowerManager power = activity.getSystemService(PowerManager.class);
        for (int i = 0; i < 100 && power.isPowerSaveMode() != enabled; i++) SystemClock.sleep(25);
        assertEquals(enabled, power.isPowerSaveMode());
        SystemClock.sleep(100);
        getInstrumentation().waitForIdleSync();
    }

    private void shell(String command) throws Exception {
        try (var output = new android.os.ParcelFileDescriptor.AutoCloseInputStream(
                getInstrumentation().getUiAutomation().executeShellCommand(command))) { while (output.read() != -1) {} }
    }

    private Object field(Object object, String name) throws Exception {
        var member = object.getClass().getDeclaredField(name); member.setAccessible(true); return member.get(object);
    }

    private void screenshot(String name) throws Exception {
        Bitmap image = getInstrumentation().getUiAutomation().takeScreenshot();
        java.io.File directory = new java.io.File(activity.getExternalFilesDir(null), "navigation-glass-visuals");
        assertTrue(directory.isDirectory() || directory.mkdirs());
        try (var output = new java.io.FileOutputStream(new java.io.File(directory, name + ".png"))) {
            assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, output));
        } finally { image.recycle(); }
    }

    private int dp(int value) { return Math.round(value * activity.getResources().getDisplayMetrics().density); }
    private interface Checked { void run() throws Exception; }
    private void ui(Checked check) {
        getInstrumentation().waitForIdleSync();
        var failure = new java.util.concurrent.atomic.AtomicReference<Throwable>();
        getInstrumentation().runOnMainSync(() -> { try { check.run(); } catch (Throwable error) { failure.set(error); } });
        getInstrumentation().waitForIdleSync();
        if (failure.get() != null) throw new AssertionError(failure.get());
    }
}
