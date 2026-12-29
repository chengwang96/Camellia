'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DiscussionProduction } = require('../src/engines/discussions/production');
const { REFRESH_MARGIN_MS } = require('../src/engines/discussions/antigravity-member-auth');
const { removeTree } = require('./test-fs.cjs');

function fixture(t, lifetime) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-token-refresh-'));
  const tokenFile = path.join(root, 'account', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const write = seconds => fs.writeFileSync(tokenFile, JSON.stringify({ auth_method: 'consumer',
    token: { access_token: 'fixture-' + seconds, token_type: 'Bearer', expiry: new Date(Date.now() + seconds * 1000).toISOString() } }));
  write(lifetime);
  let refreshes = 0;
  const production = Object.create(DiscussionProduction.prototype);
  Object.assign(production, { root, refreshes: new Map(), antigravity: {
    accountProfileFor: () => ({ tokenFile }),
    refreshAccount: async () => { refreshes++; await new Promise(resolve => setTimeout(resolve, 25)); write(3599); },
  } });
  t.after(() => removeTree(root));
  return { production, refreshes: () => refreshes, write, tokenFile };
}

test('concurrent members sharing an account perform one refresh inside the 360-second margin', async t => {
  const h = fixture(t, 300);
  const tokens = await Promise.all(Array.from({ length: 4 }, () => h.production.ensureAccountToken('default')));
  assert.equal(h.refreshes(), 1);
  assert.ok(tokens.every(value => value.token.access_token === 'fixture-3599'));
});

test('a token above the refresh margin is reused without contacting the account', async t => {
  const h = fixture(t, REFRESH_MARGIN_MS / 1000 + 60);
  const token = await h.production.ensureAccountToken('default');
  assert.equal(h.refreshes(), 0);
  assert.ok(token.token.access_token.startsWith('fixture-'));
});

test('a refresh that leaves the account near expiry is reported instead of handed to a member', async t => {
  const h = fixture(t, 300);
  h.production.antigravity.refreshAccount = async () => { h.write(120); };
  await assert.rejects(h.production.ensureAccountToken('default'), /could not be refreshed/);
});
