package app.camellia.mobile;

/**
 * The launch page's copy, kept apart from its view so the stages can be
 * checked without creating an Activity.
 *
 * <p>A fresh install has no node identity yet, so calling the first second
 * "connecting" would be a promise the app has not made. Existing identities
 * start a node; external mode has no embedded node to wait for at all. The
 * page may stay open through a sign-in, so the sign-in state is terminal
 * here rather than another spinner step.
 */
final class StartupNotice {
    enum Stage { PREPARING, STARTING, SIGN_IN, OFFLINE, READY, FAILED }

    private StartupNotice() {}

    static Stage stage(boolean hasIdentity, boolean embedded, boolean externalMode,
                       String nodeState, boolean failed, boolean offline) {
        if (externalMode || !embedded) return Stage.READY;
        if (offline) return Stage.OFFLINE;
        if (failed) return Stage.FAILED;
        if ("Running".equals(nodeState)) return Stage.READY;
        if ("NeedsLogin".equals(nodeState) || "NeedsMachineAuth".equals(nodeState)) return Stage.SIGN_IN;
        return hasIdentity ? Stage.STARTING : Stage.PREPARING;
    }

    static boolean waiting(Stage stage) {
        return stage == Stage.PREPARING || stage == Stage.STARTING || stage == Stage.OFFLINE;
    }

    static boolean settled(boolean hasIdentity, boolean embedded, boolean externalMode,
                           String nodeState, boolean failed, boolean offline) {
        Stage stage = stage(hasIdentity, embedded, externalMode, nodeState, failed, offline);
        return !waiting(stage);
    }

    static String label(boolean hasIdentity, boolean embedded, boolean externalMode,
                        String nodeState, boolean failed, boolean offline, boolean chinese) {
        switch (stage(hasIdentity, embedded, externalMode, nodeState, failed, offline)) {
            case PREPARING: return chinese ? "准备网络组件" : "Preparing the network component";
            case STARTING: return chinese ? "启动内置网络" : "Starting the embedded network";
            case SIGN_IN: return chinese ? "等待登录" : "Waiting for sign-in";
            case OFFLINE: return chinese ? "等待网络连接" : "Waiting for a network connection";
            case READY: return "";
            case FAILED:
            default: return chinese ? "网络启动失败" : "The network did not start";
        }
    }
}
