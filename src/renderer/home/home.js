'use strict';

const status = document.getElementById('homeStatus');
const activeList = document.getElementById('activeSessions');
const recentList = document.getElementById('recentSessions');
const empty = document.getElementById('homeEmpty');
const loading = document.getElementById('homeLoading');
const engines = document.getElementById('engines');
let activeButton, progressTimer, started, runtimeMessage = '';
let overview = { active: [], recent: [] };
let overviewSeq = 0;
let overviewReady = false;
const overviewCacheKey = 'camellia-home-overview-cache-v1';
const engineRows = {
  claude: { name: 'Claude Code', short: 'Claude', logo: 'claude.svg' },
  codex: { name: 'Codex CLI', short: 'Codex', logo: 'codex.png' },
  dsh: { name: 'DeepSeek Harness', short: 'DSH', logo: 'deepseek.svg' },
  kimi: { name: 'Kimi Code', short: 'Kimi', logo: 'kimi.svg' },
  antigravity: { name: 'Antigravity', short: 'Antigravity', logo: 'antigravity.svg' },
  grok: { name: 'Grok Build', short: 'Grok Build', logo: 'grok.svg' },
};
function t(text) { return window.CamelliaI18n?.t(text) || text; }
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function relativeTime(ms) {
  const minutes = Math.max(0, Math.floor((Date.now() - Number(ms || 0)) / 60000));
  if (minutes < 1) return t('Just now');
  if (minutes < 60) return t('{0} min ago').replace('{0}', String(minutes));
  if (minutes < 1440) return t('{0} hr ago').replace('{0}', String(Math.floor(minutes / 60)));
  return t('{0} days ago').replace('{0}', String(Math.floor(minutes / 1440)));
}
function stateLabel(row) {
  if (row.activity === 'permission') return { label: t('Needs approval'), tone: 'attention' };
  if (row.activity === 'question') return { label: t('Needs input'), tone: 'attention' };
  if (row.activity === 'running') return { label: t('Running'), tone: 'running' };
  if (row.failed) return { label: t('Needs attention'), tone: 'error', detail: row.status?.error };
  if (row.backgroundTaskCount) return { label: t(row.backgroundUnknown ? 'Background status unknown' : 'Background tasks'),
    tone: row.backgroundUnknown ? 'attention' : 'running' };
  if (row.unread) return { label: t('Unread reply'), tone: 'unread' };
  return null;
}
function sessionCard(row, running) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'session-card' + (running ? ' is-running' : '');
  button.dataset.sessionId = row.id; button.dataset.engine = row.engine;
  if (row.unread) button.dataset.unread = 'true';
  const brand = engineRows[row.engine];
  const state = stateLabel(row);
  if (row.unread) button.classList.add('is-unread');
  const metaParts = [brand?.name || row.engine, row.modelName, row.workspaceName].filter(Boolean);
  const meta = metaParts.length ? metaParts.map(esc).join('<span class="dot">·</span>') : esc(row.engine || '');
  button.innerHTML = '<span class="session-mark engine-mark" data-engine="' + esc(row.engine) + '" aria-hidden="true">'
    + (brand ? '<img src="../../../assets/brands/' + esc(brand.logo) + '" alt="">' : esc((row.engine || '?').slice(0, 1).toUpperCase()))
    + '</span><span class="session-copy"><span class="session-title">' + esc(row.title || t('(Empty session)')) + '</span>'
    + '<span class="session-meta">' + meta + '</span></span>'
    + (state ? '<span class="session-state is-' + state.tone + '"' + (state.detail
      ? ' title="' + esc(state.detail) + '" aria-label="' + esc(state.label + ': ' + state.detail) + '"' : '')
      + '>' + esc(state.label) + '</span>' : '')
    + '<span class="session-time">' + esc(relativeTime(row.updatedAt)) + '</span>';
  if (state?.detail) button.title = state.detail;
  button.addEventListener('click', () => openConversation(row));
  return button;
}
function renderOverview() {
  const active = Array.isArray(overview.active) ? overview.active : [];
  const recent = Array.isArray(overview.recent) ? overview.recent : [];
  activeList.replaceChildren(...active.map(row => sessionCard(row, true)));
  recentList.replaceChildren(...recent.map(row => sessionCard(row, false)));
  document.getElementById('activeCount').hidden = !active.length;
  document.getElementById('recentCount').hidden = !recent.length;
  document.getElementById('activeCount').textContent = String(active.length);
  document.getElementById('workHeadingLabel').textContent =
    t(active.some(row => row.failed && !['running', 'permission', 'question'].includes(row.activity))
      ? 'Needs attention' : 'Running');
  document.getElementById('recentCount').textContent = String(overview.total || recent.length);
  // Before the first response, an empty view means "not loaded yet", not
  // "no conversations". Keep the skeleton in place so Home never flashes the
  // empty state while the main process is still reading the session index.
  const hasRows = Boolean(active.length || recent.length);
  loading.hidden = overviewReady || hasRows;
  empty.hidden = !overviewReady || hasRows;
}
function cachedOverview() {
  try { return JSON.parse(window.localStorage.getItem(overviewCacheKey) || 'null'); } catch { return null; }
}
function cacheOverview(value) {
  try {
    window.localStorage.setItem(overviewCacheKey, JSON.stringify({
      active: value.active || [], recent: value.recent || [], total: value.total || 0,
    }));
  } catch { /* cache is optional */ }
}
async function refreshOverview() {
  const seq = ++overviewSeq;
  try {
    const result = await window.dshDesktop.homeOverview();
    if (!result?.ok) throw new Error(result?.error || 'Could not load conversations');
    if (seq !== overviewSeq) return;
    overviewReady = true;
    overview = result;
    cacheOverview(result);
    renderOverview();
  } catch (error) {
    if (seq === overviewSeq) { overviewReady = true; renderOverview(); }
    status.textContent = error.message; status.className = 'error';
  }
}
function openConversation(row) {
  clearInterval(progressTimer);
  if (activeButton) activeButton.disabled = false;
  activeButton = null;
  status.className = ''; status.textContent = '';
  const request = window.dshDesktop.conversationSwitch({
    engine: row.engine, sessionId: row.id, navigate: true,
  });
  if (row.failed) void window.dshDesktop.conversationCommand({
    engine: row.engine, action: 'mark-reply-handled', payload: { id: row.id },
  }).then(() => void refreshOverview());
  request.then(result => { if (!result?.ok) throw new Error(result?.error); })
    .catch(error => { status.textContent = error.message; status.className = 'error'; });
}
function showProgress() {
  if (!activeButton) return;
  const seconds = Math.floor((Date.now() - started) / 1000);
  const name = engineRows[activeButton.dataset.mode]?.name || activeButton.dataset.mode;
  status.textContent = runtimeMessage || (seconds
    ? t('Starting {0}… (waiting {1} seconds)').replace('{0}', () => name).replace('{1}', () => String(seconds))
    : t('Starting {0}…').replace('{0}', () => name));
}
async function startEngine(button) {
  clearInterval(progressTimer);
  if (activeButton) activeButton.disabled = false;
  activeButton = button;
  started = Date.now();
  runtimeMessage = '';
  button.disabled = true;
  status.className = '';
  showProgress();
  progressTimer = setInterval(showProgress, 1000);
  try {
    const result = await window.dshDesktop.conversationSwitch({
      engine: button.dataset.mode, newSession: true,
    });
    if (!result.ok) throw new Error(result.error);
    if (result.canceled && activeButton === button) {
      clearInterval(progressTimer);
      activeButton = null;
      button.disabled = false;
      status.textContent = '';
    }
  } catch (error) {
    if (activeButton !== button) return;
    clearInterval(progressTimer);
    status.textContent = error.message;
    status.className = 'error';
    button.disabled = false;
  }
}
function renderEngines() {
  if (engines.childElementCount) return;
  const template = document.getElementById('engineTemplate');
  for (const [id, engine] of Object.entries(engineRows)) {
    const fragment = template.content.cloneNode(true);
    const choice = fragment.querySelector('.engine-choice');
    const button = fragment.querySelector('.engine-button');
    const update = fragment.querySelector('.runtime-update');
    choice.dataset.engine = id;
    button.id = 'enter' + id[0].toUpperCase() + id.slice(1);
    button.dataset.mode = id;
    button.setAttribute('aria-label', engine.name);
    const icon = fragment.querySelector('.engine-icon');
    icon.dataset.engine = id;
    const image = icon.querySelector('img');
    image.src = '../../../assets/brands/' + engine.logo;
    image.alt = '';
    fragment.querySelector('.engine-name').textContent = engine.name;
    // Keep the initial label in sync with the live runtime state. The first
    // runtime snapshot replaces it with Open / Download / Update.
    fragment.querySelector('.engine-state').textContent = t('Open {0}').replace('{0}', engine.short);
    update.dataset.runtimeUpdate = id;
    update.innerHTML = '<span data-i18n>Update available</span>';
    button.addEventListener('click', () => void startEngine(button));
    update.addEventListener('click', async () => {
      try {
        const result = await window.dshDesktop.openSettingsWindow({ page: 'engines', engine: id, focus: 'updates' });
        if (result?.ok === false) throw new Error(result.error);
      } catch (error) { status.textContent = error.message; status.className = 'error'; }
    });
    engines.append(fragment);
  }
}
document.getElementById('newSession').addEventListener('click', async () => {
  const engine = window.localStorage.getItem('camellia-navigation-engine');
  try {
    const result = await window.dshDesktop.conversationSwitch({
      engine: engineRows[engine] ? engine : 'claude', newSession: true,
    });
    if (!result?.ok) throw new Error(result?.error);
  } catch (error) { status.textContent = error.message; status.className = 'error'; }
});
document.getElementById('openConfig').addEventListener('click', () => window.dshDesktop.openSettingsWindow());
document.getElementById('openMobileAccess').addEventListener('click', async () => {
  try { const result = await window.dshDesktop.openMobileAccess(); if (!result.ok) throw new Error(result.error); }
  catch (error) { status.textContent = error.message; status.className = 'error'; }
});
document.getElementById('openDiscussions').addEventListener('click', async () => {
  try { const result = await window.dshDesktop.switchMode('discussions'); if (!result.ok) throw new Error(result.error); }
  catch (error) { status.textContent = error.message; status.className = 'error'; }
});
const runtimeRows = new Map();
let runtimeUpdates = [], checkingRuntimeUpdates = false, runtimeCheckedAt = 0;
const runtimeCheckInterval = 5 * 60 * 1000;
function renderRuntimeUpdates() {
  for (const button of document.querySelectorAll('[data-runtime-update]')) {
    const info = runtimeUpdates.find(row => row.id === button.dataset.runtimeUpdate);
    const row = runtimeRows.get(button.dataset.runtimeUpdate);
    const available = info?.updateAvailable && info.checkable && !info.error && info.installed && info.latest
      && row?.status === 'ready' && !row.updating && !row.external && row.version === info.installed
      && !row.updateFailure
      && (row.id !== 'antigravity' || info.mode === row.mode);
    const blocked = row?.status === 'ready' && row.updateFailure?.kind === 'incompatible'
      && row.version === (info?.installed || row.version) && (row.id !== 'antigravity' || info?.mode === row.mode);
    button.hidden = !available && !blocked;
    button.classList.toggle('blocked', blocked);
    if (blocked) {
      const latest = info?.latest || row.updateFailure.attempted || '';
      const label = t('{0} runtime: update to v{1} is blocked. View details')
        .replace('{0}', () => row.name).replace('{1}', () => latest);
      button.title = label;
      button.setAttribute('aria-label', label);
      continue;
    }
    if (!available) continue;
    const label = t('{0} runtime: v{1} → v{2}. View update')
      .replace('{0}', () => row.name).replace('{1}', () => info.installed).replace('{2}', () => info.latest);
    button.title = label;
    button.setAttribute('aria-label', label);
  }
}
async function checkRuntimeUpdates() {
  if (!window.dshDesktop.runtimeCheckUpdates || checkingRuntimeUpdates || Date.now() - runtimeCheckedAt < runtimeCheckInterval) return;
  checkingRuntimeUpdates = true;
  runtimeCheckedAt = Date.now();
  try {
    const result = await window.dshDesktop.runtimeCheckUpdates();
    runtimeUpdates = result.ok && Array.isArray(result.engines) ? result.engines : [];
  } catch {
    runtimeUpdates = [];
  } finally {
    checkingRuntimeUpdates = false;
    renderRuntimeUpdates();
  }
}
window.addEventListener('camellia:language', renderRuntimeUpdates);
function renderRuntimes(rows) {
  for (const row of rows) {
    const previous = runtimeRows.get(row.id);
    if (!previous || ['version', 'status', 'external', 'mode', 'file'].some(key => previous[key] !== row[key])) runtimeCheckedAt = 0;
    runtimeRows.set(row.id, row);
    const button = document.querySelector(`[data-mode="${row.id}"]`);
    if (!button) continue;
    const name = engineRows[row.id]?.short || row.id;
    const action = (row.updating ? t('Updating {0}…') : row.status === 'ready' ? t('Open {0}') : row.status === 'installing' ? t('Downloading {0}…')
      : row.status === 'error' ? t('Retry download & open {0}') : t('Download & open {0}')).replace('{0}', () => name);
    button.querySelector('.engine-state').textContent = action;
    button.setAttribute('aria-label', action);
    button.dataset.runtimeState = row.status;
    button.disabled = row.updating || row.status === 'installing' || (button === activeButton && row.status !== 'error');
    if (row.id !== activeButton?.dataset.mode) continue;
    if (row.status === 'installing') {
      runtimeMessage = `${row.name}: ${row.message || t('Preparing runtime…')}`;
      showProgress();
    }
    if (row.status === 'ready') { runtimeMessage = ''; showProgress(); }
    if (row.status === 'error') {
      clearInterval(progressTimer);
      status.textContent = t('{0} could not be prepared. Retry in Settings → Engine Settings.').replace('{0}', () => row.name);
      status.className = 'error';
      activeButton = null;
    }
  }
  renderRuntimeUpdates();
}
window.dshDesktop.onRuntimeState(rows => { renderRuntimes(rows); void checkRuntimeUpdates(); });
window.addEventListener('camellia:language', () => {
  if (runtimeRows.size) renderRuntimes([...runtimeRows.values()]);
  if (activeButton) showProgress();
  renderOverview();
});
window.dshDesktop.onNetworkHealth(payload => window.CamelliaNetworkNotice?.sync(payload));
window.dshDesktop.onConversationEvent?.(() => void refreshOverview());
window.dshDesktop.onArchivedChanged?.(() => void refreshOverview());
window.dshDesktop.onConversationStatus?.(() => void refreshOverview());
async function refreshRuntimes(background = false) {
  try {
    const result = await window.dshDesktop.runtimeState();
    if (!result.ok) throw new Error(result.error);
    renderRuntimes(result.engines);
    void checkRuntimeUpdates();
  } catch (error) {
    if (!background) { status.textContent = error.message; status.className = 'error'; }
  }
}
window.addEventListener('focus', () => { void refreshRuntimes(true); void refreshOverview(); });
const cached = cachedOverview();
if (cached && (cached.active?.length || cached.recent?.length)) {
  overview = cached;
  renderOverview();
} else renderOverview();
renderEngines();
void refreshRuntimes();
void refreshOverview();
