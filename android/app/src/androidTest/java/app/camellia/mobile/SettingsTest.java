package app.camellia.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.test.InstrumentationTestCase;
import android.view.View;
import android.widget.EditText;
import android.widget.TextView;
import org.json.JSONObject;

public class SettingsTest extends InstrumentationTestCase {
    public void testHapticPreferencePersistsAndUpdatesExistingConversationRows() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        assertTrue(MobileHaptics.enabled(context));
        Activity activity = launch("general");
        try {
            ui(() -> {
                android.widget.Switch toggle = root(activity).findViewWithTag("preference:hapticFeedback");
                assertNotNull(toggle); assertTrue(toggle.isChecked());
                java.util.concurrent.atomic.AtomicInteger menus = new java.util.concurrent.atomic.AtomicInteger();
                ConversationRow row = new ConversationRow(activity, new ChatStyle(activity), false, "Test", "",
                    "testConversation", "testState", () -> {}, menus::incrementAndGet);
                toggle.performClick();
                assertFalse(MobileHaptics.enabled(context));
                assertTrue(row.performLongClick()); assertFalse(row.isHapticFeedbackEnabled());
                assertEquals(1, menus.get());
                ((View) toggle.getParent()).performClick();
                assertTrue(MobileHaptics.enabled(context));
                assertTrue(row.performLongClick()); assertTrue(row.isHapticFeedbackEnabled());
                assertEquals(2, menus.get());
                toggle.performClick();
            });
        } finally { ui(activity::finish); }
        Activity reopened = launch("general");
        try {
            ui(() -> {
                android.widget.Switch toggle = root(reopened).findViewWithTag("preference:hapticFeedback");
                assertFalse(toggle.isChecked()); assertFalse(MobileHaptics.enabled(reopened));
                ConversationRow row = new ConversationRow(reopened, new ChatStyle(reopened), false, "Test", "",
                    "testConversation", "testState", () -> {}, () -> {});
                assertFalse(row.isHapticFeedbackEnabled());
                toggle.performClick();
                assertTrue(row.performLongClick()); assertTrue(row.isHapticFeedbackEnabled());
                assertTrue(MobileHaptics.enabled(context));
            });
        } finally { ui(reopened::finish); }
    }

    public void testProtocolDropdownPreservesEditorDraftAndCancelDoesNotSave() throws Throwable {
        Activity activity = launch("providers");
        try {
            String before = new LocalChatFixture(activity).config().toString();
            ui(() -> root(activity).findViewWithTag("providerAdd").performClick());
            ui(() -> {
                AlertDialog editor = dialog(activity); View form = editor.getWindow().getDecorView();
                field(form, "providerName", "Unsaved provider"); field(form, "providerEndpoint", "https://example.com/v1");
                form.findViewWithTag("providerProtocol").performClick();
                try {
                    var member = SettingsActivity.class.getDeclaredField("choiceDropdown"); member.setAccessible(true);
                    ChoiceDropdown menu = (ChoiceDropdown) member.get(activity); assertTrue(menu.isShowing());
                    menu.panel.findViewWithTag("dropdownChoice:2").performClick();
                    assertNull(member.get(activity));
                } catch (Exception error) { throw new AssertionError(error); }
                assertTrue(editor.isShowing()); assertEquals("Dual", ((TextView) form.findViewWithTag("providerProtocol")).getText().toString());
                assertEquals("Unsaved provider", ((EditText) form.findViewWithTag("providerName")).getText().toString());
                editor.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
            });
            assertEquals(before, new LocalChatFixture(activity).config().toString());
            ui(() -> root(activity).findViewWithTag("providerAdd").performClick());
            ui(() -> {
                assertEquals("OpenAI", ((TextView) dialog(activity).getWindow().getDecorView().findViewWithTag("providerProtocol")).getText().toString());
                dialog(activity).getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
            });
        } finally { ui(activity::finish); }
    }

    public void testEnterPreferenceOffersThreeModes() throws Throwable {
        Activity activity = launch("general");
        try {
            ui(() -> {
                assertEquals("send", MobilePreferences.enterMode(activity));
                root(activity).findViewWithTag("preference:enterMode").performClick();
                AlertDialog choice = dialog(activity);
                View panel = choice.getWindow().getDecorView();
                assertNotNull(panel.findViewWithTag("settingsChoice:2"));
                assertNull(panel.findViewWithTag("settingsChoice:3"));
                assertTrue(panel.findViewWithTag("settingsChoice:0").isSelected());
                panel.findViewWithTag("settingsChoiceCancel").performClick();
                assertFalse(choice.isShowing());
                assertEquals("send", MobilePreferences.enterMode(activity));
            });
        } finally { ui(activity::finish); }
    }

    public void testPreferenceSheetsAppearanceAndAccessibility() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme); MobilePreferences.set(context, "language", "zh-CN");
            Activity activity = launch("general");
            try {
                ui(() -> {
                    for (String value : new String[]{"system", "light", "dark"}) {
                        View button = root(activity).findViewWithTag("appearance:" + value);
                        assertNotNull(button);
                        android.view.accessibility.AccessibilityNodeInfo info = button.createAccessibilityNodeInfo();
                        assertTrue(info.isCheckable()); assertEquals(value.equals(theme), info.isChecked());
                        assertTrue(info.isClickable()); info.recycle();
                        assertTrue(button.getHeight() >= Math.round(48 * activity.getResources().getDisplayMetrics().density));
                        assertTrue(button.getLeft() >= 0); assertTrue(button.getRight() <= ((View) button.getParent()).getWidth());
                    }
                });
                capture(activity, "settings-appearance-" + theme);
                for (String key : new String[]{"language", "enterMode"}) {
                    ui(() -> root(activity).findViewWithTag("preference:" + key).performClick());
                    if (key.equals("language")) {
                        ui(() -> {
                            try {
                                var field = SettingsActivity.class.getDeclaredField("choiceDropdown"); field.setAccessible(true);
                                ChoiceDropdown menu = (ChoiceDropdown) field.get(activity); assertTrue(menu.isShowing());
                                android.view.accessibility.AccessibilityNodeInfo info = menu.panel.findViewWithTag("dropdownChoice:1").createAccessibilityNodeInfo();
                                assertTrue(info.isCheckable()); assertTrue(info.isChecked()); assertTrue(info.isClickable()); info.recycle();
                            } catch (Exception error) { throw new AssertionError(error); }
                        });
                        capture(activity, "settings-choice-" + key + "-" + theme);
                        ui(() -> {
                            try { var field = SettingsActivity.class.getDeclaredField("choiceDropdown"); field.setAccessible(true); ((ChoiceDropdown) field.get(activity)).dismiss(); }
                            catch (Exception error) { throw new AssertionError(error); }
                        });
                        continue;
                    }
                    ui(() -> {
                        AlertDialog sheet = dialog(activity); View decor = sheet.getWindow().getDecorView();
                        View panel = decor.findViewWithTag("settingsChoicePanel"); assertNotNull(panel);
                        assertEquals(new SettingsStyle(activity).background, ((android.graphics.drawable.GradientDrawable) panel.getBackground()).getColor().getDefaultColor());
                        int selected = key.equals("language") ? 1 : 0;
                        View row = decor.findViewWithTag("settingsChoice:" + selected);
                        android.view.accessibility.AccessibilityNodeInfo info = row.createAccessibilityNodeInfo();
                        assertTrue(info.isCheckable()); assertTrue(info.isChecked()); assertTrue(info.isClickable()); info.recycle();
                        assertTrue(panel.getWidth() < activity.getResources().getDisplayMetrics().widthPixels);
                        assertTrue(decor.findViewWithTag("settingsChoiceCancel").getHeight() >= Math.round(48 * activity.getResources().getDisplayMetrics().density));
                    });
                    capture(activity, "settings-choice-" + key + "-" + theme);
                    ui(() -> dialog(activity).cancel());
                }
            } finally { ui(activity::finish); }
        }
    }

    public void testChoiceSheetSelectsOnceAndCancelDoesNotSelect() throws Throwable {
        Activity activity = launch("general");
        try {
            ui(() -> {
                int[] chosen = {-1};
                SettingsChoiceDialog sheet = new SettingsChoiceDialog(activity, "Enter key", new String[]{"Send", "Newline", "Button only"}, 0, "Cancel", value -> chosen[0] = value);
                sheet.show(); sheet.getWindow().getDecorView().findViewWithTag("settingsChoiceCancel").performClick();
                assertEquals(-1, chosen[0]); assertFalse(sheet.isShowing());
                sheet.show(); sheet.getWindow().getDecorView().findViewWithTag("settingsChoice:0").performClick();
                assertEquals(-1, chosen[0]); assertFalse(sheet.isShowing());
                sheet.show(); sheet.getWindow().getDecorView().findViewWithTag("settingsChoice:2").performClick();
                assertEquals(2, chosen[0]); assertFalse(sheet.isShowing());
            });
        } finally { ui(activity::finish); }
    }

    @Override protected void setUp() throws Exception {
        super.setUp();
        LocalChatFixture.clear(getInstrumentation().getTargetContext());
        getInstrumentation().getTargetContext().getSharedPreferences("mobile-preferences", 0).edit().clear().commit();
    }

    @Override protected void tearDown() throws Exception {
        LocalChatFixture.clear(getInstrumentation().getTargetContext());
        getInstrumentation().getTargetContext().getSharedPreferences("mobile-preferences", 0).edit().clear().commit();
        super.tearDown();
    }

    public void testManualProviderValidationEditAndClipboardRoundTrip() throws Throwable {
        Activity activity = launch("providers");
        try {
            ui(() -> root(activity).findViewWithTag("providerAdd").performClick());
            ui(() -> {
                AlertDialog dialog = dialog(activity); View form = dialog.getWindow().getDecorView();
                assertEquals(0, dialog.getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_SECURE);
                field(form, "providerName", "Phone API"); field(form, "providerEndpoint", "http://unsafe.example/v1");
                field(form, "providerKeys", "test-secret\nsecond-secret"); field(form, "providerModels", "phone-model=upstream-model\nother-model");
                EditText keyInput = form.findViewWithTag("providerKeys");
                assertEquals("•••••••••••\n•••••••••••••", keyInput.getTransformationMethod().getTransformation(keyInput.getText(), keyInput).toString());
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick(); assertTrue(dialog.isShowing());
                field(form, "providerEndpoint", "https://example.com/v1"); dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            });
            ui(() -> assertFalse(dialog(activity).isShowing()));
            LocalChatFixture store = new LocalChatFixture(activity);
            assertEquals(2, LocalChatConfig.routes(store.config()).size());
            assertEquals("test-secret", LocalChatConfig.routes(store.config()).get(0).key);
            assertEquals("upstream-model", LocalChatConfig.routes(store.config()).get(0).model);
            ui(() -> {
                android.widget.Switch enabled = root(activity).findViewWithTag("providerEnabled:0");
                assertTrue(enabled.isChecked()); enabled.setChecked(false);
            });
            assertTrue(LocalChatConfig.routes(new LocalChatFixture(activity).config()).isEmpty());
            ui(() -> ((android.widget.Switch) root(activity).findViewWithTag("providerEnabled:0")).setChecked(true));
            assertEquals(2, LocalChatConfig.routes(new LocalChatFixture(activity).config()).size());
            String providerId = store.config().getJSONArray("providers").getJSONObject(0).getString("id");
            ui(() -> root(activity).findViewWithTag("providerEdit:0").performClick());
            ui(() -> {
                AlertDialog dialog = dialog(activity); View form = dialog.getWindow().getDecorView();
                assertEquals(0, dialog.getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_SECURE);
                assertEquals("", ((EditText) form.findViewWithTag("providerKeys")).getText().toString());
                field(form, "providerName", "Edited API"); dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            });
            ui(() -> assertFalse(dialog(activity).isShowing()));
            store = new LocalChatFixture(activity);
            assertEquals(providerId, store.config().getJSONArray("providers").getJSONObject(0).getString("id"));
            assertEquals(2, store.config().getJSONArray("providers").getJSONObject(0).getJSONArray("keys").length());
            ui(() -> root(activity).findViewWithTag("providerEdit:0").performClick());
            ui(() -> {
                AlertDialog edit = dialog(activity);
                ((android.widget.Switch) edit.getWindow().getDecorView().findViewWithTag("providerKeyEnabled:0")).setChecked(false);
                edit.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
            });
            assertEquals("test-secret", LocalChatConfig.routes(new LocalChatFixture(activity).config()).get(0).key);
            ui(() -> root(activity).findViewWithTag("providerEdit:0").performClick());
            ui(() -> {
                AlertDialog edit = dialog(activity);
                ((android.widget.Switch) edit.getWindow().getDecorView().findViewWithTag("providerKeyEnabled:0")).setChecked(false);
                edit.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            });
            assertEquals("second-secret", LocalChatConfig.routes(new LocalChatFixture(activity).config()).get(0).key);
            ui(() -> root(activity).findViewWithTag("providerEdit:0").performClick());
            ui(() -> {
                AlertDialog edit = dialog(activity);
                android.widget.Switch first = edit.getWindow().getDecorView().findViewWithTag("providerKeyEnabled:0");
                assertFalse(first.isChecked()); first.setChecked(true);
                edit.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            });
            assertEquals("test-secret", LocalChatConfig.routes(new LocalChatFixture(activity).config()).get(0).key);
            String[] copied = new String[1];
            ui(() -> root(activity).findViewWithTag("providerExport").performClick());
            ui(() -> dialog(activity).getButton(AlertDialog.BUTTON_POSITIVE).performClick());
            ui(() -> {
                ClipboardManager clipboard = (ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE);
                assertTrue(clipboard.hasPrimaryClip());
                copied[0] = clipboard.getPrimaryClip().getItemAt(0).getText().toString();
                assertTrue(clipboard.getPrimaryClipDescription().getExtras().getBoolean("android.content.extra.IS_SENSITIVE"));
            });
            assertEquals(2, LocalChatConfig.routes(LocalChatConfig.parse(copied[0])).size());
            ui(() -> root(activity).findViewWithTag("providerImport").performClick());
            ui(() -> {
                AlertDialog dialog = dialog(activity); View form = dialog.getWindow().getDecorView();
                field(form, "providerImportText", "bad json"); dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick(); assertTrue(dialog.isShowing());
                field(form, "providerImportText", copied[0]); dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            });
            ui(() -> assertFalse(dialog(activity).isShowing()));
            assertEquals("Edited API", new LocalChatFixture(activity).config().getJSONArray("providers").getJSONObject(0).getString("name"));
            ui(() -> ((ClipboardManager) activity.getSystemService(Context.CLIPBOARD_SERVICE)).setPrimaryClip(android.content.ClipData.newPlainText("", "")));
        } finally { ui(activity::finish); }
    }

    public void testProviderToggleUpdatesOverviewAndCardInPlace() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        MobilePreferences.set(context, "theme", "light");
        org.json.JSONArray providers = new org.json.JSONArray();
        for (int index = 0; index < 2; index++) providers.put(new JSONObject()
            .put("id", "toggle-" + index).put("name", "测试供应商 " + (index + 1))
            .put("protocol", "openai").put("baseUrl", "https://example.com/v1")
            .put("keys", new org.json.JSONArray().put(new JSONObject().put("key", "test-key-" + index)))
            .put("models", new org.json.JSONArray().put(new JSONObject()
                .put("id", "model-" + index).put("upstream", "model-" + index))));
        new LocalChatFixture(context).importConfig(new JSONObject().put("providers", providers));
        Activity activity = launch("providers");
        try {
            ui(() -> {
                assertEquals("2 个供应商已启用 · 2 个模型可用",
                    ((TextView) root(activity).findViewWithTag("providerSummaryDetail")).getText().toString());
                assertEquals("OpenAI · 1 个模型 · 1 个密钥",
                    ((TextView) root(activity).findViewWithTag("providerMeta:0")).getText().toString());
                ((android.widget.Switch) root(activity).findViewWithTag("providerEnabled:0")).performClick();
            });
            LocalChatFixture.idle(getInstrumentation());
            assertFalse(LocalChatConfig.routes(new LocalChatFixture(activity).config()).stream()
                .anyMatch(route -> route.providerName().equals("测试供应商 1")));
            capture(activity, "settings-providers-disabled");
            ui(() -> {
                assertTrue(((TextView) root(activity).findViewWithTag("providerMeta:0")).getText().toString()
                    .startsWith("已停用 · "));
                assertEquals("1 个供应商已启用 · 1 个模型可用",
                    ((TextView) root(activity).findViewWithTag("providerSummaryDetail")).getText().toString());
                ((android.widget.Switch) root(activity).findViewWithTag("providerEnabled:0")).performClick();
            });
            LocalChatFixture.idle(getInstrumentation());
            ui(() -> {
                assertEquals("2 个供应商已启用 · 2 个模型可用",
                    ((TextView) root(activity).findViewWithTag("providerSummaryDetail")).getText().toString());
                assertEquals("OpenAI · 1 个模型 · 1 个密钥",
                    ((TextView) root(activity).findViewWithTag("providerMeta:0")).getText().toString());
            });
        } finally { ui(activity::finish); }
    }

    public void testProviderRemovalIsInsideEditorAndReturnsToEmptyState() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        JSONObject provider = new JSONObject().put("id", "remove-me").put("name", "待移除供应商")
            .put("protocol", "openai").put("baseUrl", "https://example.com/v1")
            .put("keys", new org.json.JSONArray().put(new JSONObject().put("key", "remove-key")))
            .put("models", new org.json.JSONArray().put(new JSONObject()
                .put("id", "remove-model").put("upstream", "remove-model")));
        new LocalChatFixture(context).importConfig(new JSONObject().put("providers",
            new org.json.JSONArray().put(provider)));
        Activity activity = launch("providers");
        try {
            ui(() -> {
                assertNotNull(root(activity).findViewWithTag("providerEdit:0"));
                assertNull("The list card no longer carries a destructive row",
                    root(activity).findViewWithTag("providerDelete:0"));
                root(activity).findViewWithTag("providerEdit:0").performClick();
            });
            ui(() -> {
                View delete = dialog(activity).getWindow().getDecorView().findViewWithTag("providerDelete:0");
                assertNotNull(delete);
                delete.performClick();
            });
            ui(() -> {
                AlertDialog confirm = dialog(activity);
                assertTrue(message(confirm.getWindow().getDecorView()).contains("聊天记录"));
                confirm.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
            });
            LocalChatFixture.idle(getInstrumentation());
            assertEquals(0, new LocalChatFixture(activity).config().getJSONArray("providers").length());
            ui(() -> {
                assertNull(root(activity).findViewWithTag("providerEdit:0"));
                assertNotNull(root(activity).findViewWithTag("settingsEmptyState"));
                assertNotNull(root(activity).findViewWithTag("providerAdd"));
                assertNotNull(root(activity).findViewWithTag("providerImport"));
                assertNull("Nothing is configured to export", root(activity).findViewWithTag("providerExport"));
            });
        } finally { ui(activity::finish); }
    }

    public void testProviderListStaysCompactWithSeveralRows() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        org.json.JSONArray providers = new org.json.JSONArray();
        String[] names = {"Ollama Cloud", "DeepSeek", "Codex 池", "OpenCode Go"};
        int[] modelCounts = {2, 1, 2, 1};
        int[] keyCounts = {3, 4, 1, 1};
        for (int index = 0; index < names.length; index++) {
            org.json.JSONArray models = new org.json.JSONArray();
            for (int model = 0; model < modelCounts[index]; model++) models.put(new JSONObject()
                .put("id", "model-" + index + "-" + model).put("upstream", "upstream-" + index + "-" + model));
            org.json.JSONArray keys = new org.json.JSONArray();
            for (int key = 0; key < keyCounts[index]; key++)
                keys.put(new JSONObject().put("id", "key-" + index + "-" + key).put("key", "test-key-" + index + "-" + key));
            providers.put(new JSONObject().put("id", "multi-" + index).put("name", names[index])
                .put("protocol", index == 0 ? "dual" : "openai").put("baseUrl", "https://example.com/v1")
                .put("keys", keys).put("models", models));
        }
        new LocalChatFixture(context).importConfig(new JSONObject().put("providers", providers));
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme);
            Activity activity = launch("providers");
            try {
                ui(() -> {
                    assertEquals("4 个供应商已启用 · 6 个模型可用",
                        ((TextView) root(activity).findViewWithTag("providerSummaryDetail")).getText().toString());
                    View first = root(activity).findViewWithTag("providerEdit:0");
                    View last = root(activity).findViewWithTag("providerEdit:3");
                    assertNotNull(first);
                    assertNotNull(last);
                    assertSame(first.getParent(), last.getParent());
                    float density = activity.getResources().getDisplayMetrics().density;
                    assertTrue("Provider rows must stay scannable rather than stretching like settings sections",
                        first.getHeight() <= Math.round(112 * density));
                    assertNull(root(activity).findViewWithTag("providerDelete:0"));
                    assertNotNull(root(activity).findViewWithTag("providerAdd"));
                });
                capture(activity, "settings-providers-multi-" + theme);
            } finally { ui(activity::finish); }
        }
    }

    public void testProviderScreenshotsMaskKeysAndKeepImportProtectedInBothThemes() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme);
            Activity activity = launch("providers");
            try {
                capture(activity, "settings-providers-empty-" + theme);
                ui(() -> root(activity).findViewWithTag("providerAdd").performClick());
                ui(() -> {
                    AlertDialog sheet = dialog(activity); View form = sheet.getWindow().getDecorView();
                    assertEquals(0, sheet.getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_SECURE);
                    EditText keys = form.findViewWithTag("providerKeys"); keys.requestFocus();
                    keys.getText().append("secret");
                    CharSequence masked = keys.getTransformationMethod().getTransformation(keys.getText(), keys);
                    assertEquals("••••••", masked.toString());
                    keys.getText().append("7"); assertEquals('•', masked.charAt(masked.length() - 1));
                    keys.clearFocus();
                    SettingsStyle style = new SettingsStyle(activity);
                    for (String tag : new String[]{"providerName", "providerEndpoint", "providerAlternate", "providerKeys", "providerModels"}) {
                        EditText input = form.findViewWithTag(tag);
                        android.graphics.drawable.GradientDrawable fill = (android.graphics.drawable.GradientDrawable) input.getBackground().getCurrent();
                        assertEquals(style.field, fill.getColor().getDefaultColor());
                        assertTrue(style.field != style.background);
                        assertEquals(style.ink, input.getCurrentTextColor());
                    }
                    ((android.view.inputmethod.InputMethodManager) activity.getSystemService(Context.INPUT_METHOD_SERVICE))
                        .hideSoftInputFromWindow(keys.getWindowToken(), 0);
                });
                capture(activity, "provider-form-" + theme);
                ui(() -> dialog(activity).getButton(AlertDialog.BUTTON_NEGATIVE).performClick());
                ui(() -> root(activity).findViewWithTag("providerImport").performClick());
                ui(() -> {
                    assertTrue((dialog(activity).getWindow().getAttributes().flags & android.view.WindowManager.LayoutParams.FLAG_SECURE) != 0);
                    dialog(activity).cancel();
                });
            } finally { ui(activity::finish); }
        }
    }

    public void testComputerImportNeedsPairingThenDispatchesToTheRemote() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        CredentialStore remote = new CredentialStore(context);
        remote.clear();
        EmbeddedNetwork.initialize(context); EmbeddedNetwork.setEnabled(false);
        Activity unpaired = launch("providers");
        try {
            ui(() -> {
                View root = root(unpaired), row = root.findViewWithTag("providerImportComputer");
                assertSame(root.findViewWithTag("providerImport").getParent(), row.getParent());
                assertTrue(row.getContentDescription().toString().contains("连接电脑后可读取"));
                row.performClick();
                assertEquals("请先在主界面连接并配对此电脑。", ((android.widget.TextView) root(unpaired).findViewWithTag("settingsStatus")).getText().toString());
            });
            assertTrue(LocalChatConfig.routes(new LocalChatFixture(context).config()).isEmpty());
        } finally { ui(unpaired::finish); }
        new ComputerStore(remote).save(new JSONObject().put("address", "http://100.64.0.1:9").put("token", "a".repeat(43)).put("computerName", "测试电脑"));
        Activity paired = launch("providers");
        try {
            ui(() -> {
                View row = root(paired).findViewWithTag("providerImportComputer");
                assertTrue(row.getContentDescription().toString().contains("测试电脑"));
                row.performClick();
            });
            ui(() -> {
                assertEquals("", status(paired));
                AlertDialog confirm = dialog(paired);
                View decor = confirm.getWindow().getDecorView();
                assertNull("A single paired computer needs no picker", decor.findViewWithTag("settingsChoicePanel"));
                assertNotNull(decor.findViewWithTag("camelliaDialog"));
                assertTrue(message(decor).contains("测试电脑"));
                confirm.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
                assertFalse(confirm.isShowing());
                assertEquals("", status(paired));
            });
            ui(() -> root(paired).findViewWithTag("providerImportComputer").performClick());
            ui(() -> {
                dialog(paired).getButton(AlertDialog.BUTTON_POSITIVE).performClick();
                assertEquals("正在读取电脑端 API 配置…", status(paired));
            });
        } finally { ui(paired::finish); remote.clear(); }
    }

    public void testComputerImportChoosesAmongPairedComputers() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        CredentialStore remote = new CredentialStore(context);
        remote.clear();
        ComputerStore computers = new ComputerStore(remote);
        computers.save(new JSONObject().put("address", "http://100.64.0.1:9").put("token", "a".repeat(43)).put("computerName", "书房台式机"));
        computers.save(new JSONObject().put("address", "http://100.64.0.2:9").put("token", "b".repeat(43)).put("computerName", "随身笔记本"));
        JSONObject provider = new JSONObject().put("id", "phone-provider").put("name", "手机上的 API").put("protocol", "openai")
            .put("baseUrl", "https://example.com/v1")
            .put("keys", new org.json.JSONArray().put(new JSONObject().put("key", "phone-secret")))
            .put("models", new org.json.JSONArray().put(new JSONObject().put("id", "phone-model").put("upstream", "phone-model")));
        new LocalChatFixture(context).importConfig(new JSONObject().put("providers", new org.json.JSONArray().put(provider)));
        Activity activity = launch("providers");
        try {
            ui(() -> assertEquals("从已配对的电脑中选择要读取的一台", rowDetail(activity, "providerImportComputer")));
            ui(() -> root(activity).findViewWithTag("providerImportComputer").performClick());
            capture(activity, "settings-computer-picker");
            ui(() -> {
                View decor = dialog(activity).getWindow().getDecorView();
                assertNotNull(decor.findViewWithTag("settingsChoicePanel"));
                assertEquals("书房台式机", rowLabel(decor.findViewWithTag("settingsChoice:0")));
                assertEquals("随身笔记本", rowLabel(decor.findViewWithTag("settingsChoice:1")));
                assertNull(decor.findViewWithTag("settingsChoice:2"));
                decor.findViewWithTag("settingsChoice:1").performClick();
            });
            capture(activity, "settings-computer-import-confirm");
            ui(() -> {
                AlertDialog confirm = dialog(activity);
                View decor = confirm.getWindow().getDecorView();
                assertNotNull(decor.findViewWithTag("camelliaDialog"));
                assertEquals("导入 API 配置？", ((TextView) decor.findViewWithTag("camelliaDialogTitle")).getText().toString());
                String prompt = message(decor);
                assertTrue(prompt.contains("随身笔记本"));
                assertFalse("The confirmed source must be the chosen computer", prompt.contains("书房台式机"));
                assertTrue(prompt.contains("1 个供应商配置"));
                assertTrue(prompt.contains("聊天记录保留"));
                confirm.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
                assertFalse(confirm.isShowing());
            });
            java.util.List<LocalChatConfig.Route> routes = LocalChatConfig.routes(new LocalChatFixture(context).config());
            assertEquals("Cancelling must keep the phone configuration", 1, routes.size());
            assertEquals("phone-secret", routes.get(0).key);
        } finally { ui(activity::finish); remote.clear(); }
    }

    public void testWorkspaceMenuIsAnchoredAndRemovingWorkspaceKeepsChats() throws Throwable {
        LocalChatFixture fixture = new LocalChatFixture(getInstrumentation().getTargetContext());
        JSONObject workspace = fixture.createWorkspace("Workspace menu audit"); String id = workspace.getString("id");
        JSONObject chat = fixture.createConversation(id, "missing/model");
        Activity activity = LocalChatFixture.start(getInstrumentation(), new Intent(getInstrumentation().getTargetContext(), LocalChatActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            ui(() -> root(activity).findViewWithTag("localWorkspaceMenu:" + id).performClick());
            ui(() -> {
                ConversationMenu menu = conversationMenu(activity); assertTrue(menu.isShowing());
                menu.panel.findViewWithTag("conversationAction:edit").performClick();
                assertNotNull(dialog(activity).getWindow().getDecorView().findViewWithTag("localWorkspaceName"));
                dialog(activity).getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
            });
            ui(() -> root(activity).findViewWithTag("localWorkspaceMenu:" + id).performClick());
            ui(() -> conversationMenu(activity).panel.findViewWithTag("conversationAction:delete").performClick());
            assertNotNull(new LocalChatFixture(activity).conversation(chat.getString("id")));
            assertEquals("", new LocalChatFixture(activity).conversation(chat.getString("id")).optString("workspaceId"));
        } finally { ui(activity::finish); }
    }

    public void testArchiveHiddenRestoreAndDelete() throws Throwable {
        LocalChatFixture store = new LocalChatFixture(getInstrumentation().getTargetContext());
        JSONObject conversation = store.createConversation("", "missing/model"); String id = conversation.getString("id");
        conversation.put("title", "Archived research"); conversation.put("draft", "Keep this draft"); store.save();
        Activity local = LocalChatFixture.start(getInstrumentation(), new Intent(getInstrumentation().getTargetContext(), LocalChatActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            ui(() -> root(local).findViewWithTag("localConversation:" + id).performLongClick());
            ui(() -> {
                conversationMenu(local).panel.findViewWithTag("conversationAction:archive").performClick();
            });
            ui(() -> assertNull(root(local).findViewWithTag("localConversation:" + id)));
        } finally { ui(local::finish); }
        assertTrue(new LocalChatFixture(getInstrumentation().getTargetContext()).conversation(id).getBoolean("archived"));
        Activity archived = launch("archived");
        try {
            ui(() -> root(archived).findViewWithTag("archiveRestore:" + id).performClick());
            LocalChatFixture restored = new LocalChatFixture(archived); assertFalse(restored.conversation(id).getBoolean("archived"));
            assertEquals("Keep this draft", restored.conversation(id).getString("draft"));
        } finally { ui(archived::finish); }
        LocalChatFixture next = new LocalChatFixture(getInstrumentation().getTargetContext()); next.archiveConversation(id, true);
        Activity deletion = launch("archived");
        try {
            ui(() -> root(deletion).findViewWithTag("archiveDelete:" + id).performClick());
            ui(() -> dialog(deletion).getButton(AlertDialog.BUTTON_NEGATIVE).performClick());
            assertNotNull(new LocalChatFixture(deletion).conversation(id));
            ui(() -> root(deletion).findViewWithTag("archiveDelete:" + id).performClick());
            ui(() -> dialog(deletion).getButton(AlertDialog.BUTTON_POSITIVE).performClick());
            assertNull(new LocalChatFixture(deletion).conversation(id));
        } finally { ui(deletion::finish); }
    }

    public void testGeneralPreferencesAndHomeSections() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN"); MobilePreferences.set(context, "theme", "dark");
        Context configured = MobilePreferences.wrap(context);
        assertEquals("zh", configured.getResources().getConfiguration().getLocales().get(0).getLanguage());
        assertEquals(android.content.res.Configuration.UI_MODE_NIGHT_YES, configured.getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK);
        Activity general = launch("general");
        try {
            ui(() -> {
                assertNotNull(root(general).findViewWithTag("preference:language"));
                assertTrue(root(general).findViewWithTag("appearance:dark").isSelected());
            });
        } finally { ui(general::finish); }
        Activity home = LocalChatFixture.start(getInstrumentation(), new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            ui(() -> {
                View root = root(home); assertNotNull(root.findViewWithTag("localChatEntry")); assertNull(root.findViewWithTag("remoteControlEntry"));
                root.findViewWithTag("settingsEntry").performClick();
                assertNotNull(root.findViewWithTag("settings:summaryModels")); assertNotNull(root.findViewWithTag("settings:general"));
                assertNotNull(root.findViewWithTag("settings:downloads")); assertNotNull(root.findViewWithTag("settings:archived"));
                root.findViewWithTag("settings:network").performClick();
                home.onBackPressed(); assertNotNull(root.findViewWithTag("settings:network"));
                // The Mobile access row is the only row here that leads somewhere
                // whose state cannot be seen from this page, so it has to say what
                // state that is — and it has to still say it after a round trip
                // through that page, since that is where the mode gets changed.
                View row = root.findViewWithTag("settings:network");
                View value = row.findViewWithTag("settingsRowValue");
                assertNotNull("the Mobile access row must show its state", value);
                CharSequence shown = ((TextView) value).getText();
                CharSequence spoken = row.getContentDescription();
                assertTrue("the spoken label must carry the state too: " + spoken,
                    spoken != null && spoken.toString().contains(shown.toString()));
                home.onBackPressed(); assertNotNull(root.findViewWithTag("localChatEntry"));
            });
        } finally { ui(home::finish); }
    }

    public void testEmptyAndDisabledConfigRoundTrip() throws Exception {
        assertTrue(LocalChatConfig.routes(LocalChatConfig.parse(LocalChatConfig.export(new JSONObject()))).isEmpty());
    }

    public void testHomeVisualLayout() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN"); MobilePreferences.set(context, "theme", "light");
        Activity home = LocalChatFixture.start(getInstrumentation(), new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            android.os.SystemClock.sleep(800);
            LocalChatFixture.idle(getInstrumentation());
            android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
            try (var output = new java.io.FileOutputStream(new java.io.File(home.getExternalCacheDir(), "mobile-home-light.png"))) {
                screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
            } finally { screenshot.recycle(); }
        } finally { ui(home::finish); }
    }

    private Activity launch(String section) {
        Activity activity = LocalChatFixture.start(getInstrumentation(), new Intent(getInstrumentation().getTargetContext(), SettingsActivity.class)
            .putExtra("section", section).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        LocalChatFixture.idle(getInstrumentation()); return activity;
    }

    public void testReadingPageOffersDeviceFontFamilies() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.SYSTEM);
        Activity activity = launch("reading");
        try {
            ui(() -> {
                View row = root(activity).findViewWithTag("preference:" + ChatFonts.KEY);
                assertNotNull("Reading & display must expose a font-family preference", row);
                assertEquals("跟随系统", ((TextView) row.findViewWithTag(SettingsStyle.ROW_VALUE)).getText().toString());
                row.performClick();
            });
            ui(() -> {
                View fontRow = (View) ((SettingsActivity) activity).getWindow().getDecorView().findViewWithTag("preference:" + ChatFonts.KEY);
                if (fontRow != null) {
                    ChoiceDropdown menu = null;
                    try {
                        var member = SettingsActivity.class.getDeclaredField("choiceDropdown"); member.setAccessible(true);
                        menu = (ChoiceDropdown) member.get(activity);
                    } catch (Exception error) { throw new AssertionError(error); }
                    assertNotNull(menu);
                    assertNotNull("The menu lists all device families", menu.panel.findViewWithTag("dropdownChoice:8"));
                    assertNotNull("A long font list must stay scrollable", menu.panel.findViewWithTag("dropdownScroll"));
                }
            });
            capture(activity, "settings-reading-fonts");
        } finally { ui(activity::finish); MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.SYSTEM); }
    }

    public void testReadingFontPreferenceChangesRenderedChatText() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.SYSTEM);
        Activity before = launch("reading");
        android.graphics.Typeface[] defaultFace = new android.graphics.Typeface[1];
        try {
            ui(() -> {
                android.widget.TextView sample = findTextViewWithTag(root(before).findViewWithTag("readingPreview"), "markdownText");
                assertNotNull("The preview must render text", sample);
                defaultFace[0] = sample.getTypeface();
            });
        } finally { ui(before::finish); }
        MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.MONO);
        Activity after = launch("reading");
        try {
            ui(() -> {
                android.widget.TextView sample = findTextViewWithTag(root(after).findViewWithTag("readingPreview"), "markdownText");
                assertNotNull("The preview must render text", sample);
                assertNotSame("Changing the chat font must rebuild the rendered preview", defaultFace[0], sample.getTypeface());
            });
        } finally { ui(after::finish); MobilePreferences.set(context, ChatFonts.KEY, ChatFonts.SYSTEM); }
    }

    private TextView findTextViewWithTag(View root, String tag) {
        if (root instanceof TextView && tag.equals(root.getTag()) && ((TextView) root).length() > 0) return (TextView) root;
        if (root instanceof android.view.ViewGroup) {
            android.view.ViewGroup group = (android.view.ViewGroup) root;
            for (int index = 0; index < group.getChildCount(); index++) {
                TextView found = findTextViewWithTag(group.getChildAt(index), tag);
                if (found != null) return found;
            }
        }
        return null;
    }

    public void testGroupedSettingsLayoutInBothThemes() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme);
            Activity activity = LocalChatFixture.start(getInstrumentation(), new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            try {
                ui(() -> root(activity).findViewWithTag("settingsEntry").performClick());
                android.os.SystemClock.sleep(800);
                ui(() -> {
                    View root = root(activity);
                    View providers = root.findViewWithTag("settings:summaryModels"), general = root.findViewWithTag("settings:general");
                    View downloads = root.findViewWithTag("settings:downloads");
                    View archived = root.findViewWithTag("settings:archived"), network = root.findViewWithTag("settings:network");
                    assertNotNull(providers); assertNotNull(general); assertNotNull(downloads); assertNotNull(archived); assertNotNull(network);
                    assertNotNull(root.findViewWithTag("settings:summaryModels"));
                    assertNull(root.findViewWithTag("settings:summaryComputers"));
                    assertNull(root.findViewWithTag("settings:diagnostics"));
                    View about = root.findViewWithTag("settings:about");
                    assertNotNull(about);
                    assertFalse("The version is read-only, not a destination", about.isClickable());
                    assertFalse(about.isFocusable());
                    assertTrue(providers.isClickable()); assertTrue(providers.isFocusable());
                    assertTrue(providers.getHeight() >= Math.round(52 * activity.getResources().getDisplayMetrics().density));
                    View title = root.findViewWithTag("settingsTitle");
                    android.view.ViewGroup header = (android.view.ViewGroup) title.getParent();
                    assertEquals(header.getWidth() / 2f, title.getLeft() + title.getWidth() / 2f, 1f);
                    assertNull("The Settings destination uses the bottom navigation, not a header back button",
                        root.findViewWithTag("settingsBack"));
                    // The settings destination is outside NavigationDockLayout, so it
                    // must reserve the floating dock's height itself. Without this
                    // the last row ("Archived") sat under the navigation.
                    View dockSpace = root.findViewWithTag("settingsDockSpace");
                    assertNotNull("Settings keeps clearance for the unchanged bottom navigation", dockSpace);
                    assertTrue(dockSpace.getLayoutParams().height >=
                        Math.round(64 * activity.getResources().getDisplayMetrics().density));
                    assertNotNull("The bottom navigation remains the existing component",
                        root.findViewWithTag("nav:settings"));
                });
                android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
                try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalCacheDir(), "settings-grouped-" + theme + ".png"))) {
                    screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
                } finally { screenshot.recycle(); }
                ui(() -> root(activity).findViewWithTag("nav:home").performClick());
                ui(() -> assertNotNull(root(activity).findViewWithTag("localChatEntry")));
            } finally { ui(activity::finish); }
        }
    }
    public void testSettingsSubpagesMatchIndexChromeInBothThemesAndLanguages() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        LocalChatFixture store = new LocalChatFixture(context);
        JSONObject archived = store.createConversation("", "");
        store.archiveConversation(archived.getString("id"), true);
        for (String language : new String[]{"zh-CN", "en"}) {
            MobilePreferences.set(context, "language", language);
            for (String theme : new String[]{"light", "dark"}) {
                MobilePreferences.set(context, "theme", theme);
                android.graphics.Rect[] reference = new android.graphics.Rect[3];
                Activity index = LocalChatFixture.start(getInstrumentation(), new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                try {
                    ui(() -> root(index).findViewWithTag("settingsEntry").performClick());
                    capture(index, "settings-index-" + language + "-" + theme);
                    ui(() -> {
                        assertNull(root(index).findViewWithTag("settingsBack"));
                        reference[1] = bounds((View) root(index).findViewWithTag("settingsTitle").getParent());
                        reference[2] = bounds(root(index).findViewWithTag("settingsGroup"));
                        assertTrue("The settings index must retain its side margins", reference[2].left > 0);
                    });
                } finally { ui(index::finish); }
                for (String section : new String[]{"general", "reading", "notifications", "providers", "archived"}) {
                    Activity detail = launch(section);
                    try {
                        capture(detail, "settings-" + section + "-" + language + "-" + theme);
                        ui(() -> {
                            View page = root(detail);
                            android.graphics.Rect back = bounds(page.findViewWithTag("settingsBack"));
                            if (reference[0] == null) reference[0] = back;
                            else assertEquals(section + " back button", reference[0], back);
                            assertEquals(section + " header", reference[1], bounds((View) page.findViewWithTag("settingsTitle").getParent()));
                            android.graphics.Rect group = bounds(page.findViewWithTag("settingsGroup"));
                            assertEquals(section + " card left", reference[2].left, group.left);
                            assertEquals(section + " card right", reference[2].right, group.right);
                        });
                    } finally { ui(detail::finish); }
                }
            }
        }
    }

    private android.graphics.Rect bounds(View view) {
        assertNotNull(view);
        int[] location = new int[2]; view.getLocationOnScreen(location);
        return new android.graphics.Rect(location[0], location[1], location[0] + view.getWidth(), location[1] + view.getHeight());
    }

    public void testProviderHeaderDoesNotChangeWhenContentScrollsUnderIt() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        new LocalChatFixture(context).importConfig(feedbackConfig());
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme);
            Activity activity = launch("providers");
            android.graphics.Bitmap[] before = new android.graphics.Bitmap[1];
            try {
                ui(() -> {
                    View header = root(activity).findViewWithTag("settingsHeader");
                    assertNotNull("The header must have its own opaque background", header.getBackground());
                    before[0] = headerPixels(activity);
                    android.widget.ScrollView scroll = root(activity).findViewWithTag("settingsScroll");
                    scroll.scrollTo(0, Math.round(280 * activity.getResources().getDisplayMetrics().density));
                    assertTrue("The fixture must actually scroll", scroll.getScrollY() > 0);
                });
                ui(() -> {
                    android.graphics.Bitmap after = headerPixels(activity);
                    try { assertTrue("Scrolled text must not paint over the title or its background", before[0].sameAs(after)); }
                    finally { after.recycle(); }
                });
                capture(activity, "settings-providers-scrolled-header-" + theme);
            } finally { if (before[0] != null) before[0].recycle(); ui(activity::finish); }
        }
    }

    public void testImportNoticeFloatsWithoutResizingContentAndDisappears() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme);
            Activity activity = launch("providers");
            int[] viewportHeight = new int[1];
            try {
                ui(() -> {
                    viewportHeight[0] = root(activity).findViewWithTag("settingsViewport").getHeight();
                    root(activity).findViewWithTag("providerImport").performClick();
                });
                ui(() -> {
                    AlertDialog prompt = dialog(activity);
                    try { field(prompt.getWindow().getDecorView(), "providerImportText", LocalChatConfig.export(feedbackConfig())); }
                    catch (Exception error) { throw new AssertionError(error); }
                    prompt.getButton(AlertDialog.BUTTON_POSITIVE).performClick();
                });
                ui(() -> {
                    TextView notice = root(activity).findViewWithTag("settingsStatus");
                    assertEquals("已导入配置", notice.getText().toString());
                    assertEquals(View.VISIBLE, notice.getVisibility());
                    assertNotNull(notice.getBackground());
                    assertSame("Feedback overlays the body instead of occupying a footer row",
                        root(activity).findViewWithTag("settingsViewport"), notice.getParent());
                    assertEquals(viewportHeight[0], root(activity).findViewWithTag("settingsViewport").getHeight());
                    assertNotNull(root(activity).findViewWithTag("providerEdit:3"));
                });
                capture(activity, "settings-import-floating-notice-" + theme);
                android.os.SystemClock.sleep(4400);
                ui(() -> {
                    TextView notice = root(activity).findViewWithTag("settingsStatus");
                    assertEquals(View.GONE, notice.getVisibility()); assertEquals("", notice.getText().toString());
                    assertEquals("Dismissing feedback must not move the list", viewportHeight[0],
                        root(activity).findViewWithTag("settingsViewport").getHeight());
                });
                capture(activity, "settings-import-notice-dismissed-" + theme);
            } finally { ui(activity::finish); }
        }
    }

    private JSONObject feedbackConfig() throws Exception {
        org.json.JSONArray providers = new org.json.JSONArray();
        for (int index = 0; index < 4; index++) providers.put(new JSONObject()
            .put("id", "feedback-" + index).put("name", "测试供应商 " + (index + 1))
            .put("protocol", "openai").put("baseUrl", "https://example.com/v1")
            .put("keys", new org.json.JSONArray().put(new JSONObject().put("key", "fake-test-key")))
            .put("models", new org.json.JSONArray().put(new JSONObject().put("id", "test-model").put("upstream", "test-model"))));
        return new JSONObject().put("providers", providers);
    }

    private android.graphics.Bitmap headerPixels(Activity activity) {
        View page = activity.findViewById(android.R.id.content), header = root(activity).findViewWithTag("settingsHeader");
        int[] origin = new int[2], location = new int[2]; page.getLocationInWindow(origin); header.getLocationInWindow(location);
        android.graphics.Bitmap bitmap = android.graphics.Bitmap.createBitmap(page.getWidth(), page.getHeight(), android.graphics.Bitmap.Config.ARGB_8888);
        page.draw(new android.graphics.Canvas(bitmap));
        android.graphics.Bitmap crop = android.graphics.Bitmap.createBitmap(bitmap, location[0] - origin[0], location[1] - origin[1], header.getWidth(), header.getHeight());
        if (crop != bitmap) bitmap.recycle();
        return crop;
    }

    private View root(Activity activity) { return activity.getWindow().getDecorView(); }

    public void testDetailCardsInBothThemes() throws Throwable {
        Context context = getInstrumentation().getTargetContext();
        MobilePreferences.set(context, "language", "zh-CN");
        JSONObject provider = new JSONObject().put("id", "visual-provider").put("name", "我的 API")
            .put("protocol", "openai").put("baseUrl", "https://example.com/v1")
            .put("keys", new org.json.JSONArray().put(new JSONObject().put("key", "visual-test-key")))
            .put("models", new org.json.JSONArray().put(new JSONObject().put("id", "chat-model").put("upstream", "chat-model")));
        new LocalChatFixture(context).importConfig(new JSONObject().put("providers", new org.json.JSONArray().put(provider)));
        for (String theme : new String[]{"light", "dark"}) {
            MobilePreferences.set(context, "theme", theme);
            Activity providers = launch("providers");
            try {
                ui(() -> {
                    View root = root(providers);
                    View toggle = root.findViewWithTag("providerEnabled:0");
                    assertTrue(toggle instanceof android.widget.Switch);
                    assertEquals("settingsGroup", ((View) toggle.getParent().getParent()).getTag());
                    assertSame(root.findViewWithTag("providerEdit:0"), toggle.getParent());
                    assertNotNull(root.findViewWithTag("providerSummary"));
                    assertNull("Removal belongs to the provider editor, not the list card",
                        root.findViewWithTag("providerDelete:0"));
                    assertSame(root.findViewWithTag("providerImport").getParent(), root.findViewWithTag("providerExport").getParent());
                    assertSame(root.findViewWithTag("providerImport").getParent(), root.findViewWithTag("providerImportComputer").getParent());
                });
                capture(providers, "settings-providers-cards-" + theme);
                ui(() -> root(providers).findViewWithTag("providerEdit:0").performClick());
                ui(() -> {
                    assertNotNull(dialog(providers).getWindow().getDecorView().findViewWithTag("providerDelete:0"));
                    dialog(providers).cancel();
                });
            } finally { ui(providers::finish); }
            EmbeddedNetwork.initialize(context); EmbeddedNetwork.setEnabled(false);
            Activity network = LocalChatFixture.start(getInstrumentation(), new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            try {
                ui(() -> { root(network).findViewWithTag("settingsEntry").performClick(); root(network).findViewWithTag("settings:network").performClick(); });
                ui(() -> {
                    android.widget.Switch toggle = root(network).findViewWithTag("networkMode"); assertFalse(toggle.isChecked());
                    assertNotNull(root(network).findViewWithTag("networkLogin")); assertNotNull(root(network).findViewWithTag("networkForget"));
                    assertNotNull(root(network).findViewWithTag("networkLicenses"));
                    // This page opens on a question — is the phone on the network
                    // yet — and the answer belongs at the top of the page, not in
                    // the shared status line five rows down. In external mode
                    // `refreshNetwork` answers immediately, so it is on screen.
                    TextView banner = (TextView) root(network).findViewWithTag("settingsStatusBanner");
                    assertNotNull("the Mobile access page needs its own state line", banner);
                    assertEquals(View.VISIBLE, banner.getVisibility());
                    assertTrue("it must say something: " + banner.getText(), banner.getText().length() > 0);
                    root(network).findViewWithTag("networkRefresh").performClick(); assertFalse(EmbeddedNetwork.enabled());
                    assertEquals("refreshing keeps the answer on screen", View.VISIBLE, banner.getVisibility());
                });
                capture(network, "settings-network-cards-" + theme);
            } finally { ui(network::finish); }
        }
    }

    private void capture(Activity activity, String name) throws Exception {
        android.os.SystemClock.sleep(800); LocalChatFixture.idle(getInstrumentation());
        android.graphics.Bitmap screenshot = getInstrumentation().getUiAutomation().takeScreenshot();
        try (var output = new java.io.FileOutputStream(new java.io.File(activity.getExternalCacheDir(), name + ".png"))) {
            screenshot.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output);
        } finally { screenshot.recycle(); }
    }
    private void field(View form, String tag, String value) { ((EditText) form.findViewWithTag(tag)).setText(value); }
    private String status(Activity activity) { return ((TextView) root(activity).findViewWithTag("settingsStatus")).getText().toString(); }
    private String message(View decor) { return ((TextView) decor.findViewById(android.R.id.message)).getText().toString(); }
    private String rowDetail(Activity activity, String tag) {
        TextView detail = root(activity).findViewWithTag(tag).findViewWithTag(SettingsStyle.ACTION_DESCRIPTION);
        return detail.getText().toString();
    }
    private String rowLabel(View row) { return ((TextView) ((android.view.ViewGroup) row).getChildAt(0)).getText().toString(); }
    private AlertDialog dialog(Activity activity) {
        try { var field = activity.getClass().getDeclaredField("dialog"); field.setAccessible(true); return (AlertDialog) field.get(activity); }
        catch (Exception error) { throw new AssertionError(error); }
    }

    private ConversationMenu conversationMenu(Activity activity) {
        try {
            var field = LocalChatActivity.class.getDeclaredField("conversationPopup"); field.setAccessible(true);
            return (ConversationMenu) field.get(activity);
        } catch (Exception error) { throw new AssertionError(error); }
    }
    private void ui(Runnable action) throws Throwable {
        LocalChatFixture.idle(getInstrumentation());
        Throwable[] failure = new Throwable[1];
        getInstrumentation().runOnMainSync(() -> { try { action.run(); } catch (Throwable error) { failure[0] = error; } });
        LocalChatFixture.idle(getInstrumentation()); if (failure[0] != null) throw failure[0];
    }
}
