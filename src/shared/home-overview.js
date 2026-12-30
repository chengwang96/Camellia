'use strict';

const { replyState } = require('./chat-status');

// Desktop Home mirrors the phone workbench projection: running work first,
// then failures that still need attention, then the newest conversations across
// every harness. Keep this independent of Electron so the renderer and tests
// can use the same ordering rules.
function homeOverview({ conversations = [], workspaces = [], limit = 12 } = {}) {
  const rows = (Array.isArray(conversations) ? conversations : [])
    .filter(item => item && typeof item.id === 'string' && item.id && item.archivedAt == null)
    .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0) || left.id.localeCompare(right.id))
    .map(item => ({ ...item, failed: replyState(item.status) === 'failed',
      unread: (item.lastReplyAt || 0) > (item.replyReadAt || 0) }));
  const live = item => ['running', 'permission', 'question'].includes(item.activity);
  const attention = rows.filter(item => item.failed && !live(item));
  const running = rows.filter(item => live(item) || (!item.failed && item.backgroundTaskCount))
    .sort((left, right) => Number(['permission', 'question'].includes(right.activity)) - Number(['permission', 'question'].includes(left.activity)));
  const recent = rows.filter(item => !item.failed && !live(item) && !item.backgroundTaskCount);
  return {
    active: [...attention, ...running], recent: recent.slice(0, Math.max(1, limit)), total: recent.length,
    workspaces: (Array.isArray(workspaces) ? workspaces : []).map(workspace => ({
      id: workspace.id, name: workspace.name, path: workspace.path,
    })),
  };
}

module.exports = { homeOverview };
