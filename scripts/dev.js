'use strict';

// Development launcher: runs Electron and hides only Chromium's per-request
// TLS handshake chatter. A background web preload can retry an unreachable
// host every few seconds and flood the terminal with identical lines. The
// desktop records the underlying failure itself and the web view shows its own
// error state, so no diagnostic is lost. Rejected blink widget messages are
// also collapsed into one counted line per burst; they do not crash the window
// and would otherwise dominate the terminal. Set CAMELLIA_DEV_VERBOSE=1 to see
// the raw lines again.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const electron = require('electron');
const { StringDecoder } = require('node:string_decoder');
const { prepareDevelopmentExecutable } = require('./prepare-dev-executable.cjs');

// ERR_CONNECTION_CLOSED (-100) and ERR_CONNECTION_RESET (-101) during a TLS
// handshake. Other net_error values are different faults and stay visible.
const CHROMIUM_TLS_RETRY = /^\[[^\]]*:ERROR:net\\socket\\ssl_client_socket_impl\.cc:\d+\] handshake failed; returned -1, SSL error code \d+, net_error -(?:100|101)$/;
const BLINK_WIDGET_REJECTION = /^\[[^\]]*:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client\.cc:\d+\] Message (\d+) rejected by interface blink\.mojom\.(WidgetHost|Widget)$/;

// Chromium terminates its Windows log lines with CRLF, so every matcher has to
// see the line without the carriage return. Stripping it in one place keeps the
// patterns anchored with $ instead of tolerating an optional \r in each of them.
function chomp(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function isChromiumTlsRetry(line) {
  return CHROMIUM_TLS_RETRY.test(chomp(line));
}

function blinkWidgetRejection(line) {
  const match = BLINK_WIDGET_REJECTION.exec(chomp(line));
  return match ? `blink.${match[2]}#${match[1]}` : null;
}

// NTSTATUS 0xC000013A: the console delivered CTRL_C_EVENT and the default
// handler ended the process. Windows reports it as an unsigned exit code.
const CONTROL_C_EXIT_CODE = 3221225786;

// Explain how the desktop ended. Electron's own log cannot distinguish a
// signal from an outside kill, and on Windows child.kill() is TerminateProcess,
// so this line is the only record of which path was taken.
function explainExit(code, signal, forwarded) {
  if (signal === 'SIGINT' || signal === 'SIGTERM') {
    return forwarded
      ? `this launcher forwarded ${signal}; on Windows that is TerminateProcess, so the desktop could not clean up`
      : `${signal} came from outside the launcher; the desktop was killed without a chance to clean up`;
  }
  if (code === CONTROL_C_EXIT_CODE) return 'the console Ctrl-C ended the desktop directly (CTRL_C_EVENT)';
  if (code === 0) return 'clean exit: the desktop ran its own shutdown path';
  if (code === 1) return 'exit code 1: app.exit(1) or an outside TerminateProcess';
  return 'exit code ' + code;
}

// An exit handler runs in the same tick as process.exit, so buffered stream
// writes would be lost. Write synchronously, then fall back to the stream.
function report(message) {
  const text = '[dev] ' + message + '\n';
  try { fs.writeSync(2, text); }
  catch { try { process.stderr.write(text); } catch { /* Diagnostics must not break shutdown. */ } }
}

function filterStream(input, output, { verbose = false, endOutput = false } = {}) {
  if (verbose) {
    input.pipe(output, { end: endOutput });
    return () => input.unpipe(output);
  }
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  let burst = null;
  let flushTimer = null;
  const flushBurst = () => {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!burst) return;
    const kinds = [...burst.kinds].sort().join(', ');
    const count = burst.count > 1 ? ` \u00d7${burst.count}` : '';
    output.write(`[chromium] ignored stale window message${count}: ${kinds} (normal while a page or window is closing)\n`);
    burst = null;
  };
  const forward = line => {
    if (line === '') return;
    if (isChromiumTlsRetry(line)) return;
    const kind = blinkWidgetRejection(line);
    if (kind) {
      if (!burst) burst = { kinds: new Set(), count: 0 };
      burst.kinds.add(kind);
      burst.count++;
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flushBurst, 250);
      flushTimer.unref?.();
      return;
    }
    flushBurst();
    output.write(line + '\n');
  };
  const onData = chunk => {
    buffer += decoder.write(chunk);
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) forward(line);
    // Chromium always terminates its log lines, but a writer that never does
    // must not turn this filter into an unbounded buffer.
    if (buffer.length > 64 * 1024) {
      forward(buffer);
      buffer = '';
    }
  };
  const onEnd = () => {
    buffer += decoder.end();
    if (buffer) forward(buffer);
    buffer = '';
    flushBurst();
    if (endOutput) output.end();
  };
  input.on('data', onData);
  input.on('end', onEnd);
  return () => {
    clearTimeout(flushTimer);
    input.off('data', onData);
    input.off('end', onEnd);
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const verbose = process.env.CAMELLIA_DEV_VERBOSE === '1' || args.includes('--raw-output');
  const forwarded = args.filter(arg => arg !== '--raw-output');
  // The override exists so the launcher's filtering can be tested without
  // starting a real desktop window.
  let executable = process.env.CAMELLIA_DEV_ELECTRON || electron;
  let developmentIdentity = false;
  if (!process.env.CAMELLIA_DEV_ELECTRON) {
    try {
      const prepared = prepareDevelopmentExecutable({ electronPath: electron });
      executable = prepared.executable;
      developmentIdentity = prepared.developmentIdentity;
    } catch (error) {
      process.stderr.write('Camellia development identity setup failed: ' + error.message + '\n');
    }
  }
  const electronArgs = process.env.CAMELLIA_DEV_ELECTRON_SCRIPT
    ? [process.env.CAMELLIA_DEV_ELECTRON_SCRIPT, ...forwarded]
    : ['.', ...forwarded];
  const startedAt = Date.now();
  const child = spawn(executable, electronArgs, {
    stdio: ['inherit', 'pipe', 'pipe'],
    env: { ...process.env, ...(developmentIdentity ? { CAMELLIA_DEV_IDENTITY: '1' } : {}) },
  });
  let stopping = false;
  filterStream(child.stdout, process.stdout, { verbose });
  filterStream(child.stderr, process.stderr, { verbose });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stopping = true;
      report(`received ${signal}, forwarding it to the desktop (pid ${child.pid})`);
      child.kill(signal);
    });
  }
  child.on('exit', (code, signal) => {
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    report(`desktop exited after ${seconds}s: code=${code} signal=${signal} forwarded=${stopping} `
      + '\u2014 ' + explainExit(code, signal, stopping));
    if (stopping) process.exit(code ?? 0);
    if (!signal) process.exit(code ?? 0);
    try { process.kill(process.pid, signal); }
    catch { process.exit(1); }
  });
}

module.exports = { filterStream, isChromiumTlsRetry, blinkWidgetRejection, explainExit, CONTROL_C_EXIT_CODE };
