'use strict';

function createClaudeSidebar({ $, context, contextBusy, canChangeContext, canReadReply = () => true, hasDraft = () => false,
  getDiscussionId = () => null, discussionVisible = () => false, discussionOpening = () => false, setStatus, newSession,
  openHistorySession, openDiscussions, forkSession, canFork = () => true, openActionMenu, closePops, noteLocalDelete = () => {} }) {
  const input = $('input');
  let sessionHistory = [], workspaces = [];
  let renamingWorkspaceId = null, renamingWorkspaceInput = null, renamingSessionId = null;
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
      item.dataset.status = '';
      if (session) updateDraftStatus(item, session);
    });
  }
  // ---------- Workspaces and session history ----------
  const SIDEBAR_ICONS = {
    project: '<path d="M3 8V6a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8z"/>',
    folder: '<path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    terminal: '<path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"/><path d="m6 9 3 3-3 3M13 15h4"/>',
  };
  const SESSION_ENGINE_NAMES = {
    claude: 'Claude Code', codex: 'Codex CLI', dsh: 'DeepSeek Harness',
    kimi: 'Kimi Code', antigravity: 'Antigravity', grok: 'Grok Build',
  };
  function sidebarIcon(name, size = 15) {
    return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + SIDEBAR_ICONS[name] + '</svg>';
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
    const failed = session?.status?.version === 1 && session.status.state === 'failed'
      && !['running', 'permission', 'question'].includes(activity);
    const background = !failed && !activity && Boolean(session?.backgroundWork?.tasks?.length);
    const uncertain = background && session.backgroundWork.tasks.some(task => task.status === 'unknown');
    const unread = Boolean(session?.unread);
    const draft = sessionHasDraft(session);
    const parts = [];
    let tone = '';
    if (failed) { parts.push(t('Needs attention')); tone = 'error'; }
    else if (activity === 'permission') { parts.push(t('Needs approval')); tone = 'attention'; }
    else if (activity === 'question') { parts.push(t('Needs input')); tone = 'attention'; }
    else if (activity === 'running') { parts.push(t('Running')); tone = 'busy'; }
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
      if (failed && session.status.error) state.title = session.status.error;
      head.append(state);
    }
    card.append(head);

    const pathRow = document.createElement('div');
    pathRow.className = 'session-hint-row is-path';
    pathRow.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + SIDEBAR_ICONS.folder + '</svg>';
    const path = document.createElement('span');
    const workspace = workspaces.find(item => item.id === workspaceId);
    path.textContent = workspace?.kind === 'ssh'
      ? (workspace.host + ':' + folder)
      : folder || t('No workspace');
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
    return JSON.stringify([sessionHistory, workspaces, pagination,
      context.sessionId, context.workspaceId, $('headerTitle').textContent, discussionVisible(), getDiscussionId(),
      discussionGroups, harnessId, window.CamelliaI18n.language, Math.floor(Date.now() / 60000),
      hasDraft(null), sessionHistory.map(sessionHasDraft)]);
  }
  function renderSessionSidebar(force = false) {
    if (drag?.active || renamingDiscussionId || renamingWorkspaceId || renamingSessionId) return;
    const nextKey = currentSidebarKey();
    if (!force && nextKey === sidebarRenderKey) { updateWorkspaceLabel(); return; }
    sidebarRenderKey = nextKey;
    const list = $('sessionList');
    const scroll = list.scrollTop;
    list.replaceChildren();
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
    const add = sidebarButton('plus', "Add workspace", (button) => openWorkspaceCreateMenu(button));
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
      row.innerHTML = '<span class="ws-chev">' + sidebarIcon('chevron') + '</span>'
        + sidebarIcon(ws.kind === 'ssh' ? 'terminal' : 'project', 15)
        + '<span class="session-item-text ws-name"></span><span class="ws-count"></span>';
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
      empty.addEventListener('click', (event) => openWorkspaceCreateMenu(empty, { x: event.clientX, y: event.clientY }));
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
    const failed = session?.status?.version === 1 && session.status.state === 'failed'
      && !['running', 'permission', 'question'].includes(activity);
    const background = !failed && !activity && Boolean(session?.backgroundWork?.tasks?.length);
    const uncertain = background && session.backgroundWork.tasks.some(task => task.status === 'unknown');
    const unread = Boolean(session?.unread);
    const draft = sessionHasDraft(session);
    const parts = [];
    let tone = '';
    if (failed) { parts.push(t('Needs attention')); tone = 'error'; }
    else if (activity === 'permission') { parts.push(t('Needs approval')); tone = 'attention'; }
    else if (activity === 'question') { parts.push(t('Needs input')); tone = 'attention'; }
    else if (activity === 'running') { parts.push(t('Running')); tone = 'busy'; }
    else if (uncertain) { parts.push(t('Background status unknown')); tone = 'attention'; }
    else if (background) { parts.push(t('Background tasks')); tone = 'busy'; }
    else if (unread) { parts.push(t('Unread reply')); tone = 'unread'; }
    else if (draft) { parts.push(t('Draft')); tone = 'draft'; }
    if (unread && parts[0] !== t('Unread reply')) parts.push(t('Unread reply'));
    if (session?.pinned) parts.push(t('Pinned'));
    const status = item.querySelector('.session-item-time');
    status.textContent = parts.join(' · ') || (session ? t(relTime(session.mtimeMs)) : t('Now'));
    status.title = failed && session.status.error ? session.status.error : '';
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
    item.innerHTML = '<span class="session-item-slot" aria-hidden="true"></span><span class="session-item-text"><span></span></span><span class="session-unread" title="Unread agent reply" aria-label="Unread agent reply" data-i18n-attrs="title aria-label"></span><span class="session-item-time" data-i18n></span>';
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
    item.dataset.status = s?.status?.version === 1 && s.status.state === 'failed' ? 'failed' : '';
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
      { label: 'Open in VS Code', disabled: ws.missing || !ws.path || ws.kind === 'ssh', run: async () => {
        try {
          const result = await window.dshDesktop.openInVSCode(ws.path);
          if (!result?.ok) throw new Error(result?.error || 'Could not open the workspace in VS Code.');
        } catch (error) {
          await loadSessionHistory();
          setStatus(window.CamelliaI18n.t(error.message));
        }
      } },
      { label: "Rename workspace", run: () => startWorkspaceRename(ws) },
      { label: ws.kind === 'ssh' ? 'Change remote directory…' : 'Relocate folder…', disabled: contextBusy(), run: () => openWorkspaceDialog(ws, 'relocate') },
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
      ...(s.imported ? [{ label: "Sync with Codex desktop", run: () => openSyncDialog(s) }] : []),
      { label: "Archive session", disabled: contextBusy(), run: () => void archiveSession(s) },
      { label: "Delete conversation", danger: true, disabled: contextBusy(), run: () => confirmDeleteSession(s) },
    ], position);
  }
  function openWorkspacePicker(anchor, position) {
    const selected = context.workspaceId;
    openActionMenu(anchor, [
      { label: "No workspace · Standalone session", current: !selected, disabled: contextBusy(), run: () => void assignWorkspace(null) },
      ...workspaces.map((ws) => ({ label: ws.name, title: ws.path, localize: false, current: selected === ws.id, disabled: contextBusy(), run: () => void assignWorkspace(ws.id) })),
      { label: "Add workspace…", run: () => openWorkspaceCreateMenu(anchor, position) },
    ], position);
  }
  // The workspace plus is a two-way entry point. Keep the two creation forms
  // separate and let each dialog open in its own mode.
  function openWorkspaceCreateMenu(anchor, position) {
    openActionMenu(anchor, [
      {
        label: "New local workspace",
        icon: sidebarIcon('folder'),
        run: () => openWorkspaceDialog(null, 'create', { kind: 'local' }),
      },
      {
        label: "Add SSH workspace",
        icon: sidebarIcon('terminal'),
        separatorBefore: true,
        run: () => openWorkspaceDialog(null, 'create', { kind: 'ssh' }),
      },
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
  let workspaceDialogKind = 'local';
  let sshHostVerified = null;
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
          ws.name = value;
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
  function openWorkspaceDialog(ws = null, mode = 'create', options = {}) {
    closePops();
    editingWorkspace = ws;
    workspaceDialogMode = mode;
    workspaceDialogKind = ws?.kind === 'ssh' ? 'ssh' : options.kind === 'ssh' ? 'ssh' : 'local';
    sshHostVerified = ws?.kind === 'ssh' && mode === 'relocate' ? { host: ws.host, port: ws.port || 22 } : null;
    const relocating = mode === 'relocate';
    workspaceReturnFocus = document.activeElement;
    $('wsDialogTitle').textContent = relocating
      ? 'Relocate workspace folder'
      : workspaceDialogKind === 'ssh' ? 'Add SSH workspace' : 'New local workspace';
    $('wsDialogTitle').dataset.i18nSource = $('wsDialogTitle').textContent;
    $('wsForm').dataset.kind = workspaceDialogKind;
    setWorkspaceDialogSubtitle();
    $('wsName').value = ws ? ws.name : '';
    $('wsName').disabled = relocating;
    $('wsNameField').hidden = relocating;
    $('wsPath').value = ws ? (ws.remotePath || ws.path) : '';
    $('wsPath').disabled = false;
    $('wsPathField').hidden = false;
    $('wsPath').classList.toggle('manual', Boolean(ws));
    $('wsHost').value = ws?.host || '';
    $('wsPort').value = String(ws?.port || 22);
    $('wsHost').disabled = false;
    $('wsPort').disabled = false;
    $('wsConnect').disabled = false;
    $('wsConnect').textContent = 'Connect';
    $('wsConnect').classList.remove('connected');
    $('wsSshStatus').textContent = '';
    $('wsSshStatus').hidden = true;
    $('wsSshFacts').textContent = '';
    $('wsSshFacts').hidden = true;
    $('wsInstallRow').hidden = true;
    $('wsInstallStatus').textContent = '';
    $('wsRemoteList').replaceChildren();
    $('wsRemoteList').hidden = true;
    $('wsConnectionTitle').hidden = true;
    updateWorkspaceFolderView();
    setWorkspaceDialogKind(workspaceDialogKind);
    updateWorkspaceFolderView();
    $('wsHint').textContent = relocating
      ? 'Choose the renamed or moved folder. Existing conversations will use its new location.'
      : workspaceDialogKind === 'ssh'
        ? 'Codex runs on the host. Your SSH keys stay here.'
        : 'Sessions run in this folder. You can move them out to make them standalone.';
    $('wsHint').dataset.i18nSource = $('wsHint').textContent;
    $('wsHint').hidden = false;
    $('wsError').textContent = ''; $('wsError').hidden = true;
    $('wsCreate').textContent = relocating ? 'Save changes' : workspaceDialogKind === 'ssh' ? 'Add SSH workspace' : 'Add workspace';
    $('wsCreate').dataset.i18nSource = relocating ? 'Save changes' : workspaceDialogKind === 'ssh' ? 'Add SSH workspace' : 'Add workspace';
    $('wsMask').classList.add('visible');
    (workspaceDialogKind === 'ssh' && mode !== 'relocate' ? $('wsHost') : relocating ? $('wsPath') : $('wsName')).focus();
  }
  function setWorkspaceDialogSubtitle() {
    const relocating = workspaceDialogMode === 'relocate';
    $('wsDialogSubtitle').textContent = relocating
      ? (workspaceDialogKind === 'ssh' ? 'Choose a new directory on the same Linux host.' : 'Choose the renamed or moved folder.')
      : workspaceDialogKind === 'ssh' ? 'Connect with OpenSSH, then choose a Linux directory.' : 'Choose a folder on this computer.';
    $('wsDialogSubtitle').dataset.i18nSource = $('wsDialogSubtitle').textContent;
  }
  function setWorkspaceDialogKind(kind) {
    workspaceDialogKind = kind;
    $('wsForm').dataset.kind = kind;
    setWorkspaceDialogSubtitle();
    $('wsSshField').hidden = kind !== 'ssh' || workspaceDialogMode === 'relocate';
    $('wsConnectionTitle').hidden = kind !== 'ssh' || workspaceDialogMode === 'relocate';
    $('wsPathLabel').textContent = kind === 'ssh' ? 'Remote directory' : 'Folder';
    $('wsPath').placeholder = kind === 'ssh' ? '/data/project' : 'D:\\Code\\…';
    $('wsPath').setAttribute('aria-label', kind === 'ssh' ? 'Remote directory' : 'Folder');
    $('wsBrowseLabel').textContent = kind === 'ssh' ? 'Browse the host' : 'Add a local folder';
    $('wsBrowseLabel').dataset.i18nSource = $('wsBrowseLabel').textContent;
    $('wsPathPreview').textContent = kind === 'ssh' ? 'Pick a directory on the connected host' : 'Folder contents become project context';
    updateWorkspaceFolderView();
    $('wsRemoteList').hidden = true;
    $('wsHint').textContent = workspaceDialogMode === 'relocate'
      ? 'Choose the renamed or moved folder. Existing conversations will use its new location.'
      : kind === 'ssh'
        ? 'Codex runs on the host. Your SSH keys stay here.'
        : 'Sessions run in this folder. You can move them out to make them standalone.';
    $('wsHint').dataset.i18nSource = $('wsHint').textContent;
    $('wsCreate').textContent = workspaceDialogMode === 'relocate' ? 'Save changes' : kind === 'ssh' ? 'Add SSH workspace' : 'Add workspace';
    $('wsCreate').dataset.i18nSource = $('wsCreate').textContent;
  }
  function updateWorkspaceFolderView() {
    const path = $('wsPath').value.trim();
    const local = workspaceDialogKind === 'local';
    $('wsPathPreview').textContent = path || (local ? 'Folder contents become project context' : 'Pick a directory on the connected host');
    $('wsPathPreview').dataset.i18nSource = $('wsPathPreview').textContent;
    if (local) $('wsBrowseLabel').textContent = path ? 'Change local folder' : 'Add a local folder';
    $('wsBrowseLabel').dataset.i18nSource = $('wsBrowseLabel').textContent;
  }
  function closeWorkspaceDialog() {
    if ($('wsCreate').disabled) return;
    $('wsMask').classList.remove('visible');
    sshHostVerified = null;
    if (workspaceReturnFocus && workspaceReturnFocus.isConnected) workspaceReturnFocus.focus();
    else $('input').focus();
  }
  $('wsClose').addEventListener('click', closeWorkspaceDialog);
  $('wsCancelFooter').addEventListener('click', closeWorkspaceDialog);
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
  function clearSshVerification() {
    if (!sshHostVerified) return;
    sshHostVerified = null;
    $('wsInstallRow').hidden = true;
    $('wsInstallStatus').textContent = '';
    $('wsSshStatus').textContent = '';
    $('wsSshStatus').hidden = true;
    $('wsSshFacts').textContent = '';
    $('wsSshFacts').hidden = true;
    $('wsHost').disabled = false;
    $('wsPort').disabled = false;
    $('wsConnect').disabled = false;
    $('wsConnect').textContent = 'Connect';
    $('wsConnect').classList.remove('connected');
  }
  $('wsPath').addEventListener('change', () => { defaultWorkspaceName(); updateWorkspaceFolderView(); });
  $('wsHost').addEventListener('input', clearSshVerification);
  $('wsPort').addEventListener('input', clearSshVerification);
  $('wsBrowse').addEventListener('click', async () => {
    try {
      if (workspaceDialogKind === 'ssh') {
        const host = $('wsHost').value.trim();
        if (!host) throw new Error('Enter the SSH host first');
        const folder = $('wsPath').value.trim() || '/';
        const result = await window.dshDesktop.sshWorkspaceBrowse({ host,
          port: Number($('wsPort').value) || 22, remotePath: folder, folder });
        if (!result?.ok) throw new Error(result?.error || 'Could not list the remote directory');
        $('wsRemoteList').replaceChildren(...(result.directories || []).map(entry => {
          const button = document.createElement('button');
          button.type = 'button'; button.className = 'ws-remote-row'; button.textContent = entry.name;
          button.addEventListener('click', () => {
            $('wsPath').value = entry.path;
            $('wsRemoteList').hidden = true;
            defaultWorkspaceName();
            updateWorkspaceFolderView();
          });
          return button;
        }));
        $('wsRemoteList').hidden = false;
        if (!(result.directories || []).length) $('wsRemoteList').hidden = true;
        $('wsPath').value = result.path || folder;
        updateWorkspaceFolderView();
        return;
      }
      const res = await window.dshDesktop.pickFile({ kind: 'directory', title: "Choose workspace folder" });
      if (res.canceled) return;
      $('wsPath').value = res.path;
      defaultWorkspaceName();
      updateWorkspaceFolderView();
    } catch (err) { $('wsError').textContent = err.message; $('wsError').hidden = false; }
  });
  $('wsConnect').addEventListener('click', async () => {
    $('wsConnect').disabled = true;
    $('wsError').textContent = ''; $('wsError').hidden = true;
    $('wsSshStatus').textContent = 'Connecting…';
    $('wsSshStatus').hidden = false;
    $('wsSshFacts').textContent = '';
    $('wsSshFacts').hidden = true;
    try {
      const result = await window.dshDesktop.sshWorkspaceProbe({ host: $('wsHost').value.trim(),
        port: Number($('wsPort').value) || 22, remotePath: $('wsPath').value.trim() || '/' });
      if (!result?.ok) throw new Error(result?.error || 'Could not connect to the SSH host');
      sshHostVerified = { host: result.host.host, port: result.host.port };
      $('wsSshStatus').textContent = 'Connected';
      $('wsSshFacts').textContent = [result.host.os, result.host.arch, result.host.home].filter(Boolean).join(' · ');
      $('wsSshFacts').hidden = !$('wsSshFacts').textContent;
      $('wsSshStatus').hidden = false;
      $('wsHost').disabled = true;
      $('wsPort').disabled = true;
      $('wsConnect').disabled = false;
      $('wsConnect').textContent = 'Reconnect';
      $('wsConnect').classList.add('connected');
      $('wsInstallRow').hidden = false;
    } catch (error) {
      sshHostVerified = null;
      $('wsSshStatus').textContent = '';
      $('wsSshStatus').hidden = true;
      $('wsSshFacts').textContent = '';
      $('wsSshFacts').hidden = true;
      $('wsError').textContent = error.message;
      $('wsError').hidden = false;
      $('wsConnect').disabled = false;
      $('wsConnect').textContent = 'Connect';
      $('wsConnect').classList.remove('connected');
    }
  });
  $('wsInstall').addEventListener('click', async () => {
    $('wsInstall').disabled = true;
    $('wsInstallStatus').textContent = 'Installing…';
    $('wsError').textContent = ''; $('wsError').hidden = true;
    try {
      const result = await window.dshDesktop.sshWorkspaceInstall({ host: $('wsHost').value.trim(),
        port: Number($('wsPort').value) || 22, remotePath: $('wsPath').value.trim() || '/', engine: 'codex' });
      if (!result?.ok) throw new Error(result?.error || 'Could not install the Codex runtime');
      $('wsInstallStatus').textContent = 'Codex runtime ready';
    } catch (error) {
      $('wsInstallStatus').textContent = '';
      $('wsError').textContent = error.message;
      $('wsError').hidden = false;
    } finally { $('wsInstall').disabled = false; }
  });
  $('wsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('wsCreate').disabled) return;
    $('wsCreate').disabled = true;
    $('wsError').textContent = ''; $('wsError').hidden = true;
    try {
      if (workspaceDialogKind === 'ssh' && !sshHostVerified) throw new Error('Connect to the SSH host before adding this workspace');
      const path = $('wsPath').value.trim();
      if (!path) throw new Error('Choose a folder or enter its full path');
      const payload = workspaceDialogMode === 'relocate'
        ? { op: 'relocate-workspace', id: editingWorkspace.id, path,
          ...(workspaceDialogKind === 'ssh' ? { kind: 'ssh', host: editingWorkspace.host, port: editingWorkspace.port, remotePath: path } : {}) }
        : workspaceDialogKind === 'ssh'
          ? { op: 'create-workspace', kind: 'ssh', name: $('wsName').value.trim(), host: sshHostVerified.host,
            port: sshHostVerified.port || 22, remotePath: path, path }
          : { op: 'create-workspace', name: $('wsName').value.trim(), path };
      const res = await chatApi.metaOp(payload);
      if (!res.ok) throw new Error(res.error);
      if (!editingWorkspace && !context.sessionId && !contextBusy()) context.workspaceId = res.workspace.id;
      $('wsCreate').disabled = false;
      closeWorkspaceDialog();
      await loadSessionHistory();
      setStatus(workspaceDialogMode === 'relocate' ? 'Workspace folder relocated' : "Workspace added");
    } catch (err) { $('wsError').textContent = err.message; $('wsError').hidden = false; }
    finally { $('wsCreate').disabled = false; }
  });
  function startInlineRename(item, s) {
    const titleEl = item.querySelector('.session-item-text > span');
    const inputEl = document.createElement('input');
    inputEl.className = 'session-rename-input';
    inputEl.value = s.title === "(Empty session)" ? '' : s.title;
    renamingSessionId = s.id;
    titleEl.replaceWith(inputEl);
    inputEl.focus();
    inputEl.select();
    let done = false;
    const commit = async (save) => {
      if (done) return;
      done = true;
      if (renamingSessionId === s.id) renamingSessionId = null;
      if (save) {
        try {
          const res = await chatApi.renameSession({ id: s.id, title: inputEl.value.trim() });
          if (!res.ok) throw new Error(res.error);
          if (context.sessionId === s.id && inputEl.value.trim()) $('headerTitle').textContent = inputEl.value.trim();
          s.title = inputEl.value.trim();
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
  async function deleteLocalConversation(s) {
    const wasOpen = context.sessionId === s.id;
    const neighbor = wasOpen ? await adjacentSession(s) : null;
    const res = await chatApi.deleteSession({ id: s.id });
    if (!res.ok) throw new Error(res.error);
    noteLocalDelete(s.id);
    await loadSessionHistory();
    if (wasOpen && context.sessionId === s.id) {
      const openable = neighbor && sessionHistory.some((entry) => entry.id === neighbor.id);
      if (openable) await openHistorySession(neighbor.id);
      if (context.sessionId === s.id || context.sessionId == null) await newSession(s.workspaceId || null);
    }
    setStatus('Conversation deleted');
    return res;
  }
  async function deleteSessionConfirmed() {
    const s = deleteTarget;
    if (!s) return;
    $('deleteConfirm').disabled = true;
    $('deleteError').textContent = ''; $('deleteError').hidden = true;
    try { await deleteLocalConversation(s); closeDeleteDialog(); }
    catch (err) {
      $('deleteConfirm').disabled = false;
      $('deleteError').textContent = err.message; $('deleteError').hidden = false;
    }
  }

  // ---------- live Codex/Camellia session sync ----------
  const codexSyncCenter = window.createCodexSyncCenter({ $, openHistorySession, loadSessionHistory, deleteLocal: deleteLocalConversation });
  $('importBtn').addEventListener('click', () => codexSyncCenter.open());
  window.dshDesktop.onCodexSyncChanged?.(event => codexSyncCenter.onEvent(event));

  // ---------- manual re-sync of an imported conversation ----------
  let syncTarget = null;
  function closeSyncDialog() {
    if (!$('syncMask').classList.contains('visible')) return;
    syncTarget = null;
    $('syncMask').classList.remove('visible');
  }
  async function openSyncDialog(s) {
    syncTarget = { id: s.id, token: null, action: null };
    $('syncDialogTitle').textContent = window.CamelliaI18n.t('Sync with Codex desktop');
    $('syncTitle').textContent = s.title || '';
    $('syncHint').textContent = window.CamelliaI18n.t('Sync previews both sides and appends only verified new messages. Existing Camellia messages are kept.');
    $('syncMask').classList.add('visible');
    $('syncCancel').focus();
    if (!window.dshDesktop.codexSyncPreview) { $('syncConfirm').disabled = false; return; }
    $('syncConfirm').disabled = true;
    try {
      const plan = await window.dshDesktop.codexSyncPreview(s.id);
      if (!plan?.ok) throw new Error(plan?.error || 'Sync preview failed');
      if (syncTarget?.id !== s.id) return;
      Object.assign(syncTarget, plan);
      const summary = plan.action === 'pull' ? window.CamelliaI18n.t('Codex: +{0} messages').replace('{0}', plan.addedMessages || 0)
        : plan.action === 'push' ? window.CamelliaI18n.t('Camellia: +{0} messages').replace('{0}', plan.pushedMessages || 0)
        : plan.action === 'conflict' ? window.CamelliaI18n.t('Both sides changed') : window.CamelliaI18n.t('Up to date');
      $('syncHint').textContent = summary + ' · ' + window.CamelliaI18n.t('Only the verified new messages shown in this preview will be transferred.');
      $('syncConfirm').disabled = ['conflict', 'wait', 'review', 'blocked'].includes(plan.action);
    } catch (error) {
      if (syncTarget?.id === s.id) $('syncHint').textContent = window.CamelliaI18n.t(error.message);
    }
  }
  $('syncCancel').onclick = closeSyncDialog;
  $('syncMask').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeSyncDialog(); }
  });
  $('syncConfirm').onclick = async () => {
    const target = syncTarget; syncTarget = null;
    $('syncMask').classList.remove('visible');
    if (!target) return;
    setStatus('Syncing with the Codex desktop app\u2026');
    try {
      const res = await window.dshDesktop.codexDesktopSync(target.id, target.token);
      if (!res?.ok) throw new Error(res?.error || 'Sync failed');
      if (target.id === context.sessionId) await openHistorySession(target.id);
      await loadSessionHistory();
      const added = res.addedMessages ?? 0;
      const pushed = res.pushedMessages ?? 0;
      if (pushed) setStatus(window.CamelliaI18n.t('Pushed {0} new messages to Codex desktop').replace('{0}', pushed));
      else if (added) setStatus('Added ' + added + ' new messages from Codex desktop');
      else setStatus('Codex session is already up to date');
    } catch (error) { setStatus(window.CamelliaI18n.t(error.message)); }
  };

  window.addEventListener('camellia:language', updateWorkspaceLabel);
  window.addEventListener('focus', () => void loadSessionHistory());
  return {
    load: loadSessionHistory, render: renderSessionSidebar, updateLabel: updateWorkspaceLabel, metaOp: runMetaOp,
    markReplyRead, renameDiscussion, archivedChanged, draftChanged,
    onConversationActivity: codexSyncCenter.onConversationActivity,
    get sessions() { return sessionHistory; }, get workspaces() { return workspaces; },
  };
}
