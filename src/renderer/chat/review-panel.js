'use strict';

window.createReviewPanel = ({ context, getEngine, setStatus, onOpen }) => {
  const toggle = document.getElementById('reviewToggle');
  const panel = document.getElementById('reviewPanel');
  const form = document.getElementById('reviewForm');
  const engineSelect = document.getElementById('reviewEngine');
  const modelSelect = document.getElementById('reviewModel');
  const modeSelect = document.getElementById('reviewMode');
  const baseInput = document.getElementById('reviewBase');
  const focusInput = document.getElementById('reviewFocus');
  const agentConsent = document.getElementById('reviewAgentConsent');
  const sameEngineToggle = document.getElementById('reviewSameEngine');
  const includeUntrackedToggle = document.getElementById('reviewIncludeUntracked');
  const defaultEngine = document.getElementById('reviewDefaultEngine');
  const defaultMode = document.getElementById('reviewDefaultMode');
  const defaultAgentConsent = document.getElementById('reviewDefaultAgentConsent');
  const defaultsStatus = document.getElementById('reviewDefaultsStatus');
  const status = document.getElementById('reviewStatus');
  const startButton = document.getElementById('reviewStart');
  const cancelButton = document.getElementById('reviewCancel');
  const closeButton = document.getElementById('reviewClose');
  const main = panel?.closest('.main');
  if (!toggle || !panel || !form || !engineSelect || !modelSelect || !modeSelect || !agentConsent || !sameEngineToggle
      || !includeUntrackedToggle
      || !defaultEngine || !defaultMode || !defaultAgentConsent
      || !status || !startButton) return null;
  const t = value => window.CamelliaI18n?.t(value) || value;
  const shortcutBindings = window.CamelliaShortcuts?.watchBindings(window.dshDesktop);
  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  let options = null;
  let review = null;
  let pollTimer = null;
  let contextTicket = 0;
  let defaults = null;
  let defaultsTicket = 0;
  let savingDefaults = false;

  const panelIsOpen = () => window.CamelliaPanelMotion?.isOpen(panel)
    ?? (!panel.hidden && !panel.classList.contains('is-closing'));
  function setOpen(open) {
    if (open) {
      main?.classList.add('has-review-panel');
      if (window.CamelliaPanelMotion) window.CamelliaPanelMotion.open(panel); else panel.hidden = false;
      onOpen?.();
      window.dispatchEvent(new CustomEvent('camellia:panel-open', { detail: { name: 'review' } }));
    } else {
      main?.classList.remove('has-review-panel');
      if (window.CamelliaPanelMotion) window.CamelliaPanelMotion.close(panel); else panel.hidden = true;
    }
    toggle.setAttribute('aria-expanded', String(open));
    panel.setAttribute('aria-hidden', String(!open));
    panel.inert = !open;
  }

  function stopPolling() { clearInterval(pollTimer); pollTimer = null; }
  function setStatusText(value) { status.textContent = value ? t(value) : ''; }
  let clockTimer = null;
  function stopClock() { clearInterval(clockTimer); clockTimer = null; }
  function duration(ms) {
    const seconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm' + (seconds % 60) + 's';
  }
  function activeReview() { return review && ['running', 'queued'].includes(review.status); }
  function reviewPhase() {
    if (!review) return '';
    return t(review.status === 'queued' ? 'Waiting for the previous review to finish'
      : review.stage === 'reviewing' ? 'Reviewer is inspecting the change' : 'Preparing the reviewer…');
  }
  function progressList() {
    if (!activeReview() || !review.startedAt) return;
    let list = status.parentElement.querySelector('.review-progress');
    if (!list) {
      list = document.createElement('div');
      list.className = 'review-progress';
      const head = document.createElement('div');
      head.className = 'review-progress-head';
      const spinner = document.createElement('span');
      spinner.className = 'review-spinner';
      spinner.setAttribute('aria-hidden', 'true');
      head.append(spinner, element('strong', 'review-phase'), element('span', 'review-elapsed'));
      list.append(head, element('p', 'review-progress-latest'), element('ol', 'review-progress-steps'));
      // The phase uses a polite status role; the clock is aria-hidden so the
      // once-per-second update does not repeat the sentence to screen readers.
      const elapsed = head.querySelector('.review-elapsed');
      elapsed.setAttribute('aria-hidden', 'true');
      head.querySelector('.review-phase').setAttribute('role', 'status');
      status.after(list);
    }
    list.querySelector('.review-phase').textContent = reviewPhase();
    list.querySelector('.review-elapsed').textContent = t('Elapsed {0}').replace('{0}',
      duration(review.elapsedMs ?? (review.startedAt ? Date.now() - review.startedAt : 0)));
    const latest = list.querySelector('.review-progress-latest');
    latest.textContent = review.progressText || '';
    latest.hidden = !review.progressText;
    const trail = list.querySelector('.review-progress-steps');
    const steps = (review.progress || []).slice(-4);
    trail.hidden = !steps.length;
    trail.replaceChildren(...steps.map((step, index) => {
      const row = element('li', (step.label || '') + (step.detail ? ' · ' + step.detail : ''));
      row.dataset.latest = String(index === steps.length - 1);
      return row;
    }));
    startClock();
  }
  function removeProgress() {
    for (const node of status.parentElement.querySelectorAll('.review-progress')) node.remove();
  }
  function startClock() {
    if (clockTimer || !activeReview()) return;
    clockTimer = setInterval(() => {
      const elapsed = status.parentElement.querySelector('.review-elapsed');
      if (!elapsed || !activeReview()) { stopClock(); return; }
      const ms = review.elapsedMs ?? (review.startedAt ? Date.now() - review.startedAt : 0);
      elapsed.textContent = t('Elapsed {0}').replace('{0}', duration(ms));
    }, 1000);
  }
  function clearReport() {
    for (const node of status.parentElement.querySelectorAll('.review-report')) node.remove();
  }
  function removeConsent(id = '') {
    for (const node of document.querySelectorAll('.review-consent-card')) {
      if (!id || node.dataset.consentId === id) node.remove();
    }
  }
  function renderConsent(consent) {
    if (!consent?.id) return;
    removeConsent(consent.id);
    if (consent.status === 'approved' || consent.status === 'dismissed') return;
    const chat = document.getElementById('chat');
    if (!chat) return;
    const card = document.createElement('section');
    card.className = 'review-consent-card';
    card.dataset.consentId = consent.id;
    const title = document.createElement('strong');
    title.textContent = t('Allow this conversation to start a cross-engine review?');
    const detail = document.createElement('p');
    detail.textContent = [consent.reviewerEngine, t(consent.mode === 'adversarial' ? 'Adversarial review' : 'Standard review'),
      t(consent.includeUntracked === false ? 'Tracked changes only' : 'Includes untracked files'),
      consent.focus].filter(Boolean).join(' · ');
    const note = document.createElement('p');
    note.className = 'review-consent-note';
    note.textContent = t('Approving spends reviewer quota. The reviewer runs in an isolated read-only snapshot and cannot change this workspace.');
    const actions = document.createElement('div');
    actions.className = 'review-consent-actions';
    const allow = document.createElement('button');
    allow.type = 'button'; allow.className = 'btn-primary';
    allow.textContent = t('Allow reviews in this conversation');
    const dismiss = document.createElement('button');
    dismiss.type = 'button'; dismiss.className = 'btn-secondary';
    dismiss.textContent = t('Not now');
    allow.onclick = async () => {
      allow.disabled = true; dismiss.disabled = true;
      try {
        const result = await window.dshDesktop.conversationCommand({
          engine: getEngine(), action: 'review-consent-approve',
          payload: { sessionId: context.sessionId, consentId: consent.id },
        });
        if (!result?.ok) throw new Error(result?.error || 'Could not start the review');
        card.remove();
        if (result.review) {
          render(result.review);
          poll();
        }
        setStatusText('Review approved and started.');
      } catch (error) {
        allow.disabled = false; dismiss.disabled = false;
        setStatusText(error.message);
      }
    };
    dismiss.onclick = async () => {
      dismiss.disabled = true;
      try {
        await window.dshDesktop.conversationCommand({
          engine: getEngine(), action: 'review-consent-dismiss',
          payload: { sessionId: context.sessionId, consentId: consent.id },
        });
      } finally { card.remove(); }
    };
    actions.append(allow, dismiss);
    card.append(title, detail, note, actions);
    chat.appendChild(card);
    card.scrollIntoView({ block: 'nearest' });
  }
  function setBusy(busy) {
    startButton.disabled = busy;
    engineSelect.disabled = busy;
    modelSelect.disabled = busy;
    modeSelect.disabled = busy;
    baseInput.disabled = busy;
    focusInput.disabled = busy;
    agentConsent.disabled = busy;
    sameEngineToggle.disabled = busy;
    includeUntrackedToggle.disabled = busy;
  }
  function modelOptions(preferred = '') {
    const value = engineSelect.value;
    const engine = options?.engines?.find(item => item.engine === value);
    modelSelect.replaceChildren();
    for (const model of engine?.models || []) {
      const option = document.createElement('option');
      option.value = model.id;
      option.textContent = model.name || model.id;
      modelSelect.append(option);
    }
    modelSelect.disabled = !engine?.models?.length;
    if (preferred && engine?.models?.some(model => model.id === preferred)) modelSelect.value = preferred;
  }
  function fillOptions(value) {
    options = value;
    engineSelect.replaceChildren();
    for (const item of value.engines || []) {
      const option = document.createElement('option');
      option.value = item.engine;
      option.textContent = item.engine + (item.available ? '' : ' · ' + t('Unavailable'));
      option.disabled = !item.available;
      engineSelect.append(option);
    }
    const preferred = value.settings?.reviewerEngine || value.defaultEngine;
    engineSelect.value = value.engines?.some(item => item.engine === preferred && item.available)
      ? preferred : value.engines?.find(item => item.available)?.engine || '';
    modelOptions(value.settings?.model);
    modeSelect.value = value.settings?.mode === 'adversarial' ? 'adversarial' : 'standard';
    agentConsent.checked = value.settings?.allowAgentReviews === true;
    sameEngineToggle.checked = value.settings?.allowSameEngine === true;
    includeUntrackedToggle.checked = value.settings?.includeUntracked !== false;
  }
  async function savePolicy(patch, { quiet = false } = {}) {
    if (!context.sessionId) return false;
    let saved = false;
    if (!quiet) setBusy(true);
    try {
      const result = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-save-settings',
        payload: { sessionId: context.sessionId, ...patch },
      });
      if (!result?.ok) throw new Error(result?.error || 'Could not save review settings');
      options = { ...options, settings: result.settings };
      saved = true;
      return true;
    } catch (error) {
      setStatusText(error.message);
      if (options?.settings) {
        agentConsent.checked = options.settings.allowAgentReviews === true;
        sameEngineToggle.checked = options.settings.allowSameEngine === true;
        includeUntrackedToggle.checked = options.settings.includeUntracked !== false;
      }
      return false;
    } finally {
      if (!quiet) {
        setBusy(false);
        if (saved && review && ['running', 'queued'].includes(review.status)) render(review);
      }
    }
  }
  function renderDefaults() {
    if (!defaults) return;
    defaultEngine.value = defaults.reviewerEngine || '';
    defaultMode.value = defaults.mode === 'adversarial' ? 'adversarial' : 'standard';
    defaultAgentConsent.checked = defaults.allowAgentReviews === true;
  }
  async function loadDefaults() {
    const ticket = ++defaultsTicket;
    try {
      const value = await window.dshDesktop.workbenchSettings();
      if (ticket !== defaultsTicket) return;
      if (!value?.ok) throw new Error(value?.error || 'Could not load review defaults');
      defaults = value.reviewDefaults || {};
      renderDefaults();
    } catch (error) {
      defaultsStatus.textContent = error.message;
    }
  }
  async function saveDefaults(patch) {
    // Serialize writes so three rapid changes persist instead of the second
    // and third being dropped while the first request is in flight.
    while (savingDefaults) await new Promise(resolve => setTimeout(resolve, 20));
    savingDefaults = true;
    defaultsStatus.textContent = t('Saving…');
    try {
      const value = await window.dshDesktop.workbenchSaveSettings({ reviewDefaults: patch });
      if (!value?.ok) throw new Error(value?.error || 'Could not save review defaults');
      defaults = { ...(defaults || {}), ...patch };
      defaultsStatus.textContent = t('Defaults saved. New conversations use them.');
      return true;
    } catch (error) {
      defaultsStatus.textContent = error.message;
      renderDefaults();
      return false;
    } finally {
      savingDefaults = false;
    }
  }
  function renderReport(report) {
    clearReport();
    if (!report) return;
    const section = document.createElement('section');
    section.className = 'review-report';
    const verdict = document.createElement('span');
    verdict.className = 'review-verdict';
    verdict.textContent = t(report.verdict === 'pass' ? 'Pass'
      : report.verdict === 'changes_requested' ? 'Changes requested' : 'Blocked');
    const summary = document.createElement('div');
    summary.className = 'review-report-summary';
    summary.textContent = report.summary || '';
    section.append(verdict, summary);
    for (const finding of report.findings || []) {
      const row = document.createElement('div');
      row.className = 'review-finding';
      const head = document.createElement('div');
      head.className = 'review-finding-head';
      const severity = document.createElement('span');
      severity.className = 'review-severity';
      severity.textContent = finding.severity || 'info';
      head.append(severity);
      if (finding.file) {
        const location = document.createElement('span');
        location.className = 'review-finding-location';
        location.textContent = finding.file + (finding.line ? ':' + finding.line : '');
        head.append(location);
      }
      row.append(head);
      const evidence = document.createElement('p');
      evidence.textContent = finding.evidence || '';
      const recommendation = document.createElement('p');
      recommendation.className = 'review-finding-recommendation';
      recommendation.textContent = finding.recommendation || '';
      row.append(evidence, recommendation);
      section.append(row);
    }
    status.after(section);
  }
  function render(value) {
    review = value || review;
    if (!review) { setStatusText(''); clearReport(); return; }
    const labels = {
      running: 'Review running…',
      completed: 'Review completed',
      failed: 'Review failed',
      cancelled: 'Review cancelled',
      stale: 'Review is stale',
      invalid: 'Reviewer did not submit a report',
      interrupted: 'Review was interrupted',
    };
    setStatusText(labels[review.status] || review.status || '');
    if (review.error) setStatusText((labels[review.status] || '') + '\n' + review.error);
    renderReport(review.report);
    const active = ['running', 'queued'].includes(review.status);
    progressList();
    if (!active) { stopClock(); removeProgress(); }
    cancelButton.hidden = !active;
    startButton.textContent = t(active ? 'Review running…' : 'Start review');
    startButton.disabled = active;
    if (!active) setBusy(false);
  }
  async function loadOptions() {
    if (!context.sessionId) throw new Error(t('Open a conversation first.'));
    const result = await window.dshDesktop.conversationCommand({
      engine: getEngine(), action: 'review-options', payload: { sessionId: context.sessionId },
    });
    if (!result?.ok) throw new Error(result?.error || 'Could not load review options');
    fillOptions(result);
    if (!result.engines?.some(item => item.available)) {
      throw new Error(t('Install or sign in to a reviewer engine first.'));
    }
    setBusy(false);
  }
  function poll() {
    if (!review?.id) return;
    stopPolling();
    pollTimer = setInterval(async () => {
      try {
        const result = await window.dshDesktop.conversationCommand({
          engine: getEngine(), action: 'review-status', payload: { reviewId: review.id },
        });
        if (!result?.ok) return;
        render(result.review);
        if (!['running', 'queued'].includes(result.review?.status)) stopPolling();
      } catch { /* The next open can retry. */ }
    }, 1000);
  }
  async function open() {
    if (!context.sessionId) { setStatus(t('Open a conversation first.')); return; }
    setOpen(true);
    review = null;
    status.textContent = t('Loading review options…');
    clearReport();
    if (!defaults) void loadDefaults();
    try {
      setBusy(true);
      await loadOptions();
      const listed = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-list', payload: { sessionId: context.sessionId },
      });
      const latest = listed?.reviews?.[0] || null;
      if (latest) {
        render(latest);
        if (['running', 'queued'].includes(latest.status)) poll();
      }
      const pending = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-consent-pending', payload: { sessionId: context.sessionId },
      });
      if (pending?.consent) renderConsent(pending.consent);
      status.textContent = '';
    } catch (error) {
      setBusy(false);
      status.textContent = error.message;
    }
  }
  async function refreshContext() {
    const ticket = ++contextTicket;
    const sessionId = context.sessionId;
    if (!sessionId) return;
    try {
      const result = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-context', payload: { sessionId },
      });
      const pending = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-consent-pending', payload: { sessionId },
      });
      if (ticket !== contextTicket || sessionId !== context.sessionId) return;
      if (pending?.consent) renderConsent(pending.consent); else removeConsent();
      const unavailable = result?.reviewable ? '' : t(result?.reason || 'No reviewable changes');
      toggle.title = unavailable || t('Review this change with another engine');
      toggle.setAttribute('aria-label', unavailable || t('Cross-engine review'));
    } catch { /* Keep the header entry available when context discovery fails. */ }
  }
  async function start(event) {
    event.preventDefault();
    if (!context.sessionId || !engineSelect.value) return;
    setBusy(true);
    setStatusText('Starting review…');
    try {
      const result = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-start', payload: {
          sessionId: context.sessionId, reviewerEngine: engineSelect.value, model: modelSelect.value || undefined,
          mode: modeSelect.value, base: baseInput.value.trim(), focus: focusInput.value,
          allowSameEngine: options?.settings?.allowSameEngine === true,
          includeUntracked: includeUntrackedToggle.checked,
        },
      });
      if (!result?.ok) throw new Error(result?.error || 'Could not start review');
      render(result.review);
      void savePolicy({ reviewerEngine: engineSelect.value, model: modelSelect.value || '',
        mode: modeSelect.value }, { quiet: true });
      poll();
    } catch (error) {
      setBusy(false);
      setStatusText(error.message);
    }
  }
  async function cancel() {
    if (!review?.id) return;
    cancelButton.disabled = true;
    try {
      const result = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-cancel', payload: { reviewId: review.id },
      });
      if (result?.ok) render(result.review);
    } catch (error) { setStatusText(error.message); }
    finally { cancelButton.disabled = false; }
  }
  function reset() {
    stopPolling();
    stopClock();
    review = null;
    removeConsent();
    setOpen(false);
    clearReport();
    removeProgress();
    setStatusText('');
    setBusy(false);
    void refreshContext();
  }
  function receive(value) {
    if (!value || value.parentConversationId !== context.sessionId) return;
    render(value);
    if (panelIsOpen() && ['running', 'queued'].includes(value.status)) poll();
    else stopPolling();
  }
  function receiveConsent(value) {
    if (value) renderConsent(value);
  }

  engineSelect.onchange = () => modelOptions();
  agentConsent.onchange = () => void savePolicy({ allowAgentReviews: agentConsent.checked });
  defaultEngine.onchange = () => void saveDefaults({ reviewerEngine: defaultEngine.value });
  defaultMode.onchange = () => void saveDefaults({ mode: defaultMode.value });
  defaultAgentConsent.onchange = () => void saveDefaults({ allowAgentReviews: defaultAgentConsent.checked });
  sameEngineToggle.onchange = async () => {
    if (await savePolicy({ allowSameEngine: sameEngineToggle.checked })) await loadOptions();
  };
  includeUntrackedToggle.onchange = async () => {
    if (await savePolicy({ includeUntracked: includeUntrackedToggle.checked })) void refreshContext();
  };
  form.onsubmit = start;
  cancelButton.onclick = cancel;
  toggle.onclick = () => panelIsOpen() ? setOpen(false) : void open();
  closeButton.onclick = () => { setOpen(false); toggle.focus(); };
  panel.onkeydown = event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
      toggle.focus();
    }
  };
  window.addEventListener('camellia:panel-open', event => {
    if (event.detail?.name !== 'review' && panelIsOpen()) setOpen(false);
  });
  window.addEventListener('camellia:open-review', () => void open());
  document.addEventListener('keydown', event => {
    if (!shortcutBindings?.matches(event, 'review')) return;
    event.preventDefault();
    void open();
  });
  window.addEventListener('camellia:language', () => { render(review); renderDefaults(); void refreshContext(); });
  void loadDefaults();
  setTimeout(refreshContext, 0);
  return { reset, open, setOpen, isOpen: panelIsOpen, render, receive, receiveConsent, refreshContext };
};
