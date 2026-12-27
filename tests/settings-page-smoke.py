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
      window.networkReapplyCalls = 0; window.networkSaveCalls = 0; window.networkDetectCalls = 0;
      window.archivedFixtures = [
        { source: 'shared', id: 'archive-alpha', title: 'Archived alpha', origin: 'codex', archivedAt: Date.now() - 2 * 3600e3 },
        { source: 'claude', id: 'archive-beta', title: 'Archived beta', origin: 'claude', archivedAt: Date.now() - 4 * 86400e3, missing: true },
        { source: 'kimi', id: 'archive-gamma', title: 'Archived gamma', origin: 'kimi', archivedAt: Date.now() - 12 * 86400e3 },
      ];
      window.archivedEvents = [];
      window.networkProxyUrl = 'http://127.0.0.1:7897/'; window.networkEnvironmentStale = true;
      window.networkDirectFirst = false;
      let connectionMode = 'auto';
      let appliedProxyUrl = window.networkProxyUrl;
      const networkState = () => ({ ok:true, mode:connectionMode, configured:connectionMode,
        detectedUrl:window.networkProxyUrl,
        directFirst:connectionMode === 'auto' && window.networkDirectFirst,
        autoFallback:connectionMode === 'auto' && !window.networkDirectFirst,
        autoRoutes:connectionMode === 'auto' && !window.networkDirectFirst
          ? [{host:'ollama.com',direct:true,proxy:true},{host:'opencode.ai',direct:true,proxy:true},
             {host:'chatgpt.com',direct:false,proxy:true}] : [],
        verification:{expected:connectionMode === 'direct' ? '' : appliedProxyUrl},
        environmentConsistent:!window.networkEnvironmentStale });
      const empty = { ok: true, result: {}, engines: [], providers: [], models: [], config: { providers: [], usage: {}, active: {} }, state: {} };
      window.dshDesktop = new Proxy({}, { get: (_target, name) => {
        if (name === 'onFeishuState') return callback => { window.feishuPush = callback; };
        if (String(name).startsWith('on')) return () => () => {};
        if (name === 'remoteControl') return async (action, payload) =>
          window.feishuRemoteHandler
            ? window.feishuRemoteHandler(action, payload)
            : { ...empty };
        if (name === 'workbenchSaveSettings') return async patch => {
          if (window.failPreferences) return {ok:false,error:'Could not save preferences'};
          if (patch.hiddenSubscriptionModels) Object.assign(window.hiddenModels, patch.hiddenSubscriptionModels);
          window.savedPreferences = { ...window.savedPreferences, ...patch }; return {ok:true};
        };
        if (name === 'archivedSessionsList') return async () => ({ ok: true, sessions: structuredClone(window.archivedFixtures) });
        if (name === 'archivedSessionAction') return async payload => {
          window.archivedEvents.push(payload);
          if (payload.action === 'restore' || payload.action === 'delete') {
            window.archivedFixtures = window.archivedFixtures.filter(item =>
              !(item.source === payload.source && item.id === payload.id));
          }
          if (payload.action === 'delete-all') window.archivedFixtures = [];
          return { ok: true, deleted: payload.action === 'delete-all' ? 3 : 1 };
        };
        if (name === 'apiRouterGetState') return async () => {
          const state = {...empty, enabled:true, models:['model-a','model-b'],
            modelThinking: {'model-b': {values:['low','high'],default:'high'}}};
          return window.deferRouter ? new Promise(resolve => window.pendingRouters.push(() => resolve(state))) : state;
        };
        if (name === 'workbenchSettings') return async () => ({ ...empty, version: '0.3.0', dataPath: '/test-profile/camellia', language: 'en', theme: 'system',
          portableSkills: window.savedPreferences.portableSkills !== false,
          verboseLogging: window.savedPreferences.verboseLogging === true,
          quickSwitchModels: window.savedPreferences.quickSwitchModels, quickSwitchConnections: window.savedPreferences.quickSwitchConnections,
          quickSwitchLevels: window.savedPreferences.quickSwitchLevels, hiddenSubscriptionModels: window.hiddenModels });
        if (name === 'codexAccountState') return async payload => payload?.id === 'other'
          ? {ok:true, models:[{id:'gpt-other',name:'GPT Other'}]}
          : {ok:true, activeId:'default', accounts:[{id:'default',signedIn:true},{id:'other',signedIn:true}],
            models:[{id:'gpt-a',name:'GPT A',isDefault:true,supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}],
              defaultReasoningEffort:'low',contextWindow:272000,supportsImages:true,
              serviceTiers:[{id:'priority',name:'Fast',description:'2x speed, increased usage'}]},
              {id:'gpt-b',name:'GPT B',supportedReasoningEfforts:[],contextWindow:128000}]};
        if (name === 'kimiAccountState') return async () => ({ok:true,models:[{id:'kimi-a',name:'Kimi A',supportedReasoningEfforts:['low','high','max'],defaultReasoningEffort:'high'}]});
        if (name === 'grokAccountState') return async () => ({ok:true,models:[{id:'grok-a',name:'Grok A'}]});
        if (name === 'antigravityAccountState') return async () => ({ok:true,models:[{id:'google-a',name:'Google A'}]});
        if (name === 'networkSettings') return async () => { window.networkDetectCalls += 1; return networkState(); };
        if (name === 'networkSaveSettings') return async ({ mode }) => {
          window.networkSaveCalls += 1;
          if (window.failNetworkSave) return {ok:false,error:'Fixture network save failure'};
          connectionMode = mode;
          appliedProxyUrl = window.networkProxyUrl;
          return {...networkState(), engineRestart:true};
        };
        if (name === 'networkReapply') return async () => {
          window.networkReapplyCalls += 1;
          window.networkEnvironmentStale = false;
          appliedProxyUrl = window.networkProxyUrl;
          return {...networkState(), engineRestart:true, deferred:[], failed:[], restartRequired:false};
        };
        if (name === 'networkTest') return async () => {
          const results = [
            {id:'off.example:443',kind:'provider',label:'Disabled API',host:'off.example',port:443,models:['off-1'],direct:false,proxy:true},
            {id:'nokey.example:443',kind:'provider',label:'API without an enabled key',host:'nokey.example',port:443,models:['nokey-1'],direct:true,proxy:true},
            {id:'subscription:grok',kind:'subscription',label:'Grok account',host:'cli-chat-proxy.grok.com',port:443,models:[],direct:true,proxy:true},
            {id:'subscription:antigravity',kind:'subscription',label:'Google account',host:'cloudcode-pa.googleapis.com',port:443,models:[],direct:false,proxy:true},
            {id:'subscription:kimi',kind:'subscription',label:'Kimi account',host:'api.kimi.com',port:443,models:[],direct:false,proxy:true},
          ];
          if (!window.networkProxyUrl) for (const row of results) row.proxy = false;
          return {ok:true, detectedUrl:window.networkProxyUrl, results, summary:{
            total:results.length, direct:results.filter(row => row.direct).length,
            proxy:results.filter(row => row.proxy).length,
            unreachable:results.filter(row => !row.direct && !row.proxy).map(row => row.label)
          }};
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

    expect(page.locator('#modelsPage > .settings-group')).to_have_count(2)
    expect(page.locator('#modelsPage .settings-group[data-settings-group=review-defaults]')).to_have_count(0)
    page.locator('[data-view=subscriptions]').click()
    expect(page.locator('#codexAccountPanel #subscriptionModels')).to_be_visible()
    expect(page.get_by_role('heading', name='Subscription models', exact=True)).to_have_count(1)
    page.locator('[data-view=channels]').click()
    expect(page.locator('#channelsPage #computerUseSection')).to_be_visible()
    for width in [1180, 700, 390]:
        page.set_viewport_size({"width": width, "height": 820})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (width, 'channels')
    page.set_viewport_size({"width": 1180, "height": 820})
    page.locator('[data-view=models]').click()
    # One model and one reasoning-level menu per engine, aligned in one grid.
    expect(page.locator('#quickSwitchModels .quick-switch-model')).to_have_count(6)
    expect(page.locator('#quickSwitchModels .quick-switch-level')).to_have_count(6)
    expect(page.locator('#modelsPage .subscription-models-section')).to_have_count(0)
    page.locator('#quickSwitch-kimi').select_option('subscription:kimi-a')
    page.wait_for_function("() => savedPreferences.quickSwitchModels?.kimi === 'kimi-a'")
    expect(page.locator('#quickSwitchLevel-kimi option')).to_have_text(['Not configured', 'Low', 'High', 'Max'])
    page.locator('#quickSwitchLevel-kimi').select_option('max')
    page.wait_for_function("() => savedPreferences.quickSwitchLevels?.kimi === 'max'")
    page.locator('#quickSwitch-codex').select_option('subscription:gpt-b')
    page.wait_for_function("() => savedPreferences.quickSwitchModels?.codex === 'gpt-b'")
    page.locator('[data-view=subscriptions]').click()
    model_names = page.locator('#subscriptionModels .subscription-model-row:not(.subscription-model-head) .subscription-model-name strong')
    scroller = page.locator('.scroll-content')
    for width, language in [(1180, 'en'), (390, 'zh-CN')]:
        page.set_viewport_size({'width': width, 'height': 500})
        page.evaluate('language => CamelliaI18n.setLanguage(language)', language)
        scroller.evaluate('el => el.scrollTop = 0')
        for provider, names in [('Kimi', ['Kimi A']), ('Grok', ['Grok A']), ('Google', ['Google A']),
                                ('Codex', ['GPT A', 'GPT B', 'GPT Other'])]:
            tab = page.locator(f'#accountTab{provider}')
            tab.click()
            expect(tab).to_have_attribute('aria-selected', 'true')
            expect(tab).to_be_focused()
            panel_id = tab.get_attribute('aria-controls')
            expect(page.locator(f'#{panel_id} #subscriptionModels')).to_be_visible()
            expect(model_names).to_have_text(names)
            expect(tab).to_be_in_viewport()
            assert scroller.evaluate('el => el.scrollTop') == 0, (width, provider)
        page.keyboard.press('End')
        expect(page.locator('#accountTabGoogle')).to_be_focused()
        expect(model_names).to_have_text(['Google A'])
        if language == 'zh-CN':
            expect(page.locator('#subscriptionModels > .hint')).to_have_text('已显示 1 / 1 个')
        page.keyboard.press('ArrowRight')
        expect(page.locator('#accountTabCodex')).to_be_focused()
        expect(model_names).to_have_text(['GPT A', 'GPT B', 'GPT Other'])
        assert scroller.evaluate('el => el.scrollTop') == 0, width
    page.set_viewport_size({'width': 1180, 'height': 820})
    page.evaluate("CamelliaI18n.setLanguage('en')")
    expect(page.locator('#subscriptionModels .subscription-model-name strong[title="gpt-other"]')).to_have_text('GPT Other')
    page.locator('#subscriptionModels .subscription-model-row', has_text='GPT B').locator('input').uncheck()
    page.wait_for_function("() => hiddenModels.codex?.includes('gpt-b')")
    # Each model exposes its default state, reasoning ladder, context window
    # model ID, input support and Fast tier in one aligned table.
    model_rows = page.locator('#subscriptionModels .subscription-model-row:not(.subscription-model-head)')
    expect(page.locator('#subscriptionModels .subscription-model-head')).to_have_count(1)
    expect(page.locator('#subscriptionModels .subscription-model-head > span')).to_have_text(
        ['Model', 'Model ID', 'Default', 'Context', 'Input', 'Fast'])
    expect(model_rows).to_have_count(3)
    gpt_a = model_rows.filter(has_text='GPT A')
    expect(gpt_a.locator('.subscription-model-default')).to_have_text('Default')
    expect(gpt_a.locator('.subscription-model-default')).to_be_visible()
    expect(gpt_a.locator('.subscription-model-id')).to_have_text('gpt-a')
    expect(gpt_a.locator('.subscription-model-reasoning')).to_have_text('Low')
    expect(gpt_a.locator('.subscription-model-reasoning')).to_have_attribute(
        'title', 'Supported reasoning levels: Low · High')
    expect(gpt_a.locator('.subscription-model-context')).to_have_text('272K')
    expect(gpt_a.locator('.subscription-model-input')).to_have_text('Text + images')
    expect(gpt_a.locator('.subscription-model-speed')).to_have_text('✓')
    expect(gpt_a.locator('.subscription-model-speed')).to_have_attribute('aria-label', 'Fast available')
    expect(gpt_a.locator('.subscription-model-context')).to_have_attribute('title', '272,000 tokens')
    gpt_b = model_rows.filter(has_text='GPT B')
    expect(gpt_b.locator('.subscription-model-default')).to_be_hidden()
    expect(gpt_b.locator('.subscription-model-reasoning')).to_have_text('—')
    expect(gpt_b.locator('.subscription-model-context')).to_have_text('128K')
    expect(gpt_b.locator('.subscription-model-input')).to_have_text('—')
    expect(gpt_b.locator('.subscription-model-speed')).to_have_text('✕')
    expect(gpt_b.locator('.subscription-model-speed')).to_have_attribute('aria-label', 'Fast unavailable')
    for width in [1180, 700, 390]:
        page.set_viewport_size({'width': width, 'height': 820})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
        assert page.locator('#subscriptionModels').evaluate('el => el.scrollWidth <= el.clientWidth'), width
    page.set_viewport_size({'width': 1180, 'height': 820})
    page.locator('[data-view=models]').click()
    expect(page.locator('#quickSwitch-codex')).to_have_value('subscription:gpt-b')
    expect(page.locator('#quickSwitch-codex option[value="subscription:gpt-b"]')).to_be_disabled()
    page.locator('[data-view=subscriptions]').click()
    page.locator('#accountTabKimi').click()
    page.locator('#subscriptionModels .subscription-model-row', has_text='Kimi A').locator('input').uncheck()
    page.wait_for_function("() => hiddenModels.kimi?.includes('kimi-a')")
    page.locator('#accountTabGoogle').click()
    page.locator('#subscriptionModels .subscription-model-row', has_text='Google A').locator('input').uncheck()
    page.wait_for_function("() => hiddenModels.antigravity?.includes('google-a')")
    page.locator('#accountTabCodex').click()
    page.evaluate('window.failPreferences = true')
    page.locator('#subscriptionModels .subscription-model-row', has_text='GPT A').locator('input').click()
    expect(page.locator('#status')).to_contain_text('Could not save preferences')
    expect(page.locator('#subscriptionModels .subscription-model-row', has_text='GPT A').locator('input')).to_be_checked()
    page.evaluate('window.failPreferences = false')
    page.locator('[data-view=models]').click()
    page.locator('#quickSwitch-codex').select_option('model-b')
    page.wait_for_function("() => savedPreferences.quickSwitchModels?.codex === 'model-b'")
    page.locator('[data-view=subscriptions]').click()
    page.locator('#accountTabCodex').click()
    page.locator('#subscriptionModels .subscription-model-row', has_text='GPT Other').locator('input').uncheck()
    page.wait_for_function("() => hiddenModels.codex?.includes('gpt-other')")
    page.locator('[data-view=models]').click()
    expect(page.locator('#quickSwitch-codex')).to_have_value('model-b')
    page.locator('#quickSwitchLevel-codex').select_option('high')
    page.wait_for_function("() => savedPreferences.quickSwitchLevels?.codex === 'high'")
    expect(page.locator('#quickSwitchLevel-codex')).to_have_value('high')
    # A failed clear must retain both the saved model and its reasoning level.
    page.evaluate('window.failPreferences = true')
    page.locator('#quickSwitch-codex').select_option('')
    expect(page.locator('#status')).to_contain_text('Could not save preferences')
    expect(page.locator('#quickSwitch-codex')).to_have_value('model-b')
    expect(page.locator('#quickSwitchLevel-codex')).to_have_value('high')
    page.evaluate('window.failPreferences = false')
    page.locator('#quickSwitch-codex').select_option('')
    page.wait_for_function("() => savedPreferences.quickSwitchModels?.codex === ''")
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
    assert views == ["general", "shortcuts", "subscriptions", "providers", "usage", "engines", "models", "network",
                     "mobile", "channels", "data", "calendar", "archived"], views
    page.locator('[data-view=channels]').click()
    expect(page.locator('#pageTitle')).to_have_text('Third-party integrations')
    expect(page.locator('#channelsPage')).to_be_visible()
    # Category changes only move the active highlight in the shared settings shell.
    chrome_snapshot = """() => ['.settings-nav', '.settings-brand', '.settings-nav nav',
      '.settings-nav button.active', '.page-head', '#pageTitle', '.scroll-content'].map(selector => {
      const node = document.querySelector(selector), style = getComputedStyle(node);
      return [node.getBoundingClientRect().x, style.padding, style.font, style.color,
        style.backgroundColor, style.borderRadius, style.minHeight];
    })"""
    for width in [1180, 850, 393]:
        page.set_viewport_size({'width': width, 'height': 820})
        channels_chrome = page.evaluate(chrome_snapshot)
        page.locator('[data-view=mobile]').click()
        assert page.evaluate(chrome_snapshot) == channels_chrome, width
        page.locator('[data-view=channels]').click()
    page.set_viewport_size({'width': 1180, 'height': 820})
    available_width = page.locator('.scroll-content').evaluate(
        "el => el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) "
        "- parseFloat(getComputedStyle(el).paddingRight)")
    sheet_width = page.locator('.feishu-sheet').evaluate("el => el.getBoundingClientRect().width")
    assert abs(sheet_width - available_width) <= 1, (sheet_width, available_width)
    expect(page.locator('#feishuStatus')).to_have_text('Not yet configured')
    expect(page.locator('#channelsPage h1')).to_have_count(0)
    expect(page.locator('.feishu-steps')).to_have_count(0)
    assert page.locator('#feishuDefaults').evaluate('el => !el.open')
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
      window.feishuState = {
        configured: false, enabled: false, state: 'disabled', appId: '',
        bindings: { users: [], bindCode: null },
        preferences: { engine: 'dsh', workspaceId: null },
        workspaces: [{ id: 'research', name: 'Research' }]
      };
      window.feishuCalls = [];
      window.feishuRemoteHandler = async (action, payload) => {
        const state = window.feishuState;
        window.feishuCalls.push([action, payload]);
        if (window.feishuGate?.action === action) await window.feishuGate.promise;
        if (window.failFeishuAction === action) return { ok: false, error: 'permission denied' };
        if (action === 'feishu-save') Object.assign(state, { configured: true, appId: payload.appId, state: 'configured', error: '' });
        if (action === 'feishu-enable') Object.assign(state, { enabled: true, state: 'connected', error: '' });
        if (action === 'feishu-disable') Object.assign(state, { enabled: false, state: 'disabled' });
        if (action === 'feishu-remove') Object.assign(state, { configured: false, enabled: false, state: 'disabled', appId: '' });
        if (action === 'feishu-set-engine') state.preferences = payload;
        if (action === 'feishu-unbind') state.bindings.users = state.bindings.users.filter(user => user.openId !== payload.openId);
        if (action === 'feishu-bind-code') {
          const expiresAt = Date.now() + 60000;
          state.bindings.bindCode = { expiresAt };
          return { ok: true, result: structuredClone({ ...state, code: '123456', expiresAt }) };
        }
        return { ok: true, result: structuredClone(state) };
      };
      window.gateFeishu = action => {
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        window.feishuGate = { promise, release, action: 'feishu-' + action };
      };
      return feishuChannelUI.refresh();
    }""")
    credentials = page.locator('#feishuCredentials')
    defaults = page.locator('#feishuDefaults')
    channel = page.locator('#feishuStatus')
    account_rows = page.locator('#feishuUsers .feishu-item')
    dialog = page.locator('#feishuDialog')
    expect(credentials).to_have_attribute('open', '')
    expect(page.locator('#feishuSections > :first-child')).to_have_attribute('id', 'feishuCredentials')
    expect(page.locator('#feishuEnabled')).to_be_disabled()
    page.locator('#feishuAppId').fill('cli_demoapp55a2')
    page.locator('#feishuAppSecret').fill('camellia_demo_secret_only')
    page.evaluate("gateFeishu('save')")
    page.locator('#feishuSave').click()
    expect(page.locator('#feishuCredentialStatus')).to_have_text('Saving…')
    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#pageTitle')).to_have_text('第三方接入')
    expect(page.locator('#feishuCredentialStatus')).to_have_text('正在保存…')
    page.evaluate("CamelliaI18n.setLanguage('en'); feishuGate.release()")
    expect(channel).to_have_text('Connected')
    expect(page.locator('#feishuSections > :last-child')).to_have_attribute('id', 'feishuCredentials')
    expect(credentials).not_to_have_attribute('open', '')
    expect(page.locator('#feishuAppSecret')).to_have_value('')

    expect(page.locator('#feishuProbe')).to_be_hidden()
    expect(page.locator('#feishuMenu')).to_be_disabled()
    page.evaluate("gateFeishu('bind-code')")
    page.locator('#feishuGenerateCode').click()
    expect(page.locator('#feishuBindingStatus')).to_have_text('Generating…')
    page.evaluate('feishuGate.release()')
    expect(page.locator('#feishuBindCode')).to_have_text('/bind 123456')
    expect(page.locator('#feishuBindExpiry')).to_contain_text('Expires in')
    page.locator('#feishuCopyCode').click()
    expect(page.locator('#feishuCodeHint')).not_to_have_text('The binding code can be used once.')
    page.locator('#feishuGenerateCode').click()
    expect(page.locator('#feishuBindingPanel')).to_be_hidden()
    page.locator('#feishuGenerateCode').click()
    expect(page.locator('#feishuBindCode')).to_have_text('/bind 123456')
    assert page.evaluate("feishuCalls.filter(([action]) => action === 'feishu-bind-code').length") == 1
    page.evaluate("""() => {
      feishuState.bindings.users.push({ openId:'ou_demo_example_8a2f', boundAt:Date.now() });
      feishuState.bindings.bindCode = null;
      feishuPush(structuredClone(feishuState));
    }""")
    expect(page.locator('#feishuBindingPanel')).to_be_hidden()
    expect(account_rows).to_have_count(1)
    expect(account_rows.locator('code')).to_have_text('ou_demo…8a2f')
    expect(account_rows.locator('code')).to_have_attribute('title', 'ou_demo_example_8a2f')

    page.locator('#feishuVerify').click()
    expect(page.locator('#feishuToggleStatus')).to_have_text('Bot connection verified.')
    assert page.evaluate('feishuCalls.filter(([action]) => action === "feishu-verify").at(-1)[1]') is None
    page.locator('#feishuProbe').click()
    expect(page.locator('#feishuBindingStatus')).to_have_text('Test message sent.')
    assert page.evaluate('feishuCalls.filter(([action]) => action === "feishu-verify").at(-1)[1].probeDirectChat')
    page.locator('#feishuMenu').click()
    expect(page.locator('#feishuMenuStatus')).to_contain_text('Chat menu written')
    expect(page.locator('#feishuFeedback')).not_to_contain_text('Chat menu written')
    page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
    expect(page.locator('#feishuBindingTitle')).to_have_text('绑定账号')
    expect(page.locator('#feishuMenuStatus')).to_contain_text('聊天菜单已写入')
    page.evaluate("CamelliaI18n.setLanguage('en'); failFeishuAction = 'feishu-configure-menu'")
    page.locator('#feishuMenu').click()
    expect(page.locator('#feishuMenuStatus')).to_have_text('permission denied')
    expect(page.locator('#feishuMenuStatus')).to_have_attribute('data-tone', 'danger')
    page.evaluate("""() => {
      failFeishuAction = null;
      feishuState.bindings.users.push({ openId:'ou_demo_example_9101', name:'Second account', boundAt:Date.now() });
      feishuPush(structuredClone(feishuState));
    }""")
    page.locator('#feishuMenu').click()
    expect(dialog).to_be_visible()
    page.locator('#feishuMenuTarget').select_option('ou_demo_example_9101')
    page.locator('#feishuDialogConfirm').click()
    expect(page.locator('#feishuMenuStatus')).to_contain_text('Chat menu written')
    assert page.evaluate("feishuCalls.filter(([action]) => action === 'feishu-configure-menu').at(-1)[1].openId") == 'ou_demo_example_9101'

    account_rows.last.locator('button').click()
    dialog.get_by_role('button', name='Cancel').click()
    expect(account_rows).to_have_count(2)
    account_rows.last.locator('button').click()
    page.locator('#feishuDialogConfirm').click()
    expect(page.locator('#feishuBindingStatus')).to_have_text('Binding removed.')
    expect(account_rows).to_have_count(1)

    defaults.locator('summary').click()
    page.evaluate("gateFeishu('set-engine')")
    page.locator('#feishuEngine').select_option('codex')
    expect(page.locator('#feishuDefaultsStatus')).to_have_text('Saving…')
    expect(page.locator('#feishuWorkspace')).to_be_disabled()
    page.evaluate('feishuGate.release()')
    expect(page.locator('#feishuDefaultsSummary')).to_have_text('Codex CLI · Independent conversation')
    page.evaluate("failFeishuAction = 'feishu-set-engine'")
    page.locator('#feishuWorkspace').select_option('research')
    expect(page.locator('#feishuDefaultsStatus')).to_have_text('permission denied')
    expect(page.locator('#feishuWorkspace')).to_have_value('research')
    expect(page.locator('#feishuDefaultsSummary')).to_have_text('Codex CLI · Independent conversation')
    page.evaluate('failFeishuAction = null')
    page.locator('#feishuRetryDefaults').click()
    expect(page.locator('#feishuDefaultsSummary')).to_have_text('Codex CLI · Research')

    page.set_viewport_size({"width": 1180, "height": 820})
    engine_box = page.locator('#feishuEngine').bounding_box()
    workspace_box = page.locator('#feishuWorkspace').bounding_box()
    assert engine_box and workspace_box
    assert abs(engine_box['y'] - workspace_box['y']) <= 1, (engine_box, workspace_box)
    assert workspace_box['x'] >= engine_box['x'] + engine_box['width'], (engine_box, workspace_box)
    for language in ['en', 'zh-CN']:
        page.evaluate('language => CamelliaI18n.setLanguage(language)', language)
        for width in [1180, 700, 393, 320]:
            page.set_viewport_size({"width": width, "height": 864})
            assert page.locator('.feishu-sheet').evaluate('el => el.scrollWidth <= el.clientWidth'), (width, language)
    engine_box = page.locator('#feishuEngine').bounding_box()
    workspace_box = page.locator('#feishuWorkspace').bounding_box()
    assert workspace_box['y'] >= engine_box['y'] + engine_box['height'], (engine_box, workspace_box)
    page.set_viewport_size({"width": 1180, "height": 820})
    page.evaluate("CamelliaI18n.setLanguage('en'); gateFeishu('disable')")
    page.locator('.feishu-switch').click()
    expect(page.locator('#feishuToggleStatus')).to_have_text('Disconnecting…')
    page.evaluate('feishuGate.release()')
    expect(channel).to_have_text('Feishu turned off')
    expect(account_rows).to_have_count(1)
    expect(page.locator('#feishuProbe')).to_be_disabled()
    credentials.locator('summary').click()
    expect(page.locator('#feishuSave')).to_have_text('Save credentials')
    page.locator('#feishuAppSecret').fill('camellia_demo_secret_only')
    page.locator('#feishuSave').click()
    expect(credentials).not_to_have_attribute('open', '')
    expect(channel).to_have_text('Feishu turned off')

    page.evaluate("""() => {
      Object.assign(feishuState, { enabled:true, state:'error', error:'Invalid app credentials' });
      feishuPush(structuredClone(feishuState));
    }""")
    expect(channel).to_have_text('Connection issue')
    expect(page.locator('#feishuFeedback')).to_have_text('Invalid app credentials')
    page.locator('#feishuRepair').click()
    expect(page.locator('#feishuAppSecret')).to_be_focused()
    expect(page.locator('#feishuSave')).to_have_text('Save and reconnect')
    page.locator('#feishuRemove').click()
    expect(dialog).to_be_visible()
    expect(dialog).to_contain_text('Account bindings are kept')
    page.locator('#feishuDialogConfirm').click()
    expect(channel).to_have_text('Not yet configured')
    expect(account_rows).to_have_count(1)
    expect(page.locator('#feishuEnabled')).to_be_disabled()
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
    page.wait_for_function("() => savedPreferences.shortcuts?.goal === 'CommandOrControl+Alt+G'")
    expect(goal).to_contain_text(control + '+' + option + '+G')
    goal.click()
    page.keyboard.press('Backspace')
    page.wait_for_function("() => savedPreferences.shortcuts?.goal === ''")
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
    expect(page.locator("#networkReapply")).to_have_text("Reapply")
    expect(page.locator("#networkOverviewTitle")).to_have_text("Needs reapply")
    expect(page.locator("#networkOverviewDescription")).to_contain_text("changed outside Camellia")
    expect(page.locator("#networkRouteVisual")).to_have_count(0)
    expect(page.locator("#networkConnectionState")).to_be_hidden()
    expect(page.locator("#systemProxyStatus")).to_have_text("http://127.0.0.1:7897/")
    expect(page.locator("#networkResults")).to_contain_text("Not tested yet")
    expect(page.locator("#networkResults")).to_contain_text("Run a test to see which configured services are reachable")
    page.locator("#detectSystemProxy").click()
    expect(page.locator("#detectSystemProxy")).to_be_enabled()
    assert page.evaluate("[window.networkDetectCalls, window.networkSaveCalls, window.networkReapplyCalls]") == [2, 0, 0]
    page.locator("#networkReapply").click()
    expect(page.locator("#status")).to_contain_text("Network reapplied and running engines restarted")
    assert page.evaluate("window.networkReapplyCalls") == 1
    expect(page.locator("#networkMode")).to_have_value("auto")
    expect(page.locator("#networkOverviewTitle")).to_have_text("Automatic route")
    expect(page.locator("#networkOverviewDescription")).to_have_text(
        "Automatic route · Direct: 2 · System proxy: 1")
    expect(page.locator("#networkConnectionState")).to_have_text("Applied")
    page.evaluate("window.networkProxyUrl = 'http://127.0.0.1:7898/'")
    page.locator("#detectSystemProxy").click()
    expect(page.locator("#networkOverviewTitle")).to_have_text("Needs reapply")
    expect(page.locator("#systemProxyStatus")).to_have_text("http://127.0.0.1:7898/")
    assert page.evaluate("[window.networkSaveCalls, window.networkReapplyCalls]") == [0, 1]
    page.evaluate("window.networkDirectFirst = true")
    page.locator("#detectSystemProxy").click()
    expect(page.locator("#networkOverviewTitle")).to_have_text("Automatic route")
    expect(page.locator("#networkOverviewDescription")).to_have_text(
        "Prefer direct connections; the system proxy 127.0.0.1:7898 is the fallback.")
    expect(page.locator("#networkConnectionState")).to_have_text("Applied")
    page.evaluate("window.networkDirectFirst = false")
    page.evaluate("window.failNetworkSave = true")
    page.locator("#networkMode").select_option("direct")
    expect(page.locator("#status")).to_contain_text("Fixture network save failure")
    expect(page.locator("#networkMode")).to_have_value("auto")
    page.evaluate("window.failNetworkSave = false")
    page.locator("#networkMode").select_option("direct")
    expect(page.locator("#networkOverviewTitle")).to_have_text("Direct route")
    expect(page.locator("#networkOverviewDescription")).to_have_text("Direct connection; no proxy is used.")
    expect(page.locator("#networkConnectionState")).to_have_text("Applied")
    expect(page.locator("#networkTest")).to_have_text("Test")
    page.locator("#networkTest").click()
    expect(page.locator("#networkResults .connectivity-row")).to_have_count(5)
    for label in ["Disabled API", "API without an enabled key", "Grok account", "Google account", "Kimi account"]:
        expect(page.locator("#networkResults")).to_contain_text(label)
    expect(page.locator("#networkResults .route-mark.good")).to_have_count(7)
    page.evaluate("window.networkProxyUrl = ''")
    page.locator("#networkTest").click()
    expect(page.locator("#networkResults .route-mark.untested")).to_have_count(5)
    expect(page.locator("#networkResults")).to_contain_text("Proxy testing requires a detected system proxy.")
    expect(page.locator("#networkMode")).to_have_value("direct")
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
    expect(page.locator('#pageSubtitle')).to_have_text(
        'Language, appearance, conversations, tools, and shared resources.')
    assert page.locator('#generalPage > .settings-group .settings-group-heading h2').all_text_contents() == [
        'Look and feel', 'Conversation and interface', 'Conversation handoff', 'Balance refresh',
        'Workspace tools', 'Shared resources', 'Background behavior', 'About']
    assert page.evaluate("""() => {
        const version = document.getElementById('version').getBoundingClientRect();
        const skills = document.getElementById('portableSkills').getBoundingClientRect();
        const group = [...document.querySelectorAll('#generalPage > .settings-group')].at(-1);
        return version.top > skills.top && getComputedStyle(group).borderTopWidth === '1px';
    }""")
    assert page.locator("#checkAppUpdate").count() == 0
    expect(page.locator('#portableSkills')).to_be_checked()
    page.locator('#portableSkills').uncheck()
    page.wait_for_function('() => savedPreferences.portableSkills === false')
    expect(page.locator('#status')).to_contain_text('Preferences saved')
    page.locator('#portableSkills').check()
    page.wait_for_function('() => savedPreferences.portableSkills === true')
    expect(page.locator('#status')).to_contain_text('Preferences saved')
    page.locator('[data-view=data]').click()
    assert page.locator('#dataPage > .settings-group').evaluate_all(
        "els => els.map(el => el.dataset.settingsGroup)") == ['local-data', 'storage', 'data-transfer', 'diagnostics']
    expect(page.locator('#pageSubtitle')).to_have_text(
        'Inspect local storage, move or back up data, and manage diagnostics.')
    assert page.locator('#dataPage > .settings-group .settings-group-heading h2').all_text_contents() == [
        'Local data', 'Storage cleanup', 'Transfer to another installation', 'Diagnostics']
    # Unused-file cleanup and duplicate-cache merging share one storage group:
    # the restart-required cache row is a secondary row after the review panel.
    expect(page.locator('#storageCleanupRow h2')).to_have_text('Clean up unused files')
    expect(page.locator('#pluginCacheMaintenanceRow h2')).to_have_text('Merge duplicate plugin caches')
    assert page.evaluate("""() => {
        const section = document.getElementById('storageSection');
        const review = section.querySelector('.storage-review');
        const plugin = document.getElementById('pluginCacheMaintenanceRow');
        return !section.querySelector('[data-settings-group]')
            && section.closest('.settings-group').dataset.settingsGroup === 'storage'
            && section.contains(document.getElementById('scanStorage'))
            && !!(review.compareDocumentPosition(plugin) & Node.DOCUMENT_POSITION_FOLLOWING);
    }""")
    expect(page.locator('#verboseLogging')).not_to_be_checked()
    page.locator('#verboseLogging').check()
    page.wait_for_function('() => savedPreferences.verboseLogging === true')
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
    page.wait_for_function('() => savedPreferences.verboseLogging === false')
    # Archived conversations expose search, local date filters, selection and
    # protected bulk actions instead of a bare list with one global delete.
    page.locator('[data-view=archived]').click()
    expect(page.locator('#pageTitle')).to_have_text('Archived')
    expect(page.locator('#pageSubtitle')).to_have_text(
        'Review, restore, or permanently delete archived conversations.')
    expect(page.locator('#archivedCount')).to_have_text('3')
    expect(page.locator('#archivedFilterAll')).to_have_text('3')
    expect(page.locator('#archivedFilterWeek')).to_have_text('2')
    expect(page.locator('#archivedFilterEarlier')).to_have_text('1')
    expect(page.locator('.archived-row')).to_have_count(3)
    page.locator('#archivedSearch').fill('beta')
    expect(page.locator('.archived-row')).to_have_count(1)
    expect(page.locator('.archived-row')).to_contain_text('Archived beta')
    page.locator('#archivedSearch').fill('no such conversation')
    expect(page.locator('.archived-empty')).to_contain_text('No matching archived conversations')
    segmented = page.evaluate("""() => {
      const read = group => {
        const box = group.getBoundingClientRect();
        const button = group.querySelector('button');
        const style = getComputedStyle(button);
        return { pad: getComputedStyle(group).padding, gap: getComputedStyle(group).gap,
          radius: getComputedStyle(group).borderRadius, border: getComputedStyle(group).borderTopWidth,
          background: getComputedStyle(group).backgroundColor, height: +box.height.toFixed(1),
          buttonHeight: +button.getBoundingClientRect().height.toFixed(1), buttonPad: style.padding,
          buttonRadius: style.borderRadius, buttonFont: style.fontSize };
      };
      return { archived: read(document.querySelector('.archived-filters')) };
    }""")
    page.locator('[data-archived-clear-filters]').click()
    expect(page.locator('.archived-row')).to_have_count(3)
    page.locator('[data-archived-filter=week]').click()
    expect(page.locator('.archived-row')).to_have_count(2)
    page.locator('[data-archived-filter=all]').click()
    page.locator('[data-archived-select="shared:archive-alpha"]').check()
    expect(page.locator('#archivedBulk')).to_be_visible()
    expect(page.locator('#archivedSelectionLabel')).to_contain_text('1 selected')
    page.locator('#archivedBulkRestore').click()
    page.wait_for_function('() => archivedFixtures.length === 2')
    expect(page.locator('#archivedCount')).to_have_text('2')
    assert page.evaluate("archivedEvents.some(event => event.action === 'restore' && event.id === 'archive-alpha')")
    page.locator('[data-archived-select="claude:archive-beta"]').check()
    page.locator('#archivedBulkDelete').click()
    expect(page.locator('#deleteArchivedSelectionDialog')).to_be_visible()
    expect(page.locator('#deleteArchivedSelectionCount')).to_contain_text('1 selected conversations')
    page.locator('#confirmDeleteArchivedSelection').click()
    page.wait_for_function('() => archivedFixtures.length === 1')
    assert page.evaluate("archivedEvents.some(event => event.action === 'delete' && event.id === 'archive-beta')")
    for width in [1180, 850, 390, 320]:
        page.set_viewport_size({'width': width, 'height': 820})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (width, 'archived')
    page.set_viewport_size({'width': 1180, 'height': 820})
    page.locator('[data-view=usage]').click()
    segmented['usage_source'] = page.locator('.usage-source-tabs').evaluate("""group => {
      const box = group.getBoundingClientRect();
      const button = group.querySelector('button');
      const style = getComputedStyle(button);
      return { pad: getComputedStyle(group).padding, gap: getComputedStyle(group).gap,
        radius: getComputedStyle(group).borderRadius, border: getComputedStyle(group).borderTopWidth,
        background: getComputedStyle(group).backgroundColor, height: +box.height.toFixed(1),
        buttonHeight: +button.getBoundingClientRect().height.toFixed(1), buttonPad: style.padding,
        buttonRadius: style.borderRadius, buttonFont: style.fontSize };
    }""")
    segmented['usage_metric'] = page.locator('.usage-metric-tabs').evaluate("""group => {
      const box = group.getBoundingClientRect();
      const button = group.querySelector('button');
      const style = getComputedStyle(button);
      return { pad: getComputedStyle(group).padding, gap: getComputedStyle(group).gap,
        radius: getComputedStyle(group).borderRadius, border: getComputedStyle(group).borderTopWidth,
        background: getComputedStyle(group).backgroundColor, height: +box.height.toFixed(1),
        buttonHeight: +button.getBoundingClientRect().height.toFixed(1), buttonPad: style.padding,
        buttonRadius: style.borderRadius, buttonFont: style.fontSize };
    }""")
    assert segmented['archived'] == segmented['usage_source'] == segmented['usage_metric'], segmented

    read_tablist = """group => {
      const box = group.getBoundingClientRect();
      const groupStyle = getComputedStyle(group);
      const active = group.querySelector('[role=tab][aria-selected=true]');
      const inactive = group.querySelector('[role=tab][aria-selected=false]');
      const activeStyle = getComputedStyle(active);
      const inactiveStyle = getComputedStyle(inactive);
      return {
        pad: groupStyle.padding, gap: groupStyle.gap, radius: groupStyle.borderRadius,
        border: groupStyle.borderTopWidth, rule: groupStyle.backgroundImage,
        height: +box.height.toFixed(1),
        activeHeight: +active.getBoundingClientRect().height.toFixed(1),
        inactiveHeight: +inactive.getBoundingClientRect().height.toFixed(1),
        buttonPad: activeStyle.padding, buttonRadius: activeStyle.borderRadius,
        buttonFont: activeStyle.fontSize,
        activeColor: activeStyle.color, activeWeight: activeStyle.fontWeight,
        activeUnderlineWidth: activeStyle.borderBottomWidth, activeUnderlineColor: activeStyle.borderBottomColor,
        inactiveColor: inactiveStyle.color, inactiveWeight: inactiveStyle.fontWeight,
        inactiveUnderlineWidth: inactiveStyle.borderBottomWidth,
      };
    }"""
    read_badge = """badge => {
      const box = badge.getBoundingClientRect();
      const style = getComputedStyle(badge);
      return {
        height: +box.height.toFixed(1), minWidth: style.minWidth, pad: style.padding,
        radius: style.borderRadius, font: style.fontSize, weight: style.fontWeight,
        background: style.backgroundColor, color: style.color,
      };
    }"""
    underlined_tabs = {}
    page.locator('[data-view=subscriptions]').click()
    page.locator('#accountTabCodex').click()
    expect(page.locator('#accountTabCodex .account-tab-count')).to_be_visible()
    expect(page.locator('#accountTabKimi .account-tab-count')).to_be_hidden()
    underlined_tabs['subscriptions'] = page.locator('#accountShortcuts').evaluate(read_tablist)
    active_sub_badge = page.locator('#accountTabCodex .account-tab-count').evaluate(read_badge)
    page.locator('#accountTabKimi').click()
    inactive_sub_badge = page.locator('#accountTabCodex .account-tab-count').evaluate(read_badge)
    page.locator('#accountTabCodex').click()

    page.locator('[data-view=providers]').click()
    expect(page.locator('#apiProviderTabCount')).to_be_hidden()
    expect(page.locator('#apiQuotaTabCount')).to_be_hidden()
    page.evaluate("""() => {
      setApiTabCount(document.getElementById('apiProviderTabCount'), 2);
      setApiTabCount(document.getElementById('apiQuotaTabCount'), 5);
    }""")
    expect(page.locator('#apiProviderTabCount')).to_be_visible()
    expect(page.locator('#apiQuotaTabCount')).to_be_visible()
    underlined_tabs['providers'] = page.locator('#apiTabs').evaluate(read_tablist)
    active_api_badge = page.locator('#apiProviderTabCount').evaluate(read_badge)
    inactive_api_badge = page.locator('#apiQuotaTabCount').evaluate(read_badge)
    assert active_sub_badge == active_api_badge, (active_sub_badge, active_api_badge)
    assert inactive_sub_badge == inactive_api_badge, (inactive_sub_badge, inactive_api_badge)
    page.evaluate("""() => {
      setApiTabCount(document.getElementById('apiProviderTabCount'), 0);
      setApiTabCount(document.getElementById('apiQuotaTabCount'), 0);
    }""")
    expect(page.locator('#apiProviderTabCount')).to_be_hidden()

    page.locator('[data-view=engines]').click()
    expect(page.locator('#pageTitle')).to_have_text('Engine Settings')
    expect(page.locator('#pageSubtitle')).to_have_text(
        'Install runtimes and configure how each engine behaves.')
    expect(page.locator('.engine-tabs [data-engine]')).to_have_count(6)
    underlined_tabs['engines'] = page.locator('.engine-tabs').evaluate(read_tablist)
    assert underlined_tabs['subscriptions'] == underlined_tabs['providers'] == underlined_tabs['engines'], underlined_tabs
    page.locator('.engine-tabs [data-engine=claude]').focus()
    page.keyboard.press('ArrowRight')
    expect(page.locator('.engine-tabs [data-engine=codex]')).to_be_focused()
    expect(page.locator('.engine-tabs [data-engine=codex]')).to_have_attribute('aria-selected', 'true')
    page.keyboard.press('Home')
    expect(page.locator('.engine-tabs [data-engine=claude]')).to_be_focused()
    expect(page.locator('.engine-tabs [data-engine=claude]')).to_have_attribute('aria-selected', 'true')
    assert page.locator('#enginesPage > .settings-group .settings-group-heading h2').all_text_contents() == [
        'Installation', 'Engine behavior']
    expect(page.locator('#engineTabsHint')).to_be_hidden()
    page.set_viewport_size({'width': 393, 'height': 820})
    expect(page.locator('#engineTabsHint')).to_be_visible()
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    page.set_viewport_size({'width': 1180, 'height': 820})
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
    first_paint = browser.new_page(viewport={"width": 390, "height": 820})
    first_paint.on("pageerror", lambda error: errors.append(str(error)))
    first_paint.add_init_script(bridge + """
      const settingsBridge = window.dshDesktop;
      window.dshDesktop = new Proxy(settingsBridge, { get: (target, name) =>
        name === 'settingsWindow' ? true : target[name] });
    """)
    held_scripts = []
    first_paint.route("**/api-settings.js", lambda route: held_scripts.append(route))
    try:
        first_paint.goto((root / "src/renderer/settings/api-settings.html").as_uri()
                         + "?page=subscriptions&engine=antigravity", wait_until="commit")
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
        expect(first_paint.locator('#accountTabGoogle')).to_be_in_viewport()
        expect(first_paint.locator('#googleAccountPanel #subscriptionModels')).to_be_visible()
        assert first_paint.locator('.scroll-content').evaluate('el => el.scrollTop') == 0
    finally:
        if held_scripts:
            held_scripts.pop().continue_()
        first_paint.close()
    assert not errors, errors
    browser.close()
print("Settings page: model and general groups, quick-switch saves, bilingual responsive layout and mobile access navigation passed")
