"""Browser regression against real main-process IPC and a fake local Claude CLI.

Run: python tests/workspaces-ui.py [--screenshot PATH]
Requires Python Playwright and its Chromium browser; no API credentials needed.
"""
import argparse
import json
import re
import sys
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright, expect

parser = argparse.ArgumentParser()
parser.add_argument('--screenshot', type=Path)
args = parser.parse_args()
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
    if (method === 'platform') return window.testPlatform || 'win32';
    if (method === 'discussion') return async () => ({ok:true,groups:[]});
    if (['onDiscussionEvent', 'onNetworkHealth', 'onChatContentWidthChanged', 'onDiscussionNavigate', 'onSettingsOverlay',
         'onAdvancedAnimationsChanged', 'onConversationNavigatorChanged', 'onHoverHintsChanged', 'onShortcutsChanged'].includes(method)) return () => () => {};
    if (method === 'onEngineSettingsChanged') return () => () => {};
    if (method === 'onLanguageChanged') return () => () => {};
    if (['onArchivedChanged', 'onCodexSyncChanged', 'onDataMigrationProgress', 'onProjectBrowserState', 'onProjectBrowserSelection',
         'onComputerUseProfile', 'onCalendarChanged', 'onWebSurfaceState'].includes(method)) return () => () => {};
    if (method === 'onHarnessNavigate') return () => () => {};
    if (method === 'onConversationEvent') return (fn) => { onEvent = fn; };
    if (method === 'onConversationGoal') return (fn) => { onGoal = fn; };
    if (method === 'onConversationStatus') return () => () => {};
    if (method === 'onApiRouterState') return (fn) => { onRouter = fn; };
    return (payload) => window.testCall(method, payload);
  } });
})();
"""

try:
    rpc('configureTestApi')
    fixtures = rpc('fixtures')['result']

    def mac_app_bundle(executable):
        marker = executable.rfind('.app/')
        if marker >= 0:
            return executable[:marker + 4]
        return executable if executable.endswith('.app') else None

    def assert_vscode_launch(process, executable, workspace, app):
        if sys.platform == 'win32':
            assert Path(process['exe']).name.lower() == 'cmd.exe', process
            assert process['args'] == ['/d', '/s', '/c',
                'start "" "%CAMELLIA_VSCODE_EXECUTABLE%" "%CAMELLIA_VSCODE_WORKSPACE%"'], process
        elif sys.platform == 'darwin':
            if app:
                assert process['exe'] == '/usr/bin/open', process
                assert process['args'] == ['-a', app, workspace], process
            else:
                assert process['exe'] == executable, process
                assert process['args'] == [workspace], process
        else:
            assert process['exe'] == executable, process
            assert process['args'] == [workspace], process

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width': 1320, 'height': 900}, device_scale_factor=1)
        errors = []
        page.on('pageerror', lambda err: errors.append(str(err)))
        page.expose_function('testRpc', rpc)
        page.add_init_script(bridge)
        page.goto((repo / 'src/renderer/chat/workbench.html').as_uri())
        page.wait_for_load_state('networkidle')
        expect(page.locator('.ws-row.active')).to_have_count(0)
        expect(page.locator(f'#independentSessions [data-sid="{fixtures["conversationId"]}"]')).to_be_visible()

        # Native folder picker path/name, keyboard submission, and first workspace.
        page.get_by_role('button', name='Add workspace', exact=True).click()
        page.get_by_role('menuitem', name='New local workspace', exact=True).click()
        page.locator('#wsBrowse').click()
        expect(page.locator('#wsName')).to_have_value('Alpha Project')
        expect(page.locator('#wsPath')).to_have_value(fixtures['alpha'])
        page.locator('#wsName').press('Enter')
        expect(page.locator('#wsMask')).not_to_be_visible()
        expect(page.locator('.ws-row.active')).to_have_count(1)
        alpha = page.locator('section[data-workspace-id]').first.get_attribute('data-workspace-id')

        # Platform-specific names open the directory itself through real IPC.
        # The system shell is captured so this test never opens desktop windows.
        open_count = 0
        for platform, en_label, zh_label in [
            ('win32', 'Open in File Explorer', '在资源管理器中打开'),
            ('darwin', 'Open in Finder', '在 Finder 中打开'),
            ('linux', 'Open in file manager', '在文件管理器中打开'),
        ]:
            page.evaluate('(platform) => { window.testPlatform = platform; }', platform)
            for language, label in [('en', en_label), ('zh-CN', zh_label)]:
                page.evaluate('(language) => window.CamelliaI18n.setLanguage(language)', language)
                page.locator(f'section[data-workspace-id="{alpha}"] .ws-row .session-more').last.click()
                action = page.get_by_role('menuitem', name=label, exact=True)
                expect(action).to_be_enabled()
                if args.screenshot and language == 'zh-CN':
                    args.screenshot.parent.mkdir(parents=True, exist_ok=True)
                    page.screenshot(path=str(args.screenshot.with_name(args.screenshot.stem + '-open-' + platform + '.png')), animations='disabled')
                action.click()
                open_count += 1
                page.wait_for_function('(count) => window.testCall("openedExternalPaths").then(paths => paths.length === count)', arg=open_count)
                assert rpc('openedExternalPaths')['result'][-1] == fixtures['alpha']
                assert page.evaluate('context.sessionId') is None
        page.evaluate("window.testPlatform = 'win32'; window.CamelliaI18n.setLanguage('en')")

        # VS Code auto-detection and an explicitly selected installation use the real launcher IPC.
        installations = rpc('vscodeInstallations')['result']['installations']
        assert installations, 'The UI fixture did not expose a VS Code installation'
        detected_vscode = installations[0]['path']
        for language, label in [('en', 'Open in VS Code'), ('zh-CN', '在 VS Code 中打开')]:
            page.evaluate('(language) => window.CamelliaI18n.setLanguage(language)', language)
            page.locator(f'section[data-workspace-id="{alpha}"] .ws-row .session-more').last.click()
            action = page.get_by_role('menuitem', name=label, exact=True)
            expect(action).to_be_enabled()
            if language == 'en':
                action.click()
                page.wait_for_function("() => window.testCall('lastProcess').then(proc => proc && proc.unrefed)")
                launched = rpc('lastProcess')['result']
                assert_vscode_launch(launched, detected_vscode, fixtures['alpha'], mac_app_bundle(detected_vscode))
            else:
                page.keyboard.press('Escape')
        assert rpc('workbenchSaveSettings', {'vscodePath': fixtures['vscodeInsiders']})['result']['ok']
        page.evaluate("window.CamelliaI18n.setLanguage('en')")
        page.locator(f'section[data-workspace-id="{alpha}"] .ws-row .session-more').last.click()
        page.get_by_role('menuitem', name='Open in VS Code', exact=True).click()
        page.wait_for_function("expected => window.testCall('lastProcess').then(proc => proc && (proc.exe === expected || proc.exe.endsWith('/open') || proc.exe.toLowerCase().endsWith('\\\\cmd.exe')))",
            arg=fixtures['vscodeInsiders'])
        launched = rpc('lastProcess')['result']
        assert_vscode_launch(launched, fixtures['vscodeInsiders'], fixtures['alpha'], mac_app_bundle(fixtures['vscodeInsiders']))
        assert rpc('workbenchSaveSettings', {'vscodePath': ''})['result']['ok']

        # Drafts stay under their workspace; send uses that directory and records ID.
        expect(page.locator(f'section[data-workspace-id="{alpha}"] #sessionCurrent')).to_be_visible()
        page.locator('#input').fill('Alpha 中的会话')
        page.locator('#send').click()
        expect(page.locator('#newSessionBtn')).to_be_enabled()
        page.wait_for_function('currentRunId !== null')
        assert rpc('lastProcess')['result']['cwd'] == fixtures['alpha']
        grouped_id = page.evaluate("window.testCall('finishTurn')")
        expect(page.locator(f'section[data-workspace-id="{alpha}"] [data-sid="{grouped_id}"]')).to_be_visible()
        expect(page.locator('#newSessionBtn')).to_be_enabled()

        # Top-level new session must be independent after a workspace conversation.
        page.locator('#newSessionBtn').click()
        expect(page.locator('.ws-row.active')).to_have_count(0)
        page.locator('#input').fill('不关联任何工作区的会话')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        assert Path(rpc('lastProcess')['result']['cwd']) == Path(fixtures['userData']) / 'conversations' / 'workspace'
        independent_id = page.evaluate("window.testCall('finishTurn')")
        expect(page.locator(f'#independentSessions [data-sid="{independent_id}"]')).to_be_visible()

        # Saved conversations retain their original directory; old menus that
        # reassigned the native working directory are no longer exposed.
        page.locator(f'[data-sid="{independent_id}"]').get_by_role('button', name='Session actions').click()
        expect(page.get_by_role('menuitem', name='Move to workspace…', exact=True)).to_have_count(0)
        expect(page.get_by_role('menuitem', name='Move out of workspace', exact=True)).to_have_count(0)
        page.keyboard.press('Escape')
        page.locator('#input').fill('继续在原目录工作')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        assert Path(rpc('lastProcess')['result']['cwd']) == Path(fixtures['userData']) / 'conversations' / 'workspace'
        assert page.evaluate("window.testCall('finishTurn')") == independent_id
        expect(page.locator('.ws-row.active')).to_have_count(0)
        expect(page.locator(f'#independentSessions [data-sid="{independent_id}"]')).to_be_visible()

        # Add another workspace, rename it, collapse Alpha and verify durable state.
        page.locator('#wsCreateBtn').click()
        page.get_by_role('menuitem', name='New local workspace', exact=True).click()
        page.locator('#wsName').fill('Beta Project')
        page.locator('#wsPath').fill(fixtures['beta'])
        page.locator('#wsCreate').click()
        expect(page.locator('section[data-workspace-id]')).to_have_count(2)
        page.get_by_role('button', name='Beta Project workspace actions', exact=True).click()
        page.get_by_role('menuitem', name='Rename workspace', exact=True).click()
        expect(page.locator('#wsMask')).not_to_have_class(re.compile(r'\bvisible\b'))
        field = page.locator('.ws-row .session-rename-input')
        expect(field).to_have_value('Beta Project')
        expect(field).to_be_focused()
        field.fill('Beta 研究')
        field.press('Enter')
        expect(page.locator('.ws-name').filter(has_text='Beta 研究')).to_be_visible()
        alpha_row = page.locator(f'section[data-workspace-id="{alpha}"] .ws-row')
        assert alpha_row.get_attribute('title') is None
        alpha_row.click()
        expect(alpha_row).to_have_attribute('aria-expanded', 'false')
        rpc('restart')
        page.reload(wait_until='networkidle')
        expect(page.locator(f'section[data-workspace-id="{alpha}"] .ws-row')).to_have_attribute('aria-expanded', 'false')
        expect(page.locator('.ws-name').filter(has_text='Beta 研究')).to_be_visible()
        expect(page.locator(f'#independentSessions [data-sid="{independent_id}"]')).to_be_visible()
        # Add in a collapsed workspace automatically expands it and starts a draft.
        page.get_by_role('button', name='New session in Alpha Project', exact=True).click()
        expect(page.locator(f'section[data-workspace-id="{alpha}"] #sessionCurrent')).to_be_visible()
        expect(page.locator(f'section[data-workspace-id="{alpha}"] .ws-row.active')).to_have_count(1)

        # Pin, fork, rename and archive still work with grouped history.
        grouped = page.locator(f'[data-sid="{grouped_id}"]')
        grouped.get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Pin session', exact=True).click()
        expect(page.locator('section [data-sid="' + grouped_id + '"]')).to_have_count(0)
        grouped = page.locator(f'[data-sid="{grouped_id}"]')
        grouped.get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Fork session', exact=True).click()
        expect(page.locator('#headerTitle')).to_have_text('Fork of Alpha 中的会话')
        fork_id = page.evaluate('context.sessionId')
        assert fork_id != grouped_id
        page.locator('#input').fill('保留历史的分叉')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        assert page.evaluate("window.testCall('finishTurn')") == fork_id
        expect(page.locator(f'section[data-workspace-id="{alpha}"] [data-sid="{fork_id}"]')).to_be_visible()
        fork_row = page.locator(f'[data-sid="{fork_id}"]')
        fork_row.get_by_role('button', name='Session actions').click()
        menu = page.locator('.dsh-pop.action-menu')
        expect(menu.get_by_role('menuitem', name='Rename', exact=True)).to_be_visible()
        page.keyboard.press('Escape')
        # A renamed project stays in its existing workspace. Cancel, invalid
        # paths and duplicates leave it untouched; the picker relinks its
        # conversations, and the next send resumes the same native history.
        previous_alpha = fixtures['alpha']
        fixtures['alpha'] = rpc('renameWorkspaceFolder', 'alpha')['result']
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        missing_row = page.locator(f'section[data-workspace-id="{alpha}"] .ws-row')
        expect(missing_row).to_have_class(re.compile(r'missing'))
        expect(missing_row.locator('.ws-missing-label')).to_have_text('Folder not found')
        if args.screenshot:
            args.screenshot.parent.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(args.screenshot.with_name(args.screenshot.stem + '-missing.png')))
        missing_row.get_by_role('button', name='Relocate folder…', exact=True).click()
        expect(page.locator('#wsNameField')).to_be_hidden()
        expect(page.locator('#wsPath')).to_have_value(previous_alpha)
        page.evaluate("window.CamelliaI18n.setLanguage('zh-CN')")
        expect(page.locator('#wsDialogTitle')).to_have_text('重新定位工作区目录')
        expect(page.locator('#wsHint')).to_have_text('选择改名或移动后的文件夹，已有会话将使用新位置。')
        page.set_viewport_size({'width': 390, 'height': 700})
        page.evaluate("document.documentElement.dataset.theme = 'dark'")
        assert page.locator('#wsForm').evaluate('(el) => el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth')
        if args.screenshot:
            page.screenshot(path=str(args.screenshot.with_name(args.screenshot.stem + '-relocate-zh-dark.png')))
        page.evaluate("window.CamelliaI18n.setLanguage('en'); document.documentElement.dataset.theme = 'light'")
        page.set_viewport_size({'width': 1320, 'height': 900})
        page.locator('#wsCancelFooter').click()
        expect(missing_row.locator('.ws-missing-label')).to_be_visible()
        page.get_by_role('button', name='Alpha Project workspace actions', exact=True).click()
        expect(page.get_by_role('menuitem', name='Open in File Explorer', exact=True)).to_be_disabled()
        expect(page.get_by_role('menuitem', name='Open in VS Code', exact=True)).to_be_disabled()
        page.get_by_role('menuitem', name='Relocate folder…', exact=True).click()
        page.locator('#wsPath').fill(previous_alpha)
        page.locator('#wsCreate').click()
        expect(page.locator('#wsError')).to_contain_text('Folder does not exist')
        page.locator('#wsPath').fill(fixtures['beta'])
        page.locator('#wsCreate').click()
        expect(page.locator('#wsError')).to_have_text('This folder is already a workspace')
        page.locator('#wsBrowse').click()
        expect(page.locator('#wsPath')).to_have_value(fixtures['alpha'])
        page.locator('#wsPath').press('Enter')
        expect(page.locator('#wsMask')).not_to_be_visible()
        expect(missing_row.locator('.ws-missing-label')).to_have_count(0)
        expect(page.locator(f'[data-sid="{fork_id}"]')).to_have_attribute('title', re.compile(re.escape(fixtures['alpha'])))
        page.get_by_role('button', name='Alpha Project workspace actions', exact=True).click()
        page.get_by_role('menuitem', name='Open in File Explorer', exact=True).click()
        open_count += 1
        page.wait_for_function('(count) => window.testCall("openedExternalPaths").then(paths => paths.length === count)', arg=open_count)
        assert rpc('openedExternalPaths')['result'][-1] == fixtures['alpha']
        page.locator('#input').fill('目录改名后继续同一会话')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        assert rpc('lastProcess')['result']['cwd'] == fixtures['alpha']
        assert page.evaluate("window.testCall('finishTurn')") == fork_id
        assert not Path(previous_alpha).exists()
        rpc('restart')
        page.reload(wait_until='networkidle')
        expect(page.locator(f'section[data-workspace-id="{alpha}"] .ws-row')).not_to_have_class(re.compile(r'missing'))
        expect(page.locator(f'[data-sid="{fork_id}"]')).to_have_attribute('title', re.compile(re.escape(fixtures['alpha'])))
        page.locator(f'[data-sid="{fork_id}"]').click()

        # Collect the final layout before exercising destructive-looking UI removal.
        if args.screenshot:
            args.screenshot.parent.mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(args.screenshot), full_page=True)
        page.set_viewport_size({'width': 960, 'height': 680})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        expect(page.locator('#engineSwitch')).to_be_visible()
        page.set_viewport_size({'width': 1320, 'height': 900})
        page.get_by_role('button', name='Alpha Project workspace actions', exact=True).click()
        page.get_by_role('menuitem', name='Remove workspace (keep sessions)', exact=True).click()
        expect(page.locator(f'section[data-workspace-id="{alpha}"]')).to_have_count(0)
        expect(page.locator('.ws-row.active')).to_have_count(0)
        expect(page.locator(f'#independentSessions [data-sid="{fork_id}"]')).to_be_visible()
        assert Path(fixtures['alpha']).exists()
        assert Path(fixtures['legacy']).exists()
        # The row below the archived one is the expected next conversation.
        standalone_order = page.eval_on_selector_all('#independentSessions [data-sid]', 'els => els.map(entry => entry.dataset.sid)')
        position = standalone_order.index(fork_id)
        expected_next = standalone_order[position + 1] if position + 1 < len(standalone_order) else standalone_order[position - 1]
        page.locator(f'[data-sid="{fork_id}"]').get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Archive session', exact=True).click()
        expect(page.locator(f'[data-sid="{fork_id}"]')).to_have_count(0)
        # The standalone section still holds conversations, so archiving the open
        # one opens its neighbor there instead of starting a draft.
        assert page.evaluate('context.sessionId') == expected_next
        expect(page.locator(f'#independentSessions [data-sid="{expected_next}"]')).to_have_class(re.compile(r'active'))
        expect(page.locator('#chat')).not_to_be_empty()

        # Two conversations in one workspace: archiving the open one opens its
        # neighbor, and archiving the last one opens that workspace's draft page.
        page.get_by_role('button', name='New session in Beta 研究', exact=True).click()
        page.locator('#input').fill('工作区里的第一个会话')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        first_beta_id = page.evaluate("window.testCall('finishTurn')")
        page.get_by_role('button', name='New session in Beta 研究', exact=True).click()
        page.locator('#input').fill('工作区里的第二个会话')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        second_beta_id = page.evaluate("window.testCall('finishTurn')")
        beta_workspace_id = page.evaluate('context.workspaceId')
        assert beta_workspace_id is not None and first_beta_id != second_beta_id
        page.locator(f'[data-sid="{second_beta_id}"]').get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Archive session', exact=True).click()
        expect(page.locator(f'[data-sid="{second_beta_id}"]')).to_have_count(0)
        assert page.evaluate('context.sessionId') == first_beta_id
        assert page.evaluate('context.workspaceId') == beta_workspace_id
        expect(page.locator('#headerTitle')).to_have_text('工作区里的第一个会话')
        page.locator(f'[data-sid="{first_beta_id}"]').get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Archive session', exact=True).click()
        expect(page.locator(f'[data-sid="{first_beta_id}"]')).to_have_count(0)
        expect(page.locator('#headerTitle')).to_have_text('New session')
        assert page.evaluate('context.sessionId') is None
        assert page.evaluate('context.workspaceId') == beta_workspace_id
        expect(page.locator(f'section[data-workspace-id="{beta_workspace_id}"] #sessionCurrent')).to_be_visible()

        page.get_by_role('button', name='New session in Beta 研究', exact=True).click()
        page.locator('#input').fill('批量归档工作区会话')
        page.locator('#send').click()
        page.wait_for_function('currentRunId !== null')
        archived_workspace_id = page.evaluate('context.workspaceId')
        archived_session_id = page.evaluate("window.testCall('finishTurn')")
        expect(page.locator(f'[data-sid="{archived_session_id}"]')).to_be_visible()
        page.get_by_role('button', name='Beta 研究 workspace actions', exact=True).click()
        page.get_by_role('menuitem', name='Remove workspace (archive sessions)', exact=True).click()
        expect(page.locator(f'section[data-workspace-id="{archived_workspace_id}"]')).to_have_count(0)
        expect(page.locator(f'[data-sid="{archived_session_id}"]')).to_have_count(0)
        expect(page.locator('#headerTitle')).to_have_text('New session')
        assert page.evaluate('context.sessionId') is None
        assert page.evaluate('context.workspaceId') is None
        expect(page.locator(f'[data-sid="{grouped_id}"]')).to_be_visible()
        expect(page.locator(f'[data-sid="{independent_id}"]')).to_be_visible()
        assert Path(fixtures['beta']).exists()
        rpc('restart')
        page.reload(wait_until='networkidle')
        expect(page.locator(f'[data-sid="{archived_session_id}"]')).to_have_count(0)
        expect(page.locator(f'section[data-workspace-id="{archived_workspace_id}"]')).to_have_count(0)

        # Deleting from the sidebar asks for confirmation, removes the transcript
        # and sidebar row, and never touches the workspace folder.
        delete_id = grouped_id
        expect(page.locator(f'[data-sid="{delete_id}"]')).to_be_visible()
        page.locator(f'[data-sid="{delete_id}"]').get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Delete conversation', exact=True).click()
        expect(page.locator('#deleteMask')).to_be_visible()
        expect(page.locator('#deleteTitle')).not_to_be_empty()
        page.locator('#deleteCancel').click()
        expect(page.locator('#deleteMask')).not_to_be_visible()
        expect(page.locator(f'[data-sid="{delete_id}"]')).to_be_visible()
        page.locator(f'[data-sid="{delete_id}"]').get_by_role('button', name='Session actions').click()
        page.get_by_role('menuitem', name='Delete conversation', exact=True).click()
        page.locator('#deleteConfirm').click()
        expect(page.locator('#deleteMask')).not_to_be_visible()
        expect(page.locator(f'[data-sid="{delete_id}"]')).to_have_count(0)
        assert Path(fixtures['alpha']).exists()
        rpc('restart')
        page.reload(wait_until='networkidle')
        expect(page.locator(f'[data-sid="{delete_id}"]')).to_have_count(0)

        # Validation errors remain in the modal, with keyboard dismissal.
        page.locator('#wsCreateBtn').click()
        page.get_by_role('menuitem', name='New local workspace', exact=True).click()
        page.locator('#wsName').fill('Invalid folder')
        page.locator('#wsPath').fill(str(Path(fixtures['userData']) / 'does-not-exist'))
        page.locator('#wsCreate').click()
        expect(page.locator('#wsError')).to_contain_text('Folder does not exist')
        page.locator('#wsName').press('Escape')
        expect(page.locator('#wsMask')).not_to_be_visible()
        # IME confirmation must not submit a half-composed Chinese message.
        page.locator('#input').fill('中文输入')
        page.locator('#input').dispatch_event('keydown', {'key': 'Enter', 'isComposing': True})
        assert page.evaluate('running') is False
        expect(page.locator('#input')).to_have_value('中文输入')
        # Hundreds of deltas in one event-loop slice produce one Markdown render.
        page.evaluate(r'''() => {
          window.markdownCalls = 0;
          const original = mdRender;
          mdRender = value => { window.markdownCalls++; return original(value); };
          onBlockStart({type:'text',text:'开头'}, 0);
          for(let i=0;i<100;i++) onBlockDelta({type:'text_delta',text:'中文'},0);
          if(window.markdownCalls !== 0) throw new Error('Rendered every delta synchronously');
        }''')
        page.wait_for_function('window.markdownCalls === 1')
        assert page.locator('.turn-body .md').last.inner_text().startswith('开头' + '中文' * 100)
        page.evaluate("onBlockDelta({type:'text_delta',text:'结尾'},0); onBlockStop(0)")
        expect(page.locator('.turn-body .md').last).to_contain_text('结尾')
        expect(page.locator('.cursor')).to_have_count(0)
        assert page.evaluate(r"window.CamelliaMarkdownLinks.destination('C:/documents/plan%20%231/why%3F.png').href").endswith('%23' + '1/why%3F.png')
        assert page.evaluate(r"mdRender('\x01999\x01')") == '<p class="md-paragraph">\x01999\x01</p>'
        table_html = page.evaluate(r"mdRender('| Model | Score |\n| :--- | ---: |\n| **AutoARDS** | `9.5` |\n| TOMA | 8 |')")
        assert '<table class="md-table">' in table_html
        assert '<strong>AutoARDS</strong>' in table_html
        assert '<code class="md-inline">9.5</code>' in table_html
        assert 'text-align:left' in table_html and 'text-align:right' in table_html
        # Each history group loads independently; collapse keeps accurate totals.
        paged_ws = page.evaluate("window.testCall('seedPagedHistory')")
        page.reload()
        section = page.locator(f'section[data-workspace-id="{paged_ws}"]')
        expect(section.locator('[data-history]')).to_have_count(60)
        expect(section.locator('.ws-count')).to_have_text('75')
        section.locator('.history-more').click()
        expect(section.locator('[data-history]')).to_have_count(75)
        expect(section.locator('.history-more')).to_have_count(0)
        expect(page.locator('#independentSessions [data-history]')).to_have_count(60)
        page.locator('#independentSessions .history-more').click()
        expect(page.locator('#independentSessions .history-more')).to_have_count(0)
        section.locator('.ws-row').click()
        expect(section.locator('[data-history]')).to_have_count(0)
        expect(section.locator('.ws-count')).to_have_text('75')
        page.reload()
        expect(section.locator('[data-history]')).to_have_count(0)
        section.locator('.ws-row').click()
        paged_first = rpc('fixtures')['result']['pagedSessions'][0]
        section.locator(f'[data-sid="{paged_first}"]').click()
        expect(section.locator('.ws-row')).to_have_class(re.compile(r'active'))
        expect(page.locator('#chat')).to_contain_text('分页会话 0')

        # The goal chip retains start/pause/resume/complete/clear behavior.
        page.locator('#input').fill('/goal')
        page.locator('#input').press('Enter')
        expect(page.locator('#goalChipRow')).to_be_visible()
        page.locator('#input').fill('整理这份项目')
        page.locator('#input').press('Enter')
        expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal ·')
        expect(page.locator('#newSessionBtn')).to_be_enabled()
        page.locator('#goalChipRow .goal-chip').first.click()
        page.locator('.dsh-pop .pop-row',has_text='Pause goal').click()
        expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal paused')
        expect(page.locator('#newSessionBtn')).to_be_enabled()
        page.locator('#goalChipRow .goal-chip').first.click()
        page.locator('.dsh-pop .pop-row',has_text='Resume goal').click()
        expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Goal ·')
        page.locator('#goalChipRow .goal-chip').first.click()
        page.locator('.dsh-pop .pop-row',has_text='Mark complete').click()
        expect(page.locator('#goalChipRow .goal-chip').first).to_contain_text('Manual completion')
        page.locator('#goalChipRow .goal-chip').first.click()
        page.locator('.dsh-pop .pop-row',has_text='Remove goal').click()
        expect(page.locator('#goalChipRow')).to_be_hidden()

        assert not errors, errors
        print('PASS: shared workspaces, platform-specific open folder menus, folder relocation and resume, fixed directories, keep/archive removal, restart, paginated history, goals, pin/fork/archive, Chinese dark narrow dialog, layout, Chinese IME, batched streaming and special paths; no browser errors')
        browser.close()
finally:
    try:
        rpc('cleanup')
    finally:
        driver.terminate()
        driver.wait(timeout=10)
