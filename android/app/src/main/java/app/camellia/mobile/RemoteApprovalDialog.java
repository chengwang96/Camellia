package app.camellia.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Typeface;
import android.text.InputType;
import android.widget.*;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;

/** One question/permission form for ordinary remote chat and discussions. */
final class RemoteApprovalDialog {
    interface Answer { boolean send(boolean allow, JSONObject input, String optionId) throws Exception; }
    static boolean hasQuestions(JSONObject request) {
        JSONArray questions = request.optJSONArray("questions");
        return questions != null && questions.length() > 0;
    }
    static boolean supported(JSONObject request) { return request.optBoolean("responseSupported", request.optBoolean("actionable")); }
    static String description(JSONObject request) {
        String details = request.optString("details").trim();
        return String.join("\n", request.optString("reason"), details.equals("{}") ? "" : details).trim();
    }
    private static final class Field {
        JSONObject question; EditText custom; final List<ChoiceRow> choices = new ArrayList<>();
    }
    static AlertDialog show(Activity activity, JSONObject request, String member, Answer answer) {
        boolean zh = activity.getResources().getConfiguration().getLocales().get(0).getLanguage().equals("zh");
        ChatStyle style = new ChatStyle(activity);
        LinearLayout body = new LinearLayout(activity); body.setOrientation(LinearLayout.VERTICAL);
        body.setPadding(style.dp(18), style.dp(8), style.dp(18), style.dp(8));
        String description = description(request);
        if (!description.isEmpty()) {
            TextView details = new TextView(activity); details.setText(description);
            details.setTextSize(13); details.setTextColor(style.muted); details.setTypeface(Typeface.MONOSPACE);
            ReadableText.wrap(details);
            details.setLongClickable(true);
            details.setOnLongClickListener(ignored -> {
                android.content.ClipboardManager clipboard =
                    (android.content.ClipboardManager) activity.getSystemService(Activity.CLIPBOARD_SERVICE);
                if (clipboard == null) return false;
                clipboard.setPrimaryClip(android.content.ClipData.newPlainText("Camellia approval", description));
                android.widget.Toast.makeText(activity, zh ? "已复制" : "Copied", android.widget.Toast.LENGTH_SHORT).show();
                return true;
            });
            body.addView(details);
        }
        List<Field> fields = new ArrayList<>(); JSONArray questions = request.optJSONArray("questions");
        for (int index = 0; questions != null && index < questions.length(); index++) {
            JSONObject question = questions.optJSONObject(index); if (question == null) continue;
            Field field = new Field(); field.question = question; fields.add(field);
            TextView label = new TextView(activity); label.setText(question.optString("question", question.optString("header")));
            label.setTextSize(16); label.setTextColor(style.ink); label.setPadding(0, style.dp(18), 0, style.dp(8)); body.addView(label);
            boolean multi = question.optBoolean("multiSelect");
            LinearLayout choices = new LinearLayout(activity); choices.setOrientation(LinearLayout.VERTICAL); body.addView(choices);
            JSONArray options = question.optJSONArray("options");
            for (int optionIndex = 0; options != null && optionIndex < options.length(); optionIndex++) {
                JSONObject option = options.optJSONObject(optionIndex); if (option == null) continue;
                String value = option.optString("label");
                ChoiceRow choice = new ChoiceRow(activity, value, option.optString("description"), multi, false);
                choice.setId(android.view.View.generateViewId());
                choice.setTag(value);
                if (!multi) choice.setOnCheckedChangeListener((row, checked) -> {
                    if (!checked) return;
                    for (ChoiceRow other : field.choices) if (other != row) other.setChecked(false);
                });
                LinearLayout.LayoutParams choiceParams = new LinearLayout.LayoutParams(-1, -2);
                choiceParams.bottomMargin = style.dp(8);
                choices.addView(choice, choiceParams);
                field.choices.add(choice);
            }
            field.custom = new EditText(activity); field.custom.setTextColor(style.ink); field.custom.setHintTextColor(style.muted);
            field.custom.setHint(zh ? "输入回答（也可补充其他答案）" : "Type an answer or another option"); field.custom.setMinHeight(style.dp(52));
            field.custom.setTag("approvalAnswer:" + question.optString("id")); field.custom.setMaxLines(4);
            field.custom.setInputType(InputType.TYPE_CLASS_TEXT | (question.optBoolean("isSecret") ? InputType.TYPE_TEXT_VARIATION_PASSWORD : InputType.TYPE_TEXT_FLAG_MULTI_LINE));
            field.custom.setImportantForAutofill(android.view.View.IMPORTANT_FOR_AUTOFILL_NO);
            LinearLayout.LayoutParams customParams = new LinearLayout.LayoutParams(-1, -2);
            customParams.topMargin = style.dp(10);
            body.addView(new SettingsField(field.custom), customParams);
        }
        TextView error = new TextView(activity); error.setTextColor(new SettingsStyle(activity).error); body.addView(error);
        ScrollView scroll = ScrollViews.plain(activity); scroll.addView(body);
        AlertDialog dialog = new CamelliaDialog.Builder(activity).setTitle((member.isEmpty() ? "" : member + " · ") + request.optString("toolName"))
            .setView(scroll).setNeutralButton(zh ? "稍后" : "Later", null)
            .setNegativeButton(fields.isEmpty() ? (zh ? "拒绝" : "Deny") : (zh ? "跳过问题" : "Skip questions"), null)
            .setPositiveButton(fields.isEmpty() ? (zh ? "允许一次" : "Allow once") : (zh ? "提交回答" : "Submit answers"), null).create();
        dialog.show();
        for (boolean allow : new boolean[]{false, true}) dialog.getButton(allow ? AlertDialog.BUTTON_POSITIVE : AlertDialog.BUTTON_NEGATIVE).setOnClickListener(view -> {
                try {
                    JSONObject input = null;
                    if (allow && !fields.isEmpty()) {
                        input = new JSONObject();
                        for (Field field : fields) {
                            JSONArray values = new JSONArray();
                            for (ChoiceRow choice : field.choices) if (choice.isChecked()) values.put(choice.getTag().toString());
                            String custom = field.custom.getText().toString().trim(); if (!custom.isEmpty()) values.put(custom);
                            if (values.length() == 0) throw new IllegalArgumentException(zh ? "请回答每个问题。" : "Answer each question.");
                            input.put(field.question.getString("id"), field.question.optBoolean("multiSelect") ? values : values.getString(values.length() - 1));
                        }
                    }
                    String optionId = null; JSONArray options = request.optJSONArray("options");
                    for (int i = 0; options != null && i < options.length(); i++) {
                        JSONObject option = options.getJSONObject(i);
                        if (option.optString("kind").equals(allow ? "allow_once" : "reject_once")) { optionId = option.getString("optionId"); break; }
                    }
                    if (answer.send(allow, input, optionId)) dialog.dismiss();
                } catch (Exception failure) { error.setText(failure.getMessage()); }
        });
        return dialog;
    }
}
