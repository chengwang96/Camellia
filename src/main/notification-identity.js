'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const WINDOWS_APP_ID = 'com.dsh.desktop';
const WINDOWS_DEV_APP_ID = 'com.dsh.desktop.dev';
const REGISTRY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$key = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $env:CAMELLIA_NOTIFICATION_APP_ID",
  'New-Item -Path $key -Force | Out-Null',
  'New-ItemProperty -LiteralPath $key -Name DisplayName -Value $env:CAMELLIA_NOTIFICATION_DISPLAY_NAME -PropertyType String -Force | Out-Null',
  'New-ItemProperty -LiteralPath $key -Name IconUri -Value $env:CAMELLIA_NOTIFICATION_ICON_URI -PropertyType ExpandString -Force | Out-Null',
].join('; ');

function registerWindowsNotificationIdentity({ appId = WINDOWS_APP_ID, displayName, iconPath, platform = process.platform,
  execFile = execFileSync, env = process.env } = {}) {
  if (platform !== 'win32') return false;
  if (!appId || !displayName || !iconPath) throw new Error('Notification application id, display name and icon are required');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', REGISTRY_SCRIPT], {
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...env,
      CAMELLIA_NOTIFICATION_APP_ID: appId,
      CAMELLIA_NOTIFICATION_DISPLAY_NAME: displayName,
      CAMELLIA_NOTIFICATION_ICON_URI: pathToFileURL(path.resolve(iconPath)).href,
    },
  });
  return true;
}

module.exports = { WINDOWS_APP_ID, WINDOWS_DEV_APP_ID, registerWindowsNotificationIdentity };
