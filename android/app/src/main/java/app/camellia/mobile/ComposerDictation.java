package app.camellia.mobile;

import android.app.Activity;
import android.os.Bundle;
import android.speech.RecognitionListener;
import android.speech.SpeechRecognizer;
import android.text.Editable;
import android.view.HapticFeedbackConstants;
import android.widget.Toast;
import java.util.ArrayList;

/** One press owns one recognition session. Only a released, uncancelled final result edits the draft. */
final class ComposerDictation {
    private final ComposerInput input;
    private final ComposerSpeech speech;
    private final ChatStyle style;
    private final boolean chinese;
    private final String typingHint;
    private Session active;

    ComposerDictation(ComposerInput input, ChatStyle style, boolean chinese, String typingHint, ComposerSpeech speech) {
        this.input = input;
        this.speech = speech;
        this.style = style;
        this.chinese = chinese;
        this.typingHint = typingHint;
    }

    void updateHint() {
        input.setHint(input.hasFocus() ? typingHint : chinese ? "轻点输入，长按转文字" : "Tap to type, hold to dictate");
    }

    boolean start() {
        if (!(input.getContext() instanceof Activity activity) || !input.isShown()) return false;
        cancel();
        try {
            if (!speech.available(activity)) {
                notice("手机未启用语音识别服务，可使用输入法语音输入", "No speech service available. Try your keyboard’s microphone.");
                return false;
            }
            if (activity.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED && speech.microphoneBlocked(activity)) {
                notice("系统麦克风隐私开关已关闭，请在控制中心或隐私设置中开启", "Microphone access is blocked by the system privacy toggle");
                return false;
            }
            if (!speech.permitted(activity)) return true;
            active = new Session();
            active.begin(activity);
        } catch (RuntimeException error) {
            cancel();
            notice("无法启动语音识别，请检查系统语音服务", "Couldn’t start dictation. Check your speech service.");
        }
        return true;
    }

    void slide(float distance) {
        if (active == null || active.released) return;
        boolean cancel = distance >= style.dp(56);
        if (active.discard == cancel) return;
        active.discard = cancel;
        MobileHaptics.perform(input, HapticFeedbackConstants.CLOCK_TICK);
        active.render();
    }

    void release() {
        if (active == null || active.released) return;
        if (active.discard) cancel();
        else active.finish();
    }

    void cancel() {
        Session previous = active;
        active = null;
        if (previous != null) previous.close();
    }

    private void notice(String zh, String en) {
        Toast.makeText(input.getContext(), chinese ? zh : en, Toast.LENGTH_SHORT).show();
    }

    private void noticeLong(String zh, String en) {
        Toast.makeText(input.getContext(), chinese ? zh : en, Toast.LENGTH_LONG).show();
    }

    private final class Session implements RecognitionListener {
        final DictationBubble bubble = new DictationBubble(input, style);
        final int start = input.hasFocus() ? Math.max(0, Math.min(input.getSelectionStart(), input.getSelectionEnd())) : input.length();
        final int end = input.hasFocus() ? Math.max(start, Math.max(input.getSelectionStart(), input.getSelectionEnd())) : input.length();
        final Runnable timeout = () -> {
            if (active != this) return;
            cancel();
            notice("语音识别超时，请重试", "Dictation timed out. Try again.");
        };
        boolean ready, ended, released, discard;
        String preview = "", result;

        void begin(Activity activity) {
            render();
            input.postDelayed(timeout, 60_000);
            speech.start(activity, chinese, this);
        }

        void render() {
            String prompt;
            if (discard) prompt = chinese ? "松开取消" : "Release to cancel";
            else if (released) prompt = chinese ? "正在转文字…" : "Transcribing…";
            else if (ended) prompt = chinese ? "松开完成，上滑取消" : "Release to finish, slide up to cancel";
            else if (ready) prompt = chinese ? "正在听，上滑取消" : "Listening, slide up to cancel";
            else prompt = chinese ? "正在启动麦克风…" : "Starting microphone…";
            bubble.show(prompt, discard ? "" : preview, discard);
        }

        void finish() {
            released = true;
            if (result != null) { commit(); return; }
            input.removeCallbacks(timeout);
            input.postDelayed(timeout, 8_000);
            render();
            if (!ended) {
                try { speech.stop(); }
                catch (RuntimeException error) { onError(SpeechRecognizer.ERROR_CLIENT); }
            }
        }

        void close() {
            input.removeCallbacks(timeout);
            bubble.dismiss();
            speech.close(result == null);
        }

        private void commit() {
            cancel();
            if (!input.isEnabled() || !input.isShown() || !input.hasWindowFocus()) return;
            Editable draft = input.getText();
            int retained = draft.length() - (end - start);
            input.beginBatchEdit();
            try {
                input.clearComposingText();
                draft.replace(start, end, result);
                int inserted = draft.length() - retained;
                input.setSelection(start + inserted);
                if (inserted < result.length()) notice("已达到消息长度上限", "Message length limit reached");
            } finally { input.endBatchEdit(); }
        }

        private void permissionDenied() {
            input.post(() -> {
                Activity activity = input.getContext() instanceof Activity ? (Activity) input.getContext() : null;
                boolean granted = activity != null && activity.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO)
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
                boolean serviceGranted = granted && speech.servicePermission(activity);
                if (!granted) {
                    noticeLong("请在系统设置中允许麦克风权限后再试", "Allow microphone access in Settings to dictate");
                } else {
                    noticeLong((serviceGranted ? "系统语音引擎无法获取麦克风，可直接输入或改用输入法语音"
                            : "系统语音引擎没有麦克风权限，可直接输入或改用输入法语音"),
                        "The system speech engine cannot use the microphone. Try your keyboard’s dictation.");
                }
            });
        }

        @Override public void onReadyForSpeech(Bundle params) {
            if (active != this || released || ready) return;
            ready = true;
            MobileHaptics.perform(input, HapticFeedbackConstants.LONG_PRESS);
            render();
        }

        @Override public void onBeginningOfSpeech() { onReadyForSpeech(null); }

        @Override public void onEndOfSpeech() {
            if (active != this) return;
            ended = true;
            render();
        }

        @Override public void onPartialResults(Bundle partial) {
            if (active != this || result != null) return;
            String phrase = firstMatch(partial);
            if (phrase.isEmpty() || phrase.equals(preview)) return;
            preview = phrase;
            render();
        }

        @Override public void onResults(Bundle results) {
            if (active != this || result != null) return;
            String phrase = firstMatch(results);
            if (phrase.isEmpty()) { onError(SpeechRecognizer.ERROR_NO_MATCH); return; }
            result = preview = phrase;
            ended = true;
            // Some services finish on a pause, while the user can still slide up to cancel.
            if (released) commit(); else render();
        }

        @Override public void onError(int error) {
            if (active != this || result != null) return;
            cancel();
            if (discard) return;
            switch (error) {
                case SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT ->
                    notice("没听清，请长按重试", "Didn’t catch that. Hold to try again.");
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> permissionDenied();
                case SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
                    notice("请检查网络后重试语音识别", "Check your connection and try dictating again.");
                case SpeechRecognizer.ERROR_AUDIO, SpeechRecognizer.ERROR_RECOGNIZER_BUSY, SpeechRecognizer.ERROR_TOO_MANY_REQUESTS ->
                    notice("麦克风或语音服务正忙，请稍后重试", "Microphone or speech service busy. Try again.");
                case SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED, SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE ->
                    notice("系统语音服务未启用中文识别", "English is unavailable in your speech service.");
                case SpeechRecognizer.ERROR_SERVER, SpeechRecognizer.ERROR_SERVER_DISCONNECTED ->
                    notice("语音服务暂时不可用，请稍后重试", "Speech service unavailable. Try again later.");
                case SpeechRecognizer.ERROR_CLIENT, SpeechRecognizer.ERROR_CANNOT_CHECK_SUPPORT,
                        SpeechRecognizer.ERROR_CANNOT_LISTEN_TO_DOWNLOAD_EVENTS ->
                    notice("无法连接系统语音服务", "Couldn’t connect to your speech service.");
                default -> notice("语音识别失败，请检查系统语音服务", "Dictation failed. Check your speech service.");
            }
        }

        @Override public void onRmsChanged(float rms) {
            if (active == this && ready && !ended && !released && !discard) bubble.level(rms);
        }
        @Override public void onBufferReceived(byte[] buffer) {}
        @Override public void onEvent(int type, Bundle params) {}
    }

    private static String firstMatch(Bundle data) {
        ArrayList<String> matches = data == null ? null : data.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        if (matches != null) for (String text : matches) if (text != null && !text.trim().isEmpty()) return text.trim();
        return "";
    }
}
