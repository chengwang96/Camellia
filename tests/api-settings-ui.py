"""Real desktop IPC + Chromium + loopback model service; no external API calls."""
import json
import re
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright, expect

repo=Path(__file__).resolve().parents[1]
driver=subprocess.Popen(['node',str(repo/'tests/desktop-ui-driver.cjs')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8')
def rpc(method,payload=None):
    driver.stdin.write(json.dumps({'method':method,'payload':payload})+'\n');driver.stdin.flush()
    line=driver.stdout.readline()
    if not line: raise RuntimeError(driver.stderr.read())
    response=json.loads(line)
    if 'error' in response: raise RuntimeError(response['error'])
    return response
bridge=r"""(() => {
  let onRouter=()=>{},onEvent=()=>{},onGoal=()=>{},onInsights=()=>{};
  window.testEmitInsights=data=>onInsights(data);
  window.testEmitRouter=data=>onRouter(data);
  window.testCall=async(method,payload)=>{
    if(method==='workbenchSaveSettings'&&payload?.verboseLogging!==undefined&&window.testVerboseLoggingFailure)
      return {ok:false,error:'Injected detailed logging save failure'};
    const r=await window.testRpc(method,payload);
    for(const e of r.events||[]){if(e.channel==='dsh:api-router-state')onRouter(e.data);if(e.channel==='dsh:conversation-event')onEvent(e.data);if(e.channel==='dsh:conversation-goal')onGoal(e.data);if(e.channel==='dsh:provider-insights')onInsights(e.data);}
    return r.result;
  };
  window.dshDesktop=new Proxy({},{get:(_,m)=>m.startsWith('on')&&!['onApiRouterState','onConversationEvent','onConversationGoal','onProviderInsights'].includes(m)?()=>()=>{}:m==='onApiRouterState'?f=>onRouter=f:m==='onConversationEvent'?f=>onEvent=f:m==='onConversationGoal'?f=>onGoal=f:m==='onProviderInsights'?f=>onInsights=f:['remoteControl','discussion'].includes(m)?(action,payload)=>window.testCall(m,{action,payload}):p=>window.testCall(m,p)});
})();"""
def assert_back_button_spacing(page):
    button=page.locator('#backProviders')
    button.hover()
    spacing=button.evaluate("""button => {
      const bounds = button.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(button);
      const textBounds = text.getBoundingClientRect();
      return {left: textBounds.left - bounds.left, right: bounds.right - textBounds.right,
        fits: button.scrollWidth <= button.clientWidth};
    }""")
    assert spacing['left'] >= 12 and spacing['right'] >= 12 and spacing['fits'], spacing

def wait_state(page, predicate, timeout=10000):
    """Poll inside the page: polling from Python would race the shared IPC pipe."""
    matched = page.evaluate("""async ({ predicate, timeout }) => {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const state = await window.dshDesktop.apiRouterGetState();
            if (eval(predicate)) return true;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
    }""", {'predicate': predicate, 'timeout': timeout})
    assert matched, f'state never matched: {predicate}'

def fill(page, selector, value):
    """Type into a field and leave it, which flushes the change immediately."""
    page.locator(selector).fill(value)
    page.locator(selector).blur()

def open_quota(page):
    tab = page.locator('#apiQuotaTab')
    if tab.get_attribute('aria-selected') != 'true':
        tab.click()
    expect(page.locator('#providersQuotaPanel')).to_be_visible()

def set_usage_more_filters(page, open):
    toggle = page.locator('#usageMoreFilters')
    if (toggle.get_attribute('aria-expanded') == 'true') != open:
        toggle.click()

try:
    port=rpc('freePort')['result']; upstream=rpc('startTestUpstream')['result']
    with sync_playwright() as p:
        browser=p.chromium.launch(headless=True)
        page=browser.new_page(viewport={'width':1040,'height':900})
        errors=[]; page.on('pageerror',lambda e:errors.append(str(e)))
        page.expose_function('testRpc',rpc);page.add_init_script(bridge)
        page.goto((repo/'src/renderer/settings/api-settings.html').as_uri());page.wait_for_load_state('networkidle')
        nav_icons=page.locator('.settings-nav nav button > svg.nav-icon')
        nav_items=page.locator('.settings-nav nav button[data-view]')
        assert [nav_items.nth(i).get_attribute('data-view') for i in range(2)] == ['general', 'shortcuts']
        expect(nav_items.first).to_have_attribute('aria-current', 'page')
        expect(nav_icons).to_have_count(13)
        for icon in nav_icons.all():
            expect(icon).to_have_attribute('aria-hidden','true')
            expect(icon).to_have_attribute('focusable','false')
            expect(icon).to_have_attribute('viewBox','0 0 24 24')
            assert icon.bounding_box()['width']==20 and icon.bounding_box()['height']==20
        page.set_viewport_size({'width':560,'height':900})
        for icon in nav_icons.all():
            bounds=icon.bounding_box()
            button_bounds=icon.locator('..').bounding_box()
            assert abs(bounds['x']+bounds['width']/2-button_bounds['x']-button_bounds['width']/2)<1
        page.set_viewport_size({'width':1040,'height':900})
        page.locator('[data-view=providers]').click()
        expect(page.locator('#providers')).to_contain_text('Add your first provider')
        # Provider cards use their own offline brand marks, while unidentified
        # services keep the text/API fallback.
        brands=page.evaluate("""() => [
          { id:'ollama', logo:'../../../assets/brands/ollama.svg' },
          { id:'deepseek', logo:'../../../assets/brands/deepseek.svg' },
          { id:'mimo', logo:'../../../assets/brands/mimo.svg' },
          { id:'commandcode', logo:'../../../assets/brands/commandcode.svg' },
          { id:'nvidia', logo:'../../../assets/brands/nvidia.svg' },
          { id:'fallback', logo:'../../../assets/brands/does-not-exist.svg' }
        ].map(item => ({ ...item, exists: window.CamelliaProviderBrands.providerBrand({ type: item.id === 'fallback' ? 'custom' : item.id }) || 'API' }))""")
        assert [item['id'] for item in brands] == ['ollama', 'deepseek', 'mimo', 'commandcode', 'nvidia', 'fallback']
        for brand in brands:
            if brand['id'] == 'fallback':
                assert brand['exists'] == 'API'
            else:
                assert (repo/brand['logo'].replace('../../../','')).exists(), brand
        page.evaluate("""async logos => {
          const grid = document.querySelector('#providers');
          grid.innerHTML = logos.map(({ id, logo }) =>
            `<article class="provider"><span class="provider-mark"><span class="provider-brand" data-fallback="API"><img src="${logo}" alt=""></span></span></article>`).join('');
          await Promise.all(logos.map(({ logo }) => new Promise(resolve => {
            const image = document.querySelector(`img[src="${logo}"]`);
            if (image.complete) resolve(); else { image.onload = resolve; image.onerror = resolve; }
          })));
        }""", brands)
        expect(page.locator('#providers img')).to_have_count(5)
        expect(page.locator('#providers .provider-brand')).to_have_count(5)
        expect(page.locator('#providers .provider-mark').last).to_have_text('API')
        page.locator('[data-view=general]').click()
        page.locator('[data-view=channels]').click()
        expect(page.locator('#computerUseNoConfirmation')).to_be_checked()
        page.locator('#computerUseNoConfirmation').uncheck()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).computerUse.requireApproval === true")
        page.locator('#computerUseNoConfirmation').check()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).computerUse.requireApproval === false")
        expect(page.locator('#computerUseDesktopStatus')).to_be_visible()
        expect(page.locator('#computerUseRuntimeStatus')).to_be_visible()
        expect(page.locator('#computerUseRescan')).to_be_visible()
        page.evaluate("renderComputerUseRuntime({desktop:'C:/Cua/cua-driver.exe',web:'C:/mcp/chrome-devtools-mcp.cmd',desktopVersion:'0.73.7',webVersion:'1.16.0'})")
        expect(page.locator('#computerUseInstallCua')).to_be_hidden()
        expect(page.locator('#computerUseInstallWeb')).to_be_hidden()
        page.evaluate("renderComputerUseRuntime({})")
        expect(page.locator('#computerUseInstallCua')).to_be_visible()
        expect(page.locator('#computerUseInstallWeb')).to_be_visible()
        page.evaluate("renderComputerUseRuntime(currentPreferences?.computerUse?.runtime || {})")
        expect(page.locator('#computerUseAdvanced')).not_to_have_attribute('open', '')
        page.locator('#computerUseAdvanced > summary').click()
        expect(page.locator('#computerUseCuaDriver')).to_have_attribute('placeholder', 'Automatic')
        expect(page.locator('#computerUseChromeMcp')).to_have_attribute('placeholder', 'Automatic')
        for row in page.locator('.computer-use-path-row').all():
            heading = row.locator('h2').bounding_box()
            field = row.locator('input').bounding_box()
            assert heading['width'] > 240 and heading['height'] < 32, heading
            assert field['width'] > 240, field
        expect(page.locator('#computerUseLoginUrl')).to_be_visible()
        expect(page.locator('#computerUseLoginOpen')).to_be_visible()
        expect(page.locator('#computerUseProfileClear')).to_be_visible()
        enabled_before = page.locator('#computerUseEnabled').is_checked()
        page.evaluate("document.getElementById('computerUseEnabled').checked = true")
        page.evaluate("renderComputerUseRuntime({web:'C:/mcp/chrome-devtools-mcp.cmd',desktop:'C:/Cua/cua-driver.exe',profile:{busy:false,loginOpen:false,exists:false}})")
        expect(page.locator('#computerUseLoginOpen')).to_be_enabled()
        expect(page.locator('#computerUseProfileClear')).to_be_disabled()
        expect(page.locator('#computerUseProfileStatus')).to_contain_text('No saved website login state')
        page.locator('#computerUseLoginUrl').fill('not-a-url')
        page.locator('#computerUseLoginOpen').click()
        expect(page.locator('#status')).to_contain_text('http(s) website address')
        page.evaluate("renderComputerUseRuntime({web:'C:/mcp/chrome-devtools-mcp.cmd',desktop:'C:/Cua/cua-driver.exe',profile:{busy:false,loginOpen:false,exists:true,cookies:0,sessionCookies:0}})")
        expect(page.locator('#computerUseProfileStatus')).to_contain_text('No saved website login state')
        page.evaluate("renderComputerUseRuntime({web:'C:/mcp/chrome-devtools-mcp.cmd',desktop:'C:/Cua/cua-driver.exe',profile:{busy:false,loginOpen:false,exists:true,cookies:6,sessionCookies:1,hasLoginState:false}})")
        expect(page.locator('#computerUseProfileStatus')).to_contain_text('No saved website login state')
        expect(page.locator('#computerUseProfileClear')).to_be_enabled()
        page.evaluate("renderComputerUseRuntime({web:'C:/mcp/chrome-devtools-mcp.cmd',desktop:'C:/Cua/cua-driver.exe',profile:{busy:false,loginOpen:false,exists:true,cookies:1,sessionCookies:1}})")
        expect(page.locator('#computerUseProfileClear')).to_be_enabled()
        expect(page.locator('#computerUseProfileStatus')).to_contain_text('Saved website logins are available')
        page.evaluate("renderComputerUseRuntime({web:'C:/mcp/chrome-devtools-mcp.cmd',desktop:'C:/Cua/cua-driver.exe',profile:{busy:true,loginOpen:true,exists:true}})")
        expect(page.locator('#computerUseLoginOpen')).to_be_disabled()
        expect(page.locator('#computerUseProfileClear')).to_be_disabled()
        expect(page.locator('#computerUseProfileStatus')).to_contain_text('The login window is open')
        page.evaluate("renderComputerUseRuntime({web:'C:/mcp/chrome-devtools-mcp.cmd',desktop:'C:/Cua/cua-driver.exe',profile:{busy:true,loginOpen:false,exists:true}})")
        expect(page.locator('#computerUseLoginOpen')).to_be_disabled()
        expect(page.locator('#computerUseProfileStatus')).to_contain_text('A web task is using')
        page.evaluate(f"document.getElementById('computerUseEnabled').checked = {str(enabled_before).lower()}")
        page.evaluate("renderComputerUseRuntime(currentPreferences?.computerUse?.runtime || {})")
        page.locator('[data-view=general]').click()
        expect(page.locator('#portableSkills')).to_be_checked()
        expect(page.locator('#skillList')).to_have_count(0)
        page.locator('#portableSkills').uncheck()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).portableSkills === false")
        assert rpc('workbenchSettings')['result']['portableSkills'] is False
        page.locator('#portableSkills').check()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).portableSkills === true")
        assert rpc('workbenchSettings')['result']['portableSkills'] is True
        page.locator('[data-view=providers]').click()
        expect(page.locator('.router-options summary')).to_have_count(0)
        expect(page.locator('#enabled')).to_be_visible()
        expect(page.locator('#port')).to_be_visible()
        page.locator('#port').fill(str(port))
        page.locator('#addProvider').click()
        page.locator('#preset').select_option('ollama');page.locator('#confirmAdd').click()
        assert_back_button_spacing(page)
        page.locator('#connectionAdvanced > summary').click()
        fill(page,'#pUrl',upstream+'/ollama/v1')
        fill(page,'[data-field=key]','test-exhausted-account')
        wait_state(page, "(state.providers || []).length === 1")
        expect(page.get_by_role('textbox',name='API Key 1',exact=True)).to_have_value('')
        # The overview heading and its actions belong to the provider list, so
        # adding the next provider goes through "back to all providers" first.
        page.locator('#backProviders').click()
        page.locator('#addProvider').click();page.locator('#preset').select_option('commandcode');page.locator('#confirmAdd').click()
        page.locator('#connectionAdvanced > summary').click()
        expect(page.locator('#pUrl')).to_have_value('https://api.commandcode.ai/provider/v1')
        fill(page,'#pUrl',upstream+'/command/v1')
        fill(page,'[data-field=key]','test-command-account')
        expect(page.locator('#pPriority')).to_have_value('0')
        expect(page.locator('#pPriority option')).to_have_text(['Low', 'Default', 'High'])
        page.locator('#pPriority').select_option('1')
        wait_state(page, "(state.providers || []).length === 2")
        state=rpc('apiRouterGetState')['result'];assert len(state['providers'])==2
        assert state['providers'][1]['priority']==1
        assert 'test-command-account' not in json.dumps(state)
        result=rpc('routerRequest','kimi-k3')['result'];assert result['status']==200
        page.reload(wait_until='networkidle')
        expect(page.locator('#live')).to_contain_text(f'http://127.0.0.1:{port}')
        expect(page.locator('#live')).not_to_contain_text('→')
        expect(page.locator('.api-route-recent')).to_have_count(0)
        page.locator('[data-view=providers]').click()
        expect(page.locator('#providers article.provider > .provider-quota')).to_have_count(2)
        expect(page.locator('#providers')).not_to_contain_text('Successful requests')
        expect(page.locator('#providers')).not_to_contain_text('Last request')
        page.locator('#providers article.provider',has_text='Command Code GOAT').locator('button[data-select]').first.click()
        expect(page.locator('#keyRows')).to_contain_text('1 successful')
        # Reported quota is shown per key, and an exhausted window is called out
        # on the badge because it is what removes the key from rotation.
        router_state=rpc('apiRouterGetState')['result']
        key_id=next(p for p in router_state['providers'] if p['type']=='commandcode')['keys'][0]['id']
        emit="""({state, quota}) => window.testEmitRouter({...state, quota})"""
        page.evaluate(emit,{'state':router_state,'quota':{key_id:{'exhausted':False,'windows':[
            {'id':'session','label':'Current session','usedPercent':0.1},
            {'id':'weekly','label':'Weekly','usedPercent':22.2},
            {'id':'monthly','label':'Monthly','usedPercent':None,'remainingValue':34.96,'unit':'credits'}],'checkedAt':1700000000000,'error':None}}})
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Quota: Current session 0.1% · Weekly 22.2%')
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Monthly 34.96 Credits')
        page.evaluate(emit,{'state':router_state,'quota':{key_id:{'exhausted':True,'windows':[
            {'id':'weekly','label':'Weekly','usedPercent':100}],'checkedAt':1700000000000,'error':None}}})
        expect(page.locator(f'[data-badge="{key_id}"]')).to_have_text(re.compile('Quota exhausted|额度已用尽'))
        page.evaluate(emit,{'state':router_state,'quota':{key_id:{'exhausted':True,'windows':[
            {'id':'weekly','label':'Weekly','usedPercent':100}],'error':'HTTP 429'}}})
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Weekly 100%')
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Quota check failed: HTTP 429')
        page.evaluate(emit,{'state':dict(router_state,quotaCheck={'enabled':False}),'quota':{key_id:{'exhausted':True,'windows':[]}}})
        expect(page.locator(f'[data-badge="{key_id}"]')).not_to_have_text('Quota exhausted')
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Automatic quota checks disabled')
        page.evaluate(emit,{'state':router_state,'quota':{key_id:{'exhausted':False,'stale':True,'windows':[]}}})
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Quota reading expired')
        page.evaluate(emit,{'state':router_state,'quota':{key_id:{'exhausted':True,'balanceExhausted':True,'balances':[{'currency':'CNY','value':0}]}}})
        expect(page.locator(f'[data-badge="{key_id}"]')).to_have_text('Balance exhausted')
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text('Balance: CNY 0')
        page.evaluate(emit,{'state':router_state,'quota':{key_id:{'exhausted':False,'windows':[],'checkedAt':None,'error':'HTTP 429'}}})
        expect(page.locator(f'[data-note="{key_id}"]')).to_contain_text(re.compile('Quota check failed|额度查询失败'))
        page.evaluate("state => window.testEmitRouter(state)",router_state)
        # Priority is the user-facing routing control; there is no separate
        # provider ordering mode to maintain or explain.
        page.locator('#backProviders').click()
        for width in [360, 390, 600, 760, 872, 900, 960, 1040, 1160, 1440, 1840]:
            page.set_viewport_size({'width':width,'height':900})
            layout=page.locator('#providers').evaluate('''grid => ({
                fits: grid.scrollWidth <= grid.clientWidth,
                heading: grid.querySelector('.provider-list-head').getBoundingClientRect().height > 0,
                rows: [...grid.querySelectorAll('article.provider')].map(row => {
                    const status = row.querySelector('.provider-health').getBoundingClientRect();
                    const manage = row.querySelector('.provider-manage').getBoundingClientRect();
                    return {columns: getComputedStyle(row).gridTemplateColumns.split(' ').length,
                        fits: row.scrollWidth <= row.clientWidth,
                        statusVisible: status.width > 0 && status.height > 0,
                        manageHeight: manage.height};
                })
            })''')
            assert layout['fits'], (width, layout)
            assert all(row['fits'] and row['statusVisible'] and row['columns'] == (4 if layout['heading'] else 2)
                       and row['manageHeight'] >= (30 if layout['heading'] else 44) for row in layout['rows']), (width, layout)
            if width in [360, 1040]:
                assert layout['heading'] == (width == 1040), (width, layout)
        page.set_viewport_size({'width':1040,'height':900})
        expect(page.locator('#apiKeyHealth')).to_be_visible()
        expect(page.locator('#apiKeyHealth')).to_have_text(re.compile(r'All 2 keys available|全部 2 个 Key 可用'))
        expect(page.locator('.api-rail-stats')).to_have_count(0)
        page.screenshot(path=str(repo/'dist/ui-preview/api-provider-priority.png'))
        rail_box=page.locator('#apiStatusRail').bounding_box()
        assert rail_box['height'] < 64, rail_box
        page.set_viewport_size({'width':390,'height':844})
        assert page.locator('#apiStatusRail').evaluate('rail => rail.scrollWidth <= rail.clientWidth')
        expect(page.locator('#apiKeyHealth')).to_be_visible()
        page.screenshot(path=str(repo/'dist/ui-preview/api-provider-priority-mobile.png'))
        page.set_viewport_size({'width':1040,'height':900})
        expect(page.locator('.provider-grip')).to_have_count(0)
        expect(page.locator('.provider-order-actions')).to_have_count(0)
        command_card=page.locator('#providers article.provider',has_text='Command Code GOAT')
        priority_select=command_card.locator('.provider-priority-control select')
        expect(priority_select).to_have_value('1')
        priority_select.select_option('-1')
        wait_state(page, "state.providers.find(p => p.type === 'commandcode').priority === -1")
        assert next(p for p in rpc('apiRouterGetState')['result']['providers'] if p['type']=='commandcode')['priority']==-1
        command_card.locator('.provider-priority-control select').select_option('0')
        wait_state(page, "state.providers.find(p => p.type === 'commandcode').priority === 0")
        command_card.locator('.provider-priority-control select').select_option('1')
        wait_state(page, "state.providers.find(p => p.type === 'commandcode').priority === 1")
        command_card.locator('button[data-select]').first.click()
        expect(page.locator('#pPriority')).to_have_value('1')
        expect(page.locator('#keyRows')).to_contain_text('1 successful')
        page.locator('#connectionAdvanced > summary').click()
        fill(page,'#pUrl','http://remote.invalid/v1')
        expect(page.locator('#status')).to_contain_text('HTTPS')
        assert next(p for p in rpc('apiRouterGetState')['result']['providers'] if p['type']=='commandcode')['baseUrl']==upstream+'/command/v1'
        fill(page,'#pUrl',upstream+'/command/v1')
        wait_state(page, "state.providers.find(p => p.type === 'commandcode').baseUrl.endsWith('/command/v1')")
        # DeepSeek preset is available without inventing equivalence for aliases.
        page.locator('#backProviders').click()
        page.locator('#addProvider').click();page.locator('#preset').select_option('deepseek');page.locator('#confirmAdd').click()
        expect(page.locator('#pAUrl')).to_have_value('https://api.deepseek.com/anthropic/v1')
        expect(page.locator('#modelRows tr')).to_have_count(0)
        page.locator('#deleteProvider').click()
        wait_state(page, "!state.providers.some(p => p.type === 'deepseek')")
        # New models appear in Claude; workspace behavior is checked separately.
        claude=browser.new_page(viewport={'width':1320,'height':900});claude.expose_function('testRpc',rpc);claude.add_init_script(bridge)
        claude.on('pageerror',lambda e:errors.append(str(e)))
        claude.goto((repo/'src/renderer/chat/workbench.html').as_uri());claude.wait_for_load_state('networkidle')
        assert 'kimi-k3' in claude.evaluate('MODELS.map(m=>m.id)')
        assert 'kimi-k2.6' in claude.evaluate('MODELS.map(m=>m.id)')
        assert claude.evaluate('currentModel')==''
        # Legacy :cloud IDs and the router's canonical ID represent one model.
        legacy_model = 'deepseek-v4.1-flash:cloud'
        canonical_model = 'deepseek-v4.1-flash'
        rpc('conversationCommand', {'engine': 'claude', 'action': 'save-settings', 'payload': {'model': legacy_model}})
        claude.reload(); claude.wait_for_load_state('networkidle')

        def check_model_menu(label, count):
            claude.locator('#modelPill').click()
            claude.locator('.dsh-pop .pop-row').first.click()
            expect(claude.locator('.pop-opt')).to_have_count(count)
            expect(claude.locator('.pop-opt').filter(has_text=canonical_model)).to_have_count(1)
            expect(claude.locator('.pop-opt.current')).to_have_text(label)
            claude.locator('#modelPill').click()

        configured = rpc('apiRouterGetState')['result']
        check_model_menu(canonical_model, len(configured['models']))
        assert rpc('conversationCommand', {'engine': 'claude', 'action': 'get-settings'})['result']['model'] == canonical_model
        # Repeated router updates keep one checked entry and never change model.
        for _ in range(2):
            claude.evaluate("state => window.testCall('apiRouterSaveConfig', state)", configured)
            check_model_menu(canonical_model, len(configured['models']))
        (repo/'dist/ui-preview').mkdir(parents=True, exist_ok=True)
        claude.locator('#modelPill').click()
        claude.locator('.dsh-pop .pop-row').first.click()
        claude.screenshot(path=str(repo/'dist/ui-preview/claude-models-deduplicated.png'))
        claude.locator('#modelPill').click()
        # Removing/restoring routes preserves the selected model exactly once.
        removed = json.loads(json.dumps(configured))
        for provider in removed['providers']:
            provider['models'] = [m for m in provider['models'] if m['id'] != canonical_model]
        claude.evaluate("state => window.testCall('apiRouterSaveConfig', state)", removed)
        check_model_menu(canonical_model + ' (no route configured)', len(configured['models']))
        claude.evaluate("state => window.testCall('apiRouterSaveConfig', state)", configured)
        check_model_menu(canonical_model, len(configured['models']))
        claude.locator('#modelPill').click()
        claude.locator('.dsh-pop .pop-row').first.click()
        claude.locator('.pop-opt').filter(has_text='deepseek-v4-pro').click()
        expect(claude.locator('#statusLine')).to_contain_text('Model changed: deepseek-v4-pro')
        assert rpc('conversationCommand', {'engine': 'claude', 'action': 'get-settings'})['result']['model'] == 'deepseek-v4-pro'
        claude.reload(); claude.wait_for_load_state('networkidle')
        check_model_menu('deepseek-v4-pro', len(configured['models']))
        page.reload(wait_until='networkidle')
        # Bulk import, model discovery and verification exercise real IPC against
        # the loopback provider, including masked saves and usage attribution.
        page.locator('[data-view=providers]').click()
        # Multi-key quota summaries add up each key's remaining quota. A spent
        # key must not hide capacity in the rest of the pool, and the meter's
        # full scale is 100% per configured key.
        pool_state=rpc('apiRouterGetState')['result']
        pool=next(provider for provider in pool_state['providers'] if provider['type']=='commandcode')
        page.locator('#providers article.provider',has_text='Command Code GOAT').locator('button[data-select]').first.click()
        page.locator('#showImport').click()
        page.locator('#bulkKeys').fill('test-command-account\ntest-command-extra\ntest-command-extra')
        page.locator('#importKeys').click()
        page.locator('#bulkKeys').blur()
        wait_state(page, "state.providers.find(p => p.type === 'commandcode').keys.length === 2")
        pooled=next(provider for provider in rpc('apiRouterGetState')['result']['providers'] if provider['type']=='commandcode')
        page.locator('#backProviders').click()
        pool_row=page.locator('#providers article.provider',has_text='Command Code GOAT')
        page.evaluate('''({providerId, keys}) => window.testEmitInsights({ok:true, providers:{
          [providerId]: {supported:true, label:'Command Code Credits', source:'client'}}, keys:{
          [keys[0]]: {status:'ok', latest:{windows:[], balances:[{id:'CNY', label:'Available balance', value:800.84, currency:'CNY'}]}},
          [keys[1]]: {status:'ok', latest:{windows:[], balances:[{id:'CNY', label:'Available balance', value:800.84, currency:'CNY'}]}}
        }})''', {'providerId':pooled['id'], 'keys':[key['id'] for key in pooled['keys']]})
        # Cash balances are pooled per currency; equal amounts on separate keys
        # must both contribute instead of being deduplicated.
        expect(pool_row.locator('.provider-quota strong')).to_have_text('¥1,601.68')
        expect(pool_row.locator('.provider-quota small')).to_have_text('Total balance')
        page.evaluate('''({providerId, keys}) => window.testEmitInsights({ok:true, providers:{
          [providerId]: {supported:true, label:'Command Code Credits', source:'client'}}, keys:{
          [keys[0]]: {status:'ok', latest:{windows:[{id:'weekly', label:'Weekly', usedPercent:25}], balances:[]}},
          [keys[1]]: {status:'ok', latest:{windows:[{id:'weekly', label:'Weekly', usedPercent:55}], balances:[]}}
        }})''', {'providerId':pooled['id'], 'keys':[key['id'] for key in pooled['keys']]})
        expect(pool_row.locator('.provider-quota strong')).to_have_text('120% / 200% remaining')
        expect(pool_row.locator('.provider-quota small')).to_have_text('Total remaining')
        expect(pool_row.locator('.api-mini-meter')).to_have_count(0)
        page.locator('[data-view=general]').click();page.locator('#language').select_option('zh-CN')
        page.locator('[data-view=providers]').click()
        expect(pool_row.locator('.provider-quota strong')).to_have_text('120% / 200%')
        expect(pool_row.locator('.provider-quota small')).to_have_text('总余量')
        page.locator('[data-view=general]').click();page.locator('#language').select_option('en')
        page.locator('[data-view=providers]').click()
        pool_row.locator('button[data-select]').first.click()
        expect(page.locator('.key-card')).to_have_count(2)
        fill(page,'[data-key="1"][data-field=name]','Backup account')
        page.locator('#discoverModels').click()
        expect(page.locator('#catalogList input')).to_have_count(2)
        page.locator('#modelSearch').fill('model-test')
        page.locator('#catalogList input').check();page.locator('#applyModels').click()
        wait_state(page, "state.providers.find(p => p.type === 'commandcode').models.some(m => m.id === 'model-test')")
        page.locator('#verifyModel').select_option('model-test')
        page.locator('[data-verify]').nth(1).click();expect(page.locator('#status')).to_contain_text('Validation succeeded for model-test')
        # The verify button next to the model picker validates with the first usable key.
        page.locator('#verifyNow').click();expect(page.locator('#status')).to_contain_text('Validation succeeded for model-test')
        expect(page.locator('.key-card').nth(1)).to_contain_text('Model verified')
        state=rpc('apiRouterGetState')['result'];extra=next(p for p in state['providers'] if p['type']=='commandcode')['keys'][1]['id']
        assert state['usage'][extra]['requests']==0, 'Connection checks are not business usage'
        # A failed validation is separate from the business-request failure
        # counter, and both the status line and its HTTP detail follow the UI
        # language without waiting for another router or insights update.
        page.evaluate('''key => window.testEmitInsights({ok: true, providers: {}, keys: {
          [key]: { verification: { ok: false, model: 'deepseek-flash-opencode',
            at: '2026-12-09T02:08:00.000Z',
            error: 'HTTP 400 · The provider cannot complete this query right now' } }
        }})''', extra)
        expect(page.locator('.key-card').nth(1)).to_contain_text('Last validated deepseek-flash-opencode')
        expect(page.locator('.key-card').nth(1)).to_contain_text('HTTP 400 · The provider cannot complete this query right now')
        page.locator('[data-view=general]').click();page.locator('#language').select_option('zh-CN')
        page.locator('[data-view=providers]').click()
        expect(page.locator('.key-card').nth(1)).to_contain_text('上次验证：deepseek-flash-opencode')
        expect(page.locator('.key-card').nth(1)).to_contain_text('HTTP 400 · 供应商暂时无法完成此请求')
        page.locator('[data-view=general]').click();page.locator('#language').select_option('en')
        page.locator('[data-view=providers]').click()
        assert rpc('routerRequest','model-test')['result']['status']==200
        page.reload(wait_until='networkidle')
        page.locator('[data-view=usage]').click()
        expect(page.locator('#usageSummary .usage-summary-total')).to_have_count(1)
        expect(page.locator('#usageSummary .usage-source-item')).to_have_count(2)
        expect(page.locator('#usageSourceLegend button')).to_have_count(0)
        page.locator('#usageSourceLegend .usage-source-item').first.click()
        expect(page.locator('[data-usage-source="all"]')).to_have_attribute('aria-pressed', 'true')
        bar_segment = page.locator('#usageSourceBar [data-usage-source-item]').first
        expect(bar_segment).to_have_count(1)
        bar_source = bar_segment.get_attribute('data-usage-source-item')
        bar_segment.click()
        expect(page.locator(f'[data-usage-source="{bar_source}"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#usageSourceBar [data-usage-source-item]')).to_have_count(1)
        expect(page.locator(f'#usageSourceBar [data-usage-source-item="{bar_source}"]')).to_have_attribute('aria-pressed', 'true')
        page.locator(f'#usageSourceBar [data-usage-source-item="{bar_source}"]').click()
        expect(page.locator('[data-usage-source="all"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#usageSourceBar [data-usage-source-item]')).to_have_count(1)
        expect(page.locator('#usageTokenDetail')).to_contain_text('Input')
        expect(page.locator('#usageTrendTitle')).to_have_text('Token trend')
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)
        usage_text = page.locator('#usagePage').inner_text().lower()
        assert 'successful requests' not in usage_text and 'failed / canceled' not in usage_text
        page.locator('#usageRange').select_option('all')
        expect(page.locator('#usageTrendTitle')).to_have_text('Cumulative mix')
        expect(page.locator('#usageChart .usage-mix')).to_have_count(1)
        page.locator('#usageRange').select_option('30')
        page.locator('[data-usage-source="api"]').click()
        expect(page.locator('[data-usage-source="api"]')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator('#usageScope')).to_contain_text('API usage')
        page.locator('[data-usage-source="all"]').click()
        expected_total=page.evaluate("""() => new Intl.NumberFormat(window.CamelliaI18n.locale,
            {maximumFractionDigits: 1, notation: 'compact'}).format(
            usageData.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0))""")
        expect(page.locator('#usageTotalTokens')).to_have_text(expected_total)
        summary_metrics=page.evaluate("""() => {
          const total = document.querySelector('.usage-summary-total').getBoundingClientRect();
          const cost = document.querySelector('.usage-summary-cost').getBoundingClientRect();
          return {
            sameWidth: Math.abs(total.width - cost.width) <= 1,
            totalSize: getComputedStyle(document.querySelector('#usageTotalTokens')).fontSize,
            costSize: getComputedStyle(document.querySelector('#subscriptionCost')).fontSize,
          };
        }""")
        assert summary_metrics['sameWidth'] and summary_metrics['totalSize'] == summary_metrics['costSize'], summary_metrics
        page.locator('#usageSummary').scroll_into_view_if_needed()
        page.screenshot(path=str(repo/'dist/ui-preview/settings-usage-summary.png'))
        page.locator('#usageModel').select_option('model-test')
        expect(page.locator('#usageRows tr[data-usage-row]')).to_have_count(1)
        expect(page.locator('#usageRows')).to_contain_text('model-test')
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)
        page.locator('#usageSearch').fill('no-such-model')
        expect(page.locator('#usageTableEmpty')).to_be_visible()
        expect(page.locator('#usageTableEmpty')).to_contain_text('No matching usage')
        page.locator('#usageSearch').fill('')
        set_usage_more_filters(page, True)
        page.locator('#usageKey').select_option(extra)
        expect(page.locator('#usageRows')).to_contain_text('No usage in this period')
        expect(page.locator('#usageTableEmpty')).to_be_visible()
        expect(page.locator('#usageChart .usage-empty')).to_have_count(1)
        page.locator('#usageKey').select_option('');page.locator('#usageModel').select_option('')
        set_usage_more_filters(page, False)
        with page.expect_download() as download:
            page.locator('#exportUsage').click()
        assert download.value.suggested_filename.endswith('.csv')
        page.screenshot(path=str(repo/'dist/ui-preview/settings-usage.png'))
        # Account responses are fixtures: no real provider credentials or calls.
        state=rpc('apiRouterGetState')['result']
        command=next(provider for provider in state['providers'] if provider['type']=='commandcode')
        ollama=next(provider for provider in state['providers'] if provider['type']=='ollama')
        key=next(provider_key['id'] for provider_key in command['keys']
                 if state['usage'].get(provider_key['id'],{}).get('byModel',{}).get('model-test'))
        balances=[{'id':'credits','label':'Remaining credits','value':125.5,'currency':'credits','parts':[]}]
        windows=[{'id':'monthly','label':'Monthly','usedPercent':28,'resetsAt':None},
                 {'id':'session','label':'Current session','usedPercent':10,'resetsAt':None},
                 {'id':'weekly','label':'Weekly','usedPercent':45,'resetsAt':None}]
        snapshot={'ok':True,'providers':{
            command['id']:{'supported':True,'label':'Command Code Credits','source':'client'},
            ollama['id']:{'supported':True,'label':'Ollama Cloud quota','source':'observed'}},'keys':{}}
        from datetime import datetime, timedelta, timezone
        now=datetime.now(timezone.utc)
        for provider in [command,ollama]:
            for k in provider['keys']:
                cash=balances if provider==command else []
                quota=windows if provider==ollama else []
                snapshot['keys'][k['id']]={'status':'ok','latest':{'at':now.isoformat(),'balances':cash,'windows':quota,'modelUsage':[]},'history':[
                    {'at':(now-timedelta(hours=2)).isoformat(),'balances':[dict(b,value=132) for b in cash],'windows':[dict(w,usedPercent=14) for w in quota]},
                    {'at':now.isoformat(),'balances':cash,'windows':quota}]}
        page.evaluate('s=>window.testEmitInsights(s)',snapshot)
        page.locator('[data-view=usage]').click()
        page.locator('[data-view=providers]').click()
        expect(page.locator('#editor')).to_be_hidden()
        expect(page.locator('#providersHeading')).to_be_visible()
        page.locator('#providers article.provider').first.locator('button[data-select]').first.click()
        # The overview heading, its action and the balances all describe
        # the whole key pool: they step aside while one provider's settings are
        # open and come back on the list, with balances at the bottom of the page.
        expect(page.locator('#editor')).to_be_visible()
        expect(page.locator('#providersHeading')).to_be_hidden()
        expect(page.locator('#balancesSection')).to_be_hidden()
        page.locator('#backProviders').click()
        expect(page.locator('#providersHeading')).to_be_visible()
        expect(page.locator('#exportConfig, #importConfig')).to_have_count(0)
        expect(page.locator('#providersHeading #addProvider')).to_be_visible()
        page.locator('#providers article.provider').first.locator('button[data-select]').first.click()
        expect(page.locator('#providersHeading')).to_be_hidden()
        expect(page.locator('#balancesSection')).to_be_hidden()
        page.locator('#backProviders').click()
        expect(page.locator('#providersHeading')).to_be_visible()
        open_quota(page)
        expect(page.locator('#balancesSection')).to_be_visible()
        page.locator('#balanceSearch').fill('Backup account')
        expect(page.locator('.balance-card')).to_have_count(1)
        page.locator('#balanceSearch').fill('')
        for width in [600, 760, 960, 1040, 1160, 1440, 1840]:
            page.set_viewport_size({'width':width,'height':1200})
            layout=page.locator('#balanceCards').evaluate('''list => ({
                fits: list.scrollWidth <= list.clientWidth,
                widths: [...list.children].map(card => card.getBoundingClientRect().width),
                heights: [...list.children].map(card => card.getBoundingClientRect().height)
            })''')
            assert layout['fits'], (width, layout)
            assert all(card_width <= 1240 for card_width in layout['widths']), (width, layout)
            assert all(height < 320 for height in layout['heights']), (width, layout)
        page.locator('[data-balance="'+key+'"]').click()
        expect(page.locator('#balanceDetail')).to_have_count(0)
        expect(page.locator('.balance-card.selected')).to_contain_text('125.5 Credits')
        # A provider can report one balance per wallet in unstable order. A zero
        # USD wallet must not replace the funded CNY wallet in the card.
        multi=json.loads(json.dumps(snapshot))
        multi['keys'][key]['latest']['balances']=[
            {'id':'USD','label':'Available balance','value':0,'currency':'USD','parts':[]},
            {'id':'CNY','label':'Available balance','value':1141.25,'currency':'CNY','parts':[]}]
        page.evaluate('s=>window.testEmitInsights(s)',multi)
        expect(page.locator('.balance-card.selected .balance-value strong')).to_have_text('¥1,141.25')
        page.locator('[data-view=usage]').click()
        set_usage_more_filters(page, True)
        page.locator('#usageProvider').select_option(command['id'])
        page.locator('#usageKey').select_option(key)
        expect(page.locator('#usagePage [data-chart-kind=quota]')).to_have_count(0)
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)
        page.locator('[data-usage-metric="calls"]').click()
        expect(page.locator('#usageTrendTitle')).to_have_text('Call trend')
        page.locator('#usageModel').select_option('model-test')
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)
        page.locator('#usageModel').select_option('')
        set_usage_more_filters(page, False)
        page.set_viewport_size({'width':1280,'height':1200})
        page.mouse.move(0,0)
        page.screenshot(path=str(repo/'dist/ui-preview/settings-balances.png'))
        # A Command Code balance must not hide its rolling windows. Monthly
        # credits have an absolute remaining amount, with no invented percent.
        page.locator('[data-view=providers]').click()
        open_quota(page)
        command_snapshot=json.loads(json.dumps(snapshot))
        command_reading=command_snapshot['keys'][key]
        command_reading.update(status='ok',error=None)
        command_reading['latest']['balances']=[{'id':'credits','label':'Remaining credits','value':34.96,'currency':'credits','parts':[]}]
        command_reading['latest']['windows']=[
            {'id':'fiveHour','label':'5-hour','usedPercent':0,'resetsAt':None},
            {'id':'weekly','label':'Weekly','usedPercent':0,'resetsAt':None},
            {'id':'monthly','label':'Monthly','usedPercent':None,'remainingValue':34.96,'unit':'credits','resetsAt':'2026-11-07T06:11:15.000Z'}]
        command_reading['history'].append({'at':now.isoformat(),'balances':command_reading['latest']['balances'],'windows':command_reading['latest']['windows']})
        page.evaluate('s=>window.testEmitInsights(s)',command_snapshot)
        card=page.locator('.balance-card.selected')
        expect(card).to_contain_text('34.96 Credits')
        expect(card.locator('.quota-row')).to_have_count(3)
        expect(card.locator('.quota-row').nth(0)).to_contain_text('5-hour')
        expect(card.locator('.quota-row').nth(0)).to_contain_text('100% remaining')
        expect(card.locator('.quota-row').nth(1)).to_contain_text('Weekly')
        expect(card.locator('.quota-row').nth(1)).to_contain_text('100% remaining')
        expect(card.locator('.quota-row').nth(2)).to_contain_text('Monthly')
        expect(card.locator('.quota-row').nth(2)).to_contain_text('34.96 Credits')
        assert '%' not in card.locator('.quota-row').nth(2).inner_text()
        expect(card.locator('.quota-row .meter')).to_have_count(2)
        expect(card).to_be_visible()
        page.evaluate('() => document.querySelector(".balance-card.selected").scrollIntoView({block:"center"})')
        page.screenshot(path=str(repo/'dist/ui-preview/settings-commandcode-quotas.png'))
        page.locator('[data-view=general]').click();page.locator('#language').select_option('zh-CN')
        page.locator('[data-view=providers]').click()
        open_quota(page)
        expect(card.locator('.quota-row').nth(0)).to_contain_text('5 小时')
        expect(card.locator('.quota-row').nth(1)).to_contain_text('每周')
        expect(card.locator('.quota-row').nth(2)).to_contain_text('每月')
        for width in [550, 760, 960, 1280]:
            page.set_viewport_size({'width':width,'height':1000})
            assert card.evaluate('card => card.scrollWidth <= card.clientWidth')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.set_viewport_size({'width':760,'height':1000});page.emulate_media(color_scheme='dark')
        expect(card).to_be_visible()
        page.evaluate('() => document.querySelector(".balance-card.selected").scrollIntoView({block:"center"})')
        page.screenshot(path=str(repo/'dist/ui-preview/settings-commandcode-quotas-zh.png'))
        unknown_snapshot=json.loads(json.dumps(command_snapshot))
        unknown_snapshot['keys'][key]['latest']['windows'][0]['usedPercent']=None
        page.evaluate('s=>window.testEmitInsights(s)',unknown_snapshot)
        assert '100%' not in card.locator('.quota-row').first.inner_text()
        expect(card.locator('.quota-row').first).to_contain_text('暂无数据')
        page.locator('[data-view=general]').click();page.locator('#language').select_option('en')
        page.locator('[data-view=providers]').click()
        open_quota(page)
        page.emulate_media(color_scheme='light');page.set_viewport_size({'width':1280,'height':1200})
        page.evaluate('s=>window.testEmitInsights(s)',snapshot)
        snapshot['keys'][key]['status']='error'
        snapshot['keys'][key]['error']='<img src=x onerror="window.xss=1">'
        page.evaluate('s=>window.testEmitInsights(s)',snapshot)
        expect(page.locator('.balance-card.selected')).to_contain_text('last successful result')
        expect(page.locator('.balance-card.selected')).to_contain_text('125.5 Credits')
        # API balance cards now show their own brand mark, but never an engine
        # subscription icon and never markup from an error string.
        expect(page.locator('.balance-card.selected .engine-mark img')).to_have_count(0)
        assert page.evaluate('window.xss') is None
        ollama_key=ollama['keys'][0]['id']
        page.evaluate('''key => {
            const today = localDay(new Date());
            const stats = {requests: 3, inputTokens: 120, outputTokens: 30};
            live.usage[key] = {...stats, byModel: {'model-test': stats}, daily: {[today]: {'model-test': stats}}};
        }''', ollama_key)
        page.locator('[data-view=providers]').click()
        open_quota(page)
        page.locator('[data-balance="'+ollama_key+'"]').click()
        # Current /api/balance readings carry remaining percentages and reset
        # timestamps. They replace the old success while keeping its history.
        current_snapshot=json.loads(json.dumps(snapshot))
        current_snapshot['keys'][ollama_key].update(status='ok',error=None)
        current_snapshot['keys'][ollama_key]['latest']['windows']=[
            {'id':'session','label':'Current session','usedPercent':0.11,'resetsAt':'2026-10-14T10:00:00.000Z'},
            {'id':'weekly','label':'Weekly','usedPercent':7.05,'resetsAt':'2026-10-19T00:00:00.000Z'}]
        page.evaluate('s=>window.testEmitInsights(s)',current_snapshot)
        expect(page.locator('.balance-card.selected')).to_contain_text('99.89% remaining')
        expect(page.locator('.balance-card.selected .balance-reset-note')).to_have_count(2)
        expect(page.locator('.balance-card.selected .balance-reset-note').first).to_contain_text('Resets')
        expect(page.locator('.balance-card.selected .error')).to_have_count(0)
        assert page.locator('.balance-card.selected').evaluate('card => card.scrollWidth <= card.clientWidth')
        page.screenshot(path=str(repo/'dist/ui-preview/settings-ollama-balance.png'))
        page.evaluate('s=>window.testEmitInsights(s)',snapshot)
        expect(page.locator('.balance-card.selected')).to_contain_text('72% remaining')
        page.locator('[data-view=usage]').click()
        set_usage_more_filters(page, True)
        page.locator('#usageProvider').select_option(ollama['id'])
        page.locator('#usageKey').select_option(ollama_key)
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)
        expect(page.locator('#usageDestinations')).to_contain_text('Ollama Cloud')
        page.locator('#usageProvider').select_option('')
        page.locator('#usageKey').select_option('')
        page.locator('#usageModel').select_option('model-test')
        expect(page.locator('#usageChart .line-chart')).to_have_count(1)
        page.locator('#usageKey').select_option(key)
        set_usage_more_filters(page, False)
        expect(page.locator('.balance-card.selected')).to_have_attribute('data-balance', ollama_key)
        page.locator('[data-view=providers]').click()
        open_quota(page)
        page.locator('[data-balance="'+ollama_key+'"]').click()
        page.locator('[data-view=usage]').click()
        page.locator('[data-usage-metric="tokens"]').click()
        page.locator('[data-view=providers]').click()
        open_quota(page)
        page.locator('[data-view=usage]').click()
        set_usage_more_filters(page, True)
        page.locator('#usageProvider').select_option(ollama['id'])
        page.locator('#usageKey').select_option(ollama_key)
        set_usage_more_filters(page, False)
        usage_chart=page.locator('#usageChart')
        usage_chart.locator('svg').hover(position={'x':100,'y':100})
        expect(usage_chart.locator('.chart-tooltip strong')).to_have_text('150 Token')
        bounds=usage_chart.bounding_box()
        tip=usage_chart.locator('.chart-tooltip').bounding_box()
        assert bounds['x'] <= tip['x'] and tip['x'] + tip['width'] <= bounds['x'] + bounds['width'] + 1
        page.mouse.move(0,0)
        expect(usage_chart.locator('.chart-tooltip')).to_be_hidden()
        page.screenshot(path=str(repo/'dist/ui-preview/settings-multiple-charts.png'))
        page.locator('[data-view=general]').click();page.locator('#language').select_option('zh-CN')
        page.locator('[data-view=providers]').click()
        page.locator('#providers [data-select]').first.click()
        expect(page.locator('#backProviders')).to_have_text('← 所有供应商')
        assert_back_button_spacing(page)
        page.locator('#backProviders').click()
        expect(page.locator('#providers')).to_be_visible()
        page.locator('[data-view=usage]').click()
        expect(page.locator('#usageTrendTitle')).to_contain_text('Token')
        page.locator('#usageChart').scroll_into_view_if_needed()
        page.screenshot(path=str(repo/'dist/ui-preview/settings-combined-charts-zh.png'))
        page.locator('[data-view=general]').click();page.locator('#language').select_option('en')
        page.emulate_media(color_scheme='dark');page.set_viewport_size({'width':760,'height':620})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.locator('[data-view=usage]').click()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.screenshot(path=str(repo/'dist/ui-preview/settings-usage-dark-compact.png'))
        page.locator('[data-view=providers]').click()
        page.screenshot(path=str(repo/'dist/ui-preview/settings-balances-dark-compact.png'))
        page.locator('[data-view=general]').click();page.locator('[data-theme-choice=dark]').click()
        # Detailed logging is an independent, immediately saved Data preference.
        # A failed save restores the actual previous value without disabling errors.
        page.locator('[data-view=data]').click()
        assert page.locator('#dataPage > .settings-group').evaluate_all(
            "groups => groups.map(group => group.dataset.settingsGroup)") == ['local-data', 'storage', 'data-transfer', 'diagnostics']
        expect(page.locator('#verboseLogging')).not_to_be_checked()
        expect(page.locator('#verboseLogging')).to_have_attribute('role', 'switch')
        expect(page.locator('#verboseLoggingStatus')).to_have_text('Off')
        page.locator('#verboseLogging').check()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).verboseLogging === true")
        expect(page.locator('#verboseLoggingStatus')).to_have_text('On')
        assert rpc('workbenchSettings')['result']['verboseLogging'] is True
        page.reload(wait_until='networkidle')
        page.locator('[data-view=data]').click()
        expect(page.locator('#verboseLogging')).to_be_checked()
        page.evaluate('window.testVerboseLoggingFailure = true')
        page.locator('#verboseLogging').click()
        expect(page.locator('#status')).to_contain_text('Injected detailed logging save failure')
        expect(page.locator('#verboseLogging')).to_be_checked()
        expect(page.locator('#verboseLogging')).to_be_enabled()
        expect(page.locator('#verboseLoggingStatus')).to_contain_text('previous setting is still active')
        assert rpc('workbenchSettings')['result']['verboseLogging'] is True
        page.evaluate('window.testVerboseLoggingFailure = false')
        page.locator('#verboseLogging').uncheck()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).verboseLogging === false")
        page.locator('#verboseLogging').check()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).verboseLogging === true")
        for language in ['en', 'zh-CN']:
            page.evaluate('language => CamelliaI18n.setLanguage(language)', language)
            expect(page.locator('label[for=verboseLogging]')).to_have_text('Detailed diagnostic logs' if language == 'en' else '详细诊断日志')
            expect(page.locator('#verboseLoggingStatus')).to_have_text('On' if language == 'en' else '开启')
            for width in [1180, 700, 390]:
                page.set_viewport_size({'width': width, 'height': 900})
                page.locator('#verboseLogging').scroll_into_view_if_needed()
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (language, width)
                assert page.locator('#verboseLoggingSection').evaluate('row => row.scrollWidth <= row.clientWidth'), (language, width)
                page.screenshot(path=str(repo/f'dist/ui-preview/settings-data-verbose-{language}-{width}.png'))
        page.evaluate("CamelliaI18n.setLanguage('en')")
        page.set_viewport_size({'width': 1040, 'height': 900})
        page.locator('#verboseLogging').uncheck()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).verboseLogging === false")
        page.locator('[data-view=general]').click();page.locator('[data-theme-choice=dark]').click()
        expect(page.locator('#openMobileAccess')).to_have_count(0)
        page.evaluate("""() => {
          const original = window.testCall;
          const state = {running:false, address:null, language:'en', theme:'dark', closeToTray:false, computerName:'Test desktop',
            workspaces:[{id:'workspace',name:'Test workspace'}], pending:[], devices:[]};
          window.remoteTest = state;
          window.testMobileCalls = [];
          window.testCall = (method, request) => {
            if (method === 'openMobileAccess') {window.testMobileOpened = true; return Promise.resolve({ok:true});}
            if (method !== 'remoteControl') return original(method, request);
            const action = request.action, payload = request.payload || {};
            window.testMobileCalls.push(action);
            if (window.testMobileFailure) return Promise.resolve({ok:false,error:window.testMobileFailure});
            if (action === 'start') {state.running = true; state.address = 'http://100.80.1.2:43127';}
            if (action === 'stop') {state.running = false; state.address = null;}
            if (action === 'set-name') state.computerName = payload.name;
            if (action === 'invite') {
              state.pending = [];
              return Promise.resolve({ok:true,result:{code:'test-pairing-code-'+(window.testMobileInvites=(window.testMobileInvites||0)+1),expiresAt:Date.now()+300000}});
            }
            if (action === 'approve') state.pending = state.pending.map(device => ({...device,state:'approved'}));
            if (action === 'reject') state.pending = state.pending.map(device => ({...device,state:'rejected'}));
            if (action === 'revoke') state.devices = [];
            return Promise.resolve({ok:true,result:structuredClone(state)});
          };
        }""")
        mobile_nav = page.locator('[data-view=mobile]')
        expect(mobile_nav).to_have_text('Mobile access')
        page.evaluate("window.testMobileFailure = 'Local remote-access window required'")
        mobile_nav.click()
        expect(mobile_nav).to_have_attribute('aria-current', 'page')
        expect(page.locator('#pageTitle')).to_have_text('Mobile access')
        expect(page.locator('#mobilePage')).to_be_visible()
        expect(page.locator('#generalPage')).to_be_hidden()
        expect(page.locator('#storageSection')).to_be_hidden()
        expect(page.locator('#mobile-error')).to_contain_text('fully quit Camellia')
        expect(page.locator('#mobile-status')).to_have_text('Status unavailable')
        expect(page.locator('#mobile-toggle')).to_be_disabled()
        for control in ['mobile-lanToggle', 'mobile-lanAllowJoin', 'mobile-guardToggle', 'mobile-relayUse']:
            expect(page.locator('#' + control)).to_have_count(1)
        expect(page.locator('#mobilePage [data-copy=network]')).not_to_be_empty()
        expect(page.locator('#mobilePage [data-copy=scope]')).to_have_count(0)
        expect(page.locator('#mobile-retry')).to_be_enabled()
        page.locator('#mobile-openPanel').click()
        assert page.evaluate('window.testMobileOpened') is True
        # Keep recovery and the retry click in one task: the page's periodic
        # status refresh can otherwise recover first and hide the button.
        page.evaluate("window.testMobileFailure = false; document.querySelector('#mobile-retry').click()")
        expect(page.locator('#mobile-retry')).to_be_hidden()
        expect(page.locator('#mobile-openPanel')).to_be_hidden()
        expect(page.locator('#mobile-toggle')).to_have_text('Enable mobile access')
        expect(page.locator('#mobile-invite')).to_be_disabled()
        page.locator('#mobile-toggle').click()
        expect(page.locator('#mobile-address')).to_have_text('http://100.80.1.2:43127')
        expect(page.locator('#mobile-deviceName')).to_have_value('Test desktop')
        page.fill('#mobile-deviceName','Renamed desktop')
        page.locator('#mobile-saveDeviceName').click()
        expect(page.locator('#mobile-deviceName')).to_have_value('Renamed desktop')
        page.locator('#mobile-invite').click()
        expect(page.locator('#mobile-code')).to_have_text('test-pairing-code-1')
        expect(page.locator('#mobile-qr img')).to_have_count(1)
        expect(page.locator('#mobile-refreshInvite')).to_be_visible()
        page.locator('#mobile-refreshInvite').click()
        expect(page.locator('#mobile-code')).to_have_text('test-pairing-code-2')
        expect(page.locator('#mobile-qr img')).to_have_count(1)
        page.evaluate("window.remoteTest.pending=[{id:'phone',name:'Test phone',computerName:'Renamed desktop',workspaceIds:['workspace'],state:'pending'}];window.mobileAccessUI.refresh()")
        expect(page.locator('#mobile-invitation')).to_be_hidden()
        expect(page.locator('#mobile-pairPending')).to_be_visible()
        page.get_by_role('button', name='Authorize device', exact=True).click()
        expect(page.locator('#mobile-pairPendingLabel')).to_have_text('Computer approved; waiting for the phone')
        page.evaluate("window.remoteTest.pending=[];window.remoteTest.devices=[{id:'phone',name:'Test phone',workspaceIds:['workspace'],lastSeenAt:Date.now()}];window.mobileAccessUI.refresh()")
        expect(page.locator('#mobile-pair-success')).to_be_visible()
        expect(page.locator('#mobile-invitation')).to_be_hidden()
        expect(page.locator('#mobile-devices .device')).to_have_count(1)
        expect(page.locator('#mobile-devices .device')).to_contain_text('Last connected:')
        page.get_by_role('button', name='Pair another device', exact=True).click()
        expect(page.locator('#mobile-pair-success')).to_be_hidden()
        expect(page.locator('#mobile-code')).to_have_text('test-pairing-code-3')
        page.get_by_role('button', name='Revoke', exact=True).click()
        expect(page.locator('#mobile-devices .device')).to_have_count(0)
        page.locator('#mobile-toggle').click()
        expect(page.locator('#mobile-invitation')).to_be_hidden()
        page.evaluate("window.testMobileFailure = 'Mobile access is unavailable'")
        page.evaluate('window.mobileAccessUI.refresh()')
        expect(page.locator('#mobile-error')).to_have_text('Unable to load mobile access status. Please retry.')
        expect(page.locator('#mobile-toggle')).to_be_disabled()
        expect(page.locator('#mobile-invite')).to_be_disabled()
        page.evaluate('window.testMobileFailure = false')
        page.evaluate('window.mobileAccessUI.refresh()')
        expect(page.locator('#mobile-toggle')).to_be_enabled()
        expect(page.locator('#mobile-error')).to_be_empty()
        page.locator('.scroll-content').evaluate('element => element.scrollTop = 0')
        page.screenshot(path=str(repo/'dist/ui-preview/settings-mobile-access.png'))
        page.locator('[data-view=general]').click()
        expect(page.locator('#mobilePage')).to_be_hidden()
        assert page.locator('#closeToTray').is_checked() is False
        page.locator('#autoRefreshBalances').uncheck();page.locator('#closeToTray').check()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['theme']=='dark'
        assert rpc('workbenchSettings')['result']['autoRefreshBalances'] is False
        assert rpc('workbenchSettings')['result']['closeToTray'] is True
        assert page.locator('#advancedAnimations').is_checked() is True
        page.locator('#advancedAnimations').uncheck()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['advancedAnimations'] is False
        page.locator('#advancedAnimations').check()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['advancedAnimations'] is True
        assert page.locator('#showConversationNavigator').is_checked() is True
        page.locator('#showConversationNavigator').uncheck()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['showConversationNavigator'] is False
        page.locator('#showConversationNavigator').check()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['showConversationNavigator'] is True
        assert page.locator('#showHoverHints').is_checked() is True
        page.locator('#showHoverHints').uncheck()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['showHoverHints'] is False
        page.locator('#showHoverHints').check()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['showHoverHints'] is True
        page.locator('[data-view=general]').click()
        expect(page.locator('#generalPage')).to_be_visible()
        assert page.locator('#preloadWebProviders').is_checked() is False
        page.locator('#preloadWebProviders').check()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['preloadWebProviders'] is True
        page.locator('#preloadWebProviders').uncheck()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['preloadWebProviders'] is False
        # Keyboard shortcuts record through the real IPC and can be cleared to an
        # empty binding. The action stops working and the menu loses its accelerator.
        page.locator('[data-view=shortcuts]').click()
        expect(page.locator('#pageTitle')).to_have_text('Keyboard shortcuts')
        goal_shortcut = page.locator('[data-shortcut-record=goal]')
        expect(goal_shortcut).to_contain_text('Ctrl+G')
        goal_shortcut.click()
        modifier = 'Meta' if page.evaluate("navigator.platform.startsWith('Mac')") else 'Control'
        page.keyboard.press(modifier + '+Alt+G')
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).shortcuts.goal === 'CommandOrControl+Alt+G'")
        expect(goal_shortcut).to_contain_text('Ctrl+Alt+G')
        page.locator('[data-shortcut-clear=goal]').click()
        page.wait_for_function("async () => (await window.dshDesktop.workbenchSettings()).shortcuts.goal === ''")
        expect(goal_shortcut).to_contain_text('Not set')
        expect(page.locator('[data-shortcut-clear=goal]')).to_be_hidden()
        page.reload(wait_until='networkidle')
        page.locator('[data-view=shortcuts]').click()
        expect(page.locator('[data-shortcut-record=goal]')).to_contain_text('Not set')
        assert rpc('workbenchSettings')['result']['shortcuts']['goal'] == ''
        page.locator('[data-view=general]').click()
        # Antigravity can opt out of the background quota probe on its own, so the
        # official CLI stops opening its Google sign-in page while every other
        # provider keeps refreshing.
        assert page.locator('#antigravityAutoRefresh').is_checked() is True
        page.locator('#antigravityAutoRefresh').uncheck()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['subscriptionAutoRefresh']['antigravity'] is False
        assert rpc('workbenchSettings')['result']['autoRefreshBalances'] is False
        page.reload(wait_until='domcontentloaded');page.locator('[data-view=general]').click()
        assert page.locator('#antigravityAutoRefresh').is_checked() is False
        page.reload(wait_until='domcontentloaded');page.locator('[data-view=general]').click()
        assert page.locator('#closeToTray').is_checked() is True
        page.locator('#closeToTray').uncheck()
        expect(page.locator('#status')).to_contain_text('Preferences saved')
        assert rpc('workbenchSettings')['result']['closeToTray'] is False
        screenshot=repo/'dist/api-router-preview.png';screenshot.parent.mkdir(exist_ok=True)
        page.screenshot(path=str(screenshot),full_page=True)
        assert not errors,errors
        browser.close()
    print('PASS: unified settings, bulk import, catalog, model verification, usage filters/export, balance cards/failure recovery/escaping, dark/compact layout, routing and Claude catalog; no browser errors')
finally:
    try: rpc('cleanup')
    finally: driver.terminate();driver.wait(timeout=5)
