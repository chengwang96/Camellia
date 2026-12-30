package app.camellia.mobile;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.test.InstrumentationTestCase;

public class LineIconTest extends InstrumentationTestCase {
    public void testSettingsRowsHaveDistinctGlyphsAtPhoneSize() {
        // Include the fallback plus so a missing drawing also fails this check.
        String[] kinds = {"plus", "key", "usage", "wifi", "sliders", "file", "bell", "phone", "download", "archive"};
        Bitmap[] icons = new Bitmap[kinds.length];
        try {
            for (int i = 0; i < kinds.length; i++) {
                icons[i] = Bitmap.createBitmap(42, 42, Bitmap.Config.ARGB_8888);
                LineIcon icon = LineIcon.settingsRow(kinds[i], Color.BLACK);
                icon.setBounds(0, 0, 42, 42);
                icon.draw(new Canvas(icons[i]));
                for (int j = 0; j < i; j++) {
                    assertFalse(kinds[i] + " duplicates " + kinds[j], icons[i].sameAs(icons[j]));
                }
            }
        } finally {
            for (Bitmap icon : icons) if (icon != null) icon.recycle();
        }
    }

    public void testFolderHasLowerCenteredProfile() {
        Bitmap bitmap = Bitmap.createBitmap(240, 240, Bitmap.Config.ARGB_8888);
        try {
            LineIcon icon = new LineIcon("folder", Color.BLACK);
            icon.setBounds(0, 0, 240, 240); icon.draw(new Canvas(bitmap));
            int left = 240, top = 240, right = -1, bottom = -1;
            for (int row = 0; row < 240; row++) for (int column = 0; column < 240; column++) {
                if (Color.alpha(bitmap.getPixel(column, row)) < 128) continue;
                left = Math.min(left, column); right = Math.max(right, column);
                top = Math.min(top, row); bottom = Math.max(bottom, row);
            }
            assertTrue("Folder width stays unchanged", right - left >= 204 && right - left <= 208);
            assertTrue("Folder is about 15 percent shorter", bottom - top >= 150 && bottom - top <= 155);
            assertTrue("Folder remains vertically centered", Math.abs((top + bottom) / 2f - 119.5f) <= 1);
        } finally { bitmap.recycle(); }
    }

    public void testPrimaryGlyphsUseSharedHairlineWeight() {
        String[] kinds = {"home", "sessions", "computer", "settings", "search", "folder", "new"};
        for (String kind : kinds) {
            Bitmap bitmap = Bitmap.createBitmap(240, 240, Bitmap.Config.ARGB_8888);
            try {
                LineIcon icon = new LineIcon(kind, Color.BLACK);
                icon.setBounds(0, 0, 240, 240); icon.draw(new Canvas(bitmap));
                int inked = 0;
                for (int row = 0; row < 240; row++) for (int column = 0; column < 240; column++)
                    if (Color.alpha(bitmap.getPixel(column, row)) >= 128) inked++;
                assertTrue(kind + " must draw a visible glyph", inked > 250);
                assertTrue(kind + " must stay lighter than a filled symbol", inked < 14_000);
            } finally { bitmap.recycle(); }
        }
    }

}
