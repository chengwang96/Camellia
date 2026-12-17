package app.camellia.mobile;

import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

/** The grouped list owns one outline and one hairline between rows. */
public class ConversationSectionTest extends InstrumentationTestCase {
    public void testSectionHasOneOutlineAndOneHairline() {
        getInstrumentation().runOnMainSync(() -> {
            var context = getInstrumentation().getTargetContext();
            ChatStyle style = new ChatStyle(context);
            LinearLayout header = new LinearLayout(context);
            header.setMinimumHeight(style.dp(52));
            TextView label = new TextView(context);
            label.setText("Camellia");
            header.addView(label);

            ConversationSection section = new ConversationSection(context, style, header);
            View first = new View(context), second = new View(context);
            section.addRow(first);
            section.addRow(second);

            View headerShell = (View) header.getParent();
            assertEquals("Header content is inset from the section outline", style.dp(14), headerShell.getPaddingLeft());
            assertEquals("The header's own action button keeps its edge ripple", 0, headerShell.getPaddingRight());
            section.measure(View.MeasureSpec.makeMeasureSpec(dp(320), View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
            section.layout(0, 0, section.getMeasuredWidth(), section.getMeasuredHeight());

            assertEquals("The section owns the single card face", 0f, section.getElevation(), 0f);
            assertEquals("Two rows plus one hairline", 3, section.body.getChildCount());
            View hairline = section.body.getChildAt(1);
            assertEquals("The row separator is a hairline, not a card edge", Math.max(1, style.dp(1) / 2), hairline.getHeight());
            assertEquals(style.dp(43), hairline.getLeft());

            section.setExpanded(false);
            assertEquals(View.GONE, section.body.getVisibility());
            section.setExpanded(true);
            assertEquals(View.VISIBLE, section.body.getVisibility());
        });
    }

    public void testPeerSectionKeepsItsHeadingOnThePage() {
        getInstrumentation().runOnMainSync(() -> {
            var context = getInstrumentation().getTargetContext();
            ChatStyle style = new ChatStyle(context);
            LinearLayout header = new LinearLayout(context);
            TextView label = new TextView(context);
            label.setText("Standalone sessions");
            header.addView(label);

            ConversationSection section = new ConversationSection(context, style, header, false);
            section.addRow(new View(context));
            View headerShell = (View) header.getParent();

            assertEquals("A peer section does not draw a workspace card around its heading", null, section.getBackground());
            assertEquals(0, headerShell.getPaddingLeft());
            assertEquals("Only the conversation rows form a surface", Palette.of(context).card,
                ((android.graphics.drawable.GradientDrawable) section.body.getBackground()).getColor().getDefaultColor());
            section.setExpanded(false);
            assertEquals("The header stays visible when the peer section is collapsed", View.VISIBLE, headerShell.getVisibility());
        });
    }

    public void testChatFontFamiliesResolveOnDevice() {
        getInstrumentation().runOnMainSync(() -> {
            var context = getInstrumentation().getTargetContext();
            android.graphics.Typeface serif = ChatFonts.typeface(ChatFonts.SERIF, android.graphics.Typeface.NORMAL);
            android.graphics.Typeface mono = ChatFonts.typeface(ChatFonts.MONO, android.graphics.Typeface.NORMAL);
            assertNotNull(serif);
            assertNotNull(mono);
            assertNotSame("Serif and monospace must not collapse to the same typeface", serif, mono);
            MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.SERIF);
            assertEquals(ChatFonts.SERIF, ChatFonts.selected(context));
            MobilePreferences.set(context, ChatFonts.KEY, "download:noto-sans-sc");
            assertEquals("An unknown provider font falls back to system", ChatFonts.SYSTEM, ChatFonts.selected(context));
            MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.SYSTEM);
        });
    }

    private int dp(int value) {
        return Math.round(value * getInstrumentation().getTargetContext().getResources().getDisplayMetrics().density);
    }
}
