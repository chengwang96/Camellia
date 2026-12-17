"""All actions remain reachable on short cards and narrow chat columns."""
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

renderer = Path(__file__).resolve().parents[1] / 'src/renderer'
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True)
    try:
        page = browser.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.set_content('<main style="max-width:660px;margin:auto"></main>')
        for style in ['shared/ui-theme.css', 'chat/visualize-card.css']:
            page.add_style_tag(path=str(renderer / style))
        page.add_script_tag(path=str(renderer / 'chat/visualize-card.js'))
        page.evaluate("""() => {
          const card = {cardId:'controls', title:'Network connection settings', revision:2,
            html:'<div style="height:40px">Short</div>', layoutVersion:2,
            networkOrigins:['https://example.com']};
          window.confirm = () => true;
          window.dshDesktop = {
            visualizeGet: async () => ({ok:true, card}),
            visualizeNetwork: async request => {
              window.approval=request; card.networkApproved=request.approved; return {ok:true};
            },
          };
          window.showCard = () => document.querySelector('main').append(
            CamelliaVisualize.mount(card,{sessionId:'demo',pinned:true}));
          showCard();
        }""")
        expect(page.frame_locator('iframe').locator('body')).to_contain_text('Short')
        page.wait_for_function("document.querySelector('iframe').clientHeight < 200")
        page.locator('.visualize-network').click()
        assert page.evaluate('approval.revision') == 2
        for w, h in [(1200, 800), (360, 800), (393, 873), (412, 915), (844, 390)]:
            page.set_viewport_size({'width': w, 'height': h})
            for position in ['start', 'end']:
                page.evaluate("""pos => {
                  document.body.style.cssText = 'display:flex; flex-direction:column; min-height:calc(100vh - 16px);justify-content:' + pos;
                  document.querySelector('main').style.cssText = 'width:100%;max-width:660px;margin:0 auto';
                }""", position)
                page.locator('.visualize-more summary').click(timeout=2500)
                expect(page.locator('.visualize-menu')).to_be_visible()
                page.wait_for_function("""() => [...document.querySelectorAll('[data-card-action]')].every(button => {
                  const rect = button.getBoundingClientRect();
                  return document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2) === button;
                })""", timeout=1800)
                page.keyboard.press('Escape')
                expect(page.locator('.visualize-menu')).to_be_hidden()
                assert page.locator('.visualize-head').evaluate('el => el.scrollWidth <= el.clientWidth')
        page.evaluate('showCard()')
        buttons = page.locator('.visualize-network')
        expect(buttons.last).to_have_attribute('aria-pressed', 'true')
        policies_match = """allowed => [...document.querySelectorAll('iframe')].every(frame =>
            frame.srcdoc.includes('media-src data: blob: https://example.com') === allowed)"""
        buttons.last.click()
        expect(buttons.first).to_have_attribute('aria-pressed', 'false')
        page.wait_for_function(policies_match, arg=False)
        buttons.first.click()
        expect(buttons.last).to_have_attribute('aria-pressed', 'true')
        page.wait_for_function(policies_match, arg=True)
        assert not errors, errors
        print('PASS: short card actions fit above and below the trigger in five viewports')
    finally:
        browser.close()
