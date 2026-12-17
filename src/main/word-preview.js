'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const JSZip = require('jszip');
const { XMLSerializer } = require('@xmldom/xmldom');

async function wordPreview(entries, bytes, xml, language = 'en', { comments = false } = {}) {
  const archive = new JSZip();
  for (const [name, entry] of entries) {
    if (entry.type === 'Directory') continue;
    if (name.includes('..') || name.startsWith('/') || name.includes('\\')) throw new Error('Invalid Office archive path.');
    if (/\.(xml|rels)$/i.test(name)) {
      const document = await xml(name);
      for (const node of Array.from(document.getElementsByTagName('*'))) {
        if (node.localName === 'Relationship' && node.getAttribute('TargetMode') === 'External') node.parentNode.removeChild(node);
      }
      archive.file(name, new XMLSerializer().serializeToString(document));
    } else if (/\.(png|jpe?g|gif|webp)$/i.test(name)) archive.file(name, await bytes(name));
  }
  const payload = await archive.generateAsync({ type: 'base64', compression: 'DEFLATE' });
  const nonce = crypto.randomBytes(18).toString('base64');
  const library = name => fs.readFileSync(name, 'utf8').replace(/<\/script/gi, '<\\/script');
  const zipScript = library(path.join(path.dirname(require.resolve('jszip/package.json')), 'dist/jszip.min.js'));
  const docxScript = library(path.join(path.dirname(require.resolve('docx-preview')), 'docx-preview.min.js'));
  const chinese = language === 'zh-CN';
  const copy = chinese ? {
    rendering: comments ? '正在渲染文档和批注…' : '正在渲染文档…',
    slow: '渲染耗时较长，可关闭预览。',
    failed: '无法渲染此文档，请使用系统软件打开。',
  } : {
    rendering: comments ? 'Rendering document and comments…' : 'Rendering document…',
    slow: 'Rendering is taking longer than expected. You can close the preview.',
    failed: 'Cannot render this document. Open with the system app.',
  };
  const html = `<!doctype html><html lang="${chinese ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"><style>
    body{margin:0;background:#e9ebee;color:#202124;font:14px Arial,sans-serif}#status{padding:12px}#document{overflow:auto}.docx-wrapper{box-sizing:border-box;width:max-content;min-width:100%;padding:20px!important}.docx-wrapper>section.docx{margin-bottom:20px}.docx-comment-ref{position:relative;z-index:1;margin-inline:2px;padding:0 3px;border-radius:4px;background:#fff3bf;color:#8a6100;font-size:11px;vertical-align:super;cursor:help}.docx-comment-popover{max-width:min(36ch,70vw);color:#202124;line-height:1.5}.docx-comment-author,.docx-comment-date{font-size:11px}.docx-comment-popover{display:none}.docx-comment-ref:hover~.docx-comment-popover,.docx-comment-ref:focus~.docx-comment-popover{display:block}
  </style></head><body><p id="status">${copy.rendering}</p><div id="document"></div>
  <script nonce="${nonce}">${zipScript}</script><script nonce="${nonce}">${docxScript}</script>
  <script nonce="${nonce}">
    document.addEventListener('click',event=>{if(event.target.closest('a'))event.preventDefault()});
    const data=Uint8Array.from(atob('${payload}'),character=>character.charCodeAt(0));
    const status=document.getElementById('status');
    const timer=setTimeout(()=>{status.textContent=${JSON.stringify(copy.slow)}},15000);
    // docx-preview always centres paper in its wrapper. If the panel is
    // narrower than the page, that puts the left margin under the panel's
    // scroll origin. Scale the wrapper only when it would overflow; otherwise
    // preserve Word's physical page size and just centre it.
    const fitPage=()=>{
      const host=document.getElementById('document'),wrapper=host.querySelector('.docx-wrapper');
      if(!wrapper) return;
      wrapper.style.zoom='1';
      const width=wrapper.offsetWidth, available=host.clientWidth;
      if(width>available) wrapper.style.zoom=String(Math.max(.35,(available-1)/width));
    };
    docx.renderAsync(data,document.getElementById('document'),null,{useBase64URL:true,renderAltChunks:false,ignoreFonts:true,ignoreLastRenderedPageBreak:false,renderHeaders:true,renderFooters:true,renderFootnotes:true,renderEndnotes:true,renderComments:${comments ? 'true' : 'false'},experimental:false})
      .then(()=>{
        clearTimeout(timer);
        status.remove();
        fitPage();
        if(typeof ResizeObserver==='function') new ResizeObserver(fitPage).observe(document.getElementById('document'));
        else addEventListener('resize',fitPage);
      }).catch(()=>{clearTimeout(timer);status.textContent=${JSON.stringify(copy.failed)}});
  </script></body></html>`;
  return html;
}

module.exports = { wordPreview };
