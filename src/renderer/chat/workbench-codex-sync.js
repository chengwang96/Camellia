'use strict';

function createCodexSyncCenter({ $, openHistorySession, loadSessionHistory, deleteLocal }) {
  const t = window.CamelliaI18n.t;
  const api = window.dshDesktop;
  const mask = $('importMask');
  // The one detail panel moves between lists and can be detached during refresh.
  const ui = Object.fromEntries([...mask.querySelectorAll('[id]')].map(node => [node.id, node]));
  let data = { camellia: [], linked: [], codex: [], review: [] };
  let selected = null, source = 'camellia', refreshSeq = 0, eventTimer = null, firstLoad = true;
  let refreshing = false, progressPercent = null, overwriteDirection = null, restartNoticeTitle = null;
  let dateFormat, timeFormat;
  const autoPending = new Set(), running = new Map();
  const busy = entry => running.has(entry.key) || Boolean(entry.plan && autoPending.has(entry.plan.id));
  const format = (label, value) => t(label).replace('{0}', value);
  const icons = {
    pair: 'M3 8h17l-4-4M21 16H4l4 4',
    synced: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l2.5 2.5L16.5 8',
    paused: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 9v6M15 9v6',
    account: 'M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M3 20a9 7 0 0 1 13-6M17 16l5 5m0-5-5 5',
    invalid: 'M8 16l-1 1a3.5 3.5 0 0 1-5-5l3-3m12-6a3.5 3.5 0 0 1 5 5l-3 3M4 4l16 16',
    error: 'M12 3L2 20h20ZM12 9v4m0 3v.1',
    conflict: 'M5 4l6 7-6 9M19 4l-6 7 6 9M5 15v5h5M14 20h5v-5',
    syncing: 'M4 10a8 8 0 0 1 15-2l1 2m0-6v6h-6m6 4a8 8 0 0 1-15 2l-1-2m0 6v-6h6',
  };
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function icon(key) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', icons[key]);
    svg.append(path);
    return svg;
  }
  function stamp(at) {
    const date = new Date(at), today = new Date();
    if (!at || !Number.isFinite(date.getTime())) return '';
    const locale = document.documentElement.lang || 'en';
    timeFormat ||= new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
    dateFormat ||= new Intl.DateTimeFormat(locale);
    const time = timeFormat.format(date);
    return date.toDateString() === today.toDateString() ? time : dateFormat.format(date) + ' ' + time;
  }
  function activityLabel(item) {
    const labels = {
      pause: 'Automatic sync paused', resume: 'Automatic sync resumed', reconcile: 'Synced',
      import: 'Imported from Codex', export: 'Exported to Codex', reconnect: 'Link restored',
      pull: 'Pulled from Codex', push: 'Pushed to Codex', error: 'Sync failed',
      'overwrite-pull': 'Replaced Camellia with Codex', 'overwrite-push': 'Replaced Codex with Camellia',
    };
    const label = t(labels[item.action] || 'Synced');
    return item.error ? label + ' · ' + t(item.error) : item.count ? label + ' · ' + format('{0} messages', item.count) : label;
  }
  function counts(plan) {
    return { up: plan.outgoing ?? (plan.pushedMessages || plan.localTail?.length || 0),
      down: plan.incoming ?? (plan.addedMessages || plan.codexTail?.length || 0) };
  }
  const lastResult = plan => plan.activity?.find(a => !['pause', 'resume'].includes(a.action));
  const accountBlocked = plan => Boolean(plan.accountStatus && plan.accountStatus !== 'current');
  function state(entry) {
    const plan = entry.plan;
    const { up, down } = counts(plan);
    const arrows = [up && '↑' + up, down && '↓' + down].filter(Boolean).join(' ');
    if (busy(entry)) return ['syncing', t(running.get(entry.key)?.status || 'Syncing')];
    if (accountBlocked(plan)) return ['account', t(plan.accountStatus === 'other-account' ? 'Account not visible' : 'Account unverified')];
    if (plan.action === 'review') return ['invalid', t('Invalid link')];
    if (plan.action === 'conflict') return ['conflict', t('Conflict') + ' ' + arrows];
    if (plan.paused || ['wait', 'blocked'].includes(plan.action)) return ['paused', t('Paused') + (arrows ? ' ' + arrows : '')];
    if (lastResult(plan)?.error && plan.token) return ['error', t('Sync failed') + ' ' + arrows];
    if (plan.action === 'push') return ['push', t('Pending push') + ' ' + arrows];
    if (plan.action === 'pull') return ['pull', t('Pending pull') + ' ' + arrows];
    if (plan.recovery) return ['paused', t('Recovery ready')];
    return ['synced', t('Synced')];
  }
  function linkedRow(plan) {
    const entry = { key: 'link:' + plan.id + ':' + plan.threadId, plan };
    const last = stamp(plan.lastVerifiedAt);
    const meta = [last ? format('Last sync {0}', last) : t('No sync history')];
    if (plan.accountStatus === 'current') meta.push(t('Account matches'));
    if (plan.paused && (plan.action === 'conflict' || plan.action === 'review')) meta.push(t('Automatic sync paused'));
    return row(entry, plan.title, meta.join(' · '));
  }
  function row(entry, title, subtitle) {
    const node = element('div', 'sync-session-row');
    const operation = running.get(entry.key);
    const settingUp = operation?.status === 'Setting up…';
    const destination = entry.local ? 'Sync to Codex' : 'Sync to Camellia';
    if (busy(entry)) node.setAttribute('aria-busy', 'true');
    if (operation && !entry.plan) subtitle = t(settingUp ? destination : operation.status);
    const select = element('button', 'sync-select');
    entry.node = node;
    entry.select = select;
    select.type = 'button';
    select.setAttribute('aria-expanded', 'false');
    select.onclick = () => selected?.key === entry.key ? hideDetail() : showDetail(entry);
    const main = element('span', 'sync-session-main');
    const titles = element('span', 'sync-session-title');
    const localTitle = title || t('(Empty session)');
    titles.append(element('bdi', '', localTitle));
    select.title = localTitle;
    if (entry.plan) {
      const remote = entry.plan.codexTitle || t('Codex conversation');
      titles.append(icon('pair'), element('bdi', '', remote));
      select.title = 'Camellia: ' + localTitle + '\nCodex: ' + remote;
    }
    main.append(titles, element('span', 'sync-session-subtitle', subtitle));
    select.append(main);
    if (entry.plan) {
      const [key, label] = state(entry);
      const badge = element('span', 'sync-state sync-state-' + key);
      badge.title = label;
      if (icons[key]) badge.append(icon(key));
      badge.append(label);
      select.append(badge);
    }
    select.append(element('span', 'sync-chevron'));
    node.append(select);
    if (entry.local || (entry.codex && !entry.review && entry.codex.importable !== false && !accountBlocked(entry.codex))) {
      const action = element('button', 'sync-row-action', t(settingUp ? 'Setting up…' : 'Set up sync'));
      action.title = entry.local?.busy ? subtitle : t(destination);
      action.type = 'button';
      action.disabled = busy(entry) || Boolean(entry.local?.busy);
      if (settingUp) action.classList.add('sync-setting-up');
      action.onclick = () => entry.local
        ? run(() => api.codexDataExport([entry.local.id]), entry, 'Creating Codex conversation…', 'Setting up…')
        : run(() => api.codexDesktopImport([entry.codex.id]), entry, 'Importing Codex conversation…', 'Setting up…');
      node.append(action);
    }
    return entry;
  }

  function pendingRows() {
    // Keep the two inventories disjoint even with a cached/older overview.
    const pairedLocal = new Set(data.linked.map(p => p.id));
    const pairedRemote = new Set(data.linked.map(p => p.threadId));
    const local = data.camellia.filter(c => !pairedLocal.has(c.id));
    const reviews = new Map(data.review.map(c => [c.id, c]));
    const remote = [...data.codex.filter(c => !reviews.has(c.id) &&
      (ui.syncShowOther.checked || !['codex-cli', 'other'].includes(c.origin))), ...reviews.values()]
      .filter(c => !pairedRemote.has(c.id));
    if (firstLoad) {
      ui.syncPending.open = !data.linked.length;
      source = local.length ? 'camellia' : 'codex';
      firstLoad = false;
    }
    const fromLocal = source === 'camellia';
    ui.syncCamelliaCount.textContent = local.length;
    ui.syncCodexCount.textContent = remote.length;
    ui.syncPendingCount.textContent = local.length + remote.length;
    ui.syncFromCamellia.setAttribute('aria-pressed', String(fromLocal));
    ui.syncFromCodex.setAttribute('aria-pressed', String(!fromLocal));
    ui.syncOtherFilter.hidden = fromLocal;
    if (!ui.syncPending.open) return [];
    const query = ui.syncSearch.value.trim().toLowerCase();
    const candidates = (fromLocal ? local : remote).filter(c => !query ||
      [c.title, c.preview, c.project?.name, c.cwd].some(value => value?.toLowerCase().includes(query)));
    return candidates.map(c => {
      if (fromLocal) return row({ key: 'camellia:' + c.id, local: c }, c.title,
        t(c.busy ? 'Conversation busy. Set up sync when it is idle.' : 'Not synced'));
      const review = reviews.get(c.id);
      const label = accountBlocked(c) ? t('Account unverified') : review ? t('Link needs review')
        : c.importable === false ? t('The Codex history is missing or unreadable.')
        : c.origin === 'codex-cli' ? 'Codex CLI · ' + t('Not synced') : t('Not synced');
      return row({ key: 'codex:' + c.id, codex: c, review }, c.title, label);
    });
  }
  function render(pendingOnly = false) {
    if (firstLoad && ui.syncBody.hidden) return;
    const active = document.activeElement;
    const focusedRow = active.closest('.sync-session-row');
    const previousKey = focusedRow?.dataset.key;
    const linked = pendingOnly ? [] : data.linked.map(linkedRow);
    const pending = pendingRows();
    const entries = [...linked, ...pending];
    for (const entry of entries) entry.node.dataset.key = entry.key;
    if (!pendingOnly) {
      ui.syncLinkedCount.textContent = linked.length;
      ui.syncLinkedList.replaceChildren(...(linked.length ? linked.map(e => e.node)
        : [element('p', 'sync-empty', t('No sync relationships yet. Set up sync below.'))]));
    }
    const empty = ui.syncSearch.value.trim() ? 'No matching conversations'
      : source === 'camellia' ? 'No Camellia conversations with text.' : 'No Codex conversations for the current account.';
    ui.syncPendingList.replaceChildren(...(pending.length ? pending.map(e => e.node) : [element('p', 'sync-empty', t(empty))]));
    if (selected && !(pendingOnly && selected.plan)) {
      const current = entries.find(entry => entry.key === selected.key);
      if (current) showDetail(current, false);
      else hideDetail();
    }
    if (previousKey && !active.isConnected) {
      const current = entries.find(e => e.key === previousKey);
      const focus = active.classList.contains('sync-row-action') ? current?.node.querySelector('.sync-row-action') : current?.select;
      focus?.focus({ preventScroll: true });
    } else if (ui.syncDetail.contains(active) && active.isConnected && !active.disabled) active.focus({ preventScroll: true });
  }

  function hideDetail() {
    setMoreOpen(false);
    selected?.node.classList.remove('selected');
    selected?.select.setAttribute('aria-expanded', 'false');
    selected = null;
    overwriteDirection = null;
    ui.syncDetail.hidden = true;
    ui.syncDeleteConfirm.hidden = true;
    ui.syncOverwriteConfirm.hidden = true;
  }
  function reveal(entry) {
    requestAnimationFrame(() => {
      if (!entry.node.isConnected || selected?.key !== entry.key) return;
      const body = ui.syncBody;
      const top = entry.node.getBoundingClientRect().top - body.getBoundingClientRect().top - 48;
      const viewportBottom = ui.syncPending.open ? body.getBoundingClientRect().bottom : ui.syncPending.getBoundingClientRect().top;
      const bottom = ui.syncDetail.getBoundingClientRect().bottom - viewportBottom + 6;
      if (top < 0 || bottom > 0) body.scrollTop += Math.min(top, bottom > 0 ? bottom : 0);
    });
  }
  function disclosure(button, panel, open) {
    button.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    if (button === ui.syncToggleChanges) button.textContent = t(open ? 'Hide changes' : 'View changes');
  }
  function menuItems() {
    return [...ui.syncManage.querySelectorAll('[role="menuitem"]')].filter(item => !item.hidden && !item.disabled);
  }
  function fitMoreMenu() {
    if (ui.syncManage.hidden || !selected?.plan) return;
    const body = ui.syncBody.getBoundingClientRect(), trigger = ui.syncMore.getBoundingClientRect();
    const top = Math.max(0, body.top), bottom = Math.min(window.innerHeight, body.bottom);
    const above = Math.max(0, trigger.top - top - 8), below = Math.max(0, bottom - trigger.bottom - 8);
    ui.syncManage.classList.toggle('sync-menu-below', below > above);
    ui.syncManage.style.maxHeight = Math.max(0, Math.floor(Math.min(360, Math.max(above, below)))) + 'px';
  }
  function setMoreOpen(open, focus = false) {
    if (!selected?.plan) return;
    disclosure(ui.syncMore, ui.syncManage, open);
    if (!open) return;
    fitMoreMenu();
    if (focus) menuItems()[0]?.focus({ preventScroll: true });
    requestAnimationFrame(fitMoreMenu);
  }
  function fillPreview(plan) {
    ui.syncChanges.replaceChildren();
    const { up, down } = counts(plan || {});
    for (const [name, tail, count] of [['Camellia', plan?.localTail, up], ['Codex', plan?.codexTail, down]]) {
      if (!tail?.length) continue;
      ui.syncChanges.append(element('strong', '', format(name + ': +{0} messages', count)));
      for (const item of tail) {
        const speaker = item.role === 'user' ? t('User') : t('Assistant');
        ui.syncChanges.append(element('p', '', speaker + ' · ' + item.text));
      }
      if (count > tail.length) ui.syncChanges.append(element('p', '', format('Showing the first {0} messages', tail.length)));
    }
    ui.syncToggleChanges.hidden = !ui.syncChanges.childElementCount;
    if (ui.syncToggleChanges.hidden) disclosure(ui.syncToggleChanges, ui.syncChanges, false);
    const activity = plan?.activity || [];
    ui.syncActivity.replaceChildren(...activity.map(item => element('li', '', stamp(item.at) + ' · ' + activityLabel(item))));
    ui.syncToggleActivity.hidden = !activity.length;
    if (!activity.length) disclosure(ui.syncToggleActivity, ui.syncActivity, false);
  }
  function showDetail(entry, scroll = true) {
    const { plan, local, codex, review } = entry;
    if (selected?.key !== entry.key) {
      hideDetail();
      disclosure(ui.syncToggleChanges, ui.syncChanges, false);
      disclosure(ui.syncToggleActivity, ui.syncActivity, false);
      disclosure(ui.syncMore, ui.syncManage, !plan);
      ui.syncDetailContent.hidden = false;
    }
    selected = entry;
    ui.syncMoreWrap.classList.toggle('sync-more-static', !plan);
    entry.node.classList.add('selected');
    entry.select.setAttribute('aria-expanded', 'true');
    entry.node.insertAdjacentElement('afterend', ui.syncDetail);
    ui.syncDetail.hidden = false;
    const remoteAccess = plan ? plan.accountStatus === 'current' : codex && !accountBlocked(codex);
    ui.syncOpenConversation.hidden = !plan && !local;
    ui.syncOpenCodex.hidden = !remoteAccess;
    const lines = [];
    if (plan) {
      if (plan.error) lines.push(t(plan.error));
      const recent = lastResult(plan);
      if (recent) lines.push(format('Last result: {0}', activityLabel(recent)));
      if (plan.lastShared?.text) {
        const text = plan.lastShared.text;
        lines.push(t('Last shared message') + ' · ' + (text.length > 240 ? text.slice(0, 240) + '…' : text));
      }
    } else if (review) lines.push(t(review.reason || 'Link needs review'));
    else if (local) lines.push(t('Create a Codex conversation and link it to this Camellia conversation.'));
    else if (accountBlocked(codex)) lines.push(t('Only conversations visible to the current ChatGPT account can be imported.'));
    else if (codex.importable === false) lines.push(t('The Codex history is missing or unreadable.'));
    else lines.push(t('Import this Codex conversation into Camellia and establish a sync link.'));
    ui.syncDetailText.textContent = lines.join('\n');
    ui.syncDetailText.hidden = !lines.length;
    fillPreview(plan);
    const retry = plan && (plan.error || lastResult(plan)?.error);
    ui.syncNow.hidden = !plan || plan.action === 'conflict' || (!plan.token && !plan.error);
    ui.syncNow.textContent = t(retry ? 'Retry' : 'Sync now');
    ui.syncPause.hidden = !plan;
    ui.syncPause.textContent = t(plan?.paused ? 'Resume automatic sync' : 'Pause automatic sync');
    ui.syncBranch.hidden = plan?.action !== 'conflict';
    ui.syncLinkAction.hidden = !review?.reconnectable;
    ui.syncLinkAction.textContent = t('Reconnect');
    ui.syncRestore.hidden = !review?.importable || !remoteAccess;
    ui.syncMore.hidden = !plan;
    ui.syncUseCamellia.hidden = ui.syncUseCodex.hidden = ui.syncOverwriteSeparator.hidden = plan?.action !== 'conflict';
    ui.syncUnlink.hidden = !plan;
    ui.syncDelete.hidden = !plan && !local && !remoteAccess;
    ui.syncDeleteScope.hidden = !plan || !remoteAccess;
    for (const control of ui.syncDetail.querySelectorAll('button,select')) control.disabled = busy(entry);
    if (busy(entry)) setMoreOpen(false);
    if (!ui.syncOverwriteConfirm.hidden && plan?.action !== 'conflict') cancelOverwrite();
    if (!ui.syncDeleteConfirm.hidden && !remoteAccess && deleteScope() !== 'camellia') cancelDelete();
    if (scroll) reveal(entry);
  }
  function updateOverwriteLabel() {
    const plan = selected?.plan;
    if (!plan || !overwriteDirection) return;
    const { up, down } = counts(plan), local = overwriteDirection === 'pull';
    ui.syncOverwriteTitle.textContent = t(local ? 'Overwrite Camellia with Codex?' : 'Overwrite Codex with Camellia?');
    ui.syncOverwriteText.textContent = format(local
      ? 'Codex will stay unchanged. Replace {0} divergent Camellia messages and make both sides match Codex. A backup is created first.'
      : 'Camellia will stay unchanged. Replace {0} divergent Codex messages and make both sides match Camellia. A backup is created first.', local ? up : down);
    ui.syncOverwriteSubmit.textContent = t(local ? 'Overwrite Camellia' : 'Overwrite Codex');
  }
  function requestOverwrite(direction) {
    if (!selected?.plan || selected.plan.action !== 'conflict' || busy(selected)) return;
    overwriteDirection = direction;
    setMoreOpen(false);
    ui.syncDeleteConfirm.hidden = true;
    ui.syncDetailContent.hidden = true;
    ui.syncOverwriteConfirm.hidden = false;
    updateOverwriteLabel();
    ui.syncOverwriteCancel.focus({ preventScroll: true });
    reveal(selected);
  }
  function cancelOverwrite() {
    ui.syncOverwriteConfirm.hidden = true;
    ui.syncDetailContent.hidden = false;
    overwriteDirection = null;
    ui.syncMore.focus({ preventScroll: true });
    if (selected) reveal(selected);
  }
  function overwriteSelection() {
    const entry = selected, plan = entry?.plan, direction = overwriteDirection;
    if (!entry || !plan || !direction || ui.syncOverwriteConfirm.hidden || busy(entry)) return;
    if (!plan.token) { showError(new Error('Refresh this conflict before overwriting.'), entry); return; }
    void run(() => api.codexSyncApply([{ id: plan.id, token: plan.token, direction }]), entry,
      direction === 'pull' ? 'Overwriting Camellia from Codex…' : 'Overwriting Codex from Camellia…', 'Overwriting');
  }
  function deleteScope() {
    return selected.plan ? ui.syncDeleteScope.value : selected.local ? 'camellia' : 'codex';
  }
  function updateDeleteLabel() {
    const scope = deleteScope();
    ui.syncDeleteSubmit.textContent = t(scope === 'both' ? 'Delete both' :
      scope === 'camellia' ? 'Delete Camellia conversation' : 'Delete Codex conversation');
  }
  function requestDelete() {
    if (!selected || busy(selected)) return;
    setMoreOpen(false);
    overwriteDirection = null;
    ui.syncOverwriteConfirm.hidden = true;
    ui.syncDetailContent.hidden = true;
    ui.syncDeleteConfirm.hidden = false;
    ui.syncDeleteScope.value = 'camellia';
    updateDeleteLabel();
    ui.syncDeleteCancel.focus({ preventScroll: true });
    reveal(selected);
  }
  function cancelDelete() {
    ui.syncDeleteConfirm.hidden = true;
    ui.syncDetailContent.hidden = false;
    (selected?.plan ? ui.syncMore : ui.syncDelete).focus({ preventScroll: true });
    if (selected) reveal(selected);
  }
  function deleteSelection() {
    const entry = selected;
    if (!entry || ui.syncDeleteConfirm.hidden) return;
    const scope = deleteScope();
    const localId = entry.plan?.id || entry.local?.id;
    const threadId = entry.plan?.threadId || entry.codex?.id;
    void run(async () => {
      if (scope !== 'camellia') {
        const result = await api.codexLinkAction('delete-codex', localId || null, threadId);
        if (!result?.ok) throw new Error(result?.error || 'Could not delete the Codex conversation');
      }
      if (scope !== 'codex') {
        await deleteLocal(entry.local || { id: localId, title: entry.plan.title });
      }
      return { ok: true };
    }, entry, 'Deleting conversation…', 'Deleting');
  }
  function renderProgress() {
    ui.syncProgress.hidden = !refreshing && !running.size && !autoPending.size;
    ui.syncRefresh.disabled = refreshing;
    const active = [...running.values()].find(operation => operation.label);
    ui.syncProgressText.textContent = t(active?.label ||
      (autoPending.size ? 'Syncing conversation…' : 'Checking for updates…'));
    const percent = active && Number.isFinite(progressPercent) ? Math.max(0, Math.min(100, progressPercent)) : null;
    ui.syncProgressBar.style.width = percent === null ? '' : percent + '%';
    ui.syncProgressTrack.classList.toggle('indeterminate', percent === null);
    if (percent === null) ui.syncProgressTrack.removeAttribute('aria-valuenow');
    else ui.syncProgressTrack.setAttribute('aria-valuenow', percent);
  }
  function renderRestartNotice() {
    ui.syncRestartNotice.hidden = !restartNoticeTitle;
    if (restartNoticeTitle) ui.syncRestartNotice.textContent = format(
      'Overwrite saved for {0}. If ChatGPT is open, restart it and reopen the conversation to see the new history.', restartNoticeTitle);
  }
  function showError(error, entry) {
    const title = entry?.plan?.title || entry?.local?.title || entry?.codex?.title;
    ui.importError.textContent = (title ? title + ' · ' : '') + t(error.message || 'Sync failed');
    ui.importError.hidden = false;
    ui.importError.scrollTop = 0;
  }
  async function run(action, entry, label = 'Syncing conversation…', status = 'Syncing', keepOpen = false) {
    if (!entry || busy(entry)) return;
    ui.importError.hidden = true;
    restartNoticeTitle = null;
    renderRestartNotice();
    running.set(entry.key, { label, status });
    progressPercent = null;
    renderProgress();
    render();
    try {
      const result = await action();
      const failed = result?.results?.find(item => !item.ok) || result?.skipped?.[0];
      if (!result?.ok || failed) throw new Error(failed?.error || result?.error || 'Sync failed');
      if (!keepOpen && entry.key === selected?.key) hideDetail();
      await loadSessionHistory();
      if (result?.results?.some(item => item.ok && item.direction === 'overwrite-push')) {
        restartNoticeTitle = entry.plan?.title || entry.local?.title || entry.codex?.title || t('Codex conversation');
        renderRestartNotice();
      }
    } catch (error) {
      showError(error, entry);
    } finally {
      // Keep the row locked until the next preview replaces the spent token.
      running.set(entry.key, { status: 'Checking' });
      render();
      await refresh();
      running.delete(entry.key);
      renderProgress();
      render();
    }
  }
  async function refresh() {
    const seq = ++refreshSeq;
    refreshing = true;
    renderProgress();
    try {
      const result = await api.codexSyncOverview();
      if (seq !== refreshSeq) return;
      if (!result?.ok) throw new Error(result?.error || 'Could not read session sync state');
      data = { camellia: result.camellia || [], linked: result.linked || [], codex: result.codex || [], review: result.review || [] };
      ui.syncBody.hidden = false;
      render();
    } catch (error) { if (seq === refreshSeq) showError(error); }
    finally { if (seq === refreshSeq) { refreshing = false; renderProgress(); } }
  }

  function open() {
    hideDetail();
    firstLoad = true;
    ui.syncBody.hidden = true;
    ui.syncSearch.value = '';
    ui.syncShowOther.checked = false;
    ui.syncRelationships.open = true;
    ui.syncPending.open = false;
    ui.syncBody.scrollTop = 0;
    ui.importError.hidden = true;
    restartNoticeTitle = null;
    renderRestartNotice();
    mask.classList.add('visible');
    ui.importCancel.focus();
    void refresh();
  }
  function close() {
    mask.classList.remove('visible');
    if (eventTimer) clearTimeout(eventTimer);
    hideDetail();
    $('importBtn').focus();
  }
  function setSource(value) {
    source = value;
    render(true);
  }
  function linkAction(action) {
    const entry = selected;
    if (!entry) return;
    setMoreOpen(false);
    const id = entry.plan?.id || (action === 'reconnect' ? entry.review?.suggestedConversationId : null);
    const threadId = entry.plan?.threadId || entry.codex?.id;
    void run(() => api.codexLinkAction(action, id, threadId), entry,
      'Updating sync relationship…', 'Updating', ['pause', 'resume'].includes(action));
  }
  ui.importCancel.onclick = close;
  ui.syncRefresh.onclick = () => { ui.importError.hidden = true; void refresh(); };
  ui.syncFromCamellia.onclick = () => setSource('camellia');
  ui.syncFromCodex.onclick = () => setSource('codex');
  ui.syncShowOther.onchange = ui.syncSearch.oninput = () => render(true);
  ui.syncPending.ontoggle = () => {
    if (firstLoad || !mask.classList.contains('visible')) return;
    render(true);
    if (ui.syncPending.open && data.linked.length) ui.syncPending.scrollIntoView({ block: 'start' });
  };
  ui.syncRelationships.ontoggle = () => {
    if (!ui.syncRelationships.open && selected?.plan) hideDetail();
  };
  window.addEventListener('camellia:language', () => {
    timeFormat = dateFormat = null;
    if (!mask.classList.contains('visible')) return;
    render();
    renderProgress();
    if (!ui.syncDeleteConfirm.hidden) updateDeleteLabel();
    if (!ui.syncOverwriteConfirm.hidden) updateOverwriteLabel();
    renderRestartNotice();
    fitMoreMenu();
  });
  window.addEventListener('resize', fitMoreMenu);
  mask.addEventListener('click', event => {
    if (event.target === mask) close();
    else if (!ui.syncMoreWrap.contains(event.target)) setMoreOpen(false);
  });
  mask.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation();
    if (!ui.syncOverwriteConfirm.hidden) cancelOverwrite();
    else if (!ui.syncDeleteConfirm.hidden) cancelDelete();
    else if (!ui.syncManage.hidden && selected?.plan) { setMoreOpen(false); ui.syncMore.focus({ preventScroll: true }); }
    else close();
  });
  for (const [button, panel] of [[ui.syncToggleChanges, ui.syncChanges], [ui.syncToggleActivity, ui.syncActivity]]) {
    button.onclick = () => { disclosure(button, panel, panel.hidden); if (selected) reveal(selected); };
  }
  ui.syncMore.onclick = () => setMoreOpen(ui.syncManage.hidden, true);
  ui.syncMore.onkeydown = event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    setMoreOpen(true, true);
    if (event.key === 'ArrowUp') menuItems().at(-1)?.focus({ preventScroll: true });
  };
  ui.syncManage.onkeydown = event => {
    if (event.key === 'Tab') { setMoreOpen(false); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = menuItems();
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next].focus({ preventScroll: true });
  };
  ui.syncNow.onclick = () => {
    const plan = selected?.plan;
    if (!plan) return;
    if (!plan.token) { ui.syncRefresh.click(); return; }
    void run(() => api.codexSyncApply([{ id: plan.id, token: plan.token }]), selected, 'Syncing conversation…', 'Syncing', true);
  };
  ui.syncOpenConversation.onclick = () => {
    const id = selected?.plan?.id || selected?.local?.id;
    if (id) void openHistorySession(id).then(opened => { if (opened) close(); });
  };
  ui.syncOpenCodex.onclick = async () => {
    const entry = selected;
    if (!entry) return;
    ui.importError.hidden = true;
    try {
      const result = await api.codexLinkAction('open-codex', entry.plan?.id || null, entry.plan?.threadId || entry.codex.id);
      if (!result?.ok) throw new Error(result?.error || 'Could not open Codex');
    } catch (error) { showError(error, entry); }
  };
  ui.syncPause.onclick = () => linkAction(selected?.plan?.paused ? 'resume' : 'pause');
  ui.syncBranch.onclick = () => linkAction('branch');
  ui.syncUnlink.onclick = () => linkAction('unlink');
  ui.syncLinkAction.onclick = () => linkAction('reconnect');
  ui.syncRestore.onclick = () => linkAction('restore');
  ui.syncUseCamellia.onclick = () => requestOverwrite('push');
  ui.syncUseCodex.onclick = () => requestOverwrite('pull');
  ui.syncOverwriteCancel.onclick = cancelOverwrite;
  ui.syncOverwriteSubmit.onclick = overwriteSelection;
  ui.syncDelete.onclick = requestDelete;
  ui.syncDeleteScope.onchange = updateDeleteLabel;
  ui.syncDeleteCancel.onclick = cancelDelete;
  ui.syncDeleteSubmit.onclick = deleteSelection;
  api.onDataMigrationProgress?.(state => {
    if (state?.phase === 'done') progressPercent = null;
    else if (state?.phase === 'codex-export') progressPercent = state.percent;
    else return;
    renderProgress();
  });
  return {
    open, refresh, close,
    onConversationActivity(event) {
      if (!mask.classList.contains('visible')) return;
      const local = data.camellia.find(c => c.id === event.session_id);
      if (!local || Boolean(local.busy) === Boolean(event.activity)) return;
      local.busy = Boolean(event.activity);
      if (ui.syncPending.open && source === 'camellia') render(true);
    },
    onEvent(event) {
      const before = autoPending.size;
      if (event?.phase === 'preview' && (['pull', 'push'].includes(event.action) ||
          (event.action === 'reconcile' && event.recovery))) autoPending.add(event.sessionId);
      else if (['complete', 'error'].includes(event?.phase)) autoPending.delete(event.sessionId);
      if (event?.phase === 'complete') void loadSessionHistory();
      if (!mask.classList.contains('visible')) return;
      if (before !== autoPending.size) { renderProgress(); render(); }
      if (eventTimer) clearTimeout(eventTimer);
      eventTimer = setTimeout(() => { eventTimer = null; void refresh(); }, 100);
    },
  };
}

window.createCodexSyncCenter = createCodexSyncCenter;
