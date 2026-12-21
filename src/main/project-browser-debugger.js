'use strict';

const { randomUUID } = require('node:crypto');

const MAX_ELEMENTS = 2000;
const ACTION_TIMEOUT_MS = 30000;

function cleanText(value, max = 1000) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, max);
}

function urlOrigin(value) {
  try {
    const url = new URL(String(value || ''));
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch { return ''; }
}

function siteKey(value) {
  try {
    const url = new URL(String(value || ''));
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    return url.hostname + (url.port ? ':' + url.port : '');
  } catch { return ''; }
}

function normalizeProjectUrl(value) {
  let url;
  try { url = new URL(String(value || '')); } catch { throw new Error('Enter a valid HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Project previews require an HTTP(S) URL without credentials');
  return url.href;
}

function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

function scriptSource(functionBody) {
  return `(() => { ${functionBody} })()`;
}

class ProjectPageDriver {
  constructor({ contents, pageId, onEvent = () => {}, timeoutMs = ACTION_TIMEOUT_MS }) {
    this.contents = contents;
    this.pageId = pageId;
    this.onEvent = onEvent;
    this.timeoutMs = timeoutMs;
    this.debugger = contents.debugger;
    this.attached = false;
    this.closed = false;
    this.pending = new Map();
    this.nodes = new Map();
    this.nextUid = 1;
    this.documentVersion = 0;
    this.onDetach = (_event, reason) => {
      this.attached = false;
      this.failPending(new Error('Project browser debugger detached: ' + reason));
    };
  }

  async attach() {
    if (this.closed) throw new Error('Project browser driver is closed');
    if (this.attached) return this;
    try {
      this.debugger.attach('1.3');
    } catch (error) {
      if (!/already attached/i.test(error.message)) throw error;
    }
    this.attached = true;
    this.debugger.on('detach', this.onDetach);
    await Promise.all([
      this.send('Page.enable'),
      this.send('DOM.enable'),
      this.send('Accessibility.enable'),
      this.send('Runtime.enable'),
    ]);
    return this;
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed || !this.attached) return Promise.reject(new Error('Project browser debugger is not attached'));
    const requestId = method + ':' + randomUUID();
    const request = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error('Project browser command timed out: ' + method));
      }, timeoutMs);
      this.pending.set(requestId, { timer, reject });
      this.debugger.sendCommand(method, params).then(resolve, reject);
    });
    return request.then(result => {
      const pending = this.pending.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
      }
      return result;
    }, error => {
      const pending = this.pending.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
      }
      throw error;
    });
  }

  async evaluate(functionBody, { userGesture = false } = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression: scriptSource(functionBody),
      returnByValue: true,
      awaitPromise: true,
      userGesture,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Page evaluation failed';
      throw new Error(cleanText(detail, 600));
    }
    return result.result?.value;
  }

  async documentInfo() {
    const value = await this.evaluate(`
      return {
        url: location.href,
        title: document.title,
        width: innerWidth,
        height: innerHeight,
        dpr: devicePixelRatio || 1,
        scrollX: scrollX,
        scrollY: scrollY
      };
    `);
    return value || { url: this.contents.getURL(), title: this.contents.getTitle(), width: 0, height: 0, dpr: 1 };
  }

  async observe({ query = '', maxElements = 500 } = {}) {
    await this.attach();
    const info = await this.documentInfo();
    const limit = Math.min(MAX_ELEMENTS, Math.max(1, Number(maxElements) || 500));
    const needle = cleanText(query, 500).toLowerCase();
    const rows = await this.evaluate(`
      const limit = ${limit};
      const needle = ${JSON.stringify(needle)};
      const interesting = 'a,button,input,textarea,select,option,[role],[tabindex],h1,h2,h3,h4,label,summary,img,video,audio,canvas,form';
      const nodes = Array.from(document.querySelectorAll(interesting));
      const result = [];
      const clean = value => String(value || '').replace(/\\s+/g, ' ').trim();
      const visible = element => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0
          && rect.width > 0 && rect.height > 0;
      };
      for (const element of nodes) {
        if (result.length >= limit || !visible(element)) continue;
        const sensitive = element.matches('input[type="password"]');
        const text = clean(sensitive
          ? element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('placeholder')
          : element.innerText || element.value || element.getAttribute('aria-label')
            || element.getAttribute('alt') || element.getAttribute('title') || element.getAttribute('placeholder'));
        if (needle && !text.toLowerCase().includes(needle)) continue;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const annotation = element.getAttribute('data-camellia-annotation') || '';
        const role = clean(element.getAttribute('role') || ({ A: 'link', INPUT: 'textbox', TEXTAREA: 'textbox', SELECT: 'combobox', BUTTON: 'button', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', IMG: 'img', SUMMARY: 'button' }[element.tagName] || element.tagName.toLowerCase()));
        const item = {
          role,
          name: clean(element.getAttribute('aria-label') || text),
          text,
          tag: element.tagName.toLowerCase(),
          type: element.getAttribute('type') || '',
          value: !sensitive && element.matches('input,textarea,select') ? String(element.value || '') : '',
          annotation,
          testId: element.getAttribute('data-testid') || '',
          cssPath: (() => {
            const parts = [];
            let current = element;
            while (current && current !== document.documentElement && parts.length < 8) {
              let part = current.tagName.toLowerCase();
              if (current.id) { part += '#' + CSS.escape(current.id); parts.unshift(part); break; }
              const parent = current.parentElement;
              if (parent) {
                const siblings = Array.from(parent.children).filter(node => node.tagName === current.tagName);
                if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
              }
              parts.unshift(part); current = parent;
            }
            return parts.join(' > ');
          })(),
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          styles: {
            color: style.color,
            backgroundColor: style.backgroundColor,
            fontFamily: style.fontFamily,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight,
            display: style.display,
            position: style.position,
            whiteSpace: style.whiteSpace,
            margin: style.margin,
            padding: style.padding,
            border: style.border,
            borderRadius: style.borderRadius,
          }
        };
        result.push(item);
      }
      return result;
    `);
    this.nodes.clear();
    const lines = [];
    for (const row of rows || []) {
      const uid = String(this.nextUid++);
      this.nodes.set(uid, row);
      const details = [row.role, row.name && JSON.stringify(row.name), row.annotation && 'annotation=' + row.annotation]
        .filter(Boolean).join(' ');
      lines.push('uid=' + uid + ' ' + details);
    }
    const snapshot = lines.length ? lines.join('\n') : '(no matching accessible elements)';
    this.documentVersion++;
    return {
      pageId: this.pageId,
      url: cleanText(info.url, 8192),
      title: cleanText(info.title, 500),
      viewport: { width: info.width, height: info.height, dpr: info.dpr, scrollX: info.scrollX, scrollY: info.scrollY },
      snapshot,
      elements: rows || [],
      pages: [{ pageId: this.pageId, title: cleanText(info.title, 240), url: cleanText(info.url, 2048) }],
      documentVersion: this.documentVersion,
    };
  }

  requireNode(uid) {
    const node = this.nodes.get(String(uid || ''));
    if (!node) throw new Error('The element is not in the latest project-browser observation');
    return node;
  }

  async scrollNodeIntoView(uid) {
    const node = this.requireNode(uid);
    const result = await this.evaluate(`
      const needle = ${JSON.stringify(node.cssPath)};
      const elements = document.querySelectorAll(needle);
      if (elements.length !== 1) return { ok: false, reason: 'stale' };
      const element = elements[0];
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = element.getBoundingClientRect();
      if (!rect.width || !rect.height) return { ok: false, reason: 'hidden' };
      return { ok: true, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    `);
    if (!result?.ok) throw new Error('The annotated element is no longer available; observe the page again');
    return result;
  }

  async act(action, args = {}) {
    await this.attach();
    if (action === 'navigate') {
      const url = normalizeProjectUrl(args.url);
      await this.contents.loadURL(url);
      this.nodes.clear();
      return { ok: true, text: 'Navigated the project preview to ' + url };
    }
    if (action === 'screenshot') return this.screenshot(args.clip || null);
    if (action === 'click') {
      if (args.annotationId && !args.uid) {
        const uid = [...this.nodes.entries()].find(([, node]) => node.annotation === args.annotationId)?.[0];
        if (!uid) throw new Error('The annotation anchor is stale; observe and resolve it again');
        args = { ...args, uid };
      }
      const point = await this.scrollNodeIntoView(args.uid);
      const node = this.requireNode(args.uid);
      const activated = await this.evaluate(`
        const elements = document.querySelectorAll(${JSON.stringify(node.cssPath)});
        if (elements.length !== 1) return false;
        const element = elements[0];
        if (typeof element.click === 'function') element.click();
        else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      `, { userGesture: true });
      if (!activated) throw new Error('The project-page element changed before it could be activated');
      return { ok: true, text: 'Activated the observed project-page element', effect: { point, strategy: 'dom' } };
    }
    if (action === 'fill') {
      const point = await this.scrollNodeIntoView(args.uid);
      const node = this.requireNode(args.uid);
      const value = String(args.value ?? args.text ?? '');
      const result = await this.evaluate(`
        const element = document.querySelector(${JSON.stringify(node.cssPath)});
        if (!element || !element.matches('input,textarea,select')) return false;
        element.focus();
        const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
          : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
        if (setter) setter.call(element, ${JSON.stringify(value)}); else element.value = ${JSON.stringify(value)};
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return element.value === ${JSON.stringify(value)};
      `, { userGesture: true });
      if (!result) throw new Error('The project-page value could not be verified after filling');
      return { ok: true, text: 'Filled and verified the project-page field', effect: { point, valueVerified: true } };
    }
    if (action === 'type') {
      await this.send('Input.insertText', { text: String(args.text || '') });
      return { ok: true, text: 'Inserted text into the focused project-page element' };
    }
    if (action === 'press') {
      const key = String(args.key || '');
      if (!/^[A-Za-z0-9]{1,20}$/.test(key) && !['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(key))
        throw new Error('Unsupported project-page key');
      const definitions = {
        Enter: ['Enter', 13, '\r'], Escape: ['Escape', 27, ''], Tab: ['Tab', 9, ''], Backspace: ['Backspace', 8, ''], Delete: ['Delete', 46, ''],
        ArrowUp: ['ArrowUp', 38, ''], ArrowDown: ['ArrowDown', 40, ''], ArrowLeft: ['ArrowLeft', 37, ''], ArrowRight: ['ArrowRight', 39, ''],
        Home: ['Home', 36, ''], End: ['End', 35, ''], PageUp: ['PageUp', 33, ''], PageDown: ['PageDown', 34, ''], ' ': ['Space', 32, ' '],
      };
      const definition = definitions[key] || [key, key.toUpperCase().charCodeAt(0), key];
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: definition[0], windowsVirtualKeyCode: definition[1], text: definition[2] });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: definition[0], windowsVirtualKeyCode: definition[1] });
      return { ok: true, text: 'Pressed ' + key + ' in the project preview' };
    }
    if (action === 'upload') {
      const node = this.requireNode(args.uid);
      const filePaths = Array.isArray(args.filePaths) ? args.filePaths : [];
      if (!filePaths.length) throw new Error('Project-page upload needs staged files');
      const documentNode = await this.send('DOM.getDocument', { depth: 1 });
      const located = await this.send('DOM.querySelectorAll', { nodeId: documentNode.root.nodeId, selector: node.cssPath });
      if (!Array.isArray(located.nodeIds) || located.nodeIds.length !== 1)
        throw new Error('The upload input is no longer uniquely available');
      await this.send('DOM.setFileInputFiles', { files: filePaths, nodeId: located.nodeIds[0] });
      return { ok: true, text: 'Uploaded approved files into the project page' };
    }
    throw new Error('Unsupported project-browser action: ' + action);
  }

  async screenshot(clip = null) {
    await this.attach();
    let rect;
    if (clip && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(Number(clip[key])))) {
      rect = {
        x: Math.max(0, Math.round(Number(clip.x))), y: Math.max(0, Math.round(Number(clip.y))),
        width: Math.max(1, Math.round(Number(clip.width))), height: Math.max(1, Math.round(Number(clip.height))),
      };
    }
    const image = await this.contents.capturePage(rect);
    const bytes = image.toJPEG(90);
    if (!bytes.length) throw new Error('Project browser returned an empty screenshot');
    return { ok: true, text: 'Captured the current project preview', images: [{ mimeType: 'image/jpeg', data: bytes.toString('base64') }] };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.nodes.clear();
    this.failPending(new Error('Project browser driver closed'));
    if (this.attached) {
      this.debugger.off('detach', this.onDetach);
      try { this.debugger.detach(); } catch {}
      this.attached = false;
    }
  }
}

function createProjectPageDriver(options) {
  return new ProjectPageDriver(options);
}

module.exports = { createProjectPageDriver, normalizeProjectUrl, isLoopbackUrl, siteKey, urlOrigin, cleanText };
