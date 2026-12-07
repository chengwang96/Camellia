'use strict';

function createCalendarSettingsCollection({ edit, commit, repeatNames }) {
  const { calendarDay, calendarDaysInRange } = window.CamelliaTaskSchedule;
  const i18n = window.CamelliaI18n;
  const t = key => i18n.t(key);
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dateFrom = day => new Date(day + 'T00:00:00Z');
  const dayKey = date => date.toISOString().slice(0, 10);
  const localToday = (now = Date.now()) => calendarDay(now, localZone);
  let items = [], mode = 'list', selectedDay = null, openId = null, monthCache = null;

  function el(tag, className = '', value = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = value;
    return node;
  }
  function button(label, handler, className = '') {
    const node = el('button', className, t(label));
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }
  function translated(node, original, attribute = '') {
    if (attribute) {
      node.setAttribute(attribute, original);
      node.dataset.i18nAttrs = [node.dataset.i18nAttrs, attribute].filter(Boolean).join(' ');
    } else {
      node.textContent = original;
      node.dataset.i18n = '';
    }
    return node;
  }

  const element = el('div', 'calendar-collection');
  const toolbar = el('div', 'calendar-collection-toolbar');
  const toggle = translated(el('div', 'calendar-view-toggle'), 'Calendar view', 'aria-label');
  toggle.setAttribute('role', 'group');
  const list = translated(button('List', () => show('list')), 'List');
  const month = translated(button('Month', () => show('month')), 'Month');
  toggle.append(list, month);
  const search = el('input', 'calendar-search');
  search.type = 'search';
  translated(search, 'Search reminders', 'placeholder');
  translated(search, 'Search reminders', 'aria-label');
  search.addEventListener('input', () => render());
  const filter = translated(el('select', 'calendar-status-filter'), 'Reminder status', 'aria-label');
  for (const [value, label] of Object.entries({ all: 'All statuses', scheduled: 'To do', expired: 'Expired', paused: 'Paused', complete: 'Completed' })) {
    const option = translated(el('option'), label);
    option.value = value;
    filter.append(option);
  }
  filter.addEventListener('change', () => render());
  const create = el('button', 'calendar-primary calendar-settings-create');
  create.type = 'button';
  const plus = el('span', '', '＋');
  plus.setAttribute('aria-hidden', 'true');
  create.append(plus, translated(el('span'), 'New reminder'));
  toolbar.append(toggle, search, filter, create);
  const content = el('div', 'calendar-collection-content');
  element.append(toolbar, content);

  function show(next) {
    mode = next;
    selectedDay ??= localToday();
    openId = null;
    render();
  }

  function matchesSearch(item) {
    return item.text.toLocaleLowerCase(i18n.locale).includes(search.value.trim().toLocaleLowerCase(i18n.locale));
  }
  function listDay(item) {
    if (item.status === 'complete') return item.lastCompleted || item.day;
    if (item.status === 'paused') return item.day;
    if (item.expiredDay) return item.expiredDay;
    return item.pendingDay || (Number.isFinite(item.nextAt) ? calendarDay(item.nextAt, item.timeZone) : item.day);
  }
  function rowStatus(item, day, now) {
    if (item.status === 'complete' || day && item.completedDays?.includes(day)) return ['complete', 'Completed'];
    if (item.status === 'paused') return ['paused', 'Paused'];
    if (item.expiredDay && (!day || item.expiredDay === day)) return ['expired', 'Expired'];
    if (item.pendingDay && (!day || item.pendingDay === day)) return ['scheduled', 'Awaiting completion'];
    if (!day && item.completedDays?.includes(calendarDay(now, item.timeZone))) return ['complete', 'Today completed'];
    return ['scheduled', 'Scheduled event'];
  }
  function entry(item, day, formats) {
    const row = el('article', 'calendar-entry');
    row.dataset.calendarId = item.id;
    row.tabIndex = -1;
    const [status, label] = rowStatus(item, day, formats.now);
    const title = el('div', 'calendar-entry-title');
    const badge = el('span', 'calendar-entry-status', t(label));
    badge.dataset.state = status;
    title.append(el('h3', '', item.text), badge);
    const date = listDay(item);
    const dateLabel = (date.slice(0, 4) === formats.today.slice(0, 4) ? formats.short : formats.full).format(dateFrom(date));
    const time = (day ? '' : dateLabel + ' ') + item.time;
    const next = !day && item.status === 'scheduled' && !item.pendingDay && !item.expiredDay && item.repeat !== 'once' && Number.isFinite(item.nextAt);
    const when = next ? t('Next reminder {0}').replace('{0}', time) : time;
    const zone = item.timeZone === localZone ? '' : ' · ' + item.timeZone;
    const main = el('div', 'calendar-entry-main');
    main.append(title, el('div', 'calendar-entry-time', when + ' · ' + t(repeatNames[item.repeat]) + zone));

    const isOpen = openId === item.id;
    const actions = el('div', 'calendar-actions calendar-entry-actions');
    const completionDay = item.completableDay;
    if (completionDay && (!day || day === completionDay) && !item.completedDays?.includes(completionDay)) {
      const completionLabel = item.repeat === 'once' ? 'Mark complete'
        : item.completableEarly ? 'Complete next occurrence' : 'Complete this occurrence';
      actions.append(button(completionLabel,
        () => void commit('complete', { id: item.id, day: completionDay }), 'calendar-primary'));
    }
    const details = button(isOpen ? 'Hide details' : 'Details', () => {
      openId = isOpen ? null : item.id;
      render({ id: item.id });
    }, 'calendar-quiet');
    details.dataset.calendarDetails = '';
    details.setAttribute('aria-expanded', String(isOpen));
    actions.append(details);
    const line = el('div', 'calendar-entry-line');
    line.append(main, actions);
    row.append(line);
    if (isOpen) {
      const panel = el('div', 'calendar-entry-details');
      const history = [...(item.completedDays || [])].sort().reverse().map(day => formats.full.format(dateFrom(day)));
      const dates = new Intl.ListFormat(i18n.locale, { style: 'short', type: 'unit' }).format(history);
      panel.append(el('p', '', t('Time zone') + ' · ' + item.timeZone),
        el('p', 'calendar-history', t('Completion history') + ' · ' + (dates || t('None'))));
      if (item.expiredDay) panel.insertBefore(el('p', '', t('Missed occurrence') + ' · ' + formats.full.format(dateFrom(item.expiredDay))), panel.firstChild);
      if (item.status !== 'complete') {
        const controls = el('div', 'calendar-actions');
        const paused = item.status === 'paused';
        controls.append(button('Edit', () => edit(item)),
          button(paused ? 'Resume' : 'Pause', () => void commit(paused ? 'resume' : 'pause', { id: item.id })));
        panel.append(controls);
      }
      row.append(panel);
    }
    return row;
  }

  function renderList(formats) {
    const panel = el('div', 'calendar-entries');
    const rank = { scheduled: 1, expired: 2, paused: 3, complete: 4 };
    const group = item => item.expiredDay ? 2
      : item.status === 'scheduled' && item.pendingDay ? 0 : rank[item.status];
    const status = item => item.expiredDay ? 'expired' : item.status;
    const displayed = items.filter(item => matchesSearch(item) && (filter.value === 'all' || status(item) === filter.value))
      .map(item => {
        const order = group(item);
        const at = order === 1 && Number.isFinite(item.nextAt) ? item.nextAt : Date.parse(listDay(item) + 'T' + item.time + ':00Z');
        return { item, order, at };
      });
    displayed.sort((a, b) => a.order - b.order || a.at - b.at);
    if (!displayed.length) panel.append(el('p', 'calendar-collection-empty', t(items.length ? 'No matching reminders.' : 'No calendar reminders yet.')));
    for (const { item } of displayed) panel.append(entry(item, null, formats));
    return panel;
  }

  function monthStart(day, offset = 0) {
    const date = dateFrom(day);
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + offset);
    return dayKey(date);
  }
  function eventsForMonth(first, end, formats) {
    if (monthCache?.first === first && monthCache.today === formats.today && monthCache.items === items) return monthCache.events;
    const events = new Map();
    for (const item of [...items].sort((a, b) => a.time.localeCompare(b.time))) {
      for (const day of calendarDaysInRange(item, first, end, formats.now)) {
        if (!events.has(day)) events.set(day, []);
        events.get(day).push(item);
      }
    }
    monthCache = { first, today: formats.today, items, events };
    return events;
  }
  function selectDay(day, focusDay = true) {
    if (selectedDay !== day) openId = null;
    selectedDay = day;
    render({ focusDay });
  }

  function renderMonth(formats) {
    const first = monthStart(selectedDay);
    const end = monthStart(first, 1);
    const events = eventsForMonth(first, end, formats);
    const onDay = day => (events.get(day) || []).filter(matchesSearch);
    const shift = (offset, control) => {
      const next = monthStart(first, offset);
      selectDay(monthStart(formats.today) === next ? formats.today : next, false);
      content.querySelector(`[data-month-control="${control}"]`)?.focus({ preventScroll: true });
    };

    const title = formats.month.format(dateFrom(first));
    const heading = el('div', 'calendar-month-heading');
    const monthTitle = el('h2', '', title);
    monthTitle.setAttribute('aria-live', 'polite');
    const controls = el('div', 'calendar-month-controls');
    const previous = button('‹', () => shift(-1, 'previous'));
    previous.dataset.monthControl = 'previous';
    previous.setAttribute('aria-label', t('Previous month'));
    const next = button('›', () => shift(1, 'next'));
    next.dataset.monthControl = 'next';
    next.setAttribute('aria-label', t('Next month'));
    controls.append(previous, button('Today', () => selectDay(formats.today)), next);
    heading.append(monthTitle, controls);

    const grid = el('div', 'calendar-month-grid');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', title);
    const weekdayDate = dateFrom(first);
    const leading = (weekdayDate.getUTCDay() + 6) % 7;
    weekdayDate.setUTCDate(1 - leading);
    const last = dateFrom(end);
    last.setUTCDate(0);
    const length = last.getUTCDate();
    for (let i = 0; i < 7; i++) {
      const weekday = el('div', 'calendar-weekday', formats.weekday.format(weekdayDate));
      weekday.setAttribute('aria-hidden', 'true');
      grid.append(weekday);
      weekdayDate.setUTCDate(weekdayDate.getUTCDate() + 1);
    }
    for (let i = 0; i < Math.ceil((leading + length) / 7) * 7; i++) {
      const number = i - leading + 1;
      if (number < 1 || number > length) {
        const spacer = el('div', 'calendar-day-spacer');
        spacer.setAttribute('aria-hidden', 'true');
        grid.append(spacer);
        continue;
      }
      const day = first.slice(0, 8) + String(number).padStart(2, '0');
      const entries = onDay(day);
      const cell = button('', () => selectDay(day), 'calendar-day-cell');
      cell.tabIndex = day === selectedDay ? 0 : -1;
      cell.setAttribute('aria-pressed', String(day === selectedDay));
      cell.setAttribute('aria-label', formats.accessible.format(dateFrom(day)) + ', ' +
        (entries.length === 1 ? t('1 reminder') : t('{0} reminders').replace('{0}', entries.length)));
      if (day === formats.today) cell.setAttribute('aria-current', 'date');
      const markers = el('span', 'calendar-day-events');
      markers.setAttribute('aria-hidden', 'true');
      for (const item of entries.slice(0, 2)) {
        const marker = el('span', 'calendar-day-event', item.text);
        marker.dataset.state = rowStatus(item, day, formats.now)[0];
        markers.append(marker);
      }
      if (entries.length > 2) markers.append(el('span', 'calendar-day-more', '+' + (entries.length - 2)));
      cell.append(el('span', 'calendar-day-number', String(number)), markers);
      grid.append(cell);
    }
    grid.addEventListener('keydown', event => {
      const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
      if (!offset) return;
      event.preventDefault();
      const date = dateFrom(selectedDay);
      date.setUTCDate(date.getUTCDate() + offset);
      selectDay(dayKey(date));
    });

    const pane = el('section', 'calendar-month-pane');
    pane.append(heading, grid);
    const daily = el('section', 'calendar-day-pane calendar-entries');
    const dayTitle = el('div', 'calendar-day-heading');
    dayTitle.append(el('h2', '', formats.short.format(dateFrom(selectedDay))),
      el('span', '', formats.weekdayLong.format(dateFrom(selectedDay))));
    daily.append(dayTitle);
    const dayItems = onDay(selectedDay);
    if (!dayItems.length) daily.append(el('p', 'calendar-collection-empty', t(search.value.trim() ? 'No matching reminders.' : 'No reminders on this date.')));
    for (const item of dayItems) daily.append(entry(item, selectedDay, formats));
    const layout = el('div', 'calendar-month-layout');
    layout.append(pane, daily);
    return layout;
  }

  function render({ id, reveal = false, focusDay = false } = {}) {
    const active = document.activeElement;
    const focusedRowId = id || active?.closest('.calendar-entry')?.dataset.calendarId;
    const focusCell = focusDay || active?.classList.contains('calendar-day-cell');
    const isMonth = mode === 'month';
    list.setAttribute('aria-pressed', String(!isMonth));
    month.setAttribute('aria-pressed', String(isMonth));
    filter.hidden = isMonth;
    toolbar.classList.toggle('calendar-collection-month', isMonth);
    const now = Date.now();
    const format = options => new Intl.DateTimeFormat(i18n.locale, { ...options, timeZone: 'UTC' });
    const formats = { now, today: localToday(now), short: format({ month: 'short', day: 'numeric' }), full: format({ dateStyle: 'medium' }) };
    if (isMonth) Object.assign(formats, {
      month: format({ month: 'long', year: 'numeric' }), weekday: format({ weekday: 'short' }),
      weekdayLong: format({ weekday: 'long' }), accessible: format({ dateStyle: 'full' }),
    });
    content.replaceChildren(isMonth ? renderMonth(formats) : renderList(formats));
    if (element.closest('[hidden]')) return;
    const row = focusedRowId && [...content.querySelectorAll('[data-calendar-id]')]
      .find(node => node.dataset.calendarId === focusedRowId);
    if (reveal && row) {
      row.scrollIntoView({ block: 'nearest' });
      row.focus({ preventScroll: true });
    } else if (row) row.querySelector('[data-calendar-details]').focus({ preventScroll: true });
    else if (focusCell || focusedRowId && isMonth) content.querySelector('.calendar-day-cell[aria-pressed=true]')?.focus({ preventScroll: true });
    else if (focusedRowId) filter.focus({ preventScroll: true });
  }

  function update(nextItems, { focus, change }) {
    items = nextItems;
    const target = focus && items.find(item => item.id === focus);
    if (target) {
      mode = 'list';
      filter.value = 'all';
      search.value = '';
      openId = target.id;
    } else if (change?.action === 'create' || change?.action === 'update') {
      filter.value = 'all';
      search.value = '';
      if (mode === 'month' && change.day) selectedDay = change.day;
    }
    render({ id: target?.id || change?.id, reveal: !!target || change?.action === 'create' });
  }

  return { element, update, createButton: create, selectedDate: () => mode === 'month' ? selectedDay : null };
}
