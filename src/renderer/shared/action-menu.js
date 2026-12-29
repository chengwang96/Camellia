'use strict';

window.CamelliaActionMenu = (() => {
  const bridge = window.camelliaContextMenu;
  const useCommandKey = bridge?.platform === 'darwin';
  let activeContextMenu;

  function open(anchor, actions, position, { finish, topLayer = false }) {
    const menu = document.createElement('div');
    const detailed = actions.some(action => action.multiline);
    menu.className = 'dsh-pop action-menu' + (detailed ? ' has-wide-rows' : '');
    menu.setAttribute('role', 'menu');
    menu.tabIndex = -1;
    for (const action of actions) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'pop-row' + (action.current ? ' current' : '')
        + (action.danger ? ' danger' : '') + (action.multiline ? ' multiline' : '')
        + (action.heading ? ' heading' : '');
      row.setAttribute('role', 'menuitem');
      row.classList.toggle('with-separator', Boolean(action.separatorBefore));
      row.disabled = Boolean(action.disabled);
      if (action.icon) {
        const mark = document.createElement('span');
        mark.className = 'pop-row-icon';
        mark.innerHTML = action.icon;
        row.append(mark);
      }
      const label = document.createElement('span');
      label.textContent = action.label;
      if (action.localize !== false) label.dataset.i18n = '';
      row.append(label);
      if (action.key) {
        const shortcut = document.createElement('kbd');
        shortcut.textContent = (useCommandKey ? '⌘' : 'Ctrl+') + action.key;
        shortcut.setAttribute('aria-hidden', 'true');
        row.setAttribute('aria-keyshortcuts', (useCommandKey ? 'Meta+' : 'Control+') + action.key);
        row.append(shortcut);
      }
      for (const [key, value] of Object.entries(action.dataset || {})) row.dataset[key] = String(value);
      if (action.title && action.title !== action.label) {
        row.title = action.title;
        if (action.localize !== false) row.dataset.i18nAttrs = 'title';
      }
      row.addEventListener('click', () => finish(action));
      menu.append(row);
    }
    menu.addEventListener('keydown', event => {
      menu.removeAttribute('data-pointer-open');
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const rows = [...menu.querySelectorAll('button:not(:disabled)')];
        if (!rows.length) return;
        const index = rows.indexOf(event.target);
        const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? rows.length - 1 : index - 1;
        rows[(next + rows.length) % rows.length].focus();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish();
      }
      if (!topLayer) return;
      if (event.key === 'Tab') finish();
      const primaryModifier = useCommandKey ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      if (!primaryModifier || event.altKey || event.shiftKey) return;
      const action = actions.find(item => item.key === event.key.toUpperCase());
      if (!action) return;
      event.preventDefault();
      if (!action.disabled) finish(action);
    });

    if (topLayer) {
      menu.classList.add('desktop-context-menu');
      if (!position.keyboard) menu.dataset.pointerOpen = '';
      menu.popover = 'manual';
      const modal = anchor?.closest('dialog:modal')
        || document.elementFromPoint(position.x, position.y)?.closest('dialog:modal');
      (modal || document.body).append(menu);
      menu.showPopover();
    } else document.body.append(menu);

    const width = menu.offsetWidth, height = menu.offsetHeight;
    const maxLeft = innerWidth - width - 8, maxTop = innerHeight - height - 8;
    const bounds = position ? null : anchor.getBoundingClientRect();
    let left = position?.x ?? bounds.left;
    let top = position?.y ?? bounds.bottom + 4;
    if (position && left > maxLeft) left -= width;
    if (position && top > maxTop) top -= height;
    menu.style.left = Math.max(8, Math.min(maxLeft, left)) + 'px';
    menu.style.top = Math.max(8, Math.min(maxTop, top)) + 'px';
    (menu.querySelector('button:not(:disabled)') || menu).focus({ preventScroll: true });
    return menu;
  }

  function dismissContextMenu(restoreFocus = false, index = null) {
    if (!activeContextMenu) return;
    const { id, anchor, menu } = activeContextMenu;
    activeContextMenu = null;
    menu.remove();
    // Chromium's edit commands use the focused editor and its selection.
    if (restoreFocus) anchor?.focus({ preventScroll: true });
    void bridge.finish(id, index).catch(() => {});
  }

  if (bridge) {
    bridge.onOpen(({ id, x, y, keyboard, items }) => {
      dismissContextMenu(true);
      document.dispatchEvent(new Event('camellia:context-menu-opening'));
      let anchor = document.activeElement;
      while (anchor?.shadowRoot?.activeElement) anchor = anchor.shadowRoot.activeElement;
      const actions = items.map((item, index) => ({ ...item, index, disabled: item.enabled === false, localize: false }));
      const menu = open(anchor, actions, { x, y, keyboard }, {
        topLayer: true,
        finish: action => dismissContextMenu(true, action?.index),
      });
      activeContextMenu = { id, anchor, menu };
    });
    const dismissOutside = event => {
      if (activeContextMenu && !event.composedPath().includes(activeContextMenu.menu)) dismissContextMenu();
    };
    for (const type of ['pointerdown', 'focusin', 'scroll']) document.addEventListener(type, dismissOutside, true);
    window.addEventListener('blur', () => dismissContextMenu(true));
    window.addEventListener('resize', () => dismissContextMenu(true));
  }

  document.addEventListener('pointermove', event => {
    if (document.documentElement.dataset.advancedAnimations === 'off') return;
    const menu = event.composedPath()[0].closest?.('.dsh-pop');
    if (!menu) return;
    const bounds = menu.getBoundingClientRect();
    menu.style.setProperty('--glass-pointer-x', (event.clientX - bounds.left) + 'px');
    menu.style.setProperty('--glass-pointer-y', (event.clientY - bounds.top) + 'px');
  }, { passive: true });
  document.addEventListener('pointerout', event => {
    const menu = event.composedPath()[0].closest?.('.dsh-pop');
    if (!menu || menu.contains(event.relatedTarget)) return;
    menu.style.removeProperty('--glass-pointer-x');
    menu.style.removeProperty('--glass-pointer-y');
  }, { passive: true });

  return { open, dismissContextMenu };
})();
