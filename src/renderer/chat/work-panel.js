'use strict';
window.createWorkPanel = ({ context, setStatus, openFilePreview, shouldFollow, gitPanel, getEngine, onComputerUseSync, onProjectPreview, getGoal }) => {
  const panel = document.getElementById('workPanel'), body = document.getElementById('workPanelBody');
  const footer = document.getElementById('workPanelFooter'), count = document.getElementById('workPanelCount');
  const toggle = document.getElementById('workPanelToggle'), badge = document.getElementById('workPanelBadge');
  const main = panel.closest('.main');
  const t = value => window.CamelliaI18n.t(value);
  let tasks = [], selected = null, epoch = 0, fileTicket = 0, busy = false, reviews = [];
  let computerUse = null, computerHistory = null;
  let goal = null;
  let computerUseProfile = null, computerUseLoginPoll = null;
  let computerUseGeneration = 0, computerUseStateVersion = 0, computerUseSyncTicket = 0;
  let computerPreviewDialog = null, computerPreviewRestoreFocus = true;
  let busyTicket = 0;
  const busyTickets = new Set();
  let pendingTasks = null, updateTimer = null;
  const renderedCards = new Map(), childFileRequests = new Map();
  const files = window.CamelliaArtifacts.artifactStore();
  const drafts = new Map(), expanded = new Map(), detailExpanded = new Map(), scrollPositions = new Map();
  let renderedView = null, renderedKey = null, footerKey = null;
  const header = toggle.closest('.main-header');
  if (header) {
    const place = () => main?.style.setProperty('--work-panel-top', header.offsetHeight + 8 + 'px');
    new ResizeObserver(place).observe(header); place();
  }
  const taskKey = task => task.engine + ':' + task.id;
  const orderedTasks = items => [...items.filter(task => task.status !== 'completed'), ...items.filter(task => task.status === 'completed')];
  const taskPreview = task => task.status === 'completed' ? task.result || task.progress || task.goal : task.progress || task.goal;
  const fileKey = file => window.CamelliaArtifacts.artifactPath(file.canonicalPath || file.path, window.dshDesktop.platform);
  const addFile = (file, origin) => files.set({ ...file, origin }, window.dshDesktop.platform);
  const el = (tag, cls, text) => { const node = document.createElement(tag); node.className = cls; if (text != null) node.textContent = text; return node; };
  function button(text, run, cls = 'work-action') { const node = el('button', cls, t(text)); node.type = 'button'; node.onclick = run; node.dataset.workFocus = text; return node; }
  // A screenshot is evidence, not a decoration. The work-panel thumbnail is
  // too small to read, so open the full image in a dedicated layer instead.
  function closeComputerUsePreview(restoreFocus = true) {
    const dialog = computerPreviewDialog;
    if (!dialog) return;
    computerPreviewRestoreFocus = restoreFocus;
    computerPreviewDialog = null;
    if (dialog.open) dialog.close();
    else { dialog.remove(); computerPreviewRestoreFocus = true; }
  }
  function openComputerUsePreview(source, trigger = null) {
    if (computerPreviewDialog) closeComputerUsePreview(false);
    const dialog = document.createElement('dialog');
    dialog.className = 'computer-use-preview-dialog';
    dialog.setAttribute('aria-modal', 'true');
    const header = el('header', 'computer-use-preview-head');
    const title = el('strong', '', t('Latest computer-use preview'));
    title.id = 'computerUsePreviewTitle';
    header.append(title);
    dialog.setAttribute('aria-labelledby', title.id);
    const close = el('button', 'computer-use-preview-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('Close preview'));
    close.dataset.i18nAttrs = 'aria-label';
    header.append(close);
    const stage = el('div', 'computer-use-preview-stage');
    const image = el('img', 'computer-use-preview-full');
    image.src = source;
    image.alt = t('Latest computer-use preview');
    stage.append(image);
    dialog.append(header, stage);
    const dismiss = () => dialog.close();
    close.onclick = dismiss;
    dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return;
      const focusable = [...dialog.querySelectorAll('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter(node => node.getClientRects().length);
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    dialog.addEventListener('close', () => {
      if (computerPreviewDialog === dialog) computerPreviewDialog = null;
      dialog.remove();
      const restore = computerPreviewRestoreFocus;
      computerPreviewRestoreFocus = true;
      if (!restore) return;
      const fallback = body.querySelector('.work-computer-use-preview-open');
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      else if (fallback?.isConnected) fallback.focus({ preventScroll: true });
      else toggle.focus({ preventScroll: true });
    }, { once: true });
    document.body.append(dialog);
    computerPreviewDialog = dialog;
    computerPreviewRestoreFocus = true;
    dialog.showModal();
    close.focus({ preventScroll: true });
  }
  function setError(message) { setStatus(message || ''); }
  const engineName = engine => ({ codex: 'Codex', claude: 'Claude', kimi: 'Kimi', grok: 'Grok', antigravity: 'Antigravity', dsh: 'DSH' })[engine] || engine || '';
  const state = task => ['ready', 'starting', 'running', 'waiting', 'completed', 'failed', 'stopped', 'unavailable'].includes(task.status) ? task.status : 'unavailable';
  function stateBadge(task) { return el('span', 'work-state work-' + state(task), t(state(task))); }
  function taskDuration(task) {
    const started = Number(task.createdAt);
    const finished = ['completed', 'failed', 'stopped'].includes(task.status);
    const ended = finished ? Number(task.updatedAt) : Date.now();
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return '';
    const seconds = Math.max(0, Math.round((ended - started) / 1000));
    if (seconds < 60) return seconds + 's';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + 'm';
    const hours = Math.floor(minutes / 60);
    return hours + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '');
  }
  function taskStatusLabel(task) {
    const status = state(task);
    const duration = taskDuration(task);
    if (!duration) return t(status);
    return t(status) + ' · ' + duration;
  }
  function disclosure(label, key, open = true) {
    const node = el('details', 'work-group'); node.dataset.workDisclosure = key; node.open = detailExpanded.get(key) ?? open;
    const summary = el('summary', '', t(label)); summary.dataset.workFocus = 'section:' + key; node.append(summary);
    summary.onclick = event => {
      event.preventDefault(); node.open = !node.open; detailExpanded.set(key, node.open);
    };
    node.ontoggle = () => { if (node.isConnected) detailExpanded.set(key, node.open); };
    return node;
  }
  function commandButton(text, run, cls) {
    const node = button(text, run, cls); node.dataset.workCommand = 'true'; node.disabled = busy; return node;
  }
  function setCommandDisabled(node, disabled) {
    if (!node) return;
    node.dataset.workDisabled = disabled ? 'true' : '';
    node.disabled = Boolean(disabled || busy);
  }
  function setBusy(value) {
    busy = value;
    panel.querySelectorAll('[data-work-command]').forEach(node => {
      node.disabled = value || node.dataset.workDisabled === 'true';
    });
  }
  function beginBusy() {
    const ticket = ++busyTicket;
    busyTickets.add(ticket);
    setBusy(true);
    return ticket;
  }
  function endBusy(ticket) {
    busyTickets.delete(ticket);
    if (!busyTickets.size) setBusy(false);
  }
  const panelControls = window.CamelliaPanelMotion.create({
    name: 'work', panel, toggle, closeButton: document.getElementById('workPanelClose'),
    onOpen() {
      void gitPanel?.refresh();
      void loadReviews();
      void refreshComputerUseProfile();
      flushUpdate();
      render();
      void syncComputerUseState(context.sessionId);
    },
  });
  const panelIsOpen = panelControls.isOpen, setOpen = panelControls.setOpen;
  body.addEventListener('focusout', event => { if (['INPUT', 'TEXTAREA'].includes(event.target.tagName)) requestAnimationFrame(render); });
  function section(label, value) {
    if (!value) return;
    const node = el('section', 'work-detail-section'); node.append(el('h3', '', t(label)), el('p', '', value)); body.append(node); return node;
  }
  function goalSection() {
    if (!goal?.id) return null;
    const verification = goal.verification;
    const blocked = goal.blockedReason;
    if (!verification && !blocked && goal.phase !== 'active') return null;
    const group = disclosure('Goal verification', 'goal-verification', true);
    const summary = group.querySelector('summary');
    const status = verification?.status === 'passed' ? 'Verified'
      : verification?.status === 'rejected' ? 'Not passed'
        : verification?.status === 'inconclusive' ? 'No verdict'
          : verification?.status === 'running' ? 'Checking' : blocked ? 'Stopped' : 'Active';
    summary.append(el('span', 'work-section-count', t(status)));
    group.append(el('p', 'work-goal-objective', goal.objective || ''));
    if (goal.criterion) group.append(el('p', 'work-goal-meta', t('Completion criterion') + ': ' + goal.criterion));
    if (verification?.attempt) group.append(el('p', 'work-goal-meta',
      t('Verification attempt {0}').replace('{0}', String(verification.attempt))));
    if (blocked?.message) group.append(el('p', 'work-goal-reason', blocked.message));
    if (verification?.reason && verification.reason !== blocked?.message) group.append(el('p', 'work-goal-reason', verification.reason));
    const full = verification?.detail || blocked?.message || '';
    if (full) {
      const details = disclosure('Full check details', 'goal-verification-details', false);
      details.append(el('pre', 'work-context-json', full));
      group.append(details);
    }
    if (verification?.status === 'rejected' || verification?.status === 'inconclusive' || verification?.status === 'error') {
      const retry = commandButton('Retry verification only', () => void retryVerification(), 'work-action');
      group.append(retry);
    }
    if (blocked && verification?.status === 'rejected') {
      const continueWork = commandButton('Continue fixing', () => void resumeGoal(true), 'work-action work-primary');
      group.append(continueWork);
    }
    return group;
  }
  async function retryVerification() {
    if (!context.sessionId || busy) return false;
    const ticket = beginBusy();
    try {
      const result = await window.dshDesktop.conversationCommand({ engine: getEngine?.() || '', action: 'goal-retry-verification',
        payload: { sessionId: context.sessionId } });
      if (!result?.ok) throw new Error(result?.error || t('Could not retry verification'));
      goal = result.goal || goal;
      render();
      setStatus(t('Retrying the independent check without rerunning the work.'));
      return true;
    } catch (error) {
      setError(error.message); return false;
    } finally { endBusy(ticket); }
  }
  async function resumeGoal(carryFindings = false) {
    if (!context.sessionId || busy) return false;
    const ticket = beginBusy();
    try {
      const result = await window.dshDesktop.conversationCommand({ engine: getEngine?.() || '', action: 'goal-resume',
        payload: { sessionId: context.sessionId, carryFindings } });
      if (!result?.ok) throw new Error(result?.error || t('Could not resume the goal'));
      goal = result.goal || goal;
      render();
      setStatus(t('Goal resumed. Continuing automatically…'));
      return true;
    } catch (error) {
      setError(error.message); return false;
    } finally { endBusy(ticket); }
  }
  async function loadReviews() {
    if (!context.sessionId || !getEngine) return;
    try {
      const result = await window.dshDesktop.conversationCommand({
        engine: getEngine(), action: 'review-list', payload: { sessionId: context.sessionId },
      });
      if (!result?.ok) return;
      reviews = result.reviews || [];
      render();
    } catch { /* Review history must not break the work panel. */ }
  }
  function reviewSection() {
    if (!reviews.length) return null;
    const group = el('details', 'work-group');
    group.open = true;
    const summary = el('summary', '', t('Cross-engine reviews'));
    summary.append(el('span', 'work-section-count', String(reviews.length)));
    group.append(summary);
    for (const review of reviews) {
      const row = el('div', 'work-review-row');
      const head = el('div', 'work-review-head');
      head.append(el('strong', '', t(review.mode === 'adversarial' ? 'Adversarial review' : 'Standard review')),
        el('span', 'work-state work-' + (review.status || 'unavailable'),
          t(review.status === 'completed' ? 'Completed'
            : review.status === 'running' ? 'Running'
              : review.status === 'cancelled' ? 'Cancelled'
                : review.status === 'stale' ? 'Review is stale'
                  : review.status === 'interrupted' ? 'Review was interrupted'
                    : review.status === 'failed' ? 'Failed' : review.status || '')));
      row.append(head, el('span', 'work-review-meta', review.reviewerEngine || ''));
      if (['running', 'queued'].includes(review.status)) {
        const progress = el('p', 'work-review-progress',
          review.progressText || t(review.stage === 'reviewing' ? 'Reviewer is inspecting the change' : 'Preparing the reviewer…'));
        row.append(progress);
      }
      if (review.report?.summary) row.append(el('p', 'work-review-summary', review.report.summary));
      if (review.error) row.append(el('p', 'work-review-error', review.error));
      for (const finding of (review.report?.findings || []).slice(0, 6)) {
        row.append(el('p', 'work-review-finding', '[' + (finding.severity || 'info') + '] '
          + (finding.file || '') + (finding.line ? ':' + finding.line : '') + ' · ' + (finding.evidence || '')));
      }
      if ((review.report?.findings?.length || 0) > 6) row.append(el('small', 'work-review-findings',
        String(review.report.findings.length) + ' ' + t('findings')));
      const open = button('Open review', () => window.dispatchEvent(new CustomEvent('camellia:open-review')));
      open.dataset.workCommand = 'true';
      row.append(open);
      group.append(row);
    }
    return group;
  }
  async function command(task, operation, extra = {}) {
    if (busy) return false;
    const ticket = beginBusy();
    const sessionId = context.sessionId, generation = epoch;
    try {
      const result = await window.dshDesktop.conversationCommand({ engine: task.engine, action: 'subagent-command',
        payload: { sessionId, engine: task.engine, taskId: task.id, operation, expectedTurnId: task.turnId, ...extra } });
      if (epoch !== generation || context.sessionId !== sessionId) return false;
      if (!result.ok) throw new Error(result.error);
      return true;
    } catch (error) {
      if (epoch === generation && context.sessionId === sessionId) setStatus(error.message);
      return false;
    } finally { endBusy(ticket); }
  }
  function approvalForm(task, request) {
    const form = el('form', 'work-approval'); form.append(el('h3', '', request.toolName), el('pre', '', request.details));
    const inputs = new Map();
    for (const question of request.questions || []) {
      const label = el('label', '', question.question), input = el('input', ''); input.type = question.isSecret ? 'password' : 'text'; input.required = true;
      const key = taskKey(task) + ':approval:' + request.requestId + ':' + question.id;
      input.value = drafts.get(key) || ''; input.oninput = () => drafts.set(key, input.value);
      input.placeholder = (question.options || []).map(option => option.label).join(' / '); label.append(input); form.append(label); inputs.set(question.id, { input, question });
    }
    if (!request.responseSupported) form.append(el('p', '', t('Handle this request on the computer (questions or oversized details).')));
    else {
      const actions = el('div', 'work-form-actions');
      const deny = commandButton('Deny', () => void command(task, 'approve', { approvalId: request.requestId, fingerprint: request.fingerprint, allow: false }));
      deny.dataset.workFocus = request.requestId + ':deny'; actions.append(deny);
      const submit = commandButton(request.questions?.length ? 'Send' : 'Allow once', () => {}, 'work-action work-primary'); submit.type = 'submit'; actions.append(submit); form.append(actions);
      submit.dataset.workFocus = request.requestId + ':submit';
      form.onsubmit = event => {
        event.preventDefault();
        const input = Object.fromEntries([...inputs].map(([id, { input, question }]) => [id, question.multiSelect ? input.value.split(',').map(value => value.trim()).filter(Boolean) : input.value]));
        void command(task, 'approve', { approvalId: request.requestId, fingerprint: request.fingerprint, allow: true, ...(inputs.size ? { input } : {}) });
      };
    }
    body.append(form);
  }
  function taskRow(task, { compact = false } = {}) {
    const row = button('', () => { selected = taskKey(task); setOpen(true); render(); }, 'work-task' + (compact ? ' is-compact' : ''));
    row.dataset.workFocus = 'task:' + taskKey(task);
    row.dataset.taskKey = taskKey(task);
    row.dataset.state = state(task);
    const heading = el('span', 'work-task-heading');
    heading.append(el('strong', '', task.title || t('Subtask')));
    const meta = el('span', 'work-task-meta', engineName(task.engine));
    if (compact) heading.append(el('span', 'work-task-inline-state', taskStatusLabel(task)));
    const preview = taskPreview(task);
    if (preview) heading.append(el('small', 'work-task-preview', preview));
    const foot = el('span', 'work-task-foot');
    foot.append(meta);
    if (!compact) foot.append(el('span', 'work-task-status', taskStatusLabel(task)));
    row.append(heading, foot);
    return row;
  }
  function computerUseCard() {
    if (!computerUse) return null;
    const hasSavedLogin = profile => typeof profile?.hasLoginState === 'boolean'
      ? profile.hasLoginState
      : Number(profile?.cookies) > 0 || Number(profile?.sessionCookies) > 0;
    const card = el('details', 'work-group work-computer-use');
    card.dataset.workDisclosure = 'computer-use';
    card.open = detailExpanded.get('computer-use') ?? true;
    const summary = el('summary');
    summary.dataset.workFocus = 'section:computer-use';
    const identity = el('span', 'work-computer-use-identity');
    identity.append(el('strong', '', t(computerUse.kind === 'web' ? 'Web computer use' : 'Desktop computer use')));
    const status = el('span', 'work-state work-' + (computerUse.status === 'running' ? 'running'
      : computerUse.status === 'denied' ? 'failed' : computerUse.status),
      t(computerUse.status === 'awaiting_approval' ? 'Awaiting approval'
        : computerUse.status === 'running' ? 'Running' : computerUse.status === 'stopping' ? 'Stopping'
        : computerUse.status === 'needs_login' ? 'Needs login' : computerUse.status));
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.setAttribute('aria-atomic', 'true');
    summary.append(identity, status);
    summary.onclick = event => {
      event.preventDefault();
      card.open = !card.open;
      detailExpanded.set('computer-use', card.open);
    };
    card.ontoggle = () => { if (card.isConnected) detailExpanded.set('computer-use', card.open); };
    card.append(summary);
    const content = el('div', 'work-computer-use-body');
    content.append(el('h2', '', computerUse.title || t('Background task')),
      el('p', 'work-computer-use-goal', computerUse.goal || ''));
    if (computerUse.preview?.data) {
      const stage = el('div', 'work-computer-use-preview-stage');
      const image = el('img', 'work-computer-use-preview');
      image.src = 'data:' + computerUse.preview.mimeType + ';base64,' + computerUse.preview.data;
      image.alt = t('Latest computer-use preview');
      const open = el('button', 'work-computer-use-preview-open', t('View full preview'));
      open.type = 'button';
      open.dataset.computerUsePreview = 'true';
      image.tabIndex = 0;
      image.setAttribute('role', 'button');
      image.setAttribute('aria-label', t('View full preview'));
      const openPreview = trigger => openComputerUsePreview(image.src, trigger);
      image.onclick = () => openPreview(image);
      image.onkeydown = event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openPreview(image);
      };
      open.onclick = () => openPreview(open);
      stage.append(image, open);
      content.append(stage);
    }
    const observation = computerUse.lastObservation;
    if (observation?.title || observation?.url) {
      const site = el('div', 'work-computer-use-site');
      site.append(el('span', 'work-computer-use-site-label', t('Current page')));
      if (observation.title) site.append(el('strong', '', observation.title));
      if (observation.url) {
        const url = el('span', 'work-computer-use-site-url', observation.url.replace(/^https?:\/\//, ''));
        url.title = observation.url;
        site.append(url);
      }
      content.append(site);
    }
    if (computerUse.kind === 'web' && computerUseProfile) {
      const loginOpen = Boolean(computerUseProfile.loginOpen);
      const saved = !loginOpen && hasSavedLogin(computerUseProfile);
      const strip = el('div', 'work-computer-use-login ' + (loginOpen ? 'is-open' : saved ? 'is-saved' : 'is-empty'));
      strip.append(el('span', 'work-computer-use-login-dot'));
      strip.append(el('span', '', t(loginOpen
        ? 'Login window open — sign in, then close the Chrome window.'
        : saved ? 'Website login state saved — new web tasks reuse it.'
        : 'No website login state saved yet.')));
      if (saved && !computerUseProfile.busy) {
        const clear = commandButton('Clear login state', () => void clearComputerUseLoginState(),
          'work-computer-use-login-clear');
        clear.dataset.computerUseLoginClear = 'true';
        strip.append(clear);
      }
      content.append(strip);
    }
    const snapshot = observation?.snapshot || observation?.text || '';
    let diagnostics = null;
    if (snapshot) {
      diagnostics = el('details', 'work-computer-use-diagnostics');
      diagnostics.dataset.workDisclosure = 'computer-use-diagnostics';
      diagnostics.append(el('summary', '', t('Diagnostic details')),
        el('pre', 'work-computer-use-observation', snapshot));
    }
    if (computerUse.summary) content.append(el('p', 'work-computer-use-summary', computerUse.summary));
    if (computerUse.error) content.append(el('p', 'work-review-error', computerUse.error));
    if (['starting', 'running', 'stopping'].includes(computerUse.status) && computerUse.timeline?.length) {
      const latest = computerUse.timeline.at(-1);
      const row = el('div', 'work-computer-use-current-step');
      row.append(el('span', 'work-computer-use-current-dot'), el('span', 'work-computer-use-current-label', t('Current step')),
        el('span', 'work-computer-use-current-action', auditAction(latest)));
      if (latest.ok === false) row.append(el('span', 'work-computer-use-current-state', t('Refused')));
      row.title = new Date(latest.at).toLocaleTimeString();
      content.append(row);
    }
    const noteText = [];
    const actions = el('div', 'work-computer-use-actions');
    const loginUrl = computerUse.kind === 'web' ? (computerUse.lastObservation?.url || '') : '';
    const loginButton = primary => {
      const open = commandButton('Open login window', () => void openComputerUseLoginWindow(),
        primary ? 'work-action work-primary' : 'work-action');
      open.dataset.computerUseLogin = 'true';
      return open;
    };
    if (computerUse.surface === 'project') {
      const open = commandButton(t('Open project preview'), () => onProjectPreview?.(), 'work-action');
      open.dataset.projectPreviewOpen = 'true';
      actions.append(open);
    }
    // A failed task may still own an upstream after an unsuccessful close.
    // Keep the controls available so the user can retry termination.
    if (computerUse.status === 'awaiting_approval') {
      noteText.push(t('Waiting for approval in the confirmation dialog.'));
    } else if (['starting', 'running', 'stopping', 'failed'].includes(computerUse.status)) {
      const stop = commandButton('Stop', () => void computerCommand('stop'), 'work-action work-stop');
      setCommandDisabled(stop, computerUse.status === 'stopping');
      stop.dataset.computerUseCommand = 'stop';
      if (computerUse.kind === 'desktop' || computerUse.surface === 'project') {
        const takeover = commandButton('Take over', () => void computerCommand('take-over'), 'work-action work-primary');
        setCommandDisabled(takeover, computerUse.status === 'stopping');
        takeover.dataset.computerUseCommand = 'take-over';
        actions.append(takeover, stop);
      } else {
        actions.append(stop);
      }
    } else if (computerUse.status === 'denied') {
      noteText.push(t('The task was not approved, so nothing was opened.'));
    } else if (computerUse.status === 'needs_login') {
      const saved = Boolean(computerUseProfile) && !computerUseProfile.loginOpen
        && hasSavedLogin(computerUseProfile);
      noteText.push(t(saved ? 'Login state saved. Run the task again to reuse it.'
        : 'Sign in to this site in the Camellia login window, then run the task again.'));
      if (loginUrl && !computerUseProfile?.loginOpen) actions.append(loginButton(!saved));
    } else {
      noteText.push(t(computerUse.status === 'completed' ? 'Task completed.' : 'Task stopped.'));
      if (loginUrl && computerUse.status === 'cancelled'
        && !computerUseProfile?.loginOpen && !computerUseProfile?.busy) actions.append(loginButton(false));
    }
    const footer = el('div', 'work-computer-use-footer');
    if (noteText.length) footer.append(el('span', 'work-computer-use-note', noteText.join(' ')));
    if (actions.childElementCount) footer.append(actions);
    if (footer.childElementCount) content.append(footer);
    if (diagnostics) content.append(diagnostics);
    card.append(content);
    return card;
  }
  function normalizedComputerHistory() {
    const entries = [];
    for (const entry of computerHistory || []) {
      const duplicate = entry.action === 'approval' ? entries.find(prior =>
        prior.action === 'approval' && prior.taskId === entry.taskId && Math.abs(prior.at - entry.at) < 2000) : null;
      if (duplicate) {
        if (!duplicate.result && entry.result) duplicate.result = entry.result;
        continue;
      }
      entries.push({ ...entry });
    }
    return entries;
  }
  function auditAction(entry) {
    const labels = {
      start: 'Start task',
      approval: 'Request background approval',
      'confirm-origin': 'Confirm website access',
      'confirm-upload': 'Confirm file upload',
      stop: 'Stop task',
      finish: 'Finish task',
      'take-over': 'User took over',
      observe: 'Read page or window',
      click: 'Click',
      type: 'Type text',
      type_text: 'Type text',
      fill: 'Fill a field',
      press_key: 'Press key',
      upload_file: 'Upload files',
      take_screenshot: 'Take screenshot',
      launch_app: 'Launch app',
      invoke_menu: 'Open menu item',
      set_value: 'Fill a field',
      get_window_state: 'Read window contents',
      list_windows: 'Find a window',
      navigate_page: 'Open a page',
      new_page: 'Open a page',
      wait_for: 'Wait for the page',
    };
    const action = entry.tool || entry.action || '';
    return t(labels[action] || action.replaceAll('_', ' '));
  }
  function fillComputerAudit(audited) {
    const groups = new Map();
    for (const entry of normalizedComputerHistory()) {
      const taskId = String(entry.taskId || 'unknown');
      if (!groups.has(taskId)) groups.set(taskId, []);
      groups.get(taskId).push(entry);
    }
    for (const [taskId, entries] of groups) {
      const group = el('section', 'work-computer-use-audit-group');
      const head = el('div', 'work-computer-use-audit-group-head');
      head.append(el('strong', '', t('Task') + ' ' + taskId.slice(0, 8)),
        el('span', '', String(entries.length)));
      group.append(head);
      for (const entry of entries) {
        const row = el('div', 'work-computer-use-audit-row');
        row.append(el('span', 'work-computer-use-timeline-action', auditAction(entry)));
        const result = auditResult(entry);
        if (result) row.append(el('span', 'work-computer-use-timeline-state', result));
        row.append(el('time', 'work-computer-use-timeline-time', new Date(entry.at).toLocaleTimeString()));
        group.append(row);
      }
      audited.append(group);
    }
  }
  function auditResult(entry) {
    if (entry.ok === false) return t('Refused');
    if (entry.result) {
      const labels = {
        approved: 'Approved',
        approved_session: 'Approved for this session',
        denied: 'Denied',
        timed_out: 'Timed out',
        stopping: 'Stopping',
        cancelled: 'Cancelled',
        awaiting_approval: 'Awaiting approval',
        ok: 'OK',
        observed: 'Observed',
        captured: 'Screenshot captured',
        refused: 'Refused',
        failed: 'Failed',
        needs_login: 'Needs login',
        recorded: 'Recorded',
      };
      return t(labels[entry.result] || entry.result);
    }
    return entry.ok === true ? t('OK') : '';
  }
  function computerAuditCard() {
    const historyCount = normalizedComputerHistory().length;
    if (!historyCount) return null;
    const card = disclosure('Computer use audit', 'computer-use-audit', false);
    card.querySelector('summary').append(el('span', 'work-section-count', String(historyCount)));
    fillComputerAudit(card);
    return card;
  }
  function applyComputerUseTask(task, sessionId = context.sessionId, generation = computerUseGeneration) {
    if (context.sessionId !== sessionId || generation !== computerUseGeneration) return false;
    if (task?.task_id && computerUse?.task_id === task.task_id) {
      const nextUpdated = Number(task.updatedAt), currentUpdated = Number(computerUse.updatedAt);
      if (Number.isFinite(nextUpdated) && Number.isFinite(currentUpdated) && nextUpdated < currentUpdated) return false;
    }
    computerUse = task || null;
    computerUseStateVersion++;
    return true;
  }
  async function computerCommand(action, extra = {}) {
    const sessionId = context.sessionId;
    if (!sessionId || busy) return false;
    if (!window.dshDesktop.computerUseCommand) {
      setError(window.CamelliaI18n.t('The computer-use controls need the desktop application.'));
      return false;
    }
    const generation = computerUseGeneration, ticket = beginBusy();
    try {
      const result = await window.dshDesktop.computerUseCommand(action,
        { sessionId, taskId: computerUse?.task_id, ...extra });
      if (context.sessionId !== sessionId || generation !== computerUseGeneration) return false;
      const nextTask = result?.task?.task_id ? result.task : (result?.task_id ? result : null);
      if (nextTask) applyComputerUseTask(nextTask, sessionId, generation);
      if (!result?.ok) {
        if (nextTask) {
          const history = await computerHistoryState(sessionId);
          if (context.sessionId === sessionId && generation === computerUseGeneration) {
            if (history) { computerHistory = history; computerUseStateVersion++; }
            render();
          }
        }
        throw new Error(result?.error || t('Could not update computer use'));
      }
      const history = await computerHistoryState(sessionId);
      if (context.sessionId !== sessionId || generation !== computerUseGeneration) return false;
      if (history) { computerHistory = history; computerUseStateVersion++; }
      render();
      return true;
    } catch (error) {
      if (context.sessionId === sessionId && generation === computerUseGeneration)
        setError(error?.message || t('Could not update computer use'));
      return false;
    } finally { endBusy(ticket); }
  }
  function stopComputerLoginPoll() {
    if (computerUseLoginPoll) { clearInterval(computerUseLoginPoll); computerUseLoginPoll = null; }
  }
  function applyComputerUseProfile(profile) {
    computerUseProfile = profile || null;
    if (computerUseProfile?.loginOpen && !computerUseLoginPoll) startComputerLoginPoll();
    else if (!computerUseProfile?.loginOpen) stopComputerLoginPoll();
  }
  async function refreshComputerUseProfile() {
    if (!window.dshDesktop.computerUseCommand) return;
    const generation = computerUseGeneration;
    try {
      const result = await window.dshDesktop.computerUseCommand('status');
      if (result?.ok && generation === computerUseGeneration) {
        applyComputerUseProfile(result.profile);
        render();
      }
    } catch { /* Keep the last visible login state. */ }
  }
  function startComputerLoginPoll() {
    stopComputerLoginPoll();
    const generation = computerUseGeneration;
    computerUseLoginPoll = setInterval(async () => {
      if (generation !== computerUseGeneration) return;
      try {
        const result = await window.dshDesktop.computerUseCommand('status');
        if (!result?.ok || generation !== computerUseGeneration) return;
        applyComputerUseProfile(result.profile);
        render();
      } catch { /* Keep polling while the login window closes. */ }
    }, 700);
  }
  async function openComputerUseLoginWindow() {
    const sessionId = context.sessionId, generation = computerUseGeneration;
    const url = computerUse?.lastObservation?.url || '';
    if (busy || !url || !window.dshDesktop.computerUseCommand) return;
    const ticket = beginBusy();
    try {
      const result = await window.dshDesktop.computerUseCommand('login-window-open', { url });
      if (context.sessionId !== sessionId || generation !== computerUseGeneration) return;
      if (!result.ok) throw new Error(result.error);
      applyComputerUseProfile(result.profile || computerUseProfile);
      render();
    } catch (error) {
      if (context.sessionId === sessionId && generation === computerUseGeneration) setError(error.message);
    } finally { endBusy(ticket); }
  }
  async function clearComputerUseLoginState() {
    if (busy || !window.dshDesktop.computerUseCommand) return;
    const sessionId = context.sessionId, generation = computerUseGeneration;
    const ticket = beginBusy();
    try {
      const result = await window.dshDesktop.computerUseCommand('profile-clear');
      if (context.sessionId !== sessionId || generation !== computerUseGeneration) return;
      if (!result.ok) throw new Error(result.error);
      applyComputerUseProfile(result.profile);
      render();
    } catch (error) {
      if (context.sessionId === sessionId && generation === computerUseGeneration) setError(error.message);
    } finally { endBusy(ticket); }
  }
  async function syncComputerUseState(sessionId = context.sessionId) {
    if (!sessionId || !window.dshDesktop.computerUseCommand) return;
    const generation = computerUseGeneration, version = computerUseStateVersion;
    const ticket = ++computerUseSyncTicket;
    try {
      const [result, history, profile] = await Promise.all([
        window.dshDesktop.computerUseCommand('view', { sessionId }),
        window.dshDesktop.computerUseCommand('history', { sessionId, limit: 40 }),
        window.dshDesktop.computerUseCommand('status'),
      ]);
      if (context.sessionId !== sessionId || generation !== computerUseGeneration) return;
      if (ticket !== computerUseSyncTicket || version !== computerUseStateVersion) return;
      if (!result?.ok) return;
      if (!applyComputerUseTask(result.task || null, sessionId, generation)) return;
      if (history?.ok) computerHistory = history.entries;
      if (profile?.ok) applyComputerUseProfile(profile.profile);
      onComputerUseSync?.(computerUse);
      render();
    } catch { /* Keep the last visible state while the conversation is switching. */ }
  }
  async function computerHistoryState(sessionId) {
    if (!sessionId || !window.dshDesktop.computerUseCommand) return null;
    try {
      const result = await window.dshDesktop.computerUseCommand('history', { sessionId, limit: 40 });
      return result?.ok ? result.entries : null;
    } catch { return null; }
  }
  function summaryCard(attention) {
    if (!tasks.length) return null;
    const groups = [
      ['running', tasks.filter(task => ['starting', 'running'].includes(state(task))).length],
      ['waiting', tasks.filter(task => state(task) === 'waiting').length],
      ['completed', tasks.filter(task => state(task) === 'completed').length],
      ['failed', tasks.filter(task => state(task) === 'failed').length],
      ['stopped', tasks.filter(task => state(task) === 'stopped').length],
      ['unavailable', tasks.filter(task => state(task) === 'unavailable').length],
      ['ready', tasks.filter(task => state(task) === 'ready').length],
    ].filter(([, value]) => value > 0);
    const card = el('section', 'work-overview');
    const head = el('div', 'work-overview-head'), total = el('div', 'work-overview-total');
    total.append(el('strong', '', String(tasks.length)), el('span', '', t('Tasks')));
    head.append(total);
    if (attention) head.append(el('span', 'work-overview-attention', t('Needs attention') + ' ' + attention));
    const meter = el('div', 'work-overview-meter');
    meter.setAttribute('aria-hidden', 'true');
    for (const [key, value] of groups) {
      const segment = el('span', 'work-overview-segment is-' + key);
      segment.style.width = value / tasks.length * 100 + '%';
      meter.append(segment);
    }
    const legend = el('div', 'work-overview-legend');
    for (const [key, value] of groups) {
      const item = el('span', 'work-overview-legend-item');
      item.append(el('span', 'work-overview-dot is-' + key), el('span', '', t(key) + ' ' + value));
      legend.append(item);
    }
    card.append(head, meter, legend);
    return card;
  }
  function renderCards() {
    const users = new Map([...document.querySelectorAll('.msg-user')].map(node => [node.messageData?.seq, node]));
    const groups = new Map();
    for (const task of tasks) { const group = groups.get(task.userSeq) || []; group.push(task); groups.set(task.userSeq, group); }
    const signatureFor = children => JSON.stringify([window.CamelliaI18n.language, children.map(task => [taskKey(task), task.status, task.title,
      task.result, task.progress, task.goal, task.engine, task.approvals?.length || 0, task.createdAt,
      ['completed', 'failed', 'stopped'].includes(task.status) ? task.updatedAt : 0])]);
    const seen = new Set(), changes = [], stale = [];
    for (const [seq, children] of groups) {
      const user = users.get(seq);
      if (!user) continue;
      seen.add(seq);
      const signature = signatureFor(children);
      const current = renderedCards.get(seq);
      if (current?.node.isConnected && current.signature === signature && user.nextElementSibling === current.node) continue;
      changes.push({ seq, children, user, current, signature });
    }
    for (const [seq, card] of renderedCards) if (!seen.has(seq)) stale.push([seq, card]);
    if (!changes.length && !stale.length) return;
    const scroll = document.getElementById('chatScroll'), rect = scroll.getBoundingClientRect();
    const anchor = [...document.querySelectorAll('.msg-user, .turn')].find(node => {
      const box = node.getBoundingClientRect(); return box.bottom > rect.top && box.top < rect.bottom;
    });
    const top = anchor?.getBoundingClientRect().top;
    const follow = panel.hidden && shouldFollow() && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
    for (const [seq, card] of stale) { card.node.remove(); renderedCards.delete(seq); }
    for (const change of changes) {
      const { seq, children, user, current, signature } = change;
      let node = current?.signature === signature && current.node.isConnected ? current.node : null;
      if (!node) {
        node = el('details', 'subtask-turn-card'); node.dataset.seq = seq;
        node.open = expanded.get(seq) ?? children.some(task => ['starting', 'running', 'waiting'].includes(task.status));
        const attention = children.filter(task => task.approvals?.length || task.status === 'waiting').length;
        const running = children.filter(task => ['starting', 'running'].includes(task.status)).length;
        const completed = children.find(task => task.status === 'completed');
        const hint = running ? t('{0} working').replace('{0}', String(running))
          : attention ? t('Needs attention')
            : completed ? (taskPreview(completed).split('\n').find(Boolean) || '').slice(0, 72)
              : t('Completed');
        const summary = el('summary', ''), lead = el('span', 'subtask-turn-lead');
        const mark = el('span', 'subtask-turn-mark'); mark.setAttribute('aria-hidden', 'true');
        mark.append(el('span'), el('span'));
        const title = el('span', 'subtask-turn-copy');
        const head = el('span', 'subtask-turn-title');
        head.append(el('strong', '', t('Subtasks')), el('span', 'subtask-turn-count', String(children.length)));
        title.append(head, el('span', 'subtask-turn-hint', hint));
        lead.append(mark, title);
        summary.append(lead);
        if (attention) summary.append(el('span', 'subtask-turn-attention', t('Needs attention') + ' ' + attention));
        summary.append(el('span', 'subtask-turn-chevron'));
        const list = el('div', 'subtask-turn-list');
        for (const task of children) list.append(taskRow(task, { compact: true }));
        node.append(summary, list);
        summary.onclick = () => expanded.set(seq, !node.open);
        if (current?.node.isConnected) current.node.replaceWith(node); else user.after(node);
      } else if (user.nextElementSibling !== node) user.after(node);
      renderedCards.set(seq, { node, signature });
    }
    if (follow) scroll.scrollTop = scroll.scrollHeight;
    else if (anchor?.isConnected) scroll.scrollTop += anchor.getBoundingClientRect().top - top;
  }
  function computerUseKey(value) {
    if (!value) return null;
    const preview = value.preview;
    return [value.task_id, value.kind, value.status, value.updatedAt, value.title, value.goal,
      value.summary, value.error, value.lastObservation?.title, value.lastObservation?.url,
      value.lastObservation?.snapshot, value.lastObservation?.text,
      preview?.mimeType, preview?.data?.length, preview?.data?.slice(0, 24), preview?.data?.slice(-24),
      value.timeline];
  }
  function structureKey(task) {
    if (task) return JSON.stringify(['detail', taskKey(task), task.status, task.title, task.goal, task.result,
      task.contextPacket, task.settlement, task.history, task.approvals, task.canReply, task.canStop, task.engine]);
    return JSON.stringify(['overview', tasks.map(item => [taskKey(item), item.status, item.title, item.goal,
      item.engine, item.approvals?.length || 0, item.canStop]), [...files.values()], reviews, gitPanel?.revision?.() || 0,
      computerUseKey(computerUse), computerHistory, computerUseProfile]);
  }
  function updateStreaming(task) {
    if (task) {
      const progressText = task.status === 'completed' ? task.result || task.progress : task.progress;
      const progress = body.querySelector('.work-progress');
      if (!progress) return;
      progress.dataset.state = state(task);
      progress.querySelector('h3').textContent = t(task.status === 'completed' && task.result ? 'Result' : 'Latest progress');
      progress.querySelector('p').textContent = progressText || t('No progress reported yet');
      return;
    }
    for (const item of tasks) {
      const row = body.querySelector(`[data-task-key="${CSS.escape(taskKey(item))}"]`);
      if (row) {
        let preview = row.querySelector('.work-task-preview');
        const text = taskPreview(item);
        if (!text) { preview?.remove(); continue; }
        if (!preview) { preview = el('small', 'work-task-preview'); row.querySelector('.work-task-heading')?.append(preview); }
        preview.textContent = text;
      }
    }
    for (const entry of body.querySelectorAll('.work-computer-use-observation')) {
      const text = computerUse?.lastObservation?.snapshot || computerUse?.lastObservation?.text || '';
      if (entry.textContent !== text) entry.textContent = text;
    }
  }
  function render() {
    const attention = tasks.filter(task => task.approvals?.length || task.status === 'waiting').length;
    // A failed task still owns a process that may need retrying, so it stays
    // visible in the live counter until a later Stop or Take over succeeds.
    const liveComputerUse = computerUse && ['awaiting_approval', 'starting', 'running', 'stopping', 'failed'].includes(computerUse.status);
    badge.textContent = String(attention + (liveComputerUse ? 1 : 0)); badge.hidden = !attention && !liveComputerUse;
    toggle.title = t('Work panel') + (attention ? ' · ' + t('Needs attention') + ' ' + attention : '')
      + (liveComputerUse ? ' · ' + t('Computer use running') : '');
    const hasComputer = Boolean(computerUse || computerHistory?.length);
    count.textContent = String(tasks.length + (hasComputer ? 1 : 0)); count.hidden = !tasks.length && !hasComputer;
    if (!panelIsOpen()) return;
    const task = tasks.find(task => taskKey(task) === selected);
    const nextFooter = task?.canStop ? taskKey(task) + ':' + task.turnId : null;
    if (footerKey !== nextFooter) {
      footer.replaceChildren(); footer.hidden = !task?.canStop; footerKey = nextFooter;
      if (task?.canStop) footer.append(commandButton('Stop subtask', () => void command(task, 'stop'), 'work-action work-stop'));
    }
    // A streaming update must not erase a child reply or question being typed.
    if (body.contains(document.activeElement) && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
    const nextView = task ? taskKey(task) : 'overview', nextKey = structureKey(task);
    if (renderedView === nextView && renderedKey === nextKey) { updateStreaming(task); return; }
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset.workFocus : null;
    if (renderedView != null) {
      scrollPositions.set(renderedView, body.scrollTop);
      // Native toggle events are queued. A child update can arrive first, so
      // preserve the current DOM state before replacing any disclosure.
      for (const disclosure of body.querySelectorAll('details[data-work-disclosure]'))
        detailExpanded.set(disclosure.dataset.workDisclosure, disclosure.open);
    }
    body.replaceChildren(); renderedView = nextView; renderedKey = nextKey;
    if (task) {
      body.append(button('Back to overview', () => { selected = null; render(); }, 'work-back'));
      const heading = el('div', 'work-detail-heading'), identity = el('div', 'work-detail-identity');
      identity.append(el('span', 'work-engine', engineName(task.engine)), el('h2', '', task.title || t('Subtask')));
      heading.append(identity, stateBadge(task)); body.append(heading);
      const progressText = task.status === 'completed' ? task.result || task.progress : task.progress;
      const progress = section(task.status === 'completed' && task.result ? 'Result' : 'Latest progress', progressText || t('No progress reported yet'));
      progress.classList.add('work-progress'); progress.dataset.state = state(task);
      for (const request of task.approvals || []) approvalForm(task, request);
      section('Goal', task.goal);
      if (task.result && task.result !== progressText) section('Result', task.result);
      if (task.contextPacket) {
        const packet = disclosure('Context packet', taskKey(task) + ':context-packet', false);
        packet.append(el('pre', 'work-context-json', JSON.stringify(task.contextPacket, null, 2)));
        body.append(packet);
      }
      if (task.settlement) {
        const settlement = disclosure('Settlement', taskKey(task) + ':settlement', false);
        settlement.append(el('pre', 'work-context-json', JSON.stringify(task.settlement, null, 2)));
        body.append(settlement);
      }
      if (task.canReply) {
        const form = el('form', 'work-reply'), input = el('textarea', ''); input.required = true; input.maxLength = 32000; input.placeholder = t('Reply to subtask'); input.setAttribute('aria-label', t('Reply to subtask'));
        const key = taskKey(task) + ':reply'; input.value = drafts.get(key) || ''; input.oninput = () => drafts.set(key, input.value);
        const submit = commandButton('Send', () => {}, 'work-action work-primary'); submit.type = 'submit'; form.append(input, submit);
        form.onsubmit = async event => {
          event.preventDefault(); const prompt = input.value;
          if (await command(task, 'reply', { prompt }) && drafts.get(key) === prompt) { drafts.delete(key); input.value = ''; }
        }; body.append(form);
      }
      if (task.history?.length) {
        const history = disclosure('Execution history', taskKey(task) + ':history', false); history.className = 'work-history';
        history.querySelector('summary').append(el('span', 'work-section-count', String(task.history.length)));
        for (const entry of task.history) {
          const record = el('div', 'work-history-entry');
          const labels = { agentMessage: 'Response', userMessage: 'Message', commandExecution: 'Command', fileChange: 'File changes', reasoning: 'Reasoning', plan: 'Plan' };
          record.append(el('small', '', t(labels[entry.type] || entry.type)), el('pre', '', entry.text)); history.append(record);
        }
        body.append(history);
      }
    } else {
      const computer = computerUseCard();
      if (computer) body.append(computer);
      const goalCard = goalSection();
      if (goalCard) body.append(goalCard);
      const audit = computerAuditCard();
      if (audit) body.append(audit);
      let changes = null;
      if (gitPanel) {
        changes = disclosure('Changes', 'git'); changes.querySelector('summary').append(el('span', 'work-section-count', String(gitPanel.count())));
        gitPanel.renderSummary(changes);
      }
      const agents = disclosure('Subtasks', 'tasks'); agents.querySelector('summary').append(el('span', 'work-section-count', String(tasks.length)));
      if (!tasks.length) agents.append(el('p', 'work-empty', t('No subtasks yet'))); for (const task of tasks) agents.append(taskRow(task));
      const artifacts = disclosure('Artifacts', 'artifacts'); artifacts.querySelector('summary').append(el('span', 'work-section-count', String(files.size)));
      if (!files.size) artifacts.append(el('p', 'work-empty', t('No artifacts yet')));
      for (const file of files.values()) {
        const row = button('', () => void openFilePreview(file.path), 'work-artifact'), icon = el('span', 'work-artifact-icon');
        icon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v5h5"/></svg>';
        row.dataset.path = file.path; row.dataset.workFocus = 'file:' + fileKey(file);
        row.append(icon, el('strong', '', file.name), el('small', '', file.origin));
        artifacts.append(row);
      }
      const summary = summaryCard(attention);
      if (summary) body.append(summary);
      if (changes) body.append(changes);
      body.append(agents, artifacts);
      const reviewGroup = reviewSection();
      if (reviewGroup) body.append(reviewGroup);
    }
    if (focused) body.querySelector(`[data-work-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    body.scrollTop = scrollPositions.get(renderedView) || 0;
  }
  async function childFiles() {
    const generation = epoch, sessionId = context.sessionId;
    const active = new Set(tasks.map(taskKey));
    for (const key of childFileRequests.keys()) if (!active.has(key)) childFileRequests.delete(key);
    let changed = false;
    for (const task of tasks) if (task.status === 'completed' && (task.artifacts?.length || task.result)) {
      const key = taskKey(task);
      const signature = JSON.stringify([task.managedConversationId || sessionId, task.title,
        task.artifacts?.map(file => [file.path, file.explicitDelivery === true]) || [], task.result]);
      if (childFileRequests.get(key)?.signature === signature) continue;
      const ticket = ++fileTicket;
      childFileRequests.set(key, { signature, ticket });
      try {
        const result = await window.dshDesktop.resolveArtifacts({ sessionId: task.managedConversationId || sessionId, paths: task.artifacts?.map(file => file.path) || [],
          explicitPaths: task.artifacts?.filter(file => file.explicitDelivery).map(file => file.path), text: task.result });
        if (epoch !== generation || context.sessionId !== sessionId || childFileRequests.get(key)?.ticket !== ticket) continue;
        if (result.ok) for (const file of result.files) { addFile(file, task.title); changed = true; }
        else childFileRequests.delete(key);
      } catch {
        if (childFileRequests.get(key)?.ticket === ticket) childFileRequests.delete(key);
      }
    }
    if (changed && epoch === generation) render();
  }

  function flushUpdate() {
    clearTimeout(updateTimer); updateTimer = null;
    if (pendingTasks === null) return;
    tasks = pendingTasks; pendingTasks = null;
    render(); renderCards(); void childFiles();
  }
  window.addEventListener('camellia:language', () => { renderedKey = null; render(); renderCards(); });
  if (window.dshDesktop?.onComputerUseProfile) {
    window.dshDesktop.onComputerUseProfile(profile => {
      applyComputerUseProfile(profile);
      render();
    });
  }
  return {
    reset() {
      epoch++; computerUseGeneration++; computerUseStateVersion++; computerUseSyncTicket++;
      closeComputerUsePreview(false);
      busyTickets.clear(); busy = false;
      clearTimeout(updateTimer); updateTimer = null; pendingTasks = null; tasks = [];
      reviews = []; files.clear(); drafts.clear(); expanded.clear(); detailExpanded.clear(); scrollPositions.clear();
      childFileRequests.clear(); renderedView = null; renderedKey = null; selected = null;
      stopComputerLoginPoll(); computerUse = null; computerHistory = null; computerUseProfile = null;
      gitPanel?.reset(); render(); renderCards();
    },
    syncComputerUseState,
    goal(value) { goal = value || null; render(); },
    update(value) {
      pendingTasks = orderedTasks(value || []);
      if (updateTimer === null) updateTimer = setTimeout(flushUpdate, 50);
    },
    artifacts(value) { for (const file of value || []) addFile(file, t('Main conversation')); render(); }, refreshCards: renderCards,
    computerUse(value, { open = false } = {}) {
      const previous = computerUse;
      if (value?.task_id && previous?.task_id === value.task_id) {
        const nextUpdated = Number(value.updatedAt), currentUpdated = Number(previous.updatedAt);
        if (Number.isFinite(nextUpdated) && Number.isFinite(currentUpdated) && nextUpdated < currentUpdated) return;
      }
      computerUse = value || null;
      computerUseStateVersion++;
      render();
      if (value && value.kind === 'web'
        && (!previous || previous.task_id !== value.task_id || previous.status !== value.status))
        void refreshComputerUseProfile();
      if (open) setOpen(true);
    },
    refreshReviews: loadReviews, setOpen, render,
  };
};
