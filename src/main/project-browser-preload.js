'use strict';

const { ipcRenderer } = require('electron');

let active = null;

function text(value, max = 500) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function cssPath(element) {
  const parts = [];
  let current = element;
  while (current && current !== document.documentElement && parts.length < 8) {
    let part = current.tagName.toLowerCase();
    if (current.id) {
      part += '#' + CSS.escape(current.id);
      parts.unshift(part);
      break;
    }
    const parent = current.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter(node => node.tagName === current.tagName);
      if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
    }
    parts.unshift(part);
    current = parent;
  }
  return parts.join(' > ');
}

function rectValue(rect) {
  return {
    x: Math.round(rect.x * 100) / 100,
    y: Math.round(rect.y * 100) / 100,
    width: Math.round(rect.width * 100) / 100,
    height: Math.round(rect.height * 100) / 100,
  };
}

function viewport() {
  return {
    width: innerWidth,
    height: innerHeight,
    dpr: devicePixelRatio || 1,
    scrollX,
    scrollY,
  };
}

function selectionForElement(element) {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  const before = {};
  for (const key of ['color', 'backgroundColor', 'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'display', 'position', 'whiteSpace', 'margin', 'padding', 'border', 'borderRadius']) {
    before[key] = style[key];
  }
  const role = text(element.getAttribute('role') || ({ A: 'link', INPUT: 'textbox', TEXTAREA: 'textbox', SELECT: 'combobox', BUTTON: 'button' }[element.tagName] || element.tagName.toLowerCase()), 100);
  const name = text(element.getAttribute('aria-label') || element.innerText || element.value || element.getAttribute('alt') || element.getAttribute('placeholder'));
  return {
    type: 'element',
    url: location.href,
    rect: rectValue(rect),
    viewport: viewport(),
    locator: {
      testId: element.getAttribute('data-testid') || '',
      role,
      name,
      cssPath: cssPath(element),
      text: text(element.innerText || element.value),
      tag: element.tagName.toLowerCase(),
    },
    style: { before, after: {} },
  };
}

function selectionForRegion(rect) {
  return {
    type: 'region',
    url: location.href,
    rect: rectValue(rect),
    viewport: viewport(),
    locator: {},
    style: { before: {}, after: {} },
  };
}

function stop() {
  if (!active) return;
  active.host.remove();
  for (const [name, handler] of active.listeners) document.removeEventListener(name, handler, true);
  active = null;
}

function start(type) {
  stop();
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; }
    .surface { position: absolute; inset: 0; pointer-events: auto; cursor: crosshair; background: #4d6bfe08; }
    .highlight { position: fixed; display: none; pointer-events: none; border: 2px solid #4d6bfe; background: #4d6bfe18; box-shadow: 0 0 0 1px #ffffffaa inset; }
    .region { position: fixed; display: none; pointer-events: none; border: 2px dashed #4d6bfe; background: #4d6bfe14; }
  `);
  shadow.adoptedStyleSheets = [sheet];
  const surface = document.createElement('div'); surface.className = 'surface';
  const highlight = document.createElement('div'); highlight.className = 'highlight';
  const region = document.createElement('div'); region.className = 'region';
  shadow.append(surface, highlight, region);
  const paint = (node, rect) => {
    Object.assign(node.style, {
      display: 'block',
      left: rect.x + 'px', top: rect.y + 'px', width: rect.width + 'px', height: rect.height + 'px',
    });
  };
  let startPoint = null;
  const pageElementAt = (x, y) => {
    const previous = surface.style.display;
    surface.style.display = 'none';
    const element = document.elementFromPoint(x, y);
    surface.style.display = previous;
    return element;
  };
  const send = selection => {
    ipcRenderer.send('dsh:project-annotation-select', selection);
    stop();
  };
  const cancel = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); event.stopImmediatePropagation();
    ipcRenderer.send('dsh:project-annotation-select', null);
    stop();
  };
  const move = event => {
    if (type === 'region' && startPoint) {
      const rect = {
        x: Math.min(startPoint.x, event.clientX), y: Math.min(startPoint.y, event.clientY),
        width: Math.abs(event.clientX - startPoint.x), height: Math.abs(event.clientY - startPoint.y),
      };
      paint(region, rect);
      return;
    }
    if (type !== 'element') return;
    const element = pageElementAt(event.clientX, event.clientY);
    if (!element || element === document.documentElement || element === document.body) {
      highlight.style.display = 'none';
      return;
    }
    paint(highlight, element.getBoundingClientRect());
  };
  const down = event => {
    if (event.button !== 0) return;
    event.preventDefault(); event.stopImmediatePropagation();
    startPoint = { x: event.clientX, y: event.clientY };
    if (type === 'region') paint(region, { x: startPoint.x, y: startPoint.y, width: 0, height: 0 });
  };
  const up = event => {
    if (!startPoint) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const origin = startPoint;
    startPoint = null;
    if (type === 'region') {
      const rect = {
        x: Math.min(origin.x, event.clientX), y: Math.min(origin.y, event.clientY),
        width: Math.abs(event.clientX - origin.x), height: Math.abs(event.clientY - origin.y),
      };
      if (rect.width >= 4 && rect.height >= 4) send(selectionForRegion(rect));
      return;
    }
    const element = pageElementAt(event.clientX, event.clientY);
    if (element && element !== document.documentElement && element !== document.body) send(selectionForElement(element));
  };
  const prevent = event => { event.preventDefault(); event.stopImmediatePropagation(); };
  const listeners = [['pointermove', move], ['pointerdown', down], ['pointerup', up], ['click', prevent], ['keydown', cancel]];
  for (const [name, handler] of listeners) document.addEventListener(name, handler, true);
  active = { host, surface, listeners };
  (document.documentElement || document).appendChild(host);
}

ipcRenderer.on('dsh:project-annotation-mode', (_event, payload) => {
  if (payload?.enabled) start(payload.type === 'region' ? 'region' : 'element');
  else stop();
});

window.addEventListener('pagehide', stop);
