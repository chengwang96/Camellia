'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pins = JSON.parse(fs.readFileSync(path.join(__dirname, '../integrations/computer-use/pins.json'), 'utf8'));
const source = fs.readFileSync(path.join(__dirname, '../src/engines/computer-use.js'), 'utf8');

test('the runtime pin matches the host installer and is reproducible', () => {
  assert.equal(pins.schema, 1);
  assert.equal(pins.chromeDevToolsMcp.version, '1.16.0');
  assert.match(pins.chromeDevToolsMcp.gitCommit, /^[0-9a-f]{40}$/);
  assert.match(pins.chromeDevToolsMcp.npmIntegrity, /^sha512-/);
  assert.equal(pins.cuaDriver.version, '0.73.7');
  assert.match(pins.cuaDriver.gitCommit, /^[0-9a-f]{40}$/);
  assert.equal(pins.cuaDriver.windowsX64Asset, 'cua-driver-rs-0.73.7-windows-x86_64.zip');
  assert.match(pins.cuaDriver.windowsX64Sha256, /^[0-9a-f]{64}$/);
  assert.equal(pins.cuaDriver.macosUniversalAsset, 'cua-driver-rs-0.73.7-darwin-universal.tar.gz');
  assert.match(pins.cuaDriver.macosUniversalSha256, /^[0-9a-f]{64}$/);
  assert.match(source, new RegExp("CHROME_DEVTOOLS_MCP_VERSION = '" + pins.chromeDevToolsMcp.version + "'"));
  assert.match(source, new RegExp("CUA_DRIVER_VERSION = '" + pins.cuaDriver.version + "'"));
  assert.ok(source.includes("CUA_DRIVER_ZIP_NAME = 'cua-driver-rs-' + CUA_DRIVER_VERSION + '-windows-x86_64.zip'"));
  assert.match(source, new RegExp("CUA_DRIVER_ZIP_SHA256 = '" + pins.cuaDriver.windowsX64Sha256 + "'"));
  assert.ok(source.includes("CUA_DRIVER_MAC_TARBALL_NAME = 'cua-driver-rs-' + CUA_DRIVER_VERSION + '-darwin-universal.tar.gz'"));
  assert.match(source, new RegExp("CUA_DRIVER_MAC_TARBALL_SHA256 = '" + pins.cuaDriver.macosUniversalSha256 + "'"));
});

test('the documented upstream licenses are compatible with redistribution', () => {
  assert.equal(pins.chromeDevToolsMcp.license, 'Apache-2.0');
  assert.equal(pins.cuaDriver.license, 'MIT');
});

test('the verified pin manifest is included in packaged files', () => {
  const pkg = require('../package.json');
  assert.ok(pkg.build.files.includes('integrations/computer-use/**/*'));
});
