"""Real settings page with simulated account actions; never sends a paid request."""
import json
import math
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
driver = subprocess.Popen(['node', str(repo/'tests/desktop-ui-driver.cjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')
def rpc(method, payload=None):
    driver.stdin.write(json.dumps({'method': method, 'payload': payload})+'\n'); driver.stdin.flush()
    response = json.loads(driver.stdout.readline())
    if 'error' in response: raise RuntimeError(response['error'])
    return response['result']

bridge = """window.calls=[]; window.accountListeners={};
window.mockAccounts = ['default','account-1','account-2'].map((id,i)=>({id, label:['','长任务备用','个人账号'][i],
 email:['work@example.com','research@example.com','personal@example.com'][i], plan:['plus','pro','free'][i], signedIn:true,
 active:i===0, exhausted:false, credits:{balance:[54651.2625055,0,null][i],hasCredits:i===0,unlimited:i===2}, verifiedAt:'2026-09-29T07:00:00Z', quotaWindows:[
 {label:'5h',usedPercent:[4,13,40][i],resetsAt:'2026-09-29T10:02:00Z'},
 {label:'7d',usedPercent:[15,25,85][i],resetsAt:'2026-10-04T07:52:00Z'}]}));
const snapshot=()=>({ok:true, installed:true,activeId:mockAccounts.find(a=>a.active).id, accounts:mockAccounts,
 account:{email:'work@example.com',planType:'plus'},models:[{id:'test',name:'Test model'}]});
window.accountSnapshot=snapshot;
window.dshDesktop=new Proxy({}, {get:(_,method)=>method.startsWith('on')?fn=>{accountListeners[method]=fn;return()=>{};}:async (...args)=>{
 calls.push({method,args});
 if(method==='codexAccountState')return snapshot();
 if(method==='codexAccountSelect'){mockAccounts.forEach(a=>a.active=a.id===args[0]);return snapshot();}
 if(method==='codexAccountLabel'){mockAccounts.find(a=>a.id===args[0]).label=args[1];return snapshot();}
 if(method==='codexAccountRefresh'||method==='codexAccountWake'){
   if(method==='codexAccountRefresh'&&args[0]==='account-1'&&window.holdCodexRefresh)await new Promise(resolve=>window.finishCodexRefresh=resolve);
   return {...snapshot(),wakeSent:method==='codexAccountWake'};
 }
 if(method==='codexAccountRemove'){
   if(args[0]==='default')mockAccounts.find(a=>a.id==='default').signedIn=false;
   else mockAccounts=mockAccounts.filter(a=>a.id!==args[0]);
   return snapshot();
 }
 if(method==='antigravityAccountState'){
   if(!window.mockGoogle){
     window.mockGoogle=await window.testRpc(method,args[0]);
     mockGoogle.installed=true; mockGoogle.accounts.forEach(account=>account.installed=true);
   }
   return mockGoogle;
 }
 if(method==='antigravityAccountLabel'){
   const result=await window.testRpc(method,{label:args[0]});
   mockGoogle.accounts[0].label=result.accounts[0].label;
   accountListeners.onAntigravityAccount(mockGoogle);
   return mockGoogle;
 }
 if(method==='antigravitySignIn'){
   Object.assign(mockGoogle,{verification:'pending',awaitingVerification:true,error:'',signedOut:false});
   Object.assign(mockGoogle.accounts[0],{signedIn:false,stale:false,loginPending:true,error:''});
   accountListeners.onAntigravityAccount(mockGoogle);
   return {ok:true,opened:true};
 }
 if(method==='antigravityAccountAdd'){
   Object.assign(mockGoogle,{loginPending:true,addError:''});
   mockGoogle.accounts.push({id:'google-added',pendingAdd:true,loginPending:true});
   accountListeners.onAntigravityAccount(mockGoogle);
   return mockGoogle;
 }
 if(method==='antigravityAccountRemove'){
   mockGoogle.accounts=mockGoogle.accounts.filter(account=>account.id!==args[0]);
   accountListeners.onAntigravityAccount(mockGoogle);
   return mockGoogle;
 }
 if(method==='antigravityAccountRefresh'){
   const version=window.mockGoogleVersion||0;
   if(window.holdGoogleVerify)await new Promise(resolve=>window.finishGoogleVerify=resolve);
   if(version!==(window.mockGoogleVersion||0))return {ok:true,canceled:true};
   mockGoogle.verification=window.failGoogleVerify?'error':'verified';
   mockGoogle.awaitingVerification=false;
   const error=window.failGoogleVerify?'Google sign-in has expired or is invalid. Sign in again and retry.':'';
   mockGoogle.error=error;
   Object.assign(mockGoogle.accounts[0],{signedIn:!window.failGoogleVerify,stale:false,loginPending:false,error});
   accountListeners.onAntigravityAccount(mockGoogle);
   return error?{ok:false,error}:mockGoogle;
 }
 if(method==='antigravityAccountRefreshUsage'){
   const version=window.mockGoogleVersion||0;
   if(window.holdGoogleQuota){mockGoogle.usage.refreshing=true;accountListeners.onAntigravityAccount(mockGoogle);await new Promise(resolve=>window.finishGoogleQuota=resolve);}
   if(version!==(window.mockGoogleVersion||0))return {ok:true,canceled:true};
   mockGoogle.usage.refreshing=false;
   mockGoogle.usage.status=window.failGoogleQuota?'stale':'ok';
   mockGoogle.usage.error=window.failGoogleAvatar?'Google account profile picture unavailable.':window.failGoogleQuota?'Could not load Google quota. Check the connection and retry.':null;
   accountListeners.onAntigravityAccount(mockGoogle);
   return mockGoogle;
 }
 if(method==='antigravitySignOut'){
   window.mockGoogleVersion=(window.mockGoogleVersion||0)+1;
   Object.assign(mockGoogle,{models:[],verifiedAt:null,error:'',awaitingVerification:false,verification:'unverified',signedOut:true,signingOut:true});
   Object.assign(mockGoogle.usage,{latest:null,history:[],error:null,status:null,refreshing:false});
   Object.assign(mockGoogle.accounts[0],{signedIn:false,stale:false,loginPending:false,error:'',quotaWindows:[],models:0,verifiedAt:null});
   accountListeners.onAntigravityAccount(mockGoogle);
   if(window.holdGoogleSignOut)await new Promise(resolve=>window.finishGoogleSignOut=resolve);
   mockGoogle.signingOut=false;
   accountListeners.onAntigravityAccount(mockGoogle);
   return mockGoogle;
 }
 return window.testRpc(method,args[0]);
}});
"""

def assert_card_layout(cards):
    problems = cards.locator('.subscription-card').evaluate_all("""cards => cards.flatMap(card => {
      const problems = [], bounds = card.getBoundingClientRect();
      for (const element of card.querySelectorAll('header strong, .subscription-badges, .subscription-state, .subscription-meter, .subscription-credits, .subscription-credits strong, .subscription-note-text, .subscription-checked, .subscription-actions button, .subscription-secondary, .subscription-reset, .subscription-note:not([hidden]) > *')) {
        if (!element.getClientRects().length) continue;
        const box = element.getBoundingClientRect();
        if (!element.closest('.subscription-menu-panel') && (box.left < bounds.left - 1 || box.right > bounds.right + 1 || box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1))
          problems.push(`${card.dataset.cardId}: ${element.className || element.dataset.cardAction} escapes card`);
        const style = getComputedStyle(element);
        if (element.matches('.subscription-actions button, .subscription-secondary, .subscription-reset.is-compact') && (parseFloat(style.width) < 30 || parseFloat(style.height) < 30))
          problems.push(`${card.dataset.cardId}: ${element.dataset.cardAction} is compressed`);
      }
      const note = card.querySelector('.subscription-note-text');
      if (note && parseFloat(getComputedStyle(note).height) > 26)
        problems.push(`${card.dataset.cardId}: note inherits a page empty-state layout`);
      if (card.scrollWidth > card.clientWidth)
        problems.push(`${card.dataset.cardId}: horizontal overflow inside card`);
      for (const progress of card.querySelectorAll('.subscription-meter progress')) {
        if (!progress.getClientRects().length) continue;
        const bar = progress.getBoundingClientRect();
        if (bar.width < 20 || bar.height < 3) problems.push(`${card.dataset.cardId}: quota meter is compressed`);
      }
      return problems;
    })""")
    assert not problems, problems


def screenshot_with_shadow(page, locator, path):
    # Element screenshots crop the shadow. Include the actual page canvas.
    locator.scroll_into_view_if_needed()
    page.mouse.move(0, 0)
    bounds = locator.bounding_box()
    viewport = page.viewport_size
    left = max(0, math.floor(bounds['x']) - 24)
    top = max(0, math.floor(bounds['y']) - 18)
    right = min(viewport['width'], math.ceil(bounds['x'] + bounds['width']) + 24)
    bottom = min(viewport['height'], math.ceil(bounds['y'] + bounds['height']) + 26)
    page.screenshot(path=str(path), animations='disabled', clip={
        'x': left, 'y': top, 'width': right - left, 'height': bottom - top})

def open_card_menu(card):
    menu = card.locator('.subscription-menu').first
    if menu.count() and not menu.evaluate('el => el.open'):
        menu.locator('summary').click()

def click_card_action(card, action):
    button = card.locator(f'[data-card-action={action}]')
    if not button.is_visible():
        open_card_menu(card)
    button.click()

def contrast_ratio(foreground, background):
    def luminance(rgb):
        channels = [value / 255 for value in rgb]
        linear = [value / 12.92 if value <= .04045 else ((value + .055) / 1.055) ** 2.4 for value in channels]
        return .2126 * linear[0] + .7152 * linear[1] + .0722 * linear[2]
    first, second = sorted((luminance(foreground), luminance(background)), reverse=True)
    return (first + .05) / (second + .05)

try:
    rpc('configureTestApi')
    rpc('seedGoogleAccount')
    with sync_playwright() as playwright:
        browser=playwright.chromium.launch(headless=True)
        page=browser.new_page(viewport={'width':1420,'height':960})
        errors=[]; page.on('pageerror',lambda error:errors.append(str(error)))
        page.on('dialog',lambda dialog:(errors.append('Unexpected native dialog: '+dialog.message),dialog.dismiss()))
        page.expose_function('testRpc',rpc); page.add_init_script(bridge)
        page.goto((repo/'src/renderer/settings/api-settings.html').as_uri()+'?page=subscriptions',wait_until='networkidle')
        cards=page.locator('#codexAccountList')
        expect(cards.locator('.subscription-card')).to_have_count(3)
        expect(page.locator('#accountTabCodex')).to_have_attribute('aria-selected','true')
        expect(page.locator('#accountTabGoogle')).to_have_attribute('aria-selected','false')
        expect(page.locator('#googleAccountPanel')).to_be_hidden()
        expect(cards.locator('[data-subscription-role=current]')).to_have_count(1)
        expect(cards.locator('.subscription-handoff')).to_contain_text('Automatic switching on')
        expect(cards.locator('.subscription-handoff')).to_contain_text('research@example.com')
        expect(cards.locator('[data-card-action=switch][data-target-id=account-1]')).to_have_text('Switch to backup account')
        for theme in ['light','dark']:
            page.evaluate('theme=>document.documentElement.dataset.theme=theme',theme)
            switch=cards.locator('[data-card-action=switch][data-target-id=account-1]')
            switch.hover()
            colors=switch.evaluate("""element => {
              const style = getComputedStyle(element);
              const canvas = document.createElement('canvas');
              canvas.width = canvas.height = 1;
              const context = canvas.getContext('2d', {willReadFrequently: true});
              const rgba = value => {
                context.clearRect(0, 0, 1, 1);
                context.fillStyle = value;
                context.fillRect(0, 0, 1, 1);
                return [...context.getImageData(0, 0, 1, 1).data];
              };
              const color = rgba(style.color).slice(0, 3);
              let background = rgba(style.backgroundColor);
              if (background[3] < 255) {
                const layers = [];
                for (let node = element; node; node = node.parentElement) {
                  const value = rgba(getComputedStyle(node).backgroundColor);
                  const alpha = value[3] / 255;
                  if (alpha > 0) layers.push({ value, alpha });
                }
                background = [255, 255, 255];
                for (let index = layers.length - 1; index >= 0; index--) {
                  const layer = layers[index];
                  for (let channel = 0; channel < 3; channel++)
                    background[channel] = layer.value[channel] * layer.alpha + background[channel] * (1 - layer.alpha);
                }
              }
              return {color, background};
            }""")
            assert contrast_ratio(colors['color'], colors['background']) >= 4.5, (theme, colors)
        page.evaluate("document.documentElement.dataset.theme='light'")
        page.mouse.move(0, 0)
        expect(cards.locator('.subscription-credits span')).to_have_text(['Credit balance'] * 3)
        expect(cards.locator('.subscription-credits strong')).to_have_text(['54,651.26','0.00','Unlimited'])
        page.evaluate("mockAccounts[0].credits=null; accountListeners.onCodexAccount(accountSnapshot())")
        expect(cards.locator('[data-card-id=default] .subscription-credits strong')).to_have_text('Unavailable')
        page.evaluate("mockAccounts[0].credits={balance:58453.6,hasCredits:true,unlimited:false}; accountListeners.onCodexAccount(accountSnapshot())")
        expect(cards.locator('[data-card-id=default] .subscription-credits strong')).to_have_text('58,453.60')
        assert_card_layout(cards)
        quota_displays=page.evaluate("""() => {
          const render = (engine, quotaWindows) => {
            const container = document.createElement('div');
            renderSubscriptionCards({container,state:{accounts:[{id:'quota',signedIn:true,quotaWindows}]},engine,manage:false});
            return [...container.querySelectorAll('.subscription-meter strong')].map(element => element.textContent);
          };
          return {
            codex:render('codex',[{label:'5h',usedPercent:25},{label:'7d',usedPercent:100}]),
            kimi:render('kimi',[{label:'5-hour',usedPercent:25},{label:'Weekly',usedPercent:20},{label:'Monthly total',usedPercent:100}]),
            grok:render('grok',[{label:'5-hour',usedPercent:25},{label:'Weekly included',usedPercent:20},{label:'Included usage',usedPercent:100}]),
            antigravity:render('antigravity',[
              {label:'Gemini Models · 5-hour',usedPercent:25},{label:'Gemini Models · Weekly',usedPercent:100},
              {label:'Claude and GPT models · 5-hour',usedPercent:40},{label:'Claude and GPT models · Weekly',usedPercent:20}])
          };
        }""")
        assert quota_displays == {'codex':['0%','0%'],'kimi':['0%','0%','0%'],'grok':['0%','0%','0%'],
                                  'antigravity':['0%','0%','60%','80%']}, quota_displays
        google=page.locator('#googleAccountList')
        expect(google.locator('.subscription-card')).to_have_count(1)
        expect(google.locator('.subscription-credits')).to_have_count(0)
        expect(page.locator('#googleAccountActions')).to_be_hidden()
        expect(google.locator('.subscription-meter')).to_have_count(4)
        expect(google.locator('.subscription-meter strong')).to_have_text(['100%','99%','40%','0%'])
        expect(google.locator('[data-card-action]')).to_have_count(5)
        expect(google.locator('.subscription-meter.critical')).to_have_count(1)
        page.locator('.account-shortcuts [data-account-engine=antigravity]').click()
        expect(page.locator('#accountTabGoogle')).to_be_focused()
        expect(google.locator('.subscription-menu[open]')).to_have_count(0)
        google.locator('[data-card-action=refresh]').click()
        expect(page.locator('#status')).to_have_text('Account status updated.')
        assert page.evaluate("calls.filter(c=>c.method==='antigravityAccountRefreshUsage').length") == 1
        assert page.evaluate("calls.filter(c=>c.method==='antigravityAccountRefresh').length") == 0
        toast=page.locator('#statusToast')
        notice=page.locator('#googleQuotaStatus')
        details=page.locator('#googleQuotaErrorDetails')
        raw=page.locator('#googleQuotaErrorRaw')
        page.evaluate('window.failGoogleQuota=true')
        google.locator('[data-card-action=refresh]').click()
        expect(toast).to_contain_text('Could not connect to Google.')
        expect(notice).to_contain_text('Showing the last successful reading')
        expect(google.locator('.subscription-meter strong')).to_have_text(['100%','99%','40%','0%'])
        page.locator('[data-view=shortcuts]').click()
        expect(toast).to_be_hidden(timeout=1500)
        page.locator('[data-view=subscriptions]').click()
        expect(notice).to_be_visible()
        expect(details).to_be_visible()
        expect(toast).to_be_hidden()
        page.evaluate('window.holdGoogleQuota=true')
        google.locator('[data-card-action=refresh]').click()
        page.wait_for_function("typeof window.finishGoogleQuota === 'function'")
        page.locator('#accountTabCodex').click()
        page.evaluate('window.finishGoogleQuota(); window.holdGoogleQuota=false')
        expect(google.locator('[data-card-action=refresh]')).to_be_enabled()
        expect(toast).to_be_hidden()
        page.locator('#accountTabGoogle').click()
        expect(notice).to_be_visible()
        expect(toast).to_be_hidden()
        # Avatar lookup is optional. It must not turn a successful quota reading
        # into a visible error or a retry toast.
        raw_error = 'error: Eligibility check failed: failed to get profile picture: Get "https://lh3.googleusercontent.com/a/' + 'avatar-id' * 40 + '=s96-c": EOF'
        page.evaluate('error => { mockGoogle.usage.error=error; accountListeners.onAntigravityAccount(mockGoogle); }', raw_error)
        expect(notice).to_be_hidden()
        expect(details).to_be_hidden()
        expect(raw).to_have_text('')
        # An eligibility response can include the full browser continuation URL.
        # Collapse it to a stable status and keep the page width constrained.
        account_error = ('error: Eligibility check failed: Your current account is not eligible for Antigravity. '
                         'Verify your account to continue. Alternatively, try signing in with another person.\n'
                         'continue: https://accounts.google.com/v3/signin/continue?' + 'long-continuation-token' * 18)
        page.evaluate("""error => {
          window.googleEligibilityPreview=structuredClone(mockGoogle);
          mockGoogle.verification='error';
          mockGoogle.error=error;
          Object.assign(mockGoogle.accounts[0],{signedIn:false,stale:true,error});
          accountListeners.onAntigravityAccount(mockGoogle);
        }""", account_error)
        account_status=page.locator('#googleAccountStatus')
        expect(account_status).to_have_text('Google reports that this account is not eligible for Antigravity. Sign in with another account.')
        expect(google.locator('.subscription-health')).to_have_text('Not eligible')
        for width in [1180,760,390]:
            page.set_viewport_size({'width':width,'height':820})
            assert account_status.evaluate('el => el.scrollWidth <= el.clientWidth'), width
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
            assert_card_layout(google)
        page.set_viewport_size({'width':1180,'height':820})
        typography=page.evaluate("""() => {
          const page=document.querySelector('#subscriptionsPage');
          return [...page.querySelectorAll('*')].filter(element => {
            if (!element.getClientRects().length || element.closest('svg, .subscription-menu-panel, .sr-only')) return false;
            return [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
          }).map(element => ({
            size:parseFloat(getComputedStyle(element).fontSize),
            text:element.textContent.trim().slice(0,48),
            className:typeof element.className === 'string' ? element.className : element.className.baseVal
          }));
        }""")
        assert min(row['size'] for row in typography) >= 12, typography
        assert len({row['size'] for row in typography}) <= 3, typography
        page.set_viewport_size({'width':1420,'height':960})
        page.evaluate("""() => {
          mockGoogle=window.googleEligibilityPreview;
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        expect(account_status).to_have_text('')
        click_card_action(google, 'edit')
        google.locator('input').fill(' Google  account note ')
        google.locator('form button[type=submit]').click()
        expect(page.locator('#status')).to_have_text('Account note saved.')
        expect(google.locator('.subscription-note-text').first).to_have_text('Google account note')
        assert rpc('antigravityAccountState')['accounts'][0]['label'] == 'Google account note'
        page.evaluate("""() => {
          mockGoogle.verification='stale';
          Object.assign(mockGoogle.accounts[0],{signedIn:false,stale:true});
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        expect(google.locator('.subscription-state')).to_contain_text('Previous verification expired')
        expect(google.locator('[data-card-action=login]')).to_have_attribute('aria-label','Sign in again')
        page.locator('.account-shortcuts [data-account-engine=antigravity]').click()
        expect(page.locator('#accountTabGoogle')).to_be_focused()
        expect(google.locator('.subscription-menu[open]')).to_have_count(0)
        page.evaluate('window.holdGoogleVerify=true')
        click_card_action(google, 'verify')
        expect(google.locator('[data-card-action]:enabled')).to_have_count(1)
        expect(google.locator('[data-card-action=logout]')).to_be_enabled()
        page.evaluate('window.finishGoogleVerify(); window.holdGoogleVerify=false')
        expect(google.locator('.subscription-state')).to_have_text('Signed in')
        click_card_action(google, 'login')
        expect(google.locator('.subscription-card')).to_have_count(0)
        expect(page.locator('#googleAccountActions')).to_be_visible()
        expect(page.locator('#googleVerify')).to_be_enabled()
        expect(page.locator('#status')).to_have_text('Waiting for external sign-in. Return here to verify.')
        page.evaluate('window.failGoogleVerify=true')
        page.locator('#googleVerify').click()
        expect(page.locator('#status')).to_contain_text('Google sign-in has expired')
        expect(page.locator('#googleAccountStatus')).to_contain_text('Google sign-in has expired')
        expect(google.locator('.subscription-card')).to_have_count(0)
        expect(page.locator('#googleSignIn')).to_be_enabled()
        page.locator('#googleSignIn').click()
        page.evaluate('window.failGoogleVerify=false')
        page.locator('#googleVerify').click()
        expect(google.locator('.subscription-state')).to_have_text('Signed in')
        expect(page.locator('#googleAccountActions')).to_be_hidden()
        expect(page.locator('#status')).to_have_text('Account status updated.')
        expect(google.locator('[data-card-action=switch], [data-card-action=wake]')).to_have_count(0)
        expect(google.locator('[data-card-action=logout]')).to_be_enabled()
        assert page.evaluate("calls.filter(c=>c.method==='antigravitySignIn').length") == 2
        assert page.evaluate("calls.filter(c=>c.method==='antigravityAccountRefresh').length") == 3
        expect(raw).not_to_contain_text('https://')
        page.evaluate('window.failGoogleAvatar=true')
        google.locator('[data-card-action=refresh]').click()
        expect(page.locator('#status')).to_have_text('Account status updated.')
        expect(notice).to_be_hidden()
        page.evaluate('window.failGoogleAvatar=false')
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        expect(notice).to_be_hidden()
        expect(details).to_be_hidden()
        expect(raw).to_have_text('')
        for width in [1420,390,320]:
            page.set_viewport_size({'width':width,'height':960})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), ('Google error overflow',width)
        page.set_viewport_size({'width':1420,'height':960})
        # Unknown output is inert text inside details, and no stale-data claim
        # appears when there has never been a successful reading.
        page.evaluate("""() => {
          window.savedGoogleLatest=mockGoogle.usage.latest;
          mockGoogle.usage.latest=null;
          mockGoogle.usage.error='<img src=x onerror=alert(1)> unrecognized CLI failure';
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        expect(notice).to_contain_text('暂时无法刷新 Google 额度')
        expect(notice).not_to_contain_text('上次成功')
        expect(raw.locator('img')).to_have_count(0)
        expect(raw).to_be_hidden()
        details.locator('summary').click()
        expect(raw).to_be_visible()
        error_out=repo/'dist/subscription-error-qa'
        error_out.mkdir(parents=True,exist_ok=True)
        screenshot_with_shadow(page,page.locator('#googleAccountPanel'),error_out/'google-quota-error-zh.png')
        page.evaluate('mockGoogle.usage.latest=savedGoogleLatest')
        page.evaluate("CamelliaI18n.setLanguage('en')")
        google.locator('[data-card-action=refresh]').click()
        expect(toast).to_contain_text('Could not connect to Google.')
        expect(toast).to_be_hidden(timeout=6500)
        expect(notice).to_be_visible()
        expect(details).to_be_visible()
        page.evaluate('window.failGoogleQuota=false')
        google.locator('[data-card-action=refresh]').click()
        expect(page.locator('#googleQuotaStatus')).to_be_hidden()
        expect(details).to_be_hidden()
        expect(raw).to_have_text('')
        page.evaluate("mockGoogle.usage.error='Google sign-in has expired or is invalid. Sign in again and retry.'; accountListeners.onAntigravityAccount(mockGoogle)")
        expect(notice).to_contain_text('Google sign-in has expired or is invalid')
        page.evaluate("""() => {
          mockGoogle.usage.error=[
            'Authentication required. Please visit the URL to log in:',
            'keyringAuth: loaded token, expiry=2026-10-08 10:23:52 expired=true',
            'token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF'
          ].join(String.fromCharCode(10));
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        expect(notice).to_contain_text('Could not connect to Google.')
        expect(notice).not_to_contain_text('Google sign-in has expired')
        page.evaluate("mockGoogle.usage.error+=String.fromCharCode(10)+'invalid_grant'; accountListeners.onAntigravityAccount(mockGoogle)")
        expect(notice).to_contain_text('Google sign-in has expired or is invalid')
        google.locator('[data-card-action=refresh]').click()
        expect(notice).to_be_hidden()
        # Expiry and a background refresh never lock the priority sign-out.
        click_card_action(google, 'edit')
        google.locator('input').fill('Unsaved note before sign-out')
        page.evaluate("""() => {
          window.googleSignOutPreview=structuredClone(mockGoogle);
          mockGoogle.verification='error';mockGoogle.error='Google sign-in has expired or is invalid. Sign in again and retry.';
          mockGoogle.usage.refreshing=true;
          Object.assign(mockGoogle.accounts[0],{signedIn:false,stale:true,error:mockGoogle.error});
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        click_card_action(google, 'logout')
        google_confirmation=page.locator('#subscriptionAccountDialog')
        expect(google_confirmation.locator('#subscriptionAccountDescription')).to_have_text('Sign out of the Google account shared with the official CLI?')
        google_confirmation.locator('[autofocus]').click()
        assert not page.evaluate("calls.filter(c=>c.method==='antigravitySignOut').length")
        expect(google.locator('[data-card-action=logout]')).to_be_enabled()
        page.evaluate('window.holdGoogleSignOut=true')
        click_card_action(google, 'logout')
        signout_out=repo/'dist/subscription-signout-qa';signout_out.mkdir(parents=True,exist_ok=True)
        page.screenshot(path=str(signout_out/'antigravity-expired-signout.png'),animations='disabled')
        google_confirmation.locator('#confirmSubscriptionAccount').click()
        expect(google.locator('[data-card-action]:enabled')).to_have_count(0)
        expect(page.locator('#googleAccountStatus')).to_have_text('Signing out of Google…')
        page.evaluate('window.finishGoogleSignOut();window.holdGoogleSignOut=false')
        expect(page.locator('#status')).to_have_text('Signed out of Google.')
        expect(google.locator('.subscription-card')).to_have_count(0)
        expect(page.locator('#googleAccountActions')).to_be_visible()
        expect(google.locator('.subscription-meter')).to_have_count(0)
        expect(page.locator('#googleSignIn')).to_be_enabled()
        expect(page.locator('#googleVerify')).to_be_hidden()
        expect(page.locator('#googleSignOut')).to_be_hidden()
        # Both foreground checks can be preempted. Late replies cannot replace
        # the sign-out status or enable another authentication operation.
        for action,hold,finish in [('verify','holdGoogleVerify','finishGoogleVerify'),('refresh','holdGoogleQuota','finishGoogleQuota')]:
            page.evaluate("""hold => {
              mockGoogle=structuredClone(googleSignOutPreview);
              accountListeners.onAntigravityAccount(mockGoogle);window[hold]=true;
            }""",hold)
            click_card_action(google, action)
            expect(google.locator('[data-card-action=logout]')).to_be_enabled()
            click_card_action(google, 'logout')
            google_confirmation.locator('#confirmSubscriptionAccount').click()
            expect(page.locator('#status')).to_have_text('Signed out of Google.')
            page.evaluate('options=>{window[options.finish]();window[options.hold]=false}',{'finish':finish,'hold':hold})
            expect(google.locator('.subscription-card')).to_have_count(0)
            expect(page.locator('#status')).to_have_text('Signed out of Google.')
            expect(page.locator('#googleVerify')).to_be_hidden()
            expect(page.locator('#googleSignOut')).to_be_hidden()
        assert page.evaluate("calls.filter(c=>c.method==='antigravitySignOut').length")==3
        page.evaluate("""() => {
          Object.assign(mockGoogle,{profileMode:'profiles',profileSupported:true});
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        expect(page.locator('#googleAccountActions button:visible')).to_have_count(1)
        expect(page.locator('#googleAddAccount')).to_be_hidden()
        page.locator('#googleSignIn').click()
        expect(page.locator('#googleAccountActions')).to_be_hidden()
        expect(page.locator('#googleAccountStatus')).to_contain_text('This page updates automatically')
        page.evaluate("""() => {
          mockGoogle={...structuredClone(googleSignOutPreview),profileMode:'profiles',profileSupported:true};
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        page.locator('#googleAddAccount').click()
        pending_google = google.locator('[data-card-id=google-added]')
        expect(pending_google.locator('.subscription-state')).to_have_text('Waiting for sign-in')
        expect(pending_google.locator('[data-card-action]')).to_have_count(0)
        expect(page.locator('#googleAddAccount')).to_be_disabled()
        page.evaluate("""() => {
          mockGoogle.accounts.pop(); mockGoogle.loginPending=false; mockGoogle.addError='Google sign-in was rejected.';
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        expect(page.locator('#googleAccountStatus')).to_have_text('Google sign-in was rejected.')
        expect(page.locator('#googleAddAccount')).to_be_enabled()
        page.locator('#googleAddAccount').click()
        page.evaluate("""() => {
          Object.assign(mockGoogle.accounts.at(-1),{pendingAdd:false,loginPending:false,signedIn:true,email:'second@example.test'});
          mockGoogle.loginPending=false;
          accountListeners.onAntigravityAccount(mockGoogle);
        }""")
        click_card_action(pending_google, 'remove')
        expect(google_confirmation.locator('#subscriptionAccountDescription')).to_have_text('Remove this isolated Google account and its CLI profile?')
        google_confirmation.locator('#confirmSubscriptionAccount').click()
        expect(google_confirmation).to_be_hidden()
        expect(pending_google).to_have_count(0)
        assert page.evaluate("calls.filter(c=>c.method==='antigravityAccountRemove'&&c.args[0]==='google-added').length")==1
        page.evaluate('mockGoogle=structuredClone(googleSignOutPreview);accountListeners.onAntigravityAccount(mockGoogle)')
        page.locator('.account-shortcuts [data-account-engine=codex]').click()
        expect(page.locator('#codexAccountPanel')).to_be_visible()
        backup=cards.locator('[data-card-id="account-1"]')
        primary=cards.locator('[data-card-id=default]')
        other=cards.locator('[data-card-id="account-2"]')
        page.evaluate('window.holdCodexRefresh=true')
        click_card_action(backup, 'refresh')
        expect(backup.locator('[data-card-action]:enabled')).to_have_count(0)
        expect(primary.locator('[data-card-action=refresh]')).to_be_enabled()
        expect(other.locator('[data-card-action=refresh]')).to_be_enabled()
        expect(page.locator('#codexAddAccount')).to_be_enabled()
        expect(page.locator('#codexAccountStatus')).not_to_have_text('Connecting to Codex…')
        click_card_action(other, 'refresh')
        expect(other.locator('[data-card-action=refresh]')).to_be_enabled()
        assert page.evaluate("calls.filter(c=>c.method==='codexAccountRefresh'&&c.args[0]==='account-2').length") == 1
        expect(backup.locator('[data-card-action=refresh]')).to_be_disabled()
        page.evaluate('window.finishCodexRefresh();window.holdCodexRefresh=false')
        expect(backup.locator('[data-card-action]:disabled')).to_have_count(0)
        expect(primary.locator('[data-card-action=refresh]')).to_be_enabled()
        expect(other.locator('[data-card-action=refresh]')).to_be_enabled()
        expect(primary).to_have_class('subscription-card active')
        click_card_action(backup, 'wake')
        expect(primary).to_have_class('subscription-card active')
        selection_calls=lambda:page.evaluate("calls.filter(c=>c.method==='codexAccountSelect').length")
        before=selection_calls()
        # Automatic selection arrives through the account broadcast, with no click.
        page.evaluate("mockAccounts.forEach(account=>account.active=account.id==='account-1'); accountListeners.onCodexAccount(accountSnapshot())")
        expect(backup).to_have_class('subscription-card active')
        expect(primary).to_have_class('subscription-card')
        expect(cards.locator('.subscription-current')).to_have_count(1)
        expect(backup.locator('.subscription-current')).to_have_text('Current')
        expect(backup.locator('[data-card-action=switch]')).to_be_enabled()
        expect(primary.locator('[data-card-action=switch]')).to_be_enabled()
        assert selection_calls()==before
        primary.locator('[data-card-action=switch]').click()
        expect(primary).to_have_class('subscription-card active')
        # Editing a note must not delay the badge or discard the user's draft.
        click_card_action(backup, 'edit')
        backup.locator('input').fill('Draft during automatic switch')
        before=selection_calls()
        page.evaluate("mockAccounts.forEach(account=>account.active=account.id==='account-1'); accountListeners.onCodexAccount(accountSnapshot())")
        expect(backup).to_have_class('subscription-card active')
        expect(primary).to_have_class('subscription-card')
        expect(backup.locator('.subscription-current')).to_have_text('Current')
        expect(cards.locator('.subscription-current')).to_have_count(1)
        expect(backup.locator('input')).to_have_value('Draft during automatic switch')
        expect(backup.locator('input')).to_be_focused()
        expect(backup.locator('[data-card-action=switch]')).to_be_enabled()
        expect(primary.locator('[data-card-action=switch]')).to_be_enabled()
        assert selection_calls()==before
        backup.locator('input').press('Escape')
        primary.locator('[data-card-action=switch]').click()
        expect(primary).to_have_class('subscription-card active')
        click_card_action(backup, 'edit')
        backup.locator('input').fill('Edited note')
        backup.locator('form button[type=submit]').click()
        expect(backup.locator('.subscription-note-text')).to_have_text('Edited note')
        click_card_action(backup, 'edit')
        backup.locator('input').fill('Unsaved note')
        backup.locator('input').press('Escape')
        expect(backup.locator('form')).to_be_hidden()
        expect(backup.locator('[data-card-action=edit]')).to_be_focused()
        expect(backup.locator('.subscription-note-text')).to_have_text('Edited note')
        backup.locator('[data-card-action=switch]').click()
        expect(backup).to_have_class('subscription-card active')
        assert page.evaluate("calls.filter(c=>c.method==='codexAccountWake').length") == 1
        assert page.evaluate("calls.find(c=>c.method==='codexAccountWake').args[0]") == 'account-1'
        confirmation=page.locator('#subscriptionAccountDialog')
        default_card=cards.locator('[data-card-id=default]')
        sign_out=default_card.locator('[data-card-action=logout]')
        removal_calls=lambda:page.evaluate("calls.filter(c=>c.method==='codexAccountRemove')")
        click_card_action(default_card, 'logout')
        expect(confirmation).to_be_visible()
        expect(confirmation.locator('h2')).to_have_text('Sign out')
        expect(confirmation.locator('#subscriptionAccountIdentity')).to_have_text('work@example.com')
        expect(confirmation.locator('#subscriptionAccountDescription')).to_have_text('Sign out of this account?')
        expect(confirmation.locator('[autofocus]')).to_be_focused()
        assert not removal_calls()
        page.keyboard.press('Enter')
        expect(confirmation).to_be_hidden()
        expect(sign_out).to_be_focused()
        click_card_action(default_card, 'logout')
        page.keyboard.press('Escape')
        expect(confirmation).to_be_hidden()
        click_card_action(default_card, 'logout')
        confirmation.locator('.dialog-head button').click()
        expect(confirmation).to_be_hidden()
        assert not removal_calls()
        click_card_action(default_card, 'logout')
        confirmation.locator('#confirmSubscriptionAccount').click()
        expect(confirmation).to_be_hidden()
        expect(cards.locator('[data-card-id=default]')).to_have_count(0)
        assert not page.evaluate("mockAccounts.find(a=>a.id==='default').signedIn")
        assert [call['args'][0] for call in removal_calls()]==['default']
        page.evaluate("mockAccounts.find(a=>a.id==='default').signedIn=true; accountListeners.onCodexAccount(accountSnapshot())")
        # A previous confirmation must not turn Escape into approval on reuse.
        click_card_action(cards.locator('[data-card-id="account-2"]'), 'remove')
        expect(confirmation.locator('h2')).to_have_text('Remove account')
        page.keyboard.press('Escape')
        expect(confirmation).to_be_hidden()
        assert len(removal_calls())==1
        click_card_action(cards.locator('[data-card-id="account-2"]'), 'remove')
        expect(confirmation.locator('#subscriptionAccountDescription')).to_have_text('Remove this account and its local login data?')
        confirmation.locator('#confirmSubscriptionAccount').click()
        expect(cards.locator('.subscription-card')).to_have_count(2)
        assert [call['args'][0] for call in removal_calls()]==['default','account-2']
        dialog_out=repo/'dist/subscription-confirm-qa';dialog_out.mkdir(parents=True,exist_ok=True)
        original_email=page.evaluate("mockAccounts.find(a=>a.id==='default').email")
        for language,theme,width in [('en','light',1420),('zh-CN','dark',1420),('zh-CN','light',320)]:
            page.evaluate("settings=>{CamelliaI18n.setLanguage(settings.language);document.documentElement.dataset.theme=settings.theme}",{'language':language,'theme':theme})
            page.set_viewport_size({'width':width,'height':960})
            if width==320:
                page.evaluate("mockAccounts.find(a=>a.id==='default').email='account-owner-with-a-long-email-address@example.test';accountListeners.onCodexAccount(accountSnapshot())")
            click_card_action(default_card, 'logout')
            expect(confirmation.locator('h2')).to_have_text('Sign out' if language=='en' else '退出登录')
            assert confirmation.evaluate('el=>el.scrollWidth<=el.clientWidth')
            bounds=confirmation.bounding_box()
            assert bounds['x']>=0 and bounds['x']+bounds['width']<=width
            page.screenshot(path=str(dialog_out/f'sign-out-{language}-{theme}-{width}.png'),animations='disabled')
            confirmation.locator('[autofocus]').click()
            expect(confirmation).to_be_hidden()
        assert len(removal_calls())==2
        page.set_viewport_size({'width':1420,'height':960})
        page.evaluate('email=>{mockAccounts.find(a=>a.id==="default").email=email;document.documentElement.dataset.theme="light"}',original_email)
        # Reload restores the illustrative fixtures for the preview.
        page.reload(wait_until='networkidle')
        page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
        expect(cards.locator('.subscription-card')).to_have_count(3)
        expect(cards.locator('[data-card-action=switch][data-target-id=account-1]')).to_have_text('切换到备用账号')
        expect(cards.locator('.subscription-credits span')).to_have_text(['Credits 余额'] * 3)
        expect(cards.locator('.subscription-credits strong')).to_have_text(['54,651.26','0.00','不限额'])
        out=repo/'artifacts';out.mkdir(exist_ok=True)
        screenshot_with_shadow(page, cards, out/'subscription-cards.png')
        page.screenshot(path=str(out/'subscription-page-depth.png'), animations='disabled')
        page.locator('.account-shortcuts [data-account-engine=antigravity]').click()
        expect(page.locator('#googleAccountPanel')).to_be_visible()
        expect(page.locator('#accountTabGoogle')).to_have_attribute('aria-selected','true')
        expect(page.locator('#accountTabCodex')).to_have_attribute('aria-selected','false')
        expect(page.locator('#googleAccountList [data-card-action=edit]')).to_have_count(1)
        expect(google.locator('.subscription-meter-head > span')).to_have_text(['Gemini · 每周 剩余','Gemini · 5 小时 剩余','Claude / GPT · 每周 剩余','Claude / GPT · 5 小时 剩余'])
        screenshot_with_shadow(page, google.locator('.subscription-card'), out/'google-subscription-card.png')
        page.locator('.account-shortcuts [data-account-engine=codex]').click()
        expect(page.locator('#codexAccountPanel')).to_be_visible()
        auto_out=out/'codex-account-switch-20261014';auto_out.mkdir(exist_ok=True)
        for language in ['en','zh-CN']:
            page.evaluate('language=>CamelliaI18n.setLanguage(language)',language)
            for theme in ['light','dark']:
                page.evaluate('theme=>document.documentElement.dataset.theme=theme',theme)
                page.evaluate("mockAccounts.forEach(account=>account.active=account.id==='account-1'); accountListeners.onCodexAccount(accountSnapshot())")
                expect(cards.locator('.subscription-current')).to_have_count(1)
                expect(backup.locator('.subscription-current')).to_have_text('Current' if language=='en' else '当前')
                expect(backup).to_have_class('subscription-card active')
                if language=='zh-CN':
                    page.set_viewport_size({'width':1420,'height':960})
                    screenshot_with_shadow(page,cards,auto_out/f'codex-auto-switch-{theme}.png')
                for width in [1420,1180,960,850,700,480,390,320]:
                    page.set_viewport_size({'width':width,'height':950})
                    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth'),(language,theme,width)
                    assert cards.evaluate('el=>el.scrollWidth<=el.clientWidth'),(language,theme,width)
                    assert_card_layout(cards)
                    assert_card_layout(google)
                page.evaluate("mockAccounts.forEach(account=>account.active=account.id==='default'); accountListeners.onCodexAccount(accountSnapshot())")
        page.evaluate("document.documentElement.dataset.theme='dark'")
        page.set_viewport_size({'width':1420,'height':960})
        screenshot_with_shadow(page, cards, out/'subscription-cards-dark.png')
        page.locator('.account-shortcuts [data-account-engine=antigravity]').click()
        screenshot_with_shadow(page, google.locator('.subscription-card'), out/'google-subscription-card-dark.png')
        page.locator('.account-shortcuts [data-account-engine=codex]').click()
        page.set_viewport_size({'width':1180,'height':960})
        page.evaluate("""() => {
          window.depthPreviewAccounts=mockAccounts;
          mockAccounts=mockAccounts.slice(0,1);
          accountListeners.onCodexAccount(accountSnapshot());
        }""")
        screenshot_with_shadow(page, cards.locator('[data-card-id=default]'), out/'subscription-card-depth-dark.png')
        page.evaluate("document.documentElement.dataset.theme='light'")
        screenshot_with_shadow(page, cards.locator('[data-card-id=default]'), out/'subscription-card-depth.png')
        page.evaluate("""() => {
          mockAccounts=depthPreviewAccounts;
          accountListeners.onCodexAccount(accountSnapshot());
        }""")
        # Subscription accounts share the settings background in both themes.
        for theme in ['light','dark']:
            page.evaluate('theme=>document.documentElement.dataset.theme=theme',theme)
            subscription_canvas = page.locator('body, .settings-main').evaluate_all('els=>els.map(el=>getComputedStyle(el).backgroundColor)')
            for view in ['general','providers']:
                page.locator(f'[data-view={view}]').click()
                assert page.locator('body, .settings-main').evaluate_all('els=>els.map(el=>getComputedStyle(el).backgroundColor)') == subscription_canvas,(theme,view)
            page.locator('[data-view=subscriptions]').click()
        expect(cards.locator('.subscription-card')).to_have_count(3)

        # One Pro account with no note and just the weekly meter reproduces the
        # reported screenshot. Zoom must not squeeze buttons out of the card.
        page.evaluate("""() => {
          document.documentElement.dataset.theme='light';
          window.previewAccounts=structuredClone(mockAccounts);
          mockAccounts=[{...mockAccounts[0],email:'pro.account@example.com',plan:'pro',quotaWindows:[
            {label:'7d',usedPercent:51,resetsAt:'2026-10-04T01:09:00+08:00'}]}];
          accountListeners.onCodexAccount(accountSnapshot());
        }""")
        expect(cards.locator('.subscription-card')).to_have_count(1)
        expect(cards.locator('progress')).to_have_attribute('value','49')
        for zoom in [1,1.25,1.75,2]:
            page.evaluate('zoom=>document.documentElement.style.zoom=zoom',zoom)
            assert_card_layout(cards)
        page.evaluate("document.documentElement.style.zoom=1")
        screenshot_with_shadow(page, cards.locator('.subscription-card'), out/'subscription-card-fixed.png')

        # Long user content, missing quotas and errors stay readable at narrow
        # widths instead of displacing the controls or clipping timestamps.
        page.evaluate("""() => {
          mockAccounts=previewAccounts;
          Object.assign(mockAccounts[1],{email:'account-owner-with-a-long-email-address@example.test',label:'长期研究项目 / '.repeat(6)});
          Object.assign(mockAccounts[2],{error:'Quota service is temporarily unavailable. Please refresh after signing in again.',quotaWindows:[{label:'Weekly',usedPercent:null}]});
          accountListeners.onCodexAccount(accountSnapshot());
        }""")
        expect(cards.locator('[data-card-id="account-2"] progress')).to_have_count(0)
        for width in [1180,700,390,320]:
            page.set_viewport_size({'width':width,'height':950})
            assert_card_layout(cards)
        click_card_action(backup, 'edit')
        assert_card_layout(cards)
        backup.locator('[data-note-cancel]').click()
        expect(backup.locator('form')).to_be_hidden()
        screenshot_with_shadow(page, cards.locator('[data-card-id=default]'), out/'subscription-card-compact.png')
        assert not errors,errors
        browser.close()
    print('PASS: account actions; automatic Codex selection broadcasts, current badges and preserved note drafts; app confirmation for sign-out/removal, Cancel/Enter/Escape/close; Google priority sign-out during expiry and pending verification/quota, late replies, notes and retry; English/Chinese, light/dark, 320-1420px and 100-200% zoom without clipped controls')
finally:
    driver.terminate()
    driver.wait(timeout=10)
