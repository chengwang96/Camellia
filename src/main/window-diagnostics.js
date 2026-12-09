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

function consoleDiagnostic(details, url = '') {
  const level = String(details?.level || '').toLowerCase();
  if (!['warn', 'warning', 'error'].includes(level)) return '';
  const source = conciseUrl(details.sourceId) || [details.sourceId, details.lineNumber]
    .filter(value => value !== undefined && value !== null && value !== '').join(':');
  const text = String(details.message || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  return [level, source, text].filter(Boolean).join(' ') + (url ? ` url=${url}` : '');
}

// Record enough window lifecycle detail to connect a Chromium log line to the
// page that produced it. Titles, query strings, fragments and credentials are
// deliberately omitted.
function attachContentsDiagnostics(contents, { label, log }) {
  if (!contents || typeof contents.on !== 'function' || typeof log !== 'function') return () => {};
  let lastUrl = contentsUrl(contents);
  const note = message => {
    try { log(`${message} label=${label}${lastUrl ? ` url=${lastUrl}` : ''}`); } catch { /* diagnostics never mask the failure */ }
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
    note(`window load failed: code=${code} description=${description || 'unknown'}`);
  };
  const provisionalFailed = (...args) => navigationFailed(...args);
  const unresponsive = () => note('window unresponsive');
  const responsive = () => note('window responsive');
  const preloadFailed = (_event, preloadPath, error) => {
    note(`preload failed: path=${preloadPath} error=${error?.message || String(error || 'unknown')}`);
  };
  let consoleWarnings = 0;
  const consoleMessage = details => {
    if (consoleWarnings >= 20) {
      if (consoleWarnings === 20) {
        consoleWarnings++;
        note('window console further warnings suppressed');
      }
      return;
    }
    const diagnostic = consoleDiagnostic(details, lastUrl);
    if (diagnostic) {
      consoleWarnings++;
      try { log(`window console ${diagnostic} label=${label}`); } catch { /* diagnostics never mask the failure */ }
    }
  };
  const rendererGone = (_event, details) => {
    note(`window renderer gone: reason=${details?.reason || 'unknown'} exitCode=${details?.exitCode ?? 'unknown'}`);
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

module.exports = { attachContentsDiagnostics, conciseUrl };
