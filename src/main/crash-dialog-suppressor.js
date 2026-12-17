'use strict';

// Electron installs its own uncaughtException listener before the application
// loads. If it is still the only listener when an exception escapes, Electron
// opens a native "A JavaScript error occurred in the main process" box and
// keeps the process alive. An unattended desktop must not wait on that box:
// take the process down so the launcher can report and restart it.
//
// The guard has to run before every local module require: a syntax error or a
// missing file while loading the app would otherwise reach Electron's dialog
// first. It stays installed for the rest of the run and yields once the main
// process installs its own fatal-logging handler.
function installCrashDialogSuppressor({ runtime = process, exit = code => runtime.exit(code) } = {}) {
  const startupListeners = runtime.listenerCount?.('uncaughtException') ?? 0;
  function guard(error) {
    // Electron's listener plus this guard make up the startup listeners. Any
    // additional one is the application handler, which logs and exits itself.
    if (runtime.listenerCount?.('uncaughtException') > startupListeners + 1) return;
    let text;
    try { text = String(error?.stack || error?.message || error); } catch { text = '[Unprintable startup error]'; }
    try { runtime.stderr?.write(`Camellia main process failed: ${text}\n`); } catch {}
    runtime.exitCode = 1;
    exit(1);
  }
  runtime.on('uncaughtException', guard);
  return () => {
    runtime.off?.('uncaughtException', guard);
  };
}

module.exports = { installCrashDialogSuppressor };
