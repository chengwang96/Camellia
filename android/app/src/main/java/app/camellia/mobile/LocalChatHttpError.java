package app.camellia.mobile;

import org.json.JSONObject;
import java.util.List;
import java.util.Locale;

final class LocalChatHttpError extends LocalizedFailure.IO {
    final boolean tryNextKey;

    private LocalChatHttpError(String zh, String en, boolean tryNextKey) {
        super(zh, en);
        this.tryNextKey = tryNextKey;
    }

    static LocalChatHttpError from(int status, String source, List<String> keys, String host, int attempt, int total) {
        String detail = "", type = "";
        try {
            JSONObject body = new JSONObject(source);
            Object error = body.opt("error");
            if (error instanceof JSONObject) {
                JSONObject nested = (JSONObject) error;
                detail = string(nested, "message");
                type = string(nested, "code") + " " + string(nested, "type");
            } else if (error instanceof String) detail = (String) error;
            if (detail.isEmpty()) detail = string(body, "message");
            type += " " + string(body, "code") + " " + string(body, "type");
        } catch (Exception ignored) {}
        String evidence = redact(type + " " + detail, keys).toLowerCase(Locale.ROOT);
        boolean quota = evidence.matches("(?s).*(quota|limit|plan|entitle|subscription|exceed|credit|balance|upgrade_required|余额|额度).*");
        boolean explicitQuota = evidence.matches("(?s).*(insufficient[_ ]quota|quota[_ ]exceeded|insufficient[_ ]balance|insufficient[_ ]credit|credit[_ ]balance[^.]*too low|monthly[^.]*limit[^.]*(exceeded|reached)|月额度[^.]*(用完|耗尽|不足)|余额不足|额度耗尽).*");
        boolean authentication = evidence.matches("(?s).*(invalid[_ ]api[_ ]key|invalid[_ ]key|invalid api token|authentication_error|unauthorized|invalid_token).*");
        boolean html = source.toLowerCase(Locale.ROOT).matches("(?s).*<(html|!doctype|head|body)\\b.*");
        boolean networkRestriction = evidence.matches("(?s).*(region|country|ip address|firewall|cloudflare|waf|地区|地域|防火墙).*");
        if (networkRestriction || html) { quota = false; authentication = false; }
        boolean quotaRejection = !html && !networkRestriction && explicitQuota && status >= 400 && status < 500;
        String zh, en;
        if (status == 401 || status == 403 && authentication) {
            zh = "密钥认证被拒绝，请检查 API 密钥";
            en = "API key authentication rejected";
        } else if (status == 402 || status == 403 && quota || quotaRejection) {
            zh = "额度或套餐权限不足，请检查供应商账户";
            en = "Check provider quota or subscription";
        } else if (status == 429) {
            zh = "达到额度或速率限制";
            en = "Quota or rate limit reached";
        } else if (status == 403) {
            if (html) {
                zh = "服务商或网络网关拒绝访问，请检查 IP、地区和网络防护规则";
                en = "Provider or gateway denied access. Check IP address, region and network restrictions";
            } else {
                zh = "服务商拒绝访问；可能涉及模型权限、账户或网络限制";
                en = "Access denied; check model access, account or network restrictions";
            }
        } else if (status >= 300 && status < 400) {
            zh = "API 地址发生重定向，为保护密钥未跟随";
            en = "API redirect blocked to protect credentials";
        } else if (status >= 500) {
            zh = "上游服务暂时异常，未自动重发";
            en = "Upstream error; not automatically resent";
        } else {
            zh = "请检查 API 地址、模型及请求参数";
            en = "Check API URL, model and request parameters";
        }
        String safe = html ? "" : redact((type.trim() + " " + detail).trim(), keys);
        String prefix = "API HTTP " + status + " · " + host;
        String progress = attempt + "/" + total;
        return new LocalChatHttpError(
            prefix + (total > 1 ? " · 尝试密钥 " + progress : "") + "\n" + zh + (safe.isEmpty() ? "" : "\n服务商信息：" + safe),
            prefix + (total > 1 ? " · Key attempt " + progress : "") + "\n" + en + (safe.isEmpty() ? "" : "\nProvider: " + safe),
            !html && !networkRestriction && (status == 401 || status == 402 || status == 429 || status == 403 && (quota || authentication) || quotaRejection));
    }

    private static String string(JSONObject object, String key) {
        Object value = object.opt(key); return value instanceof String ? (String) value : "";
    }

    static String redact(String value, List<String> keys) {
        for (String key : keys) {
            if (key.isEmpty()) continue;
            value = value.replace(key, "[redacted]");
            String escaped = JSONObject.quote(key);
            value = value.replace(escaped.substring(1, escaped.length() - 1), "[redacted]");
            try { value = value.replace(java.net.URLEncoder.encode(key, "UTF-8"), "[redacted]"); } catch (Exception ignored) {}
        }
        value = value.replaceAll("(?i)Bearer\\s+[^\\s\"<>]+", "Bearer [redacted]")
            .replaceAll("(?i)\\bsk-[a-z0-9_-]+", "[redacted]")
            .replaceAll("(?i)(api[_-]?key|access[_-]?token|authorization)([\\s\"']*[:=][\\s\"']*)[^\\s,\"'<>]+", "$1$2[redacted]")
            .replaceAll("[\\p{Cntrl}\\p{Cf}]", " ").replaceAll("\\s+", " ").trim();
        return value.length() > 500 ? value.substring(0, 500) + "…" : value;
    }
}
