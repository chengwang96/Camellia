'use strict';

window.CamelliaPanelMotion = (() => {
  const closeTimers = new WeakMap();
  const closeDelay = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 220;

  function clearCloseTimer(panel) {
    const timer = closeTimers.get(panel);
    if (timer) clearTimeout(timer);
    closeTimers.delete(panel);
  }

  function open(panel) {
    clearCloseTimer(panel);
    const reopening = panel.hidden || panel.classList.contains('is-closing') || !panel.classList.contains('is-open');
    panel.hidden = false;
    panel.classList.remove('is-closing');
    if (!reopening) return;
    panel.classList.remove('is-open');
    void panel.offsetWidth;
    if (!panel.hidden && !panel.classList.contains('is-closing')) panel.classList.add('is-open');
  }

  function close(panel) {
    clearCloseTimer(panel);
    if (panel.hidden) {
      panel.classList.remove('is-open', 'is-closing');
      return;
    }
    panel.classList.remove('is-open');
    panel.classList.add('is-closing');
    const delay = closeDelay();
    if (!delay) {
      panel.hidden = true;
      panel.classList.remove('is-closing');
      return;
    }
    closeTimers.set(panel, setTimeout(() => {
      panel.hidden = true;
      panel.classList.remove('is-closing');
      closeTimers.delete(panel);
    }, delay));
  }

  function isOpen(panel) {
    return !panel.hidden && !panel.classList.contains('is-closing');
  }

  function create({ name, panel, toggle, closeButton, onOpen = () => {}, onClose = () => {}, onToggle = null }) {
    const main = panel.closest('.main');
    const className = 'has-' + name + '-panel';
    const panelIsOpen = () => isOpen(panel);
    function setOpen(next) {
      main?.classList.toggle(className, next);
      if (next) open(panel); else close(panel);
      toggle.setAttribute('aria-expanded', String(next));
      panel.setAttribute('aria-hidden', String(!next));
      panel.inert = !next;
      if (next) {
        window.dispatchEvent(new CustomEvent('camellia:panel-open', { detail: { name } }));
        onOpen();
      } else onClose();
    }
    toggle.onclick = () => onToggle ? onToggle() : setOpen(!panelIsOpen());
    if (closeButton) closeButton.onclick = () => { setOpen(false); toggle.focus(); };
    panel.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      toggle.focus();
    });
    window.addEventListener('camellia:panel-open', event => {
      if (event.detail?.name !== name && panelIsOpen()) setOpen(false);
    });
    return { setOpen, isOpen: panelIsOpen };
  }

  return { open, close, isOpen, create };
})();
