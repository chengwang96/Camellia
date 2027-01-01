package app.camellia.mobile;

import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.drawable.Drawable;

final class LineIcon extends Drawable {
    private final String kind;
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);

    LineIcon(String kind, int color) {
        this.kind = kind; paint.setColor(color); paint.setStyle(Paint.Style.STROKE);
        // The icon family is a quiet drawing, not a status indicator: a
        // consistent hairline with softly squared ends stays crisp at the
        // 18-24dp sizes used by rows, navigation and toolbars.
        paint.setStrokeWidth(1.55f); paint.setStrokeCap(Paint.Cap.SQUARE); paint.setStrokeJoin(Paint.Join.ROUND);
    }

    // Only the leading icons in the settings list use rounded terminals.
    static LineIcon settingsRow(String kind, int color) {
        LineIcon icon = new LineIcon(kind, color);
        icon.paint.setStrokeWidth(1.6f);
        icon.paint.setStrokeCap(Paint.Cap.ROUND);
        return icon;
    }

    @Override protected boolean onLevelChange(int level) {
        if (!kind.equals("voice")) return false;
        invalidateSelf();
        return true;
    }

    @Override public void draw(Canvas canvas) {
        canvas.save(); canvas.translate(getBounds().left, getBounds().top);
        canvas.scale(getBounds().width() / 24f, getBounds().height() / 24f);
        Path path = new Path();
        switch (kind) {
            case "voice":
                for (int i = -2; i <= 2; i++) {
                    float radius = (3 - Math.abs(i)) * (1 + getLevel() / 5000f);
                    canvas.drawLine(12 + 4 * i, 12 - radius, 12 + 4 * i, 12 + radius, paint);
                }
                break;
            case "refresh":
                canvas.drawArc(4, 4, 20, 20, 45, 285, false, paint);
                path.moveTo(20, 3); path.lineTo(20, 9); path.lineTo(14, 9); canvas.drawPath(path, paint); break;
            case "mesh":
                paint.setStyle(Paint.Style.FILL);
                for (int y = 4; y <= 20; y += 8)
                    for (int x = 4; x <= 20; x += 8) canvas.drawCircle(x, y, 2, paint);
                paint.setStyle(Paint.Style.STROKE);
                break;
            case "laptop":
                canvas.drawRoundRect(4, 4, 20, 17, 2, 2, paint);
                canvas.drawLine(1, 20, 23, 20, paint); break;
            case "home":
                path.moveTo(3, 11); path.lineTo(12, 3.5f); path.lineTo(21, 11);
                path.moveTo(5.5f, 9.5f); path.lineTo(5.5f, 20.5f); path.lineTo(18.5f, 20.5f);
                path.lineTo(18.5f, 9.5f);
                path.moveTo(9.5f, 20.5f); path.lineTo(9.5f, 14.5f); path.lineTo(14.5f, 14.5f);
                path.lineTo(14.5f, 20.5f); canvas.drawPath(path, paint); break;
            case "sessions":
                path.moveTo(4, 6); path.lineTo(20, 6);
                path.moveTo(4, 12); path.lineTo(20, 12);
                path.moveTo(4, 18); path.lineTo(15, 18); canvas.drawPath(path, paint); break;
            case "scan-qr":
                path.moveTo(3, 8); path.lineTo(3, 3); path.lineTo(8, 3);
                path.moveTo(16, 3); path.lineTo(21, 3); path.lineTo(21, 8);
                path.moveTo(21, 16); path.lineTo(21, 21); path.lineTo(16, 21);
                path.moveTo(8, 21); path.lineTo(3, 21); path.lineTo(3, 16);
                canvas.drawPath(path, paint); canvas.drawLine(7, 12, 17, 12, paint); break;
            case "keypad":
                canvas.drawRoundRect(2, 5, 22, 19, 3, 3, paint);
                paint.setStyle(Paint.Style.FILL);
                for (int y = 9; y <= 15; y += 6)
                    for (int x = 6; x <= 18; x += 6) canvas.drawCircle(x, y, 1, paint);
                paint.setStyle(Paint.Style.STROKE);
                break;
            case "edit":
                path.moveTo(4, 16); path.lineTo(16, 4); path.lineTo(20, 8); path.lineTo(8, 20); path.lineTo(3, 21); path.close();
                path.moveTo(14, 6); path.lineTo(18, 10); canvas.drawPath(path, paint); break;
            case "select":
                for (int row = 0; row < 3; row++) {
                    float top = 5 + row * 7;
                    path.moveTo(3, top); path.lineTo(5, top + 2); path.lineTo(8, top - 2);
                    path.moveTo(12, top); path.lineTo(21, top);
                }
                canvas.drawPath(path, paint); break;
            case "pin":
                path.moveTo(7, 3); path.lineTo(17, 3); path.moveTo(9, 3); path.lineTo(9, 9);
                path.lineTo(5, 14); path.lineTo(19, 14); path.lineTo(15, 9); path.lineTo(15, 3);
                path.moveTo(12, 14); path.lineTo(12, 22); canvas.drawPath(path, paint); break;
            case "branch":
                canvas.drawCircle(6, 4, 2, paint); canvas.drawCircle(6, 20, 2, paint); canvas.drawCircle(18, 4, 2, paint);
                path.moveTo(6, 6); path.lineTo(6, 18); path.moveTo(18, 6); path.lineTo(18, 9); path.quadTo(18, 13, 6, 13); canvas.drawPath(path, paint); break;
            case "delete":
                path.moveTo(3, 6); path.lineTo(21, 6); path.moveTo(9, 3); path.lineTo(15, 3);
                path.moveTo(6, 6); path.lineTo(7, 21); path.lineTo(17, 21); path.lineTo(18, 6);
                path.moveTo(10, 10); path.lineTo(10, 17); path.moveTo(14, 10); path.lineTo(14, 17);
                canvas.drawPath(path, paint); break;
            case "code-nowrap":
                path.moveTo(12, 3); path.lineTo(12, 8); path.moveTo(12, 16); path.lineTo(12, 21);
                path.moveTo(3, 12); path.lineTo(21, 12); path.moveTo(17, 8); path.lineTo(21, 12); path.lineTo(17, 16);
                canvas.drawPath(path, paint); break;
            case "code-wrap":
                path.moveTo(21, 3); path.lineTo(21, 21); path.moveTo(3, 7); path.lineTo(11, 7);
                path.cubicTo(16.33f, 7, 16.33f, 15, 11, 15); path.lineTo(3, 15);
                path.moveTo(7, 11); path.lineTo(3, 15); path.lineTo(7, 19);
                canvas.drawPath(path, paint); break;
            case "copy":
                canvas.drawRoundRect(8, 8, 21, 21, 2.5f, 2.5f, paint);
                path.moveTo(5, 16); path.lineTo(4, 16); path.quadTo(2, 16, 2, 14); path.lineTo(2, 4);
                path.quadTo(2, 2, 4, 2); path.lineTo(14, 2); path.quadTo(16, 2, 16, 4); path.lineTo(16, 5);
                canvas.drawPath(path, paint); break;
            case "share":
                canvas.drawCircle(18, 5, 2.2f, paint);
                canvas.drawCircle(6, 12, 2.2f, paint);
                canvas.drawCircle(18, 19, 2.2f, paint);
                path.moveTo(8, 11); path.lineTo(16, 6);
                path.moveTo(8, 13); path.lineTo(16, 18);
                canvas.drawPath(path, paint); break;
            case "download":
                path.moveTo(12, 3); path.lineTo(12, 15);
                path.moveTo(7, 10); path.lineTo(12, 15); path.lineTo(17, 10);
                path.moveTo(4, 20); path.lineTo(20, 20);
                canvas.drawPath(path, paint); break;
            case "shield":
                path.moveTo(12, 2); path.lineTo(21, 6); path.lineTo(20, 15); path.quadTo(18, 20, 12, 23);
                path.quadTo(6, 20, 4, 15); path.lineTo(3, 6); path.close(); canvas.drawPath(path, paint);
                canvas.drawLine(8, 12, 11, 15, paint); canvas.drawLine(11, 15, 16, 9, paint); break;
            case "usage":
                canvas.drawArc(3, 3, 21, 21, 135, 270, false, paint);
                canvas.drawLine(12, 12, 16, 8, paint);
                canvas.drawLine(8, 20, 16, 20, paint); break;
            case "bell":
                path.moveTo(6, 9); path.cubicTo(6, .6f, 18, .6f, 18, 9);
                path.quadTo(18, 13, 20, 15.5f); path.quadTo(21, 17, 19, 17);
                path.lineTo(5, 17); path.quadTo(3, 17, 4, 15.5f);
                path.quadTo(6, 13, 6, 9); path.close(); canvas.drawPath(path, paint);
                canvas.drawArc(9, 16, 15, 22, 45, 90, false, paint); break;
            case "wifi":
                path.moveTo(3, 9); path.quadTo(12, 0, 21, 9);
                path.moveTo(6.5f, 13); path.quadTo(12, 7, 17.5f, 13);
                path.moveTo(9.5f, 17); path.quadTo(12, 14, 14.5f, 17);
                canvas.drawPath(path, paint);
                canvas.drawCircle(12, 20, 1.1f, paint); break;
            case "key":
                canvas.drawCircle(8, 8, 4.5f, paint); path.moveTo(11.5f, 11.5f); path.lineTo(21, 21); path.moveTo(16, 16); path.lineTo(19, 13);
                path.moveTo(18.5f, 18.5f); path.lineTo(21.5f, 15.5f); canvas.drawPath(path, paint); break;
            case "archive":
                canvas.drawRoundRect(3, 3, 21, 8, 1.5f, 1.5f, paint); path.moveTo(5, 8); path.lineTo(5, 21); path.lineTo(19, 21); path.lineTo(19, 8);
                path.moveTo(9, 12); path.lineTo(15, 12); canvas.drawPath(path, paint); break;
            case "moon":
                path.moveTo(20.8f, 14.4f); path.cubicTo(13, 18, 6, 11, 9.6f, 3.2f);
                path.cubicTo(-1, 6, 2, 23, 14, 21); path.quadTo(19, 20, 20.8f, 14.4f);
                canvas.drawPath(path, paint); break;
            case "appearance":
                canvas.drawCircle(12, 12, 4, paint);
                for (int index = 0; index < 8; index++) {
                    double angle = index * Math.PI / 4;
                    canvas.drawLine(12 + (float) Math.cos(angle) * 8, 12 + (float) Math.sin(angle) * 8,
                        12 + (float) Math.cos(angle) * 10, 12 + (float) Math.sin(angle) * 10, paint);
                }
                break;
            case "language":
                canvas.drawCircle(12, 12, 9, paint); canvas.drawOval(8, 3, 16, 21, paint); canvas.drawLine(3, 12, 21, 12, paint); break;
            case "close": canvas.drawLine(6, 6, 18, 18, paint); canvas.drawLine(18, 6, 6, 18, paint); break;
            case "play":
                path.moveTo(8, 5); path.lineTo(19, 12); path.lineTo(8, 19); path.close();
                canvas.drawPath(path, paint); break;
            case "pause":
                canvas.drawLine(9, 6, 9, 18, paint); canvas.drawLine(15, 6, 15, 18, paint); break;
            case "back": path.moveTo(15, 4); path.lineTo(7, 12); path.lineTo(15, 20); canvas.drawPath(path, paint); break;
            case "calendar-add":
                canvas.drawRoundRect(3, 5, 21, 21, 2, 2, paint);
                canvas.drawLine(7, 3, 7, 7, paint); canvas.drawLine(17, 3, 17, 7, paint);
                canvas.drawLine(3, 10, 21, 10, paint);
                canvas.drawLine(12, 13, 12, 18, paint); canvas.drawLine(9.5f, 15.5f, 14.5f, 15.5f, paint); break;
            case "search": canvas.drawCircle(10.5f, 10.5f, 6.5f, paint); canvas.drawLine(16, 16, 21, 21, paint); break;
            case "folder":
                path.moveTo(3, 18); path.lineTo(3, 7); path.quadTo(3, 5.2f, 5, 5.2f); path.lineTo(10, 5.2f); path.lineTo(13, 7.8f); path.lineTo(19, 7.8f); path.quadTo(21, 7.8f, 21, 9.5f);
                path.moveTo(3, 18); path.lineTo(6, 10.3f); path.lineTo(22, 10.3f); path.lineTo(19, 18.8f); path.lineTo(3, 18.8f); canvas.drawPath(path, paint); break;
            case "check": path.moveTo(4, 12); path.lineTo(9, 17); path.lineTo(20, 6); canvas.drawPath(path, paint); break;
            case "clock":
                canvas.drawCircle(12, 12, 8, paint);
                path.moveTo(12, 7.5f); path.lineTo(12, 12); path.lineTo(15.5f, 14);
                canvas.drawPath(path, paint); break;
            case "switch-computer":
                canvas.drawRoundRect(3, 3, 18, 14, 2, 2, paint); canvas.drawLine(10.5f, 14, 10.5f, 18, paint);
                path.moveTo(5, 18); path.lineTo(15, 18); path.moveTo(18, 17); path.lineTo(21, 20); path.lineTo(18, 23);
                path.moveTo(21, 20); path.lineTo(12, 20); canvas.drawPath(path, paint); break;
            case "sidebar": canvas.drawRoundRect(3, 4, 21, 20, 2, 2, paint); canvas.drawLine(9, 4, 9, 20, paint); break;
            case "computer": canvas.drawRoundRect(4, 3, 20, 15, 2, 2, paint); canvas.drawLine(12, 15, 12, 20, paint); canvas.drawLine(7, 20, 17, 20, paint); break;
            case "terminal":
                canvas.drawRoundRect(3, 4, 21, 20, 2.5f, 2.5f, paint);
                path.moveTo(7, 9); path.lineTo(10.5f, 12); path.lineTo(7, 15);
                path.moveTo(13, 15); path.lineTo(17, 15);
                canvas.drawPath(path, paint); break;
            case "file":
                path.moveTo(5, 2); path.lineTo(14, 2); path.lineTo(20, 8); path.lineTo(20, 22); path.lineTo(5, 22); path.close();
                path.moveTo(14, 2); path.lineTo(14, 8); path.lineTo(20, 8); path.moveTo(8, 13); path.lineTo(16, 13);
                path.moveTo(8, 17); path.lineTo(14, 17); canvas.drawPath(path, paint); break;
            case "eye":
                path.moveTo(2, 12); path.quadTo(12, 0, 22, 12);
                path.quadTo(12, 24, 2, 12); path.close();
                canvas.drawPath(path, paint); canvas.drawCircle(12, 12, 2.8f, paint); break;
            case "open-file":
                path.moveTo(13, 4); path.lineTo(20, 4); path.lineTo(20, 11);
                path.moveTo(20, 4); path.lineTo(10, 14);
                path.moveTo(9, 5); path.lineTo(4, 5); path.lineTo(4, 20);
                path.lineTo(19, 20); path.lineTo(19, 15); canvas.drawPath(path, paint); break;
            case "image":
                canvas.drawRoundRect(3, 4, 21, 20, 2.5f, 2.5f, paint);
                canvas.drawCircle(8.5f, 9, 1.6f, paint);
                path.moveTo(4.5f, 17.5f); path.lineTo(10, 12); path.lineTo(14, 16); path.lineTo(16.5f, 13.5f); path.lineTo(19.5f, 17.5f);
                canvas.drawPath(path, paint); break;
            case "camera":
                canvas.drawRoundRect(3, 7, 21, 20, 3, 3, paint);
                path.moveTo(8.5f, 7); path.lineTo(10, 4); path.lineTo(14, 4); path.lineTo(15.5f, 7); canvas.drawPath(path, paint);
                canvas.drawCircle(12, 13.5f, 4, paint); break;
            case "phone": canvas.drawRoundRect(6, 2, 18, 22, 3, 3, paint); canvas.drawLine(10, 18, 14, 18, paint); break;
            case "sliders":
                path.moveTo(4, 6); path.lineTo(6, 6); path.moveTo(10, 6); path.lineTo(20, 6);
                path.moveTo(4, 12); path.lineTo(14, 12); path.moveTo(18, 12); path.lineTo(20, 12);
                path.moveTo(4, 18); path.lineTo(8, 18); path.moveTo(12, 18); path.lineTo(20, 18);
                canvas.drawPath(path, paint);
                canvas.drawCircle(8, 6, 2.1f, paint);
                canvas.drawCircle(16, 12, 2.1f, paint);
                canvas.drawCircle(10, 18, 2.1f, paint); break;
            case "settings":
                path.moveTo(4.5f, 7); path.lineTo(19.5f, 7);
                path.moveTo(4.5f, 12); path.lineTo(19.5f, 12);
                path.moveTo(4.5f, 17); path.lineTo(19.5f, 17);
                canvas.drawPath(path, paint);
                canvas.drawCircle(8, 7, 2.1f, paint);
                canvas.drawCircle(16, 12, 2.1f, paint);
                canvas.drawCircle(10, 17, 2.1f, paint); break;
            case "more":
                canvas.drawCircle(5, 12, .8f, paint); canvas.drawCircle(12, 12, .8f, paint); canvas.drawCircle(19, 12, .8f, paint); break;
            case "new":
                canvas.drawCircle(12, 12, 8.5f, paint);
                canvas.drawLine(8, 12, 16, 12, paint);
                canvas.drawLine(12, 8, 12, 16, paint); break;
            case "down": path.moveTo(6, 9); path.lineTo(12, 15); path.lineTo(18, 9); canvas.drawPath(path, paint); break;
            case "up": path.moveTo(6, 15); path.lineTo(12, 9); path.lineTo(18, 15); canvas.drawPath(path, paint); break;
            case "right": path.moveTo(9, 6); path.lineTo(15, 12); path.lineTo(9, 18); canvas.drawPath(path, paint); break;
            default: canvas.drawLine(5, 12, 19, 12, paint); canvas.drawLine(12, 5, 12, 19, paint); break;
        }
        canvas.restore();
    }

    @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); invalidateSelf(); }
    @Override public void setColorFilter(ColorFilter filter) { paint.setColorFilter(filter); invalidateSelf(); }
    @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }

    int color() { return paint.getColor(); }
}
