'use strict';

// Goal lives inside the composer: a chip marks draft mode or the running goal,
// and the chip's menu carries details and controls. No bar above the input.
function createClaudeGoalUI({ $, context, setSessionId, watchConversation, canChangeContext, openHistorySession, acceptEvents, setStatus, onChange, openActionMenu, closePops }) {
  let goalState = null, draft = false, criterion = '', pending = false, ticker = null, savedPlaceholder = null;
  const input = $('input');
  const t = value => window.CamelliaI18n.t(value);
  const shortcutBindings = window.CamelliaShortcuts?.watchBindings(window.dshDesktop);
  const active = () => Boolean(goalState?.phase === 'active' && goalState.armed);
  const statusHost = document.getElementById('chat');
  const publicState = { get: () => goalState };
  window.CamelliaGoalState = publicState;

  function verificationText() {
    const verification = goalState?.verification;
    if (!verification) return '';
    return String(verification.detail || verification.reason || '').trim();
  }

  function transcriptStatus() {
    if (!goalState) return null;
    const verification = goalState.verification;
    const phase = phaseOf();
    const seq = verification?.assistantSeq;
    const turn = Number.isSafeInteger(seq)
      ? [...statusHost.querySelectorAll('.turn')].find(node => Number(node.dataset.seq) === seq) : null;
    if (!turn) return null;
    const existing = turn.querySelector('.goal-verification-status');
    if (existing?.dataset.statusKey === verificationKey()) return existing;
    const row = document.createElement('div');
    row.className = 'goal-verification-status';
    row.dataset.statusKey = verificationKey();
    row.dataset.claimId = verification?.claimId || '';
    row.setAttribute('role', 'status');
    const icon = document.createElement('span');
    icon.className = 'goal-verification-icon';
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'goal-verification-label';
    let title = 'Goal';
    let detail = 'Goal';
    if (verification?.status === 'passed') {
      row.dataset.state = 'passed'; title = t('Independent check passed');
      label.textContent = title;
    } else if (verification?.status === 'rejected') {
      row.dataset.state = 'rejected';
      title = t(phase === 'blocked' ? 'Independent check did not pass' : 'Independent check did not pass; fixing the gaps');
      detail = verificationText() || title;
      label.textContent = title;
    } else if (['inconclusive', 'error', 'cancelled'].includes(verification?.status)) {
      row.dataset.state = 'inconclusive';
      title = t(verification.status === 'cancelled' ? 'Verification was cancelled' : 'Verification did not finish');
      detail = verificationText() || title;
      label.textContent = title;
    } else if (verification?.status === 'running' || goalState.verifying) {
      row.dataset.state = 'running'; title = t('Checking the completion claim');
      label.textContent = title;
    } else return null;
    row.title = detail;
    row.append(icon, label);
    if (phase === 'blocked' && ['rejected', 'inconclusive'].includes(row.dataset.state)) {
      const open = document.createElement('button');
      open.type = 'button'; open.className = 'goal-verification-open';
      open.textContent = t('View details');
      open.onclick = () => openGoalMenu(open);
      row.append(open);
    }
    turn.append(row);
    return row;
  }
  function placeGoalStatus(turn) {
    if (!goalState || !turn?.isConnected) return;
    const seq = goalState.verification?.assistantSeq;
    if (Number.isSafeInteger(seq) && Number(turn.dataset.seq) !== seq) return;
    transcriptStatus();
  }

  function verificationKey() {
    const v = goalState?.verification;
    return [goalState?.phase, v?.claimId, v?.status, v?.attempt, v?.assistantSeq, v?.reason, v?.detail].join('\u0000');
  }

  const TARGET_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></svg>';

  function elapsed() {
    if (!goalState) return '';
    const ms = (goalState.elapsedMs || 0) + (active() && Number.isFinite(goalState.activeSince) ? Math.max(0, Date.now() - goalState.activeSince) : 0);
    const seconds = Math.floor(ms / 1000), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
    return [hours ? hours + 'h' : '', minutes || hours ? minutes % 60 + 'm' : '', seconds % 60 + 's'].filter(Boolean).join(' ');
  }

  function chip(label, { className = '', title, onClick, onRemove, ariaLabel }) {
    const el = document.createElement(onRemove ? 'span' : 'button');
    el.className = 'goal-chip ' + className;
    if (title) el.title = title;
    if (ariaLabel) el.setAttribute('aria-label', ariaLabel);
    el.innerHTML = TARGET_SVG + '<span class="goal-chip-text"></span>' + (onRemove ? '<button class="attchip-x" title="Remove">✕</button>' : '');
    el.querySelector('.goal-chip-text').textContent = label;
    el.querySelector('.goal-chip-text').dataset.i18n = '';
    if (onClick) el.addEventListener('click', onClick);
    if (onRemove) el.querySelector('.attchip-x').addEventListener('click', (e) => { e.stopPropagation(); onRemove(); });
    return el;
  }

  function phaseOf() { return goalState?.phase === 'active' && !goalState.armed ? 'paused' : goalState?.phase; }

  const BLOCKED_LABELS = {
    'repeated-errors': 'The engine failed three consecutive times.',
    'model-reported': 'The engine reported a blocker three consecutive times.',
    'verification-failed': 'The completion claim failed verification three consecutive times.',
    'storage-error': 'Camellia could not save the goal state.',
    'workspace-unavailable': 'The workspace is unavailable.',
    'session-unavailable': 'The engine session is unavailable.',
  };

  function blockedReasonCode(state = goalState) {
    return String(state?.blockedReason?.code || '').trim();
  }

  function blockedReasonText(state = goalState) {
    return String(state?.blockedReason?.message || state?.storageError || '').trim();
  }

  function blockedReasonLabel(state = goalState) {
    const code = blockedReasonCode(state);
    return code ? t(BLOCKED_LABELS[code] || 'The goal stopped because the engine reported a blocker.') : '';
  }

  function blockedDiagnostic() {
    const code = blockedReasonCode();
    const label = blockedReasonLabel();
    const reason = blockedReasonText();
    return [label && label !== reason ? label : '', reason, code ? 'Error code: ' + code : '']
      .filter(Boolean).join('\n');
  }

  async function copyBlockedDiagnostic() {
    const text = blockedDiagnostic();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setStatus(t('Copied blocked details'));
    } catch {
      setStatus(t('Could not copy the blocked details'));
    }
  }

  function statusText() {
    const phase = phaseOf();
    return goalState.verifying && phase === 'active' ? 'Verifying…'
      : goalState.waiting && phase === 'active' ? 'Goal waiting · ' + elapsed()
      : { active: 'Goal · ' + elapsed(), paused: 'Goal paused', blocked: 'Goal blocked',
        complete: goalState.verified ? 'Goal verified' : goalState.manualComplete ? 'Manual completion · not independently verified' : 'Goal completed' }[phase] || 'Goal';
  }

  function refreshGoalChip() {
    if (!active()) return;
    const label = $('goalChipRow').querySelector('.goal-chip-text');
    if (!label) return;
    const text = statusText();
    if (label.textContent !== text) label.textContent = text;
  }

  function render() {
    clearInterval(ticker); ticker = null;
    onChange();
    const row = $('goalChipRow');
    row.replaceChildren();
    statusHost.querySelectorAll('.goal-verification-status').forEach(node => node.remove());
    const toggle = $('goalToggle');
    toggle.hidden = !draft && !goalState;
    // Keep the stopped goal reachable from the toolbar without restoring a
    // second live status above the composer.
    toggle.setAttribute('aria-pressed', String(draft || Boolean(goalState)));
    toggle.classList.toggle('has-verification', Boolean(goalState?.verification && ['rejected', 'inconclusive', 'error'].includes(goalState.verification.status)));
    if (goalState) {
      const phase = phaseOf();
      const blockerDetail = phase === 'blocked' ? blockedReasonText() : '';
      const title = [goalState.objective,
        phase === 'blocked' && (blockedReasonLabel() || blockerDetail)
          ? t('Why blocked') + ': ' + [blockedReasonLabel(), blockerDetail].filter(Boolean).join('\n')
          : '',
        phase === 'blocked' && blockedReasonCode() ? t('Error code: {0}').replace('{0}', blockedReasonCode()) : ''
      ].filter(Boolean).join('\n\n');
      transcriptStatus();
      row.hidden = false;
      if (phase !== 'blocked') row.appendChild(chip(statusText(), { className: phase, title, onClick: (e) => openGoalMenu(e.currentTarget) }));
      if (active()) ticker = setInterval(refreshGoalChip, 1000);
    } else if (draft) {
      row.appendChild(chip('Goal', { className: 'draft', title: 'Goal mode', onRemove: () => setDraft(false), ariaLabel: 'Goal mode' }));
      if (criterion) {
        row.appendChild(chip('Criterion: ' + criterion, { className: 'draft', onRemove: () => { criterion = ''; render(); }, ariaLabel: 'Completion criterion' }));
      } else {
        const add = document.createElement('button');
        add.className = 'goal-chip draft';
        add.innerHTML = '<span class="goal-chip-text" data-i18n>+ Criterion</span>';
        add.title = 'Completion criterion';
        add.addEventListener('click', () => { row.replaceChildren(); renderCriterionInput(); });
        row.appendChild(add);
      }
      row.hidden = false;
    } else {
      row.hidden = true;
    }
  }

  function renderCriterionInput() {
    const row = $('goalChipRow');
    row.appendChild(chip('Goal', { className: 'draft', title: 'Goal mode', onRemove: () => setDraft(false), ariaLabel: 'Goal mode' }));
    const field = document.createElement('input');
    field.className = 'goal-criterion-input';
    field.id = 'goalCriterionInput';
    field.placeholder = 'How will completion be verified? (optional)';
    field.setAttribute('aria-label', 'Completion criterion');
    field.dataset.i18nAttrs = 'aria-label placeholder';
    const commit = () => { criterion = field.value.trim(); render(); input.focus(); };
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { criterion = ''; render(); input.focus(); }
    });
    field.addEventListener('blur', commit);
    row.appendChild(field);
    field.focus();
  }

  function setDraft(value, focus = true) {
    draft = value;
    if (draft) {
      if (!savedPlaceholder) savedPlaceholder = input.placeholder;
      input.placeholder = window.goalDraftPlaceholder || 'Describe the goal, and what done looks like';
      if (focus) input.focus();
    } else {
      criterion = '';
      if (savedPlaceholder) { input.placeholder = savedPlaceholder; savedPlaceholder = null; }
    }
    render();
  }

  function openGoalMenu(anchor) {
    transcriptStatus();
    const phase = phaseOf();
    const verification = goalState.verification;
    const isVerificationStop = verification && ['rejected', 'inconclusive', 'error'].includes(verification.status);
    const items = [
      { label: goalState.objective, localize: false, disabled: true },
    ];
    if (goalState.criterion) items.push({ label: 'Criterion: ' + goalState.criterion, localize: false, disabled: true });
    if (goalState.storageError) items.push({ label: goalState.storageError, localize: false, disabled: true });
    if (verification) {
      const attempt = Number.isSafeInteger(verification.attempt) && verification.attempt > 0
        ? ' · ' + t('Attempt {0}').replace('{0}', verification.attempt) : '';
      const status = { passed: 'Independent check passed', rejected: 'Independent check did not pass',
        inconclusive: 'Verification did not finish', error: 'Verification could not run',
        running: 'Checking the completion claim', pending: 'Waiting to check the completion claim' }[verification.status];
      if (status) items.push({ label: t(status) + attempt, localize: false, disabled: true,
        dataset: { goalVerification: verification.status } });
    }
    if (goalState.waiting && phase === 'active') {
      items.push({ label: goalState.waiting.reason, localize: false, disabled: true });
      items.push({ label: window.CamelliaI18n.t('Next check') + ': ' + new Date(goalState.waiting.until).toLocaleString(window.CamelliaI18n.locale), localize: false, disabled: true });
    }
    if (verification?.status === 'rejected' && verification.reason)
      items.push({ label: t('Independent check did not pass'), localize: false, disabled: true, heading: true });
    if (verification?.detail || verification?.reason) {
      items.push({ label: String(verification.detail || verification.reason), localize: false,
        disabled: true, multiline: true, dataset: { goalBlocked: 'reason' } });
    }
    if (phase === 'blocked') {
      const code = blockedReasonCode();
      const label = blockedReasonLabel();
      const reason = blockedReasonText();
      if (!verification?.detail && !verification?.reason)
        items.push({ label: t('Why blocked'), localize: false, disabled: true, heading: true,
        dataset: { goalBlocked: 'heading' } });
      if (!isVerificationStop && (label || reason || code))
        items.push({ label: t('Copy blocked details'), localize: false, run: copyBlockedDiagnostic });
      if (!isVerificationStop && label) items.push({ label, localize: false, disabled: true, multiline: true,
        dataset: { goalBlocked: 'label' } });
      if (!isVerificationStop && reason && reason !== label && reason !== verification?.detail && reason !== verification?.reason)
        items.push({ label: reason, localize: false, disabled: true, multiline: true,
          dataset: { goalBlocked: 'reason' }, title: reason });
      if (!isVerificationStop && code) items.push({ label: t('Error code: {0}').replace('{0}', code), localize: false, disabled: true,
        dataset: { goalBlocked: 'code' } });
    }
    if (goalState.verified) items.push({ label: 'Verified: ' + goalState.verified.evidence, localize: false, disabled: true });
    else if (goalState.manualComplete) items.push({ label: 'Manual completion · not independently verified', localize: true, disabled: true });
    if (active()) items.push({ label: 'Pause goal', run: () => updateGoal(() => chatApi.goalPause({ sessionId: context.sessionId }), 'Goal paused. Stopping the current response…') });
    if (phase === 'blocked' && verification?.status === 'rejected')
      items.push({ label: 'Continue fixing', run: () => resumeGoal(true) });
    if (phase === 'blocked' && ['rejected', 'inconclusive', 'error'].includes(verification?.status))
      items.push({ label: 'Retry verification only', run: retryVerification });
    if (['paused'].includes(phase) || phase === 'blocked') items.push({ label: 'Resume goal', run: resumeGoal });
    if (phase !== 'complete') items.push({ label: 'Mark complete', run: () => updateGoal(() => chatApi.goalComplete({ sessionId: context.sessionId }), 'Goal marked complete without an independent check.') });
    items.push({ label: 'Remove goal', run: () => updateGoal(() => chatApi.goalClear({ sessionId: context.sessionId }), 'Goal removed. The conversation will continue.') });
    openActionMenu(anchor, items);
  }

  async function resumeGoal(carryFindings = false) {
    if (pending || !goalState || !canChangeContext()) return;
    if (goalState.sessionId && !await openHistorySession(goalState.sessionId)) return;
    if (!goalState.sessionId) context.workspaceId = goalState.workspaceId || null;
    acceptEvents();
    await updateGoal(() => chatApi.goalResume({ sessionId: context.sessionId, carryFindings }), 'Goal resumed. Continuing automatically…');
  }

  async function retryVerification() {
    if (pending || !goalState || !canChangeContext()) return;
    await updateGoal(() => chatApi.goalRetryVerification({ sessionId: context.sessionId }), 'Retrying the independent check without rerunning the work.');
  }

  function receiveGoal(goal) {
    goalState = goal;
    window.CamelliaGoalState = publicState;
    workPanelGoal(goal);
    render();
  }

  function workPanelGoal(goal) {
    if (window.CamelliaWorkPanelGoal) window.CamelliaWorkPanelGoal(goal);
  }

  // The chip belongs to the conversation it was loaded for, and this composer is
  // shared across conversations. Clear it the moment the composer is pointed at
  // another conversation, so the previous conversation's blocked/paused state is
  // never shown while the new conversation's goal is still loading.
  function reset() {
    goalState = null;
    draft = false;
    criterion = '';
    pending = false;
    clearInterval(ticker); ticker = null;
    if (savedPlaceholder) { input.placeholder = savedPlaceholder; savedPlaceholder = null; }
    render();
  }

  async function refreshGoal() {
    const sessionId = context.sessionId;
    try {
      const res = await chatApi.goalGet({ sessionId });
      if (sessionId !== context.sessionId) return;
      if (res?.ok) receiveGoal(res.goal);
      else setStatus(res?.error || 'Could not load the goal');
    } catch (error) { setStatus('Could not load the goal: ' + error.message); }
  }

  async function updateGoal(action, message) {
    if (pending) return false;
    pending = true;
    const sessionId = context.sessionId;
    if (!sessionId) watchConversation(true);
    try {
      const res = await action();
      if (!res?.ok) throw new Error(res?.error || 'Could not update the goal');
      if (sessionId !== context.sessionId) return false;
      if (res.sessionId) setSessionId(res.sessionId);
      receiveGoal(res.goal);
      if (message) setStatus(message);
      return true;
    } catch (error) { setStatus(error.message); return false; }
    finally {
      if (!sessionId && sessionId === context.sessionId) watchConversation();
      pending = false;
    }
  }

  // The composer send button starts the goal while draft mode is on.
  async function startFromComposer(objective, initialSettings = {}) {
    if (!canChangeContext()) return false;
    acceptEvents();
    const started = await updateGoal(() => chatApi.goalStart({ ...initialSettings, objective, criterion, sessionId: context.sessionId, workspaceId: context.workspaceId }), 'Goal started. Working until complete or blocked…');
    if (started) setDraft(false, false);
    return started;
  }

  $('goalToggle').addEventListener('click', () => {
    if (goalState) openGoalMenu($('goalToggle'));
    else setDraft(!draft);
  });
  chatApi.onGoal(event => {
    if (event?.sessionId !== context.sessionId) return;
    const next = Object.prototype.hasOwnProperty.call(event, 'goal') ? event.goal : event;
    // A status-only replay must not erase the saved verification record.
    if (next && goalState?.verification && !next.verification && goalState.id === next.id) next.verification = goalState.verification;
    receiveGoal(next);
    if (event.error) setStatus(event.error);
  });

  document.addEventListener('keydown', (event) => {
    if (!shortcutBindings?.matches(event, 'goal')) return;
    event.preventDefault();
    if (goalState) openGoalMenu($('goalToggle'));
    else setDraft(!draft);
  });
  window.addEventListener('beforeunload', () => clearInterval(ticker));
  return { refresh: refreshGoal, reset, isActive: active, waitingId: () => active() && goalState?.waiting ? goalState.id : null, isDraft: () => draft, startFromComposer,
    reveal: () => { if (goalState) openGoalMenu($('goalToggle')); else setDraft(true); }, placeStatus: placeGoalStatus };
}
