package app.camellia.mobile;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.hardware.SensorPrivacyManager;
import android.media.AudioManager;
import android.os.Build;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.widget.Toast;

/** Android speech service and microphone access for a single composer. */
class ComposerSpeech {
    private static final int MICROPHONE_REQUEST = 7402;
    private SpeechRecognizer recognizer;

    boolean available(Activity activity) { return SpeechRecognizer.isRecognitionAvailable(activity); }

    boolean servicePermission(Activity activity) {
        String component = Settings.Secure.getString(activity.getContentResolver(), "voice_recognition_service");
        if (component == null || component.isBlank()) return true;
        try {
            String pkg;
            try {
                android.content.ComponentName name = android.content.ComponentName.unflattenFromString(component);
                pkg = activity.getPackageManager().getServiceInfo(name, 0).packageName;
            } catch (PackageManager.NameNotFoundException | RuntimeException ignored) {
                pkg = component.split("/")[0];
            }
            return activity.getPackageManager().checkPermission(Manifest.permission.RECORD_AUDIO, pkg)
                == PackageManager.PERMISSION_GRANTED;
        } catch (RuntimeException error) {
            return true;
        }
    }

    boolean permitted(Activity activity) {
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return true;
        activity.requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, MICROPHONE_REQUEST);
        return false;
    }

    static void permissionResult(Activity activity, int code, int[] grants, boolean chinese) {
        if (code != MICROPHONE_REQUEST) return;
        // The permission dialog ends the original touch. Never open the microphone from its callback.
        boolean granted = grants.length > 0 && grants[0] == PackageManager.PERMISSION_GRANTED;
        String message = granted ? (chinese ? "再次长按输入框即可说话" : "Hold the message field again to speak")
            : (chinese ? "请在系统设置中允许麦克风权限后再试" : "Allow microphone access in Settings to dictate");
        Toast.makeText(activity, message, Toast.LENGTH_SHORT).show();
    }

    static boolean microphoneBlocked(Activity activity) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false;
        SensorPrivacyManager privacy = activity.getSystemService(SensorPrivacyManager.class);
        AudioManager audio = activity.getSystemService(AudioManager.class);
        return privacy != null && audio != null
            && privacy.supportsSensorToggle(SensorPrivacyManager.Sensors.MICROPHONE)
            && audio.isMicrophoneMute();
    }

    void start(Activity activity, boolean chinese, RecognitionListener listener) {
        recognizer = SpeechRecognizer.createSpeechRecognizer(activity);
        recognizer.setRecognitionListener(listener);
        Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, chinese ? "zh-CN" : "en-US")
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        recognizer.startListening(intent);
    }

    void stop() { recognizer.stopListening(); }

    void close(boolean cancel) {
        if (recognizer == null) return;
        if (cancel) try { recognizer.cancel(); } catch (RuntimeException ignored) {}
        try { recognizer.destroy(); } catch (RuntimeException ignored) {}
        recognizer = null;
    }
}
