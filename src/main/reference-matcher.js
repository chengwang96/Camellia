'use strict';

function referenceMatcher(terms) {
  const found = new Set(), root = new Map(), prefixes = new Set(), uuids = new Set();
  for (const term of terms) {
    if (!term) continue;
    if (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(term)) { uuids.add(term); continue; }
    prefixes.add([...term].slice(0, 8).join(''));
    let node = root;
    for (const character of term) {
      if (!node.has(character)) node.set(character, new Map());
      node = node.get(character);
    }
    node.term = term;
  }
  const patterns = [...prefixes].map(prefix => prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const expression = patterns.length ? new RegExp(patterns.join('|'), 'gu') : null;
  const uuid = /-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-/g;
  return {
    found,
    inspect(text, matches = found) {
      if (!text) return;
      if (uuids.size) {
        uuid.lastIndex = 0;
        let middle;
        while ((middle = uuid.exec(text))) {
          if (middle.index >= 8) {
            const id = text.slice(middle.index - 8, middle.index + 28);
            if (uuids.has(id)) matches.add(id);
          }
          uuid.lastIndex = middle.index + 1;
        }
      }
      if (!expression) return;
      expression.lastIndex = 0;
      let match;
      while ((match = expression.exec(text))) {
        let node = root;
        for (const character of text.slice(match.index)) {
          node = node.get(character);
          if (!node) break;
          if (node.term) matches.add(node.term);
        }
        expression.lastIndex = match.index + (text.codePointAt(match.index) > 0xffff ? 2 : 1);
      }
    },
  };
}

module.exports = { referenceMatcher };
