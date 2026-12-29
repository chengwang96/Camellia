'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validSessionId } = require('./claude-history');

function directoryExists(folder) {
  try { return Boolean(folder) && fs.statSync(folder).isDirectory(); }
  catch { return false; }
}

// The moved folder may already be missing. Resolve its existing ancestors so
// aliases such as macOS /var and /private/var still identify the same folder.
function canonicalWorkspacePath(folder) {
  let ancestor = path.resolve(folder);
  const suffix = [];
  for (;;) {
    try { return path.join(fs.realpathSync(ancestor), ...suffix); }
    catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return path.resolve(folder);
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

// Match path components so relocating "project" never changes "project-other".
function relocatedWorkspaceCwd(cwd, previousPath, nextPath) {
  if (!cwd || !previousPath || !path.isAbsolute(cwd) || !path.isAbsolute(previousPath)) return null;
  const relative = path.relative(canonicalWorkspacePath(previousPath), canonicalWorkspacePath(cwd));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
  return path.join(nextPath, relative);
}

function createSessionWorkspaces({ history, loadConfig, saveConfig, metaKey, settingsKey, standaloneCwd, getSession, onDetach, fixedCwd = false }) {
async function listSessions({ limits = {}, activeSessionId = null } = {}) {
  const entries = [...await history.list()].sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
  const config = loadConfig();
  const meta = sessionMeta(config);
  const settings = config[settingsKey] || {};
  const workspaceById = new Map(meta.workspaces.map(w => [w.id, w]));
  const groups = new Map([['pinned', []], ['recent', []], ...meta.workspaces.map(w => [w.id, []])]);
  const counts = new Map();
  const seen = new Set();
  let active;
  for (const entry of entries) {
    if (seen.has(entry.id) || meta.archived[entry.id]) continue;
    seen.add(entry.id);
    const workspaceId = meta.sessionWorkspace[entry.id];
    const ws = workspaceById.get(workspaceId);
    if (ws) counts.set(ws.id, (counts.get(ws.id) || 0) + 1);
    const group = meta.pinned[entry.id] ? 'pinned' : ws ? ws.id : 'recent';
    groups.get(group).push(entry);
    if (entry.id === activeSessionId) active = entry;
  }
  const visible = new Map();
  const pagination = {};
  for (const [group, all] of groups) {
    const ranks = new Map((meta.sessionOrder[group] || []).map((id, index) => [id, index]));
    all.sort((first, second) => (ranks.get(first.id) ?? -1) - (ranks.get(second.id) ?? -1));
    const limit = Number.isSafeInteger(limits[group]) && limits[group] > 0 ? limits[group] : 60;
    const page = workspaceById.get(group)?.id && meta.collapsed[group] ? [] : all.slice(0, limit);
    for (const entry of page) visible.set(entry.id, entry);
    pagination[group] = { total: all.length, loaded: page.length, hasMore: page.length < all.length };
  }
  // Keep the open conversation addressable even outside the visible page.
  if (active) visible.set(active.id, active);
  const ordered = [...visible.values()].sort((first, second) => second.mtimeMs - first.mtimeMs || first.file.localeCompare(second.file));
  const groupFor = entry => meta.pinned[entry.id] ? 'pinned' : workspaceById.has(meta.sessionWorkspace[entry.id]) ? meta.sessionWorkspace[entry.id] : 'recent';
  for (const [group, order] of Object.entries(meta.sessionOrder)) {
    const ranks = new Map(order.map((id, index) => [id, index]));
    const slots = ordered.map((entry, index) => groupFor(entry) === group ? index : -1).filter(index => index >= 0);
    const sorted = slots.map(index => ordered[index]).sort((first, second) => (ranks.get(first.id) ?? -1) - (ranks.get(second.id) ?? -1));
    slots.forEach((slot, index) => { ordered[slot] = sorted[index]; });
  }
  const sessions = await Promise.all(ordered.map(async entry => {
    let head = { summary: '', title: '', cwd: '' };
    try { head = await history.readHead(entry.file, entry); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const title = meta.titles[entry.id] || head.summary || head.title || "(Empty session)";
    const ws = workspaceById.get(meta.sessionWorkspace[entry.id]);
    return {
      id: entry.id, title: title.length > 60 ? title.slice(0, 60) + '…' : title,
      renamed: Boolean(meta.titles[entry.id]), pinned: Boolean(meta.pinned[entry.id]),
      workspaceId: ws?.id || null, workspacePath: ws?.path || null,
      workspaceKind: ws?.kind || 'local', workspaceHost: ws?.host || null,
      cwd: resolveContext(settings, { sessionId: entry.id }, head.cwd, meta).cwd,
      mtimeMs: entry.mtimeMs,
    };
  }));
  return {
    sessions, pagination,
    workspaces: meta.workspaces.map(w => ({ ...w, missing: w.kind === 'ssh' ? false : !directoryExists(w.path),
      collapsed: Boolean(meta.collapsed[w.id]), sessionCount: counts.get(w.id) || 0 })),
  };
}

// Display metadata is separate from native engine transcripts.
function metaDefaults() {
  return {
    titles: {},            // sessionId -> renamed title
    archived: {},          // sessionId -> archivedAt ms
    pinned: {},            // sessionId -> pinnedAt ms
    sessionWorkspace: {},  // sessionId -> workspaceId
    sessionCwd: {},        // last execution directory; explicit null membership stays independent
    workspaces: [],        // [{ id, name, path, createdAt }] in user order
    collapsed: {},         // workspaceId -> true when collapsed
    sessionOrder: {},
  };
}

function sessionMeta(config = loadConfig()) {
  const meta = { ...metaDefaults(), ...(config[metaKey] || {}) };
  if (!Array.isArray(meta.workspaces)) throw new Error("Invalid workspace configuration");
  for (const key of ['titles', 'archived', 'pinned', 'sessionWorkspace', 'sessionCwd', 'collapsed', 'sessionOrder']) {
    if (!meta[key] || typeof meta[key] !== 'object' || Array.isArray(meta[key])) throw new Error("Invalid session configuration: " + key);
  }
  if (Object.values(meta.sessionOrder).some(order => !Array.isArray(order))) throw new Error('Invalid session order');
  return meta;
}

function saveSessionMeta(mutator) {
  const config = loadConfig();
  const meta = sessionMeta(config);
  mutator(meta);
  saveConfig({ [metaKey]: meta });
  return meta;
}

function promoteSession(id, fallbackOrder = []) {
  if (!validSessionId(id)) return false;
  const meta = sessionMeta();
  if (meta.archived[id]) return false;
  const workspaceIds = new Set(meta.workspaces.map(workspace => workspace.id));
  const groupFor = sessionId => meta.pinned[sessionId] ? 'pinned' : workspaceIds.has(meta.sessionWorkspace[sessionId]) ? meta.sessionWorkspace[sessionId] : 'recent';
  const group = groupFor(id);
  const ranks = new Map((meta.sessionOrder[group] || []).map((sessionId, index) => [sessionId, index]));
  const order = fallbackOrder.filter(sessionId => sessionId !== id && validSessionId(sessionId) && !meta.archived[sessionId] && groupFor(sessionId) === group)
    .sort((first, second) => (ranks.get(first) ?? -1) - (ranks.get(second) ?? -1));
  saveSessionMeta(saved => {
    for (const key of Object.keys(saved.sessionOrder)) saved.sessionOrder[key] = saved.sessionOrder[key].filter(sessionId => sessionId !== id);
    saved.sessionOrder[group] = [id, ...(fallbackOrder.length ? order : saved.sessionOrder[group] || [])];
  });
  return true;
}



function resolveContext(settings, opts = {}, legacyCwd, meta = sessionMeta()) {
  const assigned = Object.prototype.hasOwnProperty.call(meta.sessionWorkspace, opts.sessionId);
  const workspaceId = assigned ? meta.sessionWorkspace[opts.sessionId] : (opts.workspaceId || null);
  if (workspaceId) {
    const workspace = meta.workspaces.find((w) => w.id === workspaceId);
    if (!workspace) throw new Error("Workspace no longer exists. Choose another workspace.");
    if (!workspace.path && !workspace.remotePath) throw new Error("Workspace has no directory. Add the folder again.");
    return { workspaceId, cwd: meta.sessionCwd[opts.sessionId] || workspace.path,
      workspaceKind: workspace.kind || 'local', workspaceHost: workspace.host || null };
  }
  // Imported CLI sessions keep their original directory until explicitly moved.
  if (!assigned && opts.sessionId && legacyCwd === undefined) {
    const file = history.find(opts.sessionId);
    legacyCwd = file ? history.head(file).cwd : '';
  }
  return { workspaceId: null, cwd: meta.sessionCwd[opts.sessionId] || (!assigned && legacyCwd) || standaloneCwd(settings) };
}

function recordContext(id, workspaceId, cwd) {
  if (!validSessionId(id)) return;
  const meta = sessionMeta();
  const wid = workspaceId || null;
  if (meta.sessionWorkspace[id] === wid && meta.sessionCwd[id] === cwd) return;
  saveSessionMeta((m) => { m.sessionWorkspace[id] = wid; m.sessionCwd[id] = cwd; });
}

function renameSession(id, title) {
  if (!validSessionId(id)) throw new Error("Invalid session");
  const trimmed = String(title || '').trim();
  saveSessionMeta((m) => {
    if (trimmed) m.titles[id] = trimmed;
    else delete m.titles[id]; // empty title restores the auto-derived one
  });
  return { ok: true };
}

// Archived sessions are hidden from listSessions; the settings window lists
// them here so they can be restored or permanently deleted.
async function listArchived() {
  const meta = sessionMeta();
  const archived = Object.entries(meta.archived);
  if (!archived.length) return [];
  // Locate only the archived transcripts. Scanning the complete engine history
  // here makes Settings feel frozen when a large unrelated history exists.
  const byId = new Map();
  for (const [id] of archived) {
    let file;
    try {
      file = history.find(id);
      if (!file) continue;
      const stat = await fs.promises.stat(file);
      if (stat.isFile()) byId.set(id, { file, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size });
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  const sessions = [];
  for (const [id, archivedAt] of archived) {
    const entry = byId.get(id);
    let head = { summary: '', title: '' };
    if (entry) {
      try { head = await history.readHead(entry.file, entry); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    const title = meta.titles[id] || head.summary || head.title || "(Empty session)";
    sessions.push({ id, title: title.length > 60 ? title.slice(0, 60) + '…' : title,
      archivedAt, mtimeMs: entry ? entry.mtimeMs : archivedAt, missing: !entry });
  }
  return sessions.sort((a, b) => b.archivedAt - a.archivedAt || a.id.localeCompare(b.id));
}

function forgetSessionMeta(meta, ids) {
  for (const id of ids) {
    for (const key of ['titles', 'archived', 'pinned', 'sessionWorkspace', 'sessionCwd']) delete meta[key][id];
    for (const group of Object.keys(meta.sessionOrder)) meta.sessionOrder[group] = meta.sessionOrder[group].filter(entry => entry !== id);
  }
}

function assertDeletable(id) {
  if (!validSessionId(id)) throw new Error("Invalid session");
  const session = getSession();
  const liveId = session && (session.sessionId || session.opts?.sessionId);
  if (session && session.running && liveId === id) throw new Error("Wait for the response to finish or stop it before deleting this conversation");
}

// Permanent delete: transcript file plus every display-metadata entry.
function receiptSnapshot(id) {
  const file = history.find ? history.find(id) : null;
  return { file, snapshot: file ? { ...history.head(file), file } : null };
}

async function removeSession(id, { preserveFile = false, prepare } = {}) {
  assertDeletable(id);
  const { file, snapshot } = prepare ? prepare(id) || receiptSnapshot(id) : receiptSnapshot(id);
  const removed = !preserveFile && history.remove ? await history.remove(id) : false;
  saveSessionMeta((m) => {
    forgetSessionMeta(m, [id]);
  });
  const result = { ok: true, removed: Boolean(removed) };
  Object.defineProperty(result, 'snapshot', { value: snapshot, enumerable: false });
  Object.defineProperty(result, 'file', { value: file, enumerable: false });
  return result;
}

// Batch removal keeps the per-file safety check, but commits the display
// metadata once. A large archived queue otherwise rewrites the full settings
// file for every transcript and can block the main process.
async function removeSessions(ids, onProgress = () => {}, { preserveFile = () => false, prepare } = {}) {
  const unique = [...new Set(ids)];
  for (const id of unique) assertDeletable(id);
  const removed = new Map();
  const deleted = new Set();
  const completed = [];
  const snapshots = new Map();
  try {
    for (const id of unique) {
      const startedAt = Date.now();
      const prepared = prepare ? prepare(id) || receiptSnapshot(id) : receiptSnapshot(id);
      const source = prepared.file, snapshot = prepared.snapshot;
      const value = !preserveFile(id) && history.remove ? Boolean(await history.remove(id)) : false;
      if (snapshot) snapshots.set(id, snapshot);
      removed.set(id, value);
      if (value) deleted.add(id);
      completed.push(id);
      onProgress({ id, removed: value, elapsedMs: Date.now() - startedAt });
    }
  } finally {
    if (completed.length) saveSessionMeta((m) => {
      forgetSessionMeta(m, completed);
    });
  }
  const result = { ok: true, removed, deleted };
  Object.defineProperty(result, 'snapshots', { value: snapshots, enumerable: false });
  return result;
}

function archiveSession(id, archived) {
  if (!validSessionId(id)) throw new Error("Invalid session");
  saveSessionMeta((m) => {
    if (archived) m.archived[id] = Date.now();
    else delete m.archived[id];
  });
  return { ok: true };
}

// Workspace + pin operations, funneled through one IPC op to keep the surface small.
// Returns the full meta snapshot so the renderer can re-render without a second call.
function metaOp(payload) {
  const op = payload && payload.op;
  if (op === 'move-session') return moveSession(payload);
  const meta = sessionMeta();
  const workspaceId = payload.id || payload.workspaceId;
  if (['rename-workspace', 'relocate-workspace', 'delete-workspace', 'toggle-collapse', 'move-workspace'].includes(op)
      && !meta.workspaces.some((w) => w.id === workspaceId)) return { ok: false, error: "Workspace no longer exists" };
  if (['assign-session', 'toggle-pin'].includes(op)
      && !validSessionId(payload.sessionId)) return { ok: false, error: "Invalid session" };
  if (op === 'assign-session' && payload.workspaceId && !meta.workspaces.some((w) => w.id === payload.workspaceId)) return { ok: false, error: "Workspace no longer exists" };
  const session = getSession();
  const busy = session && session.running;
  if (fixedCwd && op === 'assign-session' && (meta.sessionWorkspace[payload.sessionId] || null) !== (payload.workspaceId || null)) return { ok: false, error: "Existing sessions cannot change directories. Start a new session in the target workspace." };
  if (busy && ((op === 'assign-session' && payload.sessionId === session.sessionId)
      || (op === 'delete-workspace' && payload.id === session.opts.workspaceId))) return { ok: false, error: "Stop the current response before changing workspaces" };
  if (busy && op === 'relocate-workspace') {
    const workspace = meta.workspaces.find(w => w.id === workspaceId);
    const liveId = session.sessionId || session.opts?.sessionId;
    const cwd = session.settings?.cwd || meta.sessionCwd[liveId];
    if (session.opts?.workspaceId === workspaceId || relocatedWorkspaceCwd(cwd, workspace?.path, workspace?.path) !== null)
      return { ok: false, error: 'Stop conversations using this folder before relocating it' };
  }
  switch (op) {
    case 'move-workspace': {
      if (!meta.workspaces.some(workspace => workspace.id === payload.targetWorkspaceId)
          || !['before', 'after'].includes(payload.placement)) return { ok: false, error: 'Invalid drop target' };
      if (workspaceId === payload.targetWorkspaceId) return { ok: true, meta };
      saveSessionMeta(saved => {
        const sourceIndex = saved.workspaces.findIndex(workspace => workspace.id === workspaceId);
        const [workspace] = saved.workspaces.splice(sourceIndex, 1);
        const targetIndex = saved.workspaces.findIndex(workspace => workspace.id === payload.targetWorkspaceId);
        saved.workspaces.splice(targetIndex + (payload.placement === 'after' ? 1 : 0), 0, workspace);
      });
      return { ok: true, meta: sessionMeta() };
    }
    case 'create-workspace':
    case 'relocate-workspace': {
      const previous = op === 'relocate-workspace' ? meta.workspaces.find(w => w.id === workspaceId) : null;
      const name = previous ? previous.name : String(payload.name || '').trim();
      if (!name) return { ok: false, error: "Workspace name cannot be empty" };
      const remote = payload.kind === 'ssh';
      let folder, pathKey, canonical;
      if (remote) {
        let remoteWorkspace;
        try { remoteWorkspace = require('./ssh-workspaces').normalizeSshWorkspace(payload); }
        catch (error) { return { ok: false, error: error.message }; }
        folder = remoteWorkspace.remotePath;
        pathKey = (value) => String(value || '');
        canonical = folder;
        if (meta.workspaces.some((w) => w.id !== previous?.id && w.kind === 'ssh'
            && w.host === remoteWorkspace.host && Number(w.port || 22) === remoteWorkspace.port
            && pathKey(w.remotePath || w.path) === pathKey(canonical))) return { ok: false, error: "This remote folder is already a workspace" };
        const ws = { id: 'ws-' + randomUUID(), name, kind: 'ssh', host: remoteWorkspace.host,
          port: remoteWorkspace.port, remotePath: canonical, path: canonical, createdAt: Date.now() };
        if (previous) {
          saveSessionMeta(m => { m.workspaces = m.workspaces.map(w => w.id === previous.id ? { ...w, ...ws, id: previous.id } : w); });
          return { ok: true, workspace: { ...previous, ...ws, id: previous.id }, meta: sessionMeta() };
        }
        saveSessionMeta(m => { m.workspaces.push(ws); });
        return { ok: true, workspace: ws, meta: sessionMeta() };
      }
      folder = String(payload.path || '').trim();
      if (!folder || !path.isAbsolute(folder)) return { ok: false, error: "Choose a folder or enter its full path" };
      if (!directoryExists(folder)) return { ok: false, error: "Folder does not exist. Choose another folder." };
      canonical = fs.realpathSync(folder);
      pathKey = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
      if (meta.workspaces.some((w) => w.id !== previous?.id && w.kind !== 'ssh' && w.path && pathKey(w.path) === pathKey(canonical))) return { ok: false, error: "This folder is already a workspace" };
      if (previous) {
        const previousPath = previous.path;
        saveSessionMeta(m => {
          m.workspaces = m.workspaces.map(w => w.id === previous.id ? { ...w, kind: 'local', host: undefined, port: undefined, remotePath: undefined, path: canonical } : w);
          m.sessionCwd = { ...m.sessionCwd };
          const ids = new Set([...Object.keys(m.sessionCwd), ...Object.keys(m.sessionWorkspace)]);
          for (const id of ids) {
            const cwd = m.sessionCwd[id] || (m.sessionWorkspace[id] === previous.id ? previousPath : null);
            const relocated = relocatedWorkspaceCwd(cwd, previousPath, canonical);
            if (relocated !== null) m.sessionCwd[id] = relocated;
          }
        });
        return { ok: true, workspace: { ...previous, path: canonical }, previousPath, meta: sessionMeta() };
      }
      const ws = {
        id: 'ws-' + randomUUID(),
        name,
        kind: 'local',
        path: canonical,
        createdAt: Date.now(),
      };
      saveSessionMeta((m) => { m.workspaces.push(ws); });
      return { ok: true, workspace: ws, meta: sessionMeta() };
    }
    case 'rename-workspace': {
      const name = String(payload.name || '').trim();
      if (!name) return { ok: false, error: "Workspace name cannot be empty" };
      saveSessionMeta((m) => {
        const ws = m.workspaces.find((w) => w.id === payload.id);
        if (ws) ws.name = name;
      });
      return { ok: true, meta: sessionMeta() };
    }
    case 'delete-workspace': {
      saveSessionMeta((m) => {
        m.workspaces = m.workspaces.filter((w) => w.id !== payload.id);
        for (const [sid, wid] of Object.entries(m.sessionWorkspace)) {
          if (wid === payload.id) {
            if (payload.archiveSessions === true && !m.archived[sid]) m.archived[sid] = Date.now();
            m.sessionWorkspace[sid] = null;
            if (!fixedCwd) delete m.sessionCwd[sid];
          }
        }
        delete m.collapsed[payload.id];
        delete m.sessionOrder[payload.id];
      });
      onDetach(payload.id);
      return { ok: true, meta: sessionMeta() };
    }
    case 'assign-session': {
      saveSessionMeta((m) => {
        m.sessionWorkspace[payload.sessionId] = payload.workspaceId || null;
        delete m.sessionCwd[payload.sessionId];
      });
      return { ok: true, meta: sessionMeta() };
    }
    case 'toggle-pin': {
      let pinned;
      saveSessionMeta((m) => {
        if (m.pinned[payload.sessionId]) { delete m.pinned[payload.sessionId]; pinned = false; }
        else { m.pinned[payload.sessionId] = Date.now(); pinned = true; }
      });
      return { ok: true, pinned, meta: sessionMeta() };
    }
    case 'toggle-collapse': {
      saveSessionMeta((m) => {
        if (m.collapsed[payload.workspaceId]) delete m.collapsed[payload.workspaceId];
        else m.collapsed[payload.workspaceId] = true;
      });
      return { ok: true, meta: sessionMeta() };
    }
    default:
      return { ok: false, error: 'unknown op: ' + op };
  }
}

async function moveSession(payload) {
  const entries = [...await history.list()].sort((first, second) => second.mtimeMs - first.mtimeMs || first.file.localeCompare(second.file));
  const meta = sessionMeta();
  const id = payload.sessionId;
  const entry = entries.find(candidate => candidate.id === id);
  if (!validSessionId(id) || !entry || meta.archived[id]) return { ok: false, error: 'Invalid session' };
  const group = payload.group;
  const workspace = meta.workspaces.find(candidate => candidate.id === group);
  if (!workspace && group !== 'recent' && group !== 'pinned') return { ok: false, error: 'Workspace no longer exists' };
  const groupFor = candidate => meta.pinned[candidate.id] ? 'pinned' : meta.sessionWorkspace[candidate.id] || 'recent';
  const ranks = new Map((meta.sessionOrder[group] || []).map((sessionId, index) => [sessionId, index]));
  const order = entries.filter(candidate => candidate.id !== id && !meta.archived[candidate.id] && groupFor(candidate) === group)
    .sort((first, second) => (ranks.get(first.id) ?? Infinity) - (ranks.get(second.id) ?? Infinity)).map(candidate => candidate.id);
  const target = payload.targetSessionId;
  if (target && (!order.includes(target) || !['before', 'after'].includes(payload.placement))) return { ok: false, error: 'Invalid drop target' };
  const position = target ? order.indexOf(target) + (payload.placement === 'after' ? 1 : 0) : order.length;
  order.splice(position, 0, id);
  const head = await history.readHead(entry.file, entry);
  const cwd = resolveContext(loadConfig()[settingsKey] || {}, { sessionId: id }, head.cwd, meta).cwd;
  saveSessionMeta(saved => {
    for (const key of Object.keys(saved.sessionOrder)) saved.sessionOrder[key] = saved.sessionOrder[key].filter(sessionId => sessionId !== id);
    saved.sessionOrder[group] = order;
    if (group === 'pinned') saved.pinned[id] = saved.pinned[id] || Date.now();
    else {
      delete saved.pinned[id];
      saved.sessionWorkspace[id] = workspace?.id || null;
      saved.sessionCwd[id] = cwd;
      if (workspace) delete saved.collapsed[workspace.id];
    }
  });
  return { ok: true, meta: sessionMeta() };
}

async function transcript(id) {
  const meta = sessionMeta();
  // Archived sessions stay out of the chat surface; restore them first.
  if (meta.archived[id]) throw new Error('This conversation is archived. Restore it from Settings → Archived first.');
  const { messages, cwd, truncated } = await history.transcript(id);
  return { messages, truncated, ...resolveContext(loadConfig()[settingsKey] || {}, { sessionId: id }, cwd, meta) };
}


return { listSessions, listArchived, removeSession, removeSessions, receiptSnapshot, sessionMeta, resolveContext, recordContext, renameSession, archiveSession, metaOp, promoteSession, transcript };
}

module.exports = { createSessionWorkspaces, directoryExists, relocatedWorkspaceCwd };
