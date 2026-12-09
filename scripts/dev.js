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
const electron = require('electron');
const { StringDecoder } = require('node:string_decoder');
const { prepareDevelopmentExecutable } = require('./prepare-dev-executable.cjs');

// ERR_CONNECTION_CLOSED (-100) and ERR_CONNECTION_RESET (-101) during a TLS
// handshake. Other net_error values are different faults and stay visible.
const CHROMIUM_TLS_RETRY = /^\[[^\]]*:ERROR:net\\socket\\ssl_client_socket_impl\.cc:\d+\] handshake failed; returned -1, SSL error code \d+, net_error -(?:100|101)$/;
const BLINK_WIDGET_REJECTION = /^\[[^\]]*:ERROR:mojo\\public\\cpp\\bindings\\lib\\interface_endpoint_client\.cc:\d+\] Message (\d+) rejected by interface blink\.mojom\.(WidgetHost|Widget)$/;

function isChromiumTlsRetry(line) {
  return CHROMIUM_TLS_RETRY.test(line.endsWith('\r') ? line.slice(0, -1) : line);
}

function blinkWidgetRejection(line) {
  const match = BLINK_WIDGET_REJECTION.exec(line);
  return match ? `blink.${match[2]}#${match[1]}` : null;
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
      child.kill(signal);
    });
  }
  child.on('exit', (code, signal) => {
    if (stopping) process.exit(code ?? 0);
    if (!signal) process.exit(code ?? 0);
    try { process.kill(process.pid, signal); }
    catch { process.exit(1); }
  });
}

module.exports = { filterStream, isChromiumTlsRetry, blinkWidgetRejection };
