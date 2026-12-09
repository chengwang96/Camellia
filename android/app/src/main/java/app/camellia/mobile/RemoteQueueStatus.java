package app.camellia.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

/** Pure state and copy for the remote send queue, separate from its views. */
final class RemoteQueueStatus {
    enum Phase {
        EMPTY, SUBMITTING, PAUSED, SENDING, WAITING, GOAL, READY
    }

    private RemoteQueueStatus() {}

    private static String label(boolean chinese, String zh, String en) {
        return chinese ? zh : en;
    }

    static int size(JSONArray queue) {
        return queue == null ? 0 : queue.length();
    }

    static boolean hasState(JSONArray queue, String wanted) {
        for (int index = 0; index < size(queue); index++) {
            JSONObject entry = queue.optJSONObject(index);
            if (entry != null && wanted.equals(entry.optString("state"))) return true;
        }
        return false;
    }

    /** Whether this exact entry still holds the computer-side edit lease. */
    static boolean isEditing(JSONArray queue, String id) {
        for (int index = 0; index < size(queue); index++) {
            JSONObject entry = queue.optJSONObject(index);
            if (entry != null && id.equals(entry.optString("id")))
                return "editing".equals(entry.optString("state"));
        }
        return false;
    }

    static boolean hasFailed(JSONArray queue) {
        return hasState(queue, "failed");
    }

    static boolean paused(JSONArray queue) {
        return hasFailed(queue) || hasState(queue, "paused");
    }

    /** The phase the sheet should explain before the user opens an individual item. */
    static Phase phase(JSONArray queue, boolean busy, boolean goal, boolean pending) {
        if (size(queue) == 0) return Phase.EMPTY;
        if (pending) return Phase.SUBMITTING;
        if (paused(queue)) return Phase.PAUSED;
        if (hasState(queue, "starting")) return Phase.SENDING;
        if (busy) return Phase.WAITING;
        if (goal) return Phase.GOAL;
        return Phase.READY;
    }

    static String phaseLabel(Phase phase, boolean chinese) {
        return switch (phase) {
            case SUBMITTING -> label(chinese, "正在提交队列操作", "Updating the queue");
            case PAUSED -> label(chinese, "队列已暂停", "Queue paused");
            case SENDING -> label(chinese, "正在发送消息", "Sending a message");
            case WAITING -> label(chinese, "等待当前任务结束", "Waiting for the current task");
            case GOAL -> label(chinese, "等待目标继续", "Waiting for the goal");
            case READY -> label(chinese, "准备按顺序发送", "Ready to send in order");
            default -> label(chinese, "发送队列", "Send queue");
        };
    }

    static String source(JSONObject entry, boolean chinese) {
        return entry != null && "desktop".equals(entry.optString("source"))
            ? label(chinese, "电脑", "Computer")
            : label(chinese, "手机", "Mobile");
    }

    static String state(JSONObject entry, int index, boolean busy, boolean goal, boolean chinese) {
        String state = entry == null ? "" : entry.optString("state");
        if (state.equals("editing")) return "desktop".equals(entry.optString("editingBy"))
            ? label(chinese, "电脑上正在编辑", "Editing on computer")
            : label(chinese, "手机上正在编辑", "Editing on phone");
        if (state.equals("starting")) return label(chinese, "正在发送", "Sending");
        if (state.equals("failed")) return label(chinese, "发送失败", "Failed");
        if (state.equals("paused")) return label(chinese, "已暂停", "Paused");
        if (busy) return label(chinese, "等待当前任务结束", "Waiting for the current task");
        if (goal) return label(chinese, "等待目标继续", "Waiting for the goal");
        return index == 0
            ? label(chinese, "下一条发送", "Next to send")
            : label(chinese, "排队中", "Queued");
    }

    static String counts(JSONArray queue, boolean chinese) {
        int mobile = 0, desktop = 0;
        for (int index = 0; index < size(queue); index++) {
            JSONObject entry = queue.optJSONObject(index);
            if (entry == null) continue;
            if ("desktop".equals(entry.optString("source"))) desktop++;
            else mobile++;
        }
        if (mobile == 0 && desktop == 0) return label(chinese, "队列消息", "Queued messages");
        if (desktop == 0) return label(chinese, "手机 " + mobile, mobile + " mobile");
        if (mobile == 0) return label(chinese, "电脑 " + desktop, desktop + " computer");
        return label(chinese, "手机 " + mobile + " · 电脑 " + desktop,
            mobile + " mobile · " + desktop + " computer");
    }

    static String error(JSONArray queue) {
        for (int index = 0; index < size(queue); index++) {
            JSONObject entry = queue.optJSONObject(index);
            String error = entry == null ? "" : entry.optString("error").trim();
            if (!error.isEmpty()) return error;
        }
        return "";
    }
}
