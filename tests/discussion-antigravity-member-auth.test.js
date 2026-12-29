'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { memberProfile } = require('../src/engines/antigravity/profiles');
const { readAccountToken, writeCredential, removeCredential, credentialLifetime, REFRESH_MARGIN_MS } = require('../src/engines/discussions/antigravity-member-auth');
const { removeTree } = require('./test-fs.cjs');

test('member profile paths never escape the discussion root and never reuse account storage', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-member-profile-'));
  t.after(() => removeTree(root));
  const runtimeId = randomUUID(), member = memberProfile({ root, runtimeId });
  assert.equal(member.settingsShared, false);
  assert.equal(member.member, true);
  assert.equal(member.home, path.join(root, 'native-antigravity', runtimeId));
  assert.equal(member.geminiRoot, path.join(member.home, 'profile', '.gemini'));
  assert.equal(member.settingsFile, path.join(member.geminiRoot, 'antigravity-cli', 'settings.json'));
  assert.equal(member.tokenFile, path.join(member.geminiRoot, 'antigravity-cli', 'antigravity-oauth-token'));
  assert.throws(() => memberProfile({ root, runtimeId: '../outside' }), /runtime id/);
  assert.throws(() => memberProfile({ root, runtimeId: randomUUID().replaceAll('-', '') }), /runtime id/);
});

test('a handoff credential contains only allowlisted fields, uses the real expiry, and is removable', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-member-auth-'));
  t.after(() => removeTree(root));
  const account = path.join(root, 'account', 'antigravity-oauth-token');
  const member = path.join(root, 'member', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(account), { recursive: true });
  const expiry = new Date(Date.now() + 7200000).toISOString();
  fs.writeFileSync(account, JSON.stringify({ auth_method: 'oauth', id_token_email: 'fixture@example.invalid',
    token: { access_token: 'fixture-access', refresh_token: 'must-not-copy', token_type: 'Bearer', expiry },
    extra: { secret: 'must-not-copy' } }));
  const source = readAccountToken(account);
  assert.equal(credentialLifetime(source) > REFRESH_MARGIN_MS, true);
  writeCredential(member, source);
  const stored = JSON.parse(fs.readFileSync(member, 'utf8'));
  assert.deepEqual(stored, { auth_method: 'oauth', id_token_email: 'fixture@example.invalid',
    token: { access_token: 'fixture-access', token_type: 'Bearer', expiry } });
  assert.equal(JSON.stringify(stored).includes('must-not-copy'), false);
  removeCredential(member);
  assert.equal(fs.existsSync(member), false);
});

test('dispatch cleanup removes the member token after native preparation and stays idempotent', async t => {
  const { DiscussionProduction } = require('../src/engines/discussions/production');
  const production = Object.create(DiscussionProduction.prototype);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-before-dispatch-'));
  t.after(() => removeTree(root));
  const member = memberProfile({ root, runtimeId: randomUUID() });
  fs.mkdirSync(path.dirname(member.tokenFile), { recursive: true });
  fs.writeFileSync(member.tokenFile, '{"token":{"access_token":"fixture"}}');
  const identity = { runtimeId: member.id, deliveryId: randomUUID() };
  production.activities = new Map([[identity.deliveryId, { home: member.home, credential: member.tokenFile, accountProfile: member }]]);
  await production.beforeDispatch({ identity });
  assert.equal(fs.existsSync(member.tokenFile), false);
  assert.equal(production.activities.get(identity.deliveryId).credential, null);
  await assert.doesNotReject(production.beforeDispatch({ identity }));
  assert.equal(fs.existsSync(member.tokenFile), false);
  assert.equal(production.activities.get(identity.deliveryId).accountProfile.tokenFile, member.tokenFile);
  fs.writeFileSync(member.tokenFile, '{"token":{"access_token":"fixture"}}');
  await production.beforeDispatch({ identity });
  assert.equal(fs.existsSync(member.tokenFile), false, 'Cleanup must remove a token recreated after native preparation');
});

test('a credential whose expiry is not a parseable timestamp is rejected', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-member-auth-invalid-'));
  t.after(() => removeTree(root));
  const file = path.join(root, 'antigravity-oauth-token');
  fs.writeFileSync(file, JSON.stringify({ auth_method: 'oauth', token: { access_token: 'fixture', expiry: 'soon' } }));
  assert.throws(() => readAccountToken(file), /no usable access token/);
});

test('a token file that is missing or a symlink is rejected before any member launch', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discussion-member-auth-link-'));
  t.after(() => removeTree(root));
  const target = path.join(root, 'fixture-token');
  fs.writeFileSync(target, JSON.stringify({ auth_method: 'oauth', token: { access_token: 'fixture', expiry: new Date(Date.now() + 3600000).toISOString() } }));
  const link = path.join(root, 'antigravity-oauth-token');
  try {
    fs.symlinkSync(target, link);
    assert.throws(() => readAccountToken(link), /not a regular file/);
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }
  assert.throws(() => readAccountToken(path.join(root, 'missing')), /expired or is invalid/);
});
