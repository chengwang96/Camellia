'use strict';

function createCalendarUI(root, api, { createButton = null, createCollection = null, sessionId = null } = {}) {
  const t = key => window.CamelliaI18n.t(key);
  let sequence = 0, pending = false, refreshPending = false, items = [], editing = null, selected = null;
  const currentSessionId = () => {
    const value = typeof sessionId === 'function' ? sessionId() : sessionId;
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  const scoped = payload => {
    const id = currentSessionId();
    return id ? { ...payload, sessionId: id } : payload;
  };
  function el(tag, value = '', className = '') {
    const node = document.createElement(tag);
    node.className = className; node.textContent = value;
    return node;
  }
  function button(label, handler, primary = false) {
    const node = el('button', t(label), primary ? 'btn-primary' : 'btn-secondary');
    node.type = 'button'; node.disabled = pending;
    node.addEventListener('click', handler);
    return node;
  }
  const error = el('p', '', 'calendar-error'); error.setAttribute('role', 'alert');
  const content = el('div');
  root.append(error, content);
  const repeatNames = { once: 'Does not repeat', daily: 'Every day', weekly: 'Weekly', monthly: 'Monthly' };
  const weekdayOrder = [1, 2, 3, 4, 5, 6, 0];
  const weekdayOf = day => new Date(day + 'T00:00:00Z').getUTCDay();
  const weekdaysOf = item => Array.isArray(item.weekdays) && item.weekdays.length
    ? item.weekdays : [weekdayOf(item.day)];
  const weekdayLabel = value => new Intl.DateTimeFormat(window.CamelliaI18n.locale, {
    timeZone: 'UTC', weekday: 'short',
  }).format(new Date(Date.UTC(2023, 0, 1 + value)));
  const repeatLabel = item => {
    const name = t(repeatNames[item.repeat]);
    if (item.repeat !== 'weekly') return name;
    const days = [...weekdaysOf(item)].sort((a, b) => weekdayOrder.indexOf(a) - weekdayOrder.indexOf(b));
    return name + ' · ' + days.map(weekdayLabel).join(window.CamelliaI18n.locale.startsWith('zh') ? '、' : ', ');
  };
  const collection = createCollection?.({ edit: editor, commit, repeatNames, repeatLabel });
  const newReminderButton = createButton ?? collection?.createButton;
  const displayTime = item => item.nextAt
    ? new Intl.DateTimeFormat(window.CamelliaI18n.locale, {
      timeZone: item.timeZone, dateStyle: 'medium', timeStyle: 'short',
    }).format(item.nextAt)
    : item.day + ' ' + item.time;

  async function commit(action, payload) {
    if (pending) return;
    pending = true; error.textContent = '';
    if (newReminderButton) newReminderButton.disabled = true;
    const controls = content.querySelectorAll(':is(button, input, textarea, select):enabled');
    for (const control of controls) control.disabled = true;
    const previous = items.find(item => item.id === payload.id);
    let change = null;
    try {
      const result = await api.calendarCommand(action, scoped(payload));
      if (!result.ok) throw new Error(result.error);
      const saved = action === 'create' ? result.items.at(-1) : result.items.find(item => item.id === payload.id);
      if (saved) change = { action, id: saved.id, day: previous?.day !== saved.day ? saved.day : null };
      sequence++; items = result.items; editing = null;
    } catch (cause) { error.textContent = cause.message; }
    finally {
      pending = false;
      if (newReminderButton) newReminderButton.disabled = false;
      for (const control of controls) control.disabled = false;
      render(change);
      if (refreshPending) {
        refreshPending = false;
        void refresh();
      }
    }
  }
  function editor(item) {
    editing = {};
    content.replaceChildren();
    const form = el('form', '', 'calendar-form');
    const name = el('textarea'); name.rows = 3; name.required = true; name.maxLength = 1000; name.value = item?.text || '';
    const date = el('input'); date.type = 'date'; date.required = true;
    const today = new Date();
    const localDay = value => new Date(value.getTime() - value.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const nextHour = new Date(today);
    nextHour.setHours(today.getHours() + 1, 0, 0, 0);
    date.value = item?.day || collection?.selectedDate() || localDay(collection ? nextHour : today);
    const defaultHour = collection && date.value === localDay(nextHour) ? Math.max(9, nextHour.getHours()) : 9;
    const time = el('input'); time.type = 'time'; time.required = true;
    time.value = item?.time || String(defaultHour).padStart(2, '0') + ':00';
    const zone = el('input'); zone.required = true; zone.value = item?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const repeat = el('select');
    for (const [value, label] of Object.entries(repeatNames)) {
      const option = el('option', t(label)); option.value = value; repeat.append(option);
    }
    repeat.value = item?.repeat || 'once';
    const weekdayField = el('fieldset', '', 'calendar-weekdays-field');
    const weekdayLegend = el('legend', t('Days of week'));
    const weekdayChoices = el('div', '', 'calendar-weekdays');
    const selectedWeekdays = new Set(item?.repeat === 'weekly' ? weekdaysOf(item) : [weekdayOf(date.value)]);
    for (const value of weekdayOrder) {
      const choice = el('label', '', 'calendar-weekday-choice');
      const checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.value = String(value);
      checkbox.checked = selectedWeekdays.has(value);
      choice.append(checkbox, el('span', weekdayLabel(value)));
      weekdayChoices.append(choice);
    }
    let pristineWeekdays = !item || item.repeat !== 'weekly';
    weekdayChoices.addEventListener('change', event => {
      if (!(event.target instanceof HTMLInputElement) || !event.target.checked) return;
      if (!pristineWeekdays) return;
      for (const input of weekdayChoices.querySelectorAll('input')) {
        if (input !== event.target) input.checked = false;
      }
      pristineWeekdays = false;
    });
    weekdayField.append(weekdayLegend, weekdayChoices);
    weekdayField.hidden = repeat.value !== 'weekly';
    repeat.addEventListener('change', () => { weekdayField.hidden = repeat.value !== 'weekly'; });
    const field = (label, control) => {
      const wrapper = el('label'); wrapper.append(el('span', t(label)), control); return wrapper;
    };
    const actions = el('div', '', 'calendar-actions');
    const save = el('button', t(collection ? 'Save' : 'Save task'), 'btn-primary'); save.type = 'submit';
    actions.append(button(collection ? 'Cancel' : 'Back to tasks', () => {
      const focusEditorTrigger = !selected && (!collection || !item);
      editing = null; error.textContent = ''; render(item && { id: item.id });
      if (focusEditorTrigger) (newReminderButton || content.querySelector('button'))?.focus();
    }), save);
    const fields = el('div', '', 'calendar-fields');
    fields.append(field('First date', date), field('Time of day', time), field('Repeat', repeat), field('Time zone', zone));
    form.append(el('h3', t(item ? 'Edit reminder' : 'New reminder')), field('Reminder text', name), fields, weekdayField, actions);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const weekdays = [...weekdayChoices.querySelectorAll('input:checked')].map(input => Number(input.value));
      if (repeat.value === 'weekly' && !weekdays.length) {
        error.textContent = t('Choose one or more weekdays');
        weekdayChoices.querySelector('input')?.focus();
        return;
      }
      void commit(item ? 'update' : 'create', {
        id: item?.id, text: name.value, day: date.value, time: time.value, timeZone: zone.value.trim(), repeat: repeat.value,
        ...(repeat.value === 'weekly' ? { weekdays } : {}),
      });
    });
    content.append(form); name.focus();
  }
  function render(change = null) {
    if (editing || pending) return;
    const focus = items.some(item => item.id === selected) ? selected : null;
    if (collection) {
      if (content.firstElementChild !== collection.element) content.replaceChildren(collection.element);
      collection.update(items, { focus, change });
      if (focus) selected = null;
      return;
    }
    content.replaceChildren();
    if (!createButton) {
      const header = el('div', '', 'calendar-toolbar');
      header.append(button('New reminder', () => editor(null), true));
      content.append(header);
    }
    const list = el('div', '', 'calendar-list');
    content.append(list);
    if (!items.length) list.append(el('p', t('No calendar reminders yet.'), 'calendar-empty'));
    const priority = item => item.status === 'complete' ? 3 : item.status === 'paused' ? 2 : item.expiredDay ? 1 : 0;
    for (const item of [...items].sort((a, b) => priority(a) - priority(b) || (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))) {
      const row = el('article', '', 'calendar-card'); row.tabIndex = -1;
      const state = item.status === 'complete' ? 'Completed' : item.status === 'paused' ? 'Paused'
        : item.expiredDay ? 'Expired' : item.pendingDay ? 'Awaiting completion'
          : item.lastCompleted ? 'Occurrence completed' : 'Scheduled event';
      const header = el('div', '', 'calendar-meta');
      const badge = el('strong', t(state)); badge.dataset.state = item.expiredDay ? 'expired' : item.status;
      header.append(badge, el('span', displayTime(item) + ' · ' + repeatLabel(item)));
      row.append(header, el('p', item.text, 'calendar-title'));
      const controls = el('div', '', 'calendar-actions');
      if (item.status !== 'complete') {
        controls.append(button(item.status === 'paused' ? 'Resume' : 'Pause',
          () => void commit(item.status === 'paused' ? 'resume' : 'pause', { id: item.id })));
        controls.append(button('Edit task', () => editor(item)));
        const day = item.completableDay;
        if (day) controls.append(button(item.completableEarly ? 'Complete next occurrence' : 'Mark complete',
          () => void commit('complete', { id: item.id, day }), true));
      }
      const details = el('details');
      details.append(el('summary', t('Task details')), el('p', t('Time zone') + ' · ' + item.timeZone));
      if (item.expiredDay) details.append(el('p', t('Missed occurrence') + ' · ' + item.expiredDay));
      if (item.completedDays.length) details.append(el('p', t('Completion history') + ' · ' + item.completedDays.join(', ')));
      row.append(controls, details);
      if (focus === item.id) {
        details.open = true;
        queueMicrotask(() => { row.scrollIntoView({ block: 'nearest' }); row.focus({ preventScroll: true }); });
      }
      list.append(row);
    }
    if (focus) selected = null;
  }
  async function refresh(focus = null) {
    if (focus) selected = focus;
    if (pending) { refreshPending = true; return; }
    const ticket = ++sequence;
    try {
      const scope = currentSessionId();
      const result = await api.calendarCommand('list', scope ? { sessionId: scope } : undefined);
      if (ticket !== sequence) return;
      if (pending) { refreshPending = true; return; }
      if (!result.ok) throw new Error(result.error);
      items = result.items;
      render();
    } catch (cause) { if (ticket === sequence) error.textContent = cause.message; }
  }
  newReminderButton?.addEventListener('click', () => {
    if (pending) return;
    if (editing) content.querySelector('textarea')?.focus();
    else editor(null);
  });
  window.addEventListener('camellia:language', () => render());
  return { refresh };
}
