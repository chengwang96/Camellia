package app.camellia.mobile;

import android.app.Activity;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.PopupWindow;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;

public class RemoteSettingsTest extends InstrumentationTestCase {
    private static void field(Activity activity, String name, Object value) throws Exception {
        var field = MainActivity.class.getDeclaredField(name); field.setAccessible(true); field.set(activity, value);
    }
    private static Object field(Object target, String name) throws Exception {
        var field = target.getClass().getDeclaredField(name); field.setAccessible(true); return field.get(target);
    }
    public void testRemoteSearchOpensFromHeaderWithoutABottomDock() throws Exception {
        Activity activity = getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    field(activity, "credentials", new JSONObject()
                        .put("address", "http://100.80.1.2:43127").put("token", "a".repeat(43)));
                    var list = MainActivity.class.getDeclaredMethod("listScreen"); list.setAccessible(true); list.invoke(activity);
                    View root = activity.getWindow().getDecorView();
                    LinearLayout bar = root.findViewWithTag("remoteSearchBar");
                    assertEquals(View.GONE, bar.getVisibility());
                    assertNull(root.findViewWithTag("searchBarDock"));
                    assertNull(root.findViewWithTag("searchBarFade"));
                    root.findViewWithTag("remoteSearchButton").performClick();
                    assertEquals(View.VISIBLE, bar.getVisibility());
                    ChatStyle style = new ChatStyle(activity);
                    assertNotNull(bar.getBackground());
                    assertEquals(style.dp(4), bar.getElevation(), 0f); assertEquals(style.dp(1), bar.getTranslationZ(), 0f);
                    assertTrue(root.findViewWithTag("remoteSearchInput").hasFocus());
                    root.findViewWithTag("remoteSearchClose").performClick();
                    assertEquals(View.GONE, bar.getVisibility());
                    assertFalse(root.findViewWithTag("remoteSearchInput").hasFocus());
                } catch (Exception error) { throw new AssertionError(error); }
            });
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
            getInstrumentation().waitForIdleSync();
        }
    }

    public void testRemoteTitleFollowsSnapshotsWithoutRebuildingComposer() throws Exception {
        Activity activity = getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    String id = "12345678-1234-1234-1234-123456789abc";
                    field(activity, "conversationId", id);
                    field(activity, "conversationTitle", "New session");
                    field(activity, "credentials", new JSONObject());
                    var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
                    var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true);
                    View root = activity.getWindow().getDecorView();
                    TextView heading = root.findViewWithTag("pageTitle");
                    android.widget.EditText composer = (android.widget.EditText) field(activity, "composer");
                    composer.setText("Unsent draft"); composer.setSelection(4);
                    assertEquals("New session", heading.getText().toString());
                    JSONObject conversation = new JSONObject().put("id", id).put("seq", 1).put("title", "Generated title");
                    JSONObject snapshot = new JSONObject().put("instanceId", "preview").put("cursor", 2).put("permission", "control")
                        .put("conversation", conversation).put("messages", new JSONArray()).put("nextBefore", JSONObject.NULL);
                    apply.invoke(activity, snapshot);
                    assertEquals("Generated title", heading.getText().toString());
                    assertEquals("Generated title", field(activity, "conversationTitle"));
                    conversation.put("title", "Stale title"); snapshot.put("cursor", 1); apply.invoke(activity, snapshot);
                    assertEquals("Generated title", heading.getText().toString());
                    conversation.put("title", "Manual title"); snapshot.put("cursor", 3); apply.invoke(activity, snapshot);
                    assertEquals("Manual title", heading.getText().toString());
                    assertEquals("Manual title", field(activity, "conversationTitle"));
                    conversation.put("id", "another-conversation").put("title", "Wrong title");
                    snapshot.put("cursor", 4); apply.invoke(activity, snapshot);
                    assertEquals("Manual title", heading.getText().toString());
                    assertSame(composer, field(activity, "composer"));
                    assertEquals("Unsent draft", composer.getText().toString());
                    assertEquals(4, composer.getSelectionStart());
                } catch (Exception error) { throw new AssertionError(error); }
            });
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
            getInstrumentation().waitForIdleSync();
        }
    }

    public void testAttachmentSheetDoesNotDuplicateTheSafetyLevel() throws Exception {
        Activity activity = getInstrumentation().startActivitySync(new Intent(
            getInstrumentation().getTargetContext(), MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    field(activity, "credentials", new JSONObject()
                        .put("address", "http://100.80.1.2:43127").put("token", "a".repeat(43)));
                    field(activity, "conversationId", "12345678-1234-1234-1234-123456789abc");
                    field(activity, "connected", true);
                    field(activity, "controlAllowed", true);
                    var detail = MainActivity.class.getDeclaredMethod("detailScreen");
                    detail.setAccessible(true); detail.invoke(activity);
                    var attach = MainActivity.class.getDeclaredMethod("pickImage");
                    attach.setAccessible(true); attach.invoke(activity);

                    View root = activity.getWindow().getDecorView();
                    assertNotNull("Permission stays beside the attachment action",
                        root.findViewWithTag("remotePermissionPicker"));
                    android.app.Dialog dialog = (android.app.Dialog) field(activity, "computerDialog");
                    View sheet = dialog.getWindow().getDecorView();
                    assertNull("Safety level must not be duplicated inside the attachment sheet",
                        sheet.findViewWithTag("attachPermission"));
                    assertNotNull(sheet.findViewWithTag("attachArtifacts"));
                    dialog.dismiss();
                } catch (Exception error) {
                    throw new AssertionError(error);
                }
            });
        } finally {
            getInstrumentation().runOnMainSync(activity::finish);
        }
    }

    public void testRemoteComposerSettingsAndNeutralTitles() throws Exception {
        Activity activity = getInstrumentation().startActivitySync(new Intent(getInstrumentation().getTargetContext(), MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    String id = "12345678-1234-1234-1234-123456789abc";
                    field(activity, "conversationId", id);
                    field(activity, "credentials", new JSONObject());
                    var detail = MainActivity.class.getDeclaredMethod("detailScreen"); detail.setAccessible(true); detail.invoke(activity);
                    var apply = MainActivity.class.getDeclaredMethod("applySnapshot", JSONObject.class); apply.setAccessible(true);
                    JSONObject settings = new JSONObject().put("model", "test-model").put("thinking", "high").put("permissionMode", "auto").put("editable", true).put("version", "one")
                        .put("models", new JSONArray().put(new JSONObject().put("id", "test-model").put("thinking", new JSONArray().put("high")))
                            .put(new JSONObject().put("id", "second-model").put("thinking", new JSONArray())));
                    JSONObject snapshot = new JSONObject().put("instanceId", "preview").put("cursor", 1).put("permission", "control").put("settings", settings)
                        .put("conversation", new JSONObject().put("id", id).put("seq", 0)).put("messages", new JSONArray()).put("nextBefore", JSONObject.NULL);
                    apply.invoke(activity, snapshot);
                    View root = activity.getWindow().getDecorView();
                    assertTrue(root.findViewWithTag("remoteModelPicker").isEnabled());
                    assertTrue(root.findViewWithTag("remotePermissionPicker").isEnabled());
                    settings.put("editable", false); snapshot.put("cursor", 2); apply.invoke(activity, snapshot);
                    assertFalse(root.findViewWithTag("remoteModelPicker").isEnabled());
                    settings.put("editable", true); snapshot.put("cursor", 3); apply.invoke(activity, snapshot);
                    var card = MainActivity.class.getDeclaredMethod("conversationCard", JSONObject.class, boolean.class); card.setAccessible(true);
                    JSONObject conversation = new JSONObject().put("title", "Same title").put("activity", "running");
                    LinearLayout running = (LinearLayout) card.invoke(activity, conversation, false);
                    conversation.put("activity", "idle"); LinearLayout idle = (LinearLayout) card.invoke(activity, conversation, false);
                    assertEquals(((TextView) idle.findViewWithTag("conversationRowTitle")).getCurrentTextColor(),
                        ((TextView) running.findViewWithTag("conversationRowTitle")).getCurrentTextColor());
                } catch (Exception error) { throw new AssertionError(error); }
            });
            getInstrumentation().waitForIdleSync();
            getInstrumentation().runOnMainSync(() -> {
                try {
                    View anchor = activity.getWindow().getDecorView().findViewWithTag("remoteModelPicker");
                    anchor.performClick();
                    RemoteSettingsPopup selector = (RemoteSettingsPopup) field(activity, "settingsPopup");
                    PopupWindow popup = (PopupWindow) field(selector, "popup");
                    assertTrue(popup.isShowing());
                    View panel = popup.getContentView();
                    assertTrue(panel instanceof PopupSurface);
                    assertNotNull(((TextView) anchor).getCompoundDrawablesRelative()[2]);
                    View second = panel.findViewWithTag("remoteModelOption:second-model"); assertNotNull(second);
                    assertTrue(second.getBackground() instanceof android.graphics.drawable.RippleDrawable);
                    panel.findViewWithTag("remoteThinkingSettings").performClick();
                    LinearLayout back = (LinearLayout) panel.findViewWithTag("remoteThinkingBack");
                    assertFalse(((TextView) ((LinearLayout) back.getChildAt(0)).getChildAt(0)).getText().toString().startsWith("‹"));
                    assertTrue(back.getChildAt(back.getChildCount() - 1) instanceof android.widget.ImageView);
                    assertTrue(panel.findViewWithTag("remoteThinkingOption:high").isSelected());
                    selector.dismiss();
                    activity.getWindow().getDecorView().findViewWithTag("remotePermissionPicker").performClick();
                    selector = (RemoteSettingsPopup) field(activity, "settingsPopup"); popup = (PopupWindow) field(selector, "popup");
                    assertTrue(popup.getContentView().findViewWithTag("remotePermissionOption:auto").isSelected());
                    assertNotNull(popup.getContentView().findViewWithTag("remotePermissionOption:full"));
                } catch (Exception error) { throw new AssertionError(error); }
            });
            getInstrumentation().waitForIdleSync();
            android.graphics.Bitmap image = getInstrumentation().getUiAutomation().takeScreenshot();
            try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalCacheDir(), "remote-settings.png"))) {
                image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
            }
            image.recycle();
        } finally { getInstrumentation().runOnMainSync(activity::finish); }
    }
}
