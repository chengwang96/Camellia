"""Desktop Home follows the phone workbench: running work, recent sessions, compact engines."""
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page(viewport={'width': 1100, 'height': 900})
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.add_init_script("""
      window.calls = {switches: [], launches: [], settings: [], commands: []};
      window.rows = ['claude', 'codex', 'dsh', 'kimi', 'antigravity', 'grok'].map(id => ({
        id, name: id, status: 'ready', version: '1.0.0', mode: 'api'
      }));
      window.dshDesktop = {
        onRuntimeState(fn) { window.runtimeChanged = fn; },
        onNetworkHealth() {}, onLanguageChanged() {}, onConversationStatus() {},
        onConversationEvent(fn) { window.conversationEvent = fn; },
        onArchivedChanged(fn) { window.archivedChanged = fn; },
        async workbenchSettings() { return {ok: true, language: 'zh-CN'}; },
        async runtimeState() { return {ok: true, engines: structuredClone(rows)}; },
        async runtimeCheckUpdates() { return {ok: true, engines: rows.map(row => ({id: row.id, mode: row.mode,
          installed: row.version, latest: '2.0.0', checkable: true, updateAvailable: false}))}; },
        async openSettingsWindow(target) { calls.settings.push(target); return {ok: true}; },
        async openMobileAccess() { return {ok: true}; },
        async switchMode(mode) { calls.launches.push(mode); return {ok: true, canceled: true}; },
        async conversationSwitch(payload) { calls.switches.push(payload); return {ok: true}; },
        async conversationCommand(payload) { calls.commands.push(payload); return {ok: true}; },
        async homeOverview() { return window.overview; }
      };
      window.overview = {ok: true, workspaces: [], total: 3, active: [
        {id: 'failed', title: '额度已用完', engine: 'kimi', model: 'kimi-k3', modelName: 'Kimi K3',
         workspaceName: 'Camellia', updatedAt: Date.now() - 60000, activity: 'failed', lastReplyAt: 0, replyReadAt: 0,
         failed: true, status: {version: 1, state: 'failed', error: 'Usage limit reached'}},
        {id: 'running', title: '正在构建首页', engine: 'codex', model: 'gpt-5', modelName: 'GPT-5',
         workspaceName: 'Camellia', updatedAt: Date.now() - 120000, activity: 'running', lastReplyAt: 0, replyReadAt: 0},
        {id: 'waiting', title: '等待确认的发布', engine: 'claude', model: 'claude', modelName: 'Claude',
         workspaceName: null, updatedAt: Date.now() - 240000, activity: 'permission', lastReplyAt: 0, replyReadAt: 0}
      ], recent: [
        {id: 'unread', title: '移动端首页', engine: 'kimi', model: 'kimi-k3', modelName: 'Kimi K3',
         workspaceName: 'Camellia', updatedAt: Date.now() - 3600000, lastReplyAt: 5, replyReadAt: 0, unread: true},
        {id: 'recent', title: '整理文档', engine: 'dsh', model: '', modelName: '',
         workspaceName: null, updatedAt: Date.now() - 86400000, lastReplyAt: 0, replyReadAt: 0}
      ]};
    """)
    page.goto((repo / 'src/renderer/home/home.html').as_uri(), wait_until='networkidle')

    expect(page.locator('h1')).to_have_text('继续工作')
    expect(page.locator('#newSession')).to_have_text('新会话')
    expect(page.locator('#activeSessions .session-card')).to_have_count(3)
    expect(page.locator('#recentSessions .session-card')).to_have_count(2)
    expect(page.locator('#activeSessions .session-card').first).to_contain_text('额度已用完')
    expect(page.locator('#activeSessions .session-state').first).to_have_class('session-state is-error')
    expect(page.locator('#activeSessions .session-state').first).to_have_attribute('title', 'Usage limit reached')
    expect(page.locator('#activeSessions .session-state').nth(1)).to_have_class('session-state is-running')
    expect(page.locator('#activeSessions .session-state').nth(2)).to_have_class('session-state is-attention')
    expect(page.locator('#recentSessions .session-state')).to_have_class('session-state is-unread')
    expect(page.locator('#recentSessions .session-card').nth(1)).to_contain_text('整理文档')

    page.locator('#activeSessions .session-card').first.click()
    assert page.evaluate('calls.commands') == [{'engine': 'kimi', 'action': 'mark-reply-handled', 'payload': {'id': 'failed'}}]
    page.locator('#recentSessions .session-card').first.click()
    assert page.evaluate('calls.switches') == [
        {'engine': 'kimi', 'sessionId': 'failed', 'navigate': True},
        {'engine': 'kimi', 'sessionId': 'unread', 'navigate': True},
    ]
    page.reload(wait_until='networkidle')
    page.evaluate("rows[0].status = 'ready'; runtimeChanged(structuredClone(rows))")
    page.locator('#newSession').click()
    assert page.evaluate('calls.switches') == [{'engine': 'claude', 'newSession': True}]
    page.reload(wait_until='networkidle')

    expect(page.get_by_role('button', name='进入 Claude', exact=True)).to_be_visible()
    expect(page.locator('#enterClaude')).to_have_attribute('data-mode', 'claude')
    expect(page.locator('.engine-button')).to_have_count(6)
    expect(page.locator('#openConfig')).to_be_visible()
    page.locator('#enterClaude').click()
    assert page.evaluate('calls.switches')[-1] == {'engine': 'claude', 'newSession': True}

    # Runtime state still updates the compact engine buttons and their
    # secondary line without changing the session-first hierarchy.
    page.evaluate("rows[0].updating = true; runtimeChanged(structuredClone(rows))")
    expect(page.locator('#enterClaude .engine-state')).to_contain_text('正在更新 Claude')
    expect(page.locator('#enterClaude')).to_be_disabled()
    page.evaluate("rows[0].updating = false; runtimeChanged(structuredClone(rows))")
    expect(page.locator('#enterClaude .engine-state')).to_contain_text('进入 Claude')

    # New events refresh the overview without rebuilding engine controls.
    page.evaluate("""
      window.overview.recent.unshift({id: 'new', title: '新的会话', engine: 'grok', model: '', modelName: '',
        workspaceName: null, updatedAt: Date.now(), lastReplyAt: 0, replyReadAt: 0});
      conversationEvent({type: 'conversation:title', session_id: 'new', title: '新的会话'});
    """)
    expect(page.locator('#recentSessions .session-card')).to_have_count(3)
    expect(page.locator('#recentSessions .session-card').first).to_contain_text('新的会话')

    page.evaluate("CamelliaI18n.setLanguage('en')")
    expect(page.locator('h1')).to_have_text('Continue working')
    expect(page.locator('#newSession')).to_have_text('New conversation')
    expect(page.locator('#activeSessions .session-state').first).to_have_text('Needs attention')
    expect(page.locator('#recentSessions .session-state')).to_have_text('Unread reply')
    expect(page.locator('#enterClaude .engine-state')).to_contain_text('Open Claude')

    screenshots = repo / 'dist/home-overview-qa'
    screenshots.mkdir(parents=True, exist_ok=True)
    for scheme in ['light', 'dark']:
        page.emulate_media(color_scheme=scheme)
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        for width in [1100, 760, 390]:
            page.set_viewport_size({'width': width, 'height': 900})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert page.evaluate("getComputedStyle(document.querySelector('#newSession')).display !== 'none'")
            page.screenshot(path=str(screenshots / f'home-{scheme}-{width}.png'), full_page=True)

    assert not errors, errors
    browser.close()
print('Home overview: running/recent ordering, unread and runtime states, navigation, language and responsive layout passed')
