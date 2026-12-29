'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// The account credential is a bearer secret shared across the CLI. A member may
// read a short-lived copy, but never the refresh credential and never the
// account's own file. The handoff file is deleted after native preparation.
const REFRESH_MARGIN_MS = 360000;
const TOKEN_FIELDS = ['auth_method', 'id_token_email'];
const TOKEN_INNER_FIELDS = ['access_token', 'token_type', 'expiry'];

function readAccountToken(file) {
  let value;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The Google account credential is not a regular file');
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Google sign-in has expired or is invalid. Sign in again in Settings.');
    if (/^The Google account credential/.test(error.message)) throw error;
    throw new Error('The Google account credential is unreadable. Sign in again in Settings.');
  }
  const token = value?.token;
  if (!value || typeof value !== 'object' || !token || typeof token !== 'object'
    || typeof token.access_token !== 'string' || !token.access_token
    || typeof token.expiry !== 'string' || !Number.isFinite(Date.parse(token.expiry))) {
    throw new Error('The Google account credential has no usable access token. Sign in again in Settings.');
  }
  return {
    auth_method: value.auth_method,
    id_token_email: value.id_token_email,
    token: {
      access_token: token.access_token,
      token_type: token.token_type,
      expiry: token.expiry,
    },
  };
}

function tokenSnapshot(value) {
  const token = value?.token;
  if (!token || typeof token.access_token !== 'string'
    || typeof token.expiry !== 'string' || !Number.isFinite(Date.parse(token.expiry))) return null;
  return { access_token: token.access_token, expiry: Date.parse(token.expiry), token_type: token.token_type };
}

function credentialEnvelope(snapshot) {
  const value = tokenSnapshot(snapshot);
  if (!value) throw new Error('The Google account returned no usable access token');
  const output = { auth_method: snapshot.auth_method, id_token_email: snapshot.id_token_email,
    token: { access_token: value.access_token, token_type: value.token_type,
      expiry: new Date(value.expiry).toISOString() } };
  for (const key of TOKEN_FIELDS) {
    if (output[key] === undefined) delete output[key];
    else if (typeof output[key] !== 'string') throw new Error('The Google account returned an invalid credential field');
  }
  for (const key of TOKEN_INNER_FIELDS) {
    if (output.token[key] === undefined) delete output.token[key];
    else if (typeof output.token[key] !== 'string') throw new Error('The Google account returned an invalid token field');
  }
  return output;
}

function writeCredential(file, value) {
  const envelope = credentialEnvelope(value);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, '.camellia-handoff-' + randomUUID());
  try {
    fs.writeFileSync(temp, JSON.stringify(envelope), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
  } finally { fs.rmSync(temp, { force: true }); }
  return file;
}

function removeCredential(file) {
  fs.rmSync(file, { force: true });
  if (fs.existsSync(file)) throw new Error('The member credential was not released');
}

function credentialLifetime(value, now = Date.now()) {
  const token = tokenSnapshot(value);
  return token ? token.expiry - now : -Infinity;
}

module.exports = { REFRESH_MARGIN_MS, readAccountToken, tokenSnapshot, credentialEnvelope, writeCredential, removeCredential, credentialLifetime };
