'use strict';

window.createProjectBrowser = ({ context, onAnnotations, setStatus, openFilePreview, closeFilePreview, openActionMenu, cancelPreview = () => {}, closeOtherPanels = () => {}, closeGitViewer = () => {} }) => {
  const api = window.dshDesktop;
  const $ = id => document.getElementById(id);
  const panel = $('projectBrowserPanel');
  const launcher = $('projectLauncher');
  const stage = $('projectBrowserStage');
  const empty = $('projectBrowserEmpty');
  const toggle = $('projectBrowserToggle');
  const editor = $('projectAnnotationEditor');
  const fileViewer = $('fileViewer');
  const t = value => window.CamelliaI18n.t(value);
  if (!panel || !stage || !api?.projectBrowserCommand) {
    const fallback = {
      sync: () => {}, open: () => {},
      openFile: async (filePath, location = {}) => {
        closeOtherPanels();
        if (launcher) launcher.hidden = true;
        panel.hidden = false;
        fileViewer.hidden = false;
        return openFilePreview(filePath, location);
      },
      openGitPreview: () => { panel.hidden = false; fileViewer.hidden = false; },
      closeActiveFile: async () => {
        if (await closeFilePreview() === false) return false;
        panel.hidden = true;
        return true;
      },
      showLauncher: () => {}, hideLauncher: () => {}, hide: () => { panel.hidden = true; fileViewer.hidden = true; },
      selectProjectTab: () => {}, selectFileTab: () => {}, closeProjectTab: () => {}, closeFileTab: () => {},
    };
    window.CamelliaProjectPreview = fallback;
    return fallback;
  }

  let visible = false;
  let fullscreen = false;
  let state = null;
  let selection = null;
  let annotationMode = false;
  let newTabNext = false;
  let boundsFrame = 0;
  let busy = false;
  let trackedSessionId = context.sessionId;
  let launcherVisible = false;
  let discoveryTimer = null;
  const fileTabs = new Map();
  const homeTabs = new Map();
  let tabOrder = [];
  let tabScrollKey = '';
  let homeSequence = 0;
  let activePreview = { kind: 'project', pageId: null };
  let previewEpoch = 0;

  const launcherControls = window.CamelliaPanelMotion.create({
    name: 'project', panel: launcher, toggle, closeButton: $('projectLauncherClose'),
    onToggle: () => launcherVisible ? hideLauncher() : showLauncher(false),
    onOpen() {
      launcherVisible = true;
      void refresh().then(() => {
        $('projectLauncherUrl').value = currentTab()?.url || '';
      });
      void discoverProjects();
      clearInterval(discoveryTimer);
      discoveryTimer = setInterval(() => void discoverProjects(), 15000);
      requestAnimationFrame(() => { if (launcherVisible) $('projectLauncherUrl').focus(); });
    },
    onClose() {
      launcherVisible = false;
      clearInterval(discoveryTimer);
      discoveryTimer = null;
    },
  });

  const panelIsOpen = () => visible && !panel.hidden;

  function setOpen(open) {
    if (open) {
      if (launcherVisible) hideLauncher(false);
      closeOtherPanels();
      visible = true;
      panel.hidden = false;
      panel.inert = false;
      panel.setAttribute('aria-hidden', 'false');
      document.body.classList.add('project-browser-open');
    } else {
      if (context.sessionId) void command('hide');
      clearNativeBounds();
      visible = false;
      panel.hidden = true;
      panel.inert = true;
      panel.setAttribute('aria-hidden', 'true');
      fileViewer.hidden = true;
      annotationMode = false;
      selection = null;
      editor.hidden = true;
      document.body.classList.remove('project-browser-open');
    }
    toggle.setAttribute('aria-expanded', String(launcherVisible));
  }

  function showLauncher(asNewTab = false) {
    newTabNext = asNewTab;
    if (!context.sessionId) {
      setStatus(t('Open or create a conversation before using Project preview.'));
      return;
    }
    closeOtherPanels();
    launcherControls.setOpen(true);
  }

  function hideLauncher(restoreFocus = true) {
    launcherControls.setOpen(false);
    if (restoreFocus) toggle.focus();
  }

  function command(action, payload = {}) {
    return api.projectBrowserCommand(action, { sessionId: context.sessionId, ...payload })
      .catch(error => ({ ok: false, error: error.message }));
  }

  function currentTab() {
    return state?.tabs?.find(tab => tab.pageId === state.activePageId) || null;
  }

  function report(result) {
    if (result?.ok === false) setStatus(result.error || t('The project preview action failed.'));
    return result;
  }

  function renderDiscovery() {
    const discovery = state?.discovery || { candidates: [], scanning: false, error: '' };
    const candidates = discovery.candidates || [];
    $('projectLauncherStatus').textContent = discovery.scanning ? ''
      : discovery.error || (candidates.length ? '' : t('No local development servers found yet.'));
    $('projectLauncherRefresh').disabled = discovery.scanning;
    $('projectLauncherRefresh').classList.toggle('is-refreshing', discovery.scanning);
    $('projectLauncherRefresh').setAttribute('aria-busy', String(discovery.scanning));
    $('projectLauncherCurrent').hidden = !state?.activePageId;
    const list = $('projectLauncherList');
    list.hidden = !candidates.length;
    list.replaceChildren();
    for (const candidate of candidates) {
      const runtimeState = candidate.runtimeState || 'running';
      const running = runtimeState === 'running';
      const previewable = running;
      const item = document.createElement('div');
      item.className = 'project-discovery-item is-' + runtimeState;
      item.dataset.projectUrl = candidate.url || '';
      const summary = document.createElement(previewable ? 'button' : 'div');
      summary.className = 'project-discovery-summary';
      if (previewable) {
        summary.type = 'button';
        summary.onclick = () => openPreviewWithUrl(candidate.url);
      }
      const title = document.createElement('strong'); title.textContent = candidate.title;
      const heading = document.createElement('span'); heading.className = 'project-discovery-title'; heading.append(title);
      const runtime = document.createElement('span'); runtime.className = 'project-runtime-status is-' + runtimeState;
      const icons = {
        running: '<path d="m5 3 8 5-8 5Z" fill="currentColor"/>',
        starting: '<path d="M8 2a6 6 0 1 1-5.2 3" fill="none" stroke="currentColor" stroke-width="1.5"/>',
        stopping: '<rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor"/>',
        stopped: '<rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor"/>',
      };
      runtime.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true">' + icons[runtimeState] + '</svg>';
      const stateLabel = running ? 'Running' : runtimeState === 'starting' ? 'Starting…'
        : runtimeState === 'stopping' ? 'Stopping…' : 'Stopped';
      const runtimeLabel = document.createElement('span'); runtimeLabel.textContent = t(stateLabel); runtime.append(runtimeLabel);
      runtime.title = running ? t('Running') + ' · HTTP ' + candidate.status : t(stateLabel);
      runtime.setAttribute('aria-label', runtime.title);
      heading.append(runtime);
      const meta = document.createElement('small');
      meta.textContent = [t(candidate.reason), candidate.port ? ':' + candidate.port : ''].filter(Boolean).join(' · ');
      meta.title = [candidate.processName, candidate.url].filter(Boolean).join(' · ');
      summary.append(heading, meta);
      item.append(summary);
      if (running) {
        const stop = document.createElement('button');
        stop.type = 'button'; stop.className = 'project-discovery-action project-discovery-stop';
        stop.textContent = t('Stop');
        stop.title = t('Stop project');
        stop.onclick = async () => {
          stop.disabled = true;
          const result = report(await command('stop-project', { candidateId: candidate.id }));
          if (result.ok && result.state) { state = result.state; render(); }
          else if (stop.isConnected) stop.disabled = false;
        };
        item.append(stop);
      } else if (runtimeState === 'stopped') {
        const start = document.createElement('button');
        start.type = 'button'; start.className = 'project-discovery-action project-discovery-start';
        start.textContent = t('Start');
        start.title = t('Start project');
        start.onclick = async () => {
          start.disabled = true;
          const result = report(await command('start-project', { candidateId: candidate.id }));
          if (result.ok && result.state) { state = result.state; render(); }
          else if (start.isConnected) start.disabled = false;
        };
        item.append(start);
      }
      if (candidate.stopError || candidate.startError) {
        const error = document.createElement('small'); error.className = 'project-discovery-error'; error.textContent = candidate.stopError || candidate.startError;
        item.append(error);
      }
      list.append(item);
    }
  }

  async function discoverProjects() {
    const result = await command('discover');
    if (result.ok && result.state) {
      state = result.state;
      render();
    }
    return result;
  }

  function fileActive() {
    return activePreview.kind === 'file';
  }

  function homeActive() {
    return activePreview.kind === 'home';
  }

  function nativeActive() {
    return activePreview.kind === 'project' || activePreview.kind === 'browser';
  }

  function rememberTab(kind, id) {
    const key = kind + ':' + id;
    if (!tabOrder.includes(key)) tabOrder.push(key);
  }

  function forgetTab(kind, id) {
    tabOrder = tabOrder.filter(key => key !== kind + ':' + id);
  }

  function syncTabOrder() {
    const valid = new Set();
    for (const tab of state?.tabs || []) {
      const kind = tab.kind === 'browser' ? 'browser' : 'project';
      rememberTab(kind, tab.pageId);
      valid.add(kind + ':' + tab.pageId);
    }
    for (const tab of fileTabs.values()) { rememberTab('file', tab.id); valid.add('file:' + tab.id); }
    for (const tab of homeTabs.values()) { rememberTab('home', tab.id); valid.add('home:' + tab.id); }
    tabOrder = tabOrder.filter(key => valid.has(key));
  }

  function tabIcon(kind, title) {
    const icon = document.createElement('span');
    icon.className = 'workspace-tab-icon';
    icon.setAttribute('aria-hidden', 'true');
    if (kind === 'file') {
      icon.innerHTML = window.CamelliaChatControls?.attachmentGlyph(title, window.CamelliaChatControls.isImagePath(title), '') || '';
      return icon;
    }
    const paths = {
      home: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
      browser: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/>',
      project: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5"/>',
    };
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + (paths[kind] || paths.project) + '</svg>';
    return icon;
  }

  function revealActiveTab() {
    $('projectBrowserTabs').querySelector('.workspace-tab.is-active')?.scrollIntoView({
      block: 'nearest', inline: 'nearest', container: 'nearest',
    });
  }

  function renderTabs() {
    syncTabOrder();
    const list = $('projectBrowserTabs');
    list.replaceChildren();
    const addTab = (kind, id, title) => {
      const active = kind === 'file' || kind === 'home'
        ? activePreview.kind === kind && activePreview.id === id
        : nativeActive() && Number(id) === Number(state?.activePageId);
      const item = document.createElement('div');
      item.className = 'workspace-tab' + (active ? ' is-active' : '');
      item.dataset.kind = kind;
      item.dataset.id = String(id);
      item.setAttribute('role', 'tab');
      item.setAttribute('aria-selected', String(active));
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'workspace-tab-label';
      open.title = title;
      open.setAttribute('aria-label', t('Open preview') + ' · ' + title);
      const label = document.createElement('span');
      label.className = 'workspace-tab-title';
      label.textContent = title;
      open.append(label);
      open.prepend(tabIcon(kind, title));
      open.onclick = () => kind === 'file' ? selectFileTab(id) : kind === 'home' ? selectHomeTab(id) : selectProjectTab(id);
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'workspace-tab-close';
      close.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';
      close.setAttribute('aria-label', t('Close preview') + ' · ' + title);
      const closeEntry = event => {
        event.stopPropagation();
        kind === 'file' ? closeFileTab(id) : kind === 'home' ? closeHomeTab(id) : closeProjectTab(id);
      };
      close.onclick = closeEntry;
      item.addEventListener('mousedown', event => {
        if (event.button !== 1) return;
        event.preventDefault();
        closeEntry(event);
      });
      item.append(open, close);
      list.append(item);
    };
    for (const key of tabOrder) {
      const divider = key.indexOf(':');
      const kind = key.slice(0, divider), id = key.slice(divider + 1);
      if (kind === 'file') {
        const tab = fileTabs.get(id);
        if (tab) addTab(kind, id, tab.title);
      } else if (kind === 'home') {
        if (homeTabs.has(id)) addTab(kind, id, t('New tab'));
      } else {
        const tab = state?.tabs?.find(item => String(item.pageId) === id && (item.kind === 'browser' ? 'browser' : 'project') === kind);
        if (tab) addTab(kind, id, tab.title || tab.url);
      }
    }
    const activeKey = activePreview.kind + ':' + (activePreview.id ?? activePreview.pageId);
    if (activeKey !== tabScrollKey) {
      tabScrollKey = activeKey;
      revealActiveTab();
    }
  }

  function staleFileReturn(epoch, id) {
    if (epoch === previewEpoch && fileActive() && activePreview.id === id) return false;
    if (!fileActive()) fileViewer.hidden = true;
    else if (activePreview.id !== id) void selectFileTab(activePreview.id);
    return true;
  }

  function renderHomeArtifacts() {
    const list = $('projectHomeArtifacts');
    list.replaceChildren();
    const files = new Map();
    for (const element of document.querySelectorAll('.artifact-file[data-path]')) {
      const path = element.dataset.path;
      if (path && !files.has(path)) files.set(path, element.querySelector('.artifact-info strong')?.textContent || path.split(/[\\/]/).pop());
    }
    $('projectHomeArtifactsSection').hidden = !files.size;
    for (const [path, title] of files) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'project-home-artifact';
      button.append(tabIcon('file', title));
      const label = document.createElement('span'); label.textContent = title; button.append(label);
      button.onclick = () => void openFile(path);
      list.append(button);
    }
  }

  async function selectHomeTab(id) {
    if (!homeTabs.has(id)) return;
    previewEpoch++;
    cancelPreview();
    closeGitViewer();
    activePreview = { kind: 'home', id };
    visible = true;
    fileViewer.hidden = true;
    setOpen(true);
    await command('hide');
    render();
  }

  async function openNewTab() {
    if (!context.sessionId) {
      setStatus(t('Open or create a conversation before using Project preview.'));
      return;
    }
    hideLauncher(false);
    closeOtherPanels();
    newTabNext = true;
    const id = 'home-' + (++homeSequence);
    homeTabs.set(id, { id });
    rememberTab('home', id);
    await selectHomeTab(id);
    setOpen(true);
  }

  async function closeEmptyWorkspace() {
    syncTabOrder();
    if (tabOrder.length) return false;
    await hide();
    return true;
  }

  async function selectAvailableTab() {
    syncTabOrder();
    const key = tabOrder[0];
    if (!key) { await hide(); return; }
    const divider = key.indexOf(':');
    const kind = key.slice(0, divider), id = key.slice(divider + 1);
    if (kind === 'file') await selectFileTab(id);
    else if (kind === 'home') await selectHomeTab(id);
    else await selectProjectTab(Number(id));
  }

  async function closeHomeTab(id) {
    homeTabs.delete(id);
    forgetTab('home', id);
    if (await closeEmptyWorkspace()) return;
    if (homeActive() && activePreview.id === id) await selectAvailableTab();
    else render();
  }

  async function selectProjectTab(pageId) {
    previewEpoch++;
    cancelPreview();
    closeGitViewer();
    const target = state?.tabs?.find(tab => Number(tab.pageId) === Number(pageId));
    activePreview = { kind: target?.kind === 'browser' ? 'browser' : 'project', pageId: Number(pageId) };
    fileViewer.dataset.mode = 'preview';
    fileViewer.hidden = true;
    const result = report(await command('select', { pageId: Number(pageId) }));
    if (result.ok) {
      state = result.state;
      render(); pushBounds();
    }
  }

  async function selectFileTab(id) {
    const tab = fileTabs.get(id);
    if (!tab) return;
    activePreview = { kind: 'file', id };
    const epoch = ++previewEpoch;
    closeGitViewer();
    fileViewer.hidden = false;
    await command('hide');
    cancelPreview();
    render();
    await openFilePreview(tab.path, tab.location || {});
    if (staleFileReturn(epoch, id)) return;
    render();
  }

  async function openFile(filePath, location = {}) {
    if (!filePath) return;
    const id = String(filePath);
    if (homeActive()) {
      homeTabs.delete(activePreview.id);
      forgetTab('home', activePreview.id);
    }
    const tab = fileTabs.get(id) || { id, path: filePath, title: id.split(/[\\/]/).pop() || id };
    tab.location = location;
    fileTabs.set(id, tab);
    rememberTab('file', id);
    activePreview = { kind: 'file', id };
    await openPreview();
    const epoch = ++previewEpoch;
    await openFilePreview(filePath, location);
    if (staleFileReturn(epoch, id)) return;
    render();
  }

  async function closeFileTab(id) {
    const wasActive = fileActive() && activePreview.id === id;
    if (wasActive) {
      previewEpoch++;
      if (await closeFilePreview() === false) return false;
    }
    fileTabs.delete(id);
    forgetTab('file', id);
    if (await closeEmptyWorkspace()) return true;
    if (!wasActive) { render(); return true; }
    await selectAvailableTab();
    return true;
  }

  async function closeActiveFile() {
    if (fileActive()) return closeFileTab(activePreview.id);
    await hide();
    return true;
  }

  async function closeProjectTab(pageId) {
    const kind = state?.tabs?.find(tab => Number(tab.pageId) === Number(pageId))?.kind || 'project';
    const result = report(await command('close', { pageId: Number(pageId) }));
    if (!result.ok) return;
    state = result.state;
    forgetTab(kind, pageId);
    if (await closeEmptyWorkspace()) return;
    if (nativeActive() && Number(pageId) === Number(activePreview.pageId)) await selectAvailableTab();
    else render();
  }

  function renderAnnotations() {
    const rows = state?.annotations || [];
    $('projectAnnotationCount').textContent = rows.length ? '(' + rows.length + ')' : '';
    $('projectAnnotationTray').hidden = !rows.length;
    const list = $('projectAnnotationList');
    list.replaceChildren();
    for (const annotation of rows) {
      const row = document.createElement('div'); row.className = 'project-annotation-row';
      row.dataset.annotationId = annotation.id;
      const badge = document.createElement('span'); badge.textContent = annotation.type === 'region' ? '▣' : '⌖';
      const body = document.createElement('div');
      const title = document.createElement('strong'); title.textContent = annotation.comment; title.title = annotation.comment;
      const meta = document.createElement('small'); meta.textContent = t(annotation.status) + ' · ' + annotation.url;
      body.append(title, meta);
      const actions = document.createElement('span');
      if (['resolved', 'blocked'].includes(annotation.status)) {
        const reopen = document.createElement('button'); reopen.type = 'button'; reopen.textContent = t('Reopen');
        reopen.onclick = async () => { report(await command('annotation-reopen', { annotationId: annotation.id })); await refresh(); };
        actions.append(reopen);
      }
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = t('Remove');
      remove.onclick = async () => { report(await command('annotation-remove', { annotationId: annotation.id })); await refresh(); };
      actions.append(remove);
      row.append(badge, body, actions); list.append(row);
    }
    $('projectAnnotationsSend').disabled = !rows.some(row => row.status !== 'resolved');
  }

  function render() {
    if (!state) return;
    const tab = currentTab();
    const projectActive = activePreview.kind === 'project';
    if (nativeActive()) activePreview.pageId = state.activePageId;
    panel.classList.toggle('is-file-preview', fileActive() || fileViewer.dataset.mode === 'git');
    panel.classList.toggle('is-browser-preview', activePreview.kind === 'browser');
    renderTabs();
    const gitActive = fileViewer.dataset.mode === 'git';
    $('projectBrowserToolbar').hidden = gitActive || !nativeActive();
    $('projectBrowserNav').hidden = gitActive || !nativeActive();
    $('projectBrowserTools').hidden = gitActive || !projectActive;
    $('projectBrowserHome').hidden = !homeActive();
    if (homeActive()) renderHomeArtifacts();
    if (document.activeElement !== $('projectBrowserUrl')) $('projectBrowserUrl').value = nativeActive() ? tab?.url || '' : '';
    const urlLabel = t(activePreview.kind === 'browser' ? 'Browser URL' : 'Local project URL');
    $('projectBrowserUrl').setAttribute('aria-label', urlLabel);
    $('projectBrowserUrl').placeholder = activePreview.kind === 'browser' ? 'https://' : 'http://localhost:3000';
    $('projectBrowserBack').disabled = !nativeActive() || !tab?.canGoBack;
    $('projectBrowserForward').disabled = !nativeActive() || !tab?.canGoForward;
    $('projectBrowserReload').disabled = !nativeActive() || !tab;
    $('projectBrowserAnnotateElement').disabled = !projectActive || !tab;
    $('projectBrowserAnnotateRegion').disabled = !projectActive || !tab;
    $('projectBrowserExternal').disabled = !nativeActive() || !tab;
    const viewportValue = tab?.viewport ? tab.viewport.width + 'x' + tab.viewport.height : '';
    $('projectBrowserViewport').dataset.viewport = viewportValue;
    $('projectBrowserViewportLabel').textContent = viewportValue ? viewportValue.replace('x', ' × ') : t('Responsive');
    $('projectBrowserViewport').disabled = !projectActive || !tab;
    $('projectBrowserAgentState').textContent = projectActive && state.agentControlled ? t('Agent controlling') : '';
    $('projectBrowserError').hidden = !nativeActive() || !tab?.error;
    $('projectBrowserError').textContent = nativeActive() ? tab?.error || '' : '';
    empty.hidden = Boolean(nativeActive() && tab) || fileActive() || homeActive();
    fileViewer.hidden = !fileActive() && fileViewer.dataset.mode !== 'git';
    if (!projectActive) editor.hidden = true;
    for (const id of ['projectBrowserAnnotateElement', 'projectBrowserAnnotateRegion']) $(id).classList.toggle('is-active', projectActive && annotationMode);
    renderDiscovery();
    renderAnnotations();
    $('projectAnnotationTray').hidden = !projectActive || !(state.annotations || []).length;
  }

  function annotationOverlayOpen() {
    const tray = $('projectAnnotationTray');
    return !editor.hidden || (!tray.hidden && tray.open && matchMedia('(max-height: 600px)').matches);
  }

  async function syncNativeAfterOverlay() {
    if (!visible || !nativeActive()) return;
    if (annotationOverlayOpen()) {
      await command('hide');
      return;
    }
    if (state?.activePageId) {
      await command('show', { pageId: state.activePageId, workspaceId: context.workspaceId });
      pushBounds();
    }
  }

  function pushBounds() {
    if (!visible || !nativeActive() || !state?.activePageId || annotationOverlayOpen()) return;
    cancelAnimationFrame(boundsFrame);
    boundsFrame = requestAnimationFrame(() => {
      if (!visible || !panelIsOpen()) return;
      const rect = stage.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      void command('bounds', { bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
    });
  }

  function clearNativeBounds() {
    cancelAnimationFrame(boundsFrame);
    void command('bounds', { bounds: null });
  }

  async function refresh() {
    const result = await command('state');
    if (result.ok && result.state) {
      state = result.state;
      render();
    }
    return result;
  }

  function openGitPreview() {
    if (!context.sessionId) return;
    closeOtherPanels();
    visible = true;
    panel.hidden = false;
    panel.classList.add('is-file-preview');
    $('projectBrowserToolbar').hidden = true;
    $('projectBrowserNav').hidden = true;
    $('projectBrowserTools').hidden = true;
    $('projectBrowserHome').hidden = true;
    $('projectAnnotationTray').hidden = true;
    fileViewer.hidden = false;
    document.body.classList.add('project-browser-open');
    void command('hide');
  }

  async function openPreview() {
    if (!context.sessionId) {
      setStatus(t('Open or create a conversation before using Project preview.'));
      return;
    }
    closeOtherPanels();
    trackedSessionId = context.sessionId;
    visible = true;
    setOpen(true);
    closeGitViewer();
    // Reopening the panel can reuse an active file's virtual scroll view.
    // openFilePreview cancels it when a different file actually loads.
    if (!fileActive()) cancelPreview();
    previewEpoch++;
    await refresh();
    if (!nativeActive()) await command('hide');
    else if (state?.activePageId) report(await command('show', { pageId: state.activePageId, workspaceId: context.workspaceId }));
    if (!fileActive()) fileViewer.dataset.mode = 'preview';
    fileViewer.hidden = !fileActive();
    await refresh();
    pushBounds();
    window.dispatchEvent(new CustomEvent('camellia:panel-open', { detail: { name: 'project' } }));
    void discoverProjects();
    if (nativeActive() && !state?.activePageId) $('projectBrowserUrl').focus();
  }

  async function openPreviewWithUrl(url, kind = 'project', forceNewTab = false) {
    if (!url) return;
    const createNativeTab = newTabNext || forceNewTab;
    const sourceHome = homeActive() ? activePreview.id : null;
    newTabNext = false;
    previewEpoch++;
    cancelPreview();
    activePreview = { kind, pageId: createNativeTab ? null : state?.activePageId || null };
    fileViewer.dataset.mode = 'preview';
    fileViewer.hidden = true;
    await openPreview();
    const result = report(await command('open', { url, kind, workspaceId: context.workspaceId, newTab: createNativeTab }));
    if (result.ok) {
      if (sourceHome) { homeTabs.delete(sourceHome); forgetTab('home', sourceHome); }
      state = result.state;
      activePreview = { kind, pageId: result.state.activePageId };
      rememberTab(kind, result.state.activePageId);
      render(); pushBounds();
    }
  }

  async function hide() {
    visible = false;
    annotationMode = false;
    selection = null;
    editor.hidden = true;
    fileViewer.hidden = true;
    setOpen(false);
    await command('hide');
  }

  async function openUrl(event) {
    event.preventDefault();
    const url = $('projectBrowserUrl').value.trim();
    if (!url) return;
    const kind = activePreview.kind === 'browser' ? 'browser' : 'project';
    const result = report(await command('open', {
      url, kind, workspaceId: context.workspaceId,
      ...(newTabNext ? { newTab: true } : { pageId: state?.activePageId || undefined }),
    }));
    if (result.ok) {
      newTabNext = false;
      activePreview = { kind, pageId: result.state.activePageId };
      fileViewer.hidden = true;
      state = result.state;
      rememberTab(kind, result.state.activePageId);
      render(); pushBounds();
    }
  }

  $('projectBrowserPanel').onkeydown = event => {
    if (event.key !== 'Escape' || (!annotationMode && !selection && editor.hidden)) return;
    event.preventDefault();
    event.stopPropagation();
    cancelAnnotation();
  };
  $('projectLauncherNav').onsubmit = event => {
    event.preventDefault();
    void openPreviewWithUrl($('projectLauncherUrl').value.trim());
  };
  $('projectLauncherCurrent').onclick = () => {
    newTabNext = false;
    void openPreview();
  };
  $('projectHomeProject').onclick = () => showLauncher(true);
  $('projectHomeBrowser').onclick = () => {
    const form = $('projectHomeBrowserForm');
    form.hidden = !form.hidden;
    if (!form.hidden) $('projectHomeBrowserUrl').focus();
  };
  $('projectHomeBrowserForm').onsubmit = event => {
    event.preventDefault();
    const url = $('projectHomeBrowserUrl').value.trim();
    if (url) void openPreviewWithUrl(url, 'browser', true);
  };
  $('projectHomeFile').onclick = async () => {
    try {
      const result = await api.pickAttachments();
      if (result?.canceled) return;
      for (const path of result?.paths || []) await openFile(path);
    } catch (error) { setStatus(error.message); }
  };
  $('projectBrowserClose').onclick = hide;
  $('projectBrowserNav').onsubmit = openUrl;
  $('projectLauncherRefresh').onclick = () => void discoverProjects();
  $('projectBrowserNewTab').onclick = () => void openNewTab();
  $('projectBrowserBack').onclick = () => command('back', { pageId: state?.activePageId });
  $('projectBrowserForward').onclick = () => command('forward', { pageId: state?.activePageId });
  $('projectBrowserReload').onclick = () => command('reload', { pageId: state?.activePageId });
  $('projectBrowserExternal').onclick = () => command('external', { pageId: state?.activePageId });
  $('projectBrowserFullscreen').onclick = () => {
    fullscreen = !fullscreen;
    panel.classList.toggle('is-fullscreen', fullscreen);
    const label = t(fullscreen ? 'Exit fullscreen' : 'Fullscreen');
    $('projectBrowserFullscreen').setAttribute('aria-label', label);
    $('projectBrowserFullscreen').setAttribute('aria-pressed', String(fullscreen));
    $('projectBrowserFullscreen').title = label;
    $('projectBrowserFullscreenIcon').setAttribute('d', fullscreen
      ? 'M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5'
      : 'M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5');
    pushBounds();
  };
  async function setViewport(value) {
    const match = /^(\d+)x(\d+)$/.exec(value);
    const result = report(await command('viewport', {
      pageId: state?.activePageId,
      viewport: match ? { width: Number(match[1]), height: Number(match[2]) } : null,
    }));
    if (result.ok) { state = result.state; render(); }
  }
  $('projectBrowserViewport').onclick = () => {
    const button = $('projectBrowserViewport');
    const current = button.dataset.viewport || '';
    void command('hide');
    openActionMenu(button, ['', '390x844', '844x390', '768x1024'].map(value => ({
      label: value ? value.replace('x', ' × ') : t('Responsive'),
      current: value === current,
      dataset: { viewport: value },
      run: () => { void setViewport(value); },
    })), null, { onClose: () => { void syncNativeAfterOverlay(); } });
  };

  function annotate(type) {
    if (activePreview.kind !== 'project' || !state?.activePageId) return;
    annotationMode = true;
    editor.hidden = true;
    void command('annotation-mode', { pageId: state.activePageId, enabled: true, type });
    render();
  }
  $('projectBrowserAnnotateElement').onclick = () => annotate('element');
  $('projectBrowserAnnotateRegion').onclick = () => annotate('region');
  function cancelAnnotation() {
    annotationMode = false;
    selection = null;
    editor.hidden = true;
    void command('annotation-mode', { pageId: state?.activePageId, enabled: false });
    render();
    void syncNativeAfterOverlay();
  }
  $('projectAnnotationCancel').onclick = cancelAnnotation;
  $('projectAnnotationEditor').onsubmit = async event => {
    event.preventDefault();
    if (!selection || busy) return;
    const comment = $('projectAnnotationComment').value.trim();
    if (!comment) return;
    busy = true;
    try {
      const before = selection.style?.before || {};
      const after = {};
      const fontSize = $('projectAnnotationFontSize').value.trim();
      const color = $('projectAnnotationColor').value.trim();
      const whiteSpace = $('projectAnnotationWhiteSpace').value;
      if (fontSize && fontSize !== before.fontSize) after.fontSize = fontSize;
      if (color && color !== before.color) after.color = color;
      if (whiteSpace && whiteSpace !== before.whiteSpace) after.whiteSpace = whiteSpace;
      const result = report(await command('annotation-create', {
        ...selection, comment, pageId: state.activePageId,
        style: { before, after },
      }));
      if (result.ok) {
        selection = null;
        annotationMode = false;
        editor.hidden = true;
        $('projectAnnotationComment').value = '';
        await refresh();
        $('projectAnnotationTray').open = true;
        await syncNativeAfterOverlay();
      }
    } finally { busy = false; }
  };
  $('projectAnnotationsSend').onclick = async () => {
    const ids = (state?.annotations || []).filter(item => item.status !== 'resolved').map(item => item.id);
    if (!ids.length) return;
    const result = report(await command('annotations-send', { annotationIds: ids }));
    if (result.ok) {
      onAnnotations?.(result);
      await refresh();
      setStatus(t('Page annotations added to the composer. Review and send when ready.'));
    }
  };

  api.onProjectBrowserState?.(next => {
    if (!next?.sessionId || next.sessionId !== context.sessionId) return;
    state = next;
    if (next.visible && next.agentControlled) {
      activePreview = { kind: 'project', pageId: next.agentPageId || next.activePageId };
      fileViewer.hidden = true;
    }
    if (next.visible && !visible) {
      visible = true;
      setOpen(true);
    }
    if (next.visible && fileActive()) {
      void command('hide');
      fileViewer.hidden = false;
    }
    render(); pushBounds();
  });
  api.onProjectBrowserSelection?.(payload => {
    if (activePreview.kind !== 'project' || payload?.sessionId !== context.sessionId || payload.pageId !== state?.activePageId) return;
    annotationMode = false;
    selection = payload.selection || null;
    editor.hidden = !selection;
    if (selection) {
      void command('hide');
      $('projectAnnotationFontSize').value = selection.style?.before?.fontSize || '';
      $('projectAnnotationColor').value = selection.style?.before?.color || '';
      $('projectAnnotationWhiteSpace').value = '';
      $('projectAnnotationComment').value = '';
      $('projectAnnotationComment').focus();
    }
    render();
  });
  document.addEventListener('camellia:conversation-id', () => {
    if (trackedSessionId === context.sessionId) return;
    trackedSessionId = context.sessionId;
    if (visible) void hide();
    if (launcherVisible) hideLauncher(false);
    if (panelIsOpen()) setOpen(false);
    state = null;
  });
  document.addEventListener('camellia:surface-change', event => {
    if (event.detail?.surface !== 'web') return;
    if (visible) void hide();
    if (launcherVisible) hideLauncher(false);
    if (panelIsOpen()) setOpen(false);
  });
  $('projectAnnotationTray').addEventListener('toggle', () => void syncNativeAfterOverlay());
  window.addEventListener('camellia:language', () => { if (state) render(); });
  new ResizeObserver(pushBounds).observe(stage);
  new ResizeObserver(revealActiveTab).observe($('projectBrowserTabs'));
  window.addEventListener('resize', () => { pushBounds(); void syncNativeAfterOverlay(); });

  const apiObject = {
    sync: openPreview,
    open: openPreview,
    openFile,
    openNewTab,
    launcher: {
      setOpen: open => open ? showLauncher(false) : hideLauncher(false),
      isOpen: () => launcherVisible,
    },
    openGitPreview,
    closeActiveFile,
    showLauncher,
    hideLauncher,
    hide,
    refresh,
    selectProjectTab,
    selectFileTab,
    selectHomeTab,
    closeProjectTab,
    closeFileTab,
    closeHomeTab,
    __test: { render, getState: () => state, getVisible: () => visible, getSelection: () => selection,
      getFileTabs: () => [...fileTabs.values()], getHomeTabs: () => [...homeTabs.values()], getActivePreview: () => ({ ...activePreview }) },
  };
  window.CamelliaProjectPreview = apiObject;
  return apiObject;
};
