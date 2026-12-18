'use strict';

// Import sessions from the local Codex desktop app, read-only. The desktop app
// indexes its threads in ~/.codex/state_5.sqlite; message content lives in the
// shared rollout JSONL files under ~/.codex/sessions/. We never write there.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { jsonLines } = require('../shared/json-lines');
const { createHash } = require('node:crypto');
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

function conversationTitle(conversation) {
  return String(conversation.title || conversation.summary || 'Untitled conversation').trim() || 'Untitled conversation';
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

function exportRecord(timestamp, type, payload) {
  return JSON.stringify({ timestamp, type, payload }) + '\n';
}

function exportRolloutHeader(conversation, threadId, home) {
  const title = conversationTitle(conversation);
  const created = Number(conversation.createdAt) || Date.now();
  const cwd = conversation.cwd || home;
  const lines = [exportRecord(new Date(created).toISOString(), 'session_meta', {
    session_id: threadId, id: threadId, timestamp: new Date(created).toISOString(), cwd,
    originator: 'camellia', cli_version: '0.0.0', source: conversation.engine === 'codex' ? 'cli' : 'exec',
    thread_source: 'user', model_provider: 'openai',
  }), exportRecord(new Date(created).toISOString(), 'turn_context', {
    cwd, approval_policy: 'on-request', sandbox_policy: 'workspace-write', model: conversation.model || 'gpt-5',
  })];
  return { lines, createdAt: created, title, cwd };
}

async function writeRollout(plan, conversation, shared) {
  let bytes = 0, count = 0, firstUser = '', updated = plan.updatedAt || Date.now();
  const temporary = plan.file + '.part';
  const output = fs.createWriteStream(temporary);
  try {
    await new Promise((resolve, reject) => {
      output.once('error', reject);
      output.once('finish', resolve);
      void (async () => {
        output.write(plan.lines.join(''));
        for (const row of shared.historyRows(conversation)) {
          const message = exportRow(row);
          if (!message) continue;
          const line = exportRecord(new Date(message.at).toISOString(), 'response_item', {
            type: 'message', role: message.role, content: textContent(message.role, message.text),
          });
          bytes += Buffer.byteLength(line);
          if (bytes > MAX_MESSAGE_BYTES) throw new Error('This conversation exceeds the 64 MiB Codex history limit');
          if (!count && message.role === 'user') firstUser = message.text.slice(0, 200);
          count++;
          updated = message.at;
          if (!output.write(line)) await new Promise(done => output.once('drain', done));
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
  return { messageCount: count, firstUserMessage: firstUser, updatedAt: updated };
}

function exportPlan(shared, ids, home) {
  if (!Array.isArray(ids) || ids.length > MAX_LISTED_SESSIONS || ids.some(id => typeof id !== 'string' || !id))
    throw new Error('Select up to 1,000 Camellia conversations to export.');
  const threadIds = [...new Set(ids)];
  const selected = threadIds.map(id => shared.get(id));
  if (selected.some(conversation => !conversation)) throw new Error('A selected conversation is no longer available.');
  const projects = exportProjectsById(shared);
  const occupied = new Set(selected.map(conversation => conversation.importThreadId).filter(Boolean));
  const plans = [];
  for (const conversation of selected) {
    const threadId = conversation.importThreadId || createHash('sha256')
      .update([EXPORT_FORMAT, conversation.id].join('\n')).digest('hex').slice(0, 32);
    if (occupied.has(threadId) && threadId !== conversation.importThreadId)
      throw new Error('Two selected conversations map to the same Codex thread. Import one before exporting the other.');
    occupied.add(threadId);
    const rollout = exportRolloutHeader(conversation, threadId, home);
    const dir = path.join(home, 'sessions', new Date(rollout.createdAt).toISOString().slice(0, 4),
      String(new Date(rollout.createdAt).getUTCMonth() + 1).padStart(2, '0'),
      String(new Date(rollout.createdAt).getUTCDate()).padStart(2, '0'));
    const filename = 'rollout-' + new Date(rollout.createdAt).toISOString().replace(/[:.]/g, '-') + '-' + threadId + '.jsonl';
    const workspace = projects.get(conversation.workspaceId);
    const projectPath = workspace?.path && fs.existsSync(workspace.path) ? workspace.path : rollout.cwd;
    const projectId = workspace?.id || (projectPath && fs.existsSync(projectPath)
      ? createHash('sha256').update(normalizedPath(projectPath)).digest('hex').slice(0, 24) : null);
    plans.push({ conversation, threadId, projectId, projectPath, existing: Boolean(conversation.importThreadId), ...rollout,
      dir, file: path.join(dir, filename) });
  }
  return plans;
}

function exportProjectsById(shared) {
  const projects = new Map();
  for (const workspace of shared.workspaces.sessionMeta().workspaces || []) {
    if (!workspace?.path) continue;
    projects.set(workspace.id, { id: workspace.id, name: workspace.name || path.basename(workspace.path),
      path: cleanPath(workspace.path), updatedAt: workspace.updatedAt || Date.now() });
  }
  return projects;
}

function listCamelliaExportSessions(shared) {
  const conversations = [...shared.items.values()].filter(conversation => !conversation.archived);
  const candidates = conversations
    .map(conversation => {
      try {
        const first = shared.firstTitleMessage(conversation);
        if (!first) return null;
        return { id: conversation.id, title: conversationTitle(conversation), engine: conversation.engine || 'shared',
          workspaceId: conversation.workspaceId || null, cwd: conversation.cwd || null, updatedAt: conversation.updatedAt || 0,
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
    source: 'exec', sandbox_policy: 'workspace-write', approval_mode: 'on-request', model_provider: 'openai',
    thread_source: 'user',
    tokens_used: 0, has_user_event: plan.messageCount ? 1 : 0, archived: 0, preview: plan.firstUserMessage || '',
    cli_version: '0.0.0', memory_mode: 'enabled', history_mode: 'legacy',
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

function writeStateIndex(stateFile, plans, projects, home) {
  if (!fs.existsSync(stateFile)) throw new Error('The local Codex database is unavailable.');
    for (const plan of plans) {
    const existing = findThread(stateFile, plan.threadId);
    if (existing && existing.rollout_path && normalizedPath(existing.rollout_path) !== normalizedPath(plan.file))
      throw new Error('Codex already uses this session ID with another history file. Export stopped before changing the index.');
  }
  const backup = stateBackup(home, stateFile);
  const db = new DatabaseSync(stateFile);
  let committed = false;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    try {
      // threads.project_id is a foreign key. Create/reuse the project rows
      // first so a newly exported conversation can reference one.
      updateProjects(db, projects);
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

async function exportSessions(shared, stateFile, ids, log = () => {}, onProgress) {
  if (exportInProgress.has(shared)) throw new Error('A Codex session export is already running.');
  exportInProgress.add(shared);
  try {
    if (!fs.existsSync(stateFile)) throw new Error('The local Codex database is unavailable.');
    const state = new DatabaseSync(stateFile, { readOnly: true });
    let archived, rows, plans, home;
    try {
      archived = new Set(state.prepare('SELECT id FROM threads WHERE archived = 1').all().map(row => row.id));
      ids = ids.filter(id => !archived.has(shared.get(id)?.importThreadId || ''));
      if (!ids.length) throw new Error('The selected conversations are archived in Codex.');
      home = path.dirname(stateFile);
      plans = exportPlan(shared, ids, home);
      if (!plans.length) throw new Error('Select at least one Camellia conversation to export.');
      rows = state.prepare(`SELECT id, rollout_path FROM threads WHERE id IN (${plans.map(() => '?').join(', ')})`)
        .all(...plans.map(plan => plan.threadId));
    } finally { state.close(); }
    const rowsById = new Map(rows.map(row => [row.id, row]));
    for (const plan of plans) {
      const disk = rowsById.get(plan.threadId)?.rollout_path;
      if (disk && !pathInside(path.join(home, 'sessions'), disk))
        throw new Error('Codex has an existing thread with this ID outside its sessions directory. Export stopped.');
    }
    // A previous export can have failed after saving its ID but before the
    // Codex row became visible (for example after an older schema error).
    // A Camellia-created export may simply be recreated; only an imported
    // Codex-desktop thread needs the source row to still exist.
    const existingIds = new Set(plans.filter(plan => plan.existing
      && plan.conversation.importedFrom !== 'camellia-export').map(plan => plan.threadId));
    if (existingIds.size) {
      const existingRows = [...existingIds].filter(id => rowsById.has(id));
      if (existingRows.length !== existingIds.size) throw new Error('An imported Codex session was deleted outside Camellia. Re-import it before exporting.');
    }
    if (ids.some(id => shared.busy?.(id))) throw new Error('Wait for each selected conversation to finish before exporting.');
    for (const plan of plans) {
      const existing = findThread(stateFile, plan.threadId);
      if (!existing?.rollout_path) continue;
      const current = normalizedPath(existing.rollout_path);
      if (!pathInside(path.join(home, 'sessions'), current))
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
        onProgress?.({ phase: 'codex-export', files: index + 1, totalFiles: plans.length, percent: Math.round((index + 1) / plans.length * 100) });
      }
      onProgress?.({ phase: 'codex-export', files: plans.length, totalFiles: plans.length, phaseComplete: true });
      const projects = exportProjectsById(shared);
      const selectedProjects = [...new Map(plans.filter(plan => plan.projectId && plan.projectPath).map(plan => [plan.projectId, {
        id: plan.projectId, name: projects.get(plan.projectId)?.name || path.basename(plan.projectPath),
        path: cleanPath(plan.projectPath), updatedAt: plan.updatedAt,
      }])).values()];
      const index = writeStateIndex(stateFile, plans, selectedProjects, home);
      for (const plan of plans) if (!plan.conversation.importThreadId) {
        plan.conversation.importedFrom = 'camellia-export';
        plan.conversation.importThreadId = plan.threadId;
        shared.save(plan.conversation);
      }
      log('exported ' + plans.length + ' Camellia conversations to Codex');
      return {
        exported: plans.map(plan => ({ id: plan.conversation.id, threadId: plan.threadId, title: plan.conversation.title,
          file: plan.file, messages: plan.messageCount })),
        ...index,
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

