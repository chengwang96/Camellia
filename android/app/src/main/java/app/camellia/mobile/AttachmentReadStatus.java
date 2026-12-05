package app.camellia.mobile;

import java.util.HashMap;
import java.util.Map;

/** Per-conversation attachment import state; one chat must never block another. */
final class AttachmentReadStatus {
    private static final class State {
        int completed;
        int total;
    }

    private final Map<String, State> states = new HashMap<>();

    synchronized void begin(String key, int total) {
        if (key == null || key.isEmpty()) return;
        State state = new State();
        state.total = Math.max(0, total);
        states.put(key, state);
    }

    synchronized void progress(String key, int completed, int total) {
        State state = states.get(key);
        if (state == null) {
            state = new State();
            states.put(key, state);
        }
        state.total = Math.max(0, total);
        state.completed = Math.max(0, Math.min(completed, state.total));
    }

    synchronized void finish(String key) {
        if (key != null) states.remove(key);
    }

    synchronized void fail(String key) {
        if (key != null) states.remove(key);
    }

    synchronized boolean active(String key) {
        State state = key == null ? null : states.get(key);
        return state != null && state.completed < state.total;
    }

    synchronized String label(String key, boolean chinese) {
        State state = key == null ? null : states.get(key);
        if (state == null || state.completed >= state.total) return "";
        if (state.total <= 0) return chinese ? "正在读取附件…" : "Reading attachments…";
        return chinese ? "正在读取附件 " + state.completed + "/" + state.total + "…"
            : "Reading attachments " + state.completed + "/" + state.total + "…";
    }
}
