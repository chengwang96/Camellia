'use strict';

window.CamelliaTextQuotes = (() => {
  const t = value => window.CamelliaI18n?.t?.(value) || value;
  const normalize = quotes => (Array.isArray(quotes) ? quotes : []).flatMap(quote => {
    const text = typeof quote === 'string' ? quote : String(quote?.text || '');
    if (!text.trim()) return [];
    const id = String(quote?.id || (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random()));
    const seq = Number(quote?.seq);
    return [{ id, text: text.trim(), ...(Number.isSafeInteger(seq) && seq > 0 ? { seq } : {}) }];
  });
  const markdown = quotes => normalize(quotes).map(quote =>
    quote.text.split('\n').map(line => '> ' + line).join('\n')).join('\n\n');
  const composeDisplayText = (text, quotes) => {
    const quoted = markdown(quotes), message = String(text || '').trim();
    return quoted ? quoted + (message ? '\n\n' + message : '') : message;
  };
  const composePrompt = (text, quotes) => {
    const quoted = markdown(quotes), message = String(text || '').trim();
    if (!quoted) return message;
    return quoted + '\n\n' + (message || 'Please respond to the quoted agent reply.');
  };

  function create({ chat, chatScroll, inputCard, input, quoteRow, setStatus, onChange, isSelectionMode }) {
    if (!chat || !inputCard || !input || !quoteRow) return null;
    let quotes = [];
    let menuRange = null;
    let pointerSelecting = false;
    let selectionFrame = null;
    let previewTimer = 0;
    const listeners = new AbortController();
    const { signal } = listeners;
    const menu = document.createElement('div');
    menu.className = 'text-quote-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'toolbar');
    menu.setAttribute('aria-label', t('Selected text actions'));
    menu.innerHTML = [
      '<button type="button" class="text-quote-action" data-quote-action="copy">',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
      '<span data-i18n>Copy</span></button>',
      '<span class="text-quote-menu-divider" aria-hidden="true"></span>',
      '<button type="button" class="text-quote-action" data-quote-action="add">',
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/><path d="M8 11h8M12 7v8"/></svg>',
      '<span data-i18n>Add to conversation</span></button>',
    ].join('');
    document.body.append(menu);
    const preview = document.createElement('div');
    preview.id = 'textQuotePreview';
    preview.className = 'text-quote-preview';
    preview.setAttribute('role', 'tooltip');
    preview.hidden = true;
    document.body.append(preview);

    function hideMenu() {
      menu.hidden = true;
      menu.classList.remove('dsh-pop');
      menuRange = null;
    }
    function selectedReply() {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1 || isSelectionMode?.()) return null;
      const text = selection.toString();
      if (!text.trim()) return null;
      const range = selection.getRangeAt(0);
      const element = node => node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement;
      const start = element(range.startContainer), end = element(range.endContainer);
      const body = start?.closest('.turn > .turn-body');
      if (!body || body !== end?.closest('.turn > .turn-body') || !chat.contains(body)) return null;
      if (start.closest('button, input, textarea, select, [contenteditable]')
          || end.closest('button, input, textarea, select, [contenteditable]')) return null;
      const turn = body.closest('.turn');
      const seq = Number(turn?.dataset.seq);
      return { range: range.cloneRange(), text: text.trim(), seq: Number.isSafeInteger(seq) ? seq : null };
    }
    function positionMenu() {
      if (!menuRange || menu.hidden) return;
      const rect = menuRange.getBoundingClientRect();
      if (!rect.width && !rect.height) { hideMenu(); return; }
      const width = menu.offsetWidth, height = menu.offsetHeight;
      const left = Math.max(8, Math.min(innerWidth - width - 8, rect.left + rect.width / 2 - width / 2));
      const above = rect.top - height - 10;
      const top = above >= 8 ? above : Math.min(innerHeight - height - 8, rect.bottom + 10);
      menu.style.left = left + 'px';
      menu.style.top = Math.max(8, top) + 'px';
    }
    function updateSelection() {
      selectionFrame = null;
      const selected = selectedReply();
      if (!selected || pointerSelecting) { hideMenu(); return; }
      menuRange = selected.range;
      menu.classList.add('dsh-pop');
      menu.hidden = false;
      positionMenu();
    }
    function scheduleSelection() {
      if (selectionFrame !== null) cancelAnimationFrame(selectionFrame);
      selectionFrame = requestAnimationFrame(updateSelection);
    }
    function clearNativeSelection() {
      window.getSelection()?.removeAllRanges();
      hideMenu();
    }
    async function copySelection() {
      const selected = selectedReply();
      if (!selected) { hideMenu(); return; }
      try {
        await navigator.clipboard.writeText(selected.text);
        setStatus?.(t('Selection copied'));
        clearNativeSelection();
      } catch { setStatus?.(t('Could not copy the selected text')); }
    }
    function addSelection() {
      const selected = selectedReply();
      if (!selected) { hideMenu(); return; }
      quotes.push(...normalize([{ text: selected.text, seq: selected.seq }]));
      render();
      clearNativeSelection();
      onChange?.();
      input.focus({ preventScroll: true });
    }
    function hidePreview() {
      clearTimeout(previewTimer);
      preview.hidden = true;
      quoteRow.querySelectorAll('[aria-describedby="textQuotePreview"]').forEach(label => label.removeAttribute('aria-describedby'));
    }
    function schedulePreviewHide() {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(hidePreview, 120);
    }
    function showPreview(chip) {
      clearTimeout(previewTimer);
      const quote = quotes.find(item => item.id === chip.dataset.quoteId);
      if (!quote) return;
      preview.textContent = quote.text;
      preview.hidden = false;
      quoteRow.querySelectorAll('[aria-describedby="textQuotePreview"]').forEach(label => label.removeAttribute('aria-describedby'));
      chip.querySelector('.text-quote-chip-label')?.setAttribute('aria-describedby', 'textQuotePreview');
      const rect = chip.getBoundingClientRect();
      const width = preview.offsetWidth, height = preview.offsetHeight;
      preview.style.left = Math.max(8, Math.min(innerWidth - width - 8, rect.left + rect.width / 2 - width / 2)) + 'px';
      const above = rect.top - height - 9;
      preview.style.top = Math.max(8, above >= 8 ? above : Math.min(innerHeight - height - 8, rect.bottom + 9)) + 'px';
    }
    function render() {
      quoteRow.replaceChildren();
      quoteRow.hidden = quotes.length === 0;
      for (const quote of quotes) {
        const chip = document.createElement('span');
        chip.className = 'text-quote-chip';
        chip.dataset.quoteId = quote.id;
        chip.innerHTML = '<svg class="text-quote-chip-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3.5" width="14" height="13" rx="3"/><path d="M6.5 7.5h7M6.5 11h4.5"/></svg><span class="text-quote-chip-label" tabindex="0"></span><button type="button" class="text-quote-chip-remove" data-i18n-attrs="title aria-label" aria-label="Remove quote" title="Remove quote"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="m5.5 5.5 9 9M14.5 5.5l-9 9"/></svg></button>';
        chip.querySelector('.text-quote-chip-label').textContent = quote.text.replace(/\s+/g, ' ');
        quoteRow.append(chip);
      }
    }
    function setQuotes(next, { notify = false } = {}) {
      hidePreview();
      quotes = normalize(next);
      render();
      if (notify) onChange?.();
    }

    menu.addEventListener('pointerdown', event => {
      if (event.button === 0) event.preventDefault();
    }, { signal });
    menu.addEventListener('click', event => {
      const action = event.target.closest('[data-quote-action]')?.dataset.quoteAction;
      if (action === 'copy') void copySelection();
      else if (action === 'add') addSelection();
    }, { signal });
    quoteRow.addEventListener('click', event => {
      const remove = event.target.closest('.text-quote-chip-remove');
      if (!remove) return;
      const chip = remove.closest('.text-quote-chip');
      quotes = quotes.filter(quote => quote.id !== chip.dataset.quoteId);
      hidePreview();
      render();
      onChange?.();
      input.focus({ preventScroll: true });
    }, { signal });
    quoteRow.addEventListener('pointerover', event => {
      const chip = event.target.closest('.text-quote-chip');
      if (chip && !chip.contains(event.relatedTarget)) showPreview(chip);
    }, { signal });
    quoteRow.addEventListener('pointerout', event => {
      const chip = event.target.closest('.text-quote-chip');
      if (chip && !chip.contains(event.relatedTarget)) schedulePreviewHide();
    }, { signal });
    quoteRow.addEventListener('focusin', event => {
      const chip = event.target.closest('.text-quote-chip');
      if (chip) showPreview(chip);
    }, { signal });
    quoteRow.addEventListener('focusout', event => {
      if (!event.target.closest('.text-quote-chip')?.contains(event.relatedTarget)) schedulePreviewHide();
    }, { signal });
    preview.addEventListener('pointerenter', () => clearTimeout(previewTimer), { signal });
    preview.addEventListener('pointerleave', schedulePreviewHide, { signal });
    document.addEventListener('pointerdown', event => {
      pointerSelecting = event.button === 0 && Boolean(event.target.closest('.turn > .turn-body'));
      if (!menu.contains(event.target)) hideMenu();
    }, { capture: true, signal });
    document.addEventListener('pointerup', event => {
      if (event.button !== 0) return;
      const update = pointerSelecting;
      pointerSelecting = false;
      if (update) scheduleSelection();
    }, { capture: true, signal });
    document.addEventListener('pointercancel', () => { pointerSelecting = false; hideMenu(); }, { signal });
    document.addEventListener('selectionchange', () => { if (!pointerSelecting) scheduleSelection(); }, { signal });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      if (!menu.hidden) { event.preventDefault(); hideMenu(); }
      hidePreview();
      if (event.shiftKey || event.ctrlKey || event.metaKey) scheduleSelection();
    }, { signal });
    document.addEventListener('keyup', event => {
      if (event.key === 'Shift' || event.key.startsWith('Arrow')) scheduleSelection();
    }, { signal });
    document.addEventListener('contextmenu', hideMenu, { capture: true, signal });
    chatScroll?.addEventListener('scroll', hideMenu, { passive: true, signal });
    window.addEventListener('resize', () => { hideMenu(); hidePreview(); }, { signal });
    window.addEventListener('blur', () => { pointerSelecting = false; hideMenu(); hidePreview(); }, { signal });
    render();
    return {
      normalize,
      composePrompt,
      composeDisplayText,
      getQuotes: () => quotes.map(quote => ({ ...quote })),
      hasQuotes: () => quotes.length > 0,
      setQuotes,
      clear: () => setQuotes([]),
      hideMenu,
      destroy() {
        listeners.abort();
        if (selectionFrame !== null) cancelAnimationFrame(selectionFrame);
        clearTimeout(previewTimer);
        menu.remove(); preview.remove(); quoteRow.replaceChildren(); quoteRow.hidden = true;
      },
    };
  }
  return { create, composePrompt, composeDisplayText, normalize };
})();
