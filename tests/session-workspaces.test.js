'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeTree } = require('./test-fs.cjs');
const { createSessionWorkspaces } = require('../src/engines/session-workspaces');

function setup(t, archived = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-session-workspaces-'));
  t.after(() => {
    const resolved = path.resolve(root);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir())
        || !path.basename(resolved).startsWith('camellia-session-workspaces-')) throw new Error('Unsafe test cleanup path');
    removeTree(resolved);
  });
  const files = new Map();
  const calls = { list: 0, find: [] };
  const config = { sessions: { archived } };
  const history = {
    async list() {
      calls.list++;
      return [...files].map(([id, entry]) => ({ id, ...entry }));
    },
    find(id) {
      calls.find.push(id);
      return files.get(id)?.file || null;
    },
    readHead: async file => ({ title: path.basename(file, '.jsonl'), summary: '', cwd: '' }),
    remove: async () => true,
  };
  const workspaces = createSessionWorkspaces({
    history, loadConfig: () => config, saveConfig: patch => Object.assign(config, patch),
    metaKey: 'sessions', settingsKey: 'test', standaloneCwd: () => root,
    getSession: () => null, onDetach: () => {},
  });
  function seed(id) {
    const file = path.join(root, id + '.jsonl');
    fs.writeFileSync(file, '{}\n');
    files.set(id, { file, mtimeMs: fs.statSync(file).mtimeMs });
    return file;
  }
  return { calls, workspaces, seed };
}

test('listing archived sessions does not scan an empty archive', async t => {
  const { calls, workspaces } = setup(t);
  assert.deepEqual(await workspaces.listArchived(), []);
  assert.equal(calls.list, 0, 'an empty archive must not scan the full engine history');
  assert.deepEqual(calls.find, []);
});

test('listing archived sessions looks up archived files without scanning unrelated history', async t => {
  const { calls, workspaces, seed } = setup(t, { wanted: 42 });
  const file = seed('wanted');
  seed('unrelated');
  const rows = await workspaces.listArchived();
  assert.deepEqual(rows.map(row => row.id), ['wanted']);
  assert.equal(rows[0].title, 'wanted');
  assert.equal(rows[0].mtimeMs, fs.statSync(file).mtimeMs);
  assert.equal(calls.list, 0, 'archived listing must not scan unrelated history');
  assert.deepEqual(calls.find, ['wanted']);
});

test('a missing archived transcript remains listed for deletion', async t => {
  const { calls, workspaces } = setup(t, { missing: 42 });
  const rows = await workspaces.listArchived();
  assert.deepEqual(rows.map(row => ({ id: row.id, missing: row.missing, title: row.title })), [
    { id: 'missing', missing: true, title: '(Empty session)' },
  ]);
  assert.equal(calls.list, 0);
  assert.deepEqual(calls.find, ['missing']);
});
