'use strict';

// Import sessions from the local Codex desktop app, read-only. The desktop app
// indexes its threads in ~/.codex/state_5.sqlite; message content lives in the
// shared rollout JSONL files under ~/.codex/sessions/. We never write there.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { jsonLines } = require('../shared/json-lines');
const { DatabaseSync } = require('node:sqlite');
const { pipeline } = require('node:stream/promises');
const { createZstdDecompress } = require('node:zlib');
const { zstdFrameValidator } = require('../shared/zstd-frames');

const MAX_LISTED_SESSIONS = 1000;
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE_COUNT = 100000;
const importsInProgress = new WeakMap();
const exportInProgress = new WeakSet();

const EXPORT_FORMAT = 'camellia-codex-sessions';
const MAX_EXPORT_BYTES = 512 * 1024 * 1024;

async function withImportLock(shared, threadId, action) {
  let pending = importsInProgress.get(shared);
  if (!pending) importsInProgress.set(shared, pending = new Set());
  if (pending.has(threadId)) throw new Error('This Codex session is already being imported or synced. Try again when it finishes.');
  pending.add(threadId);
  try { return await action(); } finally { pending.delete(threadId); }
}

const messageHash = message => createHash('sha256').update(JSON.stringify([message.role, message.text])).digest('hex');
const prefixHash = hashes => createHash('sha256').update(hashes.map(hash => hash + '\n').join('')).digest('hex');
const checkpoint = (session, messageCount, hash) => ({ version: 1, messageCount, prefixHash: hash,
  rolloutBytes: session.rolloutBytes, rolloutModifiedAt: session.rolloutModifiedAt,
  updatedAt: session.updatedAt, title: session.title });

function importedConversation(shared, threadId) {
  return [...shared.items.values()].find(conversation => conversation.importThreadId === threadId);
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
    const rows = db.prepare(`SELECT t.id, ${titleColumns}, t.cwd, t.source, t.rollout_path,
        COALESCE(t.created_at_ms, t.created_at * 1000) AS createdAt, COALESCE(t.updated_at_ms, t.updated_at * 1000) AS updatedAt,
        p.id AS projectId, p.name AS projectName, r.path AS projectPath
      FROM threads t LEFT JOIN projects p ON p.id = t.project_id
      LEFT JOIN project_roots r ON r.project_id = t.project_id AND r.position = 0
      WHERE ${where.join(' AND ')} ORDER BY updatedAt DESC, createdAt DESC LIMIT ?`).all(...parameters, limit + 1);
    const truncated = rows.length > limit;
    if (truncated) rows.length = limit;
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
      return [{
        id: r.id, title,
        cwd: cleanPath(r.cwd || ''), createdAt: r.createdAt, updatedAt: r.updatedAt,
        source: r.source, ...rolloutInfo(r.rollout_path),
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
  const candidates = sessions.flatMap(session => {
    const conversation = importedConversation(shared, session.id);
    if (!conversation) return [{ ...session, action: 'import' }];
    const saved = conversation.codexDesktopSync;
    if (saved?.version === 1 && saved.rolloutBytes === session.rolloutBytes
        && saved.rolloutModifiedAt === session.rolloutModifiedAt
        && saved.updatedAt === session.updatedAt && saved.title === session.title) return [];
    return [{ ...session, action: 'update', conversationId: conversation.id }];
  });
  Object.defineProperty(candidates, 'truncated', { value: sessions.truncated, enumerable: false });
  return candidates;
}

// Rollout JSONL keeps both response_item and event_msg copies of a turn; the
// response_item message rows are canonical here. Tool calls and reasoning are
// not imported.
async function readRolloutMessages(rolloutPath, onMessage, { maxMessageBytes = MAX_MESSAGE_BYTES, maxMessageCount = MAX_MESSAGE_COUNT } = {}) {
  const file = rolloutInfo(rolloutPath).rolloutPath;
  const messages = [];
  let messageBytes = 0;
  let messageCount = 0;
  let previous = null;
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
      if (row?.type !== 'response_item') continue;
      const payload = row.payload || {};
      if (payload.type !== 'message') continue;
      const role = payload.role === 'user' ? 'user' : payload.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      const parts = Array.isArray(payload.content) ? payload.content : [];
      let text = parts.filter(part => part && (part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string').map(part => part.text).join('\n').trim();
      if (!text) continue;
      if (role === 'user') {
        if (text.startsWith('<environment_context') || text.startsWith('# AGENTS.md')) continue;
        const myRequest = text.indexOf('## My request:');
        if (myRequest >= 0) text = text.slice(myRequest + '## My request:'.length).trim();
        if (!text) continue;
      }
      const message = { role, text, at: Date.parse(row.timestamp) || Date.now() };
      if (previous && message.role === previous.role && message.text === previous.text) continue;
      messageBytes += Buffer.byteLength(text, 'utf8');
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
  } finally {
    lines.destroy();
    input.destroy();
    source.destroy();
    await completed;
  }
  return messages;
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

async function importDesktopSessions(shared, stateFile, ids, log = () => {}) {
  if (!Array.isArray(ids) || ids.length > MAX_LISTED_SESSIONS || ids.some(id => typeof id !== 'string' || !id))
    throw new Error('Select up to 1,000 Codex sessions to import or update.');
  const threadIds = [...new Set(ids)];
  // The list may change between opening the dialog and clicking Import.
  // Resolve selected IDs directly instead of silently dropping off-list rows.
  const selected = listDesktopSessions(stateFile, { threadIds });
  const imported = [], updated = [], skipped = [];
  const available = new Set(selected.map(session => session.id));
  for (const threadId of threadIds) if (!available.has(threadId))
    skipped.push({ threadId, error: 'The Codex session is no longer available for import. Refresh the import list.' });
  for (const session of selected) {
    let conversation = null;
    try {
      await withImportLock(shared, session.id, async () => {
        const existing = importedConversation(shared, session.id);
        if (existing) {
          updated.push({ ...await syncDesktopConversation(shared, stateFile, existing.id, session), threadId: session.id });
          return;
        }
        const workspaceId = resolveWorkspace(shared, session.project);
        const cwd = workspaceId ? undefined : session.cwd && fs.existsSync(session.cwd) ? session.cwd : undefined;
        conversation = shared.create('codex', workspaceId, session.title, cwd);
        conversation.importedFrom = 'codex-desktop';
        conversation.importThreadId = session.id;
        conversation.createdAt = session.createdAt || Date.now();
        conversation.updatedAt = session.updatedAt || conversation.createdAt;
        let count = 0;
        const hash = createHash('sha256');
        await readRolloutMessages(session.rolloutPath, message => {
          const fingerprint = messageHash(message);
          hash.update(fingerprint + '\n');
          shared.append(conversation, { role: message.role, engine: 'codex', text: message.text, displayText: message.text, attachments: [],
            codexDesktopSource: { threadId: session.id, index: count++, hash: fingerprint } });
        });
        conversation.codexDesktopSync = checkpoint(session, count, hash.digest('hex'));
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


async function syncDesktopSession(shared, stateFile, conversationId) {
  const c = shared.get(conversationId);
  if (!c?.importThreadId) throw new Error('This conversation was not imported from the Codex desktop app');
  return withImportLock(shared, c.importThreadId, () => syncDesktopConversation(shared, stateFile, conversationId));
}

// Validate the last source prefix before appending. Source indexes on copied
// rows also prevent duplicates if the history write succeeded but saving the
// checkpoint failed. Native cursors and Camellia-only turns remain intact.
async function syncDesktopConversation(shared, stateFile, conversationId, listedSession) {
  const c = shared.get(conversationId);
  if (shared.busy(c.id)) throw new Error('Wait for this conversation to finish or stop it before syncing.');
  const rows = shared.rows(c);
  const seq = c.seq;
  const session = listedSession || listDesktopSessions(stateFile, { threadIds: [c.importThreadId] })[0]
    || withSnapshot(stateFile, db => {
      const r = db.prepare(`SELECT t.id, ${titleColumns}, t.cwd, t.source, t.rollout_path,
          COALESCE(t.updated_at_ms, t.updated_at * 1000) AS updatedAt,
          p.id AS projectId, p.name AS projectName, r.path AS projectPath FROM threads t
          LEFT JOIN projects p ON p.id = t.project_id LEFT JOIN project_roots r ON r.project_id = t.project_id AND r.position = 0
          WHERE t.id = ?`).get(c.importThreadId);
      return r ? { id: r.id, title: sessionTitle(r),
        updatedAt: r.updatedAt, ...rolloutInfo(r.rollout_path),
        project: r.projectId ? { id: r.projectId, name: r.projectName || '', path: cleanPath(r.projectPath || '') } : null,
      } : null;
    });
  if (!session) throw new Error('The session no longer exists in the Codex desktop app');
  const messages = await readRolloutMessages(session.rolloutPath);
  if (shared.items.get(c.id) !== c || c.seq !== seq || shared.busy(c.id))
    throw new Error('Conversation changed while syncing. Try again when it is idle.');
  const hashes = messages.map(messageHash);
  const saved = c.codexDesktopSync;
  let count = 0;
  if (saved) {
    if (saved.version !== 1 || !Number.isSafeInteger(saved.messageCount) || saved.messageCount < 0
        || saved.messageCount > messages.length || prefixHash(hashes.slice(0, saved.messageCount)) !== saved.prefixHash)
      throw new Error('Codex history changed before the last import. Incremental sync stopped; Camellia history was kept.');
    count = saved.messageCount;
  } else {
    // Legacy imports copied only role/text and had no source cursor. Their
    // common leading messages establish the initial cursor; a local suffix is
    // preserved, and all subsequent updates use the durable source checkpoint.
    const history = rows.filter(row => !row.internal && ['user', 'assistant'].includes(row.role));
    while (count < history.length && count < messages.length
        && history[count].role === messages[count].role && history[count].text === messages[count].text) count++;
    if (history.length && !count)
      throw new Error('The original imported messages no longer match Codex. Incremental sync stopped; Camellia history was kept.');
  }
  const copied = new Map(rows.filter(row => row.codexDesktopSource?.threadId === c.importThreadId)
    .map(row => [row.codexDesktopSource.index, row.codexDesktopSource.hash]));
  while (copied.has(count)) {
    if (copied.get(count) !== hashes[count])
      throw new Error('Codex history changed during the last sync. Camellia history was kept.');
    count++;
  }
  const addedMessages = messages.length - count;
  for (let index = count; index < messages.length; index++) {
    const message = messages[index];
    shared.append(c, { role: message.role, engine: 'codex', text: message.text, displayText: message.text, attachments: [],
      codexDesktopSource: { threadId: c.importThreadId, index, hash: hashes[index] } });
  }
  const titleChanged = Boolean(session.title && (!saved || saved.title !== session.title));
  if (titleChanged) c.title = session.title.slice(0, 80);
  const workspaceId = resolveWorkspace(shared, session.project);
  if (workspaceId && c.workspaceId !== workspaceId) { c.workspaceId = workspaceId; shared.workspaces.recordContext(c.id, workspaceId, c.cwd); }
  c.codexDesktopSync = checkpoint(session, messages.length, prefixHash(hashes));
  if (addedMessages || titleChanged) c.updatedAt = shared.stamp();
  shared.save(c);
  return { id: c.id, title: c.title, messages: messages.length, addedMessages };
}

function textContent(role, text) {
  return [{ type: role === 'user' ? 'input_text' : 'output_text', text }];
}

function conversationTitle(conversation, meta) {
  return String(meta?.titles?.[conversation.id] || conversation.title || conversation.summary || 'Untitled conversation')
    .trim() || 'Untitled conversation';
}

function exportMessages(rows) {
  return rows.filter(row => !row.internal && ['user', 'assistant'].includes(row.role) && typeof row.text === 'string' && row.text)
    .map(row => ({ role: row.role, text: row.text, at: Number(row.at) || Date.now() }));
}

function exportRow(row) {
  if (row.internal || !['user', 'assistant'].includes(row.role) || typeof row.text !== 'string' || !row.text) return null;
  return { role: row.role, text: row.text, at: Number(row.at) || Date.now() };
}

function exportMessageCount(shared, conversation) {
  let count = 0;
  for (const row of shared.historyRows(conversation)) if (exportRow(row)) count++;
  return count;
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

function exportRolloutHeader(conversation, threadId, home, meta) {
  resetExportOrdinal();
  const title = conversationTitle(conversation, meta);
  const created = Number(conversation.createdAt) || Date.now();
  const cwd = conversation.cwd || home;
  const lines = [exportRecord(new Date(created).toISOString(), 'session_meta', {
    session_id: threadId, id: threadId, timestamp: new Date(created).toISOString(), cwd,
    account_scoped: true, runtime_workspace_roots: [cwd], context_window: { window_id: threadId },
    originator: 'Codex Desktop', cli_version: '0.0.0', source: 'vscode',
    thread_source: 'user', model_provider: 'openai', history_mode: 'paginated',
  })];
  return { lines, createdAt: created, title, cwd };
}

async function writeRollout(plan, conversation, shared) {
  let bytes = 0, count = 0, firstUser = '', updated = plan.updatedAt || Date.now();
  const turns = [];
  let active = null;
  const temporary = plan.file + '.part';
  const output = fs.createWriteStream(temporary);
  try {
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.once('finish', resolve);
      void (async () => {
        output.write(plan.lines.join(''));
        let turnId = null;
        let userItemId = null;
        for (const row of shared.historyRows(conversation)) {
          const message = exportRow(row);
          if (!message) continue;
          if (message.role === 'user' || !turnId) {
            turnId = exportTurnId();
            userItemId = message.role === 'user' ? randomUUID() : null;
            const startedAt = message.at;
            const turnOrdinal = exportOrdinal;
            output.write(exportRecord(new Date(message.at).toISOString(), 'event_msg', {
              type: 'task_started', turn_attribution: { turn_id: turnId, turn_trigger: 'composer',
                parent_turn_id: null, initiating_agent_path: null, root_turn_id: turnId },
              turn_id: turnId, root_turn_id: turnId, started_at: Math.floor(message.at / 1000),
              collaboration_mode_kind: 'default',
            }));
            output.write(exportRecord(new Date(message.at).toISOString(), 'turn_context', {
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
          const timestamp = new Date(message.at).toISOString();
          const payload = message.role === 'user'
            ? { type: 'message', id: itemId, role: 'user', content: textContent('user', message.text) }
            : { type: 'message', status: 'completed', id: itemId, role: 'assistant',
              content: [{ type: 'output_text', text: message.text, annotations: [], logprobs: [] }], phase: 'final_answer' };
          payload.internal_chat_message_metadata_passthrough = { turn_id: turnId, create_time: message.at / 1000,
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
              started_at_ms: message.at, completed_at_ms: message.at }));
          }
          if (message.role === 'assistant') {
            output.write(exportRecord(timestamp, 'event_msg', { type: 'item_completed', thread_id: plan.threadId,
              turn_id: turnId, item: { type: 'AgentMessage', id: itemId,
                content: [{ type: 'Text', text: message.text }], phase: 'final_answer' },
              started_at_ms: message.at, completed_at_ms: message.at }));
            output.write(exportRecord(timestamp, 'event_msg', { type: 'task_complete', turn_id: turnId,
              root_turn_id: turnId, last_agent_message: message.text,
              started_at: Math.floor(active.startedAt / 1000), completed_at: Math.floor(message.at / 1000),
              duration_ms: Math.max(0, message.at - active.startedAt) }));
          }
          if (active) active.items.push({
            id: message.role === 'user' ? userItemId : itemId, role: message.role, text: message.text,
            at: message.at, rolloutOrdinal,
          });
          bytes += Buffer.byteLength(line);
          if (bytes > MAX_MESSAGE_BYTES) throw new Error('This conversation exceeds the 64 MiB Codex history limit');
          if (!count && message.role === 'user') firstUser = message.text.slice(0, 200);
          count++;
          updated = message.at;
        }
        if (!count) throw new Error('This conversation has no user or assistant text to export');
        output.end();
      })().catch(reject);
    });
    fs.renameSync(temporary, plan.file);
  } catch (error) {
    output.destroy();
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
  return { messageCount: count, firstUserMessage: firstUser, updatedAt: updated, turns, rolloutEndOrdinal: exportOrdinal };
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
    const legacyExportId = conversation.importedFrom === 'camellia-export'
      && /^[0-9a-f]{32}$/i.test(conversation.importThreadId || '');
    const threadId = legacyExportId ? randomUUID() : (conversation.importThreadId || randomUUID());
    if (occupied.has(threadId) && threadId !== conversation.importThreadId)
      throw new Error('Two selected conversations map to the same Codex thread. Import one before exporting the other.');
    occupied.add(threadId);
    const rollout = exportRolloutHeader(conversation, threadId, home, meta);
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
      existing: Boolean(history.importThreadId), ...rollout,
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

function listCamelliaExportSessions(shared) {
  const meta = shared.workspaces.sessionMeta();
  const conversations = [...shared.items.values()].filter(conversation => !meta.archived[conversation.id]);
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
    if (existing && existing.rollout_path) plan.file = cleanPath(existing.rollout_path);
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

function writeHistoryProjection(home, plans) {
  const file = path.join(home, 'thread_history_1.sqlite');
  if (!fs.existsSync(file)) {
    const db = new DatabaseSync(file);
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS thread_turns (
        thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL,
        status TEXT NOT NULL, error_json TEXT, started_at INTEGER, completed_at INTEGER,
        duration_ms INTEGER, first_user_item_id TEXT, final_agent_item_id TEXT,
        rollout_byte_offset INTEGER, rollout_end_ordinal INTEGER, rollout_end_byte_offset INTEGER,
        root_turn_id TEXT, client_turn_id TEXT, PRIMARY KEY (thread_id, turn_id))`);
      db.exec(`CREATE TABLE IF NOT EXISTS thread_items (
        thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
        rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_json TEXT NOT NULL,
        item_type TEXT NOT NULL DEFAULT '', updated_at_ordinal INTEGER NOT NULL DEFAULT 0,
        started_at_ms INTEGER, completed_at_ms INTEGER, PRIMARY KEY (thread_id, turn_id, item_id))`);
      db.exec(`CREATE TABLE IF NOT EXISTS thread_history_projection_state (
        thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER NOT NULL,
        next_rollout_ordinal INTEGER NOT NULL, items_revision TEXT, items_revision_byte_offset INTEGER)`);
    } finally { db.close(); }
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const plan of plans) {
        db.prepare('DELETE FROM thread_turns WHERE thread_id = ?').run(plan.threadId);
        db.prepare('DELETE FROM thread_items WHERE thread_id = ?').run(plan.threadId);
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
          db.prepare(`INSERT INTO thread_turns (thread_id, turn_id, rollout_ordinal, status, started_at,
              completed_at, duration_ms, first_user_item_id, final_agent_item_id, root_turn_id)
            VALUES (?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`).run(plan.threadId, turn.turnId, turnOrdinal,
            Math.floor(turn.startedAt / 1000), Math.floor(completed / 1000), Math.max(0, Math.floor((completed - turn.startedAt) / 1000)),
            userItem?.id || null, assistantItem?.id || null, turn.turnId);
          for (const item of turn.items) {
            const itemOrdinal = item.rolloutOrdinal ?? ordinal++;
            const itemJson = item.role === 'user'
              ? { type: 'userMessage', id: item.id, content: [{ type: 'text', text: item.text, text_elements: [] }] }
              : { type: 'agentMessage', id: item.id, text: item.text, phase: 'final_answer', memoryCitation: null, delivery: null, questions: null };
            db.prepare(`INSERT INTO thread_items (thread_id, turn_id, item_id, rollout_ordinal, created_at_ms,
                item_json, item_type, updated_at_ordinal, started_at_ms, completed_at_ms)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(plan.threadId, turn.turnId, item.id, itemOrdinal,
              item.at, JSON.stringify(itemJson), item.role === 'user' ? 'userMessage' : 'agentMessage', itemOrdinal, item.at, item.at);
          }
        }
        db.prepare('DELETE FROM thread_history_projection_state WHERE thread_id = ?').run(plan.threadId);
        db.prepare(`INSERT INTO thread_history_projection_state (thread_id, next_rollout_byte_offset, next_rollout_ordinal)
          VALUES (?, ?, ?)`).run(plan.threadId, Math.floor(plan.createdAt / 1000), (plan.turns || []).length);
      }
      db.exec('COMMIT');
      return { updated: true };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally { db.close(); }
}

async function exportSessions(shared, stateFile, ids, log = () => {}, onProgress) {
  if (exportInProgress.has(shared)) throw new Error('A Codex session export is already running.');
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
      rows = state.prepare(`SELECT id, rollout_path FROM threads WHERE id IN (${plans.map(() => '?').join(', ')})`)
        .all(...plans.map(plan => plan.threadId));
      const oldIds = plans.map(plan => plan.oldThreadId).filter(Boolean);
      if (oldIds.length) {
        const oldRows = state.prepare(`SELECT id, rollout_path FROM threads WHERE id IN (${oldIds.map(() => '?').join(', ')})`)
          .all(...oldIds);
        rows.push(...oldRows);
      }
    } finally { state.close(); }
    const rowsById = new Map(rows.map(row => [row.id, row]));
    const sessionsRoot = normalizedPath(path.join(home, 'sessions'));
    // Refresh must write back to the rollout path Codex already has on disk.
    // Otherwise the index keeps pointing at the old file while a new file is
    // written, and Codex resumes stale or missing history.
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
    if (ids.some(id => shared.busy?.(id))) throw new Error('Wait for each selected conversation to finish before exporting.');
    for (const plan of plans) {
      const existing = findThread(stateFile, plan.threadId);
      if (!existing?.rollout_path) continue;
      const current = normalizedPath(existing.rollout_path);
      if (!pathInside(sessionsRoot, current))
        throw new Error('Codex has an existing thread with this ID outside its sessions directory. Export stopped.');
      // Refreshing an existing imported or exported thread must never discard
      // messages Codex appended after the last transfer.
      let existingCount = 0;
      await readRolloutMessages(existing.rollout_path, () => { existingCount++; });
      if (existingCount > exportMessageCount(shared, plan.conversation))
        throw new Error('Codex has newer messages for this conversation. Import them before exporting again.');
    }
    const written = [];
    try {
      for (const [index, plan] of plans.entries()) {
        fs.mkdirSync(plan.dir, { recursive: true });
        Object.assign(plan, await writeRollout(plan, plan.conversation, shared));
        written.push(plan.file);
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
      catch (error) { log('Could not update Codex history projection: ' + error.message); }
      let desktopState = { updated: false };
      try {
        desktopState.global = updateDesktopGlobalState(home, plans);
      }
      catch (error) { log('Could not update Codex desktop route state: ' + error.message); }
      try {
        desktopState.catalog = removeDesktopCatalogEntries(home,
          new Set(plans.map(plan => plan.oldThreadId).filter(Boolean)));
      }
      catch (error) { log('Could not remove stale Codex catalog entries: ' + error.message); }
      for (const plan of plans) if (!plan.conversation.importThreadId || plan.oldThreadId
          || !plan.conversation.exportFormat) {
        const current = shared.get(plan.conversation.id);
        // An imported Codex thread keeps its source marker; only Camellia's
        // own exports use `camellia-export`.
        if (!current.importThreadId || current.importedFrom === 'camellia-export') current.importedFrom = 'camellia-export';
        current.importThreadId = plan.threadId;
        current.exportFormat = 'v2';
        current.exportedAt = Date.now();
        shared.save(current);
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

module.exports = { desktopStatePath, desktopHomePath, listDesktopSessions, listDesktopImportCandidates, listCamelliaExportSessions,
  readRolloutMessages, importDesktopSessions, syncDesktopSession, resolveWorkspace, exportSessions,
  MAX_LISTED_SESSIONS, MAX_MESSAGE_BYTES, MAX_MESSAGE_COUNT };

