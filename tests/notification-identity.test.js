'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const manifest = require('../package.json');
const { WINDOWS_APP_ID, WINDOWS_DEV_APP_ID, registerWindowsNotificationIdentity } = require('../src/main/notification-identity');

test('Windows notification identity stays aligned with the packaged application', () => {
  assert.equal(WINDOWS_APP_ID, manifest.build.appId);
  assert.equal(WINDOWS_DEV_APP_ID, WINDOWS_APP_ID + '.dev');
  assert.equal(manifest.build.productName, 'Camellia');
});

test('Windows notification identity registers the Camellia name and icon under HKCU', () => {
  const calls = [];
  const iconPath = path.join(process.cwd(), 'assets', 'icon.ico');
  const registered = registerWindowsNotificationIdentity({
    displayName: 'Camellia',
    iconPath,
    appId: WINDOWS_DEV_APP_ID,
    platform: 'win32',
    env: { PATH: 'test-path', RETAINED: 'yes' },
    execFile: (file, args, options) => calls.push({ file, args, options }),
  });

  assert.equal(registered, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.equal(calls[0].args.length, 4);
  assert.deepEqual(calls[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.match(calls[0].args[3], /HKCU:\\Software\\Classes\\AppUserModelId/);
  assert.match(calls[0].args[3], /DisplayName/);
  assert.match(calls[0].args[3], /IconUri/);
  assert.equal(calls[0].options.stdio, 'ignore');
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.env.PATH, 'test-path');
  assert.equal(calls[0].options.env.RETAINED, 'yes');
  assert.equal(calls[0].options.env.CAMELLIA_NOTIFICATION_APP_ID, WINDOWS_DEV_APP_ID);
  assert.equal(calls[0].options.env.CAMELLIA_NOTIFICATION_DISPLAY_NAME, 'Camellia');
  assert.equal(calls[0].options.env.CAMELLIA_NOTIFICATION_ICON_URI, pathToFileURL(iconPath).href);
});

test('Windows notification identity is a no-op on other platforms', () => {
  let called = false;
  assert.equal(registerWindowsNotificationIdentity({
    displayName: 'Camellia',
    iconPath: 'icon.ico',
    platform: 'darwin',
    execFile: () => { called = true; },
  }), false);
  assert.equal(called, false);
});

test('Windows notification identity requires a display name and icon', () => {
  assert.throws(() => registerWindowsNotificationIdentity({ iconPath: 'icon.ico', platform: 'win32' }),
    /application id, display name and icon/);
  assert.throws(() => registerWindowsNotificationIdentity({ displayName: 'Camellia', platform: 'win32' }),
    /application id, display name and icon/);
});
