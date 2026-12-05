'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDesktopContextMenu } = require('../src/main/desktop-context-menu');

function fixture() {
  const url = 'file:///app/chat/workbench.html';
  const contents = new EventEmitter();
  const popups = [], sent = [], actions = [];
  Object.assign(contents, {
    mainFrame: { url: url + '?harness=codex' },
    getZoomFactor: () => 1.25,
    send: (channel, payload) => sent.push({ channel, payload }),
    paste: () => actions.push('paste'),
  });
  let finish;
  const contextMenuFor = createDesktopContextMenu({
    ipcMain: { handle(channel, handler) {
      assert.equal(channel, 'camellia:context-menu-finish');
      finish = handler;
    } },
    Menu: { buildFromTemplate: items => ({ popup: options => popups.push({ items, ...options }) }) },
    pages: new Set([url]),
  });
  const showMenu = contextMenuFor(contents);
  const params = { x: 250, y: 125, frame: contents.mainFrame };
  return {
    contents, popups, sent, actions, params, showMenu,
    finish: (id, index, event = { sender: contents, senderFrame: contents.mainFrame }) => finish(event, id, index),
  };
}

test('renders only action metadata at the clicked point in CSS pixels', () => {
  const { params, showMenu, sent, popups, finish, actions } = fixture();
  showMenu(params, [
    { label: '剪切', role: 'cut', enabled: false },
    { label: '粘贴', role: 'paste', enabled: true },
    { label: '复制链接', click: () => actions.push('copy link') },
  ]);
  const [{ channel, payload }] = sent;
  assert.equal(channel, 'camellia:context-menu');
  assert.deepEqual(payload, { id: payload.id, x: 200, y: 100, keyboard: false, items: [
    { label: '剪切', enabled: false, key: 'X' },
    { label: '粘贴', enabled: true, key: 'V' },
    { label: '复制链接', enabled: undefined, key: undefined },
  ] });
  assert.equal(popups.length, 0);
  finish(payload.id, 1);
  finish(payload.id, 2);
  assert.deepEqual(actions, ['paste']);
});

test('disabled, stale, dismissed, foreign-frame and navigated menus cannot execute actions', () => {
  const { contents, params, showMenu, sent, finish, actions } = fixture();
  function open(disabled = false) {
    showMenu(params, [{ label: 'Copy link', enabled: !disabled, click: () => actions.push('copy link') }]);
    return sent.at(-1).payload.id;
  }
  finish(open(true), 0);
  const oldId = open();
  const id = open();
  finish(oldId, 0);
  finish(id, 0, { sender: contents, senderFrame: { url: params.frame.url } });
  finish(id, 0, { sender: {}, senderFrame: params.frame });
  assert.deepEqual(actions, []);
  finish(id, 0);
  const dismissed = open();
  finish(dismissed, null);
  finish(dismissed, 0);
  const navigated = open();
  contents.emit('did-start-navigation', { isMainFrame: true });
  finish(navigated, 0);
  assert.deepEqual(actions, ['copy link']);
});

test('embedded frames and pages outside the workbench use the native fallback', () => {
  const { contents, params, showMenu, sent, popups } = fixture();
  const items = [{ role: 'copy', label: 'Copy' }];
  const child = { url: params.frame.url };
  showMenu({ ...params, frame: child }, items);
  contents.mainFrame.url = 'https://example.test';
  showMenu(params, items);
  assert.deepEqual(popups, [{ items, frame: child }, { items, frame: contents.mainFrame }]);
  assert.equal(sent.length, 0);
});
