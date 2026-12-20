'use strict';

// Settings and transcript chrome share the neutral DeepSeek Harness visual
// language. This module only presents normalized engine usage, never bills it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CamelliaTurnDetails = api;
})(typeof window === 'object' ? window : globalThis, function () {
  const databaseIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/></svg>';
  const gaugeIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 18a9 9 0 1 1 15.6 0"/><path d="m12 13 4-5"/><circle cx="12" cy="14" r="1.3" fill="currentColor" stroke="none"/></svg>';
  const chevron = '<svg class="completion-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>';
  let nextId = 0, openPanel = null;
  const composerStatPanels = new WeakMap();
  const { normalize, sum } = typeof module === 'object' && module.exports
    ? require('../../shared/composer-usage') : window.CamelliaComposerUsage;

  function usageDetails(raw) {
    const usage = normalize(raw);
    if (!usage) return null;
    const input = usage.input_tokens ?? null, output = usage.output_tokens ?? null;
    const cacheRead = usage._cacheReadIncomplete ? null : usage.cache_read_input_tokens ?? null;
    const cacheWrite = usage._cacheWriteIncomplete ? null : usage.cache_creation_input_tokens ?? null;
    const inputTotal = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    const completeHit = input !== null && cacheRead !== null
      && !usage._inputIncomplete && !usage._cacheReadIncomplete && !usage._cacheWriteIncomplete;
    return { input, output, cacheRead, cacheWrite, total: inputTotal + (output || 0),
      cacheHit: completeHit ? (inputTotal ? usage.cache_read_input_tokens / inputTotal * 100 : 0) : null };
  }

  // A request total includes background replies and native children. Child
  // totals have no input/output split and cannot be used to infer cache hits.
  function requestUsageDetails(request) {
    if (!request) return null;
    const empty = { input: null, output: null, cacheRead: null, cacheWrite: null, total: 0, cacheHit: null };
    const main = usageDetails(request.main) || empty, background = usageDetails(request.background) || empty;
    const positive = value => Number.isFinite(value) && value > 0 ? value : 0;
    const backgroundTurns = positive(request.background?.turns);
    const childTasks = positive(request.children?.tasks), childTokens = positive(request.children?.tokens);
    const model = usageDetails(sum(normalize(request.main), normalize(request.background))) || empty;
    return { main, background, backgroundTurns, childTasks, childTokens, model,
      total: model.total + childTokens, breakdown: Boolean(backgroundTurns || childTasks) };
  }

  function conversationUsageDetails(requests) {
    let main = {}, background = {}, turns = 0, tasks = 0, tokens = 0, count = 0;
    for (const raw of requests || []) {
      const request = raw?.main || raw?.background || raw?.children ? raw : { main: raw };
      const details = requestUsageDetails(request);
      const reported = normalize(request.main) || normalize(request.background);
      if (!reported && !details.childTasks && !details.childTokens) continue;
      count++;
      main = sum(main, normalize(request.main));
      background = sum(background, normalize(request.background));
      turns += details.backgroundTurns;
      tasks += details.childTasks;
      tokens += details.childTokens;
    }
    if (!count) return null;
    const summary = requestUsageDetails({ main, background: { ...background, turns }, children: { tasks, tokens } });
    return { ...summary, requests: count, breakdown: true };
  }

  function text(tag, className, value, translate = false) {
    const el = document.createElement(tag); el.className = className; el.textContent = value;
    if (translate) el.dataset.i18n = '';
    return el;
  }
  function formatDuration(ms) {
    const seconds = Math.round(ms / 1000);
    return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
  }
  function compactTokens(value) {
    value = Number(value) || 0;
    const scaled = candidate => candidate >= 100
      ? String(Math.round(candidate))
      : String(Math.round(candidate * 10) / 10);
    if (value < 1000) return String(value);
    return value < 1e6 ? scaled(value / 1000) + 'K' : scaled(value / 1e6) + 'M';
  }
  const exactTokens = value => value.toLocaleString('en-US') + ' tok';

  function completionHeader(turn, info) {
    const result = turn.querySelector('.run-result');
    if (result?.classList.contains('err')) return;
    const header = result || document.createElement('div');
    header.classList.add('turn-completion');
    header.replaceChildren();
    const process = turn.querySelector('.execution-process:not([hidden])');
    const label = document.createElement(process ? 'button' : 'span');
    label.className = 'completion-label';
    label.appendChild(text('span', '', 'Completed', true));
    if (Number.isFinite(info.duration_ms) && info.duration_ms >= 0) {
      label.appendChild(text('span', 'completion-duration', 'Elapsed ' + formatDuration(info.duration_ms), true));
    }
    if (process) {
      label.type = 'button'; label.title = 'Execution process'; label.dataset.i18nAttrs = 'title';
      process.id ||= 'turn-process-' + ++nextId;
      label.setAttribute('aria-controls', process.id);
      const sync = () => label.setAttribute('aria-expanded', String(process.open));
      label.innerHTML += chevron;
      label.onclick = () => { window.CamelliaChatControls.setExecutionProcessOpen(process, !process.open); sync(); };
      process.addEventListener('toggle', sync); sync();
    }
    header.appendChild(label);
    turn.insertBefore(header, turn.querySelector('.turn-body'));
    turn.classList.add('has-completion');
  }

  function positionPanel(panel, trigger) {
    const anchor = trigger.getBoundingClientRect(), rect = panel.getBoundingClientRect();
    const top = anchor.top - rect.height - 8;
    panel.style.left = Math.max(12, Math.min(anchor.left, innerWidth - rect.width - 12)) + 'px';
    panel.style.top = Math.max(12, Math.min(top >= 12 ? top : anchor.bottom + 8, innerHeight - rect.height - 12)) + 'px';
  }

  function createPanel(trigger, conversation) {
    const panel = document.createElement('div');
    panel.className = 'turn-usage-panel';
    panel.classList.toggle('composer-turn-usage-panel', conversation);
    panel.popover = 'auto';
    panel.style.visibility = 'hidden';
    panel.id = 'turn-usage-' + ++nextId; panel.setAttribute('role', 'dialog');
    const label = conversation ? 'Conversation usage' : 'Turn usage';
    panel.setAttribute('aria-label', label); panel.dataset.i18nAttrs = 'aria-label';
    panel.tabIndex = -1;
    trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', panel.id); trigger.popoverTargetElement = panel;
    const heading = document.createElement('div'); heading.className = 'turn-usage-heading';
    const title = document.createElement('span'); title.innerHTML = databaseIcon;
    title.appendChild(text('span', '', label, true));
    const total = document.createElement('strong');
    heading.append(title, total);
    const details = document.createElement('dl'); details.className = 'turn-usage-details';
    panel.append(heading, details);
    panel.addEventListener('beforetoggle', event => {
      const opening = event.newState === 'open';
      trigger.setAttribute('aria-expanded', String(opening));
      if (opening) { openPanel = panel; panel.style.visibility = 'hidden'; }
      else if (openPanel === panel) openPanel = null;
    });
    panel.addEventListener('toggle', event => {
      if (event.newState !== 'open') return;
      positionPanel(panel, trigger);
      panel.getBoundingClientRect();
      panel.style.visibility = '';
    });
    return { trigger, panel, total, details };
  }

  function fillPanel({ trigger, panel, total, details }, usage, aggregate, info = {}) {
    total.textContent = usage ? exactTokens(aggregate?.total ?? usage.total) : '';
    details.replaceChildren();
    const row = (name, value, className = '') => details.append(text('dt', '', name, true), text('dd', className, value));
    if (!usage) {
      details.append(text('dt', 'turn-usage-empty', info.pending
        ? 'Token usage is calculated after the reply settles.' : 'No token usage was reported for this conversation.', true));
      return;
    }
    if (info.model) row('Model', info.model, 'turn-usage-model');
    if (usage.cacheHit !== null) row('Cache hit rate', new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(usage.cacheHit) + '%');
    if (aggregate) {
      row('Main reply', exactTokens(aggregate.main.total));
      if (aggregate.backgroundTurns) row('Background replies · ' + aggregate.backgroundTurns, exactTokens(aggregate.background.total));
      if (aggregate.childTasks) row('Subagents · ' + aggregate.childTasks, exactTokens(aggregate.childTokens));
    }
    if (usage.input !== null) row('Uncached input', exactTokens(usage.input));
    if (usage.cacheRead !== null) row('Cache read', exactTokens(usage.cacheRead));
    if (usage.cacheWrite !== null) row('Cache write', exactTokens(usage.cacheWrite));
    if (usage.output !== null) row('Output', exactTokens(usage.output));
    if (Number.isFinite(info.total_cost_usd)) row('Cost', '$' + info.total_cost_usd.toFixed(4));
    if (panel.matches(':popover-open')) positionPanel(panel, trigger);
  }

  function usagePanel(container, info) {
    const request = requestUsageDetails(info.requestUsage);
    const aggregate = request?.breakdown ? request : null;
    const usage = aggregate?.model || usageDetails(info.usage);
    if (!usage) return;
    container.querySelector(':scope > .turn-usage')?.remove();
    const root = document.createElement('span'); root.className = 'turn-usage';
    const trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'turn-usage-trigger';
    trigger.innerHTML = databaseIcon;
    trigger.appendChild(text('span', '', 'Usage ' + compactTokens(aggregate?.total ?? usage.total) + ' tok', true));
    const state = createPanel(trigger, false);
    fillPanel(state, usage, aggregate, info);
    root.append(trigger, state.panel);
    container.insertBefore(root, container.querySelector(':scope > time'));
  }

  function render(turn, info) {
    if (!turn) return;
    turn.turnUsageInfo = { ...(turn.turnUsageInfo || {}), ...info };
    completionHeader(turn, turn.turnUsageInfo);
    const footer = turn.querySelector('.turn-actions');
    if (footer) usagePanel(footer, turn.turnUsageInfo);
  }
  // Background work can finish long after its initiating reply was rendered.
  // Keep the stored presentation facts and replace only the usage view.
  function update(turn, requestUsage) {
    if (!turn) return;
    turn.turnUsageInfo = { ...(turn.turnUsageInfo || {}), requestUsage };
    const footer = turn.querySelector('.turn-actions');
    if (footer) usagePanel(footer, turn.turnUsageInfo);
  }
  if (typeof document === 'object') {
    const dismiss = event => {
      if (openPanel?.matches(':popover-open') && !openPanel.contains(event.target)) openPanel.hidePopover();
    };
    // Transcript usage panels stay anchored to their message and close on
    // scroll. The composer aggregate follows the composer edge, so streaming
    // output and its automatic scroll must not dismiss it.
    document.addEventListener('scroll', event => {
      if (openPanel?.classList.contains('composer-turn-usage-panel')) return;
      dismiss(event);
    }, true);
    window.addEventListener('resize', () => {
      if (openPanel?.matches(':popover-open')) openPanel.hidePopover();
    });
  }
  // DSH-style composer stats dialogs (activity and usage) share one anchored
  // popover seat and one row layout. The renderer receives localized rows so
  // it never owns wording or numeric conventions.
  function createComposerStatPanel(trigger, kind) {
    const panel = document.createElement('div');
    panel.className = 'turn-usage-panel composer-turn-usage-panel';
    panel.popover = 'auto';
    panel.style.visibility = 'hidden';
    panel.id = 'turn-usage-' + ++nextId;
    panel.setAttribute('role', 'dialog');
    panel.tabIndex = -1;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', panel.id);
    trigger.popoverTargetElement = panel;
    const heading = document.createElement('div');
    heading.className = 'turn-usage-heading';
    const title = document.createElement('span');
    title.className = 'turn-usage-title';
    title.innerHTML = kind === 'activity' ? gaugeIcon : databaseIcon;
    const label = document.createElement('span');
    title.appendChild(label);
    const value = document.createElement('strong');
    heading.append(title, value);
    const details = document.createElement('dl');
    details.className = 'turn-usage-details composer-stat-details';
    panel.append(heading, details);
    panel.addEventListener('beforetoggle', event => {
      const opening = event.newState === 'open';
      trigger.setAttribute('aria-expanded', String(opening));
      if (opening) { openPanel = panel; panel.style.visibility = 'hidden'; }
      else if (openPanel === panel) openPanel = null;
    });
    panel.addEventListener('toggle', event => {
      if (event.newState !== 'open') return;
      positionPanel(panel, trigger);
      panel.getBoundingClientRect();
      panel.style.visibility = '';
    });
    document.body.appendChild(panel);
    return { panel, label, value, details };
  }

  function closeComposerStat(trigger, state) {
    trigger.setAttribute('aria-expanded', 'false');
    trigger.popoverTargetElement = null;
    trigger.removeAttribute('aria-haspopup');
    trigger.removeAttribute('aria-controls');
    if (state?.panel.matches(':popover-open')) state.panel.hidePopover();
  }

  function composerStat(trigger, config) {
    if (!trigger) return;
    let state = composerStatPanels.get(trigger);
    if (!config || !config.rows?.length) {
      closeComposerStat(trigger, state);
      return;
    }
    const kind = config.kind === 'activity' ? 'activity' : 'usage';
    if (!state || state.kind !== kind) {
      state?.panel.remove();
      state = { ...createComposerStatPanel(trigger, kind), kind };
      composerStatPanels.set(trigger, state);
    }
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', String(state.panel.matches(':popover-open')));
    trigger.setAttribute('aria-controls', state.panel.id);
    trigger.popoverTargetElement = state.panel;
    state.label.textContent = config.title;
    state.value.textContent = config.titleValue || '';
    state.value.hidden = !config.titleValue;
    state.panel.setAttribute('aria-label', config.title);
    state.details.replaceChildren();
    for (const row of config.rows) {
      const dt = document.createElement('dt'); dt.textContent = row.label;
      const dd = document.createElement('dd'); dd.textContent = row.value;
      state.details.append(dt, dd);
    }
    if (config.note) state.details.append(text('dt', 'turn-usage-note', config.note, true));
    if (state.panel.matches(':popover-open')) positionPanel(state.panel, trigger);
  }

  function composerActivity(trigger, config) {
    composerStat(trigger, config ? { ...config, kind: 'activity' } : null);
  }

  function composerUsage(trigger, config) {
    composerStat(trigger, config ? { ...config, kind: 'usage' } : null);
  }

  return { usageDetails, requestUsageDetails, conversationUsageDetails, render, update,
    composerActivity, composerUsage };
});
