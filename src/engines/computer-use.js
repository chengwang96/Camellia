'use strict';

// One background computer-use task per user turn. It owns the upstream MCP
// connection, the task-scoped observation snapshot, and the final evidence.
// It never silently retries with foreground delivery: both upstreams return a
// structured refusal and the model is expected to report it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { McpProcess, unwrapToolResult } = require('./computer-use-mcp');
const { tools, instructions } = require('./computer-use-tools');
const { MAX_IMAGE_BASE64: MAX_TOOL_IMAGE_BASE64 } = require('./goal-mcp-result');
const windowsExecutionInstructions = require('./windows-execution').windowsExecutionInstructions;
const COMPUTER_USE_PINS = require('../../integrations/computer-use/pins.json');

const MAX_TASKS = 32;
const MAX_HISTORY = 80;
const MAX_TIMELINE = 40;
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;
const MAX_AUDIT_READ_BYTES = MAX_AUDIT_BYTES;
// Chrome drops session-only cookies from a persistent profile when it exits.
// Match Skyvern's profile sidecar: snapshot session cookies into the profile
// and re-inject them through CDP when the next Chrome starts on it.
const SESSION_COOKIE_FILENAME = '.camellia_session_cookies.json';
const PROFILE_STATE_FILENAME = '.camellia_profile_state.json';
const SESSION_COOKIE_KEYS = ['name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite',
  'priority', 'sourceScheme', 'sourcePort', 'partitionKey'];
const WEB_ACTION_TIMEOUT_MS = 150000;
// Chrome DevTools MCP defaults a page load to 10 s. Real marketing sites often
// take longer for the load event, so pass Camellia's own budget explicitly
// while leaving headroom for the MCP transport and the follow-up snapshot.
const WEB_NAVIGATION_TIMEOUT_MS = 60000;
// Runs in every document before site scripts start. Background browsing is
// silent by contract, so new media starts muted even if the browser-level mute
// is lost (for example when a site restarts a player after a navigation).
const WEB_AUDIO_MUTE_SCRIPT = `(() => {
  const silence = (element) => {
    if (!element) return;
    try {
      element.muted = true;
      element.defaultMuted = true;
      element.autoplay = false;
      element.setAttribute('muted', '');
    } catch { /* A detached media element is already silent. */ }
  };
  const silenceTree = (root) => {
    if (!root?.querySelectorAll) return;
    root.querySelectorAll('audio, video').forEach(silence);
    if (root.shadowRoot) silenceTree(root.shadowRoot);
  };
  const install = () => {
    silenceTree(document);
    if (document.documentElement) {
      new MutationObserver((rows) => {
        for (const row of rows) {
          for (const node of row.addedNodes) {
            if (node.nodeType === 1) {
              silence(node);
              silenceTree(node);
            }
          }
        }
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      silence(this);
      return play.apply(this, args);
    };
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true });
  else install();
})()`;
const DESKTOP_ACTION_TIMEOUT_MS = 120000;
// Approval is a human decision, not a tool call. Leave enough time to notice
// the work panel, read the target, and choose Allow or Deny.
const APPROVAL_TIMEOUT_MS = 300000;
const CHROME_DEVTOOLS_MCP_VERSION = '1.16.0';
const CUA_DRIVER_VERSION = '0.73.7';
const CUA_DRIVER_INSTALL_URL = 'https://cua.ai/driver/install.ps1';
const CUA_DRIVER_RELEASES_URL = 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v' + CUA_DRIVER_VERSION;
const CUA_DRIVER_ZIP_NAME = 'cua-driver-rs-' + CUA_DRIVER_VERSION + '-windows-x86_64.zip';
const CUA_DRIVER_ZIP_SHA256 = 'd8a984cfad3207abab60fdf80e14b9aeefb81f7676d6f71941611efa264abf7c';
const CUA_DRIVER_ZIP_URL = 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v' + CUA_DRIVER_VERSION + '/' + CUA_DRIVER_ZIP_NAME;
// macOS ships one universal (arm64 + x86_64) directory tarball that carries
// the signed CuaDriver.app bundle TCC attributes Accessibility and Screen
// Recording grants to. Install the bundle, never the bare binary.
const CUA_DRIVER_MAC_TARBALL_NAME = 'cua-driver-rs-' + CUA_DRIVER_VERSION + '-darwin-universal.tar.gz';
const CUA_DRIVER_MAC_TARBALL_SHA256 = 'fddbfc2f633e6d9309bc75ef7fd4211368f4ca732cf0dcaccd5c4d5e49b0551c';
const CUA_DRIVER_MAC_TARBALL_URL = 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v' + CUA_DRIVER_VERSION + '/' + CUA_DRIVER_MAC_TARBALL_NAME;
const CUA_DRIVER_MAC_BUNDLE_ID = 'com.trycua.driver';
const CUA_DRIVER_MAC_TAR = '/usr/bin/tar';
const CUA_DRIVER_MAC_DITTO = '/usr/bin/ditto';
const CUA_DRIVER_MAC_CODESIGN = '/usr/bin/codesign';
const CUA_DRIVER_MAC_PLUTIL = '/usr/bin/plutil';
const CUA_DRIVER_MAC_LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister';
const CUA_DRIVER_MAX_BYTES = 128 * 1024 * 1024;
const WEB_CATEGORIES = ['categoryInput', 'categoryNavigation', 'categoryDebugging', 'categoryEmulation', 'categoryNetwork'];
function isUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}

function urlOrigin(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch { return ''; }
}

// Website access is a site-level decision. HTTPS is the secure transport for
// the same host, so an automatic http -> https upgrade (or an explicit
// downgrade the user navigates to) is not a new site. Different hosts, ports
// or subdomains still require confirmation.
function siteKey(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.host.toLowerCase() : '';
  } catch { return ''; }
}

function cleanText(value, max = 12000) {
  return String(value ?? '').replace(/\s+$/, '').slice(0, max);
}

function desktopTreeText(result) {
  const structured = result?.structured || null;
  const elements = Array.isArray(structured?.elements) ? structured.elements : [];
  if (!elements.length) return cleanText(result?.text, 24000);
  const lines = elements.slice(0, 600).map(element => {
    const parts = ['[' + element.element_index + ']', element.role || 'Element',
      element.label ? '"' + cleanText(element.label, 240).replace(/\s+/g, ' ') + '"' : '',
      element.value !== undefined ? 'value="' + cleanText(element.value, 800).replace(/\s+/g, ' ') + '"' : '',
      'token=' + element.element_token,
      element.actions?.length ? 'actions=[' + element.actions.join(',') + ']' : ''];
    return parts.filter(Boolean).join(' ');
  });
  return cleanText('snapshot_id=' + (structured?.snapshot_id || '') + ' pid=' + (structured?.pid || '')
    + ' window_id=' + (structured?.window_id || '') + '\n' + lines.join('\n'), 24000);
}

function taskTargetView(task) {
  if (task.kind === 'web') return { kind: 'web', url: cleanText(task.target?.url, 2048),
    surface: task.surface === 'project' ? 'project' : 'background',
    ...(task.surface === 'project' && Number.isInteger(task.pageId) ? { pageId: task.pageId } : {}) };
  const target = { kind: 'desktop' };
  if (task.target?.app) target.app = cleanText(task.target.app, 512);
  if (Number.isInteger(task.target?.pid)) target.pid = task.target.pid;
  if (Number.isInteger(task.target?.window_id)) target.window_id = task.target.window_id;
  return target;
}

function taskConfirmationView(task) {
  const confirmation = task.confirmation;
  if (!confirmation || confirmation.settled) return null;
  const view = { id: confirmation.id, kind: confirmation.kind };
  if (confirmation.origin) view.origin = cleanText(confirmation.origin, 512);
  if (confirmation.url) view.url = cleanText(confirmation.url, 2048);
  if (Array.isArray(confirmation.filePaths)) view.filePaths = confirmation.filePaths.map(file => String(file)).slice(0, 32);
  return view;
}

function taskView(task, { includePreview = false } = {}) {
  return {
    ok: true,
    task_id: task.id,
    kind: task.kind,
    surface: task.surface === 'project' ? 'project' : task.kind === 'web' ? 'background' : 'desktop',
    target: taskTargetView(task),
    confirmation: taskConfirmationView(task),
    title: task.title,
    goal: task.goal,
    status: task.status,
    engine: task.engine,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    runId: Number(task.owner) || 0,
    steps: task.steps.length,
    preview: includePreview ? task.preview : undefined,
    lastObservation: includePreview ? task.lastObservation : undefined,
    summary: task.summary || '',
    error: task.error || '',
    timeline: task.timeline.slice(-12),
  };
}

// Remote snapshots get a bounded projection: no full accessibility tree or
// tool result text, and a preview only when a control device can act on it.
function remoteView(task, permission = 'read') {
  if (!task || typeof task !== 'object') return null;
  const target = task.target && typeof task.target === 'object' ? task.target : {};
  const confirmation = task.confirmation && !task.confirmation.settled ? {
    id: task.confirmation.id, kind: task.confirmation.kind,
    ...(task.confirmation.origin ? { origin: String(task.confirmation.origin).slice(0, 512) } : {}),
    ...(task.confirmation.url ? { url: String(task.confirmation.url).slice(0, 2048) } : {}),
    ...(Array.isArray(task.confirmation.filePaths) ? { filePaths: task.confirmation.filePaths.slice(0, 32).map(String) } : {}),
  } : null;
  return {
    taskId: task.id,
    kind: task.kind === 'desktop' ? 'desktop' : 'web',
    status: String(task.status || '').slice(0, 40),
    title: String(task.title || '').slice(0, 180),
    goal: String(task.goal || '').slice(0, 12000),
    target: task.kind === 'desktop'
      ? { kind: 'desktop', ...(target.app ? { app: String(target.app).slice(0, 512) } : {}),
        ...(Number.isInteger(target.pid) ? { pid: target.pid } : {}),
        ...(Number.isInteger(target.window_id) ? { windowId: target.window_id } : {}) }
      : { kind: 'web', url: String(target.url || '').slice(0, 2048) },
    ...(confirmation ? { confirmation } : {}),
    startedAt: Number(task.startedAt) || 0,
    updatedAt: Number(task.updatedAt) || 0,
    steps: Number(task.steps) || 0,
    summary: String(task.summary || '').slice(0, 4000),
    error: String(task.error || '').slice(0, 4000),
    timeline: (task.timeline || []).slice(-12).map(entry => ({
      at: Number(entry?.at) || 0, action: String(entry?.action || '').slice(0, 40),
      ...(entry?.result ? { result: String(entry.result).slice(0, 40) } : {}),
    })),
    ...(permission === 'control' && task.preview?.data ? { preview: task.preview } : {}),
    ...(permission === 'control' && task.lastObservation ? { lastObservation: task.lastObservation } : {}),
  };
}

function normalizeUploadPaths(value) {
  if (!Array.isArray(value) || !value.length) throw new Error('Web upload needs a uid and files');
  return value.map(entry => {
    const file = path.resolve(String(entry || ''));
    let stat;
    try { stat = fs.statSync(file); }
    catch { throw new Error('Upload file was not found: ' + file); }
    if (!stat.isFile()) throw new Error('Upload path is not a file: ' + file);
    return file;
  });
}

function chromeDevToolsMcpPath() {
  return process.platform === 'win32' ? 'chrome-devtools-mcp.cmd' : 'chrome-devtools-mcp';
}

function installedWebExecutable(dataDir) {
  const root = path.join(dataDir, 'computer-use');
  const names = process.platform === 'win32'
    ? ['chrome-devtools-mcp.cmd', 'chrome-devtools-mcp.ps1', 'chrome-devtools-mcp']
    : ['chrome-devtools-mcp'];
  const directories = [
    path.join(root, 'node_modules', '.bin'),
    path.join(root, 'node_modules', 'chrome-devtools-mcp', 'out', 'Default', 'gen', 'src', 'bin'),
    root,
  ];
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return '';
}

function pathExecutable(name, pathValue = process.env.PATH) {
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(value => value.toLowerCase())
    : [''];
  const candidates = path.extname(name) || process.platform !== 'win32'
    ? [name] : extensions.map(extension => name + extension);
  for (const directory of String(pathValue || '').split(path.delimiter)) {
    if (!directory) continue;
    for (const candidate of candidates) {
      const file = path.join(directory, candidate);
      if (fs.existsSync(file)) return file;
    }
  }
  return '';
}

function chromeExecutableCandidates({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  // Chrome DevTools MCP talks CDP to a browser Camellia launches itself, so
  // any Chromium-based browser with headless/CDP flags works. Prefer Chrome,
  // then Chromium, then Microsoft Edge (common when Chrome is not installed).
  if (platform === 'win32') {
    const candidates = [];
    if (env.CHROME_PATH) candidates.push(env.CHROME_PATH);
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(root, 'Chromium', 'Application', 'chrome.exe'));
    }
    for (const root of roots) {
      candidates.push(path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    return candidates;
  }
  if (platform === 'darwin') {
    return [
      ...(env.CHROME_PATH ? [env.CHROME_PATH] : []),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
    ];
  }
  return [
    ...(env.CHROME_PATH ? [env.CHROME_PATH] : []),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/opt/google/chrome/chrome',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/opt/microsoft/msedge/msedge',
  ];
}

function findChromeExecutable(environment = {}) {
  return chromeExecutableCandidates(environment).find(file => fs.existsSync(file)) || '';
}

function sessionCookieSidecar(profileDir) {
  return path.join(profileDir, SESSION_COOKIE_FILENAME);
}

function sanitizeSessionCookies(cookies) {
  if (!Array.isArray(cookies)) return [];
  const clean = [];
  for (const cookie of cookies) {
    if (!cookie || typeof cookie !== 'object' || !cookie.name || !cookie.domain) continue;
    const entry = {};
    for (const key of SESSION_COOKIE_KEYS) {
      if (cookie[key] !== undefined && cookie[key] !== null) entry[key] = cookie[key];
    }
    clean.push(entry);
  }
  return clean;
}

function cookieSignature(cookies) {
  return JSON.stringify(sanitizeSessionCookies(cookies).sort((left, right) =>
    (String(left.domain) + '\0' + String(left.name) + '\0' + String(left.path))
      .localeCompare(String(right.domain) + '\0' + String(right.name) + '\0' + String(right.path))));
}

function readSessionCookies(profileDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionCookieSidecar(profileDir), 'utf8'));
    return sanitizeSessionCookies(Array.isArray(parsed) ? parsed : parsed?.cookies);
  } catch { return []; }
}

function writeSessionCookies(profileDir, cookies) {
  const file = sessionCookieSidecar(profileDir);
  const sanitized = sanitizeSessionCookies(cookies);
  if (!sanitized.length) {
    try { fs.rmSync(file, { force: true }); } catch { /* A missing sidecar is fine. */ }
    return 0;
  }
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const body = JSON.stringify(sanitized);
  const temporary = file + '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(temporary, file);
    } catch {
      fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
    }
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* Already renamed. */ }
  }
  return sanitized.length;
}

function profileStateSidecar(profileDir) {
  return path.join(profileDir, PROFILE_STATE_FILENAME);
}

function readProfileCookieState(profileDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(profileStateSidecar(profileDir), 'utf8'));
    return {
      cookies: Math.max(0, Number(parsed?.cookies) || 0),
      sessionCookies: Math.max(0, Number(parsed?.sessionCookies) || 0),
      savedAt: Number(parsed?.savedAt) || 0,
      hasLoginState: parsed?.hasLoginState === true,
    };
  } catch { return { cookies: 0, sessionCookies: 0, savedAt: 0, hasLoginState: false }; }
}

function persistProfileCookies(profileDir, cookies, options = {}) {
  const list = Array.isArray(cookies) ? cookies : [];
  const previous = readProfileCookieState(profileDir);
  const hasLoginState = typeof options.hasLoginState === 'boolean'
    ? options.hasLoginState : previous.hasLoginState;
  const sessionCookies = list.filter(cookie => cookie?.session === true);
  const saved = writeSessionCookies(profileDir, sessionCookies);
  const stateFile = profileStateSidecar(profileDir);
  if (!list.length) {
    try { fs.rmSync(stateFile, { force: true }); } catch { /* Nothing to clean up. */ }
    return saved;
  }
  try {
    fs.writeFileSync(stateFile, JSON.stringify({
      savedAt: Date.now(), cookies: list.length, sessionCookies: sessionCookies.length, hasLoginState,
    }), { encoding: 'utf8', mode: 0o600 });
  } catch { /* The cookie jar itself is still usable. */ }
  return saved;
}

async function applySessionCookies(cdp, cookies) {
  const sanitized = sanitizeSessionCookies(cookies);
  if (!sanitized.length) return 0;
  try {
    await cdp.send('Storage.setCookies', { cookies: sanitized });
    return sanitized.length;
  } catch {
    let restored = 0;
    for (const cookie of sanitized) {
      try {
        await cdp.send('Storage.setCookies', { cookies: [cookie] });
        restored += 1;
      } catch { /* Skip an invalid cookie without dropping the rest. */ }
    }
    return restored;
  }
}

function processExited(child) {
  if (!child) return true;
  if (child.__exited === true) return true;
  if (child.exitCode !== undefined && child.exitCode !== null) return true;
  return child.signalCode !== undefined && child.signalCode !== null;
}

function waitForChildExit(child, timeoutMs) {
  return new Promise(resolve => {
    if (processExited(child)) { resolve(true); return; }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off?.('exit', onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
    function onExit() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    }
    child.once?.('exit', onExit);
  });
}

async function waitForDevToolsEndpoint(portFile, isExited, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isExited()) throw new Error('Chrome exited before opening its debugging port');
    try {
      const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0 && lines[1]?.startsWith('/devtools/'))
        return { port, path: lines[1] };
    } catch { /* The port file is written after Chrome starts. */ }
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 50);
      timer.unref?.();
    });
  }
  throw new Error('Chrome did not open its debugging port');
}

function connectChromeDevTools({ port, path: wsPath, timeoutMs = 10000 }) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://127.0.0.1:' + port + wsPath);
    const pending = new Map();
    let connected = false;
    let closed = false;
    let nextId = 0;
    const failPending = error => {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    };
    const timer = setTimeout(() => {
      if (connected) return;
      closed = true;
      try { socket.close(); } catch { /* Already closed. */ }
      reject(new Error('Timed out connecting to Chrome DevTools'));
    }, timeoutMs);
    timer.unref?.();
    socket.onopen = () => {
      if (closed) { try { socket.close(); } catch { /* Already closed. */ } return; }
      connected = true;
      clearTimeout(timer);
      resolve({
        send(method, params = {}) {
          if (closed) return Promise.reject(new Error('Chrome DevTools connection closed'));
          return new Promise((resolveRequest, rejectRequest) => {
            const id = ++nextId;
            pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
            try {
              socket.send(JSON.stringify({ id, method, params }));
            } catch (error) {
              pending.delete(id);
              rejectRequest(error);
            }
          });
        },
        close() {
          if (closed) return;
          closed = true;
          clearTimeout(timer);
          try { socket.close(); } catch { /* Already closed. */ }
          failPending(new Error('Chrome DevTools connection closed'));
        },
      });
    };
    socket.onmessage = event => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      const entry = message?.id ? pending.get(message.id) : null;
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message || 'Chrome DevTools command failed'));
      else entry.resolve(message.result || {});
    };
    socket.onerror = () => {
      clearTimeout(timer);
      failPending(new Error('Chrome DevTools connection failed'));
      if (!connected) {
        closed = true;
        reject(new Error('Chrome DevTools connection failed'));
      }
    };
    socket.onclose = () => {
      clearTimeout(timer);
      closed = true;
      failPending(new Error('Chrome DevTools connection closed'));
      if (!connected) reject(new Error('Chrome DevTools connection closed'));
    };
  });
}

async function closeChromeProcess(child, cdp, { force = false } = {}) {
  if (!force && cdp) {
    try {
      await Promise.race([
        cdp.send('Browser.close').catch(() => {}),
        new Promise(resolve => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
        }),
      ]);
    } catch { /* The socket may close before the response arrives. */ }
  }
  try { cdp?.close(); } catch { /* Already closed. */ }
  if (processExited(child)) return;
  if (!force && await waitForChildExit(child, 3000)) return;
  if (processExited(child)) return;
  try { child.kill?.('SIGKILL'); } catch { /* Fall through to the tree kill. */ }
  if (await waitForChildExit(child, 3000)) return;
  if (process.platform === 'win32' && child?.pid) {
    await new Promise(resolve => execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'],
      { windowsHide: true }, () => resolve()));
  } else {
    try { child.kill?.('SIGKILL'); } catch { /* Best effort. */ }
  }
  if (await waitForChildExit(child, 2000)) return;
  throw new Error('Chrome did not stop');
}

async function launchChromeWebBrowser({ profileDir, findChrome = findChromeExecutable, spawnProcess = spawn,
  connectDevTools = connectChromeDevTools, log = () => {} }) {
  const executable = findChrome();
  if (!executable) throw new Error('Google Chrome or Microsoft Edge was not found. Install Chrome or Edge to run web computer-use tasks.');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  try { fs.rmSync(portFile, { force: true }); } catch { /* No stale port file. */ }
  let child;
  try {
    child = spawnProcess(executable, [
      '--headless=new',
      // Background browsing must never play audio through the user's speakers.
      '--mute-audio',
      '--remote-debugging-port=0',
      '--user-data-dir=' + profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,900',
      '--force-device-scale-factor=2',
      'about:blank',
    ], { stdio: 'ignore', detached: false, windowsHide: true });
  } catch (error) {
    throw new Error('Could not start Chrome: ' + error.message);
  }
  let cdp = null;
  try {
    const endpoint = await waitForDevToolsEndpoint(portFile, () => processExited(child), 15000);
    cdp = await connectDevTools(endpoint);
    const saved = readSessionCookies(profileDir);
    if (saved.length) {
      const restored = await applySessionCookies(cdp, saved);
      if (restored) log('Computer-use restored ' + restored + ' website session cookie(s)');
    }
    return {
      port: endpoint.port,
      profileDir,
      getCookies: async () => ((await cdp.send('Storage.getCookies')).cookies || []),
      saveSessionCookies: async () => {
        const cookies = (await cdp.send('Storage.getCookies')).cookies || [];
        const sessionCookies = cookies.filter(cookie => cookie?.session === true);
        const savedCount = persistProfileCookies(profileDir, cookies);
        if (savedCount) log('Computer-use persisted ' + savedCount + ' website session cookie(s)');
        return savedCount;
      },
      close: async ({ force = false } = {}) => {
        await closeChromeProcess(child, cdp, { force });
        cdp = null;
      },
    };
  } catch (error) {
    try { cdp?.close(); } catch { /* Already closed. */ }
    await closeChromeProcess(child, cdp, { force: true }).catch(() => {});
    throw error;
  }
}

function cuaDriverCandidates({ dataDir = '', home = os.homedir(), localAppData = process.env.LOCALAPPDATA || '',
  programFiles = process.env.ProgramFiles || '', appData = process.env.APPDATA || '',
  platform = process.platform } = {}) {
  // macOS must run the binary inside the signed CuaDriver.app bundle so TCC
  // attributes Accessibility and Screen Recording to Cua Driver's identity.
  const names = platform === 'darwin'
    ? [path.join('CuaDriver.app', 'Contents', 'MacOS', 'cua-driver')]
    : platform === 'win32' ? ['cua-driver.exe', 'cua-driver.cmd', 'cua-driver.bat'] : ['cua-driver'];
  const roots = [
    path.join(dataDir, 'computer-use', 'cua-driver', CUA_DRIVER_VERSION),
    path.join(dataDir, 'computer-use', 'cua-driver'),
    path.join(dataDir, 'computer-use'),
  ];
  if (platform === 'darwin') {
    roots.push(path.join('/Applications'), path.join(home, 'Applications'));
  } else {
    roots.push(
      path.join(home, 'AppData', 'Local', 'Programs', 'CuaDriver'),
      path.join(home, 'AppData', 'Local', 'Programs', 'Cua'),
      path.join(localAppData, 'Programs', 'CuaDriver'),
      path.join(localAppData, 'Programs', 'Cua'),
      path.join(programFiles, 'CuaDriver'),
      path.join(programFiles, 'Cua'),
      path.join(appData, 'CuaDriver'),
      path.join(home, '.cua-driver', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, 'scoop', 'shims'),
      path.join(home, 'scoop', 'apps', 'cua-driver', 'current'),
    );
  }
  const found = [];
  for (const root of roots) {
    for (const name of names) {
      const file = path.join(root, name);
      if (fs.existsSync(file)) found.push(file);
    }
    // Versioned installs keep the binary one level below the release folder.
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory()).slice(0, 40)) {
        for (const name of names) {
          const file = path.join(root, entry.name, name);
          if (fs.existsSync(file)) found.push(file);
        }
      }
    } catch { /* A missing directory is normal. */ }
  }
  return [...new Set(found)];
}

function resolveCuaDriver(config, dataDir, environment = {}) {
  const configured = config.computerUse?.cuaDriver || '';
  if (configured) return configured;
  return cuaDriverCandidates({ dataDir, ...environment })[0]
    || pathExecutable('cua-driver') || '';
}

// Run the MCP entry with the host's Node.js runtime instead of relying on a
// .cmd shim or a #!/usr/bin/env node shebang: Windows cannot spawn .cmd with
// shell:false, and a packaged macOS app may not have node on PATH.
function nodeScriptCommand(file) {
  if (process.platform === 'win32') {
    if (!/\.cmd$/i.test(file)) return null;
    const base = path.dirname(file);
    const script = path.join(base, '..', 'chrome-devtools-mcp', 'out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');
    if (!fs.existsSync(script)) return null;
    return { args: [script] };
  }
  let script = file;
  try { script = fs.realpathSync(file); } catch { /* Keep the given path. */ }
  return /\.(?:m?js|cjs)$/i.test(script) && fs.existsSync(script) ? { args: [script] } : null;
}

function resolveWebExecutable(config, dataDir) {
  const configured = config.computerUse?.chromeDevToolsMcp || '';
  const executable = configured || installedWebExecutable(dataDir)
    || pathExecutable(chromeDevToolsMcpPath()) || pathExecutable('chrome-devtools-mcp');
  if (!executable) return '';
  return executable;
}

function verifyWebRuntimeInstall(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'node_modules',
    'chrome-devtools-mcp', 'package.json'), 'utf8'));
  if (manifest.version !== CHROME_DEVTOOLS_MCP_VERSION)
    throw new Error('Installed Chrome DevTools MCP version does not match the pinned version');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const entry = lock.packages?.['node_modules/chrome-devtools-mcp'];
  const expected = COMPUTER_USE_PINS.chromeDevToolsMcp?.npmIntegrity || '';
  if (!expected || entry?.version !== CHROME_DEVTOOLS_MCP_VERSION || entry?.integrity !== expected)
    throw new Error('Chrome DevTools MCP integrity does not match the pinned manifest');
  return { version: manifest.version, integrity: expected };
}

// npm does not always sit next to a usable Node.js binary: the Windows zip
// keeps it in node_modules/npm, the official macOS/Linux tarballs use
// ../lib/node_modules/npm, and a standalone nodeExe override may have no npm
// at all (main supplies the app's bundled npm for that case).
function npmCliPath(node, npm = '', env = process.env) {
  const candidates = [];
  if (npm) candidates.push(npm);
  if (env.npm_execpath) candidates.push(env.npm_execpath);
  if (node) {
    const dir = path.dirname(node);
    candidates.push(
      path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      path.resolve(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  return candidates.find(file => fs.existsSync(file)) || '';
}

async function installWebRuntime({ dataDir, log = () => {}, verboseLog = () => {}, node = process.execPath, npm = '' }) {
  if (!node) throw new Error('Node.js was not found for the Chrome DevTools MCP runtime');
  const npmCli = npmCliPath(node, npm);
  if (!npmCli) throw new Error('npm was not found for the Node.js runtime');
  const root = path.join(dataDir, 'computer-use');
  fs.mkdirSync(root, { recursive: true });
  const stagingPath = path.join(root, '.web-install-' + randomUUID());
  fs.mkdirSync(stagingPath, { recursive: true, mode: 0o700 });
  // npm records lockfile paths relative to the physical prefix. Resolve a
  // symlinked data folder (for example macOS /var -> /private/var) before the
  // install so node_modules entries keep the canonical key checked below.
  const staging = fs.realpathSync(stagingPath);
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(node, [npmCli, 'install', '--prefix', staging,
        '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev',
        'chrome-devtools-mcp@' + CHROME_DEVTOOLS_MCP_VERSION], {
        cwd: staging, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { output += chunk; verboseLog('Chrome DevTools MCP install: ' + String(chunk).trim().slice(0, 2000)); });
      child.stderr.on('data', chunk => { output += chunk; verboseLog('Chrome DevTools MCP install: ' + String(chunk).trim().slice(0, 2000)); });
      child.once('error', reject);
      child.once('exit', code => resolve({ code, output }));
    });
    if (result.code !== 0 || !fs.existsSync(path.join(staging, 'node_modules'))) {
      throw new Error('Chrome DevTools MCP installation failed' + (result.output ? ': ' + result.output.slice(-2000) : ''));
    }
    const verified = verifyWebRuntimeInstall(staging);
    const target = path.join(root, 'node_modules');
    const backup = path.join(root, '.node_modules-' + randomUUID());
    let backedUp = false;
    if (fs.existsSync(target)) {
      fs.renameSync(target, backup);
      backedUp = true;
    }
    try {
      fs.renameSync(path.join(staging, 'node_modules'), target);
      for (const name of ['package.json', 'package-lock.json']) {
        const source = path.join(staging, name);
        if (fs.existsSync(source)) fs.copyFileSync(source, path.join(root, name));
      }
    } catch (error) {
      try { fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Best effort. */ }
      if (backedUp) {
        try { fs.renameSync(backup, target); backedUp = false; } catch { /* Preserve backup if restore fails. */ }
      }
      throw error;
    } finally {
      if (backedUp) {
        try { fs.rmSync(backup, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Left for manual cleanup. */ }
      }
    }
    const executable = installedWebExecutable(dataDir);
    if (!executable) throw new Error('Chrome DevTools MCP installation did not produce an executable');
    log('Chrome DevTools MCP ' + verified.version + ' installed into the Camellia data folder');
    return { executable, version: verified.version };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Best effort. */ }
  }
}

function managedCuaExecutable(dataDir, platform = process.platform) {
  const root = path.join(dataDir, 'computer-use', 'cua-driver', CUA_DRIVER_VERSION);
  const file = platform === 'darwin'
    ? path.join(root, 'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver')
    : path.join(root, platform === 'win32' ? 'cua-driver.exe' : 'cua-driver');
  return fs.existsSync(file) ? file : '';
}

function installedCuaVersion(dataDir) {
  const recordFile = path.join(dataDir, 'computer-use', 'cua-driver', 'install.json');
  try {
    const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    return record?.version || '';
  } catch { return ''; }
}

function runCommand(file, args, { timeoutMs = 180000 } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''), stderr: String(stderr || ''),
      }));
  });
}

function findMacCuaApp(root) {
  const found = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(directory, entry.name);
      if (entry.name === 'CuaDriver.app') found.push(file);
      else walk(file);
    }
  };
  walk(root);
  if (found.length !== 1) throw new Error('Cua Driver archive did not contain exactly one CuaDriver.app');
  return found[0];
}

async function verifyMacCuaApp(app, run) {
  const signature = await run(CUA_DRIVER_MAC_CODESIGN, ['--verify', '--deep', '--strict', app]);
  if (signature.code !== 0)
    throw new Error('CuaDriver.app failed code-signature verification; refusing to install it.');
  const bundle = await run(CUA_DRIVER_MAC_PLUTIL, ['-extract', 'CFBundleIdentifier', 'raw',
    path.join(app, 'Contents', 'Info.plist')]);
  if (bundle.code !== 0 || String(bundle.stdout).trim() !== CUA_DRIVER_MAC_BUNDLE_ID)
    throw new Error('CuaDriver.app has an unexpected bundle identifier; refusing to install it.');
}

async function pruneManagedCuaVersions(root, keep, run) {
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === keep || entry.name.startsWith('.')) continue;
      const directory = path.join(root, entry.name);
      // Only remove version folders that still hold a managed CuaDriver.app.
      const oldApp = path.join(directory, 'CuaDriver.app');
      if (!fs.existsSync(oldApp)) continue;
      // Drop the old bundle from LaunchServices first so macOS does not keep
      // pointing TCC lookups at a deleted copy.
      await run(CUA_DRIVER_MAC_LSREGISTER, ['-u', oldApp]);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  } catch { /* Stale versions are optional cleanup. */ }
}

async function installCuaRuntime({ dataDir, fetch = globalThis.fetch, unzip = null, run = runCommand,
  log = () => {}, platform = process.platform, arch = process.arch,
  url = '', name = '', expectedSha256 = '',
  connection = null, timeoutMs = 15 * 60 * 1000 }) {
  const mac = platform === 'darwin';
  if (!(platform === 'win32' && arch === 'x64') && !(mac && (arch === 'arm64' || arch === 'x64')))
    throw new Error('Automatic Cua Driver installation is available on Windows x64 and macOS only. Use the official installer on this platform.');
  const existing = managedCuaExecutable(dataDir, platform);
  if (existing) return { executable: existing, version: installedCuaVersion(dataDir) || CUA_DRIVER_VERSION, alreadyInstalled: true };
  if (!url) url = mac ? CUA_DRIVER_MAC_TARBALL_URL : CUA_DRIVER_ZIP_URL;
  if (!name) name = mac ? CUA_DRIVER_MAC_TARBALL_NAME : CUA_DRIVER_ZIP_NAME;
  if (!expectedSha256) expectedSha256 = mac ? CUA_DRIVER_MAC_TARBALL_SHA256 : CUA_DRIVER_ZIP_SHA256;
  const request = connection?.fetch || fetch;
  const response = await request(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok || !response.body) throw new Error('Cua Driver download failed (HTTP ' + response.status + ')');
  const length = Number(response.headers.get('content-length') || 0);
  if (length > CUA_DRIVER_MAX_BYTES) throw new Error('Cua Driver download exceeded its size limit');
  const root = path.join(dataDir, 'computer-use', 'cua-driver');
  const staging = path.join(root, '.download-' + randomUUID());
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const archive = path.join(staging, name);
  const hash = createHash('sha256');
  let received = 0;
  const descriptor = fs.openSync(archive, 'wx', 0o600);
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > CUA_DRIVER_MAX_BYTES) throw new Error('Cua Driver download exceeded its size limit');
      hash.update(chunk);
      fs.writeSync(descriptor, chunk);
    }
  } finally { fs.closeSync(descriptor); }
  const digest = hash.digest('hex');
  if (digest !== expectedSha256)
    throw new Error('Cua Driver download failed its pinned SHA-256 check; refusing to install it.');
  const extract = path.join(staging, 'extract');
  fs.mkdirSync(extract, { recursive: true, mode: 0o700 });
  try {
    if (mac) {
      const extracted = await run(CUA_DRIVER_MAC_TAR, ['-xzf', archive, '-C', extract]);
      if (extracted.code !== 0) throw new Error('Cua Driver archive could not be extracted');
      const stagedApp = findMacCuaApp(extract);
      const target = path.join(root, CUA_DRIVER_VERSION);
      const install = path.join(root, '.install-' + randomUUID());
      fs.mkdirSync(install, { recursive: true, mode: 0o700 });
      let kept = false;
      try {
        // ditto preserves the signed bundle's metadata and nested links the way
        // Apple's installer would; verify the copied identity, not the download.
        const copied = await run(CUA_DRIVER_MAC_DITTO, [stagedApp, path.join(install, 'CuaDriver.app')]);
        if (copied.code !== 0) throw new Error('Cua Driver copy did not produce CuaDriver.app');
        const app = path.join(install, 'CuaDriver.app');
        const executable = path.join(app, 'Contents', 'MacOS', 'cua-driver');
        if (!fs.existsSync(executable)) throw new Error('Cua Driver copy did not produce CuaDriver.app');
        await verifyMacCuaApp(app, run);
        fs.chmodSync(executable, 0o700);
        fs.rmSync(target, { recursive: true, force: true });
        fs.renameSync(install, target);
        kept = true;
        const installedApp = path.join(target, 'CuaDriver.app');
        // Register the bundle so LaunchServices resolves com.trycua.driver to
        // this copy for permission prompts and Cua's own TCC relaunch path.
        const registered = await run(CUA_DRIVER_MAC_LSREGISTER, ['-f', installedApp]);
        if (registered.code !== 0) {
          fs.rmSync(target, { recursive: true, force: true });
          throw new Error('Cua Driver could not be registered with LaunchServices');
        }
        const installedExecutable = path.join(installedApp, 'Contents', 'MacOS', 'cua-driver');
        fs.writeFileSync(path.join(root, 'install.json'), JSON.stringify({
          version: CUA_DRIVER_VERSION, platform, arch, sha256: digest, bundleId: CUA_DRIVER_MAC_BUNDLE_ID,
          file: installedExecutable, installedAt: new Date().toISOString(),
        }, null, 2) + '\n', { mode: 0o600 });
        await pruneManagedCuaVersions(root, CUA_DRIVER_VERSION, run);
        log('Cua Driver ' + CUA_DRIVER_VERSION + ' installed into the Camellia data folder');
        return { executable: installedExecutable, version: CUA_DRIVER_VERSION, alreadyInstalled: false };
      } finally {
        if (!kept) {
          try { fs.rmSync(install, { recursive: true, force: true }); } catch { /* Cleanup is best effort. */ }
        }
      }
    }
    if (unzip) await unzip(archive, extract);
    else await require('unzipper').Open.file(archive).then(opened => opened.extract({ path: extract }));
    const found = [];
    const walk = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.toLowerCase() === 'cua-driver.exe') found.push(file);
      }
    };
    walk(extract);
    if (found.length !== 1) throw new Error('Cua Driver archive did not contain exactly one cua-driver.exe');
    const target = path.join(root, CUA_DRIVER_VERSION);
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    // The driver loads sibling DLLs and helper executables. Keep the complete
    // extracted binary folder, not just cua-driver.exe.
    fs.cpSync(path.dirname(found[0]), target, { recursive: true, force: true });
    const executable = path.join(target, 'cua-driver.exe');
    if (!fs.existsSync(executable)) throw new Error('Cua Driver copy did not produce cua-driver.exe');
    fs.chmodSync(executable, 0o700);
    fs.writeFileSync(path.join(root, 'install.json'), JSON.stringify({
      version: CUA_DRIVER_VERSION, platform, arch, sha256: digest, file: executable,
      installedAt: new Date().toISOString(),
    }, null, 2) + '\n', { mode: 0o600 });
    log('Cua Driver ' + CUA_DRIVER_VERSION + ' installed into the Camellia data folder');
    return { executable, version: CUA_DRIVER_VERSION, alreadyInstalled: false };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* Cleanup is best effort. */ }
  }
}

function createComputerUse({ app, loadConfig = () => ({}), log = () => {}, verboseLog = () => {}, dataDir = '', onEvent = () => {},
  node = () => process.execPath,
  npm = null,
  approvalTimeoutMs = APPROVAL_TIMEOUT_MS,
  installCua = options => installCuaRuntime({ dataDir, log, verboseLog, ...options }),
  createMcpProcess = options => new McpProcess(options),
  createWebBrowser = options => launchChromeWebBrowser(options),
  connectDevTools = connectChromeDevTools,
  findChrome = findChromeExecutable,
  projectBrowser = null,
  spawnProcess = spawn } = {}) {
  const tasks = new Map();
  const bySession = new Map();
  const sessionApprovals = new Set();
  const sessionSiteApprovals = new Map();
  const toolNames = new Set(tools.map(tool => tool.name));
  const modelInstructions = instructions + '\n' + windowsExecutionInstructions();
  const auditFile = path.join(dataDir, 'computer-use', 'audit.jsonl');
  const webProfilesRoot = path.join(dataDir, 'computer-use', 'chrome');
  const webProfileDir = path.join(webProfilesRoot, 'profile');
  let loginWindow = null;
  let closePromise = null;
  let lastProfileSignature = '';

  function taskFor(id, active) {
    const task = tasks.get(id);
    if (!task) throw new Error('Unknown computer-use task');
    if (task.owner !== active?.facade?.gen || task.sessionId !== active?.c?.id)
      throw new Error('This computer-use task does not belong to the current turn');
    if (!['starting', 'running'].includes(task.status) && (task.client || task.webBrowser || task.projectSession))
      throw new Error('This computer-use task has already finished');
    return task;
  }

  function publish(task, type = 'update') {
    task.updatedAt = Math.max(Date.now(), (Number(task.updatedAt) || 0) + 1);
    const view = taskView(task, { includePreview: true });
    onEvent({ type: 'conversation:computer-use', session_id: task.sessionId, task: view, status: type });
    publishProfile();
  }

  function webTaskUsingProfile(exceptTask = null) {
    return [...tasks.values()].some(task => task.kind === 'web' && task !== exceptTask
      && (task.client || task.webBrowser));
  }

  function webProfileState() {
    const cookieState = readProfileCookieState(webProfileDir);
    const sessionCookies = cookieState.sessionCookies || readSessionCookies(webProfileDir).length;
    return { busy: Boolean(loginWindow) || webTaskUsingProfile(), loginOpen: Boolean(loginWindow),
      exists: fs.existsSync(webProfileDir), cookies: cookieState.cookies || sessionCookies,
      sessionCookies, savedAt: cookieState.savedAt, hasLoginState: cookieState.hasLoginState === true };
  }

  function publishProfile() {
    const profile = webProfileState();
    const signature = JSON.stringify(profile);
    if (signature === lastProfileSignature) return;
    lastProfileSignature = signature;
    onEvent({ type: 'computer:profile', profile });
  }

  function assertWebProfileAvailable(exceptTask = null) {
    if (loginWindow) throw new Error('Close the Camellia login window before starting a web task');
    if (webTaskUsingProfile(exceptTask))
      throw new Error('Another web task is using the Camellia browser profile. Stop it or wait for it to finish.');
  }

  function friendlyWebError(message) {
    if (/already running for|ProcessSingleton|SingletonLock/i.test(String(message || '')))
      return 'The Camellia browser profile is already open in another Chrome window. Close it and try again.';
    return message;
  }

  function stopLoginWindowWatch(state) {
    if (!state) return;
    state.stopped = true;
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    try { state.cdp?.close(); } catch { /* Already closed. */ }
    state.cdp = null;
  }

  async function watchLoginWindowCookies(state) {
    try {
      const endpoint = await waitForDevToolsEndpoint(path.join(webProfileDir, 'DevToolsActivePort'),
        () => state.stopped || processExited(state.child), 15000);
      if (state.stopped) return;
      const cdp = await connectDevTools(endpoint);
      if (state.stopped) { cdp.close(); return; }
      state.cdp = cdp;
      const saved = readSessionCookies(webProfileDir);
      if (saved.length) await applySessionCookies(cdp, saved);
      let signature = '';
      let initialized = false;
      const capture = async () => {
        if (state.stopped) return;
        try {
          const cookies = (await cdp.send('Storage.getCookies')).cookies || [];
          const next = cookieSignature(cookies);
          if (initialized && next === signature) return;
          if (!initialized) {
            initialized = true;
            state.cookieBaseline = next;
          } else if (next !== state.cookieBaseline) {
            state.hasLoginState = true;
          }
          signature = next;
          persistProfileCookies(webProfileDir, cookies, { hasLoginState: state.hasLoginState === true });
          publishProfile();
        } catch { /* Chrome is closing. */ }
      };
      await capture();
      state.timer = setInterval(() => void capture(), 250);
      state.timer.unref?.();
    } catch (error) {
      if (!state.stopped) log('Computer-use login cookie capture failed: ' + error.message);
    }
  }

  async function closeLoginWindowWindow(state) {
    if (!state) return;
    state.stopped = true;
    if (state.timer) clearInterval(state.timer);
    state.timer = null;
    const cdp = state.cdp;
    if (cdp) {
      try {
        const cookies = (await cdp.send('Storage.getCookies')).cookies || [];
        const signature = cookieSignature(cookies);
        if (state.cookieBaseline !== null && signature !== state.cookieBaseline) state.hasLoginState = true;
        persistProfileCookies(webProfileDir, cookies, { hasLoginState: state.hasLoginState === true });
      } catch { /* Chrome may already be closing. */ }
    }
    try { await closeChromeProcess(state.child, cdp, { force: !cdp }); }
    catch (error) { log('Computer-use login window close failed: ' + error.message); }
    state.cdp = null;
  }

  async function closeTaskResources(task, { force = false } = {}) {
    let error = null;
    if (task.projectSession) {
      try {
        await task.projectSession.close({ force });
        task.projectSession = null;
      } catch (failure) {
        error = error || failure;
      }
    }
    if (task.client) {
      try {
        await task.client.close({ force });
        task.client = null;
      } catch (failure) {
        error = error || failure;
      }
    }
    if (task.webBrowser) {
      try {
        await task.webBrowser.close({ force });
        task.webBrowser = null;
      } catch (failure) {
        error = error || failure;
      }
    }
    if (error) throw error;
  }

  // Persistent audit rows must not contain upstream text: a typed value,
  // selector or error message can be echoed by the browser or driver. Keep
  // only this fixed vocabulary, never a truncated copy of the tool result.
  const AUDIT_RESULTS = new Set(['starting', 'awaiting_approval', 'opened', 'running',
    'completed', 'cancelled', 'denied', 'failed', 'stopping', 'approved',
    'approved_session', 'timed_out', 'needs_login']);
  function auditStatus(step) {
    if (step.error) return 'failed';
    if (step.action === 'observe') return 'observed';
    if (step.action === 'screenshot') return step.ok === false ? 'refused' : 'captured';
    if (typeof step.ok === 'boolean') return step.ok ? 'ok' : 'refused';
    const result = String(step.result || '');
    return AUDIT_RESULTS.has(result) ? result : 'recorded';
  }

  function sanitizeAuditEntry(entry) {
    const safe = {
      at: Number(entry?.at) || 0,
      taskId: String(entry?.taskId || '').slice(0, 80),
      sessionId: String(entry?.sessionId || '').slice(0, 80),
      engine: String(entry?.engine || '').slice(0, 40),
      kind: String(entry?.kind || '').slice(0, 40),
      action: String(entry?.action || '').slice(0, 40),
    };
    if (entry?.tool) safe.tool = String(entry.tool).slice(0, 80);
    safe.result = auditStatus(entry || {});
    if (typeof entry?.ok === 'boolean') safe.ok = entry.ok;
    return safe;
  }

  function sanitizeAuditFile(file) {
    try {
      if (!fs.existsSync(file)) return;
      const rows = [];
      let changed = false;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try { entry = JSON.parse(line); }
        catch { changed = true; continue; }
        const safe = JSON.stringify(sanitizeAuditEntry(entry));
        if (safe !== line) changed = true;
        rows.push(safe);
      }
      if (!changed) return;
      const staging = file + '.sanitize-' + randomUUID();
      fs.writeFileSync(staging, rows.length ? rows.join('\n') + '\n' : '', {
        encoding: 'utf8', mode: 0o600,
      });
      let renameError = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.renameSync(staging, file);
          renameError = null;
          break;
        } catch (error) {
          renameError = error;
          if (!['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) break;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
        }
      }
      if (renameError) {
        try { fs.rmSync(staging, { force: true }); } catch { /* best effort */ }
        throw renameError;
      }
    } catch (error) {
      log('Computer-use audit migration failed: ' + error.message);
    }
  }

  function record(task, step) {
    const raw = { at: Date.now(), ...step };
    const entry = { at: raw.at, action: String(raw.action || '').slice(0, 40), result: auditStatus(raw) };
    if (raw.tool) entry.tool = String(raw.tool).slice(0, 80);
    if (typeof raw.ok === 'boolean') entry.ok = raw.ok;
    task.steps.push(entry);
    if (task.steps.length > MAX_HISTORY) task.steps.splice(0, task.steps.length - MAX_HISTORY);
    const timeline = { ...entry };
    task.timeline.push(timeline);
    if (task.timeline.length > MAX_TIMELINE) task.timeline.splice(0, task.timeline.length - MAX_TIMELINE);
    appendAudit(task, timeline);
  }

  function appendAudit(task, entry) {
    try {
      fs.mkdirSync(path.dirname(auditFile), { recursive: true });
      if (fs.existsSync(auditFile) && fs.statSync(auditFile).size > MAX_AUDIT_BYTES)
        fs.renameSync(auditFile, auditFile + '.1');
      fs.appendFileSync(auditFile, JSON.stringify({
        at: entry.at,
        taskId: task.id,
        sessionId: task.sessionId,
        engine: task.engine,
        kind: task.kind,
        action: entry.action,
        ...(entry.tool ? { tool: entry.tool } : {}),
        ...(entry.result ? { result: entry.result } : {}),
        ...(typeof entry.ok === 'boolean' ? { ok: entry.ok } : {}),
      }) + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      log('Computer-use audit write failed: ' + error.message);
    }
  }

  function history(sessionId, limit = 50) {
    if (!sessionId) return [];
    const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
    try {
      const entries = [];
      // Read the current file before the rotated one so a small limit returns
      // the newest rows. Each read is bounded by the rotation size.
      for (const file of [auditFile, auditFile + '.1']) {
        if (!fs.existsSync(file)) continue;
        const size = fs.statSync(file).size;
        const start = Math.max(0, size - MAX_AUDIT_READ_BYTES);
        const descriptor = fs.openSync(file, 'r');
        let text;
        try {
          text = Buffer.alloc(size - start);
          fs.readSync(descriptor, text, 0, text.length, start);
        } finally { fs.closeSync(descriptor); }
        // A tail read can begin in the middle of a line; skip that fragment.
        const rows = text.toString('utf8').split('\n');
        if (start > 0) rows.shift();
        for (let index = rows.length - 1; index >= 0 && entries.length < bounded; index--) {
          try {
            const entry = JSON.parse(rows[index]);
            if (entry?.sessionId === sessionId) entries.push(sanitizeAuditEntry(entry));
          } catch { /* ignore a torn final line */ }
        }
        if (entries.length >= bounded) break;
      }
      // Older releases wrote both the gate outcome and the outer handoff for
      // the same approval. Collapse those legacy duplicates without hiding
      // separate approval actions from other tasks or later attempts.
      const unique = [];
      for (const entry of entries) {
        const duplicate = entry.action === 'approval' ? unique.findIndex(prior =>
          prior.action === 'approval' && prior.taskId === entry.taskId && Math.abs(prior.at - entry.at) < 2000) : -1;
        if (duplicate >= 0) {
          if (unique[duplicate].result === 'denied' && entry.result === 'timed_out')
            unique[duplicate] = entry;
          continue;
        }
        unique.push(entry);
      }
      return unique;
    } catch (error) {
      log('Computer-use audit read failed: ' + error.message);
      return [];
    }
  }

  function approvalGate(task) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (task.approval === gate) task.approval = null;
        callback(value);
      };
      const timer = setTimeout(() => {
        if (task.status !== 'awaiting_approval') return;
        task.cancelRequested = true;
        task.startupStopped = true;
        task.summary = 'Approval timed out';
        record(task, { action: 'approval', result: 'timed_out' });
        finish(reject, new Error('Computer-use approval timed out'));
      }, approvalTimeoutMs);
      timer.unref?.();
      const gate = {
        resolve: () => finish(resolve),
        reject: error => finish(reject, error),
      };
      task.approval = gate;
    });
  }

  function cancelPendingConfirmation(task, message) {
    const gate = task.confirmation;
    if (!gate || gate.settled) return;
    gate.cancelled = true;
    gate.settled = true;
    clearTimeout(gate.timer);
    task.confirmation = null;
    gate.reject(new Error(message));
  }

  async function requireConfirmation(task, action, details) {
    if (task.confirmation) throw new Error('Another computer-use confirmation is already pending');
    const gate = { id: randomUUID(), ...details, settled: false, cancelled: false, timedOut: false };
    gate.promise = new Promise((resolve, reject) => {
      gate.resolve = resolve;
      gate.reject = reject;
    });
    // A website redirect can request a cross-origin confirmation during the
    // start call, which the model waits on. Share the start approval budget so
    // an unanswered dialog ends the task instead of leaving start pending past
    // the tool timeout while the work panel still shows a live confirmation.
    gate.timer = setTimeout(() => {
      if (gate.settled || task.confirmation !== gate) return;
      gate.timedOut = true;
      gate.settled = true;
      clearTimeout(gate.timer);
      record(task, { action, result: 'timed_out' });
      gate.reject(new Error('Computer-use confirmation timed out'));
    }, approvalTimeoutMs);
    gate.timer.unref?.();
    task.confirmation = gate;
    publish(task, 'confirmation');
    try {
      const approvedForSession = await gate.promise;
      record(task, { action, result: approvedForSession ? 'approved_session' : 'approved' });
      return approvedForSession === true;
    } catch (error) {
      if (gate.timedOut) throw error;
      // Cancellation by finish, stop or close is not a user denial; those
      // paths record their own terminal state without claiming consent.
      if (!gate.cancelled) record(task, { action, result: 'denied' });
      throw error;
    } finally {
      clearTimeout(gate.timer);
      if (task.confirmation === gate) task.confirmation = null;
      publish(task, 'confirmation');
    }
  }

  async function ensureOriginAllowed(task, value) {
    const origin = urlOrigin(value);
    const site = siteKey(value);
    if (!origin || !site) return;
    if (task.allowedOrigins?.has(site) || sessionSiteApprovals.get(task.sessionId)?.has(site)) {
      task.allowedOrigins?.add(site);
      return;
    }
    const approvedForSession = await requireConfirmation(task, 'confirm-origin', {
      kind: 'origin', origin, url: cleanText(value, 2048),
    });
    task.allowedOrigins.add(site);
    if (approvedForSession) {
      let sites = sessionSiteApprovals.get(task.sessionId);
      if (!sites) sessionSiteApprovals.set(task.sessionId, sites = new Set());
      sites.add(site);
    }
  }

  async function webPageUrl(task, pageId = task.pageId) {
    if (task.surface === 'project') {
      if (!task.projectSession) return task.lastObservation?.url || '';
      return task.projectSession.currentUrl();
    }
    try {
      const pages = await call(task.client, 'list_pages', {});
      return webPageList(pages).find(page => page.pageId === pageId)?.url || '';
    } catch {
      return task.lastObservation?.url || '';
    }
  }

  function stageUploadFiles(filePaths) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-upload-'));
    try {
      const paths = filePaths.map((source, index) => {
        const name = (path.basename(source).replace(/[^\w.\-() ]+/g, '_').slice(0, 120) || 'file');
        const folder = path.join(directory, String(index));
        fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
        const target = path.join(folder, name);
        fs.copyFileSync(source, target);
        return target;
      });
      return { directory, paths };
    } catch (error) {
      try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* Best effort. */ }
      throw error;
    }
  }

  function webClient(task, port) {
    const config = loadConfig();
    const executable = resolveWebExecutable(config, dataDir);
    if (!executable) throw new Error('Chrome DevTools MCP is not installed. Install it from Settings → Background computer use.');
    const args = [
      '--browserUrl', 'http://127.0.0.1:' + port,
      '--no-usage-statistics',
      '--no-performance-crux',
      '--screenshotFormat=jpeg',
      '--screenshotQuality=92',
      '--screenshotMaxWidth=2880',
      '--screenshotMaxHeight=1800',
      ...WEB_CATEGORIES.map(name => '--' + name),
    ];
    const replacement = nodeScriptCommand(executable);
    if (replacement) {
      const runtime = node();
      if (!runtime) throw new Error('Node.js was not found for the Chrome DevTools MCP runtime');
      replacement.file = runtime;
    }
    return createMcpProcess({ file: replacement?.file || executable, args: [...(replacement?.args || []), ...args],
      cwd: process.cwd(), label: 'Chrome DevTools MCP', log, verboseLog });
  }

  function desktopClient(task) {
    const config = loadConfig();
      const executable = resolveCuaDriver(config, dataDir);
    if (!executable) throw new Error('Cua Driver is not installed. Install CuaDriver or set its absolute path in Settings.');
    return createMcpProcess({ file: executable, args: ['mcp'], cwd: process.cwd(),
      env: { CUA_DRIVER_PERMISSION_MODE: 'standard' }, label: 'Cua Driver', log, verboseLog });
  }

  async function call(client, name, args = {}, timeoutMs = WEB_ACTION_TIMEOUT_MS, guardTask = null) {
    if (guardTask) assertStarting(guardTask);
    return unwrapToolResult(await client.callTool(name, args, { timeoutMs }));
  }

  // The headless browser has --mute-audio, but a site can create a separate
  // audio context or restart a player after navigation. Re-apply silence at
  // task start and again before every page action as a second safety layer.
  async function muteWebPage(client, pageId, guardTask = null) {
    try {
      await call(client, 'evaluate_script', {
        pageId,
        function: WEB_AUDIO_MUTE_SCRIPT,
        format: 'script',
        waitForStableDom: false,
      }, WEB_ACTION_TIMEOUT_MS, guardTask);
    } catch {
      // Older pinned MCP builds may not expose evaluate_script. The
      // browser-level flag still keeps the task silent in that case.
    }
  }

  function assertStarting(task) {
    if (task.cancelRequested || task.status !== 'starting')
      throw new Error('Computer use was stopped while starting');
  }

  function ensureWebPage(task) {
    if (!Number.isInteger(task.pageId)) throw new Error('Observe the web task before acting');
    return task.pageId;
  }

  async function selectWebPage(task, timeoutMs, guardTask = null, pageId = null) {
    // Headless tabs can stop producing compositor frames while idle. Selecting
    // the isolated tab again restores Page.captureScreenshot without bringing
    // the user's browser or a native window to the foreground.
    const selected = Number(pageId) || ensureWebPage(task);
    return call(task.client, 'select_page',
      { pageId: selected, bringToFront: true }, timeoutMs, guardTask).then(result => {
        task.pageId = selected;
        return result;
      });
  }

  function previewFrom(result) {
    const image = result?.images?.[0];
    return image ? { mimeType: image.mimeType, data: image.data } : null;
  }

  async function takeWebScreenshot(task, pageId, guardTask = null) {
    const filePath = path.join(os.tmpdir(), 'camellia-cu-shot-' + randomUUID() + '.jpeg');
    try {
      const result = await call(task.client, 'take_screenshot',
        { pageId, fullPage: false, filePath }, WEB_ACTION_TIMEOUT_MS, guardTask);
      if (!result.ok) return result;
      let data = '';
      try { data = fs.readFileSync(filePath).toString('base64'); }
      catch { return result; }
      const text = String(result.text || '').split('\n')
        .filter(line => !line.startsWith('Saved screenshot to ')).join('\n').trim();
      return { ...result, text: text || "Took a screenshot of the current page's viewport.",
        images: [{ mimeType: 'image/jpeg', data }] };
    } finally {
      try { fs.rmSync(filePath, { force: true }); } catch { /* Best effort. */ }
    }
  }

  function webPageList(pages) {
    if (Array.isArray(pages.structured?.pages)) return pages.structured.pages.map(page => ({
      pageId: Number(page.pageId), title: cleanText(page.title, 240), url: cleanText(page.url, 2048),
    })).filter(page => page.pageId);
    const list = [];
    for (const line of String(pages.text || '').split('\n')) {
      const match = /^\s*(\d+):\s+(.*?)(?:\s+\((https?:\/\/[^)]+)\))?(?:\s+\[selected\])?\s*$/.exec(line);
      if (!match) continue;
      list.push({ pageId: Number(match[1]), title: cleanText(match[2], 240), url: cleanText(match[3], 2048) });
    }
    return list;
  }

  async function observeWeb(task, args = {}, guard = false) {
    if (task.surface === 'project') return observeProjectWeb(task, args);
    const callGuard = guard ? task : null;
    const pages = await call(task.client, 'list_pages', {}, WEB_ACTION_TIMEOUT_MS, callGuard);
    const listed = pages.structured?.pages || [];
    const pageList = webPageList(pages);
    const requestedPage = Number(args.page_id) || null;
    const page = requestedPage
      ? listed.find(row => Number(row.pageId) === requestedPage)
      : listed.find(row => Number(row.pageId) === task.pageId) || listed[0];
    if (requestedPage) task.pageId = requestedPage;
    if (page) task.pageId = Number(page.pageId);
    if (!task.pageId) {
      // Chrome DevTools MCP returns the page catalogue as Markdown text in
      // normal mode. Parse only the stable leading page id; the URL is checked
      // against the task target when it is available.
      const match = /(?:^|\n)\s*(\d+):\s+(.*?(?:\((https?:\/\/[^)\s]+)\)|https?:\/\/\S+).*?(?:\[selected\]|$))/m.exec(pages.text);
      if (match) task.pageId = Number(match[1]);
      if (!task.pageId) throw new Error('No web page is available');
    }
    if (requestedPage && task.pageId !== requestedPage)
      throw new Error('Web page ' + requestedPage + ' is not available');
    if (requestedPage) await selectWebPage(task, WEB_ACTION_TIMEOUT_MS, callGuard, requestedPage);
    const pageLine = new RegExp('(?:^|\\n)\\s*' + task.pageId + ':\\s+([^\\n]+)').exec(pages.text)?.[1] || '';
    const pageUrl = page?.url || pageList.find(row => row.pageId === task.pageId)?.url
      || /\((https?:\/\/[^)\s]+)\)/.exec(pageLine)?.[1] || task.lastObservation?.url || '';
    const selectedPage = listed.find(row => Number(row.pageId) === task.pageId);
    const pageTitle = selectedPage?.title || pageList.find(row => row.pageId === task.pageId)?.title
      || page?.title || pageLine.replace(/\s*\(https?:\/\/[^)\s]+\).*$/, '').replace(/\s*\[selected\].*$/, '').trim()
      || task.lastObservation?.title || '';
    if (pageUrl) await ensureOriginAllowed(task, pageUrl);
    // Chrome DevTools MCP 1.16 take_snapshot accepts only pageId, selector,
    // verbose and filePath. Filter the returned text locally instead of
    // forwarding the desktop-shaped query/max_elements arguments, which the
    // pinned server rejects as unrecognized keys.
    const snapshot = await call(task.client, 'take_snapshot', { pageId: task.pageId },
      WEB_ACTION_TIMEOUT_MS, callGuard);
    let snapshotText = snapshot.text;
    if (args.query) {
      const needle = String(args.query).toLowerCase();
      const filtered = snapshotText.split('\n').filter(line => line.toLowerCase().includes(needle)).join('\n');
      if (filtered) snapshotText = filtered;
    }
    if (args.max_elements) snapshotText = snapshotText.split('\n').slice(0, args.max_elements).join('\n');
    let screenshot = null;
    if (args.screenshot !== false) {
      await selectWebPage(task, WEB_ACTION_TIMEOUT_MS, callGuard);
      screenshot = await takeWebScreenshot(task, task.pageId, callGuard);
    }
    task.preview = previewFrom(screenshot);
    task.lastObservation = {
      kind: 'web',
      pageId: task.pageId,
      url: pageUrl,
      title: pageTitle,
      snapshot: cleanText(snapshotText, 24000),
      screenshot: Boolean(task.preview),
      pages: pageList,
    };
    return { ...taskView(task), observation: task.lastObservation };
  }

  async function desktopWindow(task, timeoutMs = DESKTOP_ACTION_TIMEOUT_MS, guardTask = null) {
    const listed = await call(task.client, 'list_windows', { pid: task.target.pid }, timeoutMs, guardTask);
    const windows = Array.isArray(listed.structured?.windows) ? listed.structured.windows
      : Array.isArray(listed.structured?.items) ? listed.structured.items : [];
    return windows.find(window => Number(window.window_id) === Number(task.target.window_id))
      || windows[0] || null;
  }

  async function assertDesktopWindowAvailable(task, timeoutMs = DESKTOP_ACTION_TIMEOUT_MS, guardTask = null) {
    const currentWindow = await desktopWindow(task, timeoutMs, guardTask);
    if (currentWindow?.minimized === true)
      throw new Error('The target window is minimized. Restore it before using desktop computer use.');
    return currentWindow;
  }

  async function observeDesktop(task, args = {}, guard = false) {
    const callGuard = guard ? task : null;
    const target = task.target;
    if (!target.pid) {
      const windows = await call(task.client, 'list_windows', { app: target.app || undefined },
        DESKTOP_ACTION_TIMEOUT_MS, callGuard);
      task.lastObservation = { kind: 'desktop', windows: windows.structured || windows.text };
      task.preview = previewFrom(windows);
      return { ...taskView(task), observation: task.lastObservation };
    }
    await assertDesktopWindowAvailable(task, DESKTOP_ACTION_TIMEOUT_MS, callGuard);
    const stateArgs = { pid: target.pid, tree_format: 'elements' };
    if (target.window_id) stateArgs.window_id = target.window_id;
    if (args.query) stateArgs.query = args.query;
    if (args.max_elements) stateArgs.max_elements = args.max_elements;
    stateArgs.include_screenshot = args.screenshot !== false;
    const state = await call(task.client, 'get_window_state', stateArgs, DESKTOP_ACTION_TIMEOUT_MS, callGuard);
    task.preview = previewFrom(state);
    const observation = {
      kind: 'desktop',
      pid: target.pid,
      window_id: target.window_id || null,
      snapshot_id: state.structured?.snapshot_id || '',
      text: desktopTreeText(state),
      screenshot: Boolean(task.preview),
    };
    task.lastObservation = observation;
    return { ...taskView(task), observation };
  }

  async function observeProjectWeb(task, args = {}) {
    if (!task.projectSession) throw new Error('Project-preview control is not attached');
    const observation = await task.projectSession.observe({
      query: args.query || '', maxElements: args.max_elements || 500,
    });
    if (observation.url) await ensureOriginAllowed(task, observation.url);
    let screenshot = null;
    if (args.screenshot !== false) screenshot = await task.projectSession.act('screenshot', {});
    task.preview = previewFrom(screenshot);
    task.lastObservation = {
      kind: 'web', surface: 'project', pageId: task.pageId,
      url: cleanText(observation.url, 8192), title: cleanText(observation.title, 500),
      snapshot: cleanText(observation.snapshot, 24000),
      screenshot: Boolean(task.preview), pages: observation.pages || [],
      elements: observation.elements || [], viewport: observation.viewport || null,
    };
    return { ...taskView(task), observation: task.lastObservation };
  }

  async function startProjectWeb(task, target) {
    if (!projectBrowser) throw new Error('Project previews are not available in this build');
    const session = await projectBrowser.startAgent({
      sessionId: task.sessionId, workspaceId: task.workspaceId,
      url: target.url || '', pageId: target.page_id, runId: task.owner,
    });
    if (task.cancelRequested || task.startupStopped) {
      await session.close();
      throw new Error('Computer use was stopped during project-preview startup');
    }
    task.projectSession = session;
    assertStarting(task);
    task.pageId = task.projectSession.pageId;
    const currentUrl = await task.projectSession.currentUrl();
    if (currentUrl) {
      task.target.url = currentUrl;
      task.allowedOrigins.add(siteKey(currentUrl));
    }
    record(task, { action: 'start', result: 'opened' });
    return { ok: true, text: 'Opened the shared project preview' };
  }

  async function startWeb(task, target) {
    if (task.surface === 'project') return startProjectWeb(task, target);
    if (!isUrl(target.url)) throw new Error('A web computer-use task needs an http(s) URL');
    assertWebProfileAvailable(task);
    const browser = await createWebBrowser({ profileDir: webProfileDir, findChrome, spawnProcess, connectDevTools, log });
    task.webBrowser = browser;
    assertStarting(task);
    const client = webClient(task, browser.port);
    task.client = client;
    assertStarting(task);
    await client.start();
    assertStarting(task);
    const toolsList = await client.listTools();
    assertStarting(task);
    const names = new Set((toolsList.tools || []).map(tool => tool.name));
    if (client.serverVersion && client.serverVersion !== CHROME_DEVTOOLS_MCP_VERSION)
      throw new Error('Chrome DevTools MCP ' + client.serverVersion + ' is installed; Camellia requires ' + CHROME_DEVTOOLS_MCP_VERSION);
    for (const required of ['new_page', 'select_page', 'list_pages', 'take_snapshot', 'take_screenshot', 'click', 'fill', 'type_text', 'press_key'])
      if (!names.has(required)) throw new Error('The installed Chrome DevTools MCP does not expose ' + required);
    const opened = await call(client, 'new_page',
      { url: target.url, background: true, timeout: WEB_NAVIGATION_TIMEOUT_MS },
      WEB_ACTION_TIMEOUT_MS, task);
    if (!opened.ok)
      throw new Error('The requested page could not be opened: ' + opened.text);
    const pages = await call(client, 'list_pages', {}, WEB_ACTION_TIMEOUT_MS, task);
    const listed = pages.structured?.pages || [];
    const page = listed.find(row => row.url === target.url) || listed.at(-1);
    task.pageId = Number(page?.pageId) || 0;
    if (!task.pageId) {
      const matches = [...pages.text.matchAll(/(?:^|\n)\s*(\d+):\s+(.*?(?:\((https?:\/\/[^)\s]+)\)|https?:\/\/\S+).*?(?:\[selected\]|$))/gm)];
      const match = matches.find(row => row[3] === target.url) || matches.find(row => /\[selected\]/.test(row[2]))
        || matches.at(-1);
      if (match) task.pageId = Number(match[1]);
    }
    await muteWebPage(client, task.pageId, task);
    record(task, { action: 'start', target: target.url, result: 'opened' });
    return opened;
  }

  async function startDesktop(task, target) {
    const client = desktopClient(task);
    task.client = client;
    assertStarting(task);
    await client.start();
    assertStarting(task);
    const toolsList = await client.listTools();
    assertStarting(task);
    const names = new Set((toolsList.tools || []).map(tool => tool.name));
    if (!names.has('get_window_state')) throw new Error('The installed Cua Driver does not expose get_window_state');
    if (target.app && !target.pid) {
      const appWindows = await call(client, 'list_windows', { app: target.app }, DESKTOP_ACTION_TIMEOUT_MS, task);
      const windows = Array.isArray(appWindows.structured?.windows) ? appWindows.structured.windows
        : Array.isArray(appWindows.structured?.items) ? appWindows.structured.items : [];
      if (windows.length !== 1)
        throw new Error(windows.length ? 'The app has multiple windows; start again with an exact pid and window_id'
          : 'The app has no addressable window');
      task.target.pid = Number(windows[0].pid);
      if (windows[0].window_id !== undefined) task.target.window_id = Number(windows[0].window_id);
    }
    if (!task.target.pid) throw new Error('Desktop computer use needs an exact pid, or an app with one window');
    if (!task.target.window_id) {
      const listed = await call(client, 'list_windows', { pid: task.target.pid }, DESKTOP_ACTION_TIMEOUT_MS, task);
      const windows = Array.isArray(listed.structured?.windows) ? listed.structured.windows
        : Array.isArray(listed.structured?.items) ? listed.structured.items : [];
      if (windows.length !== 1)
        throw new Error(windows.length ? 'Choose an exact window_id from list_windows'
          : 'The process has no addressable window');
      task.target.window_id = Number(windows[0].window_id);
    }
    return observeDesktop(task, {}, true);
  }

  async function start(active, args) {
    if (closePromise) throw new Error('Computer use is shutting down');
    if (!toolNames.has('camellia_computer_use_start')) throw new Error('Computer use is disabled');
    const sessionId = active.c.id;
    if (active.scheduledTaskId || active.c.controlParentId || active.c.controlReviewId || active.internal)
      throw new Error('Computer use is available only in a direct user turn');
    const config = loadConfig();
    if (config.computerUse?.enabled !== true) throw new Error('Computer use is disabled in Settings');
    const existing = bySession.get(sessionId);
    // A failed task can still own a live upstream after an unsuccessful stop.
    // Do not let a new task hide it while that process may still act.
    if (existing && (existing.client || existing.webBrowser || existing.projectSession
      || !['completed', 'failed', 'cancelled', 'needs_login'].includes(existing.status))) {
      throw new Error('This turn already has an active computer-use task: ' + existing.id);
    }
    if (tasks.size >= MAX_TASKS) {
      const expired = [...tasks.values()].filter(task => ['completed', 'failed', 'cancelled', 'needs_login'].includes(task.status)).slice(0, 8);
      for (const task of expired) tasks.delete(task.id);
      if (tasks.size >= MAX_TASKS) throw new Error('Too many computer-use tasks are retained');
    }
    const kind = args.target.kind;
    if (!['web', 'desktop'].includes(kind)) throw new Error('Choose web or desktop computer use');
    const surface = kind === 'web' && args.target.surface === 'project' ? 'project' : 'background';
    if (kind === 'web' && args.target.surface !== undefined && !['background', 'project'].includes(args.target.surface))
      throw new Error('Choose a background or project web surface');
    if (kind === 'web' && surface === 'background') assertWebProfileAvailable();
    const requiresApproval = config.computerUse?.requireApproval === true && !sessionApprovals.has(sessionId);
    const initialOrigin = kind === 'web' ? siteKey(args.target.url) : '';
    const task = {
      id: randomUUID(), owner: active.facade.gen, sessionId, engine: active.engine, kind, surface, dataDir,
      workspaceId: active.c.workspaceId || null,
      title: cleanText(args.title || (kind === 'web' ? 'Web task' : 'Desktop task'), 180),
      goal: cleanText(args.goal, 12000), status: requiresApproval ? 'awaiting_approval' : 'starting',
      startedAt: Date.now(), updatedAt: Date.now(),
      target: { ...args.target }, steps: [], preview: null, lastObservation: null, summary: '', error: '',
      pageId: 0, client: null, webBrowser: null, inFlight: new Set(), cancelRequested: false, stopPromise: null,
      startup: null, startupStopped: false, requireApproval: requiresApproval, approval: null, timeline: [],
      allowedOrigins: new Set(initialOrigin ? [initialOrigin] : []), confirmation: null,
    };
    tasks.set(task.id, task);
    bySession.set(sessionId, task);
    record(task, { action: 'start', result: requiresApproval ? 'awaiting_approval' : 'starting' });
    publish(task, requiresApproval ? 'approval' : 'started');
    task.startup = (async () => {
      try {
        if (requiresApproval) {
          try {
            await approvalGate(task);
          } catch (error) {
            // Nothing has started yet. A denial, timeout or stop before
            // approval is a declined request, not a cancelled running task.
            task.status = 'denied';
            task.error = '';
            publish(task, 'denied');
            if (bySession.get(sessionId) === task) bySession.delete(sessionId);
            return { ok: false, task_id: task.id, stopped: true, denied: true,
              error: task.summary || error.message, task: taskView(task) };
          }
          if (task.cancelRequested) throw new Error('Computer use was cancelled before approval');
          task.status = 'starting';
          publish(task, 'started');
        }
        assertStarting(task);
        if (kind === 'web') await startWeb(task, args.target);
        else await startDesktop(task, args.target);
        if (kind === 'web') await observeWeb(task, { screenshot: false }, true);
        assertStarting(task);
        task.status = 'running';
        publish(task, 'started');
        return { ok: true, task_id: task.id, task: taskView(task), initial: task.lastObservation };
      } catch (error) {
        const stopped = task.cancelRequested || task.startupStopped || task.status !== 'starting';
        let closeError = null;
        try { await closeTaskResources(task, { force: true }); } catch (failure) { closeError = failure; }
        if (closeError) {
          task.status = 'failed';
          task.error = 'Could not close the upstream session: ' + closeError.message;
        } else {
          task.status = stopped ? 'cancelled' : 'failed';
          task.error = stopped ? '' : (kind === 'web' ? friendlyWebError(error.message) : error.message);
        }
        record(task, { action: 'start', result: task.status,
          ...(task.error ? { error: task.error } : {}) });
        publish(task, task.status === 'failed' ? 'failed' : 'stopped');
        if (task.status !== 'failed' && bySession.get(sessionId) === task) bySession.delete(sessionId);
        return { ok: false, task_id: task.id, stopped,
          ...(task.error ? { error: task.error } : {}), task: taskView(task) };
      }
    })();
    return task.startup;
  }

  async function approve(sessionId, taskId = null, scope = 'once') {
    const task = taskId ? tasks.get(taskId) : bySession.get(sessionId);
    if (!task) return { ok: false, error: 'Computer-use task not found' };
    if (task.sessionId !== sessionId) return { ok: false, error: 'Computer-use task belongs to another conversation' };
    if (task.status !== 'awaiting_approval' || !task.approval)
      return { ok: false, error: 'This computer-use task is not waiting for approval' };
    if (scope === 'session') sessionApprovals.add(sessionId);
    record(task, { action: 'approval', result: scope === 'session' ? 'approved_session' : 'approved' });
    task.approval.resolve();
    return taskView(task);
  }

  async function deny(sessionId, taskId = null) {
    const task = taskId ? tasks.get(taskId) : bySession.get(sessionId);
    if (!task) return { ok: false, error: 'Computer-use task not found' };
    if (task.sessionId !== sessionId) return { ok: false, error: 'Computer-use task belongs to another conversation' };
    if (task.status !== 'awaiting_approval' || !task.approval)
      return { ok: false, error: 'This computer-use task is not waiting for approval' };
    task.cancelRequested = true;
    task.startupStopped = true;
    task.status = 'denied';
    task.summary = 'Denied by the user';
    record(task, { action: 'approval', result: 'denied' });
    task.approval.reject(new Error('Computer use was denied by the user'));
    if (task.startup) await task.startup;
    return { ok: true, ...taskView(task) };
  }

  async function confirm(sessionId, taskId, confirmationId, allow = false, scope = 'once') {
    const task = taskId ? tasks.get(taskId) : bySession.get(sessionId);
    if (!task) return { ok: false, error: 'Computer-use task not found' };
    if (task.sessionId !== sessionId) return { ok: false, error: 'Computer-use task belongs to another conversation' };
    if (!['starting', 'running'].includes(task.status))
      return { ok: false, error: 'This computer-use task is not running' };
    const gate = task.confirmation;
    if (!gate || gate.settled || gate.id !== confirmationId)
      return { ok: false, error: 'This computer-use confirmation is no longer pending' };
    if (scope === 'session' && gate.kind !== 'origin')
      return { ok: false, error: 'Only website access can be allowed for this session' };
    gate.settled = true;
    task.confirmation = null;
    if (allow) gate.resolve(scope === 'session');
    else gate.reject(new Error('The user denied the computer-use action'));
    publish(task, 'confirmation');
    return { ok: true, ...taskView(task) };
  }

  async function observe(active, args) {
    const task = taskFor(args.task_id, active);
    if (task.status !== 'running') throw new Error('This computer-use task is not running');
    const result = task.kind === 'web'
      ? await observeWeb(task, args)
      : await observeDesktop(task, args);
    task.status = 'running';
    record(task, { action: 'observe', result: task.lastObservation?.title || task.lastObservation?.kind || 'state' });
    publish(task, 'observation');
    return result;
  }

  function actionArgs(task, args) {
    if (task.surface === 'project') return ['project_action', args];
    if (task.kind === 'web') {
      const pageId = ensureWebPage(task);
      switch (args.action) {
        case 'navigate':
          if (!isUrl(args.url)) throw new Error('navigate requires an http(s) URL');
          return ['navigate_page', { pageId, type: 'url', url: args.url, timeout: WEB_NAVIGATION_TIMEOUT_MS }];
        case 'click':
          if (args.uid) return ['click', { pageId, uid: args.uid }];
          throw new Error('Web click needs a snapshot uid');
        case 'fill':
          if (!args.uid) throw new Error('Web fill needs a snapshot uid');
          return ['fill', { pageId, uid: args.uid, value: args.value || args.text || '' }];
        case 'type':
          if (!args.text) throw new Error('Web type needs text');
          return ['type_text', { pageId, text: args.text }];
        case 'press':
          if (!args.key) throw new Error('Web press needs a key');
          return ['press_key', { pageId, key: args.key }];
        case 'upload':
          if (!args.uid || !Array.isArray(args.file_paths) || !args.file_paths.length) throw new Error('Web upload needs a uid and files');
          return ['upload_file', { pageId, uid: args.uid, filePaths: args.file_paths }];
        case 'screenshot':
          return ['take_screenshot', { pageId, fullPage: false }];
        default:
          throw new Error('Unsupported web action: ' + args.action);
      }
    }
    const target = task.target;
    const base = target.pid ? { pid: target.pid, ...(target.window_id ? { window_id: target.window_id } : {}) } : {};
    switch (args.action) {
      case 'list_windows':
        return ['list_windows', base.pid ? { pid: base.pid } : { app: target.app || undefined }];
      case 'get_window_state':
        if (!base.pid) throw new Error('Desktop target is not bound to a pid yet');
        return ['get_window_state', { ...base, include_screenshot: false }];
      case 'launch_app':
        return ['launch_app', { name: args.app || target.app || '', start_minimized: true }];
      case 'click':
        if (!base.pid) throw new Error('Desktop click needs a bound pid');
        if (args.element_token) return ['click', { ...base, element_token: args.element_token }];
        if (!Number.isFinite(args.x) || !Number.isFinite(args.y))
          throw new Error('Desktop click needs a fresh element_token or coordinates');
        return ['click', { ...base, x: args.x, y: args.y }];
      case 'set_value':
        if (!base.pid || !args.element_token) throw new Error('Desktop set_value needs a bound pid and element_token');
        if (typeof args.value !== 'string') throw new Error('Desktop set_value needs a value');
        return ['set_value', { ...base, element_token: args.element_token, value: args.value }];
      case 'invoke_menu':
        if (!base.pid || !Array.isArray(args.menu_path) || !args.menu_path.length)
          throw new Error('Desktop invoke_menu needs a bound pid and menu_path');
        return ['invoke_menu', { ...base, path: args.menu_path }];
      case 'type':
        if (!base.pid || !args.text) throw new Error('Desktop type needs a bound pid and text');
        return ['type_text', { ...base, text: args.text, ...(args.element_token ? { element_token: args.element_token } : {}) }];
      case 'press':
        if (!base.pid || !args.key) throw new Error('Desktop press needs a bound pid and key');
        // Windows hotkey() with modifiers briefly takes the foreground, even
        // in Cua's background mode. A non-interference product must refuse
        // that route rather than silently violate the contract.
        if (args.key.includes('+') || /^(?:ctrl|control|shift|alt|win|cmd|command)$/i.test(args.key))
          throw new Error('Key combinations are not available in background-only desktop mode');
        return ['press_key', { ...base, key: args.key }];
      case 'screenshot':
        if (!base.pid) throw new Error('Desktop screenshot needs a bound pid');
        return ['get_window_state', { ...base, include_accessibility_tree: false, include_screenshot: true }];
      default:
        throw new Error('Unsupported desktop action: ' + args.action);
    }
  }

  async function act(active, args) {
    const task = taskFor(args.task_id, active);
    if (task.status !== 'running') throw new Error('This computer-use task is not running');
    let stagedUpload = null;
    try {
      let effectiveArgs = args;
      if (task.kind === 'web') {
        const requestedPage = Number.isInteger(args.page_id) ? args.page_id : task.pageId;
        if (!Number.isInteger(requestedPage)) throw new Error('Observe the web task before acting');
        const freshUrl = await webPageUrl(task, requestedPage);
        const currentUrl = freshUrl || task.lastObservation?.url || '';
        if (currentUrl) await ensureOriginAllowed(task, currentUrl);
        if (task.surface === 'project' && requestedPage !== task.pageId)
          throw new Error('The project task is bound to a different preview tab');
        if (task.surface !== 'project' && requestedPage !== task.pageId) {
          await selectWebPage(task, DESKTOP_ACTION_TIMEOUT_MS, null, requestedPage);
        }
        task.pageId = requestedPage;
        if (task.surface !== 'project') await muteWebPage(task.client, requestedPage);
        if (args.action === 'navigate') {
          if (!isUrl(args.url)) throw new Error('navigate requires an http(s) URL');
          await ensureOriginAllowed(task, args.url);
        }
        if (args.action === 'upload') {
          const files = normalizeUploadPaths(args.file_paths);
          if (!currentUrl) throw new Error('Observe the current page before uploading files');
          await requireConfirmation(task, 'confirm-upload', {
            kind: 'upload', origin: urlOrigin(currentUrl), url: cleanText(currentUrl, 2048), filePaths: files,
          });
          stagedUpload = stageUploadFiles(files);
          effectiveArgs = { ...args, file_paths: stagedUpload.paths };
        }
      } else {
        await assertDesktopWindowAvailable(task);
      }
      if (task.cancelRequested || task.status !== 'running')
        throw new Error('Computer-use task was stopped during the action');
      const [name, toolArgs] = actionArgs(task, effectiveArgs);
      // Stop must be able to wait for a call that is already on the wire. Keep
      // the promise visible to stop() until its upstream call has settled.
      let resolveAction;
      const action = new Promise(resolve => { resolveAction = resolve; });
      task.inFlight.add(action);
      let result;
      try {
        if (task.cancelRequested || task.status !== 'running')
          throw new Error('Computer-use task was stopped during the action');
        if (task.surface === 'project') {
          result = await task.projectSession.act(args.action, {
            ...toolArgs,
            filePaths: toolArgs.file_paths,
            annotationId: toolArgs.annotation_id,
          });
        } else if (task.kind === 'web' && name === 'take_screenshot') {
          await selectWebPage(task, DESKTOP_ACTION_TIMEOUT_MS);
          result = await takeWebScreenshot(task, task.pageId);
        } else {
          result = await call(task.client, name, toolArgs, DESKTOP_ACTION_TIMEOUT_MS);
        }
        if (task.cancelRequested || task.status !== 'running')
          throw new Error('Computer-use task was stopped during the action');
      } catch (error) {
        if (task.cancelRequested || task.status === 'stopping')
          error = new Error('Computer-use task was stopped during the action');
        record(task, { action: args.action, tool: name, ok: false, result: cleanText(error.message, 1200) });
        publish(task, 'action');
        throw error;
      } finally {
        task.inFlight.delete(action);
        resolveAction();
      }
      task.preview = previewFrom(result) || task.preview;
      task.lastObservation = { ...(task.lastObservation || {}), lastAction: args.action };
      record(task, { action: args.action, tool: name, ok: result.ok, result: cleanText(result.text, 1200) });
      publish(task, 'action');
      const toolImage = task.preview?.data && args.action === 'screenshot'
        && task.preview.data.length <= MAX_TOOL_IMAGE_BASE64;
      return { ...taskView(task), result: { ok: result.ok, text: result.text, structured: result.structured,
        preview: task.preview ? { available: true, mimeType: task.preview.mimeType } : { available: false } },
        images: toolImage ? [{ mimeType: task.preview.mimeType, data: task.preview.data }] : [] };
    } finally {
      if (stagedUpload) {
        try { fs.rmSync(stagedUpload.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
        catch { /* Best effort. */ }
      }
    }
  }

  async function finish(active, args) {
    const task = taskFor(args.task_id, active);
    if (!['starting', 'running'].includes(task.status))
      throw new Error('This computer-use task has already finished');
    if (task.startup) await task.startup;
    if (!['starting', 'running'].includes(task.status))
      throw new Error('This computer-use task is stopping');
    if (task.inFlight.size)
      await Promise.allSettled([...task.inFlight]);
    if (task.cancelRequested || task.status === 'stopping')
      throw new Error('This computer-use task is stopping');
    if (task.surface !== 'project' && args.annotation_results !== undefined)
      throw new Error('Annotation results are available only for project-preview tasks');
    if (task.confirmation) cancelPendingConfirmation(task, 'Computer use finished before the action was confirmed');
    // Release the upstream before committing a terminal view. If close fails,
    // keep the task addressable so a later Stop or Take over can retry instead
    // of returning a "completed" task whose process may still be alive.
    try {
      if (task.webBrowser) {
        try { await task.webBrowser.saveSessionCookies(); }
        catch (error) { log('Computer-use session cookie save failed: ' + error.message); }
      }
      await closeTaskResources(task, { force: false });
    } catch (error) {
      task.status = 'failed';
      task.error = 'Could not close the upstream session: ' + error.message;
      record(task, { action: 'finish', result: 'failed', error: task.error });
      publish(task, 'failed');
      return { ok: false, status: 'failed', error: task.error, task: taskView(task) };
    }
    if (task.cancelRequested || task.status !== 'running') {
      return { ok: false, status: task.status, error: 'This computer-use task was stopped before it finished',
        task: taskView(task) };
    }
    if (task.surface === 'project' && args.annotation_results !== undefined) {
      try {
        projectBrowser.resolveAnnotations(task.sessionId, args.annotation_results);
      } catch (error) {
        task.status = 'failed';
        task.error = error.message;
        record(task, { action: 'finish', result: 'failed', error: task.error });
        publish(task, 'failed');
        return { ok: false, status: 'failed', error: task.error, task: taskView(task) };
      }
    }
    task.status = args.outcome;
    task.summary = cleanText(args.summary, 12000);
    record(task, { action: 'finish', result: task.status });
    publish(task, 'finished');
    return { ok: true, ...taskView(task) };
  }

  async function stop(sessionId, taskId = null, reason = 'user') {
    const task = taskId ? tasks.get(taskId) : bySession.get(sessionId);
    if (!task) return { ok: false, error: 'Computer-use task not found' };
    if (task.sessionId !== sessionId) return { ok: false, error: 'Computer-use task belongs to another conversation' };
    // A stop that could not terminate the upstream must remain actionable.
    // Returning its failed view here would let the UI present the session as
    // finished while the process may still be alive.
    if (['completed', 'failed', 'cancelled', 'denied', 'needs_login'].includes(task.status) && task.status !== 'failed')
      return taskView(task);
    if (task.stopPromise) return task.stopPromise;
    const wasStarting = task.status === 'starting';
    const wasAwaiting = task.status === 'awaiting_approval';
    task.status = 'stopping';
    task.cancelRequested = true;
    if (task.confirmation) cancelPendingConfirmation(task, 'Computer use was stopped before the action was confirmed');
    if (wasStarting) task.startupStopped = true;
    if (wasAwaiting) {
      task.startupStopped = true;
      task.approval?.reject(new Error('Computer use was stopped before approval'));
    }
    task.summary = task.summary || (reason === 'conversation' ? 'Stopped with the conversation'
      : reason === 'takeover' ? 'Taken over by the user' : 'Stopped by the user');
    const stopAction = reason === 'takeover' ? 'take-over' : 'stop';
    record(task, { action: stopAction, result: 'stopping' });
    publish(task, 'stopping');
    task.stopPromise = (async () => {
      const startup = task.startup;
      const inFlight = [...task.inFlight];
      let closeError = null;
      try { await closeTaskResources(task, { force: true }); } catch (error) { closeError = error; }
      // Do not acknowledge stop while an action can still deliver input. The
      // force close above cancels and terminates the upstream process; this
      // wait covers an action that had already reached it.
      await Promise.allSettled([...(startup ? [startup] : []), ...inFlight]);
      if (closeError) {
        // The upstream may still be alive. Never describe that as a clean
        // cancellation. Keep the task addressable so a later Stop can retry.
        task.status = 'failed';
        task.error = 'Could not stop the upstream session: ' + closeError.message;
        record(task, { action: stopAction, error: task.error });
        publish(task, 'failed');
        task.stopPromise = null;
        return { ok: false, status: 'failed', error: task.error, task: taskView(task) };
      }
      task.status = wasAwaiting ? 'denied' : 'cancelled';
      record(task, { action: stopAction, result: task.status });
      publish(task, wasAwaiting ? 'denied' : 'stopped');
      if (bySession.get(sessionId) === task) bySession.delete(sessionId);
      return taskView(task);
    })();
    return task.stopPromise;
  }

  async function takeOver(sessionId, taskId = null) {
    const task = taskId ? tasks.get(taskId) : bySession.get(sessionId);
    if (!task) return { ok: false, error: 'Computer-use task not found' };
    if (task.sessionId !== sessionId) return { ok: false, error: 'Computer-use task belongs to another conversation' };
    // A failed stop still needs the upstream termination retried before the
    // user can safely take over.
    if (['completed', 'cancelled', 'denied', 'needs_login'].includes(task.status)) return { ok: true, ...taskView(task) };
    const view = await stop(sessionId, task.id, 'takeover');
    return { ...view, takenOver: true };
  }

  function view(sessionId) {
    const task = bySession.get(sessionId);
    // A conversation switch or work-panel reopen syncs through view(). Keep
    // the task-scoped preview and observation so a completed card does not
    // lose the evidence it showed while running.
    return task ? taskView(task, { includePreview: true }) : null;
  }

  async function openLoginWindow(args = {}) {
    if (closePromise) throw new Error('Computer use is shutting down');
    const config = loadConfig();
    if (config.computerUse?.enabled !== true) throw new Error('Computer use is disabled in Settings');
    if (loginWindow) throw new Error('The Camellia login window is already open. Close it first.');
    if (webTaskUsingProfile())
      throw new Error('Stop the running web task before opening the Camellia login window.');
    const url = String(args.url || '').trim();
    if (!isUrl(url)) throw new Error('Enter an http(s) URL to open in the login window');
    const executable = findChrome();
    if (!executable) throw new Error('Google Chrome or Microsoft Edge was not found. Install Chrome or Edge to use the Camellia login window.');
    fs.mkdirSync(webProfileDir, { recursive: true, mode: 0o700 });
    try { fs.rmSync(path.join(webProfileDir, 'DevToolsActivePort'), { force: true }); } catch { /* No stale port file. */ }
    let child;
    try {
      child = spawnProcess(executable, [
        '--user-data-dir=' + webProfileDir,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--new-window',
        url,
      ], { stdio: 'ignore', detached: false, windowsHide: false });
    } catch (error) {
      throw new Error('Could not open the Camellia login window: ' + error.message);
    }
    const state = { child, url, startedAt: Date.now(), cdp: null, timer: null, stopped: false,
      cookieBaseline: null, hasLoginState: readProfileCookieState(webProfileDir).hasLoginState === true };
    loginWindow = state;
    publishProfile();
    child?.unref?.();
    const closed = () => {
      if (loginWindow === state) loginWindow = null;
      stopLoginWindowWatch(state);
      publishProfile();
    };
    if (child && typeof child.once === 'function') {
      child.once('error', error => {
        closed();
        log('Computer-use login window failed: ' + (error?.message || error));
      });
      child.once('exit', () => {
        closed();
        log('Computer-use login window closed');
      });
    }
    void watchLoginWindowCookies(state);
    log('Computer-use login window opened');
    return { ok: true, open: true, url, profile: webProfileState() };
  }

  async function clearWebProfile() {
    if (loginWindow) throw new Error('Close the Camellia login window before clearing the browser profile.');
    if (webTaskUsingProfile()) throw new Error('Stop the running web task before clearing the browser profile.');
    try {
      fs.rmSync(webProfilesRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      throw new Error('Could not clear the browser profile: ' + error.message);
    }
    log('Computer-use browser profile cleared');
    publishProfile();
    return { ok: true, profile: webProfileState() };
  }

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      const closingLoginWindow = loginWindow;
      loginWindow = null;
      const loginClose = closingLoginWindow
        ? closeLoginWindowWindow(closingLoginWindow).catch(error => log('Computer-use login window close failed: ' + error.message))
        : Promise.resolve();
      const tasksToClose = [...tasks.values()];
      for (const task of tasksToClose) {
        task.cancelRequested = true;
        task.startupStopped = true;
        if (task.confirmation) cancelPendingConfirmation(task, 'Computer use was closed before the action was confirmed');
        const awaitingApproval = task.status === 'awaiting_approval';
        if (task.status === 'starting' || task.status === 'awaiting_approval') {
          task.status = 'stopping';
          task.approval?.reject(new Error('Computer use was closed before approval'));
        }
      }
      await Promise.allSettled(tasksToClose.map(async task => {
        const startup = task.startup;
        const inFlight = [...task.inFlight];
        try { await closeTaskResources(task, { force: true }); } catch {}
        await Promise.allSettled([...(startup ? [startup] : []), ...inFlight]);
        if (!['completed', 'failed', 'cancelled', 'denied', 'needs_login'].includes(task.status)) {
          task.status = awaitingApproval ? 'denied' : 'cancelled';
          publish(task, awaitingApproval ? 'denied' : 'stopped');
        }
      }));
      await loginClose;
      tasks.clear();
      bySession.clear();
      sessionApprovals.clear();
      sessionSiteApprovals.clear();
      publishProfile();
    })();
    return closePromise;
  }

  function clearSession(sessionId) {
    sessionApprovals.delete(sessionId);
    sessionSiteApprovals.delete(sessionId);
  }

  const instance = {
    tools, instructions: modelInstructions, start, approve, deny, confirm, observe, act, finish, stop, takeOver, view, history,
    openLoginWindow, clearWebProfile, close, clearSession,
    installWebRuntime: async () => {
      if (webTaskUsingProfile()) throw new Error('Stop the running web task before updating the web runtime');
      const nodePath = node();
      return installWebRuntime({ dataDir, log, verboseLog, node: nodePath,
        npm: (typeof npm === 'function' ? npm(nodePath) : npm) || '' });
    },
    status: config => {
      const current = config || loadConfig();
      return { web: resolveWebExecutable(current, dataDir),
        desktop: resolveCuaDriver(current, dataDir),
        webVersion: CHROME_DEVTOOLS_MCP_VERSION,
        desktopVersion: installedCuaVersion(dataDir) || CUA_DRIVER_VERSION,
        profile: webProfileState() };
    },
    installCuaRuntime: options => installCua(options),
    rescan: config => {
      const current = config || loadConfig();
      return { web: resolveWebExecutable(current, dataDir),
        desktop: resolveCuaDriver(current, dataDir),
        webVersion: CHROME_DEVTOOLS_MCP_VERSION,
        desktopVersion: installedCuaVersion(dataDir) || CUA_DRIVER_VERSION,
        profile: webProfileState(),
        managedDesktop: managedCuaExecutable(dataDir),
        installUrl: CUA_DRIVER_INSTALL_URL,
        releasesUrl: CUA_DRIVER_RELEASES_URL };
    },
    desktopInstall: { url: CUA_DRIVER_INSTALL_URL, releases: CUA_DRIVER_RELEASES_URL, version: CUA_DRIVER_VERSION },
    toolNames,
  };
  sanitizeAuditFile(auditFile);
  sanitizeAuditFile(auditFile + '.1');
  return instance;
}

module.exports = { createComputerUse, installCuaRuntime, remoteView };

module.exports.__test = { cuaDriverCandidates, resolveCuaDriver, installedWebExecutable,
  managedCuaExecutable, installedCuaVersion, npmCliPath, nodeScriptCommand, chromeExecutableCandidates, findChromeExecutable,
  sanitizeSessionCookies, readSessionCookies, writeSessionCookies, readProfileCookieState,
  persistProfileCookies, launchChromeWebBrowser, verifyWebRuntimeInstall };
