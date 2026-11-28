from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1]
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1180, "height": 820}, reduced_motion="reduce")
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    bridge = """
      window.savedPreferences = {}; window.hiddenModels = {};
      window.networkReapplyCalls = 0; window.networkEnvironmentStale = true;
      const empty = { ok: true, result: {}, engines: [], providers: [], models: [], config: { providers: [], usage: {}, active: {} }, state: {} };
      window.dshDesktop = new Proxy({}, { get: (_target, name) => {
        if (String(name).startsWith('on')) return () => () => {};
        if (name === 'remoteControl') return async (action, payload) =>
          window.feishuRemoteHandler
            ? window.feishuRemoteHandler(action, payload)
            : { ...empty };
        if (name === 'workbenchSaveSettings') return async patch => {
          if (window.failPreferences) return {ok:false,error:'Could not save preferences'};
          if (patch.hiddenSubscriptionModels) Object.assign(window.hiddenModels, patch.hiddenSubscriptionModels);
          window.savedPreferences = patch; return {ok:true};
        };
        if (name === 'apiRouterGetState') return async () => {
          const state = {...empty, enabled:true, models:['model-a','model-b'],
            modelThinking: {'model-b': {values:['low','high'],default:'high'}}};
          return window.deferRouter ? new Promise(resolve => window.pendingRouters.push(() => resolve(state))) : state;
        };
        if (name === 'workbenchSettings') return async () => ({ ...empty, version: '0.3.0', dataPath: '/test-profile/camellia', language: 'en', theme: 'system',
          portableSkills: window.savedPreferences.portableSkills !== false,
          verboseLogging: window.savedPreferences.verboseLogging === true, hiddenSubscriptionModels: window.hiddenModels });
        if (name === 'codexAccountState') return async payload => payload?.id === 'other'
          ? {ok:true, models:[{id:'gpt-other',name:'GPT Other'}]}
          : {ok:true, activeId:'default', accounts:[{id:'default',signedIn:true},{id:'other',signedIn:true}], models:[{id:'gpt-a',name:'GPT A'},{id:'gpt-b',name:'GPT B'}]};
        if (name === 'kimiAccountState') return async () => ({ok:true,models:[{id:'kimi-a',name:'Kimi A',supportedReasoningEfforts:['low','high','max'],defaultReasoningEffort:'high'}]});
        if (name === 'grokAccountState') return async () => ({ok:true,models:[{id:'grok-a',name:'Grok A'}]});
        if (name === 'antigravityAccountState') return async () => ({ok:true,models:[{id:'google-a',name:'Google A'}]});
        if (name === 'networkSettings') return async () => ({ok:true, mode:'auto', configured:'auto',
          detectedUrl:'http://127.0.0.1:7897/', environmentConsistent: !window.networkEnvironmentStale});
        if (name === 'networkReapply') return async () => {
          window.networkReapplyCalls += 1;
          window.networkEnvironmentStale = false;
          return {ok:true, mode:'auto', configured:'auto', detectedUrl:'http://127.0.0.1:7897/',
            environmentConsistent:true, engineRestart:true, deferred:[], failed:[], restartRequired:false};
        };
        if (name === 'networkTest') return async () => {
          const results = [
            {id:'off.example:443',kind:'provider',label:'Disabled API',host:'off.example',port:443,models:['off-1'],direct:false,proxy:true},
            {id:'nokey.example:443',kind:'provider',label:'API without an enabled key',host:'nokey.example',port:443,models:['nokey-1'],direct:true,proxy:true},
            {id:'subscription:grok',kind:'subscription',label:'Grok account',host:'cli-chat-proxy.grok.com',port:443,models:[],direct:true,proxy:true},
            {id:'subscription:antigravity',kind:'subscription',label:'Google account',host:'cloudcode-pa.googleapis.com',port:443,models:[],direct:false,proxy:true},
            {id:'subscription:kimi',kind:'subscription',label:'Kimi account',host:'api.kimi.com',port:443,models:[],direct:false,proxy:true},
          ];
          return {ok:true,results,summary:{total:5,direct:2,proxy:5,unreachable:[]}};
        };
        return () => Promise.resolve({ ...empty });
      } });
    """
    page.add_init_script(bridge)
    page.goto((root / "src/renderer/settings/api-settings.html").as_uri() + "?page=models")
    expect(page.locator('#pageTitle')).to_have_text('Model Settings')
    page.evaluate("config = null")
    page.locator('[data-view=models]').click()
    expect(page.locator('#pageTitle')).to_have_text('Model Settings')
    page.locator('[data-view=general]').click()
    expect(page.locator('#pageTitle')).to_have_text('General')
    page.locator('[data-view=models]').click()
    expect(page.locator('#pageTitle')).to_have_text('Model Settings')
    page.locator('[data-view=general]').click()
    page.evaluate("refresh(true)")
    expect(page.locator('#generalPage #pythonCard')).to_be_visible()
    expect(page.locator('#quickSwitchModels')).to_be_hidden()
    page.locator('[data-view=models]').click()
    expect(page.locator('#pageTitle')).to_have_text('Model Settings')
    expect(page.locator('#pythonCard')).to_be_hidden()
    expect(page.locator('#contextCapacityPanel, #contextProbeDialog')).to_have_count(0)

    expect(page.locator('#modelsPage > .settings-group[data-settings-group=review-defaults] .setting-row')).to_have_count(4)
    # One model and one reasoning-level menu per engine, aligned in one grid.
    expect(page.locator('#quickSwitchModels .quick-switch-model')).to_have_count(6)
    expect(page.locator('#quickSwitchModels .quick-switch-level')).to_have_count(6)
    expect(page.locator('#subscriptionModels .subscription-model-group')).to_have_count(4)
    expect(page.locator('#subscriptionModels .subscription-model-row')).to_have_count(6)
    expect(page.locator('#subscriptionModels .subscription-model-row span[title="gpt-other"]')).to_have_text('GPT Other')
    page.locator('#quickSwitch-kimi').select_option('subscription:kimi-a')
    page.wait_for_function("savedPreferences.quickSwitchModels?.kimi === 'kimi-a'")
    expect(page.locator('#quickSwitchLevel-kimi option')).to_have_text(['Not configured', 'Low', 'High', 'Max'])
    page.locator('#quickSwitchLevel-kimi').select_option('max')
    page.wait_for_function("savedPreferences.quickSwitchLevels?.kimi === 'max'")
    page.locator('#quickSwitch-codex').select_option('subscription:gpt-b')
    page.wait_for_function("savedPreferences.quickSwitchModels?.codex === 'gpt-b'")
    page.locator('#subscriptionModels .subscription-model-row', has_text='GPT B').locator('input').uncheck()
    page.wait_for_function("hiddenModels.codex?.includes('gpt-b')")
    expect(page.locator('#quickSwitch-codex')).to_have_value('subscription:gpt-b')
    expect(page.locator('#quickSwitch-codex option[value="subscription:gpt-b"]')).to_be_disabled()
    page.locator('#subscriptionModels .subscription-model-row', has_text='Kimi A').locator('input').uncheck()
    page.wait_for_function("hiddenModels.kimi?.includes('kimi-a')")
    page.locator('#subscriptionModels .subscription-model-row', has_text='Google A').locator('input').uncheck()
    page.wait_for_function("hiddenModels.antigravity?.includes('google-a')")
    page.evaluate('window.failPreferences = true')
    page.locator('#subscriptionModels .subscription-model-row', has_text='GPT A').locator('input').click()
    expect(page.locator('#status')).to_contain_text('Could not save preferences')
    expect(page.locator('#subscriptionModels .subscription-model-row', has_text='GPT A').locator('input')).to_be_checked()
    page.evaluate('window.failPreferences = false')
    page.locator('#quickSwitch-codex').select_option('model-b')
    page.wait_for_function("savedPreferences.quickSwitchModels?.codex === 'model-b'")
    page.locator('#subscriptionModels .subscription-model-row', has_text='GPT Other').locator('input').uncheck()
    page.wait_for_function("hiddenModels.codex?.includes('gpt-other')")
    expect(page.locator('#quickSwitch-codex')).to_have_value('model-b')
    page.locator('#quickSwitchLevel-codex').select_option('high')
    page.wait_for_function("savedPreferences.quickSwitchLevels?.codex === 'high'")
    expect(page.locator('#quickSwitchLevel-codex')).to_have_value('high')
    # A failed clear must retain both the saved model and its reasoning level.
    page.evaluate('window.failPreferences = true')
    page.locator('#quickSwitch-codex').select_option('')
    expect(page.locator('#status')).to_contain_text('Could not save preferences')
    expect(page.locator('#quickSwitch-codex')).to_have_value('model-b')
    expect(page.locator('#quickSwitchLevel-codex')).to_have_value('high')
    page.evaluate('window.failPreferences = false')
    page.locator('#quickSwitch-codex').select_option('')
    page.wait_for_function("savedPreferences.quickSwitchModels?.codex === ''")
    expect(page.locator('#quickSwitchLevel-codex')).to_have_value('')

    # Concurrent refreshes can finish out of order. Only the latest preferences
    # may replace the table, with one header and one pair of menus per engine.
    page.evaluate("""() => {
      window.deferRouter = true; window.pendingRouters = []; window.quickRenderTasks = [];
      for (const model of ['model-b', 'model-b', 'model-a']) {
        quickRenderTasks.push(renderQuickSwitchModels({ ...modelPreferences,
          quickSwitchModels: { ...modelPreferences.quickSwitchModels, codex: model } }, subscriptionModelAccounts));
      }
    }""")
    assert page.evaluate('pendingRouters.length') == 3
    page.evaluate('pendingRouters[2]()')
    expect(page.locator('#quickSwitch-codex')).to_have_value('model-a')
    page.evaluate('() => { pendingRouters[0](); pendingRouters[1](); }')
    page.evaluate('Promise.all(quickRenderTasks)')
    expect(page.locator('#quickSwitchModels .quick-switch-head')).to_have_count(1)
    expect(page.locator('#quickSwitchModels .quick-switch-model')).to_have_count(6)
    expect(page.locator('#quickSwitchModels .quick-switch-level')).to_have_count(6)
    expect(page.locator('#quickSwitch-codex')).to_have_value('model-a')
    page.evaluate('async () => { deferRouter = false; await renderQuickSwitchModels(modelPreferences, subscriptionModelAccounts); }')

    # Every settings script must load: a name collision here used to break the whole panel.
    # Compare the rendered categories rather than a bare count so a renamed or
    # dropped page fails with a useful diff instead of an off-by-one.
    views = page.locator(".settings-nav nav [data-view]").evaluate_all(
        "els => els.map(el => el.dataset.view)")
    assert views == ["subscriptions", "providers", "usage", "general", "shortcuts", "engines", "models", "network",
                     "mobile", "channels", "data", "archived"], views
    page.locator('[data-view=channels]').click()
    expect(page.locator('#pageTitle')).to_have_text('Third-party integrations')
    expect(page.locator('#channelsPage')).to_be_visible()
    available_width = page.locator('.scroll-content').evaluate(
        "el => el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) "
        "- parseFloat(getComputedStyle(el).paddingRight)")
    sheet_width = page.locator('.feishu-sheet').evaluate("el => el.getBoundingClientRect().width")
    assert abs(sheet_width - available_width) <= 1, (sheet_width, available_width)
    expect(page.locator('#feishuStatus')).to_have_text('Not configured')
    expect(page.locator('#feishuAppSecret')).to_have_attribute('type', 'password')
    expect(page.locator('#feishuDiagnostics')).to_have_count(0)
    expect(page.locator('.feishu-help')).to_have_count(0)
    expect(page.get_by_text('Recent diagnostics', exact=True)).to_have_count(0)
    expect(page.get_by_text('Feishu setup checklist', exact=True)).to_have_count(0)
    expect(page.get_by_text(
        'Use your own Feishu enterprise self-built app. Camellia connects outward; '
        'no public callback server is required. Messages and files pass through Feishu.',
        exact=True)).to_have_count(0)
    expect(page.get_by_text('Only the bound Feishu account can control Camellia.', exact=True)).to_have_count(0)
    expect(page.get_by_text(
        'Writes every direct-chat action into three grouped menus: Sessions, Models & queue, '
        'and More actions. Feishu may take a few minutes to show it.', exact=True)).to_have_count(0)
    expect(page.get_by_text(
        'After binding, Camellia sends an action card. Its buttons cover common tasks; '
        '/menu reopens it.', exact=True)).to_have_count(0)
    expect(page.get_by_text('Used when a chat creates its first conversation.', exact=True)).to_have_count(0)
    page.evaluate("""() => {
      window.feishuRemoteHandler = async action => {
        if (window.failFeishuMenu && action === 'feishu-configure-menu')
          return { ok: false, error: 'permission denied' };
        if (action === 'feishu-state') return { ok: true, result: {
          configured: true, enabled: true, state: 'connected', appId: 'cli_a1b2c3d4',
          bindings: { users: [{ openId: 'ou_12345678', name: 'Me', boundAt: Date.now() }] },
          preferences: {}, workspaces: [], diagnostics: []
        } };
        if (action === 'feishu-configure-menu') return { ok: true, result: {
          configured: true, enabled: true, state: 'connected', appId: 'cli_a1b2c3d4', openId: 'ou_12345678',
          bindings: { users: [{ openId: 'ou_12345678', name: 'Me', boundAt: Date.now() }] },
          preferences: {}, workspaces: [], diagnostics: []
        } };
        return { ok: true, result: {} };
      };
      feishuChannelUI.refresh();
    }""")
    expect(page.locator('#feishuStatus')).to_have_text('Connected')
    page.locator('#feishuMenu').click()
    expect(page.locator('#feishuMenuStatus')).to_contain_text('Chat menu written')
    expect(page.locator('#feishuFeedback')).to_contain_text('Chat menu written')
    assert page.evaluate("document.querySelectorAll('#feishuMenuStatus').length") == 1
    assert page.evaluate("document.querySelector('#feishuMenuStatus').tagName") == 'P'
    assert page.evaluate("document.querySelector('#feishuMenuStatus').previousElementSibling.classList.contains('feishu-row')")
    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#pageTitle')).to_have_text('第三方接入')
    expect(page.locator('.settings-nav nav [data-view="channels"]')).to_have_text('第三方接入')
    expect(page.locator('#feishuBindingTitle')).to_have_text('绑定账号')
    expect(page.locator('#feishuSaveDefaults')).to_have_text('保存默认设置')
    expect(page.locator('#feishuMenuStatus')).to_contain_text('聊天菜单已写入')
    expect(page.locator('#feishuFeedback')).to_contain_text('聊天菜单已写入')
    page.evaluate("CamelliaI18n.setLanguage('en')")
    expect(page.locator('#pageTitle')).to_have_text('Third-party integrations')
    page.evaluate('window.failFeishuMenu = true')
    page.locator('#feishuMenu').click()
    expect(page.locator('#feishuMenuStatus')).to_have_text('permission denied')
    assert page.locator('#feishuMenuStatus').evaluate("el => el.classList.contains('error')")
    page.evaluate("""() => {
      window.failFeishuMenu = false;
      window.feishuGate = null;
      window.feishuRemoteHandler = async action => {
        const view = () => ({ configured: true, enabled: true, state: 'connected', appId: 'cli_a1b2c3d4',
          bindings: { users: [{ openId: 'ou_12345678', name: 'Me', boundAt: Date.now() }] },
          preferences: { engine: 'codex', workspaceId: '' }, workspaces: [], diagnostics: [] });
        if (window.feishuGate) await window.feishuGate.promise;
        if (action === 'feishu-bind-code') return { ok: true, result: { code: '123456', expiresAt: Date.now() + 60000, ...view() } };
        return { ok: true, result: view() };
      };
    }""")

    checks = [
        ('#feishuSave', '#feishuCredentialStatus', 'Saving…', 'Feishu channel enabled.'),
        ('#feishuVerify', '#feishuCredentialStatus', 'Verifying…', 'Feishu connection verified.'),
        ('#feishuProbe', '#feishuBindingStatus', 'Sending…', 'Test message sent.'),
        ('#feishuGenerateCode', '#feishuBindingStatus', 'Generating…', 'Binding code generated.'),
        ('#feishuSaveDefaults', '#feishuDefaultsStatus', 'Saving…', 'Defaults saved.'),
        ('#feishuRemove', '#feishuRemoveStatus', 'Removing…', 'Credentials removed.'),
    ]
    for selector, status_selector, pending_text, done_text in checks:
        page.evaluate("""async () => {
          let release;
          const promise = new Promise(resolve => { release = resolve; });
          window.feishuGate = { promise, release };
          await new Promise(resolve => requestAnimationFrame(() => resolve()));
        }""")
        page.locator(selector).click()
        expect(page.locator(status_selector)).to_have_text(pending_text, timeout=10000)
        page.wait_for_timeout(120)
        # Switching language while a request is in flight must translate the
        # progress label instead of leaving an English fragment behind.
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        expect(page.locator(status_selector)).to_contain_text({
            'Saving…': '正在保存', 'Verifying…': '正在核查', 'Sending…': '发送中',
            'Generating…': '正在生成', 'Removing…': '正在移除',
        }[pending_text])
        page.evaluate("CamelliaI18n.setLanguage('en')")
        expect(page.locator(status_selector)).to_have_text(pending_text)
        page.evaluate('window.feishuGate && window.feishuGate.release()')
        page.evaluate('window.feishuGate = null')
        expect(page.locator(status_selector)).to_contain_text(done_text)

    page.evaluate("""() => {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      window.feishuGate = { promise, release };
    }""")
    page.locator('.feishu-switch').click()
    expect(page.locator('#feishuToggleStatus')).to_have_text('Disconnecting…')
    page.evaluate('window.feishuGate.release()')
    page.evaluate('window.feishuGate = null')
    expect(page.locator('#feishuToggleStatus')).to_contain_text('Feishu channel disabled.')

    page.evaluate("""() => {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      window.feishuGate = { promise, release };
    }""")
    page.locator('#feishuUsers [data-unbind]').first.click()
    expect(page.locator('#feishuBindingStatus')).to_have_text('Removing…')
    page.evaluate('window.feishuGate.release()')
    page.evaluate('window.feishuGate = null')
    expect(page.locator('#feishuBindingStatus')).to_contain_text('Binding removed.')

    page.evaluate("""() => {
      let release;
      const promise = new Promise(resolve => { release = resolve; });
      window.feishuGate = { promise, release };
    }""")
    page.locator('#feishuSaveDefaults').click()
    expect(page.locator('#feishuDefaultsStatus')).to_have_text('Saving…')
    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#feishuDefaultsStatus')).to_have_text('正在保存…')
    page.evaluate('window.feishuGate.release()')
    page.evaluate('window.feishuGate = null')
    expect(page.locator('#feishuDefaultsStatus')).to_contain_text('默认设置已保存')
    page.evaluate("CamelliaI18n.setLanguage('en')")
    page.set_viewport_size({"width": 1180, "height": 820})
    engine_box = page.locator('#feishuEngine').bounding_box()
    workspace_box = page.locator('#feishuWorkspace').bounding_box()
    assert engine_box and workspace_box
    assert abs(engine_box['y'] - workspace_box['y']) <= 1, (engine_box, workspace_box)
    assert workspace_box['x'] >= engine_box['x'] + engine_box['width'], (engine_box, workspace_box)
    for width in [1180, 700, 390, 320]:
        page.set_viewport_size({"width": width, "height": 820})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (width, 'channels')
    page.set_viewport_size({"width": 390, "height": 820})
    engine_box = page.locator('#feishuEngine').bounding_box()
    workspace_box = page.locator('#feishuWorkspace').bounding_box()
    assert workspace_box['y'] >= engine_box['y'] + engine_box['height'], (engine_box, workspace_box)
    page.set_viewport_size({"width": 1180, "height": 820})
    page.locator('[data-view=general]').click()
    nav = page.locator(".settings-nav nav")
    page.set_viewport_size({"width": 1180, "height": 520})
    assert nav.evaluate("el => el.scrollHeight > el.clientHeight")
    assert nav.evaluate("el => getComputedStyle(el).scrollbarWidth") == "none"
    assert nav.evaluate("el => getComputedStyle(el, '::-webkit-scrollbar').display") == "none"
    nav.hover()
    page.mouse.wheel(0, 600)
    page.wait_for_function("() => document.querySelector('.settings-nav nav').scrollTop > 0")
    nav.evaluate("el => el.scrollTop = 0")
    page.set_viewport_size({"width": 1180, "height": 820})
    # Appearance cards share the existing save path and restore saved state.
    page.locator('[data-view=general]').click()
    expect(page.locator('[data-theme-choice][aria-pressed=true]')).to_have_attribute('data-theme-choice', 'system')
    for theme in ['dark', 'light', 'system']:
        page.locator(f'[data-theme-choice="{theme}"]').click()
        page.wait_for_function('theme => savedPreferences.theme === theme', arg=theme)
        expect(page.locator('[data-theme-choice][aria-pressed=true]')).to_have_count(1)
        expect(page.locator(f'[data-theme-choice="{theme}"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('html')).to_have_attribute('data-theme', theme)
    page.evaluate('refresh(true)')
    expect(page.locator('[data-theme-choice=system]')).to_have_attribute('aria-pressed', 'true')
    # Shortcuts are recorded as Electron accelerators and can be cleared back to
    # an empty binding instead of silently restoring the default.
    page.locator('[data-view=shortcuts]').click()
    expect(page.locator('#pageTitle')).to_have_text('Keyboard shortcuts')
    expect(page.locator('#shortcutsPage')).to_be_visible()
    assert page.locator('#shortcutsPage > .settings-group').evaluate_all(
        "els => els.map(el => el.dataset.settingsGroup)") == ['shortcuts', 'zoom-shortcuts']
    mac = page.evaluate("navigator.platform.startsWith('Mac')")
    control = '⌘' if mac else 'Ctrl'
    goal = page.locator('[data-shortcut-record=goal]')
    expect(goal).to_contain_text(control + '+G')
    expect(page.locator('[data-shortcut-clear=goal]')).to_be_visible()
    goal.click()
    modifier = 'Meta' if mac else 'Control'
    option = '⌥' if mac else 'Alt'
    page.keyboard.press(modifier + '+Alt+G')
    page.wait_for_function("savedPreferences.shortcuts?.goal === 'CommandOrControl+Alt+G'")
    expect(goal).to_contain_text(control + '+' + option + '+G')
    goal.click()
    page.keyboard.press('Backspace')
    page.wait_for_function("savedPreferences.shortcuts?.goal === ''")
    expect(goal).to_contain_text('Not set')
    expect(page.locator('[data-shortcut-clear=goal]')).to_be_hidden()
    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#pageTitle')).to_have_text('键盘快捷键')
    expect(goal).to_contain_text('未设置')
    for width in [1180, 700, 390]:
        page.set_viewport_size({"width": width, "height": 820})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
    page.set_viewport_size({"width": 1180, "height": 820})
    page.evaluate("CamelliaI18n.setLanguage('en')")
    page.locator('[data-view=models]').click()
    for language in ["en", "zh-CN"]:
        page.evaluate("language => CamelliaI18n.setLanguage(language)", language)
        expect(page.locator('#pageTitle')).to_have_text('Model Settings' if language == 'en' else '模型设置')
        for width in [1180, 850, 700, 390, 320]:
            page.set_viewport_size({"width": width, "height": 820})
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (language, width, 'models')
    page.set_viewport_size({"width": 1180, "height": 1000})
    output = root / "dist/engine-settings-qa"
    output.mkdir(parents=True, exist_ok=True)
    for scheme in ['light', 'dark']:
        page.emulate_media(color_scheme=scheme)
        page.screenshot(path=str(output / f"models-{scheme}.png"))
    page.emulate_media(color_scheme='light')
    page.evaluate("CamelliaI18n.setLanguage('en')")
    page.locator('.settings-nav nav [data-view="mobile"]').click()
    expect(page.locator("#pageTitle")).to_have_text("Mobile access")
    expect(page.locator("#mobilePage")).to_be_visible()
    expect(page.locator("#devicesPage, [data-view=devices]")).to_have_count(0)
    page.locator('.settings-nav nav [data-view="general"]').click()
    expect(page.locator("#pageTitle")).to_have_text("General")
    # Network is its own page: the connection choice and the one-click
    # connectivity test live there, and neither is on General any more.
    expect(page.locator("#networkPage")).to_be_hidden()
    page.locator('.settings-nav nav [data-view="network"]').click()
    expect(page.locator("#pageTitle")).to_have_text("Network")
    expect(page.locator("#networkPage")).to_be_visible()
    expect(page.locator("#generalPage")).to_be_hidden()
    expect(page.locator("#networkMode")).to_be_visible()
    expect(page.locator("#networkReapply")).to_have_text("Reapply network")
    expect(page.locator("#systemProxyStatus")).to_contain_text("changed outside Camellia")
    page.locator("#networkReapply").click()
    expect(page.locator("#status")).to_contain_text("Network reapplied and running engines restarted")
    assert page.evaluate("window.networkReapplyCalls") == 1
    expect(page.locator("#networkTest")).to_have_text("Test all connections")
    page.locator("#networkTest").click()
    expect(page.locator("#networkResults .connectivity-row")).to_have_count(5)
    for label in ["Disabled API", "API without an enabled key", "Grok account", "Google account", "Kimi account"]:
        expect(page.locator("#networkResults")).to_contain_text(label)
    for language in ["en", "zh-CN"]:
        page.evaluate("language => CamelliaI18n.setLanguage(language)", language)
        for width in [1180, 700, 390, 320]:
            page.set_viewport_size({"width": width, "height": 820})
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (language, width)
    page.evaluate("CamelliaI18n.setLanguage('en')")
    page.locator('.settings-nav nav [data-view="general"]').click()
    expect(page.locator("#pageTitle")).to_have_text("General")
    version_group = page.locator("#generalPage > .settings-group").last
    assert version_group.locator("#version").count() == 1
    # General follows the task order of the page: display, conversation, quota, tools, shared data.
    groups = page.locator("#generalPage > .settings-group").evaluate_all(
        "els => els.map(el => el.dataset.settingsGroup)")
    assert groups == ["appearance", "interface", "conversation-handoff", "quota-refresh", "workspace-tools",
                      "shared-resources", "background-routing", "version"], groups
    assert page.evaluate("""() => {
        const version = document.getElementById('version').getBoundingClientRect();
        const skills = document.getElementById('portableSkills').getBoundingClientRect();
        const group = [...document.querySelectorAll('#generalPage > .settings-group')].at(-1);
        return version.top > skills.top && getComputedStyle(group).borderTopWidth === '1px';
    }""")
    assert page.locator("#checkAppUpdate").count() == 0
    expect(page.locator('#portableSkills')).to_be_checked()
    page.locator('#portableSkills').uncheck()
    page.wait_for_function('savedPreferences.portableSkills === false')
    expect(page.locator('#status')).to_contain_text('Preferences saved')
    page.locator('#portableSkills').check()
    page.wait_for_function('savedPreferences.portableSkills === true')
    expect(page.locator('#status')).to_contain_text('Preferences saved')
    page.locator('[data-view=data]').click()
    assert page.locator('#dataPage > .settings-group').evaluate_all(
        "els => els.map(el => el.dataset.settingsGroup)") == ['local-data', 'diagnostics', 'data-transfer', 'storage']
    expect(page.locator('#verboseLogging')).not_to_be_checked()
    page.locator('#verboseLogging').check()
    page.wait_for_function('savedPreferences.verboseLogging === true')
    expect(page.locator('#verboseLoggingStatus')).to_have_text('On')
    page.evaluate('window.failPreferences = true')
    page.locator('#verboseLogging').click()
    expect(page.locator('#verboseLogging')).to_be_checked()
    expect(page.locator('#verboseLogging')).to_be_enabled()
    expect(page.locator('#status')).to_contain_text('Could not save preferences')
    expect(page.locator('#verboseLoggingStatus')).to_contain_text('previous setting is still active')
    page.evaluate('window.failPreferences = false')
    for language in ['en', 'zh-CN']:
        page.evaluate('language => CamelliaI18n.setLanguage(language)', language)
        expect(page.locator('label[for=verboseLogging]')).to_have_text(
            'Detailed diagnostic logs' if language == 'en' else '详细诊断日志')
        for width in [1180, 390, 320]:
            page.set_viewport_size({'width': width, 'height': 820})
            page.locator('#verboseLogging').scroll_into_view_if_needed()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (language, width, 'data')
            assert page.locator('#verboseLoggingSection').evaluate('row => row.scrollWidth <= row.clientWidth')
            if (language, width) in [('en', 1180), ('zh-CN', 390)]:
                output = root / 'dist/engine-settings-qa'
                output.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(output / f'data-verbose-{language}-{width}.png'))
    page.evaluate("CamelliaI18n.setLanguage('en')")
    page.set_viewport_size({'width': 1180, 'height': 820})
    page.locator('#verboseLogging').uncheck()
    page.wait_for_function('savedPreferences.verboseLogging === false')
    page.locator('[data-view=general]').click()
    for language in ["en", "zh-CN"]:
        page.evaluate("language => CamelliaI18n.setLanguage(language)", language)
        for width in [1180, 850, 700, 390, 320]:
            page.set_viewport_size({"width": width, "height": 820})
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (language, width)
    page.set_viewport_size({"width": 1180, "height": 820})
    output = root / "dist/engine-settings-qa"
    output.mkdir(parents=True, exist_ok=True)
    page.locator("#portableSkills").scroll_into_view_if_needed()
    page.screenshot(path=str(output / "general-actions.png"))
    page.evaluate("CamelliaI18n.setLanguage('en')")
    page.locator('[data-view=general]').click()
    for language in ['en', 'zh-CN']:
        page.locator('#language').select_option(language)
        page.evaluate('language => CamelliaI18n.setLanguage(language)', language)
        for theme in ['light', 'dark']:
            page.locator(f'[data-theme-choice="{theme}"]').click()
            page.wait_for_function('theme => savedPreferences.theme === theme', arg=theme)
            for width in [1180, 850, 390, 320]:
                page.set_viewport_size({'width': width, 'height': 900})
                page.locator('.scroll-content').evaluate('el => el.scrollTop = 0')
                assert page.locator('.scroll-content').evaluate('el => getComputedStyle(el).scrollbarWidth') == 'none'
                page.locator('.scroll-content').hover()
                page.mouse.wheel(0, 600)
                page.wait_for_function('() => document.querySelector(".scroll-content").scrollTop > 0')
                page.locator('#portableSkills').scroll_into_view_if_needed()
                expect(page.locator('#portableSkills')).to_be_in_viewport()
                page.locator('.scroll-content').evaluate('el => el.scrollTop = 0')
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                for card in page.locator('[data-theme-choice]').all():
                    box = card.bounding_box()
                    assert box['width'] > 45 and box['x'] + box['width'] <= width
                page.screenshot(path=str(output / f'settings-{language}-{theme}-{width}.png'))
    # Slow router, quota and model reads must not hold General preferences or
    # navigation hostage. Hidden pages should not start those account reads.
    startup = browser.new_page(viewport={"width": 1180, "height": 820})
    startup.on("pageerror", lambda error: errors.append(str(error)))
    # Playwright does not guarantee ordering between separate init scripts.
    startup.add_init_script(bridge + """
      window.settingsCalls = []; window.accountReads = [];
      const desktop = window.dshDesktop;
      window.dshDesktop = new Proxy(desktop, { get: (target, name) => {
        if (name === 'onProviderInsights') return listener => { window.pushInsights = listener; };
        const method = target[name];
        if (typeof method !== 'function' || String(name).startsWith('on')) return method;
        return (...args) => {
          settingsCalls.push(name);
          if (name === 'apiRouterGetState') return new Promise(resolve => {
            window.releaseRouter = async () => resolve(await method(...args));
          });
          if (name === 'providerInsights') return new Promise(resolve => { window.releaseInsights = resolve; });
          if (String(name).endsWith('AccountState')) return new Promise(resolve => {
            accountReads.push(async () => resolve(await method(...args)));
          });
          return method(...args);
        };
      } });
    """)
    startup.goto((root / "src/renderer/settings/api-settings.html").as_uri())
    startup.wait_for_load_state("networkidle")
    expect(startup.locator('#dataPath')).to_have_text('/test-profile/camellia')
    expect(startup.locator('[data-theme-choice=system]')).to_have_attribute('aria-pressed', 'true')
    assert startup.evaluate("!settingsCalls.some(name => name === 'providerInsights' || name.endsWith('AccountState'))")
    expect(startup.locator('#subscriptionModels')).to_be_empty()
    startup.locator('[data-view=providers]').click()
    startup.locator('[data-view=usage]').click()
    startup.locator('[data-view=providers]').click()
    assert startup.evaluate("settingsCalls.filter(name => name === 'providerInsights').length") == 1
    startup.evaluate('releaseRouter()')
    expect(startup.locator('#providers')).to_contain_text('Add your first provider')
    # A push that arrives during the initial quota read is newer than its reply.
    startup.evaluate("pushInsights({ok:true,providers:{newer:{supported:true}},keys:{}})")
    startup.evaluate("releaseInsights({ok:true,providers:{},keys:{}})")
    assert startup.evaluate('!!insight.providers.newer')
    startup.locator('[data-view=models]').click()
    assert startup.evaluate('accountReads.length') == 4
    startup.locator('[data-view=general]').click()
    expect(startup.locator('#generalPage')).to_be_visible()
    expect(startup.locator('#dataPath')).to_have_text('/test-profile/camellia')
    startup.close()

    # Hold the parser at the final application script. The native material must
    # already be active when the saved-language barrier lifts, before DOMContentLoaded.
    first_paint = browser.new_page(viewport={"width": 1180, "height": 820})
    first_paint.on("pageerror", lambda error: errors.append(str(error)))
    first_paint.add_init_script(bridge + """
      const settingsBridge = window.dshDesktop;
      window.dshDesktop = new Proxy(settingsBridge, { get: (target, name) =>
        name === 'settingsWindow' ? true : target[name] });
    """)
    held_scripts = []
    first_paint.route("**/api-settings.js", lambda route: held_scripts.append(route))
    try:
        first_paint.goto((root / "src/renderer/settings/api-settings.html").as_uri(), wait_until="commit")
        first_paint.wait_for_function("""() => window.CamelliaI18n
          && !document.documentElement.hasAttribute('data-i18n-pending')""")
        for _ in range(100):
            if held_scripts:
                break
            first_paint.wait_for_timeout(10)
        assert held_scripts, 'the final application script must hold parsing open'
        initial = first_paint.evaluate("""() => ({
          readyState: document.readyState,
          marked: document.documentElement.hasAttribute('data-settings-window'),
          bodyBackground: getComputedStyle(document.body).backgroundColor,
          shellDisplay: getComputedStyle(document.querySelector('.settings-shell')).display,
          shellRadius: getComputedStyle(document.querySelector('.settings-shell')).borderTopLeftRadius
        })""")
        assert initial == {
            'readyState': 'loading', 'marked': True, 'bodyBackground': 'rgba(0, 0, 0, 0)',
            'shellDisplay': 'flex', 'shellRadius': '24px'}, initial
        held_scripts.pop().continue_()
        first_paint.wait_for_load_state("networkidle")
        expect(first_paint.locator('#closeSettings')).to_be_visible()
    finally:
        if held_scripts:
            held_scripts.pop().continue_()
        first_paint.close()
    assert not errors, errors
    browser.close()
print("Settings page: model and general groups, quick-switch saves, bilingual responsive layout and mobile access navigation passed")
