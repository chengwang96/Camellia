"""Browser regression for the SSH workspace chooser.

Run: python tests/ssh-workspaces-ui.py
Uses the same real IPC/browser driver as tests/workspaces-ui.py with a fake
OpenSSH probe, so it verifies selectors and layout without a real server.
"""
import json
import subprocess
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
driver = subprocess.Popen(['node', str(repo / 'tests/desktop-ui-driver.cjs')], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')

def rpc(method, payload=None):
    driver.stdin.write(json.dumps({'method': method, 'payload': payload}) + '\n')
    driver.stdin.flush()
    line = driver.stdout.readline()
    if not line:
        raise RuntimeError('Test driver exited: ' + driver.stderr.read())
    response = json.loads(line)
    if 'error' in response:
        raise RuntimeError(response['error'])
    return response

bridge = r"""
(() => {
  let onEvent = () => {}, onGoal = () => {}, onRouter = () => {};
  window.testCall = async (method, payload) => {
    const response = await window.testRpc(method, payload);
    for (const event of response.events || []) {
      if (event.channel === 'dsh:conversation-event') onEvent(event.data);
      if (event.channel === 'dsh:conversation-goal') onGoal(event.data);
      if (event.channel === 'dsh:api-router-state') onRouter(event.data);
    }
    return response.result;
  };
  window.dshDesktop = new Proxy({}, { get: (_, method) => {
    if (method === 'platform') return 'win32';
    if (method === 'discussion') return async () => ({ok:true,groups:[]});
    if (['onDiscussionEvent', 'onNetworkHealth', 'onChatContentWidthChanged', 'onDiscussionNavigate', 'onSettingsOverlay',
         'onAdvancedAnimationsChanged', 'onConversationNavigatorChanged', 'onHoverHintsChanged', 'onShortcutsChanged',
         'onEngineSettingsChanged', 'onLanguageChanged', 'onArchivedChanged', 'onCodexSyncChanged',
         'onDataMigrationProgress', 'onProjectBrowserState', 'onProjectBrowserSelection', 'onHarnessNavigate',
         'onConversationStatus', 'onComputerUseProfile', 'onCalendarChanged', 'onWebSurfaceState'].includes(method)) return () => () => {};
    if (method === 'onConversationEvent') return (fn) => { onEvent = fn; };
    if (method === 'onConversationGoal') return (fn) => { onGoal = fn; };
    if (method === 'onApiRouterState') return (fn) => { onRouter = fn; };
    return (payload) => window.testCall(method, payload);
  } });
})();
"""

try:
    rpc('configureTestApi')
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 900, 'height': 900})
        errors = []
        page.on('pageerror', lambda err: errors.append(str(err)))
        page.expose_function('testRpc', rpc)
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/chat/workbench.html').as_uri())
        page.wait_for_load_state('networkidle')
        page.get_by_role('button', name='Add workspace', exact=True).click()
        ssh_action = page.get_by_role('menuitem', name='Add SSH workspace', exact=True)
        expect(ssh_action).to_be_visible()
        page.screenshot(path=str(repo / 'artifacts/workspace-create-menu-2026-12-29.png'))
        ssh_action.click()
        expect(page.locator('#wsHost')).to_be_visible()
        page.locator('#wsHost').fill('lab@gpu-a')
        page.locator('#wsPort').fill('2222')
        page.locator('#wsConnect').click()
        expect(page.locator('#wsSshStatus')).to_contain_text('Connected')
        expect(page.locator('#wsSshFacts')).to_contain_text('Linux')
        expect(page.locator('#wsHost')).to_be_disabled()
        page.locator('#wsBrowse').click()
        expect(page.locator('#wsRemoteList .ws-remote-row')).to_have_count(2)
        page.locator('#wsPath').fill('/')
        page.locator('#wsRemoteList .ws-remote-row').filter(has_text='project').click()
        expect(page.locator('#wsPath')).to_have_value('/data/project')
        page.locator('#wsName').fill('Remote project')
        page.screenshot(path=str(repo / 'artifacts/ssh-workspace-dialog-2026-12-29.png'))
        page.set_viewport_size({'width': 390, 'height': 844})
        page.evaluate("window.CamelliaI18n.setLanguage('zh-CN')")
        expect(page.locator('#wsHint')).to_be_visible()
        page.screenshot(path=str(repo / 'artifacts/ssh-workspace-dialog-mobile-zh-2026-12-29.png'))
        page.evaluate("document.documentElement.dataset.theme = 'dark'")
        page.screenshot(path=str(repo / 'artifacts/ssh-workspace-dialog-mobile-zh-dark-2026-12-29.png'))
        page.evaluate("delete document.documentElement.dataset.theme")
        page.set_viewport_size({'width': 900, 'height': 900})
        page.evaluate("window.CamelliaI18n.setLanguage('en')")
        expect(page.locator('#wsDialogTitle')).to_be_visible()
        page.locator('#wsForm').evaluate('(form) => form.requestSubmit()')
        expect(page.locator('#wsMask')).not_to_be_visible()
        expect(page.locator('section[data-workspace-id]').last).to_contain_text('Remote project')
        assert not errors, errors
        browser.close()
finally:
    driver.stdin.close()
    driver.terminate()
    driver.wait(timeout=5)
