"""Check the permission picker in full and compact desktop composers."""
import json
from pathlib import Path
import subprocess
from playwright.sync_api import expect, sync_playwright

repo = Path(__file__).resolve().parents[1]
driver = subprocess.Popen(['node', str(repo / 'tests/desktop-ui-driver.cjs')], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')

def rpc(method, payload=None):
    if method == 'previewFile':
        return {'result': {'ok': True, 'file': {'kind': 'text', 'name': 'Preview fixture',
                           'path': 'C:/fixture/preview.txt', 'size': 15, 'text': 'Preview fixture'}}}
    driver.stdin.write(json.dumps({'method': method, 'payload': payload}) + '\n')
    driver.stdin.flush()
    line = driver.stdout.readline()
    if not line:
        raise RuntimeError(driver.stderr.read())
    r = json.loads(line)
    if 'error' in r:
        raise RuntimeError(r['error'])
    return r

bridge = """(() => {
  const listeners = {};
  window.dshDesktop = new Proxy({}, { get: (_, method) => method.startsWith('on')
    ? fn => { listeners[method] = fn; }
    : async payload => (await window.testRpc(method, payload)).result
  });
})();"""

try:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1100, 'height': 800})
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.expose_function('testRpc', rpc)
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/chat/workbench.html').as_uri())
        page.wait_for_load_state('networkidle')
        permission = page.locator('#selPermission')
        caption = permission.locator('selectedcontent')
        expect(caption).to_be_visible()
        page.evaluate("window.CamelliaI18n.setLanguage('zh-CN')")
        expect(permission.locator('option')).to_have_text(['每步操作先问我', '常规自动，风险再问', '工具全部放行'])
        expect(caption).to_have_text('常规自动，风险再问')

        page.evaluate("""() => {
          currentModel = 'custom-provider/model-with-a-long-name';
          lastCallUsage = {input_tokens: 50, context_window: 10000};
          $('composerMetrics').hidden = false;
          renderModelPill(); updateCtxRing();
          return openFilePreview('C:/fixture/preview.txt');
        }""")
        page.locator('#fileViewerResize').press('End')
        expect(caption).to_be_hidden()
        expect(permission.locator('.pill-icon')).to_be_visible()
        assert permission.evaluate("el => getComputedStyle(el, '::picker-icon').display === 'none'")
        assert page.locator('.input-row').evaluate("""row => {
          const {left, right} = row.getBoundingClientRect();
          return [...row.querySelectorAll('#attachBtn, #selPermission, #modelPill, #send')].every(control => {
            const bounds = control.getBoundingClientRect();
            return bounds.width > 0 && bounds.left >= left && bounds.right <= right;
          });
        }""")
        assert page.locator('#composerMetrics').evaluate("""metrics => {
          const ring = metrics.querySelector('#ctxRing');
          const {left, right} = metrics.getBoundingClientRect();
          const bounds = ring.getBoundingClientRect();
          return bounds.width > 0 && bounds.left >= left && bounds.right <= right;
        }""")
        permission.hover()
        expect(page.locator('.camellia-tooltip.is-visible')).to_have_text('常规自动，风险再问')
        permission.focus()
        page.keyboard.press('Space')
        permission.get_by_role('option', name='工具全部放行').click()
        expect(permission).to_have_value('full')
        page.locator('#modelPill').click()
        expect(page.locator('.dsh-pop .pop-row').first).to_be_visible()

        page.locator('#fileViewerClose').click()
        expect(caption).to_be_visible()
        expect(caption).to_have_text('工具全部放行')
        assert not errors, errors
        print('PASS')
        browser.close()
finally:
    driver.kill()
