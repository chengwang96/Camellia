'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { removeTree } = require('./test-fs.cjs');
const { createComputerUse } = require('../src/engines/computer-use');
const computerUseModule = require('../src/engines/computer-use');
const { tools: computerUseTools } = require('../src/engines/computer-use-tools');
const { validateTool } = require('../src/engines/goal-tools');

function fixtureClient({ kind = 'web', errors = [], minimized = false, multiPage = false,
  echo = false, errorText = 'background_unavailable', structuredSecret = '',
  screenshotData = 'iVBORw0KGgo=', navigateAway = false, secureUpgrade = false } = {}) {
  const calls = [];
  let pageUrl = '';
  let pendingAction = null;
  const uploaded = [];
  const windowState = { minimized };
  const client = {
    calls,
    uploaded,
    closed: false,
    serverVersion: kind === 'web' ? '1.16.0' : '',
    get pending() { return pendingAction; },
    setMinimized(value) { windowState.minimized = value; },
    beginAction() {
      let release, reject;
      const promise = new Promise((resolve, fail) => { release = resolve; reject = fail; });
      promise.catch(() => {});
      pendingAction = { promise, reject, released: false,
        release() { this.released = true; release(); } };
      return pendingAction;
    },
    async start() { return this; },
    async close() {
      this.closed = true;
      if (pendingAction) { pendingAction.reject(new Error('Fixture stopped')); pendingAction = null; }
    },
    async listTools() {
      return { tools: kind === 'desktop'
        ? [{ name: 'get_window_state' }, { name: 'click' }, { name: 'type_text' }]
        : ['new_page', 'select_page', 'list_pages', 'take_snapshot', 'take_screenshot', 'click', 'fill', 'type_text', 'press_key']
          .map(name => ({ name })) };
    },
    async callTool(name, args) {
      calls.push([name, args]);
      if (name === 'click' && pendingAction) await pendingAction.promise;
      if (errors.length && errors[0] === name) {
        errors.shift();
        return { isError: true, content: [{ type: 'text', text: errorText }] };
      }
      if (name === 'new_page') {
        // Model a search page that redirects to a captcha origin after it
        // loads. The start flow observes that new origin before it marks the
        // task running, so its confirmation must share the approval budget.
        pageUrl = navigateAway ? 'https://challenge.test/verify'
          : secureUpgrade ? String(args.url).replace(/^http:\/\//i, 'https://') : args.url;
      }
      if (name === 'navigate_page') { pageUrl = args.url; }
      if (name === 'upload_file') {
        for (const file of args.filePaths || []) uploaded.push(fs.readFileSync(file, 'utf8'));
        return result({ text: 'uploaded' });
      }
      if (name === 'type_text' && echo)
        return result({ text: 'Typed ' + args.text, secret: args.text });
      if (name === 'fill' && echo)
        return result({ text: 'Filled ' + args.value, secret: args.value });
      if (name === 'click' && structuredSecret)
        return { isError: false, content: [{ type: 'text', text: '' }],
          structuredContent: { secret: structuredSecret } };
  if (name === 'list_pages') {
    const pages = multiPage
      ? [{ pageId: 1, url: pageUrl, title: 'Fixture' },
        { pageId: 2, url: pageUrl + '#second', title: 'Second fixture' }]
      : [{ pageId: 1, url: pageUrl, title: 'Fixture' }];
    const lines = pages.map((page, index) => (index + 1) + ': ' + page.title + ' (' + page.url + ')'
      + (index === 0 ? ' [selected]' : '')).join('\n');
    return { ...result({ pages }), content: [{ type: 'text', text: '## Pages\n' + lines }] };
  }
      if (name === 'take_snapshot') return result({ text: 'button [Submit] uid=submit1' });
      if (name === 'take_screenshot') {
        if (args.filePath) {
          fs.writeFileSync(args.filePath, Buffer.from(screenshotData, 'base64'));
          return result({ text: "Took a screenshot of the current page's viewport.\nSaved screenshot to " + args.filePath });
        }
        return { ...result({ text: 'screenshot' }),
          content: [...result({ text: 'x' }).content,
            { type: 'image', mimeType: 'image/png', data: screenshotData }] };
      }
      if (name === 'get_window_state') {
        return { ...result({ text: kind === 'desktop' ? 'window tree' : 'screenshot' }),
          content: [...result({ text: 'x' }).content,
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }] };
      }
      if (name === 'list_windows') return result({ windows: [{ pid: 42, window_id: 7, title: 'Fixture app',
        ...(windowState.minimized ? { minimized: true, is_on_screen: false } : {}) }] });
      if (name === 'get_window_state') return result({ text: 'tree', ...(args.include_screenshot ? {} : {}) });
      return result({ text: name + ' ok' });
    },
  };
  return client;
}

function result(structured) {
  return { isError: false, content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
}

function fakeWebBrowserFactory(browsers) {
  return options => {
    fs.mkdirSync(options.profileDir, { recursive: true });
    const browser = {
      port: 9300 + browsers.length,
      options,
      saved: 0,
      closed: 0,
      async saveSessionCookies() { this.saved += 1; return 0; },
      async close({ force = false } = {}) { this.closed += 1; this.closedForce = force; },
    };
    browsers.push(browser);
    return browser;
  };
}

function fakeChromeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    if (child.exitCode !== null) return false;
    child.exitCode = 0;
    child.emit('exit', 0);
    return true;
  };
  return child;
}

function build(t, { kind = 'web', errors = [], minimized = false, multiPage = false,
  echo = false, errorText = 'background_unavailable', structuredSecret = '',
  screenshotData = 'iVBORw0KGgo=', requireApproval = false, omitApproval = false,
  navigateAway = false, secureUpgrade = false, approvalTimeoutMs = undefined } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-computer-use-'));
  t.after(() => removeTree(root));
  const clients = [];
  const events = [];
  const mcpOptions = [];
  const browsers = [];
  const computer = createComputerUse({
    dataDir: root,
    approvalTimeoutMs,
    loadConfig: () => ({ computerUse: { enabled: true,
      ...(omitApproval ? {} : { requireApproval }),
      cuaDriver: 'cua-driver', chromeDevToolsMcp: 'chrome-devtools-mcp' } }),
    onEvent: event => events.push(event),
    findChrome: () => '/fake/Google Chrome/chrome.exe',
    spawnProcess: () => { throw new Error('Unexpected login window launch'); },
    createWebBrowser: fakeWebBrowserFactory(browsers),
    createMcpProcess: options => {
      mcpOptions.push(options);
      const client = fixtureClient({ kind, errors, minimized, multiPage, echo, errorText, structuredSecret,
        screenshotData, navigateAway, secureUpgrade });
      clients.push(client);
      return client;
    },
  });
  t.after(() => computer.close());
  const active = {
    c: { id: 'session-fixture' }, engine: 'codex', facade: { gen: 3 }, goalRunToken: 'run-token',
  };
  return { root, computer, active, clients, events, mcpOptions, browsers };
}

function buildProfile(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-computer-use-profile-'));
  t.after(() => removeTree(root));
  const clients = [];
  const launches = [];
  const browsers = [];
  const cdps = [];
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: options.enabled !== false, requireApproval: false,
      cuaDriver: 'cua-driver', chromeDevToolsMcp: 'chrome-devtools-mcp' } }),
    createMcpProcess: () => {
      const client = fixtureClient({ kind: 'web' });
      clients.push(client);
      return client;
    },
    createWebBrowser: fakeWebBrowserFactory(browsers),
    findChrome: options.findChrome || (() => '/fake/Google Chrome/chrome.exe'),
    connectDevTools: async () => {
      const child = launches.at(-1)?.child;
      const cdp = {
        cookies: [],
        applied: [],
        closed: false,
        cookieReads: 0,
        async send(method, params = {}) {
          if (method === 'Storage.getCookies') { cdp.cookieReads += 1; return { cookies: cdp.cookies }; }
          if (method === 'Storage.setCookies') {
            cdp.applied.push(params);
            for (const cookie of params.cookies || []) cdp.cookies.push({ ...cookie, session: true, expires: -1 });
            return {};
          }
          if (method === 'Browser.close') { child?.kill(); return {}; }
          return {};
        },
        close() { cdp.closed = true; },
      };
      cdps.push(cdp);
      return cdp;
    },
    spawnProcess: (file, args, spawnOptions) => {
      const child = fakeChromeChild(4242 + launches.length);
      launches.push({ file, args, spawnOptions, child });
      const profileArg = args.find(arg => String(arg).startsWith('--user-data-dir='));
      if (profileArg) {
        const directory = profileArg.slice('--user-data-dir='.length);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), '9333\n/devtools/browser/fixture\n');
      }
      return child;
    },
  });
  t.after(() => computer.close());
  const active = { c: { id: 'profile-fixture' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'run-token' };
  return { root, computer, clients, launches, browsers, cdps, active };
}

function buildWithApproval(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-computer-use-approval-'));
  t.after(() => removeTree(root));
  const clients = [];
  const events = [];
  const browsers = [];
  const computer = createComputerUse({
    dataDir: root,
    approvalTimeoutMs: options.approvalTimeoutMs ?? 5000,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: true,
      cuaDriver: 'cua-driver', chromeDevToolsMcp: 'chrome-devtools-mcp' } }),
    onEvent: event => events.push(event),
    createWebBrowser: fakeWebBrowserFactory(browsers),
    createMcpProcess: () => {
      const client = fixtureClient({ kind: 'web' });
      clients.push(client);
      return client;
    },
  });
  t.after(() => computer.close());
  const active = { c: { id: 'approval-fixture' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'run-token' };
  return { root, computer, active, clients, events };
}

async function waitForStatus(computer, sessionId, status, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (computer.view(sessionId)?.status === status) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for computer-use status ' + status);
}

async function waitForConfirmation(computer, sessionId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const confirmation = computer.view(sessionId)?.confirmation;
    if (confirmation) return confirmation;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for computer-use confirmation');
}

function startArgs(target = { kind: 'web', url: 'https://example.com/app' }, run_token = 'run-token') {
  return { run_token, target, title: 'Fixture task', goal: 'Submit the fixture form' };
}

test('web computer use starts an isolated page, observes, and returns a task-scoped preview', async t => {
  const { computer, active, clients, events } = build(t);
  const started = await computer.start(active, startArgs());
  assert.equal(started.ok, true);
  assert.equal(started.task.kind, 'web');
  assert.equal(started.task.status, 'running');
  assert.equal(clients[0].calls[0][0], 'new_page');
  assert.equal(clients[0].calls[0][1].background, true);
  assert.equal(clients[0].calls[0][1].timeout, 60000,
    'the initial page must pass an explicit navigation budget instead of the upstream 10 s default');
  const observed = await computer.observe(active, { task_id: started.task_id, query: 'Submit' });
  assert.equal(observed.ok, true);
  assert.equal(observed.observation.pageId, 1);
  assert.match(observed.observation.snapshot, /Submit/);
  assert.deepEqual(clients[0].calls.find(([name]) => name === 'take_snapshot')[1], { pageId: 1 },
    'web snapshots must not forward unsupported query/max_elements keys');
  assert.equal(observed.preview, undefined);
  const firstNames = clients[0].calls.map(([name]) => name);
  const selected = clients[0].calls[firstNames.lastIndexOf('select_page')];
  assert.ok(firstNames.lastIndexOf('select_page') < firstNames.lastIndexOf('take_screenshot'));
  assert.deepEqual(selected[1], { pageId: 1, bringToFront: true });
  assert.equal(events.some(event => event.type === 'conversation:computer-use'), true);
  const finished = await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Form submitted' });
  assert.equal(finished.status, 'completed');
  assert.equal(clients[0].calls.some(([name]) => name === 'close'), false);
});

test('a high-resolution screenshot above the old inline limit stays in the tool result', async t => {
  const screenshotData = Buffer.alloc(3 * 1024 * 1024, 0x61).toString('base64');
  assert.ok(screenshotData.length > 1_400_000, 'fixture must exceed the former base64 cap');
  const { computer, active } = build(t, { screenshotData });
  const started = await computer.start(active, startArgs());
  const shot = await computer.act(active, { task_id: started.task_id, action: 'screenshot' });
  assert.equal(shot.result.ok, true);
  assert.equal(shot.images.length, 1);
  assert.equal(shot.images[0].mimeType, 'image/jpeg');
  assert.equal(shot.images[0].data, screenshotData);
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Large screenshot captured' });
});

test('published task revisions carry strictly increasing timestamps', async t => {
  const { computer, active, events } = build(t);
  const started = await computer.start(active, startArgs());
  await computer.observe(active, { task_id: started.task_id });
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Done' });
  const revisions = events.filter(event => event.type === 'conversation:computer-use')
    .map(event => Number(event.task.updatedAt));
  assert.ok(revisions.length >= 3);
  for (let index = 1; index < revisions.length; index++) {
    assert.ok(revisions[index] > revisions[index - 1],
      'publish must produce a new revision even when two updates share a millisecond');
  }
});

test('web tasks share Camellia\'s dedicated persistent profile and free it after finishing', async t => {
  const { root, computer, active, mcpOptions, browsers } = build(t);
  const profile = path.join(root, 'computer-use', 'chrome', 'profile');
  const started = await computer.start(active, startArgs());
  assert.equal(started.ok, true);
  assert.equal(browsers[0].options.profileDir, profile);
  const args = mcpOptions[0].args;
  assert.deepEqual(args.slice(args.indexOf('--browserUrl'), args.indexOf('--browserUrl') + 2),
    ['--browserUrl', 'http://127.0.0.1:9300']);
  assert.ok(args.includes('--screenshotFormat=jpeg'));
  assert.ok(args.includes('--screenshotQuality=92'));
  assert.ok(args.includes('--screenshotMaxWidth=2880'));
  assert.ok(args.includes('--screenshotMaxHeight=1800'));
  assert.ok(!args.includes('--headless'));
  assert.ok(!args.some(arg => arg.startsWith('--userDataDir')));
  assert.equal(fs.existsSync(profile), true);
  assert.equal(computer.status().profile.busy, true);
  assert.equal(computer.status().profile.loginOpen, false);
  assert.equal(computer.status().profile.exists, true);
  const finished = await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Done' });
  assert.equal(finished.status, 'completed');
  assert.equal(browsers[0].saved, 1);
  assert.equal(browsers[0].closed, 1);
  assert.equal(browsers[0].closedForce, false);
  assert.equal(computer.status().profile.busy, false);
  assert.equal(computer.status().profile.exists, true);
});

test('a second conversation cannot use the web browser profile while a web task is running', async t => {
  const { computer, active } = build(t);
  const first = await computer.start(active, startArgs());
  const other = { c: { id: 'other-session' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'run-token' };
  await assert.rejects(() => computer.start(other, startArgs()), /Camellia browser profile/);
  await computer.finish(active, { task_id: first.task_id, outcome: 'completed', summary: 'Done' });
  const second = await computer.start(other, startArgs());
  assert.equal(second.ok, true);
  assert.equal(second.task.status, 'running');
  await computer.finish(other, { task_id: second.task_id, outcome: 'completed', summary: 'Done' });
});

test('the website login window uses the persistent profile, excludes web tasks and clears on close', async t => {
  const { root, computer, launches, active } = buildProfile(t);
  await assert.rejects(() => computer.openLoginWindow({ url: 'javascript:alert(1)' }), /http\(s\) URL/);
  const opened = await computer.openLoginWindow({ url: 'https://example.com/login' });
  assert.equal(opened.open, true);
  assert.equal(opened.profile.loginOpen, true);
  assert.equal(opened.profile.busy, true);
  const launch = launches[0];
  assert.equal(launch.file, '/fake/Google Chrome/chrome.exe');
  assert.ok(launch.args.includes('--user-data-dir=' + path.join(root, 'computer-use', 'chrome', 'profile')));
  assert.equal(launch.args.at(-1), 'https://example.com/login');
  assert.equal(launch.spawnOptions.windowsHide, false);
  assert.equal(launch.spawnOptions.stdio, 'ignore');
  await assert.rejects(() => computer.start(active, startArgs()), /login window/);
  await assert.rejects(() => computer.openLoginWindow({ url: 'https://example.com/login' }), /already open/);
  await assert.rejects(() => computer.clearWebProfile(), /login window/);
  launch.child.emit('exit', 0);
  assert.equal(computer.status().profile.loginOpen, false);
  assert.equal(computer.status().profile.exists, true);
  const cleared = await computer.clearWebProfile();
  assert.equal(cleared.profile.exists, false);
  assert.equal(cleared.profile.hasLoginState, false);
  assert.equal(fs.existsSync(path.join(root, 'computer-use', 'chrome')), false);
});

test('the website login window stays closed while a web task owns the profile', async t => {
  const { root, computer, launches, active } = buildProfile(t);
  const started = await computer.start(active, startArgs());
  await assert.rejects(() => computer.openLoginWindow({ url: 'https://example.com/login' }), /running web task/);
  assert.equal(launches.length, 0);
  const finished = await computer.finish(active, { task_id: started.task_id, outcome: 'needs_login',
    summary: 'Sign in to example.com first' });
  assert.equal(finished.status, 'needs_login');
  assert.equal(computer.view(active.c.id).status, 'needs_login');
  assert.equal(computer.status().profile.busy, false);
  const audit = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line));
  assert.equal(audit.at(-1).result, 'needs_login');
  const next = await computer.start(active, startArgs());
  assert.equal(next.ok, true, 'a needs_login task must not block the next task in the conversation');
  assert.equal(computer.status().profile.busy, true);
  await computer.finish(active, { task_id: next.task_id, outcome: 'completed', summary: 'Done' });
  const opened = await computer.openLoginWindow({ url: 'https://example.com/login' });
  assert.equal(opened.profile.loginOpen, true);
});

test('the website login window explains when no Chromium browser is available', async t => {
  const { computer } = buildProfile(t, { findChrome: () => '' });
  await assert.rejects(() => computer.openLoginWindow({ url: 'https://example.com/login' }),
    /Google Chrome or Microsoft Edge was not found/);
});

test('Chrome lookup checks the standard platform locations and falls back to Edge', () => {
  const { chromeExecutableCandidates } = require('../src/engines/computer-use').__test;
  const windows = chromeExecutableCandidates({ platform: 'win32',
    env: { ProgramFiles: 'C:/Program Files', LOCALAPPDATA: 'C:/Local' }, home: 'C:/Home' });
  assert.ok(windows.includes(path.join('C:/Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')));
  assert.ok(windows.includes(path.join('C:/Local', 'Google', 'Chrome', 'Application', 'chrome.exe')));
  const edgeWindows = path.join('C:/Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  assert.ok(windows.includes(edgeWindows));
  assert.ok(windows.indexOf(edgeWindows) > windows.findIndex(file => file.endsWith('chrome.exe')),
    'Chrome is preferred over Edge on Windows');
  const macOS = chromeExecutableCandidates({ platform: 'darwin', env: {}, home: '/Users/fixture' });
  assert.ok(macOS.includes('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  assert.ok(macOS.includes(path.join('/Users/fixture', 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome')));
  const edgeMac = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
  assert.ok(macOS.includes(edgeMac));
  assert.ok(macOS.includes(path.join('/Users/fixture', 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge')));
  assert.ok(macOS.indexOf(edgeMac) > macOS.findIndex(file => file.includes('Google Chrome')));
  const linux = chromeExecutableCandidates({ platform: 'linux', env: {}, home: '/home/fixture' });
  assert.ok(linux.includes('/usr/bin/microsoft-edge'));
});

test('session-only cookies live in a private sidecar and restore without expires', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cookie-sidecar-'));
  t.after(() => removeTree(root));
  const profile = path.join(root, 'profile');
  const { readSessionCookies, writeSessionCookies, sanitizeSessionCookies } = computerUseModule.__test;
  assert.equal(writeSessionCookies(profile, []), 0);
  assert.equal(fs.existsSync(path.join(profile, '.camellia_session_cookies.json')), false);
  const written = writeSessionCookies(profile, [
    { name: 'sid', value: 'v1', domain: 'example.com', path: '/', secure: true, httpOnly: true,
      sameSite: 'Lax', priority: 'Medium', session: true, expires: -1, size: 3 },
    { name: 'style', domain: '.example.com', path: '/', secure: false, httpOnly: false, sameSite: 'Lax', expires: 9999999999 },
    { missing: 'domain' },
  ]);
  assert.equal(written, 2);
  const restored = readSessionCookies(profile);
  assert.deepEqual(restored, [
    { name: 'sid', value: 'v1', domain: 'example.com', path: '/', secure: true, httpOnly: true,
      sameSite: 'Lax', priority: 'Medium' },
    { name: 'style', domain: '.example.com', path: '/', secure: false, httpOnly: false, sameSite: 'Lax' },
  ]);
  assert.ok(restored.every(cookie => !('expires' in cookie) && !('session' in cookie)));
  assert.deepEqual(sanitizeSessionCookies([{ name: 'x', value: '', domain: 'a.test' }]),
    [{ name: 'x', value: '', domain: 'a.test' }]);
  assert.equal(writeSessionCookies(profile, []), 0);
  assert.equal(fs.existsSync(path.join(profile, '.camellia_session_cookies.json')), false);
});

test('the headless browser restores sidecar cookies and saves session cookies before closing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-browser-launch-'));
  t.after(() => removeTree(root));
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const { readSessionCookies, writeSessionCookies, readProfileCookieState, launchChromeWebBrowser } =
    computerUseModule.__test;
  writeSessionCookies(profileDir, [
    { name: 'sid', value: 'v1', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);
  const spawned = [];
  const commands = [];
  const cookies = [];
  const spawnProcess = (file, args, options) => {
    const child = fakeChromeChild(5555);
    spawned.push({ file, args, options, child });
    fs.writeFileSync(path.join(profileDir, 'DevToolsActivePort'), '9333\n/devtools/browser/fixture\n');
    return child;
  };
  const connectDevTools = async endpoint => ({
    endpoint,
    async send(method, params = {}) {
      commands.push([method, params]);
      if (method === 'Storage.getCookies') return { cookies };
      if (method === 'Storage.setCookies') {
        for (const cookie of params.cookies || []) cookies.push({ ...cookie, session: true, expires: -1, size: 4 });
        return {};
      }
      if (method === 'Browser.close') {
        spawned[0].child.exitCode = 0;
        spawned[0].child.emit('exit', 0);
        return {};
      }
      return {};
    },
    close() {},
  });
  const browser = await launchChromeWebBrowser({ profileDir,
    findChrome: () => '/fake/Google Chrome/chrome.exe', spawnProcess, connectDevTools });
  assert.equal(browser.port, 9333);
  assert.ok(spawned[0].args.includes('--headless=new'));
  assert.ok(spawned[0].args.includes('--mute-audio'));
  assert.ok(spawned[0].args.includes('--remote-debugging-port=0'));
  assert.ok(spawned[0].args.includes('--user-data-dir=' + profileDir));
  assert.ok(spawned[0].args.includes('--force-device-scale-factor=2'));
  assert.equal(spawned[0].options.windowsHide, true);
  const restored = commands.find(([method]) => method === 'Storage.setCookies');
  assert.deepEqual(restored[1].cookies, [
    { name: 'sid', value: 'v1', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);
  cookies.push({ name: 'sid2', value: 'v2', domain: 'example.com', path: '/', httpOnly: true, session: true, expires: -1 });
  cookies.push({ name: 'theme', value: 'dark', domain: 'example.com', path: '/', session: false, expires: 9999999999 });
  assert.equal(await browser.saveSessionCookies(), 2);
  assert.deepEqual(readSessionCookies(profileDir).map(cookie => cookie.name).sort(), ['sid', 'sid2']);
  assert.equal(readProfileCookieState(profileDir).hasLoginState, false,
    'anonymous cookies saved by a web task must not look like a saved login');
  assert.deepEqual(readProfileCookieState(profileDir), {
    savedAt: readProfileCookieState(profileDir).savedAt, cookies: 3, sessionCookies: 2,
    hasLoginState: false,
  });
  assert.ok(readProfileCookieState(profileDir).savedAt > 0);
  computerUseModule.__test.persistProfileCookies(profileDir, cookies, { hasLoginState: true });
  await browser.saveSessionCookies();
  assert.equal(readProfileCookieState(profileDir).hasLoginState, true,
    'a later web task must preserve login captured from the login window');
  await browser.close();
  assert.ok(commands.some(([method]) => method === 'Browser.close'));
  assert.equal(spawned[0].child.exitCode, 0);
});

test('the login window snapshots session cookies while it is open', async t => {
  const { root, computer, launches, cdps } = buildProfile(t);
  const profileDir = path.join(root, 'computer-use', 'chrome', 'profile');
  const opened = await computer.openLoginWindow({ url: 'https://example.com/login' });
  assert.equal(opened.profile.loginOpen, true);
  for (let attempt = 0; attempt < 100 && !cdps.length; attempt++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cdps.length, 1);
  for (let attempt = 0; attempt < 100 && !cdps[0].cookieReads; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(cdps[0].cookieReads >= 1);
  assert.equal(cdps[0].closed, false);
  cdps[0].cookies.push({ name: 'sid', value: 'abc', domain: 'example.com', path: '/',
    httpOnly: true, secure: true, sameSite: 'Lax', session: true, expires: -1, size: 3 });
  let saved = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    saved = computerUseModule.__test.readSessionCookies(profileDir);
    if (saved.length) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(saved.map(cookie => cookie.name), ['sid']);
  const profileState = computer.status().profile;
  assert.equal(profileState.cookies, 1);
  assert.equal(profileState.sessionCookies, 1);
  assert.equal(profileState.hasLoginState, true);
  assert.ok(profileState.savedAt > 0);
  launches[0].child.exitCode = 0;
  launches[0].child.emit('exit', 0);
  assert.equal(cdps[0].closed, true);
  assert.equal(computer.status().profile.loginOpen, false);
});

test('opening the login window does not mark unchanged cookies as a saved login', async t => {
  const { root, computer, cdps } = buildProfile(t);
  const profileDir = path.join(root, 'computer-use', 'chrome', 'profile');
  computerUseModule.__test.persistProfileCookies(profileDir, [
    { name: 'pre', value: '1', domain: 'example.com', path: '/', session: true, expires: -1 },
  ], { hasLoginState: false });
  await computer.openLoginWindow({ url: 'https://example.com/login' });
  for (let attempt = 0; attempt < 100 && !cdps.length; attempt++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cdps.length, 1);
  for (let attempt = 0; attempt < 100 && !cdps[0].cookieReads; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(cdps[0].cookieReads >= 1);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(computer.status().profile.hasLoginState, false);
  cdps[0].cookies[0].value = '2';
  for (let attempt = 0; attempt < 100 && !computer.status().profile.hasLoginState; attempt++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(computer.status().profile.hasLoginState, true);
});

test('closing the app saves login-window cookies and closes the visible Chrome process', async t => {
  const { root, computer, launches, cdps } = buildProfile(t);
  await computer.openLoginWindow({ url: 'https://example.com/login' });
  for (let attempt = 0; attempt < 100 && !cdps.length; attempt++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(cdps.length, 1);
  for (let attempt = 0; attempt < 100 && !cdps[0].cookieReads; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(cdps[0].cookieReads >= 1);
  cdps[0].cookies.push({ name: 'sid', value: 'saved-on-exit', domain: 'example.com', path: '/',
    secure: true, httpOnly: true, session: true, expires: -1 });
  await computer.close();
  assert.equal(launches[0].child.exitCode, 0, 'the visible login Chrome was closed');
  assert.equal(cdps[0].closed, true);
  const saved = computerUseModule.__test.readSessionCookies(
    path.join(root, 'computer-use', 'chrome', 'profile'));
  assert.equal(saved.some(cookie => cookie.name === 'sid' && cookie.value === 'saved-on-exit'), true);
});

test('a refused initial page reports the upstream error instead of a generic empty-page failure', async t => {
  const { computer, active, clients } = build(t, { errors: ['new_page'] });
  const started = await computer.start(active, startArgs());
  assert.equal(started.ok, false);
  assert.match(started.error, /page could not be opened.*background_unavailable/);
  assert.equal(clients[0].calls.some(([name]) => name === 'list_pages'), false);
  assert.equal(computer.view('session-fixture').status, 'failed');
});

test('a completed task view keeps its preview and last observation', async t => {
  const { computer, active } = build(t);
  const started = await computer.start(active, startArgs());
  await computer.observe(active, { task_id: started.task_id });
  const finished = await computer.finish(active, { task_id: started.task_id,
    outcome: 'completed', summary: 'Preview retained' });
  assert.equal(finished.status, 'completed');
  const view = computer.view('session-fixture');
  assert.equal(view.status, 'completed');
  assert.ok(view.preview?.data, 'the completed card lost its preview');
  assert.equal(view.lastObservation?.title, 'Fixture');
});

test('web actions target the observed page and preserve a refusal without foreground escalation', async t => {
  const { computer, active, clients } = build(t, { errors: ['click'] });
  const started = await computer.start(active, startArgs());
  await computer.observe(active, { task_id: started.task_id });
  const clicked = await computer.act(active, { task_id: started.task_id, action: 'click', uid: 'submit1' });
  assert.equal(clicked.result.ok, false);
  assert.match(clicked.result.text, /background_unavailable/);
  assert.deepEqual(clients[0].calls.find(([name]) => name === 'click')[1],
    { pageId: 1, uid: 'submit1' });
  assert.equal(clients[0].calls.some(([name, args]) => name === 'click' && args.delivery_mode), false);
  const shot = await computer.act(active, { task_id: started.task_id, action: 'screenshot' });
  assert.equal(shot.images.length, 1);
  const names = clients[0].calls.map(([name]) => name);
  assert.ok(names.lastIndexOf('select_page') < names.lastIndexOf('take_screenshot'));
  assert.deepEqual(clients[0].calls[names.lastIndexOf('select_page')][1], { pageId: 1, bringToFront: true });
});

test('web tasks can inspect and act on an explicit second tab', async t => {
  const { computer, active, clients } = build(t, { multiPage: true });
  const started = await computer.start(active, startArgs());
  const observed = await computer.observe(active, {
    task_id: started.task_id, page_id: 2, screenshot: false,
  });
  assert.equal(observed.observation.pageId, 2);
  assert.equal(observed.observation.pages.length, 2);
  assert.equal(observed.observation.pages[1].title, 'Second fixture');
  assert.deepEqual(clients[0].calls.find(([name, args]) =>
    name === 'select_page' && args.pageId === 2)[1], { pageId: 2, bringToFront: true });
  await computer.act(active, { task_id: started.task_id, page_id: 2, action: 'click', uid: 'submit1' });
  assert.deepEqual(clients[0].calls.find(([name]) => name === 'click')[1], { pageId: 2, uid: 'submit1' });
  const shot = await computer.act(active, { task_id: started.task_id, page_id: 2, action: 'screenshot' });
  assert.equal(shot.images.length, 1);
  const names = clients[0].calls.map(([name]) => name);
  const screenshotCall = names.lastIndexOf('take_screenshot');
  const selectionCall = names.lastIndexOf('select_page');
  assert.ok(selectionCall < screenshotCall, 'the second tab is selected again before its screenshot');
  assert.deepEqual(clients[0].calls[selectionCall][1], { pageId: 2, bringToFront: true });
  const screenshotArgs = clients[0].calls[screenshotCall][1];
  assert.deepEqual({ ...screenshotArgs, filePath: null }, { pageId: 2, fullPage: false, filePath: null });
  assert.equal(typeof screenshotArgs.filePath, 'string');
  assert.equal(fs.existsSync(screenshotArgs.filePath), false, 'temporary screenshot is removed');
});

test('web tasks silence the page at start and again before every action', async t => {
  const { computer, active, clients } = build(t, { multiPage: true });
  const started = await computer.start(active, startArgs());
  const names = clients[0].calls.map(([name]) => name);
  assert.ok(names.includes('evaluate_script'), 'the page-level mute guard must run on start');
  const startMute = clients[0].calls.find(([name]) => name === 'evaluate_script');
  assert.equal(startMute[1].pageId, 1);
  assert.equal(startMute[1].format, 'script');
  assert.match(startMute[1].function, /HTMLMediaElement/);
  await computer.observe(active, { task_id: started.task_id, page_id: 2, screenshot: false });
  await computer.act(active, { task_id: started.task_id, page_id: 2, action: 'click', uid: 'submit1' });
  const actionNames = clients[0].calls.map(([name]) => name);
  const actionMute = clients[0].calls.findLast(([name, args]) =>
    name === 'evaluate_script' && args.pageId === 2);
  assert.ok(actionMute, 'the second tab is silenced before the click');
  assert.ok(actionNames.lastIndexOf('evaluate_script') < actionNames.lastIndexOf('click'));
});

test('approval events expose the real web or desktop target', async t => {
  const { computer, active, events } = buildWithApproval(t);
  const webStart = computer.start(active, startArgs());
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  const webApproval = events.find(event => event.type === 'conversation:computer-use' && event.status === 'approval');
  assert.deepEqual(webApproval.task.target, { kind: 'web', url: 'https://example.com/app', surface: 'background' });
  assert.equal(webApproval.task.title, 'Fixture task');
  await computer.deny('approval-fixture', webApproval.task.task_id);
  await webStart;

  const desktopStart = computer.start(active, startArgs({ kind: 'desktop', app: 'Notepad', pid: 42, window_id: 7 }));
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  const desktopApproval = events.filter(event => event.type === 'conversation:computer-use'
    && event.status === 'approval').at(-1);
  assert.deepEqual(desktopApproval.task.target, { kind: 'desktop', app: 'Notepad', pid: 42, window_id: 7 });
  await computer.deny('approval-fixture', desktopApproval.task.task_id);
  await desktopStart;
});

test('web navigation to another origin requires explicit confirmation', async t => {
  const { computer, active, clients } = build(t);
  const started = await computer.start(active, startArgs());
  const sameOrigin = await computer.act(active, { task_id: started.task_id, action: 'navigate',
    url: 'https://example.com/other' });
  assert.equal(sameOrigin.result.ok, true);
  assert.equal(clients[0].calls.find(([name]) => name === 'navigate_page')[1].timeout, 60000,
    'an in-task navigation must pass an explicit navigation budget');

  const navigating = computer.act(active, { task_id: started.task_id, action: 'navigate',
    url: 'https://other.test/path' });
  const pending = await waitForConfirmation(computer, 'session-fixture');
  assert.equal(pending.kind, 'origin');
  assert.equal(pending.origin, 'https://other.test');
  assert.equal(pending.url, 'https://other.test/path');
  assert.equal(clients[0].calls.some(([name, args]) => name === 'navigate_page' && args.url === pending.url), false);
  const confirmed = await computer.confirm('session-fixture', started.task_id, pending.id, true);
  assert.equal(confirmed.ok, true);
  const navigated = await navigating;
  assert.equal(navigated.result.ok, true);
  assert.equal(clients[0].calls.some(([name, args]) => name === 'navigate_page' && args.url === 'https://other.test/path'), true);

  const blocked = computer.act(active, { task_id: started.task_id, action: 'navigate',
    url: 'https://blocked.test/' });
  const denied = await waitForConfirmation(computer, 'session-fixture');
  assert.equal(denied.origin, 'https://blocked.test');
  const decision = await computer.confirm('session-fixture', started.task_id, denied.id, false);
  assert.equal(decision.ok, true);
  await assert.rejects(() => blocked, /denied/);
  assert.equal(clients[0].calls.some(([name, args]) => name === 'navigate_page' && args.url === 'https://blocked.test/'), false);
  const audit = computer.history('session-fixture', 50);
  assert.equal(audit.some(entry => entry.action === 'confirm-origin' && entry.result === 'approved'), true);
  assert.equal(audit.some(entry => entry.action === 'confirm-origin' && entry.result === 'denied'), true);
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Origin checks complete' });
});

test('an automatic http to https upgrade stays on the approved site without a prompt', async t => {
  const { computer, active, clients } = build(t, { secureUpgrade: true });
  const started = await computer.start(active, {
    ...startArgs({ kind: 'web', url: 'http://site.test/page' }),
  });
  assert.equal(started.ok, true);
  assert.equal(computer.view('session-fixture').confirmation, null);
  const audited = computer.history('session-fixture', 20);
  assert.equal(audited.some(entry => entry.action === 'confirm-origin'), false,
    'the transport upgrade must not be presented as a new website');
  const navigated = await computer.act(active, { task_id: started.task_id, action: 'navigate',
    url: 'https://site.test/next' });
  assert.equal(navigated.result.ok, true);
  assert.equal(clients[0].calls.some(([name, args]) => name === 'navigate_page'
    && args.url === 'https://site.test/next'), true);
});

test('a website allowed for the conversation skips later prompts for that site only', async t => {
  const { computer, active, clients } = build(t);
  const started = await computer.start(active, startArgs());
  const navigating = computer.act(active, { task_id: started.task_id, action: 'navigate',
    url: 'https://other.test/path' });
  const pending = await waitForConfirmation(computer, 'session-fixture');
  const confirmed = await computer.confirm('session-fixture', started.task_id, pending.id, true, 'session');
  assert.equal(confirmed.ok, true);
  await navigating;
  const audit = computer.history('session-fixture', 20);
  assert.equal(audit.some(entry => entry.action === 'confirm-origin' && entry.result === 'approved_session'), true);
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Done' });

  const next = await computer.start(active, startArgs());
  const allowed = await computer.act(active, { task_id: next.task_id, action: 'navigate',
    url: 'https://other.test/second' });
  assert.equal(allowed.result.ok, true);
  assert.equal(computer.view('session-fixture').confirmation, null,
    'the same site must not prompt again in this conversation');
  const stillGated = computer.act(active, { task_id: next.task_id, action: 'navigate',
    url: 'https://third.test/page' });
  const unknown = await waitForConfirmation(computer, 'session-fixture');
  assert.equal(unknown.origin, 'https://third.test');
  await computer.confirm('session-fixture', next.task_id, unknown.id, false);
  await assert.rejects(() => stillGated, /denied/);
  assert.equal(clients[0].calls.some(([name, args]) => name === 'navigate_page'
    && args.url === 'https://third.test/page'), false);
  await computer.finish(active, { task_id: next.task_id, outcome: 'completed', summary: 'Done' });
});

test('file upload confirmations cannot be allowed for the conversation', async t => {
  const { root, computer, active } = build(t);
  const started = await computer.start(active, startArgs());
  const source = path.join(root, 'upload.txt');
  fs.writeFileSync(source, 'payload');
  const uploading = computer.act(active, { task_id: started.task_id, action: 'upload',
    uid: 'file1', file_paths: [source] });
  const pending = await waitForConfirmation(computer, 'session-fixture');
  assert.equal(pending.kind, 'upload');
  const refused = await computer.confirm('session-fixture', started.task_id, pending.id, true, 'session');
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Only website access/);
  await computer.confirm('session-fixture', started.task_id, pending.id, false);
  await assert.rejects(() => uploading, /denied/);
  await computer.finish(active, { task_id: started.task_id, outcome: 'cancelled', summary: 'Not needed' });
});

test('an unanswered website confirmation during start times out and closes the upstream', async t => {
  const { computer, active, clients } = build(t, { navigateAway: true, approvalTimeoutMs: 80 });
  const starting = computer.start(active, startArgs());
  const started = await starting;
  assert.equal(started.ok, false);
  assert.equal(started.task.status, 'failed');
  assert.match(started.error, /timed out/);
  assert.equal(clients[0].closed, true, 'the upstream must be released after the timeout');
  assert.equal(computer.status().profile.busy, false);
  const audit = computer.history('session-fixture', 20);
  assert.equal(audit.some(entry => entry.action === 'confirm-origin' && entry.result === 'timed_out'), true);
  assert.equal(audit.some(entry => entry.action === 'finish' && entry.result === 'failed'), false);
});

test('finish cancels a pending website confirmation instead of waiting for the response', async t => {
  const { computer, active, clients } = build(t);
  const started = await computer.start(active, startArgs());
  const navigating = computer.act(active, { task_id: started.task_id, action: 'navigate',
    url: 'https://other.test/path' });
  navigating.catch(() => {});
  const pending = await waitForConfirmation(computer, 'session-fixture');
  const finished = await computer.finish(active, { task_id: started.task_id, outcome: 'completed',
    summary: 'Finished while the confirmation was open' });
  // Finish cancels the gate and closes cleanly; only the waiting action is
  // refused, with no navigation delivered to the upstream.
  assert.equal(finished.ok, true);
  assert.equal(finished.status, 'completed');
  await assert.rejects(() => navigating, /finished before the action was confirmed/);
  assert.equal(clients[0].calls.some(([name, args]) => name === 'navigate_page' && args.url === pending.url), false);
  assert.equal(clients[0].closed, true);
  const audit = computer.history('session-fixture', 20);
  // Cancelling a prompt on finish must not claim the user approved or denied
  // it; the finish and stop rows carry the terminal outcome instead.
  assert.equal(audit.some(entry => entry.action === 'confirm-origin'), false);
});

test('web uploads require confirmation and pass only staged copies to the upstream', async t => {
  const { root, computer, active, clients } = build(t);
  const started = await computer.start(active, startArgs());
  const source = path.join(root, 'upload.txt');
  fs.writeFileSync(source, 'approved upload payload');

  const uploading = computer.act(active, { task_id: started.task_id, action: 'upload',
    uid: 'file1', file_paths: [source] });
  const pending = await waitForConfirmation(computer, 'session-fixture');
  assert.equal(pending.kind, 'upload');
  assert.deepEqual(pending.filePaths, [source]);
  assert.equal(pending.url, 'https://example.com/app');
  assert.equal(clients[0].uploaded.length, 0);
  const confirmed = await computer.confirm('session-fixture', started.task_id, pending.id, true);
  assert.equal(confirmed.ok, true);
  const result = await uploading;
  assert.equal(result.result.ok, true);
  assert.deepEqual(clients[0].uploaded, ['approved upload payload']);
  const uploadCall = clients[0].calls.find(([name]) => name === 'upload_file')[1];
  assert.equal(path.basename(uploadCall.filePaths[0]), 'upload.txt');
  assert.notEqual(uploadCall.filePaths[0], source);
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.existsSync(path.dirname(path.dirname(uploadCall.filePaths[0]))), false, 'staging folder is deleted');

  const deniedUpload = computer.act(active, { task_id: started.task_id, action: 'upload',
    uid: 'file1', file_paths: [source] });
  const denied = await waitForConfirmation(computer, 'session-fixture');
  await computer.confirm('session-fixture', started.task_id, denied.id, false);
  await assert.rejects(() => deniedUpload, /denied/);
  assert.equal(clients[0].uploaded.length, 1);
  const audit = computer.history('session-fixture', 50);
  assert.equal(audit.some(entry => entry.action === 'confirm-upload' && entry.result === 'approved'), true);
  assert.equal(audit.some(entry => entry.action === 'confirm-upload' && entry.result === 'denied'), true);
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Uploads checked' });
});

test('desktop start does not launch a tool that would take the foreground', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-desktop-args-'));
  t.after(() => removeTree(root));
  const launched = [];
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: 'cua-driver' } }),
    createMcpProcess: options => {
      launched.push(options);
      return fixtureClient({ kind: 'desktop' });
    },
  });
  t.after(() => computer.close());
  const active = { c: { id: 'desktop-args' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const started = await computer.start(active, { run_token: 'token', goal: 'Inspect',
    target: { kind: 'desktop', pid: 42, window_id: 7 } });
  assert.equal(started.ok, true);
  assert.deepEqual(launched[0].args, ['mcp']);
  assert.equal(launched[0].env.CUA_DRIVER_PERMISSION_MODE, 'standard');
});

test('desktop computer use rejects a minimized target instead of exposing title-bar controls', async t => {
  const { computer, active } = build(t, { kind: 'desktop', minimized: true });
  const started = await computer.start(active, {
    run_token: 'run-token', target: { kind: 'desktop', pid: 42 },
    title: 'Minimized fixture', goal: 'Read the minimized window',
  });
  assert.equal(started.ok, false);
  assert.match(started.error, /minimized/i);
});

test('desktop actions refuse a window that becomes minimized after the task started', async t => {
  const { computer, active, clients } = build(t, { kind: 'desktop' });
  const started = await computer.start(active, {
    run_token: 'run-token', target: { kind: 'desktop', pid: 42, window_id: 7 }, goal: 'Update the fixture',
  });
  assert.equal(started.ok, true);
  await computer.observe(active, { task_id: started.task_id, screenshot: false });
  clients[0].setMinimized(true);
  await assert.rejects(() => computer.act(active, { task_id: started.task_id, action: 'set_value',
    element_token: 's1:2', value: 'must not land' }), /minimized/i);
  assert.equal(clients[0].calls.some(([name]) => name === 'set_value'), false,
    'a minimized target must not receive input');
  clients[0].setMinimized(false);
  const restored = await computer.act(active, { task_id: started.task_id, action: 'set_value',
    element_token: 's1:2', value: 'lands after restore' });
  assert.equal(restored.result.ok, true);
});

test('desktop computer use observes a bound window and rejects foreground delivery', async t => {
  const { computer, active, clients } = build(t, { kind: 'desktop' });
  const started = await computer.start(active, {
    run_token: 'run-token', target: { kind: 'desktop', app: 'Notepad', pid: 42, window_id: 7 }, goal: 'Type a note',
  });
  assert.equal(started.ok, true);
  assert.ok(clients[0].calls.findIndex(([name]) => name === 'list_windows')
    < clients[0].calls.findIndex(([name]) => name === 'get_window_state'));
  assert.equal(clients[0].calls.find(([name]) => name === 'get_window_state')[1].pid, 42);
  const typed = await computer.act(active, { task_id: started.task_id, action: 'type', text: 'Hello' });
  assert.equal(typed.result.ok, true);
  assert.equal(clients[0].calls.at(-1)[0], 'type_text');
  assert.equal(clients[0].calls.at(-1)[1].delivery_mode, undefined);
});

test('desktop set_value and menu actions stay on the exact bound window', async t => {
  const { computer, active, clients } = build(t, { kind: 'desktop' });
  const started = await computer.start(active, {
    run_token: 'run-token', target: { kind: 'desktop', pid: 42, window_id: 7 }, goal: 'Edit the fixture',
  });
  assert.equal(started.ok, true);
  const set = await computer.act(active, { task_id: started.task_id, action: 'set_value',
    element_token: 's1:2', value: 'Updated' });
  assert.equal(set.result.ok, true);
  assert.deepEqual(clients[0].calls.at(-1), ['set_value', { pid: 42, window_id: 7,
    element_token: 's1:2', value: 'Updated' }]);
  const menu = await computer.act(active, { task_id: started.task_id, action: 'invoke_menu',
    menu_path: ['File', 'Export'] });
  assert.equal(menu.result.ok, true);
  assert.deepEqual(clients[0].calls.at(-1), ['invoke_menu', { pid: 42, window_id: 7,
    path: ['File', 'Export'] }]);
  await assert.rejects(() => computer.start(active, {
    run_token: 'run-token', target: { kind: 'desktop', pid: 42, window_id: 7 }, goal: 'Duplicate',
  }), /already has an active computer-use task/);
});

test('a task is bound to its turn and conversation', async t => {
  const { computer, active } = build(t);
  const started = await computer.start(active, startArgs());
  await assert.rejects(() => computer.observe({ ...active, facade: { gen: 4 } }, { task_id: started.task_id }),
    /does not belong to the current turn/);
  await assert.rejects(() => computer.observe({ ...active, c: { id: 'other' } }, { task_id: started.task_id }),
    /does not belong to the current turn/);
});

test('web runtime npm resolution accepts explicit, env, and POSIX bundled layouts', t => {
  const { npmCliPath } = require('../src/engines/computer-use').__test;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-npm-lookup-'));
  t.after(() => removeTree(root));
  const node = path.join(root, 'runtime', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '');
  assert.equal(npmCliPath(node, '', {}), '', 'a standalone node override may have no npm beside it');
  const bundledNpm = path.join(root, 'app', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(bundledNpm), { recursive: true });
  fs.writeFileSync(bundledNpm, '');
  assert.equal(npmCliPath(node, bundledNpm, {}), bundledNpm, 'an explicit app npm locator wins');
  const envNpm = path.join(root, 'env-npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(envNpm), { recursive: true });
  fs.writeFileSync(envNpm, '');
  assert.equal(npmCliPath(node, '', { npm_execpath: envNpm }), envNpm);
  assert.equal(npmCliPath('', '', { npm_execpath: envNpm }), envNpm,
    'an environment npm locator works without a Node path');
  assert.equal(npmCliPath('', '', {}), '', 'no Node path and no locator resolves no npm');
  const official = path.join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  fs.mkdirSync(path.dirname(official), { recursive: true });
  fs.writeFileSync(official, '');
  assert.equal(npmCliPath(node, '', {}), official, 'official Node tarballs keep npm under ../lib');
});

test('web runtime installation is pinned to 1.16.0 and resolves the installed bin', async t => {
  const computer = createComputerUse({
    dataDir: path.join(os.tmpdir(), 'camellia-install-fixture'),
    loadConfig: () => ({ computerUse: { enabled: true } }),
    createMcpProcess: () => { throw new Error('not used'); },
  });
  t.after(() => computer.close());
  assert.equal(computer.status().webVersion, '1.16.0');
  assert.equal(typeof computer.installWebRuntime, 'function');
});

test('web runtime installation reports a missing Node.js runtime clearly', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-web-node-missing-'));
  t.after(() => removeTree(root));
  const computer = createComputerUse({ dataDir: root, node: () => '',
    loadConfig: () => ({ computerUse: { enabled: true } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => computer.close());
  await assert.rejects(() => computer.installWebRuntime(), /Node\.js was not found for the Chrome DevTools MCP runtime/);
  assert.equal(fs.existsSync(path.join(root, 'computer-use')), false, 'nothing is staged without a runtime');
});

test('web runtime entry runs through the host Node.js runtime', t => {
  const { nodeScriptCommand } = require('../src/engines/computer-use').__test;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-node-script-'));
  t.after(() => removeTree(root));
  const script = path.join(root, 'node_modules', 'chrome-devtools-mcp', 'out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const shimDir = path.join(root, 'node_modules', '.bin');
  fs.mkdirSync(shimDir, { recursive: true });
  const resolved = process.platform === 'win32' ? script : fs.realpathSync(script);
  if (process.platform === 'win32') {
    const shim = path.join(shimDir, 'chrome-devtools-mcp.cmd');
    fs.writeFileSync(shim, '');
    assert.deepEqual(nodeScriptCommand(shim), { args: [resolved] });
  } else {
    const bin = path.join(shimDir, 'chrome-devtools-mcp');
    fs.symlinkSync(script, bin);
    assert.deepEqual(nodeScriptCommand(bin), { args: [resolved] });
    const direct = path.join(root, 'direct', 'chrome-devtools-mcp.cjs');
    fs.mkdirSync(path.dirname(direct), { recursive: true });
    fs.writeFileSync(direct, '');
    assert.deepEqual(nodeScriptCommand(direct), { args: [fs.realpathSync(direct)] },
      'a configured JavaScript entry runs through Node directly');
  }
  const wrapper = path.join(shimDir, 'wrapped-runtime');
  fs.writeFileSync(wrapper, '');
  assert.equal(nodeScriptCommand(wrapper), null, 'native launchers are not replaced by Node');
  assert.equal(nodeScriptCommand(path.join(shimDir, 'missing')), null);
});

test('web runtime verification enforces the pinned npm integrity', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-web-integrity-'));
  t.after(() => removeTree(root));
  fs.mkdirSync(path.join(root, 'node_modules', 'chrome-devtools-mcp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'chrome-devtools-mcp', 'package.json'),
    JSON.stringify({ name: 'chrome-devtools-mcp', version: '1.16.0' }));
  const pin = require('../integrations/computer-use/pins.json').chromeDevToolsMcp.npmIntegrity;
  const lock = version => ({ lockfileVersion: 3, packages: { 'node_modules/chrome-devtools-mcp': {
    version: '1.16.0', integrity: version,
  } } });
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock('sha512-wrong')));
  assert.throws(() => computerUseModule.__test.verifyWebRuntimeInstall(root), /integrity does not match/);
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock(pin)));
  assert.deepEqual(computerUseModule.__test.verifyWebRuntimeInstall(root),
    { version: '1.16.0', integrity: pin });
});

test('a configured Chrome DevTools shim is accepted as the web runtime', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cmd-shim-'));
  t.after(() => removeTree(root));
  const script = path.join(root, 'node_modules', 'chrome-devtools-mcp', 'out', 'Default', 'gen', 'src', 'bin', 'chrome-devtools-mcp.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const shim = path.join(root, 'node_modules', '.bin', 'chrome-devtools-mcp.cmd');
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  fs.writeFileSync(shim, '');
  const computer = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, chromeDevToolsMcp: shim } }),
    createMcpProcess: () => { throw new Error('must not start in this contract check'); },
  });
  t.after(() => computer.close());
  assert.equal(computer.status().web, shim);
});

test('Cua Driver is discovered in versioned, app, and PATH installs', async t => {
  const { cuaDriverCandidates, resolveCuaDriver } = require('../src/engines/computer-use').__test;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-discovery-'));
  t.after(() => removeTree(root));
  const dataDir = path.join(root, 'data');
  const versioned = path.join(dataDir, 'computer-use', 'cua-driver', '0.73.7');
  fs.mkdirSync(versioned, { recursive: true });
  const binary = path.join(versioned, 'cua-driver.exe');
  fs.writeFileSync(binary, '');
  const candidates = cuaDriverCandidates({ dataDir, home: path.join(root, 'home'),
    localAppData: path.join(root, 'local'), programFiles: path.join(root, 'programs'),
    appData: path.join(root, 'appdata'), platform: 'win32' });
  assert.equal(candidates.includes(binary), true);
  assert.equal(resolveCuaDriver({ computerUse: {} }, dataDir, {
    home: path.join(root, 'home'), localAppData: path.join(root, 'local'),
    programFiles: path.join(root, 'programs'), appData: path.join(root, 'appdata'), platform: 'win32',
  }), binary);

  const macHome = path.join(root, 'mac-home');
  const app = path.join(macHome, 'Applications', 'CuaDriver.app', 'Contents', 'MacOS');
  fs.mkdirSync(app, { recursive: true });
  const macBinary = path.join(app, 'cua-driver');
  fs.writeFileSync(macBinary, '');
  const macCandidates = cuaDriverCandidates({ dataDir, home: macHome, platform: 'darwin' });
  assert.equal(macCandidates.includes(macBinary), true);
  assert.equal(resolveCuaDriver({ computerUse: { cuaDriver: binary } }, dataDir), binary,
    'an explicit override wins over automatic discovery');

  const managedMac = path.join(dataDir, 'computer-use', 'cua-driver', '0.73.7',
    'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver');
  fs.mkdirSync(path.dirname(managedMac), { recursive: true });
  fs.writeFileSync(managedMac, '');
  assert.equal(cuaDriverCandidates({ dataDir, home: macHome, platform: 'darwin' }).includes(managedMac), true);
  assert.equal(resolveCuaDriver({ computerUse: {} }, dataDir, { home: macHome, platform: 'darwin' }), managedMac,
    'the managed macOS app bundle is preferred over other copies');
});

test('the detected Cua install is reported without writing a path preference', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-status-'));
  t.after(() => removeTree(root));
  const binary = path.join(root, 'computer-use', 'cua-driver', '0.73.7',
    ...(process.platform === 'darwin'
      ? ['CuaDriver.app', 'Contents', 'MacOS', 'cua-driver']
      : [process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver']));
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '');
  const computer = createComputerUse({ dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => computer.close());
  const status = computer.rescan({ computerUse: { enabled: true } });
  assert.equal(status.desktop, binary);
  assert.equal(typeof status.installUrl, 'string');
});

test('Cua Driver installs privately from the pinned zip after its checksum matches', {
  skip: process.platform !== 'win32' && 'The Windows zip fixture checks the Windows binary layout',
}, async t => {
  const { installCuaRuntime, __test } = require('../src/engines/computer-use');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-install-'));
  t.after(() => removeTree(root));
  const zip = path.join(root, 'payload.zip');
  fs.writeFileSync(zip, 'fixture');
  const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  const result = await installCuaRuntime({ dataDir: root, platform: 'win32', arch: 'x64',
    connection: { fetch: async () => ({ ok: true, status: 200, headers: new Map([['content-length', '7']]),
      body: [fs.readFileSync(zip)] }) },
    unzip: async (_archive, target) => {
      fs.mkdirSync(path.join(target, 'cua-driver-rs-0.73.7-windows-x86_64'), { recursive: true });
      fs.writeFileSync(path.join(target, 'cua-driver-rs-0.73.7-windows-x86_64', 'cua-driver.exe'), 'exe');
      fs.writeFileSync(path.join(target, 'cua-driver-rs-0.73.7-windows-x86_64', 'sdk.dll'), 'dll');
    }, expectedSha256: digest });
  assert.equal(fs.existsSync(result.executable), true);
  assert.equal(__test.managedCuaExecutable(root), result.executable);
  assert.equal(fs.existsSync(path.join(path.dirname(result.executable), 'sdk.dll')), true);
  const status = { computerUse: {} };
  const { createComputerUse } = require('../src/engines/computer-use');
  const computer = createComputerUse({ dataDir: root, loadConfig: () => status,
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => computer.close());
  assert.equal(computer.status(status).desktop, result.executable);
});

test('Cua Driver refuses a download whose checksum does not match', async t => {
  const { installCuaRuntime } = require('../src/engines/computer-use');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-reject-'));
  t.after(() => removeTree(root));
  await assert.rejects(() => installCuaRuntime({ dataDir: root, platform: 'win32', arch: 'x64',
    connection: { fetch: async () => ({ ok: true, status: 200, headers: new Map(),
      body: [Buffer.from('tampered')] }) }, expectedSha256: '0'.repeat(64) }), /SHA-256/);
  assert.equal(fs.existsSync(path.join(root, 'computer-use', 'cua-driver', '0.73.7', 'cua-driver.exe')), false);
});

function macCuaInstallFixture(root, { codesign = 0, bundleId = 'com.trycua.driver' } = {}) {
  const archive = path.join(root, 'payload.tar.gz');
  fs.writeFileSync(archive, 'fixture');
  const digest = require('node:crypto').createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const commands = [];
  const run = async (file, args) => {
    commands.push([file, args]);
    if (file === '/usr/bin/tar') {
      const target = path.join(args[args.indexOf('-C') + 1], 'cua-driver-rs-0.73.7-darwin-universal');
      const macos = path.join(target, 'CuaDriver.app', 'Contents', 'MacOS');
      fs.mkdirSync(macos, { recursive: true });
      fs.writeFileSync(path.join(macos, 'cua-driver'), 'bin');
      fs.writeFileSync(path.join(target, 'CuaDriver.app', 'Contents', 'Info.plist'), 'plist');
    } else if (file === '/usr/bin/ditto') {
      fs.cpSync(args[0], args[1], { recursive: true });
    } else if (file === '/usr/bin/codesign') {
      return { code: codesign, stdout: '', stderr: codesign ? 'invalid signature' : '' };
    } else if (file === '/usr/bin/plutil') {
      return { code: 0, stdout: bundleId + '\n', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const connection = { fetch: async () => ({ ok: true, status: 200, headers: new Map(),
    body: [fs.readFileSync(archive)] }) };
  return { commands, digest, run, connection };
}

test('Cua Driver installs the signed macOS app bundle from the pinned tarball', async t => {
  const { installCuaRuntime, __test } = require('../src/engines/computer-use');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-mac-install-'));
  t.after(() => removeTree(root));
  const stale = path.join(root, 'computer-use', 'cua-driver', '0.72.0', 'CuaDriver.app');
  fs.mkdirSync(stale, { recursive: true });
  const { commands, digest, run, connection } = macCuaInstallFixture(root);
  const result = await installCuaRuntime({ dataDir: root, platform: 'darwin', arch: 'arm64',
    expectedSha256: digest, run, connection });
  const expected = path.join(root, 'computer-use', 'cua-driver', '0.73.7',
    'CuaDriver.app', 'Contents', 'MacOS', 'cua-driver');
  assert.equal(result.executable, expected);
  assert.equal(result.alreadyInstalled, false);
  assert.equal(fs.existsSync(expected), true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(expected).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(stale), false, 'older managed macOS bundles are pruned');
  assert.equal(__test.managedCuaExecutable(root, 'darwin'), expected);
  const candidates = __test.cuaDriverCandidates({ dataDir: root, home: path.join(root, 'home'), platform: 'darwin' });
  assert.equal(candidates.includes(expected), true);
  const record = JSON.parse(fs.readFileSync(path.join(root, 'computer-use', 'cua-driver', 'install.json'), 'utf8'));
  assert.equal(record.version, '0.73.7');
  assert.equal(record.bundleId, 'com.trycua.driver');
  const installedApp = path.join(root, 'computer-use', 'cua-driver', '0.73.7', 'CuaDriver.app');
  const verify = commands.find(([file, args]) => file === '/usr/bin/codesign' && args[0] === '--verify');
  assert.deepEqual(verify[1].slice(0, 3), ['--verify', '--deep', '--strict']);
  assert.equal(path.basename(verify[1][3]), 'CuaDriver.app');
  assert.equal(path.dirname(verify[1][3]).startsWith(path.join(root, 'computer-use', 'cua-driver', '.install-')), true);
  const register = commands.find(([file, args]) => file.endsWith('/lsregister') && args[0] === '-f');
  assert.deepEqual(register[1], ['-f', installedApp]);
  const unregister = commands.find(([file, args]) => file.endsWith('/lsregister') && args[0] === '-u');
  assert.deepEqual(unregister[1], ['-u', stale], 'pruned bundles leave LaunchServices');

  const again = await installCuaRuntime({ dataDir: root, platform: 'darwin', arch: 'arm64',
    expectedSha256: digest, run, connection: { fetch: async () => { throw new Error('must not download again'); } } });
  assert.equal(again.alreadyInstalled, true);
  assert.equal(again.executable, expected);
  assert.equal(again.version, '0.73.7');
});

test('macOS Cua Driver install refuses an unverified or misidentified app bundle', async t => {
  const { installCuaRuntime } = require('../src/engines/computer-use');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-mac-reject-'));
  t.after(() => removeTree(root));
  const dir = path.join(root, 'computer-use', 'cua-driver');
  for (const [options, pattern] of [
    [{ codesign: 1 }, /code-signature/],
    [{ bundleId: 'com.example.other' }, /bundle identifier/],
  ]) {
    const { digest, run, connection } = macCuaInstallFixture(root, options);
    await assert.rejects(() => installCuaRuntime({ dataDir: root, platform: 'darwin', arch: 'arm64',
      expectedSha256: digest, run, connection }), pattern);
    assert.equal(fs.existsSync(path.join(dir, '0.73.7')), false);
    assert.equal(fs.existsSync(path.join(dir, 'install.json')), false);
    assert.equal(fs.readdirSync(dir).filter(name => name.startsWith('.install-')).length, 0);
  }
});

test('Cua Driver automatic install reports the supported platforms', async t => {
  const { installCuaRuntime } = require('../src/engines/computer-use');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cua-platform-'));
  t.after(() => removeTree(root));
  await assert.rejects(() => installCuaRuntime({ dataDir: root, platform: 'linux', arch: 'x64' }),
    /Windows x64 and macOS/);
  await assert.rejects(() => installCuaRuntime({ dataDir: root, platform: 'win32', arch: 'arm64' }),
    /Windows x64 and macOS/);
});

test('automatic discovery also finds the managed web runtime without a configured path', async t => {
  const { installedWebExecutable } = require('../src/engines/computer-use').__test;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-web-discovery-'));
  t.after(() => removeTree(root));
  const bin = path.join(root, 'computer-use', 'node_modules', '.bin',
    process.platform === 'win32' ? 'chrome-devtools-mcp.cmd' : 'chrome-devtools-mcp');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  assert.equal(installedWebExecutable(root), bin);
  const computer = createComputerUse({ dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => computer.close());
  assert.equal(computer.status().web, bin);
});

test('stop releases the session and a later action is refused', async t => {
  const { computer, active } = build(t);
  const started = await computer.start(active, startArgs());
  const stopped = await computer.stop('session-fixture', started.task_id);
  assert.equal(stopped.status, 'cancelled');
  await assert.rejects(() => computer.act(active, { task_id: started.task_id, action: 'click', uid: 'submit1' }),
    /not running/);
  const takeover = await computer.takeOver('session-fixture', started.task_id);
  assert.equal(takeover.status, 'cancelled');
});

test('take over records a distinct summary and audit action', async t => {
  const { computer, active } = build(t);
  const started = await computer.start(active, startArgs());
  const taken = await computer.takeOver('session-fixture', started.task_id);
  assert.equal(taken.ok, true);
  assert.equal(taken.takenOver, true);
  assert.equal(taken.status, 'cancelled');
  assert.equal(taken.summary, 'Taken over by the user');
  const history = computer.history('session-fixture', 20);
  assert.equal(history.some(entry => entry.action === 'take-over' && entry.result === 'stopping'), true);
  assert.equal(history.some(entry => entry.action === 'take-over' && entry.result === 'cancelled'), true);
  assert.equal(history.some(entry => entry.action === 'stop'), false);
});

test('computer use waits for approval and starts only after Allow once', async t => {
  const { computer, active, clients } = buildWithApproval(t);
  const starting = computer.start(active, startArgs());
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  assert.equal(clients.length, 0, 'no upstream is launched before approval');
  const approved = await computer.approve('approval-fixture', computer.view('approval-fixture').task_id);
  assert.equal(approved.status, 'awaiting_approval');
  assert.equal(approved.timeline.at(-1).action, 'approval');
  const started = await starting;
  assert.equal(started.ok, true);
  assert.equal(started.task.status, 'running');
  assert.equal(clients.length, 1);
});

test('background computer use starts directly unless confirmation is explicitly enabled', async t => {
  const { computer, active, clients } = build(t, { omitApproval: true });
  const started = await computer.start(active, startArgs());
  assert.equal(started.ok, true);
  assert.equal(started.task.status, 'running');
  assert.equal(clients.length, 1);
  const observed = await computer.observe(active, { task_id: started.task_id, screenshot: false });
  assert.equal(observed.ok, true);
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Direct background task' });
});

test('session approval skips later prompts in the same conversation only', async t => {
  const { computer, active, clients } = buildWithApproval(t);
  const first = computer.start(active, startArgs());
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  const firstTask = computer.view('approval-fixture');
  await computer.approve('approval-fixture', firstTask.task_id, 'session');
  const started = await first;
  assert.equal(started.ok, true);
  assert.equal(started.task.status, 'running');
  assert.equal(computer.history('approval-fixture', 20).find(entry => entry.action === 'approval').result, 'approved_session');
  await computer.stop('approval-fixture', firstTask.task_id);

  const second = await computer.start(active, startArgs());
  assert.equal(second.ok, true);
  assert.equal(second.task.status, 'running');
  assert.equal(clients.length, 2);
  await computer.stop('approval-fixture', second.task_id);

  const otherActive = { ...active, c: { id: 'other-session' } };
  const other = computer.start(otherActive, startArgs());
  await waitForStatus(computer, 'other-session', 'awaiting_approval');
  await computer.stop('other-session', computer.view('other-session').task_id);
  await other;
});

test('denying a pending task never launches its upstream', async t => {
  const { computer, active, clients } = buildWithApproval(t);
  const starting = computer.start(active, startArgs());
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  const denied = await computer.deny('approval-fixture', computer.view('approval-fixture').task_id);
  assert.equal(denied.ok, true);
  assert.equal(denied.status, 'denied');
  assert.equal(denied.summary, 'Denied by the user');
  const result = await starting;
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(result.denied, true);
  assert.equal(result.task.status, 'denied');
  assert.equal(clients.length, 0, 'denial must not start the upstream');
  const approvals = computer.history('approval-fixture', 20).filter(entry => entry.action === 'approval');
  assert.equal(approvals.length, 1, 'a denial is recorded once');
  assert.equal(approvals[0].result, 'denied');
});

test('approval times out safely and leaves no upstream behind', async t => {
  const { computer, active, clients } = buildWithApproval(t, { approvalTimeoutMs: 80 });
  const starting = computer.start(active, startArgs());
  const result = await starting;
  assert.equal(result.ok, false);
  assert.equal(result.task.status, 'denied');
  assert.match(result.task.summary, /timed out/i);
  assert.equal(clients.length, 0);
  const approvals = computer.history('approval-fixture', 20).filter(entry => entry.action === 'approval');
  assert.equal(approvals.length, 1, 'an approval timeout is recorded once');
  assert.equal(approvals[0].result, 'timed_out');
});

test('legacy duplicate approval rows are collapsed when history is read', async t => {
  const { computer, root } = buildWithApproval(t);
  const audit = path.join(root, 'computer-use', 'audit.jsonl');
  fs.mkdirSync(path.dirname(audit), { recursive: true });
  const at = Date.now();
  const base = { sessionId: 'approval-fixture', engine: 'codex', kind: 'web', action: 'approval', taskId: 'legacy-task' };
  fs.writeFileSync(audit, [
    JSON.stringify({ ...base, at, result: 'timed_out' }),
    JSON.stringify({ ...base, at: at + 1, result: 'denied' }),
  ].join('\n') + '\n');
  const approvals = computer.history('approval-fixture', 20).filter(entry => entry.action === 'approval');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].result, 'timed_out');
});

test('stopping a task while approval is pending launches no upstream', async t => {
  const { computer, active, clients } = buildWithApproval(t);
  const starting = computer.start(active, startArgs());
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  const stopped = await computer.stop('approval-fixture', computer.view('approval-fixture').task_id);
  assert.equal(stopped.status, 'denied');
  const result = await starting;
  assert.equal(result.stopped, true);
  assert.equal(result.denied, true);
  assert.equal(clients.length, 0);
});

test('a restart does not resurrect a pending approval but keeps its audit trail', async t => {
  const { root, computer, active } = buildWithApproval(t);
  const starting = computer.start(active, startArgs());
  await waitForStatus(computer, 'approval-fixture', 'awaiting_approval');
  const task = computer.view('approval-fixture');
  await computer.close();
  const result = await starting;
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(computer.view('approval-fixture'), null);

  const reopened = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: true } }),
    createMcpProcess: () => { throw new Error('a restart must not launch the upstream'); },
  });
  t.after(() => reopened.close());
  assert.equal(reopened.view('approval-fixture'), null);
  const history = reopened.history('approval-fixture', 20);
  assert.equal(history.some(entry => entry.taskId === task.task_id
    && entry.action === 'start' && entry.result === 'awaiting_approval'), true);
  assert.equal(history.some(entry => entry.action === 'approval' && entry.result === 'approved_session'), false);
});

test('computer-use actions are recorded as metadata in the persistent audit log', async t => {
  const { computer, active, root } = build(t);
  const started = await computer.start(active, startArgs());
  await computer.observe(active, { task_id: started.task_id });
  await computer.act(active, { task_id: started.task_id, action: 'click', uid: 'submit1' });
  const entries = computer.history('session-fixture', 20);
  assert.equal(entries.every(entry => entry.sessionId === 'session-fixture'), true);
  assert.equal(entries.some(entry => entry.action === 'click' && entry.tool === 'click' && entry.ok === true), true);
  const raw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
  assert.equal(raw.includes('"uid"'), false, 'audit must not store action arguments');
  assert.equal(raw.includes('iVBORw0KGgo='), false, 'audit must not store screenshot payloads');
  const reopened = createComputerUse({ dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => reopened.close());
  const persisted = reopened.history('session-fixture', 20);
  assert.equal(persisted.some(entry => entry.action === 'click' && entry.ok === true), true);
  assert.equal(reopened.history('another-session', 20).length, 0);
  assert.equal(reopened.history('session-fixture', 1).length, 1);
  const audit = path.join(root, 'computer-use', 'audit.jsonl');
  fs.appendFileSync(audit, ('x'.repeat(1024) + '\n').repeat(2500));
  const tail = reopened.history('session-fixture', 20);
  assert.equal(tail.length, 0, 'a bounded tail read only sees the appended non-JSON rows');
});

test('persistent audit stores status tokens instead of echoed inputs, errors or structured results', async t => {
  const typedSecret = 'typed-secret-9a7f6c';
  const fillSecret = 'fill-secret-4b2e1d';
  const selectorSecret = 'selector-secret-8d3c2a was not found';
  const structuredSecret = 'structured-secret-1f0e9d';
  const { computer, active, root } = build(t, { errors: ['click'], echo: true, errorText: selectorSecret,
    structuredSecret });
  const started = await computer.start(active, startArgs());
  await computer.observe(active, { task_id: started.task_id, screenshot: false });
  const typed = await computer.act(active, { task_id: started.task_id, action: 'type', text: typedSecret });
  assert.equal(typed.result.ok, true);
  const filled = await computer.act(active, { task_id: started.task_id, action: 'fill',
    uid: 'name1', value: fillSecret });
  assert.equal(filled.result.ok, true);
  const refused = await computer.act(active, { task_id: started.task_id, action: 'click', uid: 'missing' });
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.text, /selector-secret/);
  const structured = await computer.act(active, { task_id: started.task_id, action: 'click', uid: 'submit1' });
  assert.equal(structured.result.ok, true);
  assert.match(JSON.stringify(structured.result.structured), /structured-secret/);
  const shot = await computer.act(active, { task_id: started.task_id, action: 'screenshot' });
  assert.equal(shot.images.length, 1);
  await computer.finish(active, { task_id: started.task_id, outcome: 'completed',
    summary: 'Audit privacy fixture completed' });

  const raw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
  for (const secret of [typedSecret, fillSecret, selectorSecret, structuredSecret,
    'Fixture', 'example.com', 'iVBORw0KGgo=', 'data:image', '"uid"']) {
    assert.equal(raw.includes(secret), false, 'audit leaked ' + secret);
  }
  const allowed = new Set(['starting', 'awaiting_approval', 'opened', 'running', 'completed',
    'cancelled', 'denied', 'failed', 'stopping', 'approved', 'approved_session', 'timed_out',
    'observed', 'captured', 'ok', 'refused', 'recorded']);
  const rows = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.every(row => allowed.has(row.result)), true);
  assert.equal(rows.every(row => !Object.hasOwn(row, 'error')), true);
  assert.equal(rows.some(row => row.action === 'type' && row.result === 'ok'), true);
  assert.equal(rows.some(row => row.action === 'fill' && row.result === 'ok'), true);
  assert.equal(rows.some(row => row.action === 'click' && row.ok === false
    && row.result === 'refused'), true);
  assert.equal(rows.some(row => row.action === 'screenshot' && row.result === 'captured'), true);

  const reopened = createComputerUse({ dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => reopened.close());
  const persistedRaw = JSON.stringify(reopened.history('session-fixture', 50));
  for (const secret of [typedSecret, fillSecret, selectorSecret, structuredSecret])
    assert.equal(persistedRaw.includes(secret), false, 'persisted history leaked ' + secret);
});

test('legacy audit rows are scrubbed at startup and again when read', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-legacy-audit-'));
  t.after(() => removeTree(root));
  const audit = path.join(root, 'computer-use', 'audit.jsonl');
  fs.mkdirSync(path.dirname(audit), { recursive: true });
  const typedSecret = 'legacy-typed-secret-3e2d1c';
  const titleSecret = 'legacy-title-secret-5b6a7f';
  const errorSecret = 'legacy-error-secret-9d8e7a';
  fs.writeFileSync(audit, [
    JSON.stringify({ at: 1, taskId: 'legacy-1', sessionId: 'session-fixture',
      engine: 'codex', kind: 'web', action: 'type', tool: 'type_text', ok: true,
      result: 'Typed ' + typedSecret }),
    JSON.stringify({ at: 2, taskId: 'legacy-1', sessionId: 'session-fixture',
      engine: 'codex', kind: 'web', action: 'observe', result: titleSecret }),
    JSON.stringify({ at: 3, taskId: 'legacy-1', sessionId: 'session-fixture',
      engine: 'codex', kind: 'web', action: 'stop', result: 'failed', error: errorSecret }),
    'not json',
  ].join('\n') + '\n');
  const computer = createComputerUse({ dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => computer.close());
  const migrated = fs.readFileSync(audit, 'utf8');
  for (const secret of [typedSecret, titleSecret, errorSecret])
    assert.equal(migrated.includes(secret), false, 'startup migration leaked ' + secret);
  const rows = migrated.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 3);
  assert.equal(rows[0].result, 'ok');
  assert.equal(rows[1].result, 'observed');
  assert.equal(rows[2].result, 'failed');
  assert.equal(rows.every(row => !Object.hasOwn(row, 'error')), true);

  const lateSecret = 'late-unsafe-secret-7c1b2a';
  fs.appendFileSync(audit, JSON.stringify({ at: 4, taskId: 'legacy-2',
    sessionId: 'session-fixture', engine: 'codex', kind: 'web', action: 'click',
    tool: 'click', ok: true, result: lateSecret }) + '\n');
  const history = computer.history('session-fixture', 20);
  assert.equal(JSON.stringify(history).includes(lateSecret), false, 'read-time history leaked text');
  assert.equal(history.find(entry => entry.taskId === 'legacy-2').result, 'ok');

  const reopened = createComputerUse({ dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false } }),
    createMcpProcess: () => { throw new Error('not used'); } });
  t.after(() => reopened.close());
  assert.equal(fs.readFileSync(audit, 'utf8').includes(lateSecret), false,
    'the next startup did not scrub the late row');
});

test('stop aborts an in-flight action and never reports it as a successful late click', async t => {
  const { computer, active, clients } = build(t);
  const started = await computer.start(active, startArgs());
  await computer.observe(active, { task_id: started.task_id });
  const slow = clients[0].beginAction();
  const acting = computer.act(active, { task_id: started.task_id, action: 'click', uid: 'submit1' });
  const rejected = assert.rejects(acting, /stopped during the action/);
  const stopped = await computer.stop('session-fixture', started.task_id);
  assert.equal(stopped.status, 'cancelled');
  await rejected;
  assert.equal(clients[0].pending, null);
  assert.equal(slow.released, false);
});

test('an upstream that cannot be terminated is reported as failed, not cancelled', async t => {
  const { computer, active, clients, root } = build(t);
  const started = await computer.start(active, startArgs());
  clients[0].close = async () => { throw new Error('upstream is still alive'); };
  const failed = await computer.stop('session-fixture', started.task_id);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /still alive/);
  assert.equal(computer.view('session-fixture').status, 'failed');
  await assert.rejects(() => computer.start(active, startArgs()), /already has an active computer-use task/);
  const takeover = await computer.takeOver('session-fixture', started.task_id);
  assert.equal(takeover.ok, false);
  assert.match(takeover.error, /still alive/);
  const auditRaw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
  assert.equal(auditRaw.includes('still alive'), false, 'the stop error must not enter the audit');
  const rows = auditRaw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.some(row => row.action === 'stop' && row.result === 'failed'), true);
  assert.equal(rows.every(row => !Object.hasOwn(row, 'error')), true);
});

test('finish reports a close failure and keeps the task retryable', async t => {
  const { computer, active, clients, root } = build(t);
  const started = await computer.start(active, startArgs());
  let attempts = 0;
  clients[0].close = async () => {
    attempts++;
    if (attempts === 1) throw new Error('upstream is still alive');
  };
  const finished = await computer.finish(active, { task_id: started.task_id, outcome: 'completed',
    summary: 'Form submitted' });
  assert.equal(finished.ok, false);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /still alive/);
  assert.equal(computer.view('session-fixture').status, 'failed');
  const auditRaw = fs.readFileSync(path.join(root, 'computer-use', 'audit.jsonl'), 'utf8');
  assert.equal(auditRaw.includes('still alive'), false, 'the finish error must not enter the audit');
  assert.equal(auditRaw.trim().split('\n').map(line => JSON.parse(line))
    .some(row => row.action === 'finish' && row.result === 'failed'), true);
  const stopped = await computer.stop('session-fixture', started.task_id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(attempts, 2);
});

test('finish does not report completion when Stop wins while resources are closing', async t => {
  const { computer, active, clients, events } = build(t);
  const started = await computer.start(active, startArgs());
  let releaseClose;
  const closeGate = new Promise(resolve => { releaseClose = resolve; });
  let closeCalls = 0;
  clients[0].close = async () => {
    closeCalls += 1;
    if (closeCalls === 1) await closeGate;
  };
  const finishing = computer.finish(active, { task_id: started.task_id, outcome: 'completed', summary: 'Done' });
  for (let attempt = 0; attempt < 100 && closeCalls < 1; attempt++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(closeCalls, 1);
  const stopped = await computer.stop('session-fixture', started.task_id);
  assert.equal(stopped.status, 'cancelled');
  releaseClose();
  const finished = await finishing;
  assert.equal(finished.ok, false);
  assert.match(finished.error, /stopped before it finished/);
  assert.equal(events.some(event => event.type === 'conversation:computer-use'
    && event.status === 'finished' && event.task?.status === 'completed'), false);
});

test('conversation stop records why the task ended', async t => {
  const { computer, active } = build(t);
  const started = await computer.start(active, startArgs());
  const stopped = await computer.stop('session-fixture', started.task_id, 'conversation');
  assert.equal(stopped.summary, 'Stopped with the conversation');
  await assert.rejects(() => computer.finish(active, { task_id: started.task_id, outcome: 'completed',
    summary: 'late completion' }), /already finished/);
});

test('a stopped startup cannot later attach a running upstream', async t => {
  const { computer, active } = build(t);
  let releaseStart;
  const startedGate = new Promise(resolve => { releaseStart = resolve; });
  const clients = [];
  const gated = createComputerUse({
    dataDir: require('node:os').tmpdir(),
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: 'cua-driver' } }),
    createMcpProcess: () => {
      const client = fixtureClient({ kind: 'desktop' });
      const start = client.start.bind(client);
      client.start = async () => { await startedGate; return start(); };
      clients.push(client);
      return client;
    },
  });
  t.after(() => gated.close());
  const starting = gated.start(active, startArgs({ kind: 'desktop', pid: 42 }));
  const view = gated.view('session-fixture');
  const stopping = gated.stop('session-fixture', view.task_id);
  releaseStart();
  const stopped = await stopping;
  assert.equal(stopped.status, 'cancelled');
  const result = await starting;
  assert.equal(result.ok, false);
  assert.equal(result.stopped, true);
  assert.equal(gated.view('session-fixture'), null);
  assert.equal(clients[0].calls.some(([name]) => name === 'new_page'), false);
});

test('initialization failure closes a client that was attached before start', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-cu-init-fail-'));
  t.after(() => removeTree(root));
  let closed = 0;
  const client = fixtureClient({ kind: 'desktop' });
  client.start = async () => { throw new Error('initialize failed'); };
  client.close = async () => { closed++; };
  const gated = createComputerUse({
    dataDir: root,
    loadConfig: () => ({ computerUse: { enabled: true, requireApproval: false, cuaDriver: 'cua-driver' } }),
    createMcpProcess: () => client,
  });
  t.after(() => gated.close());
  const active = { c: { id: 'init-fail' }, engine: 'codex', facade: { gen: 1 }, goalRunToken: 'token' };
  const result = await gated.start(active, startArgs({ kind: 'desktop', pid: 42 }));
  assert.equal(result.ok, false);
  assert.equal(result.task.status, 'failed');
  assert.equal(closed, 1);
  assert.equal(gated.view('init-fail').status, 'failed');
});

test('the start schema validates the nested target and rejects unknown keys', () => {
  assert.doesNotThrow(() => validateTool('camellia_computer_use_start', startArgs(), computerUseTools));
  assert.throws(() => validateTool('camellia_computer_use_start', {
    ...startArgs(), target: { kind: 'web', url: 'https://example.com', extra: true },
  }, computerUseTools), /Unexpected argument: target.extra/);
  assert.throws(() => validateTool('camellia_computer_use_start', {
    ...startArgs(), target: { kind: 'shell' },
  }, computerUseTools), /Invalid argument: target.kind/);
  assert.throws(() => validateTool('camellia_computer_use_act', {
    run_token: 'run-token', task_id: 'task', action: 'scroll',
  }, computerUseTools), /Invalid argument: action/);
  assert.throws(() => validateTool('camellia_computer_use_start', {
    ...startArgs(), target: { kind: 'web', url: 'javascript:alert(1)' },
  }, computerUseTools), /Invalid argument: target.url/);
  assert.doesNotThrow(() => validateTool('camellia_computer_use_finish', {
    run_token: 'run-token', task_id: 'task', outcome: 'needs_login', summary: 'Sign in to the site',
  }, computerUseTools));
  assert.throws(() => validateTool('camellia_computer_use_finish', {
    run_token: 'run-token', task_id: 'task', outcome: 'skipped', summary: 'x',
  }, computerUseTools), /Invalid argument: outcome/);
});
