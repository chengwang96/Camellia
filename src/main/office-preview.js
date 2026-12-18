'use strict';

const path = require('node:path');
const fs = require('node:fs');
const unzipper = require('unzipper');
const { DOMParser } = require('@xmldom/xmldom');
const { renderOfficeDocument } = require('./office-render');
const { wordPreview } = require('./word-preview');

const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const children = (node, name) => Array.from(node.childNodes || []).filter(child => child.nodeType === 1 && child.localName === name);
const descendants = (node, name) => Array.from(node.getElementsByTagName('*')).filter(child => child.localName === name);
const runs = node => descendants(node, 't').map(part => part.textContent).join('');

async function readOfficePreview(filePath, kind, language = 'en', { source = null, wordSource = null, comments = false, html = true } = {}) {
  if (!['word', 'presentation', 'spreadsheet'].includes(kind)) throw new Error('Unsupported Office preview format.');
  if (fs.statSync(filePath).size > 100 * 1024 * 1024) throw new Error('This Office file is too large to preview.');
  const archive = source ? await unzipper.Open.buffer(source) : await unzipper.Open.file(filePath);
  if (archive.files.length > 10000) throw new Error('This Office file is too large to preview.');
  const entries = new Map(archive.files.map(entry => [entry.path, entry]));
  const documents = new Map();
  const buffers = new Map();
  const images = new Map();
  let bytesRead = 0;
  let imageBytes = 0;
  async function bytes(name, optional = false) {
    if (buffers.has(name)) return buffers.get(name);
    const entry = entries.get(name);
    if (!entry) {
      if (optional) return null;
      throw new Error('The Office file is missing ' + name);
    }
    if (entry.uncompressedSize > MAX_PART_BYTES) throw new Error('This Office file is too large to preview.');
    const chunks = [];
    let size = 0;
    for await (const chunk of entry.stream()) {
      size += chunk.length; bytesRead += chunk.length;
      if (size > MAX_PART_BYTES || bytesRead > MAX_TOTAL_BYTES) throw new Error('This Office file is too large to preview.');
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    buffers.set(name, data);
    return data;
  }
  async function xml(name, optional = false) {
    if (documents.has(name)) return documents.get(name);
    const data = await bytes(name, optional);
    if (!data) return null;
    const source = data.toString('utf8');
    if (name === 'word/document.xml' && wordSource) wordSource.content = source;
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('Unsupported Office XML declaration.');
    const document = new DOMParser({ onError(level, message) { if (level !== 'warning') throw new Error(message); } }).parseFromString(source, 'text/xml');
    documents.set(name, document);
    return document;
  }
  async function image(name) {
    if (images.has(name)) return images.get(name);
    // PowerPoint and Visio embed SVG, TIFF and EMF/WMF; the browser can render
    // the first two inline, while EMF/WMF stay listed as an unsupported image.
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.tif': 'image/tiff', '.tiff': 'image/tiff' }[path.posix.extname(name).toLowerCase()];
    if (!mime) { images.set(name, ''); return ''; }
    const data = await bytes(name, true);
    const source = data ? `data:${mime};base64,${data.toString('base64')}` : '';
    // The image budget bounds how much media one preview embeds; exceeding it
    // drops later pictures instead of failing the whole document.
    imageBytes += source.length;
    const kept = imageBytes <= MAX_TOTAL_BYTES ? source : '';
    images.set(name, kept);
    return kept;
  }
  async function relationships(base, optional = false) {
    const document = await xml(path.posix.join(path.posix.dirname(base), '_rels', path.posix.basename(base) + '.rels'), optional);
    if (!document) return new Map();
    return new Map(descendants(document, 'Relationship').filter(node => node.getAttribute('TargetMode') !== 'External')
      .map(node => {
        const target = node.getAttribute('Target');
        return [node.getAttribute('Id'), path.posix.normalize(target.startsWith('/') ? target : path.posix.join(path.posix.dirname(base), target)).replace(/^\//, '')];
      }));
  }
  const sections = [];
  let truncated = false;
  if (kind === 'word') {
    const document = await xml('word/document.xml');
    const paragraphs = descendants(document, 'p');
    truncated = paragraphs.length > 2000;
    sections.push({ title: '', paragraphs: paragraphs.slice(0, 2000).map(runs) });
  } else if (kind === 'presentation') {
    const document = await xml('ppt/presentation.xml');
    const relations = await relationships('ppt/presentation.xml');
    const slides = descendants(document, 'sldId');
    truncated = slides.length > 100;
    for (const [index, slide] of slides.slice(0, 100).entries()) {
      const target = relations.get(slide.getAttribute('r:id'));
      if (!target) continue;
      const content = await xml(target);
      const paragraphs = descendants(content, 'p');
      truncated ||= paragraphs.length > 500;
      sections.push({ title: String(index + 1), paragraphs: paragraphs.slice(0, 500).map(runs) });
    }
  } else {
    const document = await xml('xl/workbook.xml');
    const relations = await relationships('xl/workbook.xml');
    const strings = await xml('xl/sharedStrings.xml', true);
    const shared = strings ? descendants(strings, 'si').map(runs) : [];
    const sheets = descendants(document, 'sheet');
    truncated = sheets.length > 30;
    for (const sheet of sheets.slice(0, 30)) {
      const target = relations.get(sheet.getAttribute('r:id'));
      // Hidden and veryHidden sheets stay out of the worksheet list entirely.
      if (!target || ['hidden', 'veryHidden'].includes(sheet.getAttribute('state') || '')) continue;
      const content = await xml(target);
      const sourceRows = descendants(content, 'row');
      truncated ||= sourceRows.length > 300 || sourceRows.some(row => Number(row.getAttribute('r')) > 300);
      truncated ||= descendants(content, 'mergeCell').some(merge => {
        const end = /:([A-Z]+)(\d+)$/.exec(merge.getAttribute('ref'));
        return end && (Number(end[2]) > 300 || [...end[1]].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) > 50);
      });
      const rows = sourceRows.filter(row => Number(row.getAttribute('r')) >= 1 && Number(row.getAttribute('r')) <= 300).slice(0, 300).map(row => {
        const values = [];
        for (const cell of children(row, 'c')) {
          const reference = /^([A-Z]+)\d+$/.exec(cell.getAttribute('r'));
          const column = reference ? [...reference[1]].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0) - 1 : values.length;
          if (column >= 50) { truncated = true; continue; }
          const value = children(cell, 'v')[0]?.textContent || '';
          const type = cell.getAttribute('t');
          const formula = children(cell, 'f')[0]?.textContent;
          values[column] = type === 's' ? shared[Number(value)] || '' : type === 'inlineStr' ? runs(cell)
            : type === 'b' ? (value === '1' ? 'TRUE' : 'FALSE') : value || (formula ? '=' + formula : '');
        }
        return { number: row.getAttribute('r'), cells: Array.from(values, value => value || '') };
      });
      sections.push({ title: sheet.getAttribute('name'), rows });
    }
  }
  const sheets = [];
  const reader = { xml, relationships, image, sheets, truncated: false };
  // The simple HTML document and docx-preview output are independent fallbacks.
  // Callers that already know Word can supply the PDF skip both, so opening a
  // normal DOCX does not parse and rasterize the package three times.
  const simpleHtml = html ? await renderOfficeDocument(kind, reader, sections) : '';
  // Comment mode needs only the docx-preview component, not the simple text
  // table, so it passes html:false without suppressing wordHtml.
  const wordHtml = kind === 'word' && (html || comments)
    ? await wordPreview(entries, bytes, xml, language, { comments }) : undefined;
  const commentCount = kind === 'word' ? await readCommentCount(entries, bytes) : 0;
  return { sections, truncated: truncated || reader.truncated, html: simpleHtml, wordHtml, sheets, commentCount };
}

async function readCommentCount(entries, bytes) {
  const entry = entries.get('word/comments.xml');
  if (!entry) return 0;
  try {
    const source = (await bytes('word/comments.xml')).toString('utf8');
    return (source.match(/<w:comment\b/g) || []).length;
  } catch { return 0; }
}

module.exports = { readOfficePreview };
