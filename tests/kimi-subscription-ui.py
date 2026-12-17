"""Headless Kimi account layout check using isolated metadata. No login or model calls."""
import json
from pathlib import Path
import subprocess
from playwright.sync_api import sync_playwright, expect

repo = Path(__file__).resolve().parents[1]
preview = repo / 'dist/ui-preview'
preview.mkdir(parents=True, exist_ok=True)
driver = subprocess.Popen(['node', str(repo / 'tests/desktop-ui-driver.cjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding='utf-8')

def rpc(method, payload=None):
    driver.stdin.write(json.dumps({'method': method, 'payload': payload}) + '\n')
    driver.stdin.flush()
    response = json.loads(driver.stdout.readline())
    if 'error' in response:
        raise RuntimeError(response['error'])
    return response['result']

bridge = """window.wakeCalls = 0; window.refreshCalls = 0; window.accountRefreshCalls = 0; window.refreshPayloads = [];
window.dshDesktop = new Proxy({}, {get: (_, method) => {
  if (method === 'providerRefresh') return async payload => { window.refreshCalls++; window.refreshPayloads.push(payload); return {ok:true}; };
  if (method === 'kimiAccountRefresh') return async () => { window.accountRefreshCalls++; return window.testRpc('kimiAccountState'); };
  if (method === 'kimiAccountWake') return async () => { window.wakeCalls++; const state = await window.testRpc('kimiAccountState'); return {...state, wakeSent:true}; };
  if (method === 'onKimiAccount') return fn => {window.deliverKimiAccount = fn; return () => {};};
  if (method === 'onProviderInsights') return fn => {window.deliverInsights = fn; return () => {};};
  if (method.startsWith('on')) return () => () => {};
  return payload => window.testRpc(method, payload);
}});"""
try:
    rpc('configureTestApi')
    rpc('seedKimiAccount')
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        errors = []
        for width, theme in [(1440, 'light'), (960, 'dark')]:
            page = browser.new_page(viewport={'width': width, 'height': 1000}, color_scheme=theme)
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.expose_function('testRpc', rpc)
            page.add_init_script(bridge)
            page.goto((repo/'src/renderer/settings/api-settings.html').as_uri()+'?page=engines&engine=kimi', wait_until='networkidle')
            page.locator('[data-view=subscriptions]').click()
            expect(page.locator('#kimiAccountStatus')).to_contain_text('Signed in')
            expect(page.locator('#kimiConnection')).to_have_count(0)
            card = page.locator('#kimiAccountList .subscription-card.active').first
            expect(card).to_be_visible()
            expect(card.locator('[data-card-action=switch]')).to_have_count(0)
            note_button = card.locator('.subscription-menu summary')
            for interaction in ['default', 'hover', 'focus']:
                if interaction == 'hover': note_button.hover()
                elif interaction == 'focus': note_button.focus()
                bounds = note_button.bounding_box()
                assert bounds['width'] == bounds['height'] == 34, (theme, interaction, bounds)
            # The account card owns refresh; there is no duplicate panel button.
            expect(page.locator('#kimiUsage')).to_have_count(0)
            card.locator('[data-card-action=refresh]').click()
            expect(card.locator('[data-card-action=refresh]')).to_be_enabled()
            page.wait_for_function('window.refreshCalls === 1')
            assert page.evaluate('refreshPayloads') == [{'subscriptionId': 'kimi:default'}]
            assert page.evaluate('accountRefreshCalls') == 0
            note_button.click()
            verify = card.locator('[data-card-action=verify]')
            expect(verify).to_be_enabled()
            verify.click()
            page.wait_for_function('window.accountRefreshCalls === 1')
            # The Kimi card offers the same explicit wake action as Codex, so a
            # user can send one greeting through the subscription on demand.
            note_button.click()
            wake = card.locator('[data-card-action=wake]')
            expect(wake).to_be_enabled()
            wake.click()
            expect(page.locator('#status')).to_contain_text('Greeting sent')
            assert page.evaluate('wakeCalls') == 1
            expect(page.locator('#balanceDetail')).to_have_count(0)
            expect(card.locator('.subscription-meter strong')).to_have_text(['72%', '90%'])
            expect(card).not_to_contain_text('$0')
            page.screenshot(path=str(preview/f'kimi-quota-{theme}.png'), animations='disabled')
            expect(page.locator('#subscriptionsPage')).to_be_visible()
            expect(card).to_be_visible()
            page.screenshot(path=str(preview/f'kimi-provider-{theme}.png'), animations='disabled')
            page.locator('[data-view=usage]').click()
            expect(page.locator('#usageSummary')).to_contain_text('0')
            expect(page.locator('#usageRows')).not_to_contain_text('Kimi account')
            page.locator('[data-view=usage]').click()
            expect(card).not_to_be_visible()
            expect(page.locator('#usagePage [data-chart-kind=quota]')).to_have_count(0)
            page.locator('[data-view=providers]').click()
            expect(page.locator('#balanceCards')).not_to_contain_text('Kimi account')
            page.locator('[data-view=subscriptions]').click()
            page.evaluate("CamelliaI18n.setLanguage('zh-CN')")
            expect(card.locator('.subscription-meter strong')).to_have_text(['72%', '90%'])
            expect(card.locator('.subscription-meter-head > span')).to_have_text(['每周 剩余', '5 小时 剩余'])
            page.screenshot(path=str(preview/f'kimi-quota-zh-{theme}.png'), animations='disabled')
            page.evaluate("CamelliaI18n.setLanguage('en')")
            info = rpc('providerInsights')
            info['subscriptions'][0]['info'].update({'status': 'error', 'error': 'Could not load Kimi quota. Check your connection or refresh your account.'})
            page.evaluate('state => deliverInsights(state)', info)
            expect(card.locator('.subscription-meter strong')).to_have_text(['72%', '90%'])
            page.evaluate('state => deliverInsights(state)', dict(info, subscriptions=[]))
            expect(card).to_be_visible()
            page.locator('[data-view=subscriptions]').click()
            page.locator('#kimiAccountPanel').evaluate("el => el.scrollIntoView({block: 'start'})")
            page.screenshot(path=str(preview/f'kimi-subscription-{theme}.png'), animations='disabled')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            state = rpc('kimiAccountState')
            state.update({'loginPending': True, 'login': {'verificationUrl': 'https://auth.kimi.com/device', 'userCode': 'TEST-123', 'expiresAt': 1790000000000}})
            page.evaluate('state => deliverKimiAccount(state)', state)
            expect(page.locator('#kimiUserCode')).to_have_text('TEST-123')
            expect(page.locator('#kimiCancelLogin')).to_be_visible()
            expect(page.locator('#kimiSignIn')).to_be_disabled()
            expect(page.locator('#kimiRefresh')).to_be_disabled()
            page.screenshot(path=str(preview/f'kimi-device-login-{theme}.png'), animations='disabled')
            state.update({'account': None, 'models': [], 'loginPending': False, 'login': None, 'error': 'Kimi sign-in timed out. Start sign-in again.'})
            page.evaluate('state => deliverKimiAccount(state)', state)
            expect(page.locator('#kimiAccountStatus')).to_contain_text('timed out')
            expect(page.locator('#kimiUserCode')).to_have_text('')
            expect(page.locator('#kimiSignIn')).to_be_enabled()
            page.close()
        assert errors == [], errors
        browser.close()
    print('PASS Kimi UI: subscription cards, quota refresh, usage separation, bilingual labels, account updates and login; light/dark and narrow layout')
finally:
    try:
        rpc('cleanup')
    finally:
        driver.terminate()
        driver.wait(timeout=10)
