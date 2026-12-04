'use strict';

// Goal lives inside the composer: a chip marks draft mode or the running goal,
// and the chip's menu carries details and controls. No bar above the input.
function createClaudeGoalUI({ $, context, setSessionId, watchConversation, canChangeContext, openHistorySession, acceptEvents, setStatus, onChange, openActionMenu, closePops }) {
  let goalState = null, draft = false, criterion = '', pending = false, ticker = null, savedPlaceholder = null;
  const input = $('input');
  const shortcutBindings = window.CamelliaShortcuts?.watchBindings(window.dshDesktop);
  const active = () => Boolean(goalState?.phase === 'active' && goalState.armed);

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

  function blockedSummary(reason) {
    const lines = String(reason || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const detail = lines.find(line => /^(?:[-*]|\d+[.)])\s+/.test(line)) || lines[0] || '';
    const text = detail.replace(/^(?:[-*]|\d+[.)])\s+/, '');
    return text.length > 120 ? text.slice(0, 117).trimEnd() + '…' : text;
  }

  function statusText() {
    const phase = phaseOf();
    const blocker = phase === 'blocked'
      ? blockedSummary(String(goalState.blockedReason?.message || goalState.blockedReason?.code || '').trim())
      : '';
    return goalState.verifying && phase === 'active' ? 'Verifying…'
      : goalState.waiting && phase === 'active' ? 'Goal waiting · ' + elapsed()
      : { active: 'Goal · ' + elapsed(), paused: 'Goal paused', blocked: 'Goal blocked' + (blocker ? ' · ' + blocker : ''), complete: goalState.verified ? 'Goal verified' : 'Goal completed' }[phase] || 'Goal';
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
    const toggle = $('goalToggle');
    toggle.hidden = !draft && !goalState;
    toggle.setAttribute('aria-pressed', String(draft || Boolean(goalState)));
    if (goalState) {
      const phase = phaseOf();
      const blockerDetail = phase === 'blocked' ? String(goalState.blockedReason?.message || goalState.blockedReason?.code || '').trim() : '';
      const title = [goalState.objective, blockerDetail].filter(Boolean).join('\n\n');
      row.appendChild(chip(statusText(), { className: phase, title, onClick: (e) => openGoalMenu(e.currentTarget) }));
      row.hidden = false;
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
    const phase = phaseOf();
    const items = [
      { label: goalState.objective, localize: false, disabled: true },
    ];
    if (goalState.criterion) items.push({ label: 'Criterion: ' + goalState.criterion, localize: false, disabled: true });
    if (goalState.storageError) items.push({ label: goalState.storageError, localize: false, disabled: true });
    if (goalState.waiting && phase === 'active') {
      items.push({ label: goalState.waiting.reason, localize: false, disabled: true });
      items.push({ label: window.CamelliaI18n.t('Next check') + ': ' + new Date(goalState.waiting.until).toLocaleString(window.CamelliaI18n.locale), localize: false, disabled: true });
    }
    if (goalState.lastVerify && phase === 'active') items.push({ label: 'Verifier: ' + goalState.lastVerify, localize: false, disabled: true });
    if (phase === 'blocked' && goalState.blockedReason) items.push({ label: goalState.blockedReason.message || goalState.blockedReason.code || '', localize: false, disabled: true });
    if (goalState.verified) items.push({ label: 'Verified: ' + goalState.verified.evidence, localize: false, disabled: true });
    if (active()) items.push({ label: 'Pause goal', run: () => updateGoal(() => chatApi.goalPause({ sessionId: context.sessionId }), 'Goal paused. Stopping the current response…') });
    if (['paused', 'blocked'].includes(phase)) items.push({ label: 'Resume goal', run: resumeGoal });
    if (phase !== 'complete') items.push({ label: 'Mark complete', run: () => updateGoal(() => chatApi.goalComplete({ sessionId: context.sessionId }), 'Goal marked complete.') });
    items.push({ label: 'Remove goal', run: () => updateGoal(() => chatApi.goalClear({ sessionId: context.sessionId }), 'Goal removed. The conversation will continue.') });
    openActionMenu(anchor, items);
  }

  async function resumeGoal() {
    if (pending || !goalState || !canChangeContext()) return;
    if (goalState.sessionId && !await openHistorySession(goalState.sessionId)) return;
    if (!goalState.sessionId) context.workspaceId = goalState.workspaceId || null;
    acceptEvents();
    await updateGoal(() => chatApi.goalResume({ sessionId: context.sessionId }), 'Goal resumed. Continuing automatically…');
  }

  function receiveGoal(goal) {
    goalState = goal;
    render();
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
    receiveGoal(Object.prototype.hasOwnProperty.call(event, 'goal') ? event.goal : event);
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
    reveal: () => { if (goalState) openGoalMenu($('goalToggle')); else setDraft(true); } };
}
