'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { homeOverview } = require('../src/shared/home-overview');

test('desktop home keeps running work ahead of recency and marks unread replies', () => {
  const view = homeOverview({ limit: 2, conversations: [
    { id: 'open', title: 'Open', updatedAt: 100, lastReplyAt: 50, replyReadAt: 0 },
    { id: 'newer', title: 'Newer', updatedAt: 90, lastReplyAt: 80, replyReadAt: 0 },
    { id: 'running', title: 'Running', updatedAt: 1, activity: 'running' },
    { id: 'background', title: 'Background', updatedAt: 2, backgroundTaskCount: 1 },
    { id: 'older', title: 'Older', updatedAt: 10 },
  ] });
  assert.deepEqual(view.active.map(row => row.id), ['background', 'running']);
  assert.deepEqual(view.recent.map(row => row.id), ['open', 'newer']);
  assert.equal(view.total, 3);
  assert.equal(view.recent.find(row => row.id === 'open').unread, true);
  assert.equal(view.recent.find(row => row.id === 'newer').unread, true);
});

test('desktop home excludes archived and malformed rows without dropping the rest', () => {
  const view = homeOverview({ conversations: [
    { id: 'visible', title: 'Visible', updatedAt: 1 },
    { id: 'archived', title: 'Archived', archivedAt: 5, updatedAt: 9 },
    { title: 'No id', updatedAt: 10 },
    null,
  ] });
  assert.deepEqual(view.recent.map(row => row.id), ['visible']);
});

test('desktop home raises a terminal failure above running work and keeps it out of recent', () => {
  const view = homeOverview({ conversations: [
    { id: 'running', title: 'Running', updatedAt: 300, activity: 'running' },
    { id: 'failed', title: 'Quota exhausted', updatedAt: 200,
      status: { version: 1, state: 'failed', error: 'Usage limit reached' } },
    { id: 'recovered', title: 'Recovered', updatedAt: 100, lastReplyAt: 10,
      status: { version: 1, state: 'recovered' } },
  ] });
  assert.deepEqual(view.active.map(row => row.id), ['failed', 'running']);
  assert.equal(view.active[0].failed, true);
  assert.deepEqual(view.recent.map(row => row.id), ['recovered']);
});

test('desktop home reads a status object even on a cached snapshot that lacks a derived flag', () => {
  const view = homeOverview({ conversations: [
    { id: 'cached', title: 'Cached failure', updatedAt: 2,
      status: { version: 1, state: 'failed', error: 'Token expired' } },
    { id: 'idle', title: 'Idle', updatedAt: 1 },
  ] });
  assert.deepEqual(view.active.map(row => row.id), ['cached']);
  assert.equal(view.active[0].failed, true);
});

test('desktop home prioritizes a failure over background work and labels unknown work', () => {
  const view = homeOverview({ conversations: [
    { id: 'failed', title: 'Failed', updatedAt: 3, backgroundTaskCount: 2,
      status: { version: 1, state: 'failed', error: 'Quota exhausted' } },
    { id: 'unknown', title: 'Unknown', updatedAt: 2, backgroundTaskCount: 1, backgroundUnknown: true },
  ] });
  assert.deepEqual(view.active.map(row => row.id), ['failed', 'unknown']);
  assert.equal(view.active[0].failed, true);
  assert.equal(view.active[1].backgroundUnknown, true);
});
