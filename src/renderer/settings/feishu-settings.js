'use strict';

(() => {
  const api = window.dshDesktop;
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const t = value => window.CamelliaI18n?.t?.(value) || window.CamelliaLocale?.translate?.(value, document.documentElement.lang) || value;
  let state = null;
  let busy = false;
  let loaded = false;
  // Action notices are UI state, not server state. Keep a translation key so
  // they survive render(), a status refresh and a language switch.
  let notice = null;
  let pendingNotice = null;

  function localizedTitle() {
    // The shared i18n pass owns the nav label. Only the page title is rendered
    // by script, so keep it in sync with the current language.
    $('pageTitle').textContent = t('Third-party integrations');
  }

  function status(text, error = false) {
    const node = $('feishuFeedback');
    node.textContent = text;
    node.style.color = error ? 'var(--dsw-alias-state-error-primary)' : '';
  }

  function actionStatus(text, { error = false, ok = false } = {}) {
    const node = $('feishuMenuStatus');
    node.textContent = text || '';
    node.classList.toggle('ok', ok);
    node.classList.toggle('error', error);
  }

  const actionStatusNodes = () => ['feishuToggleStatus', 'feishuCredentialStatus',
    'feishuBindingStatus', 'feishuMenuStatus', 'feishuDefaultsStatus', 'feishuRemoveStatus']
    .map(id => $(id)).filter(Boolean);

  function localStatus(id, action, { error = false, ok = false } = {}) {
    const node = $(id);
    if (!node) return;
    node.textContent = action || '';
    node.classList.toggle('ok', ok);
    node.classList.toggle('error', error);
  }

  function clearLocalStatuses() {
    for (const node of actionStatusNodes()) {
      if (node.id === pendingNotice?.id) continue;
      if (node === $('feishuMenuStatus') && notice?.menu) continue;
      if (node === $('feishuToggleStatus') && notice?.toggle) continue;
      if (node === $('feishuCredentialStatus') && notice?.credential) continue;
      if (node === $('feishuBindingStatus') && notice?.binding) continue;
      if (node === $('feishuDefaultsStatus') && notice?.defaults) continue;
      if (node === $('feishuRemoveStatus') && notice?.remove) continue;
      node.textContent = '';
      node.classList.remove('ok', 'error');
    }
  }

  function noticeText(value) {
    if (!value || !value.key) return '';
    const text = value.raw ? value.key : t(value.key);
    return value.time ? `${text} · ${value.time}` : text;
  }

  function setNotice(key, { error = false, area = '', time = '' } = {}) {
    notice = key ? { key, time, error, area, menu: area === 'menu', toggle: area === 'toggle',
      credential: area === 'credential', binding: area === 'binding',
      defaults: area === 'defaults', remove: area === 'remove' } : null;
    if (!notice) return;
    const text = noticeText(notice);
    status(text, notice.error);
    const node = { toggle: 'feishuToggleStatus', credential: 'feishuCredentialStatus',
      binding: 'feishuBindingStatus', menu: 'feishuMenuStatus',
      defaults: 'feishuDefaultsStatus', remove: 'feishuRemoveStatus' }[notice.area];
    if (node) localStatus(node, text, { error: notice.error, ok: !notice.error });
  }

  function renderNotice() {
    const text = noticeText(notice);
    const node = { toggle: 'feishuToggleStatus', credential: 'feishuCredentialStatus',
      binding: 'feishuBindingStatus', menu: 'feishuMenuStatus',
      defaults: 'feishuDefaultsStatus', remove: 'feishuRemoveStatus' }[notice?.area];
    if (node) localStatus(node, text, { error: notice.error, ok: !notice.error });
    // An in-flight operation always wins over the previous result; otherwise a
    // language switch would replace "Saving…" with a stale success message.
    if (pendingNotice) localStatus(pendingNotice.id, t(pendingNotice.key));
  }

  function render(next) {
    state = next || state;
    if (!state) return;
    loaded = true;
    const connection = state.state === 'connected' ? 'Connected'
      : state.state === 'connecting' ? 'Connecting'
        : state.state === 'reconnecting' ? 'Reconnecting'
          : state.state === 'error' ? 'Error' : state.configured ? 'Configured' : 'Not configured';
    $('feishuStatus').textContent = t(connection);
    $('feishuStatus').classList.toggle('online', state.state === 'connected');
    const users = state.bindings?.users || [];
    $('feishuEnabled').checked = state.enabled === true;
    $('feishuEnabled').disabled = busy;
    if (!$('feishuAppSecret').value && document.activeElement !== $('feishuAppId')) $('feishuAppId').value = state.appId || '';
    $('feishuConnect').disabled = busy || !state.configured;
    $('feishuConnect').hidden = !state.configured || state.enabled === true;
    $('feishuVerify').disabled = busy || state.state !== 'connected';
    $('feishuVerify').hidden = state.state !== 'connected';
    $('feishuProbe').disabled = busy || state.state !== 'connected' || users.length === 0;
    $('feishuMenu').disabled = busy || state.state !== 'connected' || users.length === 0;
    $('feishuDisconnect').disabled = busy || !state.enabled;
    $('feishuDisconnect').hidden = state.enabled !== true;
    $('feishuSave').disabled = busy;
    $('feishuRemove').disabled = busy || !state.configured;
    $('feishuGenerateCode').disabled = busy || !state.configured;
    $('feishuBindingSummary').textContent = users.length
      ? t('{0} bound').replace('{0}', String(users.length)) : t('No bound account');
    $('feishuBindingSummary').classList.toggle('ok', users.length > 0);
    $('feishuSummaryMeta').textContent = state.configured
      ? `${t(connection)}${users.length ? ' · ' + t('{0} bound').replace('{0}', String(users.length)) : ''}`
      : t('Enterprise self-built app · long connection');
    const stepCredentials = $('feishuStepCredential');
    if (stepCredentials) {
      const saved = state.configured === true;
      stepCredentials.closest('.feishu-step')?.classList.toggle('done', saved);
      stepCredentials.closest('.feishu-step')?.classList.toggle('current', !saved);
      stepCredentials.textContent = saved ? '✓' : '01';
      $('feishuCredentialBadge').textContent = saved ? t('Saved') : t('Not saved');
      $('feishuCredentialBadge').classList.toggle('ok', saved);
    }
    const stepBinding = $('feishuStepBinding');
    if (stepBinding) {
      const bound = users.length > 0;
      stepBinding.closest('.feishu-step')?.classList.toggle('done', bound);
      stepBinding.closest('.feishu-step')?.classList.toggle('current', state.configured && !bound);
      stepBinding.textContent = bound ? '✓' : '02';
      $('feishuStepBindingMeta').textContent = bound
        ? t('{0} bound').replace('{0}', String(users.length)) : t('No bound account');
    }
    const usageStep = document.querySelector('.feishu-step[data-step="usage"]');
    usageStep?.classList.toggle('current', state.configured && users.length > 0);
    $('feishuUsers').innerHTML = users.map(user => `<div class="feishu-binding-row"><span><strong>${esc(user.name || user.openId)}</strong><small>${esc(user.openId)} · ${new Date(user.boundAt).toLocaleString()}</small></span><button data-unbind="${esc(user.openId)}">${t('Unbind')}</button></div>`).join('');
    const workspace = $('feishuWorkspace');
    workspace.innerHTML = '<option value="">' + esc(t('Independent conversation')) + '</option>' +
      (state.workspaces || []).map(item => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('');
    workspace.value = state.preferences?.workspaceId || '';
    $('feishuEngine').value = state.preferences?.engine || 'dsh';
    clearLocalStatuses();
    renderNotice();
    const cardkitWarning = state.cardkit?.missing
      ? t('Missing Feishu permission {0}. Streaming cards are off and normal cards are used instead. Add it in the Feishu developer console under Permissions, then reconnect.')
        .replace('{0}', state.cardkit.scope || 'cardkit:card:write')
      : '';
    if (state.error) status(state.error, true);
    else if (state.credentialError) status(state.credentialError, true);
    else if (state.bindCode) status(t('Code expires {0}').replace('{0}', new Date(state.bindCode.expiresAt).toLocaleTimeString()));
    else status(notice ? noticeText(notice) : cardkitWarning);
  }

  async function call(action, payload) {
    if (!api?.remoteControl) throw new Error(t('Settings API is unavailable'));
    const response = await api.remoteControl(action, payload);
    if (!response.ok) throw new Error(response.error);
    render(response.result);
    return response.result;
  }

  async function run(operation, success, { area = '', pending = 'Working…' } = {}) {
    if (busy) return;
    busy = true;
    const pendingNode = { toggle: 'feishuToggleStatus', credential: 'feishuCredentialStatus',
      binding: 'feishuBindingStatus', menu: 'feishuMenuStatus',
      defaults: 'feishuDefaultsStatus', remove: 'feishuRemoveStatus' }[area];
    pendingNotice = pendingNode ? { id: pendingNode, key: pending } : null;
    if (pendingNode) localStatus(pendingNode, t(pending));
    try {
      await operation();
      if (success) setNotice(success, { area });
    } catch (error) { setNotice(error.message, { error: true, raw: true, area }); }
    finally {
      busy = false;
      pendingNotice = null;
      // render() re-applies the state's own status, which used to erase the
      // success message immediately. Apply the action notice after it.
      if (state) render(state);
    }
  }

  async function refresh() {
    try { render(await call('feishu-state')); }
    catch (error) { status(error.message, true); }
  }

  $('feishuSave').onclick = () => run(async () => {
    await call('feishu-save', { appId: $('feishuAppId').value, appSecret: $('feishuAppSecret').value });
    $('feishuAppSecret').value = '';
    await call('feishu-enable');
  }, 'Feishu channel enabled.', { area: 'credential', pending: 'Saving…' });
  $('feishuConnect').onclick = () => run(() => call('feishu-enable'), 'Feishu channel enabled.',
    { area: 'credential', pending: 'Connecting…' });
  $('feishuVerify').onclick = () => run(async () => {
    await call('feishu-verify');
  }, 'Feishu connection verified.', { area: 'credential', pending: 'Verifying…' });
  $('feishuProbe').onclick = () => run(async () => {
    await call('feishu-verify', { probeDirectChat: true });
  }, 'Test message sent.', { area: 'binding', pending: 'Sending…' });
  $('feishuMenu').onclick = async () => {
    if (busy) return;
    busy = true;
    pendingNotice = { id: 'feishuMenuStatus', key: 'Writing chat menu…' };
    actionStatus(t(pendingNotice.key));
    try {
      const result = await call('feishu-configure-menu');
      const time = new Date(result.configuredAt || Date.now()).toLocaleTimeString();
      setNotice('Chat menu written. Feishu may take a few minutes to refresh it.',
        { area: 'menu', time });
    } catch (error) {
      setNotice(error.message, { error: true, area: 'menu', raw: true });
    } finally {
      busy = false;
      pendingNotice = null;
      if (state) render(state);
      else renderNotice();
    }
  };
  $('feishuDisconnect').onclick = () => run(() => call('feishu-disable'), 'Feishu channel disabled.',
    { area: 'credential', pending: 'Disconnecting…' });
  $('feishuRemove').onclick = () => run(() => call('feishu-remove'), 'Credentials removed.',
    { area: 'remove', pending: 'Removing…' });
  $('feishuEnabled').onchange = () => run(
    () => call($('feishuEnabled').checked ? 'feishu-enable' : 'feishu-disable'),
    $('feishuEnabled').checked ? 'Feishu channel enabled.' : 'Feishu channel disabled.',
    { area: 'toggle', pending: $('feishuEnabled').checked ? 'Connecting…' : 'Disconnecting…' });
  $('feishuGenerateCode').onclick = () => run(async () => {
    const result = await call('feishu-bind-code');
    $('feishuBindCode').textContent = result.code || 'No active code';
  }, 'Binding code generated.', { area: 'binding', pending: 'Generating…' });
  $('feishuSaveDefaults').onclick = () => run(() => call('feishu-set-engine', {
    engine: $('feishuEngine').value, workspaceId: $('feishuWorkspace').value || null,
  }), 'Defaults saved.', { area: 'defaults', pending: 'Saving…' });
  $('feishuUsers').onclick = event => {
    const button = event.target.closest('[data-unbind]');
    if (!button) return;
    run(() => call('feishu-unbind', { openId: button.dataset.unbind }), 'Binding removed.',
      { area: 'binding', pending: 'Removing…' });
  };

  // The settings window opens on General. Do not connect or query the channel
  // until the user actually opens Connections, and do not fetch again after
  // that unless a control changed the state.
  window.feishuChannelUI = {
    refresh,
    render,
    ensure: () => { if (!loaded) void refresh(); },
  };
  // A binding is created from a Feishu direct chat and the channel reconnects on
  // its own, so neither event produces a request from this page. Apply the view
  // the main process pushes instead of waiting for the user to press Verify.
  // Skip while a control is focused so an update cannot overwrite unsaved input.
  const editing = () => {
    const node = document.activeElement;
    return Boolean(node && node !== $('feishuEnabled') && ['INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName));
  };
  api?.onFeishuState?.(next => {
    if (busy || editing()) return;
    render(next);
  });
  // Older hosts do not push. Re-read when this window regains focus so returning
  // from Feishu still shows the new binding.
  window.addEventListener('focus', () => { if (loaded && !busy) void refresh(); });
  window.addEventListener('camellia:language', () => {
    localizedTitle();
    if (state) render(state);
    else { renderNotice(); status(noticeText(notice)); }
  });
})();
