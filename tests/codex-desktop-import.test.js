'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { zstdCompressSync } = require('node:zlib');
const { SharedConversations } = require('../src/engines/shared-conversations');
const { listDesktopSessions, listDesktopSessionsDetailed, listDesktopImportCandidates, listDesktopImportCandidatesDetailed,
  listCodexSyncSessions, readRolloutMessages, importDesktopSessions, syncDesktopSession, prepareDesktopSync, applyDesktopSync,
  reconnectDesktopSession, restoreDesktopCopy, branchDesktopSession, exportSessions, listCamelliaExportSessions,
  desktopStatePath, setDesktopAccountScopeReader, setDesktopSyncPaused, unlinkDesktopSession,
  codexThreadUrl } = require('../src/main/codex-desktop-import');
const { createDesktopAccountScope } = require('../src/main/codex-desktop-account');
const { legacyExportThreadId, profileKey, prefixHash, writeOperation, readOperation } = require('../src/main/codex-session-sync');
const { createCodexSyncAutomation } = require('../src/main/codex-sync-auto');

function stateFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-desktop-import-test-'));
  let db;
  t.after(() => { try { db?.close(); } catch {} fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const file = path.join(root, 'state_5.sqlite');
  db = new DatabaseSync(file);
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL DEFAULT '', first_user_message TEXT NOT NULL DEFAULT '', preview TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
    project_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    created_at_ms INTEGER, updated_at_ms INTEGER)`);
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE project_roots (project_id TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL DEFAULT '')`);
  return { root, file, get db() { return db; }, close: () => db.close() };
}

// Current Codex schemas add NOT NULL columns and foreign keys that the small
// legacy fixture above does not have. Export writes into the real table shape,
// so keep one fixture with integer flags and a project foreign key.
function currentStateFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-desktop-current-'));
  let db;
  t.after(() => { try { db?.close(); } catch {} fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  const file = path.join(root, 'state_5.sqlite');
  db = new DatabaseSync(file);
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0,
    metadata TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)`);
  db.exec(`CREATE TABLE project_roots (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL DEFAULT '', PRIMARY KEY (project_id, position))`);
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, source TEXT NOT NULL, model_provider TEXT NOT NULL, cwd TEXT NOT NULL,
    title TEXT NOT NULL, sandbox_policy TEXT NOT NULL, approval_mode TEXT NOT NULL,
    tokens_used INTEGER NOT NULL DEFAULT 0, has_user_event INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
    cli_version TEXT NOT NULL DEFAULT '', first_user_message TEXT NOT NULL DEFAULT '', memory_mode TEXT NOT NULL DEFAULT 'enabled',
    model TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, thread_source TEXT, preview TEXT NOT NULL DEFAULT '',
    recency_at INTEGER NOT NULL DEFAULT 0, recency_at_ms INTEGER NOT NULL DEFAULT 0,
    history_mode TEXT NOT NULL DEFAULT 'legacy', name TEXT, is_pinned INTEGER NOT NULL DEFAULT 0,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL)`);
  return { root, file, get db() { return db; }, close: () => db.close() };
}

function addThread(db, { id, title = '', name = '', first = '', cwd = 'D:/work', source = 'vscode', archived = 0, projectId = null, rollout = '' }) {
  db.prepare(`INSERT INTO threads (id, rollout_path, title, name, first_user_message, cwd, source, archived, project_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, rollout, title, name, first, cwd, source, archived, projectId, 1789000000, 1789000000);
}

function addProject(db, { id, name = '', roots = [] }) {
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(id, name);
  for (const [position, rootPath] of roots.entries()) {
    db.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)').run(id, position, rootPath);
  }
}

function writeRollout(root, name, rows) {
  const file = path.join(root, name);
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function writeCompressedRollout(root, name, rows) {
  const file = path.join(root, name);
  fs.writeFileSync(file, zstdCompressSync(Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n')));
  return file;
}

function initializeHistory(root) {
  const db = new DatabaseSync(path.join(root, 'thread_history_1.sqlite'));
  db.exec(`CREATE TABLE _sqlx_migrations (version INTEGER PRIMARY KEY, success INTEGER NOT NULL);
    INSERT INTO _sqlx_migrations VALUES (1, 1);
    CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL,
      status TEXT NOT NULL, error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER,
      first_user_item_id TEXT, final_agent_item_id TEXT, rollout_byte_offset INTEGER, rollout_end_ordinal INTEGER,
      rollout_end_byte_offset INTEGER, root_turn_id TEXT, client_turn_id TEXT, PRIMARY KEY (thread_id, turn_id));
    CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_json TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT '', updated_at_ordinal INTEGER NOT NULL DEFAULT 0,
      started_at_ms INTEGER, completed_at_ms INTEGER, PRIMARY KEY (thread_id, turn_id, item_id));
    CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER NOT NULL,
      next_rollout_ordinal INTEGER NOT NULL, items_revision TEXT, items_revision_byte_offset INTEGER);`);
  db.close();
}

function sharedFixture(root) {
  const dir = path.join(root, 'conversations');
  let config = {};
  return new SharedConversations({ dir, loadConfig: () => config, saveConfig: p => { config = { ...config, ...p }; },
    drivers: { codex: { settings: () => ({ connection: 'api', model: 'fixture' }) } } });
}

const responseItem = (role, text, at = '2026-09-16T10:00:00.000Z') =>
  ({ timestamp: at, type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });

test('desktop session listing skips subagents, archived rows and empty titles, and disables missing rollouts', t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'a.jsonl', [responseItem('user', 'hello')]);
  addThread(db, { id: 'main', name: 'Main chat', rollout });
  addThread(db, { id: 'sub', name: 'Subagent', source: '{"subagent":{"other":"x"}}', rollout });
  addThread(db, { id: 'archived', name: 'Archived', archived: 1, rollout });
  addThread(db, { id: 'unnamed', title: 'Generated title', first: 'First message', rollout });
  addThread(db, { id: 'empty', rollout });
  addThread(db, { id: 'whitespace', name: ' \t\n', title: '\r ', first: '\t', rollout });
  addThread(db, { id: 'gone', name: 'No file left', rollout: path.join(root, 'missing.jsonl') });
  close();
  const sessions = listDesktopSessions(file);
  assert.deepEqual(sessions.map(s => s.id), ['main', 'unnamed', 'gone']);
  assert.equal(sessions[0].title, 'Main chat');
  assert.equal(sessions[1].title, 'Generated title');
  assert.equal(sessions[1].importable, true);
  assert.equal(sessions[2].importable, false);
  assert.equal(sessions[2].title, 'No file left');
  assert.deepEqual(listDesktopSessions(file, { excludeIds: new Set(['main']) }).map(s => s.id), ['unnamed', 'gone']);
});

test('the user-visible name takes priority, and cwd falls back to a matching project root', t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'n.jsonl', [responseItem('user', 'hello')]);
  const projectDir = path.join(root, 'proj'); fs.mkdirSync(projectDir);
  addProject(db, { id: 'p1', name: 'ARDS', roots: [projectDir, path.join(root, 'secondary')] });
  addThread(db, { id: 'named', title: 'Raw title wrapper', name: '## My request:\n real working session', cwd: projectDir, rollout });
  addThread(db, { id: 'plain', name: 'No project here', rollout });
  close();
  const sessions = listDesktopSessions(file);
  const named = sessions.find(s => s.id === 'named');
  assert.equal(named.title, 'real working session');
  assert.deepEqual(named.project, { id: 'p1', name: 'ARDS', path: projectDir });
  assert.equal(sessions.find(s => s.id === 'plain').project, null);
});

test('unnamed sessions fall back to cleaned titles, first messages and previews before the scan cap', t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'fallback.jsonl', [responseItem('user', 'hello')]);
  addThread(db, { id: 'title', name: ' \t', title: '## My request:\n标题', first: 'Lower priority', rollout });
  addThread(db, { id: 'first', name: '## My request:', title: ' ', first: '## My request:\n首条问题', rollout });
  addThread(db, { id: 'preview', rollout });
  db.prepare('UPDATE threads SET preview = ? WHERE id = ?').run('Preview '.repeat(20), 'preview');
  addThread(db, { id: 'empty', rollout });
  db.prepare('UPDATE threads SET updated_at = 2000000000 WHERE id = ?').run('empty');
  close();
  const sessions = listDesktopSessions(file, { maxSessions: 2 });
  assert.deepEqual(sessions.map(session => [session.id, session.title]), [['title', '标题'], ['first', '首条问题']]);
  assert.equal(sessions.truncated, true);
  const preview = listDesktopSessions(file, { excludeIds: new Set(['title', 'first']) });
  assert.equal(preview.length, 1);
  assert.equal(preview[0].title, 'Preview '.repeat(20).trim().slice(0, 60));
  assert.equal(preview.truncated, false);
});

test('desktop session listing is capped and reports truncation', t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'limit.jsonl', [responseItem('user', 'hello')]);
  for (let index = 0; index < 3; index++) addThread(db, { id: 'limit-' + index, name: 'Session ' + index, rollout });
  close();
  const sessions = listDesktopSessions(file, { maxSessions: 2 });
  assert.equal(sessions.length, 2);
  assert.equal(sessions.truncated, true);
});

test('large desktop prompts stay in SQLite during listing and targeted sync, including archived threads', async t => {
  const { root, file, db } = stateFixture(t);
  const rollout = writeRollout(root, 'large-title.jsonl', [responseItem('user', 'Original request')]);
  const wrapper = 'Files mentioned: ' + 'x'.repeat(1024 * 1024) + '\n## My request:\nActual request';
  addThread(db, { id: 'target', title: wrapper, first: wrapper, rollout });
  addThread(db, { id: 'other', name: 'Other session', first: wrapper, rollout });
  db.prepare('UPDATE threads SET preview = ?').run(wrapper);
  const prepare = DatabaseSync.prototype.prepare, returned = [];
  t.mock.method(DatabaseSync.prototype, 'prepare', function(sql) {
    const statement = prepare.call(this, sql);
    if (/SELECT t\.id,/.test(sql)) for (const method of ['all', 'get']) {
      const run = statement[method];
      statement[method] = function(...args) {
        const result = run.apply(this, args);
        for (const row of Array.isArray(result) ? result : result ? [result] : []) {
          returned.push(row.id);
          for (const column of ['name', 'title', 'first_user_message', 'preview'])
            assert.ok(!row[column] || row[column].length <= 200, column + ' must be projected before entering JavaScript');
        }
        return result;
      };
    }
    return statement;
  });
  assert.equal(listDesktopSessions(file).find(row => row.id === 'target').title, 'Actual request');
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['target']);
  const id = imported.imported[0].id;
  returned.length = 0;
  await syncDesktopSession(shared, file, id);
  assert.deepEqual(returned, ['target']);
  db.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run('target');
  returned.length = 0;
  await syncDesktopSession(shared, file, id);
  assert.deepEqual(returned, ['target']);
});

test('listing reads a live WAL without copying its locked shared-memory file', t => {
  const { root, file, db } = stateFixture(t);
  db.exec('PRAGMA journal_mode=WAL');
  const rollout = writeRollout(root, 'live.jsonl', [responseItem('user', 'hello')]);
  addThread(db, { id: 'live', name: 'Live chat', rollout });
  assert.ok(fs.existsSync(file + '-shm'));
  const wal = fs.readFileSync(file + '-wal');
  const copy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (source, destination, ...args) => {
    if (source.endsWith('-shm')) throw new Error('shared-memory byte range is locked');
    return copy(source, destination, ...args);
  });
  assert.deepEqual(listDesktopSessions(file).map(session => session.id), ['live']);
  assert.deepEqual(fs.readFileSync(file + '-wal'), wal);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM threads').get().count, 1);
});

test('listing prioritizes recently updated old threads and applies its cap after exclusions', t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'active.jsonl', [responseItem('user', 'hello')]);
  for (const [id, name, source] of [
    ['old-active', 'Continued old chat', 'vscode'], ['recent', 'Recent chat', 'vscode'],
    ['other', 'Other chat', 'vscode'], ['unnamed', '', 'vscode'],
    ['agent', 'Agent chat', ' {"subagent":{}}'],
  ]) addThread(db, { id, name, source, rollout });
  db.prepare('UPDATE threads SET created_at = 1, updated_at = 1900000000 WHERE id = ?').run('old-active');
  db.prepare('UPDATE threads SET updated_at = 2000000000 WHERE id IN (?, ?)').run('unnamed', 'agent');
  close();
  const sessions = listDesktopSessions(file, { maxSessions: 2 });
  assert.deepEqual(sessions.map(session => session.id), ['old-active', 'recent']);
  assert.equal(sessions.truncated, true);
  const excluded = listDesktopSessions(file, { maxSessions: 2, excludeIds: new Set(['old-active']) });
  assert.deepEqual(excluded.map(session => session.id), ['recent', 'other']);
  assert.equal(excluded.truncated, false);
});

test('desktop assignments recover pending project migrations and reuse the database workspace', async t => {
  const { root, file, db, close } = stateFixture(t);
  const projectDir = path.join(root, 'project'); fs.mkdirSync(projectDir);
  const outputDir = path.join(root, 'output'); fs.mkdirSync(outputDir);
  const rollout = writeRollout(root, 'assigned.jsonl', [responseItem('user', 'hello')]);
  addProject(db, { id: 'migrated', name: 'Workspace', roots: [projectDir] });
  addThread(db, { id: 'assigned', name: 'Moved into workspace', cwd: outputDir, rollout });
  addThread(db, { id: 'sibling', name: 'Workspace sibling', cwd: projectDir, rollout });
  fs.writeFileSync(path.join(root, '.codex-global-state.json'), JSON.stringify({
    'local-projects': { legacy: { name: 'Old name', rootPaths: [projectDir] } },
    'thread-project-assignments': { assigned: { projectId: 'legacy', projectKind: 'local' } },
  }));
  close();
  const sessions = listDesktopSessions(file);
  assert.deepEqual(sessions.map(session => session.project), [
    { id: 'migrated', name: 'Workspace', path: projectDir },
    { id: 'migrated', name: 'Workspace', path: projectDir },
  ]);
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['assigned', 'sibling']);
  assert.equal(result.imported.length, 2);
  assert.equal(result.skipped.length, 0);
  assert.equal(shared.workspaces.sessionMeta().workspaces.length, 1);
  const records = result.imported.map(item => shared.get(item.id));
  assert.ok(records[0].workspaceId);
  assert.equal(records[0].workspaceId, records[1].workspaceId);
});

test('legacy roots and secondary roots are recognized without grouping explicitly projectless or remote threads', t => {
  const { root, file, db, close } = stateFixture(t);
  const primary = path.join(root, 'primary');
  const secondary = path.join(root, 'secondary');
  const legacy = path.join(root, 'legacy');
  const rollout = writeRollout(root, 'roots.jsonl', [responseItem('user', 'hello')]);
  addProject(db, { id: 'database', name: 'Database', roots: [primary, secondary] });
  for (const [id, cwd] of [['secondary', secondary], ['legacy', legacy], ['loose', primary], ['remote', primary]]) {
    addThread(db, { id, name: id, cwd, rollout });
  }
  fs.writeFileSync(path.join(root, '.codex-global-state.json'), JSON.stringify({
    'local-projects': { legacy: { name: 'Legacy workspace', rootPaths: [legacy] } },
    'projectless-thread-ids': ['loose'],
    'thread-project-assignments': { remote: { projectId: 'remote', projectKind: 'remote' } },
  }));
  close();
  const sessions = new Map(listDesktopSessions(file).map(session => [session.id, session]));
  assert.deepEqual(sessions.get('secondary').project, { id: 'database', name: 'Database', path: primary });
  assert.deepEqual(sessions.get('legacy').project, { id: 'legacy', name: 'Legacy workspace', path: legacy });
  assert.equal(sessions.get('loose').project, null);
  assert.equal(sessions.get('remote').project, null);
  fs.writeFileSync(path.join(root, '.codex-global-state.json'), '{invalid');
  assert.equal(listDesktopSessions(file).find(session => session.id === 'secondary').project.id, 'database');
});

test('rollout parsing keeps user and assistant text, unwraps the desktop request wrapper, skips environment blocks', async t => {
  const { root } = stateFixture(t);
  const rollout = writeRollout(root, 'b.jsonl', [
    { type: 'session_meta', payload: { id: 'x' } },
    responseItem('user', '# Files mentioned by the user:\n\n## a.png: C:/a.png\n\n## My request:\n do the thing ', '2026-09-16T10:00:01.000Z'),
    { timestamp: '2026-09-16T10:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>ignored</environment_context>' }] } },
    responseItem('assistant', 'working on it', '2026-09-16T10:00:03.000Z'),
    responseItem('assistant', 'working on it', '2026-09-16T10:00:03.100Z'),
    { timestamp: '2026-09-16T10:00:04.000Z', type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', text: 'duplicate copy' } } },
  ]);
  const messages = await readRolloutMessages(rollout);
  assert.deepEqual(messages.map(m => m.role + ':' + m.text), ['user:do the thing', 'assistant:working on it']);
  assert.equal(messages[0].at, Date.parse('2026-09-16T10:00:01.000Z'));
});

test('rollout import preserves Unicode separators in user and assistant messages', async t => {
  const { root } = stateFixture(t);
  const text = 'Earlier\u2028中文🧪\u2029history';
  const rollout = writeRollout(root, 'unicode.jsonl', [responseItem('user', text), responseItem('assistant', text)]);
  const messages = await readRolloutMessages(rollout);
  assert.deepEqual(messages.map(message => ({ role: message.role, text: message.text })),
    [{ role: 'user', text }, { role: 'assistant', text }]);
});

test('import creates shared conversations with codex history and skips re-imports', async t => {
  const { root, file, db, close } = stateFixture(t);
  const cwd = path.join(root, 'work'); fs.mkdirSync(cwd);
  const rollout = writeRollout(root, 'c.jsonl', [responseItem('user', 'first question'), responseItem('assistant', 'first answer')]);
  addThread(db, { id: 'thread-1', name: 'Imported chat', cwd, rollout });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['thread-1']);
  assert.equal(result.imported.length, 1);
  const c = result.imported[0];
  const record = shared.get(c.id);
  assert.equal(record.origin, 'codex');
  assert.equal(record.currentEngine, 'codex');
  assert.equal(record.importedFrom, 'codex-desktop');
  assert.equal(record.importThreadId, 'thread-1');
  assert.equal(record.cwd, cwd);
  assert.deepEqual(shared.messages(record).map(m => m.role + ':' + m.text), ['user:first question', 'assistant:first answer']);
  assert.equal(listDesktopSessions(file, { excludeIds: new Set(['thread-1']) }).length, 0);
});

test('importing a project thread creates one workspace reused by sibling threads', async t => {
  const { root, file, db, close } = stateFixture(t);
  const projectDir = path.join(root, 'ards-work'); fs.mkdirSync(projectDir);
  addProject(db, { id: 'p1', name: 'ARDS', roots: [projectDir] });
  const r1 = writeRollout(root, 'p1.jsonl', [responseItem('user', 'q1')]);
  const r2 = writeRollout(root, 'p2.jsonl', [responseItem('user', 'q2')]);
  addThread(db, { id: 'pt-1', name: 'session one', projectId: 'p1', rollout: r1 });
  addThread(db, { id: 'pt-2', name: 'session two', projectId: 'p1', rollout: r2 });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['pt-1', 'pt-2']);
  assert.equal(result.imported.length, 2);
  const first = shared.get(result.imported[0].id);
  const second = shared.get(result.imported[1].id);
  assert.ok(first.workspaceId);
  assert.equal(second.workspaceId, first.workspaceId);
  assert.equal(first.cwd, fs.realpathSync(projectDir));
  const workspaces = shared.workspaces.sessionMeta().workspaces;
  assert.equal(workspaces.length, 1);
  assert.equal(workspaces[0].name, 'ARDS');
  assert.equal(workspaces[0].path, fs.realpathSync(projectDir));
});

test('workspace lookup matches by real path so symlinked project roots still reuse', async t => {
  const { root, file, db, close } = stateFixture(t);
  const real = path.join(root, 'real-proj'); fs.mkdirSync(real);
  const link = path.join(root, 'link-proj');
  try { fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir'); } catch { t.skip('symlink creation unavailable'); return; }
  addProject(db, { id: 'p1', name: 'Linked', roots: [link] });
  const r1 = writeRollout(root, 'l1.jsonl', [responseItem('user', 'q1')]);
  const r2 = writeRollout(root, 'l2.jsonl', [responseItem('user', 'q2')]);
  addThread(db, { id: 'lt-1', name: 'one', projectId: 'p1', rollout: r1 });
  addThread(db, { id: 'lt-2', name: 'two', projectId: 'p1', rollout: r2 });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['lt-1', 'lt-2']);
  assert.equal(result.imported.length, 2);
  assert.equal(result.skipped.length, 0);
  const first = shared.get(result.imported[0].id);
  const second = shared.get(result.imported[1].id);
  assert.ok(first.workspaceId);
  assert.equal(second.workspaceId, first.workspaceId);
  assert.equal(shared.workspaces.sessionMeta().workspaces.length, 1);
});

test('manual sync appends new messages, preserves native cursors, and is idempotent', async t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 's.jsonl', [responseItem('user', 'old question'), responseItem('assistant', 'old answer')]);
  addThread(db, { id: 'sync-1', name: 'before rename', rollout });
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['sync-1']);
  const record = shared.get(result.imported[0].id);
  record.segments = { codex: { nativeId: 'abc', cursor: record.seq } };
  shared.save(record);
  writeRollout(root, 's.jsonl', [responseItem('user', 'old question'), responseItem('assistant', 'old answer'), responseItem('user', 'new question'), responseItem('assistant', 'new answer')]);
  db.prepare('UPDATE threads SET name = ? WHERE id = ?').run('after rename', 'sync-1');
  close();
  const synced = await syncDesktopSession(shared, file, record.id);
  assert.equal(synced.messages, 4);
  assert.equal(synced.addedMessages, 2);
  assert.equal(synced.title, 'before rename');
  const after = shared.get(record.id);
  assert.deepEqual(shared.messages(after).map(m => m.role + ':' + m.text),
    ['user:old question', 'assistant:old answer', 'user:new question', 'assistant:new answer']);
  assert.deepEqual(after.segments, { codex: { nativeId: 'abc', cursor: 2 } });
  assert.equal(after.retiredSegments, undefined);
  assert.equal(fs.existsSync(path.join(root, 'conversations', record.id + '.jsonl.pre-sync')), false);
  const updatedAt = after.updatedAt;
  assert.equal((await syncDesktopSession(shared, file, record.id)).addedMessages, 0);
  assert.equal(after.updatedAt, updatedAt);
  assert.equal(after.seq, 4);
});

test('manual sync stops when both Codex and Camellia have new messages', async t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'conflict.jsonl', [responseItem('user', 'old question'), responseItem('assistant', 'old answer')]);
  addThread(db, { id: 'conflict', name: 'Conflict chat', rollout });
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['conflict']);
  const record = shared.get(result.imported[0].id);
  shared.append(record, { role: 'user', engine: 'codex', text: 'local only turn', displayText: 'local only turn', attachments: [] });
  shared.save(record);
  writeRollout(root, 'conflict.jsonl', [...[responseItem('user', 'old question'), responseItem('assistant', 'old answer')],
    responseItem('user', 'new source question'), responseItem('assistant', 'new source answer')]);
  close();
  await assert.rejects(() => syncDesktopSession(shared, file, record.id), /Both Codex and Camellia have new messages/);
  assert.deepEqual(shared.messages(record).map(m => m.text), ['old question', 'old answer', 'local only turn']);
  assert.equal(record.codexDesktopSync.messageCount, 2);
  // The unmatched local turn keeps the conflict visible until it is resolved.
  await assert.rejects(() => syncDesktopSession(shared, file, record.id), /Both Codex and Camellia have new messages/);
  assert.deepEqual(shared.messages(record).map(m => m.text), ['old question', 'old answer', 'local only turn']);
});

test('Codex conflict overwrite replaces Camellia atomically and retains a pre-sync backup', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'shared question'), responseItem('assistant', 'shared answer')];
  const rollout = writeRollout(root, 'overwrite-local.jsonl', original);
  addThread(db, { id: 'overwrite-local', name: 'Overwrite local', rollout });
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['overwrite-local']);
  const conversation = shared.get(imported.imported[0].id);
  conversation.segments = { codex: { nativeId: 'old-native', cursor: 2 } };
  conversation.modelSessions = { codex: { nativeId: 'old-model' } };
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'Camellia divergent', attachments: [] });
  shared.save(conversation);
  writeRollout(root, 'overwrite-local.jsonl', [...original,
    responseItem('user', 'Codex question'), responseItem('assistant', 'Codex answer')]);
  close();
  const remoteBefore = fs.readFileSync(rollout);
  const preview = await prepareDesktopSync(shared, file, conversation.id);
  assert.equal(preview.action, 'conflict');
  assert.ok(preview.token);
  const result = await applyDesktopSync(shared, file, conversation.id, preview.token, 'pull');
  assert.equal(result.direction, 'overwrite-pull');
  assert.equal(result.replacedMessages, 1);
  assert.deepEqual(shared.messages(conversation).map(row => row.text),
    ['shared question', 'shared answer', 'Codex question', 'Codex answer']);
  assert.equal(fs.readFileSync(rollout).equals(remoteBefore), true);
  const backup = path.join(root, 'conversations', conversation.id + '.jsonl.pre-sync');
  assert.equal(fs.existsSync(backup), true);
  assert.match(fs.readFileSync(backup, 'utf8'), /Camellia divergent/);
  assert.equal(conversation.modelSessions, undefined);
  assert.deepEqual(conversation.segments, {});
  assert.equal(conversation.retiredSegments.length, 2);
  assert.deepEqual(conversation.codexSyncState.localPrefixHash, conversation.codexSyncState.codexPrefixHash);
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 0);
});

test('Camellia conflict overwrite replaces Codex with verified history and a rollout backup', async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Overwrite Codex', root);
  shared.append(conversation, { role: 'user', text: 'shared', engine: 'codex', attachments: [] });
  shared.save(conversation);
  const exported = await exportSessions(shared, file, [conversation.id]);
  const rollout = exported.exported[0].file;
  initializeHistory(root);
  shared.append(conversation, { role: 'assistant', text: 'Camellia divergent', engine: 'codex', attachments: [] });
  shared.save(conversation);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'Codex divergent')) + '\n');
  let preview = await prepareDesktopSync(shared, file, conversation.id);
  const remoteBefore = fs.readFileSync(rollout);
  shared.append(conversation, { role: 'user', text: 'Newer Camellia message', engine: 'codex', attachments: [] });
  shared.save(conversation);
  await assert.rejects(applyDesktopSync(shared, file, conversation.id, preview.token, 'push'), /preview is stale/);
  assert.equal(fs.readFileSync(rollout).equals(remoteBefore), true);
  preview = await prepareDesktopSync(shared, file, conversation.id);
  const result = await applyDesktopSync(shared, file, conversation.id, preview.token, 'push');
  assert.equal(result.direction, 'overwrite-push');
  assert.equal(result.replacedMessages, 1);
  const expected = ['shared', 'Camellia divergent', 'Newer Camellia message'];
  assert.deepEqual((await readRolloutMessages(rollout)).map(row => row.text), expected);
  assert.deepEqual(shared.messages(conversation).map(row => row.text), expected);
  const backupRoot = path.join(root, 'session-exports');
  const backups = fs.readdirSync(backupRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => path.join(entry.parentPath, entry.name));
  assert.equal(backups.some(file => fs.readFileSync(file, 'utf8').includes('Codex divergent')), true);
  const history = new DatabaseSync(path.join(root, 'thread_history_1.sqlite'), { readOnly: true });
  try {
    const rows = history.prepare('SELECT item_json FROM thread_items WHERE thread_id = ?').all(conversation.importThreadId);
    assert.equal(rows.some(row => row.item_json.includes('Codex divergent')), false);
    assert.equal(rows.some(row => row.item_json.includes('Newer Camellia message')), true);
  } finally { history.close(); }
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 0);
});

test('Codex overwrite switches rollouts while the desktop holds the original open', { skip: process.platform !== 'win32' }, async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Locked Codex overwrite', root);
  shared.append(conversation, { role: 'user', text: 'shared', engine: 'codex', attachments: [] });
  shared.save(conversation);
  const exported = await exportSessions(shared, file, [conversation.id]);
  const rollout = exported.exported[0].file, threadId = conversation.importThreadId;
  initializeHistory(root);
  shared.append(conversation, { role: 'assistant', text: 'Camellia wins', engine: 'codex', attachments: [] });
  shared.save(conversation);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'Codex divergent')) + '\n');
  const before = fs.readFileSync(rollout);
  const release = path.join(root, 'release-lock'), released = path.join(root, 'released-lock');
  const script = '$stream = [IO.File]::Open($env:CAMELLIA_LOCK_TEST_FILE, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite); try { [Console]::WriteLine("ready"); while (-not [IO.File]::Exists($env:CAMELLIA_LOCK_TEST_RELEASE)) { [Threading.Thread]::Sleep(5) } } finally { $stream.Dispose() }; [IO.File]::WriteAllText($env:CAMELLIA_LOCK_TEST_RELEASED, "released")';
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, env: { ...process.env, CAMELLIA_LOCK_TEST_FILE: rollout,
      CAMELLIA_LOCK_TEST_RELEASE: release, CAMELLIA_LOCK_TEST_RELEASED: released }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (proc.exitCode === null) proc.kill(); });
  const exited = once(proc, 'exit');
  await new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.stdout.on('data', data => { if (data.toString().includes('ready')) resolve(); });
    proc.stderr.on('data', data => reject(new Error(data.toString())));
    proc.once('exit', () => reject(new Error('Lock owner exited before opening the rollout')));
  });
  try {
    const preview = await prepareDesktopSync(shared, file, conversation.id);
    const result = await applyDesktopSync(shared, file, conversation.id, preview.token, 'push');
    assert.equal(result.direction, 'overwrite-push');
    const current = listDesktopSessions(file, { threadIds: [threadId] })[0];
    assert.ok(current);
    assert.notEqual(current.rolloutPath, rollout);
    assert.match(path.basename(current.rolloutPath), new RegExp('-' + threadId + '\\.jsonl$', 'i'));
    assert.deepEqual((await readRolloutMessages(current.rolloutPath)).map(row => row.text), ['shared', 'Camellia wins']);
    assert.equal(fs.readFileSync(rollout).equals(before), true);
    assert.equal(fs.existsSync(rollout + '.part'), false);
    const state = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(state.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(threadId).rollout_path, current.rolloutPath); }
    finally { state.close(); }
  } finally {
    fs.writeFileSync(release, 'release');
    assert.equal((await exited)[0], 0);
  }
  const current = listDesktopSessions(file, { threadIds: [threadId] })[0];
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 0);
  assert.deepEqual((await readRolloutMessages(current.rolloutPath)).map(row => row.text), ['shared', 'Camellia wins']);
});

test('a late Codex write rejects rollout relocation and removes the unused replacement', async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Late Codex write', root);
  shared.append(conversation, { role: 'user', text: 'shared', engine: 'codex', attachments: [] });
  shared.save(conversation);
  const exported = await exportSessions(shared, file, [conversation.id]);
  const rollout = exported.exported[0].file, threadId = conversation.importThreadId;
  initializeHistory(root);
  shared.append(conversation, { role: 'assistant', text: 'Camellia wins', engine: 'codex', attachments: [] });
  shared.save(conversation);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'Codex divergent')) + '\n');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === rollout + '.part' && to === rollout) {
      fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'late Codex write')) + '\n');
      throw Object.assign(new Error('rollout is locked'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  const preview = await prepareDesktopSync(shared, file, conversation.id);
  await assert.rejects(applyDesktopSync(shared, file, conversation.id, preview.token, 'push'), /No messages were overwritten/);
  assert.deepEqual(fs.readdirSync(path.dirname(rollout)).filter(name => name.endsWith('.jsonl')), [path.basename(rollout)]);
  assert.deepEqual((await readRolloutMessages(rollout)).map(row => row.text), ['shared', 'Codex divergent', 'late Codex write']);
  const state = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(state.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(threadId).rollout_path, rollout); }
  finally { state.close(); }
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['shared', 'Camellia wins']);
});

test('the import list offers changed imports and re-importing updates the same conversation', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'question'), responseItem('assistant', 'answer')];
  const rollout = writeRollout(root, 'update.jsonl', original);
  addThread(db, { id: 'update', name: 'Update me', rollout });
  close();
  const shared = sharedFixture(root);
  assert.equal(listDesktopImportCandidates(shared, file)[0].action, 'import');
  const first = await importDesktopSessions(shared, file, ['update']);
  const conversation = shared.get(first.imported[0].id);
  assert.equal(conversation.codexDesktopSync.messageCount, 2);
  assert.deepEqual(shared.messages(conversation).map(row => row.codexDesktopSource.index), [0, 1]);
  assert.equal(listDesktopImportCandidates(shared, file).length, 0);
  writeRollout(root, 'update.jsonl', [...original, responseItem('user', 'more'), responseItem('assistant', 'new answer')]);
  const candidates = listDesktopImportCandidates(shared, file);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].action, 'update');
  assert.equal(candidates[0].conversationId, conversation.id);
  const updated = await importDesktopSessions(shared, file, ['update']);
  assert.deepEqual(updated.imported, []);
  assert.deepEqual(updated.skipped, []);
  assert.equal(updated.updated[0].id, conversation.id);
  assert.equal(updated.updated[0].addedMessages, 2);
  assert.equal(shared.items.size, 1);
  assert.equal(shared.messages(conversation).length, 4);
  assert.equal(listDesktopImportCandidates(shared, file).length, 0);
  assert.equal((await importDesktopSessions(shared, file, ['update'])).updated[0].addedMessages, 0);
  assert.equal(shared.messages(conversation).length, 4);
});

for (const compressedIndex of [true, false]) {
  test(`unnamed compressed sessions import and update in place with a ${compressedIndex ? 'compressed' : 'legacy plain'} index path`, async t => {
    const { root, file, db, close } = stateFixture(t);
    const original = [responseItem('user', '你好\u2028世界'), responseItem('assistant', '原始回答')];
    const rollout = writeCompressedRollout(root, 'compressed.jsonl.zst', original);
    const indexedPath = compressedIndex ? rollout : rollout.slice(0, -4);
    addThread(db, { id: 'compressed', title: 'Compressed conversation', rollout: indexedPath });
    close();
    const sourceBefore = fs.readFileSync(rollout);
    const sourceStat = fs.statSync(rollout);
    const databaseBefore = fs.readFileSync(file);
    const shared = sharedFixture(root);
    const candidates = listDesktopImportCandidates(shared, file);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].action, 'import');
    assert.equal(candidates[0].title, 'Compressed conversation');
    assert.equal(candidates[0].importable, true);
    assert.equal(candidates[0].rolloutPath, rollout);
    assert.equal(candidates[0].rolloutBytes, sourceBefore.length);
    const result = await importDesktopSessions(shared, file, ['compressed']);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.imported.length, 1);
    const conversation = shared.get(result.imported[0].id);
    assert.deepEqual(shared.messages(conversation).map(row => row.text), ['你好\u2028世界', '原始回答']);
    assert.equal(listDesktopImportCandidates(shared, file).length, 0);
    assert.deepEqual(fs.readFileSync(rollout), sourceBefore);
    assert.equal(fs.statSync(rollout).mtimeMs, sourceStat.mtimeMs);
    assert.deepEqual(fs.readFileSync(file), databaseBefore);
    assert.equal(fs.existsSync(rollout.slice(0, -4)), false);
    writeCompressedRollout(root, 'compressed.jsonl.zst', [...original, responseItem('user', '新增问题'), responseItem('assistant', '新增回答')]);
    assert.equal(listDesktopImportCandidates(shared, file)[0].action, 'update');
    const updated = await importDesktopSessions(shared, file, ['compressed']);
    assert.deepEqual(updated.skipped, []);
    assert.equal(updated.updated[0].id, conversation.id);
    assert.equal(updated.updated[0].addedMessages, 2);
    assert.equal(shared.items.size, 1);
    assert.deepEqual(shared.messages(conversation).map(row => row.text), ['你好\u2028世界', '原始回答', '新增问题', '新增回答']);
    shared.append(conversation, { role: 'user', engine: 'codex', text: 'Camellia continuation', attachments: [] });
    const reopened = sharedFixture(root);
    await assert.rejects(syncDesktopSession(reopened, file, conversation.id), /Compressed Codex history/);
    assert.equal(listDesktopImportCandidates(reopened, file).length, 0);
    assert.deepEqual(shared.messages(conversation).map(row => row.text), ['你好\u2028世界', '原始回答', '新增问题', '新增回答', 'Camellia continuation']);
  });
}

test('manual sync finds compressed siblings after an imported rollout is compressed and archived', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'Original question')];
  const rollout = writeRollout(root, 'later-compressed.jsonl', original);
  addThread(db, { id: 'later-compressed', title: 'Original title', rollout });
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['later-compressed']);
  const conversation = shared.get(result.imported[0].id);
  writeCompressedRollout(root, 'later-compressed.jsonl.zst', [...original, responseItem('assistant', 'Later answer')]);
  fs.unlinkSync(rollout);
  db.prepare('UPDATE threads SET archived = 1, title = ?, first_user_message = ? WHERE id = ?')
    .run('', '## My request:\nFallback title', 'later-compressed');
  close();
  assert.equal(listDesktopSessions(file).length, 0);
  const update = await syncDesktopSession(shared, file, conversation.id);
  assert.equal(update.addedMessages, 1);
  assert.equal(update.title, 'Original title');
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['Original question', 'Later answer']);
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 0);
});

test('selected threads remain importable outside the scan cap and unavailable IDs report a failure', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'old question')];
  const rollout = writeRollout(root, 'off-list.jsonl', original);
  addThread(db, { id: 'off-list', name: 'Old selected chat', rollout });
  db.prepare('UPDATE threads SET created_at = 1, updated_at = 1 WHERE id = ?').run('off-list');
  db.exec('BEGIN');
  for (let index = 0; index < 1000; index++) addThread(db, { id: 'recent-' + index, name: 'Recent chat', rollout });
  db.exec('COMMIT');
  close();
  assert.ok(listDesktopSessions(file).every(session => session.id !== 'off-list'));
  const shared = sharedFixture(root);
  const first = await importDesktopSessions(shared, file, ['off-list', 'no-longer-exists']);
  assert.equal(first.imported.length, 1);
  assert.equal(first.skipped.length, 1);
  assert.equal(first.skipped[0].threadId, 'no-longer-exists');
  assert.match(first.skipped[0].error, /no longer available/);
  writeRollout(root, 'off-list.jsonl', [...original, responseItem('assistant', 'continued answer')]);
  const result = await importDesktopSessions(shared, file, ['off-list']);
  assert.equal(result.updated[0].id, first.imported[0].id);
  assert.equal(result.updated[0].addedMessages, 1);
  assert.equal(shared.items.size, 1);
});

test('corrupt complete records reject an update without changing history or its checkpoint', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original')];
  const rollout = writeRollout(root, 'corrupt.jsonl', original);
  addThread(db, { id: 'corrupt', name: 'Corrupt source', rollout });
  close();
  const shared = sharedFixture(root);
  const first = await importDesktopSessions(shared, file, ['corrupt']);
  const conversation = shared.get(first.imported[0].id);
  const history = fs.readFileSync(path.join(root, 'conversations', conversation.id + '.jsonl'));
  const saved = JSON.stringify(conversation);
  for (const suffix of ['{invalid}\n', '{invalid}\n' + JSON.stringify(responseItem('assistant', 'new answer')) + '\n']) {
    writeRollout(root, 'corrupt.jsonl', original);
    fs.appendFileSync(rollout, suffix);
    const result = await importDesktopSessions(shared, file, ['corrupt']);
    assert.equal(result.updated.length, 0);
    assert.match(result.skipped[0].error, /invalid JSONL record/);
    assert.deepEqual(fs.readFileSync(path.join(root, 'conversations', conversation.id + '.jsonl')), history);
    assert.equal(JSON.stringify(conversation), saved);
  }
  writeRollout(root, 'corrupt.jsonl', [...original, responseItem('assistant', 'new answer')]);
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 1);
});

test('a source record still being written is imported exactly once after its tail is completed', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original')];
  const rollout = writeRollout(root, 'tail.jsonl', original);
  addThread(db, { id: 'tail', name: 'Live source', rollout });
  close();
  const shared = sharedFixture(root);
  const first = await importDesktopSessions(shared, file, ['tail']);
  const conversation = shared.get(first.imported[0].id);
  const next = JSON.stringify(responseItem('assistant', 'finished answer'));
  fs.appendFileSync(rollout, next.slice(0, -10));
  await assert.rejects(syncDesktopSession(shared, file, conversation.id), /incomplete final record/);
  fs.appendFileSync(rollout, next.slice(-10) + '\n');
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 1);
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 0);
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['original', 'finished answer']);
});

test('ambiguous legacy imports pause instead of interleaving two independent tails', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'old question'), responseItem('assistant', 'old answer')];
  const rollout = writeRollout(root, 'legacy.jsonl', [...original, responseItem('user', 'new question'), responseItem('assistant', 'new answer')]);
  addThread(db, { id: 'legacy', name: 'Legacy import', rollout });
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Legacy import');
  conversation.importedFrom = 'codex-desktop'; conversation.importThreadId = 'legacy';
  for (const row of [['user', 'old question'], ['assistant', 'old answer'], ['user', 'local question'], ['assistant', 'local answer']])
    shared.append(conversation, { role: row[0], engine: 'codex', text: row[1], displayText: row[1], attachments: [] });
  shared.save(conversation);
  assert.equal(listDesktopImportCandidates(shared, file)[0].action, 'update');
  await assert.rejects(syncDesktopSession(shared, file, conversation.id), /Both Codex and Camellia/);
  assert.deepEqual(shared.messages(conversation).map(row => row.text),
    ['old question', 'old answer', 'local question', 'local answer']);
  const branch = await branchDesktopSession(shared, file, conversation.id);
  const reopened = sharedFixture(root);
  assert.equal(reopened.messages(reopened.get(branch.id)).length, 4);
  assert.equal(reopened.get(branch.id).importThreadId, undefined);
  assert.equal(listDesktopImportCandidates(reopened, file)[0].action, 'update');
});

test('identical text in a later source turn is appended once rather than deduplicated globally', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'again'), responseItem('assistant', 'same answer')];
  const rollout = writeRollout(root, 'repeat.jsonl', original);
  addThread(db, { id: 'repeat', name: 'Repeated prompts', rollout });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['repeat']);
  const id = result.imported[0].id;
  writeRollout(root, 'repeat.jsonl', [...original, responseItem('user', 'again', '2026-09-17T10:00:00Z'), responseItem('assistant', 'same answer', '2026-09-17T10:01:00Z')]);
  assert.equal((await syncDesktopSession(shared, file, id)).addedMessages, 2);
  assert.equal((await syncDesktopSession(shared, file, id)).addedMessages, 0);
  assert.equal(shared.messages(shared.get(id)).length, 4);
});

test('rewritten or truncated source prefixes leave Camellia history and the checkpoint untouched', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original'), responseItem('assistant', 'original answer')];
  const rollout = writeRollout(root, 'rewrite.jsonl', original);
  addThread(db, { id: 'rewrite', name: 'Original history', rollout });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['rewrite']);
  const conversation = shared.get(result.imported[0].id);
  const before = fs.readFileSync(path.join(root, 'conversations', conversation.id + '.jsonl'), 'utf8');
  const saved = JSON.stringify(conversation);
  for (const changed of [[responseItem('user', 'rewritten'), original[1]], [original[0]]]) {
    writeRollout(root, 'rewrite.jsonl', changed);
    await assert.rejects(syncDesktopSession(shared, file, conversation.id), /history changed before the last import/);
    assert.equal(fs.readFileSync(path.join(root, 'conversations', conversation.id + '.jsonl'), 'utf8'), before);
    assert.equal(JSON.stringify(conversation), saved);
  }
});

test('overlapping imports and syncs cannot duplicate a source thread', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original')];
  const rollout = writeRollout(root, 'concurrent.jsonl', original);
  addThread(db, { id: 'concurrent', name: 'Concurrent import', rollout });
  close();
  const shared = sharedFixture(root);
  const imports = await Promise.all([importDesktopSessions(shared, file, ['concurrent']), importDesktopSessions(shared, file, ['concurrent'])]);
  assert.equal(imports.reduce((n, result) => n + result.imported.length, 0), 1);
  assert.equal(imports.reduce((n, result) => n + result.skipped.length, 0), 1);
  assert.equal(shared.items.size, 1);
  const conversation = [...shared.items.values()][0];
  writeRollout(root, 'concurrent.jsonl', [...original, responseItem('assistant', 'new reply')]);
  const syncs = await Promise.allSettled([syncDesktopSession(shared, file, conversation.id), syncDesktopSession(shared, file, conversation.id)]);
  assert.equal(syncs.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(syncs.find(result => result.status === 'rejected').reason.message, /already being imported or synced/);
  assert.equal(shared.messages(conversation).length, 2);
});

test('sync rejects busy or concurrently changed conversations and reports conflicts safely', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original')];
  const rollout = writeRollout(root, 'busy.jsonl', original);
  addThread(db, { id: 'busy', name: 'Busy import', rollout });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['busy']);
  const conversation = shared.get(result.imported[0].id);
  writeRollout(root, 'busy.jsonl', [...original, responseItem('assistant', 'new reply')]);
  shared.active.set(conversation.id, {});
  await assert.rejects(syncDesktopSession(shared, file, conversation.id), /before syncing/);
  shared.active.delete(conversation.id);
  const syncing = syncDesktopSession(shared, file, conversation.id);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'local continuation' });
  await assert.rejects(syncing, /Conversation changed while syncing/);
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['original', 'local continuation']);
  await assert.rejects(syncDesktopSession(shared, file, conversation.id), /Both Codex and Camellia have new messages/);
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['original', 'local continuation']);
});

test('a partially written update resumes after restart without duplicating persisted messages', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original')];
  const rollout = writeRollout(root, 'partial.jsonl', original);
  addThread(db, { id: 'partial', name: 'Partial update', rollout });
  close();
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['partial']);
  const id = result.imported[0].id;
  writeRollout(root, 'partial.jsonl', [...original, responseItem('assistant', 'first new reply'), responseItem('user', 'second new message')]);
  const append = shared.append.bind(shared);
  let writes = 0;
  shared.append = (...args) => { if (++writes === 2) throw new Error('disk full'); return append(...args); };
  await assert.rejects(syncDesktopSession(shared, file, id), /disk full/);
  const reopened = sharedFixture(root);
  assert.equal((await syncDesktopSession(reopened, file, id)).addedMessages, 1);
  assert.deepEqual(reopened.messages(reopened.get(id)).map(row => row.text), ['original', 'first new reply', 'second new message']);
  assert.equal((await syncDesktopSession(reopened, file, id)).addedMessages, 0);
});

test('desktop IPC lists changed imports and updates them in place', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'IPC original')];
  const rollout = writeRollout(root, 'ipc.jsonl', original);
  addThread(db, { id: 'ipc', name: 'IPC import', rollout });
  close();
  const mod = require('../src/main/codex-desktop-import');
  const statePath = mod.desktopStatePath;
  mod.desktopStatePath = statePath;
  const { createHarness } = require('./main-process-harness.cjs');
  const harness = createHarness();
  mod.desktopStatePath = () => file;
  t.after(() => { mod.desktopStatePath = statePath; });
  t.after(() => harness.cleanup());
  assert.equal((await harness.call('codex-desktop-sessions')).sessions[0].action, 'import');
  const first = await harness.call('codex-desktop-import', { ids: ['ipc'] });
  const id = first.imported[0].id;
  assert.equal((await harness.call('codex-desktop-sessions')).sessions.length, 0);
  writeRollout(root, 'ipc.jsonl', [...original, responseItem('assistant', 'IPC new reply')]);
  assert.equal((await harness.call('codex-desktop-sessions')).sessions.length, 0);
  const preview = await harness.call('codex-sync-sessions');
  assert.equal(preview.sessions[0].id, id);
  assert.equal(preview.sessions[0].addedMessages, 1);
  const updated = await harness.call('codex-sync-apply', { operations: [{ id, token: preview.sessions[0].token }] });
  assert.equal(updated.ok, true);
  assert.equal(updated.results[0].id, id);
  assert.equal(updated.results[0].addedMessages, 1);
  assert.equal((await harness.call('codex-desktop-sync', { id })).addedMessages, 0);
  const overview = await harness.call('codex-sync-overview');
  assert.equal(overview.ok, true);
  assert.equal(overview.linked[0].id, id);
  assert.equal(overview.camellia.some(item => item.id === id), false);
  assert.equal(overview.codex.length, 0);
  assert.equal(overview.linked[0].activity.some(item => item.action === 'pull' && item.count === 1), true);
  assert.equal((await harness.call('codex-link-action', { action: 'pause', id, threadId: 'ipc' })).ok, true);
  assert.equal((await harness.call('codex-sync-overview')).linked[0].paused, true);
  assert.equal((await harness.call('codex-link-action', { action: 'resume', id, threadId: 'ipc' })).paused, false);
  assert.equal((await harness.call('codex-link-action', { action: 'pause', id, threadId: 'ipc' })).paused, true);
  const local = harness.api.sharedConversations.get(id);
  harness.api.sharedConversations.append(local, { role: 'user', text: 'IPC local conflict', engine: 'codex', attachments: [] });
  harness.api.sharedConversations.save(local);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'IPC Codex overwrite')) + '\n');
  const conflict = await harness.call('codex-sync-overview');
  assert.equal(conflict.linked[0].action, 'conflict');
  const overwritten = await harness.call('codex-sync-apply', {
    operations: [{ id, token: conflict.linked[0].token, direction: 'pull' }],
  });
  assert.equal(overwritten.results[0].ok, true);
  assert.equal(overwritten.results[0].direction, 'overwrite-pull');
  assert.deepEqual(harness.api.sharedConversations.messages(local).map(row => row.text),
    ['IPC original', 'IPC new reply', 'IPC Codex overwrite']);
});

test('desktop IPC exports Camellia conversations into the Codex index', async t => {
  const { root, file, db, close } = stateFixture(t);
  close();
  const mod = require('../src/main/codex-desktop-import');
  const statePath = mod.desktopStatePath;
  mod.desktopStatePath = statePath;
  const { createHarness } = require('./main-process-harness.cjs');
  const harness = createHarness();
  mod.desktopStatePath = () => file;
  t.after(() => { mod.desktopStatePath = statePath; });
  t.after(() => harness.cleanup());
  const shared = harness.api.sharedConversations;
  const conversation = shared.create('codex', null, 'IPC export');
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'IPC hello', displayText: 'IPC hello', attachments: [] });
  shared.save(conversation);
  const listed = await harness.call('codex-data-export-sessions');
  assert.equal(listed.ok, true);
  assert.ok(listed.sessions.length > 0);
  const target = listed.sessions[0];
  const result = await harness.call('codex-data-export', { ids: [target.id] });
  assert.equal(result.ok, true);
  assert.equal(result.exported.length, 1);
  assert.equal(result.inserted, 1);
  assert.equal(fs.existsSync(result.exported[0].file), true);
  const sessionsAfterExport = await harness.call('codex-desktop-sessions');
  assert.equal(sessionsAfterExport.ok, true);
  assert.equal(sessionsAfterExport.sessions.length, 0);
  assert.equal(sessionsAfterExport.hiddenCamelliaExports, 1);
});

test('sync rejects conversations that were not imported from the desktop app', async t => {
  const { root, file, db, close } = stateFixture(t);
  close();
  const shared = sharedFixture(root);
  const c = shared.create('codex', null, 'local chat');
  await assert.rejects(() => syncDesktopSession(shared, file, c.id), /not imported/);
});

test('desktopStatePath points inside the user home .codex directory', () => {
  assert.equal(desktopStatePath('/home/u'), path.join('/home/u', '.codex', 'state_5.sqlite'));
});

test('Codex provenance is classified and Camellia exports are hidden from import candidates', async t => {
  const { root, file, db, close } = stateFixture(t);
  db.exec("ALTER TABLE threads ADD COLUMN cli_version TEXT NOT NULL DEFAULT ''");
  db.exec("ALTER TABLE threads ADD COLUMN originator TEXT NOT NULL DEFAULT ''");
  const rolloutFor = (id, meta) => writeRollout(root, id + '.jsonl', [
    { type: 'session_meta', payload: { id, ...meta } }, responseItem('user', 'hello'),
  ]);
  const rollouts = {
    desktop: rolloutFor('desktop', { originator: 'Codex Desktop', cli_version: '0.167.0-alpha.4.1', source: 'vscode' }),
    cli: rolloutFor('cli', { originator: 'codex_cli_rs', cli_version: '0.147.0', source: 'exec' }),
    legacy: rolloutFor('legacy', { originator: 'camellia', cli_version: '0.0.0', source: 'exec' }),
    v2: rolloutFor('v2', { originator: 'Codex Desktop', cli_version: '0.0.0', source: 'vscode' }),
  };
  addThread(db, { id: 'desktop', name: 'Desktop chat', source: 'vscode', rollout: rollouts.desktop });
  addThread(db, { id: 'cli', name: 'CLI chat', source: 'exec', rollout: rollouts.cli });
  addThread(db, { id: 'legacy', name: 'Legacy export', source: 'exec', rollout: rollouts.legacy });
  addThread(db, { id: 'v2', name: 'V2 export', source: 'vscode', rollout: rollouts.v2 });
  for (const [id, cliVersion, originator] of [
    ['desktop', '0.167.0-alpha.4.1', 'Codex Desktop'], ['cli', '0.147.0', ''],
    ['legacy', '0.0.0', ''], ['v2', '0.0.0', 'Codex Desktop'],
  ]) db.prepare('UPDATE threads SET cli_version = ?, originator = ? WHERE id = ?').run(cliVersion, originator, id);
  close();
  const sessions = new Map(listDesktopSessions(file).map(session => [session.id, session]));
  assert.equal(sessions.get('desktop').origin, 'codex-desktop');
  assert.equal(sessions.get('cli').origin, 'codex-cli');
  assert.equal(sessions.get('legacy').origin, 'camellia-export');
  assert.equal(sessions.get('v2').origin, 'camellia-export');
  const shared = sharedFixture(root);
  let candidates = listDesktopImportCandidates(shared, file);
  assert.deepEqual(candidates.map(candidate => candidate.id).sort(), ['cli', 'desktop']);
  assert.equal(candidates.hiddenCamelliaExports, 2);
  const linked = shared.create('codex', null, 'V2 export');
  linked.importedFrom = 'camellia-export'; linked.importThreadId = 'v2';
  shared.save(linked);
  candidates = listDesktopImportCandidates(shared, file);
  assert.deepEqual(candidates.map(candidate => candidate.id).sort(), ['cli', 'desktop']);
  assert.equal(candidates.hiddenCamelliaExports, 2);
  const result = await importDesktopSessions(shared, file, ['v2']);
  assert.equal(result.imported.length, 0);
  assert.match(result.skipped[0].error, /exported from Camellia cannot be imported/);
});

test('refreshing a Codex-origin export appends local turns and preserves tool rows', async t => {
  const { root, file, db, close } = stateFixture(t);
  db.exec("ALTER TABLE threads ADD COLUMN cli_version TEXT NOT NULL DEFAULT ''");
  const original = [
    { type: 'session_meta', payload: { id: 'imported-export', originator: 'Codex Desktop',
      cli_version: '0.167.0-alpha.4.1', source: 'vscode' } },
    responseItem('user', 'codex question'),
    { timestamp: '2026-12-01T10:00:01.000Z', ordinal: 5, type: 'response_item',
      payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'tool-1' } },
    { timestamp: '2026-12-01T10:00:02.000Z', ordinal: 6, type: 'response_item',
      payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] } },
    responseItem('assistant', 'codex answer'),
  ];
  const sessionsDir = path.join(root, 'sessions'); fs.mkdirSync(sessionsDir, { recursive: true });
  const rollout = writeRollout(sessionsDir, 'imported-export.jsonl', original);
  addThread(db, { id: 'imported-export', name: 'Codex chat', source: 'vscode', rollout });
  db.prepare('UPDATE threads SET cli_version = ? WHERE id = ?').run('0.167.0-alpha.4.1', 'imported-export');
  close();
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['imported-export']);
  const conversation = shared.get(imported.imported[0].id);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'local question', displayText: 'local question', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'local answer', displayText: 'local answer', attachments: [] });
  shared.save(conversation);
  const before = fs.readFileSync(rollout);
  initializeHistory(root);
  const result = await exportSessions(shared, file, [conversation.id]);
  assert.equal(result.exported.length, 1);
  const after = fs.readFileSync(rollout);
  assert.ok(after.subarray(0, before.length).equals(before), 'existing rollout rows must stay intact');
  const raw = after.toString('utf8');
  assert.match(raw, /"type":"function_call"/);
  assert.match(raw, /"type":"reasoning"/);
  const texts = [];
  await readRolloutMessages(rollout, message => texts.push(message.role + ':' + message.text));
  assert.deepEqual(texts, ['user:codex question', 'assistant:codex answer', 'user:local question', 'assistant:local answer']);
  assert.equal(conversation.importedFrom, 'codex-desktop');
  const again = await exportSessions(shared, file, [conversation.id]);
  assert.equal(again.exported[0].messages, 4);
  assert.equal(fs.readFileSync(rollout).equals(after), true);
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 0);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    const row = check.prepare('SELECT source, cli_version FROM threads WHERE id = ?').get('imported-export');
    assert.equal(row.source, 'vscode');
    assert.equal(row.cli_version, '0.167.0-alpha.4.1');
  } finally { check.close(); }
});

test('refreshing a Camellia export appends only new messages and keeps Codex tool rows', async t => {
  const { root, file, db, close } = stateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Camellia export', root);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'q1', displayText: 'q1', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'a1', displayText: 'a1', attachments: [] });
  shared.save(conversation);
  const first = await exportSessions(shared, file, [conversation.id]);
  const rollout = first.exported[0].file;
  const header = JSON.parse(fs.readFileSync(rollout, 'utf8').split('\n')[0]);
  assert.deepEqual(header.payload.camellia_export, { version: 1, conversationId: conversation.id });
  assert.equal(header.payload.source, 'vscode');
  const toolLine = JSON.stringify({ timestamp: '2026-12-02T00:00:00.000Z', ordinal: 99, type: 'response_item',
    payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'tool-x' } }) + '\n';
  fs.appendFileSync(rollout, toolLine);
  const before = fs.readFileSync(rollout);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'q2', displayText: 'q2', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'a2', displayText: 'a2', attachments: [] });
  shared.save(conversation);
  initializeHistory(root);
  const second = await exportSessions(shared, file, [conversation.id]);
  assert.equal(second.exported[0].messages, 4);
  const after = fs.readFileSync(rollout);
  assert.ok(after.subarray(0, before.length).equals(before));
  assert.match(after.toString('utf8'), /"type":"function_call"/);
  const texts = [];
  await readRolloutMessages(rollout, message => texts.push(message.text));
  assert.deepEqual(texts, ['q1', 'a1', 'q2', 'a2']);
  const hidden = listDesktopImportCandidates(shared, file);
  assert.equal(hidden.length, 0);
  assert.equal(hidden.hiddenCamelliaExports, 1);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'from codex', '2026-12-03T00:00:00.000Z')) + '\n');
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'q3', displayText: 'q3', attachments: [] });
  shared.save(conversation);
  await assert.rejects(() => exportSessions(shared, file, [conversation.id]), /Both Codex and Camellia have new messages/);
  await assert.rejects(() => syncDesktopSession(shared, file, conversation.id), /Both Codex and Camellia have new messages/);
});

test('exported conversation sync fast-forwards Codex replies and pushes Camellia replies', async t => {
  const { root, file, db, close } = stateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Synced export', root);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'q1', displayText: 'q1', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'a1', displayText: 'a1', attachments: [] });
  shared.save(conversation);
  const first = await exportSessions(shared, file, [conversation.id]);
  const rollout = first.exported[0].file;
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'codex follow-up', '2026-12-04T00:00:00.000Z')) + '\n');
  const pulled = await syncDesktopSession(shared, file, conversation.id);
  assert.equal(pulled.direction, 'pull');
  assert.equal(pulled.addedMessages, 1);
  assert.deepEqual(shared.messages(conversation).map(message => message.text), ['q1', 'a1', 'codex follow-up']);
  assert.equal(shared.messages(conversation)[2].codexDesktopSource.index, 2);
  const noop = await syncDesktopSession(shared, file, conversation.id);
  assert.equal(noop.addedMessages, 0);
  assert.equal(noop.pushedMessages, 0);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'camellia follow-up', displayText: 'camellia follow-up', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'camellia answer', displayText: 'camellia answer', attachments: [] });
  shared.save(conversation);
  initializeHistory(root);
  const pushed = await syncDesktopSession(shared, file, conversation.id);
  assert.equal(pushed.direction, 'push');
  assert.equal(pushed.pushedMessages, 2);
  const texts = [];
  await readRolloutMessages(rollout, message => texts.push(message.text));
  assert.deepEqual(texts, ['q1', 'a1', 'codex follow-up', 'camellia follow-up', 'camellia answer']);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'codex again', '2026-12-05T00:00:00.000Z')) + '\n');
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'camellia again', displayText: 'camellia again', attachments: [] });
  shared.save(conversation);
  const snapshot = fs.readFileSync(rollout);
  await assert.rejects(() => syncDesktopSession(shared, file, conversation.id), /Both Codex and Camellia have new messages/);
  assert.deepEqual(fs.readFileSync(rollout), snapshot);
  assert.equal(shared.messages(conversation).length, 6);
});

test('exporting a Codex-origin conversation stops on a two-sided conflict or newer Codex messages', async t => {
  const { root, file, db, close } = stateFixture(t);
  const sessionsDir = path.join(root, 'sessions'); fs.mkdirSync(sessionsDir, { recursive: true });
  const original = [responseItem('user', 'question'), responseItem('assistant', 'answer')];
  const rollout = writeRollout(sessionsDir, 'origin-export.jsonl', original);
  addThread(db, { id: 'origin-export', name: 'Origin export', rollout });
  close();
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['origin-export']);
  const conversation = shared.get(imported.imported[0].id);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'codex extra')) + '\n');
  await assert.rejects(() => exportSessions(shared, file, [conversation.id]), /Codex has newer messages for this conversation/);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'local extra', displayText: 'local extra', attachments: [] });
  shared.save(conversation);
  const before = fs.readFileSync(rollout);
  await assert.rejects(() => exportSessions(shared, file, [conversation.id]), /Both Codex and Camellia have new messages/);
  assert.deepEqual(fs.readFileSync(rollout), before);
});

test('export writes standard Codex rollouts and an importable index entry', async t => {
  const { root, file, db, close } = stateFixture(t);
  const cwd = path.join(root, 'export-work'); fs.mkdirSync(cwd);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Exported chat', cwd);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'first question', displayText: 'first question', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'first answer', displayText: 'first answer', attachments: [] });
  conversation.updatedAt = Date.now();
  shared.save(conversation);
  const result = await exportSessions(shared, file, [conversation.id]);
  assert.equal(result.exported.length, 1);
  assert.equal(result.exported[0].title, 'Exported chat');
  assert.equal(fs.existsSync(result.exported[0].file), true);
  assert.equal(path.dirname(result.exported[0].file).startsWith(path.join(root, 'sessions')), true);
  assert.equal(path.basename(result.exported[0].file).startsWith('rollout-'), true);
  const header = JSON.parse(fs.readFileSync(result.exported[0].file, 'utf8').split('\n')[0]);
  assert.equal(header.payload.source, 'vscode');
  assert.deepEqual(header.payload.camellia_export, { version: 1, conversationId: conversation.id });
  const sourceCheck = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(sourceCheck.prepare('SELECT source FROM threads WHERE id = ?').get(result.exported[0].threadId).source, 'vscode');
  } finally { sourceCheck.close(); }
  const candidatesAfterExport = listDesktopImportCandidates(shared, file);
  assert.equal(candidatesAfterExport.length, 0);
  assert.equal(candidatesAfterExport.hiddenCamelliaExports, 1);
  const listed = listDesktopSessions(file);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, 'Exported chat');
  assert.equal(listed[0].importable, true);
  const messages = await new Promise((resolve, reject) => {
    const values = [];
    readRolloutMessages(listed[0].rolloutPath, message => values.push(message.role + ':' + message.text))
      .then(() => resolve(values)).catch(reject);
  });
  assert.deepEqual(messages, ['user:first question', 'assistant:first answer']);
  const backupDir = result.backup;
  assert.equal(fs.existsSync(path.join(backupDir, 'state_5.sqlite')), true);
  const second = await exportSessions(shared, file, [conversation.id]);
  assert.equal(second.inserted, 0);
  assert.equal(second.updated, 1);
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'local follow-up', displayText: 'local follow-up', attachments: [] });
  shared.save(conversation);
  initializeHistory(root);
  const third = await exportSessions(shared, file, [conversation.id]);
  assert.equal(third.exported[0].threadId, result.exported[0].threadId);
  const refresh = await new Promise((resolve, reject) => {
    const values = [];
    readRolloutMessages(listed[0].rolloutPath, message => values.push(message.text))
      .then(() => resolve(values)).catch(reject);
  });
  assert.deepEqual(refresh, ['first question', 'first answer', 'local follow-up']);
});

test('export stops when Codex has newer messages than the Camellia conversation', async t => {
  const { root, file, db, close } = stateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Newer Codex reply', root);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'question', displayText: 'question', attachments: [] });
  shared.append(conversation, { role: 'assistant', engine: 'codex', text: 'answer', displayText: 'answer', attachments: [] });
  shared.save(conversation);
  const result = await exportSessions(shared, file, [conversation.id]);
  fs.appendFileSync(result.exported[0].file, JSON.stringify(responseItem('assistant', 'newer from Codex')) + '\n');
  await assert.rejects(() => exportSessions(shared, file, [conversation.id]),
    /Codex has newer messages for this conversation/);
  const texts = [];
  await readRolloutMessages(result.exported[0].file, message => texts.push(message.text));
  assert.deepEqual(texts, ['question', 'answer', 'newer from Codex']);
});

test('export rolls back its transaction and removes rollouts when the index cannot be written', async t => {
  const { root, file, db, close } = stateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Unsafe export');
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'hello', displayText: 'hello', attachments: [] });
  await assert.rejects(exportSessions(shared, path.join(root, 'missing.sqlite'), [conversation.id]), /unavailable/);
  const sessionsDir = path.join(root, 'sessions');
  assert.equal(fs.existsSync(sessionsDir) && fs.readdirSync(sessionsDir, { recursive: true }).some(name => /\.jsonl$/.test(String(name))), false);
  await exportSessions(shared, file, [conversation.id]);
  assert.equal(listDesktopSessions(file).length, 1);
});

test('export supports the current Codex integer flags and project foreign key', async t => {
  const { root, file, db, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const cwd = path.join(root, 'current-work'); fs.mkdirSync(cwd);
  const conversation = shared.create('codex', null, 'Current schema', cwd);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'hello', displayText: 'hello', attachments: [] });
  const result = await exportSessions(shared, file, [conversation.id]);
  assert.equal(result.exported.length, 1);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    const thread = check.prepare('SELECT has_user_event, project_id FROM threads WHERE id = ?').get(result.exported[0].threadId);
    assert.equal(thread.has_user_event, 1);
    assert.ok(thread.project_id);
    assert.ok(check.prepare('SELECT 1 FROM projects WHERE id = ?').get(thread.project_id));
  } finally { check.close(); }
});

test('export migrates legacy digest routes and pending project assignments', async t => {
  const { root, file, db, close } = currentStateFixture(t);
  db.prepare('INSERT INTO projects (id, name, position, metadata, created_at_ms, updated_at_ms) VALUES (?, ?, 0, ?, ?, ?)')
    .run('project', 'Project', '{}', Date.now(), Date.now());
  db.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, 0, ?)').run('project', root);
  close();
  const oldId = '11111111111111111111111111111111';
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Legacy export', root);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'Legacy question', displayText: 'Legacy question', attachments: [] });
  conversation.importedFrom = 'camellia-export';
  conversation.importThreadId = oldId;
  conversation.exportFormat = 'v1';
  shared.save(conversation);
  const settings = new DatabaseSync(path.join(root, '.codex-global-state.sqlite'));
  settings.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID');
  settings.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)').run('global', 'desktop-last-route-v1',
    JSON.stringify({ route: '/local/' + oldId, row: { sidebarThreadLocationId: 'unified-project:legacy' } }));
  const migrationKey = 'electron-owner-value:app-server-projects-migration-by-host:test';
  settings.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)').run('global', migrationKey,
    JSON.stringify({ ['local:' + root]: { pendingThreadAssignmentIds: [oldId], threadAssignmentsMigrated: false } }));
  settings.close();
  const catalogDir = path.join(root, 'sqlite'); fs.mkdirSync(catalogDir);
  const catalog = new DatabaseSync(path.join(catalogDir, 'codex.db'));
  catalog.exec(`CREATE TABLE local_thread_catalog (host_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    display_title TEXT NOT NULL, PRIMARY KEY (host_id, thread_id))`);
  catalog.exec('CREATE TABLE thread_timeline_ledger (host_id TEXT NOT NULL, thread_id TEXT NOT NULL, record_id TEXT NOT NULL)');
  catalog.exec('CREATE TABLE local_thread_catalog_metadata (id INTEGER PRIMARY KEY CHECK (id = 1), catalog_revision INTEGER NOT NULL DEFAULT 0)');
  catalog.prepare('INSERT INTO local_thread_catalog (host_id, thread_id, display_title) VALUES (?, ?, ?)')
    .run('local', oldId, 'Legacy export');
  catalog.prepare('INSERT INTO local_thread_catalog_metadata (id, catalog_revision) VALUES (1, 7)').run();
  catalog.close();

  const result = await exportSessions(shared, file, [conversation.id]);
  const newId = result.exported[0].threadId;
  assert.notEqual(newId, oldId);
  const check = new DatabaseSync(path.join(root, '.codex-global-state.sqlite'), { readOnly: true });
  try {
    const route = check.prepare("SELECT value FROM settings WHERE key = 'desktop-last-route-v1'").get();
    assert.equal(JSON.parse(route.value).route, '/local/' + newId);
    const migration = check.prepare("SELECT value FROM settings WHERE key = ?").get(migrationKey);
    assert.deepEqual(JSON.parse(migration.value)['local:' + root].pendingThreadAssignmentIds, [newId]);
  } finally { check.close(); }
  const catalogCheck = new DatabaseSync(path.join(catalogDir, 'codex.db'), { readOnly: true });
  try {
    assert.equal(catalogCheck.prepare('SELECT 1 FROM local_thread_catalog WHERE thread_id = ?').get(oldId), undefined);
    assert.equal(catalogCheck.prepare('SELECT catalog_revision FROM local_thread_catalog_metadata WHERE id = 1').get().catalog_revision, 8);
  } finally { catalogCheck.close(); }
});

test('export uses the current Camellia title, workspace, and archive metadata', async t => {
  const { root, file, db, close } = stateFixture(t);
  const workspaceDir = path.join(root, 'renamed-workspace'); fs.mkdirSync(workspaceDir);
  const workspacePath = fs.realpathSync(workspaceDir);
  db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('app-server-project', 'Existing');
  db.prepare('INSERT INTO project_roots (project_id, position, path) VALUES (?, ?, ?)').run('app-server-project', 0, workspacePath);
  close();
  const shared = sharedFixture(root);
  const workspace = shared.workspaces.metaOp({ op: 'create-workspace', name: 'Current workspace', path: workspacePath }).workspace;
  fs.writeFileSync(path.join(root, '.codex-global-state.json'), JSON.stringify({
    'local-projects': { existing: { id: 'existing', name: 'Existing', rootPaths: [workspacePath] } },
    'thread-project-assignments': {}, 'project-order': ['existing'],
    'app-server-project-id-by-legacy-project-id-by-host': { ['local:' + root]: { existing: 'app-server-project' } },
    'thread-project-membership-host-ids': {},
    ['electron-owner-value:app-server-projects-migration-by-host:test']: {
      ['local:' + root]: { pendingThreadAssignmentIds: [], projectsMigrated: true,
        threadAssignmentsMigrated: false, version: 1 },
    },
  }));
  const conversation = shared.create('codex', null, 'Auto title', root);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'Export this conversation', displayText: 'Export this conversation', attachments: [] });
  shared.workspaces.renameSession(conversation.id, 'Renamed conversation');
  await shared.workspaces.metaOp({ op: 'move-session', sessionId: conversation.id, group: workspace.id });
  const hidden = shared.create('codex', null, 'Archived conversation', workspacePath);
  shared.append(hidden, { role: 'user', engine: 'codex', text: 'Do not export', displayText: 'Do not export', attachments: [] });
  shared.workspaces.archiveSession(hidden.id, true);

  const exported = await exportSessions(shared, file, [conversation.id]);
  assert.equal(exported.exported[0].title, 'Renamed conversation');
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    const thread = check.prepare('SELECT title, cwd, project_id FROM threads WHERE id = ?').get(exported.exported[0].threadId);
    assert.equal(thread.title, 'Renamed conversation');
    assert.equal(thread.cwd, workspacePath);
    assert.equal(thread.project_id, 'app-server-project');
  } finally { check.close(); }

  const listed = listCamelliaExportSessions(shared).sessions;
  assert.deepEqual(listed.map(session => session.id), [conversation.id]);
  assert.equal(listed[0].title, 'Renamed conversation');
  assert.equal(listed[0].workspaceId, workspace.id);
  assert.equal(listed[0].cwd, workspacePath);
  assert.equal(shared.workspaces.sessionMeta().titles[conversation.id], 'Renamed conversation');
  assert.equal(shared.workspaces.sessionMeta().archived[hidden.id] > 0, true);

  const result = await exportSessions(shared, file, [conversation.id]);
  assert.equal(result.exported[0].title, 'Renamed conversation');
  const checkAgain = new DatabaseSync(file, { readOnly: true });
  try {
    const thread = checkAgain.prepare('SELECT title, cwd, project_id FROM threads WHERE id = ?').get(result.exported[0].threadId);
    assert.equal(thread.title, 'Renamed conversation');
    assert.equal(thread.cwd, workspacePath);
    assert.equal(thread.project_id, 'app-server-project');
    const projectRoot = checkAgain.prepare('SELECT path FROM project_roots WHERE project_id = ?').get('app-server-project');
    assert.equal(projectRoot.path, workspacePath);
  } finally { checkAgain.close(); }
  const desktop = JSON.parse(fs.readFileSync(path.join(root, '.codex-global-state.json'), 'utf8'));
  assert.deepEqual(Object.keys(desktop['local-projects']), ['existing']);
  const projectId = 'existing';
  assert.deepEqual(desktop['local-projects'][projectId].rootPaths, [workspacePath]);
  assert.equal(desktop['thread-project-assignments'][result.exported[0].threadId].projectId, projectId);
  assert.equal(desktop['thread-project-assignments'][result.exported[0].threadId].projectKind, 'local');
  assert.equal(desktop['thread-project-membership-host-ids'][result.exported[0].threadId], 'local');
  assert.equal(desktop['app-server-project-id-by-legacy-project-id-by-host']['local:' + root].existing, 'app-server-project');
  const migrationKey = Object.keys(desktop).find(key => key.startsWith('electron-owner-value:app-server-projects-migration-by-host:'));
  const migration = desktop[migrationKey]?.['local:' + root];
  assert.deepEqual(migration.pendingThreadAssignmentIds, []);
  assert.equal(migration.threadAssignmentsMigrated, true);
  await assert.rejects(() => exportSessions(shared, file, [hidden.id]), /archived in Camellia/);
});

test('new links wait only for the selected conversation and recheck after account lookup', async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const create = title => {
    const c = shared.create('codex', null, title, root);
    shared.append(c, { role: 'user', text: title, engine: 'codex', attachments: [] });
    shared.save(c);
    return c;
  };
  const selected = create('Link this one'), other = create('Unrelated work');
  const pending = () => listCamelliaExportSessions(shared, { unlinkedOnly: true }).sessions;
  shared.active.set(other.id, {});
  shared.active.set(selected.id, {});
  assert.equal(pending().find(s => s.id === selected.id).busy, true);
  let checks = 0;
  setDesktopAccountScopeReader(async () => {
    if (++checks === 1) shared.active.set(selected.id, {});
    return { status: 'ok', accountKey: 'test', visibleThreadIds: new Set() };
  }, file);
  t.after(() => setDesktopAccountScopeReader(null, file));
  await assert.rejects(exportSessions(shared, file, [selected.id]), /selected conversation to finish/);
  assert.equal(checks, 0);
  shared.active.delete(selected.id);
  assert.equal(pending().find(s => s.id === selected.id).busy, false);
  await assert.rejects(exportSessions(shared, file, [selected.id]), /selected conversation to finish/);
  assert.equal(checks, 1);
  assert.equal(selected.codexSyncLink, undefined);
  assert.equal(listDesktopSessions(file).length, 0);
  shared.active.delete(selected.id);
  const result = await exportSessions(shared, file, [selected.id]);
  assert.equal(result.exported[0].threadId, selected.codexSyncLink.threadId);
  assert.deepEqual(pending().map(s => s.id), [other.id]);
  assert.equal(pending()[0].busy, true);
});

test('push defers until Codex has initialized a compatible history database', async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Native history gate', root);
  shared.append(conversation, { role: 'user', text: 'A', engine: 'codex', attachments: [] }); shared.save(conversation);
  const exported = await exportSessions(shared, file, [conversation.id]);
  shared.append(conversation, { role: 'assistant', text: 'B', engine: 'codex', attachments: [] }); shared.save(conversation);
  const preview = await prepareDesktopSync(shared, file, conversation.id);
  await assert.rejects(applyDesktopSync(shared, file, conversation.id, preview.token), /not initialized a compatible history database/);
  const [failed] = (await listCodexSyncSessions(shared, file)).sessions;
  assert.equal(failed.activity[0].action, 'error');
  assert.match(failed.activity[0].error, /compatible history database/);
  assert.equal(failed.activity[1].action, 'export');
  assert.deepEqual((await readRolloutMessages(exported.exported[0].file)).map(row => row.text), ['A']);
  initializeHistory(root);
  const retry = await prepareDesktopSync(shared, file, conversation.id);
  await applyDesktopSync(shared, file, conversation.id, retry.token);
  const [done] = (await listCodexSyncSessions(sharedFixture(root), file)).sessions;
  assert.deepEqual(done.activity.map(event => event.action), ['push', 'error', 'export']);
  assert.equal(done.activity[0].count, 1);
  assert.deepEqual((await readRolloutMessages(exported.exported[0].file)).map(row => row.text), ['A', 'B']);
});

test('legacy A+B+C round trip aligns the delivered B range and appends only C', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'A question'), responseItem('assistant', 'A answer')];
  const local = [responseItem('user', 'B question'), responseItem('assistant', 'B answer')];
  const remote = [responseItem('user', 'C question'), responseItem('assistant', 'C answer')];
  const rollout = writeRollout(root, 'legacy-round-trip.jsonl', original);
  addThread(db, { id: 'legacy-round-trip', name: 'Legacy round trip', rollout });
  close();
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['legacy-round-trip']);
  const conversation = shared.get(imported.imported[0].id);
  const legacyCheckpoint = { ...conversation.codexDesktopSync };
  delete legacyCheckpoint.localMessageCount; delete legacyCheckpoint.localPrefixHash;
  for (const row of local) shared.append(conversation, { role: row.payload.role, engine: 'codex',
    text: row.payload.content[0].text, displayText: row.payload.content[0].text, attachments: [] });
  shared.save(conversation);
  writeRollout(root, 'legacy-round-trip.jsonl', [...original, ...local, ...remote]);
  conversation.codexDesktopSync = legacyCheckpoint;
  delete conversation.codexSyncLink; delete conversation.codexSyncState;
  shared.save(conversation);
  const preview = await prepareDesktopSync(shared, file, conversation.id);
  assert.equal(preview.action, 'pull');
  assert.equal(preview.delivered, 2);
  assert.equal(preview.addedMessages, 2);
  assert.equal(preview.pullMessages[0].text, 'C question');
  const applied = await applyDesktopSync(shared, file, conversation.id, preview.token);
  assert.equal(applied.addedMessages, 2);
  assert.deepEqual(shared.messages(conversation).map(row => row.text),
    ['A question', 'A answer', 'B question', 'B answer', 'C question', 'C answer']);
  const reopened = sharedFixture(root);
  assert.equal((await syncDesktopSession(reopened, file, conversation.id)).addedMessages, 0);
  writeRollout(root, 'legacy-round-trip.jsonl', [...original, ...local, ...remote, ...local]);
  assert.equal((await syncDesktopSession(reopened, file, conversation.id)).addedMessages, 2);
  assert.deepEqual(reopened.messages(reopened.get(conversation.id)).map(row => row.text).slice(-2), ['B question', 'B answer']);
});

test('sync preview tokens reject a changed local sequence without writing either side', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'original')];
  const rollout = writeRollout(root, 'stale-preview.jsonl', original);
  addThread(db, { id: 'stale-preview', name: 'Stale preview', rollout });
  close();
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['stale-preview']);
  const conversation = shared.get(imported.imported[0].id);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'remote reply')) + '\n');
  const preview = await prepareDesktopSync(shared, file, conversation.id);
  assert.ok(preview.token);
  shared.append(conversation, { role: 'user', engine: 'codex', text: 'local change', attachments: [] });
  await assert.rejects(applyDesktopSync(shared, file, conversation.id, preview.token), /preview is stale/);
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['original', 'local change']);
  assert.equal((await readRolloutMessages(rollout)).length, 2);
  const fresh = await prepareDesktopSync(shared, file, conversation.id);
  assert.equal(fresh.action, 'conflict');
});

test('interrupted pushes reconcile delivered ranges and resume only the missing suffix', async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Recover push', root);
  for (const [role, text] of [['user', 'A question'], ['assistant', 'A answer']])
    shared.append(conversation, { role, text, engine: 'codex', attachments: [] });
  shared.save(conversation);
  const exported = await exportSessions(shared, file, [conversation.id]);
  initializeHistory(root);
  const rollout = exported.exported[0].file;
  for (const [role, text] of [['user', 'B question'], ['assistant', 'B answer']])
    shared.append(conversation, { role, text, engine: 'codex', attachments: [] });
  shared.save(conversation);
  let preview = await prepareDesktopSync(shared, file, conversation.id);
  writeOperation(shared, { operationId: 'recover-complete', conversationId: conversation.id, threadId: preview.threadId,
    action: 'push', signature: preview.signature, finalSignature: prefixHash([...preview.finalLocalHashes, ...preview.finalCodexHashes]) });
  fs.appendFileSync(rollout, [responseItem('user', 'B question'), responseItem('assistant', 'B answer')]
    .map(row => JSON.stringify(row) + '\n').join(''));
  let reopened = sharedFixture(root);
  preview = await prepareDesktopSync(reopened, file, conversation.id);
  assert.equal(preview.action, 'reconcile');
  assert.equal(preview.recovery, true);
  const recovered = await applyDesktopSync(reopened, file, conversation.id, preview.token);
  assert.equal(recovered.recovered, true);
  assert.equal(readOperation(reopened, conversation.id), null);
  assert.deepEqual(reopened.messages(reopened.get(conversation.id)).map(row => row.text),
    ['A question', 'A answer', 'B question', 'B answer']);

  for (const [role, text] of [['user', 'C question'], ['assistant', 'C answer']])
    shared.append(reopened.get(conversation.id), { role, text, engine: 'codex', attachments: [] });
  const current = reopened.get(conversation.id); reopened.save(current);
  preview = await prepareDesktopSync(reopened, file, conversation.id);
  writeOperation(reopened, { operationId: 'recover-partial', conversationId: conversation.id, threadId: preview.threadId,
    action: 'push', signature: preview.signature, finalSignature: prefixHash([...preview.finalLocalHashes, ...preview.finalCodexHashes]) });
  fs.appendFileSync(rollout, JSON.stringify(responseItem('user', 'C question')) + '\n');
  reopened = sharedFixture(root);
  preview = await prepareDesktopSync(reopened, file, conversation.id);
  assert.equal(preview.action, 'push');
  assert.equal(preview.pushedMessages, 1);
  assert.equal(preview.pushMessages[0].text, 'C answer');
  await applyDesktopSync(reopened, file, conversation.id, preview.token);
  assert.deepEqual((await readRolloutMessages(rollout)).map(row => row.text),
    ['A question', 'A answer', 'B question', 'B answer', 'C question', 'C answer']);
});

test('inventory separates native desktop, optional CLI, linked and orphaned exports from cloud rows', async t => {
  const { root, file, db, close } = stateFixture(t);
  db.exec("ALTER TABLE threads ADD COLUMN cli_version TEXT NOT NULL DEFAULT ''");
  db.exec("ALTER TABLE threads ADD COLUMN originator TEXT NOT NULL DEFAULT ''");
  const nativeRollout = writeRollout(root, 'native.jsonl', [responseItem('user', 'native')]);
  addThread(db, { id: 'native', name: 'Native desktop', source: 'vscode', rollout: nativeRollout });
  db.prepare('UPDATE threads SET cli_version = ?, originator = ? WHERE id = ?').run('0.180.0', 'Codex Desktop', 'native');
  for (let index = 0; index < 4; index++) {
    const rollout = writeRollout(root, 'cli-' + index + '.jsonl', [responseItem('user', 'cli ' + index)]);
    addThread(db, { id: 'cli-' + index, name: 'CLI ' + index, source: 'exec', rollout });
    db.prepare('UPDATE threads SET cli_version = ? WHERE id = ?').run('0.147.0', 'cli-' + index);
  }
  const shared = sharedFixture(root);
  const linked = shared.create('codex', null, 'Linked export', root);
  shared.append(linked, { role: 'user', text: 'linked', engine: 'codex', attachments: [] }); shared.save(linked);
  const linkedRollout = writeRollout(root, 'linked.jsonl', [responseItem('user', 'linked')]);
  addThread(db, { id: 'linked-export', name: 'Linked export', source: 'vscode', rollout: linkedRollout });
  db.prepare('UPDATE threads SET cli_version = ?, originator = ? WHERE id = ?').run('0.0.0', 'Codex Desktop', 'linked-export');
  linked.importThreadId = 'linked-export'; linked.importedFrom = 'camellia-export';
  linked.codexSyncLink = { version: 2, threadId: 'linked-export', profileKey: profileKey(file), aliases: [] };
  shared.save(linked);
  const orphanIds = [];
  for (let index = 0; index < 5; index++) {
    const local = shared.create('codex', null, 'Orphan ' + index, root);
    shared.append(local, { role: 'user', text: 'orphan ' + index, engine: 'codex', attachments: [] }); shared.save(local);
    const id = index === 0 ? legacyExportThreadId(local.id) : 'orphan-' + index;
    orphanIds.push(id);
    const meta = { type: 'session_meta', payload: { id, originator: 'Codex Desktop', cli_version: '0.0.0', source: 'vscode',
      camellia_export: { version: 1, conversationId: local.id } } };
    const rows = [meta, responseItem('user', 'orphan ' + index)];
    const rollout = index === 0 ? writeCompressedRollout(root, 'orphan-0.jsonl.zst', rows) : writeRollout(root, 'orphan-' + index + '.jsonl', rows);
    addThread(db, { id, name: 'Orphan export ' + index, source: 'vscode', rollout });
    db.prepare('UPDATE threads SET cli_version = ?, originator = ? WHERE id = ?').run('0.0.0', 'Codex Desktop', id);
  }
  const catalogDir = path.join(root, 'sqlite'); fs.mkdirSync(catalogDir);
  const catalog = new DatabaseSync(path.join(catalogDir, 'codex.db'));
  catalog.exec('CREATE TABLE local_thread_catalog_hosts (host_id TEXT PRIMARY KEY, host_kind TEXT NOT NULL)');
  catalog.exec(`CREATE TABLE local_thread_catalog (host_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    missing_candidate INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (host_id, thread_id))`);
  for (const host of ['local', 'cloud-a', 'cloud-b']) catalog.prepare('INSERT INTO local_thread_catalog_hosts VALUES (?, ?)')
    .run(host, host === 'local' ? 'local' : 'chatgpt');
  for (const id of ['native', 'linked-export', orphanIds[0]])
    catalog.prepare('INSERT INTO local_thread_catalog (host_id, thread_id) VALUES (?, ?)').run('local', id);
  for (const host of ['cloud-a', 'cloud-b']) catalog.prepare('INSERT INTO local_thread_catalog (host_id, thread_id) VALUES (?, ?)')
    .run(host, host + '-remote-only');
  catalog.close(); close();
  const candidates = await listDesktopImportCandidatesDetailed(shared, file);
  assert.equal(candidates.length, 5);
  assert.equal(candidates.filter(row => row.defaultSelected).length, 1);
  assert.equal(candidates.filter(row => row.origin === 'codex-cli').length, 4);
  assert.equal(candidates.review.length, 5);
  assert.equal(candidates.review.find(row => row.id === orphanIds[0]).reconnectable, true);
  const overview = await listCodexSyncSessions(shared, file);
  assert.equal(overview.sessions.length, 1);
  assert.equal(overview.sessions[0].id, linked.id);
  assert.equal(overview.review.length, 5);
  const reopened = sharedFixture(root);
  const stable = await listDesktopImportCandidatesDetailed(reopened, file);
  assert.equal(stable.length + stable.review.length + overview.sessions.length, 11);
});

test('orphan exports reconnect by durable evidence or restore as an unlinked copy', async t => {
  const { root, file, close } = currentStateFixture(t);
  close();
  const shared = sharedFixture(root);
  const conversation = shared.create('codex', null, 'Recover link', root);
  shared.append(conversation, { role: 'user', text: 'original', engine: 'codex', attachments: [] }); shared.save(conversation);
  const exported = await exportSessions(shared, file, [conversation.id]);
  const threadId = exported.exported[0].threadId;
  delete conversation.codexSyncLink; delete conversation.codexSyncState; delete conversation.codexExportSync;
  delete conversation.importThreadId; delete conversation.importedFrom; shared.save(conversation);
  const candidates = await listDesktopImportCandidatesDetailed(shared, file);
  assert.equal(candidates.sessions, undefined);
  assert.equal(candidates.review[0].suggestedConversationId, conversation.id);
  await reconnectDesktopSession(shared, file, threadId, conversation.id);
  assert.equal(conversation.codexSyncLink.threadId, threadId);
  fs.appendFileSync(exported.exported[0].file, JSON.stringify(responseItem('assistant', 'after reconnect')) + '\n');
  assert.equal((await syncDesktopSession(shared, file, conversation.id)).addedMessages, 1);
  let copyConfig = {};
  const other = new SharedConversations({ dir: path.join(root, 'restored-conversations'),
    loadConfig: () => copyConfig, saveConfig: value => { copyConfig = { ...copyConfig, ...value }; },
    drivers: { codex: { settings: () => ({ connection: 'api', model: 'fixture' }) } } });
  const restored = await restoreDesktopCopy(other, file, threadId);
  assert.equal(other.get(restored.id).importThreadId, undefined);
  assert.equal(other.get(restored.id).recoveredFromCodex.threadId, threadId);
  assert.deepEqual(other.messages(other.get(restored.id)).map(row => row.text), ['original', 'after reconnect']);
});

test('competing links stop sync, forks stay unlinked and moved profiles require review', async t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'ownership.jsonl', [responseItem('user', 'shared history')]);
  addThread(db, { id: 'ownership', name: 'Ownership', rollout }); close();
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['ownership']);
  const conversation = shared.get(imported.imported[0].id);
  const competitor = shared.create('codex', null, 'Competitor', root);
  competitor.importThreadId = 'ownership'; shared.save(competitor);
  await assert.rejects(prepareDesktopSync(shared, file, conversation.id), /More than one Camellia conversation/);
  delete competitor.importThreadId; shared.save(competitor);
  const fork = shared.fork('codex', { sessionId: conversation.id });
  assert.equal(fork.importThreadId, undefined);
  assert.equal(fork.codexSyncLink, undefined);
  const reopened = sharedFixture(root);
  assert.equal((await prepareDesktopSync(reopened, file, conversation.id)).action, 'reconcile');
  const current = reopened.get(conversation.id);
  current.codexSyncLink.profileKey = 'another-profile'; reopened.save(current);
  assert.equal((await prepareDesktopSync(reopened, file, conversation.id)).action, 'review');
});

test('periodic scans recover missed changes, respect durable per-link pauses and stop cleanly', async t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'paused.jsonl', [responseItem('user', 'A')]);
  const threadId = 'paused';
  addThread(db, { id: threadId, name: 'Paused', rollout }); close();
  const initial = sharedFixture(root);
  const { id } = (await importDesktopSessions(initial, file, [threadId])).imported[0];
  await assert.rejects(setDesktopSyncPaused(initial, id, 'different', true), /link changed/);
  await setDesktopSyncPaused(initial, id, threadId, true);
  const shared = sharedFixture(root), timers = new Map();
  const automation = createCodexSyncAutomation({ shared, stateFile: file, rescanMs: 100,
    watch: () => ({ on() {}, close() {} }),
    setTimer(fn, ms) { timers.set(ms, fn); return ms; }, clearTimer(ms) { timers.delete(ms); } });
  const fire = async ms => { const tick = timers.get(ms); timers.delete(ms); tick(); await automation.whenIdle(); };
  automation.start();
  await fire(700);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'missed')) + '\n');
  await fire(100);
  assert.equal(shared.messages(shared.get(id)).length, 1);
  const [plan] = (await listCodexSyncSessions(shared, file)).sessions;
  assert.equal(plan.paused, true);
  assert.equal(plan.incoming, 1);
  await setDesktopSyncPaused(shared, id, threadId, false);
  await fire(100);
  assert.equal(shared.messages(shared.get(id)).length, 2);
  assert.deepEqual(shared.get(id).codexSyncActivity.map(item => item.action), ['pull', 'resume', 'pause', 'import']);
  automation.stop();
  assert.equal(timers.size, 0);
  await unlinkDesktopSession(shared, id, threadId);
  assert.equal(shared.get(id).codexSyncActivity, undefined);
  assert.equal(shared.get(id).codexSyncPaused, undefined);
  assert.equal(shared.messages(shared.get(id)).length, 2);
});

test('relationship preview counts divergent suffixes after common deliveries, independently of excerpt limits', async t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'diverged.jsonl', [responseItem('user', 'A')]);
  addThread(db, { id: 'diverged', name: 'Diverged', rollout }); close();
  const shared = sharedFixture(root);
  const { id } = (await importDesktopSessions(shared, file, ['diverged'])).imported[0];
  const c = shared.get(id);
  for (const text of ['common', 'local']) shared.append(c, { role: 'assistant', text, engine: 'codex', attachments: [] });
  shared.save(c);
  for (const text of ['common', ...Array.from({ length: 9 }, (_, i) => 'remote' + i)])
    fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', text)) + '\n');
  const plan = await prepareDesktopSync(shared, file, id);
  assert.equal(plan.action, 'conflict');
  assert.equal(plan.lastShared.text, 'common');
  assert.equal(plan.outgoing, 1);
  assert.equal(plan.incoming, 9);
  assert.equal(plan.codexTail.length, 6);
  assert.equal(plan.codexTail[0].text, 'remote0');
  assert.ok(plan.token);
});

test('automatic sync follows Codex file changes and completed Camellia turns without merging conflicts', async t => {
  const { root, file, db, close } = stateFixture(t);
  const sessionsDir = path.join(root, 'sessions'); fs.mkdirSync(sessionsDir);
  const rollout = writeRollout(sessionsDir, 'automatic.jsonl', [responseItem('user', 'A')]);
  addThread(db, { id: 'automatic', name: 'Automatic sync', rollout }); close();
  const shared = sharedFixture(root);
  const imported = await importDesktopSessions(shared, file, ['automatic']);
  const conversation = shared.get(imported.imported[0].id);
  initializeHistory(root);
  const watchers = [], published = [];
  const automation = createCodexSyncAutomation({ shared, stateFile: file, debounceMs: 10,
    publish: event => published.push(event),
    watch: (_directory, _options, callback) => {
      const watcher = { callback, recursive: _options.recursive, closed: false, on() {}, close() { this.closed = true; } };
      watchers.push(watcher); return watcher;
    } });
  t.after(() => automation.stop());
  automation.start();
  await automation.whenIdle();
  assert.ok(watchers.some(watcher => !watcher.closed));
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'B from Codex')) + '\n');
  watchers.find(watcher => watcher.recursive).callback('rename', 'automatic.jsonl');
  await automation.whenIdle();
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['A', 'B from Codex']);
  shared.append(conversation, { role: 'user', text: 'C from Camellia', engine: 'codex', attachments: [] });
  shared.save(conversation);
  automation.onConversationEvent({ type: 'result', session_id: conversation.id });
  await automation.whenIdle();
  assert.deepEqual((await readRolloutMessages(rollout)).map(row => row.text), ['A', 'B from Codex', 'C from Camellia']);
  for (const watcher of watchers) watcher.callback('rename', 'automatic.jsonl');
  await automation.whenIdle();
  assert.deepEqual((await readRolloutMessages(rollout)).map(row => row.text), ['A', 'B from Codex', 'C from Camellia']);

  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'Divergent Codex tail')) + '\n');
  shared.append(conversation, { role: 'user', text: 'Divergent Camellia tail', engine: 'codex', attachments: [] });
  shared.save(conversation);
  automation.onConversationEvent({ type: 'result', session_id: conversation.id });
  await automation.whenIdle();
  assert.ok(published.some(event => event.sessionId === conversation.id && event.action === 'conflict'));
  assert.equal(shared.messages(conversation).some(row => row.text === 'Divergent Codex tail'), false);
  assert.equal((await readRolloutMessages(rollout)).some(row => row.text === 'Divergent Camellia tail'), false);
  automation.stop();
  assert.ok(watchers.every(watcher => watcher.closed));
});

test('desktop account scope reads the current account, all pages and archives without refreshing credentials', async () => {
  let clients = 0, closed = 0;
  const calls = [];
  const createClient = () => {
    clients++;
    return {
      ready: Promise.resolve(),
      async request(method, params) {
        calls.push({ method, params });
        if (method === 'account/read') return { account: { type: 'chatgpt', email: 'fixture@example.invalid' }, userId: 'user-a' };
        if (params.archived) return { data: [{ id: 'archived-current' }], nextCursor: null };
        if (!params.cursor) return { data: [{ id: 'current-a' }], nextCursor: 'next' };
        return { data: [{ id: 'current-b' }], nextCursor: null };
      },
      async shutdown() { closed++; },
    };
  };
  const scope = createDesktopAccountScope({ stateFile: path.join(os.tmpdir(), 'scope-home', 'state_5.sqlite'),
    runtime: { file: 'fixture-codex.exe' }, createClient });
  const first = await scope.read();
  assert.equal(first.status, 'ok');
  assert.equal(first.accountKey, 'user:user-a');
  assert.deepEqual([...first.visibleThreadIds].sort(), ['archived-current', 'current-a', 'current-b']);
  assert.equal(calls.filter(call => call.method === 'account/read')[0].params.refreshToken, false);
  assert.ok(calls.filter(call => call.method === 'thread/list')
    .every(call => call.params.currentAccountOnly && call.params.useStateDbOnly));
  await scope.read();
  assert.equal(calls.filter(call => call.method === 'account/read').length, 1);
  scope.invalidate(); await scope.read();
  assert.equal(calls.filter(call => call.method === 'account/read').length, 2);
  assert.equal(clients, 2);
  assert.equal(closed, 2);
});

test('Codex deletion requires current-account visibility and uses the official thread/delete request', async () => {
  const calls = [];
  const scope = createDesktopAccountScope({ stateFile: path.join(os.tmpdir(), 'delete-home', 'state_5.sqlite'),
    runtime: { file: 'fixture-codex.exe' }, createClient: () => ({
      ready: Promise.resolve(),
      async request(method, params) {
        calls.push({ method, params });
        if (method === 'account/read') return { account: { type: 'chatgpt', email: null }, userId: 'user-a' };
        if (method === 'thread/list') return { data: [{ id: 'visible-thread' }], nextCursor: null };
        return {};
      },
      async shutdown() {},
    }) });
  await assert.rejects(scope.deleteThread('other-account-thread'), /not visible/);
  assert.equal(calls.some(call => call.method === 'thread/delete'), false);
  assert.equal((await scope.deleteThread('visible-thread')).deleted, true);
  const deleted = calls.filter(call => call.method === 'thread/delete');
  assert.equal(deleted.length, 1);
  assert.deepEqual(deleted[0].params, { threadId: 'visible-thread' });
});

test('account filtering blocks other users, account switches and unverified automatic writes', async t => {
  const { root, file, db, close } = stateFixture(t);
  db.exec("ALTER TABLE threads ADD COLUMN cli_version TEXT NOT NULL DEFAULT ''");
  db.exec("ALTER TABLE threads ADD COLUMN originator TEXT NOT NULL DEFAULT ''");
  for (const id of ['current', 'other']) {
    const rollout = writeRollout(root, id + '-account.jsonl', [responseItem('user', id + ' history')]);
    addThread(db, { id, name: id + ' account', source: 'vscode', rollout });
    db.prepare("UPDATE threads SET cli_version = '0.179.0', originator = 'Codex Desktop' WHERE id = ?").run(id);
  }
  close();
  let account = { status: 'ok', accountKey: 'user:user-a', visibleThreadIds: new Set(['current']) };
  setDesktopAccountScopeReader(async () => account);
  t.after(() => setDesktopAccountScopeReader(null));
  const shared = sharedFixture(root);
  let candidates = await listDesktopImportCandidatesDetailed(shared, file);
  assert.deepEqual(candidates.map(row => row.id), ['current']);
  const imported = await importDesktopSessions(shared, file, ['current']);
  const conversation = shared.get(imported.imported[0].id);
  assert.equal(conversation.codexSyncLink.accountKey, 'user:user-a');
  const scope = { read: async options => { assert.equal(options.force, true); return account; } };
  assert.equal(await codexThreadUrl(shared, file, conversation.id, 'current', scope), 'codex://threads/current');
  await assert.rejects(codexThreadUrl(shared, file, null, '../other', scope), /Invalid/);
  assert.equal((await listCodexSyncSessions(shared, file)).sessions[0].accountStatus, 'current');
  account = { status: 'ok', accountKey: 'user:user-b', visibleThreadIds: new Set(['other']) };
  candidates = await listDesktopImportCandidatesDetailed(shared, file);
  assert.deepEqual(candidates.map(row => row.id), ['other']);
  assert.equal((await prepareDesktopSync(shared, file, conversation.id)).action, 'review');
  account.visibleThreadIds.add('current');
  const mismatched = await prepareDesktopSync(shared, file, conversation.id);
  assert.equal(mismatched.action, 'review');
  assert.equal(mismatched.accountStatus, 'other-account');
  await assert.rejects(codexThreadUrl(shared, file, conversation.id, 'current', scope), /not visible/);
  assert.match(mismatched.error, /different ChatGPT account/);
  account = { status: 'unavailable', accountKey: null, visibleThreadIds: new Set() };
  candidates = await listDesktopImportCandidatesDetailed(shared, file);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].defaultSelected, false);
  assert.equal(candidates[0].accountStatus, 'unknown');
  assert.equal((await prepareDesktopSync(shared, file, conversation.id)).action, 'review');
  const blocked = await importDesktopSessions(shared, file, ['other']);
  assert.equal(blocked.imported.length, 0);
  assert.match(blocked.skipped[0].error, /current ChatGPT account/);
  account = { status: 'signed-out', accountKey: null, visibleThreadIds: new Set() };
  assert.equal((await listDesktopImportCandidatesDetailed(shared, file)).length, 0);
  assert.equal((await prepareDesktopSync(shared, file, conversation.id)).action, 'review');
});

test('large tool-heavy histories stream into conversations even above the old batch limit', async t => {
  const { root, file, db, close } = stateFixture(t);
  const rollout = writeRollout(root, 'large.jsonl', [responseItem('user', 'Large history question')]);
  const toolLine = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(1024 * 1024) } }) + '\n';
  for (let index = 0; index < 65; index++) fs.appendFileSync(rollout, toolLine);
  fs.appendFileSync(rollout, JSON.stringify(responseItem('assistant', 'Large history answer')) + '\n');
  const ids = Array.from({ length: 8 }, (_, index) => 'large-' + index);
  for (const id of ids) addThread(db, { id, name: id, rollout });
  close();
  const before = fs.statSync(rollout);
  const sessions = listDesktopSessions(file);
  assert.ok(sessions.every(session => session.importable && session.rolloutBytes > 64 * 1024 * 1024));
  assert.ok(sessions.reduce((total, session) => total + session.rolloutBytes, 0) > 512 * 1024 * 1024);
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ids);
  assert.equal(result.imported.length, ids.length);
  assert.deepEqual(result.skipped, []);
  for (const item of result.imported) {
    assert.deepEqual(shared.messages(shared.get(item.id)).map(message => message.text), ['Large history question', 'Large history answer']);
  }
  const synced = await syncDesktopSession(shared, file, result.imported[0].id);
  assert.equal(synced.messages, 2);
  assert.equal(fs.statSync(rollout).size, before.size);
  assert.equal(fs.statSync(rollout).mtimeMs, before.mtimeMs);
});

test('extracted-text safety limits apply after filtering and use UTF-8 bytes', async t => {
  const { root } = stateFixture(t);
  const rollout = writeRollout(root, 'limits.jsonl', [
    { type: 'response_item', payload: { type: 'function_call_output', output: 'ignored'.repeat(100) } },
    responseItem('user', '你好'), responseItem('assistant', '好'),
  ]);
  assert.equal((await readRolloutMessages(rollout, null, { maxMessageBytes: 9, maxMessageCount: 2 })).length, 2);
  await assert.rejects(readRolloutMessages(rollout, null, { maxMessageBytes: 8 }), /Extracted conversation exceeds/);
  await assert.rejects(readRolloutMessages(rollout, null, { maxMessageCount: 1 }), /Extracted conversation exceeds/);
  await assert.rejects(readRolloutMessages(rollout, () => { throw new Error('write failed'); }), /write failed/);
  assert.equal((await readRolloutMessages(rollout)).length, 2);
});

test('compressed histories enforce extracted-text limits after decompression and recover from interrupted reads', async t => {
  const { root } = stateFixture(t);
  const rollout = writeCompressedRollout(root, 'compressed-limits.jsonl.zst', [
    { type: 'response_item', payload: { type: 'function_call_output', output: 'ignored'.repeat(10000) } },
    responseItem('user', '你好'), responseItem('assistant', '好'),
  ]);
  assert.equal((await readRolloutMessages(rollout, null, { maxMessageBytes: 9, maxMessageCount: 2 })).length, 2);
  await assert.rejects(readRolloutMessages(rollout, null, { maxMessageBytes: 8 }), /Extracted conversation exceeds/);
  await assert.rejects(readRolloutMessages(rollout, null, { maxMessageCount: 1 }), /Extracted conversation exceeds/);
  await assert.rejects(readRolloutMessages(rollout, () => { throw new Error('write failed'); }), /write failed/);
  assert.equal((await readRolloutMessages(rollout)).length, 2);
  await assert.rejects(readRolloutMessages(path.join(root, 'missing.jsonl.zst')), /ENOENT/);
});

test('invalid and truncated compressed histories reject without partial imports or sync writes', async t => {
  const { root, file, db, close } = stateFixture(t);
  const original = [responseItem('user', 'Keep original')];
  const rollout = writeCompressedRollout(root, 'corrupt-compressed.jsonl.zst', original);
  addThread(db, { id: 'corrupt-compressed', title: 'Corrupt compressed', rollout });
  addThread(db, { id: 'invalid-compressed', title: 'Invalid compressed', rollout: path.join(root, 'invalid.jsonl.zst') });
  fs.writeFileSync(path.join(root, 'invalid.jsonl.zst'), 'not a zstd frame');
  close();
  const shared = sharedFixture(root);
  const first = await importDesktopSessions(shared, file, ['corrupt-compressed']);
  const conversation = shared.get(first.imported[0].id);
  writeCompressedRollout(root, 'corrupt-compressed.jsonl.zst', [...original, responseItem('assistant', 'Incomplete frame')]);
  const compressed = fs.readFileSync(rollout);
  fs.writeFileSync(rollout, compressed.subarray(0, compressed.length - 3));
  await assert.rejects(syncDesktopSession(shared, file, conversation.id));
  assert.deepEqual(shared.messages(conversation).map(row => row.text), ['Keep original']);
  const fresh = sharedFixture(path.join(root, 'fresh'));
  const failed = await importDesktopSessions(fresh, file, ['corrupt-compressed', 'invalid-compressed']);
  assert.equal(failed.imported.length, 0, JSON.stringify(failed));
  assert.equal(failed.skipped.length, 2);
  assert.equal(fresh.items.size, 0);
  const malformed = path.join(root, 'malformed.jsonl.zst');
  fs.writeFileSync(malformed, zstdCompressSync(Buffer.from('{invalid json}\n')));
  await assert.rejects(readRolloutMessages(malformed), /invalid JSONL record/);
});

test('unreadable history rejects cleanly and a failed import leaves no partial conversation', async t => {
  const { root, file, db, close } = stateFixture(t);
  const missing = path.join(root, 'missing.jsonl');
  addThread(db, { id: 'missing', name: 'Missing', rollout: missing });
  addThread(db, { id: 'directory', name: 'Directory', rollout: root });
  close();
  assert.ok(listDesktopSessions(file).every(session => !session.importable));
  await assert.rejects(readRolloutMessages(missing), /ENOENT/);
  const shared = sharedFixture(root);
  const result = await importDesktopSessions(shared, file, ['missing']);
  assert.equal(result.imported.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(shared.items.size, 0);
});
