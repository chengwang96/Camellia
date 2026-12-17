'use strict';

function conciseUrl(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol === 'file:') return url.pathname;
    if (url.protocol === 'data:') return 'data:';
    // Electron treats data:, blob: and about: as opaque origins, whose
    // .origin is the literal string "null".
    return url.origin && url.origin !== 'null' ? url.origin + url.pathname : url.protocol;
  } catch {
    return '';
  }
}

function contentsUrl(contents) {
  try { return conciseUrl(contents?.getURL?.() || ''); } catch { return ''; }
}

// Navigation, visibility and widget-reparenting traces answer "what changed
// just before this Chromium message"; they are useful only while diagnosing.
// Failures still go through the ordinary log so a crash is never hidden behind
// a disabled preference.
function diagnosticLog(log) {
  return message => {
    try { (log.verbose || log)(message); } catch { /* diagnostics never mask the failure */ }
  };
}

function consoleDiagnostic(details, url = '') {
  const level = String(details?.level || '').toLowerCase();
  if (!['warn', 'warning', 'error'].includes(level)) return '';
  const source = conciseUrl(details.sourceId) || [details.sourceId, details.lineNumber]
    .filter(value => value !== undefined && value !== null && value !== '').join(':');
  const text = String(details.message || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  return [level, source, text].filter(Boolean).join(' ') + (url ? ` url=${url}` : '');
}

function isErrorLevel(details) {
  return String(details?.level || '').toLowerCase() === 'error';
}

// Record enough window lifecycle detail to connect a Chromium log line to the
// page that produced it. Titles, query strings, fragments and credentials are
// deliberately omitted.
function attachContentsDiagnostics(contents, { label, log }) {
  if (!contents || typeof contents.on !== 'function' || typeof log !== 'function') return () => {};
  let lastUrl = contentsUrl(contents);
  const trace = diagnosticLog(log);
  const note = message => {
    try { trace(`${message} label=${label}${lastUrl ? ` url=${lastUrl}` : ''}`); } catch { /* diagnostics never mask the failure */ }
  };
  const navigationStart = (details, url, isInPlace, isMainFrame) => {
    const isDocument = isInPlace === undefined ? !details?.isSameDocument : !isInPlace;
    const mainFrame = isMainFrame === undefined ? details?.isMainFrame !== false : Boolean(isMainFrame);
    if (!isDocument || !mainFrame) return;
    lastUrl = conciseUrl(details?.url ?? url) || lastUrl;
    note('window navigation start');
  };
  const navigationFinished = () => {
    lastUrl = contentsUrl(contents) || lastUrl;
    note('window loaded');
  };
  const navigationFailed = (_event, code, description, validatedURL, isMainFrame) => {
    if (!isMainFrame || code === -3) return;
    lastUrl = conciseUrl(validatedURL) || lastUrl;
    try { log(`window load failed: code=${code} description=${description || 'unknown'} label=${label}${lastUrl ? ` url=${lastUrl}` : ''}`); } catch { /* diagnostics never mask the failure */ }
  };
  const provisionalFailed = (...args) => navigationFailed(...args);
  const unresponsive = () => note('window unresponsive');
  const responsive = () => note('window responsive');
  const preloadFailed = (_event, preloadPath, error) => {
    try { log(`preload failed: path=${preloadPath} error=${error?.message || String(error || 'unknown')} label=${label}${lastUrl ? ` url=${lastUrl}` : ''}`); } catch { /* diagnostics never mask the failure */ }
  };
  let consoleWarnings = 0;
  const consoleMessage = details => {
    if (consoleWarnings >= 20) {
      if (consoleWarnings === 20) {
        consoleWarnings++;
        trace('window console further warnings suppressed');
      }
      return;
    }
    const diagnostic = consoleDiagnostic(details, lastUrl);
    if (diagnostic) {
      consoleWarnings++;
      if (isErrorLevel(details)) {
        try { log(`window console ${diagnostic} label=${label}`); } catch { /* diagnostics never mask the failure */ }
      } else {
        trace(`window console ${diagnostic} label=${label}`);
      }
    }
  };
  const rendererGone = (_event, details) => {
    try { log(`window renderer gone: reason=${details?.reason || 'unknown'} exitCode=${details?.exitCode ?? 'unknown'} label=${label}${lastUrl ? ` url=${lastUrl}` : ''}`); } catch { /* diagnostics never mask the failure */ }
  };
  const destroyed = () => {
    lastUrl = contentsUrl(contents) || lastUrl;
    note('window destroyed');
  };
  contents.on('did-start-navigation', navigationStart);
  contents.on('did-finish-load', navigationFinished);
  contents.on('did-fail-load', navigationFailed);
  contents.on('did-fail-provisional-load', provisionalFailed);
  contents.on('unresponsive', unresponsive);
  contents.on('responsive', responsive);
  contents.on('preload-error', preloadFailed);
  contents.on('console-message', consoleMessage);
  contents.on('render-process-gone', rendererGone);
  contents.once('destroyed', destroyed);
  return () => {
    contents.off?.('did-start-navigation', navigationStart);
    contents.off?.('did-finish-load', navigationFinished);
    contents.off?.('did-fail-load', navigationFailed);
    contents.off?.('did-fail-provisional-load', provisionalFailed);
    contents.off?.('unresponsive', unresponsive);
    contents.off?.('responsive', responsive);
    contents.off?.('preload-error', preloadFailed);
    contents.off?.('console-message', consoleMessage);
    contents.off?.('render-process-gone', rendererGone);
    contents.off?.('destroyed', destroyed);
  };
}

// A view's contents events say nothing about the steps that actually create and
// retire a Chromium widget: parenting a view, showing or hiding it, and closing
// its webContents. Chromium reports the fallout of those steps as
// "Message N rejected by interface blink.mojom.WidgetHost" without naming a
// page, so the mutation itself has to be recorded. When a rejection appears, the
// lifecycle line immediately before it identifies the widget that was going away.
function instrumentView(view, { label, log }) {
  if (!view || typeof log !== 'function') return () => {};
  const trace = diagnosticLog(log);
  const note = message => {
    try { trace(`${message} label=${label}`); } catch { /* diagnostics never mask the failure */ }
  };
  const setVisible = view.setVisible;
  let lastVisible = null;
  if (typeof setVisible === 'function') {
    view.setVisible = function (value) {
      const next = Boolean(value);
      // syncVisibility runs on every state emit; only a real transition can
      // retire a widget, so repeats must not flood the log.
      if (next !== lastVisible) {
        lastVisible = next;
        note(`view visibility: visible=${next}`);
      }
      return setVisible.call(this, value);
    };
  }
  return () => {
    if (typeof setVisible === 'function') view.setVisible = setVisible;
  };
}

// Window show/hide/minimize/restore and close are invisible in the log today,
// yet they reparent the whole widget tree. Record them next to the view lines so
// a burst can be matched to one window transition.
const WINDOW_LIFECYCLE_EVENTS = ['show', 'hide', 'minimize', 'restore', 'close', 'closed'];
function attachWindowLifecycleDiagnostics(window, { label, log }) {
  if (!window || typeof window.on !== 'function' || typeof log !== 'function') return () => {};
  const trace = diagnosticLog(log);
  const handlers = {};
  for (const name of WINDOW_LIFECYCLE_EVENTS) {
    handlers[name] = () => {
      try { trace(`window ${name}: label=${label}`); } catch { /* diagnostics never mask the failure */ }
    };
    window.on(name, handlers[name]);
  }
  return () => {
    for (const name of WINDOW_LIFECYCLE_EVENTS) window.off?.(name, handlers[name]);
  };
}

module.exports = { attachContentsDiagnostics, attachWindowLifecycleDiagnostics, instrumentView, conciseUrl };
