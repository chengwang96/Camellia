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
