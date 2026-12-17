'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CamelliaHtmlPreview = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  const SCHEME = 'camellia-preview';
  const escape = value => String(value || '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  function fileURL(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'file:' && !url.host ? url.href : '';
    } catch { return ''; }
  }
  function previewURLFromFileURL(source, token = 'local') {
    if (!source) return '';
    try {
      const url = new URL(source);
      if (url.protocol !== 'file:' || url.host) return '';
      const pathname = decodeURIComponent(url.pathname);
      if (!/^\/(?:[a-z]:\/|[^/])/i.test(pathname)) return '';
      return SCHEME + '://' + token + pathname.replace(/\\/g, '/');
    } catch { return ''; }
  }
  function previewURL(file) {
    return previewURLFromFileURL(fileURL(file.url), file.previewToken || 'local');
  }
  function baseTag(text, source, token) {
    const tag = /<base\b[^>]*>/i.exec(text);
    if (!tag) return { hasHref: false, text };
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag[0]);
    if (!href) return { hasHref: false, text };
    try {
      const target = new URL((href[1] ?? href[2] ?? href[3] ?? '').replace(/&amp;/g, '&'), source).href;
      const local = previewURLFromFileURL(target, token) || previewURLFromFileURL(source, token);
      if (!local) return { hasHref: true, text };
      const rebased = tag[0].replace(href[0], 'href="' + escape(local) + '"');
      return { hasHref: true, text: text.slice(0, tag.index) + rebased + text.slice(tag.index + tag[0].length) };
    } catch { return { hasHref: true, text }; }
  }

  function sourceDocument(file, interactive = true) {
    const baseURL = previewURL(file);
    const source = fileURL(file.url);
    const original = baseURL ? baseTag(file.text || '', source, file.previewToken || 'local') : { hasHref: false, text: file.text || '' };
    const local = baseURL ? SCHEME + ':' : '';
    const policy = "default-src 'none'; " +
      "img-src data: blob: " + local + "; media-src data: blob: " + local + "; " +
      "style-src 'unsafe-inline' " + local + "; font-src data: " + local + "; " +
      (interactive ? "script-src 'unsafe-inline' " + local + "; " : "script-src 'none'; ") +
      "connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri " + (local || "'none'") + ";";
    return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + escape(policy) + '">' +
      '<meta name="referrer" content="no-referrer">' + (baseURL && !original.hasHref ? '<base href="' + escape(baseURL) + '">' : '') + original.text;
  }

  function render(file) {
    const chinese = document.documentElement.lang.toLowerCase().startsWith('zh');
    const text = (zh, en) => chinese ? zh : en;
    const stage = document.createElement('section'); stage.className = 'html-preview-stage';
    const toolbar = document.createElement('div'); toolbar.className = 'html-preview-toolbar';
    const label = document.createElement('label'); label.textContent = text('显示方式', 'View');
    const select = document.createElement('select'); select.setAttribute('aria-label', label.textContent);
    select.append(new Option(text('交互预览', 'Interactive preview'), 'interactive'), new Option(text('静态预览', 'Static preview'), 'static'), new Option(text('源码', 'Source'), 'source'));
    label.append(select);
    const reload = document.createElement('button'); reload.type = 'button'; reload.textContent = text('重新加载', 'Reload');
    toolbar.append(label, reload);
    const notice = document.createElement('p'); notice.className = 'html-preview-notice';
    notice.textContent = text('隔离预览：可读取页面所在目录的样式、图片和脚本；不提供应用权限，禁止联网请求和外部脚本。',
      'Isolated preview: styles, images and scripts from the page folder are available. No app privileges, network requests or remote scripts.');
    const content = document.createElement('div'); content.className = 'html-preview-content';
    stage.append(toolbar, notice, content);
    function show() {
      content.replaceChildren();
      reload.disabled = select.value === 'source';
      if (select.value === 'source') {
        const source = document.createElement('pre'); source.className = 'file-preview-text'; source.textContent = file.text || '';
        content.append(source);
        return;
      }
      const frame = document.createElement('iframe'); frame.title = file.name;
      frame.className = 'file-preview-html'; frame.setAttribute('sandbox', select.value === 'interactive' ? 'allow-scripts' : '');
      frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'");
      frame.referrerPolicy = 'no-referrer';
      frame.srcdoc = sourceDocument(file, select.value === 'interactive');
      content.append(frame);
    }
    select.onchange = show; reload.onclick = show; show();
    return stage;
  }
  return { sourceDocument, render };
});
