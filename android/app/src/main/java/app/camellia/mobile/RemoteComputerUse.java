package app.camellia.mobile;

import org.json.JSONArray;
import org.json.JSONObject;

/** A bounded view of the computer-use task that belongs to this conversation. */
final class RemoteComputerUse {
    private RemoteComputerUse() { }

    static boolean present(JSONObject task) {
        return task != null && !task.optString("taskId").isEmpty();
    }

    static boolean actionable(JSONObject task) {
        return present(task) && task.optBoolean("actionable");
    }

    static boolean awaitingApproval(JSONObject task) {
        return present(task) && task.optString("status").equals("awaiting_approval");
    }

    static boolean hasConfirmation(JSONObject task) {
        return present(task) && task.optJSONObject("confirmation") != null;
    }

    static boolean isWeb(JSONObject task) {
        return present(task) && task.optString("kind").equals("web");
    }

    static boolean isDesktop(JSONObject task) {
        return present(task) && task.optString("kind").equals("desktop");
    }

    static boolean needsAction(JSONObject task) {
        if (!present(task)) return false;
        return awaitingApproval(task) || actionable(task) && hasConfirmation(task);
    }

    static String title(JSONObject task, boolean zh) {
        if (!present(task)) return "";
        if (task.optJSONObject("confirmation") != null)
            return task.optJSONObject("confirmation").optString("kind").equals("origin")
                ? tr(zh, "允许访问新网站？", "Allow this website?")
                : tr(zh, "允许上传文件？", "Allow this file upload?");
        String status = task.optString("status");
        if (status.equals("awaiting_approval")) return tr(zh, "等待批准 computer use", "Waiting for computer-use approval");
        if (status.equals("running")) return tr(zh, "computer use 进行中", "Computer use running");
        if (status.equals("starting")) return tr(zh, "computer use 正在启动", "Computer use starting");
        if (status.equals("stopping")) return tr(zh, "computer use 正在停止", "Computer use stopping");
        if (status.equals("completed")) return tr(zh, "computer use 已完成", "Computer use completed");
        if (status.equals("cancelled")) return tr(zh, "computer use 已停止", "Computer use stopped");
        if (status.equals("denied")) return tr(zh, "computer use 已拒绝", "Computer use denied");
        if (status.equals("needs_login")) return tr(zh, "需要登录网站", "Website sign-in needed");
        if (status.equals("failed")) return tr(zh, "computer use 失败", "Computer use failed");
        return tr(zh, "computer use", "Computer use");
    }

    static String target(JSONObject task, boolean zh) {
        if (!present(task)) return "";
        JSONObject target = task.optJSONObject("target");
        if (target == null) return "";
        if (isWeb(task)) return target.optString("url");
        StringBuilder value = new StringBuilder();
        String app = target.optString("app");
        if (!app.isEmpty()) value.append(app);
        if (!target.isNull("pid")) value.append(value.length() == 0 ? "" : " · ").append("PID ").append(target.optInt("pid"));
        if (!target.isNull("windowId")) value.append(value.length() == 0 ? "" : " · ").append(tr(zh, "窗口 ", "Window ")).append(target.optInt("windowId"));
        return value.toString();
    }

    static String confirmationTarget(JSONObject task, boolean zh) {
        if (!present(task)) return "";
        JSONObject confirmation = task.optJSONObject("confirmation");
        if (confirmation == null) return "";
        String url = confirmation.optString("url");
        String origin = confirmation.optString("origin");
        JSONArray files = confirmation.optJSONArray("filePaths");
        if (files == null || files.length() == 0) {
            if (!url.isEmpty()) return url;
            return origin;
        }
        StringBuilder value = new StringBuilder();
        String destination = !url.isEmpty() ? url : origin;
        if (!destination.isEmpty()) value.append(tr(zh, "上传到", "Upload to") + ": ").append(destination).append("\n\n");
        for (int index = 0; index < files.length(); index++) {
            if (index > 0) value.append("\n");
            value.append(files.optString(index));
        }
        return value.toString();
    }

    static String currentStep(JSONObject task, boolean zh) {
        if (!present(task)) return "";
        JSONArray timeline = task.optJSONArray("timeline");
        JSONObject latest = timeline == null || timeline.length() == 0 ? null : timeline.optJSONObject(timeline.length() - 1);
        if (latest == null) return "";
        String action = latest.optString("action");
        String result = latest.optString("result");
        String value = action.isEmpty() ? result : action;
        if (!result.isEmpty() && !result.equals(action)) value += " · " + result;
        return value;
    }

    static String summary(JSONObject task, boolean zh) {
        if (!present(task)) return "";
        if (needsAction(task)) return tr(zh, "需要你在手机确认", "Needs your decision");
        String status = task.optString("status");
        if (status.equals("running")) return tr(zh, "进行中", "Running");
        if (status.equals("starting")) return tr(zh, "正在启动", "Starting");
        if (status.equals("completed")) return tr(zh, "已完成", "Completed");
        if (status.equals("cancelled")) return tr(zh, "已停止", "Stopped");
        if (status.equals("needs_login")) return tr(zh, "等待登录", "Waiting for sign-in");
        return "";
    }

    static String activity(JSONObject task, boolean zh) {
        String status = task == null ? "" : task.optString("status");
        if (task != null && (status.equals("awaiting_approval")
                || (status.equals("starting") || status.equals("running")) && task.optJSONObject("confirmation") != null))
            return tr(zh, "等待确认", "Needs approval");
        if (status.equals("running") || status.equals("starting")) return tr(zh, "进行中", "Running");
        if (status.equals("stopping")) return tr(zh, "正在停止", "Stopping");
        if (status.equals("needs_login")) return tr(zh, "需要登录", "Needs sign-in");
        if (status.equals("failed")) return tr(zh, "失败", "Failed");
        return "";
    }

    private static String tr(boolean zh, String chinese, String english) {
        return zh ? chinese : english;
    }
}
