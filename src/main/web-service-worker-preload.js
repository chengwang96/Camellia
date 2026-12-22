'use strict';

// Provider service workers can update their unread count while no page is
// visible. Electron routes Navigator.setAppBadge from a worker to the host
// app's icon, so this preload makes the same two calls inert there.
const { contextBridge } = require('electron');

function silenceWorkerAppBadge() {
  const prototype = Reflect.getPrototypeOf(navigator);
  if (!prototype) return;
  for (const name of ['setAppBadge', 'clearAppBadge']) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
    if (!descriptor || typeof descriptor.value !== 'function') continue;
    Object.defineProperty(prototype, name, {
      ...descriptor,
      value: function appBadgeIsUnavailable() { return Promise.resolve(); },
    });
  }
}

try {
  contextBridge.executeInMainWorld({ func: silenceWorkerAppBadge });
} catch {
  // Leave the worker unchanged rather than failing its startup.
}
