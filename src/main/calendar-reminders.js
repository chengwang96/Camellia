'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { readJson, writeJson } = require('../shared/json-store');
const { normalizeSchedule, calendarDay, nextCalendarRun } = require('../shared/task-schedule');

function normalizeWeekdays(value) {
  if (value == null) return null;
  if (!Array.isArray(value) || !value.length || value.length > 7
      || value.some(entry => !Number.isInteger(entry) || entry < 0 || entry > 6))
    throw new Error('Choose one or more weekdays');
  return [...new Set(value)].sort((a, b) => a - b);
}

class CalendarReminders {
  constructor({ file, notify, change, report, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    watch = false, watchInterval = 750, watchFile = fs.watchFile, unwatchFile = fs.unwatchFile }) {
    Object.assign(this, { file, notify, change, report, now, setTimer, clearTimer,
      watch, watchInterval, watchFile, unwatchFile });
    this.timer = null;
    this.watching = false;
    this.items = readJson(file, []);
    if (!Array.isArray(this.items)) throw new Error('Invalid calendar records');
    if (watch) this.startWatching();
  }
  completionFor(item) {
    if (item.status === 'complete') return { day: null, early: false };
    if (item.pendingDay) return { day: item.pendingDay, early: false };
    if (item.repeat === 'once') {
      return { day: item.day < calendarDay(this.now(), item.timeZone) ? null : item.day, early: false };
    }
    if (!Number.isFinite(item.nextAt)) return { day: null, early: false };
    const today = calendarDay(this.now(), item.timeZone);
    const next = calendarDay(item.nextAt, item.timeZone);
    if (next < today || (item.status !== 'scheduled' && next !== today)) return { day: null, early: false };
    if (next > today && item.repeat !== 'monthly') return { day: null, early: false };
    return { day: next, early: next > today };
  }
  expiredOccurrence(item, now = this.now()) {
    if (item.status !== 'scheduled') return null;
    const today = calendarDay(now, item.timeZone);
    if (item.repeat === 'once') return item.day < today ? item.day : null;
    if (item.pendingDay) return item.pendingDay < today ? item.pendingDay : null;
    if (Number.isFinite(item.nextAt) && item.nextAt <= now) {
      const due = calendarDay(item.nextAt, item.timeZone);
      if (due < today) return due;
    }
    return null;
  }
  completableDay(item) {
    return this.completionFor(item).day;
  }
  list(sessionId = null) {
    return this.items
      .filter(item => !sessionId || item.sessionId === sessionId)
      .map(item => {
        const completion = this.completionFor(item);
        const expiredDay = this.expiredOccurrence(item);
        return { ...structuredClone(item), completableDay: completion.day, completableEarly: completion.early,
          expiredDay, expired: Boolean(expiredDay) };
      });
  }
  save(items) {
    writeJson(this.file, items);
    this.items = items;
    this.change();
    this.arm();
  }
  startWatching() {
    if (!this.watch || this.watching) return;
    this.watching = true;
    this.watchFile(this.file, { interval: this.watchInterval }, (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) return;
      this.reload();
    });
  }
  stopWatching() {
    if (!this.watching) return;
    this.watching = false;
    this.unwatchFile(this.file);
  }
  reload() {
    let items;
    try {
      items = readJson(this.file, []);
      if (!Array.isArray(items)) throw new Error('Invalid calendar records');
    } catch (error) {
      this.report(error);
      return false;
    }
    const owners = new Map(this.items.filter(item => item?.id && item.sessionId).map(item => [item.id, item.sessionId]));
    let restored = false;
    items = items.map(item => {
      if (!item || item.sessionId || !owners.has(item.id)) return item;
      restored = true;
      return { ...item, sessionId: owners.get(item.id) };
    });
    const ownerSessionIds = new Set(items.map(item => item?.sessionId).filter(Boolean));
    if (ownerSessionIds.size === 1) {
      const ownerSessionId = ownerSessionIds.values().next().value;
      items = items.map(item => {
        if (!item || item.sessionId) return item;
        restored = true;
        return { ...item, sessionId: ownerSessionId };
      });
    }
    if (JSON.stringify(items) === JSON.stringify(this.items)) return false;
    this.items = items;
    if (restored) {
      try { writeJson(this.file, items); } catch (error) { this.report(error); }
    }
    this.change();
    this.arm();
    return true;
  }
  command(action, value = {}) {
    const sessionId = typeof value.sessionId === 'string' && value.sessionId.trim() ? value.sessionId.trim() : null;
    if (action === 'list') return this.list(sessionId);
    const previous = this.items.find(item => item.id === value.id && (!sessionId || item.sessionId === sessionId));
    if (action !== 'create' && !previous) throw new Error('Calendar item not found');
    let item;
    if (action === 'create' || action === 'update') {
      if (previous?.status === 'complete') throw new Error('This calendar item is already complete');
      const text = typeof value.text === 'string' ? value.text.trim() : '';
      const { day, repeat } = value;
      if (!text || text.length > 1000) throw new Error('Enter reminder text (up to 1000 characters)');
      if (!['once', 'daily', 'weekly', 'monthly'].includes(repeat)) throw new Error('Invalid repeat rule');
      const stamp = /^\d{4}-\d{2}-\d{2}$/.test(day ?? '') ? Date.parse(day + 'T00:00:00Z') : NaN;
      if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0, 10) !== day) throw new Error('Invalid reminder date');
      const schedule = normalizeSchedule({ scheduleType: 'daily', dailyTime: value.time, timeZone: value.timeZone });
      const weekdays = repeat === 'weekly' ? normalizeWeekdays(value.weekdays) : null;
      const sameWeekdays = (previous?.weekdays || null)?.join() === (weekdays || null)?.join();
      if (previous?.day === day && previous.repeat === repeat && previous.time === schedule.time && previous.timeZone === schedule.timeZone
          && sameWeekdays) {
        item = { ...previous, text };
      } else {
        const ownerSessionId = sessionId ?? previous?.sessionId ?? null;
        // A weekly selection may not include the first date's weekday. Use
        // that date's next selected weekday as the anchor, so conversion from
        // an already-delivered one-time reminder can still schedule forward.
        item = { id: previous?.id ?? randomUUID(), status: previous?.status ?? 'scheduled',
          text, day, repeat, time: schedule.time, timeZone: schedule.timeZone,
          completedDays: previous?.completedDays ?? [], lastCompleted: previous?.lastCompleted,
          ...(weekdays ? { weekdays } : {}),
          ...(ownerSessionId ? { sessionId: ownerSessionId } : {}) };
        // A delivered occurrence cannot seed the next repeat. Keeping the
        // pending day would make nextCalendarRun discard its only target.
        if (previous?.pendingDay) delete item.pendingDay;
        if (previous?.lastDelivered) delete item.lastDelivered;
        item.nextAt = nextCalendarRun(item, this.now());
      }
    } else {
      if (previous.status === 'complete') return this.list(sessionId);
      item = { ...previous };
      if (action === 'pause' && item.status === 'scheduled') item.status = 'paused';
      else if (action === 'resume' && item.status === 'paused') item.status = 'scheduled';
      else if (action === 'complete') {
        const day = this.completableDay(item);
        // A repeated click cannot complete an occurrence that has not fired.
        if (!day || day !== value.day || item.completedDays.includes(day)) return this.list(sessionId);
        item.completedDays = [...item.completedDays, day];
        item.lastCompleted = day;
        item.pendingDay = null;
        if (item.repeat === 'once') { item.status = 'complete'; item.nextAt = null; }
        else item.nextAt = nextCalendarRun(item, this.now());
      } else throw new Error('Invalid calendar operation');
    }
    this.save(previous ? this.items.map(entry => entry === previous ? item : entry) : [...this.items, item]);
    return this.list(sessionId);
  }
  arm(delay) {
    this.stop();
    const next = Math.min(...this.items.filter(item => item.status === 'scheduled' && Number.isFinite(item.nextAt)).map(item => item.nextAt));
    if (!Number.isFinite(next)) return;
    this.timer = this.setTimer(() => this.tick(), delay ?? Math.max(0, Math.min(60000, next - this.now())));
  }
  tick() {
    const notifications = [];
    try {
      const now = this.now();
      const items = this.items.map(item => {
        if (item.status !== 'scheduled' || !Number.isFinite(item.nextAt) || item.nextAt > now) return item;
        const occurrence = calendarDay(item.nextAt, item.timeZone);
        const changed = { ...item, lastDelivered: occurrence };
        changed.nextAt = item.repeat === 'once' ? null : nextCalendarRun(changed, now);
        // Reopening after days away sends an outstanding one-time reminder once
        // and skips stale recurring reminders, retaining the next calendar date.
        if (item.repeat === 'once' || occurrence === calendarDay(now, item.timeZone)) {
          changed.pendingDay = occurrence;
          notifications.push(changed);
        }
        return changed;
      });
      if (items.some((item, index) => item !== this.items[index])) this.save(items);
      else this.arm();
    } catch (error) { this.report(error); this.arm(60000); return; }
    for (const item of notifications) {
      try { this.notify(item); } catch (error) { this.report(error); }
    }
  }
  stop() {
    this.stopWatching();
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }
}

module.exports = { CalendarReminders };
