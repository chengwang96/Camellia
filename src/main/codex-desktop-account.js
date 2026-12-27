'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');
const { CodexClient } = require('../engines/codex-client');

const SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'unknown'];

function createDesktopAccountScope({ stateFile, runtime, createClient, log = () => {}, cacheMs = 3000 }) {
  const home = path.dirname(stateFile);
  let cached = null, expiresAt = 0, pending = null;
  function openClient() {
    const target = typeof runtime === 'function' ? runtime() : runtime;
    if (!target?.file) return null;
    return createClient ? createClient(target) : new CodexClient({
      exe: target.file, args: target.args || ['app-server'], cwd: target.cwd || home,
      env: { ...(target.env || process.env), CODEX_HOME: home },
      log, verboseLog: log.verbose || (() => {}),
    });
  }
  async function readAccount() {
    const client = openClient();
    if (!client) return { status: 'unavailable', accountKey: null, visibleThreadIds: new Set(), error: 'Codex runtime is unavailable.' };
    try {
      await client.ready;
      const response = await client.request('account/read', { refreshToken: false }, 10000);
      if (response.account?.type !== 'chatgpt')
        return { status: 'signed-out', accountKey: null, visibleThreadIds: new Set(), checkedAt: Date.now() };
      const accountKey = response.userId ? 'user:' + response.userId : response.account.email
        ? 'email:' + createHash('sha256').update(response.account.email.trim().toLowerCase()).digest('hex') : null;
      const visibleThreadIds = new Set();
      for (const archived of [false, true]) {
        let cursor = null;
        do {
          const page = await client.request('thread/list', { currentAccountOnly: true, useStateDbOnly: true,
            sourceKinds: SOURCE_KINDS, archived, limit: 100, cursor }, 10000);
          for (const thread of page.data || []) if (typeof thread.id === 'string') visibleThreadIds.add(thread.id);
          cursor = page.nextCursor || null;
        } while (cursor);
      }
      return { status: 'ok', accountKey, visibleThreadIds, checkedAt: Date.now() };
    } finally { await client.shutdown(); }
  }
  async function read({ force = false } = {}) {
    const now = Date.now();
    if (!force && cached && now < expiresAt) return cached;
    if (pending) return pending;
    pending = readAccount().then(scope => {
      cached = scope; expiresAt = Date.now() + cacheMs; return scope;
    }).catch(error => {
      log('Codex account scope: ' + error.message);
      cached = { status: 'unavailable', accountKey: null, visibleThreadIds: new Set(), error: error.message };
      expiresAt = Date.now() + cacheMs;
      return cached;
    }).finally(() => { pending = null; });
    return pending;
  }
  async function deleteThread(threadId) {
    const scope = await read({ force: true });
    if (scope.status !== 'ok') throw new Error('Could not verify the current ChatGPT account. Delete is paused.');
    if (!scope.visibleThreadIds.has(threadId))
      throw new Error('This Codex conversation is not visible to the current ChatGPT account. Delete is paused.');
    const client = openClient();
    if (!client) throw new Error('Codex runtime is unavailable.');
    try {
      await client.ready;
      await client.request('thread/delete', { threadId }, 15000);
      cached = null; expiresAt = 0;
      return { threadId, deleted: true };
    } finally { await client.shutdown(); }
  }
  return { read, deleteThread, invalidate() { cached = null; expiresAt = 0; } };
}

module.exports = { createDesktopAccountScope };
