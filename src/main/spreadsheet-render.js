'use strict';

const SSF = require('ssf');
const descendants = (node, name) => Array.from(node?.getElementsByTagName('*') || []).filter(child => child.localName === name);
const children = (node, name) => Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 && child.localName === name);
const first = (node, name) => descendants(node, name)[0];
const attr = (node, name) => node?.getAttribute(name) || '';
const numeric = (value, fallback = 0) => value !== '' && Number.isFinite(Number(value)) ? Number(value) : fallback;
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
// SpreadsheetML boolean properties are enabled unless explicitly val="0"/false/none.
const enabled = (node, name) => {
  const item = first(node, name);
  return Boolean(item) && !['0', 'false', 'none'].includes(attr(item, 'val').toLowerCase());
};

// Legacy indexed colour palette (the same 64-entry table BIFF uses). Index 64
// is the system foreground and 65 the system background.
const INDEXED_PALETTE = [
  [0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 0, 255], [0, 255, 255],
  [128, 0, 0], [0, 128, 0], [0, 0, 128], [128, 128, 0], [128, 0, 128], [0, 128, 128], [192, 192, 192], [128, 128, 128],
  [153, 153, 255], [153, 51, 102], [255, 255, 204], [204, 255, 255], [102, 0, 102], [255, 128, 128], [0, 102, 204], [204, 204, 255],
  [0, 0, 128], [255, 0, 255], [255, 255, 0], [0, 255, 255], [128, 0, 128], [128, 0, 0], [0, 128, 128], [0, 0, 255],
  [0, 204, 255], [204, 255, 255], [204, 255, 204], [255, 255, 153], [153, 204, 255], [255, 153, 204], [204, 153, 255], [255, 204, 153],
  [51, 102, 255], [51, 204, 204], [153, 204, 0], [255, 204, 0], [255, 153, 0], [255, 102, 0], [102, 102, 153], [150, 150, 150],
  [0, 51, 102], [51, 153, 102], [0, 51, 0], [51, 51, 0], [153, 51, 0], [153, 51, 102], [51, 51, 153], [51, 51, 51],
];
// Theme indices used by <color theme="N"/> (lt1, dk1, lt2, dk2, acc1-6,
// hlink, folHlink) map to a:clrScheme child order (dk1, lt1, dk2, lt2, …).
const THEME_MAP = [1, 0, 3, 2, 4, 5, 6, 7, 8, 9, 10, 11];
const DEFAULT_THEME = [
  [255, 255, 255], [0, 0, 0], [231, 230, 230], [68, 84, 106],
  [68, 114, 196], [237, 125, 49], [165, 165, 165], [255, 192, 0],
  [91, 155, 213], [112, 173, 71], [5, 99, 193], [149, 79, 114],
];
const hexOf = ([r, g, b]) => '#' + [r, g, b].map(value => value.toString(16).padStart(2, '0')).join('');
// OOXML tint mixes toward white (positive) or black (negative) in sRGB.
const tinted = ([r, g, b], tint) => !tint ? [r, g, b] : [r, g, b].map(c =>
  Math.max(0, Math.min(255, Math.round(tint > 0 ? c + (255 - c) * tint : c * (1 + tint)))));
function resolveColor(node, theme) {
  if (!node) return '';
  const rgb = attr(node, 'rgb');
  if (/^[a-f\d]{6}$/i.test(rgb.slice(-6))) return '#' + rgb.slice(-6).toLowerCase();
  const indexed = numeric(attr(node, 'indexed'), -1);
  if (indexed === 64) return '#000000';
  if (indexed === 65) return '#ffffff';
  if (indexed >= 0 && indexed < 64) return hexOf(INDEXED_PALETTE[indexed]);
  const themeIndex = numeric(attr(node, 'theme'), -1);
  if (themeIndex >= 0 && themeIndex < 12 && theme.length) {
    return hexOf(tinted(theme[themeIndex], parseFloat(attr(node, 'tint')) || 0));
  }
  return '';
}
function parseTheme(document) {
  if (!document) return DEFAULT_THEME;
  const entries = Array.from(first(document, 'clrScheme')?.childNodes || []).filter(node => node.nodeType === 1);
  return THEME_MAP.map(index => {
    const entry = entries[index];
    const hex = attr(first(entry, 'srgbClr'), 'val') || attr(first(entry, 'sysClr'), 'lastClr');
    const match = /^([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex || '');
    return match ? [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)] : [0, 0, 0];
  });
}

const BORDER_STYLES = {
  thin: '1px solid', medium: '2px solid', thick: '3px solid',
  dashed: '1px dashed', dotted: '1px dotted', double: '3px double',
  hair: '1px solid', mediumDashed: '2px dashed',
  dashDot: '1px dashed', mediumDashDot: '2px dashed',
  dashDotDot: '1px dashed', mediumDashDotDot: '2px dashed', slantDashDot: '1px dashed',
};
function borderSide(node, name, theme) {
  const element = first(node, name);
  const style = attr(element, 'style');
  if (!element || !style || !BORDER_STYLES[style]) return null;
  return { style, color: resolveColor(first(element, 'color'), theme) || '#000000' };
}
function borderCss(border) {
  if (!border) return '';
  const sides = [['left', 'border-left'], ['right', 'border-right'], ['top', 'border-top'], ['bottom', 'border-bottom']];
  if (!sides.some(([side]) => border[side])) return '';
  // A border definition with any styled side fully controls the cell edge, so
  // unstyled sides suppress the default preview grid on that edge.
  return sides.map(([side, prop]) => {
    const entry = border[side];
    return entry ? `${prop}:${BORDER_STYLES[entry.style]} ${entry.color}` : prop + ':none';
  }).join(';');
}
const columnName = column => column < 26 ? String.fromCharCode(65 + column) : 'A' + String.fromCharCode(65 + column - 26);
function reference(value) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value);
  if (!match) return null;
  return { column: [...match[1]].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1, row: Number(match[2]) - 1 };
}

async function renderSheets(reader, sections) {
  const { xml, relationships } = reader;
  const styles = await xml('xl/styles.xml', true);
  const theme = parseTheme(await xml('xl/theme/theme1.xml', true));
  const fonts = children(first(styles, 'fonts'), 'font'), fills = children(first(styles, 'fills'), 'fill');
  const borders = children(first(styles, 'borders'), 'border').map(node => ({
    left: borderSide(node, 'left', theme), right: borderSide(node, 'right', theme),
    top: borderSide(node, 'top', theme), bottom: borderSide(node, 'bottom', theme),
  }));
  const formats = new Map(descendants(styles, 'numFmt').map(item => [attr(item, 'numFmtId'), attr(item, 'formatCode')]));
  const cellStyles = children(first(styles, 'cellXfs'), 'xf');
  const workbook = await xml('xl/workbook.xml');
  const date1904 = ['1', 'true'].includes(attr(first(workbook, 'workbookPr'), 'date1904'));
  const relations = await relationships('xl/workbook.xml');
  // Keep this filter aligned with office-preview's section loop so sheets[index]
  // matches sections[index]. Hidden and veryHidden sheets are dropped entirely.
  const sheets = descendants(workbook, 'sheet').slice(0, 30)
    .filter(sheet => relations.has(attr(sheet, 'r:id')) && !['hidden', 'veryHidden'].includes(attr(sheet, 'state')));
  const result = [];
  for (const [index, section] of sections.entries()) {
    const document = await xml(relations.get(attr(sheets[index], 'r:id')));
    const sourceCells = new Map(descendants(document, 'c').map(cell => [attr(cell, 'r'), cell]));
    const sourceRows = new Map(descendants(document, 'row').map(row => [numeric(attr(row, 'r')), row]));
    const values = new Map(section.rows.map(row => [Number(row.number), row.cells]));
    const merges = [];
    let columnCount = Math.max(1, ...section.rows.map(row => row.cells.length));
    let rowCount = Math.min(300, Math.max(1, ...section.rows.map(row => numeric(row.number))));
    for (const merge of descendants(document, 'mergeCell').slice(0, 10000)) {
      const parts = attr(merge, 'ref').split(':');
      const start = reference(parts[0]), end = reference(parts[1] || parts[0]);
      if (!start || !end || start.column >= 50 || start.row >= 300 || end.column < start.column || end.row < start.row) continue;
      end.column = Math.min(49, end.column); end.row = Math.min(299, end.row);
      merges.push({ start, end });
      columnCount = Math.max(columnCount, end.column + 1); rowCount = Math.max(rowCount, end.row + 1);
    }
    columnCount = Math.min(50, columnCount);
    // Excel's default column width is 8.43 characters (~64px) and the default
    // row height is 15pt (~20px); sheetFormatPr overrides both per sheet.
    const formatPr = first(document, 'sheetFormatPr');
    const defaultColWidth = numeric(attr(formatPr, 'defaultColWidth'), 8.43);
    const defaultRowHeight = numeric(attr(formatPr, 'defaultRowHeight'), 15);
    const defaultWidth = Math.round(Math.max(20, Math.min(600, defaultColWidth * 7 + 5)));
    const widths = Array(columnCount).fill(defaultWidth), hidden = new Set();
    for (const column of descendants(document, 'col')) {
      const start = Math.max(0, numeric(attr(column, 'min'), 1) - 1), end = Math.min(columnCount, numeric(attr(column, 'max')));
      for (let offset = start; offset < end; offset++) {
        widths[offset] = Math.round(Math.max(20, Math.min(600, numeric(attr(column, 'width'), defaultColWidth) * 7 + 5)));
        if (attr(column, 'hidden') === '1') hidden.add(offset);
      }
    }
    const pane = first(document, 'pane');
    const frozen = /^frozen/.test(attr(pane, 'state'));
    const frozenRows = frozen ? Math.min(rowCount, numeric(attr(pane, 'ySplit'))) : 0;
    const frozenColumns = frozen ? Math.min(columnCount, numeric(attr(pane, 'xSplit'))) : 0;
    const covered = new Set(), anchors = new Map();
    let mergeBudget = 300 * 50;
    for (const merge of merges) {
      const key = `${merge.start.row}:${merge.start.column}`;
      if (covered.has(key)) continue;
      const area = (merge.end.row - merge.start.row + 1) * (merge.end.column - merge.start.column + 1);
      if (area > mergeBudget) break;
      mergeBudget -= area;
      anchors.set(key, merge);
      for (let row = merge.start.row; row <= merge.end.row; row++) for (let column = merge.start.column; column <= merge.end.column; column++) {
        if (row !== merge.start.row || column !== merge.start.column) covered.add(`${row}:${column}`);
      }
    }
    const tableWidth = 48 + widths.filter((_, column) => !hidden.has(column)).reduce((total, width) => total + width, 0);
    let html = `<section class="sheet"><h2>${escape(section.title)}</h2><table style="table-layout:fixed;width:${tableWidth}px"><colgroup><col style="width:48px">`;
    html += widths.map((width, column) => `<col style="width:${width}px;${hidden.has(column) ? 'display:none' : ''}">`).join('') + '</colgroup><thead><tr><th style="position:sticky;left:0;z-index:2"></th>';
    let columnLeft = 48;
    html += widths.map((width, column) => {
      const sticky = column < frozenColumns ? `position:sticky;left:${columnLeft}px;z-index:1;` : '';
      if (!hidden.has(column)) columnLeft += width;
      return `<th style="min-width:${width}px;${hidden.has(column) ? 'display:none;' : ''}${sticky}">${columnName(column)}</th>`;
    }).join('') + '</tr></thead><tbody>';
    let top = 32;
    for (let row = 0; row < rowCount; row++) {
      const rowNode = sourceRows.get(row + 1);
      const height = Math.round(Math.max(12, Math.min(600, numeric(attr(rowNode, 'ht'), defaultRowHeight) * 4 / 3)));
      const hiddenRow = attr(rowNode, 'hidden') === '1';
      html += `<tr style="height:${height}px;${hiddenRow ? 'display:none' : ''}"><th scope="row"${row < frozenRows ? ` style="position:sticky;left:0;z-index:4;top:${top}px"` : ''}>${row + 1}</th>`;
      let left = 48;
      for (let column = 0; column < columnCount; column++) {
        const key = `${row}:${column}`;
        if (covered.has(key)) { if (!hidden.has(column)) left += widths[column]; continue; }
        const cell = sourceCells.get(columnName(column) + (row + 1));
        const style = cellStyles[numeric(attr(cell, 's'))], font = fonts[numeric(attr(style, 'fontId'))];
        const fill = resolveColor(first(fills[numeric(attr(style, 'fillId'))], 'fgColor'), theme);
        const ink = resolveColor(first(font, 'color'), theme);
        const border = borderCss(borders[numeric(attr(style, 'borderId'))]);
        const alignment = first(style, 'alignment');
        let value = values.get(row + 1)?.[column] || '';
        const type = attr(cell, 't');
        const numericCell = (!type || type === 'n') && value !== '' && Number.isFinite(Number(value));
        const horizontal = attr(alignment, 'horizontal'), vertical = attr(alignment, 'vertical');
        // Excel's General alignment: numbers/dates right, text left, booleans
        // and errors centered. Explicit horizontal alignment always wins.
        const textAlign = ['left', 'center', 'right', 'justify'].includes(horizontal) ? horizontal
          : horizontal === 'centerContinuous' ? 'center'
          : type === 'b' || type === 'e' ? 'center'
          : numericCell ? 'right' : 'left';
        const decoration = [enabled(font, 'u') ? 'underline' : '', enabled(font, 'strike') ? 'line-through' : ''].filter(Boolean).join(' ');
        const size = numeric(attr(first(font, 'sz'), 'val'), 0);
        const css = [enabled(font, 'b') ? 'font-weight:700' : '', enabled(font, 'i') ? 'font-style:italic' : '', ink ? 'color:' + ink : '', 'background:' + (fill || '#fff'),
          border,
          'text-align:' + textAlign,
          ['top', 'center', 'bottom'].includes(vertical) ? 'vertical-align:' + (vertical === 'center' ? 'middle' : vertical) : '',
          attr(alignment, 'wrapText') === '1' ? 'white-space:pre-wrap' : 'white-space:pre', hidden.has(column) ? 'display:none' : '',
          size > 0 ? 'font-size:' + size + 'pt' : '', decoration ? 'text-decoration:' + decoration : ''];
        const frozenRow = row < frozenRows, frozenColumn = column < frozenColumns;
        if (frozenRow || frozenColumn) {
          const zIndex = frozenRow && frozenColumn ? 4 : frozenRow ? 3 : 2;
          css.push('position:sticky', `z-index:${zIndex}`, frozenRow ? `top:${top}px` : '', frozenColumn ? `left:${left}px` : '');
        }
        if (numericCell) {
          const id = attr(style, 'numFmtId') || '0';
          try { value = SSF.format(formats.get(id) || Number(id), Number(value), { date1904 }); } catch {}
        }
        const merge = anchors.get(key);
        html += `<td${merge ? ` rowspan="${merge.end.row - row + 1}" colspan="${merge.end.column - column + 1}"` : ''} style="${css.filter(Boolean).join(';')}">${escape(value)}</td>`;
        if (!hidden.has(column)) left += widths[column];
      }
      html += '</tr>'; if (!hiddenRow) top += height;
    }
    html += '</tbody></table>';
    // Drawing/legacyDrawing/picture/oleObjects carry charts, images and embedded
    // objects none of which the preview rasterizes; say so instead of silently
    // dropping them.
    const hasGraphics = ['drawing', 'legacyDrawing', 'picture', 'oleObjects'].some(name => first(document, name));
    if (hasGraphics) html += '<p class="sheet-note">Charts and images are not shown in this preview.</p>';
    html += '</section>';
    result.push({ title: section.title, html });
  }
  return result;
}

module.exports = { renderSheets };
