"""Visual and IPC checks for the reply-level fork action.

Uses the existing isolated desktop harness, so it renders the production
workbench and records the real conversation command sent by the button.
"""

import json
import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

repo = Path(__file__).resolve().parents[1]
screenshots = repo / 'dist/ui-preview'
screenshots.mkdir(parents=True, exist_ok=True)
driver = subprocess.Popen(
    ['node', str(repo / 'tests/desktop-ui-driver.cjs')],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    text=True, encoding='utf-8',
)


def rpc(method, payload=None):
    driver.stdin.write(json.dumps({'method': method, 'payload': payload}) + '\n')
    driver.stdin.flush()
    line = driver.stdout.readline()
    if not line:
        raise RuntimeError(driver.stderr.read())
    response = json.loads(line)
    if 'error' in response:
        raise RuntimeError(response['error'])
    return response


bridge = """(() => {
  const listeners = {};
  const channels = {'dsh:conversation-event': 'onConversationEvent', 'dsh:conversation-goal': 'onConversationGoal',
    'dsh:conversation-status': 'onConversationStatus', 'dsh:api-router-state': 'onApiRouterState',
    'dsh:provider-insights': 'onProviderInsights'};
  window.dshDesktop = new Proxy({}, { get: (_, method) => method.startsWith('on')
    ? fn => { listeners[method] = fn; }
    : async payload => {
      const response = await window.testRpc(method, payload);
      for (const event of response.events || []) listeners[channels[event.channel]]?.(event.data);
      return response.result;
    }
  });
})();"""


try:
    seed = rpc('seedForkHistory', {'count': 8})['result']
    with tempfile.TemporaryDirectory(prefix='camellia-fork-ui-') as temp, sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1320, 'height': 900}, color_scheme='light')
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.expose_function('testRpc', lambda method, payload=None: rpc(method, payload))
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/chat/workbench.html').as_uri()
                  + '?harness=codex&conversation=' + seed['sessionId'])
        page.wait_for_load_state('networkidle')
        expect(page.locator('#headerTitle')).to_have_text('Fork action UI')
        turns = page.locator('.turn')
        expect(turns).to_have_count(8)
        forks = page.locator('.turn .message-fork')
        expect(forks).to_have_count(8)
        assert all(forks.nth(index).is_visible() for index in range(8))
        assert page.evaluate("[...document.querySelectorAll('.turn .message-fork')].every(button => button.offsetWidth >= 30 && button.offsetHeight >= 28)")
        last_turn = turns.nth(7)
        last_turn.scroll_into_view_if_needed()
        last_turn.hover()
        page.screenshot(animations='disabled', path=str(screenshots / 'fork-message-footer.png'))
        forks.nth(3).click()
        page.wait_for_function("document.activeElement === document.getElementById('input')")
        page.wait_for_function("context.sessionId !== '" + seed['sessionId'] + "'")
        command = None
        for _ in range(80):
            commands = rpc('conversationCommands')['result']
            command = next((entry for entry in reversed(commands) if entry.get('action') == 'fork-session'), None)
            if command and command.get('action') == 'fork-session':
                break
            page.wait_for_timeout(100)
        assert command['action'] == 'fork-session', command
        assert command['payload']['userSeq'] == seed['turns'][3]['userSeq'], command
        assert command['payload']['assistantSeq'] == seed['turns'][3]['assistantSeq'], command
        assert 'Fork of Fork action UI' in command['payload']['title'], command
        header = page.locator('#headerTitle')
        expect(header).to_have_text('Fork of Fork action UI')
        # The child includes the first four requests and replies, not the later
        # half of the source. The action must not change or archive the source.
        assert page.evaluate("document.querySelectorAll('.msg-user').length") == 4
        assert page.evaluate("document.querySelectorAll('.turn').length") == 4
        assert not errors, errors
        browser.close()
        print(json.dumps({'ok': True, 'sessionId': seed['sessionId'], 'forkCommand': command,
                          'sourceTurns': 8, 'childTurns': 4}, ensure_ascii=False))
finally:
    try:
        rpc('cleanup')
    except Exception:
        pass
    driver.stdin.close()
    driver.wait(timeout=30)
