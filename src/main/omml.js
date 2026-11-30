'use strict';

const MAX_DEPTH = 32;
const MAX_NODES = 4000;
const children = (node, name) => Array.from(node?.childNodes || [])
  .filter(item => item.nodeType === 1 && (!name || item.localName === name));
const child = (node, name) => children(node, name)[0];
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const valueOf = node => node
  ? node.hasAttribute('m:val') ? node.getAttribute('m:val') : node.getAttribute('val') ?? ''
  : '';
const group = html => `<mrow>${html || ''}</mrow>`;

function findMath(node) {
  if (!node) return null;
  if (node.localName === 'oMath' || node.localName === 'oMathPara') return node;
  for (const item of children(node)) {
    const found = findMath(item);
    if (found) return found;
  }
  return null;
}

function renderOmml(node) {
  const root = findMath(node);
  if (!root) return '';
  let count = 0;

  function content(input) {
    return children(input).map(item => render(item)).join('');
  }

  function token(run) {
    const text = children(run, 't').map(item => item.textContent).join('');
    if (!text) return '';
    const properties = child(run, 'rPr');
    const style = valueOf(child(properties, 'sty'));
    const normal = Boolean(child(properties, 'nor'));
    const variant = { b: 'bold', i: 'italic', bi: 'bold-italic', p: 'normal' }[style]
      || (normal ? 'normal' : '');
    const trimmed = text.trim();
    let tag = 'mtext';
    if (/^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(trimmed)) tag = 'mn';
    else if (/^[+\-−–=<>≤≥≠≈×÷·*/^_|(),.[\]{}:;!→←↔⇒⇔∈∉⊂⊃∪∩∞∂∇∑∏∫]$/u.test(trimmed)) tag = 'mo';
    else if (!normal && /^[A-Za-z\u0370-\u03ff]+$/.test(trimmed)) tag = 'mi';
    return `<${tag}${variant ? ` mathvariant="${variant}"` : ''}>${escape(text)}</${tag}>`;
  }

  function render(item, depth = 0) {
    if (!item || item.nodeType !== 1 || depth > MAX_DEPTH || ++count > MAX_NODES) return '';
    const name = item.localName;
    if (/Pr$/.test(name) && name !== 'oMathPara') return '';
    if (name === 'r') return token(item);
    if (name === 't') return `<mtext>${escape(item.textContent)}</mtext>`;
    if (name === 'sSub') {
      return `<msub>${group(content(child(item, 'e')))}${group(content(child(item, 'sub')))}</msub>`;
    }
    if (name === 'sSup') {
      return `<msup>${group(content(child(item, 'e')))}${group(content(child(item, 'sup')))}</msup>`;
    }
    if (name === 'sSubSup') {
      return `<msubsup>${group(content(child(item, 'e')))}${group(content(child(item, 'sub')))}${group(content(child(item, 'sup')))}</msubsup>`;
    }
    if (name === 'f') {
      const type = valueOf(child(child(item, 'fPr'), 'type'));
      const thickness = type === 'noBar' ? ' linethickness="0"' : '';
      return `<mfrac${thickness}>${group(content(child(item, 'num')))}${group(content(child(item, 'den')))}</mfrac>`;
    }
    if (name === 'rad') {
      const degree = child(item, 'deg');
      const hidden = valueOf(child(child(item, 'radPr'), 'degHide')) === '1';
      const body = group(content(child(item, 'e')));
      return degree && !hidden ? `<mroot>${body}${group(content(degree))}</mroot>` : `<msqrt>${body}</msqrt>`;
    }
    if (name === 'd') {
      const properties = child(item, 'dPr');
      const begin = child(properties, 'begChr');
      const end = child(properties, 'endChr');
      const separator = child(properties, 'sepChr');
      const opening = begin ? valueOf(begin) : '(';
      const closing = end ? valueOf(end) : ')';
      const between = separator ? valueOf(separator) : '|';
      const parts = children(item, 'e').map(entry => content(entry));
      return `<mrow><mo fence="true">${escape(opening)}</mo>${parts.join(`<mo>${escape(between)}</mo>`)}<mo fence="true">${escape(closing)}</mo></mrow>`;
    }
    if (name === 'nary') {
      const operator = valueOf(child(child(item, 'naryPr'), 'chr')) || '∑';
      const lower = group(content(child(item, 'sub')));
      const upper = group(content(child(item, 'sup')));
      const limits = children(child(item, 'sub')).length && children(child(item, 'sup')).length
        ? `<munderover><mo>${escape(operator)}</mo>${lower}${upper}</munderover>`
        : children(child(item, 'sub')).length ? `<munder><mo>${escape(operator)}</mo>${lower}</munder>`
          : children(child(item, 'sup')).length ? `<mover><mo>${escape(operator)}</mo>${upper}</mover>`
            : `<mo>${escape(operator)}</mo>`;
      return `<mrow>${limits}${group(content(child(item, 'e')))}</mrow>`;
    }
    if (name === 'func') {
      return `<mrow>${group(content(child(item, 'fName')))}<mo>&#x2061;</mo>${group(content(child(item, 'e')))}</mrow>`;
    }
    if (name === 'acc') {
      const mark = valueOf(child(child(item, 'accPr'), 'chr')) || '\u0302';
      const accents = { '\u0302': 'ˆ', '\u0303': '˜', '\u0304': '¯', '\u0307': '˙', '\u20d7': '→' };
      return `<mover accent="true">${group(content(child(item, 'e')))}<mo>${escape(accents[mark] || mark)}</mo></mover>`;
    }
    if (name === 'bar') {
      const position = valueOf(child(child(item, 'barPr'), 'pos'));
      return position === 'bot'
        ? `<munder accentunder="true">${group(content(child(item, 'e')))}<mo>_</mo></munder>`
        : `<mover accent="true">${group(content(child(item, 'e')))}<mo>¯</mo></mover>`;
    }
    if (name === 'limLow') {
      return `<munder>${group(content(child(item, 'e')))}${group(content(child(item, 'lim')))}</munder>`;
    }
    if (name === 'limUpp') {
      return `<mover>${group(content(child(item, 'e')))}${group(content(child(item, 'lim')))}</mover>`;
    }
    if (name === 'groupChr') {
      const properties = child(item, 'groupChrPr');
      const mark = valueOf(child(properties, 'chr')) || '⏟';
      const above = valueOf(child(properties, 'pos')) !== 'bot';
      return above
        ? `<mover>${group(content(child(item, 'e')))}<mo>${escape(mark)}</mo></mover>`
        : `<munder>${group(content(child(item, 'e')))}<mo>${escape(mark)}</mo></munder>`;
    }
    if (name === 'eqArr') {
      const rows = children(item, 'e').map(entry => `<mtr><mtd>${content(entry)}</mtd></mtr>`).join('');
      return `<mtable>${rows}</mtable>`;
    }
    if (name === 'matrix') {
      const rows = children(item, 'mr').map(row => '<mtr>'
        + children(row, 'e').map(entry => `<mtd>${content(entry)}</mtd>`).join('')
        + '</mtr>').join('');
      return `<mtable>${rows}</mtable>`;
    }
    if (name === 'phant') {
      const hidden = valueOf(child(child(item, 'phantPr'), 'show')) === '0';
      return hidden ? '' : content(item);
    }
    return content(item);
  }

  try {
    const body = render(root);
    return body ? `<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline">${body}</math>` : '';
  } catch {
    return '';
  }
}

module.exports = { renderOmml };
