package app.camellia.mobile;

import java.util.ArrayList;
import org.json.JSONArray;
import org.json.JSONObject;

/** Work state from the host, independent of connection messages and token usage. */
final class RemoteWorkStatus {
    private static String label(boolean zh, String chinese, String english) { return zh ? chinese : english; }
    private static int size(JSONArray value) { return value == null ? 0 : value.length(); }

    private static String failure(JSONObject conversation) {
        JSONObject status = conversation == null ? null : conversation.optJSONObject("status");
        if (status == null || status.optInt("version") != 1 || !status.optString("state").equals("failed")) return "";
        return status.optString("error", "").trim();
    }

    static boolean failed(JSONObject conversation) {
        JSONObject status = conversation == null ? null : conversation.optJSONObject("status");
        return status != null && status.optInt("version") == 1 && status.optString("state").equals("failed");
    }

    static String failureReason(JSONObject conversation) { return failure(conversation); }

    static String approval(JSONArray requests, boolean zh) {
        for (int i = 0; i < size(requests); i++) {
            JSONObject request = requests.optJSONObject(i);
            if (request != null && size(request.optJSONArray("questions")) > 0) return label(zh, "等待你回答问题", "Waiting for your answer");
        }
        return label(zh, "等待审批", "Waiting for approval");
    }

    static String goal(JSONObject goal, boolean zh) {
        String phase = goal.optString("phase");
        boolean running = phase.equals("active") && goal.optBoolean("armed");
        JSONObject verification = goal.optJSONObject("verification");
        String check = verification == null ? "" : verification.optString("status");
        if (check.equals("rejected")) return label(zh, "独立核查未通过", "Independent check did not pass");
        if (check.equals("inconclusive") || check.equals("error")) return label(zh, "核查未完成", "Verification did not finish");
        if (check.equals("running")) return label(zh, "正在独立核查", "Checking the completion claim");
        if (phase.equals("complete")) return label(zh, "目标已完成", "Goal complete");
        if (phase.equals("blocked")) return label(zh, "目标受阻", "Goal blocked");
        if (running && goal.optJSONObject("waiting") != null) return label(zh, "目标等待中", "Goal waiting");
        return running ? label(zh, "目标进行中", "Goal running") : label(zh, "目标已暂停", "Goal paused");
    }

    static String automation(JSONObject goal, JSONArray tasks, boolean zh) {
        String value = goal == null ? "" : goal(goal, zh);
        int count = size(tasks);
        if (count > 0) value += (value.isEmpty() ? "" : " · ") + label(zh, "定时任务 " + count, "Scheduled tasks " + count);
        return value;
    }

    /** Computer use outranks ordinary tool approvals: it is a whole task, not one command. */
    static String computerUse(JSONObject task, boolean zh) {
        if (!RemoteComputerUse.present(task)) return "";
        if (RemoteComputerUse.needsAction(task)) return RemoteComputerUse.title(task, zh);
        String status = task.optString("status");
        if (status.equals("running")) return label(zh, "computer use 进行中", "Computer use running");
        if (status.equals("starting")) return label(zh, "computer use 正在启动", "Computer use starting");
        if (status.equals("stopping")) return label(zh, "computer use 正在停止", "Computer use stopping");
        if (status.equals("needs_login")) return label(zh, "computer use 需要登录", "Computer use needs sign-in");
        return "";
    }

    /** The tasks the desktop still runs after its reply, or null when it sent none. */
    private static JSONArray backgroundTasks(JSONObject conversation) {
        JSONObject work = conversation == null ? null : conversation.optJSONObject("backgroundWork");
        return work == null ? null : work.optJSONArray("tasks");
    }

    private static boolean hasTaskId(JSONObject task) {
        return task != null && !task.isNull("id") && !task.optString("id").isEmpty();
    }

    /** How many background tasks are still running, ignoring malformed entries. */
    static int backgroundCount(JSONObject conversation) {
        JSONArray tasks = backgroundTasks(conversation);
        if (tasks == null && conversation != null) return Math.max(0, conversation.optInt("backgroundTaskCount"));
        int count = 0;
        for (int i = 0; i < size(tasks); i++) {
            if (hasTaskId(tasks.optJSONObject(i))) count++;
        }
        return count;
    }

    static boolean backgroundUnknown(JSONObject conversation) {
        JSONArray tasks = backgroundTasks(conversation);
        for (int i = 0; i < size(tasks); i++) {
            JSONObject task = tasks.optJSONObject(i);
            if (hasTaskId(task) && task.optString("status").equals("unknown")) return true;
        }
        return false;
    }

    /** Exact native identities from the current host snapshot; old hosts are display-only. */
    static JSONArray stoppableBackgroundTasks(JSONObject conversation) {
        JSONArray tasks = backgroundTasks(conversation), targets = new JSONArray();
        for (int i = 0; i < size(tasks); i++) {
            JSONObject task = tasks.optJSONObject(i);
            if (!hasTaskId(task) || !task.optBoolean("canStop")
                    || task.optLong("runId", 0) <= 0 || !java.util.Arrays.asList("claude", "codex", "dsh", "kimi", "antigravity", "grok").contains(task.optString("engine"))) continue;
            try { targets.put(new JSONObject().put("id", task.getString("id")).put("engine", task.getString("engine")).put("runId", task.getLong("runId"))); }
            catch (org.json.JSONException ignored) { /* A malformed identity is never sent as a stop command. */ }
        }
        return targets;
    }

    /** The localized one-line summary for work that outlives its reply. */
    static String background(JSONObject conversation, boolean zh) {
        int count = backgroundCount(conversation);
        if (count == 0) return "";
        if (backgroundUnknown(conversation)) return label(zh, "后台状态未知 · 重试中", "Background status unknown · retrying");
        return label(zh, count + " 个后台任务运行中", count + (count == 1 ? " background task running" : " background tasks running"));
    }

    static String backgroundDescriptions(JSONObject conversation) {
        JSONArray tasks = backgroundTasks(conversation);
        ArrayList<String> descriptions = new ArrayList<>();
        for (int i = 0; i < size(tasks); i++) {
            JSONObject task = tasks.optJSONObject(i);
            if (!hasTaskId(task)) continue;
            String description = task.isNull("description") ? "" : task.optString("description");
            descriptions.add(description.isEmpty() ? task.optString("id") : description);
        }
        return String.join("\n\n", descriptions);
    }

    /** One entry per running task, preserving the host's order. */
    static ArrayList<String> backgroundRows(JSONObject conversation) {
        JSONArray tasks = backgroundTasks(conversation);
        ArrayList<String> rows = new ArrayList<>();
        for (int i = 0; i < size(tasks); i++) {
            JSONObject task = tasks.optJSONObject(i);
            if (!hasTaskId(task)) continue;
            String description = task.isNull("description") ? "" : task.optString("description");
            rows.add(description.isEmpty() ? task.optString("id") : description);
        }
        return rows;
    }

    private static boolean workingTool(JSONArray process, boolean typed) {
        for (int i = 0; i < size(process); i++) {
            JSONObject item = process.optJSONObject(i); if (item == null) continue;
            if (typed && !item.optString("type").equals("tool")) continue;
            String status = item.optString("status");
            if (status.equals("running") || status.equals("in_progress")) return true;
        }
        return false;
    }

    private static boolean emptyLive(JSONObject live) {
        return live != null && live.optString("text").isEmpty() && size(live.optJSONArray("process")) == 0;
    }

    private static String providerReason(String reason, boolean zh) {
        if (!zh) return reason;
        return switch (reason) {
            case "Key authentication failed" -> "Key 认证失败或已过期";
            case "Quota exhausted or plan unavailable" -> "额度已用完或订阅套餐不可用";
            case "Provider rate limit" -> "服务商限流";
            case "Model temporarily unavailable" -> "模型暂时不可用";
            case "Provider temporarily unavailable" -> "服务商暂时不可用";
            case "Connection failed or timed out" -> "连接失败或超时";
            case "Provider returned no visible reply" -> "服务商未返回可见内容";
            case "This route cannot handle the request format" -> "该线路无法处理此请求格式";
            case "Timed out" -> "请求超时";
            case "Network error" -> "网络错误";
            case "Configuration changed" -> "配置已变更";
            default -> reason;
        };
    }

    static String apiRoute(JSONObject route, boolean zh) {
        if (route == null) return "";
        String state = route.optString("state");
        if (state.equals("clear")) return "";
        JSONObject failure = route.optJSONObject("failure");
        String failed = "";
        if (failure != null) {
            String provider = failure.optString("provider").trim(), reason = providerReason(failure.optString("reason").trim(), zh);
            failed = provider.isEmpty() ? reason : reason.isEmpty() ? provider : provider + " · " + reason;
        }
        String phase = "";
        String provider = route.optString("provider").trim();
        if (state.equals("waiting")) {
            if (failed.isEmpty()) phase = provider.isEmpty() ? label(zh, "正在等待模型响应…", "Waiting for the model…")
                : label(zh, "正在等待 " + provider + " 响应…", "Waiting for a response from " + provider + "…");
            else phase = provider.isEmpty() ? label(zh, "正在尝试其他线路…", "Trying another route…")
                : label(zh, "正在尝试 " + provider + " 的其他线路…", "Trying another route through " + provider + "…");
        } else if (state.equals("exhausted")) {
            phase = label(zh, "当前没有可用的 API 线路，正在等待引擎处理错误…",
                "No available API route. Waiting for the engine to handle the error…");
        } else if (state.equals("interrupted")) {
            phase = label(zh, "供应商响应中断，正在等待引擎处理…",
                "The provider response was interrupted. Waiting for the engine…");
        }
        if (phase.isEmpty()) return "";
        return failed.isEmpty() ? phase : failed + " · " + phase;
    }

    static String conversation(JSONObject conversation, JSONObject live, JSONObject compaction, boolean zh) {
        String activity = conversation == null ? "" : conversation.optString("activity");
        if (live != null && (live.optInt("pendingApprovals") > 0 || size(live.optJSONArray("approvals")) > 0))
            return approval(live.optJSONArray("approvals"), zh);
        if (activity.equals("question")) return label(zh, "等待你回答问题", "Waiting for your answer");
        if (activity.equals("permission")) return label(zh, "等待审批", "Waiting for approval");
        if (compaction != null && compaction.optString("state").equals("running")) return label(zh, "正在压缩上下文…", "Compacting context…");
        if (emptyLive(live)) {
            String route = apiRoute(live.optJSONObject("apiRoute"), zh);
            if (!route.isEmpty()) return route;
        }
        if (live != null && workingTool(live.optJSONArray("process"), true)) return label(zh, "正在执行工具…", "Running tools…");
        if (emptyLive(live)) return label(zh, "等待模型响应…", "Waiting for the model…");
        if (live != null || activity.equals("running")) return label(zh, "正在回复…", "Replying…");
        return background(conversation, zh);
    }

    static String discussion(JSONObject group, boolean zh) {
        if (group == null) return "";
        if (group.optBoolean("stopping")) return label(zh, "正在停止…", "Stopping…");
        if (size(group.optJSONArray("pendingApprovals")) > 0) return approval(group.optJSONArray("pendingApprovals"), zh);
        if (group.optBoolean("verifying")) return label(zh, "正在验证成员连接…", "Verifying member connections…");
        boolean running = false, preparing = false, queued = false, tools = false;
        JSONArray deliveries = group.optJSONArray("deliveries");
        for (int i = 0; i < size(deliveries); i++) {
            JSONObject delivery = deliveries.optJSONObject(i); if (delivery == null) continue;
            switch (delivery.optString("status")) {
                case "stopping": return label(zh, "正在停止…", "Stopping…");
                case "preparing": preparing = true; break;
                case "queued": queued = true; break;
                case "running":
                    if (delivery.optString("phase").equals("approval")) return label(zh, "等待审批", "Waiting for approval");
                    running = true; tools |= workingTool(delivery.optJSONArray("tools"), false); break;
                default: break; // Old tools in completed deliveries are not current work.
            }
        }
        if (tools) return label(zh, "正在执行工具…", "Running tools…");
        if (running) return label(zh, "正在回复…", "Replying…");
        if (preparing) return label(zh, "正在准备回复…", "Preparing reply…");
        if (queued) return label(zh, "等待成员回复…", "Waiting for replies…");
        if (group.optBoolean("active")) return label(zh, "正在回复…", "Replying…");
        return "";
    }
}
