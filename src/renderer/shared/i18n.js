'use strict';

// Only explicitly marked UI labels are translated. Message bodies, editable
// values, model IDs and user-chosen names never enter this binding layer.
window.CamelliaI18n = (() => {
  const { normalizeLanguage, translate } = window.CamelliaLocale;
  let language = 'en';
  const textSources = new WeakMap(), attributeSources = new WeakMap();
  const selector = '[data-i18n], [data-i18n-attrs], [data-i18n-source]';
  const roots = new Set([document]);
  function translated(source, previous) {
    const original = previous && previous.rendered === source ? previous.original : source;
    return { original, rendered: translate(original, language) };
  }
  function apply(element) {
    if (element.closest('[translate="no"]')) return;
    // Dynamic copy can name its source explicitly, even after a translation
    // pass. Those elements never infer the source from rendered text.
    const named = element.dataset.i18nSource;
    if ((element.hasAttribute('data-i18n') || named !== undefined)
      && !element.matches('textarea, input, script, style')) {
      for (const node of element.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE) continue;
        const record = named !== undefined ? { original: named, rendered: translate(named, language) }
          : translated(node.textContent, textSources.get(node));
        textSources.set(node, record);
        if (node.textContent !== record.rendered) node.textContent = record.rendered;
      }
    }
    const attributes = element.dataset.i18nAttrs;
    if (attributes) {
      const sources = attributeSources.get(element) || {};
      for (const name of attributes.split(' ')) {
        if (!element.hasAttribute(name)) continue;
        const named = name === 'title' ? element.dataset.i18nAttrSourceTitle : undefined;
        const record = named !== undefined ? { original: named, rendered: translate(named, language) }
          : translated(element.getAttribute(name), sources[name]);
        sources[name] = record;
        if (element.getAttribute(name) !== record.rendered) element.setAttribute(name, record.rendered);
      }
      attributeSources.set(element, sources);
    }
  }
  function scan(root) {
    if (root.nodeType === Node.ELEMENT_NODE && root.matches(selector)) apply(root);
    root.querySelectorAll(selector).forEach(apply);
  }
  function setLanguage(value) {
    language = normalizeLanguage(value);
    document.documentElement.lang = language;
    roots.forEach(scan);
    window.dispatchEvent(new CustomEvent('camellia:language', { detail: { language } }));
  }
  // Translate new menus and status updates without rebuilding forms or chats.
  const observer = new MutationObserver(records => {
    for (const record of records) {
      const element = record.target.nodeType === Node.TEXT_NODE ? record.target.parentElement : record.target;
      if (element?.nodeType === Node.ELEMENT_NODE && element.matches(selector)) apply(element);
      for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) scan(node);
    }
  });
  function observe(root) {
    roots.add(root);
    observer.observe(root === document ? document.documentElement : root, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['title', 'placeholder', 'aria-label', 'alt', 'data-i18n', 'data-i18n-attrs', 'data-i18n-source'] });
    scan(root);
  }
  try { observe(document); }
  catch { /* keep the page usable if observation is unavailable */ }
  try { window.dshDesktop.onLanguageChanged(setLanguage); }
  catch { /* live language changes remain unavailable */ }
  let firstPaintReleased = false, fallback = null;
  function releaseFirstPaint() {
    if (firstPaintReleased) return;
    firstPaintReleased = true;
    if (fallback) clearTimeout(fallback);
    document.documentElement.removeAttribute('data-i18n-pending');
  }
  // Saved-language lookup is a convenience, not a reason to leave an entire
  // page invisible. A stuck main-process request falls back to the source
  // language, then a later setLanguage call still translates live.
  const fallbackPromise = new Promise(resolve => {
    fallback = setTimeout(resolve, 2000);
  });
  let preferenceRequest;
  try { preferenceRequest = Promise.resolve(window.dshDesktop.workbenchSettings()); }
  catch { preferenceRequest = Promise.resolve(); }
  const preferences = preferenceRequest.then(preferences => {
    if (preferences?.ok) setLanguage(preferences.language);
  }).catch(() => {
    // Keep the default language usable when preferences cannot be read.
  });
  const ready = Promise.race([preferences, fallbackPromise]).finally(releaseFirstPaint);
  return { ready, setLanguage, observe, t: text => translate(text, language),
    get language() { return language; }, get locale() { return language === 'en' ? 'en-US' : 'zh-CN'; } };
})();
