'use strict';

function createClaudeSidebar({ $, context, contextBusy, canChangeContext, canReadReply = () => true, hasDraft = () => false,
  getDiscussionId = () => null, discussionVisible = () => false, discussionOpening = () => false, setStatus, newSession,
  openHistorySession, openDiscussions, forkSession, canFork = () => true, openActionMenu, closePops, noteLocalDelete = () => {} }) {
  const input = $('input');
  let sessionHistory = [], workspaces = [];
  let renamingWorkspaceId = null, renamingWorkspaceInput = null;
  let historyLoadSeq = 0;
  let pagination = {}, limits = {};
  let drag = null, suppressClickUntil = 0, sidebarRenderKey = '';
  const navigation = window.CamelliaWorkbenchNavigation;
  let discussionGroups = [], discussionLoadSeq = 0, discussionTimer, discussionsLoaded = false;
  let renamingDiscussionId = null;
  async function loadDiscussions() {
    if (!navigation || !openDiscussions || typeof window.dshDesktop.discussion !== 'function') return;
    const seq = ++discussionLoadSeq;
    try {
      const result = await window.dshDesktop.discussion('list');
      if (seq !== discussionLoadSeq) return;
      if (!result?.ok) throw new Error(result?.error || 'Could not load discussions');
      discussionGroups = result.groups; discussionsLoaded = true; renderDiscussionSection($('sessionList'));
    } catch (error) { setStatus(error.message); }
  }
  function discussionActions(anchor, row) {
    openActionMenu(anchor, [
      { label: 'Rename', run: () => renameDiscussion(row) },
      { label: row.pinned ? 'Unpin' : 'Pin discussion', run: async () => {
        try { const result = await window.dshDesktop.discussion('pin', { id: row.id, pinned: !row.pinned });
          if (!result?.ok) throw new Error(result?.error || 'Discussion request failed.'); await loadDiscussions();
        } catch (error) { setStatus(error.message); }
      } },
      { label: 'Delete discussion', danger: true, disabled: row.active, run: () => openDiscussions({ id: row.id, intent: 'delete' }) },
    ]);
  }
  function renameDiscussion(row) {
    const item = $('discussionSessions')?.querySelector('[data-group-id="' + row.id + '"]'); if (!item) return;
    renamingDiscussionId = row.id;
    const input = document.createElement('input'); input.className = 'session-rename-input'; input.value = row.title; input.maxLength = 120;
    input.setAttribute('aria-label', window.CamelliaI18n.t('Discussion topic'));
    item.querySelector('.session-item-text').replaceChildren(input); input.focus(); input.select();
    let done = false;
    async function finish(save) {
      if (done) return; done = true;
      try {
        if (save && input.value.trim() !== row.title) {
          const result = await window.dshDesktop.discussion('rename', { id: row.id, title: input.value });
          if (!result?.ok) throw new Error(result?.error || 'Could not rename discussion');
        }
      } catch (error) { setStatus(error.message); }
      finally { renamingDiscussionId = null; await loadDiscussions(); }
    }
    input.onclick = event => event.stopPropagation();
    input.onkeydown = event => { event.stopPropagation(); if (['Enter', 'Escape'].includes(event.key)) { event.preventDefault(); void finish(event.key === 'Enter'); } };
    input.onblur = () => void finish(true);
  }
  const unsubscribeDiscussions = navigation && window.dshDesktop.onDiscussionEvent?.(() => {
    clearTimeout(discussionTimer); discussionTimer = setTimeout(loadDiscussions, 100);
  });
  window.addEventListener('beforeunload', () => { unsubscribeDiscussions?.(); clearTimeout(discussionTimer); });
  function markReplyRead(id, at = Date.now()) {
    if (!id) return;
    void window.dshDesktop.conversationCommand({ engine: harnessId, action: 'mark-reply-read', payload: { id, at } })
      .then(result => { if (!result.ok) throw new Error(result.error); })
      .catch(error => setStatus('Could not mark reply read: ' + error.message));
    const session = sessionHistory.find(entry => entry.id === id);
    if (session) session.unread = false;
    $('sessionList').querySelectorAll('[data-sid]').forEach(item => {
      if (item.dataset.sid !== id) return;
      item.classList.remove('unread');
      if (session) updateDraftStatus(item, session);
    });
  }
  // ---------- Workspaces and session history ----------
  const SIDEBAR_ICONS = {
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  const SESSION_ENGINE_NAMES = {
    claude: 'Claude Code', codex: 'Codex CLI', dsh: 'DeepSeek Harness',
    kimi: 'Kimi Code', antigravity: 'Antigravity', grok: 'Grok Build',
  };
  function sidebarIcon(name) {
    return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + SIDEBAR_ICONS[name] + '</svg>';
  }
  function relTime(ms) {
    const min = Math.max(0, Math.floor((Date.now() - ms) / 60000));
    if (min < 1) return "Just now";
    if (min < 60) return min + ' min ago';
    if (min < 1440) return Math.floor(min / 60) + ' hr ago';
    return Math.floor(min / 1440) + ' days ago';
  }
  function sessionHint(s) {
    const t = value => window.CamelliaI18n.t(value);
    const session = s ? sessionHistory.find(entry => entry.id === s.id) || s : null;
    const active = session ? session.id === context.sessionId : !context.sessionId;
    const engine = session?.currentEngine || harnessId;
    const workspaceId = session?.workspaceId || (active ? context.workspaceId : null);
    const folder = session?.cwd || session?.workspacePath
      || workspaces.find(workspace => workspace.id === workspaceId)?.path || '';
    const activity = session?.activity;
    const background = !activity && Boolean(session?.backgroundWork?.tasks?.length);
    const uncertain = background && session.backgroundWork.tasks.some(task => task.status === 'unknown');
    const unread = Boolean(session?.unread);
    const draft = sessionHasDraft(session);
    const parts = [];
    let tone = '';
    if (activity === 'permission') { parts.push(t('Needs approval')); tone = 'attention'; }
    else if (activity === 'question') { parts.push(t('Needs input')); tone = 'attention'; }
    else if (activity) { parts.push(t('Running')); tone = 'busy'; }
    else if (uncertain) { parts.push(t('Background status unknown')); tone = 'attention'; }
    else if (background) { parts.push(t('Background tasks')); tone = 'busy'; }
    else if (unread) { parts.push(t('Unread reply')); tone = 'unread'; }
    else if (draft) { parts.push(t('Draft')); tone = 'draft'; }
    if (unread && parts[0] !== t('Unread reply')) parts.push(t('Unread reply'));
    if (session?.pinned) {
      parts.push(t('Pinned'));
      if (!tone) tone = 'muted';
    }
    const status = parts.join(' · ');

    const card = document.createElement('div');
    card.className = 'session-hint';
    const head = document.createElement('div'), identity = document.createElement('div');
    head.className = 'session-hint-head'; identity.className = 'session-hint-identity';
    const mark = document.createElement('span'); mark.className = 'session-hint-engine-mark';
    if (SESSION_ENGINE_NAMES[engine]) {
      const image = document.createElement('img');
      image.src = '../../../assets/brands/' + (engine === 'dsh' ? 'deepseek' : engine) + (engine === 'codex' ? '.png' : '.svg');
      image.alt = '';
      mark.append(image);
    } else {
      mark.textContent = (engine || '?').slice(0, 1).toUpperCase();
    }
    const engineName = document.createElement('span');
    engineName.className = 'session-hint-engine';
    engineName.textContent = SESSION_ENGINE_NAMES[engine] || engine || '';
    identity.append(mark, engineName);
    head.append(identity);
    if (status) {
      const state = document.createElement('span');
      state.className = 'session-hint-state is-' + tone;
      state.textContent = status;
      head.append(state);
    }
    card.append(head);

    const pathRow = document.createElement('div');
    pathRow.className = 'session-hint-row is-path';
    pathRow.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + SIDEBAR_ICONS.folder + '</svg>';
    const path = document.createElement('span');
    path.textContent = folder || t('No workspace');
    pathRow.append(path);
    card.append(pathRow);

    const updated = Number(session?.mtimeMs) || (active ? Date.now() : 0);
    if (updated) {
      const timeRow = document.createElement('div');
      timeRow.className = 'session-hint-row';
      timeRow.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + SIDEBAR_ICONS.clock + '</svg>';
      const when = document.createElement('span');
      when.textContent = t('Updated {0}').replace('{0}',
        new Date(updated).toLocaleString(window.CamelliaI18n.locale, { dateStyle: 'medium', timeStyle: 'short' }));
      timeRow.append(when);
      card.append(timeRow);
    }
    return card;
  }
  function updateWorkspaceLabel() {
    $('newSessionBtn').disabled = contextBusy();
    const standaloneCreate = $('standaloneCreateBtn');
    if (standaloneCreate) standaloneCreate.disabled = contextBusy();
  }
  async function loadSessionHistory() {
    const seq = ++historyLoadSeq;
    try {
      const res = await chatApi.listSessions({ limits, activeSessionId: context.sessionId });
      if (seq !== historyLoadSeq) return false;
      if (!res.ok) throw new Error(res.error);
      sessionHistory = res.sessions.map(session => ({ ...session,
        unread: session.id !== context.sessionId && session.lastReplyAt > (session.replyReadAt || 0) }));
      workspaces = res.workspaces;
      pagination = res.pagination;
      const active = sessionHistory.find((s) => s.id === context.sessionId);
      if (active && canReadReply() && active.lastReplyAt > (active.replyReadAt || 0)) markReplyRead(active.id, active.lastReplyAt);
      if (active) context.workspaceId = active.workspaceId || null;
      if (context.workspaceId && !workspaces.some((w) => w.id === context.workspaceId)) context.workspaceId = null;
      renderSessionSidebar();
      if (!discussionsLoaded) void loadDiscussions();
      return true;
    } catch (err) {
      setStatus("Could not load session: " + err.message);
      return false;
    }
  }
  function sidebarButton(icon, label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-more';
    button.dataset.i18nAttrs = 'title aria-label'; button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = sidebarIcon(icon);
    button.addEventListener('click', (e) => { e.stopPropagation(); onClick(button); });
    return button;
  }
  function appendGroup(list, label, button) {
    const group = document.createElement('div');
    group.className = 'sb-group sb-flex';
    group.dataset.i18n = ''; group.textContent = label;
    if (button) group.appendChild(button);
    list.appendChild(group);
    return group;
  }
  function sessionHasDraft(session) {
    return Boolean(hasDraft(session ? session.id : null));
  }
  function currentSidebarKey() {
    return JSON.stringify([sessionHistory, workspaces, pagination, importableCount,
      context.sessionId, context.workspaceId, $('headerTitle').textContent, discussionVisible(), getDiscussionId(),
      discussionGroups, harnessId, window.CamelliaI18n.language, Math.floor(Date.now() / 60000),
      hasDraft(null), sessionHistory.map(sessionHasDraft)]);
  }
  function renderSessionSidebar(force = false) {
    if (drag?.active || renamingDiscussionId || renamingWorkspaceId) return;
    const nextKey = currentSidebarKey();
    if (!force && nextKey === sidebarRenderKey) { updateWorkspaceLabel(); return; }
    sidebarRenderKey = nextKey;
    const list = $('sessionList');
    const scroll = list.scrollTop;
    list.replaceChildren();
    if (importableCount > 0) {
      const hint = document.createElement('button');
      hint.type = 'button';
      hint.className = 'import-hint';
      hint.innerHTML = '<span data-i18n></span><span class="import-dismiss" role="button" aria-label="Dismiss">×</span>';
      hint.querySelector('span[data-i18n]').textContent = importableCount + ' local Codex sessions can be imported';
      hint.addEventListener('click', () => void openImportDialog());
      hint.querySelector('.import-dismiss').addEventListener('click', (e) => { e.stopPropagation(); importableCount = 0; renderSessionSidebar(); });
      list.appendChild(hint);
    }
    const sessions = sessionHistory.slice();
    if (context.sessionId && !sessions.some((s) => s.id === context.sessionId)) {
      sessions.unshift({ id: context.sessionId, title: $('headerTitle').textContent, workspaceId: context.workspaceId, mtimeMs: Date.now() });
    }
    const pinned = sessions.filter((s) => s.pinned);
    const groupedSessions = new Map();
    for (const s of sessions) {
      const key = s.workspaceId || null;
      if (!groupedSessions.has(key)) groupedSessions.set(key, []);
      groupedSessions.get(key).push(s);
    }
    if (pinned.length) {
      appendGroup(list, "Pinned").dataset.dropGroup = 'pinned';
      pinned.forEach((s) => list.appendChild(makeSessionItem(s)));
      appendMore(list, 'pinned');
    }
    const add = sidebarButton('plus', "Add workspace", () => openWorkspaceDialog());
    add.id = 'wsCreateBtn';
    appendGroup(list, 'Workspaces', add);
    for (const ws of workspaces) {
      const workspaceSessions = groupedSessions.get(ws.id) || [];
      const section = document.createElement('section');
      section.dataset.workspaceId = ws.id;
      section.dataset.dropGroup = ws.id;
      section.setAttribute('aria-label', ws.name);
      const row = document.createElement('div');
      row.className = 'session-item ws-row' + (ws.collapsed ? ' collapsed' : '') + (context.workspaceId === ws.id ? ' active' : '') + (ws.missing ? ' missing' : '');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.setAttribute('aria-expanded', String(!ws.collapsed));
      row.innerHTML = '<span class="ws-chev">' + sidebarIcon('chevron') + '</span>' + sidebarIcon('folder') + '<span class="session-item-text ws-name"></span><span class="ws-count"></span>';
      row.querySelector('.ws-name').textContent = ws.name;
      if (ws.missing) {
        const missing = document.createElement('span');
        missing.className = 'ws-missing-label'; missing.dataset.i18n = '';
        missing.textContent = 'Folder not found';
        row.querySelector('.ws-name').appendChild(missing);
      }
      row.querySelector('.ws-count').textContent = ws.sessionCount || '';
      const toggle = async () => {
        const res = await runMetaOp({ op: 'toggle-collapse', workspaceId: ws.id });
        if (res) await loadSessionHistory();
      };
      row.addEventListener('click', () => void toggle());
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void toggle(); }
      });
      const addSession = ws.missing
        ? sidebarButton('folder', 'Relocate folder…', () => openWorkspaceDialog(ws, 'relocate'))
        : sidebarButton('plus', 'New session in ' + ws.name, () => void newSession(ws.id));
      if (ws.missing) addSession.classList.add('ws-relocate');
      row.appendChild(addSession);
      row.appendChild(sidebarButton('more', ws.name + " workspace actions", (button) => openWorkspaceActions(button, ws)));
      section.appendChild(row);
      if (!ws.collapsed) {
        const children = document.createElement('div');
        children.className = 'ws-children';
        const grouped = workspaceSessions.filter((s) => !s.pinned);
        if (!context.sessionId && context.workspaceId === ws.id) children.appendChild(makeSessionItem(null));
        grouped.forEach((s) => children.appendChild(makeSessionItem(s)));
        appendMore(children, ws.id);
        if (!children.childElementCount) {
          const empty = document.createElement('div');
          empty.dataset.i18n = ''; empty.className = 'ws-empty';
          empty.textContent = workspaceSessions.length ? "Session appears in Pinned" : "No sessions. Click + to start.";
          children.appendChild(empty);
        }
        section.appendChild(children);
      }
      list.appendChild(section);
    }
    if (!workspaces.length) {
      const empty = document.createElement('button');
      empty.type = 'button';
      empty.dataset.i18n = ''; empty.className = 'ws-create-link';
      empty.textContent = "Add a folder as a workspace";
      empty.addEventListener('click', () => openWorkspaceDialog());
      list.appendChild(empty);
    }
    const standaloneCreate = sidebarButton('plus', "New standalone session", () => void newSession(null));
    standaloneCreate.id = 'standaloneCreateBtn';
    appendGroup(list, "Standalone sessions", standaloneCreate).dataset.dropGroup = 'recent';
    const independent = document.createElement('div');
    independent.id = 'independentSessions';
    independent.dataset.dropGroup = 'recent';
    if (!discussionVisible() && !context.sessionId && !context.workspaceId) independent.appendChild(makeSessionItem(null));
    (groupedSessions.get(null) || []).filter((s) => !s.pinned).forEach((s) => independent.appendChild(makeSessionItem(s)));
    appendMore(independent, 'recent');
    if (!independent.childElementCount) {
      const empty = document.createElement('div');
      empty.dataset.i18n = ''; empty.className = 'ws-empty';
      empty.textContent = "Choose New session to start a standalone conversation";
      independent.appendChild(empty);
    }
    list.appendChild(independent);
    if (navigation && openDiscussions) renderDiscussionSection(list);
    list.scrollTop = scroll;
    updateWorkspaceLabel();
  }
  function renderDiscussionSection(list) {
    if (renamingDiscussionId) return;
    const discussions = document.createElement('div'); discussions.id = 'discussionSessions';
    for (const row of discussionGroups) discussions.appendChild(navigation.discussionRow(row, {
      open: id => openDiscussions({ id }), actions: discussionActions, activeId: getDiscussionId(),
    }));
    if (!discussions.childElementCount) {
      const empty = document.createElement('div'); empty.className = 'ws-empty'; empty.dataset.i18n = ''; empty.textContent = 'No discussions. Click + to start.'; discussions.appendChild(empty);
    }
    const section = navigation.section({ key: 'discussions', title: 'Agent discussions (beta)', content: discussions,
      add: () => openDiscussions({ intent: 'create' }), addId: 'newDiscussionBtn' });
    const previous = list.querySelector('[data-nav-section=discussions]');
    if (previous) previous.replaceWith(section); else list.appendChild(section);
  }
  function appendMore(container, group) {
    const page = pagination[group];
    if (!page?.hasMore) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-more'; button.dataset.i18n = '';
    button.dataset.group = group;
    button.textContent = `Load more (${page.loaded} / ${page.total})`;
    button.addEventListener('click', async () => {
      button.disabled = true;
      limits[group] = page.loaded + 60;
      if (!await loadSessionHistory()) button.disabled = false;
    });
    container.appendChild(button);
  }
  function updateDraftStatus(item, session) {
    const t = value => window.CamelliaI18n?.t?.(value) || value;
    const activity = session?.activity;
    const background = !activity && Boolean(session?.backgroundWork?.tasks?.length);
    const uncertain = background && session.backgroundWork.tasks.some(task => task.status === 'unknown');
    const unread = Boolean(session?.unread);
    const draft = sessionHasDraft(session);
    const parts = [];
    let tone = '';
    if (activity === 'permission') { parts.push(t('Needs approval')); tone = 'attention'; }
    else if (activity === 'question') { parts.push(t('Needs input')); tone = 'attention'; }
    else if (activity) { parts.push(t('Running')); tone = 'busy'; }
    else if (uncertain) { parts.push(t('Background status unknown')); tone = 'attention'; }
    else if (background) { parts.push(t('Background tasks')); tone = 'busy'; }
    else if (unread) { parts.push(t('Unread reply')); tone = 'unread'; }
    else if (draft) { parts.push(t('Draft')); tone = 'draft'; }
    if (unread && parts[0] !== t('Unread reply')) parts.push(t('Unread reply'));
    if (session?.pinned) parts.push(t('Pinned'));
    const status = item.querySelector('.session-item-time');
    status.textContent = parts.join(' · ') || (session ? t(relTime(session.mtimeMs)) : t('Now'));
    status.classList.toggle('is-unread', tone === 'unread');
    status.classList.toggle('is-draft', tone === 'draft');
  }
  function draftChanged(key) {
    const id = String(key || '').replace(/^draft:/, ''), newDraft = !context.sessionId && id === context.draftId;
    const item = $('sessionList').querySelector(newDraft ? '#sessionCurrent' : '[data-sid="' + CSS.escape(id) + '"]');
    if (!item) return;
    updateDraftStatus(item, newDraft ? null : sessionHistory.find(session => session.id === id) || { id });
    sidebarRenderKey = currentSidebarKey();
  }
  function makeSessionItem(s) {
    const active = s ? s.id === context.sessionId : !context.sessionId;
    const item = document.createElement('div');
    item.className = 'session-item' + (active ? ' active' : '');
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
    if (active) item.setAttribute('aria-current', 'true');
    if (s) { item.dataset.history = '1'; item.dataset.sid = s.id; item.dataset.dropGroup = s.pinned ? 'pinned' : s.workspaceId || 'recent'; }
    else item.id = 'sessionCurrent';
    const title = s ? s.title : $('headerTitle').textContent;
    const hintPath = s ? (s.cwd || s.workspacePath || '') : (workspaces.find(workspace => workspace.id === context.workspaceId)?.path || '');
    if (hintPath) item.title = hintPath;
    item.dataset.tooltipPlacement = 'right';
    window.CamelliaTooltip?.bind?.(item, () => sessionHint(s));
    item.innerHTML = sidebarIcon('chat') + '<span class="session-item-text"><span></span></span><span class="session-unread" title="Unread agent reply" aria-label="Unread agent reply" data-i18n-attrs="title aria-label"></span><span class="session-item-time" data-i18n></span>';
    item.classList.toggle('unread', Boolean(s?.unread));
    const titleLabel = item.querySelector('.session-item-text > span');
    // Never translate a saved session name, even if it matches a UI label.
    if (!s || !title) titleLabel.dataset.i18n = '';
    titleLabel.textContent = s ? title || '(Empty session)' : 'New session';
    if (s?.showOrigin && s.origin) {
      const badge = document.createElement('span'); badge.className = 'session-origin'; badge.dataset.i18n = '';
      badge.textContent = s.origin === harnessId ? 'Created here' : 'Created in ' + s.origin;
      item.querySelector('.session-item-text').appendChild(badge);
    }
    const activity = s?.activity;
    const background = !activity && Boolean(s?.backgroundWork?.tasks?.length);
    const uncertain = background && s.backgroundWork.tasks.some(task => task.status === 'unknown');
    item.dataset.activity = activity || '';
    item.dataset.background = uncertain ? 'unknown' : background ? 'running' : '';
    updateDraftStatus(item, s);
    const open = () => {
      const wrongHarness = Boolean(s?.currentEngine && s.currentEngine !== harnessId);
      if (s && (discussionOpening() || s.id !== context.sessionId || wrongHarness || ['permission', 'question'].includes(s.activity)))
        void openHistorySession(s.id);
      else input.focus();
    };
    item.addEventListener('click', open);
    item.addEventListener('keydown', (e) => {
      if (e.target !== item) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    const showActions = (button, position) => {
      openSessionActions(button, item, s, position);
    };
    const moreButton = sidebarButton('more', "Session actions", showActions);
    item.appendChild(moreButton);
    item.addEventListener('contextmenu', (event) => {
      if (event.target.closest('input, textarea, [contenteditable]')) return;
      event.preventDefault();
      event.stopPropagation();
      showActions(moreButton, { x: event.clientX, y: event.clientY });
    });
    return item;
  }
  async function runMetaOp(payload) {
    try {
      const res = await chatApi.metaOp(payload);
      if (!res.ok) throw new Error(res.error);
      return res;
    } catch (err) { setStatus(err.message); return null; }
  }
  function openWorkspaceActions(anchor, ws) {
    const platform = window.dshDesktop.platform;
    const openFolderLabel = platform === 'darwin' ? 'Open in Finder'
      : platform === 'win32' ? 'Open in File Explorer' : 'Open in file manager';
    openActionMenu(anchor, [
      { label: "New session in this workspace", disabled: contextBusy(), run: () => ws.missing ? openWorkspaceDialog(ws, 'relocate') : void newSession(ws.id) },
      { label: openFolderLabel, disabled: ws.missing || !ws.path, run: async () => {
        try {
          const result = await window.dshDesktop.openFileExternally(ws.path);
          if (!result?.ok) throw new Error(result?.error || 'Could not open the folder.');
        } catch (error) {
          await loadSessionHistory();
          setStatus(error.message);
        }
      } },
      { label: 'Open in VS Code', disabled: ws.missing || !ws.path, run: async () => {
        try {
          const result = await window.dshDesktop.openInVSCode(ws.path);
          if (!result?.ok) throw new Error(result?.error || 'Could not open the workspace in VS Code.');
        } catch (error) {
          await loadSessionHistory();
          setStatus(window.CamelliaI18n.t(error.message));
        }
      } },
      { label: "Rename workspace", run: () => startWorkspaceRename(ws) },
      { label: 'Relocate folder…', disabled: contextBusy(), run: () => openWorkspaceDialog(ws, 'relocate') },
      { label: "Remove workspace (keep sessions)", disabled: contextBusy(), run: () => removeWorkspace(ws, false) },
      { label: "Remove workspace (archive sessions)", disabled: contextBusy(), run: () => removeWorkspace(ws, true) },
    ]);
  }
  function clearDropIndicator() {
    $('sessionList').querySelectorAll('.session-drop-before, .session-drop-after, .session-drop-group').forEach(element => {
      element.classList.remove('session-drop-before', 'session-drop-after', 'session-drop-group');
    });
    $('sessionList').querySelectorAll('[data-sid]').forEach(item => item.style.removeProperty('--session-drag-offset'));
  }
  function dragMotionDuration(duration) {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : duration;
  }
  function createDragPreview() {
    const rect = drag.item.getBoundingClientRect();
    const preview = document.createElement('div');
    preview.className = 'session-drag-preview';
    preview.setAttribute('aria-hidden', 'true');
    preview.inert = true;
    preview.style.width = rect.width + 'px';
    const card = drag.item.cloneNode(true);
    card.removeAttribute('id'); card.removeAttribute('data-sid'); card.removeAttribute('data-drop-group');
    card.removeAttribute('aria-current'); card.removeAttribute('role'); card.removeAttribute('tabindex');
    card.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'));
    card.className = 'session-item session-drag-card';
    card.style.height = rect.height + 'px';
    preview.appendChild(card);
    document.body.appendChild(preview);
    drag.preview = preview;
    drag.offsetX = drag.x - rect.left; drag.offsetY = drag.y - rect.top;
    drag.origin = rect;
    drag.scrollTop = $('sessionList').scrollTop;
    drag.dropRects = [...$('sessionList').querySelectorAll(drag.workspaceId ? 'section[data-workspace-id]' : '[data-drop-group]')].map(element => ({ element, rect: element.getBoundingClientRect() }));
    positionDragPreview();
    card.animate([{ transform: 'scale(1)', opacity: .8 }, { transform: 'scale(1.035)', opacity: 1 }],
      { duration: dragMotionDuration(220), easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
  function positionDragPreview() {
    drag.preview.style.transform = `translate3d(${drag.x - drag.offsetX}px, ${drag.y - drag.offsetY}px, 0)`;
  }
  function sessionGapTarget(hit, scrollDelta) {
    // The margins between cards belong to their insertion slots too. Without
    // this, a gap hits the workspace container and loses the row position.
    if (hit?.element.dataset.sid) return hit;
    const rows = drag.dropRects.filter(candidate => candidate.element.dataset.sid && candidate.element.dataset.sid !== drag.sessionId);
    const distance = candidate => Math.max(candidate.rect.top - scrollDelta - drag.y, drag.y - candidate.rect.bottom + scrollDelta, 0);
    const nearest = rows.reduce((best, candidate) => !best || distance(candidate) < distance(best) ? candidate : best, null);
    const group = hit?.element.dataset.dropGroup || (nearest && distance(nearest) <= 12 ? nearest.element.dataset.dropGroup : null);
    if (!group) return hit;
    const groupRows = rows.filter(candidate => candidate.element.dataset.dropGroup === group);
    if (!groupRows.length || drag.y < groupRows[0].rect.top - scrollDelta - 12
        || drag.y > groupRows.at(-1).rect.bottom - scrollDelta + 12) return hit;
    return groupRows.find(candidate => drag.y < candidate.rect.top - scrollDelta + candidate.rect.height / 2) || groupRows.at(-1);
  }
  function updateDropTarget() {
    const list = $('sessionList');
    const bounds = list.getBoundingClientRect();
    const scrollDelta = list.scrollTop - drag.scrollTop;
    let hit = null;
    if (drag.x >= bounds.left && drag.x <= bounds.right && drag.y >= bounds.top && drag.y <= bounds.bottom) {
      for (const candidate of drag.dropRects) {
        const rect = candidate.rect;
        if (drag.x >= rect.left && drag.x <= rect.right && drag.y >= rect.top - scrollDelta && drag.y <= rect.bottom - scrollDelta) hit = candidate;
      }
      if (!drag.workspaceId) hit = sessionGapTarget(hit, scrollDelta);
    }
    const isSource = drag.workspaceId ? hit?.element.dataset.workspaceId === drag.workspaceId : hit?.element.dataset.sid === drag.sessionId;
    const hovered = isSource ? null : hit?.element;
    const targetSessionId = hovered?.dataset.sid;
    const placement = hit && drag.y < hit.rect.top - scrollDelta + hit.rect.height / 2 ? 'before' : 'after';
    if (drag.targetElement === hovered && (!hovered || drag.target?.placement === placement)) return;
    clearDropIndicator();
    drag.target = null; drag.targetElement = hovered;
    if (!hovered) return;
    if (drag.workspaceId) {
      hovered.classList.add('session-drop-' + placement);
      drag.target = { targetWorkspaceId: hovered.dataset.workspaceId, placement };
      return;
    }
    hovered.classList.add(targetSessionId ? 'session-drop-' + placement : 'session-drop-group');
    drag.target = { group: hovered.dataset.dropGroup, targetSessionId, placement };
    if (targetSessionId) {
      const siblings = [...hovered.parentElement.children].filter(element => element.dataset.sid && element.dataset.dropGroup === hovered.dataset.dropGroup);
      const split = siblings.indexOf(hovered) + (placement === 'after' ? 1 : 0);
      siblings.forEach((element, index) => {
        if (element !== drag.item) element.style.setProperty('--session-drag-offset', index < split ? '-5px' : '5px');
      });
    }
  }
  function animateDrag(time = performance.now()) {
    if (!drag?.active) return;
    const list = $('sessionList');
    const rect = list.getBoundingClientRect();
    if (drag.x >= rect.left && drag.x <= rect.right && drag.y >= rect.top && drag.y <= rect.bottom) {
      const distance = drag.y < rect.top + 32 ? drag.y - rect.top - 32 : drag.y > rect.bottom - 32 ? drag.y - rect.bottom + 32 : 0;
      const elapsed = drag.lastFrame === undefined ? 16 : Math.min(32, time - drag.lastFrame);
      list.scrollTop += distance * elapsed / 64;
    }
    drag.lastFrame = time;
    positionDragPreview();
    updateDropTarget();
    drag.frame = requestAnimationFrame(animateDrag);
  }
  function finishDrag(commit = false) {
    if (!drag) return;
    const finished = drag;
    drag = null;
    clearTimeout(finished.timer);
    cancelAnimationFrame(finished.frame);
    if (!finished.active) return;
    const destination = commit && finished.target ? finished.targetElement : finished.item;
    const rect = destination?.getBoundingClientRect() || finished.origin;
    const preview = finished.preview;
    const animation = preview.animate([
      { transform: preview.style.transform, opacity: 1 },
      { transform: `translate3d(${rect.left}px, ${rect.top}px, 0)`, opacity: 0 },
    ], { duration: dragMotionDuration(180), easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' });
    animation.finished.then(() => preview.remove(), () => preview.remove());
    suppressClickUntil = Date.now() + 350;
    finished.item.classList.remove('session-dragging');
    finished.section?.classList.remove('session-dragging');
    document.body.classList.remove('session-drag-active');
    if (finished.item.hasPointerCapture(finished.pointerId)) finished.item.releasePointerCapture(finished.pointerId);
    clearDropIndicator();
    renderSessionSidebar();
    if (commit && finished.target) void (async () => {
      const operation = finished.workspaceId
        ? { op: 'move-workspace', workspaceId: finished.workspaceId }
        : { op: 'move-session', sessionId: finished.sessionId };
      const result = await runMetaOp({ ...operation, ...finished.target });
      if (result) await loadSessionHistory();
    })();
  }
  const sessionList = $('sessionList');
  sessionList.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.isPrimary === false || drag || contextBusy()) return;
    if (event.target.closest('button, input, textarea, [contenteditable]')) return;
    const item = event.target.closest('[data-sid], .ws-row');
    if (!item) return;
    const section = item.matches('.ws-row') ? item.closest('section[data-workspace-id]') : null;
    drag = { item, section, workspaceId: section?.dataset.workspaceId, sessionId: item.dataset.sid, pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false };
    drag.timer = setTimeout(() => {
      if (!drag || !item.isConnected || contextBusy()) { finishDrag(); return; }
      drag.active = true;
      closePops();
      window.getSelection()?.removeAllRanges();
      item.setPointerCapture(drag.pointerId);
      createDragPreview();
      (section || item).classList.add('session-dragging');
      document.body.classList.add('session-drag-active');
      animateDrag();
    }, 350);
  });
  window.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!drag.active && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 6) { finishDrag(); return; }
    drag.x = event.clientX; drag.y = event.clientY;
    if (drag.active) { event.preventDefault(); updateDropTarget(); }
  }, { passive: false });
  window.addEventListener('pointerup', event => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (drag.active) { drag.x = event.clientX; drag.y = event.clientY; updateDropTarget(); }
    finishDrag(true);
  });
  window.addEventListener('pointercancel', () => finishDrag());
  window.addEventListener('blur', () => finishDrag());
  window.addEventListener('resize', () => finishDrag());
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && drag) { event.preventDefault(); finishDrag(); }
  }, true);
  sessionList.addEventListener('lostpointercapture', () => finishDrag());
  sessionList.addEventListener('dragstart', event => event.preventDefault());
  sessionList.addEventListener('click', event => {
    if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  sessionList.addEventListener('contextmenu', event => {
    if (drag?.active) { event.preventDefault(); event.stopImmediatePropagation(); }
    else finishDrag();
  }, true);
  async function removeWorkspace(ws, archiveSessions) {
    if (!canChangeContext()) return;
    const res = await runMetaOp({ op: 'delete-workspace', id: ws.id, archiveSessions });
    if (!res) return;
    if (context.workspaceId === ws.id) context.workspaceId = null;
    if (archiveSessions && context.sessionId && res.meta.archived[context.sessionId]) await newSession(null);
    await loadSessionHistory();
    setStatus(archiveSessions ? "Workspace removed. Sessions were archived and files were kept." : "Workspace removed. Sessions and files were kept.");
  }
  function openSessionActions(anchor, item, s, position) {
    if (!s) {
      openActionMenu(anchor, [
        { label: "Change workspace…", disabled: contextBusy(), run: () => openWorkspacePicker(anchor, position) },
      ], position);
      return;
    }
    openActionMenu(anchor, [
      { label: "Rename", run: () => startInlineRename(item, s) },
      { label: s.pinned ? "Unpin" : "Pin session", run: async () => {
        if (await runMetaOp({ op: 'toggle-pin', sessionId: s.id })) await loadSessionHistory();
      } },
      ...(canFork(s) ? [{ label: "Fork session", disabled: contextBusy(), run: () => void forkSession(s) }] : []),
      ...(s.imported ? [{ label: "Sync from Codex desktop", run: () => openSyncDialog(s) }] : []),
      { label: "Archive session", disabled: contextBusy(), run: () => void archiveSession(s) },
      { label: "Delete conversation", danger: true, disabled: contextBusy(), run: () => confirmDeleteSession(s) },
    ], position);
  }
  function openWorkspacePicker(anchor, position) {
    const selected = context.workspaceId;
    openActionMenu(anchor, [
      { label: "No workspace · Standalone session", current: !selected, disabled: contextBusy(), run: () => void assignWorkspace(null) },
      ...workspaces.map((ws) => ({ label: ws.name, title: ws.path, localize: false, current: selected === ws.id, disabled: contextBusy(), run: () => void assignWorkspace(ws.id) })),
      { label: "Add workspace…", run: () => openWorkspaceDialog() },
    ], position);
  }
  async function assignWorkspace(workspaceId) {
    if (!canChangeContext()) return;
    context.workspaceId = workspaceId;
    const ws = workspaces.find((w) => w.id === workspaceId);
    if (ws && ws.collapsed) await runMetaOp({ op: 'toggle-collapse', workspaceId });
    await loadSessionHistory();
    setStatus(workspaceId ? "Moved to workspace. The next message will run in that folder." : "Session is now standalone");
  }

  let editingWorkspace = null;
  let workspaceDialogMode = 'create';
  let workspaceReturnFocus = null;
  function inlineNameField(value, label) {
    const input = document.createElement('input');
    input.className = 'session-rename-input';
    input.value = value;
    input.maxLength = 120;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', label);
    return input;
  }
  function startWorkspaceRename(ws) {
    if (renamingWorkspaceId === ws.id) {
      renamingWorkspaceInput?.focus();
      return;
    }
    const section = $('sessionList').querySelector('section[data-workspace-id="' + ws.id + '"]');
    const row = section?.querySelector('.ws-row'), name = row?.querySelector('.ws-name');
    if (!row || !name) return;
    const field = inlineNameField(ws.name, 'Workspace name');
    renamingWorkspaceId = ws.id;
    renamingWorkspaceInput = field;
    name.replaceWith(field);
    row.classList.add('renaming');
    startWorkspaceRenameEditor(ws, field);
  }
  function startWorkspaceRenameEditor(ws, input) {
    let done = false;
    let cancelled = false;
    let composing = false;
    const finish = async save => {
      if (done) return;
      if (!save) {
        done = true;
        cancelled = true;
        renamingWorkspaceId = null;
        if (renamingWorkspaceInput === input) renamingWorkspaceInput = null;
        input.replaceWith(Object.assign(document.createElement('span'), { className: 'session-item-text ws-name', textContent: ws.name }));
        return;
      }
      const value = input.value.trim();
      const original = ws.name;
      try {
        if (save && value && value !== original) {
          const res = await chatApi.metaOp({ op: 'rename-workspace', id: ws.id, name: value });
          if (!res.ok) throw new Error(res.error);
          setStatus('Workspace renamed');
        }
        done = true;
        renamingWorkspaceId = null;
        if (renamingWorkspaceInput === input) renamingWorkspaceInput = null;
        await loadSessionHistory();
      } catch (error) {
        setStatus(error.message);
        input.focus();
        input.select();
      }
    };
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('pointerdown', event => event.stopPropagation());
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => { composing = false; });
    input.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing || composing) return;
      if (event.key === 'Enter') { event.preventDefault(); void finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); void finish(false); }
    });
    input.addEventListener('blur', () => { if (!cancelled) void finish(true); });
    input.focus();
    input.select();
  }
  function openWorkspaceDialog(ws = null, mode = 'create') {
    closePops();
    editingWorkspace = ws;
    workspaceDialogMode = mode;
    const relocating = mode === 'relocate';
    workspaceReturnFocus = document.activeElement;
    $('wsDialogTitle').textContent = relocating ? 'Relocate workspace folder' : 'Add workspace';
    $('wsName').value = ws ? ws.name : '';
    $('wsName').disabled = relocating;
    $('wsNameField').hidden = relocating;
    $('wsPath').value = ws ? ws.path : '';
    $('wsPath').disabled = false;
    $('wsPathField').hidden = false;
    $('wsHint').hidden = false;
    $('wsHint').textContent = relocating
      ? 'Choose the renamed or moved folder. Existing conversations will use its new location.'
      : 'Sessions run in this folder. You can move them out to make them standalone.';
    $('wsError').textContent = '';
    $('wsCreate').textContent = relocating ? 'Save' : 'Add';
    $('wsMask').classList.add('visible');
    (relocating ? $('wsPath') : $('wsName')).focus();
  }
  function closeWorkspaceDialog() {
    if ($('wsCreate').disabled) return;
    $('wsMask').classList.remove('visible');
    if (workspaceReturnFocus && workspaceReturnFocus.isConnected) workspaceReturnFocus.focus();
    else $('input').focus();
  }
  $('wsCancel').addEventListener('click', closeWorkspaceDialog);
  $('deleteCancel').addEventListener('click', closeDeleteDialog);
  $('deleteMask').addEventListener('click', (e) => { if (e.target === $('deleteMask')) closeDeleteDialog(); });
  $('deleteMask').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeDeleteDialog(); } });
  $('deleteConfirm').addEventListener('click', () => void deleteSessionConfirmed());
  $('wsMask').addEventListener('click', (e) => { if (e.target === $('wsMask')) closeWorkspaceDialog(); });
  $('wsMask').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeWorkspaceDialog(); }
    if (e.key === 'Tab') {
      const fields = [...$('wsForm').querySelectorAll('input:not(:disabled), button:not(:disabled)')].filter((el) => el.offsetParent);
      const first = fields[0], last = fields[fields.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  function defaultWorkspaceName() {
    if (!$('wsName').value.trim()) $('wsName').value = $('wsPath').value.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  }
  $('wsPath').addEventListener('change', defaultWorkspaceName);
  $('wsBrowse').addEventListener('click', async () => {
    try {
      const res = await window.dshDesktop.pickFile({ kind: 'directory', title: "Choose workspace folder" });
      if (res.canceled) return;
      $('wsPath').value = res.path;
      defaultWorkspaceName();
    } catch (err) { $('wsError').textContent = err.message; }
  });
  $('wsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('wsCreate').disabled) return;
    $('wsCreate').disabled = true;
    $('wsError').textContent = '';
    try {
      const payload = workspaceDialogMode === 'relocate'
        ? { op: 'relocate-workspace', id: editingWorkspace.id, path: $('wsPath').value.trim() }
        : { op: 'create-workspace', name: $('wsName').value.trim(), path: $('wsPath').value.trim() };
      const res = await chatApi.metaOp(payload);
      if (!res.ok) throw new Error(res.error);
      if (!editingWorkspace && !context.sessionId && !contextBusy()) context.workspaceId = res.workspace.id;
      $('wsCreate').disabled = false;
      closeWorkspaceDialog();
      await loadSessionHistory();
      setStatus(workspaceDialogMode === 'relocate' ? 'Workspace folder relocated' : "Workspace added");
    } catch (err) { $('wsError').textContent = err.message; }
    finally { $('wsCreate').disabled = false; }
  });
  function startInlineRename(item, s) {
    const titleEl = item.querySelector('.session-item-text > span');
    const inputEl = document.createElement('input');
    inputEl.className = 'session-rename-input';
    inputEl.value = s.title === "(Empty session)" ? '' : s.title;
    titleEl.replaceWith(inputEl);
    inputEl.focus();
    inputEl.select();
    let done = false;
    const commit = async (save) => {
      if (done) return;
      done = true;
      if (save) {
        try {
          const res = await chatApi.renameSession({ id: s.id, title: inputEl.value.trim() });
          if (!res.ok) throw new Error(res.error);
          if (context.sessionId === s.id && inputEl.value.trim()) $('headerTitle').textContent = inputEl.value.trim();
          setStatus("Session renamed");
        } catch (err) { setStatus(err.message); }
      }
      if (await loadSessionHistory()) renderSessionSidebar(true);
    };
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void commit(true); }
      else if (e.key === 'Escape') { e.preventDefault(); void commit(false); }
      e.stopPropagation();
    });
    inputEl.addEventListener('blur', () => void commit(true));
    inputEl.addEventListener('click', (e) => e.stopPropagation());
  }
  // Conversations belong to their workspace, or to the standalone group.
  // Pinning only reorders a conversation, so a pinned one still navigates
  // inside the workspace it belongs to.
  function sidebarGroupKey(entry) {
    return entry.workspaceId || 'recent';
  }
  // Neighboring conversation of the same workspace, so archiving the open one
  // keeps the user there. Prefers the next conversation in the list, then the
  // previous one, loading another history page first when the next one is not
  // on this page yet. Reports null when the workspace holds no other one.
  async function adjacentSession(session, loadMore = true) {
    const key = sidebarGroupKey(session);
    const section = sessionHistory.filter((entry) => sidebarGroupKey(entry) === key);
    const index = section.findIndex((entry) => entry.id === session.id);
    if (index < 0) return null;
    if (section[index + 1]) return section[index + 1];
    const page = pagination[key];
    if (loadMore && page?.hasMore) {
      limits[key] = page.loaded + 60;
      if (await loadSessionHistory()) {
        if (sessionHistory.some(entry => entry.id === session.id)) return adjacentSession(session, false);
        // A phone may have removed the current row before this page loads.
        // The first newly loaded row follows it in this workspace.
        const known = new Set(section.map(entry => entry.id));
        return sessionHistory.find(entry => sidebarGroupKey(entry) === key && !known.has(entry.id)) || section[index - 1] || null;
      }
    }
    return section[index - 1] || null;
  }
  async function archivedChanged(id, archived) {
    if (!archived || context.sessionId !== id) { await loadSessionHistory(); return; }
    try {
      const session = sessionHistory.find(entry => entry.id === id) || { id, workspaceId: context.workspaceId };
      const neighbor = await adjacentSession(session);
      await loadSessionHistory();
      // A list refresh must not undo navigation made while it was in flight.
      if (context.sessionId !== id) return;
      if (neighbor && sessionHistory.some(entry => entry.id === neighbor.id)) await openHistorySession(neighbor.id);
      // The neighbor load can be superseded by a conversation the user opened
      // meanwhile. Only fall back to a draft while the archived conversation
      // is still shown (or its failed neighbor load left the page empty).
      if (context.sessionId === id || context.sessionId == null) await newSession(session.workspaceId || null);
      setStatus('Session archived');
    } catch (error) { setStatus(error.message); }
  }
  async function archiveSession(s) {
    if (!canChangeContext()) return;
    try {
      const wasOpen = context.sessionId === s.id;
      const neighbor = wasOpen ? await adjacentSession(s) : null;
      const res = await chatApi.archiveSession({ id: s.id, archived: true });
      if (!res.ok) throw new Error(res.error);
      await loadSessionHistory();
      // Archiving the open conversation continues with its neighbor. When the
      // workspace has no conversation left, its new-session page opens instead;
      // standalone conversations reuse the standalone section. A conversation
      // the user opened while the archive was in flight wins over this
      // continuation, which must not replace it with a fresh draft.
      if (wasOpen && context.sessionId === s.id) {
        // A neighbor still in the list opens here; a shared conversation owned
        // by another engine still switches engines instead of opening a draft.
        const openable = neighbor && sessionHistory.some((entry) => entry.id === neighbor.id);
        if (openable) await openHistorySession(neighbor.id);
        if (context.sessionId === s.id || context.sessionId == null) await newSession(s.workspaceId || null);
      }
      setStatus("Session archived");
    } catch (err) { setStatus(err.message); }
  }

  // Permanent delete of one conversation: transcript, metadata and native
  // binding all go away. Deleting the open one continues with the neighbor
  // (or a fresh draft), matching the archive flow.
  let deleteTarget = null, deleteReturnFocus = null;
  function closeDeleteDialog() {
    $('deleteMask').classList.remove('visible');
    deleteTarget = null;
    if (deleteReturnFocus && deleteReturnFocus.isConnected) deleteReturnFocus.focus();
    else input.focus();
  }
  function confirmDeleteSession(s) {
    if (!canChangeContext()) return;
    deleteTarget = s;
    deleteReturnFocus = document.activeElement;
    $('deleteTitle').textContent = s.title || window.CamelliaI18n.t('(Empty session)');
    $('deleteError').textContent = ''; $('deleteError').hidden = true;
    $('deleteConfirm').disabled = false;
    $('deleteMask').classList.add('visible');
    $('deleteCancel').focus();
  }
  async function deleteSessionConfirmed() {
    const s = deleteTarget;
    if (!s) return;
    const wasOpen = context.sessionId === s.id;
    const neighbor = wasOpen ? await adjacentSession(s) : null;
    $('deleteConfirm').disabled = true;
    $('deleteError').textContent = ''; $('deleteError').hidden = true;
    try {
      const res = await chatApi.deleteSession({ id: s.id });
      if (!res.ok) throw new Error(res.error);
      noteLocalDelete(s.id);
      closeDeleteDialog();
      await loadSessionHistory();
      if (wasOpen && context.sessionId === s.id) {
        const openable = neighbor && sessionHistory.some((entry) => entry.id === neighbor.id);
        if (openable) await openHistorySession(neighbor.id);
        if (context.sessionId === s.id || context.sessionId == null) await newSession(s.workspaceId || null);
      }
      setStatus("Conversation deleted");
    } catch (err) {
      $('deleteConfirm').disabled = false;
      $('deleteError').textContent = err.message; $('deleteError').hidden = false;
    }
  }

  // ---------- local Codex desktop session import ----------
  let importableCount = 0;
  let codexDataMode = 'import';
  function importRow(s) {
    const label = document.createElement('label');
    label.className = 'import-row';
    label.title = s.cwd || s.project?.path || '';
    if (s.project) label.dataset.project = s.project.id;
    const box = document.createElement('input'); box.type = 'checkbox'; box.value = s.id; box.checked = s.importable; box.disabled = !s.importable;
    const text = document.createElement('span');
    text.textContent = s.title
      + (s.action === 'update' ? ' ' + window.CamelliaI18n.t('(update imported session)') : '')
      + (s.importable ? '' : ' ' + window.CamelliaI18n.t('(history file missing or unreadable)'));
    label.append(box, text);
    return label;
  }
  function projectHead(project, sessions) {
    const head = document.createElement('div');
    head.className = 'import-project';
    head.dataset.project = project.id;
    const box = document.createElement('input'); box.type = 'checkbox';
    box.setAttribute('aria-label', window.CamelliaI18n.t('Select workspace'));
    const text = document.createElement('span');
    text.className = 'import-project-name';
    text.textContent = project.name || project.path || window.CamelliaI18n.t('Unnamed workspace');
    text.title = project.path || '';
    const count = document.createElement('span');
    count.className = 'import-project-count';
    count.textContent = window.CamelliaI18n.t('{0} sessions').replace('{0}', sessions.length);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'import-project-toggle';
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', window.CamelliaI18n.t('Collapse workspace'));
    toggle.innerHTML = sidebarIcon('chevron');
    head.append(box, text, count, toggle);
    return head;
  }
  function groupedImportNodes(sessions) {
    const byProject = new Map();
    for (const s of sessions) {
      if (!s.project) continue;
      if (!byProject.has(s.project.id)) byProject.set(s.project.id, { project: s.project, sessions: [] });
      byProject.get(s.project.id).sessions.push(s);
    }
    const nodes = [], seen = new Set();
    for (const s of sessions) {
      if (!s.project) { nodes.push(importRow(s)); continue; }
      if (seen.has(s.project.id)) continue;
      seen.add(s.project.id);
      const group = byProject.get(s.project.id);
      const section = document.createElement('section');
      section.className = 'import-project-group';
      section.dataset.project = group.project.id;
      const children = document.createElement('div');
      children.className = 'import-project-sessions';
      children.append(...group.sessions.map(importRow));
      section.append(projectHead(group.project, group.sessions), children);
      nodes.push(section);
    }
    return nodes;
  }
  function syncImportBoxes() {
    const list = $('importList');
    for (const head of list.querySelectorAll('.import-project')) {
      const boxes = [...list.querySelectorAll('.import-row[data-project="' + head.dataset.project + '"] input[type=checkbox]:not(:disabled)')];
      const box = head.querySelector('input');
      box.disabled = boxes.length === 0;
      box.checked = boxes.length > 0 && boxes.every(b => b.checked);
      box.indeterminate = !box.checked && boxes.some(b => b.checked);
    }
    const boxes = [...list.querySelectorAll('.import-row input[type=checkbox]:not(:disabled)')];
    const all = $('importAll');
    all.disabled = boxes.length === 0;
    all.checked = boxes.length > 0 && boxes.every(b => b.checked);
    all.indeterminate = !all.checked && boxes.some(b => b.checked);
    if (codexDataMode === 'import') $('importConfirm').disabled = !boxes.some(b => b.checked);
  }
  function exportRow(s) {
    const label = document.createElement('label');
    label.className = 'import-row';
    label.title = s.cwd || '';
    if (s.workspaceId) label.dataset.project = s.workspaceId;
    const box = document.createElement('input'); box.type = 'checkbox'; box.value = s.id; box.checked = true;
    const text = document.createElement('span');
    text.textContent = s.title + (s.imported ? ' ' + window.CamelliaI18n.t('(refresh existing Codex session)') : '');
    text.title = s.preview || s.cwd || '';
    const engine = document.createElement('span');
    engine.className = 'import-row-engine';
    engine.textContent = s.engine || '';
    label.append(box, text, engine);
    return label;
  }
  function syncExportBoxes() {
    const boxes = [...$('exportList').querySelectorAll('.import-row input[type=checkbox]:not(:disabled)')];
    const all = $('exportAll');
    all.disabled = boxes.length === 0;
    all.checked = boxes.length > 0 && boxes.every(b => b.checked);
    all.indeterminate = !all.checked && boxes.some(b => b.checked);
    if (codexDataMode === 'export') $('importConfirm').disabled = !boxes.some(b => b.checked);
  }
  function codexDataError(message) {
    $('importError').textContent = message || '';
    $('importError').hidden = !message;
  }
  function setCodexDataMode(mode) {
    codexDataMode = mode === 'export' ? 'export' : 'import';
    for (const button of $('codexDataSwitch').querySelectorAll('[data-codex-tab]'))
      button.setAttribute('aria-selected', String(button.dataset.codexTab === codexDataMode));
    $('codexImportPane').hidden = codexDataMode !== 'import';
    $('codexExportPane').hidden = codexDataMode !== 'export';
    $('importConfirm').textContent = window.CamelliaI18n.t(codexDataMode === 'export'
      ? 'Export selected to Codex' : 'Import / update selected');
    codexDataError('');
    if (codexDataMode === 'export') void loadExportSessions();
    else syncImportBoxes();
  }
  async function loadExportSessions() {
    const list = $('exportList');
    $('importError').hidden = true;
    $('exportAll').disabled = true;
    $('importConfirm').disabled = true;
    list.innerHTML = '<p class="hint" data-i18n>Reading Camellia conversations\u2026</p>';
    try {
      const res = await window.dshDesktop.codexDataExportSessions();
      if (!res?.ok) throw new Error(res?.error || 'Could not read Camellia conversations');
      $('codexExportLocation').textContent = res.home ? window.CamelliaI18n.t('Codex data folder: {0}').replace('{0}', res.home) : '';
      if (!res.sessions.length) {
        list.innerHTML = '<p class="hint" data-i18n>No conversations with user or assistant text are available.</p>';
        if (res.truncated) {
          const warning = document.createElement('p'); warning.className = 'hint';
          warning.textContent = window.CamelliaI18n.t('Only the 1,000 most recently active conversations are shown for safety.');
          list.append(warning);
        }
        syncExportBoxes();
        return;
      }
      const nodes = res.sessions.map(exportRow);
      if (res.truncated) {
        const warning = document.createElement('p'); warning.className = 'hint';
        warning.textContent = window.CamelliaI18n.t('Only the 1,000 most recently active conversations are shown for safety.');
        nodes.unshift(warning);
      }
      list.replaceChildren(...nodes);
      $('exportAll').checked = true;
      $('exportAll').indeterminate = false;
      syncExportBoxes();
    } catch (error) {
      list.replaceChildren();
      const p = document.createElement('p'); p.className = 'hint'; p.textContent = error.message; list.appendChild(p);
      codexDataError(error.message);
      syncExportBoxes();
    }
  }
  async function openImportDialog() {
    const list = $('importList');
    $('importAll').disabled = true;
    $('importConfirm').disabled = true;
    $('importError').hidden = true;
    $('exportList').replaceChildren();
    codexDataError('');
    setCodexDataMode('import');
    list.innerHTML = '<p class="hint" data-i18n>Reading local Codex sessions\u2026</p>';
    $('importMask').classList.add('visible');
    $('importCancel').focus();
    try {
      const res = await window.dshDesktop.codexDesktopSessions();
      if (!res?.ok) throw new Error(res?.error || 'Could not read the Codex desktop state');
      if (!res.sessions.length) { $('importAll').checked = false; list.innerHTML = '<p class="hint" data-i18n>No new or changed local Codex sessions.</p>'; return; }
      const all = $('importAll'); all.disabled = false; all.checked = true; all.indeterminate = false;
      $('importConfirm').disabled = false;
      const nodes = groupedImportNodes(res.sessions);
      if (res.truncated) {
        const warning = document.createElement('p'); warning.className = 'hint';
        warning.textContent = window.CamelliaI18n.t('Only the 1,000 most recently active sessions are shown for safety.');
        nodes.unshift(warning);
      }
      list.replaceChildren(...nodes);
      syncImportBoxes();
    } catch (error) { list.replaceChildren(); const p = document.createElement('p'); p.className = 'hint'; p.textContent = error.message; list.appendChild(p); }
  }
  $('importConfirm').onclick = async () => {
    const ids = [...(codexDataMode === 'export' ? $('exportList') : $('importList'))
      .querySelectorAll('.import-row input:checked')].map(i => i.value);
    if (!ids.length) return;
    if (codexDataMode === 'import') $('importMask').classList.remove('visible');
    $('importConfirm').disabled = true;
    if (codexDataMode === 'export') {
      setStatus(window.CamelliaI18n.t('Exporting\u2026'));
      $('codexExportProgress').hidden = false;
      $('codexExportProgress').textContent = window.CamelliaI18n.t('Preparing the Codex export\u2026');
      try {
        const res = await window.dshDesktop.codexDataExport(ids);
        if (!res?.ok) throw new Error(res?.error || 'Export failed');
        await loadSessionHistory();
        const count = res.exported?.length || 0;
        setStatus(window.CamelliaI18n.t('Exported {0} conversations to Codex').replace('{0}', count));
        closeImportDialog();
      } catch (error) {
        $('codexExportProgress').hidden = true;
        codexDataError(error.message);
        $('importConfirm').disabled = false;
      }
      return;
    }
    setStatus(window.CamelliaI18n.t('Importing\u2026'));
    try {
      const res = await window.dshDesktop.codexDesktopImport(ids);
      if (!res?.ok) throw new Error(res?.error || 'Import failed');
      const imported = res.imported?.length || 0, updated = res.updated?.length || 0;
      importableCount = Math.max(0, importableCount - imported - updated);
      const skipped = res.skipped?.length || 0;
      const summary = window.CamelliaI18n.t('Imported ' + imported + ' sessions \u00b7 updated ' + updated + ' \u00b7 ' + skipped + ' skipped');
      const failure = res.skipped?.[0]?.error;
      if (res.updated?.some(session => session.id === context.sessionId)) await openHistorySession(context.sessionId);
      await loadSessionHistory();
      setStatus(summary + (failure ? ' \u00b7 ' + window.CamelliaI18n.t(failure) : ''));
    } catch (error) { setStatus(error.message); }
  };
  $('importAll').onchange = e => {
    for (const box of $('importList').querySelectorAll('.import-row input[type=checkbox]:not(:disabled)')) box.checked = e.target.checked;
    $('importAll').indeterminate = false;
    syncImportBoxes();
  };
  $('exportAll').onchange = e => {
    for (const box of $('exportList').querySelectorAll('.import-row input[type=checkbox]:not(:disabled)')) box.checked = e.target.checked;
    $('exportAll').indeterminate = false;
    syncExportBoxes();
  };
  $('exportList').onchange = syncExportBoxes;
  $('codexDataSwitch').onclick = (e) => {
    const button = e.target.closest ? e.target.closest('[data-codex-tab]') : null;
    if (button) setCodexDataMode(button.dataset.codexTab);
  };
  $('importList').onchange = (e) => {
    const head = e.target.closest ? e.target.closest('.import-project') : null;
    if (head && e.target.matches('input[type=checkbox]')) {
      for (const b of $('importList').querySelectorAll('.import-row[data-project="' + head.dataset.project + '"] input[type=checkbox]:not(:disabled)')) b.checked = e.target.checked;
    }
    syncImportBoxes();
  };
  $('importList').onclick = (e) => {
    const toggle = e.target.closest ? e.target.closest('.import-project-toggle') : null;
    if (!toggle) return;
    const group = toggle.closest('.import-project-group');
    const collapsed = group.classList.toggle('collapsed');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', window.CamelliaI18n.t(collapsed ? 'Expand workspace' : 'Collapse workspace'));
  };
  const closeImportDialog = () => {
    if (!$('importMask').classList.contains('visible')) return;
    $('codexExportProgress').hidden = true;
    $('importMask').classList.remove('visible');
    $('importBtn').focus();
  };
  window.dshDesktop.onDataMigrationProgress?.(state => {
    if (!$('importMask').classList.contains('visible') || codexDataMode !== 'export') return;
    const progress = $('codexExportProgress');
    if (!state || state.phase === 'done') { progress.hidden = true; return; }
    if (state.phase !== 'codex-export') return;
    progress.hidden = false;
    const total = state.totalFiles || 0, done = state.files || 0;
    progress.textContent = window.CamelliaI18n.t('Exporting conversations to Codex… {0} of {1}')
      .replace('{0}', String(done)).replace('{1}', String(total));
  });
  $('importCancel').onclick = closeImportDialog;
  $('importMask').addEventListener('click', event => { if (event.target === event.currentTarget) closeImportDialog(); });
  $('importMask').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeImportDialog(); }
  });
  $('importBtn').addEventListener('click', () => void openImportDialog());

  // ---------- manual re-sync of an imported conversation ----------
  let syncTarget = null;
  function closeSyncDialog() {
    if (!$('syncMask').classList.contains('visible')) return;
    syncTarget = null;
    $('syncMask').classList.remove('visible');
  }
  function openSyncDialog(s) {
    syncTarget = s;
    $('syncTitle').textContent = s.title || '';
    $('syncMask').classList.add('visible');
    $('syncCancel').focus();
  }
  $('syncCancel').onclick = closeSyncDialog;
  $('syncMask').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSyncDialog(); }
  });
  $('syncConfirm').onclick = async () => {
    const target = syncTarget; syncTarget = null;
    $('syncMask').classList.remove('visible');
    if (!target) return;
    setStatus('Syncing from the Codex desktop app\u2026');
    try {
      const res = await window.dshDesktop.codexDesktopSync(target.id);
      if (!res?.ok) throw new Error(res?.error || 'Sync failed');
      if (target.id === context.sessionId) await openHistorySession(target.id);
      await loadSessionHistory();
      const added = res.addedMessages ?? res.messages ?? 0;
      setStatus(added ? 'Added ' + added + ' new messages from Codex desktop' : 'Codex session is already up to date');
    } catch (error) { setStatus(error.message); }
  };

  window.addEventListener('camellia:language', updateWorkspaceLabel);
  window.addEventListener('focus', () => void loadSessionHistory());
  return {
    load: loadSessionHistory, render: renderSessionSidebar, updateLabel: updateWorkspaceLabel, metaOp: runMetaOp,
    markReplyRead, renameDiscussion, archivedChanged, draftChanged,
    get sessions() { return sessionHistory; }, get workspaces() { return workspaces; },
  };
}
