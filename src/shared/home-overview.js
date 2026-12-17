'use strict';

// Desktop Home mirrors the phone workbench projection: running work first,
// then the newest conversations across every harness. Keep this independent of
// Electron so the renderer and tests can use the same ordering rules.
function homeOverview({ conversations = [], workspaces = [], limit = 12 } = {}) {
  const rows = (Array.isArray(conversations) ? conversations : [])
    .filter(item => item && typeof item.id === 'string' && item.id && item.archivedAt == null)
    .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0) || left.id.localeCompare(right.id))
    .map(item => ({ ...item, unread: (item.lastReplyAt || 0) > (item.replyReadAt || 0) }));
  const active = rows.filter(item => item.activity || item.backgroundTaskCount);
  const recent = rows.filter(item => !active.includes(item));
  return {
    active, recent: recent.slice(0, Math.max(1, limit)), total: recent.length,
    workspaces: (Array.isArray(workspaces) ? workspaces : []).map(workspace => ({
      id: workspace.id, name: workspace.name, path: workspace.path,
    })),
  };
}

module.exports = { homeOverview };
