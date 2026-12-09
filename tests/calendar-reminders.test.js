'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CalendarReminders } = require('../src/main/calendar-reminders');
const { calendarDaysInRange } = require('../src/shared/task-schedule');

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'camellia-calendar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = Date.parse('2026-11-30T00:00:00Z');
  const notices = [];
  const options = { file: path.join(dir, 'calendar.json'), now: () => now,
    notify: item => notices.push(item), change() {}, report(error) { throw error; },
    setTimer: () => 1, clearTimer() {} };
  const create = (system, repeat, fields) => system.command('create', {
    text: repeat, day: '2026-12-01', time: '09:00', timeZone: 'Asia/Hong_Kong', repeat, ...fields,
  }).at(-1);
  return { create, open: () => new CalendarReminders(options), notices, at: value => { now = Date.parse(value); } };
}

test('restart delivers outstanding reminders while preserving a user pause', t => {
  const f = fixture(t), first = f.open();
  const daily = f.create(first, 'daily'), once = f.create(first, 'once');
  first.command('pause', { id: daily.id });
  first.stop();
  f.at('2026-12-01T02:00:00Z');
  const restarted = f.open();
  restarted.tick(); restarted.tick();
  assert.deepEqual(f.notices.map(item => item.id), [once.id]);
  assert.equal(restarted.list().find(item => item.id === daily.id).status, 'paused');
  restarted.command('complete', { id: once.id, day: '2026-12-01' });
  assert.equal(f.open().list().find(item => item.id === once.id).status, 'complete');
});

test('repeat completion affects one date and duplicate actions cannot mark the next occurrence', t => {
  const f = fixture(t), system = f.open(), item = f.create(system, 'weekly');
  f.at('2026-12-01T00:45:00Z');
  assert.equal(system.list()[0].completableDay, '2026-12-01');
  system.command('complete', { id: item.id, day: '2026-12-01' });
  system.command('complete', { id: item.id, day: '2026-12-01' });
  f.at('2026-12-01T03:00:00Z'); system.tick();
  assert.equal(f.notices.length, 0);
  f.at('2026-12-08T01:00:00Z'); system.tick();
  assert.equal(f.notices[0].pendingDay, '2026-12-08');
  assert.deepEqual(system.list()[0].completedDays, ['2026-12-01']);
  assert.equal(system.list()[0].status, 'scheduled');
});

test('recurring reminders can complete their next occurrence early without moving the anchor', t => {
  const f = fixture(t), system = f.open();
  const item = f.create(system, 'monthly', { day: '2026-12-16' });
  const [pending] = system.list();

  assert.equal(pending.completableDay, '2026-12-16');
  assert.equal(pending.completableEarly, true);
  assert.deepEqual(system.command('complete', { id: item.id, day: '2026-12-17' })[0].completedDays, []);

  const [completed] = system.command('complete', { id: item.id, day: '2026-12-16' });
  assert.deepEqual(completed.completedDays, ['2026-12-16']);
  assert.equal(completed.lastCompleted, '2026-12-16');
  assert.equal(completed.nextAt, Date.parse('2027-01-16T01:00:00Z'));
  assert.equal(completed.completableDay, '2027-01-16');
  assert.equal(completed.completableEarly, true);

  f.at('2026-12-16T01:00:00Z'); system.tick();
  assert.equal(f.notices.length, 0);
  f.at('2027-01-16T01:00:00Z'); system.tick();
  assert.equal(f.notices[0].pendingDay, '2027-01-16');
});

test('a stale recurring occurrence cannot be completed as an early upcoming occurrence', t => {
  const f = fixture(t), system = f.open();
  f.create(system, 'daily');
  f.at('2026-12-02T03:00:00Z');

  const [stale] = system.list();
  assert.equal(stale.status, 'scheduled');
  assert.equal(stale.expiredDay, '2026-12-01');
  assert.equal(stale.expired, true);
  assert.equal(stale.completableDay, null);
  assert.equal(stale.completableEarly, false);
  assert.deepEqual(system.command('complete', { id: stale.id, day: '2026-12-01' })[0].completedDays, []);
});

test('one-time reminders expire after their local date while same-day reminders stay completable', t => {
  const f = fixture(t), system = f.open(), once = f.create(system, 'once');
  assert.equal(system.list()[0].expiredDay, null);
  assert.equal(system.list()[0].expired, false);
  f.at('2026-12-01T02:00:00Z');
  assert.equal(system.list()[0].expiredDay, null);
  f.at('2026-12-02T02:00:00Z');
  const [expired] = system.list();
  assert.equal(expired.status, 'scheduled');
  assert.equal(expired.expiredDay, '2026-12-01');
  assert.equal(expired.completableDay, null);
  assert.deepEqual(system.command('complete', { id: once.id, day: '2026-12-01' })[0].completedDays, []);
});

test('early completion is limited to monthly recurring reminders', t => {
  const f = fixture(t), system = f.open();
  const weekly = f.create(system, 'weekly', { day: '2026-12-07' });

  const [upcoming] = system.list();
  assert.equal(upcoming.completableDay, null);
  assert.equal(upcoming.completableEarly, false);
  assert.deepEqual(system.command('complete', { id: weekly.id, day: '2026-12-07' })[0].completedDays, []);
});

test('monthly recurrence keeps its original anchor and skips stale recurring reminders', t => {
  const f = fixture(t), system = f.open();
  f.create(system, 'monthly', { day: '2026-12-31' });
  f.at('2027-01-01T03:00:00Z'); system.tick();
  assert.equal(f.notices.length, 0);
  assert.equal(system.list()[0].nextAt, Date.parse('2027-01-31T01:00:00Z'));
  assert.deepEqual([...calendarDaysInRange(system.list()[0], '2027-02-01', '2027-03-01', Date.parse('2027-01-01T03:00:00Z'))], ['2027-02-28']);
  f.at('2027-01-31T01:00:00Z'); system.tick();
  assert.equal(system.list()[0].nextAt, Date.parse('2027-02-28T01:00:00Z'));
  f.at('2027-02-28T01:00:00Z'); system.tick();
  assert.equal(system.list()[0].nextAt, Date.parse('2027-03-31T01:00:00Z'));
});

test('weekly reminders can run on several weekdays from one record', t => {
  const f = fixture(t), system = f.open();
  const item = f.create(system, 'weekly', { day: '2026-12-02', time: '20:00', weekdays: [1, 3, 5] });
  assert.deepEqual(system.list()[0].weekdays, [1, 3, 5]);
  assert.equal(system.list()[0].nextAt, Date.parse('2026-12-02T12:00:00Z'));

  f.at('2026-12-02T12:00:00Z'); system.tick();
  assert.equal(system.list()[0].pendingDay, '2026-12-02');
  assert.equal(system.list()[0].nextAt, Date.parse('2026-12-04T12:00:00Z'));
  system.command('complete', { id: item.id, day: '2026-12-02' });
  assert.equal(system.list()[0].nextAt, Date.parse('2026-12-04T12:00:00Z'));

  f.at('2026-12-04T12:00:00Z'); system.tick();
  assert.equal(system.list()[0].pendingDay, '2026-12-04');
  system.command('complete', { id: item.id, day: '2026-12-04' });
  assert.equal(system.list()[0].nextAt, Date.parse('2026-12-07T12:00:00Z'));
});

test('month projections include every weekday in a multi-day weekly reminder', t => {
  const f = fixture(t), system = f.open(), now = '2026-12-01T00:00:00Z';
  f.at(now);
  const [event] = [f.create(system, 'weekly', { day: '2026-11-30', time: '20:00', weekdays: [1, 3, 5] })];
  assert.deepEqual([...calendarDaysInRange(event, '2026-11-01', '2026-12-12', Date.parse(now))],
    ['2026-12-02', '2026-12-04', '2026-12-07', '2026-12-09', '2026-12-11']);
});

test('weekly reminders without weekdays keep their original weekday', t => {
  const f = fixture(t), system = f.open();
  f.create(system, 'weekly');
  assert.equal(system.list()[0].weekdays, undefined);
  assert.equal(system.list()[0].nextAt, Date.parse('2026-12-01T01:00:00Z'));
});

test('weekly weekday edits preserve prior completion history', t => {
  const f = fixture(t), system = f.open();
  const item = f.create(system, 'weekly', { day: '2026-11-30' });
  f.at('2026-11-30T13:00:00Z'); system.tick();
  system.command('complete', { id: item.id, day: '2026-11-30' });
  const [saved] = system.command('update', {
    ...system.list()[0], weekdays: [1, 3, 5],
  });
  assert.deepEqual(saved.completedDays, ['2026-11-30']);
  assert.equal(saved.lastCompleted, '2026-11-30');
  assert.equal(saved.nextAt, Date.parse('2026-12-02T01:00:00Z'));
});

test('invalid weekday selections are rejected', t => {
  const f = fixture(t), system = f.open();
  const base = { text: 'Brush', day: '2026-11-30', time: '09:00', timeZone: 'Asia/Hong_Kong', repeat: 'weekly' };
  for (const weekdays of [[], [7], [1, 1.5], '1,3'])
    assert.throws(() => system.command('create', { ...base, weekdays }), /weekdays/);
  assert.equal(system.list().length, 0);
});

test('month projections keep history and skip an occurrence at a nonexistent local time', t => {
  const f = fixture(t), system = f.open(), now = '2026-03-06T12:00:00Z';
  f.at(now);
  const item = f.create(system, 'daily', { day: '2026-03-05', time: '02:30', timeZone: 'America/New_York' });
  const event = { ...item, completedDays: ['2026-03-05'], pendingDay: '2026-03-06' };
  const dates = status => [...calendarDaysInRange({ ...event, status }, '2026-03-01', '2026-03-10', Date.parse(now))];
  assert.deepEqual(dates('scheduled'), ['2026-03-05', '2026-03-06', '2026-03-07', '2026-03-09']);
  assert.deepEqual(dates('paused'), ['2026-03-05']);
});

test('editing a delivered reminder preserves its pending occurrence', t => {
  const f = fixture(t), system = f.open(), item = f.create(system, 'once');
  f.at('2026-12-01T01:01:00Z');
  system.tick();
  const [saved] = system.command('update', { ...item, text: 'Bring the coupon' });
  assert.equal(saved.text, 'Bring the coupon');
  assert.equal(saved.pendingDay, '2026-12-01');
  assert.equal(saved.nextAt, null);
  assert.equal(f.open().list()[0].completableDay, '2026-12-01');
});

test('calendar reminders stay isolated by conversation while settings retain a global view', t => {
  const f = fixture(t), system = f.open();
  const base = { day: '2026-12-01', time: '09:00', timeZone: 'Asia/Hong_Kong', repeat: 'once' };
  const first = system.command('create', { ...base, sessionId: 'session-a', text: 'Water the plants' }).at(-1);
  const second = system.command('create', { ...base, sessionId: 'session-b', text: 'Send the report' }).at(-1);
  const global = system.command('create', { ...base, text: 'No conversation owner' }).at(-1);

  assert.deepEqual(system.list('session-a').map(item => item.id), [first.id]);
  assert.deepEqual(system.list('session-b').map(item => item.id), [second.id]);
  assert.deepEqual(system.list().map(item => item.id), [first.id, second.id, global.id]);
  assert.equal(system.list('session-a')[0].sessionId, 'session-a');
  assert.equal(system.list().find(item => item.id === global.id).sessionId, undefined);

  assert.throws(() => system.command('pause', { id: first.id, sessionId: 'session-b' }), /Calendar item not found/);
  system.command('pause', { id: first.id, sessionId: 'session-a' });
  assert.equal(system.list('session-a')[0].status, 'paused');
  assert.equal(system.list('session-b')[0].status, 'scheduled');

  const third = system.command('create', { ...base, sessionId: 'session-a', text: 'Close the windows' }).at(-1);
  f.at('2026-12-01T01:01:00Z'); system.tick();
  system.command('complete', { id: third.id, sessionId: 'session-a', day: '2026-12-01' });
  const settled = system.command('complete', { id: third.id, sessionId: 'session-a', day: '2026-12-01' });
  assert.deepEqual(settled.map(item => item.id).sort(), [first.id, third.id].sort());

  const updated = system.command('update', { ...second, text: 'Send the final report' }).find(item => item.id === second.id);
  assert.equal(updated.sessionId, 'session-b');
  assert.equal(f.open().list('session-b')[0].text, 'Send the final report');
});

test('external calendar edits reload in place and preserve conversation ownership', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'camellia-calendar-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'calendar.json');
  const now = Date.parse('2026-11-30T00:00:00Z');
  const existing = {
    id: 'reload-existing', sessionId: 'session-a', status: 'scheduled', text: 'Existing reminder',
    day: '2026-12-01', repeat: 'once', time: '09:00', timeZone: 'Asia/Hong_Kong',
    completedDays: [], nextAt: Date.parse('2026-12-01T01:00:00Z'),
  };
  writeFileSync(file, JSON.stringify([existing]));
  let watcher, unwatchCalls = 0, changes = 0;
  const system = new CalendarReminders({
    file, now: () => now, notify() {}, change() { changes++; }, report(error) { throw error; },
    setTimer: () => 1, clearTimer() {}, watch: true, watchInterval: 20,
    watchFile: (_target, _options, callback) => { watcher = callback; },
    unwatchFile: () => { unwatchCalls++; },
  });

  const added = { ...existing, id: 'reload-added', sessionId: undefined, text: 'Added outside Camellia' };
  writeFileSync(file, JSON.stringify([{ ...existing, sessionId: undefined }, added]));
  watcher({ mtimeMs: 2, size: 2 }, { mtimeMs: 1, size: 1 });

  assert.equal(changes, 1);
  assert.deepEqual(system.list('session-a').map(item => item.id), ['reload-existing', 'reload-added']);
  assert.equal(system.list('session-a')[0].sessionId, 'session-a');
  assert.equal(system.list('session-a')[1].sessionId, 'session-a');
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].sessionId, 'session-a');
  assert.equal(JSON.parse(readFileSync(file, 'utf8'))[1].sessionId, 'session-a');

  const current = JSON.parse(readFileSync(file, 'utf8'));
  const other = { ...existing, id: 'reload-other', sessionId: 'session-b', text: 'Other conversation' };
  const unowned = { ...existing, id: 'reload-unowned', sessionId: undefined, text: 'Ambiguous owner' };
  writeFileSync(file, JSON.stringify([...current, other, unowned]));
  watcher({ mtimeMs: 3, size: 3 }, { mtimeMs: 2, size: 2 });
  assert.equal(changes, 2);
  assert.equal(system.list().find(item => item.id === 'reload-unowned').sessionId, undefined);

  system.stop();
  system.stop();
  assert.equal(unwatchCalls, 1);
});
