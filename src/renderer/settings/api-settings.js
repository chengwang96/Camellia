'use strict';
const api = window.dshDesktop, $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = value => new Intl.NumberFormat(window.CamelliaI18n.locale, { maximumFractionDigits: 2 }).format(value || 0);
const compact = value => new Intl.NumberFormat(window.CamelliaI18n.locale, { maximumFractionDigits: 1, notation: 'compact' }).format(value || 0);
const when = value => value ? new Date(value).toLocaleString(window.CamelliaI18n.locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : "Not queried yet";
const relativeTime = value => {
  const at = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(at)) return '—';
  const t = window.CamelliaI18n.t, minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes < 1) return t('Just now');
  if (minutes < 60) return t('{0} min ago').replace('{0}', String(minutes));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('{0} hr ago').replace('{0}', String(hours));
  const days = Math.floor(hours / 24);
  return days < 7 ? t('{0} days ago').replace('{0}', String(days)) : when(value);
};
const uid = () => crypto.randomUUID();
const routingId = window.CamelliaModelNames.canonicalModelId;
const maskKey = value => { const s = String(value || ''); return s.length > 12 ? s.slice(0, 4) + '…' + s.slice(-4) : '••••••••'; };
const keyName = (key, index = 0) => key.name || key.maskedKey || `Key ${index + 1}`;
// A stored failure carries either a stable kind (new records) or only the old
// English reason. Prefer the kind so the same state reads correctly in every
// language; fall back to the stored text for records written before kinds existed.
const failureLabel = entry => window.CamelliaFailureLabels.failureLabel(entry, window.CamelliaI18n.t);
const mark = type => ({ gemini: 'G', ollama: 'O', mimo: 'M', 'mimo-token-plan-cn': 'M', 'mimo-token-plan-sgp': 'M', 'mimo-token-plan-ams': 'M', nvidia: 'N', kimi: 'K', 'kimi-code': 'K', deepseek: 'D', commandcode: '⌘', opencode: 'OC', 'opencode-go': 'OC', qclaw: 'Q' }[type] || 'API');
const brandFile = window.CamelliaProviderBrands.providerBrand;
function brandMark(provider, { engine = '' } = {}) {
  const fallback = mark(provider?.type || engine);
  const file = brandFile(provider);
  if (!file) return fallback;
  const extension = file === 'qclaw' ? 'png' : 'svg';
  return `<span class="provider-brand" data-fallback="${esc(fallback)}"><img src="../../../assets/brands/${file}.${extension}" alt=""></span>`;
}
// A missing or unreadable local asset must never leave an empty square. Keep
// the fallback in one delegated listener because the settings CSP blocks
// inline image event handlers.
document.addEventListener('error', event => {
  const image = event.target;
  const brand = image?.closest?.('.provider-brand');
  if (!brand || !brand.contains(image)) return;
  brand.replaceWith(document.createTextNode(brand.dataset.fallback || 'API'));
}, true);
const titles = {
  subscriptions: "Subscription accounts",
  providers: "API access",
  usage: "Usage",
  general: "General",
  shortcuts: "Keyboard shortcuts",
  data: "Data & backups",
  network: "Network",
  archived: "Archived",
  calendar: "Calendar",
  mobile: "Mobile access",
  channels: "Third-party integrations",
  engines: "Engine Settings",
  models: "Model Settings",
};
let config, live, presets = [], insight = { providers: {}, keys: {} }, selected = null, view = 'general';
let apiTab = 'connect', apiStatusRefreshing = false;
const expandedKeys = new Set();
let insightsLoaded = false, insightsPending = null, insightsRevision = 0;
let balanceKey = null, usageData = [], usageSource = 'all', usageDetailsResetTimer = null;
let currentPreferences = null;
let catalog = [], catalogSelected = new Set(), catalogProvider = null;
let statusTimer, statusScope;
function status(text, error = false, { scope, timeoutMs = error ? 0 : 2500 } = {}) {
  if (scope?.closest('[hidden]')) return;
  const toast = $('statusToast');
  if (text) text = window.CamelliaI18n?.t?.(text) || text;
  $('status').textContent = text; $('status').className = error ? 'error' : '';
  clearTimeout(statusTimer);
  statusScope = scope;
  toast.hidden = !text;
  if (text && timeoutMs) statusTimer = setTimeout(() => { toast.hidden = true; }, timeoutMs);
}
// Provider edits save on change, like the engine and subscription pages. A
// revision counter survives an edit that lands while a save is in flight.
let revision = 0, savedRevision = 0, saving = false, saveTimer = null, saveChain = Promise.resolve(), lastSaveError = null;
const savedModels = new WeakMap();
const isDirty = () => revision !== savedRevision;
function edited(immediate = false) {
  revision++;
  clearTimeout(saveTimer);
  // Save shortly after typing stops; leaving the field flushes immediately.
  if (immediate) void flushSave();
  else saveTimer = setTimeout(() => { saveTimer = null; void flushSave(false); }, 700);
}
// A key or model row starts empty and only becomes valid once it is filled in.
// Stay quiet for those half-finished rows and save as soon as they are usable,
// instead of flashing a validation error on every "add row" click.
function draftComplete() {
  return !config.providers.some(p => !String(p.baseUrl || '').trim()
    || p.models.some(m => (savedModels.has(m) || String(m.id || '').trim() || String(m.upstream || '').trim())
      && (!String(m.id || '').trim() || !String(m.upstream || '').trim()))
    || p.keys.some(k => !String(k.key || '').trim() && !k.maskedKey && k.name && p.type !== 'qclaw'));
}
function providerSnapshot() {
  const snapshot = structuredClone(config);
  snapshot.providers = snapshot.providers.flatMap((provider, index) => {
    const draft = config.providers[index];
    if (!String(provider.baseUrl || '').trim()) {
      const stored = live.providers.find(item => item.id === provider.id);
      if (!stored) return [];
      provider.baseUrl = stored.baseUrl;
    }
    provider.keys = provider.keys.filter(key => String(key.key || '').trim() || key.maskedKey);
    provider.models = provider.models.flatMap((model, modelIndex) => {
      if (String(model.id || '').trim() && String(model.upstream || '').trim()) return [model];
      const stored = savedModels.get(draft.models[modelIndex]);
      return stored ? [structuredClone(stored)] : [];
    });
    return [provider];
  });
  return snapshot;
}
function modelReferences() {
  return config.providers.flatMap(provider => provider.models.map(model => {
    const id = String(model.id || '').trim(), upstream = String(model.upstream || '').trim();
    const stored = savedModels.get(model), complete = id && upstream;
    return { providerId: provider.id, model, id: complete ? routingId(id) : stored?.id,
      upstream: complete ? upstream : stored?.upstream };
  }));
}
function rememberSavedModels(references = modelReferences()) {
  for (const reference of references) {
    const stored = live.providers.find(item => item.id === reference.providerId);
    const saved = stored?.models.find(item => item.id === reference.id && item.upstream === reference.upstream);
    if (saved) savedModels.set(reference.model, structuredClone(saved));
  }
}
function flushSave(explicit = true) {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveChain = saveChain.then(() => saveProviders(explicit));
  return saveChain;
}
async function saveProviders(explicit) {
  if (saving || !isDirty()) return;
  saving = true;
  renderWebToolsSettings();
  try {
    let warning = null;
    // Keep saving until the revision stops moving, so an edit typed during the
    // round trip is never dropped.
    do {
      while (isDirty()) {
        const target = revision, snapshot = providerSnapshot(), references = modelReferences();
        const result = await api.apiRouterSaveConfig(snapshot);
        if (!result.ok) throw new Error(result.error);
        savedRevision = target; lastSaveError = null; warning = result.warning || null;
        live = { ...live, ...result.state };
        rememberSavedModels(references);
        syncMaskedKeys(snapshot);
      }
      const data = await api.providerInsights().catch(error => ({ ok: false, error: error.message }));
      if (data.ok) applyProviderInsights(data);
      else warning = warning || data.error;
    } while (isDirty());
    if (current()?.type === 'qclaw') renderKeys();
    showLive(); updateKeyStats(); renderRoutes(); renderProviders(); renderModelChips();
    if (warning) status(warning, true);
    else if (draftComplete()) status("Saved. All engines share these connections.");
    else if (explicit) status("Complete the API URL, key or model fields to finish saving.", true);
  } catch (e) { lastSaveError = e.message; status(e.message, true); }
  finally { saving = false; renderWebToolsSettings(); }
}
// The router stores keys masked; mirror that back into the open editor so a
// secret that has been saved stops sitting in a password field.
function syncMaskedKeys(snapshot) {
  let changed = false;
  for (const p of config.providers) {
    const stored = (live.providers || []).find(item => item.id === p.id); if (!stored) continue;
    const submittedProvider = snapshot?.providers.find(item => item.id === p.id);
    for (const [field, inputId] of [['baseUrl', 'pUrl'], ['anthropicBaseUrl', 'pAUrl']]) {
      // Only mirror a normalized URL if it still matches the submitted edit.
      // A newer edit typed during the save must keep its value.
      if (!submittedProvider || p[field] !== submittedProvider[field] || p[field] === stored[field]) continue;
      p[field] = stored[field];
      if (selected === p.id && $(inputId)) $(inputId).value = stored[field] || '';
    }
    if (p.type === 'qclaw') {
      if (JSON.stringify(p.keys) !== JSON.stringify(stored.keys)) changed = true;
      p.keys = structuredClone(stored.keys); p.baseUrl = stored.baseUrl;
      continue;
    }
    for (const k of p.keys) {
      if (snapshot) {
        const submitted = snapshot.providers.find(item => item.id === p.id)?.keys.find(item => item.id === k.id);
        if (!submitted || String(k.key || '').trim() !== String(submitted.key || '').trim()) continue;
      }
      const saved = stored.keys.find(item => item.id === k.id); if (!saved?.maskedKey) continue;
      k.maskedKey = saved.maskedKey;
      if (!k.key) continue;
      k.key = '';
      const input = document.querySelector(`[data-key-card="${k.id}"] [data-field=key]`);
      if (input) {
        input.value = '';
        input.placeholder = saved.maskedKey + ' · Leave blank to keep';
        input.closest('.key-row').querySelector('.key-summary small').textContent = saved.maskedKey;
      }
    }
  }
  return changed;
}
function current() { return config?.providers.find(p => p.id === selected); }
async function assertClean() {
  if (!isDirty()) return;
  await flushSave();
  if (isDirty()) throw new Error(lastSaveError || "API changes could not be saved. Check the highlighted error and try again.");
}
function providerAvailability(provider) {
  const t = window.CamelliaI18n.t, keys = provider.keys || [];
  if (provider.enabled === false) return { text: t('Disabled'), cls: '' };
  if (!keys.length) return { text: t('Not connected'), cls: '' };
  const available = keys.filter(key => key.enabled !== false && keyBadge(key)[1] === 'good').length;
  if (available === keys.length) return { text: t('All available'), cls: 'good' };
  if (available > 0) return { text: t('{0} / {1} available').replace('{0}', String(available)).replace('{1}', String(keys.length)), cls: 'warn' };
  return { text: t('Needs attention'), cls: 'bad' };
}
function providerRouteState(provider) {
  if (provider.enabled === false) return { cls: '', text: window.CamelliaI18n.t('Provider disabled') };
  if (!(provider.keys || []).length) return { cls: '', text: window.CamelliaI18n.t('Add a key to connect') };
  const availability = providerAvailability(provider);
  return { cls: availability.cls, text: availability.text };
}
function providerQuotaSummary(provider) {
  const t = window.CamelliaI18n.t;
  const snapshots = [];
  for (const key of provider.keys || []) {
    const detail = insight.keys?.[key.id], quota = live.quota?.[key.id];
    if (detail?.latest || detail?.error) snapshots.push({ latest: detail.latest || null, error: detail.error || quota?.error || null, exhausted: quota?.exhausted === true });
    else if (quota) snapshots.push({ latest: {
      at: quota.checkedAt ? new Date(quota.checkedAt).toISOString() : null,
      windows: quota.windows || [], balances: quota.balances || [],
    }, error: quota.error || null, exhausted: quota.exhausted === true });
  }
  const capability = insight.providers?.[provider.id];
  if (!snapshots.length) {
    return {
      value: capability?.supported === false ? t('Not supported') : t('Not queried'),
      label: capability?.supported === false ? '' : t('Quota'), state: '', percent: null,
    };
  }
  const windows = snapshots.flatMap(snapshot => snapshot.latest?.windows || []);
  const balances = snapshots.flatMap(snapshot => snapshot.latest?.balances || []);
  const remainingValues = windows.map(remaining).filter(value => value !== null);
  const needsAttention = snapshots.some(snapshot => snapshot.error || snapshot.exhausted)
    || remainingValues.some(value => value <= 0);
  if (remainingValues.length) {
    // A quota window belongs to one key. Sum the lowest remaining window per
    // key, so a fully spent key does not erase the capacity still available in
    // the rest of the pool. The meter uses the same pool total, with a full
    // scale of 100% per key.
    const keyTotals = snapshots.map(snapshot => {
      const values = (snapshot.latest?.windows || []).map(remaining).filter(value => value !== null);
      return values.length ? Math.min(...values) : null;
    }).filter(value => value !== null);
    const total = keyTotals.reduce((sum, value) => sum + value, 0);
    const multiKey = (provider.keys || []).length > 1;
    const capacity = Math.max(100, (provider.keys || []).length * 100);
    return {
      value: multiKey
        ? t('{0}% / {1}% remaining').replace('{0}', fmt(total)).replace('{1}', fmt(capacity))
        : t('{0}% remaining').replace('{0}', fmt(total)),
      label: multiKey ? t('Total remaining') : t('Quota'),
      state: needsAttention || total / capacity * 100 < 20 ? 'warn' : 'good', percent: total / capacity * 100,
    };
  }
  if (balances.length) {
    const positive = balances.filter(balance => Number(balance.value) > 0);
    const totals = new Map();
    for (const balance of positive) {
      const currency = balance.currency || balance.id || '';
      const total = totals.get(currency);
      if (total) total.value += Number(balance.value);
      else totals.set(currency, { id: currency, label: balance.label, value: Number(balance.value), currency });
    }
    const totalBalances = [...totals.values()];
    const detail = compactBalanceSummary(totalBalances.length ? totalBalances : balances);
    const multi = (provider.keys || []).length > 1 || positive.length > 1;
    if (!positive.length) {
      return {
        value: t('No available balance'), label: t('Balance'),
        state: 'warn', percent: null, title: detail,
      };
    }
    if (totalBalances.length > 1) {
      return {
        value: t('Multiple currencies'), label: multi ? t('Total balance') : t('Balance'),
        state: needsAttention ? 'warn' : 'good', percent: null, title: detail,
      };
    }
    return {
      value: money(totalBalances[0]),
      label: multi ? t('Total balance') : t('Balance'),
      state: needsAttention ? 'warn' : 'good', percent: null, title: detail,
    };
  }
  return {
    value: needsAttention ? t('Needs attention') : t('Not queried'),
    label: t('Quota'), state: needsAttention ? 'warn' : '', percent: null,
  };
}
function syncApiPanels() {
  const editing = !!current();
  $('apiStatusRail').hidden = editing;
  $('apiTabs').hidden = editing;
  $('providersHeading').hidden = editing;
  $('providers').hidden = editing;
  $('balancesSection').hidden = editing;
  $('providersConnectPanel').hidden = !editing && apiTab !== 'connect';
  $('providersQuotaPanel').hidden = editing || apiTab !== 'quota';
}
function setApiTabCount(element, count) {
  if (!element) return;
  const total = Math.max(0, Number(count) || 0);
  element.textContent = total ? fmt(total) : '';
  element.hidden = !total;
  element.closest('[role="tab"]')?.classList.toggle('has-count', total > 0);
}
function setApiTab(next, { focusTab = false } = {}) {
  apiTab = next === 'quota' ? 'quota' : 'connect';
  for (const tab of [$('apiConnectTab'), $('apiQuotaTab')]) {
    const active = tab.dataset.apiTab === apiTab;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  syncApiPanels();
  if (!current() && apiTab === 'quota') renderBalances();
  if (focusTab) requestAnimationFrame(() => (apiTab === 'quota' ? $('apiQuotaTab') : $('apiConnectTab')).focus());
}
function dismissHiddenStatus() {
  if (statusScope?.closest('[hidden]')) status('');
}
function setView(next, engine, focus) {
  let requestedApiTab = null;
  if (isDirty()) void flushSave();
  // Keep older download links working, including the requested engine.
  if (next === 'runtimes') next = focus === 'python' || focus === 'runtime-path-python' ? 'general' : 'engines';
  if (next === 'general' && ['quickSwitchModels', 'conversationSessionTtl', 'conversationSessionLimit'].includes(focus)) next = 'models';
  if (next === 'models' && ['subscriptionModels', 'subscriptionModelsTitle'].includes(focus)) { next = 'subscriptions'; focus = null; }
  if (next === 'models' && ['webToolsSection', 'webToolsProvider', 'webToolsFetchMode', 'webToolsAddApi'].includes(focus)) { next = 'network'; focus = 'networkWebToolsSection'; }
  if (next === 'models' && ['multiKeyConcurrency', 'multiKeyFailover'].includes(focus)) { next = 'providers'; focus = null; }
  if (next === 'models' && ['preloadWebProviders'].includes(focus)) { next = 'general'; focus = null; }
  if (next === 'models' && ['computerUseEnabled', 'computerUseNoConfirmation', 'computerUseCuaDriver', 'computerUseChromeMcp',
    'computerUseDesktopStatus', 'computerUseRuntimeStatus', 'computerUseAdvanced'].includes(focus)) { next = 'channels'; focus = null; }
  if (next === 'engines' && focus === 'account') { next = 'subscriptions'; focus = engine; }
  if (next === 'providers' && ['kimi', 'codex', 'antigravity'].includes(focus)) next = 'subscriptions';
  if (next === 'balances') { next = 'providers'; requestedApiTab = 'quota'; }
  if (next === 'providers' && ['quota', 'balances', 'balanceSearch', 'balanceProvider'].includes(focus)) requestedApiTab = 'quota';
  if (next === 'storage') { next = 'data'; focus ||= 'storageSection'; }
  if (next === 'general' && ['dataDirectorySection', 'dataPath', 'dataDirectoryStatus', 'migrateDataDirectory', 'openLogs',
    'dataMigrationSection', 'dataMigrationStatus', 'exportData', 'importData', 'storageSection'].includes(focus)) next = 'data';
  // The connection settings live on their own page now; the download prompt and
  // older links still ask for General or Runtime, so redirect them.
  if (next === 'general' && (focus === 'networkMode' || focus === 'downloadProxyUrl')) next = 'network';
  if (!titles[next]) next = 'general';
  view = next;
  for (const id of Object.keys(titles)) $(id + 'Page').hidden = id !== next;
  // A status toast belongs to the page that raised it. Leaving that page must
  // clear it rather than showing an unrelated message over the next panel.
  if (typeof statusScope !== 'undefined' && statusScope?.closest('[hidden]')) status('');
  document.querySelectorAll('[data-view]').forEach(button => { button.classList.toggle('active', button.dataset.view === next); button.setAttribute('aria-current', button.dataset.view === next ? 'page' : 'false'); });
  renderPageHeader();
  if (next === 'providers') setApiTab(requestedApiTab || 'connect');
  engineUI.setVisible(next === 'engines');
  window.mobileAccessUI.setVisible(next === 'mobile');
  // The settings page and the standalone Mobile access window share the same
  // stored name. Showing the page re-reads it, so a save made in the other
  // window is not shadowed by the value loaded when this page opened.
  if (next === 'mobile' && window.mobileAccessUI?.refresh) void window.mobileAccessUI.refresh();
  if (next === 'channels') window.feishuChannelUI?.ensure?.();
  if (next === 'usage' && live) { fillUsageFilters(); renderUsage(); }
  if (next === 'providers' || next === 'usage') void loadProviderInsights();
  if (next === 'providers' && live) renderBalances();
  if (next === 'subscriptions') void engineUI.accountsPage(focus || engine);
  if (next === 'engines') {
    void engineUI.select(engine || engineUI.selected());
    void engineUI.runtimePage({ checkUpdates: focus === 'updates' });
  }
  if (next === 'general') void engineUI.pythonPage();
  if (next === 'models') void renderModelSettings();
  if (next === 'archived') void renderArchived();
  if (next === 'calendar') void calendarUI.refresh(focus);
  if (next === 'network') { renderWebToolsSettings(); void loadNetworkSettings(focus); }
  if (next === 'data' && focus) requestAnimationFrame(() => {
    if (view === 'data' && $(focus)?.closest('#dataPage')) $(focus).scrollIntoView({ block: 'center' });
  });
  if (next === 'data') void resumeStorageScan();
}
function renderPageHeader() {
  const t = text => window.CamelliaI18n?.t ? window.CamelliaI18n.t(text) : text;
  const pageSubtitles = {
    providers: "Manage provider keys, model availability, and the local shared route.",
    general: "Language, appearance, conversations, tools, and shared resources.",
    data: "Inspect local storage, move or back up data, and manage diagnostics.",
    engines: "Install runtimes and configure how each engine behaves.",
    archived: "Review, restore, or permanently delete archived conversations.",
  };
  const title = titles[view] || titles.general;
  const titleNode = $('pageTitle');
  if (titleNode.dataset) titleNode.dataset.i18nSource = title;
  titleNode.textContent = t(title);
  const subtitle = pageSubtitles[view] || '';
  const subtitleNode = $('pageSubtitle');
  subtitleNode.hidden = !subtitle;
  if (subtitle) {
    if (subtitleNode.dataset) subtitleNode.dataset.i18nSource = subtitle;
  } else subtitleNode.removeAttribute?.('data-i18n-source');
  subtitleNode.textContent = subtitle ? t(subtitle) : '';
}
function navigateSettings(target = {}) {
  if (target.subscriptionId) balanceKey = target.subscriptionId;
  setView(target.subscriptionId ? 'subscriptions' : target.page || 'general', target.engine,
    target.subscriptionId ? 'kimi' : target.tab || target.focus);
}
const engineUI = window.createEngineSettingsUI({ api, status, dismissHiddenStatus, navigate: navigateSettings,
  onAccountPanelShown: (engine, panel) => void renderSubscriptionVisibility(engine, panel) });
const calendarUI = createCalendarUI($('calendarPage'), api, {
  createCollection: createCalendarSettingsCollection,
});
api.onCalendarChanged(() => { if (view === 'calendar') void calendarUI.refresh(); });
api.onSettingsNavigate(navigateSettings);
function showLive() {
  const t = window.CamelliaI18n.t;
  $('routerLabel').textContent = t(live.running ? "Router running" : "Setup required");
  $('routerDot').classList.toggle('online', !!live.running);
  $('apiStatusDot').classList.toggle('online', !!live.running);
  $('apiStatusLabel').textContent = t(live.running ? "Router running" : "Setup required");
  const address = live.url || (live.port ? `http://127.0.0.1:${live.port}` : '');
  $('apiEndpoint').textContent = address || '—';
  $('routerEndpoint').textContent = address || '—';
  $('copyApiEndpoint').disabled = !address;
  $('copyRouterUrl').disabled = !address;

  const providers = live.providers || [];
  const keys = providers.flatMap(provider => provider.keys || []);
  const available = live.enabled === false ? 0 : providers.reduce((sum, provider) => {
    if (provider.enabled === false) return sum;
    return sum + (provider.keys || []).filter(key => key.enabled !== false
      && !live.usage?.[key.id]?.blocked
      && !(live.quotaCheck?.enabled !== false && !live.quota?.[key.id]?.stale && live.quota?.[key.id]?.exhausted)).length;
  }, 0);
  setApiTabCount($('apiProviderTabCount'), providers.length);
  const keyHealth = $('apiKeyHealth');
  keyHealth.hidden = !keys.length;
  keyHealth.classList.toggle('good', keys.length > 0 && available === keys.length);
  keyHealth.classList.toggle('warn', keys.length > 0 && available < keys.length);
  keyHealth.textContent = !keys.length ? ''
    : available === keys.length
      ? t('All {0} keys available').replace('{0}', fmt(keys.length))
      : t('{0} of {1} keys available').replace('{0}', fmt(available)).replace('{1}', fmt(keys.length));

  $('live').textContent = live.running ? address : t(live.error || 'The router starts after you add models and keys.');
}
function keyBadge(k) {
  const t = window.CamelliaI18n.t;
  const u = live.usage?.[k.id] || {}, info = insight.keys[k.id] || {}, v = info.verification;
  if (!k.enabled) return ["Disabled", ''];
  if (u.blocked) return ["Authentication failed", 'bad'];
  if (live.quotaCheck?.enabled !== false && !live.quota?.[k.id]?.stale && live.quota?.[k.id]?.exhausted) return [t(live.quota[k.id].balanceExhausted ? 'Balance exhausted' : 'Quota exhausted'), 'bad'];
  if (v && !v.ok) return ["Validation failed", 'bad'];
  if (u.requests) return ["Used", 'good'];
  if (v?.ok) return ["Model verified", 'good'];
  if (info.status === 'ok') return ["Account connected", 'good'];
  return ["Not verified", ''];
}
function renderProviders() {
  const t = window.CamelliaI18n.t;
  const keyTotal = config.providers.reduce((sum, provider) => sum + provider.keys.length, 0);
  $('providerSummary').textContent = t(`Providers: ${fmt(config.providers.length)} · Keys: ${fmt(keyTotal)}`);
  setApiTabCount($('apiProviderTabCount'), config.providers.length);
  $('providers').hidden = !!current();
  const rows = config.providers.map(p => {
    const availability = providerAvailability(p), quota = providerQuotaSummary(p);
    return `<article class="provider">
      <div class="provider-overview">
        <button class="provider-open" type="button" data-select="${p.id}" aria-label="${esc(t('Manage {0}').replace('{0}', p.name))}">
          <span class="provider-mark">${brandMark(p)}</span>
          <span class="provider-identity"><strong>${esc(p.name)}</strong><small>${esc(t(`Keys: ${p.keys.length} · Models: ${p.models.length}`))}</small></span>
        </button>
        <span class="provider-health ${availability.cls}">${esc(availability.text)}</span>
      </div>
      <div class="provider-quota ${quota.state}"${quota.title ? ` title="${esc(quota.title)}"` : ''}>
        <div class="provider-quota-value"><strong>${esc(quota.value)}</strong></div>
        ${quota.label ? `<small>${esc(quota.label)}</small>` : ''}
      </div>
      <div class="provider-actions">
        <label class="provider-priority-control">
          <span data-i18n>Priority</span>
          <select data-priority-provider="${p.id}" aria-label="${esc(t('API priority'))}: ${esc(p.name)}">
            <option value="1"${Math.sign(p.priority ?? 0) === 1 ? ' selected' : ''}>${esc(t('High'))}</option>
            <option value="0"${Math.sign(p.priority ?? 0) === 0 ? ' selected' : ''}>${esc(t('Default'))}</option>
            <option value="-1"${Math.sign(p.priority ?? 0) === -1 ? ' selected' : ''}>${esc(t('Low'))}</option>
          </select>
        </label>
        <button class="provider-manage" type="button" data-select="${p.id}">${esc(t('Manage keys'))} <span aria-hidden="true">›</span></button>
      </div>
    </article>`;
  }).join('');
  $('providers').innerHTML = rows ? `<div class="provider-list-head" aria-hidden="true">
    <span>${esc(t('Providers'))}</span><span>${esc(t('Connection status'))}</span>
    <span>${esc(t('Balances & Quotas'))}</span><span>${esc(t('Priority'))}</span>
  </div>${rows}` : "<div class=\"empty\"><img src=\"../../../assets/icon-256.png\" alt=\"\"><h2 data-i18n>Add your first provider</h2><p data-i18n>Choose a service, paste your keys, and select models.</p></div>";
  syncApiPanels();
}
function renderEditor() {
  renderProviders();
  const p = current(); $('editor').hidden = !p;
  syncApiPanels();
  if (!p) { $('editor').innerHTML = ''; return; }
  $('editor').innerHTML = `<button class="back" id="backProviders" data-i18n>← All providers</button>
    <div class="editor-heading"><span class="provider-mark">${brandMark(p)}</span><input id="pName" value="${esc(p.name)}" aria-label="Provider name" data-i18n-attrs="aria-label"><label class="provider-enabled"><input id="pEnabled" type="checkbox" ${p.enabled ? 'checked' : ''}><span data-i18n>Enabled</span></label></div>
    <section class="provider-route-summary" id="providerRouteSummary" aria-label="Route summary" data-i18n-attrs="aria-label">
      <div class="route-summary-main">
        <span class="route-summary-eyebrow" data-i18n>Route now</span>
        <div class="route-summary-chain" id="routeSummaryChain"></div>
        <p class="route-summary-copy" id="routeSummaryCopy"></p>
      </div>
      <div class="route-summary-side">
        <span class="route-summary-state" id="routeSummaryState"></span>
        <label class="route-priority-control" for="pPriority"><span data-i18n>API priority</span><select id="pPriority" aria-describedby="pPriorityHint"><option value="-1" data-i18n>Low</option><option value="0" data-i18n>Default</option><option value="1" data-i18n>High</option></select></label>
        <button type="button" class="settings-help-toggle route-help-toggle" id="providerRoutingToggle" aria-expanded="false" aria-controls="providerRoutingHelp"><span data-i18n>Routing behavior</span></button>
      </div>
    </section>
    <div class="provider-options" id="providerOptions">
      <p class="hint" id="pPriorityHint" data-i18n>Routes use High, Default, then Low priority.</p>
      <div id="providerRoutingHelp" class="settings-help provider-routing-help" hidden><p class="hint" data-i18n>Manage concurrency and failover in Model Settings. Next route switches among available keys at the highest available priority.</p></div>
    </div>
    ${p.type.startsWith('mimo-token-plan-') ? '<p class="hint" id="mimoTokenPlanHint" data-i18n>Use your Token Plan tp- key and the region shown in your console. Coding use only. Do not add a pay-as-you-go route for the same model unless you want paid fallback. Check remaining Credits in the MiMo console.</p>' : ''}
    ${p.type === 'mimo' ? '<p class="hint" id="mimoApiHint" data-i18n>Use a regular MiMo API key, not a Token Plan tp- key. Requests are billed to your API balance. Adding this provider alongside Token Plan for the same model allows paid fallback.</p>' : ''}
    <div class="section-head key-pool-head"><h2 data-i18n>${p.type === 'qclaw' ? 'Connection' : 'Key pool'}<span class="section-count" id="keyCount"></span></h2><div class="section-actions"><button id="showImport" ${p.type === 'qclaw' ? 'hidden' : ''} data-i18n>Import keys</button><button id="addKey" ${p.type === 'qclaw' ? 'hidden' : ''} data-i18n>+ Add key</button></div></div>
    <p class="hint key-pool-hint" id="keyOrderHint" ${p.type === 'qclaw' ? 'hidden' : ''} data-i18n>Keys are tried in order. Open Details for usage and actions.</p>
    <div id="keyImport" class="key-import" hidden><label for="bulkKeys" data-i18n>One key per line</label><textarea id="bulkKeys" placeholder="Paste API keys" spellcheck="false" aria-describedby="bulkKeysHint" data-i18n-attrs="placeholder"></textarea><button id="importKeys" data-i18n>Add to key pool</button><p class="hint" id="bulkKeysHint" data-i18n>Duplicate keys for this provider are merged on save.</p></div>
    <div id="keyRows" class="key-list"></div>
    <div class="section"><div class="section-head"><h2 data-i18n>Models</h2><button id="mapModels" data-i18n>Map model aliases</button><button id="discoverModels" data-i18n>Fetch models</button></div><div id="modelChips" class="model-chips"></div>
      <div class="validation-panel"><div class="row verify-row"><label data-i18n>Validation model<select id="verifyModel" aria-label="Validation model" data-i18n-attrs="aria-label"></select></label><button id="verifyNow" data-verify-now aria-describedby="verifyHint" data-i18n>Validate</button></div><p class="hint" id="verifyHint" data-i18n>Validate sends a short model request and may incur a charge. Fetching the catalog only checks catalog access.</p></div>
      <details class="advanced" id="modelAdvanced"><summary data-i18n>Manual models and mappings</summary><p class="hint" data-i18n>Use one routing ID for aliases of the same model; keep versions, dates, variants and moving aliases separate. Recognized owner prefixes and case normalize automatically; upstream IDs stay unchanged. Saves automatically.</p><div class="table-scroll"><table class="model-table"><thead><tr><th data-i18n>Routing model ID</th><th data-i18n>Upstream model ID</th><th data-i18n>Protocol</th><th data-i18n>Context</th><th></th></tr></thead><tbody id="modelRows"></tbody></table></div><datalist id="routingModelIds"></datalist><button id="addModel" data-i18n>+ Add model</button></details>
    </div>
    <details class="advanced section secondary-settings" id="connectionAdvanced" ${p.type === 'custom' ? 'open' : ''}><summary data-i18n>Advanced connection settings</summary><div class="grid">
      <div class="full"><label for="pUrl" data-i18n>API URL</label><input id="pUrl" value="${esc(p.baseUrl)}" placeholder="https://api.example.com/v1" spellcheck="false" data-i18n-attrs="placeholder"></div>
      <div><label for="pProtocol" data-i18n>Default protocol</label><select id="pProtocol"><option value="openai" data-i18n>OpenAI Chat Completions</option><option value="anthropic" data-i18n>Anthropic Messages</option><option value="dual" data-i18n>Both protocols</option></select></div>
      <div class="full" id="aUrlField"><label for="pAUrl" data-i18n>Anthropic URL (leave blank if the same)</label><input id="pAUrl" value="${esc(p.anthropicBaseUrl || '')}" spellcheck="false"></div></div></details>
    <details class="advanced section secondary-settings"><summary data-i18n>Active routes and priority</summary><div id="routeRows"></div></details>
    <button id="deleteProvider" class="danger remove-provider" data-i18n>Remove provider</button>`;
  $('pProtocol').value = p.protocol; $('aUrlField').hidden = p.protocol !== 'dual';
  $('backProviders').onclick = () => { void flushSave(); selected = null; renderEditor(); };
  for (const [id, field] of [['pName','name'], ['pUrl','baseUrl'], ['pAUrl','anthropicBaseUrl']]) {
    $(id).oninput = e => {
      if (field !== 'name' && p[field] !== e.target.value) for (const model of p.models) delete model.thinking;
      p[field] = e.target.value; edited();
    };
    $(id).onblur = () => void flushSave();
  }
  $('pProtocol').onchange = e => { p.protocol = e.target.value; $('aUrlField').hidden = p.protocol !== 'dual'; edited(true); };
  $('pEnabled').onchange = e => { p.enabled = e.target.checked; edited(true); };
  $('pPriority').value = String(Math.sign(p.priority ?? 0));
  $('pPriority').onchange = e => { p.priority = Number(e.target.value); edited(true); renderRouteSummary(); };
  $('providerRoutingToggle').onclick = () => {
    const open = $('providerRoutingToggle').getAttribute('aria-expanded') !== 'true';
    $('providerRoutingToggle').setAttribute('aria-expanded', String(open));
    $('providerRoutingHelp').hidden = !open;
  };
  $('addKey').onclick = () => { const key = { id: uid(), key: '', name: '', enabled: true }; expandedKeys.add(key.id); p.keys.push(key); edited(); renderKeys(); renderRouteSummary(); };
  $('showImport').onclick = () => { $('keyImport').hidden = !$('keyImport').hidden; if (!$('keyImport').hidden) $('bulkKeys').focus(); };
  $('importKeys').onclick = () => {
    const keys = [...new Set($('bulkKeys').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    if (!keys.length) return status("Paste at least one key", true);
    p.keys = p.keys.filter(k => k.key || k.maskedKey);
    // A saved key comes back masked, so compare on the mask too. Otherwise a
    // pasted duplicate of an already-stored key appends a second entry that
    // looks distinct only because its stored value is masked.
    for (const key of keys) if (!p.keys.some(k => k.key === key || k.maskedKey === maskKey(key))) {
      const entry = { id: uid(), key, name: '', enabled: true };
      expandedKeys.add(entry.id); p.keys.push(entry);
    }
    $('bulkKeys').value = ''; $('keyImport').hidden = true; edited(true); renderKeys(); renderRouteSummary();
    status(window.CamelliaI18n.t('Added {0} keys.').replace('{0}', fmt(keys.length)));
  };
  $('addModel').onclick = () => { p.models.push({ id: '', upstream: '', protocol: 'auto' }); edited(); renderModels(); renderRouteSummary(); };
  $('mapModels').onclick = () => { $('modelAdvanced').open = true; $('modelRows').querySelector('[data-field="id"]')?.focus(); };
  $('discoverModels').onclick = () => discoverModels(p);
  $('deleteProvider').onclick = () => { for (const key of p.keys) expandedKeys.delete(key.id); config.providers = config.providers.filter(x => x.id !== p.id); selected = null; edited(true); renderEditor(); };
  renderKeys(); renderModels(); renderRoutes(); renderRouteSummary();
}
function renderRouteSummary() {
  const summary = $('providerRouteSummary');
  if (!summary) return;
  const p = current();
  if (!p) return;
  const t = window.CamelliaI18n.t;
  const activeKeys = (p.keys || []).filter(key => key.enabled !== false);
  const models = [...new Set((p.models || []).filter(model => model.id).map(model => routingId(model.id)))];
  const primary = activeKeys[0];
  const status = providerRouteState(p);
  $('routeSummaryChain').innerHTML = [
    `<span class="route-chip route-provider"><span class="route-chip-mark">${brandMark(p)}</span>${esc(p.name)}</span>`,
    primary ? `<span class="route-arrow" aria-hidden="true">→</span><span class="route-chip"><span class="route-dot" aria-hidden="true"></span>${esc(keyName(primary))}<small>Key 01</small></span>` : '',
    models[0] ? `<span class="route-arrow" aria-hidden="true">→</span><span class="route-chip route-model">${esc(models[0])}</span>` : '',
  ].join('');
  const priority = (p.priority ?? 0) === 1 ? 'High priority' : (p.priority ?? 0) === -1 ? 'Low priority' : 'Default priority';
  const fallback = activeKeys.length > 1
    ? t('Falls back through the {0} remaining keys in order.').replace('{0}', String(activeKeys.length - 1))
    : t('Add another key to enable fallback.');
  $('routeSummaryCopy').textContent = t(priority) + (window.CamelliaI18n.language === 'zh-CN' ? '。' : '. ') + fallback;
  const state = $('routeSummaryState');
  state.className = `route-summary-state ${status.cls}`;
  state.textContent = status.text;
}
function renderKeys() {
  const p = current(); if (!p) return;
  $('keyCount').textContent = p.keys.length || '';
  if (p.type === 'qclaw') {
    $('keyRows').innerHTML = p.keys.map(key => `<div class="key-card qclaw-card expanded" data-key-card="${key.id}"><div class="key-actions"><span data-i18n data-badge="${key.id}"></span><button data-verify="${key.id}" data-i18n>Validate</button><button data-key-usage="${key.id}" data-i18n>Usage</button><button data-reset-key="${key.id}" data-i18n>Reset</button></div><div class="key-note" data-note="${key.id}"></div></div>`).join('') || '<p class="hint key-list-empty" data-i18n>QClaw gateway was not found. Start QClaw and try again; no API key is required.</p>';
    updateKeyStats();
    return;
  }
  $('keyRows').innerHTML = p.keys.map((k,i) => {
    const open = expandedKeys.has(k.id) || !k.maskedKey;
    if (open) expandedKeys.add(k.id); else expandedKeys.delete(k.id);
    const detailsId = `key-details-${k.id}`;
    return `<article class="key-card${open ? ' expanded' : ''}" data-key-card="${k.id}"><div class="key-row"><input type="checkbox" data-key="${i}" data-field="enabled" ${k.enabled ? 'checked' : ''} aria-label="Enable key ${i+1}" data-i18n-attrs="aria-label"><span class="key-order" aria-hidden="true">${String(i + 1).padStart(2, '0')}</span><span class="key-summary"><strong>${esc(k.name || window.CamelliaI18n.t('Key {0}').replace('{0}', String(i + 1)))}</strong><small data-i18n>${esc(k.maskedKey || 'Not saved yet')}</small></span><input class="key-name" data-key="${i}" data-field="name" value="${esc(k.name)}" placeholder="Key ${i+1}" aria-label="Key label ${i+1}" data-i18n-attrs="aria-label placeholder"><input type="password" data-key="${i}" data-field="key" value="${esc(k.key || '')}" placeholder="${esc(k.maskedKey ? k.maskedKey + " · Leave blank to keep" : "Paste API key")}" aria-label="API Key ${i+1}" autocomplete="new-password" spellcheck="false" data-i18n-attrs="aria-label placeholder"><span data-i18n data-badge="${k.id}"></span><button type="button" class="key-disclosure" data-toggle-key="${k.id}" aria-expanded="${open}" aria-controls="${detailsId}" aria-label="Key details" title="Usage and actions" data-i18n-attrs="aria-label title"><span data-i18n>Details</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button></div><div class="key-details" id="${detailsId}" ${open ? '' : 'hidden'}><div class="key-actions"><div class="key-action-group"><button data-verify="${k.id}" data-i18n>Validate</button><button data-key-usage="${k.id}" data-i18n>Usage</button><button data-key-balance="${k.id}" data-i18n>Balance</button></div><div class="key-action-group key-action-secondary"><button data-up-key="${i}" aria-label="Move key up ${i+1}" ${i ? '' : 'disabled'} data-i18n-attrs="aria-label">↑</button><button data-down-key="${i}" aria-label="Move key down ${i+1}" ${i === p.keys.length-1 ? 'disabled' : ''} data-i18n-attrs="aria-label">↓</button><button data-reset-key="${k.id}" data-i18n>Reset</button><button data-remove-key="${i}" aria-label="Remove key ${i+1}" data-i18n-attrs="aria-label">×</button></div></div><div class="key-note" data-note="${k.id}"></div></div></article>`;
  }).join('') || "<p class=\"hint key-list-empty\" data-i18n>Add a key to connect this provider.</p>";
  updateKeyStats();
}
function updateKeyStats() {
  for (const k of current()?.keys || []) {
    const badge = document.querySelector(`[data-badge="${k.id}"]`), note = document.querySelector(`[data-note="${k.id}"]`);
    if (!badge || !note) continue;
    const t = window.CamelliaI18n.t;
    const [text, cls] = keyBadge(k), u = live.usage?.[k.id] || {}, v = insight.keys[k.id]?.verification;
    badge.className = `badge ${cls}`; badge.textContent = text;
    const cooldown = Object.entries(u.models || {}).filter(([,s]) => s.until > Date.now())
      .map(([m, s]) => `${m} · ${t('Cooldown until {0}').replace('{0}', when(s.until))}${s.kind ? ' · ' + failureLabel(s) : ''}`).join('; ');
    // Reported quota comes from the router, which reads it for every provider
    // with an account API, and is what keeps an exhausted key out of rotation.
    const quota = live.quota?.[k.id];
    const windows = (quota?.windows || []).map(window => `${t(window.label || window.id)} ${typeof window.usedPercent === 'number'
      ? fmt(window.usedPercent) + '%' : typeof window.remainingValue === 'number' ? money({ value: window.remainingValue, currency: window.unit }) : '—'}`).join(' · ');
    const balances = (quota?.balances || []).map(balance => `${balance.currency || balance.id} ${balance.value === null ? '—' : fmt(balance.value)}`).join(' · ');
    const quotaNote = (windows ? ` · ${t('Quota')}: ${windows}` : '') + (balances ? ` · ${t('Balance')}: ${balances}` : '')
      + (quota?.checkedAt ? ` · ${t('Updated ' + when(quota.checkedAt))}` : '')
      + (quota?.stale ? ` · ${t('Quota reading expired')}` : '')
      + (live.quotaCheck?.enabled === false && quota ? ` · ${t('Automatic quota checks disabled')}` : '')
      + (quota?.error ? ` · ${t('Quota check failed')}: ${quota.error}` : '');
    const usage = t('{0} successful · Input {1} / Output {2} tokens · Failed {3}')
      .replace('{0}', fmt(u.requests)).replace('{1}', fmt(u.inputTokens))
      .replace('{2}', fmt(u.outputTokens)).replace('{3}', fmt(u.failures));
    const validation = v ? ' · ' + t('Last validated {0}').replace('{0}', `${v.model} ${when(v.at)}`)
      + (v.error ? ' · ' + t(v.error) : '') : '';
    note.textContent = usage + validation + (cooldown ? ' · ' + cooldown : '') + (u.lastError ? ' · ' + failureLabel(u.lastError) : '') + quotaNote;
  }
}
function routeKeySummary(id) {
  const keys = (live.providers || []).filter(provider => provider.enabled !== false && provider.models.some(model => routingId(model.id) === id))
    .flatMap(provider => provider.keys.filter(key => key.enabled !== false));
  const available = live.enabled === false ? 0 : keys.filter(key => !live.usage?.[key.id]?.blocked && !(live.usage?.[key.id]?.models?.[id]?.until > Date.now())
    && !(live.quotaCheck?.enabled !== false && !live.quota?.[key.id]?.stale && live.quota?.[key.id]?.exhausted)).length;
  return window.CamelliaI18n.t('Available keys: {0} / {1}').replace('{0}', String(available)).replace('{1}', String(keys.length));
}
function renderModelChips() {
  const p = current(); if (!p) return;
  const groups = new Map();
  for (const model of p.models) if (model.id) {
    const id = routingId(model.id);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(model.upstream);
  }
  $('modelChips').innerHTML = [...groups].map(([id, upstreams]) => `<span class="model-chip" title="${esc(upstreams.join('\n'))}"><span class="model-chip-copy"><strong>${esc(id)}</strong><small>${esc(upstreams.length > 1 ? upstreams.length + ' ' + window.CamelliaI18n.t('upstream IDs') : window.CamelliaI18n.t('Model route'))}</small></span><span class="model-chip-key">${esc(routeKeySummary(id))}</span><button type="button" data-remove-model-group="${esc(id)}" aria-label="Remove model ${esc(id)}" data-i18n-attrs="aria-label">×</button></span>`).join('') || "<p class=\"hint\" data-i18n>Fetch the provider catalog and choose models, or add them manually.</p>";
}
function renderModels() {
  const p = current(); if (!p) return;
  renderModelChips();
  $('modelRows').innerHTML = p.models.map((m,i) => `<tr><td><input data-model="${i}" data-field="id" value="${esc(m.id)}" aria-label="Canonical model ID ${i+1}" spellcheck="false" data-i18n-attrs="aria-label"></td><td><input data-model="${i}" data-field="upstream" value="${esc(m.upstream)}" aria-label="Upstream model ID ${i+1}" spellcheck="false" data-i18n-attrs="aria-label"></td><td><select data-model="${i}" data-field="protocol" aria-label="Model protocol ${i+1}" data-i18n-attrs="aria-label"><option value="auto" data-i18n>Default</option><option value="openai" data-i18n>OpenAI</option><option value="anthropic" data-i18n>Anthropic</option></select></td><td><input type="number" min="4096" max="${m.maxContext || 2000000}" step="1024" data-model="${i}" data-field="contextWindow" value="${m.contextWindow || ''}" placeholder="${m.maxContext ? '\u2264 ' + m.maxContext : 'Auto'}" aria-label="Context window ${i+1}" data-i18n-attrs="aria-label placeholder" style="width:96px"></td><td><button data-remove-model="${i}" aria-label="Remove model ${i+1}" data-i18n-attrs="aria-label">×</button></td></tr>`).join('');
  document.querySelectorAll('[data-model][data-field=protocol]').forEach(el => { el.value = p.models[Number(el.dataset.model)].protocol || 'auto'; });
  const ids = [...new Set(config.providers.flatMap(provider => provider.models.map(model => routingId(model.id))).filter(Boolean))];
  $('routingModelIds').innerHTML = ids.map(id => `<option value="${esc(id)}"></option>`).join('');
  $('modelRows').querySelectorAll('[data-field="id"]').forEach(input => input.setAttribute('list', 'routingModelIds'));
  fillSelect($('verifyModel'), [...new Set(p.models.filter(m => m.id).map(m => routingId(m.id)))].map(id => [id, id]), "Select model", false);
}
function renderRoutes() {
  const p = current(); if (!p) return;
  $('routeRows').innerHTML = (live.models || []).filter(id => p.models.some(m => routingId(m.id) === id)).map(id => {
    const active = (live.providers || []).find(p => p.keys.some(k => k.id === live.active?.[id]));
    const key = active?.keys.find(k => k.id === live.active?.[id]);
    return `<div class="route-row"><span>${esc(id)}<br><small><span data-i18n>${esc(routeKeySummary(id))}</span> · ${active ? esc(active.name + ' · ' + keyName(key)) : '<span data-i18n>Use priority order</span>'}</small></span><button data-rotate="${esc(id)}" data-i18n>Next route</button><button data-reset-model="${esc(id)}" data-i18n>Reset priority</button></div>`;
  }).join('') || "<p class=\"hint\" data-i18n>Add models and keys to see available routes.</p>";
}
async function discoverModels(p) {
  const button = $('discoverModels'); button.disabled = true; status("Fetching model catalog…");
  try {
    await assertClean();
    const source = structuredClone(p);
    const result = await api.providerModels({ provider: source }); if (!result.ok) throw new Error(result.error);
    if (p.baseUrl !== source.baseUrl || p.anthropicBaseUrl !== source.anthropicBaseUrl || p.type !== source.type || !config.providers.includes(p)) return;
    catalog = result.models; catalogProvider = p.id; catalogSelected = new Set(p.models.map(model => model.upstream));
    let limits = 0, changed = false;
    for (const m of p.models) {
      const hit = catalog.find(x => x.upstream.replace(/:cloud$/, '') === m.upstream.replace(/:cloud$/, ''));
      if (hit?.maxContext && m.maxContext !== hit.maxContext) { m.maxContext = hit.maxContext; limits++; changed = true; }
      if (hit?.thinking && JSON.stringify(m.thinking) !== JSON.stringify(hit.thinking)) { m.thinking = structuredClone(hit.thinking); changed = true; }
    }
    if (changed) { edited(); renderModels(); }
    $('modelSearch').value = ''; renderCatalog(); $('modelDialog').showModal();
    status(limits
      ? `Found ${catalog.length} models. Context limits updated for ${limits} of your models.`
      : `Found ${catalog.length} models. Catalog access does not verify inference access for this key.`);
  } catch (e) { status(e.message, true); } finally { button.disabled = false; }
}
function renderCatalog() {
  const query = $('modelSearch').value.trim().toLowerCase(), p = config.providers.find(p => p.id === catalogProvider);
  $('catalogList').innerHTML = catalog.filter(m => [m.id, m.upstream].some(name => name.toLowerCase().includes(query))).map((m) => {
    const existing = p?.models.some(x => x.upstream === m.upstream);
    return `<label class="catalog-option"><input type="checkbox" data-catalog="${esc(m.upstream)}" ${catalogSelected.has(m.upstream) ? 'checked' : ''}>${esc(m.id)}${m.id !== m.upstream ? `<small class="hint">← ${esc(m.upstream)}</small>` : ''}${m.maxContext ? `<small class="hint">· ${Math.round(m.maxContext / 1024)}K ctx</small>` : ''}${existing ? "<small data-i18n>Added</small>" : ''}</label>`;
  }).join('') || "<p class=\"hint\" data-i18n>No matching models</p>";
}

function fillSelect(el, options, placeholder, includeAll = true) {
  const old = el.value;
  el.innerHTML = (includeAll || !options.length ? `<option data-i18n value="">${esc(placeholder)}</option>` : '') + options.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join('');
  if ([...el.options].some(o => o.value === old)) el.value = old;
}
function fillUsageFilters() {
  const allSources = usageSources();
  const sources = usageSource === 'all' ? allSources : allSources.filter(provider => provider.source === usageSource);
  fillSelect($('usageProvider'), sources.map(p => [p.id, p.name]), "All providers");
  const providers = sources.filter(p => !$('usageProvider').value || p.id === $('usageProvider').value);
  // Key labels stay short — just enough to tell keys apart; the provider
  // dropdown sits immediately to the left. Duplicated labels gain the provider.
  const shortKey = (k, i) => { const s = keyName(k, i); return s.length > 18 ? s.slice(0, 16) + '…' : s; };
  const keyEntries = providers.flatMap(p => p.keys.map((k,i) => ({ id: k.id, label: shortKey(k,i), provider: p.name })));
  const labelCount = new Map();
  for (const e of keyEntries) labelCount.set(e.label, (labelCount.get(e.label) || 0) + 1);
  fillSelect($('usageKey'), keyEntries.map(e => [e.id, labelCount.get(e.label) > 1 ? e.label + ' · ' + e.provider : e.label]), "All accounts / keys");
  const models = new Set(providers.flatMap(p => p.keys.filter(k => !$('usageKey').value || k.id === $('usageKey').value).flatMap(k => [...Object.keys((k.usage || live.usage?.[k.id])?.byModel || {}), ...p.models.map(m => m.id)])));
  fillSelect($('usageModel'), [...models].sort().map(id => [id,id]), "All models");
}
function usageSources() {
  const providers = (live.providers || []).map(p => ({ ...p, keys: [...p.keys], source: 'api' }));
  for (const archived of live.usageArchive || []) {
    let provider = providers.find(p => p.id === archived.providerId || p.id === 'history:' + archived.providerId);
    if (!provider) {
      provider = { id: 'history:' + archived.providerId, name: archived.providerName,
        keys: [], models: [], source: 'api' };
      providers.push(provider);
    }
    const label = archived.keyName || archived.maskedKey || window.CamelliaI18n.t('Key');
    provider.keys.push({ id: archived.id, name: `${label} · ${window.CamelliaI18n.t('Previous key')}`,
      usage: archived.usage });
  }
  const subscriptions = new Map();
  for (const account of live.subscriptionUsage?.accounts || []) {
    const id = 'subscription:' + account.engine;
    if (!subscriptions.has(id)) subscriptions.set(id, { id, name: account.provider || account.engine, source: 'subscription', keys: [], models: [] });
    subscriptions.get(id).keys.push({ id: 'subscription:' + account.id, name: account.label || account.accountId, usage: account.usage || {} });
  }
  return [...providers, ...subscriptions.values()];
}
const statsFields = ['requests', 'failures', 'cancelled', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'unreported', 'reasoningTokens', 'estimatedCostUsd', 'pricedTokens', 'unpricedTokens', 'approximateTokens'];
const blankStats = () => Object.fromEntries(statsFields.map(key => [key,0]));
function addStats(target, source) { for (const key of statsFields) target[key] += source[key] || 0; return target; }
const usageTokens = stats => (stats.inputTokens || 0) + (stats.outputTokens || 0);
const usageCalls = stats => (stats.requests || 0) + (stats.failures || 0) + (stats.cancelled || 0);
const usagePercent = (value, total) => total > 0 ? value / total * 100 : 0;
const usageSourceLabel = source => window.CamelliaI18n.t(source === 'all' ? 'All sources' : source === 'subscription' ? 'Subscription usage' : 'API usage');
function localDay(date) { return `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`; }
function usageRows() {
  const result = [], timeline = new Map(), range = $('usageRange').value;
  const selectedProvider = $('usageProvider').value;
  const selectedModel = $('usageModel').value;
  const now = new Date(), today = localDay(now);
  const earliest = range === 'month' ? new Date(now.getFullYear(), now.getMonth(), 1) : new Date(now);
  if (range !== 'month') earliest.setDate(earliest.getDate() - (range === 'all' ? 89 : Number(range)-1));
  const min = localDay(earliest);
  for (const p of usageSources()) {
    if (usageSource !== 'all' && p.source !== usageSource) continue;
    for (const [i,k] of p.keys.entries()) {
      const providerMatch = !selectedProvider || selectedProvider === p.id;
      const keyMatch = !$('usageKey').value || $('usageKey').value === k.id;
      const usage = k.usage || live.usage?.[k.id] || {}, totals = {};
      if (range === 'all') {
        for (const [model, stats] of Object.entries(usage.byModel || {})) totals[model] = { ...blankStats(), ...stats };
        const assigned = Object.values(usage.byModel || {}).reduce(addStats, blankStats());
        const old = Object.fromEntries(statsFields.map(field => [field, Math.max(0, (usage[field] || 0) - assigned[field])]));
        if (Object.values(old).some(Boolean)) totals["Legacy totals (not grouped by model)"] = old;
      } else {
        for (const [day, models] of Object.entries(usage.daily || {})) {
          if (day < min || day > today) continue;
          for (const [model, stats] of Object.entries(models)) {
            totals[model] ||= blankStats();
            addStats(totals[model], stats);
            if (providerMatch && keyMatch && (!selectedModel || model === selectedModel)) {
              if (!timeline.has(day)) timeline.set(day, blankStats());
              addStats(timeline.get(day), stats);
            }
          }
        }
      }
      for (const [model, stats] of Object.entries(totals)) {
        const row = { model, provider: p.name, providerId: p.id, source: p.source, key: keyName(k,i), keyId: k.id, ...stats };
        if (providerMatch && keyMatch && (!selectedModel || model === selectedModel)) result.push(row);
      }
    }
  }
  result.sort((a, b) => usageTokens(b) - usageTokens(a) || a.model.localeCompare(b.model) || a.key.localeCompare(b.key));
  return {
    rows: result,
    timeline: [...timeline.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([day, stats]) => ({ at: day + 'T12:00:00', stats })),
  };
}
function subscriptionPriceStatus(message, detail = '') {
  const element = $('subscriptionPriceStatus');
  element.textContent = message;
  element.title = detail;
  element.hidden = !message;
}
const formatUsd = value => new Intl.NumberFormat(window.CamelliaI18n.locale, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value || 0);

function usageRangeLabel() {
  return $('usageRange').selectedOptions[0]?.textContent.trim() || '';
}

function syncUsageControls() {
  for (const button of document.querySelectorAll('[data-usage-source]')) {
    button.setAttribute('aria-pressed', String(button.dataset.usageSource === usageSource));
  }
  for (const button of document.querySelectorAll('[data-usage-metric]')) {
    button.setAttribute('aria-pressed', String(button.dataset.usageMetric === $('usageMetric').value));
  }
  const hasFilters = usageSource !== 'all' || Boolean($('usageProvider').value || $('usageKey').value || $('usageModel').value);
  $('usageClearFilters').hidden = !hasFilters;
  const activeLabels = ['usageProvider', 'usageKey'].map(id => {
    const select = $(id);
    return select.value ? select.selectedOptions[0]?.textContent.trim() : '';
  }).filter(Boolean);
  const count = $('usageMoreFiltersCount');
  count.textContent = String(activeLabels.length);
  count.hidden = !activeLabels.length;
  $('usageMoreFilters').classList.toggle('has-active', Boolean(activeLabels.length));
  $('usageMoreFilters').title = activeLabels.join(' · ');
}

function setUsageMoreFiltersOpen(open) {
  $('usageMoreFilters').setAttribute('aria-expanded', String(open));
  $('usageMoreFiltersPanel').hidden = !open;
}

const usageSourceItem = (source, label, tokens, share) => `<div class="usage-source-item" data-usage-source-item="${source}"><span class="usage-source-name"><i class="${source}" aria-hidden="true"></i>${esc(label)}</span><strong>${esc(compact(tokens))}</strong><span class="usage-source-pct">${esc(fmt(share))}%</span></div>`;

function usageSourceSegment(source, label, tokens, share) {
  const t = window.CamelliaI18n.t;
  const selected = usageSource === source;
  const action = selected ? t('Show all sources') : t('Filter by source: {0}').replace('{0}', label);
  const valueLabel = `${compact(tokens)} Token · ${fmt(share)}%`;
  return `<button type="button" class="usage-mix-segment ${source}" data-usage-source-item="${source}" aria-pressed="${selected}" aria-label="${esc(`${action} · ${valueLabel}`)}" title="${esc(action)}" style="width:${share}%"></button>`;
}

function renderUsageSummary(rows, sum) {
  const t = window.CamelliaI18n.t;
  const total = usageTokens(sum);
  const api = rows.filter(row => row.source === 'api').reduce(addStats, blankStats());
  const subscription = rows.filter(row => row.source === 'subscription').reduce(addStats, blankStats());
  const apiTokens = usageTokens(api), subscriptionTokens = usageTokens(subscription);
  $('usageTotalTokens').textContent = compact(total);
  $('usageTokenDetail').textContent = t('Input {0} · Output {1} · Cache read {2} (included in input)')
    .replace('{0}', compact(sum.inputTokens)).replace('{1}', compact(sum.outputTokens)).replace('{2}', compact(sum.cacheReadTokens));
  $('usageScope').textContent = `${usageSourceLabel(usageSource)} · ${usageRangeLabel()}`;
  const apiShare = usageSource === 'subscription' ? 0 : usageSource === 'api' ? (total ? 100 : 0) : usagePercent(apiTokens, total);
  const subscriptionShare = usageSource === 'api' ? 0 : usageSource === 'subscription' ? (total ? 100 : 0) : usagePercent(subscriptionTokens, total);
  $('usageSourceBar').innerHTML = [
    apiShare > 0 ? usageSourceSegment('api', t('API usage'), apiTokens, apiShare) : '',
    subscriptionShare > 0 ? usageSourceSegment('subscription', t('Subscription usage'), subscriptionTokens, subscriptionShare) : '',
  ].join('');
  let legend = '';
  if (usageSource === 'all') {
    legend = usageSourceItem('api', t('API usage'), apiTokens, apiShare)
      + usageSourceItem('subscription', t('Subscription usage'), subscriptionTokens, subscriptionShare);
  } else if (usageSource === 'api') {
    legend = usageSourceItem('api', t('API usage'), apiTokens, apiShare)
      + `<div class="usage-source-note">${esc(t('Subscription records are excluded from this view.'))}</div>`;
  } else {
    legend = usageSourceItem('subscription', t('Subscription usage'), subscriptionTokens, subscriptionShare)
      + `<div class="usage-source-note">${esc(t('API records are excluded from this view.'))}</div>`;
  }
  $('usageSourceLegend').innerHTML = legend;
}

function renderUsageCost(rows) {
  const t = window.CamelliaI18n.t;
  const subscription = rows.filter(row => row.source === 'subscription').reduce(addStats, blankStats());
  const api = rows.filter(row => row.source === 'api').reduce(addStats, blankStats());
  const hasSubscriptions = usageTokens(subscription) > 0 || usageCalls(subscription) > 0
    || subscription.pricedTokens > 0 || subscription.unpricedTokens > 0;
  const hasApi = usageTokens(api) > 0 || usageCalls(api) > 0;
  const pricing = live.subscriptionUsage?.pricing || {};
  const repricing = live.subscriptionUsage?.repricing || {};
  const label = hasSubscriptions ? t('Subscription estimate') : hasApi ? t('API usage') : t('Subscription estimate');
  const refresh = $('subscriptionPricesRefresh');
  const summary = $('subscriptionCostSummary');
  const details = [t('Standard text API equivalent, not your subscription bill.'),
    pricing.checkedAt ? 'LiteLLM · ' + when(pricing.checkedAt) : t('Prices refresh automatically every day.'),
    live.subscriptionUsage?.since ? t('Subscription recording started: {0}').replace('{0}', new Date(live.subscriptionUsage.since).toLocaleDateString(window.CamelliaI18n.locale)) : '',
    subscription.approximateTokens ? t('Historical estimate: {0} tokens at standard rates.').replace('{0}', fmt(subscription.approximateTokens)) : '',
    subscription.unpricedTokens ? t('Unpriced tokens: {0}').replace('{0}', fmt(subscription.unpricedTokens)) + ' ' + t('Some models have no usable price or complete usage.') : '',
    repricing.error ? t(repricing.error) : pricing.error ? t(pricing.error) : '',
  ].filter(Boolean).join('\n');
  $('usageCostLabel').textContent = label;
  summary.classList.toggle('is-text', !hasSubscriptions);
  summary.setAttribute('aria-label', label);
  summary.title = details;
  summary.setAttribute('aria-description', details);
  const refreshing = Boolean(pricing.refreshing || repricing.refreshing);
  refresh.disabled = refreshing;
  if (hasSubscriptions) {
    const priced = subscription.pricedTokens + subscription.unpricedTokens;
    const coverage = usagePercent(subscription.pricedTokens, priced);
    $('subscriptionCost').textContent = subscription.pricedTokens > 0 ? formatUsd(subscription.estimatedCostUsd) : t('Unavailable');
    $('subscriptionCostDetail').textContent = priced > 0
      ? t('Standard API equivalent · {0}% priced').replace('{0}', fmt(coverage))
      : t('No priced token usage in this view.');
    $('subscriptionPriceMeta').textContent = pricing.checkedAt ? 'LiteLLM · ' + when(pricing.checkedAt) : t('Prices refresh automatically every day.');
    refresh.hidden = false;
    const message = refreshing ? t('Refreshing…')
      : repricing.error ? t('Recalculation failed. Try again.') : pricing.error ? t('Refresh failed. Using saved prices.')
        : subscription.unpricedTokens ? t('Unpriced tokens: {0}').replace('{0}', fmt(subscription.unpricedTokens)) : '';
    subscriptionPriceStatus(message, details);
  } else {
    $('subscriptionCost').textContent = hasApi ? t('Billed by provider') : '—';
    $('subscriptionCostDetail').textContent = hasApi
      ? t('API usage is billed by the provider; no local estimate.')
      : t('No usage in this period.');
    $('subscriptionPriceMeta').textContent = '';
    refresh.hidden = true;
    subscriptionPriceStatus('', details);
  }
}

function renderUsageChart(rows, timeline, sum) {
  const t = window.CamelliaI18n.t;
  const chart = $('usageChart');
  const title = $('usageTrendTitle');
  const subtitle = $('usageTrendSub');
  const metric = $('usageMetric').value === 'calls' ? 'calls' : 'tokens';
  const metricLabel = t(metric === 'calls' ? 'Calls' : 'Token usage');
  const range = $('usageRange').value;
  chart.classList.toggle('is-subscription', usageSource === 'subscription');

  if (range === 'all') {
    const groups = new Map();
    for (const row of rows) {
      const value = metric === 'calls' ? usageCalls(row) : usageTokens(row);
      if (!value) continue;
      const key = `${row.model}\u0000${row.providerId}`;
      const item = groups.get(key) || { label: `${row.model} · ${row.provider}`, model: row.model, providerId: row.providerId, value: 0 };
      item.value += value;
      groups.set(key, item);
    }
    const items = [...groups.values()].sort((a, b) => b.value - a.value);
    title.textContent = t('Cumulative mix');
    subtitle.textContent = `${t('By model')} · ${usageSourceLabel(usageSource)} · ${metricLabel}`;
    if (!items.length) {
      chart.innerHTML = `<div class="usage-empty">${esc(t('No usage in this period.'))}</div>`;
    } else {
      const total = items.reduce((sum, item) => sum + item.value, 0);
      const visible = items.slice(0, 5);
      const other = items.slice(5).reduce((sum, item) => sum + item.value, 0);
      if (other) visible.push({ label: t('Other'), value: other, other: true });
      const mixAttributes = item => {
        const valueLabel = `${compact(item.value)} ${metric === 'calls' ? t('calls') : 'Token'} · ${fmt(usagePercent(item.value, total))}%`;
        if (item.other) {
          const label = `${t('View all details')} · ${valueLabel}`;
          return `data-usage-mix-other aria-label="${esc(label)}" title="${esc(t('View all details'))}"`;
        }
        const selected = $('usageProvider').value === item.providerId && $('usageModel').value === item.model;
        const action = selected
          ? t('Clear this filter: {0}').replace('{0}', item.label)
          : t('Filter by model and provider: {0}').replace('{0}', item.label);
        return `data-usage-mix-model="${esc(item.model)}" data-usage-mix-provider="${esc(item.providerId)}" aria-pressed="${selected}" aria-label="${esc(`${action} · ${valueLabel}`)}" title="${esc(action)}"`;
      };
      chart.innerHTML = `<div class="usage-mix"><div class="usage-mix-bar" role="group" aria-label="${esc(t('By model'))}">${visible.map((item, index) => `<button type="button" class="usage-mix-segment seg-${index}" ${mixAttributes(item)} style="width:${usagePercent(item.value, total)}%"></button>`).join('')}</div><div class="usage-mix-list">${visible.map((item, index) => `<button type="button" class="usage-mix-row" ${mixAttributes(item)}><span class="usage-mix-name"><i class="seg-${index}"></i><span>${esc(item.label)}</span></span><span class="usage-mix-value">${esc(compact(item.value))} ${metric === 'calls' ? esc(t('calls')) : 'Token'} · ${esc(fmt(usagePercent(item.value, total)))}%</span></button>`).join('')}</div></div>`;
    }
  } else {
    title.textContent = t(metric === 'calls' ? 'Call trend' : 'Token trend');
    subtitle.textContent = `${usageSourceLabel(usageSource)} · ${usageRangeLabel()} · ${metric === 'calls' ? t('API requests + subscription turns') : t('Daily total')}`;
    const points = timeline.map(({ at, stats }) => ({ at, value: metric === 'calls' ? usageCalls(stats) : usageTokens(stats) }));
    if (!points.length) {
      chart.innerHTML = `<div class="usage-empty">${esc(t('No usage in this period.'))}</div>`;
    } else {
      const width = Math.max(300, chart.clientWidth || 720);
      chart.innerHTML = SettingsCharts.line(points, {
        label: `${title.textContent} · ${subtitle.textContent}`,
        width: width - 2,
        height: usageChartHeight(),
        unit: metric === 'calls' ? ' ' + t('calls') : ' Token',
        area: true,
      });
      SettingsCharts.bindHover(chart);
    }
  }

  const notes = [];
  if (live.subscriptionUsage?.error) notes.push({ text: t(live.subscriptionUsage.error), error: true });
  $('usageChartNotes').innerHTML = notes.map(note => `<p class="usage-chart-note${note.error ? ' error' : ''}">${esc(note.text)}</p>`).join('');
}

function usageChartHeight() {
  const chart = $('usageChart');
  const panel = chart?.closest('.usage-trend-panel');
  const head = panel?.querySelector('.usage-panel-head');
  const destinations = document.querySelector('.usage-destinations-panel');
  const destinationsHead = destinations?.querySelector('.usage-panel-head');
  const list = $('usageDestinations');
  if (!chart || !panel || !head || !destinations || !destinationsHead || !list) return 248;
  const stacked = Math.abs(panel.getBoundingClientRect().top - destinations.getBoundingClientRect().top) > 1;
  const minimum = stacked ? 220 : 248;
  if (stacked) return minimum;
  const panelBorder = Math.max(0, panel.offsetHeight - panel.clientHeight);
  const destinationsBorder = Math.max(0, destinations.offsetHeight - destinations.clientHeight);
  const destinationsHeight = destinationsBorder + destinationsHead.offsetHeight + list.scrollHeight;
  const chartChrome = panelBorder + head.offsetHeight + 4 + ($('usageChartNotes')?.offsetHeight || 0);
  return Math.max(minimum, Math.round(destinationsHeight - chartChrome));
}

function renderUsageDestinations(rows, sum) {
  const t = window.CamelliaI18n.t;
  const total = usageTokens(sum);
  const ranked = rows.filter(row => usageTokens(row) > 0).sort((a, b) => usageTokens(b) - usageTokens(a)).slice(0, 5);
  $('usageDestinationsSub').textContent = `${usageSourceLabel(usageSource)} · ${t('By token volume')}`;
  $('usageViewAll').hidden = !ranked.length;
  $('usageDestinations').innerHTML = ranked.map(row => {
    const tokens = usageTokens(row), share = usagePercent(tokens, total);
    const filterLabel = t('Filter by model: {0}').replace('{0}', row.model);
    const accountLabel = `${row.provider} · ${row.key}`;
    return `<button type="button" class="usage-destination" data-usage-model="${esc(row.model)}" aria-label="${esc(filterLabel)}" title="${esc(filterLabel)}"><span class="usage-destination-name"><i class="${row.source}"></i><span>${esc(row.model)}</span></span><span class="usage-destination-pct">${esc(fmt(share))}%</span><span class="usage-destination-meta" title="${esc(accountLabel)}">${esc(accountLabel)}</span><span class="usage-destination-meta">${esc(compact(tokens))} Token</span><span class="usage-destination-bar"><span class="${row.source}" style="width:${share}%"></span></span></button>`;
  }).join('') || `<div class="usage-empty">${esc(t('No usage in this period.'))}</div>`;
}

function renderUsageTable(rows) {
  const t = window.CamelliaI18n.t;
  $('usageRows').innerHTML = rows.map(row => {
    const tokens = usageTokens(row);
    const isSubscription = row.source === 'subscription';
    const cost = isSubscription
      ? row.pricedTokens > 0 ? formatUsd(row.estimatedCostUsd) : t('Unavailable')
      : t('Billed by provider');
    const costDetail = isSubscription ? t('Priced by tokens') : 'API';
    const sourceLabel = t(isSubscription ? 'Subscription' : 'API key');
    const search = `${row.model} ${row.provider} ${row.key}`.toLowerCase();
    return `<tr data-usage-row data-search="${esc(search)}"><td><div class="usage-model-cell"><i class="usage-source-dot ${row.source}"></i><div class="usage-model-copy"><strong>${esc(row.model)}</strong><small>${esc(row.provider)} · ${esc(sourceLabel)}</small></div></div></td><td class="usage-account-cell">${esc(row.key)}</td><td class="usage-token-cell">${esc(compact(tokens))}<small>${esc(t('Cache read'))} ${esc(compact(row.cacheReadTokens))}</small></td><td class="usage-cost-cell"><span>${esc(cost)}</span><small>${esc(costDetail)}</small></td></tr>`;
  }).join('') + `<tr class="usage-empty-row" id="usageTableEmpty" hidden><td colspan="4"><div class="usage-empty"></div></td></tr>`;
  applyUsageSearch();
}

function applyUsageSearch() {
  const query = ($('usageSearch')?.value || '').trim().toLowerCase();
  let visible = 0;
  for (const row of document.querySelectorAll('#usageRows [data-usage-row]')) {
    const match = !query || row.dataset.search.includes(query);
    row.hidden = !match;
    if (match) visible += 1;
  }
  const empty = $('usageTableEmpty');
  if (!empty) return;
  empty.hidden = visible > 0;
  if (!visible) empty.querySelector('.usage-empty').textContent = window.CamelliaI18n.t(query ? 'No matching usage.' : 'No usage in this period.');
}

function visibleUsageRows() {
  const query = ($('usageSearch')?.value || '').trim().toLowerCase();
  return usageData.filter(row => !query || `${row.model} ${row.provider} ${row.key}`.toLowerCase().includes(query));
}

function renderUsage() {
  const { rows, timeline } = usageRows(); usageData = rows;
  const sum = rows.reduce(addStats, blankStats());
  syncUsageControls();
  renderUsageSummary(rows, sum);
  renderUsageCost(rows);
  renderUsageDestinations(rows, sum);
  renderUsageChart(usageData, timeline, sum);
  renderUsageTable(rows);
}
function selectUsageSource(source) {
  usageSource = source;
  if (source !== 'all') {
    $('usageProvider').value = '';
    $('usageKey').value = '';
  }
  fillUsageFilters();
  renderUsage();
}
function revealUsageDetails() {
  const details = $('usageDetails'), target = $('usageDetailsTitle');
  const scroller = details.closest('.scroll-content');
  const bounds = details.getBoundingClientRect();
  const head = scroller?.getBoundingClientRect();
  // The table can already sit entirely inside a tall window. Scrolling then
  // has no distance to travel, so move focus and flash the table as feedback.
  if (scroller && head && bounds.top - head.top < head.height) {
    scroller.scrollTo({ top: scroller.scrollTop + bounds.top - head.top - 18, behavior: 'smooth' });
  } else {
    details.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  details.classList.remove('is-targeted');
  void details.offsetWidth;
  details.classList.add('is-targeted');
  clearTimeout(usageDetailsResetTimer);
  usageDetailsResetTimer = setTimeout(() => details.classList.remove('is-targeted'), 1600);
  target.setAttribute('tabindex', '-1');
  target.focus({ preventScroll: true });
}
function money(balance) { return `${balance.currency === 'CNY' ? '¥' : balance.currency === 'USD' ? '$' : ''}${fmt(balance.value)}${balance.currency === 'credits' ? ' Credits' : !['CNY','USD'].includes(balance.currency) ? ' ' + balance.currency : ''}`; }
function remaining(window) { return typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent) ? Math.max(0, 100 - window.usedPercent) : null; }
function quotaRemaining(quota) {
  const percent = remaining(quota);
  if (percent !== null) return window.CamelliaI18n.t(`${fmt(percent)}% remaining`);
  return typeof quota.remainingValue === 'number' && Number.isFinite(quota.remainingValue)
    ? money({ value: quota.remainingValue, currency: quota.unit }) : window.CamelliaI18n.t('Unavailable');
}
function meter(window) { const value = remaining(window); return value === null ? '' : `<div class="meter ${value < 15 ? 'low' : ''}"><span style="width:${Math.min(100,value)}%"></span></div>`; }
function balanceSummary(balances) {
  // A provider may report one entry per wallet (DeepSeek does) and does not
  // keep their order stable between refreshes. Show every wallet, largest
  // first, so a zero USD wallet cannot hide a funded CNY wallet.
  return [...balances].sort((a, b) => (b.value ?? 0) - (a.value ?? 0)).map(money).join(' · ');
}
function compactBalanceSummary(balances) {
  const positive = balances.filter(balance => Number(balance.value) > 0);
  return balanceSummary(positive.length ? positive : balances);
}
function accountsList() {
  return [...(insight.subscriptions || []).map(s => ({ id: s.id, providerId: s.id, provider: s.name, name: s.label,
    subscriptionId: s.id, engine: s.engine, enabled: true, info: s.info, capability: s.capability })),
  ...live.providers.flatMap(p => p.keys.map((k,i) => ({ id: k.id, providerId: p.id, provider: p.name, type: p.type,
    name: keyName(k,i), maskedKey: k.maskedKey, enabled: k.enabled && p.enabled, info: insight.keys[k.id] || {},
    capability: insight.providers[p.id] || { supported: false, label: "Balance queries not supported" } })))];
}
function accountQuotaState(account) {
  const t = window.CamelliaI18n.t;
  const latest = account.info?.latest, windows = latest?.windows || [], balances = latest?.balances || [];
  const remainingValues = windows.map(remaining).filter(value => value !== null);
  const depleted = remainingValues.some(value => value <= 0)
    || (!windows.length && balances.length && balances.every(balance => Number(balance.value) <= 0));
  const low = remainingValues.some(value => value < 20);
  const needsAttention = Boolean(account.info?.error) || depleted || low;
  return {
    latest, windows, balances, needsAttention,
    status: account.info?.error || depleted ? t('Needs attention') : low ? t('Low quota') : latest ? t('Normal') : account.capability?.supported === false ? t('Not supported') : t('Not queried'),
    cls: account.info?.error || depleted ? 'bad' : low ? 'warn' : latest ? 'good' : '',
  };
}
function accountCard(account, selected = false) {
  const { id, provider, name, info, capability, subscriptionId, engine, type, enabled } = account;
  const t = window.CamelliaI18n.t;
  const latest = info.latest, balances = latest?.balances || [], quota = latest?.windows?.[0];
  const summary = balances.length ? compactBalanceSummary(balances) : quota ? quotaRemaining(quota) : capability.supported ? t('Not queried') : t('Not supported');
  const brand = subscriptionId ? `<img src="../../../assets/brands/${engine}.svg" alt="">` : brandMark({ type, name: provider });
  const state = accountQuotaState(account);
  const resets = (latest?.windows || []).map(window => window.resetsAt).filter(Boolean).sort()[0];
  const updated = latest ? relativeTime(latest.at) : t('Not queried');
  const details = selected ? `<span class="balance-details">
    ${balances.length ? `<span class="balance-wallets">${balances.map(balance => `<span><small>${esc(t(balance.label || 'Balance'))}</small><strong>${esc(money(balance))}</strong></span>`).join('')}</span>` : ''}
    ${state.windows.length ? `<span class="quota-breakdown">${state.windows.map(window => `<span class="quota-row"><small>${esc(t(window.label || window.id || 'Quota'))}</small><small>${esc(quotaRemaining(window))}</small>${meter(window)}</span>`).join('')}</span>` : ''}
    ${state.windows.filter(window => window.resetsAt).map(window => `<span class="balance-reset-note"><small>${esc(t(window.label || window.id || 'Quota'))} · ${esc(t('Resets'))} ${esc(when(window.resetsAt))}</small></span>`).join('')}
    ${info.error ? `<span class="balance-error error">${esc(t(info.error))}${latest ? ' ' + esc(t('The last successful result is shown below.')) : ''}</span>` : ''}
    <span class="balance-source">${esc(info.refreshing ? t('Querying…') : latest ? t('Updated ' + when(latest.at)) : t(capability.label))}</span>
  </span>` : '';
  return `<${subscriptionId ? 'div' : 'button'} class="balance-card ${selected ? 'selected' : ''}" data-balance="${esc(id)}" ${subscriptionId ? '' : `aria-expanded="${selected}"`}>
    <span class="balance-account">
      <span class="provider-mark${subscriptionId ? ' engine-mark' : ''}"${subscriptionId ? ` data-engine="${engine}"` : ''}>${brand}</span>
      <span class="balance-account-copy">
        <span class="balance-provider">${esc(provider)}</span>
        <span class="balance-account-name">${esc(subscriptionId ? t(name) : name)}${enabled ? '' : ' · ' + t('Disabled')}${subscriptionId ? ' · ' + t('Signed in') : ''}</span>
        ${account.maskedKey ? `<span class="balance-masked">${esc(account.maskedKey)}</span>` : ''}
      </span>
    </span>
    <span class="balance-value">
      <small>${esc(balances.length ? t('Balance') : t('Remaining quota'))}</small>
      <strong>${esc(summary)}</strong>
      ${quota && !balances.length ? meter(quota) : ''}
    </span>
    <span class="balance-reset"><small>${esc(t('Reset'))}</small><strong>${esc(resets ? when(resets) : '—')}</strong></span>
    <span class="balance-updated"><small>${esc(t('Updated'))}</small><strong>${esc(updated)}</strong><span class="badge ${state.cls}">${esc(state.status)}</span></span>
    <span class="balance-chevron" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="m4 6 4 4 4-4"/></svg></span>
    ${details}
  </${subscriptionId ? 'div' : 'button'}>`;
}
function renderBalances() {
  if (view !== 'providers' || !live) return;
  const all = accountsList().filter(account => !account.subscriptionId);
  fillSelect($('balanceProvider'), [...new Map(all.map(a => [a.providerId, a.provider])).entries()], "All providers");
  const query = $('balanceSearch').value.trim().toLowerCase();
  const accounts = all.filter(a => (!$('balanceProvider').value || a.providerId === $('balanceProvider').value) && `${a.provider} ${a.name} ${a.maskedKey || ''}`.toLowerCase().includes(query));
  if (!accounts.some(a => a.id === balanceKey)) balanceKey = accounts[0]?.id || null;
  const attention = all.filter(account => accountQuotaState(account).needsAttention).length;
  const latest = Math.max(0, ...all.map(account => Date.parse(account.info?.latest?.at || '') || 0));
  setApiTabCount($('apiQuotaTabCount'), all.length);
  $('quotaAccountCount').textContent = fmt(all.length);
  $('quotaAttentionCount').textContent = fmt(attention);
  $('quotaAttentionCount').classList.toggle('warn', attention > 0);
  $('quotaLastRefreshed').textContent = latest ? relativeTime(latest) : window.CamelliaI18n.t('Not queried');
  $('balanceCards').innerHTML = accounts.map(a => accountCard(a, a.id === balanceKey)).join('') || (all.length ? "<div class=\"empty\" data-i18n>No matching accounts.</div>" : "<div class=\"empty\"><h2 data-i18n>Connect an account to view its balance</h2><p class=\"hint\" data-i18n>Add a connection in API access.</p></div>");
}
async function refreshBalances(payload = {}) {
  try {
    if (!payload.subscriptionId) await assertClean(); $('refreshBalances').disabled = true; status("Querying balances and quotas…");
    const result = await api.providerRefresh(payload.subscriptionId ? payload : { ...payload, apiOnly: true }); if (!result.ok) throw new Error(result.error);
    applyProviderInsights(result);
    const refreshed = payload.subscriptionId
      ? (insight.subscriptions || []).filter(account => account.id === payload.subscriptionId).map(account => account.info)
      : Object.values(insight.keys);
    const errors = refreshed.filter(info => info.status === 'error').length;
    status(errors ? `Query complete. ${errors} accounts could not be queried. See their cards for details.` : "Account status updated.");
  } catch (e) { status(e.message, true); } finally { $('refreshBalances').disabled = false; }
}
document.querySelector('.settings-nav nav').onclick = e => { const button = e.target.closest('[data-view]'); if (button) setView(button.dataset.view); };
$('providers').onclick = e => {
  const button = e.target.closest('button[data-select]'); if (!button) return;
  selected = button.dataset.select;
  renderEditor();
};
$('providers').addEventListener('change', event => {
  const select = event.target.closest('select[data-priority-provider]');
  if (!select) return;
  const provider = config.providers.find(item => item.id === select.dataset.priorityProvider);
  if (!provider) return;
  provider.priority = Math.sign(Number(select.value) || 0);
  edited(true);
});
$('apiTabs').onclick = event => {
  const tab = event.target.closest('[data-api-tab]');
  if (tab) setApiTab(tab.dataset.apiTab);
};
$('apiTabs').onkeydown = event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const tabs = [$('apiConnectTab'), $('apiQuotaTab')], index = tabs.indexOf(event.target.closest('[data-api-tab]'));
  if (index < 0) return;
  const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1]
    : tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
  setApiTab(next.dataset.apiTab, { focusTab: true });
};
async function copyRouterAddress() {
  const value = live?.url;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    status(window.CamelliaI18n.t('Copied'));
  } catch {
    const field = document.createElement('textarea');
    field.value = value; field.style.position = 'fixed'; field.style.opacity = '0';
    document.body.append(field); field.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch {}
    field.remove();
    status(window.CamelliaI18n.t(copied ? 'Copied' : 'Could not copy the address.'), !copied);
  }
}
$('copyApiEndpoint').onclick = () => void copyRouterAddress();
$('copyRouterUrl').onclick = () => void copyRouterAddress();
$('refreshApiStatus').onclick = async () => {
  if (apiStatusRefreshing) return;
  apiStatusRefreshing = true; $('refreshApiStatus').disabled = true;
  try {
    const state = await api.apiRouterGetState();
    if (!state.ok) throw new Error(state.error);
    live = { ...live, ...state };
    showLive(); updateKeyStats();
    if (!isDirty() && !current()) renderProviders();
    status(window.CamelliaI18n.t('API status refreshed'));
  } catch (error) {
    status(error.message, true);
  } finally {
    apiStatusRefreshing = false; $('refreshApiStatus').disabled = false;
  }
};
function updateEditorField(element) {
  const provider = current(); if (!provider) return;
  const row = element.dataset.model !== undefined ? provider.models[Number(element.dataset.model)]
    : element.dataset.key !== undefined ? provider.keys[Number(element.dataset.key)] : null;
  if (!row) return;
  const value = element.type === 'checkbox' ? element.checked : element.value;
  if (row[element.dataset.field] === value) return;
  if (element.dataset.model !== undefined && ['upstream', 'protocol'].includes(element.dataset.field)) delete row.thinking;
  row[element.dataset.field] = value; edited();
}
$('editor').oninput = event => updateEditorField(event.target);
// Clamp the context window to the model's known limit once editing finishes,
// so a value beyond the catalog maximum never reaches save-time validation.
$('editor').onchange = e => {
  const el = e.target, p = current();
  if (!p) return;
  updateEditorField(el);
  if (el.dataset.model !== undefined && el.dataset.field === 'id' && el.value.trim()) {
    const id = routingId(el.value);
    if (id !== p.models[Number(el.dataset.model)].id) { el.value = id; p.models[Number(el.dataset.model)].id = id; edited(); }
    renderModelChips();
  }
  if (el.dataset.model !== undefined && el.dataset.field === 'contextWindow') {
    const model = p.models[Number(el.dataset.model)], raw = String(el.value).trim();
    const value = Number(raw);
    if (raw && Number.isInteger(value)) {
      const cap = model.maxContext || 2000000, clamped = Math.min(cap, Math.max(4096, value));
      if (clamped !== value) {
        el.value = clamped; model.contextWindow = clamped; edited();
        status(value > cap ? window.CamelliaI18n.t("Context window capped at the model's maximum ({0})").replace('{0}', String(cap))
          : window.CamelliaI18n.t('Context window must be an integer between 4096 and 2000000'), true);
      }
    }
  }
  void flushSave();
};
$('editor').addEventListener('focusout', event => {
  if (event.target.matches('input, select, textarea')) void flushSave();
});
$('editor').onclick = async e => {
  const button = e.target.closest('button'), p = current(); if (!button || !p) return;
  const d = button.dataset;
  if (d.toggleKey) {
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    button.closest('.key-card').classList.toggle('expanded', open);
    button.closest('.key-card').querySelector('.key-details').hidden = !open;
    if (open) expandedKeys.add(d.toggleKey); else expandedKeys.delete(d.toggleKey);
    return;
  }
  if (d.removeModelGroup !== undefined) { p.models = p.models.filter(model => routingId(model.id) !== d.removeModelGroup); edited(true); renderModels(); renderRoutes(); renderRouteSummary(); }
  if (d.removeModel !== undefined) { p.models.splice(Number(d.removeModel),1); edited(true); renderModels(); renderRoutes(); renderRouteSummary(); }
  if (d.removeKey !== undefined) { const [removed] = p.keys.splice(Number(d.removeKey),1); if (removed) expandedKeys.delete(removed.id); edited(true); renderKeys(); renderRouteSummary(); }
  if (d.upKey !== undefined || d.downKey !== undefined) { const i = Number(d.upKey ?? d.downKey), j = d.upKey !== undefined ? i-1 : i+1; [p.keys[i], p.keys[j]] = [p.keys[j], p.keys[i]]; edited(true); renderKeys(); renderRouteSummary(); }
  try {
    if (d.keyUsage) {
      await assertClean(); $('usageModel').value = '';
      $('usageMetric').value = 'tokens';
      usageSource = 'api'; setView('usage'); $('usageProvider').value = p.id; fillUsageFilters();
      $('usageKey').value = d.keyUsage; fillUsageFilters(); renderUsage();
    }
    if (d.keyBalance) {
      await assertClean(); balanceKey = d.keyBalance; $('balanceProvider').value = ''; $('balanceSearch').value = '';
      selected = null; renderEditor(); setApiTab('quota'); renderBalances();
      requestAnimationFrame(() => $('balancesSection').scrollIntoView({ block: 'start' }));
    }
    if (d.verifyNow !== undefined) {
      await assertClean();
      const model = $('verifyModel').value; if (!model) throw new Error("Add and select a model first");
      const key = p.keys.find(k => k.enabled !== false && (k.key || k.maskedKey));
      if (!key && p.type !== 'qclaw') throw new Error("Add a key to validate with first");
      button.disabled = true; status(window.CamelliaI18n.t('Validating {0}…').replace('{0}', model));
      const result = await api.providerVerify({ providerId: p.id, keyId: key?.id, model });
      if (result.state) applyProviderInsights(result.state);
      updateKeyStats(); if (!result.ok) throw new Error(result.error);
      status(window.CamelliaI18n.t('Validation succeeded for {0}. Select other models to validate them separately.').replace('{0}', model));
    }
    if (d.verify) {
      await assertClean(); const model = $('verifyModel').value; if (!model) throw new Error("Add and select a model first");
      button.disabled = true; status(window.CamelliaI18n.t('Validating {0}…').replace('{0}', model));
      const result = await api.providerVerify({ providerId: p.id, keyId: d.verify, model });
      if (result.state) applyProviderInsights(result.state);
      updateKeyStats(); if (!result.ok) throw new Error(result.error);
      status(window.CamelliaI18n.t('Validation succeeded for {0}. Select other models to validate them separately.').replace('{0}', model));
    }
    if (d.rotate || d.resetModel || d.resetKey) {
      await assertClean();
      const result = d.rotate ? await api.apiRouterRotate(d.rotate) : await api.apiRouterReset({ model: d.resetModel, keyId: d.resetKey });
      if (!result.ok) throw new Error(result.error);
      live = { ...live, ...result.state }; showLive(); updateKeyStats(); renderRoutes(); renderModelChips(); status(d.rotate ? "Switched to the next available route for the same model" : "Route checks reset. Usage history retained.");
    }
  } catch (e) { status(e.message, true); } finally { if (d.verify || d.verifyNow !== undefined) button.disabled = false; }
};
function openAccountSettings(engine) {
  if ($('addDialog').open) $('addDialog').close();
  setView('subscriptions', undefined, engine);
}
function renderPresetAccount() {
  const provider = $('preset').value;
  const engine = ['kimi', 'kimi-code'].includes(provider) ? 'kimi' : provider === 'gemini' ? 'antigravity' : '';
  $('presetAccount').hidden = !engine;
  $('openPresetAccount').dataset.accountEngine = engine;
  $('openPresetAccount').dataset.i18n = '';
  const t = window.CamelliaI18n.t;
  $('openPresetAccount').textContent = t(engine === 'kimi' ? 'Open Kimi sign-in settings' : 'Open Google sign-in settings');
  $('presetAccountHint').textContent = t(engine === 'kimi'
    ? 'Have a Kimi subscription? Use browser sign-in in Kimi Code. This API provider requires a key.'
    : 'Google account sign-in is available in Antigravity. Choose it to see your eligible account models; this Gemini API connection requires an API key.');
}
$('openPresetAccount').onclick = () => openAccountSettings($('openPresetAccount').dataset.accountEngine);
$('preset').onchange = renderPresetAccount;
$('addProvider').onclick = () => { if (config) { renderPresetAccount(); $('addDialog').showModal(); } };
$('confirmAdd').onclick = () => {
  const p = structuredClone(presets.find(p => p.type === $('preset').value));
  p.id = uid(); p.enabled = true; p.keys = p.type === 'qclaw' ? [] : [{ id: uid(), name: '', key: '', enabled: true }];
  config.providers.push(p); selected = p.id; $('addDialog').close(); edited(true); renderEditor();
};
$('modelSearch').oninput = renderCatalog;
$('catalogList').onchange = e => { const id = e.target.dataset.catalog; if (id) e.target.checked ? catalogSelected.add(id) : catalogSelected.delete(id); };
$('applyModels').onclick = () => {
  const p = config.providers.find(p => p.id === catalogProvider);
  if (p) {
    const catalogIds = new Set(catalog.map(model => model.upstream));
    p.models = p.models.filter(model => !catalogIds.has(model.upstream) || catalogSelected.has(model.upstream));
    for (const model of catalog) if (catalogSelected.has(model.upstream) && !p.models.some(existing => existing.upstream === model.upstream)) p.models.push(structuredClone(model));
    edited(true);
    if (selected === p.id) { renderModels(); renderRoutes(); }
  }
  $('modelDialog').close();
};
$('enabled').onchange = e => { config.enabled = e.target.checked; edited(true); };
$('port').oninput = e => { config.port = Number(e.target.value); edited(); };
$('port').onchange = () => void flushSave();
$('port').onblur = () => void flushSave();
for (const id of ['usageProvider','usageKey','usageModel']) $(id).onchange = () => {
  fillUsageFilters();
  renderUsage();
};
for (const button of document.querySelectorAll('[data-usage-source]')) button.onclick = () => {
  selectUsageSource(button.dataset.usageSource);
};
for (const button of document.querySelectorAll('[data-usage-metric]')) button.onclick = () => {
  $('usageMetric').value = button.dataset.usageMetric;
  renderUsage();
};
$('usageRange').onchange = () => {
  renderUsage();
  void api.workbenchSaveSettings({ usageRange: $('usageRange').value }).catch(() => {});
};
$('usageMetric').onchange = () => renderUsage();
$('usageSearch').addEventListener('input', applyUsageSearch);
$('usageViewAll').onclick = revealUsageDetails;
$('usageMoreFilters').onclick = () => {
  const open = $('usageMoreFilters').getAttribute('aria-expanded') !== 'true';
  setUsageMoreFiltersOpen(open);
  if (open) requestAnimationFrame(() => $('usageProvider').focus({ preventScroll: true }));
};
$('usageMoreFiltersPanel').addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  setUsageMoreFiltersOpen(false);
  $('usageMoreFilters').focus();
});
$('usageClearFilters').onclick = () => {
  usageSource = 'all';
  $('usageProvider').value = '';
  $('usageKey').value = '';
  $('usageModel').value = '';
  fillUsageFilters();
  renderUsage();
  setUsageMoreFiltersOpen(false);
  document.querySelector('[data-usage-source="all"]')?.focus({ preventScroll: true });
};
$('usageSourceBar').onclick = event => {
  const item = event.target.closest('[data-usage-source-item]');
  if (!item) return;
  const source = item.dataset.usageSourceItem;
  selectUsageSource(usageSource === source ? 'all' : source);
  $('usageSourceBar').querySelector(`[data-usage-source-item="${source}"]`)?.focus({ preventScroll: true });
};
$('usageDestinations').onclick = event => {
  const destination = event.target.closest('[data-usage-model]');
  if (!destination) return;
  const model = destination.dataset.usageModel;
  $('usageModel').value = model;
  fillUsageFilters();
  renderUsage();
  [...document.querySelectorAll('#usageDestinations [data-usage-model]')]
    .find(button => button.dataset.usageModel === model)?.focus({ preventScroll: true });
};
$('usageChart').onclick = event => {
  const target = event.target.closest('[data-usage-mix-model], [data-usage-mix-other]');
  if (!target) return;
  if (target.hasAttribute('data-usage-mix-other')) {
    revealUsageDetails();
    return;
  }
  const model = target.dataset.usageMixModel, providerId = target.dataset.usageMixProvider;
  const selected = $('usageModel').value === model && $('usageProvider').value === providerId;
  $('usageModel').value = selected ? '' : model;
  $('usageProvider').value = selected ? '' : providerId;
  $('usageKey').value = '';
  fillUsageFilters();
  if (!selected) $('usageModel').value = model;
  renderUsage();
  [...document.querySelectorAll('#usageChart .usage-mix-row')]
    .find(row => row.dataset.usageMixModel === model && row.dataset.usageMixProvider === providerId)
    ?.focus({ preventScroll: true });
};
$('subscriptionPricesRefresh').onclick = async () => {
  $('subscriptionPricesRefresh').disabled = true;
  subscriptionPriceStatus(window.CamelliaI18n.t('Refreshing…'));
  try { live = await api.subscriptionPricesRefresh(); renderUsage(); }
  catch { subscriptionPriceStatus(window.CamelliaI18n.t('Refresh failed. Using saved prices.')); }
  finally { $('subscriptionPricesRefresh').disabled = false; }
};
$('balanceCards').onclick = e => {
  const button = e.target.closest('[data-balance]');
  if (!button) return;
  balanceKey = button.dataset.balance;
  renderBalances();
};
$('balanceProvider').onchange = renderBalances;
$('balanceSearch').oninput = renderBalances;
$('refreshBalances').onclick = () => refreshBalances();
$('exportUsage').onclick = () => {
  const field = value => { let text = String(value ?? ''); if (/^[=+@\-\t\r]/.test(text)) text = "'" + text; return '"' + text.replace(/"/g, '""') + '"'; };
  const rows = [["Model", "Provider", "Account / Key", "Source", "Total tokens", "Input tokens", "Output tokens", "Cache-read tokens", "Cache-write tokens", "Calls / turns", "Standard API estimate (USD)", "Priced tokens", "Unpriced tokens", "Historical estimate tokens", "Incomplete usage", "Account / Key ID"],
    ...visibleUsageRows().map(r => [r.model, r.provider, r.key, r.source, usageTokens(r), r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, usageCalls(r), r.source === 'subscription' && r.pricedTokens > 0 ? r.estimatedCostUsd : '', r.pricedTokens, r.unpricedTokens, r.approximateTokens, r.unreported, r.keyId])];
  const url = URL.createObjectURL(new Blob(['\ufeff' + rows.map(r => r.map(field).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = `workbench-usage-${localDay(new Date())}.csv`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('openLogs').onclick = () => api.openLogs();
function renderVerboseLogging(enabled, failed = false) {
  const t = window.CamelliaI18n.t;
  $('verboseLogging').checked = enabled === true;
  $('verboseLoggingStatus').classList.toggle('error', failed);
  $('verboseLoggingStatus').textContent = t(failed ? 'Could not save the detailed logging preference. The previous setting is still active.'
    : enabled ? 'On' : 'Off');
}
$('verboseLogging').addEventListener('change', async () => {
  const control = $('verboseLogging'), enabled = control.checked;
  control.disabled = true;
  $('verboseLoggingStatus').classList.remove('error');
  $('verboseLoggingStatus').textContent = window.CamelliaI18n.t('Saving detailed logging preference…');
  try {
    const result = await api.workbenchSaveSettings({ verboseLogging: enabled });
    if (!result.ok) throw new Error(result.error);
    currentPreferences = { ...(currentPreferences || {}), verboseLogging: enabled };
    renderVerboseLogging(enabled);
    status('Preferences saved');
  } catch (error) {
    renderVerboseLogging(!enabled, true);
    status(error.message, true);
  } finally {
    control.disabled = false;
  }
});

// Move the profile to another install, folder or computer. Both directions are
// explicit and the page reports real progress; importing overwrites matching
// files, so the main process asks for confirmation first.
let dataMigrationBusy = false, dataMigrationActive = false, dataDirectory = null;
const migrationBytes = bytes => bytes < 1024 ? bytes + ' B' : bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : bytes < 1024 ** 3 ? (bytes / 1024 ** 2).toFixed(1) + ' MiB' : (bytes / 1024 ** 3).toFixed(2) + ' GiB';
const migrationIdle = () => window.CamelliaI18n.t('Transfer API configuration, settings or conversations. Subscription sign-ins are excluded.');
function dataMigrationControls() {
  $('exportData').disabled = dataMigrationBusy;
  $('importData').disabled = dataMigrationBusy;
  $('migrateDataDirectory').disabled = dataMigrationBusy || storageOperationBusy() || !dataDirectory?.canMigrate;
  $('maintainPluginCaches').disabled = dataMigrationBusy || storageOperationBusy() || !api.pluginCacheMaintain;
}
function renderDataDirectory(state) {
  dataDirectory = state;
  const needsMigration = state?.needsMigration ?? state?.legacy;
  $('migrateDataDirectory').hidden = !needsMigration;
  const message = state?.migrationError || state?.error || (needsMigration ? 'Restart to move your data. The old folder is deleted after verification.' : '');
  $('dataDirectoryStatus').hidden = !message;
  $('dataDirectoryStatus').textContent = window.CamelliaI18n.t(message);
  $('dataDirectoryStatus').classList.toggle('error', Boolean(state?.error || state?.migrationError));
  dataMigrationControls();
}
$('migrateDataDirectory').onclick = async () => {
  if (dataMigrationBusy) return;
  dataMigrationBusy = true; dataMigrationControls();
  try {
    await assertClean();
    const result = await api.dataDirectoryMigrate();
    if (!result.ok) throw new Error(result.error);
    $('dataDirectoryStatus').classList.remove('error');
    $('dataDirectoryStatus').textContent = window.CamelliaI18n.t('Restarting to move your data…');
  } catch (error) {
    $('dataDirectoryStatus').textContent = window.CamelliaI18n.t(error.message);
    $('dataDirectoryStatus').classList.add('error');
    dataMigrationBusy = false; dataMigrationControls();
  }
};
$('exportData').onclick = async () => {
  if (dataMigrationBusy) return;
  dataMigrationBusy = true; dataMigrationActive = true; dataMigrationControls();
  $('dataMigrationProgress').hidden = false; $('dataMigrationProgress').value = 0;
  $('dataMigrationStatus').classList.remove('error');
  $('dataMigrationStatus').hidden = false;
  $('dataMigrationStatus').textContent = window.CamelliaI18n.t('Preparing the data package…');
  try {
    const scope = await chooseDataScope({ mode: 'export' });
    if (!scope) { $('dataMigrationStatus').hidden = true; $('dataMigrationStatus').textContent = migrationIdle(); return; }
    await assertClean();
    const result = await api.dataExport(scope);
    if (result.canceled) { $('dataMigrationStatus').hidden = true; $('dataMigrationStatus').textContent = migrationIdle(); }
    else if (!result.ok) throw new Error(result.error);
    else {
      $('dataMigrationProgress').value = 100;
      const parts = Array.isArray(result.parts) ? result.parts : [result.file];
      const baseName = String(parts[0] || '').split(/[\\/]/).pop();
      const where = parts.length > 1
        ? window.CamelliaI18n.t('{0} parts beside {1}').replace('{0}', () => fmt(parts.length)).replace('{1}', () => baseName)
        : result.file;
      $('dataMigrationStatus').textContent = window.CamelliaI18n.t('Exported {0} files ({1}) to {2}.')
        .replace('{0}', () => fmt(result.files)).replace('{1}', () => migrationBytes(result.bytes)).replace('{2}', () => where);
      if (result.locked > 0) {
        $('dataMigrationStatus').textContent += ' ' + window.CamelliaI18n.t('The package omits {0} unreadable files. Close running engines and export again to include them.')
          .replace('{0}', () => fmt(result.locked)) + (result.lockedFiles?.length ? '\n' + result.lockedFiles.join('\n') : '');
        $('dataMigrationStatus').classList.add('error');
      }
    }
  } catch (error) { $('dataMigrationStatus').hidden = false; $('dataMigrationStatus').textContent = window.CamelliaI18n.t(error.message); $('dataMigrationStatus').classList.add('error'); }
  finally { dataMigrationBusy = false; dataMigrationActive = false; dataMigrationControls(); $('dataMigrationProgress').hidden = true; }
};
const importData = async file => {
  if (dataMigrationBusy) return;
  dataMigrationBusy = true; dataMigrationControls();
  $('dataMigrationProgress').hidden = false; $('dataMigrationProgress').value = 0;
  $('dataMigrationStatus').classList.remove('error');
  $('dataMigrationStatus').hidden = false;
  $('dataMigrationStatus').textContent = window.CamelliaI18n.t('Reading the data package…');
  try {
    let selectedFile = file;
    // Preview reads only the package index; importing requires confirmation.
    let result = await api.dataImport(file);
    if (result.ok && result.needsSelection) {
      const scope = await chooseDataScope(result);
      if (!scope) { $('dataMigrationStatus').hidden = true; $('dataMigrationStatus').textContent = migrationIdle(); return; }
      await assertClean();
      $('dataMigrationStatus').hidden = false;
      $('dataMigrationStatus').textContent = window.CamelliaI18n.t('Reading the data package…');
      dataMigrationActive = true;
      selectedFile = result.file || file;
      result = await api.dataImport(selectedFile, scope);
    }
    if (result.canceled) { $('dataMigrationStatus').hidden = true; $('dataMigrationStatus').textContent = migrationIdle(); }
    else if (!result.ok) throw new Error(result.error + (result.recoveryRequired && result.backupDir ? '\nBackup directory: ' + result.backupDir : ''));
    else {
      if (Array.isArray(result.scope) && result.scope.includes('api')) await refresh();
      $('dataMigrationProgress').value = 100;
      const scope = scopeLabel(result.scope);
      const restart = Array.isArray(result.scope) && result.scope.some(kind => kind !== 'api');
      const note = window.CamelliaI18n.t(result.restored > 0
        ? restart ? 'Imported {0} files ({1}) · {2}. Restart Camellia to use the restored settings and conversations.'
          : 'Imported {0} files ({1}) · {2}. API settings are applied without restarting.'
        : 'No compatible settings to import.')
        .replace('{0}', () => fmt(result.restored)).replace('{1}', () => migrationBytes(result.bytes)).replace('{2}', () => scope);
      const backup = result.backupDir ? ' ' + window.CamelliaI18n.t('Previous files were backed up; review them only if something looks wrong.') : '';
      $('dataMigrationStatus').textContent = note + backup + migrationCompatibility(result) + (result.warning ? '\n' + result.warning : '');
    }
  } catch (error) { $('dataMigrationStatus').hidden = false; $('dataMigrationStatus').textContent = error.message; $('dataMigrationStatus').classList.add('error'); }
  finally { dataMigrationBusy = false; dataMigrationActive = false; dataMigrationControls(); $('dataMigrationProgress').hidden = true; }
};
const scopeLabel = kinds => {
  const list = Array.isArray(kinds) ? kinds : [];
  if (list.length === 3) return window.CamelliaI18n.t('Everything');
  return list.map(kind => window.CamelliaI18n.t(kind === 'api' ? 'API configuration'
    : kind === 'conversations' ? 'Conversation history' : 'Application settings')).join(' + ');
};
// The scope dialog is opened by script so the checkboxes can reflect what the
// package actually contains; an empty category is disabled and unchecked.
function migrationCompatibility({ skippedEngines = [], skippedPaths = [] } = {}) {
  const names = { claude: 'Claude Code', codex: 'Codex', dsh: 'DSH', kimi: 'Kimi Code', antigravity: 'Antigravity', grok: 'Grok Build' };
  const parts = [];
  if (skippedEngines.length) parts.push(window.CamelliaI18n.t('Unavailable harness settings skipped: {0}.')
    .replace('{0}', () => skippedEngines.map(engine => names[engine] || engine).join(', ')));
  if (skippedPaths.length) parts.push(window.CamelliaI18n.t('Unavailable local paths or plugins were skipped; existing settings are kept.'));
  return parts.length ? '\n' + parts.join(' ') : '';
}
function chooseDataScope({ mode = 'import', categories = {}, skippedEngines = [] }) {
  const exporting = mode === 'export';
  $('dataScopeTitle').textContent = exporting ? 'Export data' : 'Import data';
  $('confirmImportData').textContent = exporting ? 'Export selected data' : 'Import selected data';
  const scopeNote = () => {
    if (exporting) return 'Data packages can contain API keys. Keep them private.';
    const selected = rows.filter(([, id]) => $(id).checked && !$(id).disabled).map(([kind]) => kind);
    return selected.length && selected.every(kind => kind === 'api')
      ? 'Selected API settings replace this installation\'s providers, keys and models. Current files are backed up first; the local router port and policy are kept. No restart is needed.'
      : 'Selected files overwrite matching ones in this installation; current files are backed up first. Restart Camellia after importing settings or conversation history.';
  };
  $('dataScopeCompatibility').hidden = exporting;
  $('dataScopeCompatibility').textContent = window.CamelliaI18n.t('Local runtime paths are kept. Settings for unavailable harnesses are skipped.')
    + migrationCompatibility({ skippedEngines });
  const rows = [['api', 'importScopeApi'], ['settings', 'importScopeSettings'], ['conversations', 'importScopeConversations']];
  for (const [kind, id] of rows) {
    const entry = categories[kind];
    const available = exporting || Number(entry?.files) > 0;
    $(id).disabled = !available;
    $(id).checked = available;
  }
  for (const [kind, id] of [['api', 'importScopeApiHint'], ['settings', 'importScopeSettingsHint'], ['conversations', 'importScopeConversationsHint']]) {
    const entry = categories[kind];
    $(id).hidden = exporting;
    $(id).textContent = Number(entry?.files) > 0 ? window.CamelliaI18n.t('{0} files · {1}').replace('{0}', () => fmt(entry.files)).replace('{1}', () => migrationBytes(entry.bytes))
      : window.CamelliaI18n.t('None in this package');
  }
  const available = rows.map(([, id]) => $(id)).filter(input => !input.disabled);
  const selectAll = $('dataScopeAll');
  const updateAll = () => {
    const count = available.filter(input => input.checked).length;
    selectAll.disabled = !available.length;
    selectAll.checked = count > 0 && count === available.length;
    selectAll.indeterminate = count > 0 && count < available.length;
    $('dataScopeNote').textContent = window.CamelliaI18n.t(scopeNote());
  };
  selectAll.onchange = () => { for (const input of available) input.checked = selectAll.checked; updateAll(); };
  for (const input of available) input.onchange = updateAll;
  updateAll();
  $('importDataError').hidden = true;
  const dialog = $('importDataDialog');
  dialog.showModal();
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      dialog.close();
      $('confirmImportData').onclick = null;
      dialog.oncancel = null;
      dialog.onclose = null;
      selectAll.onchange = null;
      for (const [, id] of rows) $(id).onchange = null;
      resolve(value);
    };
    dialog.oncancel = () => finish(null);
    dialog.onclose = () => finish(null);
    $('confirmImportData').onclick = () => {
      const scope = rows.filter(([, id]) => $(id).checked && !$(id).disabled).map(([kind]) => kind);
      if (!scope.length) { $('importDataError').textContent = window.CamelliaI18n.t(exporting ? 'Choose at least one category to export' : 'Choose at least one category to import'); $('importDataError').hidden = false; return; }
      finish(scope);
    };
  });
}
$('importData').onclick = () => importData(null);
api.onDataMigrationProgress(state => {
  // Ignore any progress event that arrives after the call already finished, so
  // a late percentage cannot overwrite the final result text.
  if (!state || !dataMigrationActive || !Number.isFinite(state.percent)) return;
  const bar = $('dataMigrationProgress');
  // Percentages cover every phase and archive part. The IPC "done" event also
  // runs on failure; only the successful operation result may set 100%.
  bar.value = Math.max(bar.value, Math.min(99, Math.floor(state.percent)));
  $('dataMigrationStatus').hidden = false;
  $('dataMigrationStatus').textContent = (state.phase === 'snapshot' ? window.CamelliaI18n.t('Preparing the data package…')
    : ['import', 'rewrite', 'apply'].includes(state.phase) ? window.CamelliaI18n.t('Importing data…')
      : window.CamelliaI18n.t('Exporting data…')) + ' ' + bar.value + '%';
});
api.onStorageScanProgress?.(state => {
  if (view !== 'data') return;
  if (storageBusy) {
    if (storageCleaning && state.state === 'cleaning') renderStorageCleaningProgress(state);
    return;
  }
  renderStorageProgress(state);
  if (storageAwaitingResult) void resumeStorageScan();
});

// Quick-switch targets are app preferences, independent of CLI defaults. Each
// engine gets a model and a reasoning level; both are applied together when the
// composer's model menu is double-clicked.
const QUICK_SWITCH_ENGINES = [['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['dsh', 'DSH'], ['kimi', 'Kimi Code'], ['antigravity', 'Antigravity'], ['grok', 'Grok Build']];
const SUBSCRIPTION_MODEL_ENGINES = ['codex', 'kimi', 'antigravity', 'grok'];
const subscriptionModelAccounts = {};
let modelPreferences = null, visibilitySave = null, modelSettingsSeq = 0, quickSwitchRenderSeq = 0;

async function accountModelState(engine) {
  try {
    const active = await api[engine + 'AccountState']();
    if (!active?.ok) throw new Error(active?.error || 'Could not load account models');
    const accounts = await Promise.all((active.accounts || []).filter(account => account.signedIn && account.id !== active.activeId)
      .map(account => api[engine + 'AccountState']({ id: account.id }).catch(() => null)));
    const models = new Map();
    for (const state of [active, ...accounts]) {
      for (const model of state?.models || []) {
        if (typeof model.id === 'string' && model.id && !models.has(model.id)) models.set(model.id, model);
      }
    }
    return { active, models: [...models.values()] };
  } catch (error) { return { active: null, models: [], error: error.message }; }
}

function renderSubscriptionModels() {
  const container = $('subscriptionModels'), t = window.CamelliaI18n.t;
  if (view !== 'subscriptions' || container.parentElement.hidden) return;
  const engine = engineUI.selectedAccount();
  const { models, error } = subscriptionModelAccounts[engine];
  const hiddenModels = modelPreferences.hiddenSubscriptionModels;
  const isVisible = id => window.CamelliaSubscriptionModels.isVisible(hiddenModels, engine, id);
  const content = document.createDocumentFragment();
  const summary = document.createElement('p'); summary.className = 'hint';
  summary.textContent = models.length
    ? t('{0} of {1} shown').replace('{0}', models.filter(model => isVisible(model.id)).length).replace('{1}', models.length)
    : error || t('Sign in or refresh this subscription to load models.');
  content.append(summary);
  if (models.length) {
    const header = document.createElement('div');
    header.className = 'subscription-model-row subscription-model-head';
    header.setAttribute('aria-hidden', 'true');
    for (const title of ['Model', 'Model ID', 'Default', 'Context', 'Input', 'Fast']) {
      const cell = document.createElement('span');
      cell.className = 'hint';
      if (title === 'Fast') cell.classList.add('subscription-model-speed-column');
      cell.dataset.i18n = '';
      cell.textContent = title;
      header.append(cell);
    }
    content.append(header);
  }
  for (const model of models) {
    const row = document.createElement('label'); row.className = 'subscription-model-row';
    const identity = document.createElement('span');
    identity.className = 'subscription-model-name';
    const name = document.createElement('strong');
    name.textContent = model.name || model.displayName || model.id;
    if (name.textContent !== model.id) name.title = model.id;
    const badge = document.createElement('small');
    badge.className = 'subscription-model-default';
    if (model.isDefault) badge.textContent = t('Default'); else badge.hidden = true;
    identity.append(name, badge);
    const modelId = document.createElement('span'); modelId.className = 'subscription-model-meta subscription-model-id';
    modelId.textContent = model.id;
    modelId.dataset.label = t('Model ID');
    modelId.title = model.id;
    const levels = (model.supportedReasoningEfforts || []).map(level => level?.reasoningEffort || level)
      .filter(level => typeof level === 'string' && level);
    const defaultLevel = levels.includes(model.defaultReasoningEffort) ? model.defaultReasoningEffort : levels[0];
    const reasoning = document.createElement('span'); reasoning.className = 'subscription-model-meta subscription-model-reasoning';
    reasoning.textContent = defaultLevel ? window.CamelliaModelLevels.labelFor(defaultLevel, model.id) : '—';
    reasoning.dataset.label = t('Default reasoning level');
    if (levels.length) reasoning.title = t('Supported reasoning levels') + ': ' + levels.map(level => window.CamelliaModelLevels.labelFor(level, model.id)).join(' · ');
    const context = document.createElement('span'); context.className = 'subscription-model-meta subscription-model-context';
    context.textContent = Number.isFinite(model.contextWindow) && model.contextWindow > 0 ? compact(model.contextWindow) : '—';
    context.dataset.label = t('Context window');
    context.title = Number.isFinite(model.contextWindow) && model.contextWindow > 0
      ? t('{0} tokens').replace('{0}', new Intl.NumberFormat(window.CamelliaI18n.locale).format(model.contextWindow)) : '';
    const input = document.createElement('span'); input.className = 'subscription-model-meta subscription-model-input';
    const hasImageInput = model.supportsImages === true || model.inputModalities?.includes('image');
    const hasInputMetadata = model.supportsImages !== undefined || Array.isArray(model.inputModalities);
    input.textContent = !hasInputMetadata ? '—' : hasImageInput ? t('Text + images') : t('Text');
    input.dataset.label = t('Input');
    input.title = t('Input') + ': ' + input.textContent;
    const speed = document.createElement('span'); speed.className = 'subscription-model-meta subscription-model-speed';
    const fastTier = engine === 'codex' && typeof window.CamelliaCodexSpeed?.fastTier === 'function'
      ? window.CamelliaCodexSpeed.fastTier(model) : null;
    speed.textContent = fastTier ? '✓' : '✕';
    speed.dataset.label = t('Speed');
    speed.setAttribute('aria-label', fastTier ? t('Fast available') : t('Fast unavailable'));
    speed.title = fastTier?.description ? t(fastTier.description) : speed.getAttribute('aria-label');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
    checkbox.checked = isVisible(model.id);
    checkbox.disabled = Boolean(visibilitySave);
    checkbox.setAttribute('aria-label', name.textContent);
    checkbox.addEventListener('change', () => void saveSubscriptionModelVisibility(engine, model.id, checkbox.checked));
    row.append(identity, modelId, reasoning, context, input, speed, checkbox); content.append(row);
  }
  container.replaceChildren(content);
}

async function renderSubscriptionVisibility(engine, panel) {
  const seq = ++modelSettingsSeq;
  const container = $('subscriptionModels'), section = container.parentElement;
  section.hidden = true;
  if (section.parentElement !== panel) {
    container.replaceChildren();
    panel.append(section);
  }
  try {
    if (visibilitySave) await visibilitySave.catch(() => {});
    const [loaded, account] = await Promise.all([api.workbenchSettings(), accountModelState(engine)]);
    if (seq !== modelSettingsSeq || view !== 'subscriptions') return;
    if (!loaded?.ok) throw new Error(loaded?.error || 'Could not load subscription models');
    modelPreferences = { ...loaded, hiddenSubscriptionModels: loaded.hiddenSubscriptionModels || {} };
    subscriptionModelAccounts[engine] = account;
    section.hidden = false;
    renderSubscriptionModels();
  } catch (error) {
    if (seq === modelSettingsSeq && view === 'subscriptions') status(error.message, true, { scope: panel });
  }
}

async function saveSubscriptionModelVisibility(engine, modelId, visible) {
  if (visibilitySave || !modelPreferences) return;
  const previous = modelPreferences.hiddenSubscriptionModels?.[engine] || [];
  const next = new Set(previous);
  if (visible) next.delete(modelId); else next.add(modelId);
  try {
    visibilitySave = api.workbenchSaveSettings({ hiddenSubscriptionModels: { [engine]: [...next] } });
    renderSubscriptionModels();
    const result = await visibilitySave;
    if (!result.ok) throw new Error(result.error);
    modelPreferences.hiddenSubscriptionModels = { ...modelPreferences.hiddenSubscriptionModels, [engine]: [...next] };
    status('Preferences saved');
    if (view === 'models') void renderQuickSwitchModels(modelPreferences, subscriptionModelAccounts);
  } catch (error) { status(error.message || 'Could not save model visibility', true); }
  finally { visibilitySave = null; renderSubscriptionModels(); }
}

function renderRoutingSettings() {
  for (const field of ['multiKeyConcurrency', 'multiKeyFailover']) {
    $(field).checked = config?.routing?.[field] !== false;
    $(field).disabled = !config;
  }
}
function renderWebToolsSettings() {
  const t = window.CamelliaI18n.t;
  const providers = window.CamelliaWebTools.availableProviders(live);
  const settings = config?.webTools || { provider: 'native' };
  const unavailable = settings.provider === 'deepseek' && !providers.some(provider => provider.id === settings.providerId);
  const fetchMode = settings.fetchMode || 'deepseek';
  const hint = t(unavailable ? 'The selected official API key is unavailable. Enable it in API access or choose another source.'
    : settings.provider === 'deepseek' ? 'Search with DeepSeek and choose how pages are fetched from the next message. Google subscription sessions are not supported.'
      : providers.length ? 'Use the engine default, or choose a configured DeepSeek official API.' : 'Add an enabled DeepSeek official API key to use its web tools.');
  const fetchHint = t({
    auto: 'Try DeepSeek first, then retry unreadable pages through this computer using the current connection mode.',
    deepseek: 'Use only DeepSeek to fetch pages. Local fallback is off.',
    local: 'Fetch pages through this computer using the current connection mode. Search still uses DeepSeek.',
  }[fetchMode] || 'Use only DeepSeek to fetch pages. Local fallback is off.');
  const prefix = 'networkWebTools';
  const select = $(prefix + 'Provider');
  select.options.length = 0;
  select.add(new Option(t('Engine default'), 'native'));
  for (const provider of providers) select.add(new Option(provider.name === 'DeepSeek' ? 'DeepSeek' : 'DeepSeek · ' + provider.name, 'deepseek:' + provider.id));
  if (unavailable) {
    const option = new Option(t('DeepSeek (unavailable)'), 'deepseek:' + settings.providerId);
    option.disabled = true; select.add(option);
  }
  select.value = settings.provider === 'deepseek' ? 'deepseek:' + settings.providerId : 'native';
  select.disabled = !config || saving;
  $(prefix + 'AddApi').hidden = providers.length > 0 && !unavailable;
  $(prefix + 'Hint').textContent = hint;
  $(prefix + 'FetchRow').hidden = settings.provider !== 'deepseek';
  $(prefix + 'FetchMode').value = fetchMode;
  $(prefix + 'FetchMode').disabled = !config || saving || unavailable;
  $(prefix + 'FetchHint').textContent = fetchHint;
}
for (const prefix of ['networkWebTools']) {
  $(prefix + 'Provider').addEventListener('change', () => {
    if (!config || saving) return;
    const value = $(prefix + 'Provider').value;
    const fetchMode = config.webTools?.fetchMode || 'deepseek';
    config.webTools = value === 'native' ? { provider: 'native' } : { provider: 'deepseek', providerId: value.slice('deepseek:'.length), fetchMode };
    edited(true);
  });
  $(prefix + 'FetchMode').addEventListener('change', () => {
    if (!config || saving || config.webTools?.provider !== 'deepseek') return;
    config.webTools.fetchMode = $(prefix + 'FetchMode').value;
    edited(true);
  });
  $(prefix + 'AddApi').addEventListener('click', () => {
    setView('providers'); $('preset').value = 'deepseek'; renderPresetAccount(); $('addDialog').showModal();
  });
}
for (const field of ['multiKeyConcurrency', 'multiKeyFailover']) {
  $(field).addEventListener('change', () => {
    config.routing ||= {};
    config.routing[field] = $(field).checked;
    edited();
    void flushSave();
  });
}
for (const id of ['preloadWebProviders', 'computerUseEnabled', 'computerUseNoConfirmation']) {
  $(id).addEventListener('change', saveGeneral);
}
for (const id of ['computerUseCuaDriver', 'computerUseChromeMcp']) {
  $(id).addEventListener('change', saveGeneral);
}
async function renderModelSettings(preferences) {
  renderRoutingSettings();
  const seq = ++modelSettingsSeq;
  if (visibilitySave) await visibilitySave.catch(() => {});
  const loaded = await (preferences || api.workbenchSettings());
  if (seq !== modelSettingsSeq) return;
  if (!loaded?.ok) { status(loaded?.error || 'Could not load model settings', true); return; }
  modelPreferences = { ...loaded, hiddenSubscriptionModels: loaded.hiddenSubscriptionModels || {} };
  const missing = SUBSCRIPTION_MODEL_ENGINES.filter(engine => !subscriptionModelAccounts[engine]);
  if (missing.length) {
    const accounts = await Promise.all(missing.map(accountModelState));
    if (seq !== modelSettingsSeq) return;
    missing.forEach((engine, index) => { subscriptionModelAccounts[engine] = accounts[index]; });
  }
  await renderQuickSwitchModels(modelPreferences, subscriptionModelAccounts);
}
window.addEventListener('camellia:language', () => {
  renderWebToolsSettings();
  if (!modelPreferences) return;
  renderSubscriptionModels();
  void renderQuickSwitchModels(modelPreferences, subscriptionModelAccounts);
});
function quickSwitchLadder(engine, modelId, account, router) {
  const effort = (account?.models || []).find(model => model.id === modelId)?.supportedReasoningEfforts;
  return Array.isArray(effort) ? effort.map(level => level.reasoningEffort || level).filter(level => typeof level === 'string')
    : window.CamelliaModelLevels.levelsFor(modelId, router);
}
function fillQuickSwitchLevels(select, engine, modelId, saved, account, router) {
  select.replaceChildren();
  const unset = new Option('Not configured', ''); unset.dataset.i18n = '';
  select.add(unset);
  const levels = quickSwitchLadder(engine, modelId, account, router);
  for (const id of levels) {
    const option = new Option(window.CamelliaModelLevels.labelFor(id, modelId, account?.models?.some(model => model.id === modelId) ? undefined : router), id);
    option.dataset.i18n = '';
    select.add(option);
  }
  select.value = levels.includes(saved) ? saved : '';
}
async function saveQuickSwitch(patch, select, errorFallback) {
  select.disabled = true;
  try {
    const result = await api.workbenchSaveSettings(patch);
    if (!result.ok) throw new Error(result.error);
    for (const key of ['quickSwitchModels', 'quickSwitchConnections', 'quickSwitchLevels']) {
      if (patch[key]) modelPreferences[key] = { ...modelPreferences[key], ...patch[key] };
    }
    status('Preferences saved');
    return true;
  } catch (error) { select.value = select.dataset.saved; status(error.message || errorFallback, true); return false; }
  finally { select.disabled = false; }
}
async function renderQuickSwitchModels(preferences, accountStates = {}) {
  const seq = ++quickSwitchRenderSeq;
  const container = $('quickSwitchModels');
  const router = await api.apiRouterGetState();
  if (seq !== quickSwitchRenderSeq) return;
  const table = document.createDocumentFragment();
  const head = document.createElement('div');
  head.className = 'quick-switch-row quick-switch-head';
  for (const title of ['Engine', 'Model', 'Reasoning level']) {
    const cell = document.createElement('span'); cell.className = 'hint'; cell.dataset.i18n = ''; cell.textContent = title;
    head.append(cell);
  }
  table.append(head);
  for (const [engine, label] of QUICK_SWITCH_ENGINES) {
    const row = document.createElement('div'); row.className = 'quick-switch-row';
    const name = document.createElement('label'); name.textContent = label; name.htmlFor = 'quickSwitch-' + engine;
    const modelSelect = document.createElement('select'); modelSelect.id = name.htmlFor; modelSelect.className = 'quick-switch-model'; modelSelect.disabled = true;
    const levelSelect = document.createElement('select'); levelSelect.id = 'quickSwitchLevel-' + engine;
    levelSelect.className = 'quick-switch-level'; levelSelect.disabled = true;
    levelSelect.setAttribute('aria-label', window.CamelliaI18n.t('{0} reasoning level').replace('{0}', label));
    row.append(name, modelSelect, levelSelect); table.append(row);
    const account = accountStates[engine]?.active || null;
    const models = new Map((router.enabled ? router.models || [] : []).map(id => [id, id]));
    for (const model of account?.models || []) {
      if (window.CamelliaSubscriptionModels.isVisible(preferences.hiddenSubscriptionModels, engine, model.id)) {
        models.set('subscription:' + model.id, model.name || model.displayName || model.id);
      }
    }
    const savedId = preferences.quickSwitchModels?.[engine] || '';
    const savedConnection = preferences.quickSwitchConnections?.[engine];
    // Legacy choices preferred the account's display name when IDs overlapped.
    const savedModel = savedId && (savedConnection === 'subscription' || !savedConnection && models.has('subscription:' + savedId))
      ? 'subscription:' + savedId : savedId;
    let hiddenSavedModel = false;
    if (savedModel && !models.has(savedModel)) {
      hiddenSavedModel = !window.CamelliaSubscriptionModels.isVisible(preferences.hiddenSubscriptionModels, engine, savedId);
      models.set(savedModel, savedId + (hiddenSavedModel ? ' (' + window.CamelliaI18n.t('Hidden') + ')' : ''));
    }
    const unset = new Option('Not configured', ''); unset.dataset.i18n = '';
    modelSelect.add(unset);
    const selectedModel = () => modelSelect.value.startsWith('subscription:') ? modelSelect.value.slice(13) : modelSelect.value;
    const selectedAccount = () => modelSelect.value.startsWith('subscription:') ? account : null;
    for (const [id, title] of models) {
      const option = new Option(title, id);
      option.disabled = hiddenSavedModel && id === savedModel;
      modelSelect.add(option);
    }
    const savedLevel = preferences.quickSwitchLevels?.[engine] || '';
    modelSelect.value = savedModel; modelSelect.dataset.saved = savedModel;
    modelSelect.disabled = false;
    fillQuickSwitchLevels(levelSelect, engine, selectedModel(), savedLevel, selectedAccount(), router);
    levelSelect.dataset.saved = savedLevel;
    levelSelect.disabled = false;
    modelSelect.addEventListener('change', async () => {
      // Clearing the model clears its level in the same save: a reasoning level
      // without a model has nothing to apply to.
      const clearing = !modelSelect.value;
      const patch = { quickSwitchModels: { [engine]: selectedModel() }, quickSwitchConnections: { [engine]: clearing ? '' : selectedAccount() ? 'subscription' : 'api' } };
      if (clearing && levelSelect.dataset.saved) patch.quickSwitchLevels = { [engine]: '' };
      if (!await saveQuickSwitch(patch, modelSelect, 'Could not save the model')) return;
      modelSelect.dataset.saved = modelSelect.value;
      if (clearing) levelSelect.dataset.saved = '';
      // Otherwise the ladder follows the newly chosen model.
      fillQuickSwitchLevels(levelSelect, engine, selectedModel(), levelSelect.dataset.saved, selectedAccount(), router);
      levelSelect.dataset.saved = levelSelect.value;
    });
    levelSelect.addEventListener('change', async () => {
      if (!await saveQuickSwitch({ quickSwitchLevels: { [engine]: levelSelect.value } }, levelSelect, 'Could not save the reasoning level')) return;
      levelSelect.dataset.saved = levelSelect.value;
    });
  }
  container.replaceChildren(table);
}

// General, review and model-session preferences apply on change.
let memorySaveQueue = Promise.resolve();
function saveMemoryDirectory() {
  const memoryDirectory = $('memoryDirectory').value;
  memorySaveQueue = memorySaveQueue.then(async () => {
    try {
      const result = await api.workbenchSaveSettings({ memoryDirectory });
      if (!result.ok) throw new Error(result.error);
      status('Memory folder saved. Applies from the next message.');
    } catch (error) { status(error.message, true); }
  });
  return memorySaveQueue;
}
$('memoryDirectory').addEventListener('change', saveMemoryDirectory);
$('contextMemoryEnabled').addEventListener('change', async () => {
  try {
    const result = await api.workbenchSaveSettings({ contextMemory: { enabled: $('contextMemoryEnabled').checked } });
    if (!result.ok) throw new Error(result.error);
    status('Working-memory snapshot saved. Applies from the next message.');
  } catch (error) { status(error.message, true); }
});
$('chooseMemoryDirectory').onclick = async () => {
  try {
    const result = await api.pickFile({ kind: 'directory', title: 'Choose a memory folder' });
    if (result.canceled || !result.path) return;
    $('memoryDirectory').value = result.path;
    await saveMemoryDirectory();
  } catch (error) { status(error.message, true); }
};
const VSCODE_CUSTOM = '__custom__';
let vscodePreferences = { path: '', installations: [] }, vscodeSaveQueue = Promise.resolve();
function renderVSCodeSettings() {
  const select = $('vscodeChoice');
  select.replaceChildren();
  const automatic = document.createElement('option');
  automatic.value = ''; automatic.dataset.i18n = ''; automatic.textContent = 'Auto-detect'; select.appendChild(automatic);
  for (const installation of vscodePreferences.installations) {
    const option = document.createElement('option');
    option.value = installation.path; option.textContent = installation.name;
    select.appendChild(option);
  }
  const custom = document.createElement('option');
  custom.value = VSCODE_CUSTOM; custom.dataset.i18n = ''; custom.textContent = 'Custom path…'; select.appendChild(custom);
  const selected = vscodePreferences.installations.find(item => item.path === vscodePreferences.path);
  select.value = vscodePreferences.path && !selected ? VSCODE_CUSTOM : vscodePreferences.path;
  $('vscodeCustomPath').hidden = select.value !== VSCODE_CUSTOM;
  if (select.value === VSCODE_CUSTOM) $('vscodePath').value = vscodePreferences.path;
  const detected = selected || (!vscodePreferences.path ? vscodePreferences.installations[0] : null);
  if (detected) {
    select.title = detected.name;
    select.removeAttribute('data-i18n-attr-source-title');
  } else {
    select.removeAttribute('title');
    if (vscodePreferences.path) select.removeAttribute('data-i18n-attr-source-title');
    else select.dataset.i18nAttrSourceTitle = 'No VS Code installation detected.';
  }
}
async function refreshVSCodeSettings(savedPath) {
  try {
    const result = await api.vscodeInstallations();
    if (!result.ok) throw new Error(result.error);
    vscodePreferences = { path: savedPath || '', installations: result.installations || [] };
  } catch (error) {
    vscodePreferences = { path: savedPath || '', installations: [] };
    status(window.CamelliaI18n.t(error.message), true);
  }
  renderVSCodeSettings();
}
function saveVSCodePath(value) {
  vscodeSaveQueue = vscodeSaveQueue.then(async () => {
    try {
      const result = await api.workbenchSaveSettings({ vscodePath: value });
      if (!result.ok) throw new Error(result.error);
      vscodePreferences.path = value.trim();
      renderVSCodeSettings();
      status('Preferences saved');
    } catch (error) {
      status(window.CamelliaI18n.t(error.message), true);
      if ($('vscodeChoice').value !== VSCODE_CUSTOM) renderVSCodeSettings();
    }
  });
  return vscodeSaveQueue;
}
$('vscodeChoice').addEventListener('change', () => {
  const custom = $('vscodeChoice').value === VSCODE_CUSTOM;
  $('vscodeCustomPath').hidden = !custom;
  if (custom) {
    $('vscodePath').value = vscodePreferences.path;
    $('vscodePath').focus();
  } else void saveVSCodePath($('vscodeChoice').value);
});
$('vscodePath').addEventListener('change', () => {
  if ($('vscodeChoice').value === VSCODE_CUSTOM) void saveVSCodePath($('vscodePath').value);
});
$('chooseVscodePath').onclick = async () => {
  try {
    const result = await api.pickFile({ kind: 'vscode', title: 'Choose VS Code executable' });
    if (result.canceled || !result.path) return;
    $('vscodeChoice').value = VSCODE_CUSTOM; $('vscodeCustomPath').hidden = false;
    $('vscodePath').value = result.path;
    await saveVSCodePath(result.path);
  } catch (error) { status(window.CamelliaI18n.t(error.message), true); }
};
function syncThemeChoices() {
  const value = $('theme').value;
  for (const button of document.querySelectorAll('[data-theme-choice]')) {
    button.setAttribute('aria-pressed', String(button.dataset.themeChoice === value));
  }
  document.documentElement.dataset.theme = value;
}
function applyAdvancedAnimations(enabled) {
  document.documentElement.dataset.advancedAnimations = enabled ? 'on' : 'off';
}
window.addEventListener('camellia:language', () => {
  if (currentPreferences?.computerUse) {
    $('computerUseEnabled').checked = currentPreferences.computerUse.enabled === true;
    renderComputerUseRuntime(currentPreferences.computerUse.runtime);
  }
});
let computerUseProfile = { busy: false, loginOpen: false, exists: false };
let computerUseLoginPoll = null;
function stopComputerUseLoginPoll() {
  if (computerUseLoginPoll) { clearInterval(computerUseLoginPoll); computerUseLoginPoll = null; }
}
function renderComputerUseProfile(profile = computerUseProfile) {
  if (!$('computerUseProfileStatus')) return;
  computerUseProfile = { busy: Boolean(profile?.busy), loginOpen: Boolean(profile?.loginOpen),
    exists: Boolean(profile?.exists), cookies: Math.max(0, Number(profile?.cookies) || 0),
    sessionCookies: Math.max(0, Number(profile?.sessionCookies) || 0),
    hasLoginState: typeof profile?.hasLoginState === 'boolean' ? profile.hasLoginState : null };
  if (currentPreferences?.computerUse?.runtime) currentPreferences.computerUse.runtime.profile = computerUseProfile;
  const t = window.CamelliaI18n.t;
  const enabled = Boolean($('computerUseEnabled')?.checked);
  const savedLogin = typeof computerUseProfile.hasLoginState === 'boolean'
    ? computerUseProfile.hasLoginState
    : computerUseProfile.cookies > 0 || computerUseProfile.sessionCookies > 0;
  $('computerUseProfileStatus').textContent = !enabled
    ? t('Turn on background computer use to use the website login window.')
    : computerUseProfile.loginOpen ? t('The login window is open. Sign in, then close the Chrome window.')
    : computerUseProfile.busy ? t('A web task is using the Camellia browser profile.')
    : savedLogin ? t('Saved website logins are available to new web tasks.')
    : t('No saved website login state.');
  if ($('computerUseLoginOpen')) $('computerUseLoginOpen').disabled = !enabled
    || computerUseProfile.loginOpen || computerUseProfile.busy;
  if ($('computerUseProfileClear')) $('computerUseProfileClear').disabled = !enabled
    || computerUseProfile.loginOpen || computerUseProfile.busy
    || (!computerUseProfile.exists && !savedLogin);
  if (computerUseProfile.loginOpen && !computerUseLoginPoll) startComputerUseLoginPoll();
  else if (!computerUseProfile.loginOpen) stopComputerUseLoginPoll();
}
function startComputerUseLoginPoll() {
  stopComputerUseLoginPoll();
  computerUseLoginPoll = setInterval(async () => {
    try {
      const result = await api.computerUseCommand('status');
      if (!result.ok) return;
      renderComputerUseProfile(result.profile || {});
    } catch { /* Keep polling until the settings page can read status again. */ }
  }, 1200);
}
if (window.dshDesktop?.onComputerUseProfile) {
  window.dshDesktop.onComputerUseProfile(profile => renderComputerUseProfile(profile || {}));
}
function renderComputerUseRuntime(runtime = {}) {
  if (!$('computerUseRuntimeStatus')) return;
  const t = window.CamelliaI18n.t;
  $('computerUseRuntimeStatus').textContent = runtime.web
    ? t('Chrome DevTools MCP {0} is ready.').replace('{0}', runtime.webVersion || '')
    : t('Chrome DevTools MCP {0} is not installed.').replace('{0}', runtime.webVersion || '1.16.0');
  if ($('computerUseDesktopStatus')) {
    $('computerUseDesktopStatus').textContent = runtime.desktop
      ? t('Cua Driver is ready.')
      : t('Cua Driver is not installed. Select Install Cua Driver to place it inside the Camellia data folder; PATH and other tools are untouched.');
  }
  if ($('computerUseInstallCua')) $('computerUseInstallCua').hidden = Boolean(runtime.desktop);
  if ($('computerUseInstallWeb')) $('computerUseInstallWeb').hidden = Boolean(runtime.web);
  renderComputerUseProfile(runtime.profile || computerUseProfile);
}
for (const button of document.querySelectorAll('[data-theme-choice]')) {
  button.addEventListener('click', () => {
    $('theme').value = button.dataset.themeChoice;
    $('theme').dispatchEvent(new Event('change', { bubbles: true }));
  });
}
$('theme').addEventListener('change', syncThemeChoices);
async function saveGeneral() {
  try {
    const result = await api.workbenchSaveSettings({ language: $('language').value, theme: $('theme').value, autoRefreshBalances: $('autoRefreshBalances').checked, closeToTray: $('closeToTray').checked,
      chatContentWidth: $('chatContentWidth').value, advancedAnimations: $('advancedAnimations').checked,
      preloadWebProviders: $('preloadWebProviders').checked,
      computerUse: {
        enabled: $('computerUseEnabled').checked,
        requireApproval: !$('computerUseNoConfirmation').checked,
        cuaDriver: $('computerUseCuaDriver').value.trim() || null,
        chromeDevToolsMcp: $('computerUseChromeMcp').value.trim() || null,
      },
      showConversationNavigator: $('showConversationNavigator').checked,
      showHoverHints: $('showHoverHints').checked,
      portableSkills: $('portableSkills').checked,
      subscriptionAutoRefresh: { antigravity: $('antigravityAutoRefresh').checked },
      accountRefreshMinutes: Number($('accountRefreshMinutes').value),
      conversations: { mode: $('conversationMode').value, warnOnSwitch: $('conversationWarn').checked, showOrigin: $('conversationOriginSetting').checked,
        sessionTtlMinutes: Number($('conversationSessionTtl').value), sessionLimit: Number($('conversationSessionLimit').value) } });
    if (!result.ok) throw new Error(result.error);
    currentPreferences = { ...(currentPreferences || {}), computerUse: { ...(currentPreferences?.computerUse || {}),
      enabled: $('computerUseEnabled').checked, requireApproval: !$('computerUseNoConfirmation').checked,
      cuaDriver: $('computerUseCuaDriver').value.trim() || '',
      chromeDevToolsMcp: $('computerUseChromeMcp').value.trim() || '',
      runtime: result.config?.computerUse?.runtime || currentPreferences?.computerUse?.runtime } };
    renderComputerUseRuntime(currentPreferences.computerUse.runtime);
    applyAdvancedAnimations($('advancedAnimations').checked);
    window.CamelliaI18n.setLanguage($('language').value); status("Preferences saved");
  } catch (e) { status(e.message, true); }
}
for (const id of ['language', 'theme', 'chatContentWidth', 'advancedAnimations', 'showConversationNavigator', 'showHoverHints', 'portableSkills', 'autoRefreshBalances', 'antigravityAutoRefresh', 'accountRefreshMinutes', 'closeToTray', 'conversationMode', 'conversationWarn', 'conversationOriginSetting', 'conversationSessionTtl', 'conversationSessionLimit']) {
  $(id).addEventListener('change', saveGeneral);
}
if ($('computerUseInstallWeb')) $('computerUseInstallWeb').addEventListener('click', async () => {
  const button = $('computerUseInstallWeb'), note = $('computerUseRuntimeStatus');
  button.disabled = true;
  note.textContent = window.CamelliaI18n.t('Installing the pinned Chrome DevTools MCP…');
  try {
    const result = await api.computerUseCommand('install-web-runtime');
    if (!result.ok) throw new Error(result.error);
    note.textContent = window.CamelliaI18n.t('Chrome DevTools MCP {0} installed.').replace('{0}', result.version);
    if (currentPreferences) {
      currentPreferences.computerUse = { ...(currentPreferences.computerUse || {}),
        runtime: { ...(currentPreferences.computerUse?.runtime || {}), web: result.executable,
          webVersion: result.version } };
    }
    renderComputerUseRuntime(currentPreferences?.computerUse?.runtime || { web: result.executable });
  } catch (error) {
    note.textContent = error.message;
  } finally { button.disabled = false; }
});
async function rescanComputerUse() {
  try {
    const result = await api.computerUseCommand('rescan');
    if (!result.ok) throw new Error(result.error);
    if (currentPreferences) {
      currentPreferences.computerUse = { ...(currentPreferences.computerUse || {}),
        runtime: { ...(currentPreferences.computerUse?.runtime || {}),
          web: result.web, desktop: result.desktop, webVersion: result.webVersion,
          desktopVersion: result.desktopVersion, profile: result.profile || currentPreferences.computerUse?.runtime?.profile } };
    }
    renderComputerUseRuntime(currentPreferences?.computerUse?.runtime || result);
  } catch (error) { status(error.message, true); }
}
if ($('computerUseRescan')) $('computerUseRescan').addEventListener('click', () => void rescanComputerUse());
if ($('computerUseRescanWeb')) $('computerUseRescanWeb').addEventListener('click', () => void rescanComputerUse());
if ($('computerUseLoginOpen')) $('computerUseLoginOpen').addEventListener('click', async () => {
  const input = $('computerUseLoginUrl');
  const url = (input?.value || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    status(window.CamelliaI18n.t('Enter an http(s) website address to open in the login window.'), true);
    input?.focus();
    return;
  }
  try {
    const result = await api.computerUseCommand('login-window-open', { url });
    if (!result.ok) throw new Error(result.error);
    renderComputerUseProfile(result.profile || computerUseProfile);
    startComputerUseLoginPoll();
  } catch (error) { status(error.message, true); }
});
if ($('computerUseLoginUrl')) $('computerUseLoginUrl').addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  $('computerUseLoginOpen')?.click();
});
if ($('computerUseProfileClear')) $('computerUseProfileClear').addEventListener('click', async () => {
  try {
    const result = await api.computerUseCommand('profile-clear');
    if (!result.ok) throw new Error(result.error);
    renderComputerUseProfile(result.profile || { busy: false, loginOpen: false, exists: false });
    status(window.CamelliaI18n.t('Website login state cleared'));
  } catch (error) { status(error.message, true); }
});
if ($('computerUseInstallCua')) $('computerUseInstallCua').addEventListener('click', async () => {
  const button = $('computerUseInstallCua'), note = $('computerUseDesktopStatus');
  button.disabled = true;
  note.textContent = window.CamelliaI18n.t('Installing Cua Driver into the Camellia data folder…');
  try {
    const result = await api.computerUseCommand('install-cua');
    if (!result.ok) throw new Error(result.error);
    if (currentPreferences) {
      currentPreferences.computerUse = { ...(currentPreferences.computerUse || {}),
        runtime: { ...(currentPreferences.computerUse?.runtime || {}),
          desktop: result.executable, desktopVersion: result.version } };
    }
    renderComputerUseRuntime(currentPreferences?.computerUse?.runtime || { desktop: result.executable });
  } catch (error) { note.textContent = error.message; }
  finally { button.disabled = false; }
});
// ---- Keyboard shortcuts -------------------------------------------------
// The recorder stores an Electron accelerator. Clearing the control stores an
// empty string, which disables the action instead of restoring its default.
const shortcutModel = window.CamelliaShortcuts;
let shortcutBindings = shortcutModel.resolve({});
let shortcutRecording = null;
function shortcutPlatform() { return shortcutModel.platformOf(api); }
function shortcutActionLabel(id) {
  return document.querySelector(`[data-shortcut-record="${id}"]`)?.closest('.shortcut-row')?.querySelector('h2')?.textContent || id;
}
function setShortcutCapture(active) {
  try { void Promise.resolve(api.setShortcutRecording?.(active)).catch(() => {}); } catch { /* optional surface */ }
}
function renderShortcutButton(button) {
  const id = button.dataset.shortcutRecord, value = shortcutBindings[id] || '';
  if (shortcutRecording === id) {
    button.classList.add('is-recording');
    button.classList.remove('is-unset');
    button.textContent = window.CamelliaI18n.t('Press keys…');
    button.setAttribute('aria-label', `${shortcutActionLabel(id)}: ${window.CamelliaI18n.t('Press keys…')}`);
    return;
  }
  button.classList.remove('is-recording');
  button.classList.toggle('is-unset', !value);
  button.replaceChildren();
  const parts = shortcutModel.displayParts(value, shortcutPlatform());
  if (!parts.length) {
    const empty = document.createElement('span');
    empty.className = 'shortcut-unset';
    empty.textContent = window.CamelliaI18n.t('Not set');
    button.append(empty);
  } else {
    for (const [index, part] of parts.entries()) {
      if (index) {
        const plus = document.createElement('span');
        plus.className = 'shortcut-plus';
        plus.textContent = '+';
        button.append(plus);
      }
      const key = document.createElement('kbd');
      key.textContent = part;
      button.append(key);
    }
  }
  button.setAttribute('aria-label', `${shortcutActionLabel(id)}: ${parts.length ? parts.join(' + ') : window.CamelliaI18n.t('Not set')}`);
  const clear = document.querySelector(`[data-shortcut-clear="${id}"]`);
  if (clear) {
    clear.hidden = !value;
    clear.setAttribute('aria-label', `${shortcutActionLabel(id)}: ${window.CamelliaI18n.t('Clear shortcut')}`);
  }
}
function renderShortcuts() {
  for (const button of document.querySelectorAll('[data-shortcut-record]')) renderShortcutButton(button);
}
function stopShortcutRecording({ focus = false } = {}) {
  if (!shortcutRecording) return;
  const button = document.querySelector(`[data-shortcut-record="${shortcutRecording}"]`);
  shortcutRecording = null;
  setShortcutCapture(false);
  renderShortcuts();
  if (focus) button?.focus();
}
async function saveShortcut(id, value) {
  const previous = shortcutBindings[id] || '';
  if (shortcutRecording === id) { shortcutRecording = null; setShortcutCapture(false); }
  shortcutBindings = { ...shortcutBindings, [id]: value };
  renderShortcuts();
  try {
    const result = await api.workbenchSaveSettings({ shortcuts: { [id]: value } });
    if (!result.ok) throw new Error(result.error);
    if (result.shortcuts) shortcutBindings = shortcutModel.resolve(result.shortcuts);
    renderShortcuts();
    status(value ? window.CamelliaI18n.t('Shortcut saved') : window.CamelliaI18n.t('Shortcut cleared'));
  } catch (error) {
    shortcutBindings = { ...shortcutBindings, [id]: previous };
    renderShortcuts();
    status(window.CamelliaI18n.t(error.message), true);
  }
}
function beginShortcutRecording(button) {
  const id = button.dataset.shortcutRecord;
  if (shortcutRecording === id) return;
  stopShortcutRecording();
  shortcutRecording = id;
  setShortcutCapture(true);
  renderShortcuts();
  button.focus();
}
for (const button of document.querySelectorAll('[data-shortcut-record]')) {
  const id = button.dataset.shortcutRecord;
  button.addEventListener('click', () => beginShortcutRecording(button));
  button.addEventListener('blur', () => { if (shortcutRecording === id) stopShortcutRecording(); });
  button.addEventListener('keydown', event => {
    if (shortcutRecording !== id || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') { stopShortcutRecording({ focus: true }); return; }
    const bare = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (bare && (event.key === 'Backspace' || event.key === 'Delete')) { void saveShortcut(id, ''); return; }
    const candidate = shortcutModel.fromEvent(event, shortcutPlatform());
    if (!candidate) { status(window.CamelliaI18n.t('Press a modifier and a key.'), true); return; }
    if (shortcutModel.reserved(candidate)) { status(window.CamelliaI18n.t('This shortcut is reserved by the app.'), true); return; }
    const conflict = Object.entries(shortcutBindings).find(([other, value]) => other !== id && value && shortcutModel.equals(value, candidate));
    if (conflict) {
      status(window.CamelliaI18n.t('This shortcut is already used by {0}.').replace('{0}', shortcutActionLabel(conflict[0])), true);
      return;
    }
    void saveShortcut(id, candidate);
  });
}
for (const button of document.querySelectorAll('[data-shortcut-clear]')) {
  button.addEventListener('click', () => {
    const id = button.dataset.shortcutClear;
    if (shortcutRecording === id) stopShortcutRecording();
    void saveShortcut(id, '');
  });
}
api.onShortcutsChanged?.(next => { shortcutBindings = shortcutModel.resolve(next); renderShortcuts(); });
api.onAdvancedAnimationsChanged?.(enabled => {
  $('advancedAnimations').checked = enabled;
  applyAdvancedAnimations(enabled);
});
api.onHoverHintsChanged?.(enabled => { $('showHoverHints').checked = enabled; });
let lastNetworkValue = null;
let networkConnectionBusy = false;
const networkConnectionControls = ['networkMode', 'detectSystemProxy', 'networkReapply'];
function networkProxyHost(url) {
  try { return new URL(url).host; } catch {
    return String(url || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
}

function renderNetworkSettings() {
  const t = window.CamelliaI18n.t;
  const value = lastNetworkValue;
  const loaded = value?.ok === true;
  const mode = value?.configured || (['auto', 'direct', 'system'].includes(value?.mode) ? value.mode : 'direct');
  const directFirst = loaded && (value.directFirst || value.degraded);
  const usingProxy = loaded && !directFirst && (mode === 'system' || value.autoFallback)
    && Boolean(value.verification?.expected ?? value.detectedUrl);
  const autoRoutes = Array.isArray(value?.autoRoutes) ? value.autoRoutes : [];
  const autoDirectCount = autoRoutes.filter(route => route.direct).length;
  const autoProxyCount = autoRoutes.filter(route => !route.direct && route.proxy).length;
  // For Auto on the system proxy, verification compares the environment to the
  // last applied URL. Compare the newly detected URL to that as well.
  const proxyChanged = usingProxy && value.verification?.expected && value.verification.expected !== value.detectedUrl;
  const stale = loaded && (value.environmentConsistent === false || proxyChanged);
  const proxyHost = loaded ? networkProxyHost(value.detectedUrl) : '';
  const title = mode === 'auto' ? 'Automatic route' : usingProxy ? 'System proxy route' : directFirst ? 'Automatic route'
    : mode === 'system' ? 'System proxy unavailable' : 'Direct route';
  const proxyWarning = loaded && (value.degraded || (mode === 'system' && !usingProxy));

  $('networkOverviewTitle').textContent = t(!loaded
    ? value ? 'Network status unavailable' : 'Loading settings…'
    : stale ? 'Needs reapply' : title);
  const connectionState = $('networkConnectionState');
  connectionState.classList.toggle('bad', Boolean(loaded && !stale && proxyWarning));
  connectionState.textContent = loaded && !stale
    ? t(proxyWarning ? 'Proxy unavailable' : 'Applied')
    : '';
  connectionState.hidden = !loaded || stale;
  let note = '';
  if (!loaded) {
    note = '';
  } else if (stale) {
    note = t('Network settings changed outside Camellia; reapply the network to update running engines.');
  } else if (value?.degraded) {
    note = t('The detected system proxy is not reachable, so connections are using Auto. Repair the proxy, then choose Use system proxy again.');
  } else if (mode === 'auto' && value?.autoFallback && autoRoutes.length) {
    note = t('Automatic route · Direct: {0} · System proxy: {1}')
      .replace('{0}', String(autoDirectCount)).replace('{1}', String(autoProxyCount));
  } else if (usingProxy) {
    note = '';
  } else if (directFirst) {
    note = proxyHost
      ? t('Prefer direct connections; the system proxy {0} is the fallback.').replace('{0}', proxyHost)
      : t('Connections use direct routes; no system proxy was detected.');
  } else if (mode === 'system') {
    note = value?.unsupported
      ? t('The detected proxy protocol is not supported. Enable an HTTP or mixed proxy port.')
      : proxyHost ? t('The system proxy is not active. Reapply the network settings.')
        : t('No system proxy detected. Enable the system proxy and detect again.');
  } else {
    note = t('Direct connection; no proxy is used.');
  }
  $('networkOverviewDescription').textContent = note;
  $('networkOverviewDescription').hidden = !note;
  $('networkReapply').classList.toggle('primary', stale);

  $('networkMode').value = loaded ? mode : '';
  $('networkModeHint').textContent = loaded ? t({
    auto: 'Test each service independently: use direct where reachable and the system proxy for the rest. Sent requests are not replayed.',
    direct: 'Connect without a proxy, including subscriptions and downloads.',
    system: 'Use the system proxy; switch to Auto if it becomes unreachable.',
  }[mode] || '') : '';
  const proxyStatus = $('systemProxyStatus');
  const proxyAddress = loaded && value.detectedUrl && !value.error;
  proxyStatus.textContent = !loaded ? '' : value.error ? t(value.error)
    : proxyAddress ? value.detectedUrl
      : t(value.unsupported ? 'The detected proxy protocol is not supported. Enable an HTTP or mixed proxy port.' : 'No proxy detected');
  proxyStatus.classList.toggle('proxy-address', Boolean(proxyAddress));
  proxyStatus.classList.toggle('bad', loaded && Boolean(value.degraded || value.error || value.unsupported));
}

async function runNetworkConnectionAction(request, report) {
  if (networkConnectionBusy) return false;
  networkConnectionBusy = true;
  for (const id of networkConnectionControls) $(id).disabled = true;
  try {
    const value = await request();
    if (!value.ok) throw new Error(value.error);
    lastNetworkValue = value;
    renderNetworkSettings();
    window.CamelliaNetworkNotice?.sync({ degraded: value.degraded, proxy: value.detectedUrl });
    report?.(value);
    return true;
  } catch (error) {
    lastNetworkValue ||= { ok: false };
    renderNetworkSettings();
    status(window.CamelliaI18n.t(error.message), true);
    return false;
  } finally {
    networkConnectionBusy = false;
    for (const id of networkConnectionControls) $(id).disabled = false;
    $('networkMode').disabled = !lastNetworkValue?.ok;
  }
}

async function loadNetworkSettings(focus) {
  const loaded = await runNetworkConnectionAction(() => api.networkSettings());
  if (loaded && view === 'network' && focus === 'networkTest') $('networkTest').click();
}

api.onNetworkHealth(payload => {
  window.CamelliaNetworkNotice?.sync(payload);
  if (view === 'network') void loadNetworkSettings();
});

$('networkMode').onchange = () => {
  const mode = $('networkMode').value;
  return runNetworkConnectionAction(() => api.networkSaveSettings({ mode }), value => {
    const t = window.CamelliaI18n.t;
    status(value.restartRequired
      ? t('Network connection saved, but some engines could not restart. Fully restart Camellia to finish applying the network.')
      : value.engineRestart ? t('Network connection saved and applied to running engines')
        : t('Network connection saved; it applies once the current response finishes'), value.restartRequired);
  });
};
$('detectSystemProxy').onclick = () => loadNetworkSettings();
$('networkReapply').onclick = () => runNetworkConnectionAction(async () => {
  const t = window.CamelliaI18n.t;
  status(t('Reapplying network…'));
  const value = await api.networkReapply();
  if (!value.ok && value.restartRequired) {
    throw new Error(t('Network hot reload could not finish. Fully restart Camellia to apply the connection.')
      + (value.error ? ' ' + value.error : ''));
  }
  return value;
}, value => {
  const t = window.CamelliaI18n.t;
  if (value.restartRequired) {
    status(t('Network hot reload could not finish. Fully restart Camellia to apply the connection.'), true);
  } else if (value.deferred?.length) {
    status(t('Network reapplied. Restarting these engines when their current responses finish:') + ' ' + value.deferred.join(', '));
  } else {
    status(t('Network reapplied and running engines restarted'));
  }
});

let networkTesting = false;
let lastConnectivityResult = null;

function renderConnectivity() {
  const t = window.CamelliaI18n.t;
  const container = $('networkResults');
  const result = lastConnectivityResult;
  if (networkTesting) {
    container.innerHTML = `<p class="network-result-note network-loading">${esc(t('Testing connections…'))}</p>`;
    return;
  }
  if (!result?.ok) {
    container.innerHTML = `<p class="network-result-note network-error">${esc(t(result?.error || 'The connectivity test failed.'))}</p>`;
    return;
  }
  const { results = [], summary = {} } = result;
  if (!results.length) {
    container.innerHTML = `<p class="network-result-note">${esc(t('No configured provider hosts or added subscriptions to test yet.'))}</p>`;
    return;
  }

  const total = results.length;
  const { direct = 0, proxy = 0, unreachable = [] } = summary;
  const proxyTested = Boolean(result.detectedUrl);
  const routeMark = (ok, tested = true) => {
    const label = t(tested ? (ok ? 'Reachable' : 'Unreachable') : 'Not tested yet');
    const state = tested ? (ok ? 'good' : 'bad') : 'untested';
    const mark = tested ? (ok ? '✓' : '×') : '—';
    return `<span class="route-mark ${state}" role="img" aria-label="${esc(label)}" title="${esc(label)}">${mark}</span>`;
  };
  const rows = results.map(row => {
    const models = (row.models || []).slice(0, 4).map(model => `<span class="model-chip">${esc(model)}</span>`).join('');
    return `<tr class="connectivity-row">
      <th scope="row"><div class="connectivity-target">
        <strong>${esc(row.label || row.host)}</strong>
        <small class="connectivity-host">${esc(row.host)}:${esc(row.port)}</small>
        ${row.kind === 'subscription' ? `<span class="connectivity-kind">${esc(t('Subscription sign-in'))}</span>` : ''}
        ${models ? `<div class="connectivity-models">${models}</div>` : ''}
      </div></th>
      <td>${routeMark(row.direct)}</td>
      <td>${routeMark(row.proxy, proxyTested)}</td>
    </tr>`;
  }).join('');
  const note = !proxyTested ? `<p class="network-result-note">${esc(t('Proxy testing requires a detected system proxy.'))}</p>`
    : unreachable.length ? `<p class="network-result-note network-error">${esc(t('No route to'))} · ${esc(unreachable.join(', '))}</p>`
      : '';
  container.innerHTML = `<table class="connectivity-table">
    <caption class="sr-only">${esc(t('Connectivity test'))}</caption>
    <colgroup><col><col class="route-col"><col class="route-col"></colgroup>
    <thead><tr>
      <th scope="col">${esc(t('Service'))}</th>
      <th scope="col">${esc(t('Direct'))}<small>${direct} / ${total}</small></th>
      <th scope="col">${esc(t('Proxy'))}<small>${proxyTested ? `${proxy} / ${total}` : '—'}</small></th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>${note}`;
}

$('networkTest').onclick = async () => {
  if (networkTesting) return;
  networkTesting = true;
  $('networkTest').disabled = true;
  renderConnectivity();
  try {
    lastConnectivityResult = await api.networkTest();
  } catch (error) {
    lastConnectivityResult = { ok: false, error: error.message };
  } finally {
    networkTesting = false;
    $('networkTest').disabled = false;
    renderConnectivity();
  }
};
renderNetworkSettings();

function applyProviderInsights(state) {
  insight = state; insightsLoaded = true; insightsRevision++;
  if (!config) return;
  updateKeyStats(); showLive(); renderBalances();
  if (!isDirty() && !current()) renderProviders();
  if (view === 'usage') { fillUsageFilters(); renderUsage(); }
}
async function loadProviderInsights() {
  if (insightsLoaded) return;
  if (insightsPending) return insightsPending;
  const revision = insightsRevision;
  insightsPending = (async () => {
    try {
      const details = await api.providerInsights();
      if (revision !== insightsRevision) return; // A newer pushed state wins.
      if (!details.ok) throw new Error(details.error);
      applyProviderInsights(details);
    } catch (error) { status(error.message, true); }
    finally { insightsPending = null; }
  })();
  return insightsPending;
}
async function refreshPreferences() {
  try {
    const preferences = await api.workbenchSettings();
    if (!preferences.ok) throw new Error(preferences.error);
    currentPreferences = preferences;
    $('language').value = preferences.language || 'en';
    if (['7', '30', '90', 'month', 'all'].includes(preferences.usageRange)) $('usageRange').value = preferences.usageRange;
    $('theme').value = preferences.theme; syncThemeChoices(); $('autoRefreshBalances').checked = preferences.autoRefreshBalances; $('closeToTray').checked = !!preferences.closeToTray;
    $('antigravityAutoRefresh').checked = preferences.subscriptionAutoRefresh?.antigravity !== false;
    $('chatContentWidth').value = preferences.chatContentWidth || 'standard';
    $('preloadWebProviders').checked = preferences.preloadWebProviders === true;
    $('computerUseEnabled').checked = preferences.computerUse?.enabled === true;
    $('computerUseNoConfirmation').checked = preferences.computerUse?.requireApproval !== true;
    $('computerUseCuaDriver').value = preferences.computerUse?.cuaDriver || '';
    $('computerUseChromeMcp').value = preferences.computerUse?.chromeDevToolsMcp || '';
    renderComputerUseRuntime(preferences.computerUse?.runtime);
    $('showConversationNavigator').checked = preferences.showConversationNavigator !== false;
    $('showHoverHints').checked = preferences.showHoverHints !== false;
    $('advancedAnimations').checked = preferences.advancedAnimations !== false;
    $('portableSkills').checked = preferences.portableSkills !== false;
    applyAdvancedAnimations(preferences.advancedAnimations !== false);
    $('memoryDirectory').value = preferences.memoryDirectory || '';
    $('contextMemoryEnabled').checked = preferences.contextMemory?.enabled === true;
    shortcutBindings = shortcutModel.resolve(preferences.shortcuts);
    renderShortcuts();
    void refreshVSCodeSettings(preferences.vscodePath);
    $('accountRefreshMinutes').value = String(preferences.accountRefreshMinutes || 15);
    $('conversationMode').value = preferences.conversations?.mode || 'direct'; $('conversationWarn').checked = !!preferences.conversations?.warnOnSwitch;
    $('conversationOriginSetting').checked = !!preferences.conversations?.showOrigin;
    $('conversationSessionTtl').value = String(preferences.conversations?.sessionTtlMinutes ?? 30);
    $('conversationSessionLimit').value = String(preferences.conversations?.sessionLimit ?? 4);
    $('dataPath').textContent = preferences.dataPath; $('version').textContent = 'v' + preferences.version;
    renderVerboseLogging(preferences.verboseLogging === true);
    renderDataDirectory(preferences.dataDirectory);
    renderPluginCacheMaintenance(preferences.pluginCacheMaintenance);
  } catch (error) { status(error.message, true); }
}
async function refresh(initial = false) {
  // General preferences must stay usable even when router/account queries are
  // slow or unavailable. Account models load when their settings page opens.
  const preferences = initial ? refreshPreferences() : null;
  try {
    const state = await api.apiRouterGetState();
    if (!state.ok) throw new Error(state.error);
    live = state; presets = state.presets || presets;
    if (initial || !isDirty()) {
      config = structuredClone(live); $('enabled').checked = config.enabled; $('port').value = config.port;
      renderRoutingSettings();
      renderWebToolsSettings();
      rememberSavedModels();
      const selectedPreset = $('preset').value;
      $('preset').innerHTML = presets.map(p => `<option value="${p.type}" data-i18n>${esc(p.name)}</option>`).join('');
      if (presets.some(p => p.type === selectedPreset)) $('preset').value = selectedPreset;
      renderPresetAccount();
      renderEditor();
    }
    showLive(); renderBalances(); if (view === 'usage') { fillUsageFilters(); renderUsage(); } if (view === 'archived') void renderArchived();
  } catch (e) { status(e.message, true); }
  await preferences;
}
let storagePreview = null, storageBusy = false, storageScanStatus = null, storagePoll = null;
let storageAwaitingResult = false, storageResultLoading = false, storageCleaning = false;
let storageEtaKey = '', storageEtaMs = null, storageEtaPhase = '', storagePreviewId = null, storageGeneration = 0;
const storageExpandedCategories = new Set();
const storageSelected = new Set();
const storageSelectedCategories = new Set();
let pluginCacheState = null;
function renderPluginCacheMaintenance(state) {
  pluginCacheState = state;
  const result = state?.result;
  const t = window.CamelliaI18n.t;
  $('pluginCacheStatus').classList.toggle('error', Boolean(result?.error));
  $('pluginCacheStatus').textContent = result?.error ? t(result.error) : result
    ? t('Shared {0} duplicate caches; freed {1}. Skipped {2} items.').replace('{0}', () => fmt(result.duplicates || 0)).replace('{1}', () => migrationBytes(result.bytes || 0)).replace('{2}', () => fmt(result.skipped?.length || 0))
    : t('Merge identical Codex session plugin caches into one shared copy. Restarts Camellia; keeps conversations and accounts.');
}
$('maintainPluginCaches').onclick = async () => {
  if (dataMigrationBusy || storageOperationBusy()) return;
  dataMigrationBusy = true; dataMigrationControls(); storageControls();
  try {
    await assertClean();
    const result = await api.pluginCacheMaintain();
    if (!result.ok) throw new Error(result.error);
    $('pluginCacheStatus').classList.remove('error');
    $('pluginCacheStatus').textContent = window.CamelliaI18n.t('Restarting to deduplicate Codex plugin caches…');
  } catch (error) {
    $('pluginCacheStatus').textContent = window.CamelliaI18n.t(error.message);
    $('pluginCacheStatus').classList.add('error');
    dataMigrationBusy = false; dataMigrationControls(); storageControls();
  }
};
const storageBytes = bytes => bytes < 1024 ? fmt(bytes) + ' B' : bytes < 1024 ** 2 ? fmt(bytes / 1024) + ' KiB' : bytes < 1024 ** 3 ? fmt(bytes / 1024 ** 2) + ' MiB' : fmt(bytes / 1024 ** 3) + ' GiB';
function storageOperationBusy() {
  return storageBusy || storageAwaitingResult || ['running', 'cleaning'].includes(storageScanStatus?.state);
}
function storageControls() {
  const scanning = storageScanStatus?.state === 'running';
  const locked = storageOperationBusy() || dataMigrationBusy;
  $('scanStorage').disabled = locked;
  $('cancelStorageScan').hidden = !scanning;
  $('cancelStorageScan').disabled = !scanning || storageScanStatus.phase === 'cancelling';
  const summary = $('storageSummary');
  if (summary.inert !== locked) {
    summary.inert = locked;
    for (const input of summary.querySelectorAll('input,button')) input.disabled = locked;
  }
  $('cleanStorage').disabled = locked || !storagePreview?.candidates.some(storageChecked);
  $('maintainPluginCaches').disabled = locked || !api.pluginCacheMaintain;
}
function storageChecked(entry) {
  return entry.id != null && storageGroupIds.has(entry.id) ? storageSelected.has(entry.id)
    : storageSelectedCategories.has(entry.category);
}
const storageGroupIds = new Set();
function storageEstimate(preview) {
  const candidates = preview.candidates.filter(storageChecked);
  const count = candidates.reduce((total, entry) => total + entry.count, 0);
  const bytes = candidates.reduce((total, entry) => total + entry.bytes, 0);
  return window.CamelliaI18n.t('{0} files · {1} eligible for cleanup').replace('{0}', () => fmt(count)).replace('{1}', () => storageBytes(bytes));
}
function storageCategoryGroups(category) {
  return (storagePreview?.cleanupGroups || []).filter(group => group.category === category);
}
function storageRefreshGroupControls() {
  for (const input of $('storageSummary').querySelectorAll('[data-storage-group]'))
    input.checked = storageSelected.has(input.dataset.storageGroup);
  for (const block of $('storageSummary').querySelectorAll('[data-storage-category-block]')) {
    const category = block.dataset.storageCategoryBlock;
    const input = block.querySelector('[data-storage-category]');
    const groups = storageCategoryGroups(category);
    const selectedGroups = groups.filter(group => storageSelected.has(group.id)).length;
    if (input) {
      input.checked = groups.length > 0 && selectedGroups === groups.length;
      input.indeterminate = selectedGroups > 0 && selectedGroups < groups.length;
    }
    const label = block.querySelector('.storage-category-selection');
    if (label) label.textContent = window.CamelliaI18n.t('{0} of {1} selected').replace('{0}', () => fmt(selectedGroups))
      .replace('{1}', () => fmt(groups.length));
    block.dataset.selection = selectedGroups === 0 ? 'none' : selectedGroups === groups.length ? 'all' : 'some';
  }
  if (storagePreview) {
    $('storageStatus').textContent = storageEstimate(storagePreview);
    const count = $('storageSummary').querySelector('.storage-selection-total');
    if (count) count.textContent = window.CamelliaI18n.t('{0} of {1} selected')
      .replace('{0}', () => fmt(storageSelected.size)).replace('{1}', () => fmt(storageGroupIds.size));
    renderStoragePaths();
  }
  storageControls();
}
function storageToggleCategory(category, checked) {
  for (const group of storageCategoryGroups(category)) {
    if (checked) storageSelected.add(group.id); else storageSelected.delete(group.id);
  }
  storageRefreshGroupControls();
}
function storageCategoryLabel(category) {
  return window.CamelliaI18n.t(category);
}
function storageCategoryHint(category) {
  if (storagePreview?.remaining && category === 'Deleted conversation data')
    return window.CamelliaI18n.t('Kept from the previous selection.');
  return category === 'Deleted conversation data'
    ? window.CamelliaI18n.t('Has a deletion receipt; selected by default.')
    : window.CamelliaI18n.t('No reliable deletion receipt; opt in only if you do not need this copy.');
}
function storageGroupTitle(group) {
  const title = String(group.title || '').trim();
  if (title) return title;
  return window.CamelliaI18n.t(group.category === 'Deleted conversation data' ? 'Deleted conversation' : 'Legacy conversation copy');
}
function storageGroupMeta(group) {
  const names = { claude: 'Claude Code', codex: 'Codex CLI', dsh: 'DeepSeek Harness', kimi: 'Kimi Code',
    antigravity: 'Antigravity', grok: 'Grok Build' };
  const engine = names[group.origin || group.engine] || group.origin || group.engine || '';
  const parts = [esc(engine)];
  if (group.deletedAt) parts.push(window.CamelliaI18n.t('Deleted {0}').replace('{0}', () => when(group.deletedAt)));
  parts.push('<code>' + esc(String(group.conversationId || group.id).split(':').pop().slice(0, 8)) + '</code>');
  return parts.filter(Boolean).join(' · ');
}
function storageGroupRow(group) {
  return `<label class="storage-group-row" title="${esc(group.conversationId || group.id)}"><input type="checkbox" data-storage-group="${esc(group.id)}" ${storageSelected.has(group.id) ? 'checked' : ''}><span class="storage-group-text"><span class="storage-group-title">${esc(storageGroupTitle(group))}</span><small class="storage-group-meta">${storageGroupMeta(group)}</small></span><span class="storage-group-size"><strong>${esc(fmt(group.count))}</strong> · ${esc(storageBytes(group.bytes))}</span></label>`;
}
function storageRenderGroups() {
  const summary = $('storageSummary');
  const container = summary.querySelector('.storage-category-list') || summary;
  const cleanupGroups = storagePreview?.cleanupGroups || [];
  const categoryOrder = [...new Set(cleanupGroups.map(group => group.category))]
    .sort((a, b) => Number(b === 'Deleted conversation data') - Number(a === 'Deleted conversation data'));
  container.querySelectorAll(':scope > [data-storage-category-block]').forEach(node => node.remove());
  const blocks = categoryOrder.map(category => {
    const values = storageCategoryGroups(category);
    const count = values.reduce((total, group) => total + group.count, 0);
    const bytes = values.reduce((total, group) => total + group.bytes, 0);
    const total = values.length;
    const selected = values.filter(group => storageSelected.has(group.id)).length;
    const selection = selected === 0 ? 'none' : selected === total ? 'all' : 'some';
    const expanded = storageExpandedCategories.has(category);
    const search = window.CamelliaI18n.t('Search by title, engine or ID');
    return `<section class="storage-category-block" data-storage-category-block="${esc(category)}" data-selection="${selection}">
      <div class="storage-category-row">
        <input type="checkbox" data-storage-category="${esc(category)}" ${selected === total ? 'checked' : ''} ${selected > 0 && selected < total ? 'data-mixed' : ''} aria-label="${esc(storageCategoryLabel(category))}">
        <div class="storage-category-main">
          <button type="button" class="storage-category-disclosure" data-storage-expand="${esc(category)}" aria-expanded="${expanded}"><span>${esc(storageCategoryLabel(category))}</span></button>
          <div class="storage-category-meta"><span class="storage-category-selection">${esc(window.CamelliaI18n.t('{0} of {1} selected').replace('{0}', () => fmt(selected)).replace('{1}', () => fmt(total)))}</span><span class="storage-category-why">${esc(storageCategoryHint(category))}</span></div>
        </div>
        <div class="storage-category-size"><strong>${esc(fmt(count))}</strong><span>· ${esc(storageBytes(bytes))}</span></div>
      </div>${expanded ? `<div class="storage-group-list">
        ${total > 40 ? `<input type="search" class="storage-search" placeholder="${esc(search)}" aria-label="${esc(search)}">` : ''}
        <div class="storage-group-results"></div></div>` : ''}
    </section>`;
  }).join('');
  container.insertAdjacentHTML('afterbegin', blocks);
  for (const input of container.querySelectorAll('[data-storage-category]')) {
    input.onchange = () => storageToggleCategory(input.dataset.storageCategory, input.checked);
  }
  for (const button of container.querySelectorAll('[data-storage-expand]')) button.onclick = () => {
    const category = button.dataset.storageExpand;
    if (storageExpandedCategories.has(category)) storageExpandedCategories.delete(category);
    else storageExpandedCategories.add(category);
    storageRenderGroups();
  };
  for (const list of container.querySelectorAll('.storage-group-list')) {
    const rows = list.querySelector('.storage-group-results'), search = list.querySelector('input[type=search]');
    const values = storageCategoryGroups(list.closest('section').dataset.storageCategoryBlock);
    const filter = () => {
      const query = search?.value.trim().toLowerCase();
      const matches = query ? values.filter(group => [group.id, group.title, group.origin, group.engine]
        .some(value => value?.toLowerCase().includes(query))) : values;
      let shown = 0;
      rows.replaceChildren();
      if (!matches.length) rows.textContent = window.CamelliaI18n.t('No matching groups');
      const more = () => {
        rows.querySelector('button')?.remove();
        rows.insertAdjacentHTML('beforeend', matches.slice(shown, shown + 40).map(storageGroupRow).join(''));
        shown += 40;
        if (shown < matches.length) {
          const button = document.createElement('button');
          button.className = 'storage-show-more';
          button.textContent = window.CamelliaI18n.t('Show more groups');
          button.onclick = more;
          rows.append(button);
        }
      };
      more();
    };
    if (search) search.oninput = filter;
    rows.onchange = event => {
      const input = event.target;
      if (input.checked) storageSelected.add(input.dataset.storageGroup);
      else storageSelected.delete(input.dataset.storageGroup);
      storageRefreshGroupControls();
    };
    filter();
  }
  storageRefreshGroupControls();
}

function storagePhaseLabel(phase) {
  return window.CamelliaI18n.t({
    references: 'Collecting reference files…',
    history: 'Checking conversation history…',
    sessions: 'Checking engine sessions…',
    candidates: 'Checking cleanup candidates…',
    verify: 'Verifying references…',
    finalizing: 'Checking the scan for changes…',
    confirming: 'Checking for changes before deletion…',
    cleaning: 'Cleaning files…',
    retrying: 'References changed; retrying…',
    cancelling: 'Cancelling the scan…',
  }[phase] || 'Checking file ownership…');
}

function storageProgressDetailLabel(value) {
  const label = String(value || '').trim();
  return ['references', 'history', 'sessions', 'candidates', 'verify'].includes(label) ? '' : label;
}

function storageProgressText(state) {
  const detail = [];
  const items = ['cleaning', 'finalizing', 'confirming'].includes(state.phase);
  const scannedFiles = Math.max(Number(state.scannedFiles) || 0, Number(state.files) || 0);
  const totalFiles = Number(state.totalFiles) || 0;
  if (scannedFiles && totalFiles)
    detail.push(window.CamelliaI18n.t(items ? '{0} of {1} items processed' : '{0} of {1} files checked')
      .replace('{0}', () => fmt(scannedFiles)).replace('{1}', () => fmt(totalFiles)));
  else if (scannedFiles) detail.push(window.CamelliaI18n.t(items ? '{0} items processed' : '{0} files checked')
    .replace('{0}', () => fmt(scannedFiles)));
  if (Number(state.scannedBytes)) detail.push(storageBytes(state.scannedBytes));
  if (Number(state.reusedBytes)) detail.push(window.CamelliaI18n.t('{0} verified from cache')
    .replace('{0}', () => storageBytes(state.reusedBytes)));
  const current = storageProgressDetailLabel(state.detail);
  if (current) detail.push(current);
  return detail.join(' · ');
}

function storageDuration(ms) {
  const t = window.CamelliaI18n.t;
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  if (seconds < 60) return t(seconds === 1 ? '{0} second' : '{0} seconds').replace('{0}', () => fmt(seconds));
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return t(minutes === 1 ? '{0} minute' : '{0} minutes').replace('{0}', () => fmt(minutes));
}

function storageProgressSnapshot(state) {
  const t = window.CamelliaI18n.t;
  if (state.phase === 'cancelling') return { indeterminate: true, text: '' };
  const totalFiles = Math.max(0, Number(state.totalFiles) || 0);
  const scannedFiles = Math.min(totalFiles, Math.max(Number(state.scannedFiles) || 0, Number(state.files) || 0));
  const measurable = ['verify', 'finalizing', 'confirming', 'cleaning'].includes(state.phase);
  if (!measurable || totalFiles <= 0) {
    storageEtaKey = ''; storageEtaMs = null;
    return { indeterminate: true, text: t('Estimating time remaining…') };
  }
  if (storageEtaPhase !== state.phase) {
    storageEtaPhase = state.phase;
    storageEtaKey = ''; storageEtaMs = null;
  }
  const fileFraction = scannedFiles / totalFiles;
  const totalBytes = Number(state.totalBytes) || 0;
  const byteFraction = totalBytes > 0 ? Math.min(1, (Number(state.scannedBytes) || 0) / totalBytes) : 0;
  const fraction = fileFraction >= 1 ? 1 : totalBytes && state.phase === 'verify'
    ? 0.75 * byteFraction + 0.25 * fileFraction : fileFraction;
  const percent = Math.min(99, Math.round(fraction * 100));
  if (fraction >= 1) return { indeterminate: false, percent: 100, text: t('Finishing up…') };
  const elapsed = Number(state.elapsedMs) > 0 ? Number(state.elapsedMs)
    : Math.max(0, Date.now() - (Number(state.startedAt) || Date.now()));
  if (elapsed < 600 || fraction < 0.005) {
    storageEtaKey = ''; storageEtaMs = null;
    return { indeterminate: false, percent, text: t('Estimating time remaining…') };
  }
  const key = [state.id || '', state.phase, Math.round(elapsed / 500), scannedFiles, totalFiles].join('|');
  if (key !== storageEtaKey) {
    storageEtaKey = key;
    const raw = Math.max(0, elapsed * (1 - fraction) / fraction);
    storageEtaMs = storageEtaMs == null ? raw : storageEtaMs * 0.6 + raw * 0.4;
  }
  return { indeterminate: false, percent, text: t('About {0} left').replace('{0}', () => storageDuration(storageEtaMs ?? 0)) };
}

function resetStoragePreview() {
  storagePreview = null;
  storagePreviewId = null;
  storageSelected.clear();
  storageGroupIds.clear();
  storageSelectedCategories.clear();
  $('storageSummary').replaceChildren();
  $('storageDetails').hidden = true;
  $('storageFiles').replaceChildren();
}
function renderStorageProgress(state) {
  storageScanStatus = state || null;
  const scanning = state?.state === 'running';
  const cleaning = state?.state === 'cleaning';
  if ((scanning || state?.state === 'complete') && storagePreview && state.id && storagePreviewId !== state.id) resetStoragePreview();
  storageAwaitingResult = Boolean(state?.state === 'complete' && state.hasResult && !storagePreview);
  if (scanning || cleaning) {
    renderStorageCleaningProgress(state);
  } else {
    storageEtaKey = ''; storageEtaMs = null; storageEtaPhase = '';
    $('storageScanProgress').hidden = true;
    if (state?.state === 'cancelled') {
      resetStoragePreview();
      $('storageStatus').textContent = window.CamelliaI18n.t('Scan cancelled. Files were not changed.');
    } else if (['error', 'stopped', 'expired'].includes(state?.state)) {
      resetStoragePreview();
      $('storageStatus').classList.add('error');
      $('storageStatus').textContent = window.CamelliaI18n.t(state.error || 'The space scan failed.');
    } else if (state?.outcome && !storageCleaning) {
      if (!state.hasResult) resetStoragePreview();
      renderCleanOutcome(state.outcome, state.hasResult);
    }
  }
  storageControls();
}
function renderStorageCleaningProgress(state) {
  if (!state) return;
  $('storageStatus').classList.remove('error');
  $('storageStatus').textContent = storagePhaseLabel(state.phase);
  const snapshot = storageProgressSnapshot(state);
  const progress = $('storageScanProgress');
  progress.hidden = false;
  if (snapshot.indeterminate) $('storageProgress').removeAttribute('value');
  else $('storageProgress').value = snapshot.percent;
  const detail = storageProgressText(state);
  $('storageProgressDetail').hidden = !detail;
  $('storageProgressDetail').textContent = detail;
  $('storageProgressDetail').title = storageProgressDetailLabel(state.detail);
  $('storageEta').hidden = !snapshot.text;
  $('storageEta').textContent = snapshot.text;
}

function stopStoragePolling() {
  clearTimeout(storagePoll);
  storagePoll = null;
}

async function pollStorageScan() {
  if (!api.storageScanStatus || storageBusy) return;
  const generation = storageGeneration;
  try {
    const status = await api.storageScanStatus();
    if (generation !== storageGeneration || storageBusy) return;
    if (!status.ok) throw new Error(status.error);
    renderStorageProgress(status.result);
    if (storageAwaitingResult && !storageResultLoading) {
      storageResultLoading = true;
      try {
        const result = await api.storageScanResult();
        if (generation !== storageGeneration || storageBusy) return;
        if (!result.ok) throw new Error(result.error);
        if (!storagePreview) renderStoragePreview(result);
      } finally { storageResultLoading = false; }
    }
    stopStoragePolling();
    if (['running', 'cleaning'].includes(status.result?.state))
      storagePoll = setTimeout(pollStorageScan, 1000);
  } catch (error) {
    if (generation !== storageGeneration) return;
    stopStoragePolling();
    storageAwaitingResult = false;
    storageScanStatus = null;
    $('storageScanProgress').hidden = true;
    $('storageStatus').textContent = window.CamelliaI18n.t(error.message);
    storageControls();
  }
}

function resumeStorageScan() {
  if (!api.storageScanStatus || storageBusy) return;
  stopStoragePolling();
  storagePoll = setTimeout(pollStorageScan, 0);
}
function renderStoragePreview(result) {
  resetStoragePreview();
  storagePreview = result;
  storagePreviewId = storageScanStatus?.id;
  storageAwaitingResult = false;
  $('storageStatus').classList.remove('error');
  if (storageScanStatus?.state === 'running') storageScanStatus.state = 'complete';
  storageScanStatus = storageScanStatus || { state: 'complete' };
  $('cancelStorageScan').hidden = true;
  $('storageScanProgress').hidden = true;
  const t = window.CamelliaI18n.t;
  const cleanupGroups = result.cleanupGroups || [];
  for (const group of cleanupGroups) {
    storageGroupIds.add(group.id);
    if (!result.remaining && group.defaultSelected) storageSelected.add(group.id);
  }
  storageExpandedCategories.clear();
  $('storageProgressDetail').hidden = true;
  const groups = new Map();
  for (const entry of result.candidates) {
    const group = groups.get(entry.category) || { count: 0, bytes: 0 };
    group.count += entry.count; group.bytes += entry.bytes; groups.set(entry.category, group);
  }
  const aggregateCategories = [...groups.keys()].filter(category => !cleanupGroups.some(group => group.category === category));
  if (!result.remaining) for (const category of aggregateCategories) storageSelectedCategories.add(category);
  $('storageStatus').textContent = result.candidates.length ? storageEstimate(result) : t('No safely removable files found.');
  const candidateRows = aggregateCategories.map(category => {
    const group = groups.get(category);
    return `<label class="storage-candidate-row"><input type="checkbox" data-storage-candidate-category="${esc(category)}" ${storageSelectedCategories.has(category) ? 'checked' : ''} aria-label="${esc(storageCategoryLabel(category))}"><h2 data-i18n>${esc(category)}</h2><span>${esc(fmt(group.count))} · ${esc(storageBytes(group.bytes))}</span></label>`;
  });
  if (result.backups) {
    const backupsSummary = t('{0} backups · {1} stored · {2} reclaimable')
      .replace('{0}', () => fmt(result.backups.count)).replace('{1}', () => storageBytes(result.backups.bytes))
      .replace('{2}', () => storageBytes(result.backups.reclaimableBytes));
    candidateRows.push(`<div class="storage-candidate-row storage-candidate-info"><h2 data-i18n>Import backups</h2><span>${esc(backupsSummary)}</span></div>`);
  }
  let html = '';
  if (cleanupGroups.length) {
    // The default selection is intentionally category-based: only groups with
    // a committed deletion receipt start checked. Legacy copies without that
    // proof remain opt-in even when they are larger or newer.
    html += `<div class="storage-preview-notes"><p class="storage-preview-note"><strong class="storage-selection-total"></strong> · ${esc(t('Cleanup includes selected groups even when hidden.'))}</p></div><div class="storage-category-list"></div>`;
  }
  if (candidateRows.length) html += `<div class="storage-candidate-list">${candidateRows.join('')}</div>`;
  const summary = $('storageSummary');
  summary.innerHTML = html;
  if (cleanupGroups.length) storageRenderGroups();
  for (const input of summary.querySelectorAll('[data-storage-candidate-category]')) input.onchange = () => {
    if (input.checked) storageSelectedCategories.add(input.dataset.storageCandidateCategory);
    else storageSelectedCategories.delete(input.dataset.storageCandidateCategory);
    storageRefreshGroupControls();
  };
  const notices = [];
  if (result.protectedGroups?.length) {
    const protectedBytes = result.protectedGroups.reduce((sum, group) => sum + (group.bytes || 0), 0);
    notices.push(`<details class="storage-protected"><summary class="storage-protected-title">${esc(t('Protected'))} · ${fmt(result.protectedGroups.length)}${protectedBytes ? ' · ' + esc(storageBytes(protectedBytes)) : ''}</summary>`);
    for (const group of result.protectedGroups) {
      const title = group.title || group.conversationId || group.id;
      notices.push(`<div class="storage-protected-row"><span title="${esc(group.id)}">${esc(title)}${group.bytes ? ' · ' + esc(storageBytes(group.bytes)) : ''}</span><span>${esc(group.reasons.map(reason => t(reason)).join(' · '))}</span></div>`);
    }
    notices.push('</details>');
  }
  if (result.retired?.length)
    notices.push(`<p class="storage-notice">${esc(t('{0} completed conversation receipts were retired.').replace('{0}', () => fmt(result.retired.length)))}</p>`);
  if (result.retry?.length)
    notices.push(`<p class="storage-notice">${esc(t('{0} groups remain; scan again before retrying.').replace('{0}', () => fmt(result.retry.length)))}</p>`);
  if (result.active)
    notices.push(`<p class="storage-notice">${esc(t('Wait for running conversations to finish before cleaning conversation groups. Scan again when idle to include protected attachments, backups and summaries.'))}</p>`);
  if (result.skipped)
    notices.push(`<p class="storage-notice">${esc(t('{0} protected or unverifiable items skipped.').replace('{0}', () => fmt(result.skipped)))}</p>`);
  if (notices.length) summary.insertAdjacentHTML('beforeend', `<div class="storage-review-notices">${notices.join('')}</div>`);
  renderStoragePaths();
  storageControls();
}

function renderStoragePaths() {
  const candidates = storagePreview?.candidates.filter(storageChecked) || [];
  $('storageDetails').hidden = !candidates.length;
  $('storageFiles').replaceChildren();
  let shown = 0;
  const showMore = () => {
    $('storageFiles').querySelector('button')?.remove();
    const batch = candidates.slice(shown, shown + 200);
    shown += batch.length;
    $('storageFiles').insertAdjacentHTML('beforeend', batch.map(entry => `<div class="storage-file"><code>${esc(entry.path)}</code><span>${esc(fmt(entry.count))} · ${esc(storageBytes(entry.bytes))}</span></div>`).join(''));
    if (shown < candidates.length) {
      const button = document.createElement('button');
      button.textContent = 'Show more paths'; button.setAttribute('data-i18n', '');
      button.className = 'storage-show-more storage-show-more-paths';
      button.onclick = showMore; $('storageFiles').append(button);
    }
  };
  showMore();
}

async function startStorageScan() {
  if ($('scanStorage').disabled) return;
  storageGeneration++;
  stopStoragePolling();
  storageBusy = true;
  resetStoragePreview();
  storageControls();
  storageAwaitingResult = false; storageEtaKey = ''; storageEtaMs = null; storageEtaPhase = '';
  $('storageCleanNotice').hidden = true;
  $('storageCleanNotice').textContent = '';
  $('storageStatus').classList.remove('error');
  $('storageStatus').textContent = window.CamelliaI18n.t('Checking file ownership…');
  $('storageScanProgress').hidden = false;
  $('storageProgress').removeAttribute('value');
  $('storageProgressDetail').hidden = true;
  $('storageProgressDetail').textContent = '';
  $('storageEta').hidden = false;
  $('storageEta').textContent = window.CamelliaI18n.t('Estimating time remaining…');
  $('storageSummary').replaceChildren(); $('storageFiles').replaceChildren(); $('storageDetails').hidden = true;
  try {
    const started = api.storageScanStart ? await api.storageScanStart()
      : { ok: true, result: { state: 'running', phase: 'references' } };
    if (!started.ok) throw new Error(started.error);
    renderStorageProgress(started.result);
    if (api.storageScanStart) {
      stopStoragePolling();
      storagePoll = setTimeout(pollStorageScan, 300);
    } else {
      const result = await api.storageScan();
      if (!result.ok) throw new Error(result.error);
      renderStoragePreview(result);
    }
  } catch (error) {
    $('storageScanProgress').hidden = true;
    $('storageStatus').textContent = error.message;
  }
  finally { storageBusy = false; storageControls(); }
}
$('scanStorage').onclick = () => { void startStorageScan(); };
$('cancelStorageScan').onclick = async () => {
  if (!api.storageScanCancel || storageScanStatus?.state !== 'running') return;
  $('cancelStorageScan').disabled = true;
  try {
    const result = await api.storageScanCancel();
    if (!result.ok) throw new Error(result.error);
    renderStorageProgress(result.result);
  } catch (error) { $('storageStatus').textContent = error.message; }
};
function renderCleanOutcome(result, hasRemaining) {
  const t = window.CamelliaI18n.t;
  const errors = result.errors || [], retry = result.retry || [];
  const partial = Boolean(errors.length || retry.length || result.skipped);
  const summary = t('Removed {0} files ({1}). Skipped {2} candidates; {3} errors.')
    .replace('{0}', () => fmt(result.files)).replace('{1}', () => storageBytes(result.bytes))
    .replace('{2}', () => fmt(result.skipped)).replace('{3}', () => fmt(errors.length));
  const notice = $('storageCleanNotice');
  notice.classList.toggle('partial', partial);
  if (!hasRemaining) {
    $('storageStatus').classList.toggle('error', partial);
    $('storageStatus').textContent = summary;
  }
  notice.hidden = !hasRemaining && !partial;
  notice.textContent = hasRemaining ? summary : '';
  if (partial) {
    const explanation = document.createElement('span');
    explanation.textContent = t('Changed or busy files were kept. Scan again to review them.');
    notice.append(explanation);
    if (retry.length || errors.length) {
      const details = document.createElement('details'), label = document.createElement('summary');
      label.textContent = t('Review skipped files and errors');
      details.append(label);
      for (const entry of [...errors, ...retry].slice(0, 100)) {
        const row = document.createElement('div');
        row.textContent = (entry.path || entry.id) + ' · ' + t(entry.error || entry.reason);
        details.append(row);
      }
      notice.append(details);
    }
  }
}

$('cleanStorage').onclick = () => {
  if ($('cleanStorage').disabled || !storagePreview) return;
  const count = storageSelected.size;
  $('cleanStorageEstimate').textContent = storageEstimate(storagePreview) + (count ? ' · '
    + window.CamelliaI18n.t('Selected groups: {0}').replace('{0}', () => fmt(count)) : '');
  $('cleanStorageDialog').showModal();
};
$('confirmCleanStorage').onclick = async () => {
  $('cleanStorageDialog').close();
  if ($('cleanStorage').disabled || !storagePreview) return;
  const { token } = storagePreview;
  const t = window.CamelliaI18n.t;
  storageGeneration++;
  stopStoragePolling();
  storageAwaitingResult = false; storageBusy = true; storageCleaning = true;
  storageEtaKey = ''; storageEtaMs = null; storageEtaPhase = '';
  storageControls();
  $('storageCleanNotice').hidden = true;
  $('storageCleanNotice').textContent = '';
  $('storageStatus').classList.remove('error');
  $('storageStatus').textContent = t('Rechecking references and cleaning…');
  $('storageScanProgress').hidden = false;
  $('storageProgress').removeAttribute('value');
  $('storageProgressDetail').hidden = true;
  $('storageEta').hidden = true;
  try {
    const result = await api.storageClean(token, [...storageSelected], [...storageSelectedCategories]);
    if (!result.ok) {
      if (!result.retryable) resetStoragePreview();
      const reason = result.retryable && /Reference files changed/.test(result.error)
        ? 'References changed. Your selection is saved. Retry cleanup when activity stops.' : result.error;
      throw new Error(reason);
    }
    if (result.nextPreview) {
      storageScanStatus = { id: result.jobId, state: 'complete', hasResult: true };
      renderStoragePreview(result.nextPreview);
    }
    else resetStoragePreview();
    renderCleanOutcome(result, Boolean(result.nextPreview));
    if (view === 'archived') void renderArchived();
  } catch (error) {
    $('storageStatus').classList.add('error');
    $('storageStatus').textContent = t(error.message);
  } finally {
    storageCleaning = false;
    storageBusy = false;
    storageEtaKey = ''; storageEtaMs = null; storageEtaPhase = '';
    $('storageScanProgress').hidden = true;
    storageControls();
  }
};
// ---------- Archived conversations ----------
const engineNames = { claude: 'Claude Code', codex: 'Codex CLI', dsh: 'DeepSeek Harness', kimi: 'Kimi Code', antigravity: 'Antigravity', grok: 'Grok Build' };
let archivedPendingDelete = null, archivedPendingBulkDelete = [], archivedCount = 0, archivedDeleting = false, archivedRenderSeq = 0;
let archivedSessions = [], archivedFilter = 'all', archivedQuery = '';
const archivedSelected = new Set();
const archivedKey = session => `${session.source}:${session.id}`;
const archivedTarget = key => {
  const separator = key.indexOf(':');
  return separator < 0 ? null : { source: key.slice(0, separator), id: key.slice(separator + 1) };
};
const archivedBucket = session => Number(session.archivedAt) >= Date.now() - 7 * 24 * 60 * 60 * 1000 ? 'week' : 'earlier';
function archivedDeleteProgress({ processed, total }) {
  const t = window.CamelliaI18n.t;
  $('archivedDeleteStatus').textContent = t('Deleting archived conversations: {0} of {1}')
    .replace('{0}', () => fmt(processed)).replace('{1}', () => fmt(total));
  const progress = $('archivedDeleteProgress');
  progress.max = Math.max(total, 1);
  progress.value = processed;
  $('archivedDeletePercent').textContent = `${fmt(Math.floor(progress.value / progress.max * 100))}%`;
}
api.onArchivedDeleteProgress(archivedDeleteProgress);
api.onArchivedChanged?.(() => { if (view === 'archived') void renderArchived(); });
function archivedVisibleSessions() {
  const query = archivedQuery.trim().toLocaleLowerCase();
  return archivedSessions.filter(session => {
    if (archivedFilter !== 'all' && archivedBucket(session) !== archivedFilter) return false;
    if (!query) return true;
    return `${session.title || ''} ${engineNames[session.origin || session.source] || session.source || ''}`.toLocaleLowerCase().includes(query);
  });
}
function updateArchivedSelection() {
  const t = window.CamelliaI18n.t;
  const visible = archivedVisibleSessions();
  const selectedVisible = visible.filter(session => archivedSelected.has(archivedKey(session))).length;
  $('archivedCount').textContent = fmt(archivedCount);
  $('archivedFilterAll').textContent = fmt(archivedSessions.length);
  $('archivedFilterWeek').textContent = fmt(archivedSessions.filter(session => archivedBucket(session) === 'week').length);
  $('archivedFilterEarlier').textContent = fmt(archivedSessions.filter(session => archivedBucket(session) === 'earlier').length);
  $('deleteAllArchived').disabled = archivedDeleting || !archivedCount;
  $('archivedResultSummary').textContent = !archivedSessions.length ? ''
    : archivedFilter === 'all' && !archivedQuery.trim()
      ? t('Showing all {0} archived conversations').replace('{0}', () => fmt(archivedCount))
      : t('Showing {0} of {1} archived conversations').replace('{0}', () => fmt(visible.length)).replace('{1}', () => fmt(archivedCount));
  $('archivedSelectAll').textContent = selectedVisible && selectedVisible === visible.length ? t('Deselect all') : t('Select all');
  $('archivedSelectAll').disabled = archivedDeleting || !visible.length;
  $('archivedBulk').hidden = archivedSelected.size === 0;
  $('archivedSelectionLabel').textContent = t('{0} selected').replace('{0}', () => fmt(archivedSelected.size));
  $('archivedBulkRestore').disabled = archivedDeleting || archivedSelected.size === 0;
  $('archivedBulkDelete').disabled = archivedDeleting || archivedSelected.size === 0;
  $('archivedClearSelection').disabled = archivedDeleting;
  $('archivedSearch').disabled = archivedDeleting;
  $('archivedList').setAttribute('aria-busy', String(archivedDeleting));
  document.querySelectorAll('[data-archived-filter]').forEach(button => {
    const active = button.dataset.archivedFilter === archivedFilter;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
    button.disabled = archivedDeleting;
  });
  $('archivedList').querySelectorAll('button, input').forEach(control => { control.disabled = archivedDeleting; });
  $('archivedList').querySelectorAll('[data-archived-select]').forEach(input => {
    input.checked = archivedSelected.has(input.dataset.archivedSelect);
    input.closest('.archived-row')?.classList.toggle('selected', input.checked);
  });
}
function renderArchivedRows() {
  const t = window.CamelliaI18n.t;
  const visible = archivedVisibleSessions();
  if (!archivedSessions.length) {
    $('archivedList').innerHTML = `<div class="archived-empty">
      <span class="archived-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="2"/><path d="M8 3.5v3m8-3v3M8 11h8m-8 4h5"/></svg></span>
      <div><h2>${esc(t('No archived conversations'))}</h2><p class="hint">${esc(t("Archive conversations from the sidebar's ⋯ menu."))}</p></div>
    </div>`;
  } else if (!visible.length) {
    $('archivedList').innerHTML = `<div class="archived-empty">
      <span class="archived-empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg></span>
      <div><h2>${esc(t('No matching archived conversations'))}</h2><p class="hint">${esc(t('Adjust the search or date filter to see more conversations.'))}</p></div>
      <button type="button" class="archived-empty-action" data-archived-clear-filters>${esc(t('Clear filters'))}</button>
    </div>`;
  } else {
    $('archivedList').innerHTML = `<div class="archived-list-head" aria-hidden="true">
      <span></span><span>${esc(t('Conversation'))}</span><span>${esc(t('Archived'))}</span><span></span>
    </div>${visible.map(session => {
      const key = archivedKey(session);
      const engine = engineNames[session.origin || session.source] || session.source || '';
      return `<div class="archived-row${archivedSelected.has(key) ? ' selected' : ''}" data-archived-key="${esc(key)}" role="listitem">
        <label class="archived-check"><input type="checkbox" data-archived-select="${esc(key)}" aria-label="${esc(t('Select conversation {0}').replace('{0}', () => session.title || engine))}"><span></span></label>
        <div class="archived-main"><div class="archived-title-line"><h2>${esc(session.title || t('Untitled conversation'))}</h2>${session.missing ? `<span class="archived-missing">${esc(t('Files missing'))}</span>` : ''}</div><p class="hint">${esc(engine)}<span class="archived-mobile-time"> · ${esc(t('Archived'))} ${esc(when(session.archivedAt))}</span></p></div>
        <time class="archived-time" datetime="${session.archivedAt ? new Date(session.archivedAt).toISOString() : ''}">${esc(when(session.archivedAt))}</time>
        <div class="archived-actions"><button data-restore="${esc(key)}">${esc(t('Restore'))}</button><button class="danger" data-delete="${esc(key)}">${esc(t('Delete'))}</button></div>
      </div>`;
    }).join('')}`;
  }
  updateArchivedSelection();
}
function setArchivedDeleting(busy, showActivity = busy) {
  archivedDeleting = busy;
  $('archivedDeleteActivity').hidden = !showActivity;
  updateArchivedSelection();
}
async function renderArchived() {
  if (archivedDeleting) return;
  const sequence = ++archivedRenderSeq;
  try {
    const result = await api.archivedSessionsList();
    if (!result.ok) throw new Error(result.error);
    if (sequence !== archivedRenderSeq || archivedDeleting) return;
    archivedSessions = [...(Array.isArray(result.sessions) ? result.sessions : [])]
      .sort((a, b) => Number(b.archivedAt) - Number(a.archivedAt));
    archivedCount = archivedSessions.length;
    for (const key of archivedSelected) if (!archivedSessions.some(session => archivedKey(session) === key)) archivedSelected.delete(key);
    renderArchivedRows();
  } catch (e) { if (sequence === archivedRenderSeq && !archivedDeleting) status(e.message, true); }
}
$('archivedSearch').oninput = event => { archivedQuery = event.target.value; renderArchivedRows(); };
document.querySelectorAll('[data-archived-filter]').forEach(button => {
  button.onclick = () => {
    if (archivedDeleting) return;
    archivedFilter = button.dataset.archivedFilter;
    renderArchivedRows();
  };
});
$('archivedSelectAll').onclick = () => {
  const visible = archivedVisibleSessions();
  const allSelected = visible.length && visible.every(session => archivedSelected.has(archivedKey(session)));
  for (const session of visible) {
    const key = archivedKey(session);
    if (allSelected) archivedSelected.delete(key); else archivedSelected.add(key);
  }
  updateArchivedSelection();
};
$('archivedClearSelection').onclick = () => { archivedSelected.clear(); updateArchivedSelection(); };
$('archivedList').onchange = event => {
  const input = event.target.closest('[data-archived-select]');
  if (!input) return;
  if (input.checked) archivedSelected.add(input.dataset.archivedSelect);
  else archivedSelected.delete(input.dataset.archivedSelect);
  updateArchivedSelection();
};
$('archivedList').onclick = async e => {
  if (archivedDeleting) return;
  if (e.target.closest('[data-archived-clear-filters]')) {
    archivedQuery = ''; archivedFilter = 'all'; $('archivedSearch').value = ''; renderArchivedRows(); return;
  }
  const button = e.target.closest('button'); if (!button) return;
  const key = button.dataset.restore ?? button.dataset.delete;
  if (key === undefined) return;
  const target = archivedTarget(key);
  if (!target) return;
  if (button.dataset.delete !== undefined) {
    archivedPendingDelete = target;
    $('deleteArchivedTitle').textContent = button.closest('.archived-row').querySelector('h2').textContent;
    $('deleteArchivedDialog').showModal();
    return;
  }
  button.disabled = true;
  try {
    const result = await api.archivedSessionAction({ ...target, action: 'restore' });
    if (!result.ok) throw new Error(result.error);
    status(window.CamelliaI18n.t('Conversation restored'));
  } catch (err) { status(err.message, true); }
  await renderArchived();
};
async function restoreArchivedSelection() {
  if (archivedDeleting || !archivedSelected.size) return;
  const keys = [...archivedSelected];
  setArchivedDeleting(true, false);
  status(window.CamelliaI18n.t('Restoring selected conversations…'));
  let failed = 0;
  try {
    for (const key of keys) {
      const target = archivedTarget(key);
      if (!target) { failed++; continue; }
      const result = await api.archivedSessionAction({ ...target, action: 'restore' });
      if (!result.ok) failed++;
    }
    archivedSelected.clear();
    status(failed
      ? window.CamelliaI18n.t('Restored {0} conversations; {1} could not be restored.').replace('{0}', () => fmt(keys.length - failed)).replace('{1}', () => fmt(failed))
      : window.CamelliaI18n.t('Restored {0} conversations.').replace('{0}', () => fmt(keys.length)), failed > 0);
  } finally {
    archivedDeleting = false;
    await renderArchived();
    setArchivedDeleting(false);
  }
}
$('archivedBulkRestore').onclick = () => { void restoreArchivedSelection(); };
$('archivedBulkDelete').onclick = () => {
  if (archivedDeleting || !archivedSelected.size) return;
  archivedPendingBulkDelete = [...archivedSelected];
  $('deleteArchivedSelectionCount').textContent = window.CamelliaI18n.t('{0} selected conversations will be deleted.')
    .replace('{0}', () => fmt(archivedPendingBulkDelete.length));
  $('deleteArchivedSelectionDialog').showModal();
};
async function deleteArchivedKeys(keys) {
  if (archivedDeleting || !keys.length) return;
  setArchivedDeleting(true);
  archivedDeleteProgress({ processed: 0, total: keys.length });
  let failed = 0;
  try {
    for (let index = 0; index < keys.length; index++) {
      const target = archivedTarget(keys[index]);
      if (!target) { failed++; continue; }
      const result = await api.archivedSessionAction({ ...target, action: 'delete' });
      if (!result.ok) failed++;
      archivedDeleteProgress({ processed: index + 1, total: keys.length });
    }
    archivedSelected.clear();
    status(failed
      ? window.CamelliaI18n.t('Deleted {0} archived conversations; {1} failed.').replace('{0}', () => fmt(keys.length - failed)).replace('{1}', () => fmt(failed))
      : window.CamelliaI18n.t('Deleted {0} archived conversations.').replace('{0}', () => fmt(keys.length)), failed > 0);
  } finally {
    archivedDeleting = false;
    await renderArchived();
    setArchivedDeleting(false);
  }
}
$('confirmDeleteArchivedSelection').onclick = async () => {
  $('deleteArchivedSelectionDialog').close();
  const keys = archivedPendingBulkDelete;
  archivedPendingBulkDelete = [];
  await deleteArchivedKeys(keys);
};
$('confirmDeleteArchived').onclick = async () => {
  if (archivedDeleting) return;
  const target = archivedPendingDelete;
  archivedPendingDelete = null;
  $('deleteArchivedDialog').close();
  if (!target) return;
  try {
    const result = await api.archivedSessionAction({ ...target, action: 'delete' });
    if (!result.ok) throw new Error(result.error);
    status(window.CamelliaI18n.t('Conversation deleted'));
  } catch (err) { status(err.message, true); }
  await renderArchived();
};
$('deleteAllArchived').onclick = () => {
  if (archivedDeleting || !archivedCount) return;
  $('deleteAllArchivedCount').textContent = window.CamelliaI18n.t('All {0} archived conversations will be deleted.')
    .replace('{0}', () => fmt(archivedCount));
  $('deleteAllArchivedDialog').showModal();
};
$('confirmDeleteAllArchived').onclick = async () => {
  $('deleteAllArchivedDialog').close();
  if (archivedDeleting || !archivedCount) return;
  setArchivedDeleting(true);
  archivedDeleteProgress({ processed: 0, total: archivedCount });
  try {
    const result = await api.archivedSessionAction({ action: 'delete-all' });
    if (!result.ok) throw new Error(result.error);
    archivedSelected.clear();
    status(window.CamelliaI18n.t('Deleted {0} archived conversations.').replace('{0}', () => fmt(result.deleted)));
  } catch (err) { status(err.message, true); }
  finally {
    archivedDeleting = false;
    try { await renderArchived(); }
    finally { setArchivedDeleting(false); }
  }
};
api.onApiRouterState(state => {
  if (!live) return; live = { ...live, ...state }; showLive(); updateKeyStats();
  // Discovery can complete while this settings window has a draft open.
  // Merge capability metadata alone so a later autosave keeps the new levels.
  for (const provider of config?.providers || []) {
    const reported = state.providers?.find(p => p.id === provider.id && p.baseUrl === provider.baseUrl
      && p.anthropicBaseUrl === provider.anthropicBaseUrl && p.protocol === provider.protocol);
    for (const model of provider.models || []) {
      const metadata = reported?.models.find(m => m.id === model.id && m.upstream === model.upstream && m.protocol === model.protocol);
      if (metadata?.thinking) model.thinking = structuredClone(metadata.thinking);
    }
  }
  if (!saving && !isDirty() && config && state.routing) {
    config.routing = structuredClone(state.routing); renderRoutingSettings();
  }
  if (!saving && !isDirty() && config && state.webTools) config.webTools = structuredClone(state.webTools);
  renderWebToolsSettings();
  renderRoutes(); renderModelChips();
  if (!saving && !isDirty() && syncMaskedKeys() && current()?.type === 'qclaw') renderKeys();
  if (view === 'usage') { fillUsageFilters(); renderUsage(); }
  if (!isDirty() && !current()) renderProviders();
});
api.onProviderInsights(applyProviderInsights);
let chartLayoutWidth = 0, chartLayoutFrame;
new ResizeObserver(() => {
  const width = document.querySelector('.scroll-content').clientWidth;
  if (width === chartLayoutWidth) return;
  chartLayoutWidth = width;
  cancelAnimationFrame(chartLayoutFrame);
  chartLayoutFrame = requestAnimationFrame(() => {
    if (!live) return;
    if (view === 'usage') renderUsage();
    if (view === 'providers') renderBalances();
  });
}).observe(document.querySelector('.scroll-content'));
navigateSettings(Object.fromEntries(new URLSearchParams(location.search)));
void refresh(true);
window.flushApiSettings = async () => {
  await window.feishuChannelUI?.flush();
  if (!config) return { ok: !isDirty() };
  await flushSave();
  if (!draftComplete()) {
    status("Complete the API URL, key or model fields to finish saving.", true);
    return { ok: false };
  }
  return { ok: !isDirty() && !lastSaveError };
};
// Closing the window must not drop a debounced edit or leave the host ignoring
// menu accelerators after an unfinished recording.
window.addEventListener('beforeunload', () => {
  if (shortcutRecording) { shortcutRecording = null; setShortcutCapture(false); }
  stopStoragePolling();
  if (isDirty()) void flushSave();
});
window.addEventListener('camellia:language', () => {
  // This status is rendered by script, not by data-i18n, so it needs an
  // explicit re-render to leave the previous language.
  renderShortcuts();
  renderNetworkSettings();
  if ($('preset').options.length) renderPresetAccount();
  if (modelPreferences && view === 'models') {
    renderSubscriptionModels();
    void renderQuickSwitchModels(modelPreferences, subscriptionModelAccounts);
  }
  if (currentPreferences) renderVerboseLogging(currentPreferences.verboseLogging === true,
    $('verboseLoggingStatus').classList.contains('error'));
  if (networkTesting || lastConnectivityResult) renderConnectivity();
  if (dataDirectory && !dataMigrationBusy) renderDataDirectory(dataDirectory);
  if (!dataMigrationBusy) renderPluginCacheMaintenance(pluginCacheState);
  if (!live) return;
  showLive();
  // The editor stays mounted while General changes language. Refresh only
  // derived labels so unsaved inputs, selection and disclosures survive.
  if (current() && $('providerRouteSummary')) {
    renderRouteSummary();
    updateKeyStats();
    renderModelChips();
    renderRoutes();
  } else renderProviders();
  if (view === 'usage') { fillUsageFilters(); renderUsage(); }
  if (view === 'providers') renderBalances();
  if (view === 'archived') void renderArchived();
});
