"""Unified native settings with real IPC handlers and the real DSH web runtime."""
import json
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
driver = subprocess.Popen(['node', str(repo / 'tests/desktop-ui-driver.cjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
def rpc(method, payload=None):
    driver.stdin.write(json.dumps({'method': method, 'payload': payload}) + '\n'); driver.stdin.flush()
    response = json.loads(driver.stdout.readline())
    if 'error' in response: raise RuntimeError(response['error'])
    return response['result']

bridge = """window.dshDesktop = new Proxy({}, {get: (_, method) => method.startsWith('on') ? () => () => {} : payload => window.testRpc(method, payload)});"""
def assert_single_line_options(select):
    select.click()
    rows = select.evaluate("""select => [...select.options].map(option => {
      const rect = option.getBoundingClientRect(), style = getComputedStyle(option);
      return {text:option.textContent,height:rect.height,left:rect.left,right:rect.right,whiteSpace:style.whiteSpace};
    })""")
    assert all(row['whiteSpace'] == 'nowrap' for row in rows), rows
    assert len({round(row['height']) for row in rows}) == 1, rows
    assert all(row['left'] >= 0 and row['right'] <= select.evaluate('innerWidth') for row in rows), rows
    select.press('Escape')
try:
    rpc('configureTestApi')
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page(viewport={'width':1160,'height':900},reduced_motion='reduce')
        errors = []; page.on('pageerror', lambda error: errors.append(str(error)))
        page.expose_function('testRpc', rpc); page.add_init_script(bridge)
        page.goto((repo/'src/renderer/settings/api-settings.html').as_uri()+'?page=engines&engine=claude'); page.wait_for_load_state('networkidle')
        expect(page.locator('[data-engine=claude]')).to_have_attribute('aria-selected','true')
        scope = page.locator('#engineScopeDescription')
        expect(scope).to_contain_text("overwrites the CLI's global settings")
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        expect(scope).to_contain_text("保存会覆盖 CLI 全局设置")
        page.evaluate("CamelliaI18n.setLanguage('en')")
        expect(scope).to_contain_text("overwrites the CLI's global settings")
        page.locator('[data-field=language]').fill('Chinese')
        page.locator('[data-field="permissions.defaultMode"]').select_option('plan')
        page.locator('#nativeDocuments > summary').click()
        page.locator('#engineDocument').select_option('mcp')
        page.locator('#engineSource').fill('{"fixture":{"command":"fixture-mcp"}}')
        page.locator('#saveEngine').click(); expect(page.locator('#status')).to_contain_text('Global settings saved')
        saved=rpc('engineSettingsGet',{'engine':'claude'})
        assert json.loads(saved['files'][0]['text'])['language']=='Chinese'
        assert json.loads(next(f for f in saved['files'] if f['id']=='mcp')['text'])['fixture']['command']=='fixture-mcp'
        page.locator('#engineSource').fill('{invalid')
        page.locator('#saveEngine').click(); expect(page.locator('#status')).to_have_class('error')
        page.locator('#reloadEngine').click(); expect(page.locator('#saveEngine')).to_be_disabled()
        page.locator('[data-engine=kimi]').click(); expect(page.locator('#engineContext')).to_be_visible()
        page.locator('[data-field="loop_control.max_attempts_per_step"]').fill('8')
        page.locator('#engineContext').fill('196608')
        page.locator('#saveEngine').click(); expect(page.locator('#status')).to_contain_text('Global settings saved')
        assert rpc('engineSettingsGet',{'engine':'kimi'})['desktop']['contextWindow']==196608
        (repo/'dist/engine-settings-qa').mkdir(exist_ok=True)
        for scheme in ['light','dark']:
            page.emulate_media(color_scheme=scheme)
            page.screenshot(path=str(repo/f'dist/engine-settings-qa/kimi-{scheme}.png'),full_page=True)
        # Grok Build must work through the real desktop settings bridge, including direct
        # navigation, persisted defaults and the instruction document.
        assert set(page.locator('.engine-tabs [data-engine]').evaluate_all('els => els.map(el => el.dataset.engine)')) == {row['id'] for row in rpc('runtimeState')['engines']}
        page.goto((repo/'src/renderer/settings/api-settings.html').as_uri()+'?page=engines&engine=grok',wait_until='networkidle')
        expect(page.locator('[data-engine=grok]')).to_have_attribute('aria-selected','true')
        expect(page.locator('#engineScopeTitle')).to_have_text('Grok Build in Camellia')
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        expect(page.locator('#engineScopeTitle')).to_have_text('Camellia 中的 Grok Build')
        expect(page.locator('#engineRouteHint')).to_have_text('在会话中选择 Grok 订阅或共享 API 模型。')
        expect(page.locator('#engineSaveHint')).to_have_text('默认设置对新会话生效，指令从下一条消息起生效。')
        expect(page.locator('#engineAdvancedHint')).to_have_text('编辑 Grok TOML、MCP、插件和权限规则；全局指令适用于所有会话。')
        expect(page.locator('#nativeDocuments > summary')).to_have_text('高级配置 · MCP · 全局指令')
        page.evaluate("CamelliaI18n.setLanguage('en')")
        expect(page.locator('#engineScopeTitle')).to_have_text('Grok Build in Camellia')
        expect(page.locator('#engineCommon input[data-field=contextWindow], #engineCommon input[data-desktop=contextWindow]')).to_have_count(1)
        page.locator('[data-field=permissionMode]').select_option('auto')
        page.locator('[data-field=thinkingBudget]').select_option('high')
        page.locator('[data-field=contextWindow]').fill('131072')
        page.locator('#nativeDocuments > summary').click()
        page.locator('#engineDocument').select_option('instructions')
        page.locator('#engineSource').fill('Follow project conventions.\n保留中文说明。')
        page.locator('#saveEngine').click(); expect(page.locator('#status')).to_contain_text('Grok Build settings saved')
        saved=rpc('engineSettingsGet',{'engine':'grok'})
        assert saved['desktop']['permissionMode']=='auto'
        assert saved['desktop']['thinkingBudget']=='high'
        assert int(saved['desktop']['contextWindow'])==131072
        assert next(file for file in saved['files'] if file['id']=='instructions')['text']=='Follow project conventions.\n保留中文说明。'
        page.reload(wait_until='networkidle')
        expect(page.locator('[data-field=thinkingBudget]')).to_have_value('high')
        expect(page.locator('[data-field=contextWindow]')).to_have_value('131072')
        page.locator('[data-field=thinkingBudget]').select_option('')
        page.locator('#saveEngine').click(); expect(page.locator('#saveEngine')).to_be_disabled()
        assert rpc('engineSettingsGet',{'engine':'grok'})['desktop']['thinkingBudget']==''
        page.locator('[data-field=thinkingBudget]').select_option('high')
        for language in ['en','zh-CN']:
            page.evaluate('language => CamelliaI18n.setLanguage(language)',language)
            for width in [1160,850,700,390,320]:
                page.set_viewport_size({'width':width,'height':900})
                assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),(language,width,'Grok Build overflow')
                save=page.locator('#saveEngine').bounding_box(); rail=page.locator('.engine-save').bounding_box()
                assert abs(save['x']+save['width']-rail['x']-rail['width'])<2,(language,width,'Grok Build save alignment')
                expect(page.locator('[data-engine=grok]')).to_be_visible()
                assert page.locator('.engine-tabs [data-engine]').evaluate_all(
                    'els => new Set(els.map(el => Math.round(el.getBoundingClientRect().top))).size') == 1, (language,width,'engine tabs wrap')
                assert_single_line_options(page.locator('[data-field=thinkingBudget]'))
        level = page.locator('[data-field=thinkingBudget]')
        level.evaluate("select => select.add(new Option('An exceptionally long reasoning level label that must remain on one line', 'fixture'))")
        assert_single_line_options(level)
        level.evaluate('select => select.options[select.options.length - 1].remove()')
        page.locator('[data-field=thinkingBudget]').select_option('')
        page.locator('#saveEngine').click(); expect(page.locator('#saveEngine')).to_be_disabled()
        page.set_viewport_size({'width':1160,'height':900})
        for scheme in ['light','dark']:
            page.emulate_media(color_scheme=scheme)
            page.screenshot(path=str(repo/f'dist/engine-settings-qa/grok-{scheme}.png'),full_page=True)
        page.evaluate("CamelliaI18n.setLanguage('en')")
        # Each tab shows only its own installation controls; Python is shared
        # and belongs to General. All engine cards track runtime state updates.
        expect(page.locator('.runtime-card')).to_have_count(1 + len(rpc('runtimeState')['engines']), timeout=30000)
        expect(page.locator('#runtimeCards')).to_contain_text('Installed')
        for row in rpc('runtimeState')['engines']:
            page.locator(f'[data-engine={row["id"]}]').click()
            expect(page.locator('#runtimeCards .runtime-card:visible')).to_have_count(1)
            expect(page.locator('#runtimeCards .runtime-card:visible [data-runtime-status]')).to_be_visible()
            if row['status'] == 'ready':
                expect(page.locator(f'[data-install={row["id"]}]')).to_have_count(0)
            else:
                expect(page.locator(f'[data-install={row["id"]}]')).to_be_visible()
        expect(page.locator('#pythonCard')).to_be_hidden()
        page.locator('[data-view=general]').click()
        expect(page.locator('#pythonCard')).to_be_visible()
        expect(page.locator('#runtimeCards')).to_be_hidden()
        page.locator('[data-view=engines]').click()
        page.locator('[data-engine=dsh]').click()
        native_url=rpc('dshSettingsUrl')['url']
        native=browser.new_page(viewport={'width':920,'height':680})
        native.add_init_script("window.name='workbench-settings'")
        native.on('pageerror',lambda error:errors.append(str(error)))
        native.goto(native_url); native.wait_for_load_state('domcontentloaded')  # DSH keeps its event connection open; wait for the panel below.
        expect(native.locator('.workbench-native-settings')).to_be_visible(timeout=60000)
        assert native.locator('.workbench-native-settings').evaluate('el => el.parentElement === document.body')
        native.set_viewport_size({'width':560,'height':480})
        expect(native.locator('.workbench-native-nav')).to_be_visible()
        # Native sidebar animations must not clip or hide the embedded surface.
        native.locator('body').evaluate("el => {for (const child of el.children) if (!child.classList.contains('workbench-native-settings') && child.tagName !== 'STYLE') {child.style.opacity='0';child.style.overflow='hidden';child.style.transform='translateX(-100%)';}}")
        expect(native.locator('.workbench-native-settings')).to_be_visible()
        assert native.locator('.workbench-native-settings').evaluate('el => document.elementFromPoint(50,50)?.closest(".workbench-native-settings") === el')
        nav=native.locator('.workbench-native-nav')
        print('DSH native sections:',nav.inner_text())
        expect(nav).to_contain_text('Providers & Keys')
        native.screenshot(path=str(repo/'dist/engine-settings-qa/dsh-native.png'),full_page=True)
        # The desktop composition uses Camellia's language without changing the
        # standalone DSH preference or exposing a second language selector.
        rpc('workbenchSaveSettings', {'language':'zh-CN','theme':'system','autoRefreshBalances':False})
        native.expose_function('testPreferences', lambda: rpc('workbenchSettings'))
        native.add_init_script("""window.nativeLanguageListeners=[];
          window.dshDesktop={settingsEmbedded:true,nativeSettingsReady:()=>{},openSettingsWindow:()=>{},
            workbenchSettings:()=>window.testPreferences(),
            onLanguageChanged:fn=>{nativeLanguageListeners.push(fn);return()=>{};}};""")
        native.reload(wait_until='domcontentloaded')
        expect(native.locator('.workbench-native-nav')).to_contain_text('通用设置', timeout=60000)
        expect(native.locator('.workbench-native-nav')).to_contain_text('供应商与 Key')
        native.evaluate("nativeLanguageListeners.forEach(fn=>fn('en'))")
        expect(native.locator('.workbench-native-nav')).to_contain_text('General')
        expect(native.locator('.workbench-native-content').get_by_text('Language',exact=True)).to_have_count(0)
        native.close()
        assert errors==[],errors
        browser.close()
    print('PASS: Claude/Kimi/Grok Build settings, Grok Build persistence and instructions, responsive action alignment, MCP, validation, runtime status, DSH native settings and unified API navigation')
finally:
    try: rpc('cleanup')
    finally: driver.terminate(); driver.wait(timeout=10)
