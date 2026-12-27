'use strict';

// Discover and import local Codex desktop threads from isolated snapshots.
// Message content lives in rollout JSONL files under ~/.codex/sessions/. Only
// the guarded export/sync path writes to those files or updates their indexes.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { jsonLines } = require('../shared/json-lines');
const { DatabaseSync } = require('node:sqlite');
const { pipeline } = require('node:stream/promises');
const { createZstdDecompress } = require('node:zlib');
const { zstdFrameValidator } = require('../shared/zstd-frames');
const {
  CONFLICT_ERROR, messageHash, prefixHash, legacyExportThreadId, profileKey, linkedConversation, ensureLink,
  buildTransferPlan, buildOverwritePlan, syncState, SyncPlanTokens, readOperation, writeOperation, clearOperation,
} = require('./codex-session-sync');

const MAX_LISTED_SESSIONS = 1000;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE_COUNT = 100000;
const importsInProgress = new WeakMap();
const exportInProgress = new WeakSet();

const EXPORT_FORMAT = 'camellia-codex-sessions';
const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
const EXPORT_MARKER = 'camellia_export';
const CODEX_CONFLICT_ERROR = CONFLICT_ERROR;
const CODEX_INCOMPLETE_ERROR = 'Codex history has an incomplete final record. Try again after Codex finishes writing.';
const CAMELLIA_IMPORT_BLOCKED = 'Sessions exported from Camellia cannot be imported as Codex sessions.';
const COMPRESSED_EXPORT_UNSUPPORTED = 'Compressed Codex history cannot be updated. Open the thread in Codex first.';
let defaultAccountScopeReader = null;
const accountScopeReaders = new Map();
function setDesktopAccountScopeReader(reader, stateFile = null) {
  const valid = typeof reader === 'function' ? reader : null;
  if (!stateFile) { defaultAccountScopeReader = valid; return; }
  const key = profileKey(stateFile);
  if (valid) accountScopeReaders.set(key, valid); else accountScopeReaders.delete(key);
}
async function desktopAccountScope(stateFile) {
  const reader = accountScopeReaders.get(profileKey(stateFile)) || defaultAccountScopeReader;
  return reader ? reader(stateFile) : null;
}

async function withImportLocks(shared, threadIds, action) {
  const ids = [...new Set(threadIds.filter(Boolean))].sort();
  const run = index => index >= ids.length ? action()
    : withImportLock(shared, ids[index], () => run(index + 1));
  return run(0);
}

async function withImportLock(shared, threadId, action) {
  let pending = importsInProgress.get(shared);
  if (!pending) importsInProgress.set(shared, pending = new Set());
  if (pending.has(threadId)) throw new Error('This Codex session is already being imported or synced. Try again when it finishes.');
  pending.add(threadId);
  try { return await action(); } finally { pending.delete(threadId); }
}

const syncTokens = new SyncPlanTokens();
const checkpoint = (session, messageCount, hash, localHashes) => ({ version: 1, messageCount, prefixHash: hash,
  ...(localHashes ? { localMessageCount: localHashes.length, localPrefixHash: prefixHash(localHashes) } : {}),
  rolloutBytes: session.rolloutBytes, rolloutModifiedAt: session.rolloutModifiedAt,
  updatedAt: session.updatedAt, title: session.title });

// User/assistant text entries in Camellia order, including row provenance so
// export can tell Codex-imported rows from locally added ones.
function exportableEntries(shared, conversation) {
  const entries = [];
  for (const row of shared.historyRows(conversation)) {
    if (row.internal || !['user', 'assistant'].includes(row.role) || typeof row.text !== 'string' || !row.text) continue;
    entries.push({ role: row.role, text: row.text, at: Number(row.at) || Date.now(), seq: row.seq,
      source: row.codexDesktopSource || null });
  }
  return entries;
}

function localEntries(shared, conversation, threadId) {
  return exportableEntries(shared, conversation)
    .filter(entry => entry.source?.threadId !== threadId);
}

function localMessageHashes(shared, conversation, threadId) {
  return localEntries(shared, conversation, threadId).map(messageHash);
}

function importedConversation(shared, threadId, stateFile) {
  return stateFile ? linkedConversation(shared, threadId, stateFile)
    : [...shared.items.values()].find(conversation => conversation.importThreadId === threadId);
}

function isCamelliaRolloutMeta(meta) {
  return Boolean(meta && (meta.originator === 'camellia' || meta.cli_version === '0.0.0'
    || meta[EXPORT_MARKER]?.version));
}

// Thread rows are shared by Codex desktop, Codex CLI and older Camellia
// exports. Classify provenance before showing import candidates so Camellia's
// own writes never echo back as Codex conversations.
function classifySessionOrigin({ source, originator, cliVersion } = {}) {
  if (originator === 'camellia' || cliVersion === '0.0.0') return 'camellia-export';
  if (source === 'vscode' || originator === 'Codex Desktop') return 'codex-desktop';
  if (source === 'cli' || source === 'exec' || /^codex[_-]?cli/i.test(String(originator || ''))) return 'codex-cli';
  return 'other';
}

function readPlainRolloutMeta(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const line = buffer.subarray(0, bytes).toString('utf8').split('\n')[0];
    const row = JSON.parse(line);
    return row?.type === 'session_meta' && row.payload && typeof row.payload === 'object' ? row.payload : null;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

async function readRolloutMeta(file) {
  const rolloutPath = rolloutInfo(file).rolloutPath;
  if (!/\.zst$/i.test(rolloutPath)) return readPlainRolloutMeta(rolloutPath);
  const source = fs.createReadStream(rolloutPath);
  const decoder = createZstdDecompress();
  let text = '';
  try {
    for await (const chunk of source.pipe(decoder)) {
      text += chunk.toString('utf8');
      const end = text.indexOf('\n');
      if (end >= 0) {
        const row = JSON.parse(text.slice(0, end));
        return row?.type === 'session_meta' && row.payload && typeof row.payload === 'object' ? row.payload : null;
      }
      if (text.length > 1024 * 1024) return null;
    }
  } catch { return null; }
  finally { source.destroy(); decoder.destroy(); }
  return null;
}

function desktopStatePath(homeDir = os.homedir()) {
  return path.join(homeDir, '.codex', 'state_5.sqlite');
}

function desktopHomePath(homeDir = os.homedir()) {
  return path.join(homeDir, '.codex');
}

// Open a snapshot copy: the desktop app holds the live database and may be
// running, so we never open its file directly.
function withSnapshot(file, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-desktop-import-'));
  try {
    // The live SHM contains byte-range locks on Windows. SQLite rebuilds it
    // beside the isolated copy; only the database and WAL are source data.
    for (const suffix of ['', '-wal']) {
      const source = file + suffix;
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, 'state.sqlite' + suffix));
    }
    const db = new DatabaseSync(path.join(dir, 'state.sqlite'), { readOnly: true });
    try { return fn(db); } finally { db.close(); }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function cleanPath(p) {
  return typeof p === 'string' && p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

function normalizedPath(p) {
  return pathKey(path.resolve(cleanPath(p)));
}

function pathInside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative);
}


// Sub-agent spawn rows duplicate their parent thread's content.
function isSubagentSource(source) {
  return typeof source === 'string' && source.trim().startsWith('{');
}

// Desktop titles and first messages can carry the synthetic "files mentioned"
// wrapper; unwrap to the user's actual request when present.
function cleanTitle(text) {
  text = String(text || '').replace(/\s+/g, ' ').trim();
  const marker = '## My request:';
  const at = text.indexOf(marker);
  if (at >= 0) text = text.slice(at + marker.length).trim();
  return text;
}

const sessionTitle = row => (cleanTitle(row.name) || cleanTitle(row.title)
  || cleanTitle(row.first_user_message) || cleanTitle(row.preview)).slice(0, 60);

// These columns can contain entire prompts. Unwrap desktop request headers in
// SQLite and return only enough text for the 60-character display title.
const titleColumns = ['name', 'title', 'first_user_message', 'preview'].map(column => {
  const value = `t.${column}`, marker = '## My request:';
  return `substr(ltrim(CASE WHEN instr(${value}, '${marker}') > 0
    THEN substr(${value}, instr(${value}, '${marker}') + ${marker.length}) ELSE ${value} END,
    char(9) || char(10) || char(13) || ' '), 1, 200) AS ${column}`;
}).join(', ');

// Codex may compress a rollout without updating older index entries. Prefer
// the indexed file, then try its compressed sibling without changing either.
function rolloutInfo(file) {
  const rolloutPath = cleanPath(file);
  const candidates = typeof rolloutPath === 'string' && /\.jsonl$/i.test(rolloutPath)
    ? [rolloutPath, rolloutPath + '.zst'] : [rolloutPath];
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.R_OK);
      return { rolloutPath: candidate, rolloutBytes: stat.size, rolloutModifiedAt: stat.mtimeMs, importable: true };
    } catch {}
  }
  return { rolloutPath, rolloutBytes: null, rolloutModifiedAt: null, importable: false };
}

function readDesktopProjects(stateFile, projectsByPath) {
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(path.dirname(stateFile), '.codex-global-state.json'), 'utf8')); } catch { return {}; }
  const projects = new Map();
  for (const [id, project] of Object.entries(state?.['local-projects'] || {})) {
    const roots = Array.isArray(project?.rootPaths) ? project.rootPaths.filter(root => typeof root === 'string' && root) : [];
    if (!roots.length) continue;
    const existing = roots.map(root => projectsByPath.get(pathKey(cleanPath(root)))).find(Boolean);
    const resolved = existing || { id, name: project.name || '', path: cleanPath(roots[0]) };
    projects.set(id, resolved);
    for (const root of roots) if (!projectsByPath.has(pathKey(cleanPath(root)))) projectsByPath.set(pathKey(cleanPath(root)), resolved);
  }
  return { projects, assignments: state?.['thread-project-assignments'] || {}, projectless: new Set(Array.isArray(state?.['projectless-thread-ids']) ? state['projectless-thread-ids'] : []) };
}

function projectForRow(row, projectsByPath, desktop = {}) {
  if (row.projectId) return { id: row.projectId, name: row.projectName || '', path: cleanPath(row.projectPath || '') };
  const assignment = desktop.assignments?.[row.id];
  if (assignment?.projectKind === 'local' && desktop.projects?.has(assignment.projectId)) return desktop.projects.get(assignment.projectId);
  if (assignment || desktop.projectless?.has(row.id)) return null;
  const cwd = cleanPath(row.cwd || '');
  if (!cwd) return null;
  return projectsByPath.get(pathKey(cwd)) || null;
}

function listDesktopSessions(stateFile, { excludeIds = new Set(), maxSessions = MAX_LISTED_SESSIONS, threadIds } = {}) {
  if (!fs.existsSync(stateFile)) return [];
  if (threadIds && !threadIds.length) return [];
  return withSnapshot(stateFile, db => {
    const limit = Math.max(1, Math.min(MAX_LISTED_SESSIONS, Math.trunc(Number(maxSessions)) || MAX_LISTED_SESSIONS));
    // Apply visibility filters before LIMIT, accepting older title/message
    // fields when name is empty. Old threads with new turns rank first.
    const hasTitle = ['name', 'title', 'first_user_message', 'preview']
      .map(column => `trim(COALESCE(t.${column}, ''), char(9) || char(10) || char(13) || ' ') <> ''`).join(' OR ');
    const where = ['t.archived = 0', `(${hasTitle})`, "substr(ltrim(t.source, char(9) || char(10) || char(13) || ' '), 1, 1) <> '{'"];
    const parameters = [];
    if (threadIds) {
      where.push(`t.id IN (${threadIds.map(() => '?').join(',')})`);
      parameters.push(...threadIds);
    }
    if (excludeIds.size) {
      where.push(`t.id NOT IN (${[...excludeIds].map(() => '?').join(',')})`);
      parameters.push(...excludeIds);
    }
    const threadColumns = new Set(db.prepare('PRAGMA table_info(threads)').all().map(row => row.name));
    const cliVersionColumn = threadColumns.has('cli_version') ? "t.cli_version" : "''";
    const originatorColumn = threadColumns.has('originator') ? "t.originator" : "''";
    const rows = db.prepare(`SELECT t.id, ${titleColumns}, t.cwd, t.source, ${cliVersionColumn} AS cliVersion,
        ${originatorColumn} AS originator, t.rollout_path,
        COALESCE(t.created_at_ms, t.created_at * 1000) AS createdAt, COALESCE(t.updated_at_ms, t.updated_at * 1000) AS updatedAt,
        p.id AS projectId, p.name AS projectName, r.path AS projectPath
      FROM threads t LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN project_roots r ON r.project_id = t.project_id AND r.position = 0
      WHERE ${where.join(' AND ')} ORDER BY updatedAt DESC, createdAt DESC LIMIT ?`).all(...parameters, limit + 1);
    const truncated = rows.length > limit;
    if (truncated) rows.length = limit;
    const hasCliVersion = threadColumns.has('cli_version');
    const projectRoots = db.prepare(`SELECT p.id, p.name, r.path, r.position FROM projects p
      JOIN project_roots r ON r.project_id = p.id ORDER BY r.position`).all();
    const projectsById = new Map();
    const projectsByPath = new Map();
    for (const project of projectRoots) {
      if (!project.path) continue;
      if (!projectsById.has(project.id)) projectsById.set(project.id, { id: project.id, name: project.name || '', path: cleanPath(project.path) });
      projectsByPath.set(pathKey(cleanPath(project.path)), projectsById.get(project.id));
    }
    const desktop = readDesktopProjects(stateFile, projectsByPath);
    const sessions = rows.filter(r => !isSubagentSource(r.source) && !excludeIds.has(r.id)).flatMap(r => {
      const title = sessionTitle(r);
      if (!title) return [];
      const rollout = rolloutInfo(r.rollout_path);
      let origin = classifySessionOrigin({ source: r.source, originator: r.originator, cliVersion: r.cliVersion });
      // Older databases may lack cli_version/originator. Fall back to the
      // rollout header marker for plain files so legacy test/import homes still
      // hide Camellia's own exports.
      if (origin !== 'camellia-export' && (!hasCliVersion || !r.cliVersion) && rollout.importable && !/\.zst$/i.test(rollout.rolloutPath)) {
        if (isCamelliaRolloutMeta(readPlainRolloutMeta(rollout.rolloutPath))) origin = 'camellia-export';
      }
      return [{
        id: r.id, title,
        cwd: cleanPath(r.cwd || ''), createdAt: r.createdAt, updatedAt: r.updatedAt,
        source: r.source, cliVersion: r.cliVersion || '', originator: r.originator || '', origin, ...rollout,
        project: projectForRow(r, projectsByPath, desktop),
      }];
    });
    Object.defineProperty(sessions, 'truncated', { value: truncated, enumerable: false });
    return sessions;
  });
}

// An imported thread stays available when its source changes. Old imports have
// no checkpoint, so offer one update to establish it without replacing history.
function listDesktopImportCandidates(shared, stateFile) {
  const sessions = listDesktopSessions(stateFile);
  let hiddenCamelliaExports = 0;
  const candidates = sessions.flatMap(session => {
    const conversation = importedConversation(shared, session.id, stateFile);
    if (session.origin === 'camellia-export') {
      hiddenCamelliaExports++;
      return [];
    }
    if (!conversation) return [{ ...session, action: 'import' }];
    const saved = conversation.codexDesktopSync;
    if (saved?.version === 1 && saved.rolloutBytes === session.rolloutBytes
        && saved.rolloutModifiedAt === session.rolloutModifiedAt
        && saved.updatedAt === session.updatedAt && saved.title === session.title) return [];
    return [{ ...session, action: 'update', conversationId: conversation.id }];
  });
  Object.defineProperty(candidates, 'truncated', { value: sessions.truncated, enumerable: false });
  Object.defineProperty(candidates, 'hiddenCamelliaExports', { value: hiddenCamelliaExports, enumerable: false });
  return candidates;
}

function readDesktopCatalog(stateFile) {
  const file = path.join(path.dirname(stateFile), 'sqlite', 'codex.db');
  if (!fs.existsSync(file)) return null;
  try {
    return withSnapshot(file, db => {
      if (!tableExists(db, 'local_thread_catalog')) return null;
      const hosts = tableExists(db, 'local_thread_catalog_hosts');
      const rows = db.prepare(`SELECT c.thread_id AS id, c.missing_candidate AS missing,
          ${hosts ? 'h.host_kind' : "'local'"} AS hostKind
        FROM local_thread_catalog c ${hosts ? 'LEFT JOIN local_thread_catalog_hosts h ON h.host_id = c.host_id' : ''}`).all();
      return new Map(rows.map(row => [row.id, { hostKind: row.hostKind || 'local', missing: Boolean(row.missing) }]));
    });
  } catch { return null; }
}

async function listDesktopSessionsDetailed(stateFile, options = {}) {
  const sessions = listDesktopSessions(stateFile, options);
  const catalog = readDesktopCatalog(stateFile);
  const account = await desktopAccountScope(stateFile);
  for (const session of sessions) {
    session.accountStatus = account?.status === 'ok'
      ? account.visibleThreadIds.has(session.id) ? 'current' : 'other-account'
      : account?.status === 'unavailable' ? 'unknown' : account ? account.status : null;
    session.accountKey = session.accountStatus === 'current' ? account.accountKey : null;
    const entry = catalog?.get(session.id);
    session.catalogKnown = Boolean(catalog);
    session.catalogVisible = entry?.hostKind === 'local' && !entry.missing;
    if (!session.importable) continue;
    const meta = await readRolloutMeta(session.rolloutPath);
    session.metaConversationId = typeof meta?.[EXPORT_MARKER]?.conversationId === 'string'
      ? meta[EXPORT_MARKER].conversationId : null;
    if (isCamelliaRolloutMeta(meta)) session.origin = 'camellia-export';
  }
  return sessions;
}

async function listDesktopImportCandidatesDetailed(shared, stateFile, listed = null) {
  const sessions = listed || await listDesktopSessionsDetailed(stateFile);
  const account = await desktopAccountScope(stateFile);
  const candidates = [], review = [];
  let hiddenCamelliaExports = 0;
  for (const session of sessions) {
    let conversation;
    try { conversation = linkedConversation(shared, session.id, stateFile); }
    catch (error) {
      review.push({ ...session, action: 'review', reason: error.message, importable: false });
      continue;
    }
    if (conversation) {
      hiddenCamelliaExports += session.origin === 'camellia-export' ? 1 : 0;
      continue;
    }
    if (account && account.status !== 'unavailable' && session.accountStatus !== 'current') continue;
    if (session.origin === 'camellia-export') {
      const markerId = session.metaConversationId;
      const suggested = [...shared.items.values()].find(item => item.id === markerId)
        || [...shared.items.values()].find(item => legacyExportThreadId(item.id) === session.id);
      review.push({ ...session, action: 'review', reason: 'This Codex session was exported by Camellia but has no active link.',
        suggestedConversationId: suggested?.id || null,
        reconnectable: Boolean(session.accountStatus !== 'unknown' && suggested && session.importable
          && !suggested.importThreadId && !suggested.codexSyncLink) });
      continue;
    }
    if (session.origin === 'codex-desktop' && session.catalogKnown && !session.catalogVisible) continue;
    candidates.push({ ...session, action: 'import',
      defaultSelected: session.origin === 'codex-desktop' && session.accountStatus !== 'unknown' });
  }
  Object.defineProperty(candidates, 'truncated', { value: sessions.truncated, enumerable: false });
  Object.defineProperty(candidates, 'hiddenCamelliaExports', { value: hiddenCamelliaExports, enumerable: false });
  Object.defineProperty(candidates, 'review', { value: review, enumerable: false });
  return candidates;
}

function extractRolloutMessage(row) {
  if (row?.type !== 'response_item') return null;
  const payload = row.payload || {};
  if (payload.type !== 'message') return null;
  const role = payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'assistant' : null;
  if (!role) return null;
  const parts = Array.isArray(payload.content) ? payload.content : [];
  let text = parts.filter(part => part && (part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string').map(part => part.text).join('\n').trim();
  if (!text) return null;
  if (role === 'user') {
    if (text.startsWith('<environment_context') || text.startsWith('# AGENTS.md')) return null;
    const myRequest = text.indexOf('## My request:');
    if (myRequest >= 0) text = text.slice(myRequest + '## My request:'.length).trim();
    if (!text) return null;
  }
  return { role, text, at: Date.parse(row.timestamp) || Date.now() };
}

// Rollout JSONL keeps both response_item and event_msg copies of a turn; the
// response_item message rows are canonical here. Tool calls and reasoning are
// not imported.
async function scanRollout(rolloutPath, { onMessage = null, maxMessageBytes = MAX_MESSAGE_BYTES,
  maxMessageCount = MAX_MESSAGE_COUNT, allowIncomplete = true } = {}) {
  const file = rolloutInfo(rolloutPath).rolloutPath;
  const messages = [];
  let messageBytes = 0;
  let messageCount = 0;
  let previous = null;
  let lastOrdinal = -1;
  let lineIndex = -1;
  const source = fs.createReadStream(file);
  const input = /\.zst$/i.test(file) ? createZstdDecompress() : source;
  let endsWithNewline = false;
  let incompleteRecord = false;
  const corruptHistory = () => new Error('Could not import Codex history: invalid JSONL record.');
  input.on('data', chunk => { if (chunk.length) endsWithNewline = chunk[chunk.length - 1] === 10 || chunk[chunk.length - 1] === 13; });
  const lines = jsonLines(input);
  // Observe the entire decoder pipeline, including errors after its final
  // output chunk. Keep cleanup errors handled if the consumer stops early.
  const completed = input === source ? null : pipeline(source, zstdFrameValidator(), input).then(() => null, error => error);
  try {
    for await (const line of lines) {
      if (incompleteRecord) throw corruptHistory();
      if (!line) continue;
      let row;
      // A live writer may leave one incomplete final record. A malformed
      // complete record must reject the import instead of silently losing text.
      try { row = JSON.parse(line); } catch { incompleteRecord = true; continue; }
      lineIndex++;
      const ordinal = Number.isSafeInteger(row?.ordinal) ? row.ordinal : lineIndex;
      if (ordinal > lastOrdinal) lastOrdinal = ordinal;
      const message = extractRolloutMessage(row);
      if (!message) continue;
      if (previous && message.role === previous.role && message.text === previous.text) continue;
      messageBytes += Buffer.byteLength(message.text, 'utf8');
      messageCount++;
      if (messageBytes > maxMessageBytes || messageCount > maxMessageCount) {
        throw new Error('Extracted conversation exceeds the safety limit (64 MiB of text or 100,000 messages); no partial history was imported');
      }
      previous = message;
      if (onMessage) await onMessage(message);
      else messages.push(message);
    }
    const decodingError = await completed;
    if (decodingError) throw decodingError;
    if (incompleteRecord && endsWithNewline) throw corruptHistory();
    if (incompleteRecord && !allowIncomplete) throw new Error(CODEX_INCOMPLETE_ERROR);
  } finally {
    lines.destroy();
    input.destroy();
    source.destroy();
    await completed;
  }
  return { messages, lastOrdinal, incomplete: incompleteRecord, endsWithNewline };
}

async function readRolloutMessages(rolloutPath, onMessage, options = {}) {
  const result = await scanRollout(rolloutPath, { ...options, onMessage });
  return result.messages;
}


function pathKey(p) {
  return process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
}

// Match a Codex project to an existing workspace by real path, or create one.
// Workspaces are stored canonicalized (create-workspace realpaths folders), so
// compare in the same form or symlinked temp paths would miss and duplicate.
function resolveWorkspace(shared, project) {
  if (!project?.path || !fs.existsSync(cleanPath(project.path))) return null;
  let target;
  try { target = fs.realpathSync(cleanPath(project.path)); } catch { return null; }
  const meta = shared.workspaces.sessionMeta();
  const existing = meta.workspaces.find(w => w.path && pathKey(w.path) === pathKey(target));
  if (existing) return existing.id;
  const result = shared.workspaces.metaOp({ op: 'create-workspace', name: project.name || path.basename(target), path: target });
  return result.ok ? result.workspace.id : null;
}

async function importDesktopSessions(shared, stateFile, ids, log = () => {}, { sessions: listed = null, allowExportCopy = false } = {}) {
  if (!Array.isArray(ids) || ids.length > MAX_LISTED_SESSIONS || ids.some(id => typeof id !== 'string' || !id))
    throw new Error('Select up to 1,000 Codex sessions to import or update.');
  const threadIds = [...new Set(ids)];
  // The list may change between opening the dialog and clicking Import.
  // Resolve selected IDs directly instead of silently dropping off-list rows.
  const selected = listed ? listed.filter(session => threadIds.includes(session.id))
    : await listDesktopSessionsDetailed(stateFile, { threadIds });
  const imported = [], updated = [], skipped = [];
  const available = new Set(selected.map(session => session.id));
  for (const threadId of threadIds) if (!available.has(threadId))
    skipped.push({ threadId, error: 'The Codex session is no longer available for import. Refresh the import list.' });
  for (const session of selected) {
    if (session.accountStatus && session.accountStatus !== 'current') {
      skipped.push({ threadId: session.id, error: 'Only conversations visible to the current ChatGPT account can be imported.' });
      continue;
    }
    if (session.origin === 'camellia-export' && !allowExportCopy) {
      skipped.push({ threadId: session.id, error: CAMELLIA_IMPORT_BLOCKED });
      continue;
    }
    let conversation = null;
    try {
      await withImportLock(shared, session.id, async () => {
        const existing = importedConversation(shared, session.id, stateFile);
        if (existing) {
          if (allowExportCopy) throw new Error('This Codex session is already linked. Use Sync instead of restoring another copy.');
          const plan = await prepareDesktopSync(shared, stateFile, existing.id, session, false);
          updated.push({ ...await applyPreparedDesktopSync(shared, stateFile, plan), threadId: session.id });
          return;
        }
        const workspaceId = resolveWorkspace(shared, session.project);
        const cwd = workspaceId ? undefined : session.cwd && fs.existsSync(session.cwd) ? session.cwd : undefined;
        conversation = shared.create('codex', workspaceId, session.title, cwd);
        conversation.importedFrom = allowExportCopy ? 'codex-copy' : 'codex-desktop';
        if (!allowExportCopy) ensureLink(conversation, stateFile, session.id,
          { createdBy: 'import', evidence: 'codex-thread-id', accountKey: session.accountKey });
        else conversation.recoveredFromCodex = { threadId: session.id, at: Date.now() };
        conversation.createdAt = session.createdAt || Date.now();
        conversation.updatedAt = session.updatedAt || conversation.createdAt;
        let count = 0;
        const hash = createHash('sha256'), hashes = [];
        await readRolloutMessages(session.rolloutPath, message => {
          const fingerprint = messageHash(message);
          hash.update(fingerprint + '\n'); hashes.push(fingerprint);
          shared.append(conversation, { role: message.role, engine: 'codex', text: message.text, displayText: message.text, attachments: [],
            codexDesktopSource: { threadId: session.id, index: count++, hash: fingerprint } });
        });
        conversation.codexDesktopSync = checkpoint(session, count, hash.digest('hex'),
          localMessageHashes(shared, conversation, session.id));
        if (!allowExportCopy) {
          conversation.codexSyncState = syncState(hashes, hashes);
          recordActivity(conversation, 'import', count);
        }
        shared.save(conversation);
        imported.push({ id: conversation.id, threadId: session.id, title: conversation.title, messages: count });
      });
    } catch (error) {
      if (conversation) await shared.purge(conversation.id);
      log('codex desktop import failed for ' + session.id + ': ' + error.message);
      skipped.push({ threadId: session.id, error: error.message });
    }
  }
  return { imported, updated, skipped };
}


async function prepareDesktopSync(shared, stateFile, conversationId, listedSession = null, issueToken = true, overwriteDirection = null) {
  const c = shared.get(conversationId);
  const threadId = c.codexSyncLink?.threadId || c.importThreadId;
  if (!threadId || ['codex-copy'].includes(c.importedFrom))
    throw new Error('This conversation is not linked to a Codex desktop session');
  if (c.codexSyncLink?.profileKey && c.codexSyncLink.profileKey !== profileKey(stateFile))
    return { id: c.id, threadId, title: c.title, action: 'review', direction: 'review', addedMessages: 0,
      pushedMessages: 0, error: 'This Codex link belongs to a different local profile. Review it before syncing.' };
  const owner = linkedConversation(shared, threadId, stateFile);
  if (owner && owner.id !== c.id) throw new Error('Another Camellia conversation already owns this Codex link.');
  const originalSequence = c.seq;
  const session = listedSession || linkedSession(stateFile, threadId);
  if (!session) return { id: c.id, threadId, title: c.title, action: 'review', direction: 'review',
    addedMessages: 0, pushedMessages: 0, error: 'The session no longer exists in the Codex desktop app' };
  const account = await desktopAccountScope(stateFile);
  if (account) {
    const linkedAccount = c.codexSyncLink?.accountKey;
    let error = null;
    if (account.status === 'ok' && linkedAccount && account.accountKey && linkedAccount !== account.accountKey)
      error = 'This conversation is linked to a different ChatGPT account. Switch accounts in Codex before syncing.';
    else if (account.status === 'ok' && !account.visibleThreadIds.has(threadId))
      error = 'This Codex conversation is not visible to the current ChatGPT account. Sync is paused.';
    else if (account.status === 'signed-out') error = 'Sign in to the current ChatGPT account in Codex before syncing.';
    else if (account.status !== 'ok') error = 'Could not verify the current ChatGPT account. Automatic sync is paused.';
    if (error) return { id: c.id, threadId, title: c.title, action: 'review', direction: 'review',
      addedMessages: 0, pushedMessages: 0, error, accountStatus: account.status === 'ok' ? 'other-account' : account.status };
  }
  const accountStatus = account?.status === 'ok' ? 'current' : null;
  if (shared.busy(c.id)) return { id: c.id, threadId, title: c.title, action: 'wait', direction: 'wait',
    addedMessages: 0, pushedMessages: 0, session, accountStatus, error: 'Wait for this conversation to finish or stop it before syncing.' };
  const scan = await scanRollout(session.rolloutPath);
  if (shared.items.get(c.id) !== c || c.seq !== originalSequence || shared.busy(c.id))
    throw new Error('Conversation changed while syncing. Try again when it is idle.');
  if (scan.incomplete) return { id: c.id, threadId, title: c.title, action: 'wait', direction: 'wait',
    addedMessages: 0, pushedMessages: 0, error: CODEX_INCOMPLETE_ERROR, session, accountStatus };
  const localEntries = exportableEntries(shared, c);
  let plan = buildTransferPlan({ conversation: c, localEntries,
    codexMessages: scan.messages, session: { ...session, lastOrdinal: scan.lastOrdinal,
      existingEndsWithNewline: scan.endsWithNewline }, stateFile });
  plan.lastVerifiedAt = c.codexSyncLink?.lastVerifiedAt || null;
  plan.accountStatus = accountStatus;
  plan.accountKey = account?.status === 'ok' ? account.accountKey : null;
  plan.session = { ...session, ...plan.session, lastOrdinal: scan.lastOrdinal, existingEndsWithNewline: scan.endsWithNewline };
  if (overwriteDirection) plan = buildOverwritePlan({ plan, direction: overwriteDirection, localEntries, codexMessages: scan.messages });
  const pending = readOperation(shared, c.id);
  plan.recovery = Boolean(pending && pending.threadId === threadId);
  if (pending?.finalSignature && plan.action !== 'conflict') {
    const finalSignature = prefixHash([...plan.finalLocalHashes, ...plan.finalCodexHashes]);
    plan.recovery = pending.finalSignature === finalSignature;
  }
  if (['push', 'overwrite-push'].includes(plan.action) && /\.zst$/i.test(session.rolloutPath)) {
    plan.action = 'blocked'; plan.direction = 'blocked'; plan.pushedMessages = 0; plan.error = COMPRESSED_EXPORT_UNSUPPORTED;
  }
  if (issueToken && (['pull', 'push', 'conflict'].includes(plan.action) || plan.action === 'reconcile' && plan.recovery))
    plan.token = syncTokens.issue(shared, plan);
  return plan;
}

function publicSyncPlan(plan) {
  const { pullMessages, pushMessages, replaceMessages, finalLocalHashes, finalCodexHashes, session, signature, baseSignature, accountKey, ...visible } = plan;
  return { ...visible, rolloutPath: session?.rolloutPath || null, codexTitle: session?.title || null,
    codexOrigin: session?.origin || null };
}

// Retain a small local log of actual actions. Previews never update the log or
// move the conversation up the sidebar. Legacy links may lack codexSyncLink.
function recordActivity(c, action, count = 0, error = null) {
  const item = { at: Date.now(), action, count };
  if (error) item.error = String(error).slice(0, 500);
  const previous = c.codexSyncActivity || [];
  if (item.error && previous[0]?.error === item.error) return false;
  c.codexSyncActivity = [item, ...previous.slice(0, 4)];
  return true;
}

async function setDesktopSyncPaused(shared, id, threadId, paused) {
  return withImportLock(shared, threadId, () => {
    const c = requireDesktopLink(shared, id, threadId);
    if (Boolean(c.codexSyncPaused) !== paused) {
      const previous = c.codexSyncActivity;
      c.codexSyncPaused = paused;
      recordActivity(c, paused ? 'pause' : 'resume');
      try { shared.save(c); }
      catch (error) { c.codexSyncPaused = !paused; c.codexSyncActivity = previous; throw error; }
    }
    return { id, threadId, paused };
  });
}

function commitSyncPlan(shared, stateFile, plan) {
  const c = shared.get(plan.id);
  ensureLink(c, stateFile, plan.threadId, { createdBy: c.importedFrom === 'codex-desktop' ? 'import' : 'export',
    accountKey: plan.accountKey });
  c.codexSyncState = syncState(plan.finalLocalHashes, plan.finalCodexHashes);
  const info = rolloutInfo(plan.session?.rolloutPath);
  if (c.importedFrom === 'codex-desktop') {
    const localHashes = localMessageHashes(shared, c, plan.threadId);
    c.codexDesktopSync = { version: 1, messageCount: plan.finalCodexHashes.length,
      prefixHash: prefixHash(plan.finalCodexHashes), localMessageCount: localHashes.length,
      localPrefixHash: prefixHash(localHashes), rolloutBytes: info.rolloutBytes,
      rolloutModifiedAt: info.rolloutModifiedAt, updatedAt: plan.session?.updatedAt || null, title: c.title };
  } else {
    c.importedFrom = 'camellia-export';
    c.codexExportSync = { version: 1, threadId: plan.threadId,
      localMessageCount: plan.finalLocalHashes.length, localPrefixHash: prefixHash(plan.finalLocalHashes),
      codexMessageCount: plan.finalCodexHashes.length, codexPrefixHash: prefixHash(plan.finalCodexHashes) };
    c.exportFormat = 'v3';
  }
  if (plan.addedMessages || plan.pushedMessages) c.updatedAt = shared.stamp();
  shared.save(c);
}

async function applyPreparedDesktopSync(shared, stateFile, plan) {
  if (['conflict', 'wait', 'review', 'blocked'].includes(plan.action)) throw new Error(plan.error || CODEX_CONFLICT_ERROR);
  const c = shared.get(plan.id);
  const pending = readOperation(shared, c.id);
  const operationId = pending?.operationId || randomUUID();
  writeOperation(shared, { operationId, conversationId: c.id, threadId: plan.threadId,
    action: plan.action, signature: plan.signature, localSeq: c.seq,
    finalSignature: prefixHash([...plan.finalLocalHashes, ...plan.finalCodexHashes]),
    rolloutPath: plan.session?.rolloutPath, createdAt: pending?.createdAt || Date.now() });
  try {
    if (plan.action === 'overwrite-pull') {
      shared.replaceHistoryFromSync(c, plan.replaceMessages.map((message, index) => ({
        role: message.role, engine: 'codex', text: message.text, displayText: message.text, attachments: [], at: message.at,
        codexDesktopSource: { threadId: plan.threadId, index, hash: messageHash(message) },
      })));
    } else if (plan.action === 'pull') {
      for (const [offset, message] of plan.pullMessages.entries()) {
        const index = plan.pullStart + offset;
        shared.append(c, { role: message.role, engine: 'codex', text: message.text, displayText: message.text,
          attachments: [], codexDesktopSource: { threadId: plan.threadId, index, hash: messageHash(message) } });
      }
    } else if (['push', 'overwrite-push'].includes(plan.action)) {
      const result = await exportSessions(shared, stateFile, [c.id], () => {}, null, { pairLocked: true, syncPlan: plan });
      if (!result.exported.length) throw new Error('Codex did not accept the synchronized messages.');
    }
    recordActivity(c, plan.action, plan.addedMessages || plan.pushedMessages);
    commitSyncPlan(shared, stateFile, plan);
    clearOperation(shared, c.id, operationId);
    return { id: c.id, title: c.title, threadId: plan.threadId, messages: plan.finalCodexHashes.length,
      addedMessages: plan.addedMessages, pushedMessages: plan.pushedMessages, replacedMessages: plan.replacedMessages || 0,
      direction: plan.action === 'reconcile' ? 'sync' : plan.action, recovered: plan.recovery === true };
  } catch (error) {
    error.syncOperationId = operationId;
    if (!error.persistence && shared.items.get(c.id) === c && recordActivity(c, 'error', 0, error.message))
      shared.save(c);
    throw error;
  }
}

async function applyDesktopSync(shared, stateFile, conversationId, token, overwriteDirection = null) {
  if (overwriteDirection && !['pull', 'push'].includes(overwriteDirection)) throw new Error('Choose Camellia or Codex as the overwrite source.');
  const expected = syncTokens.take(shared, conversationId, token);
  const c = shared.get(conversationId);
  const threadId = c.codexSyncLink?.threadId || c.importThreadId;
  return withImportLock(shared, threadId, async () => {
    const fresh = await prepareDesktopSync(shared, stateFile, conversationId, null, false, overwriteDirection);
    const current = overwriteDirection
      ? expected.action === 'conflict' && fresh.baseSignature === expected.signature
      : fresh.signature === expected.signature && fresh.action === expected.action;
    if (!current) throw new Error('This sync preview is stale because a conversation changed. Preview it again.');
    return applyPreparedDesktopSync(shared, stateFile, fresh);
  });
}

async function syncDesktopSession(shared, stateFile, conversationId, token) {
  if (token) return applyDesktopSync(shared, stateFile, conversationId, token);
  const c = shared.get(conversationId);
  const threadId = c?.codexSyncLink?.threadId || c?.importThreadId;
  if (!threadId) throw new Error('This conversation was not imported from the Codex desktop app');
  return withImportLock(shared, threadId, async () => {
    const plan = await prepareDesktopSync(shared, stateFile, conversationId, null, false);
    return applyPreparedDesktopSync(shared, stateFile, plan);
  });
}

async function listCodexSyncSessions(shared, stateFile, { includeCandidates = false } = {}) {
  const sessions = await listDesktopSessionsDetailed(stateFile);
  const byId = new Map(sessions.map(session => [session.id, session]));
  const meta = shared.workspaces.sessionMeta();
  const linked = [...shared.items.values()].filter(c => !c.internal && (c.codexSyncLink?.threadId || c.importThreadId));
  const plans = [];
  for (const conversation of linked) {
    const threadId = conversation.codexSyncLink?.threadId || conversation.importThreadId;
    let preview;
    try {
      const plan = await prepareDesktopSync(shared, stateFile, conversation.id, byId.get(threadId) || null);
      preview = publicSyncPlan(plan);
    } catch (error) {
      preview = { id: conversation.id, threadId, action: 'review', direction: 'review',
        addedMessages: 0, pushedMessages: 0, error: error.message };
    }
    if (shared.items.get(conversation.id) !== conversation ||
        (conversation.codexSyncLink?.threadId || conversation.importThreadId) !== threadId) continue;
    plans.push({ ...preview, title: conversationTitle(conversation, meta),
      lastVerifiedAt: conversation.codexSyncLink?.lastVerifiedAt || null,
      paused: conversation.codexSyncPaused === true, activity: conversation.codexSyncActivity || [] });
  }
  plans.sort((a, b) => (shared.items.get(b.id)?.updatedAt || 0) - (shared.items.get(a.id)?.updatedAt || 0));
  const candidates = await listDesktopImportCandidatesDetailed(shared, stateFile, sessions);
  return { sessions: plans, review: candidates.review, ...(includeCandidates ? { codex: [...candidates] } : {}) };
}

async function reconnectDesktopSession(shared, stateFile, threadId, conversationId) {
  return withImportLock(shared, threadId, async () => {
    const existing = linkedConversation(shared, threadId, stateFile);
    if (existing && existing.id !== conversationId) throw new Error('Another Camellia conversation already owns this Codex link.');
    const sessions = await listDesktopSessionsDetailed(stateFile, { threadIds: [threadId] });
    const session = sessions[0];
    if (!session?.importable) throw new Error('The Codex history is missing or unreadable.');
    if (session.accountStatus && session.accountStatus !== 'current') throw new Error('Reconnect requires a conversation visible to the current ChatGPT account.');
    const c = shared.get(conversationId);
    const markerMatch = session.metaConversationId === c.id;
    const legacyMatch = legacyExportThreadId(c.id) === session.id;
    if (!markerMatch && !legacyMatch) throw new Error('The export record does not prove this conversation pairing.');
    if (c.importThreadId && c.importThreadId !== threadId) throw new Error('This conversation is linked to a different Codex thread.');
    const messages = await readRolloutMessages(session.rolloutPath, null, { allowIncomplete: false });
    const plan = buildTransferPlan({ conversation: c, localEntries: exportableEntries(shared, c),
      codexMessages: messages, session, stateFile });
    if (plan.action === 'conflict' || !plan.localBase || plan.localBase !== plan.codexBase)
      throw new Error('The two histories do not have a verified common prefix. Restore a separate copy instead.');
    c.importedFrom = 'camellia-export';
    ensureLink(c, stateFile, threadId, { createdBy: 'reconnect', evidence: markerMatch ? 'export-marker' : 'legacy-export-id',
      accountKey: session.accountKey });
    recordActivity(c, 'reconnect');
    shared.save(c);
    return { id: c.id, threadId };
  });
}

async function restoreDesktopCopy(shared, stateFile, threadId) {
  const sessions = await listDesktopSessionsDetailed(stateFile, { threadIds: [threadId] });
  if (!sessions[0]) throw new Error('The Codex session is no longer available.');
  if (sessions[0].accountStatus && sessions[0].accountStatus !== 'current')
    throw new Error('Restore requires a conversation visible to the current ChatGPT account.');
  const result = await importDesktopSessions(shared, stateFile, [threadId], () => {},
    { sessions, allowExportCopy: true });
  if (!result.imported.length) throw new Error(result.skipped[0]?.error || 'Could not restore the Codex copy.');
  return result.imported[0];
}

function requireDesktopLink(shared, conversationId, threadId) {
  const c = shared.get(conversationId);
  if (!threadId || (c.codexSyncLink?.threadId || c.importThreadId) !== threadId)
    throw new Error('The sync link changed. Refresh and try again.');
  return c;
}

async function unlinkDesktopSession(shared, conversationId, expectedThreadId, deleteRemote = null) {
  const c = shared.get(conversationId);
  const threadId = expectedThreadId ?? (c.codexSyncLink?.threadId || c.importThreadId);
  return withImportLock(shared, threadId, async () => {
    requireDesktopLink(shared, conversationId, threadId);
    if (deleteRemote) {
      await deleteRemote();
      if (shared.items.get(conversationId) !== c) return { id: conversationId };
      requireDesktopLink(shared, conversationId, threadId);
    }
    for (const key of ['codexSyncLink', 'codexSyncState', 'codexDesktopSync', 'codexExportSync', 'codexPush',
      'importThreadId', 'importedFrom', 'exportFormat', 'codexSyncActivity', 'codexSyncPaused']) delete c[key];
    shared.rebuildCodexLinkIndex?.();
    shared.save(c);
    return { id: c.id };
  });
}

async function codexThreadUrl(shared, stateFile, id, threadId, accountScope) {
  if (typeof threadId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(threadId))
    throw new Error('Invalid Codex thread ID.');
  const scope = await accountScope?.read({ force: true });
  const link = id ? requireDesktopLink(shared, id, threadId).codexSyncLink : null;
  if (scope?.status !== 'ok' || !scope.visibleThreadIds.has(threadId)
      || (link?.accountKey && link.accountKey !== scope.accountKey)
      || (link?.profileKey && link.profileKey !== profileKey(stateFile)))
    throw new Error('This Codex conversation is not visible to the current ChatGPT account. Sync is paused.');
  return 'codex://threads/' + threadId;
}

async function branchDesktopSession(shared, stateFile, conversationId) {
  const c = shared.get(conversationId);
  const threadId = c.codexSyncLink?.threadId || c.importThreadId;
  return withImportLock(shared, threadId, async () => {
    const plan = await prepareDesktopSync(shared, stateFile, conversationId, null, false);
    if (plan.action !== 'conflict') throw new Error('Create a branch only when the two histories have diverged.');
    const session = linkedSession(stateFile, threadId);
    const messages = await readRolloutMessages(session.rolloutPath, null, { allowIncomplete: false });
    const branch = shared.create(c.currentEngine, c.workspaceId, 'Codex branch of ' + c.title, c.cwd);
    for (const message of messages) shared.append(branch, { role: message.role, engine: 'codex', text: message.text,
      displayText: message.text, attachments: [] });
    branch.codexBranchOf = { conversationId: c.id, threadId, at: Date.now() };
    shared.save(branch);
    return { id: branch.id, threadId, messages: messages.length };
  });
}

function linkedSession(stateFile, threadId) {
  return listDesktopSessions(stateFile, { threadIds: [threadId] })[0]
    || withSnapshot(stateFile, db => {
      const r = db.prepare(`SELECT t.id, ${titleColumns}, t.cwd, t.source, t.rollout_path,
          COALESCE(t.updated_at_ms, t.updated_at * 1000) AS updatedAt,
          p.id AS projectId, p.name AS projectName, r.path AS projectPath FROM threads t
          LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN project_roots r ON r.project_id = t.project_id AND r.position = 0
          WHERE t.id = ?`).get(threadId);
      return r ? { id: r.id, title: sessionTitle(r),
        updatedAt: r.updatedAt, ...rolloutInfo(r.rollout_path),
        project: r.projectId ? { id: r.projectId, name: r.projectName || '', path: cleanPath(r.projectPath || '') } : null,
      } : null;
    });
}

function textContent(role, text) {
  return [{ type: role === 'user' ? 'input_text' : 'output_text', text }];
}

function conversationTitle(conversation, meta) {
  return String(meta?.titles?.[conversation.id] || conversation.title || conversation.summary || 'Untitled conversation')
    .trim() || 'Untitled conversation';
}

let exportOrdinal = 0;

function resetExportOrdinal(value = 0) { exportOrdinal = value; }

function exportRecord(timestamp, type, payload) {
  return JSON.stringify({ timestamp, ordinal: exportOrdinal++, type, payload }) + '\n';
}

const exportId = () => createHash('sha256').update([exportOrdinal, Math.random()].join(':')).digest('hex').slice(0, 24);
// Codex desktop reads a turn from its event stream, not only from response
// items. Each exported user message starts a turn with task_started and a
// UserMessage item_completed record, then the canonical response items.
const exportTurnId = () => randomUUID();

function exportRolloutHeader(conversation, threadId, home, meta, camelliaOrigin = true) {
  resetExportOrdinal();
  const title = conversationTitle(conversation, meta);
  const created = Number(conversation.createdAt) || Date.now();
  const cwd = conversation.cwd || home;
  const lines = [exportRecord(new Date(created).toISOString(), 'session_meta', {
    session_id: threadId, id: threadId, timestamp: new Date(created).toISOString(), cwd,
    account_scoped: true, runtime_workspace_roots: [cwd], context_window: { window_id: threadId },
    originator: 'Codex Desktop', cli_version: '0.0.0', source: 'vscode',
    thread_source: 'user', model_provider: 'openai', history_mode: 'paginated',
    ...(camelliaOrigin ? { [EXPORT_MARKER]: { version: 1, conversationId: conversation.id } } : {}),
  })];
  return { lines, createdAt: created, title, cwd };
}

async function writeMessageRecords(output, plan, messages) {
  let bytes = 0, count = 0, firstUser = '', updated = plan.updatedAt || Date.now();
  const turns = [];
  let active = null;
  let turnId = null;
  let userItemId = null;
  for (const message of messages) {
    const at = Number.isFinite(message.at) ? message.at : Date.now();
    if (message.role === 'user' || !turnId) {
      turnId = exportTurnId();
      userItemId = message.role === 'user' ? randomUUID() : null;
      const startedAt = at;
      const turnOrdinal = exportOrdinal;
      output.write(exportRecord(new Date(at).toISOString(), 'event_msg', {
        type: 'task_started', turn_attribution: { turn_id: turnId, turn_trigger: 'composer',
          parent_turn_id: null, initiating_agent_path: null, root_turn_id: turnId },
        turn_id: turnId, root_turn_id: turnId, started_at: Math.floor(at / 1000),
        collaboration_mode_kind: 'default',
      }));
      output.write(exportRecord(new Date(at).toISOString(), 'turn_context', {
        turn_id: turnId, root_turn_id: turnId, cwd: plan.cwd, approval_policy: 'on-request',
        approvals_reviewer: 'user', sandbox_policy: 'workspace-write',
        permission_profile: { type: 'disabled' }, active_permission_profile: { id: ':danger-full-access' },
        model: plan.conversation.model || 'gpt-5', collaboration_mode: { mode: 'default',
          settings: { model: plan.conversation.model || 'gpt-5', reasoning_effort: null, developer_instructions: null } },
      }));
      active = { turnId, startedAt, rolloutOrdinal: turnOrdinal, items: [] };
      turns.push(active);
    }
    if (message.role === 'user' && !userItemId) userItemId = randomUUID();
    const itemId = message.role === 'user' ? userItemId : 'msg_' + exportId();
    const timestamp = new Date(at).toISOString();
    const payload = message.role === 'user'
      ? { type: 'message', id: itemId, role: 'user', content: textContent('user', message.text) }
      : { type: 'message', status: 'completed', id: itemId, role: 'assistant',
        content: [{ type: 'output_text', text: message.text, annotations: [], logprobs: [] }], phase: 'final_answer' };
    payload.internal_chat_message_metadata_passthrough = { turn_id: turnId, create_time: at / 1000,
      content_item_kinds: [message.role === 'user' ? 'user.text' : 'unknown'] };
    const rolloutOrdinal = exportOrdinal++;
    const line = JSON.stringify({ timestamp, ordinal: rolloutOrdinal, type: 'response_item', payload,
      metadata: { retained_source: { id: { message_id: itemId, turn_id: turnId, role: message.role },
        revision: 'retained_' + exportId(), complete: true }, client_authored: false,
        user_input_order: message.role === 'user' ? 0 : 1 } }) + '\n';
    if (!output.write(line)) await new Promise(done => output.once('drain', done));
    if (message.role === 'user') {
      output.write(exportRecord(timestamp, 'event_msg', { type: 'item_completed', thread_id: plan.threadId,
        turn_id: turnId, item: { type: 'UserMessage', id: userItemId,
          content: [{ type: 'text', text: message.text, text_elements: [] }] },
        started_at_ms: at, completed_at_ms: at }));
    }
    if (message.role === 'assistant') {
      output.write(exportRecord(timestamp, 'event_msg', { type: 'item_completed', thread_id: plan.threadId,
        turn_id: turnId, item: { type: 'AgentMessage', id: itemId,
          content: [{ type: 'Text', text: message.text }], phase: 'final_answer' },
        started_at_ms: at, completed_at_ms: at }));
      output.write(exportRecord(timestamp, 'event_msg', { type: 'task_complete', turn_id: turnId,
        root_turn_id: turnId, last_agent_message: message.text,
        started_at: Math.floor(active.startedAt / 1000), completed_at: Math.floor(at / 1000),
        duration_ms: Math.max(0, at - active.startedAt) }));
    }
    if (active) active.items.push({
      id: message.role === 'user' ? userItemId : itemId, role: message.role, text: message.text,
      at, rolloutOrdinal,
    });
    bytes += Buffer.byteLength(line);
    if (bytes > MAX_MESSAGE_BYTES) throw new Error('This conversation exceeds the 64 MiB Codex history limit');
    if (!count && message.role === 'user') firstUser = message.text.slice(0, 200);
    count++;
    updated = at;
  }
  return { messageCount: count, firstUserMessage: firstUser, updatedAt: updated, turns, rolloutEndOrdinal: exportOrdinal };
}

function replacementRolloutPath(file, threadId) {
  const started = Date.now();
  for (let offset = 0; offset < 60; offset++) {
    const filename = 'rollout-' + new Date(started + offset * 1000).toISOString()
      .replace(/\.\d{3}Z$/, '').replace(/[:]/g, '-') + '-' + threadId + '.jsonl';
    const candidate = path.join(path.dirname(file), filename);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Could not allocate a new Codex rollout while the current file is open.');
}

async function writeRollout(plan, conversation, shared) {
  const messages = exportableEntries(shared, conversation);
  const temporary = plan.file + '.part';
  const output = fs.createWriteStream(temporary);
  let result;
  try {
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.once('finish', resolve);
      void (async () => {
        output.write(plan.lines.join(''));
        result = await writeMessageRecords(output, plan, messages);
        if (!result.messageCount) throw new Error('This conversation has no user or assistant text to export');
        output.end();
      })().catch(reject);
    });
    if (plan.backupFile) {
      fs.mkdirSync(path.dirname(plan.backupFile), { recursive: true });
      fs.copyFileSync(plan.file, plan.backupFile, fs.constants.COPYFILE_EXCL);
    }
    try { fs.renameSync(temporary, plan.file); }
    catch (error) {
      if (plan.mode !== 'overwrite' || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
      // Windows can permit reading and writing a rollout while denying its
      // replacement. Keep that file intact and switch the thread to a new one.
      const replacement = replacementRolloutPath(plan.file, plan.threadId);
      fs.renameSync(temporary, replacement);
      plan.previousRolloutPath = plan.file;
      plan.file = replacement;
    }
  } catch (error) {
    output.destroy();
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  const info = fs.statSync(plan.file);
  return { ...result, hashes: messages.map(messageHash), rolloutBytes: info.size, rolloutModifiedAt: info.mtimeMs };
}

async function writeAppendedRollout(plan, messages) {
  if (!messages.length) throw new Error('No new messages to append');
  resetExportOrdinal((Number.isSafeInteger(plan.lastOrdinal) ? plan.lastOrdinal : -1) + 1);
  const temporary = plan.file + '.append.part';
  const output = fs.createWriteStream(temporary);
  let result;
  try {
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.once('finish', resolve);
      void (async () => {
        if (!plan.existingEndsWithNewline) output.write('\n');
        result = await writeMessageRecords(output, plan, messages);
        output.end();
      })().catch(reject);
    });
    const fd = fs.openSync(plan.file, 'r+');
    const originalSize = fs.fstatSync(fd).size;
    let position = originalSize;
    try {
      const readFd = fs.openSync(temporary, 'r');
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        let bytesRead;
        while ((bytesRead = fs.readSync(readFd, buffer, 0, buffer.length, null)) > 0) {
          fs.writeSync(fd, buffer, 0, bytesRead, position);
          position += bytesRead;
        }
      } finally { fs.closeSync(readFd); }
      if (typeof fs.fsyncSync === 'function') fs.fsyncSync(fd);
    } catch (error) {
      try { fs.ftruncateSync(fd, originalSize); } catch {}
      throw error;
    } finally { fs.closeSync(fd); }
    const info = fs.statSync(plan.file);
    return { ...result, hashes: messages.map(messageHash), rolloutBytes: info.size, rolloutModifiedAt: info.mtimeMs };
  } finally {
    output.destroy();
    try { fs.rmSync(temporary, { force: true }); } catch {}
  }
}

function exportPlan(shared, ids, home, meta = shared.workspaces.sessionMeta()) {
  if (!Array.isArray(ids) || ids.length > MAX_LISTED_SESSIONS || ids.some(id => typeof id !== 'string' || !id))
    throw new Error('Select up to 1,000 Camellia conversations to export.');
  const threadIds = [...new Set(ids)];
  const selected = threadIds.map(id => shared.get(id));
  if (selected.some(conversation => !conversation)) throw new Error('A selected conversation is no longer available.');
  if (selected.some(conversation => meta.archived[conversation.id]))
    throw new Error('Restore the selected archived Camellia conversations before exporting.');
  const projects = exportProjectsById(shared, meta);
  const projectIds = desktopProjectIds(home, projects);
  const occupied = new Set(selected.map(conversation => conversation.importThreadId).filter(Boolean));
  const plans = [];
  for (const selectedConversation of selected) {
    const history = selectedConversation;
    const assignedWorkspaceId = meta.sessionWorkspace[history.id] || null;
    const workspace = projects.get(assignedWorkspaceId) || projectForPath(history.cwd, projects);
    const workspaceId = workspace?.id || null;
    const desktopIds = projectIds.get(workspaceId) || {};
    const workspaceCwd = workspace?.path && fs.existsSync(workspace.path) ? cleanPath(workspace.path) : null;
    const cwd = workspaceCwd || history.cwd;
    const conversation = { ...history, title: conversationTitle(history, meta), cwd };
    // Codex resolves rollouts by UUID. Earlier Camellia exports used a 32-hex
    // digest, which the desktop can list but cannot resume. Migrate those
    // exports to a UUID while keeping the Camellia conversation identity.
    const camelliaOrigin = history.importedFrom !== 'codex-desktop';
    const legacyExportId = conversation.importedFrom === 'camellia-export'
      && /^[0-9a-f]{32}$/i.test(conversation.importThreadId || '');
    const threadId = legacyExportId ? randomUUID() : (conversation.importThreadId || randomUUID());
    if (occupied.has(threadId) && threadId !== conversation.importThreadId)
      throw new Error('Two selected conversations map to the same Codex thread. Import one before exporting the other.');
    occupied.add(threadId);
    const rollout = exportRolloutHeader(conversation, threadId, home, meta, camelliaOrigin);
    const dir = path.join(home, 'sessions', new Date(rollout.createdAt).toISOString().slice(0, 4),
      String(new Date(rollout.createdAt).getUTCMonth() + 1).padStart(2, '0'),
      String(new Date(rollout.createdAt).getUTCDate()).padStart(2, '0'));
    // Codex parses the rollout filename as
    // `rollout-%Y-%m-%dT%H-%M-%S-<thread-uuid>.jsonl`. Milliseconds, a `Z`
    // suffix or a bare hash make the path non-canonical and block paginated
    // resume. The verified format omits the trailing Z.
    const filename = 'rollout-' + new Date(rollout.createdAt).toISOString()
      .replace(/\.\d{3}Z$/, '').replace(/[:]/g, '-') + '-' + threadId + '.jsonl';
    const projectPath = workspace?.path && fs.existsSync(workspace.path) ? workspace.path : rollout.cwd;
    const projectId = workspace?.id || (projectPath && fs.existsSync(projectPath)
      ? createHash('sha256').update(normalizedPath(projectPath)).digest('hex').slice(0, 24) : null);
    plans.push({ conversation, threadId, projectId, projectPath, desktopProjectId: desktopIds.legacyId,
      desktopProjectName: workspace?.name || (projectPath ? path.basename(projectPath) : null),
      desktopProjectPath: workspace?.path ? cleanPath(workspace.path) : null,
      appServerProjectId: desktopIds.appServerId || null,
      oldThreadId: legacyExportId ? history.importThreadId : null,
      existing: Boolean(history.importThreadId), camelliaOrigin, ...rollout,
      dir, file: path.join(dir, filename) });
  }
  return plans;
}

function exportProjectsById(shared, meta = shared.workspaces.sessionMeta()) {
  const projects = new Map();
  for (const workspace of meta.workspaces || []) {
    if (!workspace?.path) continue;
    projects.set(workspace.id, { id: workspace.id, name: workspace.name || path.basename(workspace.path),
      path: cleanPath(workspace.path), updatedAt: workspace.updatedAt || Date.now() });
  }
  return projects;
}

function projectForPath(projectPath, projects) {
  if (!projectPath) return null;
  let target;
  try { target = fs.realpathSync(cleanPath(projectPath)); } catch { target = path.resolve(cleanPath(projectPath)); }
  const key = pathKey(target);
  return [...projects.values()].find(project => {
    let root;
    try { root = fs.realpathSync(project.path); } catch { root = path.resolve(project.path); }
    return pathKey(root) === key;
  }) || null;
}

function isCamelliaProjectId(id) {
  return typeof id === 'string' && id.startsWith('ws-');
}

// Codex desktop migrated its projects from the legacy project ids in
// .codex-global-state.json to app-server ids in state_5.sqlite. Thread rows
// must reference the app-server id or the desktop lists the project as empty.
function desktopProjectIds(homeDir, projects) {
  const file = path.join(homeDir, '.codex-global-state.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const localProjects = state['local-projects'] && typeof state['local-projects'] === 'object'
    ? state['local-projects'] : {};
  const order = Array.isArray(state['project-order']) ? state['project-order'] : [];
  const appServerByLegacy = state['app-server-project-id-by-legacy-project-id-by-host']?.['local:' + path.resolve(homeDir)] || {};
  const byPath = new Map();
  let existing;
  try {
    existing = withSnapshot(path.join(homeDir, 'state_5.sqlite'), db => {
      const rows = db.prepare('SELECT p.id, r.path FROM projects p LEFT JOIN project_roots r ON r.project_id = p.id').all();
      return new Map(rows.filter(row => row.id && row.path && !isCamelliaProjectId(row.id)).map(row => [row.id, row.path]));
    });
  } catch { existing = new Map(); }
  for (const [id, rootPath] of existing) {
    if (!rootPath) continue;
    const key = pathKey(cleanPath(rootPath));
    if (!byPath.has(key)) byPath.set(key, { id, path: cleanPath(rootPath) });
  }
  const result = new Map();
  for (const project of projects.values()) {
    const key = pathKey(project.path);
    const legacyId = order.find(id => localProjects[id]?.rootPaths?.some(root => pathKey(cleanPath(root)) === key));
    const appServerId = (legacyId && appServerByLegacy[legacyId]) || byPath.get(key)?.id || null;
    const fallbackId = !appServerId && legacyId ? createHash('sha256')
      .update('camellia-project\n' + key).digest('hex').slice(0, 32) : null;
    result.set(project.id, { legacyId: legacyId || null, appServerId: appServerId || fallbackId });
  }
  return result;
}


function withJsonSnapshot(file, fn) {
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.camellia-state-'));
  const copy = path.join(dir, path.basename(file));
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, copy);
    const result = fn(copy);
    fs.renameSync(copy, file);
    return result;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function updateDesktopProjects(homeDir, plans, projects) {
  const file = path.join(homeDir, '.codex-global-state.json');
  if (!fs.existsSync(file)) return { updated: false };
  return withJsonSnapshot(file, copy => {
    let state = {};
    try { state = JSON.parse(fs.readFileSync(copy, 'utf8')); } catch { return { updated: false }; }
    const localProjects = state['local-projects'] && typeof state['local-projects'] === 'object'
      ? state['local-projects'] : {};
    const assignments = state['thread-project-assignments'] && typeof state['thread-project-assignments'] === 'object'
      ? state['thread-project-assignments'] : {};
    const hostIds = state['thread-project-membership-host-ids'] && typeof state['thread-project-membership-host-ids'] === 'object'
      ? state['thread-project-membership-host-ids'] : {};
    const projectOrder = Array.isArray(state['project-order']) ? state['project-order'] : [];
    const migrationKey = Object.keys(state).find(key => key.startsWith('electron-owner-value:app-server-projects-migration-by-host:'));
    const migration = migrationKey && state[migrationKey] && typeof state[migrationKey] === 'object'
      ? state[migrationKey] : null;
    const hostKey = 'local:' + path.resolve(homeDir);
    const localMigration = migration?.[hostKey] || {};
    const pending = new Set(Array.isArray(localMigration.pendingThreadAssignmentIds)
      ? localMigration.pendingThreadAssignmentIds : []);
    const mappings = state['app-server-project-id-by-legacy-project-id-by-host']
      && typeof state['app-server-project-id-by-legacy-project-id-by-host'] === 'object'
      ? { ...state['app-server-project-id-by-legacy-project-id-by-host'] } : {};
    const appServerByLegacy = mappings[hostKey] && typeof mappings[hostKey] === 'object' ? { ...mappings[hostKey] } : {};
    const projectByPath = new Map();
    for (const [id, project] of Object.entries(localProjects)) {
      for (const rootPath of Array.isArray(project?.rootPaths) ? project.rootPaths : []) {
        if (!rootPath) continue;
        const key = pathKey(cleanPath(rootPath));
        if (!projectByPath.has(key)) projectByPath.set(key, id);
      }
    }
    let changed = false;
    for (const plan of plans) {
      if (!plan.desktopProjectPath) continue;
      const existingId = projectByPath.get(pathKey(plan.desktopProjectPath));
      plan.desktopProjectId = existingId || plan.desktopProjectId;
      if (!plan.desktopProjectId) continue;
      if (plan.appServerProjectId) appServerByLegacy[plan.desktopProjectId] = plan.appServerProjectId;
      const previous = localProjects[plan.desktopProjectId] || {};
      const next = { ...previous, id: plan.desktopProjectId, name: plan.desktopProjectName,
        rootPaths: [plan.desktopProjectPath], createdAt: previous.createdAt || plan.createdAt,
        updatedAt: Math.max(Number(previous.updatedAt) || 0, plan.updatedAt) };
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        localProjects[plan.desktopProjectId] = next;
        changed = true;
      }
      if (!projectOrder.includes(plan.desktopProjectId)) projectOrder.push(plan.desktopProjectId);
    }
    for (const plan of plans) {
      if (!plan.desktopProjectId) continue;
      const previous = assignments[plan.threadId] || {};
      if (previous.projectId !== plan.desktopProjectId || previous.projectKind !== 'local') {
        assignments[plan.threadId] = { ...previous, projectId: plan.desktopProjectId, projectKind: 'local' };
        changed = true;
      }
      if (plan.oldThreadId) {
        delete assignments[plan.oldThreadId];
        delete hostIds[plan.oldThreadId];
        pending.delete(plan.oldThreadId);
      }
      if (hostIds[plan.threadId] !== 'local') { hostIds[plan.threadId] = 'local'; changed = true; }
      if (pending.delete(plan.threadId)) changed = true;
    }
    if (!changed) return { updated: false };
    const next = { ...state, 'local-projects': localProjects, 'thread-project-assignments': assignments };
    if (migration) {
      const pendingIds = [...pending];
      next[migrationKey] = { ...migration, [hostKey]: { ...localMigration, pendingThreadAssignmentIds: pendingIds,
        projectsMigrated: true, threadAssignmentsMigrated: pendingIds.length === 0, version: localMigration.version || 1 } };
    }
    next['thread-project-membership-host-ids'] = hostIds;
    mappings[hostKey] = appServerByLegacy;
    next['app-server-project-id-by-legacy-project-id-by-host'] = mappings;
    if (projectOrder.length) next['project-order'] = projectOrder;
    fs.writeFileSync(copy, JSON.stringify(next));
    return { updated: true };
  });
}

// Settings can store the last route both as a JSON object and inside the
// app-server migration record. Replace digest thread IDs anywhere in their
// JSON shape so a migrated export does not keep resurrecting the old route.
function migrateDesktopSetting(text, migrations) {
  if (typeof text !== 'string' || ![...migrations.keys()].some(id => text.includes(id))) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  let changed = false;
  const visit = node => {
    if (typeof node === 'string') {
      let next = node;
      for (const [oldId, newId] of migrations) next = next.split(oldId).join(newId);
      if (next !== node) changed = true;
      return next;
    }
    if (Array.isArray(node)) return node.map(visit);
    if (node && typeof node === 'object') {
      const copy = {};
      for (const [key, item] of Object.entries(node)) copy[key] = visit(item);
      return copy;
    }
    return node;
  };
  const next = visit(value);
  return changed ? JSON.stringify(next) : null;
}

// The desktop's global-state SQLite contains the last route and migration
// queue, while project assignments still live in the older JSON store. Keep
// both stores consistent when a digest thread ID is replaced by a UUID.
function updateDesktopGlobalState(homeDir, plans) {
  const file = path.join(homeDir, '.codex-global-state.sqlite');
  const migrations = new Map(plans.filter(plan => plan.oldThreadId).map(plan => [plan.oldThreadId, plan.threadId]));
  if (!fs.existsSync(file) || !migrations.size) return { updated: false };
  const db = new DatabaseSync(file);
  let updated = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (tableExists(db, 'settings')) {
        for (const row of db.prepare('SELECT scope, key, value FROM settings').all()) {
          const next = migrateDesktopSetting(row.value, migrations);
          if (next === null) continue;
          db.prepare('UPDATE settings SET value = ? WHERE scope = ? AND key = ?')
            .run(next, row.scope, row.key);
          updated = true;
        }
      }
      db.exec('COMMIT');
      return { updated };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}

// Codex Desktop keeps a second, append-only thread catalog in its own SQLite
// database. Migrating a thread in state_5.sqlite is not enough: a digest row
// left here appears as a duplicate that cannot be opened or deleted because
// the app-server no longer has a rollout for that ID.
function removeDesktopCatalogEntries(homeDir, legacyIds) {
  if (!legacyIds?.size) return { updated: false };
  const file = path.join(homeDir, 'sqlite', 'codex.db');
  if (!fs.existsSync(file)) return { updated: false };
  const db = new DatabaseSync(file);
  let removed = 0;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (tableExists(db, 'local_thread_catalog')) {
        for (const id of legacyIds) removed += db.prepare('DELETE FROM local_thread_catalog WHERE thread_id = ?').run(id).changes;
      }
      if (tableExists(db, 'local_thread_catalog_scan_entries')) {
        for (const id of legacyIds) removed += db.prepare('DELETE FROM local_thread_catalog_scan_entries WHERE thread_id = ?').run(id).changes;
      }
      if (tableExists(db, 'thread_timeline_ledger')) {
        for (const id of legacyIds) removed += db.prepare('DELETE FROM thread_timeline_ledger WHERE thread_id = ?').run(id).changes;
      }
      if (removed && tableExists(db, 'local_thread_catalog_metadata')) {
        const row = db.prepare('SELECT catalog_revision FROM local_thread_catalog_metadata WHERE id = 1').get();
        if (row) db.prepare('UPDATE local_thread_catalog_metadata SET catalog_revision = ? WHERE id = 1')
          .run(Number(row.catalog_revision) + 1);
      }
      db.exec('COMMIT');
      return { updated: removed > 0, removed };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}

function listCamelliaExportSessions(shared, { unlinkedOnly = false } = {}) {
  const meta = shared.workspaces.sessionMeta();
  const conversations = [...shared.items.values()].filter(conversation => !conversation.internal && !meta.archived[conversation.id]
    && !(unlinkedOnly && (conversation.codexSyncLink?.threadId || conversation.importThreadId)));
  const candidates = conversations
    .map(conversation => {
      try {
        const first = shared.firstTitleMessage(conversation);
        if (!first) return null;
        const workspaceId = meta.sessionWorkspace[conversation.id] || null;
        const workspace = meta.workspaces.find(item => item.id === workspaceId)
          || meta.workspaces.find(item => item.path && pathKey(item.path) === pathKey(conversation.cwd));
        return { id: conversation.id, title: conversationTitle(conversation, meta), engine: conversation.engine || 'shared',
          workspaceId: workspace?.id || workspaceId, cwd: workspace?.path || conversation.cwd || null, updatedAt: conversation.updatedAt || 0,
          busy: Boolean(shared.busy?.(conversation.id)),
          imported: Boolean(conversation.importThreadId), preview: String(first).replace(/\s+/g, ' ').slice(0, 160) };
      } catch { return null; }
    }).filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt);
  return { sessions: candidates.slice(0, MAX_LISTED_SESSIONS), truncated: candidates.length > MAX_LISTED_SESSIONS };
}

function backupPath(home) {
  return path.join(home, 'session-exports', new Date().toISOString().replace(/[:.]/g, '-'));
}

function stateBackup(home, stateFile) {
  const dir = backupPath(home), base = path.join(dir, 'state_5.sqlite');
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const suffix of ['', '-wal']) if (fs.existsSync(stateFile + suffix)) fs.copyFileSync(stateFile + suffix, base + suffix);
    const historyFile = path.join(home, 'thread_history_1.sqlite');
    for (const suffix of ['', '-wal']) if (fs.existsSync(historyFile + suffix))
      fs.copyFileSync(historyFile + suffix, path.join(dir, 'thread_history_1.sqlite' + suffix));
    if (fs.existsSync(stateFile + '-shm')) {
      try { fs.copyFileSync(stateFile + '-shm', base + '-shm'); } catch {}
    }
    return dir;
  } catch (error) {
    throw new Error('Could not create a Codex database backup: ' + error.message);
  }
}

function findThread(stateFile, threadId) {
  try {
    return withSnapshot(stateFile, db => db.prepare('SELECT id, rollout_path FROM threads WHERE id = ?').get(threadId));
  } catch { return null; }
}

function stateColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
}

function requiredColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all()
    .filter(row => row.notnull && row.dflt_value === null && !row.pk).map(row => row.name);
}

function tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function threadDefaults(db, plan, existing) {
  const values = {
    id: plan.threadId, rollout_path: cleanPath(plan.file), created_at: Math.floor(plan.createdAt / 1000),
    created_at_ms: plan.createdAt, updated_at: Math.floor(plan.updatedAt / 1000), updated_at_ms: plan.updatedAt,
    title: plan.title.slice(0, 500), first_user_message: plan.firstUserMessage || '', cwd: plan.cwd,
    // thread/list defaults to interactive sources. `exec` rows are treated as
    // automation history even though they appear under the right project.
    source: 'vscode', sandbox_policy: 'workspace-write', approval_mode: 'on-request', model_provider: 'openai',
    thread_source: 'user',
    tokens_used: 0, has_user_event: plan.messageCount ? 1 : 0, archived: 0, preview: plan.firstUserMessage || '',
    cli_version: '0.0.0', memory_mode: 'enabled', history_mode: 'paginated',
    recency_at: Math.floor(plan.updatedAt / 1000), recency_at_ms: plan.updatedAt, is_pinned: existing?.is_pinned ?? 0,
    model: plan.conversation.model || null,
  };
  if (existing) {
    // Refreshing a Codex-origin thread must keep its original provenance and
    // statistics. Camellia-origin exports keep source/cli_version as the
    // interactive desktop signature used by thread/list.
    if (!plan.camelliaOrigin) {
      for (const column of ['source', 'cli_version', 'thread_source', 'history_mode']) {
        if (existing[column] !== undefined && existing[column] !== null && existing[column] !== '') values[column] = existing[column];
      }
    }
    if (existing.tokens_used !== undefined && existing.tokens_used !== null) values.tokens_used = existing.tokens_used;
    if (existing.first_user_message) values.first_user_message = existing.first_user_message;
    if (existing.preview) values.preview = existing.preview;
    if (existing.has_user_event && plan.mode === 'refresh') values.has_user_event = existing.has_user_event;
  }
  // SQLite bindings accept only null, numbers, strings and buffers. Rows read
  // from node:sqlite are null-prototype objects; copying them wholesale can
  // also carry values that the driver cannot bind. Preserve only known scalar
  // columns for an existing row.
  if (existing) for (const [key, value] of Object.entries(existing)) {
    if (values[key] === undefined && (value === null || typeof value === 'string' || typeof value === 'number'
      || typeof value === 'bigint' || Buffer.isBuffer(value))) values[key] = value;
  }
  // node:sqlite rejects booleans. Coerce any copied boolean column to an
  // integer so an existing row cannot make the whole transaction unusable.
  for (const key of Object.keys(values)) if (typeof values[key] === 'boolean') values[key] = values[key] ? 1 : 0;
  return values;
}

function upsertThread(db, plan) {
  const columns = stateColumns(db, 'threads');
  const existing = db.prepare('SELECT * FROM threads WHERE id = ?').get(plan.threadId);
  const values = threadDefaults(db, plan, existing);
  const missing = requiredColumns(db, 'threads').filter(column => values[column] === undefined);
  if (missing.length) throw new Error('The local Codex index uses unsupported required columns: ' + missing.join(', '));
  if (columns.has('project_id')) values.project_id = plan.projectId || null;
  const writable = [...columns].filter(column => column !== 'id');
  if (existing) {
    const changed = writable.filter(column => Object.hasOwn(values, column)
      && (existing[column] ?? null) !== (values[column] ?? null));
    if (changed.length) db.prepare(`UPDATE threads SET ${changed.map(column => `${column} = ?`).join(', ')} WHERE id = ?`)
      .run(...changed.map(column => values[column]), plan.threadId);
    return false;
  }
  const used = writable.filter(column => Object.hasOwn(values, column));
  db.prepare(`INSERT INTO threads (id${used.length ? ', ' + used.join(', ') : ''}) VALUES (?${used.length ? ', ' + used.map(() => '?').join(', ') : ''})`)
    .run(plan.threadId, ...used.map(column => values[column]));
  return true;
}

function updateProjects(db, projects) {
  if (!tableExists(db, 'projects') || !projects.length) return;
  const columns = stateColumns(db, 'projects');
  const roots = tableExists(db, 'project_roots') ? stateColumns(db, 'project_roots') : null;
  const missing = requiredColumns(db, 'projects').filter(column => !['id', 'name', 'position', 'created_at_ms', 'updated_at_ms',
    'created_at', 'updated_at', 'metadata'].includes(column));
  if (missing.length) throw new Error('The local Codex project index uses unsupported required columns: ' + missing.join(', '));
  for (const project of projects) {
    const values = { id: project.id, name: project.name, position: 0, created_at: Math.floor(project.updatedAt / 1000),
      created_at_ms: project.updatedAt, updated_at: Math.floor(project.updatedAt / 1000), updated_at_ms: project.updatedAt,
      metadata: '{}' };
    const existing = db.prepare('SELECT * FROM projects WHERE id = ?').get(project.id);
    if (existing) {
      const changed = [...columns].filter(column => column !== 'id' && values[column] !== undefined && existing[column] !== values[column]);
      if (changed.length) db.prepare(`UPDATE projects SET ${changed.map(column => `${column} = ?`).join(', ')} WHERE id = ?`)
        .run(...changed.map(column => values[column]), project.id);
    } else {
      const used = [...columns].filter(column => values[column] !== undefined);
      db.prepare(`INSERT INTO projects (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`)
        .run(...used.map(column => values[column]));
    }
    if (roots?.has('project_id') && roots.has('path') && !db.prepare('SELECT 1 FROM project_roots WHERE project_id = ? LIMIT 1').get(project.id)) {
      const values = { project_id: project.id, path: project.path, position: 0 };
      const used = [...roots].filter(column => Object.hasOwn(values, column));
      db.prepare(`INSERT INTO project_roots (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`)
        .run(...used.map(column => values[column]));
    }
  }
}

function ensureAppServerProject(db, projects) {
  if (!tableExists(db, 'projects')) return;
  const columns = stateColumns(db, 'projects');
  const roots = tableExists(db, 'project_roots') ? stateColumns(db, 'project_roots') : null;
  if (!roots?.has('project_id') || !roots.has('path')) return;
  for (const project of projects) {
    if (!project.id || !project.path) continue;
    const exists = db.prepare('SELECT 1 FROM projects WHERE id = ?').get(project.id);
    if (exists) continue;
    const values = { id: project.id, name: project.name, position: 0, created_at: Math.floor(project.updatedAt / 1000),
      created_at_ms: project.updatedAt, updated_at: Math.floor(project.updatedAt / 1000), updated_at_ms: project.updatedAt,
      metadata: '{}' };
    const missing = requiredColumns(db, 'projects').filter(column => values[column] === undefined);
    if (missing.length) throw new Error('The local Codex project index uses unsupported required columns: ' + missing.join(', '));
    const used = [...columns].filter(column => values[column] !== undefined);
    db.prepare(`INSERT INTO projects (${used.join(', ')}) VALUES (${used.map(() => '?').join(', ')})`)
      .run(...used.map(column => values[column]));
    const rootValues = { project_id: project.id, path: project.path, position: 0 };
    const rootUsed = [...roots].filter(column => Object.hasOwn(rootValues, column));
    db.prepare(`INSERT INTO project_roots (${rootUsed.join(', ')}) VALUES (${rootUsed.map(() => '?').join(', ')})`)
      .run(...rootUsed.map(column => rootValues[column]));
  }
}

function writeStateIndex(stateFile, plans, projects, home) {
  if (!fs.existsSync(stateFile)) throw new Error('The local Codex database is unavailable.');
  for (const plan of plans) {
    const existing = findThread(stateFile, plan.threadId);
    if (existing && existing.rollout_path && !plan.previousRolloutPath) plan.file = cleanPath(existing.rollout_path);
  }
  const backup = stateBackup(home, stateFile);
  const db = new DatabaseSync(stateFile);
  let committed = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      // threads.project_id can be a foreign key. Create/reuse the referenced
      // project rows before inserting threads that point at them.
      const referenced = new Set(plans.map(plan => plan.projectId).filter(Boolean));
      updateProjects(db, projects.filter(project => referenced.has(project.id)));
      ensureAppServerProject(db, plans.filter(plan => plan.appServerProjectId).map(plan => ({
        id: plan.appServerProjectId, name: plan.desktopProjectName || path.basename(plan.projectPath || ''),
        path: plan.projectPath, updatedAt: plan.updatedAt,
      })));
      for (const project of projects) {
        if (!project.id || isCamelliaProjectId(project.id)) continue;
        ensureAppServerProject(db, [{ id: project.id, name: project.name, path: project.path, updatedAt: project.updatedAt }]);
      }
      // Older Camellia exports used `exec`, which Codex's default interactive
      // thread list filters out. Refresh them so the desktop can list them.
      const exportIds = plans.map(plan => plan.threadId);
      db.prepare(`UPDATE threads SET source = 'vscode' WHERE source = 'exec' AND id IN (${exportIds.map(() => '?').join(', ')})`)
        .run(...exportIds);
      for (const plan of plans) {
        if (!plan.oldThreadId) continue;
        db.prepare('DELETE FROM threads WHERE id = ?').run(plan.oldThreadId);
      }
      const inserted = plans.filter(plan => upsertThread(db, plan)).length;
      db.exec('COMMIT');
      committed = true;
      return { inserted, updated: plans.length - inserted, backup };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    db.close();
    if (!committed && backup) {
      try { fs.writeFileSync(path.join(backup, 'index-failure.txt'), 'The indexed rows were rolled back.\n'); } catch {}
    }
  }
}

function historyProjectionReady(home) {
  const file = path.join(home, 'thread_history_1.sqlite');
  if (!fs.existsSync(file)) return false;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return ['_sqlx_migrations', 'thread_turns', 'thread_items', 'thread_history_projection_state']
        .every(table => tableExists(db, table));
    } finally { db.close(); }
  } catch { return false; }
}

function writeHistoryProjection(home, plans) {
  const file = path.join(home, 'thread_history_1.sqlite');
  if (!fs.existsSync(file)) return { updated: false, reason: 'Codex has not initialized its history database for this profile.' };
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const plan of plans) {
        if (!(plan.turns || []).length) continue;
        // Incremental exports append turns to an existing rollout; never erase
        // projected tool turns already owned by Codex.
        if (plan.mode !== 'append') {
          db.prepare('DELETE FROM thread_turns WHERE thread_id = ?').run(plan.threadId);
          db.prepare('DELETE FROM thread_items WHERE thread_id = ?').run(plan.threadId);
        }
        if (plan.oldThreadId) {
          db.prepare('DELETE FROM thread_turns WHERE thread_id = ?').run(plan.oldThreadId);
          db.prepare('DELETE FROM thread_items WHERE thread_id = ?').run(plan.oldThreadId);
          db.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?').run(plan.oldThreadId);
        }
        let ordinal = 1;
        for (const turn of plan.turns || []) {
          const userItem = turn.items.find(item => item.role === 'user');
          const assistantItem = [...turn.items].reverse().find(item => item.role === 'assistant');
          const completed = turn.items.length ? turn.items[turn.items.length - 1].at : turn.startedAt;
          const turnOrdinal = turn.rolloutOrdinal ?? ordinal++;
          db.prepare(`INSERT OR REPLACE INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, started_at,
              completed_at, duration_ms, first_user_item_id, final_agent_item_id, root_turn_id)
            VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`).run(plan.threadId, turn.turnId, turnOrdinal,
            Math.floor(turn.startedAt / 1000), Math.floor(completed / 1000), Math.max(0, Math.floor((completed - turn.startedAt) / 1000)),
            userItem?.id || null, assistantItem?.id || null, turn.turnId);
          for (const item of turn.items) {
            const itemOrdinal = item.rolloutOrdinal ?? ordinal++;
            const itemJson = item.role === 'user'
              ? { type: 'userMessage', id: item.id, content: [{ type: 'text', text: item.text, text_elements: [] }] }
              : { type: 'agentMessage', id: item.id, text: item.text, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null };
            db.prepare(`INSERT OR REPLACE INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms,
                item_json, item_type, updated_at_ordinal, started_at_ms, completed_at_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(plan.threadId, turn.turnId, item.id, itemOrdinal,
              item.at, JSON.stringify(itemJson), item.role === 'user' ? 'userMessage' : 'agentMessage', itemOrdinal, item.at, item.at);
          }
        }
        db.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?').run(plan.threadId);
        db.prepare(`INSERT INTO thread_history_projection_state (thread_id, next_rollout_byte_offset, next_rollout_ordinal)
          VALUES (?, ?, ?)`).run(plan.threadId,
          plan.mode === 'append' ? (plan.rolloutBytes ?? Math.floor(plan.createdAt / 1000)) : Math.floor(plan.createdAt / 1000),
          plan.mode === 'append' ? (plan.rolloutEndOrdinal ?? plan.turns.length) : (plan.turns || []).length);
      }
      db.exec('COMMIT');
      return { updated: true };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally { db.close(); }
}

async function prepareExistingExportPlan(shared, plan, stateRow, syncPlan = null) {
  const c = shared.get(plan.conversation.id);
  const threadId = plan.threadId;
  const resolvedRollout = rolloutInfo(plan.file).rolloutPath;
  if (/\.zst$/i.test(resolvedRollout)) throw new Error(COMPRESSED_EXPORT_UNSUPPORTED);
  plan.file = resolvedRollout;
  plan.dir = path.dirname(plan.file);
  const scan = await scanRollout(plan.file, { allowIncomplete: false });
  const entries = exportableEntries(shared, c);
  plan.existingRollout = true;
  plan.originalBytes = fs.statSync(plan.file).size;
  plan.lastOrdinal = scan.lastOrdinal;
  plan.existingEndsWithNewline = scan.endsWithNewline;
  plan.existingCount = scan.messages.length;
  plan.mode = 'refresh';
  plan.turns = [];
  plan.messageCount = scan.messages.length;
  plan.updatedAt = Number(stateRow.updated_at_ms ?? (stateRow.updated_at ? stateRow.updated_at * 1000 : 0)) || plan.updatedAt;
  if (!plan.title) plan.title = plan.conversation.title;

  const transfer = buildTransferPlan({ conversation: c, localEntries: entries, codexMessages: scan.messages,
    session: { id: threadId, rolloutPath: plan.file, rolloutBytes: plan.originalBytes,
      rolloutModifiedAt: fs.statSync(plan.file).mtimeMs } });
  if (syncPlan?.action === 'overwrite-push') {
    if (transfer.action !== 'conflict' || transfer.signature !== syncPlan.baseSignature)
      throw new Error('This sync preview is stale because a conversation changed. Preview it again.');
    plan.mode = 'overwrite';
    plan.transfer = syncPlan;
  } else {
    if (transfer.action === 'conflict') throw new Error(CODEX_CONFLICT_ERROR);
    if (transfer.action === 'pull') throw new Error('Codex has newer messages for this conversation. Import them before exporting again.');
    plan.transfer = transfer;
    if (transfer.action === 'push') {
      plan.mode = 'append';
      plan.appendMessages = transfer.pushMessages;
      plan.pushedRows = transfer.pushMessages.map(entry => [entry.seq, messageHash(entry)]);
    }
  }
  plan.transfer.accountKey = plan.accountKey || null;
  plan.localHashes = plan.transfer.finalLocalHashes;
  plan.finalHashes = plan.transfer.finalCodexHashes;
  plan.syncSnapshot = { localMessageCount: plan.transfer.finalLocalHashes.length,
    localPrefixHash: prefixHash(plan.transfer.finalLocalHashes), codexMessageCount: plan.transfer.finalCodexHashes.length,
    codexPrefixHash: prefixHash(plan.transfer.finalCodexHashes) };
}

function assertExportIdle(shared, ids) {
  if (ids.some(id => shared.busy?.(id))) throw new Error('Wait for each selected conversation to finish before exporting.');
}

async function exportSessionsUnlocked(shared, stateFile, ids, log = () => {}, onProgress, { syncPlan = null } = {}) {
  if (exportInProgress.has(shared)) throw new Error('A Codex session export is already running.');
  assertExportIdle(shared, ids);
  exportInProgress.add(shared);
  try {
    if (!fs.existsSync(stateFile)) throw new Error('The local Codex database is unavailable.');
    const state = new DatabaseSync(stateFile, { readOnly: true });
    let archived, rows, plans, home, meta;
    try {
      archived = new Set(state.prepare('SELECT id FROM threads WHERE archived = 1').all().map(row => row.id));
      const legacyThreadIds = new Set(ids.flatMap(id => {
        const conversation = shared.get(id);
        return conversation?.importedFrom === 'camellia-export' && /^[0-9a-f]{32}$/i.test(conversation.importThreadId || '')
          ? [conversation.importThreadId] : [];
      }));
      ids = ids.filter(id => !archived.has(shared.get(id)?.importThreadId || '')
        || legacyThreadIds.has(shared.get(id)?.importThreadId));
      if (!ids.length) throw new Error('The selected conversations are archived in Codex.');
      home = path.dirname(stateFile);
      meta = shared.workspaces.sessionMeta();
      ids = ids.filter(id => shared.get(id) && !meta.archived[id]);
      if (!ids.length) throw new Error('The selected conversations are archived in Camellia.');
      plans = exportPlan(shared, ids, home, meta);
      if (!plans.length) throw new Error('Select at least one Camellia conversation to export.');
      rows = state.prepare(`SELECT * FROM threads WHERE id IN (${plans.map(() => '?').join(', ')})`)
        .all(...plans.map(plan => plan.threadId));
      const oldIds = plans.map(plan => plan.oldThreadId).filter(Boolean);
      if (oldIds.length) {
        const oldRows = state.prepare(`SELECT * FROM threads WHERE id IN (${oldIds.map(() => '?').join(', ')})`)
          .all(...oldIds);
        rows.push(...oldRows);
      }
    } finally { state.close(); }
    const account = await desktopAccountScope(stateFile);
    for (const plan of plans) {
      if (plan.existing && account) {
        const linkedAccount = plan.conversation.codexSyncLink?.accountKey;
        if (account.status !== 'ok')
          throw new Error('Could not verify the current ChatGPT account. Export is paused.');
        if (linkedAccount && account.accountKey && linkedAccount !== account.accountKey || !account.visibleThreadIds.has(plan.threadId))
          throw new Error('This Codex conversation is not visible to the current ChatGPT account. Export is paused.');
      }
      plan.accountKey = account?.status === 'ok' ? account.accountKey : null;
    }
    const rowsById = new Map(rows.map(row => [row.id, row]));
    const sessionsRoot = normalizedPath(path.join(home, 'sessions'));
    // Refresh normally writes back to the rollout path Codex already has on
    // disk. A confirmed overwrite can switch to its completed replacement later
    // when Windows denies replacement of the occupied original.
    for (const plan of plans) {
      const existingPath = rowsById.get(plan.threadId)?.rollout_path;
      if (!existingPath) continue;
      plan.file = cleanPath(existingPath);
      plan.dir = path.dirname(plan.file);
    }
    for (const plan of plans) {
      const disk = rowsById.get(plan.threadId)?.rollout_path;
      if (disk && !pathInside(sessionsRoot, normalizedPath(disk)))
        throw new Error('Codex has an existing thread with this ID outside its sessions directory. Export stopped.');
    }
    // A previous export can have failed after saving its ID but before the
    // Codex row became visible (for example after an older schema error).
    // A Camellia-created export may simply be recreated; only an imported
    // Codex-desktop thread needs the source row to still exist.
    const existingIds = new Set(plans.filter(plan => plan.existing && !plan.oldThreadId
      && plan.conversation.importedFrom !== 'camellia-export').map(plan => plan.threadId));
    if (existingIds.size) {
      const existingRows = [...existingIds].filter(id => rowsById.has(id));
      if (existingRows.length !== existingIds.size) throw new Error('An imported Codex session was deleted outside Camellia. Re-import it before exporting.');
    }
    // A legacy digest ID cannot be resolved by Codex, so it is safe to replace
    // without checking for messages the desktop appended to that unusable file.
    for (const plan of plans) if (plan.oldThreadId) rowsById.delete(plan.oldThreadId);
    // The selected conversation can start another turn during the account check.
    assertExportIdle(shared, ids);
    for (const plan of plans) {
      const row = rowsById.get(plan.threadId);
      if (row?.rollout_path && !plan.oldThreadId) await prepareExistingExportPlan(shared, plan, row, syncPlan);
      else plan.mode = 'create';
      if (syncPlan?.action === 'push' && plan.threadId === syncPlan.threadId
          && (plan.transfer?.signature !== syncPlan.signature || plan.transfer?.action !== 'push'))
        throw new Error('This sync preview is stale because a conversation changed. Preview it again.');
    }
    const written = [];
    try {
      for (const [index, plan] of plans.entries()) {
        fs.mkdirSync(plan.dir, { recursive: true });
        if (plan.mode === 'create' || plan.mode === 'overwrite') {
          if (plan.mode === 'overwrite') {
            if (!historyProjectionReady(home))
              throw new Error('Codex has not initialized a compatible history database. Open the thread in Codex, then preview the sync again.');
            const before = await scanRollout(plan.file, { allowIncomplete: false });
            if (fs.statSync(plan.file).size !== plan.originalBytes
                || prefixHash(before.messages.map(messageHash)) !== plan.transfer.sourceCodexPrefixHash)
              throw new Error('Codex history changed after the sync preview. No messages were overwritten.');
            plan.backupFile = path.join(backupPath(home), 'rollouts', randomUUID() + '.jsonl');
          }
          Object.assign(plan, await writeRollout(plan, plan.conversation, shared));
          if (plan.previousRolloutPath) {
            try {
              const before = await scanRollout(plan.previousRolloutPath, { allowIncomplete: false });
              if (fs.statSync(plan.previousRolloutPath).size !== plan.originalBytes
                  || prefixHash(before.messages.map(messageHash)) !== plan.transfer.sourceCodexPrefixHash)
                throw new Error('Codex history changed after the sync preview. No messages were overwritten.');
            } catch (error) {
              try { fs.rmSync(plan.file, { force: true }); } catch {}
              throw error;
            }
          }
          if (plan.mode === 'create') written.push(plan.file);
          if (plan.camelliaOrigin) {
            plan.finalHashes = plan.hashes;
            plan.localHashes = plan.hashes;
            plan.syncSnapshot = { localMessageCount: plan.hashes.length, localPrefixHash: prefixHash(plan.hashes),
              codexMessageCount: plan.hashes.length, codexPrefixHash: prefixHash(plan.hashes) };
          }
          if (plan.mode === 'create') plan.transfer = { id: plan.conversation.id, threadId: plan.threadId,
            action: 'reconcile', accountKey: plan.accountKey, addedMessages: 0, pushedMessages: 0,
            finalLocalHashes: plan.hashes, finalCodexHashes: plan.hashes };
        } else if (plan.mode === 'append') {
          if (!historyProjectionReady(home))
            throw new Error('Codex has not initialized a compatible history database. Open the thread in Codex, then preview the sync again.');
          const before = await scanRollout(plan.file, { allowIncomplete: false });
          if (fs.statSync(plan.file).size !== plan.originalBytes
              || prefixHash(before.messages.map(messageHash)) !== plan.transfer.sourceCodexPrefixHash)
            throw new Error('Codex history changed after the sync preview. No messages were appended.');
          if (!syncPlan) {
            plan.operationId = randomUUID();
            writeOperation(shared, { operationId: plan.operationId, conversationId: plan.conversation.id,
              threadId: plan.threadId, action: 'push', signature: plan.transfer.signature,
              localSeq: plan.conversation.seq, rolloutPath: plan.file, createdAt: Date.now(),
              finalSignature: prefixHash([...plan.transfer.finalLocalHashes, ...plan.transfer.finalCodexHashes]) });
          }
          Object.assign(plan, await writeAppendedRollout(plan, plan.appendMessages));
          plan.messageCount = plan.finalHashes.length;
        } else {
          plan.rolloutBytes = plan.originalBytes;
          try { plan.rolloutModifiedAt = fs.statSync(plan.file).mtimeMs; } catch {}
          plan.rolloutEndOrdinal = plan.lastOrdinal;
          plan.messageCount = plan.existingCount;
        }
        // The old rollout is retained as a backup when a legacy digest ID is
        // migrated. The index row is replaced by the new UUID below.
        onProgress?.({ phase: 'codex-export', files: index + 1, totalFiles: plans.length, percent: Math.round((index + 1) / plans.length * 100) });
      }
      onProgress?.({ phase: 'codex-export', files: plans.length, totalFiles: plans.length, phaseComplete: true });
      const projects = exportProjectsById(shared, meta);
      const selectedProjects = [...new Map(plans.filter(plan => plan.projectId && plan.projectPath).map(plan => [plan.projectId, {
        id: plan.projectId, name: projects.get(plan.projectId)?.name || path.basename(plan.projectPath),
        path: cleanPath(plan.projectPath), updatedAt: plan.updatedAt,
      }])).values()];
      for (const plan of plans) if (plan.appServerProjectId) plan.projectId = plan.appServerProjectId;
      const index = writeStateIndex(stateFile, plans, selectedProjects, home);
      let history = { updated: false };
      try { history = writeHistoryProjection(home, plans); }
      catch (error) { history = { updated: false, error: error.message }; log('Could not update Codex history projection: ' + error.message); }
      let desktopState = { updated: false };
      try {
        desktopState.global = updateDesktopGlobalState(home, plans);
      }
      catch (error) { desktopState.global = { updated: false, error: error.message }; log('Could not update Codex desktop route state: ' + error.message); }
      try {
        desktopState.catalog = removeDesktopCatalogEntries(home,
          new Set(plans.map(plan => plan.oldThreadId).filter(Boolean)));
      }
      catch (error) { desktopState.catalog = { updated: false, error: error.message }; log('Could not remove stale Codex catalog entries: ' + error.message); }
      for (const plan of plans) {
        const verified = await scanRollout(plan.file, { allowIncomplete: false });
        if (prefixHash(verified.messages.map(messageHash)) !== prefixHash(plan.finalHashes))
          throw new Error('Codex history verification failed. The sync operation was retained for recovery.');
      }
      for (const plan of plans) {
        const current = shared.get(plan.conversation.id);
        if (!current) continue;
        // An imported Codex thread keeps its source marker; only Camellia's
        // own exports use `camellia-export`.
        if (current.importedFrom !== 'codex-desktop') current.importedFrom = 'camellia-export';
        current.importThreadId = plan.threadId;
        current.exportFormat = 'v3';
        current.exportedAt = Date.now();
        if (plan.camelliaOrigin && plan.syncSnapshot) {
          current.codexExportSync = { version: 1, threadId: plan.threadId, ...plan.syncSnapshot };
          delete current.codexDesktopSync;
          delete current.codexPush;
        } else if (!plan.camelliaOrigin) {
          if (plan.pushedRows?.length) {
            const prior = current.codexPush?.threadId === plan.threadId ? current.codexPush.rows || [] : [];
            current.codexPush = { version: 1, threadId: plan.threadId, rows: [...prior, ...plan.pushedRows] };
          }
          if (plan.finalHashes && plan.localHashes) {
            const info = rolloutInfo(plan.file);
            current.codexDesktopSync = { version: 1, messageCount: plan.finalHashes.length,
              prefixHash: prefixHash(plan.finalHashes),
              localMessageCount: plan.localHashes.length, localPrefixHash: prefixHash(plan.localHashes),
              rolloutBytes: info.rolloutBytes, rolloutModifiedAt: info.rolloutModifiedAt,
              updatedAt: plan.updatedAt, title: plan.title || current.title };
          }
        }
        if (!syncPlan && plan.transfer) recordActivity(current, plan.mode === 'create' ? 'export' : plan.transfer.action,
          plan.mode === 'create' ? plan.messageCount : plan.transfer.pushedMessages);
        if (plan.transfer) commitSyncPlan(shared, stateFile, { ...plan.transfer,
          session: { rolloutPath: plan.file, rolloutBytes: plan.rolloutBytes,
            rolloutModifiedAt: plan.rolloutModifiedAt, updatedAt: plan.updatedAt } });
        else shared.save(current);
        if (!syncPlan) clearOperation(shared, current.id, plan.operationId);
      }
      try { Object.assign(desktopState, updateDesktopProjects(home, plans, projects)); }
      catch (error) { log('Could not update Codex desktop project state: ' + error.message); }
      log('exported ' + plans.length + ' Camellia conversations to Codex');
      return {
        exported: plans.map(plan => ({ id: plan.conversation.id, threadId: plan.threadId, title: plan.conversation.title,
          file: plan.file, messages: plan.messageCount })),
        ...index, desktopState, history,
      };
    } catch (error) {
      for (const file of written) { try { fs.rmSync(file, { force: true }); } catch {} }
      throw error;
    }
  } finally { exportInProgress.delete(shared); }
}

async function exportSessions(shared, stateFile, ids, log = () => {}, onProgress, { pairLocked = false, syncPlan = null } = {}) {
  const run = () => exportSessionsUnlocked(shared, stateFile, ids, log, onProgress, { syncPlan });
  if (pairLocked) return run();
  const threadIds = ids.map(id => {
    const conversation = shared.get(id);
    return conversation.codexSyncLink?.threadId || conversation.importThreadId;
  });
  return withImportLocks(shared, threadIds, run);
}

module.exports = { desktopStatePath, desktopHomePath, setDesktopAccountScopeReader,
  listDesktopSessions, listDesktopSessionsDetailed, listDesktopImportCandidates, listDesktopImportCandidatesDetailed,
  listCodexSyncSessions, listCamelliaExportSessions, readRolloutMessages, importDesktopSessions, syncDesktopSession,
  prepareDesktopSync, publicSyncPlan, applyDesktopSync, reconnectDesktopSession, restoreDesktopCopy,
  unlinkDesktopSession, branchDesktopSession, setDesktopSyncPaused, codexThreadUrl, resolveWorkspace, exportSessions,
  MAX_LISTED_SESSIONS, MAX_MESSAGE_BYTES, MAX_MESSAGE_COUNT };

