'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { removeTree } = require('./test-fs.cjs');
const JSZip = require('jszip');
const { readOfficePreview } = require('../src/main/office-preview');
const { previewKind } = require('../src/main/file-preview');
const { readDocxEdit, saveDocxEdit, saveDocxStructure, readDocxCellPreview } = require('../src/main/docx-edit');
const { createHarness } = require('./main-process-harness.cjs');

function archive(t, parts) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-office-'));
  t.after(() => removeTree(directory));
  const local = [], central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const filename = Buffer.from(name), data = Buffer.from(text);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22); header.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(filename.length, 28); entry.writeUInt32LE(offset, 42);
    local.push(header, filename, data); central.push(entry, filename);
    offset += header.length + filename.length + data.length;
  }
  const directoryBytes = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(directoryBytes.length, 12); end.writeUInt32LE(offset, 16);
  const file = path.join(directory, 'office.zip');
  fs.writeFileSync(file, Buffer.concat([...local, directoryBytes, end]));
  return file;
}

test('Office formats are previewable without treating legacy binaries as text', () => {
  assert.equal(previewKind('report.DOCX'), 'word');
  assert.equal(previewKind('slides.pptx'), 'presentation');
  assert.equal(previewKind('data.xlsx'), 'spreadsheet');
  // BIFF .xls is OLE2 rather than ZIP, but the dedicated reader decodes it, so
  // it previews as a spreadsheet. Legacy Word/PowerPoint OLE binaries cannot
  // be parsed like their ZIP-based successors, but they are still real
  // deliverables and must not be discarded as noise.
  assert.equal(previewKind('ledger.XLS'), 'spreadsheet');
  assert.equal(previewKind('report.doc'), 'document');
  assert.equal(previewKind('deck.ppt'), 'document');
  assert.equal(previewKind('archive.zip'), 'unsupported');
});

test('Word content is extracted as inert text', async t => {
  const file = archive(t, { 'word/document.xml': '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>报告 &lt;script&gt;</w:t></w:r></w:p></w:body></w:document>' });
  const result = await readOfficePreview(file, 'word');
  assert.deepEqual(result.sections[0].paragraphs, ['报告 <script>']);
  assert.match(result.html, /报告 &lt;script&gt;/);
  assert.doesNotMatch(result.html, /<script>/);
});

test('Word fallbacks skip unused HTML and report the paragraph limit', async t => {
  const body = Array.from({ length: 2001 }, (_, index) => `<w:p><w:r><w:t>Paragraph ${index}</w:t></w:r></w:p>`).join('');
  const file = archive(t, { 'word/document.xml': `<w:document xmlns:w="word"><w:body>${body}</w:body></w:document>` });
  const skipped = await readOfficePreview(file, 'word', 'en', { html: false });
  assert.equal(skipped.html, '');
  assert.equal(skipped.wordHtml, undefined);
  assert.equal(skipped.sections[0].paragraphs.length, 2000);
  assert.equal(skipped.truncated, true);
  const fallback = await readOfficePreview(file, 'word');
  assert.match(fallback.html, /Paragraph 1999/);
  assert.equal(fallback.truncated, true);
});

test('Word preview renders headings, bold runs, tables and embedded images', async t => {
  const file = archive(t, {
    'word/document.xml': '<w:document xmlns:w="word" xmlns:a="drawing" xmlns:r="rel"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Report</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:drawing><a:blip r:embed="picture"/></w:drawing></w:r></w:p></w:body></w:document>',
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="picture" Target="media/image.png"/></Relationships>',
    'word/media/image.png': 'image-fixture',
  });
  const { html } = await readOfficePreview(file, 'word');
  assert.match(html, /<h1[^>]*><span style="font-weight:700">Report/);
  assert.match(html, /<table><tr><td[^>]*><p[^>]*><span[^>]*>Value/);
  assert.match(html, /src="data:image\/png;base64,/);
});

test('Word preview renders VML pictures from a legacy .doc conversion', async t => {
  const file = archive(t, {
    'word/document.xml': '<w:document xmlns:w="word" xmlns:r="rel" xmlns:v="vml"><w:body><w:p><w:r>'
      + '<w:pict><v:shape style="width:150pt;height:75pt"><v:imagedata r:id="picture"/></v:shape></w:pict>'
      + '</w:r></w:p></w:body></w:document>',
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="picture" Target="media/image.png"/></Relationships>',
    'word/media/image.png': 'image-fixture',
  });
  const { html } = await readOfficePreview(file, 'word');
  assert.match(html, /src="data:image\/png;base64,/);
  // Word writes the shape size in points; the preview converts it to pixels.
  assert.match(html, /width:200px;height:100px/);
});

test('slides render positioned shapes with scaled text and embedded pictures', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="914400" y="514350"/><a:ext cx="4572000" cy="2571750"/></a:xfrm><a:solidFill><a:srgbClr val="123456"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2400" b="1"/><a:t>Slide title</a:t></a:r></a:p></p:txBody></p:sp><p:pic><p:blipFill><a:blip r:embed="picture"/></p:blipFill></p:pic></p:spTree></p:cSld></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="picture" Target="../media/image.png"/></Relationships>',
    'ppt/media/image.png': 'image-fixture',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /class="slide"/);
  assert.match(html, /left:10%;top:10%;width:50%;height:50%/);
  assert.match(html, /background:#123456/);
  assert.match(html, /font-weight:700;font-size:[\d.]+cqw/);
  assert.match(html, /Slide title/);
  assert.match(html, /src="data:image\/png;base64,/);
});

test('slides honor explicit DrawingML false formatting', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:rPr sz="2400" b="1" i="0"><a:latin typeface="Times New Roman"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>Slanted?</a:t></a:r><a:r><a:rPr sz="1200" b="0" i="0"/><a:t>Plain</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  const title = /<span style="([^"]*)">Slanted\?<\/span>/.exec(html)?.[1] || '';
  const body = /<span style="([^"]*)">Plain<\/span>/.exec(html)?.[1] || '';
  assert.match(title, /font-weight:700/);
  assert.doesNotMatch(title, /font-style:italic/);
  assert.match(title, /font-family:Times New Roman,Microsoft YaHei,Arial,sans-serif/);
  assert.doesNotMatch(body, /font-weight:700/);
  assert.doesNotMatch(body, /font-style:italic/);
});

test('slides render PowerPoint OMML equations with a plain-text fallback', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:p>'
      + '<mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath>'
      + '<m:sSub><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sub><m:r><m:rPr><m:nor/></m:rPr><m:t>imag</m:t></m:r></m:sub></m:sSub>'
      + '<m:r><m:t> = </m:t></m:r>'
      + '<m:f><m:num><m:r><m:t>1</m:t></m:r></m:num><m:den><m:r><m:t>2</m:t></m:r></m:den></m:f>'
      + '<m:acc><m:accPr><m:chr m:val="&#x302;"/></m:accPr><m:e><m:r><m:t>I</m:t></m:r></m:e></m:acc>'
      + '</m:oMath></a14:m></mc:Choice><mc:Fallback><a:r><a:t>FALLBACK_FORMULA</a:t></a:r></mc:Fallback></mc:AlternateContent>'
      + '</a:p><a:p><mc:AlternateContent><mc:Choice Requires="a14"><a14:m/></mc:Choice><mc:Fallback><a:r><a:t>FALLBACK_TEXT</a:t></a:r></mc:Fallback></mc:AlternateContent></a:p>'
      + '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /<span class="office-math"/);
  assert.match(html, /<math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="inline">/);
  assert.match(html, /<msub>/);
  assert.match(html, /<mfrac>/);
  assert.match(html, /<mover accent="true">/);
  assert.match(html, />FALLBACK_TEXT</);
  assert.doesNotMatch(html, /FALLBACK_FORMULA/);
});

test('slides render custom geometry paths and zero-height connectors', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree>'
      + '<p:sp><p:nvSpPr><p:cNvPr id="1" name="Curve"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm><a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="100"/></a:moveTo><a:lnTo><a:pt x="50" y="0"/></a:lnTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom><a:noFill/><a:ln w="1000"><a:solidFill><a:srgbClr val="654321"/></a:solidFill><a:prstDash val="dash"/></a:ln></p:spPr><p:txBody><a:p/></p:txBody></p:sp>'
      + '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="2" name="Arrow"/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="100" y="500"/><a:ext cx="300" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="10"><a:solidFill><a:srgbClr val="abcdef"/></a:solidFill><a:prstDash val="dash"/><a:headEnd type="none"/><a:tailEnd type="triangle" len="lg" w="sm"/></a:ln></p:spPr></p:cxnSp>'
      + '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="3" name="Dotted"/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="100" y="600"/><a:ext cx="300" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="10"><a:solidFill><a:srgbClr val="fedcba"/></a:solidFill><a:prstDash val="sysDot"/></a:ln></p:spPr></p:cxnSp>'
      + '<p:sp><p:nvSpPr><p:cNvPr id="4" name="Dashed frame"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="700"/><a:ext cx="200" cy="100"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="1000"><a:solidFill><a:srgbClr val="123456"/></a:solidFill><a:prstDash val="dash"/></a:ln></p:spPr></p:sp>'
      + '<p:sp><p:nvSpPr><p:cNvPr id="5" name="Rounded frame"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="800"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 15000"/></a:avLst></a:prstGeom><a:noFill/></p:spPr></p:sp>'
      + '</p:spTree></p:cSld></p:sld>',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /class="shape custom-geometry"/);
  assert.match(html, /<path d="M0 100 L50 0 L100 100 Z" fill="none" stroke="#654321" stroke-width="1000" stroke-dasharray="40 30"/);
  assert.match(html, /class="connector"[^>]*height:1\.2cqw[^>]*translateY\(-50%\)/);
  assert.match(html, /<line x1="0%" y1="50%" x2="100%" y2="50%"/);
  assert.match(html, /stroke-dasharray="4cqw 3cqw"/);
  assert.match(html, /<marker id="line-1-2-tail"[^>]*markerWidth="5" markerHeight="2"/);
  assert.doesNotMatch(html, /line-1-2-head/);
  assert.match(html, /marker-end="url\(#line-1-2-tail\)"/);
  assert.match(html, /stroke-dasharray="1cqw 1cqw"/);
  assert.match(html, /outline:[^;"]*cqw dashed #123456/);
  // The roundRect radius follows the shape's adj value and short side.
  assert.match(html, /border-radius:15cqw/);
});

test('slide table cells keep noFill transparent when borders have solid fills', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="1" name="Table"/><p:nvPr/></p:nvGraphicFramePr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:graphic><a:graphicData><a:tbl><a:tblGrid><a:gridCol w="1000"/></a:tblGrid><a:tr h="1000"><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Transparent</a:t></a:r></a:p></a:txBody><a:tcPr><a:lnL><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:lnL><a:noFill/></a:tcPr></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:spTree></p:cSld></p:sld>',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /Transparent/);
  assert.match(html, /border-left:1px solid #000000/);
  assert.match(html, /\.shape p,\.slide td p\{line-height:1\.25;margin:0\}/);
  assert.doesNotMatch(html, /<td style="background:#000000;/);
});

test('spreadsheet preview renders sheet names, cell formatting and cached formula results', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets><sheet name="Results &amp; costs" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><fonts><font><b/><color rgb="FF123456"/></font></fonts><fills><fill><patternFill><fgColor rgb="FFEEEEEE"/></patternFill></fill></fills><cellXfs><xf fontId="0" fillId="0" numFmtId="10"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" s="0"><f>1/4</f><v>0.25</v></c><c r="B1" t="inlineStr"><is><t>&lt;script&gt;</t></is></c></row></sheetData></worksheet>',
  });
  const { html } = await readOfficePreview(file, 'spreadsheet');
  assert.match(html, /Results &amp; costs/);
  assert.match(html, /<th[^>]*>A<\/th><th[^>]*>B<\/th>/);
  assert.match(html, /font-weight:700;color:#123456;background:#eeeeee/);
  assert.match(html, />25.00%<\/td>/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, />=1\/4</);
});

test('Word component runs only nonce-authorized scripts in an isolated offline document', async t => {
  const file = archive(t, {
    'word/document.xml': '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>Report</w:t></w:r></w:p></w:body></w:document>',
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="external" Target="https://example.com/private" TargetMode="External"/></Relationships>',
    'word/alt.html': '<script>parent.compromised=true</script>',
  });
  const result = await readOfficePreview(file, 'word');
  assert.match(result.wordHtml, /script-src 'nonce-/);
  assert.match(result.wordHtml, /connect-src 'none'/);
  assert.match(result.wordHtml, /renderAltChunks:false/);
  assert.match(result.wordHtml, /ignoreLastRenderedPageBreak:false/);
  const data = /atob\('([A-Za-z0-9+/=]+)'\)/.exec(result.wordHtml)[1];
  const zip = await require('jszip').loadAsync(Buffer.from(data, 'base64'));
  assert.equal(zip.file('word/alt.html'), null);
  assert.doesNotMatch(await zip.file('word/_rels/document.xml.rels').async('string'), /External|example.com/);
});

test('Word component status copy follows the selected language without mixing languages', async t => {
  const file = archive(t, {
    'word/document.xml': '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>Report</w:t></w:r></w:p></w:body></w:document>',
  });
  const english = await readOfficePreview(file, 'word', 'en');
  const chinese = await readOfficePreview(file, 'word', 'zh-CN');
  assert.match(english.wordHtml, /<html lang="en">/);
  assert.match(english.wordHtml, />Rendering document…</);
  assert.match(english.wordHtml, /Rendering is taking longer than expected\. You can close the preview\./);
  assert.match(english.wordHtml, /Cannot render this document\. Open with the system app\./);
  assert.doesNotMatch(english.wordHtml, /正在渲染文档|渲染耗时较长|无法渲染此文档/);
  assert.match(chinese.wordHtml, /<html lang="zh-CN">/);
  assert.match(chinese.wordHtml, />正在渲染文档…</);
  assert.match(chinese.wordHtml, /渲染耗时较长，可关闭预览。/);
  assert.match(chinese.wordHtml, /无法渲染此文档，请使用系统软件打开。/);
  assert.doesNotMatch(chinese.wordHtml, /Rendering document…|Rendering is taking longer than expected|Cannot render this document/);
});

test('Word comments are counted and can be rendered without changing the default preview', async t => {
  const file = archive(t, {
    'word/document.xml': '<w:document xmlns:w="word"><w:body>'
      + '<w:p><w:r><w:t>Commented</w:t></w:r><w:commentRangeStart w:id="0"/><w:commentRangeEnd w:id="0"/>'
      + '<w:r><w:commentReference w:id="0"/></w:r></w:p>'
      + '</w:body></w:document>',
    'word/comments.xml': '<w:comments xmlns:w="word"><w:comment w:id="0" w:author="Reviewer"><w:p><w:r><w:t>Please check this.</w:t></w:r></w:p></w:comment></w:comments>',
  });
  const plain = await readOfficePreview(file, 'word');
  const reviewed = await readOfficePreview(file, 'word', 'en', { comments: true });
  const commentOnly = await readOfficePreview(file, 'word', 'en', { comments: true, html: false });
  assert.equal(plain.commentCount, 1);
  assert.equal(reviewed.commentCount, 1);
  assert.equal(commentOnly.commentCount, 1);
  assert.equal(commentOnly.html, '');
  assert.match(commentOnly.wordHtml, /renderComments:true/);
  assert.doesNotMatch(plain.wordHtml, /renderComments:true/);
  assert.match(reviewed.wordHtml, /renderComments:true/);
  assert.match(reviewed.wordHtml, /Rendering document and comments/);
  assert.equal(await require('../src/main/docx-edit').readDocxComments(file), 1);
});

test('DOCX export paths map the bundled Python bridge out of ASAR', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main/doc-edit.js'), 'utf8');
  assert.ok(source.includes('app.asar.unpacked'));
  assert.ok(require('../package.json').build.asarUnpack.includes('**/word-com-edit.py'));
});

test('DOCX comment anchors make the paragraph read-only instead of losing the annotation', async t => {
  const body = '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:t>Commented</w:t></w:r>'
    + '<w:commentRangeStart w:id="0"/><w:commentRangeEnd w:id="0"/>'
    + '<w:r><w:commentReference w:id="0"/></w:r></w:p>'
    + '<w:p><w:r><w:t>Plain</w:t></w:r></w:p></w:body></w:document>';
  const file = await docx(t, {
    'word/document.xml': body,
    'word/comments.xml': '<w:comments xmlns:w="word"><w:comment w:id="0"><w:p><w:r><w:t>Keep me</w:t></w:r></w:p></w:comment></w:comments>',
  });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.editability, [false, true]);
  assert.deepEqual(snapshot.commented, [true, false]);
  await assert.rejects(saveDocxEdit(snapshot, [{ index: 0, text: 'Changed' }]), /comment/);
  const saved = await saveDocxEdit(snapshot, [{ index: 1, text: 'Changed' }]);
  assert.equal(saved.snapshot.blocks[0], 'Commented');
  assert.equal(saved.snapshot.blocks[1], 'Changed');
});

test('Word PDF previews export a temporary snapshot and never overwrite the source', {
  skip: process.platform !== 'win32' && 'Word bridge is Windows-only',
}, async t => {
  const { previewDocxAsPdf, wordBridgeAvailable } = require('../src/main/doc-edit');
  if (!await wordBridgeAvailable()) return t.skip('Microsoft Word with pywin32 is unavailable');
  const file = await docx(t, {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Report</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800"/></w:sectPr></w:body></w:document>',
  });
  const before = fs.readFileSync(file);
  const first = await previewDocxAsPdf(file);
  assert.ok(fs.statSync(first).isFile());
  assert.equal(fs.readFileSync(first).subarray(0, 4).toString(), '%PDF');
  const [second, third] = await Promise.all([previewDocxAsPdf(file), previewDocxAsPdf(file)]);
  assert.equal(second, first);
  assert.equal(third, first);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('Excel renders merges, row and column sizing, frozen panes and date systems', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><workbookPr date1904="1"/><sheets><sheet name="Layout" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetViews><sheetView><pane state="frozen" xSplit="1" ySplit="1"/></sheetView></sheetViews><cols><col min="1" max="1" width="30"/></cols><sheetData><row r="1" ht="30"><c r="A1" t="inlineStr"><is><t>Merged title</t></is></c><c r="C1" t="inlineStr"><is><t>Header</t></is></c></row><row r="2"><c r="C2" s="1"><v>0</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>Row label</t></is></c></row></sheetData><mergeCells><mergeCell ref="A1:B2"/></mergeCells></worksheet>',
  });
  const result = await readOfficePreview(file, 'spreadsheet');
  assert.equal(result.sheets.length, 1);
  assert.equal(result.sheets[0].title, 'Layout');
  assert.match(result.html, /rowspan="2" colspan="2"/);
  assert.match(result.html, /width:215px/);
  assert.match(result.html, /height:40px/);
  assert.match(result.html, /position:sticky;z-index:4;top:32px;left:48px[^>]*>Merged title/);
  assert.match(result.html, /position:sticky;z-index:3;top:32px[^>]*>Header/);
  assert.match(result.html, /position:sticky;z-index:2;left:48px[^>]*>Row label/);
  assert.match(result.html, /<th scope="row" style="position:sticky;left:0;z-index:4;top:32px">1<\/th>/);
  assert.match(result.html, /<th style="position:sticky;left:0;z-index:2"><\/th>/);
  assert.match(result.html, /min-width:215px;position:sticky;left:48px;z-index:1;[^>]*>A<\/th>/);
  assert.match(result.html, /\.sheet tbody th\{position:sticky;left:0;z-index:1\}/);
  assert.match(result.html, /1904-01-01/);
});

test('Excel General alignment, font decorations and sheet metrics match Excel defaults', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets><sheet name="Styles" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><fonts>'
      + '<font><sz val="11"/></font><font><b/><sz val="16"/></font><font><b val="0"/></font>'
      + '<font><u/></font><font><strike/></font></fonts>'
      + '<cellXfs><xf fontId="0"/><xf fontId="1"/><xf fontId="2"/><xf fontId="3"/><xf fontId="4"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetFormatPr defaultColWidth="8.43" defaultRowHeight="15"/><sheetData>'
      + '<row r="1"><c r="A1" s="1" t="inlineStr"><is><t>Big</t></is></c><c r="B1"><v>1200</v></c></row>'
      + '<row r="2"><c r="A2" s="2" t="inlineStr"><is><t>Plain</t></is></c><c r="B2" t="b"><v>1</v></c></row>'
      + '<row r="3"><c r="A3" s="3" t="inlineStr"><is><t>Link</t></is></c><c r="B3" s="4" t="inlineStr"><is><t>Gone</t></is></c></row>'
      + '<row r="4"><c r="A4" t="e"><v>#N/A</v></c><c r="B4"><v>0.5</v></c></row>'
      + '</sheetData></worksheet>',
  });
  const { html } = await readOfficePreview(file, 'spreadsheet');
  // General alignment: numbers/dates right, text left, booleans and errors centered.
  assert.match(html, /<td[^>]*text-align:right[^>]*>1200<\/td>/);
  assert.match(html, /<td[^>]*text-align:left[^>]*>Plain<\/td>/);
  assert.match(html, /<td[^>]*text-align:center[^>]*>TRUE<\/td>/);
  assert.match(html, /<td[^>]*text-align:center[^>]*>#N\/A<\/td>/);
  // <b val="0"/> must not render bold; sz/underline/strike are honored.
  assert.doesNotMatch(html, /font-weight:700[^"]*">Plain/);
  assert.match(html, /<td[^>]*font-size:16pt[^>]*>Big<\/td>/);
  assert.match(html, /<td[^>]*text-decoration:underline[^>]*>Link<\/td>/);
  assert.match(html, /<td[^>]*text-decoration:line-through[^>]*>Gone<\/td>/);
  // sheetFormatPr defaults land at Excel's ~64px columns and 20px rows.
  assert.match(html, /width:64px/);
  assert.match(html, /height:20px/);
});

test('Excel resolves theme colours with tint, indexed palette and borders', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets><sheet name="Theme" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/theme/theme1.xml': '<a:theme xmlns:a="drawing"><a:themeElements><a:clrScheme name="T">'
      + '<a:dk1><a:sysClr val="windowText" lastClr="111111"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
      + '<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>'
      + '<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>'
      + '</a:clrScheme></a:themeElements></a:theme>',
    'xl/styles.xml': '<styleSheet>'
      + '<fonts><font><sz val="11"/></font><font><color theme="1"/><sz val="11"/></font></fonts>'
      + '<fills><fill><patternFill/></fill><fill><patternFill patternType="solid"><fgColor theme="4" tint="0.2"/></patternFill></fill>'
      + '<fill><patternFill patternType="solid"><fgColor indexed="2"/></patternFill></fill></fills>'
      + '<borders><border><left/><right/><top/><bottom/></border>'
      + '<border><left style="thin"><color rgb="FF000000"/></left><right style="thick"><color theme="5"/></right>'
      + '<top style="double"><color indexed="2"/></top><bottom style="dashed"><color rgb="FF0000FF"/></bottom></border>'
      + '<border><top style="dotted"><color rgb="FF00FF00"/></top></border></borders>'
      + '<cellXfs><xf fontId="0"/><xf fontId="1" fillId="1"/><xf fontId="0" fillId="2"/>'
      + '<xf fontId="0" borderId="1"/><xf fontId="0" borderId="2"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
      + '<row r="1"><c r="A1" s="1" t="inlineStr"><is><t>Theme fill</t></is></c><c r="B1" s="2" t="inlineStr"><is><t>Indexed</t></is></c></row>'
      + '<row r="2"><c r="A2" s="3" t="inlineStr"><is><t>Full border</t></is></c><c r="B2" s="4" t="inlineStr"><is><t>Partial</t></is></c></row>'
      + '</sheetData></worksheet>',
  });
  const { html } = await readOfficePreview(file, 'spreadsheet');
  // theme=4 (accent1 #4472C4) with tint 0.2 → #698ed0 (mixed toward white).
  assert.match(html, /background:#698ed0/);
  // indexed=2 is the legacy red entry.
  assert.match(html, /background:#ff0000/);
  // theme=1 is dk1 (#111111 from sysClr lastClr).
  assert.match(html, /color:#111111/);
  // Full four-side border: thin/thick/double/dashed with mixed colour sources.
  assert.match(html, /border-left:1px solid #000000/);
  assert.match(html, /border-right:3px solid #ed7d31/);
  assert.match(html, /border-top:3px double #ff0000/);
  assert.match(html, /border-bottom:1px dashed #0000ff/);
  // Partial border suppresses the preview grid on unstyled sides.
  assert.match(html, /border-top:1px dotted #00ff00/);
  assert.match(html, /border-left:none/);
  assert.match(html, /border-right:none/);
  assert.match(html, /border-bottom:none/);
});

test('Excel drops hidden and veryHidden sheets from the worksheet list', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets>'
      + '<sheet name="Visible" r:id="s1"/><sheet name="Hidden" state="hidden" r:id="s2"/>'
      + '<sheet name="VeryHidden" state="veryHidden" r:id="s3"/><sheet name="AlsoVisible" r:id="s4"/>'
      + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships>'
      + '<Relationship Id="s1" Target="worksheets/sheet1.xml"/><Relationship Id="s2" Target="worksheets/sheet2.xml"/>'
      + '<Relationship Id="s3" Target="worksheets/sheet3.xml"/><Relationship Id="s4" Target="worksheets/sheet4.xml"/>'
      + '</Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Visible data</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Hidden data</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet3.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>VeryHidden data</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet4.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>AlsoVisible data</t></is></c></row></sheetData></worksheet>',
  });
  const result = await readOfficePreview(file, 'spreadsheet');
  assert.deepEqual(result.sections.map(section => section.title), ['Visible', 'AlsoVisible']);
  assert.deepEqual(result.sheets.map(sheet => sheet.title), ['Visible', 'AlsoVisible']);
  assert.match(result.html, /Visible data/);
  assert.match(result.html, /AlsoVisible data/);
  assert.doesNotMatch(result.html, /Hidden data|VeryHidden data/);
});

test('Excel notes charts and images without rendering them', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets>'
      + '<sheet name="Plain" r:id="s1"/><sheet name="Drawn" r:id="s2"/>'
      + '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships>'
      + '<Relationship Id="s1" Target="worksheets/sheet1.xml"/><Relationship Id="s2" Target="worksheets/sheet2.xml"/>'
      + '<Relationship Id="draw" Target="drawings/drawing1.xml"/>'
      + '</Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>No graphics</t></is></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet xmlns:r="rel"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Has chart</t></is></c></row></sheetData><drawing r:id="draw"/></worksheet>',
    'xl/drawings/drawing1.xml': '<xdr:wsDr xmlns:xdr="drawing"/>',
  });
  const result = await readOfficePreview(file, 'spreadsheet');
  const notes = result.sheets.filter(sheet => sheet.html.includes('sheet-note'));
  assert.deepEqual(notes.map(sheet => sheet.title), ['Drawn']);
  assert.match(result.html, /Charts and images are not shown in this preview\./);
  // The plain sheet must not carry the placeholder.
  const plain = result.sheets.find(sheet => sheet.title === 'Plain');
  assert.doesNotMatch(plain.html, /sheet-note/);
});

test('Excel preview warns when sparse data lies beyond row limits', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets><sheet name="Sparse" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="500000"><c r="A500000" t="inlineStr"><is><t>Outside preview</t></is></c></row></sheetData></worksheet>',
  });
  const result = await readOfficePreview(file, 'spreadsheet');
  assert.equal(result.truncated, true);
  assert.doesNotMatch(result.html, /Outside preview/);
  assert.ok(result.html.length < 10000);
});

test('Office rendering ignores external images and rejects entity declarations in relationships', async t => {
  const parts = {
    'word/document.xml': '<w:document xmlns:w="word" xmlns:a="drawing" xmlns:r="rel"><w:body><w:p><w:r><w:drawing><a:blip r:embed="external"/></w:drawing></w:r></w:p></w:body></w:document>',
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="external" Target="https://example.com/private.png" TargetMode="External"/></Relationships>',
  };
  assert.doesNotMatch((await readOfficePreview(archive(t, parts), 'word')).html, /example\.com|<img/);
  parts['word/_rels/document.xml.rels'] = '<!DOCTYPE data [<!ENTITY value SYSTEM "file:///secret">]><Relationships/>';
  await assert.rejects(readOfficePreview(archive(t, parts), 'word'), /Unsupported Office XML/);
});

test('slides follow presentation relationships, not ZIP order', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldIdLst><p:sldId r:id="second"/><p:sldId r:id="first"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="first" Target="slides/slide1.xml"/><Relationship Id="second" Target="/ppt/slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<slide><p><t>First</t></p></slide>',
    'ppt/slides/slide2.xml': '<slide><p><t>Second</t></p></slide>',
  });
  assert.deepEqual((await readOfficePreview(file, 'presentation')).sections.map(section => section.paragraphs), [['Second'], ['First']]);
});

test('slides resolve master and layout decoration, theme colours and grouped shapes', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="master" Target="slideMasters/slideMaster1.xml"/><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slideMasters/slideMaster1.xml': '<p:sldMaster xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:clrMap bg1="lt1" tx1="dk1" accent1="accent1"/><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="Brand"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="400000"/></a:xfrm><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1200"/><a:t>Brand bar</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="2" name="Prompt"/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Click to edit Master text styles</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sldMaster>',
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': '<Relationships><Relationship Id="theme" Target="../theme/theme1.xml"/></Relationships>',
    'ppt/theme/theme1.xml': '<a:theme xmlns:a="drawing"><a:themeElements><a:clrScheme name="T"><a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="FF0000"/></a:accent1></a:clrScheme><a:fontScheme><a:majorFont><a:latin typeface="Major Sans"/></a:majorFont><a:minorFont><a:latin typeface="Minor Sans"/></a:minorFont></a:fontScheme><a:fmtScheme><a:fillStyleLst/><a:lnStyleLst/><a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>',
    'ppt/slideLayouts/slideLayout1.xml': '<p:sldLayout xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="3" name="Rule"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="500000"/><a:ext cx="6000000" cy="20000"/></a:xfrm><a:solidFill><a:srgbClr val="00AA00"/></a:solidFill></p:spPr></p:sp></p:spTree></p:sldLayout>',
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': '<Relationships><Relationship Id="master" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:grpSp><p:nvGrpSpPr><p:cNvPr id="9" name="Group"/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="1000000" y="1000000"/><a:ext cx="4000000" cy="2000000"/><a:chOff x="0" y="0"/><a:chExt cx="4000000" cy="2000000"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="10" name="Inner"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2000000" cy="1000000"/></a:xfrm><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></p:spPr><p:txBody><a:p><a:r><a:rPr sz="1800"/><a:t>Grouped caption</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp></p:spTree></p:cSld></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="layout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /background:#ff0000/);
  assert.match(html, /Brand bar/);
  assert.match(html, /background:#00aa00/);
  assert.match(html, /Grouped caption/);
  assert.match(html, /class="group"/);
  assert.doesNotMatch(html, /Click to edit Master text styles/);
});

test('slides inherit placeholder geometry from the next layer and never from themselves', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="10000000" cy="5000000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slideMasters/slideMaster1.xml': '<p:sldMaster xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:clrMap bg1="lt1" tx1="dk1"/><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="Master title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="100000" y="200000"/><a:ext cx="5000000" cy="600000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Master prompt</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="2" name="Master date"/><p:nvPr><p:ph type="dt" idx="2"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="8000000" y="4500000"/><a:ext cx="1500000" cy="300000"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>2024/01/01</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sldMaster>',
    'ppt/slideLayouts/slideLayout1.xml': '<p:sldLayout xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="3" name="Layout date"/><p:nvPr><p:ph type="dt" idx="9"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:p><a:r><a:t>Layout date text</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:sldLayout>',
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': '<Relationships><Relationship Id="master" Target="../slideMasters/slideMaster1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="4" name="Title"/><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:p><a:r><a:t>Real title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="layout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  // ctrTitle fills the layout/master title slot, so the slide title takes that geometry.
  assert.match(html, /left:1%;top:4%;width:50%;height:12%/);
  assert.match(html, /Real title/);
  assert.doesNotMatch(html, /Master prompt/);
  assert.doesNotMatch(html, /2024\/01\/01/);
  // The layout date slot has no xfrm of its own, so it borrows the master's.
  assert.match(html, /Layout date text/);
  assert.match(html, /left:80%;top:90%/);
});

test('layout and master shapes never borrow a slide picture relationship', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:pic><p:blipFill><a:blip r:embed="photo"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500" cy="500"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="layout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="photo" Target="../media/photo.png"/></Relationships>',
    'ppt/slideLayouts/slideLayout1.xml': '<p:sldLayout xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:spTree><p:pic><p:blipFill><a:blip r:embed="photo"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr></p:pic></p:spTree></p:sldLayout>',
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': '<Relationships/>',
    'ppt/media/photo.png': 'slide-photo',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.equal((html.match(/class="picture"/g) || []).length, 1);
  assert.equal((html.match(/class="picture missing"/g) || []).length, 1);
  assert.match(html, /src="data:image\/png;base64,/);
});

test('presentation previews carry the slide renderer truncation flag', async t => {
  const slides = {};
  const ids = [];
  for (let index = 0; index < 101; index++) {
    ids.push(`<p:sldId r:id="slide${index}"/>`);
    slides[`ppt/slides/slide${index}.xml`] = `<p:sld xmlns:p="ppt" xmlns:a="drawing"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="T"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>Slide ${index}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  }
  const file = archive(t, {
    'ppt/presentation.xml': `<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst>${ids.join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships>${ids.map((_, index) => `<Relationship Id="slide${index}" Target="slides/slide${index}.xml"/>`).join('')}</Relationships>`,
    ...slides,
  });
  const result = await readOfficePreview(file, 'presentation');
  assert.equal(result.truncated, true);
  assert.equal((result.html.match(/class="slide-page"/g) || []).length, 100);
});

test('slides render cached chart data and label undecodable EMF media', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="1000" cy="1000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel"><p:cSld><p:spTree><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="1" name="Chart"/><p:nvPr/></p:nvGraphicFramePr><a:xfrm><a:off x="0" y="0"/><a:ext cx="800" cy="600"/></a:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="chart" r:id="chart"/></a:graphicData></a:graphic></p:graphicFrame><p:pic><p:blipFill><a:blip r:embed="vector"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="700"/><a:ext cx="200" cy="200"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sld>',
    'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="chart" Target="../charts/chart1.xml"/><Relationship Id="vector" Target="../media/image1.emf"/></Relationships>',
    'ppt/charts/chart1.xml': '<c:chartSpace xmlns:c="chart" xmlns:a="drawing"><c:chart><c:title><c:tx><c:rich><a:p><a:r><a:t>Cached ranking</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:barChart><c:ser><c:tx><c:strRef><c:strCache><c:pt idx="0"><c:v>Model A</c:v></c:pt></c:strCache></c:strRef></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>Bench</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>0.9</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>',
    'ppt/media/image1.emf': 'emf-fixture',
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /Cached ranking/);
  assert.match(html, /Model A/);
  assert.match(html, /0\.9/);
  assert.match(html, /class="picture missing"/);
  assert.match(html, /image1\.emf/);
});

test('spreadsheets preserve sparse columns, shared strings, booleans and cached formulas', async t => {
  const file = archive(t, {
    'xl/workbook.xml': '<workbook xmlns:r="rel"><sheets><sheet name="Results" r:id="sheet"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="sheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>Value</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="3"><c r="A3" t="s"><v>0</v></c><c r="C3"><f>1+1</f><v>2</v></c><c r="D3" t="b"><v>1</v></c></row></sheetData></worksheet>',
  });
  const section = (await readOfficePreview(file, 'spreadsheet')).sections[0];
  assert.equal(section.title, 'Results');
  assert.deepEqual(section.rows, [{ number: '3', cells: ['Value', '', '2', 'TRUE'] }]);
});

test('Office previews reject entity declarations and missing document parts', async t => {
  const file = archive(t, { 'word/document.xml': '<!DOCTYPE data [<!ENTITY value SYSTEM "file:///secret">]><document/>' });
  await assert.rejects(readOfficePreview(file, 'word'), /Unsupported Office XML/);
  await assert.rejects(readOfficePreview(archive(t, { 'other.xml': '<x/>' }), 'word'), /missing/);
});

function docx(t, parts) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'camellia-docx-edit-'));
  t.after(() => removeTree(directory));
  const file = path.join(directory, 'report.docx');
  const zip = new JSZip();
  for (const [name, content] of Object.entries(parts)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' }).then(bytes => { fs.writeFileSync(file, bytes); return file; });
}

test('DOCX editing rewrites paragraph text and leaves every other part untouched', async t => {
  const body = '<?xml version="1.0"?><w:document xmlns:w="word"><w:body>'
    + '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:t xml:space="preserve"> mix </w:t></w:r><w:r><w:t>italic</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>Second &amp; last</w:t></w:r></w:p>'
    + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    + '</w:body></w:document>';
  const file = await docx(t, {
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': body,
    'word/media/image1.png': Buffer.from([1, 2, 3, 4, 5]),
  });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.blocks, ['Bold mix italic', 'Second & last', 'Cell']);
  const saved = await saveDocxEdit(snapshot, [{ index: 0, text: 'Edited <text> & more' }, { index: 2, text: 'Cell 2' }]);
  assert.ok(saved.file.size > 0);
  const archiveBytes = fs.readFileSync(file);
  const zip = await JSZip.loadAsync(archiveBytes);
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /<w:t xml:space="preserve">Edited &lt;text&gt; &amp; more<\/w:t>/);
  assert.match(xml, /<w:t xml:space="preserve">Cell 2<\/w:t>/);
  assert.doesNotMatch(xml, /Bold mix italic/);
  assert.match(xml, /<w:jc w:val="center"\/>/);
  assert.match(xml, /<w:b\/>/);
  assert.deepEqual([...await zip.file('word/media/image1.png').async('nodebuffer')], [1, 2, 3, 4, 5]);
  assert.deepEqual((await readDocxEdit(file)).blocks, ['Edited <text> & more', 'Second & last', 'Cell 2']);
});

test('DOCX editing refuses external changes and keeps an unchanged file byte-identical', async t => {
  const body = '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p></w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  const original = fs.readFileSync(file);
  const unchanged = await saveDocxEdit(snapshot, []);
  assert.equal(unchanged.file.size, fs.statSync(file).size);
  assert.deepEqual(fs.readFileSync(file), original);
  await saveDocxEdit(snapshot, [{ index: 0, text: 'Two' }]);
  await assert.rejects(saveDocxEdit(snapshot, [{ index: 0, text: 'Three' }]), /changed on disk/);
  assert.deepEqual((await readDocxEdit(file)).blocks, ['Two']);
});

test('DOCX editing skips picture-only paragraphs that have no text runs', async t => {
  const body = '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>Before</w:t></w:r></w:p>'
    + '<w:p><w:r><w:drawing/></w:r></w:p><w:p><w:r><w:t>After</w:t></w:r></w:p></w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.blocks, ['Before', '', 'After']);
  await saveDocxEdit(snapshot, [{ index: 0, text: 'Changed' }, { index: 1, text: '' }]);
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.match(xml, /<w:drawing\/>/);
  assert.match(xml, /<w:t xml:space="preserve">Changed<\/w:t>/);
});

test('DOCX editing keeps a text box drawing while replacing the outer paragraph', async t => {
  const body = '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:t>Outer</w:t></w:r><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Inside</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>'
    + '</w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  // A text box is its own Word story. Its paragraph is not part of the outer
  // paragraph, and an outer edit must leave the whole drawing untouched.
  assert.deepEqual(snapshot.blocks, ['Outer']);
  await saveDocxEdit(snapshot, [{ index: 0, text: 'Outer changed' }]);
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.match(xml, /<w:t>Inside<\/w:t>/);
  assert.match(xml, /<w:t xml:space="preserve">Outer changed<\/w:t>/);
});

test('DOCX editing round-trips tabs, line breaks and entities without duplicating markup', async t => {
  const body = '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:t>Name</w:t><w:tab/><w:t>42 &#x1F642; &#128512;</w:t><w:br/><w:t>Last</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>Plain</w:t></w:r></w:p>'
    + '</w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.blocks, ['Name\t42 🙂 😀\nLast', 'Plain']);
  await saveDocxEdit(snapshot, [{ index: 0, text: 'Changed\tvalue\nsecond' }]);
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.equal((xml.match(/<w:tab\/>/g) || []).length, 1);
  assert.equal((xml.match(/<w:br\/>/g) || []).length, 1);
  assert.match(xml, /<w:t xml:space="preserve">Changed<\/w:t><w:tab\/><w:t xml:space="preserve">value<\/w:t><w:br\/><w:t xml:space="preserve">second<\/w:t>/);
  assert.doesNotMatch(xml, /&#128512;|&#x1F642;/);
  assert.deepEqual((await readDocxEdit(file)).blocks, ['Changed\tvalue\nsecond', 'Plain']);
});

test('DOCX editing protects direct page breaks and reports locked paragraphs', async t => {
  const body = '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:t>Before</w:t></w:r></w:p>'
    + '<w:p><w:r><w:t>First page</w:t><w:br w:type="page"/><w:t>Second page</w:t></w:r></w:p>'
    + '<w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Inside</w:t><w:br w:type="page"/></w:r></w:p></w:txbxContent></w:drawing></w:r><w:t>Outer</w:t></w:p>'
    + '</w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.blocks, ['Before', 'First page\nSecond page', 'Outer']);
  assert.deepEqual(snapshot.editability, [true, false, true]);
  await assert.rejects(saveDocxEdit(snapshot, [{ index: 1, text: 'Merged' }]), /page break/);
  // A page break inside a text box belongs to that nested story and must not
  // make the outer paragraph read-only.
  await saveDocxEdit(snapshot, [{ index: 2, text: 'Outer changed' }]);
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.match(xml, /<w:t>First page<\/w:t><w:br w:type="page"\/><w:t>Second page<\/w:t>/);
  assert.match(xml, /<w:t xml:space="preserve">Outer changed<\/w:t>/);
});

test('DOCX editing refuses a stale editability list after the page-break set changes', async t => {
  const safe = '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p><w:p><w:r><w:t>Two</w:t></w:r></w:p></w:body></w:document>';
  const risky = safe.replace('<w:t>Two</w:t>', '<w:t>Two</w:t><w:br w:type="page"/>');
  const file = await docx(t, { 'word/document.xml': safe });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.editability, [true, true]);
  // Model an external edit that keeps the same paragraph count but inserts a
  // page break. The save must re-scan the body, not trust the old list.
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  zip.file('word/document.xml', risky);
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(saveDocxEdit(snapshot, [{ index: 1, text: 'Changed' }]), /changed on disk|page break/);
  assert.equal((await readDocxEdit(file)).blocks[1], 'Two\n');
});

test('DOCX editing exposes a paragraph containing only a tab or line break', async t => {
  const body = '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:tab/><w:br/></w:r></w:p>'
    + '</w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  assert.deepEqual(snapshot.blocks, ['\t\n']);
  assert.deepEqual(snapshot.editability, [true]);
  await saveDocxEdit(snapshot, [{ index: 0, text: 'Only a tab remains:\t' }]);
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.match(xml, /<w:t xml:space="preserve">Only a tab remains:<\/w:t><w:tab\/>/);
});

test('DOCX editing rejects duplicate paragraph edits', async t => {
  const body = '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p></w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  await assert.rejects(saveDocxEdit(snapshot, [{ index: 0, text: 'A' }, { index: 0, text: 'B' }]), /Duplicate/);
});


test('DOCX cells insert an empty paragraph with the same paragraph and run formatting', async t => {
  const body = '<w:document xmlns:w="word" xmlns:w14="ids"><w:body>'
    + '<w:p w14:paraId="12345678" w14:textId="87654321"><w:pPr><w:pStyle w:val="Heading1"/><w:spacing w:after="240"/></w:pPr>'
    + '<w:r><w:rPr><w:b/><w:color w:val="C0554F"/><w:sz w:val="36"/></w:rPr><w:t>Styled</w:t></w:r><w:r><w:drawing/></w:r></w:p>'
    + '<w:p><w:r><w:t>Next</w:t></w:r></w:p>'
    + '</w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body, 'word/media/image1.png': Buffer.from([1, 2, 3]) });
  const snapshot = await readDocxEdit(file);
  const inserted = await saveDocxStructure(snapshot, { type: 'insertAfter', index: 0 });
  assert.deepEqual(inserted.snapshot.blocks, ['Styled', '', 'Next']);
  assert.deepEqual(inserted.snapshot.editability, [true, true, true]);
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /<w:p><w:pPr><w:pStyle w:val="Heading1"\/><w:spacing w:after="240"\/><\/w:pPr><w:r><w:rPr><w:b\/><w:color w:val="C0554F"\/><w:sz w:val="36"\/><\/w:rPr><w:t xml:space="preserve"><\/w:t><\/w:r><\/w:p>/);
  assert.equal((xml.match(/w14:paraId=/g) || []).length, 1);
  assert.equal((xml.match(/<w:drawing\/>/g) || []).length, 1);
  assert.deepEqual([...await zip.file('word/media/image1.png').async('nodebuffer')], [1, 2, 3]);
  const edited = await saveDocxEdit(inserted.snapshot, [{ index: 1, text: 'New text' }]);
  assert.deepEqual(edited.snapshot.blocks, ['Styled', 'New text', 'Next']);
  const updated = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.match(updated, /<w:rPr><w:b\/><w:color w:val="C0554F"\/><w:sz w:val="36"\/><\/w:rPr><w:t xml:space="preserve">New text<\/w:t>/);
});

test('DOCX cells reorder only among siblings and preserve table structure', async t => {
  const body = '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:t>One</w:t></w:r></w:p><w:p><w:r><w:t>Two</w:t></w:r></w:p>'
    + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell A</w:t></w:r></w:p><w:p><w:r><w:t>Cell B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
    + '</w:body></w:document>';
  const file = await docx(t, { 'word/document.xml': body });
  const snapshot = await readDocxEdit(file);
  assert.equal(snapshot.cells[0].parent, snapshot.cells[1].parent);
  assert.equal(snapshot.cells[2].parent, snapshot.cells[3].parent);
  assert.notEqual(snapshot.cells[0].parent, snapshot.cells[2].parent);
  const moved = await saveDocxStructure(snapshot, { type: 'move', from: 0, to: 1, position: 'after' });
  assert.deepEqual(moved.snapshot.blocks, ['Two', 'One', 'Cell A', 'Cell B']);
  const cells = await saveDocxStructure(moved.snapshot, { type: 'move', from: 3, to: 2, position: 'before' });
  assert.deepEqual(cells.snapshot.blocks, ['Two', 'One', 'Cell B', 'Cell A']);
  const xml = await (await JSZip.loadAsync(fs.readFileSync(file))).file('word/document.xml').async('string');
  assert.match(xml, /<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell B<\/w:t><\/w:r><\/w:p><w:p><w:r><w:t>Cell A<\/w:t><\/w:r><\/w:p><\/w:tc><\/w:tr><\/w:tbl>/);
  await assert.rejects(saveDocxStructure(cells.snapshot, { type: 'move', from: 0, to: 2, position: 'before' }), /same document section or table cell/);
});

test('DOCX cell previews render direct formatting and embedded images without external relationships', async t => {
  const body = '<w:document xmlns:w="word" xmlns:a="drawing" xmlns:r="rel"><w:body>'
    + '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="C0554F"/></w:rPr><w:t>Preview &lt;text&gt;</w:t></w:r><w:r><w:drawing><a:p><a:r><a:t>Drawing text</a:t></a:r></a:p></w:drawing></w:r></w:p>'
    + '<w:p><w:r><w:drawing><a:blip r:embed="picture"/></w:drawing></w:r></w:p>'
    + '<w:p><w:r><w:drawing><a:blip r:embed="external"/></w:drawing></w:r></w:p>'
    + '</w:body></w:document>';
  const file = await docx(t, {
    'word/document.xml': body,
    'word/_rels/document.xml.rels': '<Relationships><Relationship Id="picture" Target="media/image1.png"/><Relationship Id="external" Target="https://example.com/private.png" TargetMode="External"/></Relationships>',
    'word/media/image1.png': Buffer.from([1, 2, 3, 4]),
  });
  const snapshot = await readDocxEdit(file);
  const text = await readDocxCellPreview(snapshot, 0);
  assert.match(text, /^<h1 style="text-align:center">/);
  assert.match(text, /font-weight:700;color:#C0554F/);
  assert.match(text, /Preview &lt;text&gt;/);
  const image = await readDocxCellPreview(snapshot, 1);
  assert.match(image, /src="data:image\/png;base64,/);
  const external = await readDocxCellPreview(snapshot, 2);
  assert.doesNotMatch(external, /example\.com|<img/);
});

test('DOCX structure edits reject stale snapshots instead of overwriting external changes', async t => {
  const file = await docx(t, { 'word/document.xml': '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>One</w:t></w:r></w:p></w:body></w:document>' });
  const snapshot = await readDocxEdit(file);
  await saveDocxEdit(snapshot, [{ index: 0, text: 'Changed elsewhere' }]);
  await assert.rejects(saveDocxStructure(snapshot, { type: 'insertAfter', index: 0 }), /changed on disk/);
  assert.deepEqual((await readDocxEdit(file)).blocks, ['Changed elsewhere']);
});

test('the main process wires DOCX cells through preview, structure and cell preview IPC', async t => {
  const h = createHarness();
  t.after(() => h.cleanup());
  const file = path.join(h.folder('documents'), 'notebook.docx');
  const zip = new JSZip();
  zip.file('word/document.xml', '<w:document xmlns:w="word"><w:body>'
    + '<w:p><w:r><w:t>First</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p></w:body></w:document>');
  fs.writeFileSync(file, await zip.generateAsync({ type: 'nodebuffer' }));
  const frame = { url: require('node:url').pathToFileURL(path.resolve(
    __dirname, '../src/renderer/chat/workbench.html')).href };
  const sender = { mainFrame: frame };
  const event = { sender, senderFrame: frame };
  h.api.setWindow({ isDestroyed: () => false, setTitle() {}, webContents: sender });
  const preview = await h.call('preview-file', file, event);
  assert.equal(preview.ok, true, preview.error);
  assert.deepEqual(preview.file.paragraphs, ['First', 'Second']);
  assert.deepEqual(preview.file.wordCells.map(cell => cell.index), [0, 1]);
  const token = preview.file.wordEditToken;
  const structure = await h.call('structure-preview-word', {
    token, operation: { type: 'move', from: 0, to: 1, position: 'after' } }, event);
  assert.equal(structure.ok, true, structure.error);
  assert.deepEqual(structure.paragraphs, ['Second', 'First']);
  assert.deepEqual(structure.cells.map(cell => cell.index), [0, 1]);
  const cell = await h.call('preview-word-cell', { token, index: 1 }, event);
  assert.equal(cell.ok, true, cell.error);
  assert.match(cell.html, /First/);
  assert.equal((await h.call('preview-word-cell', { token: 'stale', index: 0 }, event)).ok, false);
});

test('slide paragraph metrics and thin outlines scale with the slide', async t => {
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="ppt" xmlns:a="drawing"><p:cSld><p:spTree><p:sp>
      <p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3200000" cy="800000"/></a:xfrm>
        <a:ln w="12700"><a:solidFill><a:srgbClr val="663377"/></a:solidFill></a:ln></p:spPr>
      <p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle><a:lvl1pPr>
        <a:lnSpc><a:spcPct val="120000"/></a:lnSpc></a:lvl1pPr></a:lstStyle>
        <a:p><a:pPr><a:lnSpc><a:spcPts val="1600"/></a:lnSpc>
          <a:spcAft><a:spcPts val="400"/></a:spcAft></a:pPr><a:r><a:rPr sz="1200"/><a:t>Title</a:t></a:r></a:p>
        <a:p><a:r><a:rPr sz="1000"/><a:t>Body</a:t></a:r></a:p>
      </p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /outline:0\.1042cqw solid #663377;outline-offset:-0\.0521cqw/);
  assert.match(html, /justify-content:center;padding:0\.375cqw 0\.75cqw 0\.375cqw 0\.75cqw/);
  assert.match(html, /<p style="[^"]*font-size:1\.25cqw;line-height:1\.6667cqw;margin-bottom:0\.4167cqw/);
  assert.match(html, /<p style="[^"]*font-size:1\.0417cqw;line-height:1\.2/);
});

test('slide text inherits layout metrics and scales independently from adjacent tables', async t => {
  const transform = '<a:xfrm><a:off x="0" y="0"/><a:ext cx="3000000" cy="800000"/></a:xfrm>';
  const shadow = '<a:effectLst><a:outerShdw dist="121920" blurRad="243840"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>';
  const slot = '<p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr>';
  const shape = `<p:sp>${slot}<p:spPr>${transform}${shadow}</p:spPr>
    <p:txBody><a:bodyPr tIns="0"><a:normAutofit fontScale="50000" lnSpcReduction="10000"/></a:bodyPr>
    <a:p><a:pPr><a:spcBef><a:spcPts val="200"/></a:spcBef><a:spcAft><a:spcPts val="300"/></a:spcAft></a:pPr>
    <a:r><a:rPr sz="1200" lang="zh-CN"><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/>${shadow}</a:rPr><a:t>CO</a:t></a:r>
    <a:r><a:rPr sz="1200" baseline="-25000"/><a:t>2</a:t></a:r></a:p></p:txBody></p:sp>`;
  const table = `<p:graphicFrame>${transform}<a:tbl><a:tr><a:tc><a:txBody><a:p>
    <a:r><a:rPr sz="1200"/><a:t>Cell</a:t></a:r></a:p></a:txBody>
    <a:tcPr><a:lnL><a:noFill/></a:lnL><a:lnR w="24384"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:lnR></a:tcPr>
    </a:tc></a:tr></a:tbl></p:graphicFrame>`;
  for (const content of [shape + table, table + shape]) {
    const file = archive(t, {
      'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="master" Target="slideMasters/master.xml"/><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
      'ppt/slideMasters/master.xml': '<p:sldMaster xmlns:p="ppt"/>',
      'ppt/slideMasters/_rels/master.xml.rels': '<Relationships><Relationship Id="theme" Target="../theme/theme.xml"/></Relationships>',
      'ppt/theme/theme.xml': '<a:theme xmlns:a="drawing"><a:fontScheme><a:minorFont><a:latin typeface="Aptos"/><a:ea typeface=""/><a:font script="Hans" typeface="Microsoft YaHei"/></a:minorFont></a:fontScheme></a:theme>',
      'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="layout" Target="../slideLayouts/layout.xml"/></Relationships>',
      'ppt/slideLayouts/layout.xml': `<p:sldLayout xmlns:p="ppt" xmlns:a="drawing"><p:spTree><p:sp>${slot}<p:txBody><a:bodyPr anchor="b" wrap="none" tIns="121920"/></p:txBody></p:sp></p:spTree></p:sldLayout>`,
      'ppt/slides/slide1.xml': `<p:sld xmlns:p="ppt" xmlns:a="drawing"><p:cSld><p:spTree>${content}</p:spTree></p:cSld></p:sld>`,
    });
    const { html } = await readOfficePreview(file, 'presentation');
    assert.match(html, /justify-content:flex-end;padding:0cqw/);
    assert.match(html, /white-space:pre;overflow-wrap:normal;font-size:0\.625cqw;line-height:1\.125/);
    assert.doesNotMatch(html, /<p style="[^"]*margin-(top|bottom)/);
    assert.match(html, /font-family:Aptos,Microsoft YaHei/);
    assert.match(html, /vertical-align:-0\.3846em/);
    assert.match(html, /box-shadow:1cqw 0cqw 2cqw #000000/);
    assert.match(html, /text-shadow:1cqw 0cqw 2cqw #000000/);
    assert.match(html, /border:none;border-left:none;border-right:0\.2cqw solid #000000/);
    assert.match(html, /<span style="font-size:1\.25cqw">Cell/);
  }
});

test('each slide uses the theme of its own master', async t => {
  const parts = {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldIdLst><p:sldId r:id="one"/><p:sldId r:id="two"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="one" Target="slides/one.xml"/><Relationship Id="two" Target="slides/two.xml"/><Relationship Id="default" Target="slideMasters/one.xml"/></Relationships>',
  };
  for (const [id, color, font] of [['one', '123456', 'Arial'], ['two', '987654', 'Georgia']]) {
    const rel = dir => `<Relationships><Relationship Id="ref" Target="../${dir}/${id}.xml"/></Relationships>`;
    parts[`ppt/slides/_rels/${id}.xml.rels`] = rel('slideLayouts');
    parts[`ppt/slideLayouts/_rels/${id}.xml.rels`] = rel('slideMasters');
    parts[`ppt/slideMasters/_rels/${id}.xml.rels`] = rel('theme');
    parts[`ppt/slideLayouts/${id}.xml`] = '<p:sldLayout xmlns:p="ppt"><p:spTree/></p:sldLayout>';
    parts[`ppt/slideMasters/${id}.xml`] = '<p:sldMaster xmlns:p="ppt"><p:spTree/></p:sldMaster>';
    parts[`ppt/theme/${id}.xml`] = `<a:theme xmlns:a="drawing"><a:clrScheme><a:accent1><a:srgbClr val="${color}"/></a:accent1></a:clrScheme>
      <a:fontScheme><a:majorFont><a:latin typeface="${font}"/></a:majorFont></a:fontScheme></a:theme>`;
    parts[`ppt/slides/${id}.xml`] = `<p:sld xmlns:p="ppt" xmlns:a="drawing"><p:spTree><p:sp><p:spPr>
      <a:solidFill><a:schemeClr val="accent1"/></a:solidFill></p:spPr>
      <p:txBody><a:p><a:r><a:rPr><a:latin typeface="+mj-lt"/></a:rPr><a:t>${id}</a:t></a:r></a:p></p:txBody>
      </p:sp></p:spTree></p:sld>`;
  }
  const { html } = await readOfficePreview(archive(t, parts), 'presentation');
  const pages = html.split('<section class="slide-page">');
  assert.match(pages[1], /background:#123456.*font-family:Arial/);
  assert.match(pages[2], /background:#987654.*font-family:Georgia/);
});

test('slide default fonts, shape font references and explicit table regions cascade', async t => {
  const xfrm = '<a:xfrm flipH="true"><a:off x="0" y="0"/><a:ext cx="500000" cy="500000"/></a:xfrm>';
  const body = label => `<a:txBody><a:p><a:r><a:t>${label}</a:t></a:r></a:p></a:txBody>`;
  const file = archive(t, {
    'ppt/presentation.xml': `<p:presentation xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel">
      <p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst>
      <p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"><a:latin typeface="Default Face"/></a:defRPr></a:lvl1pPr></p:defaultTextStyle>
    </p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `<Relationships><Relationship Id="master" Target="slideMasters/master.xml"/>
      <Relationship Id="styles" Target="tableStyles.xml"/><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>`,
    'ppt/slideMasters/master.xml': '<p:sldMaster xmlns:p="ppt"/>',
    'ppt/slideMasters/_rels/master.xml.rels': '<Relationships><Relationship Id="theme" Target="../theme/theme.xml"/></Relationships>',
    'ppt/theme/theme.xml': '<a:theme xmlns:a="drawing"><a:fontScheme><a:majorFont><a:latin typeface="Georgia"/></a:majorFont></a:fontScheme></a:theme>',
    'ppt/tableStyles.xml': `<a:tblStyleLst xmlns:a="drawing"><a:tblStyle styleId="custom">
      <a:firstRow><a:tcTxStyle b="on"><a:srgbClr val="FFFFFF"/></a:tcTxStyle>
      <a:tcStyle><a:fill><a:solidFill><a:srgbClr val="123456"/></a:solidFill></a:fill></a:tcStyle></a:firstRow>
    </a:tblStyle></a:tblStyleLst>`,
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="ppt" xmlns:a="drawing"><p:spTree>
      <p:sp><p:spPr>${xfrm}</p:spPr>${body('Default')}</p:sp>
      <p:sp><p:spPr>${xfrm}</p:spPr><p:style><a:fontRef idx="major"><a:srgbClr val="224466"/></a:fontRef></p:style>${body('Theme')}</p:sp>
      <p:graphicFrame>${xfrm}<a:tbl><a:tblPr firstRow="true"><a:tableStyleId>custom</a:tableStyleId></a:tblPr>
      <a:tr><a:tc gridSpan="2">${body('Header')}</a:tc><a:tc hMerge="true">${body('Duplicate')}</a:tc></a:tr>
      </a:tbl></p:graphicFrame></p:spTree></p:sld>`,
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /scaleX\(-1\)/);
  assert.match(html, /font-family:Default Face[^"]*">Default/);
  assert.match(html, /color:#224466;font-family:Georgia[^"]*">Theme/);
  assert.match(html, /colspan="2"[^>]*background:#123456/);
  assert.match(html, /font-weight:700[^"]*color:#ffffff[^"]*">Header/);
  assert.doesNotMatch(html, /Duplicate/);
});

test('slide autofit, tabs, bullet fonts, live dates and polygon masks follow DrawingML', async t => {
  const xfrm = '<a:xfrm><a:off x="0" y="0"/><a:ext cx="3657600" cy="914400"/></a:xfrm>';
  const file = archive(t, {
    'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldSz cx="9144000" cy="5143500"/><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
    'ppt/slides/slide1.xml': `<p:sld xmlns:p="ppt" xmlns:a="drawing"><p:spTree>
      <p:sp><p:spPr>${xfrm}</p:spPr><p:txBody><a:bodyPr><a:spAutoFit/></a:bodyPr>
        <a:p><a:pPr><a:buFont typeface="Wingdings"/><a:buChar char="l"/>
        <a:tabLst><a:tab pos="914400" algn="r"/></a:tabLst></a:pPr>
        <a:r><a:rPr u="sng" strike="sngStrike"/><a:t>A&#9;B</a:t></a:r></a:p>
        <a:p><a:fld type="datetime1"><a:rPr lang="en-US"/><a:t>old-date</a:t></a:fld></a:p>
        <a:p><a:fld type="datetime99"><a:t>stored-date</a:t></a:fld></a:p>
      </p:txBody></p:sp>
      <p:pic><p:blipFill/><p:spPr>${xfrm}<a:prstGeom prst="hexagon"/></p:spPr></p:pic>
      <p:sp><p:spPr>${xfrm}<a:prstGeom prst="diamond"/><a:ln w="12700"><a:solidFill><a:srgbClr val="113355"/></a:solidFill><a:prstDash val="dash"/></a:ln></p:spPr>
        <p:txBody><a:p><a:r><a:t>Decision</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:sld>`,
  });
  const { html } = await readOfficePreview(file, 'presentation');
  assert.match(html, /min-height:17\.7778%;height:auto/);
  assert.match(html, /font-family:Wingdings/);
  assert.match(html, /text-decoration:underline line-through/);
  assert.match(html, /grid-template-columns:10cqw 1fr/);
  assert.match(html, /translateX\(-100%\)/);
  assert.doesNotMatch(html, /old-date/);
  assert.match(html, /stored-date/);
  assert.match(html, /class="picture missing"[^>]*clip-path:polygon/);
  assert.match(html, /<polygon [^>]*stroke-dasharray=/);
  assert.match(html, /position:absolute;inset:25%;/);
});

test('slide charts preserve gaps and report fallback and clipping', async t => {
  const series = `<c:ser><c:tx><c:v>Sample &amp; data</c:v></c:tx><c:val><c:numLit>
    <c:pt idx="0"><c:v>5</c:v></c:pt><c:pt idx="2"><c:v>-2</c:v></c:pt>
    </c:numLit></c:val></c:ser>`;
  async function render(n, extra = '') {
    const file = archive(t, {
      'ppt/presentation.xml': '<p:presentation xmlns:p="ppt" xmlns:r="rel"><p:sldIdLst><p:sldId r:id="slide"/></p:sldIdLst></p:presentation>',
      'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="slide" Target="slides/slide1.xml"/></Relationships>',
      'ppt/slides/slide1.xml': '<p:sld xmlns:p="ppt" xmlns:a="drawing" xmlns:r="rel" xmlns:c="chart"><p:spTree><p:graphicFrame><a:xfrm><a:off x="0" y="0"/><a:ext cx="5486400" cy="3657600"/></a:xfrm><c:chart r:id="chart"/></p:graphicFrame></p:spTree></p:sld>',
      'ppt/slides/_rels/slide1.xml.rels': '<Relationships><Relationship Id="chart" Target="../charts/chart.xml"/></Relationships>',
      'ppt/charts/chart.xml': `<c:chartSpace xmlns:c="chart"><c:chart><c:plotArea><c:lineChart>${series.repeat(n)}</c:lineChart>${extra}</c:plotArea></c:chart></c:chartSpace>`,
    });
    return readOfficePreview(file, 'presentation');
  }
  const { html } = await render(1);
  assert.match(html, /<path d="M[0-9. ]+M[0-9. ]+"/);
  assert.match(html, /Sample &amp; data/);
  assert.doesNotMatch(html, /NaN|Infinity/);
  assert.match(html, /<td>5<\/td><td><\/td><td>-2<\/td>/);
  const mixed = await render(9, '<c:barChart/>');
  assert.equal((mixed.html.match(/<th>Sample &amp; data/g) || []).length, 9);
  assert.doesNotMatch(mixed.html, /<svg|<table hidden/);
  const large = await render(33);
  assert.equal(large.truncated, true);
  assert.match(large.html, /partial data/);
});
