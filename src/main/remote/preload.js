'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('camelliaContextMenu', {
  platform: process.platform,
  onOpen: callback => { ipcRenderer.on('camellia:context-menu', (_event, menu) => callback(menu)); },
  finish: (id, index) => ipcRenderer.invoke('camellia:context-menu-finish', id, index),
});

contextBridge.exposeInMainWorld('camelliaWindowChrome', {
  getState: () => ipcRenderer.invoke('camellia:window-chrome-state'),
  openMenu: payload => ipcRenderer.invoke('camellia:window-chrome-menu', payload),
  setDimmed: value => ipcRenderer.invoke('camellia:window-chrome-dimmed', value),
  onState: callback => { ipcRenderer.on('camellia:window-chrome', (_event, state) => callback(state)); },
  onFocus: callback => { ipcRenderer.on('camellia:window-chrome-focus', () => callback()); },
});

contextBridge.exposeInMainWorld('camelliaRemote', {
  control: (action, payload) => ipcRenderer.invoke('dsh:remote-control', { action, payload }),
});
