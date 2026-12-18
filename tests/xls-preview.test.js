'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeTree } = require('./test-fs.cjs');
const { previewKind } = require('../src/main/file-preview');
const { isOleWorkbook, readXlsPreview, extractXlsText } = require('../src/main/xls-preview');

// A real BIFF8 workbook cannot be hand-assembled as text, so the fixture is a
// small OLE2 `.xls` produced by xlwt with two sheets, a bold/filled header, a
// percentage number format, a merged range, a boolean and a numeric formula.
// It exercises the container walk and every record the reader decodes.
const FIXTURE = path.join(__dirname, 'fixtures', 'biff-sample.xls');
const BORDER_FIXTURE = path.join(__dirname, 'fixtures', 'biff-borders.xls');
const HIDDEN_FIXTURE = path.join(__dirname, 'fixtures', 'biff-hidden-sheets.xls');

function fixturePath(t, name, bytes) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-xls-'));
  t.after(() => removeTree(directory));
  const file = path.join(directory, name);
  fs.writeFileSync(file, bytes);
  return file;
}

test('legacy .xls is classified as a spreadsheet, not a preview-free document', () => {
  assert.equal(previewKind('ledger.XLS'), 'spreadsheet');
  assert.equal(previewKind('report.doc'), 'document');
  assert.equal(previewKind('deck.ppt'), 'document');
  assert.equal(previewKind('book.xlsm'), 'unsupported');
});

test('a non-OLE file of the same extension is rejected instead of mis-parsed', t => {
  const file = fixturePath(t, 'fake.xls', Buffer.from('this is not a workbook'));
  assert.equal(isOleWorkbook(file), false);
  assert.throws(() => readXlsPreview(file), /not a BIFF workbook/);
});

test('BIFF8 workbooks render cells, formats, merges and booleans', t => {
  const file = fixturePath(t, 'sample.xls', fs.readFileSync(FIXTURE));
  assert.equal(isOleWorkbook(file), true);
  const preview = readXlsPreview(file);
  assert.equal(preview.sections.length, 2);
  assert.equal(preview.sheets.length, 2);
  assert.ok(preview.html.includes('class="sheet"'));
  assert.ok(preview.html.includes('25.00%'));
  assert.ok(preview.html.includes('Merged cells'));
  assert.ok(preview.html.includes('colspan="2"') && preview.html.includes('rowspan="2"'));
  assert.ok(preview.html.includes('TRUE'));
  // The bold header keeps its Gray-25 fill, which proves the XF font index
  // (with Excel's placeholder font at index 4) and the BIFF8 colour table
  // both resolve to the right entry.
  assert.match(preview.html, /<td style="font-weight:700;background:#c0c0c0[^"]*">Completion<\/td>/);
  // General alignment follows Excel: the percentage number right-aligns and
  // the boolean centers; font heights render as point sizes.
  assert.match(preview.html, /text-align:right[^"]*">25\.00%<\//);
  assert.match(preview.html, /text-align:center[^"]*">TRUE<\//);
  assert.match(preview.html, /font-size:10pt/);
  assert.ok(extractXlsText(file).includes('Merged cells'));
});

test('BIFF8 XF border lines and palette colours render per side', t => {
  const preview = readXlsPreview(fixturePath(t, 'borders.xls', fs.readFileSync(BORDER_FIXTURE)));
  const html = preview.html;
  // Thin black box: all four sides resolve through the invariant palette.
  assert.match(html, /border-left:1px solid #000000/);
  assert.match(html, /border-right:1px solid #000000/);
  assert.match(html, /border-top:1px solid #000000/);
  assert.match(html, /border-bottom:1px solid #000000/);
  // Thick red top + double blue bottom; unstyled sides suppress the grid.
  assert.match(html, /border-top:3px solid #ff0000/);
  assert.match(html, /border-bottom:3px double #0000ff/);
  assert.match(html, /border-left:none/);
  // Dashed bright-green left + dotted yellow right.
  assert.match(html, /border-left:1px dashed #00ff00/);
  assert.match(html, /border-right:1px dotted #ffff00/);
  // Hair (1px solid) magenta top/bottom + medium (2px solid) cyan left/right.
  assert.match(html, /border-left:2px solid #00ffff/);
  assert.match(html, /border-top:1px solid #ff00ff/);
  // Plain cells carry no border CSS and keep the default preview grid.
  assert.match(html, /<td style="background:#fff;text-align:left[^"]*">Plain<\/td>/);
});

test('BIFF hidden sheets are skipped and embedded graphics get a placeholder note', t => {
  const preview = readXlsPreview(fixturePath(t, 'hidden.xls', fs.readFileSync(HIDDEN_FIXTURE)));
  // Visibility 0=visible, 1=hidden, 2=strongly hidden; only visible sheets surface.
  assert.deepEqual(preview.sections.map(section => section.title), ['Visible', 'Graphics']);
  assert.deepEqual(preview.sheets.map(sheet => sheet.title), ['Visible', 'Graphics']);
  assert.doesNotMatch(preview.html, /Should not appear/);
  const graphics = preview.sheets.find(sheet => sheet.title === 'Graphics');
  const visible = preview.sheets.find(sheet => sheet.title === 'Visible');
  assert.match(graphics.html, /sheet-note/);
  assert.doesNotMatch(visible.html, /sheet-note/);
  assert.match(preview.html, /Charts and images are not shown in this preview\./);
});
