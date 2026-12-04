'use strict';

(() => {
  const api = window.dshDesktop;
  const $ = id => document.getElementById(id);
  const t = key => window.CamelliaI18n.t(key);
  const message = (key, values = []) => t(key).replace(/\{(\d+)\}/g, (match, index) => values[index] ?? match);
  const notice = (key, tone = 'good', values = []) => ({ key, tone, values });
  const problem = error => ({ raw: error.message, tone: 'danger' });
  const accountName = user => user.name || t('Feishu account');
  const shortId = (value, prefix) => value.length > prefix + 5 ? value.slice(0, prefix) + '…' + value.slice(-4) : value;

  const credentials = $('feishuCredentials');
  const accounts = $('feishuAccounts');
  const appId = $('feishuAppId');
  const appSecret = $('feishuAppSecret');
  const engine = $('feishuEngine');
  const workspace = $('feishuWorkspace');
  const dialog = $('feishuDialog');
  const notices = new Map();
  let state;
  let stateVersion = 0;
  let refreshRequest;
  let activeCommand;
  let observing = false;
  let loadError;
  let configuredBefore;
  let credentialDraft = false;
  let defaultsDraft;
  let binding;
  let bindingOpen = false;
  let bindingTimer;
  let accountsKey;
  let workspacesKey;
  let dialogAction;

  const users = () => state?.bindings?.users ?? [];
  const isConnected = () => state?.state === 'connected';
  const busy = () => Boolean(activeCommand);
  const connectionIssue = () => Boolean(state?.credentialError || state?.state === 'error' || state?.state === 'degraded');
  const canRetryConnection = () => state?.state === 'degraded' && !state.credentialError;

  function setText(id, text) {
    const node = $(id);
    if (node.textContent !== text) node.textContent = text;
  }

  function showFeedback(id, value) {
    const node = $(id);
    setText(id, value?.raw ?? (value ? message(value.key, value.values) : ''));
    node.dataset.tone = value?.tone ?? '';
  }

  function renderConnection() {
    const configured = state?.configured === true;
    const enabled = state?.enabled === true;
    const issue = connectionIssue();
    let label = 'Loading settings…';
    let tone = '';
    let feedback;
    if (state) {
      if (!configured) {
        label = 'Not yet configured';
        feedback = notice('Enter your app credentials to connect.', '');
      } else if (state.credentialError) {
        label = 'Connection issue';
        tone = 'warn';
      } else if (!enabled) {
        label = 'Feishu turned off';
        feedback = notice(users().length
          ? 'Feishu messages are paused. Credentials and account bindings are kept.'
          : 'Feishu messages are paused. App credentials are kept.', '');
      } else if (isConnected()) {
        label = 'Connected';
        tone = 'good';
      } else if (issue) {
        label = 'Connection issue';
        tone = 'warn';
      } else {
        label = state.state === 'reconnecting' ? 'Reconnecting' : 'Connecting';
        tone = 'pending';
      }
      if (issue) {
        feedback = state.credentialError || state.error
          ? { raw: state.credentialError || state.error, tone: 'warn' }
          : notice('Check your app credentials and reconnect.', 'warn');
      } else if (enabled && state.cardkit?.missing) {
        feedback = notice('Missing Feishu permission {0}. Streaming cards are off and normal cards are used instead. Add it in the Feishu developer console under Permissions, then reconnect.',
          'warn', [state.cardkit.scope || 'cardkit:card:write']);
      }
    } else if (loadError) {
      label = 'Connection issue';
      tone = 'warn';
    }
    setText('feishuStatus', t(label));
    $('feishuStatus').dataset.tone = tone;
    $('feishuEnabled').checked = enabled;
    $('feishuEnabled').disabled = !configured || busy();
    $('feishuVerify').hidden = !isConnected();
    $('feishuVerify').disabled = busy();
    $('feishuRepair').hidden = !issue;
    $('feishuRepair').disabled = busy();
    setText('feishuRepairLabel', t(canRetryConnection() ? 'Retry connection' : 'Check credentials'));
    showFeedback('feishuFeedback', loadError || feedback);
  }

  function renderExpiry() {
    const panel = $('feishuBindingPanel');
    if (panel.hidden || !binding) {
      clearTimeout(bindingTimer);
      bindingTimer = null;
      return;
    }
    const seconds = Math.max(0, Math.ceil((binding.expiresAt - Date.now()) / 1000));
    const remaining = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
    setText('feishuBindCode', seconds ? '/bind ' + binding.code : t('Generate a new binding code'));
    setText('feishuBindExpiry', seconds ? message('Expires in {0}', [remaining]) : t('Binding code expired'));
    $('feishuCopyCode').disabled = !seconds || busy();
    setText('feishuGenerateLabel', seconds ? t('Hide binding code') : t('Generate a new binding code'));
    showFeedback('feishuCodeHint', seconds && notices.get('feishuCodeHint') || notice('The binding code can be used once.', ''));
    clearTimeout(bindingTimer);
    bindingTimer = seconds ? setTimeout(renderExpiry, 1000) : null;
  }

  function dateLabel(date) {
    if (!Number.isFinite(date.getTime())) return '';
    return date.toLocaleDateString(window.CamelliaI18n.locale) + ' ' +
      date.toLocaleTimeString(window.CamelliaI18n.locale, { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function renderAccounts() {
    const list = users();
    const count = list.length;
    const available = isConnected();
    const key = JSON.stringify([window.CamelliaI18n.language, list]);
    if (key !== accountsKey) {
      accountsKey = key;
      $('feishuUsers').replaceChildren(...list.map(user => {
        const row = $('feishuAccountRow').content.cloneNode(true);
        const name = accountName(user);
        row.querySelector('h3').textContent = name;
        const code = row.querySelector('code');
        code.textContent = shortId(user.openId, 7);
        code.title = user.openId;
        const time = row.querySelector('time');
        const boundAt = new Date(user.boundAt);
        time.textContent = dateLabel(boundAt);
        if (time.textContent) time.dateTime = boundAt.toISOString();
        else time.hidden = true;
        const button = row.querySelector('button');
        button.textContent = t('Unbind');
        button.dataset.unbind = user.openId;
        button.setAttribute('aria-label', message('Unbind {0}', [user.name || code.textContent]));
        return row;
      }));
    }
    $('feishuUsers').querySelectorAll('button').forEach(button => { button.disabled = busy(); });
    $('feishuBindingSummary').hidden = !count;
    setText('feishuBindingSummary', message(count === 1 ? '{0} account' : '{0} accounts', [count]));
    $('feishuBindingEmpty').hidden = Boolean(count);
    setText('feishuBindingEmpty', t(available ? 'Bind an account to use Camellia in the bot’s direct chat.' : 'Connect Feishu to bind an account in the bot’s direct chat.'));
    const bindingButton = $('feishuGenerateCode');
    const panelVisible = Boolean(available && bindingOpen && binding);
    bindingButton.hidden = !available;
    bindingButton.disabled = busy();
    bindingButton.classList.toggle('primary', !count);
    bindingButton.setAttribute('aria-expanded', String(panelVisible));
    setText('feishuGenerateLabel', t('Add binding'));
    $('feishuBindingPanel').hidden = !panelVisible;
    renderExpiry();
    $('feishuProbeRow').hidden = !count;
    $('feishuProbe').disabled = !available || busy();
    $('feishuMenu').disabled = !available || !count || busy();
    setText('feishuMenuDescription', t(available && count
      ? 'Show common commands in the bot’s direct chat' : 'Connect and bind an account to install'));
  }

  function savedDefaults() {
    return { engine: state?.preferences?.engine || 'dsh', workspaceId: state?.preferences?.workspaceId || null };
  }

  function renderDefaults() {
    const saved = savedDefaults();
    const selected = defaultsDraft || saved;
    const workspaces = state?.workspaces || [];
    const missing = [saved.workspaceId, selected.workspaceId].filter(id => id && !workspaces.some(item => item.id === id));
    const key = JSON.stringify([window.CamelliaI18n.language, workspaces, missing]);
    if (key !== workspacesKey) {
      workspacesKey = key;
      workspace.replaceChildren(new Option(t('Independent conversation'), ''),
        ...workspaces.map(item => new Option(item.name, item.id)),
        ...[...new Set(missing)].map(id => new Option(t('Unavailable workspace'), id)));
    }
    engine.value = selected.engine;
    workspace.value = selected.workspaceId || '';
    const engineName = [...engine.options].find(option => option.value === saved.engine)?.textContent || saved.engine;
    const workspaceName = [...workspace.options].find(option => option.value === (saved.workspaceId || ''))?.textContent;
    setText('feishuDefaultsSummary', [engineName, workspaceName].filter(Boolean).join(' · '));
    engine.disabled = workspace.disabled = !state || busy();
    $('feishuRetryDefaults').hidden = !defaultsDraft || notices.get('feishuDefaultsStatus')?.tone !== 'danger';
    $('feishuRetryDefaults').disabled = busy();
    showFeedback('feishuDefaultsStatus', notices.get('feishuDefaultsStatus') || notice('Only applies to new Feishu conversations.', ''));
  }

  function renderCredentials() {
    const configured = state?.configured === true;
    if (state && configured !== configuredBefore) {
      if (!configured) {
        accounts.before(credentials);
        credentials.open = true;
      } else if (configuredBefore === false) {
        $('feishuSections').append(credentials);
      }
      configuredBefore = configured;
    }
    if (!credentialDraft) appId.value = state?.appId || '';
    appSecret.placeholder = t(configured ? 'Saved. Enter a new secret to replace it.' : 'Enter App Secret');
    const summary = $('feishuCredentialSummary');
    if (configured) {
      const code = document.createElement('code');
      code.textContent = shortId(state.appId || '', 8);
      code.title = state.appId || '';
      summary.replaceChildren(...(code.textContent ? [t('App ID') + ' ', code, ' · '] : []),
        t(state.credentialError ? 'Credential error' : 'Saved and encrypted'));
    } else {
      summary.textContent = t('Get your App ID and App Secret from the Feishu developer console');
    }
    setText('feishuSave', t(!configured ? 'Save and connect' : state.enabled ? 'Save and reconnect' : 'Save credentials'));
    $('feishuSave').disabled = !state || busy();
    $('feishuRemove').hidden = !configured;
    $('feishuRemove').disabled = busy();
  }

  function render() {
    renderConnection();
    renderAccounts();
    renderDefaults();
    renderCredentials();
    for (const id of ['feishuToggleStatus', 'feishuBindingStatus', 'feishuMenuStatus', 'feishuCredentialStatus']) {
      showFeedback(id, notices.get(id));
    }
  }

  function applyState(next) {
    state = next;
    stateVersion += 1;
    loadError = null;
    // The backend consumes a bind code after a successful bind and can replace it from another window.
    if (binding && Object.hasOwn(next.bindings || {}, 'bindCode') && next.bindings.bindCode?.expiresAt !== binding.expiresAt
        && binding.expiresAt > Date.now()) {
      binding = null;
      bindingOpen = false;
      notices.delete('feishuBindingStatus');
    }
    render();
  }

  async function call(action, payload) {
    if (!api?.remoteControl) throw new Error('Settings API is unavailable');
    const response = await api.remoteControl('feishu-' + action, payload);
    if (!response.ok) throw new Error(response.error);
    return response.result;
  }

  function refresh() {
    observing = true;
    if (refreshRequest) return refreshRequest;
    const version = stateVersion;
    refreshRequest = call('state').then(next => {
      if (!busy() && stateVersion === version) applyState(next);
    }).catch(error => {
      if (!busy() && stateVersion === version) {
        loadError = problem(error);
        renderConnection();
      }
    }).finally(() => { refreshRequest = null; });
    return refreshRequest;
  }

  function run(id, pending, work) {
    if (busy()) return;
    notices.set(id, notice(pending, ''));
    activeCommand = Promise.resolve().then(work).then(result => {
      if (result) notices.set(id, typeof result === 'string' ? notice(result) : result);
      else notices.delete(id);
    }).catch(error => {
      notices.set(id, problem(error));
    }).finally(() => {
      activeCommand = null;
      render();
    });
    render();
    return activeCommand;
  }

  $('feishuEnabled').onchange = event => {
    const enable = event.target.checked;
    notices.delete('feishuBindingStatus');
    notices.delete('feishuMenuStatus');
    void run('feishuToggleStatus', enable ? 'Connecting…' : 'Disconnecting…', async () => {
      applyState(await call(enable ? 'enable' : 'disable'));
    });
  };
  $('feishuVerify').onclick = () => run('feishuToggleStatus', 'Verifying…', async () => {
    await call('verify');
    return 'Bot connection verified.';
  });
  $('feishuRepair').onclick = () => {
    if (canRetryConnection()) return run('feishuToggleStatus', 'Connecting…', async () => {
      applyState(await call('enable'));
    });
    credentials.open = true;
    credentials.scrollIntoView({ block: 'nearest' });
    (appId.value ? appSecret : appId).focus({ preventScroll: true });
  };

  $('feishuGenerateCode').onclick = () => {
    if (binding?.expiresAt > Date.now()) {
      bindingOpen = !bindingOpen;
      renderAccounts();
      return;
    }
    void run('feishuBindingStatus', 'Generating…', async () => {
      const next = await call('bind-code');
      binding = { code: next.code, expiresAt: next.expiresAt };
      bindingOpen = true;
      notices.delete('feishuCodeHint');
      applyState(next);
    });
  };
  $('feishuCopyCode').onclick = async () => {
    if (!binding || binding.expiresAt <= Date.now()) return;
    const code = $('feishuBindCode');
    let copied = false;
    try {
      await navigator.clipboard.writeText(code.textContent);
      copied = true;
    } catch {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(code);
      selection.removeAllRanges();
      selection.addRange(range);
      try { copied = document.execCommand('copy'); } catch {}
      if (copied) selection.removeAllRanges();
    }
    notices.set('feishuCodeHint', notice(copied ? 'Command copied.' : 'Command selected. Copy it manually.', copied ? 'good' : ''));
    renderExpiry();
  };
  $('feishuProbe').onclick = () => run('feishuBindingStatus', 'Sending…', async () => {
    await call('verify', { probeDirectChat: true });
    return 'Test message sent.';
  });

  function renderDialog() {
    const action = dialogAction;
    if (!action) return;
    setText('feishuDialogTitle', t(action.title));
    setText('feishuDialogCopy', message(action.copy, action.values));
    const confirm = $('feishuDialogConfirm');
    confirm.textContent = t(action.label);
    confirm.classList.toggle('danger', action.danger === true);
    $('feishuMenuTargetField').hidden = !action.targets;
    if (action.targets) {
      const select = $('feishuMenuTarget');
      const choice = select.value;
      select.replaceChildren(...action.targets.map(user =>
        new Option(accountName(user) + ' · ' + shortId(user.openId, 7), user.openId)));
      if (action.targets.some(user => user.openId === choice)) select.value = choice;
    }
  }

  function confirm(action) {
    dialogAction = action;
    dialog.returnValue = '';
    renderDialog();
    dialog.showModal();
  }

  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'confirm') dialogAction?.perform();
    dialogAction = null;
  });

  $('feishuUsers').onclick = event => {
    const id = event.target.closest('[data-unbind]')?.dataset.unbind;
    const user = users().find(item => item.openId === id);
    if (!user) return;
    confirm({
      title: 'Unbind Feishu account',
      copy: '{0} ({1}) will lose access to Camellia from Feishu.',
      values: [accountName(user), shortId(user.openId, 7)],
      label: 'Unbind', danger: true,
      perform: () => run('feishuBindingStatus', 'Unbinding…', async () => {
        applyState(await call('unbind', { openId: user.openId }));
        return 'Binding removed.';
      })
    });
  };

  function installMenu(openId) {
    return run('feishuMenuStatus', 'Writing chat menu…', async () => {
      await call('configure-menu', { openId });
      return 'Chat menu written. Feishu may take a few minutes to refresh it.';
    });
  }

  $('feishuMenu').onclick = () => {
    const targets = users();
    if (targets.length === 1) return installMenu(targets[0].openId);
    if (targets.length > 1) confirm({
      title: 'Install chat menu',
      copy: 'Choose the Feishu account to install the chat menu for.',
      label: 'Install menu', targets,
      perform: () => installMenu($('feishuMenuTarget').value)
    });
  };

  function saveDefaults() {
    if (!defaultsDraft) return;
    void run('feishuDefaultsStatus', 'Saving…', async () => {
      applyState(await call('set-engine', defaultsDraft));
      defaultsDraft = null;
      return 'Defaults saved. Only applies to new Feishu conversations.';
    });
  }

  engine.onchange = workspace.onchange = () => {
    defaultsDraft = { engine: engine.value, workspaceId: workspace.value || null };
    saveDefaults();
  };
  $('feishuRetryDefaults').onclick = saveDefaults;

  appId.oninput = appSecret.oninput = () => { credentialDraft = true; };
  $('feishuCredentialForm').onsubmit = event => {
    event.preventDefault();
    const shouldConnect = !state?.configured || state.enabled;
    void run('feishuCredentialStatus', 'Saving…', async () => {
      const next = await call('save', { appId: appId.value, appSecret: appSecret.value });
      credentialDraft = false;
      appSecret.value = '';
      applyState(next);
      if (shouldConnect) applyState(await call('enable'));
      if (connectionIssue()) return;
      credentials.open = false;
      // Render the enabled controls before the queued focus move.
      activeCommand?.then(() => (shouldConnect ? $('feishuEnabled') : credentials.querySelector('summary')).focus());
      return shouldConnect ? undefined : 'Credentials saved.';
    });
  };
  $('feishuRemove').onclick = () => confirm({
    title: 'Remove Feishu credentials',
    copy: 'Feishu will disconnect and turn off. Account bindings are kept. Enter app credentials to connect again.',
    label: 'Remove credentials', danger: true,
    perform: () => run('feishuCredentialStatus', 'Removing…', async () => {
      const next = await call('remove');
      credentialDraft = false;
      appSecret.value = '';
      binding = null;
      bindingOpen = false;
      notices.clear();
      applyState(next);
      appId.focus();
      return 'Credentials removed.';
    })
  });

  window.feishuChannelUI = {
    refresh,
    ensure: () => { if (!state) void refresh(); },
    flush: () => activeCommand
  };
  api?.onFeishuState?.(next => { if (observing) applyState(next); });
  window.addEventListener('focus', () => { if (observing && !busy()) void refresh(); });
  window.addEventListener('camellia:language', () => { render(); renderDialog(); });
  render();
})();
