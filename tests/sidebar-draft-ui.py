"""A saved composer draft uses the sidebar's existing status slot. No model calls."""
import ast
import json
import subprocess
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


repo = Path(__file__).resolve().parents[1]
module = ast.parse((repo / 'tests/shared-chat-ui.py').read_text(encoding='utf-8'))
fixture = next(ast.literal_eval(node.value) for node in module.body
               if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'fixture' for target in node.targets))
bridge_node = next(node for node in module.body if isinstance(node, ast.Assign)
                   and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))
bridge = ast.literal_eval(bridge_node.value.func.value).replace('FIXTURE', json.dumps(fixture))


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 960, 'height': 700})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script(bridge)
    page.goto((repo / 'src/renderer/chat/workbench.html').as_uri()
              + '?harness=claude&conversation=shared-fixture', wait_until='networkidle')
    page.wait_for_function('uiReady')
    status = page.locator('[data-sid="shared-fixture"] .session-item-time')
    expect(status).not_to_have_text('Draft')
    ordinary_color = status.evaluate('(element) => getComputedStyle(element).color')
    page.evaluate("""() => {
      window.initialDraftRow = document.querySelector('[data-sid="shared-fixture"]');
      window.draftReadKeys = [];
      const read = Storage.prototype.getItem;
      Storage.prototype.getItem = function(key) {
        if (String(key).startsWith('camellia-chat-draft:')) draftReadKeys.push(String(key));
        return read.call(this, key);
      };
    }""")

    page.locator('#input').fill('Unsent draft')
    expect(status).to_have_text('Draft')
    assert page.evaluate('initialDraftRow === document.querySelector(\'[data-sid="shared-fixture"]\')'), 'Draft status rebuilt the conversation row'
    assert page.evaluate('draftReadKeys.every(key => key === "camellia-chat-draft:shared-fixture")'), page.evaluate('draftReadKeys')
    assert 'is-draft' in status.get_attribute('class')
    assert status.evaluate('(element) => getComputedStyle(element).color') != ordinary_color
    page.locator('#input').fill('')
    expect(status).not_to_have_text('Draft')
    assert 'is-draft' not in status.get_attribute('class')
    assert status.evaluate('(element) => getComputedStyle(element).color') == ordinary_color

    page.evaluate('addAttachments(["D:/Fixture/attachment-only.txt"])')
    expect(status).to_have_text('Draft')
    assert 'is-draft' in status.get_attribute('class')
    chip = page.locator('#inputCard .attachment-ref-chip').first
    chip.hover()
    chip.locator('.attachment-ref-remove').click()
    expect(status).not_to_have_text('Draft')
    assert 'is-draft' not in status.get_attribute('class')

    page.evaluate('CamelliaI18n.setLanguage("zh-CN")')
    page.locator('#input').fill('中文草稿')
    expect(status).to_have_text('草稿')
    page.locator('#input').fill('')
    expect(status).not_to_have_text('草稿')

    assert not errors, errors
    browser.close()
    print('Sidebar draft status checks passed')


def test_new_session_drafts():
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

    def command(action, payload=None):
        result = rpc('conversationCommand', {'engine': 'claude', 'action': action, 'payload': {} if payload is None else payload})['result']
        assert result['ok'], result
        return result

    try:
        rpc('configureTestApi')
        fixtures = rpc('fixtures')['result']
        existing = fixtures['conversationId']
        workspace = command('meta-op', {'op': 'create-workspace', 'name': 'Draft project', 'path': fixtures['alpha']})['workspace']['id']
        driver_module = ast.parse((repo / 'tests/workspaces-ui.py').read_text(encoding='utf-8'))
        ipc_bridge = next(ast.literal_eval(node.value) for node in driver_module.body
                          if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'bridge' for target in node.targets))

        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={'width': 1180, 'height': 820})
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.expose_function('testRpc', rpc)
            page.add_init_script(ipc_bridge + """(() => {
              const call = window.testCall;
              window.testCall = async (method, payload) => {
                if (['onCalendarChanged', 'onWebSurfaceState', 'onComputerUseProfile'].includes(method)) return;
                const result = await call(method, payload);
                if (window.dropDraftResponse && method === 'conversationCommand' && payload.action === 'create-draft-session') {
                  window.dropDraftResponse = false;
                  return {ok: false, error: 'Draft acknowledgement lost'};
                }
                return result;
              };
            })();""")
            url = (repo / 'src/renderer/chat/workbench.html').as_uri() + '?harness=claude'
            page.goto(url + '&conversation=' + existing, wait_until='networkidle')

            def wait_for_session(session_id):
                page.wait_for_function('id => uiReady && !loadingSession && context.sessionId === id', arg=session_id)

            def session_row(session_id):
                return page.locator(f'[data-sid="{session_id}"]')

            def expect_draft(parent, session_id):
                expect(parent.locator(f'[data-sid="{session_id}"] .session-item-time')).to_have_text('Draft')

            composer = page.locator('#input')
            new_session = page.locator('#newSessionBtn')
            independent = page.locator('#independentSessions')
            project = page.locator(f'section[data-workspace-id="{workspace}"]')
            new_project_session = project.get_by_role('button', name='New session in Draft project', exact=True)
            wait_for_session(existing)

            new_session.click()
            wait_for_session(None)
            text_id = page.evaluate('context.draftId')
            composer.fill('Unsent text to keep')
            session_row(existing).click()
            wait_for_session(existing)
            expect_draft(independent, text_id)
            expect(composer).to_have_value('')
            assert command('load-session', text_id)['messages'] == []

            new_project_session.click()
            wait_for_session(None)
            file_id = page.evaluate('context.draftId')
            page.locator('#attachBtn').click()
            page.get_by_role('button', name='Files', exact=True).click()
            expect(page.locator('#inputCard .attachment-ref-name').filter(has_text='notes.txt')).to_have_count(1)
            new_project_session.click()
            wait_for_session(None)
            expect_draft(project, file_id)
            expect(composer).to_have_value('')
            expect(page.locator('#inputCard .attachment-ref-name').filter(has_text='notes.txt')).to_have_count(0)
            assert command('load-session', file_id)['workspaceId'] == workspace

            retry_id = page.evaluate('context.draftId')
            composer.fill('Draft can be retried')
            page.evaluate('window.dropDraftResponse = true')
            new_session.click()
            expect(page.locator('#statusLine')).to_have_text('Draft acknowledgement lost')
            wait_for_session(None)
            expect(composer).to_have_value('Draft can be retried')
            new_session.click()
            wait_for_session(None)
            expect(composer).to_have_value('')
            expect_draft(project, retry_id)
            assert rpc('lastProcess')['result'] is None

            pending_id = page.evaluate('context.draftId')
            composer.fill('Unsent text before a fresh page')
            page.evaluate("localStorage.setItem('camellia-chat-draft:new:standalone', JSON.stringify({text: 'Older unsent draft'}))")
            page.goto(url + '&new=1', wait_until='networkidle')
            wait_for_session(None)
            expect(composer).to_have_value('')
            expect_draft(independent, pending_id)
            legacy = [row['id'] for row in command('list-sessions')['sessions']
                      if row['id'] not in {existing, text_id, file_id, retry_id, pending_id}]
            assert len(legacy) == 1, legacy
            expect_draft(independent, legacy[0])

            rpc('restart')
            page.reload(wait_until='networkidle')
            wait_for_session(None)
            expect(composer).to_have_value('')
            session_row(file_id).click()
            wait_for_session(file_id)
            expect(composer).to_have_value('[Attachment #1][Attachment #2]')
            expect(page.locator('#inputCard .attachment-ref-name').filter(has_text='notes.txt')).to_have_count(1)
            session_row(text_id).click()
            wait_for_session(text_id)
            expect(composer).to_have_value('Unsent text to keep')
            expect(page.locator('#inputCard .attachment-ref-name').filter(has_text='notes.txt')).to_have_count(0)

            rpc('configureTestApi')
            page.locator('#send').click()
            page.wait_for_function('!sending')
            assert page.evaluate('currentRunId !== null'), page.locator('#chat').inner_text()
            assert page.evaluate("window.testCall('finishTurn')") == text_id
            assert command('load-session', text_id)['messages'][0]['text'] == 'Unsent text to keep'
            expect(composer).to_have_value('')
            page.wait_for_function('!running && !sidebarLoadTimer')
            page.evaluate('sidebar.load()')
            assert not errors, errors
            browser.close()
    finally:
        if driver.poll() is None:
            try:
                rpc('cleanup')
            finally:
                driver.terminate()
        driver.wait(timeout=10)


test_new_session_drafts()
print('New-session drafts survive navigation, repeated creation and restart')
