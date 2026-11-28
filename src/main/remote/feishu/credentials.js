'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('../../../shared/json-store');

const APP_ID = /^cli_[A-Za-z0-9_-]{8,80}$/;
const SECRET = /^[A-Za-z0-9_-]{16,256}$/;

function secureStorage(storage) {
  if (!storage?.isEncryptionAvailable?.()
      || storage.getSelectedStorageBackend?.() === 'basic_text') {
    throw new Error('Secure credential storage is unavailable on this computer');
  }
}

function normalize(value = {}) {
  const appId = String(value.appId || '').trim();
  const appSecret = String(value.appSecret || '').trim();
  if (!APP_ID.test(appId)) throw new Error('Enter a valid Feishu App ID');
  if (!SECRET.test(appSecret)) throw new Error('Enter a valid Feishu App Secret');
  return { appId, appSecret };
}

// The renderer may read the App ID and the saved/unsaved state, but never the
// secret. Decryption is kept next to the encrypted write so both use the same
// versioned format and fail closed on malformed data.
class FeishuCredentials {
  constructor({ file, safeStorage, now = Date.now }) {
    Object.assign(this, { file, safeStorage, now });
    this.revision = 0;
  }

  read() {
    const value = readJson(this.file, null);
    if (!value) return null;
    if (value.version !== 1 || typeof value.encrypted !== 'string'
        || typeof value.appId !== 'string' || !APP_ID.test(value.appId)) {
      throw new Error('Saved Feishu credentials are invalid; remove and add them again');
    }
    secureStorage(this.safeStorage);
    try {
      const decoded = JSON.parse(this.safeStorage.decryptString(Buffer.from(value.encrypted, 'base64')));
      if (!decoded || decoded.appId !== value.appId) throw new Error('Credential mismatch');
      return { appId: value.appId, appSecret: normalize(decoded).appSecret, savedAt: Number(value.savedAt) || null };
    } catch {
      throw new Error('Cannot unlock saved Feishu credentials; remove and add them again');
    }
  }

  save(value) {
    const credentials = normalize(value);
    secureStorage(this.safeStorage);
    const encrypted = this.safeStorage.encryptString(JSON.stringify(credentials)).toString('base64');
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeJson(this.file, { version: 1, appId: credentials.appId, encrypted, savedAt: this.now() });
    this.revision++;
    return { appId: credentials.appId, savedAt: this.now() };
  }

  remove() {
    fs.rmSync(this.file, { force: true });
    this.revision++;
  }

  status() {
    try {
      const credentials = this.read();
      return credentials ? { configured: true, appId: credentials.appId, savedAt: credentials.savedAt, error: '' }
        : { configured: false, appId: '', savedAt: null, error: '' };
    } catch (error) {
      return { configured: true, appId: '', savedAt: null, error: error.message };
    }
  }
}

module.exports = { FeishuCredentials, APP_ID, SECRET, normalize };
