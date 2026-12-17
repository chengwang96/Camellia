'use strict';

// Draft references follow a file's identity. Only the serialized text, the
// engine and the transcript use message-local attachment numbers.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CamelliaAttachmentReferences = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  const referencePattern = /\[Attachment #(\d+)\]|【附件\s*#?(\d+)】|\[附件\s*#?(\d+)\]/gi;
  const promptReference = number => '[Attachment #' + number + ']';

  // Reserve saved numbers before filling in missing/duplicate metadata. Old
  // messages can legitimately start at 2 or have gaps.
  function numbered(files) {
    const items = [], used = new Set();
    for (const file of files || []) {
      if (!file) continue;
      let number = Number(file.attachmentNumber);
      if (!Number.isSafeInteger(number) || number < 1 || used.has(number)) number = 0;
      else used.add(number);
      items.push({ file, number });
    }
    let next = 1;
    for (const item of items) {
      if (item.number) continue;
      while (used.has(next)) next++;
      item.number = next++;
    }
    return items;
  }

  function tokenize(text, files) {
    const known = new Map(numbered(files).map(item => [item.number, item.file]));
    const parts = [];
    let last = 0;
    const source = String(text || '');
    for (const match of source.matchAll(referencePattern)) {
      const number = Number(match[1] || match[2] || match[3]);
      const file = known.get(number);
      if (!file) continue;
      if (match.index > last) parts.push({ type: 'text', text: source.slice(last, match.index) });
      parts.push({ type: 'reference', number, file, text: match[0] });
      last = match.index + match[0].length;
    }
    if (last < source.length) parts.push({ type: 'text', text: source.slice(last) });
    return parts;
  }

  // Resolve all mentions against the old list before assigning new numbers.
  function rebase(text, before, after, offset = 0) {
    const key = file => file.attachmentId || file;
    const positions = new Map(after.map((file, i) => [key(file), offset + i + 1]));
    return tokenize(text, before).map(part => {
      if (part.type === 'text') return part.text;
      const number = positions.get(key(part.file));
      return number ? promptReference(number) : '';
    }).join('');
  }

  return { promptReference, numbered, tokenize, rebase };
});
