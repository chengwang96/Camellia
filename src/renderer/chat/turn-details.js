'use strict';

// Settings and transcript chrome share the neutral DeepSeek Harness visual
// language. This module only presents normalized engine usage, never bills it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CamelliaTurnDetails = api;
})(typeof window === 'object' ? window : globalThis, function () {
  const databaseIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/></svg>';
  const chevron = '<svg class="completion-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>';
  let nextId = 0, openPanel = null;
  // The composer meter is redrawn by the run ticker and by each usage update.
  // Updating its text in place keeps an open popover, its focus and its
  // scroll position attached to the same DOM node.
  const composerPanels = new WeakMap();

  // Harness adapters normalize input_tokens as uncached input. Cache reads
  // and writes are separate buckets; counting them twice inflates the total.
  // An omitted bucket is unknown, whereas an explicitly reported zero is zero.
  function usageDetails(usage) {
    if (!usage) return null;
    const count = key => Number.isFinite(usage[key]) && usage[key] >= 0 ? usage[key] : null;
    const input = count('input_tokens'), output = count('output_tokens');
    const cacheRead = count('cache_read_input_tokens'), cacheWrite = count('cache_creation_input_tokens');
    if ([input, output, cacheRead, cacheWrite].every(value => value === null)) return null;
    const inputTotal = (input || 0) + (cacheRead || 0) + (cacheWrite || 0);
    return { input, output, cacheRead, cacheWrite, total: inputTotal + (output || 0),
      cacheHit: input !== null && cacheRead !== null ? (inputTotal ? cacheRead / inputTotal * 100 : 0) : null };
  }

  // A request total spans the initiating reply, later background follow-up
  // replies and native child agents. Child totals have no input/output split,
  // so they stay a single reported number rather than invented buckets.
  function requestUsageDetails(request) {
    if (!request) return null;
    const bucket = value => usageDetails(value) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const main = bucket(request.main), background = bucket(request.background);
    const backgroundTurns = Number.isFinite(request.background?.turns) && request.background.turns > 0 ? request.background.turns : 0;
    const childTasks = Number.isFinite(request.children?.tasks) && request.children.tasks > 0 ? request.children.tasks : 0;
    const childTokens = Number.isFinite(request.children?.tokens) && request.children.tokens > 0 ? request.children.tokens : 0;
    const add = (first, second) => first === null && second === null ? null : (first || 0) + (second || 0);
    const model = { input: add(main.input, background.input), output: add(main.output, background.output),
      cacheRead: add(main.cacheRead, background.cacheRead), cacheWrite: add(main.cacheWrite, background.cacheWrite) };
    const inputTotal = (model.input || 0) + (model.cacheRead || 0) + (model.cacheWrite || 0);
    model.total = inputTotal + (model.output || 0);
    model.cacheHit = model.input !== null && model.cacheRead !== null ? (inputTotal ? model.cacheRead / inputTotal * 100 : 0) : null;
    return { main, background, backgroundTurns, childTasks, childTokens, model,
      total: main.total + background.total + childTokens,
      breakdown: Boolean(backgroundTurns || childTasks) };
  }

  // Conversation-wide usage is the sum of every stored request. A request
  // already owns its background replies and child agents, so summing their
  // `total` values keeps each token counted once.
  function conversationUsageDetails(requests) {
    const buckets = ['input', 'output', 'cacheRead', 'cacheWrite'];
    const main = Object.fromEntries(buckets.map(name => [name, 0]));
    const background = Object.fromEntries(buckets.map(name => [name, 0]));
    let backgroundTurns = 0, childTasks = 0, childTokens = 0, requestsCount = 0, total = 0;
    for (const raw of Array.isArray(requests) ? requests : []) {
    // A request may arrive as a bare usage object (engines that report only a
    // call total). Treat it as its own main reply instead of dropping it.
    const request = requestUsageDetails(raw?.main || raw?.background ? raw : { main: raw });
      if (!request || !(request.total > 0)) continue;
      requestsCount += 1;
      for (const name of buckets) {
        main[name] += request.main[name] || 0;
        background[name] += request.background[name] || 0;
      }
      backgroundTurns += request.backgroundTurns;
      childTasks += request.childTasks;
      childTokens += request.childTokens;
      total += request.total;
    }
    if (!(total > 0)) return null;
    for (const bucket of [main, background]) {
      bucket.total = bucket.input + bucket.output + bucket.cacheRead + bucket.cacheWrite;
    }
    const model = Object.fromEntries(buckets.map(name => [name, main[name] + background[name]]));
    const inputTotal = model.input + model.cacheRead + model.cacheWrite;
    model.total = inputTotal + model.output;
    model.cacheHit = inputTotal ? model.cacheRead / inputTotal * 100 : 0;
    return { main, background, backgroundTurns, childTasks, childTokens, model,
      requests: requestsCount, total, breakdown: true };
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
    if (value < 1000) return String(value);
    return new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(value / (value < 1e6 ? 1000 : 1e6)) + (value < 1e6 ? 'K' : 'M');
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

  function usagePanel(container, info) {
    const own = usageDetails(info.usage);
    const request = requestUsageDetails(info.requestUsage);
    const conversation = info.conversationUsage || null;
    const aggregate = conversation || (request?.breakdown ? request : null);
    const usage = conversation ? conversation.model : request?.breakdown ? request.model : own;
    const total = conversation ? conversation.total : request?.breakdown ? request.total : own?.total;
    if (!usage || !Number.isFinite(total)) return;
    container.querySelector(':scope > .turn-usage')?.remove();
    const root = document.createElement('span'); root.className = 'turn-usage';
    // The conversation meter lives in a flex footer and should not stretch or
    // inherit the 28px transcript action height.
    root.classList.toggle('composer-turn-usage', container.matches?.('.composer-metrics-summary'));
    const trigger = document.createElement('button'); trigger.type = 'button'; trigger.className = 'turn-usage-trigger';
    trigger.innerHTML = databaseIcon;
    trigger.appendChild(text('span', '', 'Usage ' + compactTokens(total) + ' tok', true));
    trigger.setAttribute('aria-haspopup', 'dialog'); trigger.setAttribute('aria-expanded', 'false');
    const panel = document.createElement('div'); panel.className = 'turn-usage-panel'; panel.popover = 'auto';
    if (info.conversationUsage) panel.classList.add('composer-turn-usage-panel');
    panel.id = 'turn-usage-' + ++nextId; panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', conversation ? 'Conversation usage' : 'Turn usage'); panel.dataset.i18nAttrs = 'aria-label';
    panel.tabIndex = -1;
    trigger.setAttribute('aria-controls', panel.id); trigger.popoverTargetElement = panel;
    const heading = document.createElement('div'); heading.className = 'turn-usage-heading';
    const title = document.createElement('span'); title.innerHTML = databaseIcon;
    title.appendChild(text('span', '', conversation ? 'Conversation usage' : 'Turn usage', true));
    heading.append(title, text('strong', '', exactTokens(total))); panel.appendChild(heading);
    const details = document.createElement('dl'); details.className = 'turn-usage-details';
    const row = (name, value, className = '') => details.append(text('dt', '', name, true), text('dd', className, value));
    // Historical turns never borrow the currently selected model.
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
    panel.appendChild(details); root.append(trigger, panel);
    container.insertBefore(root, container.querySelector(':scope > time'));
    // The composer meter is itself the trigger; its click and state handlers
    // live in conversationUsage so the transcript panel stays independent.
    if (container.matches?.('.composer-metric')) {
      trigger.hidden = true;
      container.setAttribute('aria-controls', panel.id);
      container.popoverTargetElement = panel;
      return;
    }
    container.setAttribute('aria-controls', panel.id);
    container.popoverTargetElement = panel;
    panel.addEventListener('beforetoggle', event => {
      const opening = event.newState === 'open';
      trigger.setAttribute('aria-expanded', String(opening));
      if (opening) openPanel = panel;
      else if (openPanel === panel) openPanel = null;
    });
    panel.addEventListener('toggle', event => {
      if (event.newState === 'open') positionPanel(panel, trigger);
    });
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
    window.addEventListener('resize', dismiss);
  }
  // The conversation panel owns its own popover; keep its click behavior out of
  // the transcript panel's shared listeners.
  function bindConversationPanel(container) {
    const panel = container.querySelector(':scope > .turn-usage .turn-usage-panel');
    if (!panel) return;
    container.setAttribute('aria-controls', panel.id);
    container.popoverTargetElement = panel;
    panel.addEventListener('beforetoggle', event => {
      container.setAttribute('aria-expanded', String(event.newState === 'open'));
      if (event.newState === 'open') openPanel = panel;
      else if (openPanel === panel) openPanel = null;
    });
    panel.addEventListener('toggle', event => {
      if (event.newState === 'open') positionPanel(panel, container);
    });
  }
  // Replace only the readings; the popover host, trigger and listeners stay
  // alive while the agent streams or the run ticker redraws the meter.
  function updateConversationPanel(state, summary) {
    const { panel } = state;
    const usage = summary.model;
    const total = summary.total;
    const strong = panel.querySelector('.turn-usage-heading strong');
    if (strong) strong.textContent = exactTokens(total);
    const details = panel.querySelector('.turn-usage-details');
    if (!details) return;
    const rows = [];
    const add = (name, value, className = '') => rows.push([name, value, className]);
    if (usage.cacheHit !== null) add('Cache hit rate', new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(usage.cacheHit) + '%');
    add('Main reply', exactTokens(summary.main.total));
    if (summary.backgroundTurns) add('Background replies · ' + summary.backgroundTurns, exactTokens(summary.background.total));
    if (summary.childTasks) add('Subagents · ' + summary.childTasks, exactTokens(summary.childTokens));
    if (usage.input !== null) add('Uncached input', exactTokens(usage.input));
    if (usage.cacheRead !== null) add('Cache read', exactTokens(usage.cacheRead));
    if (usage.cacheWrite !== null) add('Cache write', exactTokens(usage.cacheWrite));
    if (usage.output !== null) add('Output', exactTokens(usage.output));
    const children = rows.map(([name, value, className]) => [
      text('dt', '', name, true), text('dd', className, value),
    ]).flat();
    details.replaceChildren(...children);
  }
  // The composer footer reuses the same accounting panel with a conversation
  // aggregate, so both entry points keep one set of labels and formatting.
  function conversationUsage(container, requests) {
    if (!container) return;
    const summary = conversationUsageDetails(requests);
    const existing = composerPanels.get(container);
    if (!summary) {
      existing?.root.remove();
      composerPanels.delete(container);
      container.onclick = null;
      container.removeAttribute('aria-controls');
      return;
    }
    if (existing) {
      updateConversationPanel(existing, summary);
      return;
    }
    usagePanel(container, { conversationUsage: summary });
    const panel = container.querySelector(':scope > .turn-usage .turn-usage-panel');
    const root = container.querySelector(':scope > .turn-usage');
    if (!panel || !root) return;
    panel.classList.add('composer-turn-usage-panel');
    composerPanels.set(container, { panel, root });
    bindConversationPanel(container, panel);
  }
  return { usageDetails, requestUsageDetails, conversationUsageDetails, render, update, conversationUsage };
});
