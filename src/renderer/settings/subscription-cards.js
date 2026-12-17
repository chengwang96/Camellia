'use strict';
function confirmSubscriptionAccountRemoval(id, account, engine, isolatedGoogle = false) {
  const dialog = document.getElementById('subscriptionAccountDialog');
  if (dialog.open) return Promise.resolve(false);
  const signingOut = id === 'default', label = signingOut ? 'Sign out' : 'Remove account';
  dialog.querySelector('#subscriptionAccountTitle').textContent = label;
  dialog.querySelector('#subscriptionAccountDescription').textContent = engine === 'antigravity'
    ? signingOut ? isolatedGoogle ? 'Sign out of this isolated Google account?' : 'Sign out of the Google account shared with the official CLI?'
      : 'Remove this isolated Google account and its CLI profile?' : signingOut
      ? 'Sign out of this account?' : 'Remove this account and its local login data?';
  const identity = dialog.querySelector('#subscriptionAccountIdentity');
  identity.textContent = account?.email || account?.label || '';
  identity.hidden = !identity.textContent;
  dialog.querySelector('#confirmSubscriptionAccount').textContent = label;
  dialog.returnValue = '';
  return new Promise(resolve => {
    const finish = confirmed => {
      dialog.removeEventListener('submit', submit);
      dialog.removeEventListener('cancel', cancel);
      dialog.removeEventListener('close', close);
      if (dialog.open) dialog.close(confirmed ? 'confirm' : 'cancel');
      resolve(confirmed);
    };
    // Handle the choice directly: hidden Electron windows can defer close
    // events until their next frame.
    const submit = event => { event.preventDefault(); finish(event.submitter?.value === 'confirm'); };
    const cancel = event => { event.preventDefault(); finish(false); };
    const close = () => { if (!dialog.open) finish(dialog.returnValue === 'confirm'); };
    dialog.addEventListener('submit', submit);
    dialog.addEventListener('cancel', cancel);
    dialog.addEventListener('close', close);
    dialog.showModal();
  });
}

function subscriptionQuotaGroup(window) {
  if (window.quotaGroup) return String(window.quotaGroup);
  const label = String(window.label || ''), separator = label.lastIndexOf(' · ');
  return separator < 0 ? '' : label.slice(0, separator);
}

function subscriptionQuotaPeriod(window) {
  const text = `${window.id || ''} ${window.label || ''}`;
  const duration = Number(window.windowDurationMins);
  if (/\bmonthly\b|\bmonth(?:total|code)\b|\bincluded usage\b|每月|月额度/i.test(text) || Number.isFinite(duration) && duration >= 43200) return 'monthly';
  if (/\bweekly\b|\b7\s*(?:d|days?)\b|每周|周额度/i.test(text) || Number.isFinite(duration) && duration >= 10080 && duration < 43200) return 'weekly';
  if (/\b\d+(?:\.\d+)?\s*-?\s*(?:h|hrs?|hours?)\b|\bfive[- ]?hour\b|小时/i.test(text) || Number.isFinite(duration) && duration > 0 && duration < 10080) return 'hourly';
  return '';
}

function cascadeSubscriptionQuota(windows) {
  const rows = (windows || []).map(window => {
    const remaining = typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent)
      ? Math.max(0, Math.min(100, 100 - window.usedPercent))
      : typeof window.remainingValue === 'number' && Number.isFinite(window.remainingValue) ? Math.max(0, window.remainingValue) : null;
    return { window, group: subscriptionQuotaGroup(window), period: subscriptionQuotaPeriod(window), remaining };
  });
  const exhausted = period => new Set(rows.filter(row => row.period === period && row.remaining === 0).map(row => row.group));
  const monthly = exhausted('monthly'), weekly = exhausted('weekly');
  return rows.map(({ window, group, period }) => {
    const inherited = period === 'hourly' ? monthly.has(group) || weekly.has(group) : period === 'weekly' && monthly.has(group);
    if (!inherited) return window;
    return { ...window, usedPercent: 100,
      ...(typeof window.remainingValue === 'number' && Number.isFinite(window.remainingValue) ? { remainingValue: 0 } : {}) };
  });
}

window.cascadeSubscriptionQuota = cascadeSubscriptionQuota;
window.renderSubscriptionCards = ({
  container, state, busy, engine, manage = true, autoSwitch = true,
  onSelect, onRemove, onLabel, onRefresh, onVerify, onWake, onSignIn, onSignOut,
  signOutBusy = false, onReset
}) => {
  container.setAttribute('role', 'group');
  const t = text => window.CamelliaI18n.t(text);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const paths = {
    switch: '<path d="M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4"/>',
    edit: '<path d="m15 4 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14z"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 14 6M4 12a8 8 0 0 0 14 6"/>',
    verify: '<path d="m12 3 8 4v5c0 5-8 9-8 9s-8-4-8-9V7z"/><path d="m8 12 3 3 5-6"/>',
    wake: '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>',
    remove: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
    logout: '<path d="M9 4H4v16h5m6-13 5 5-5 5m-7-5h12"/>',
    login: '<path d="M15 4h5v16h-5M9 7l5 5-5 5m-6-5h11"/>',
  };
  const icon = name => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name] || paths.refresh}</svg>`;
  const date = value => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString(document.documentElement.lang || undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  const relative = value => {
    const time = value && Date.parse(value);
    if (!Number.isFinite(time)) return '';
    const minutes = Math.round((time - Date.now()) / 60000);
    if (minutes <= 0) return t('now');
    const days = Math.floor(minutes / 1440), hours = Math.floor((minutes % 1440) / 60), rest = minutes % 60;
    return days ? `${days}${t('d')} ${hours}${t('h')}` : hours ? `${hours}${t('h')} ${rest}${t('m')}` : `${rest}${t('m')}`;
  };
  const failureReason = message => {
    const text = String(message || '');
    if (/timeout|timed out|ETIMEDOUT|deadline/i.test(text)) return t('Connection timed out');
    if (/\baccount ineligible\b|\bnot eligible for Antigravity\b/i.test(text)) return t('Not eligible');
    if (/unauthor|\b40[13]\b|sign in|login required/i.test(text)) return t('Sign in again');
    if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|network|socket|proxy/i.test(text)) return t('Network error');
    const line = text.replace(/^(?:[A-Za-z]*Error|error):\s*/i, '').split(/[\n。]/)[0].trim();
    return line ? line.length > 32 ? line.slice(0, 32) + '…' : line : t('Unknown error');
  };
  const level = remaining => remaining < 10 ? 'critical' : remaining < 25 ? 'low' : 'ok';
  const busyFor = id => typeof busy === 'function' ? Boolean(busy(id)) : Boolean(busy);
  const isolatedGoogle = engine === 'antigravity' && manage;
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  const openForm = container.querySelector('.subscription-note:not([hidden])');
  const noteDraft = openForm ? {
    id: openForm.closest('.subscription-card')?.dataset.cardId,
    value: openForm.querySelector('input')?.value || '',
    focused: openForm.contains(document.activeElement),
    start: openForm.querySelector('input')?.selectionStart,
    end: openForm.querySelector('input')?.selectionEnd,
  } : null;

  if (!accounts.length) {
    container.innerHTML = `<p class="hint subscription-empty">${esc(t('No accounts yet.'))}</p>`;
    return;
  }

  const active = accounts.find(account => account.active) || accounts.find(account => account.signedIn) || accounts[0];
  const spares = accounts.filter(account => account !== active);
  const providerContext = engine === 'codex' ? 'ChatGPT · Codex'
    : engine === 'kimi' ? 'Kimi Code'
      : engine === 'grok' ? 'Grok Build' : 'Google · Antigravity';
  const accountHeading = account => account.email || account.label || (account.signedIn && engine === 'antigravity' ? t('Google account') : t('Not signed in'));
  const planLabel = account => account.plan || (engine === 'codex' ? 'ChatGPT' : engine === 'antigravity' ? 'Google' : engine === 'grok' ? 'Grok' : 'Kimi');
  const windowsFor = account => cascadeSubscriptionQuota(account.quotaWindows).map(window => {
    const known = typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent);
    return { window, known, remaining: known ? Math.max(0, Math.min(100, 100 - window.usedPercent)) : null };
  });
  const stateFor = account => account.error ? 'error' : account.loginPending ? 'pending'
    : account.exhausted ? 'exhausted' : account.signedIn ? 'signed-in' : account.stale ? 'stale' : '';
  const stateText = account => account.error ? failureReason(account.error) : t(account.loginPending ? 'Waiting for sign-in'
    : account.signedIn ? account.exhausted ? 'Quota exhausted' : 'Signed in'
      : account.stale ? 'Previous verification expired. Verify again.' : 'Not signed in');
  const resetText = window => {
    if (!window.resetsAt || !date(window.resetsAt)) return { text: t('Reset time unavailable'), title: '' };
    const rel = relative(window.resetsAt);
    return { text: !rel || rel === t('now') ? t('Resets soon') : t('Resets in {0}').replace('{0}', rel), title: t('Resets') + ' ' + date(window.resetsAt) };
  };
  const healthFor = (account, windows) => {
    if (account.error) return { tone: 'error', text: failureReason(account.error), title: account.error };
    if (account.loginPending) return { tone: 'pending', text: t('Waiting for sign-in'), title: '' };
    if (!account.signedIn && account.stale) return { tone: 'pending', text: t('Previous verification expired. Verify again.'), title: '' };
    if (!account.signedIn) return { tone: 'muted', text: t('Not signed in'), title: '' };
    const depleted = windows.find(row => row.known && row.remaining <= 0);
    if (depleted || account.exhausted) return {
      tone: 'warning',
      text: depleted ? t('{0} quota used').replace('{0}', t(depleted.window.label || 'Usage')) : t('Quota exhausted'),
      title: ''
    };
    return null;
  };
  const meterMarkup = row => {
    const label = t(row.window.label || 'Usage');
    const reset = resetText(row.window);
    return `<div class="subscription-meter ${row.known ? level(row.remaining) : 'unknown'}" title="${esc(reset.title)}">
      <div class="subscription-meter-head"><span>${esc(t('{0} remaining').replace('{0}', label))}</span><strong>${row.known ? Math.round(row.remaining) + '%' : '—'}</strong></div>
      ${row.known ? `<progress max="100" value="${row.remaining}" aria-label="${esc(label + ' · ' + t('Remaining quota'))}"></progress>` : ''}
      <small>${esc(reset.text)}</small>
    </div>`;
  };
  const creditsMarkup = account => {
    if (!['codex', 'grok'].includes(engine) || !account.signedIn) return '';
    const balance = account.credits?.unlimited ? t('Unlimited') : Number.isFinite(account.credits?.balance)
      ? new Intl.NumberFormat(document.documentElement.lang || undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(account.credits.balance) : t('Unavailable');
    return `<div class="subscription-credits"><span>${esc(t(engine === 'grok' ? 'Prepaid balance' : 'Credit balance'))}</span><strong>${engine === 'grok' && Number.isFinite(account.credits?.balance) ? '$' : ''}${esc(balance)}</strong></div>`;
  };
  const resetMarkup = (account, compact = false) => {
    if (engine !== 'codex' || typeof onReset !== 'function' || !account.signedIn) return '';
    const count = account.rateLimitResetCredits?.availableCount;
    const countText = Number.isSafeInteger(count) ? ' · ' + count : '';
    const nearestExpiry = count > 0 ? (account.rateLimitResetCredits?.credits || [])
      .filter(credit => credit.status === 'available' && credit.resetType === 'codexRateLimits'
        && (!credit.expiresAt || credit.expiresAt * 1000 > Date.now()))
      .reduce((earliest, credit) => credit.expiresAt && (!earliest || credit.expiresAt < earliest) ? credit.expiresAt : earliest, null) : null;
    const expiryDate = nearestExpiry ? date(nearestExpiry * 1000) : '';
    const expiry = expiryDate ? t('Earliest expiry: {0}').replace('{0}', expiryDate) : '';
    const hint = Number.isSafeInteger(count) ? t('{0} reset credits available').replace('{0}', count) : t('Reset credit information is unavailable.');
    const label = `<span class="subscription-reset-label">${esc(t('Reset credits'))}${countText}</span>`;
    return `<button type="button" class="subscription-reset ${compact ? 'is-compact' : 'is-current'}" data-card-action="reset"
      title="${esc(hint + (expiry ? ' · ' + expiry : ''))}" aria-label="${esc(t('Use an official reset credit'))}"
      ${count === 0 ? 'disabled' : ''}>${icon('refresh')}<span class="subscription-reset-copy">${label}${!compact && expiry
        ? `<small class="subscription-reset-note">${esc(expiry)}</small>` : ''}</span></button>`;
  };
  const stateMarkup = account => `<p class="subscription-state ${stateFor(account)}"><i aria-hidden="true"></i>${esc(stateText(account))}</p>`;
  const noteMarkup = account => typeof onLabel === 'function' && account.label
    ? `<span class="subscription-note-text">${esc(account.label)}</span>` : '';
  const currentBadge = account => account === active
    ? `<span class="subscription-current"><i aria-hidden="true"></i>${esc(t('Current'))}</span>` : '';
  const badges = account => `<span class="subscription-badges">${currentBadge(account)}<span class="subscription-plan">${esc(planLabel(account))}</span></span>`;
  const healthMarkup = (account, windows) => {
    const health = healthFor(account, windows);
    return health ? `<span class="subscription-health ${health.tone}" ${health.title ? `title="${esc(health.title)}"` : ''}>${esc(health.text)}</span>` : '';
  };
  const quotaNote = (account, windows) => {
    const error = String(account.quotaError || '');
    if (!account.signedIn || !error || !windows.length) return '';
    return `<p class="subscription-quota-note" title="${esc(error)}">${esc(t('Quota refresh failed'))} · ${esc(failureReason(error))}</p>`;
  };
  const quotaFailure = account => {
    const error = String(account.quotaError || '');
    if (!account.signedIn || windowsFor(account).length) return '';
    if (!error) return `<p class="hint">${esc(t('Quota information is currently unavailable.'))}</p>`;
    return `<div class="subscription-quota-failure"><p title="${esc(error)}">${esc(t('Quota unavailable'))} · ${esc(failureReason(error))}</p><small>${esc(t('No reading yet; the sign-in itself is fine.'))}</small></div>`;
  };
  const checkedStamp = account => {
    const checked = account.verifiedAt ? date(account.verifiedAt) : '';
    if (!checked) return '';
    const stale = Boolean(account.signedIn && account.quotaError);
    return `${stale ? t('Last good reading') : t('Last checked')} ${checked}`;
  };
  const menuAction = (name, label, { disabled = false, danger = false, hint = label } = {}) =>
    `<button type="button" class="subscription-menu-item${danger ? ' is-danger' : ''}" data-card-action="${name}"
      title="${esc(t(hint))}" aria-label="${esc(t(label))}" ${disabled ? 'disabled' : ''}>${icon(name)}<span>${esc(t(label))}</span></button>`;
  const moreMenu = items => items.length
    ? `<details class="subscription-menu"><summary aria-label="${esc(t('More account actions'))}" title="${esc(t('More account actions'))}"><span aria-hidden="true">···</span></summary><div class="subscription-menu-panel">${items.join('')}</div></details>`
    : '';
  const signInAction = account => typeof onSignIn === 'function' && (!manage || !account.signedIn)
    ? menuAction('login', engine === 'antigravity' ? account.stale || account.error ? 'Sign in again' : 'Sign in with Google' : 'Sign in')
    : '';
  const verifyAction = account => typeof onVerify === 'function'
    ? menuAction('verify', 'Verify sign-in', { disabled: account.installed === false || state?.installed === false, hint: 'Verify sign-in and refresh account models' })
    : '';
  const wakeAction = account => engine === 'codex' || engine === 'kimi'
    ? menuAction('wake', 'Wake account', { disabled: !account.signedIn, hint: 'Send a short hello message once and refresh quota. Uses subscription allowance; does not reset an active window.' })
    : '';
  const logoutAction = account => isolatedGoogle && account.id !== 'default' ? menuAction('remove', 'Remove account', { danger: true })
    : typeof onSignOut === 'function' ? menuAction('logout', 'Sign out', { disabled: signOutBusy, danger: true })
    : manage && typeof onRemove === 'function' ? account.id === 'default'
      ? menuAction('logout', 'Sign out', { disabled: !account.signedIn, danger: true })
      : menuAction('remove', 'Remove account', { danger: true }) : '';
  const editAction = () => typeof onLabel === 'function' ? menuAction('edit', 'Edit note') : '';
  const refreshAction = (account, visible = false) => {
    const disabled = !account.signedIn && !account.stale;
    return visible
      ? `<button type="button" class="subscription-action-quiet" data-card-action="refresh" aria-label="${esc(t('Refresh quota'))}" ${disabled ? 'disabled' : ''}>${esc(t('Refresh'))}</button>`
      : menuAction('refresh', 'Refresh quota', { disabled });
  };
  const switchTarget = spares.find(account => account.signedIn && !account.exhausted && !account.loginPending && !account.error);
  const providerRows = account => windowsFor(account);

  const activeWindows = providerRows(active);
  const activeReset = resetMarkup(active);
  const activeMenu = active.pendingAdd ? [] : [
    editAction(),
    wakeAction(active),
    verifyAction(active),
    signInAction(active),
    logoutAction(active),
  ].filter(Boolean);
  const activeActions = active.pendingAdd ? '' : `<div class="subscription-actions">
    <div class="subscription-actions-tools">${refreshAction(active, true)}</div>
    <div class="subscription-actions-main">
      ${manage && !active.pendingAdd && switchTarget && typeof onSelect === 'function' ? `<button type="button" class="subscription-primary" data-card-action="switch" data-target-id="${esc(switchTarget.id)}">${esc(t('Switch to backup account'))}</button>` : ''}
      ${moreMenu(activeMenu)}
    </div>
  </div>`;
  const activeMarkup = `<article class="subscription-card active" data-subscription-role="current" data-card-id="${esc(active.id)}" aria-label="${esc(accountHeading(active))}">
    <header>
      <div class="subscription-account-primary">
        <strong>${esc(accountHeading(active))}</strong>
        ${badges(active)}
      </div>
      ${healthMarkup(active, activeWindows)}
    </header>
    <div class="subscription-identity-meta">
      <span class="subscription-provider">${esc(providerContext)}</span>
      ${stateMarkup(active)}
      ${noteMarkup(active)}
    </div>
    <div class="subscription-meters">
      ${activeWindows.length ? activeWindows.map(meterMarkup).join('') : quotaFailure(active)}
      ${activeReset}
    </div>
    <div class="subscription-current-footer">
      <div class="subscription-current-meta">
        ${creditsMarkup(active)}
        ${quotaNote(active, activeWindows)}
      </div>
      ${activeActions}
      <form class="subscription-note" hidden><input maxlength="60" data-account-label="${esc(active.id)}" aria-label="${esc(t('Account label'))}" value="${esc(active.label)}"><button type="submit">${esc(t('Save'))}</button><button type="button" data-note-cancel>${esc(t('Cancel'))}</button></form>
    </div>
  </article>`;

  const spareMarkup = account => {
    const windows = providerRows(account);
    const summary = windows.filter(row => row.known).map(row => `${esc(t(row.window.label || 'Usage'))} ${Math.round(row.remaining)}%`).join(' · ');
    const nextReset = windows.filter(row => row.window.resetsAt).sort((a, b) => Date.parse(a.window.resetsAt) - Date.parse(b.window.resetsAt))[0];
    const reset = nextReset ? resetText(nextReset.window).text : '';
    const queueIndex = spares.findIndex(spare => spare === account) + 1;
    const menu = account.pendingAdd ? [] : [
      refreshAction(account),
      editAction(),
      wakeAction(account),
      verifyAction(account),
      signInAction(account),
      logoutAction(account),
    ].filter(Boolean);
    return `<article class="subscription-card" data-subscription-role="spare" data-card-id="${esc(account.id)}" aria-label="${esc(accountHeading(account))}">
      <div class="subscription-compact-main">
        <div class="subscription-compact-identity">
          <div class="subscription-account-primary">
            ${queueIndex ? `<span class="subscription-queue-index" aria-hidden="true">${String(queueIndex).padStart(2, '0')}</span>` : ''}
            <strong>${esc(accountHeading(account))}</strong>${badges(account)}
          </div>
          <div class="subscription-compact-meta">
            ${stateMarkup(account)}
            ${summary ? `<span class="subscription-compact-quota">${summary}</span>` : ''}
            ${reset ? `<span class="subscription-compact-reset">${esc(reset)}</span>` : ''}
            ${noteMarkup(account)}
          </div>
          ${creditsMarkup(account)}
        </div>
        <div class="subscription-compact-tools">
          ${resetMarkup(account, true)}
          ${manage && !account.pendingAdd && typeof onSelect === 'function' ? `<button type="button" class="subscription-secondary" data-card-action="switch">${esc(t('Set as current'))}</button>` : ''}
          ${moreMenu(menu)}
        </div>
      </div>
      <form class="subscription-note" hidden><input maxlength="60" data-account-label="${esc(account.id)}" aria-label="${esc(t('Account label'))}" value="${esc(account.label)}"><button type="submit">${esc(t('Save'))}</button><button type="button" data-note-cancel>${esc(t('Cancel'))}</button></form>
    </article>`;
  };

  const handoff = manage && spares.length ? `<div class="subscription-handoff${autoSwitch ? '' : ' is-off'}">
    <span class="subscription-handoff-state"><i aria-hidden="true"></i>${esc(t(autoSwitch ? 'Automatic switching on' : 'Automatic switching off'))}</span>
    ${autoSwitch ? `<span class="subscription-handoff-copy">${esc(switchTarget ? t('On quota error, use {0}').replace('{0}', accountHeading(switchTarget)) : t('No available backup account'))}</span>` : ''}
  </div>` : '';
  const spareCount = t('{0} available').replace('{0}', spares.length);
  container.innerHTML = `<div class="subscription-overview">
    <section class="subscription-route-section" aria-label="${esc(t('Current account route'))}">
      <div class="subscription-section-head">
        <span class="settings-group-heading"><h2 data-i18n>Current account route</h2></span>
        ${checkedStamp(active) ? `<span class="subscription-checked">${esc(checkedStamp(active))}</span>` : ''}
      </div>
      ${activeMarkup}
      ${handoff}
    </section>
    ${spares.length ? `<section class="subscription-spares" aria-label="${esc(t('Backup accounts'))}">
      <div class="subscription-section-head"><span class="settings-group-heading"><h2 data-i18n>Backup accounts</h2></span><span class="subscription-spare-count">${esc(spareCount)}</span></div>
      <div class="subscription-spare-list">${spares.map(spareMarkup).join('')}</div>
    </section>` : ''}
  </div>`;

  container.querySelectorAll('.subscription-card').forEach(card => {
    const id = card.dataset.cardId, form = card.querySelector('.subscription-note'), input = form?.querySelector('input');
    for (const control of card.querySelectorAll('button, input')) {
      const prioritySignOut = typeof onSignOut === 'function' && control.dataset.cardAction === 'logout';
      control.disabled ||= prioritySignOut ? signOutBusy : busyFor(id) || manage && Boolean(state?.accounts?.some(account => account.loginPending));
    }
    for (const button of card.querySelectorAll('[data-card-action="switch"][data-target-id]')) {
      button.disabled ||= busyFor(button.dataset.targetId) || Boolean(state?.accounts?.some(account => account.loginPending));
    }
    card.querySelectorAll('.subscription-menu').forEach(menu => menu.addEventListener('toggle', () => {
      if (!menu.open) return;
      for (const other of card.querySelectorAll('.subscription-menu')) if (other !== menu) other.open = false;
    }));
    card.querySelectorAll('[data-card-action]').forEach(button => {
      button.onclick = async () => {
        switch (button.dataset.cardAction) {
          case 'switch': return onSelect(button.dataset.targetId || id);
          case 'edit':
            if (!form) return;
            for (const menu of card.querySelectorAll('.subscription-menu')) menu.open = false;
            form.hidden = false; input.focus(); input.select(); return;
          case 'refresh': return onRefresh(id);
          case 'verify': return onVerify(id);
          case 'wake': return onWake(id);
          case 'reset': return onReset(id);
          case 'login': return onSignIn(id);
          case 'logout': case 'remove':
            if (await confirmSubscriptionAccountRemoval(id, state?.accounts?.find(account => account.id === id), engine, isolatedGoogle)) {
              return button.dataset.cardAction === 'logout' && typeof onSignOut === 'function' ? onSignOut(id) : onRemove(id);
            }
        }
      };
    });
    if (form && input) {
      form.onsubmit = event => { event.preventDefault(); form.hidden = true; void onLabel(id, input.value); };
      form.querySelector('[data-note-cancel]').onclick = () => {
        form.hidden = true;
        const edit = card.querySelector('[data-card-action=edit]'), menu = edit?.closest('.subscription-menu');
        if (menu) menu.open = true;
        edit?.focus();
      };
      input.onkeydown = event => {
        if (event.key !== 'Escape') return;
        form.hidden = true;
        const edit = card.querySelector('[data-card-action=edit]'), menu = edit?.closest('.subscription-menu');
        if (menu) menu.open = true;
        edit?.focus();
      };
    }
  });

  if (noteDraft?.id) {
    const card = [...container.querySelectorAll('.subscription-card')].find(value => value.dataset.cardId === noteDraft.id);
    const form = card?.querySelector('.subscription-note'), input = form?.querySelector('input');
    if (form && input) {
      form.hidden = false;
      input.value = noteDraft.value;
      if (noteDraft.focused) {
        input.focus();
        if (Number.isInteger(noteDraft.start) && Number.isInteger(noteDraft.end)) input.setSelectionRange(noteDraft.start, noteDraft.end);
      }
    }
  }
};
