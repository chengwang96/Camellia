package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.test.InstrumentationTestCase;
import android.text.Selection;
import android.text.Spannable;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;
import java.util.ArrayList;
import java.util.List;

/** Proves that adjacent Markdown prose can be selected as one continuous passage. */
public class MarkdownSelectionLayoutTest extends InstrumentationTestCase {
    public void testAdjacentBulletProseCanShareOneSelection() {
        Activity activity = getInstrumentation().startActivitySync(
            new Intent(getInstrumentation().getTargetContext(), MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            getInstrumentation().runOnMainSync(() -> {
                String source = "- Hongbin Han: han@example.edu.cn\n"
                    + "- Xiang Li: xli60@mgh.harvard.edu\n"
                    + "- Yixuan Yuan: yxyuan@ee.cuhk.edu.hk";
                View rendered = new MarkdownView(activity, Color.BLACK, Color.GRAY, Color.LTGRAY, Color.BLUE).render(source);
                List<TextView> prose = new ArrayList<>();
                collect(rendered, prose);
                int selectable = 0; boolean allThree = false;
                StringBuilder texts = new StringBuilder();
                for (TextView view : prose) {
                    if (!view.isTextSelectable()) continue;
                    String text = view.getText().toString();
                    if (!text.contains("Hongbin Han") && !text.contains("Xiang Li") && !text.contains("Yixuan Yuan")) continue;
                    selectable++; texts.append('[').append(text.replace('\n', '|')).append(']');
                    allThree = text.contains("Hongbin Han") && text.contains("Xiang Li") && text.contains("Yixuan Yuan");
                }
                assertEquals("The three adjacent bullet lines must belong to one selectable surface: " + texts, 1, selectable);
                assertTrue("All three adjacent bullet lines must share that surface", allThree);
            });
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    private void collect(View view, List<TextView> result) {
        if (view instanceof TextView) result.add((TextView) view);
        if (view instanceof ViewGroup)
            for (int index = 0; index < ((ViewGroup) view).getChildCount(); index++)
                collect(((ViewGroup) view).getChildAt(index), result);
    }
}
