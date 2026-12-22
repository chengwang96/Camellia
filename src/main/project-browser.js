'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createProjectPageDriver, normalizeProjectUrl, isLoopbackUrl, cleanText } = require('./project-browser-debugger');
const { createAnnotationStore } = require('./project-browser-annotations');
const { discoverLocalProjects, startWorkspaceProject, restartLocalProject, stopLocalProject } = require('./project-discovery');

function finiteBounds(value) {
  if (!value || typeof value !== 'object') return null;
  const result = {};
  for (const key of ['x', 'y', 'width', 'height']) {
    const number = Number(value[key]);
    if (!Number.isFinite(number)) return null;
    result[key] = Math.round(number);
  }
  if (result.width < 1 || result.height < 1) return null;
  return result;
}

function createProjectBrowser({
  app, WebContentsView, session, shell, ipcMain, getWindow,
  dataDir = app.getPath('userData'), log = () => {}, onEvent = () => {},
  driverFactory = createProjectPageDriver, annotations = null, offscreen = false,
  conversationContext = null, discoverProjects = discoverLocalProjects, discoveryIntervalMs = 15000,
  projectStarter = startWorkspaceProject, projectRestarter = restartLocalProject, projectStopper = stopLocalProject,
}) {
  const root = path.join(dataDir, 'project-browser');
  const tabsFile = path.join(root, 'tabs.json');
  const store = annotations || createAnnotationStore({ dataDir });
  const tabs = new Map();
  const agents = new Map();
  const discoveries = new Map();
  const launches = new Map();
  const stops = new Set();
  const stoppedProjects = new Map();
  const activeBySession = new Map();
  let visibleSessionId = null;
  let bounds = null;
  let nextPageId = 1;
  let disposed = false;
  const handlers = [];

  try {
    const saved = JSON.parse(fs.readFileSync(tabsFile, 'utf8'));
    for (const row of saved.tabs || []) {
      const pageId = Number(row.pageId);
      const sessionId = cleanText(row.sessionId, 128);
      const kind = row.kind === 'browser' ? 'browser' : 'project';
      let url = '';
      try { url = normalizeProjectUrl(row.url); } catch { continue; }
      if (!Number.isInteger(pageId) || pageId < 1 || !sessionId || (kind === 'project' && !isLoopbackUrl(url))) continue;
      tabs.set(pageId, {
        pageId, sessionId, workspaceId: cleanText(row.workspaceId, 128) || null, kind,
        url, title: cleanText(row.title, 500), view: null, driver: null,
        loading: false, error: '', viewport: row.viewport && Number(row.viewport.width) && Number(row.viewport.height)
          ? { width: Number(row.viewport.width), height: Number(row.viewport.height) } : null,
      });
      activeBySession.set(sessionId, pageId);
      nextPageId = Math.max(nextPageId, pageId + 1);
    }
  } catch {}

  function windowForUse() {
    const window = getWindow?.();
    return window && !window.isDestroyed() ? window : null;
  }

  function persist() {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const rows = [...tabs.values()].map(tab => ({
      pageId: tab.pageId, sessionId: tab.sessionId, workspaceId: tab.workspaceId,
      kind: tab.kind, url: tab.url, title: tab.title, viewport: tab.viewport,
    }));
    const temporary = tabsFile + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ version: 2, tabs: rows }), { mode: 0o600 });
    fs.renameSync(temporary, tabsFile);
  }

  function publicState(sessionId = visibleSessionId) {
    const owned = [...tabs.values()].filter(tab => tab.sessionId === sessionId);
    const activePageId = activeBySession.get(sessionId) || owned[0]?.pageId || null;
    const agent = agents.get(sessionId);
    const discovery = discoveries.get(sessionId) || { candidates: [], scanning: false, lastRunAt: 0, error: '' };
    return {
      ok: true,
      visible: visibleSessionId === sessionId,
      sessionId: sessionId || null,
      activePageId,
      agentControlled: Boolean(agent?.active),
      agentPageId: agent?.active ? agent.pageId : null,
      tabs: owned.map(tab => ({
        pageId: tab.pageId, kind: tab.kind, url: tab.url, title: tab.title || tab.url,
        loading: tab.loading, error: tab.error,
        canGoBack: Boolean(tab.view && !tab.view.webContents.isDestroyed() && tab.view.webContents.navigationHistory.canGoBack()),
        canGoForward: Boolean(tab.view && !tab.view.webContents.isDestroyed() && tab.view.webContents.navigationHistory.canGoForward()),
        viewport: tab.viewport,
      })),
      annotations: sessionId ? store.list(sessionId) : [],
      discovery: {
        ...discovery,
        candidates: (discovery.candidates || []).map(candidate => {
          const publicCandidate = { ...candidate };
          delete publicCandidate.restartFile;
          delete publicCandidate.restartArgs;
          delete publicCandidate.restartCwd;
          return publicCandidate;
        }),
      },
    };
  }

  function projectIdentity(candidate) {
    const root = candidate.startCwd || candidate.restartCwd || candidate.projectRoot;
    if (root) {
      const resolved = path.resolve(root);
      return 'root:' + (process.platform === 'win32' ? resolved.toLowerCase() : resolved);
    }
    return candidate.url ? 'url:' + candidate.url : '';
  }

  function rememberStoppedProject(sessionId, candidate) {
    const identity = projectIdentity(candidate);
    if (!identity) return;
    if (!stoppedProjects.has(sessionId)) stoppedProjects.set(sessionId, new Map());
    stoppedProjects.get(sessionId).set(identity, {
      ...candidate,
      id: 'remembered:' + createHash('sha256').update(sessionId + ':' + identity).digest('hex').slice(0, 16),
      runtimeState: 'stopped', remembered: true, pid: null, processName: '', status: 0,
      startError: '', stopError: '',
    });
  }

  function applyStoppedProjects(sessionId, candidates) {
    const history = stoppedProjects.get(sessionId);
    if (!history) return;
    for (const candidate of candidates) {
      if (candidate.runtimeState === 'running') history.delete(projectIdentity(candidate));
    }
    for (const [identity, candidate] of history) {
      if (!candidates.some(item => projectIdentity(item) === identity)) candidates.push({ ...candidate });
    }
    candidates.sort((a, b) => (b.score || 0) - (a.score || 0) || (a.port || 0) - (b.port || 0));
  }

  function applyLaunchState(sessionId, candidates) {
    for (const [key, launch] of launches) {
      if (launch.sessionId !== sessionId) continue;
      if (Date.now() - launch.startedAt > 60000) { launches.delete(key); continue; }
      const running = candidates.find(candidate => candidate.runtimeState === 'running'
        && (candidate.projectRoot === launch.root || candidate.restartCwd === launch.root || candidate.pid === launch.pid));
      if (running) { launches.delete(key); continue; }
      const stopped = candidates.find(candidate => candidate.runtimeState === 'stopped'
        && (candidate.startCwd === launch.root || candidate.restartCwd === launch.root));
      if (stopped) { stopped.runtimeState = 'starting'; stopped.pid = launch.pid; }
    }
  }

  async function discoveryContext(sessionId) {
    const context = await conversationContext(sessionId);
    return {
      ...context,
      selfPids: [process.pid],
      selfProcessName: path.basename(process.execPath),
      selfExecutablePath: process.execPath,
      selfAppRoot: app.getAppPath?.() || '',
    };
  }

  async function refreshDiscovery(sessionId, force = false) {
    const previous = discoveries.get(sessionId);
    if (!conversationContext) return previous?.candidates || [];
    if (!force && previous && Date.now() - previous.lastRunAt < 10000) return previous.candidates;
    const ticket = (previous?.ticket || 0) + 1;
    discoveries.set(sessionId, {
      ...(previous || {}), ticket, scanning: true, error: '',
      candidates: previous?.candidates || [], lastRunAt: previous?.lastRunAt || 0,
    });
    emit(sessionId);
    try {
      const candidates = await discoverProjects({ context: await discoveryContext(sessionId) });
      applyStoppedProjects(sessionId, candidates);
      applyLaunchState(sessionId, candidates);
      for (const candidate of candidates) {
        if (stops.has(sessionId + ':' + candidate.id)) candidate.runtimeState = 'stopping';
      }
      if (discoveries.get(sessionId)?.ticket !== ticket) return previous?.candidates || [];
      discoveries.set(sessionId, { ticket, candidates, scanning: false, lastRunAt: Date.now(), error: '' });
      emit(sessionId);
      return candidates;
    } catch (error) {
      if (discoveries.get(sessionId)?.ticket !== ticket) return previous?.candidates || [];
      discoveries.set(sessionId, {
        ticket, candidates: previous?.candidates || [], scanning: false, lastRunAt: Date.now(), error: cleanText(error.message, 500),
      });
      emit(sessionId);
      return previous?.candidates || [];
    }
  }

  function emit(sessionId = visibleSessionId) {
    if (disposed || !sessionId) return;
    const window = windowForUse();
    const state = publicState(sessionId);
    window?.webContents.send('dsh:project-browser-state', state);
    onEvent({ type: 'project-browser', sessionId, state });
  }

  function tabFor(sessionId, pageId = null) {
    const selected = Number(pageId) || activeBySession.get(sessionId);
    const tab = tabs.get(selected);
    if (!tab || tab.sessionId !== sessionId) throw new Error('Project preview tab was not found in this conversation');
    return tab;
  }

  function attachView(tab) {
    if (tab.view && !tab.view.webContents.isDestroyed()) return tab.view;
    const window = windowForUse();
    if (!window) throw new Error('The conversation window is unavailable');
    const partition = tab.kind === 'browser' ? 'persist:camellia-browser'
      : 'persist:camellia-project-' + createHash('sha256').update(tab.workspaceId || tab.sessionId).digest('hex').slice(0, 24);
    const view = new WebContentsView({
      webPreferences: {
        partition,
        preload: path.join(__dirname, 'project-browser-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        offscreen,
        backgroundThrottling: false,
      },
    });
    tab.view = view;
    const contents = view.webContents;
    view.setVisible(false);
    window.contentView.addChildView(view);
    contents.setWindowOpenHandler(({ url }) => {
      try {
        const normalized = normalizeProjectUrl(url);
        if (tab.kind === 'browser' || isLoopbackUrl(normalized)) {
          open({ sessionId: tab.sessionId, workspaceId: tab.workspaceId, url: normalized, kind: tab.kind,
            newTab: tab.kind === 'browser', makeVisible: visibleSessionId === tab.sessionId });
        }
      } catch (error) { tab.error = error.message; emit(tab.sessionId); }
      return { action: 'deny' };
    });
    const navigationGuard = (event, url) => {
      try {
        const normalized = normalizeProjectUrl(url);
        if (tab.kind === 'browser' || isLoopbackUrl(normalized)) return;
      } catch {}
      event.preventDefault();
      tab.error = tab.kind === 'browser' ? 'This browser accepts HTTP(S) URLs.'
        : 'Public project navigation is not enabled in this preview. Open the URL externally instead.';
      emit(tab.sessionId);
    };
    contents.on('will-navigate', navigationGuard);
    contents.on('will-redirect', navigationGuard);
    contents.on('did-start-loading', () => { tab.loading = true; tab.error = ''; emit(tab.sessionId); });
    contents.on('did-stop-loading', () => {
      tab.loading = false;
      tab.url = contents.getURL() || tab.url;
      tab.title = contents.getTitle() || tab.title;
      persist(); emit(tab.sessionId);
    });
    contents.on('did-navigate', (_event, url) => { tab.url = url; persist(); emit(tab.sessionId); });
    contents.on('did-navigate-in-page', (_event, url) => { tab.url = url; persist(); emit(tab.sessionId); });
    contents.on('page-title-updated', (_event, title) => { tab.title = cleanText(title, 500); emit(tab.sessionId); });
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      tab.loading = false;
      tab.error = cleanText(description, 500);
      tab.url = url || tab.url;
      emit(tab.sessionId);
    });
    contents.on('render-process-gone', (_event, details) => {
      tab.loading = false;
      tab.error = 'The project page stopped unexpectedly (' + cleanText(details.reason, 100) + ').';
      emit(tab.sessionId);
    });
    const partitionSession = session.fromPartition(partition);
    partitionSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    partitionSession.setPermissionCheckHandler(() => false);
    if (bounds) setViewBounds(view, bounds);
    void contents.loadURL(tab.url).catch(error => {
      tab.error = error.message;
      tab.loading = false;
      emit(tab.sessionId);
    });
    return view;
  }

  function setViewBounds(view, value) {
    const window = windowForUse();
    if (!window || !view || view.webContents.isDestroyed()) return;
    const zoom = window.webContents.getZoomFactor?.() || 1;
    const content = window.getContentBounds();
    const scaled = {
      x: Math.max(0, Math.min(content.width - 1, Math.round(value.x * zoom))),
      y: Math.max(0, Math.min(content.height - 1, Math.round(value.y * zoom))),
      width: Math.max(2, Math.round(value.width * zoom)),
      height: Math.max(2, Math.round(value.height * zoom)),
    };
    scaled.width = Math.min(scaled.width, Math.max(2, content.width - scaled.x));
    scaled.height = Math.min(scaled.height, Math.max(2, content.height - scaled.y));
    view.setBounds(scaled);
  }

  function syncVisibility() {
    for (const tab of tabs.values()) {
      if (!tab.view || tab.view.webContents.isDestroyed()) continue;
      const visible = visibleSessionId === tab.sessionId && activeBySession.get(tab.sessionId) === tab.pageId;
      tab.view.setVisible(visible);
      // A null rectangle hides the native view while the drawer animates
      // closed; keeping it at the last bounds would leave it above the UI.
      tab.view.setVisible(visible && Boolean(bounds));
      if (visible && bounds) setViewBounds(tab.view, bounds);
    }
  }

  function open({ sessionId, workspaceId = null, url = '', pageId = null, newTab = false, makeVisible = true, kind = null }) {
    if (!sessionId) throw new Error('Choose a conversation before opening a project preview');
    let tab = pageId ? tabFor(sessionId, pageId) : newTab ? null : tabs.get(activeBySession.get(sessionId));
    const tabKind = kind || tab?.kind || 'project';
    if (!['project', 'browser'].includes(tabKind)) throw new Error('Unknown preview tab type');
    if (tab && kind && tab.kind !== tabKind) throw new Error('Preview tab type cannot be changed');
    const normalized = url ? normalizeProjectUrl(url) : '';
    if (tabKind === 'project' && normalized && !isLoopbackUrl(normalized))
      throw new Error('Project preview accepts localhost and 127.0.0.1 URLs');
    if (!tab && normalized) {
      tab = {
        pageId: nextPageId++, sessionId, workspaceId, kind: tabKind, url: normalized, title: normalized,
        view: null, driver: null, loading: false, error: '', viewport: null,
      };
      tabs.set(tab.pageId, tab);
    }
    if (!tab) throw new Error(tabKind === 'browser' ? 'Enter an HTTP(S) URL to open a browser tab' : 'Enter a localhost URL to open a project preview');
    if (workspaceId && !tab.workspaceId) tab.workspaceId = workspaceId;
    if (normalized && tab.url !== normalized) {
      tab.url = normalized;
      if (tab.view && !tab.view.webContents.isDestroyed()) void tab.view.webContents.loadURL(normalized);
    }
    activeBySession.set(sessionId, tab.pageId);
    if (makeVisible) {
      visibleSessionId = sessionId;
      attachView(tab);
      tab.view.setBackgroundColor?.('#ffffff');
    }
    syncVisibility();
    persist(); emit(sessionId);
    void refreshDiscovery(sessionId);
    return { ok: true, state: publicState(sessionId), pageId: tab.pageId, url: tab.url };
  }

  function hide() {
    visibleSessionId = null;
    syncVisibility();
    return { ok: true };
  }

  function driverForTab(tab) {
    if (tab.kind !== 'project') throw new Error('Agent controls and annotations require a project preview tab');
    if (!tab.driver || tab.driver.closed) {
      attachView(tab);
      tab.driver = driverFactory({ contents: tab.view.webContents, pageId: tab.pageId });
    }
    return tab.driver;
  }

  async function waitForTabLoad(tab) {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed() || !contents.isLoading()) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for the project page'));
      }, 60000);
      const cleanup = () => {
        clearTimeout(timer);
        contents.removeListener('did-stop-loading', loaded);
        contents.removeListener('did-fail-load', failed);
      };
      const loaded = () => { cleanup(); resolve(); };
      const failed = (_event, code, description, _url, isMainFrame) => {
        if (!isMainFrame || code === -3) return;
        cleanup();
        reject(new Error(description || 'Project page failed to load (' + code + ')'));
      };
      contents.once('did-stop-loading', loaded);
      contents.once('did-fail-load', failed);
    });
  }

  async function startAgent({ sessionId, workspaceId = null, url = '', pageId = null, runId = 0 }) {
    if (agents.get(sessionId)?.active) throw new Error('Another agent task already controls this project preview');
    if (!url && !pageId && conversationContext) {
      const candidates = await refreshDiscovery(sessionId, true);
      if (candidates[0]) url = candidates[0].url;
    }
    const opened = open({ sessionId, workspaceId, url, pageId, makeVisible: true });
    const tab = tabFor(sessionId, opened.pageId);
    const driver = driverForTab(tab);
    await waitForTabLoad(tab);
    await driver.attach();
    if (tab.viewport) {
      await driver.send('Emulation.setDeviceMetricsOverride', {
        width: tab.viewport.width, height: tab.viewport.height, deviceScaleFactor: 1, mobile: false,
      });
    }
    const lease = { active: true, pageId: tab.pageId, runId, driver };
    agents.set(sessionId, lease);
    store.markInProgress(sessionId);
    emit(sessionId);
    return {
      pageId: tab.pageId,
      async observe(options = {}) {
        if (!lease.active) throw new Error('Project-preview control was released');
        return driver.observe(options);
      },
      async act(action, args = {}) {
        if (!lease.active) throw new Error('Project-preview control was released');
        return driver.act(action, args);
      },
      async currentUrl() {
        if (!lease.active) throw new Error('Project-preview control was released');
        const info = await driver.documentInfo();
        return info.url || tab.url;
      },
      async close() {
        if (!lease.active) return;
        lease.active = false;
        if (agents.get(sessionId) === lease) agents.delete(sessionId);
        emit(sessionId);
      },
    };
  }

  function resolveAnnotations(sessionId, rows) {
    const resolved = store.resolve(sessionId, rows);
    emit(sessionId);
    return resolved;
  }

  async function closeTab(sessionId, pageId) {
    const tab = tabFor(sessionId, pageId);
    const agent = agents.get(sessionId);
    if (agent?.pageId === tab.pageId) agent.active = false;
    agents.delete(sessionId);
    if (tab.driver) await tab.driver.close().catch(() => {});
    const window = windowForUse();
    if (tab.view && !tab.view.webContents.isDestroyed()) {
      if (window) window.contentView.removeChildView(tab.view);
      tab.view.webContents.close();
    }
    tabs.delete(tab.pageId);
    const next = [...tabs.values()].find(item => item.sessionId === sessionId);
    if (next) activeBySession.set(sessionId, next.pageId);
    else activeBySession.delete(sessionId);
    persist(); emit(sessionId);
    return { ok: true, state: publicState(sessionId) };
  }

  async function createAnnotation(sessionId, payload) {
    const tab = tabFor(sessionId, payload.pageId);
    const annotation = store.create({ ...payload, sessionId, workspaceId: tab.workspaceId, url: payload.url || tab.url });
    try {
      const driver = driverForTab(tab);
      await driver.attach();
      if (annotation.type === 'element' && annotation.locator.cssPath) {
        await driver.evaluate(`
          const element = document.querySelector(${JSON.stringify(annotation.locator.cssPath)});
          if (!element) return false;
          element.setAttribute('data-camellia-annotation', ${JSON.stringify(annotation.id)});
          return true;
        `);
      }
      const shot = await driver.screenshot(annotation.rect);
      return store.attachScreenshot(sessionId, annotation.id, shot.images[0].data);
    } catch (error) {
      try { store.remove(sessionId, annotation.id); } catch {}
      throw error;
    } finally {
      tab.view?.webContents.send('dsh:project-annotation-mode', { enabled: false });
      emit(sessionId);
    }
  }

  async function command(action, payload = {}) {
    const sessionId = cleanText(payload.sessionId || visibleSessionId, 128);
    if (action === 'hide') return hide();
    if (action === 'open') return open({ ...payload, sessionId });
    if (!sessionId) throw new Error('Choose a conversation first');
    if (action === 'state') return { ok: true, state: publicState(sessionId) };
    if (action === 'discover') {
      await refreshDiscovery(sessionId, true);
      return { ok: true, state: publicState(sessionId) };
    }
    if (action === 'start-project') {
      const candidate = discoveries.get(sessionId)?.candidates?.find(item => item.id === payload.candidateId);
      if (!candidate || !['stopped', 'starting'].includes(candidate.runtimeState)) throw new Error('Project start candidate was not found');
      if (candidate.runtimeState === 'starting') return { ok: true, state: publicState(sessionId) };
      const context = await conversationContext?.(sessionId) || {};
      const normalize = value => {
        const resolved = path.resolve(String(value || ''));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      };
      const roots = [context.cwd, context.workspacePath].filter(Boolean).map(normalize);
      const workspaceStart = Boolean(candidate.startCwd && roots.includes(normalize(candidate.startCwd)));
      const rememberedRestart = Boolean(candidate.remembered && candidate.restartFile && candidate.restartCwd
        && Array.isArray(candidate.restartArgs));
      if (!workspaceStart && !rememberedRestart) throw new Error('Project is outside the current workspace');
      const launchRoot = path.resolve(workspaceStart ? candidate.startCwd : candidate.restartCwd);
      candidate.runtimeState = 'starting';
      candidate.startError = '';
      emit(sessionId);
      try {
        const starter = workspaceStart ? projectStarter : projectRestarter;
        const receipt = await starter({ candidate: { ...candidate }, logRoot: root });
        const launch = { sessionId, root: launchRoot, pid: receipt.pid, startedAt: Date.now() };
        launches.set(sessionId + ':' + launch.root, launch);
        candidate.pid = receipt.pid;
        emit(sessionId);
        const timer = setTimeout(() => void refreshDiscovery(sessionId, true), 2000);
        timer.unref?.();
        return { ok: true, state: publicState(sessionId) };
      } catch (error) {
        candidate.runtimeState = 'stopped';
        candidate.startError = cleanText(error.message, 500);
        emit(sessionId);
        throw error;
      }
    }
    if (action === 'stop-project') {
      const cached = discoveries.get(sessionId)?.candidates?.find(item => item.id === payload.candidateId);
      const key = sessionId + ':' + payload.candidateId;
      if (stops.has(key)) return { ok: true, state: publicState(sessionId) };
      if (!cached || cached.runtimeState !== 'running' || !Number.isInteger(Number(cached.pid)) || Number(cached.pid) < 1)
        throw new Error('Project stop candidate was not found');
      stops.add(key);
      cached.runtimeState = 'stopping';
      cached.stopError = '';
      emit(sessionId);
      try {
        const candidates = await discoverProjects({ context: await discoveryContext(sessionId) });
        const candidate = candidates.find(item => item.id === cached.id && item.runtimeState === 'running'
          && Number(item.pid) === Number(cached.pid) && item.port === cached.port);
        if (!candidate) {
          rememberStoppedProject(sessionId, cached);
          await refreshDiscovery(sessionId, true);
          return { ok: true, state: publicState(sessionId) };
        }
        candidate.runtimeState = 'stopping';
        await projectStopper({ candidate: { ...candidate } });
        rememberStoppedProject(sessionId, candidate);
        await refreshDiscovery(sessionId, true);
        return { ok: true, state: publicState(sessionId) };
      } catch (error) {
        cached.runtimeState = 'running';
        cached.stopError = cleanText(error.message, 500);
        emit(sessionId);
        throw error;
      } finally {
        stops.delete(key);
      }
    }
    if (action === 'show') return open({ ...payload, sessionId, makeVisible: true });
    const tab = tabFor(sessionId, payload.pageId);
    if (action === 'close') return closeTab(sessionId, tab.pageId);
    if (action === 'select') {
      activeBySession.set(sessionId, tab.pageId);
      visibleSessionId = sessionId;
      attachView(tab); syncVisibility(); emit(sessionId);
      return { ok: true, state: publicState(sessionId) };
    }
    if (action === 'bounds') {
      bounds = finiteBounds(payload.bounds);
      // A null rectangle means the renderer hid the drawer (for example while
      // it animates closed); hide the native view rather than leaving it at
      // the last visible position.
      if (!bounds) { syncVisibility(); return { ok: true }; }
      syncVisibility();
      return { ok: true };
    }
    if (action === 'navigate') return open({ ...payload, sessionId, pageId: tab.pageId, makeVisible: true });
    if (action === 'back' || action === 'forward') {
      attachView(tab);
      const history = tab.view.webContents.navigationHistory;
      if (action === 'back' && history.canGoBack()) history.goBack();
      if (action === 'forward' && history.canGoForward()) history.goForward();
      return { ok: true };
    }
    if (action === 'reload') {
      attachView(tab);
      tab.view.webContents.reload();
      return { ok: true };
    }
    if (action === 'external') {
      const url = normalizeProjectUrl(payload.url || tab.url);
      await shell.openExternal(url);
      return { ok: true };
    }
    if (action === 'viewport') {
      const driver = driverForTab(tab);
      await driver.attach();
      if (!payload.viewport) {
        tab.viewport = null;
        await driver.send('Emulation.clearDeviceMetricsOverride');
      } else {
        const width = Math.round(Number(payload.viewport.width));
        const height = Math.round(Number(payload.viewport.height));
        if (width < 200 || height < 200 || width > 4000 || height > 4000) throw new Error('Viewport dimensions are invalid');
        tab.viewport = { width, height };
        await driver.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      }
      persist(); emit(sessionId);
      return { ok: true, state: publicState(sessionId) };
    }
    if (action === 'annotation-mode') {
      if (tab.kind !== 'project') throw new Error('Annotations require a project preview tab');
      attachView(tab);
      tab.view.webContents.send('dsh:project-annotation-mode', {
        enabled: payload.enabled !== false,
        type: payload.type === 'region' ? 'region' : 'element',
      });
      return { ok: true };
    }
    if (action === 'annotation-create') return { ok: true, annotation: await createAnnotation(sessionId, { ...payload, pageId: tab.pageId }) };
    if (action === 'annotation-remove') {
      const result = store.remove(sessionId, String(payload.annotationId));
      emit(sessionId);
      return result;
    }
    if (action === 'annotation-reopen') {
      const annotation = store.reopen(sessionId, String(payload.annotationId));
      emit(sessionId);
      return { ok: true, annotation };
    }
    if (action === 'annotations-send') {
      const result = store.prompt(sessionId, payload.annotationIds);
      emit(sessionId);
      return {
        ok: true, prompt: result,
        attachments: store.list(sessionId).filter(item => payload.annotationIds.includes(item.id) && item.screenshot).map(item => item.screenshot),
        annotations: store.list(sessionId).filter(item => payload.annotationIds.includes(item.id)),
      };
    }
    throw new Error('Unknown project-browser action: ' + action);
  }

  function owner(event) {
    const window = windowForUse();
    return Boolean(window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame);
  }

  const commandHandler = async (event, payload = {}) => {
    if (!owner(event)) return { ok: false, error: 'Not allowed' };
    try { return await command(payload.action, payload.payload || {}); }
    catch (error) { return { ok: false, error: error.message }; }
  };
  const stateHandler = event => owner(event)
    ? { ok: true, state: publicState(visibleSessionId) }
    : { ok: false, error: 'Not allowed' };
  const selectionHandler = (event, selection) => {
    const tab = [...tabs.values()].find(item => item.view && item.view.webContents === event.sender);
    if (!tab) return { ok: false, error: 'Not allowed' };
    const window = windowForUse();
    window?.webContents.send('dsh:project-browser-selection', {
      sessionId: tab.sessionId, pageId: tab.pageId, selection: selection || null,
    });
    return { ok: true };
  };
  ipcMain.handle('dsh:project-browser-command', commandHandler);
  ipcMain.handle('dsh:project-browser-state', stateHandler);
  ipcMain.on('dsh:project-annotation-select', selectionHandler);
  handlers.push(
    ['dsh:project-browser-command', commandHandler],
    ['dsh:project-browser-state', stateHandler],
    ['dsh:project-annotation-select', selectionHandler],
  );

  const discoveryTimer = setInterval(() => {
    if (visibleSessionId && conversationContext) void refreshDiscovery(visibleSessionId);
  }, discoveryIntervalMs);
  discoveryTimer.unref?.();

  async function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(discoveryTimer);
    for (const [channel, handler] of handlers) {
      if (channel === 'dsh:project-annotation-select') ipcMain.removeListener(channel, handler);
      else ipcMain.removeHandler(channel, handler);
    }
    ipcMain.removeListener('dsh:project-annotation-select', selectionHandler);
    for (const lease of agents.values()) {
      lease.active = false;
      await lease.driver.close().catch(() => {});
    }
    agents.clear();
    for (const tab of tabs.values()) {
      if (tab.driver) await tab.driver.close().catch(() => {});
      const window = windowForUse();
      if (tab.view && !tab.view.webContents.isDestroyed()) {
        if (window) window.contentView.removeChildView(tab.view);
        tab.view.webContents.close();
      }
    }
    persist();
  }

  return { command, open, hide, startAgent, resolveAnnotations, publicState, dispose, annotations: store, __tabs: tabs };
}

module.exports = { createProjectBrowser, finiteBounds };
