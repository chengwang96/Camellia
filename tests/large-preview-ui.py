"""Large-file regression in the actual desktop workbench, with a chunked test bridge."""
import ast
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
module = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
values = {node.targets[0].id: node.value for node in module.body
          if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name)}
bridge = ast.literal_eval(values['bridge'].func.value).replace('FIXTURE', json.dumps(ast.literal_eval(values['fixture'])))
bridge += r"""
(() => {
  const unit = 512 * 1024;
  const block = new TextEncoder().encode(('log'.padEnd(63, '.') + '\n').repeat(unit / 64));
  const table = new TextEncoder().encode('name,value\r\n' + 'repeat,twenty characters\r\n'.repeat(999999) +
    '"Final, line","跨块\n末条"\r\nextra,omitted\r\n');
  window.reads = {};
  window.dshDesktop.projectBrowserCommand = async () => ({ok:true, state:{
    sessionId:'shared-fixture', tabs:[], annotations:[], discovery:{candidates:[]}
  }});
  window.dshDesktop.previewFile = async path => {
    const name = path.split('/').pop(), extension = name.split('.').pop();
    const size = extension === 'csv' ? table.length : 100 * 1024 * 1024;
    return {ok:true, file:{path, name, extension, size, kind:'text',
      textSource:{token:name, length:size}, truncated:name === 'overflow.log'}};
  };
  window.dshDesktop.previewTextChunk = async (token, offset) => {
    window.reads[token] = (window.reads[token] || 0) + 1;
    if (token.endsWith('.csv')) return table.subarray(offset, offset + unit);
    if (token === 'slow.log') await new Promise(resolve => window.finishSlow = resolve);
    const data = block.slice();
    if (!offset) data.set(new TextEncoder().encode('FIRST'));
    if (offset === unit * 100) data.set(new TextEncoder().encode('HALFWAY'));
    if (offset === unit * 199) data.set(new TextEncoder().encode('LAST'), data.length - 5);
    return data;
  };
})();
"""

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1440, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=codex&conversation=shared-fixture',
              wait_until='networkidle')
    page.wait_for_function('uiReady')

    def open_file(name, line=0):
        page.evaluate("([name, line]) => openFilePreview('C:/outputs/' + name, {line})", [name, line])

    open_file('slow.log')
    page.wait_for_function('window.finishSlow !== undefined')
    open_file('overflow.log', 819201)
    page.evaluate('finishSlow()')
    view = page.locator('.virtual-text')
    text = view.locator('pre')
    expect(text).to_contain_text('HALFWAY', timeout=20000)
    expect(page.locator('#fileViewerEdit')).to_be_hidden()
    expect(page.locator('#fileViewerBody > .file-preview-notice')).to_contain_text('100 MB')
    assert page.evaluate("reads['slow.log']") == 1
    assert page.evaluate("reads['overflow.log']") == 200
    assert text.evaluate("el => el.textContent.split('\\n').length") < 100
    page.evaluate("CamelliaProjectPreview.closeFileTab('C:/outputs/slow.log')")
    view.evaluate('el => el.scrollTop = el.scrollHeight')
    expect(text).to_contain_text('LAST')
    assert text.evaluate('el => el.getBoundingClientRect().bottom <= el.closest(".virtual-text").getBoundingClientRect().bottom + 2')
    view.evaluate('el => el.scrollTop = 0')
    expect(text).to_contain_text('FIRST')

    open_file('million.csv')
    page.evaluate("CamelliaProjectPreview.closeFileTab('C:/outputs/overflow.log')")
    rows = page.locator('.data-preview tbody tr')
    expect(rows).to_have_count(100, timeout=10000)
    status = page.locator('.data-preview-status')
    expect(status).to_contain_text('1000000 rows', timeout=20000)
    expect(status).to_contain_text('1,000,000 rows and 200 columns')
    jump = page.get_by_role('spinbutton', name='Go to page')
    jump.fill('10000')
    jump.press('Enter')
    expect(rows.last).to_contain_text('Final, line')
    box = page.locator('.data-preview').get_by_role('searchbox')
    box.fill('repeat')
    box.fill('末条')
    expect(rows).to_have_count(1, timeout=10000)
    expect(rows.first.locator('th')).to_have_text('1000001')
    expect(rows.first.locator('td').last).to_have_text('跨块\n末条')
    box.fill('')
    expect(jump).to_have_value('1')
    page.get_by_label('First row is header').uncheck()
    expect(rows.first).to_contain_text('name')
    for width in [960, 1440]:
        page.set_viewport_size({'width': width, 'height': 740})
        assert page.locator('.table-preview').evaluate('el => el.scrollWidth <= el.clientWidth + 1')
    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    page.emulate_media(color_scheme='dark')
    open_file('large.json')
    expect(text).to_contain_text('FIRST')
    expect(page.locator('#fileViewerBody > .file-preview-notice')).to_contain_text('20 MB')
    expect(page.locator('.json-code-preview')).to_have_count(0)
    open_file('million.csv')
    expect(page.get_by_role('spinbutton', name='跳转到页')).to_be_enabled(timeout=20000)
    expect(status).to_contain_text('100 万行')
    page.evaluate("CamelliaProjectPreview.closeFileTab('C:/outputs/large.json')")
    page.locator('.workspace-tab.is-active').hover()
    page.locator('.workspace-tab.is-active .workspace-tab-close').click(timeout=5000)
    expect(page.locator('.table-preview')).to_have_count(0)
    assert not errors, errors
    browser.close()
print('Large previews passed: 100 MiB log, line jump, cancellation and 1,000,000-row CSV')
