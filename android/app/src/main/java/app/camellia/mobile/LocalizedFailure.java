package app.camellia.mobile;

import java.io.IOException;

/** Keep app messages separate from opaque provider and system diagnostics. */
interface LocalizedFailure {
    String message(boolean chinese);

    static String message(Throwable error, boolean chinese) {
        return error instanceof LocalizedFailure
            ? ((LocalizedFailure) error).message(chinese) : error.getMessage();
    }

    final class Validation extends IllegalArgumentException implements LocalizedFailure {
        private final String zh;

        Validation(String zh, String en) {
            super(en);
            this.zh = zh;
        }

        @Override public String message(boolean chinese) { return chinese ? zh : getMessage(); }
    }

    class IO extends IOException implements LocalizedFailure {
        private final String zh;

        IO(String zh, String en) { this(zh, en, null); }

        IO(String zh, String en, Throwable cause) {
            super(en, cause);
            this.zh = zh;
        }

        @Override public String message(boolean chinese) { return chinese ? zh : getMessage(); }
    }
}
