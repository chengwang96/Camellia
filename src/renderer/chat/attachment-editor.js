'use strict';

(() => {
  const refs = window.CamelliaAttachmentReferences;
  const clipboardType = 'application/x-camellia-attachment-selection';
  const clipboardKey = 'camellia:clipboard:attachments';

  // Only a random handle crosses the system clipboard. Never accept file
  // paths supplied by clipboard text, HTML or another application's JSON.
  function clipboardEntry() {
    try { return JSON.parse(localStorage.getItem(clipboardKey)); }
    catch { return null; }
  }

  function clipboardContains(path) {
    return clipboardEntry()?.files?.some(file => file.path === path);
  }

  function referenceChip({ file, number, text }, editable = false, preview, removeMany, detached = false) {
    const { fileUrl, attachmentGlyph, attachmentHover, attachmentVideo, videoPlayButton } = window.CamelliaChatControls;
    const t = window.CamelliaI18n.t;
    const chip = document.createElement(editable ? 'span' : 'button');
    chip.className = 'attachment-ref-chip';
    chip.dataset.attachmentNumber = String(number);
    if (editable) {
      chip.contentEditable = 'false';
      chip.dataset.reference = text;
      chip.dataset.attachmentId = file.attachmentId || '';
      chip.setAttribute('role', 'button');
      chip.tabIndex = 0;
    } else chip.type = 'button';
    const fullName = file.name || String(file.path || '').split(/[\\/]/).pop();
    const shortName = fullName.replace(/^pasted-image-\d+-[\da-f-]+(?=\.\w+$)/i, t('Screenshot'))
      .replace(/^pasted-text-\d+-[\da-f-]+(?=\.txt$)/i, t('Pasted text'));
    attachmentHover(chip, file);
    chip.setAttribute('aria-label', (editable ? t('Expand attachments') : t('Preview')) + ' · ' + fullName);
    const glyph = document.createElement('span');
    glyph.className = 'attachment-ref-icon';
    const image = file.isImage || file.kind === 'image';
    const conversation = file.kind === 'conversation';
    const fallback = () => { glyph.innerHTML = attachmentGlyph(fullName, image, 'attachment-ref-glyph'); };
    if (image && file.path && !/^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(file.path)) {
      const thumbnail = document.createElement('img');
      thumbnail.alt = ''; thumbnail.draggable = false; thumbnail.loading = 'lazy';
      thumbnail.addEventListener('error', fallback, { once: true });
      thumbnail.src = fileUrl(file.path);
      glyph.append(thumbnail);
    } else if (conversation) {
      glyph.innerHTML = '<span class="attachment-ref-glyph attchip-file-conversation"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>';
    } else fallback();
    const name = document.createElement('span');
    name.className = 'attachment-ref-name'; name.textContent = shortName;
    chip.append(glyph, name);
    if (editable && attachmentVideo(file)) {
      const play = videoPlayButton(file, () => preview?.(file.path), 'attachment-video-button');
      if (play) {
        chip.appendChild(play);
        play.addEventListener('click', event => event.stopPropagation());
      }
    }
    if (editable && removeMany) {
      const removeButton = document.createElement('button');
      removeButton.type = 'button';
      removeButton.className = 'attachment-ref-remove';
      removeButton.dataset.attachmentNumber = String(number);
      removeButton.title = t('Remove');
      removeButton.setAttribute('aria-label', t('Remove') + ' · ' + fullName);
      removeButton.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg>';
      removeButton.addEventListener('mousedown', event => event.preventDefault());
      removeButton.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        removeMany([number]);
      });
      chip.appendChild(removeButton);
    }
    if (detached) {
      chip.addEventListener('click', event => {
        if (event.target.closest('.attachment-ref-remove')) return;
        event.preventDefault();
        preview?.(file.path);
      });
      chip.addEventListener('keydown', event => {
        if (event.target !== chip) return;
        if (['Backspace', 'Delete'].includes(event.key) && removeMany) {
          event.preventDefault();
          event.stopPropagation();
          removeMany([number]);
          return;
        }
        if (![' ', 'Enter'].includes(event.key)) return;
        event.preventDefault();
        preview?.(file.path);
      });
    }
    return chip;
  }

  // Render after Markdown so inline code, links and unknown numbers stay literal.
  function decorate(root, files, preview) {
    if (!files?.length) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const candidates = [];
    for (let node; (node = walker.nextNode());) {
      if (/[\[【]/.test(node.data) && !node.parentElement.closest('code,pre,a,button,eq,eqn,svg')) candidates.push(node);
    }
    for (const node of candidates) {
      const parts = refs.tokenize(node.data, files);
      if (parts.some(part => part.file)) node.replaceWith(...parts.map(part => part.file ? referenceChip(part, false, preview) : part.text));
    }
  }

  // Keep the original textarea as the form/draft value and the default editing
  // surface. Only drafts with references need a rich editing surface. Selection
  // offsets use the serialized text on both sides of that transition.
  function create(input, { files, select, restoreFiles, removalUndo, preview, remove, removeComposerAttachments,
    setFiles, importFiles, acceptFiles, inlineOnly = false, showRemove = true, showDetachedRemove = showRemove, onChange } = {}) {
    const removeMany = removeComposerAttachments || ((numbers, removeText = false) => {
      for (const number of numbers) remove?.(number, removeText);
    });
    const surface = document.createElement('div');
    surface.className = 'attachment-editor'; surface.hidden = true;
    surface.setAttribute('role', 'textbox'); surface.setAttribute('aria-multiline', 'true');
    input.after(surface);
    const rootNode = input.getRootNode?.() || document;
    const activeElement = () => rootNode.activeElement || document.activeElement;
    const getSelection = () => (rootNode.getSelection ? rootNode.getSelection() : window.getSelection());
    // Queue and transcript editors also support legacy files without labels.
    const detached = document.createElement('div');
    detached.className = 'attachment-editor-detached';
    detached.hidden = true;
    if (!inlineOnly) input.before(detached);
    function attributes() {
      surface.contentEditable = String(!input.disabled);
      surface.setAttribute('aria-disabled', String(input.disabled));
      surface.setAttribute('aria-label', input.getAttribute('aria-label') || input.placeholder);
    }
    attributes();
    new MutationObserver(attributes).observe(input, { attributes: true, attributeFilter: ['disabled', 'placeholder', 'aria-label'] });

    let rendered = '', composing = false;
    const undo = [], redo = [];
    const active = () => surface.hidden ? input : surface;
    function read(node) {
      if (node.nodeType === Node.TEXT_NODE) return node.data;
      if (node.dataset?.reference) return node.dataset.reference;
      if (node.nodeName === 'BR') {
        // Chrome inserts a leading <br> as a line-box placeholder when the
        // first text node becomes empty. It is not a user-entered newline.
        if (node === surface.firstChild && node.nextSibling) return '';
        return node.nextSibling ? '\n' : '';
      }
      return Array.from(node.childNodes, read).join('');
    }

    // Count serialized characters without cloning the leading DOM (including
    // image nodes) on every keystroke.
    function position(node, offset) {
      let length = node.nodeType === Node.TEXT_NODE ? offset : 0;
      if (node.nodeType !== Node.TEXT_NODE) {
        for (let i = 0; i < offset; i++) length += read(node.childNodes[i]).length;
      }
      while (node && node !== surface) {
        for (let sibling = node.previousSibling; sibling; sibling = sibling.previousSibling) length += read(sibling).length;
        node = node.parentNode;
      }
      return length;
    }

    function selection() {
      const sel = getSelection();
      if (!surface.hidden && sel?.rangeCount && surface.contains(sel.anchorNode) && surface.contains(sel.focusNode)) {
        const range = sel.getRangeAt(0);
        const start = position(range.startContainer, range.startOffset);
        return { start, end: range.collapsed ? start : position(range.endContainer, range.endOffset) };
      }
      return { start: input.selectionStart, end: input.selectionEnd };
    }

    function focus(start = input.selectionStart, end = start) {
      active().focus({ preventScroll: true });
      input.setSelectionRange(start, end);
      if (surface.hidden || input.disabled) return;
      function point(offset) {
        for (const node of surface.childNodes) {
          const size = read(node).length;
          if (node.nodeType === Node.TEXT_NODE && offset <= size) return [node, offset];
          if (offset < size) return [surface, Array.prototype.indexOf.call(surface.childNodes, node)];
          offset -= size;
        }
        return [surface, surface.childNodes.length];
      }
      const range = document.createRange();
      range.setStart(...point(start)); range.setEnd(...point(end));
      try {
        const sel = getSelection();
        sel.removeAllRanges(); sel.addRange(range);
        const edge = range.getBoundingClientRect(), rect = surface.getBoundingClientRect();
        if (edge.height && edge.bottom > rect.bottom) surface.scrollTop += edge.bottom - rect.bottom;
        else if (edge.height && edge.top < rect.top) surface.scrollTop -= rect.top - edge.top;
      } catch { /* Selection is optional inside a shadow root. */ }
    }

    let detachedKey = '';
    function sync(force = false) {
      if (composing || (!force && input.value === rendered)) return;
      // Migrate old composer drafts with unlabelled files into the body.
      if (inlineOnly && files().length && force) {
        const used = new Set(refs.tokenize(input.value, files()).map(part => part.file));
        const missing = refs.numbered(files()).filter(item => !used.has(item.file));
        if (missing.length) input.value += missing.map(item => refs.promptReference(item.number)).join('');
      }
      const parts = files().length && /[\[【]/.test(input.value) ? refs.tokenize(input.value, files()) : [];
      const inline = parts.some(part => part.file);
      const focused = active() === activeElement();
      const caret = focused && !surface.hidden && rendered === input.value ? selection()
        : { start: input.selectionStart, end: input.selectionEnd };
      rendered = input.value;
      if (inline || !surface.hidden) {
        surface.replaceChildren(...(inline ? parts.map(part => part.file
          ? referenceChip(part, true, preview, showRemove ? removeMany : null) : part.text) : []));
        // Chromium otherwise places the caret before a terminal line break.
        if (inline && rendered.endsWith('\n')) surface.append(document.createElement('br'));
        input.hidden = inline; surface.hidden = !inline;
        if (focused) focus(caret.start, caret.end);
      }
      if (inlineOnly) return;
      const items = refs.numbered(files());
      const referenced = new Set(parts.filter(part => part.file).map(part => part.file));
      const detachedItems = inline ? items.filter(item => !referenced.has(item.file)) : items;
      const nextKey = detachedItems.map(item => item.number + ':' + (item.file.attachmentId || item.file.path || '')).join('|');
      if (nextKey !== detachedKey) {
        detachedKey = nextKey;
        detached.hidden = !detachedItems.length;
        detached.replaceChildren(...detachedItems.map(item => referenceChip(item, true, preview, showDetachedRemove ? removeMany : null, true)));
      }
    }

    function notify() { input.dispatchEvent(new Event('input', { bubbles: true })); }
    function snapshot(removal = false) {
      return { text: input.value, files: files().slice(), ...selection(), removal };
    }
    function showUndo() { if (removalUndo) removalUndo.hidden = !undo.at(-1)?.removal; }
    function remember(removal = false) {
      undo.push(snapshot(removal));
      if (undo.length > 80) undo.shift();
      redo.length = 0;
      showUndo();
    }
    function reset() {
      undo.length = redo.length = 0;
      composing = false;
      showUndo();
    }
    function revert(back = true) {
      const previous = (back ? undo : redo).pop();
      if (!previous) return;
      (back ? redo : undo).push(snapshot(!back && files().length > previous.files.length));
      input.value = previous.text;
      restoreFiles?.(previous.files);
      sync(true); focus(previous.start, previous.end); notify(); showUndo();
    }
    if (removalUndo) removalUndo.onclick = () => revert();

    function reconcileEdit(previous) {
      // Compare the last rendered draft with the edit. Looking only for
      // surviving chips misses the last one: after it disappears, every file
      // would otherwise become "unreferenced" and reappear in the tray.
      if (previous !== input.value && files().length) {
        const before = new Set(refs.tokenize(previous, files())
          .filter(part => part.file).map(part => part.file));
        const after = new Set(refs.tokenize(input.value, files())
          .filter(part => part.file).map(part => part.file));
        const removed = new Set([...before].filter(file => !after.has(file)));
        const missing = refs.numbered(files()).filter(item => removed.has(item.file));
        if (missing.length) removeMany(missing.map(item => item.number), !input.value, false);
      }
    }
    function insert(text, slot = selection(), record = true) {
      if (record) remember();
      const start = slot.start, end = slot.end;
      input.setRangeText(text, start, end, 'end');
      const caret = input.selectionStart;
      if (end > start) reconcileEdit(rendered);
      sync(true); focus(caret); notify();
    }
    function changed() {
      const { start, end } = selection();
      const previous = rendered;
      input.value = read(surface);
      input.setSelectionRange(start, end);
      reconcileEdit(previous);
      // Leave the live text nodes alone while typing, especially during IME.
      rendered = input.value;
      if (!surface.querySelector('.attachment-ref-chip')) sync(true);
      else if (surface.firstChild?.nodeName === 'BR' && surface.firstChild.nextSibling) {
        surface.firstChild.remove();
        rendered = read(surface);
        input.value = rendered;
        input.setSelectionRange(Math.max(0, start - 1), Math.max(0, end - 1));
        focus(input.selectionStart, input.selectionEnd);
      }
      notify();
    }
    surface.addEventListener('compositionstart', () => { remember(); composing = true; });
    surface.addEventListener('compositionend', () => { composing = false; changed(); });
    surface.addEventListener('input', event => {
      event.stopPropagation();
      if (!composing) changed();
    });
    surface.addEventListener('blur', () => {
      const { start, end } = selection();
      input.setSelectionRange(start, end);
    });
    function locate(event) {
      if (event.target.closest('.attachment-ref-remove')) return;
      const chip = event.target.closest('.attachment-ref-chip');
      if (!chip || input.disabled) return;
      event.preventDefault();
      select?.(Number(chip.dataset.attachmentNumber));
      surface.focus({ preventScroll: true });
      try {
        const range = document.createRange();
        range.selectNode(chip);
        const sel = getSelection();
        sel.removeAllRanges(); sel.addRange(range);
      } catch { /* Selection is optional inside a shadow root. */ }
    }
    surface.addEventListener('click', locate);
    surface.addEventListener('dragstart', event => event.preventDefault());
    surface.addEventListener('drop', event => event.preventDefault());
    surface.addEventListener('paste', event => {
      if (event.defaultPrevented) return;
      const data = event.clipboardData, items = Array.from(data?.items || []);
      if (items.some(item => item.kind === 'file')) return;
      event.preventDefault();
      const text = data?.getData('text/plain');
      if (text) insert(text.replace(/\r\n?/g, '\n'));
    });
    for (const eventName of ['copy', 'cut']) surface.addEventListener(eventName, event => {
      const { start, end } = selection();
      if (start === end || !event.clipboardData) return;
      event.preventDefault();
      const text = input.value.slice(start, end);
      event.clipboardData.setData('text/plain', text);
      const selected = new Set(refs.tokenize(text, files()).map(part => part.file).filter(Boolean));
      if (selected.size) {
        const token = crypto.randomUUID();
        const copied = refs.numbered(files()).filter(item => selected.has(item.file))
          .map(({ file, number }) => ({ ...file, attachmentNumber: number }));
        try {
          localStorage.setItem(clipboardKey, JSON.stringify({ token, files: copied }));
          event.clipboardData.setData(clipboardType, token);
        } catch { return; } // Keep the source intact if a cut cannot be saved.
      }
      if (eventName === 'cut') insert('');
    });

    function pasteSelection(event) {
      if (input.disabled || !setFiles || event.defaultPrevented) return;
      const token = event.clipboardData?.getData(clipboardType);
      if (!token) return;
      const entry = clipboardEntry();
      if (entry?.token !== token || !entry.files?.length) return;
      const text = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
      const parts = refs.tokenize(text, entry.files);
      if (!parts.some(part => part.file)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (acceptFiles && !acceptFiles(entry.files)) return;
      const slot = selection(), original = input.value;
      const sources = [...new Set(parts.map(part => part.file).filter(Boolean))];
      const apply = imported => {
        if (input.value !== original || input.disabled || imported.length !== sources.length) return;
        const next = files().slice();
        const numbers = new Map();
        const items = refs.numbered(next);
        const byPath = new Map(items.filter(item => item.file.path).map(item => [item.file.path, item.number]));
        const used = new Set(items.map(item => item.number));
        let number = 1;
        sources.forEach((source, i) => {
          const file = imported[i];
          const existing = byPath.get(file.path);
          if (existing) numbers.set(source, existing);
          else {
            while (used.has(number)) number++;
            used.add(number);
            if (file.path) byPath.set(file.path, number);
            numbers.set(source, number);
            next.push({ ...file, attachmentId: crypto.randomUUID(), attachmentNumber: number });
          }
        });
        const value = parts.map(part => part.file ? refs.promptReference(numbers.get(part.file)) : part.text).join('');
        remember();
        setFiles(next);
        insert(value, slot, false);
      };
      if (importFiles) importFiles(sources.map(file => file.path), apply);
      else apply(sources);
    }

    for (const field of [input, surface]) {
      field.addEventListener('paste', pasteSelection, true);
      field.addEventListener('keydown', event => {
        if (event.isComposing || composing || input.disabled) return;
        const focusedChip = event.target.closest?.('.attachment-ref-chip');
        if (focusedChip && ['Backspace', 'Delete'].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          removeMany([Number(focusedChip.dataset.attachmentNumber)]);
          return;
        }
        if (event.target.closest('.attachment-ref-chip') && [' ', 'Enter'].includes(event.key)) {
          locate(event); return;
        }
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (undo.length || redo.length)) {
          const key = event.key.toLowerCase();
          if (key === 'z' || key === 'y') {
            event.preventDefault(); revert(key === 'z' && !event.shiftKey);
          }
        }
      });
      field.addEventListener('beforeinput', event => {
        if (event.isComposing || composing || input.disabled) return;
        const type = event.inputType;
        if (field === input && !undo.length && !redo.length) return;
        if (type === 'historyUndo' || type === 'historyRedo') {
          event.preventDefault(); revert(type === 'historyUndo'); return;
        }
        if (field === surface) {
          if (type.startsWith('format')) { event.preventDefault(); return; }
          if (type === 'insertParagraph' || type === 'insertLineBreak') { event.preventDefault(); insert('\n'); return; }
          if (type === 'deleteContentBackward' || type === 'deleteContentForward') {
            const slot = selection();
            let offset = 0;
            for (const node of surface.childNodes) {
              const end = offset + read(node).length;
              if (node.dataset?.reference && (slot.start === slot.end
                ? (type === 'deleteContentBackward' ? end : offset) === slot.start
                : slot.start < end && slot.end > offset)) {
                event.preventDefault();
                const from = Math.min(offset, slot.start), to = Math.max(end, slot.end);
                insert('', { start: from, end: to });
                return;
              }
              offset = end;
            }
          }
        }
        remember();
      });
    }
    input.addEventListener('input', () => sync());
    input.addEventListener('input', () => onChange?.(input.value));
    sync();
    return { surface, active, sync, selection, focus, insert, remember, reset };
  }

  window.CamelliaAttachmentEditor = { create, decorate, clipboardContains };
})();
