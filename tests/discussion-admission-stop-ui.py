"""Exercise Stop during catalog admission through real Electron preload and IPC."""
import json
import os
import socket
import subprocess
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as connection:
        connection.bind(('127.0.0.1', 0))
        return connection.getsockname()[1]


temporary = (repo / '.tmp/discussion-admission-last').resolve()
if temporary.exists():
    import shutil
    shutil.rmtree(temporary, ignore_errors=True)
temporary.mkdir(parents=True)
root = temporary
(root / 'app').mkdir()
(root / 'home').mkdir()
(root / 'app/desktop-config.json').write_text(json.dumps({
    'port': 0, 'autoRefreshBalances': False, 'language': 'en',
}), encoding='utf8')
debug, control = port(), port()
environment = {**os.environ, 'DISCUSSION_UI_TEST_ROOT': str(root), 'DISCUSSION_UI_NAVIGATION': '1',
               'DISCUSSION_UI_ADMISSION_STOP': '1', 'DISCUSSION_UI_CONTROL_PORT': str(control),
               'DSH_HOME': str(root / 'dsh'), 'HOME': str(root / 'home'), 'USERPROFILE': str(root / 'home'),
               'KIMI_CODE_HOME': str(root / 'home/.kimi-code')}
environment.pop('ELECTRON_RUN_AS_NODE', None)
errors = []
with open(root / 'electron.log', 'w', encoding='utf8') as output:
    process = subprocess.Popen([str(repo / 'node_modules/electron/dist/electron.exe'),
                                str(repo / 'tests/discussion-ui-driver.cjs'), f'--remote-debugging-port={debug}'],
                               cwd=repo, env=environment, stdout=output, stderr=output,
                               creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        deadline = time.monotonic() + 50
        while True:
            if process.poll() is not None or time.monotonic() >= deadline:
                raise AssertionError((root / 'electron.log').read_text(encoding='utf8'))
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{debug}/json/version', timeout=.5)
                break
            except OSError:
                time.sleep(.15)
        with sync_playwright() as p:
            browser = p.chromium.connect_over_cdp(f'http://127.0.0.1:{debug}')
            context = browser.contexts[0]
            page = context.pages[0] if context.pages else context.wait_for_event('page', timeout=30000)
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.on('console', lambda message: (root / 'console.log').open('a', encoding='utf8').write(message.text + '\n'))
            page.set_viewport_size({'width': 1280, 'height': 900})
            expect(page.locator('#openDiscussions')).to_be_visible(timeout=30000)
            page.locator('#openDiscussions').click()
            expect(page.locator('#firstGroup')).to_be_visible()
            page.locator('#firstGroup').click()
            page.locator('#title').fill('Admission stop')
            page.locator('#createForm button[type=submit]').click()
            expect(page.locator('#groupTitle')).to_have_text('Admission stop')
            page.locator('#addMember').click()
            page.locator('#memberName').fill('Reviewer')
            page.locator('#saveMember').click()
            expect(page.locator('#message')).to_be_visible()
            page.locator('.mention').click()
            page.locator('#message').fill('Keep this draft')
            page.locator('#message').press('Enter')
            expect(page.locator('#stopAll')).to_be_enabled(timeout=10000)
            page.locator('#stopAll').click()
            expect(page.locator('#stopAll')).to_be_disabled()
            expect(page.locator('#message')).to_have_value('Keep this draft')
            expect(page.locator('.message.user')).to_have_count(0)
            (root / 'drafts.json').write_text(page.evaluate("JSON.stringify(Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('camellia:discussion:'))))"), encoding='utf8')
            assert not errors, errors
            browser.close()
    finally:
        try:
            urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{control}/quit', method='POST'), timeout=3)
            process.wait(timeout=15)
        except Exception:
            process.kill()
            process.wait(timeout=5)
print('PASS: real Electron IPC exposes Stop during catalog admission, cancels before commit and preserves the draft. Synthetic backend only.')
